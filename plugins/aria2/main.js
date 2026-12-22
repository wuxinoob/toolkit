// Toolkit loads this entry as a single ES module from a Blob URL.
const manifest = { id: 'aria2.downloads', name: 'aria2 下载', version: '0.2.1' };
const ENGINE = 'aria2-engine';
const DEFAULT_ENDPOINT = 'http://127.0.0.1:6800/jsonrpc';
const DEFAULT_CONNECTION = { mode: 'local', port: 16800, endpoint: DEFAULT_ENDPOINT, secret: '' };
const PAGE_SIZE = 50;
const EMPTY_OPTIONS = Object.freeze({});
const VIEW_DEFAULTS = { page: 'tasks', filter: 'all', advanced: false };
const FILTERS = [
  ['all', '全部'], ['active', '下载中'], ['waiting', '队列'], ['complete', '已完成'], ['other', '失败 / 移除'],
];
const MAX_METADATA_BYTES = 1_500_000;
const TASK_KEYS = [
  'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed',
  'dir', 'files', 'bittorrent', 'infoHash', 'seeder', 'numSeeders', 'connections',
  'errorMessage', 'errorCode', 'followedBy',
];
const LIVE = new Set(['active', 'waiting', 'paused']);
const STATUS = { active: '下载中', waiting: '排队中', paused: '已暂停', complete: '已完成', error: '失败', removed: '已移除' };
const GROUPS = [
  ['下载与队列', [
    ['dir', '默认保存目录', 'directory'],
    ['max-concurrent-downloads', '同时下载任务数', 'integer', 1],
    ['split', '单任务分段数', 'integer', 1],
    ['max-connection-per-server', '单服务器连接数', 'integer', 1, 16],
    ['min-split-size', '最小分段大小', 'size', '例如 20M'],
    ['file-allocation', '磁盘预分配', 'select', { none: '无', prealloc: '预分配', trunc: '截断', falloc: 'fallocate' }],
    ['continue', '续传已有文件', 'boolean'],
    ['auto-file-renaming', '同名文件自动重命名', 'boolean'],
    ['check-integrity', '校验文件完整性', 'boolean'],
  ]],
  ['限速与网络', [
    ['max-overall-download-limit', '全局下载限速', 'size', '例如 10M，0 为不限速'],
    ['max-overall-upload-limit', '全局上传限速', 'size', '例如 512K，0 为不限速'],
    ['max-tries', '单任务重试次数', 'integer', 0, undefined, '0 为不限次数'],
    ['retry-wait', '重试间隔（秒）', 'integer', 0],
    ['connect-timeout', '连接超时（秒）', 'integer', 1, 600],
    ['timeout', '传输超时（秒）', 'integer', 1, 600],
    ['all-proxy', 'HTTP / FTP 代理', 'password', 'http://host:port'],
    ['no-proxy', '代理例外', 'text', '域名或地址，以逗号分隔'],
    ['user-agent', 'User-Agent', 'text'],
  ]],
  ['BitTorrent 与做种', [
    ['bt-tracker', '附加 Tracker', 'trackers', '每行一个 http、https 或 udp 地址'],
    ['bt-exclude-tracker', '排除 Tracker', 'trackers', '每行一个地址，* 忽略种子内的所有 Tracker'],
    ['bt-max-peers', '单种子最大连接数', 'integer', 0, undefined, '0 为不限'],
    ['seed-ratio', '目标分享率', 'decimal', 0, undefined, '0 表示按做种时间停止'],
    ['seed-time', '做种时限（分钟）', 'decimal', 0, undefined, '0 为禁用做种，可留空以沿用引擎默认值'],
  ]],
];
const OPTION_KEYS = GROUPS.flatMap(([, options]) => options.map(([key]) => key));
const RETRY_KEYS = new Set([
  ...OPTION_KEYS,
  'out', 'checksum', 'header', 'referer', 'max-download-limit', 'max-upload-limit',
]);

function message(error) { return error?.message ?? String(error); }
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function before(deadline, work) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('aria2 保存和停止超时，宿主将继续回收本机引擎。');
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('aria2 保存和停止超时，宿主将继续回收本机引擎。')), remaining); }),
    ]);
  } finally { clearTimeout(timer); }
}

export function normalizeEndpoint(value) {
  let url;
  try { url = new URL(value.trim()); } catch { throw new Error('请输入完整的 HTTP 或 HTTPS RPC 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('RPC 地址需使用 HTTP 或 HTTPS，RPC 密钥请填写在独立字段。');
  }
  if (url.pathname === '/') url.pathname = '/jsonrpc';
  return url.href;
}

export function createAria2Rpc(endpoint, secret, lifetime, transport = globalThis.fetch) {
  let nextId = 0;
  const request = ([method, ...args]) => ({
    jsonrpc: '2.0', id: String(++nextId), method: `aria2.${method}`,
    params: secret ? [`token:${secret}`, ...args] : args,
  });

  async function send(payload, timeout) {
    const timer = AbortSignal.timeout(timeout);
    const signal = lifetime ? AbortSignal.any([timer, lifetime]) : timer;
    try {
      // aria2 dispatches by /jsonrpc. A plain-text POST avoids a CORS preflight.
      const response = await transport(endpoint, {
        method: 'POST', body: JSON.stringify(payload), signal,
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      });
      return await response.json().catch(error => {
        if (signal.aborted) throw error;
        throw new Error(`RPC 返回了非 JSON 响应（HTTP ${response.status}）。`);
      });
    } catch (error) {
      if (timer.aborted && !lifetime?.aborted) throw new Error('aria2 RPC 请求超时。');
      if (error instanceof TypeError && !signal.aborted) {
        throw new Error('无法连接 aria2 RPC。请检查地址、网络及后端的跨域设置。');
      }
      throw error;
    }
  }

  function result(reply, sent) {
    if (reply?.id !== sent.id || reply?.jsonrpc !== '2.0') throw new Error('aria2 RPC 返回了无效的响应。');
    if (reply.error) throw new Error(`aria2 · ${reply.error.message ?? reply.error.code}`);
    if (!Object.hasOwn(reply, 'result')) throw new Error('aria2 RPC 响应缺少结果。');
    return reply.result;
  }

  return {
    async call(method, args = [], timeout = 8000) {
      const sent = request([method, ...args]);
      return result(await send(sent, timeout), sent);
    },
    async batch(calls) {
      const sent = calls.map(request);
      const replies = await send(sent, 8000);
      if (!Array.isArray(replies)) throw new Error('aria2 RPC 返回了无效的批量响应。');
      const byId = new Map(replies.map(reply => [reply?.id, reply]));
      return sent.map(item => result(byId.get(item.id), item));
    },
  };
}

export function parseLinks(value, mirrors = false) {
  const links = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!links.length) throw new Error('请输入至少一个下载链接。');
  if (links.length > 200) throw new Error('一次最多添加 200 条链接。');
  for (const [index, link] of links.entries()) {
    let url;
    try { url = new URL(link); } catch { /* Report the line below. */ }
    const web = ['http:', 'https:', 'ftp:', 'sftp:'].includes(url?.protocol) && url.hostname;
    const magnet = url?.protocol === 'magnet:' && url.searchParams.has('xt');
    if (!web && !magnet) throw new Error(`第 ${index + 1} 个链接格式有误。支持 HTTP(S)、FTP、SFTP 和磁力链接。`);
    if (mirrors && magnet) throw new Error('磁力链接请单独添加。镜像只接受文件链接。');
  }
  const unique = [...new Set(links)];
  return mirrors ? [unique] : unique.map(link => [link]);
}

export function taskOverrides(defaults, values, out = '') {
  if (out && /[\\/\u0000-\u001f]/.test(out)) throw new Error('文件名不能包含路径分隔符或控制字符。');
  const options = out ? { out } : {};
  for (const [key, value] of Object.entries(values)) {
    const inherited = defaults[key];
    if (typeof value === 'boolean') {
      if (value !== (inherited === 'true')) options[key] = String(value);
    } else if (value.trim() && value.trim() !== inherited) {
      options[key] = value.trim();
    }
  }
  return options;
}

export function encodeMetadata(bytes) {
  let data = '';
  for (let i = 0; i < bytes.length; i += 0x4000) {
    data += String.fromCharCode(...bytes.subarray(i, i + 0x4000));
  }
  return btoa(data);
}

async function readMetadata(ctx) {
  const file = await ctx.fs.open({ title: '选择 .torrent、.meta4 或 .metalink 文件' });
  if (!file) return null;
  try {
    const suffix = file.path.toLowerCase().split('.').at(-1);
    const method = { torrent: 'addTorrent', meta4: 'addMetalink', metalink: 'addMetalink' }[suffix];
    if (typeof method !== 'string') throw new Error('请选择 .torrent、.meta4 或 .metalink 文件。');
    if (file.size < 1 || file.size > MAX_METADATA_BYTES) throw new Error('种子或 Metalink 文件需在 1.5 MB 以内。');
    const bytes = new Uint8Array(file.size);
    for (let offset = 0; offset < bytes.length;) {
      const chunk = await file.readAt(offset, Math.min(file.maxChunkBytes, bytes.length - offset));
      if (!chunk.length) throw new Error('文件读取中断，请重新选择。');
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { method, name: file.path.split(/[\\/]/).at(-1), data: encodeMetadata(bytes) };
  } finally {
    await file.close();
  }
}

function taskName(task) {
  const torrent = task.bittorrent?.info?.name;
  if (torrent) return torrent;
  const file = task.files?.[0];
  const path = file?.path?.split(/[\\/]/).at(-1);
  if (path) return path;
  const uri = file?.uris?.[0]?.uri;
  if (uri) {
    try {
      const url = new URL(uri);
      if (url.protocol === 'magnet:') return url.searchParams.get('dn') || '磁力元数据';
      return decodeURIComponent(url.pathname.split('/').at(-1)) || url.host;
    } catch { /* Fall through to the stable identifier. */ }
  }
  return task.gid;
}

function taskStatus(task) {
  return task.status === 'active' && task.seeder === 'true' ? '做种中' : STATUS[task.status] ?? task.status;
}

function byteSize(value) {
  const bytes = Math.max(0, Number(value) || 0);
  const index = Math.min(4, Math.max(0, Math.floor(Math.log2(bytes) / 10)));
  return `${(bytes / 1024 ** index).toFixed(index && bytes / 1024 ** index < 100 ? 1 : 0)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][index]}`;
}

function remainingTime(task) {
  const left = Number(task.totalLength) - Number(task.completedLength);
  const rate = Number(task.downloadSpeed);
  if (!(left > 0 && rate > 0)) return '';
  const seconds = Math.ceil(left / rate);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

export function localArguments(connection, local, paths) {
  const data = `${paths.pluginDataDir}${paths.sep}`;
  const session = `${data}aria2.session`;
  const options = { dir: paths.downloadsDir ?? paths.pluginDataDir, continue: 'true' };
  for (const key of OPTION_KEYS) {
    if (typeof local.options?.[key] === 'string') options[key] = local.options[key];
  }
  return [
    '--no-conf=true', '--enable-rpc=true', '--rpc-listen-all=false', '--rpc-allow-origin-all=true',
    `--rpc-listen-port=${connection.port}`, `--rpc-secret=${local.secret}`, '--quiet=true',
    `--save-session=${session}`, '--save-session-interval=10', '--auto-save-interval=10',
    ...(local.hasSession ? [`--input-file=${session}`] : []),
    `--dht-file-path=${data}dht.dat`, `--dht-file-path6=${data}dht6.dat`,
    ...Object.entries(options).map(([key, value]) => `--${key}=${value}`),
  ];
}

export function createManager(ctx, paint) {
  const lifetime = new AbortController();
  const state = {
    connection: { ...DEFAULT_CONNECTION }, local: { options: {} }, remoteOptions: {},
    view: { ...VIEW_DEFAULTS }, client: null,
    version: '', status: 'loading', localRunning: false, busy: false,
    tasks: [], stats: {}, limit: PAGE_SIZE, error: '', restoreError: '', notice: '',
  };
  let refreshWork;
  let refreshTimer;
  let ready;
  let profileReady;
  let disposal;
  let disposing = false;
  let actionWork;
  const profileWork = new Set();
  let viewWrite = Promise.resolve();
  const remoteSessions = new Map();
  const pendingProfiles = new Set();

  const rpc = connection => createAria2Rpc(
    connection.mode === 'local' ? `http://127.0.0.1:${connection.port}/jsonrpc` : connection.endpoint,
    connection.mode === 'local' ? state.local.secret : connection.secret,
    lifetime.signal,
  );
  const hasLocal = async () => (await ctx.sidecars.list()).some(sidecar => sidecar.key === ENGINE);

  function savedOptions(connection = state.connection) {
    return (connection.mode === 'local' ? state.local.options : state.remoteOptions[connection.endpoint]) ?? EMPTY_OPTIONS;
  }

  async function restoreRemoteOptions(client, connection, sessionId) {
    if (remoteSessions.get(connection.endpoint) === sessionId) return;
    remoteSessions.set(connection.endpoint, sessionId);
    try {
      await client.call('changeGlobalOption', [savedOptions(connection)]);
      state.restoreError = '';
    } catch (error) {
      state.restoreError = `RPC 已连接，恢复已保存的引擎配置失败 · ${message(error)}`;
    }
  }

  async function refresh(afterCurrent = false) {
    if (!afterCurrent && refreshWork) return refreshWork;
    while (refreshWork) await refreshWork;
    const client = state.client;
    if (!client || lifetime.signal.aborted) return;
    const limit = state.limit;
    const connection = state.connection;
    const watchSession = connection.mode === 'remote' && Object.keys(savedOptions(connection)).length > 0;
    const needVersion = !state.version;
    refreshWork = (async () => {
      try {
        const [stats, active, waiting, stopped, ...info] = await client.batch([
          ['getGlobalStat'], ['tellActive', TASK_KEYS],
          ['tellWaiting', 0, limit, TASK_KEYS], ['tellStopped', -1, limit, TASK_KEYS],
          ...(watchSession ? [['getSessionInfo']] : []), ...(needVersion ? [['getVersion']] : []),
        ]);
        if (state.client !== client || state.status === 'connecting' || lifetime.signal.aborted) return;
        // A task can move between queues during a batch. Keep one row per gid.
        state.tasks = [...new Map([...active, ...waiting, ...stopped].map(task => [task.gid, task])).values()];
        state.stats = stats;
        if (needVersion) state.version = info.at(-1)?.version ?? '';
        if (state.status === 'offline') state.error = '';
        state.status = 'online';
        const sessionId = watchSession && info[0]?.sessionId;
        if (sessionId) await restoreRemoteOptions(client, connection, sessionId);
      } catch (error) {
        if (state.client !== client || state.status === 'connecting' || lifetime.signal.aborted) return;
        state.status = 'offline';
        state.error = message(error);
        if (state.connection.mode === 'local') {
          const running = await hasLocal().catch(() => state.localRunning);
          if (state.client === client && state.status !== 'connecting') {
            state.localRunning = running;
            if (!running) state.client = null;
          }
        }
      } finally {
        refreshWork = null;
        if (!lifetime.signal.aborted) paint();
      }
    })();
    await refreshWork;
  }

  async function useClient(connection, client, version) {
    Object.assign(state, {
      connection, client, version: version.version, status: 'online',
      tasks: [], stats: {}, limit: PAGE_SIZE, restoreError: '',
    });
    await refresh(true);
  }

  function loadSettings() {
    return profileReady ??= readSettings();
  }

  async function readSettings() {
    const [connection, local, remoteOptions, view] = await Promise.all([
      ctx.storage.get('connection'), ctx.storage.get('local-engine'),
      ctx.storage.get('remote-engine-options'), ctx.storage.get('view-preferences'),
    ]);
    state.connection = { ...DEFAULT_CONNECTION, ...connection };
    state.local = { ...state.local, ...local };
    state.remoteOptions = remoteOptions ?? {};
    state.view = {
      page: view?.page === 'settings' ? 'settings' : VIEW_DEFAULTS.page,
      filter: FILTERS.some(([key]) => key === view?.filter) ? view.filter : VIEW_DEFAULTS.filter,
      advanced: view?.advanced === true,
    };
    state.status = 'idle';
  }

  async function initialize() {
    await loadSettings();
    if (disposing || lifetime.signal.aborted) return;
    if (state.connection.mode === 'local') {
      state.localRunning = await hasLocal();
      if (!state.localRunning) return;
    }
    if (lifetime.signal.aborted) return;
    const client = rpc(state.connection);
    state.client = client;
    state.status = 'connecting';
    const version = await client.call('getVersion');
    await useClient(state.connection, client, version);
  }

  function mount(visible) {
    if (ready) return ready;
    ready = initialize().catch(error => {
      if (lifetime.signal.aborted) return;
      state.status = 'offline';
      state.error = message(error);
    }).finally(() => {
      if (disposing || lifetime.signal.aborted) return;
      paint();
      refreshTimer = setInterval(() => {
        if (state.client && visible() && !state.busy && !document.hidden) void refresh();
      }, 1700);
    });
    return ready;
  }

  async function connect(connection) {
    state.localRunning = await hasLocal();
    if (state.localRunning && (connection.mode !== 'local' || connection.port !== state.connection.port)) {
      throw new Error('请先停止本机引擎，然后再切换引擎模式或端口。');
    }
    const clientBefore = state.client;
    const statusBefore = state.status;
    state.status = 'connecting';
    paint();
    let started = false;
    try {
      if (connection.mode === 'local' && !state.localRunning) {
        const paths = await ctx.paths();
        const secret = state.local.secret || Array.from(crypto.getRandomValues(new Uint8Array(24)),
          byte => byte.toString(16).padStart(2, '0')).join('');
        const local = { ...state.local, secret };
        await ctx.storage.set('local-engine', local);
        state.local = local;
        if (disposing || lifetime.signal.aborted) throw new Error('下载管理器正在关闭。');
        const executable = paths.platform === 'windows' ? 'aria2c.exe' : 'aria2c';
        try {
          const process = await ctx.sidecars.start({ key: ENGINE, exe: executable,
            args: localArguments(connection, local, paths), hostRpc: false });
          started = !process.reused;
          state.localRunning = true;
        } catch {
          throw new Error(`无法启动本机引擎。请确认插件目录中的 ${executable} 可执行。`);
        }
      }
      const client = rpc(connection);
      let version;
      if (started) {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try { version = await client.call('getVersion', [], 900); break; }
          catch (error) {
            if (lifetime.signal.aborted) throw error;
            if (!(await hasLocal())) break;
            await delay(250);
          }
        }
        if (!version) throw new Error('本机引擎未就绪。请检查 RPC 端口、会话文件和最近保存的引擎配置。');
      } else {
        version = await client.call('getVersion');
      }
      if (!version?.version) throw new Error('当前 RPC 地址未返回 aria2 版本。');
      if (connection.mode === 'local' && !state.local.hasSession) {
        await client.call('saveSession');
        const local = { ...state.local, hasSession: true };
        await ctx.storage.set('local-engine', local);
        state.local = local;
      }
      await ctx.storage.set('connection', connection);
      if (connection.mode === 'remote') remoteSessions.delete(connection.endpoint);
      await useClient(connection, client, version);
    } catch (error) {
      if (started) {
        await ctx.sidecars.stop(ENGINE).catch(() => {});
        state.localRunning = await hasLocal().catch(() => true);
      }
      state.status = clientBefore && statusBefore === 'online' ? 'online' : 'offline';
      throw error;
    }
  }

  async function stop(force = false, deadline = Date.now() + 8000) {
    const owned = await before(deadline, hasLocal);
    if (owned && force) await before(deadline, () => ctx.sidecars.stop(ENGINE));
    else if (owned) {
      await before(deadline, loadSettings);
      // Independent of the UI RPC lifetime, and never the remote connection.
      const client = createAria2Rpc(`http://127.0.0.1:${state.connection.port}/jsonrpc`,
        state.local.secret, AbortSignal.timeout(Math.max(1, deadline - Date.now())));
      try { await before(deadline, () => client.call('saveSession', [], 1200)); }
      catch (error) { ctx.log?.warn('会话保存未确认，仍尝试正常关闭本机引擎', message(error)); }
      // shutdown also saves aria2 control files; attempt it after a save error.
      try { await before(deadline, () => client.call('shutdown', [], 1200)); }
      catch (error) {
        if (await before(deadline, hasLocal)) throw error;
      }
      while (await before(deadline, hasLocal)) await before(deadline, () => delay(150));
    }
    if (state.connection.mode === 'local') {
      Object.assign(state, { status: 'idle', localRunning: false, client: null, tasks: [], stats: {}, version: '' });
    }
    return owned;
  }

  function online() {
    if (disposing || lifetime.signal.aborted) throw new Error('下载管理器正在关闭。');
    if (state.status !== 'online' || !state.client) throw new Error('请先连接 aria2 引擎。');
    return state.client;
  }

  async function saveTasks() {
    if (state.connection.mode === 'local') {
      try { await online().call('saveSession'); }
      catch (error) { state.error = `任务已更新，会话写盘失败 · ${message(error)}`; }
    }
  }

  async function taskAction(method, args = []) {
    await online().call(method, args);
    await saveTasks();
    await refresh(true);
  }

  async function retry(task) {
    const client = online();
    const [files, options] = await client.batch([['getFiles', task.gid], ['getOption', task.gid]]);
    const links = [...new Set(files.flatMap(file => file.uris?.map(item => item.uri) ?? []))];
    if (!links.length || files.length > 1 || (task.infoHash && !links.some(link => link.startsWith('magnet:')))) {
      throw new Error('此任务需使用原种子、Metalink 文件或磁力链接重新添加。');
    }
    await taskAction('addUri', [links, Object.fromEntries(Object.entries(options).filter(([key]) => RETRY_KEYS.has(key)))]);
  }

  async function applyOptions(changes) {
    const client = online();
    const { mode, endpoint } = state.connection;
    const key = mode === 'local' ? 'local-engine' : 'remote-engine-options';
    if (Object.keys(changes).length) {
      const session = mode === 'remote' ? await client.call('getSessionInfo') : null;
      await client.call('changeGlobalOption', [changes]);
      const options = { ...savedOptions(), ...changes };
      if (mode === 'local') state.local = { ...state.local, options };
      else {
        state.remoteOptions = { ...state.remoteOptions, [endpoint]: options };
        remoteSessions.set(endpoint, session?.sessionId);
        state.restoreError = '';
      }
      pendingProfiles.add(key);
    }
    if (pendingProfiles.has(key)) {
      try {
        await ctx.storage.set(key, mode === 'local' ? state.local : state.remoteOptions);
        pendingProfiles.delete(key);
      } catch (error) {
        throw new Error(`引擎已应用新配置，保存到 Toolkit 失败 · ${message(error)}`);
      }
    }
    return client.call('getGlobalOption');
  }

  function saveOptions(changes) {
    if (disposing) return Promise.reject(new Error('下载管理器正在关闭。'));
    const work = applyOptions(changes);
    profileWork.add(work);
    work.then(() => profileWork.delete(work), () => profileWork.delete(work));
    return work;
  }

  function saveView(change) {
    if (disposing) return;
    if (Object.entries(change).every(([key, value]) => state.view[key] === value)) return;
    const view = { ...state.view, ...change };
    state.view = view;
    viewWrite = viewWrite.then(() => ctx.storage.set('view-preferences', view)).catch(error => {
      if (lifetime.signal.aborted) return;
      state.error = `保存界面偏好失败 · ${message(error)}`;
      paint();
    });
  }

  async function run(action) {
    if (state.busy || disposing || lifetime.signal.aborted) return false;
    Object.assign(state, { busy: true, error: '', notice: '' });
    paint();
    try {
      if (refreshWork) await refreshWork;
      if (disposing || lifetime.signal.aborted) return false;
      actionWork = Promise.resolve().then(action);
      await actionWork;
      return !lifetime.signal.aborted;
    } catch (error) {
      state.error = message(error);
      return false;
    } finally {
      state.busy = false;
      actionWork = null;
      if (!lifetime.signal.aborted) paint();
    }
  }

  function dispose() {
    if (disposal) return disposal;
    disposing = true;
    clearInterval(refreshTimer);
    const deadline = Date.now() + 8000;
    disposal = before(deadline, async () => {
      // Give confirmed configuration writes a chance to finish; drafts are
      // never read from the DOM or promoted to an applied profile here.
      await before(Math.min(deadline, Date.now() + 2000),
        () => Promise.allSettled([viewWrite, actionWork, ...profileWork])).catch(() => {});
      lifetime.abort();
      for (const key of pendingProfiles) {
        try {
          await before(deadline, () => ctx.storage.set(key, key === 'local-engine' ? state.local : state.remoteOptions));
          pendingProfiles.delete(key);
        } catch (error) { ctx.log?.warn('补写已应用配置失败', message(error)); }
      }
      await stop(false, deadline);
    }).finally(() => lifetime.abort());
    return disposal;
  }

  return { state, run, mount, dispose, connect, stop, refresh, online, saveTasks, retry, taskAction, saveOptions, savedOptions, saveView };
}

const GRID = 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:14px;';
const FLEX = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;';
const STACK = 'display:grid;gap:12px;min-width:0;';
const WRAP = 'min-width:0;overflow-wrap:anywhere;';

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function button(label, onClick, className = '') {
  const node = el('button', { type: 'button', class: `tb-btn ${className}` }, label);
  node.addEventListener('click', onClick);
  return node;
}

function field(label, control, hint) {
  return el('label', { class: 'tb-field' }, el('span', { class: 'tb-label' }, label), control,
    ...(hint ? [el('span', { class: 'tb-hint' }, hint)] : []));
}

function check(label) {
  const input = el('input', { type: 'checkbox', style: 'margin:0;' });
  return { input, label: el('label', { style: FLEX }, input, label) };
}

function panel(title, body) {
  return el('section', { class: 'tb-card' }, el('h2', { class: 'tb-card-head', style: 'margin:0;font-size:14px;' }, title),
    el('div', { class: 'tb-card-body' }, body));
}

function input(type = 'text', options = {}) {
  return el('input', { class: 'tb-input', type, ...options });
}

function styledSelect(ctx, label, options, initial = '', changed = () => {}) {
  const node = el('div', { style: 'min-width:0;' });
  const { el: ui, render } = ctx.ui;
  let value = initial;
  let last;
  function sync(next = value, disabled = false) {
    value = next;
    if (!node.isConnected || (last?.value === value && last.disabled === disabled)) return;
    last = { value, disabled };
    render(node, ui('select', {
      modelValue: value, disabled,
      'onUpdate:modelValue': nextValue => { sync(nextValue, disabled); changed(); },
    },
    ui('select-trigger', { 'aria-label': label, style: 'width:100%;' }, ui('select-value', { placeholder: '选择…' })),
    ui('select-content', {}, Object.entries(options).map(([key, text]) => ui('select-item', { value: key }, text)))));
  }
  return { node, get value() { return value; }, sync };
}

async function pickDirectory(ctx, control) {
  try {
    const [path] = await ctx.files.pick({ title: '选择下载目录', folder: true });
    if (path) control.value = path;
  } catch (error) {
    ctx.ui.notify(message(error), 'error');
  }
}

function directoryField(ctx, label, control, allowPicker) {
  const pick = button('浏览…', () => void pickDirectory(ctx, control));
  pick.hidden = !allowPicker;
  return el('div', { style: 'display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:end;' },
    field(label, control), pick);
}

function optionEditor(ctx, group, values, local, controls) {
  const [title, options] = group;
  const grid = el('div', { style: GRID });
  for (const [key, label, type, min, max, hint] of options) {
    const value = values[key] ?? '';
    let control;
    let item;
    if (type === 'boolean') {
      const toggle = check(label);
      control = toggle.input;
      control.checked = value === 'true';
      item = toggle.label;
    } else if (type === 'select') {
      const choices = value && !Object.hasOwn(min, value) ? { ...min, [value]: value } : min;
      control = styledSelect(ctx, label, choices, value);
      item = field(label, control.node);
    } else if (type === 'trackers') {
      control = el('textarea', { class: 'tb-textarea', rows: '3', placeholder: min });
      control.value = value.split(',').join('\n');
      item = field(label, control);
      item.style.gridColumn = '1 / -1';
    } else if (type === 'integer' || type === 'decimal') {
      control = input('number', { min, step: type === 'integer' ? '1' : 'any', ...(max === undefined ? {} : { max }) });
      control.value = value;
      item = field(label, control, hint);
    } else {
      control = input(type === 'password' ? 'password' : 'text', { placeholder: min ?? '', autocomplete: 'off' });
      control.value = value;
      item = type === 'directory' ? directoryField(ctx, label, control, local) : field(label, control, hint);
      if (type === 'directory') item.style.gridColumn = '1 / -1';
    }
    controls.set(key, control);
    grid.append(item);
  }
  return panel(title, grid);
}

function optionChanges(controls, original) {
  const changes = {};
  for (const [title, fields] of GROUPS) {
    for (const [key, label, type] of fields) {
      const control = controls.get(key);
      const old = original[key] ?? '';
      let value = type === 'boolean' ? String(control.checked) : control.value.trim();
      if (type === 'boolean' && !old && !control.checked) continue;
      if (type === 'trackers' && value.replaceAll('\n', ',') === old) continue;
      if (value === old) continue;
      if (type === 'size' && !/^\d+[kKmMgG]?$/.test(value)) throw new Error(`${label}请输入字节数或 K、M、G 单位。`);
      if ((type === 'integer' || type === 'decimal' || type === 'directory') && !value) {
        throw new Error(`${title}中的「${label}」需要填写。`);
      }
      if (type === 'trackers') {
        const trackers = value.split(/[\r\n,]+/).map(item => item.trim()).filter(Boolean);
        for (const tracker of trackers) {
          if (tracker === '*' && key === 'bt-exclude-tracker') continue;
          let address;
          try { address = new URL(tracker); } catch { /* validated below */ }
          if (!address?.hostname || !['http:', 'https:', 'udp:'].includes(address.protocol)) {
            throw new Error(`${label}包含无效地址。`);
          }
        }
        value = [...new Set(trackers)].join(',');
      }
      if (value !== old) changes[key] = value;
    }
  }
  return changes;
}

function matches(task, filter, query) {
  const status = task.status;
  const group = status === 'paused' ? 'waiting' : ['error', 'removed'].includes(status) ? 'other' : status;
  return (filter === 'all' || filter === group)
    && (!query || `${taskName(task)} ${task.gid} ${task.dir ?? ''}`.toLowerCase().includes(query));
}

function buildView(root, ctx, manager) {
  const { state } = manager;
  const page = el('div', { style: 'max-width:1120px;margin:auto;padding:4px 2px 18px;display:grid;gap:14px;' });
  root.replaceChildren(page);
  let shownClient;
  let autoLoadedClient;
  let draftConnection;
  let globalOptions;
  let optionControls;
  let offlineOptions;
  let modal;

  const online = () => state.status === 'online';
  const ready = () => !state.busy && !['loading', 'connecting'].includes(state.status);
  const canAct = () => ready() && online();
  const isLocal = () => state.connection.mode === 'local';
  const note = el('p', { role: 'status', style: 'margin:0;overflow-wrap:anywhere;' });
  const status = el('span', { class: 'tb-badge', role: 'status', style: 'white-space:normal;' });
  const action = el('div', { style: FLEX });
  const heading = el('header', { style: `${FLEX}justify-content:space-between;align-items:end;gap:12px;` },
    el('div', {}, el('h1', { style: 'margin:0 0 6px;font-size:26px;font-weight:650;line-height:1.2;' }, 'aria2 下载'), status), action);
  const taskTab = button('下载任务', () => switchPage('tasks'));
  const configTab = button('引擎设置', () => switchPage('settings'));
  const tabs = el('nav', { 'aria-label': 'aria2 页面', style: FLEX }, taskTab, configTab);
  const taskPage = el('section', { 'aria-label': '下载任务' });
  const configPage = el('section', { 'aria-label': '引擎设置' });
  page.append(heading, tabs, note, taskPage, configPage);

  const add = button('＋ 新建下载', () => openAdd(), 'tb-btn-primary');
  const connect = button('启动本机引擎', () => void manager.run(() => manager.connect(state.connection)), 'tb-btn-primary');
  const refresh = button('刷新', () => void manager.run(() => manager.refresh(true)));
  action.append(refresh, connect, add);

  const metrics = new Map();
  const metricGrid = el('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;' });
  for (const [name, label] of [
    ['download', '下载速度'], ['upload', '上传速度'], ['active', '活动任务'], ['waiting', '排队与暂停'],
  ]) {
    const value = el('div', { style: 'font-size:21px;font-weight:650;font-variant-numeric:tabular-nums;' });
    metrics.set(name, value);
    metricGrid.append(el('div', { class: 'tb-card tb-card-body' }, el('div', { class: 'tb-label' }, label), value));
  }
  const search = input('search', { placeholder: '搜索已载入的任务', 'aria-label': '搜索已载入的任务', style: 'width:min(100%,225px);' });
  search.addEventListener('input', () => paintTasks());
  const filters = new Map();
  for (const [key, label] of FILTERS) {
    filters.set(key, button(label, () => { manager.saveView({ filter: key }); paintTasks(); }, 'tb-btn-sm'));
  }
  const pauseAll = button('全部暂停', () => void manager.run(() => manager.taskAction('pauseAll')), 'tb-btn-sm');
  const resumeAll = button('全部恢复', () => void manager.run(() => manager.taskAction('unpauseAll')), 'tb-btn-sm');
  const purge = button('清空停止记录', () => {
    confirmAction('清空停止记录？', '这会清空引擎中的已完成、失败和已移除任务记录。磁盘上的下载文件会保留。',
      () => manager.taskAction('purgeDownloadResult'));
  }, 'tb-btn-sm tb-btn-ghost');
  const taskList = el('ul', { style: 'margin:0;padding:0;list-style:none;' });
  const empty = el('p', { class: 'tb-t-muted', style: 'text-align:center;padding:36px 16px;margin:0;' });
  const more = button('加载更多任务', () => void manager.run(async () => {
    state.limit += PAGE_SIZE;
    await manager.refresh(true);
  }), 'tb-btn-sm');
  const moreWrap = el('div', { style: 'padding:10px 12px;' }, more);
  const taskRows = new Map();
  taskPage.append(el('div', { style: STACK }, metricGrid,
    el('div', { class: 'tb-card' },
      el('div', { class: 'tb-card-head', style: `${FLEX}justify-content:space-between;` },
        el('div', { style: FLEX, role: 'group', 'aria-label': '任务状态筛选' }, ...filters.values()), search),
      el('div', { style: `${FLEX}padding:8px 12px;border-bottom:1px solid var(--color-line);` }, pauseAll, resumeAll, purge),
      taskList, empty, moreWrap)));

  const mode = styledSelect(ctx, '引擎模式', { local: '由 Toolkit 启动本机 aria2', remote: '连接已有的 aria2 RPC' },
    state.connection.mode, () => updateConnectionForm());
  const port = input('number', { required: '', min: '1024', max: '65535', step: '1' });
  const endpoint = input('text', { placeholder: DEFAULT_ENDPOINT, autocomplete: 'off' });
  const secret = input('password', { autocomplete: 'off' });
  const remoteFields = el('div', {}, el('div', { style: GRID }, field('RPC 地址', endpoint), field('RPC 密钥', secret)),
    el('p', { class: 'tb-hint' }, '已有引擎需允许来自 Toolkit 的跨域 RPC 请求。保存连接会记住地址与密钥。'));
  const localFields = el('div', {}, el('div', { style: GRID }, field('本机 RPC 端口', port)),
    el('p', { class: 'tb-hint' }, '将 aria2c.exe 放在插件目录。Toolkit 启动引擎后会保存未完成任务，以便下次恢复。'));
  const connectSave = el('button', { type: 'submit', class: 'tb-btn tb-btn-primary' }, '保存并连接');
  const stop = button('停止本机引擎', () => {
    if (online()) void manager.run(() => manager.stop());
    else confirmAction('强制停止本机引擎？', '下次启动会从 aria2 最近一次写入的会话恢复。', () => manager.stop(true));
  });
  const connectionForm = el('form', { style: STACK }, field('引擎模式', mode.node), localFields, remoteFields,
    el('div', { style: FLEX }, connectSave, stop));
  connectionForm.addEventListener('submit', event => {
    event.preventDefault();
    void manager.run(async () => {
      const connection = mode.value === 'local'
        ? { ...state.connection, mode: 'local', port: Number(port.value) }
        : { ...state.connection, mode: 'remote', endpoint: normalizeEndpoint(endpoint.value), secret: secret.value.trim() };
      await manager.connect(connection);
      state.notice = 'RPC 连接已保存。';
    });
  });

  const optionsBody = el('div', { style: STACK });
  const load = button('读取引擎配置', () => void loadOptions());
  configPage.append(el('div', { style: STACK }, panel('连接', connectionForm),
    el('div', { style: FLEX }, load), optionsBody));

  function updateConnectionForm(modeValue = mode.value) {
    const local = modeValue === 'local';
    localFields.hidden = !local;
    remoteFields.hidden = local;
    port.disabled = !local || !ready() || state.localRunning;
    endpoint.required = !local;
    endpoint.disabled = local || !ready();
    secret.disabled = local || !ready();
    mode.sync(modeValue, !ready() || state.localRunning);
    connectSave.disabled = !ready();
    stop.hidden = !state.localRunning;
    stop.disabled = !ready();
    stop.textContent = online() ? '停止本机引擎' : '强制停止本机引擎';
  }

  function clearOptions() {
    globalOptions = undefined;
    optionControls = undefined;
    offlineOptions = undefined;
    optionsBody.replaceChildren();
  }

  function renderOptions(values, editable = true) {
    const controls = new Map();
    const groups = editable ? GROUPS : GROUPS.map(([title, options]) => [title, options.filter(([key]) => Object.hasOwn(values, key))])
      .filter(([, options]) => options.length);
    const fields = el('fieldset', { style: `${STACK}margin:0;padding:0;border:0;min-width:0;` },
      ...groups.map(group => optionEditor(ctx, group, values, isLocal() && editable, controls)));
    const form = el('form', { style: STACK }, fields);
    if (editable) {
      fields.append(el('div', { style: FLEX },
        el('button', { type: 'submit', class: 'tb-btn tb-btn-primary' }, '应用配置'),
        el('span', { class: 'tb-hint' }, '并发与全局限速立即生效。其他下载默认值用于新任务。')));
    } else {
      form.prepend(el('p', { class: 'tb-hint', style: 'margin:0;' },
        groups.length ? '以下是 Toolkit 已保存的引擎配置。连接后可读取和修改实际值。' : '连接引擎后即可读取默认参数。'));
    }
    fields.disabled = !editable || !canAct();
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!editable || !canAct()) return;
      void manager.run(async () => {
        const changes = optionChanges(controls, values);
        globalOptions = await manager.saveOptions(changes);
        state.notice = isLocal() ? '配置已应用并保存，下次启动仍会使用。' : '配置已应用并为当前 RPC 地址保存，重连时恢复。';
        renderOptions(globalOptions);
      });
    });
    optionsBody.replaceChildren(form);
    optionControls = { fields, controls, editable };
    for (const control of controls.values()) control.sync?.(control.value, fields.disabled);
  }

  async function loadOptions() {
    if (!canAct()) return;
    await manager.run(async () => {
      globalOptions = await manager.online().call('getGlobalOption');
      renderOptions(globalOptions);
    });
  }

  function switchPage(next) {
    if (state.status === 'loading') return;
    manager.saveView({ page: next });
    paint();
  }

  function formDialog(title, content, onSubmit) {
    modal?.close();
    const banner = el('p', { role: 'alert', class: 'tb-t-bad', style: 'margin:0;overflow-wrap:anywhere;' });
    banner.hidden = true;
    const dialog = el('dialog', { class: 'tb-card', 'aria-labelledby': 'aria2-dialog-title',
      style: 'width:min(560px,calc(100% - 34px));max-height:85vh;margin:auto;padding:0;color:var(--color-ink);overflow:auto;' });
    const close = button('关闭', () => dialog.close(), 'tb-btn-ghost tb-btn-sm');
    const container = el('div', { style: STACK }, banner);
    content(container, dialog);
    const form = el('form', {},
      el('div', { class: 'tb-card-head', style: 'justify-content:space-between;' },
        el('h2', { id: 'aria2-dialog-title', style: `${WRAP}margin:0;font-size:16px;` }, title), close),
      el('div', { class: 'tb-card-body' }, container));
    if (onSubmit) form.addEventListener('submit', event => {
      event.preventDefault();
      void onSubmit(dialog);
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (modal === dialog) modal = undefined;
    }, { once: true });
    dialog.append(form);
    page.append(dialog);
    modal = dialog;
    dialog.showModal();
    return dialog;
  }

  function confirmAction(title, detail, actionFn) {
    formDialog(title, container => {
      container.append(el('p', { style: `${WRAP}margin:0;` }, detail),
        el('div', { style: FLEX }, el('button', { type: 'submit', class: 'tb-btn tb-btn-danger' }, '确认')));
    }, dialog => perform(dialog, actionFn));
  }

  async function perform(dialog, actionFn) {
    if (!ready()) return;
    const controls = [...dialog.querySelectorAll('button, input, textarea, select')].filter(control => !control.disabled);
    controls.forEach(control => { control.disabled = true; });
    const ok = await manager.run(actionFn);
    controls.forEach(control => { control.disabled = false; });
    if (ok) dialog.close();
    else if (dialog.open) {
      const banner = dialog.querySelector('[role="alert"]');
      banner.textContent = state.error;
      banner.hidden = false;
    }
  }

  async function openAdd() {
    if (!canAct()) return;
    let defaults;
    const loaded = await manager.run(async () => { defaults = await manager.online().call('getGlobalOption'); });
    if (!loaded || !root.isConnected || state.view.page !== 'tasks') return;
    const links = el('textarea', { class: 'tb-textarea', rows: '5', placeholder: '每行一个链接，支持磁力链接', autofocus: '' });
    const dir = input('text', { placeholder: '由引擎决定保存目录' });
    dir.value = defaults.dir ?? '';
    const out = input('text', { placeholder: '单个普通链接或镜像任务可用' });
    const paused = check('添加后暂停');
    const pauseMetadata = check('磁力或元数据解析后暂停，便于选择文件');
    paused.input.checked = defaults.pause === 'true';
    pauseMetadata.input.checked = defaults['pause-metadata'] === 'true';
    const mirrors = check('将所有链接作为同一文件的镜像');
    const taskFields = [
      ['split', '分段数', input('number', { min: '1', step: '1' })],
      ['max-connection-per-server', '单服务器连接数', input('number', { min: '1', max: '16', step: '1' })],
      ['max-download-limit', '下载限速', input('text', { placeholder: '例如 2M', pattern: '[0-9]+[kKmMgG]?' })],
      ['referer', 'Referer', input('text', { placeholder: '引擎未设置' })],
      ['user-agent', 'User-Agent', input('text', { placeholder: '引擎未设置' })],
    ];
    const advanced = el('details', { class: 'tb-pane tb-pane-pad' },
      el('summary', { style: 'cursor:pointer;' }, '单任务参数'),
      el('p', { class: 'tb-hint', style: 'margin:8px 0;' }, '已填入当前引擎的默认值。修改仅用于本次添加。'),
      el('div', { style: GRID },
        ...taskFields.map(([key, label, control]) => field(label, control, key === 'max-download-limit' ? '0 为不限速' : undefined))));
    advanced.open = state.view.advanced;
    advanced.addEventListener('toggle', () => manager.saveView({ advanced: advanced.open }));
    for (const [key, , control] of taskFields) {
      control.value = defaults[key] ?? '';
      control.addEventListener('invalid', () => { advanced.open = true; });
    }
    const imported = el('span', { class: 'tb-t-muted', style: WRAP });
    const linkField = field('下载链接', links);
    const outField = field('另存为', out);
    let metadata;
    formDialog('新建下载', (container, dialog) => {
      const pick = button('选择种子 / Metalink…', async () => {
        pick.disabled = true;
        try {
          const chosen = await readMetadata(ctx);
          if (!chosen || !dialog.open) return;
          metadata = chosen;
          imported.textContent = chosen.name;
          linkField.hidden = true;
          outField.hidden = true;
          mirrors.label.hidden = true;
          resetFile.hidden = false;
          dialog.querySelector('[role="alert"]').hidden = true;
        } catch (error) {
          const banner = dialog.querySelector('[role="alert"]');
          banner.textContent = message(error);
          banner.hidden = false;
        } finally { pick.disabled = false; }
      });
      const resetFile = button('改用链接', () => {
        metadata = undefined;
        imported.textContent = '';
        linkField.hidden = false;
        outField.hidden = false;
        mirrors.label.hidden = false;
        resetFile.hidden = true;
        links.focus();
      }, 'tb-btn-ghost tb-btn-sm');
      resetFile.hidden = true;
      container.append(linkField, el('div', { style: FLEX }, pick, imported, resetFile),
        directoryField(ctx, '保存目录', dir, isLocal()), outField, mirrors.label, paused.label, pauseMetadata.label,
        advanced, el('div', { style: FLEX }, el('button', { type: 'submit', class: 'tb-btn tb-btn-primary' }, '添加到队列')));
    }, dialog => perform(dialog, async () => {
      const client = manager.online();
      const options = taskOverrides(defaults, {
        dir: dir.value, pause: paused.input.checked, 'pause-metadata': pauseMetadata.input.checked,
        ...Object.fromEntries(taskFields.map(([key, , control]) => [key, control.value])),
      }, metadata ? '' : out.value.trim());
      if (metadata) {
        const args = metadata.method === 'addTorrent' ? [metadata.data, [], options] : [metadata.data, options];
        const result = await client.call(metadata.method, args, 15000);
        state.notice = `已添加 ${Array.isArray(result) ? result.length : 1} 个任务。`;
      } else {
        const groups = parseLinks(links.value, mirrors.input.checked);
        if (options.out && (groups.length !== 1 || /^magnet:/i.test(groups[0][0]))) {
          throw new Error('单个普通链接或镜像任务可指定另存文件名。');
        }
        let added = 0;
        try {
          // Only retry the remaining links after a partial failure.
          for (const group of groups) {
            await client.call('addUri', [group, options]);
            added += 1;
          }
        } catch (error) {
          links.value = groups.slice(added).flat().join('\n');
          if (added) throw new Error(`已添加 ${added} 个任务，其余链接已保留 · ${message(error)}`);
          throw error;
        } finally {
          if (added) {
            await manager.saveTasks();
            await manager.refresh(true);
          }
        }
        state.notice = `已添加 ${added} 个任务。`;
        return;
      }
      await manager.saveTasks();
      await manager.refresh(true);
    }));
  }

  function openDetails(task) {
    if (!canAct()) return;
    void manager.run(async () => {
      const latest = await manager.online().call('tellStatus', [task.gid, TASK_KEYS]);
      if (!root.isConnected) return;
      const list = latest.files ?? [];
      const editable = Boolean(latest.bittorrent && list.length > 1 && LIVE.has(latest.status));
      const selections = new Map();
      formDialog(taskName(latest), container => {
        const values = [
          ['状态', taskStatus(latest)], ['GID', latest.gid], ['保存目录', latest.dir],
          ['完成大小', `${byteSize(latest.completedLength)} / ${byteSize(latest.totalLength)}`],
          ['连接 / 做种节点', `${latest.connections ?? '0'} / ${latest.numSeeders ?? '0'}`],
          ['错误', latest.errorMessage || latest.errorCode],
          ['后续任务', latest.followedBy?.join(', ')],
        ];
        container.append(el('dl', { style: `${GRID}margin:0;` }, ...values.filter(([, value]) => value && value !== '0')
          .map(([label, value]) => el('div', { style: WRAP }, el('dt', { class: 'tb-label' }, label), el('dd', { style: 'margin:0;' }, value)))));
        if (!list.length) return;
        const files = el('div', { class: 'tb-pane tb-pane-pad', style: 'max-height:230px;display:grid;gap:7px;' });
        for (const file of list) {
          const path = file.path || file.uris?.[0]?.uri || `文件 ${file.index}`;
          const label = `${path} · ${byteSize(file.length)}`;
          if (editable) {
            const selection = check(label);
            selection.label.style.cssText += 'overflow-wrap:anywhere;display:grid;grid-template-columns:auto minmax(0,1fr);';
            selection.input.checked = file.selected === 'true';
            selections.set(file.index, selection.input);
            files.append(selection.label);
          } else {
            files.append(el('div', { style: WRAP }, label));
          }
        }
        container.append(el('h3', { class: 'tb-label', style: 'margin:0;' }, `文件（${list.length}）`), files);
        if (editable) {
          container.append(el('div', { style: FLEX },
            button('全选', () => { for (const control of selections.values()) control.checked = true; }, 'tb-btn-sm'),
            button('全不选', () => { for (const control of selections.values()) control.checked = false; }, 'tb-btn-sm'),
            el('button', { type: 'submit', class: 'tb-btn tb-btn-primary' }, '保存文件选择')));
        }
      }, editable ? dialog => perform(dialog, async () => {
        const indices = [...selections].filter(([, control]) => control.checked).map(([index]) => index);
        if (!indices.length) throw new Error('至少选择一个文件。');
        await manager.taskAction('changeOption', [latest.gid, { 'select-file': indices.join(',') }]);
      }) : null);
    });
  }

  function makeRow() {
    const title = button('', () => openDetails(row.task), 'tb-btn-ghost');
    title.style.cssText = 'max-width:100%;display:block;text-overflow:ellipsis;overflow:hidden;white-space:nowrap;font-size:14px;font-weight:600;padding:1px 0;';
    const meta = el('div', { class: 'tb-hint', style: 'margin-top:3px;overflow-wrap:anywhere;' });
    const fill = el('div', { style: 'height:100%;border-radius:inherit;background:var(--color-brand);' });
    const progress = el('div', {
      role: 'progressbar', 'aria-label': '下载进度', 'aria-valuemin': '0', 'aria-valuemax': '100',
      style: 'height:5px;margin-top:8px;border-radius:var(--radius-sm);background:var(--color-line-strong);overflow:hidden;',
    }, fill);
    const actions = el('div', { style: FLEX });
    const node = el('li', { style: `${FLEX}justify-content:space-between;padding:12px;border-bottom:1px solid var(--color-line);gap:10px 16px;` },
      el('div', { style: 'flex:1 1 230px;min-width:0;' }, title, meta, progress), actions);
    const row = { node, title, meta, progress, fill, actions, task: null, actionStatus: '' };
    return row;
  }

  function updateRow(row, task) {
    const { title, meta, progress, fill, actions } = row;
    const previous = row.task;
    row.task = task; // Actions must always see fresh file/URI data, even on an unchanged row.
    const name = taskName(task);
    const enabled = canAct();
    if (previous && row.enabled === enabled && row.name === name &&
        previous.status === task.status && previous.seeder === task.seeder &&
        previous.totalLength === task.totalLength && previous.completedLength === task.completedLength &&
        previous.downloadSpeed === task.downloadSpeed && previous.uploadSpeed === task.uploadSpeed &&
        previous.errorMessage === task.errorMessage && previous.errorCode === task.errorCode) return;
    row.enabled = enabled;
    if (row.name !== name) {
      row.name = name;
      title.textContent = name;
      title.title = name;
    }
    const total = Number(task.totalLength) || 0;
    const completed = Number(task.completedLength) || 0;
    const percent = total ? Math.round(Math.min(1, completed / total) * 100) : task.status === 'complete' ? 100 : 0;
    if (title.disabled === enabled) title.disabled = !enabled;
    const eta = remainingTime(task);
    const details = [taskStatus(task), `${byteSize(completed)} / ${total ? byteSize(total) : '未知'}`,
      `${percent}%`, ...(task.status === 'active' ? [`↓ ${byteSize(task.downloadSpeed)}/s`, `↑ ${byteSize(task.uploadSpeed)}/s`] : []),
      eta && `剩余约 ${eta}`, task.status === 'error' && (task.errorMessage || `错误 ${task.errorCode}`)].filter(Boolean).join(' · ');
    if (meta.textContent !== details) meta.textContent = details;
    if (row.percent !== percent) {
      row.percent = percent;
      progress.setAttribute('aria-valuenow', String(percent));
      fill.style.width = String(percent) + '%';
    }
    if (row.actionStatus !== task.status) {
      fill.style.background = task.status === 'complete' ? 'var(--color-success)' : 'var(--color-brand)';
      const controls = [];
      if (task.status === 'active' || task.status === 'waiting') controls.push(button('暂停',
        () => void manager.run(() => manager.taskAction('pause', [row.task.gid])), 'tb-btn-sm'));
      if (task.status === 'paused') controls.push(button('继续',
        () => void manager.run(() => manager.taskAction('unpause', [row.task.gid])), 'tb-btn-sm'));
      if (task.status === 'waiting' || task.status === 'paused') controls.push(button('置顶',
        () => void manager.run(() => manager.taskAction('changePosition', [row.task.gid, 0, 'POS_SET'])), 'tb-btn-sm'));
      if (task.status === 'error') controls.push(button('重试',
        () => void manager.run(() => manager.retry(row.task)), 'tb-btn-sm'));
      controls.push(button(LIVE.has(task.status) ? '移除' : '清除记录', () => {
        const current = row.task;
        const live = LIVE.has(current.status);
        confirmAction(live ? '移除此任务？' : '清除这条下载记录？', `${taskName(current)} · 磁盘上的文件会保留。`,
          () => manager.taskAction(live ? 'remove' : 'removeDownloadResult', [current.gid]));
      }, 'tb-btn-sm tb-btn-ghost'));
      actions.replaceChildren(...controls);
      row.actionStatus = task.status;
    }
    for (const control of actions.children) {
      if (control.disabled === enabled) control.disabled = !enabled;
    }
  }

  function setMetric(key, value) {
    const node = metrics.get(key);
    if (node.textContent !== String(value)) node.textContent = value;
  }

  function paintTasks() {
    const stats = online() ? state.stats : {};
    setMetric('download', stats.downloadSpeed === undefined ? '—' : `${byteSize(stats.downloadSpeed)}/s`);
    setMetric('upload', stats.uploadSpeed === undefined ? '—' : `${byteSize(stats.uploadSpeed)}/s`);
    setMetric('active', stats.numActive ?? '—');
    setMetric('waiting', stats.numWaiting ?? '—');
    const query = search.value.trim().toLowerCase();
    const currentFilter = state.view.filter;
    const available = online() ? state.tasks : [];
    const shown = available.filter(task => matches(task, currentFilter, query));
    for (const [name, control] of filters) {
      control.setAttribute('aria-pressed', String(name === currentFilter));
      control.classList.toggle('tb-btn-primary', name === currentFilter);
    }
    pauseAll.disabled = !canAct() || !available.some(task => ['active', 'waiting'].includes(task.status));
    resumeAll.disabled = !canAct() || !Number(stats.numWaiting);
    purge.disabled = !canAct() || !Number(stats.numStopped);
    more.disabled = !canAct();
    moreWrap.hidden = !(Number(stats.numWaiting) > state.limit || Number(stats.numStopped) > state.limit);
    const visible = new Set(shown.map(task => task.gid));
    for (const [gid, row] of taskRows) {
      if (!visible.has(gid)) {
        row.node.remove();
        taskRows.delete(gid);
      }
    }
    for (const [index, task] of shown.entries()) {
      const row = taskRows.get(task.gid) ?? makeRow();
      taskRows.set(task.gid, row);
      updateRow(row, task);
      if (taskList.children[index] !== row.node) taskList.insertBefore(row.node, taskList.children[index] ?? null);
    }
    empty.hidden = shown.length > 0;
    if (!online()) empty.textContent = state.status === 'loading' || state.status === 'connecting' ? '正在读取引擎状态…' : '连接 aria2 引擎后即可添加和管理下载。';
    else empty.textContent = query || currentFilter !== 'all' ? '当前筛选没有任务。' : '队列为空，可通过「新建下载」添加链接或种子。';
  }

  function paint() {
    let modeValue = mode.value;
    if (draftConnection !== state.connection && state.status !== 'loading') {
      draftConnection = state.connection;
      modeValue = draftConnection.mode;
      port.value = draftConnection.port;
      endpoint.value = draftConnection.endpoint;
      secret.value = draftConnection.secret;
    }
    if (shownClient !== state.client) {
      shownClient = state.client;
      autoLoadedClient = undefined;
      clearOptions();
    }
    const text = online() ? `已连接 · ${isLocal() ? '本机引擎' : '已有 RPC'} · aria2 ${state.version}` : {
      loading: '正在读取设置…', connecting: '正在连接引擎…', idle: '引擎未启动', offline: 'RPC 未连接',
    }[state.status];
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle('tb-t-ok', online());
    const error = state.error || state.restoreError;
    const feedback = error || state.notice;
    if (note.textContent !== feedback) note.textContent = feedback;
    note.hidden = !note.textContent;
    note.className = error ? 'tb-t-bad' : 'tb-t-ok';
    const tasks = state.view.page === 'tasks';
    taskPage.hidden = !tasks;
    configPage.hidden = tasks;
    taskTab.classList.toggle('tb-btn-primary', tasks);
    configTab.classList.toggle('tb-btn-primary', !tasks);
    taskTab.setAttribute('aria-pressed', String(tasks));
    configTab.setAttribute('aria-pressed', String(!tasks));
    updateConnectionForm(modeValue);
    load.disabled = !canAct();
    if (!tasks && !online() && ready()) {
      const saved = manager.savedOptions();
      if (offlineOptions !== saved) {
        offlineOptions = saved;
        globalOptions = undefined;
        autoLoadedClient = undefined;
        renderOptions(saved, false);
      }
    } else if (online()) {
      offlineOptions = undefined;
    }
    if (!tasks && canAct() && !globalOptions && autoLoadedClient !== state.client) {
      autoLoadedClient = state.client;
      queueMicrotask(() => {
        if (root.isConnected && state.view.page === 'settings') void loadOptions();
      });
    }
    if (optionControls) {
      const { fields, controls, editable } = optionControls;
      fields.disabled = !editable || !canAct();
      for (const control of controls.values()) control.sync?.(control.value, fields.disabled);
    }
    refresh.hidden = !state.client;
    refresh.disabled = !ready();
    connect.hidden = online() || !tasks;
    connect.disabled = !ready();
    connect.textContent = isLocal() && !state.localRunning ? '启动本机引擎' : '重新连接';
    add.hidden = !tasks;
    add.disabled = !canAct();
    if (tasks) paintTasks();
  }

  return { root, paint, dispose: () => modal?.close() };
}

export default {
  manifest,
  activate(ctx) {
    let view;
    const manager = createManager(ctx, () => { if (view?.root.isConnected) view.paint(); });
    ctx.cleanup(() => {
      view?.dispose();
      view = undefined;
      return manager.dispose();
    });
    ctx.registerView('main', root => {
      view?.dispose();
      view = buildView(root, ctx, manager);
      view.paint();
      void manager.mount(() => Boolean(view?.root.isConnected));
    });
  },
};
