// Opt-in real-engine regression. Pass an existing aria2c executable; no installs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createManager } from '../plugins/aria2/main.js';

const binary = process.argv[process.argv.indexOf('--exe') + 1];
assert.ok(process.argv.includes('--exe') && binary, 'usage: node scripts/check-aria2-recovery.mjs --exe path/to/aria2c');
const executable = resolve(binary);
await mkdir('output', { recursive: true });
const root = await mkdtemp(resolve('output', 'aria2-recovery-'));
const size = 8 * 1024 * 1024;
const chunk = Buffer.alloc(32 * 1024, 0x5a);
let fast = false;
const server = createServer((req, res) => {
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if(start >= size || end < start) { res.writeHead(416); res.end(); return; }
  res.writeHead(range ? 206 : 200, {
    'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ETag: '"toolkit-recovery"', ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size } : {}),
  });
  if(req.method === 'HEAD') { res.end(); return; }
  const stream = Readable.from((async function* () {
    for(let offset = start; offset <= end; offset += chunk.length) {
      await delay(fast ? 1 : 60);
      yield chunk.subarray(0, Math.min(chunk.length, end - offset + 1));
    }
  })());
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port + '/payload.bin';
const children = new Set();
const managers = new Set();
async function until(check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while(Date.now() < deadline) {
    const value = await check();
    if(value) return value;
    await delay(100);
  }
  throw Error('recovery condition timed out');
}
async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
async function context(directory) {
  await mkdir(directory, { recursive: true });
  let child;
  const storage = {
    async get(key) {
      try { return JSON.parse(await readFile(join(directory, key + '.json'), 'utf8')); }
      catch(error) { if(error.code === 'ENOENT') return null; throw error; }
    },
    async set(key, value) { await writeFile(join(directory, key + '.json'), JSON.stringify(value)); },
  };
  await storage.set('connection', { mode:'local', port:await freePort() });
  await storage.set('local-engine', {
    secret:'recovery-test-only', options:{ split:'1', 'file-allocation':'none', 'max-overall-download-limit':'256K' },
  });
  const ctx = {
    storage, log:{ warn: (...args) => console.error(...args) },
    paths:async () => ({ platform:process.platform === 'win32' ? 'windows' : process.platform, sep, pluginDataDir:directory, downloadsDir:directory }),
    sidecars:{
      list:async () => child && child.exitCode === null && child.signalCode === null ? [{key:'aria2-engine',pid:child.pid}] : [],
      async start({args}) {
        child = spawn(executable, [...args,'--enable-dht=false','--enable-dht6=false','--piece-length=1M'], {stdio:['ignore','ignore','pipe'],windowsHide:true});
        child.stderr.pipe(process.stderr);
        children.add(child);
        child.once('exit', () => children.delete(child));
        return {pid:child.pid,reused:false};
      },
      async stop() {
        if(!child || child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child,'exit');
        child.kill('SIGKILL');
        await exited;
      },
    },
  };
  return ctx;
}
async function start(ctx) {
  const manager = createManager(ctx, () => {});
  managers.add(manager);
  await manager.mount(() => false);
  await manager.connect(manager.state.connection);
  return manager;
}
async function activeTask(manager) {
  await manager.refresh(true);
  return manager.state.tasks.find(task => task.files?.[0]?.path.endsWith('active.bin'));
}
try {
  for(const crash of [false,true]) {
    fast = false;
    const directory = join(root,crash ? 'forced' : 'graceful');
    const ctx = await context(directory);
    let manager = await start(ctx);
    const options = await manager.online().call('getGlobalOption');
    assert.equal(options['auto-save-interval'],'10');
    assert.equal(options['save-session-interval'],'10');
    const gid = await manager.online().call('addUri', [[url],{out:'active.bin'}]);
    await until(async () => (await activeTask(manager))?.status === 'active');
    await manager.taskAction('pause', [gid]);
    await until(async () => (await activeTask(manager))?.status === 'paused');
    await manager.taskAction('unpause', [gid]);
    await manager.online().call('addUri', [[url + '?paused'],{out:'paused.bin',pause:'true'}]);
    const first = await until(async () => {
      const task = await activeTask(manager);
      return Number(task?.completedLength) > 1.2 * 1024 * 1024 && task;
    });
    if(crash) {
      const initial = (await stat(join(directory,'active.bin.aria2'))).mtimeMs;
      await until(async () => {
        const control = await stat(join(directory,'active.bin.aria2')).catch(() => null);
        const session = await readFile(join(directory,'aria2.session'),'utf8').catch(() => '');
        return control?.mtimeMs > initial + 1000 && session.includes(url);
      },15000);
      await ctx.sidecars.stop();
      await manager.dispose();
    } else {
      await manager.dispose();
    }
    assert.equal((await ctx.sidecars.list()).length,0);
    const session = await readFile(join(directory,'aria2.session'),'utf8');
    assert.ok(session.includes('active.bin') && session.includes('paused.bin'));
    assert.ok((await stat(join(directory,'active.bin.aria2'))).size > 0);
    manager = await start(ctx);
    const recovered = await until(async () => {
      const task = await activeTask(manager);
      return Number(task?.completedLength) > 0 && task;
    });
    assert.ok(Number(recovered.completedLength) < size);
    assert.ok(manager.state.tasks.some(task => task.files[0]?.path.endsWith('paused.bin') && task.status === 'paused'));
    fast = true;
    await manager.saveOptions({'max-overall-download-limit':'0'});
    await until(async () => (await activeTask(manager))?.status === 'complete',15000);
    const data = await readFile(join(directory,'active.bin'));
    assert.equal(data.length,size);
    assert.equal(createHash('sha256').update(data).digest('hex'),createHash('sha256').update(Buffer.alloc(size,0x5a)).digest('hex'));
    await manager.dispose();
    console.log(JSON.stringify({mode:crash?'forced-checkpoint':'graceful',before:first.completedLength,recovered:recovered.completedLength,queueRestored:true,contentVerified:true}));
  }
} finally {
  for(const child of children) child.kill('SIGKILL');
  for(const manager of managers) await manager.dispose().catch(() => {});
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
