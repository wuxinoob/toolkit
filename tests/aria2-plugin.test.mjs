import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import plugin, { createAria2Rpc, createManager, encodeMetadata, localArguments, normalizeEndpoint, parseLinks, taskOverrides } from '../plugins/aria2/main.js';

test('aria2 plugin registers the view declared by its Toolkit manifest', async () => {
  const manifest = JSON.parse(await readFile(new URL('../plugins/aria2/plugin.json', import.meta.url), 'utf8'));
  const views = [];
  plugin.activate({ registerView: name => views.push(name), cleanup: () => {} });
  assert.equal(manifest.id, plugin.manifest.id);
  assert.equal(manifest.name, plugin.manifest.name);
  assert.equal(manifest.version, plugin.manifest.version);
  assert.deepEqual(views, manifest.contributes.views.map(view => view.id));
});

test('aria2 batches authenticate each method and match responses by request ID', async () => {
  const client = createAria2Rpc('https://aria2.example/jsonrpc', 'secret', undefined, async (url, request) => {
    assert.equal(url, 'https://aria2.example/jsonrpc');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    const calls = JSON.parse(request.body);
    assert.deepEqual(calls.map(call => call.params), [['token:secret'], ['token:secret', 0, 50]]);
    return Response.json(calls.reverse().map(call => ({ jsonrpc: '2.0', id: call.id, result: call.method })));
  });
  assert.deepEqual(await client.batch([['getGlobalStat'], ['tellWaiting', 0, 50]]), ['aria2.getGlobalStat', 'aria2.tellWaiting']);
});

test('aria2 exposes RPC errors regardless of the HTTP status', async () => {
  const client = createAria2Rpc('http://127.0.0.1:6800/jsonrpc', '', undefined, async (_, request) => {
    const call = JSON.parse(request.body);
    return Response.json({ jsonrpc: '2.0', id: call.id, error: { code: 1, message: 'Unauthorized' } }, { status: 400 });
  });
  await assert.rejects(client.call('getVersion'), /Unauthorized/);
});

test('aria2 distinguishes independent downloads, mirrors and imported metadata', () => {
  const first = 'https://example.org/file';
  const mirror = 'https://other.example/file';
  const magnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';
  assert.deepEqual(parseLinks(`${first}\r\n${first}\n${magnet}`), [[first], [magnet]]);
  assert.deepEqual(parseLinks(`${first}\n${mirror}`, true), [[first, mirror]]);
  assert.throws(() => parseLinks(magnet, true), /磁力链接/);
  assert.throws(() => parseLinks('file:///C:/user.txt'), /链接格式/);
  assert.equal(encodeMetadata(Uint8Array.of(0, 77, 139, 255)), 'AE2L/w==');
});

test('aria2 reopens a saved queue without permitting settings to override its loopback RPC', () => {
  const connection = { port: 16800 };
  const local = { secret: 'secret', options: { split: '6', 'rpc-listen-all': 'true' } };
  const paths = { pluginDataDir: 'C:\\Toolkit Data\\aria2.downloads', downloadsDir: 'D:\\下载', sep: '\\' };
  const fresh = localArguments(connection, local, paths);
  assert.ok(fresh.includes('--dir=D:\\下载'));
  assert.ok(fresh.includes('--split=6'));
  assert.ok(fresh.includes('--rpc-listen-all=false'));
  assert.ok(fresh.includes('--save-session-interval=10'));
  assert.ok(fresh.includes('--auto-save-interval=10'));
  assert.ok(!fresh.includes('--rpc-listen-all=true'));
  assert.ok(!fresh.some(arg => arg.startsWith('--input-file=')));
  const resumed = localArguments(connection, { ...local, hasSession: true }, paths);
  assert.ok(resumed.includes(`--input-file=${paths.pluginDataDir}\\aria2.session`));
  assert.equal(normalizeEndpoint('http://127.0.0.1:6800'), 'http://127.0.0.1:6800/jsonrpc');
  assert.equal(normalizeEndpoint('https://aria2.example/rpc'), 'https://aria2.example/rpc');
  assert.throws(() => normalizeEndpoint('https://user:secret@aria2.example/rpc'));
});

test('aria2 prefilled fields inherit current engine settings until edited', () => {
  const defaults = { dir: 'D:\\下载', split: '6', 'max-download-limit': '0', pause: 'true', 'user-agent': 'aria2/1.37.0' };
  assert.deepEqual(taskOverrides(defaults, { ...defaults, pause: true, 'pause-metadata': false }), {});
  assert.deepEqual(taskOverrides(defaults, { dir: '', split: ' 8 ', 'max-download-limit': '0', pause: false, 'user-agent': '' }, 'file.bin'), {
    split: '8', pause: 'false', out: 'file.bin',
  });
});

test('aria2 reloads saved local options and view preferences from Toolkit storage', async () => {
  const data = new Map([['local-engine', { secret: 'engine-secret', options: { split: '8', 'file-allocation': 'none' } }]]);
  const ctx = {
    storage: { get: async key => data.get(key), set: async (key, value) => data.set(key, value) },
    sidecars: { list: async () => [] },
  };
  const manager = createManager(ctx, () => {});
  await manager.mount(() => false);
  manager.saveView({ page: 'settings' });
  manager.saveView({ filter: 'waiting', advanced: true });
  await manager.dispose();
  const restarted = createManager(ctx, () => {});
  try {
    await restarted.mount(() => false);
    assert.equal(restarted.state.status, 'idle');
    assert.deepEqual(restarted.savedOptions(), { split: '8', 'file-allocation': 'none' });
    assert.deepEqual(restarted.state.view, { page: 'settings', filter: 'waiting', advanced: true });
  } finally { await restarted.dispose(); }
});

test('aria2 persists explicit remote options and restores them once per backend session', async t => {
  const endpoint = 'http://127.0.0.1:6800/jsonrpc';
  const data = new Map([['connection', { mode: 'remote', endpoint, secret: 'secret' }]]);
  const ctx = {
    storage: { get: async key => data.get(key), set: async (key, value) => data.set(key, value) },
    sidecars: { list: async () => [] },
  };
  let sessionId = 'session-one';
  let effective = { split: '5', 'max-concurrent-downloads': '3' };
  const mutations = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(url, endpoint);
    const handle = ({ jsonrpc, id, method, params }) => {
      assert.equal(params[0], 'token:secret');
      if (method === 'aria2.changeGlobalOption') {
        mutations.push(params[1]);
        Object.assign(effective, params[1]);
      }
      const results = {
        'aria2.getVersion': { version: '1.37.0' }, 'aria2.getSessionInfo': { sessionId },
        'aria2.getGlobalOption': effective, 'aria2.getGlobalStat': {},
        'aria2.tellActive': [], 'aria2.tellWaiting': [], 'aria2.tellStopped': [], 'aria2.changeGlobalOption': 'OK',
      };
      return { id, jsonrpc, result: results[method] };
    };
    const sent = JSON.parse(body);
    return Response.json(Array.isArray(sent) ? sent.map(handle) : handle(sent));
  });
  const initial = createManager(ctx, () => {});
  try {
    await initial.mount(() => false);
    await initial.saveOptions({ split: '8' });
    await initial.refresh();
    assert.deepEqual(data.get('remote-engine-options'), { [endpoint]: { split: '8' } });
    assert.equal(mutations.length, 1);
  } finally { await initial.dispose(); }
  const restarted = createManager(ctx, () => {});
  try {
    await restarted.mount(() => false);
    assert.equal(mutations.length, 2);
    sessionId = 'session-two';
    effective = { split: '5', 'max-concurrent-downloads': '9' };
    await restarted.refresh();
    await restarted.refresh();
    assert.deepEqual(effective, { split: '8', 'max-concurrent-downloads': '9' });
    assert.equal(mutations.length, 3);
    assert.deepEqual(restarted.savedOptions({ mode: 'remote', endpoint: 'http://localhost:6801/jsonrpc' }), {});
  } finally { await restarted.dispose(); }
});

function shutdownContext({ mode = 'local', owned = true, failWrite = false } = {}) {
  const data = new Map([
    ['connection', { mode, port: 17789, endpoint:'https://remote.example/jsonrpc',secret:'remote-secret' }],
    ['local-engine', { secret:'owned-secret',hasSession:true,options:{split:'6'} }],
  ]);
  const calls = [];
  const state = { owned, failWrite, forced:0 };
  const ctx = {
    storage:{
      get:async key => data.get(key),
      set:async (key,value) => {
        if(state.failWrite) throw Error('disk');
        data.set(key,structuredClone(value));
      },
    },
    sidecars:{
      list:async () => state.owned ? [{key:'aria2-engine'}] : [],
      stop:async () => { state.forced++; state.owned=false; },
    },
    log:{ warn:() => {} },
  };
  return {ctx,data,calls,state};
}

test('cleanup without mounting saves and stops only the owned local engine, once', async t => {
  const f = shutdownContext({mode:'remote'});
  t.mock.method(globalThis,'fetch',async (url,{body}) => {
    assert.equal(url,'http://127.0.0.1:17789/jsonrpc');
    const request=JSON.parse(body);
    assert.equal(request.params[0],'token:owned-secret');
    f.calls.push(request.method);
    if(request.method==='aria2.shutdown') f.state.owned=false;
    return Response.json({id:request.id,jsonrpc:'2.0',result:'OK'});
  });
  const manager=createManager(f.ctx,()=>{});
  const first=manager.dispose();
  assert.equal(manager.dispose(),first);
  await first;
  assert.deepEqual(f.calls,['aria2.saveSession','aria2.shutdown']);
  assert.equal(f.state.forced,0);
});

test('a saveSession failure does not skip graceful shutdown', async t => {
  const f=shutdownContext();
  t.mock.method(globalThis,'fetch',async (_,{body}) => {
    const request=JSON.parse(body);
    f.calls.push(request.method);
    if(request.method==='aria2.shutdown') f.state.owned=false;
    return Response.json({id:request.id,jsonrpc:'2.0',
      ...(request.method==='aria2.saveSession' ? {error:{message:'disk'}} : {result:'OK'})});
  });
  await createManager(f.ctx,()=>{}).dispose();
  assert.deepEqual(f.calls,['aria2.saveSession','aria2.shutdown']);
});

test('remote-only cleanup never sends shutdown to the remote RPC', async t => {
  const f=shutdownContext({mode:'remote',owned:false});
  t.mock.method(globalThis,'fetch',async () => { throw Error('remote must not be contacted'); });
  await createManager(f.ctx,()=>{}).dispose();
  assert.equal(f.state.forced,0);
});

test('cleanup retries only already applied options whose storage write failed', async () => {
  const f=shutdownContext({owned:false});
  const manager=createManager(f.ctx,()=>{});
  await manager.mount(()=>false);
  manager.state.status='online';
  manager.state.client={call:async () => ({split:'8'})};
  f.state.failWrite=true;
  await assert.rejects(manager.saveOptions({split:'8'}),/已应用新配置/);
  const untouchedDraft={split:'99'};
  f.state.failWrite=false;
  await manager.dispose();
  assert.equal(f.data.get('local-engine').options.split,'8');
  assert.equal(untouchedDraft.split,'99');
});

test('unresponsive owned RPC returns at the shared shutdown deadline', async t => {
  const f=shutdownContext();
  t.mock.method(globalThis,'fetch',async (_,{signal}) => new Promise((_,reject) => {
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const manager=createManager(f.ctx,()=>{});
  const started=Date.now();
  await assert.rejects(manager.stop(false,Date.now()+50),/超时/);
  assert.ok(Date.now()-started<1000);
  assert.equal(f.state.forced,0);
  f.state.owned=false;
  await manager.dispose();
});

test('an occupied engine port cannot redirect or stop an existing download queue', async t => {
  const f = shutdownContext();
  const manager = createManager(f.ctx, () => {});
  t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected RPC'); });
  const task = { gid: 'existing', status: 'paused' };
  manager.state.tasks = [task];
  await assert.rejects(manager.connect({mode:'remote', endpoint:'http://127.0.0.1:4567/jsonrpc'}), /请先停止/);
  await assert.rejects(manager.connect({mode:'local', port:17790}), /请先停止/);
  assert.deepEqual(manager.state.tasks, [task]);
  assert.equal(f.state.forced, 0);
  f.state.owned = false;
  await manager.dispose();
});
