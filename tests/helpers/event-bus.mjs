import assert from 'node:assert/strict';

// Model Tauri's event-name filter before invoking any JS callback. Encode
// independently of the transport, with the same vectors as host-checks.rs.
export function mockBus(callbacks) {
  const listeners = new Map();
  let sequence = 0;
  function invoke(cmd, args) {
    if (cmd === 'plugin:event|listen') {
      listeners.set(++sequence, args);
      return sequence;
    }
    if (cmd === 'plugin:event|unlisten') {
      assert.equal(listeners.get(args.eventId)?.event, args.event);
      listeners.delete(args.eventId);
      return;
    }
    throw new Error(`unexpected invoke: ${cmd}`);
  }
  function emit(payload) {
    const delivered = [];
    for (const event of ['ump://evt/' + Buffer.from(payload.topic).toString('hex'), 'ump://evt']) {
      for (const [id, listener] of [...listeners]) {
        if (listener.event !== event) continue;
        delivered.push(id);
        callbacks.get(listener.handler)({ event, id, payload });
      }
    }
    return delivered;
  }
  return { invoke, emit, listeners };
}
