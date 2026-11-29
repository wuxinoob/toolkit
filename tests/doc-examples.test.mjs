import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPluginSdk } from '../src/host/plugin-sdk.js';
import { Disposer } from '../src/host/disposer.js';
import { eventBusTransport } from '../src/protocol/transports/eventBus.js';
import { evt } from '../src/protocol/envelope.js';

test('the documented broadcast example awaits subscription and can unsubscribe through the real SDK', async () => {
  const doc = readFileSync(new URL('../docs/plugin-dev/api.md', import.meta.url), 'utf8');
  const section = doc.split('## 我要让两个窗口同步状态')[1].split('\n## ')[0];
  const example = section.match(/```js\s*([\s\S]*?)```/)[1];
  const original = { subscribe:eventBusTransport.subscribe, publish:eventBusTransport.publish };
  const listeners = new Set();
  const received = [];
  const scope = new Disposer();
  // Stub only transport delivery; SDK ownership, promises and hub routing run unchanged.
  eventBusTransport.subscribe = async ({onEvent}) => {
    listeners.add(onEvent);
    return {unsubscribe:() => listeners.delete(onEvent)};
  };
  eventBusTransport.publish = async ({topic,payload}) => {
    for (const listener of [...listeners]) listener(evt(topic,payload));
  };
  try {
    const ctx = createPluginSdk('doc.example', {id:'doc.example',permissions:['rpc:bus']}, scope);
    const AsyncFunction = (async function () {}).constructor;
    await new AsyncFunction('ctx','console',example)(ctx,{log:value => received.push(value)});
    assert.deepEqual(received,[{n:1}]);
    assert.equal(listeners.size,1,'only the pending once subscription remains');
    await scope.run();
    assert.equal(listeners.size,0,'scope disposal cancels the remaining subscription');
  } finally {
    await scope.run();
    Object.assign(eventBusTransport,original);
  }
});
