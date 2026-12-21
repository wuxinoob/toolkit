import test from 'node:test';
import assert from 'node:assert/strict';
import { createShutdownClient } from '../src/host/shutdown.js';

function fixture(prepare, pending = null) {
  let listener;
  const acknowledgements = [];
  const errors = [];
  const client = createShutdownClient({
    prepare,
    listen: async (event, handler) => {
      assert.equal(event, 'host:prepare-exit');
      listener = handler;
    },
    invoke: async (command, params) => {
      if (command === 'host_shutdown_pending') return pending;
      assert.equal(command, 'host_shutdown_complete');
      acknowledgements.push(params.id);
    },
    report: (...error) => errors.push(error),
  });
  return { client, acknowledgements, errors, event: payload => listener({ payload }) };
}

for (const reason of ['exit', 'restart']) {
  test(reason + ' waits for preparation and acknowledges once', async () => {
    let save;
    let calls = 0;
    const f = fixture(() => { calls++; return new Promise(resolve => { save = resolve; }); });
    await f.client.install();
    f.event({ id: 7, reason });
    f.event({ id: 7, reason });
    assert.equal(calls, 1);
    assert.deepEqual(f.acknowledgements, []);
    save();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.acknowledgements, [7]);
  });
}

test('preparation failures still acknowledge completion', async () => {
  const f = fixture(async () => { throw Error('cannot save'); });
  await f.client.install();
  f.event({ id: 3 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.errors.length, 1);
  assert.deepEqual(f.acknowledgements, [3]);
});

test('early quit is read after subscription; hiding/reload alone never prepares', async () => {
  let calls = 0;
  const normal = fixture(() => calls++);
  await normal.client.install();
  await normal.client.install();
  assert.equal(calls, 0);
  const early = fixture(() => calls++, { id: 12, reason: 'exit' });
  await early.client.install();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(early.acknowledgements, [12]);
});

test('a stalled preparation sends no false acknowledgement (native timeout owns exit)', async () => {
  const f = fixture(() => new Promise(() => {}));
  await f.client.install();
  f.event({ id: 4 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.client.preparing, true);
  assert.deepEqual(f.acknowledgements, []);
});
