/**
 * `event-bus` transport — the cross-window broadcast.
 *
 * The native event name determines which WebViews receive the envelope.
 * Each subscription listens on one route, never both.
 */

import { listen } from '@tauri-apps/api/event';
import * as Envelope from '../envelope.js';
import { descriptor } from '../registry.js';
import { ProtocolError, guard } from '../errors.js';
import { rpcTransport } from './rpc.js';

// Mirrors services/bus.rs. UTF-8 hex keeps punctuation and Unicode distinct
// within Tauri's restricted event-name alphabet.
function topicEvent(topic) {
  let name = Envelope.BROADCAST_EVENT + '/';
  for (const byte of new TextEncoder().encode(topic)) {
    name += byte.toString(16).padStart(2, '0');
  }
  return name;
}

export const eventBusTransport = {
  descriptor: descriptor('event-bus'),

  /** Fire-and-forget: resolves when the host has dispatched the event. */
  async publish({ pluginId, topic, payload = null }) {
    return rpcTransport.request({
      pluginId,
      svc: 'bus',
      act: 'publish',
      params: { topic, payload },
    });
  },

  /** RegExp and nullish topics opt this WebView into the legacy full bus. */
  async subscribe({ topic, onEvent }) {
    const pattern = topic instanceof RegExp ? new RegExp(topic) : null;
    const name = pattern || topic == null ? Envelope.BROADCAST_EVENT : topicEvent(topic);

    const unlisten = await listen(name, (event) => {
      const env = event?.payload;
      if (!env || env.kind !== Envelope.Kind.EVT) return;
      if (pattern) {
        pattern.lastIndex = 0;
        if (!pattern.test(env.topic ?? '')) return;
      } else if (topic != null && env.topic !== topic) return;
      try {
        Envelope.validate(env);
      } catch (e) {
        throw ProtocolError.protocol(`bad broadcast envelope: ${e?.message ?? e}`);
      }
      onEvent(env);
    });

    return { unsubscribe: unlisten };
  },
};

export { guard };
