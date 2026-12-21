/**
 * MessageHub — the single front door for every kind of traffic.
 *
 * Plugins never pick a wire format by hand and never call a Tauri API. They
 * state WHAT they need; the hub resolves the scheme from the registry:
 *
 *   hub.request(...)    one control round trip           (scheme: rpc)
 *   hub.stream(...)     a host push stream               (scheme: channel-json | channel-raw)
 *   hub.sidecar(...)    talk to a plugin-shipped backend (scheme: stdio-line)
 *   hub.pty(...)        run a command-line subprocess    (scheme: pty-stream)
 *   hub.publish(...)    broadcast by topic               (scheme: event-bus)
 *   hub.subscribe(...)  receive broadcasts anywhere      (scheme: event-bus)
 *   hub.local(...)      same-window events, zero IPC     (scheme: in-process)
 *
 * Every one of those resolves to the SAME envelope type, so a consumer can be
 * written once and pointed at a different scheme when an experiment says so.
 */

import * as Envelope from './envelope.js';
import { Capability, assertSupports, describeSchemes, descriptor } from './registry.js';
import { ProtocolError } from './errors.js';
import { transport, transportIds } from './transports/index.js';

/**
 * Communication tracing — every message kind, not just RPC.
 *
 * ## Why it lives here and not in `request`
 *
 * The first version wrapped `request` only, so it showed `rpc` and nothing else.
 * That is a small fraction of what actually moves: streams push frames
 * continuously, events go out on two different schemes, and a `pty` or a
 * `sidecar` is a conversation, not a call. Debugging plugin communication with
 * an rpc-only trace is like reading one side of a phone call.
 *
 * Everything funnels through FOUR methods on this class, so wrapping those four
 * covers the whole message plane:
 *
 *   request()    -> rpc      request / response, with the outcome
 *   publish()    -> pub      outgoing event (either scheme)
 *   subscribe()  -> sub      subscription, plus every event ARRIVING
 *   stream()     -> open     stream open/close AND every frame
 *
 * `sidecar` / `pty` / `uplink` / `streamRaw` all call `stream()`, so they need
 * no separate wrapping — which is the payoff of the funnel.
 *
 * ## Line shape
 *
 *   rpc   -> my.plugin storage/get 3ms ok
 *   pub   -> my.plugin event-bus "my.topic" {…}
 *   sub   <- my.plugin event-bus "my.topic"
 *   evt   <- my.plugin in-process "my.topic" {…}
 *   open  -> my.plugin pty-stream ch=term provider=pty
 *   frame <- my.plugin pty-stream ch=term 48B
 *   end   <- my.plugin pty-stream ch=term
 *
 * `->` is the plugin sending, `<-` is it receiving.
 *
 * **The first name is the identity the CALLER CLAIMED**, not one the host
 * verified. That distinction is a known problem — see
 * `docs/COMMS-AUDIT-2026-09-23.md` — and printing the claimed name is exactly
 * what makes a forgery visible.
 *
 * ## Payloads
 *
 * Truncated to `PREVIEW` characters. A debug trace without content is useless
 * for "what did it actually send", but an unbounded one is a log flood (and a
 * place for a token to end up in a file). 80 characters answers "is this the
 * message I think it is" without either problem.
 */
let TRACE = false;
try {
  TRACE = globalThis.localStorage?.getItem('toolbox.traceRpc') === '1';
} catch {
  /* no localStorage (node --test) — tracing stays off */
}

/**
 * Where trace lines go.
 *
 * A sink, not a direct call: `hub` is the bottom of the stack and must not
 * import the boot path (that would be circular, and it would put a webview-side
 * concern inside the protocol layer). `boot.js` installs a sink that writes to
 * the debug log — the same shape as `setToastSink` in `store.js`: the lower
 * layer owns *when*, the shell owns *how*.
 */
let traceSink = (line) => console.info('[trace]', line);

export function setTraceSink(fn) {
  const previous = traceSink;
  traceSink = typeof fn === 'function' ? fn : (line) => console.info('[trace]', line);
  return previous;
}

/** Avoid a feedback loop: the sink writes through the gateway. */
const TRACE_EXEMPT = (svc, act) => svc === 'host' && act === 'write_debug_log';

/** How much of a payload to show. Enough to recognise, not enough to flood. */
const PREVIEW = 80;

/** A short, safe rendering of any payload. Never throws on a circular value. */
function preview(value) {
  if (value === undefined || value === null) return '';
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = '<unserialisable>';
  }
  if (text === undefined) return '';
  return text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text;
}

/**
 * One line, consistently shaped. `dir` is '->' (sending) or '<-' (receiving).
 *
 * **Never throws.** Tracing is an observer: a sink that fails (a full disk, a
 * plugin that swapped it for something broken) must not take down the call it
 * was observing. This bit was real — an unguarded `traceSink(...)` in
 * `subscribe` propagated out of `hub.subscribe`, so a bad sink broke
 * subscription itself.
 */
function trace(kind, dir, pluginId, detail, extra) {
  try {
    const tail = extra ? ` ${extra}` : '';
    traceSink(`${kind.padEnd(5)} ${dir} ${pluginId} ${detail}${tail}`.trimEnd());
  } catch {
    /* an observer must not become a participant */
  }
}

/**
 * Traffic meter — "which channel is flooding?" answered without a trace.
 *
 * ## Why this exists
 *
 * The app has twice gone dead with **no error anywhere on the JS side**: once
 * after a standby resume (a request that never settled) and once when a window
 * message queue filled up (`PostMessageW` → `ERROR_NOT_ENOUGH_QUOTA`,
 * 0x80070718), after which every IPC call is dropped silently. Both times the
 * only question that mattered was "who was producing so fast", and the only
 * tool available was `toolbox.traceRpc` — which writes **one gateway call per
 * frame** (`host/write_debug_log`), i.e. a trace that amplifies the very flood
 * it is meant to diagnose. That is not a diagnostic; it is a second producer.
 *
 * So this counts instead of logging: two increments per frame, a rate computed
 * once per window, and a single `console.warn` when a channel stays over
 * budget. A trace line per frame is ~1000× the cost of a counter, and a counter
 * answers the question.
 *
 * ## What the numbers mean
 *
 * Every frame costs the host's MAIN THREAD at least one `eval`, and a frame
 * over 1 KiB (raw) or 8 KiB (json) costs three hops (`eval` → synchronous
 * `Channel::fetch` → callback `eval`). At 10 000 queued messages Windows stops
 * accepting them. So the budget is in **frames/s**, not bytes/s — a 4 KiB
 * terminal frame and a 4 MiB screenshot frame cost the same order of magnitude,
 * and only one of them happens 100 times a second.
 *
 * The window is 5 s on purpose: a burst (opening a stream, a paste) averages
 * out and never warns; only a *sustained* rate does, which is what fills a
 * queue.
 */
const METER = {
  windowMs: 5_000,
  framesPerSec: 120,
  bytesPerSec: 4 << 20,
  quietMs: 30_000,
  maxKeys: 64,
};

/** key -> { frames, bytes, start, fps, bps, warnedAt } */
const meter = new Map();

/** Bytes in a frame's payload, for whichever shape the scheme delivered. */
function sizeOf(frame) {
  const p = frame?.p;
  if (p == null) return 0;
  if (typeof p === 'string') return p.length;
  return p.byteLength ?? p.length ?? 0;
}

function noteTraffic(key, bytes = 0) {
  const now = Date.now();
  let e = meter.get(key);
  if (!e) {
    // Bounded: a plugin that opens a stream per tick would otherwise leak one
    // counter per channel for the life of the window.
    if (meter.size >= METER.maxKeys) meter.clear();
    e = { frames: 0, bytes: 0, start: now, fps: 0, bps: 0, warnedAt: 0 };
    meter.set(key, e);
  }
  e.frames += 1;
  e.bytes += bytes;

  const span = now - e.start;
  if (span < METER.windowMs) return;

  // Snapshot, then restart the window. The snapshot is what the outage report
  // reads: by the time a watchdog notices, the flood has already stopped, and
  // the last COMPLETED window is the evidence.
  e.fps = (e.frames * 1000) / span;
  e.bps = (e.bytes * 1000) / span;
  e.frames = 0;
  e.bytes = 0;
  e.start = now;

  const over = e.fps > METER.framesPerSec || e.bps > METER.bytesPerSec;
  if (over && now - e.warnedAt > METER.quietMs) {
    e.warnedAt = now;
    // console only, deliberately: this must not depend on the gateway, because
    // the gateway is exactly what a flood breaks.
    console.warn(
      `[traffic] ${key}: ${Math.round(e.fps)} frames/s, ` +
        `${Math.round(e.bps / 1024)} KiB/s — every frame costs the host main thread ` +
        `at least one round trip; coalesce or slow down`,
    );
  }
}

/**
 * Current rates, highest first.
 *
 * A channel whose window has not completed yet is reported from its live
 * counters, so a burst that just filled the queue still shows up.
 */
export function trafficReport() {
  const now = Date.now();
  const out = [];
  for (const [key, e] of meter) {
    const span = now - e.start;
    const live = e.frames > 0 && span < METER.windowMs;
    const fps = live ? (e.frames * 1000) / Math.max(1, span) : e.fps;
    const bps = live ? (e.bytes * 1000) / Math.max(1, span) : e.bps;
    if (fps <= 0) continue;
    out.push({ key, framesPerSec: Math.round(fps), bytesPerSec: Math.round(bps) });
  }
  return out.sort((a, b) => b.framesPerSec - a.framesPerSec);
}

function reportUnlistenError(error) {
  console.warn('[bus] could not remove listener', error);
}

export class MessageHub {
  constructor() {
    /** `${pluginId}/${ch}` -> live stream handle, so a leak is visible. */
    this.streams = new Map();
    /**
     * Channels whose `open` is still awaiting.
     *
     * `streams` only gets the key AFTER the transport resolves, so two
     * concurrent opens of the same channel both passed the "already open" check
     * and both started — the second `set` silently replaced the first handle,
     * and the first poll loop kept running with nobody able to close it. When
     * the replacement was closed, the orphan reported the kill as an `exit`,
     * which every sidecar plugin reads as "the helper crashed".
     */
    this.opening = new Set();
    /**
     * Calls that have been sent and not answered yet: `{ key, at }`.
     *
     * Not a debugging nicety — it is the only place that can answer "what was
     * the UI waiting on when it stopped answering?" from inside the window.
     * `trafficReport` measures the volume of frames, which is a different
     * question, and the host's own `oldest` cannot say whether the call is
     * stuck in the host or its answer never came back.
     */
    this.pending = new Set();
    /** `${pluginId}` -> unsubscribe fns, torn down with the plugin. */
    this.subscriptions = new Map();
  }

  /**
   * Calls still unanswered after `minMs`, oldest first.
   *
   * Exposed for the liveness beacon: when the bridge stops answering, this is
   * what the page can still say about itself with no IPC at all.
   */
  stuckCalls(minMs = 10_000) {
    const now = Date.now();
    return [...this.pending]
      .map((c) => ({ key: c.key, ageMs: now - c.at }))
      .filter((c) => c.ageMs >= minMs)
      .sort((a, b) => b.ageMs - a.ageMs);
  }

  // ------------------------------ control plane ------------------------------

  /**
   * One request/response round trip through the gateway.
   * `opts.timeoutMs` bounds how long the CALLER waits (0 = forever); it cannot
   * cancel the host, which is why the timeout lives here and not in the envelope.
   */
  request(pluginId, svc, act, params = null, opts = {}) {
    // Registered before the call is issued, so a call that never settles is
    // visible as a stuck call instead of vanishing into a pending promise.
    const entry = { key: `${svc}/${act}`, at: Date.now() };
    this.pending.add(entry);
    let raw;
    try {
      raw = transport('rpc').request({ pluginId, svc, act, params, ...opts });
    } catch (e) {
      this.pending.delete(entry);
      throw e;
    }
    const settle = (fn) => (v) => {
      this.pending.delete(entry);
      return fn(v);
    };
    const p = raw.then(
      settle((v) => v),
      settle((e) => {
        throw e;
      }),
    );
    if (!TRACE || TRACE_EXEMPT(svc, act)) return p;

    const t0 = performance.now();
    return p.then(
      (res) => {
        trace('rpc', '->', pluginId, `${svc}/${act}`, `${Math.round(performance.now() - t0)}ms ok`);
        return res;
      },
      (err) => {
        // A denial arrives as a REJECTED promise carrying the service's own
        // message, so the outcome is the interesting half of the line.
        trace(
          'rpc',
          '->',
          pluginId,
          `${svc}/${act}`,
          `${Math.round(performance.now() - t0)}ms err: ${err?.message ?? err}`,
        );
        throw err;
      },
    );
  }

  /**
   * One request/response round trip whose ANSWER IS BYTES (`rpc-raw`).
   *
   * Same call shape as `request`, same permission, same timeout policy — the
   * only difference is the reply's codec. That is the point: a caller switches
   * between "give me the JSON" and "give me the bytes" without learning a
   * second API, and the scheme table (not the call site) decides the carrier.
   */
  requestBytes(pluginId, svc, act, params = null, opts = {}) {
    const p = transport('rpc-raw').request({ pluginId, svc, act, params, ...opts });
    if (!TRACE || TRACE_EXEMPT(svc, act)) return p;

    const t0 = performance.now();
    return p.then(
      (bytes) => {
        trace(
          'rpc',
          '->',
          pluginId,
          `${svc}/${act}`,
          `${Math.round(performance.now() - t0)}ms ok ${bytes.byteLength}B`,
        );
        return bytes;
      },
      (err) => {
        trace(
          'rpc',
          '->',
          pluginId,
          `${svc}/${act}`,
          `${Math.round(performance.now() - t0)}ms err: ${err?.message ?? err}`,
        );
        throw err;
      },
    );
  }

  /**
   * Point the trace somewhere else.
   *
   * Exposed as a METHOD (not just the module function) so it can be reached
   * from `window.__toolbox.hub` — otherwise verifying the trace means importing
   * the module a second time, which under Vite yields a DIFFERENT instance and
   * silently observes nothing. That cost an hour once; it will not again.
   */
  setTraceSink(fn) {
    return setTraceSink(fn);
  }

  /** Turn tracing on/off for this session. See `TRACE` above. */
  setTrace(on) {
    TRACE = !!on;
    try {
      globalThis.localStorage?.setItem('toolbox.traceRpc', TRACE ? '1' : '0');
    } catch {
      /* node --test */
    }
    return TRACE;
  }

  get tracing() {
    return TRACE;
  }

  // ------------------------------- data plane --------------------------------

  /**
   * Open a push stream over an explicit scheme. Callers normally use the
   * `sidecar()` / `pty()` helpers; this is the escape hatch for experiments.
   */
  async stream(
    pluginId,
    schemeId,
    { provider, ch, params = null, onFrame, onEnd, requires = Capability.PUSH } = {},
  ) {
    assertSupports(schemeId, requires);
    if (!ch) throw ProtocolError.protocol('stream requires a channel id');

    // Frames are the bulk of what moves in this app, and the rpc-only trace
    // showed none of them. Wrapping `onFrame` here catches every stream kind at
    // once, because sidecar / pty / uplink / streamRaw all come through here.
    //
    // The meter is UNCONDITIONAL (two increments), the trace is not: a channel
    // that floods is exactly the case where tracing would make things worse.
    const trafficKey = `${schemeId} ${pluginId}/${ch}`;
    const traceFrame = TRACE
      ? (frame) => {
          const bytes = sizeOf(frame);
          trace('frame', '<-', pluginId, `${schemeId} ch=${ch}`, bytes ? `${bytes}B` : '');
        }
      : null;
    const frameIn = (frame) => {
      noteTraffic(trafficKey, sizeOf(frame));
      traceFrame?.(frame);
      return onFrame?.(frame);
    };
    if (TRACE) trace('open', '->', pluginId, `${schemeId} ch=${ch}`, `provider=${provider}`);

    const key = `${pluginId}/${ch}`;
    if (this.streams.has(key) || this.opening.has(key)) {
      throw ProtocolError.protocol(`stream \`${key}\` is already open`);
    }
    this.opening.add(key);
    try {

    const t = transport(schemeId);
    // A fast producer can emit its terminal frame WHILE `open` is still
    // awaiting (a short-lived pty, a sidecar that exits immediately). Track
    // that, or the entry re-added below would leak forever.
    let settled = false;
    const finish = (env) => {
      settled = true;
      this.streams.delete(key);
      if (TRACE) trace('end', '<-', pluginId, `${schemeId} ch=${ch}`);
      onEnd?.(env);
    };
    const handle = await t.open({ pluginId, provider, ch, params, onFrame: frameIn, onEnd: finish });
    if (!settled) this.streams.set(key, handle);
    return handle;
    } finally {
      this.opening.delete(key);
    }
  }

  /** Talk to a helper executable shipped inside the plugin folder. */
  sidecar(pluginId, ch, { exe, args, pollMs, timeoutMs, hostRpc, onFrame, onEnd } = {}) {
    return this.stream(pluginId, 'stdio-line', {
      provider: 'sidecar',
      ch,
      params: { exe, args, pollMs, timeoutMs, hostRpc },
      onFrame,
      onEnd,
    });
  }

  /** Run a command-line subprocess in a pseudo-terminal. */
  /**
   * Open an UPLINK stream: the plugin pushes frames to a host-side sink.
   *
   * The handle has the same shape as every other stream (`send` / `close`),
   * plus `sendBatch` — which is the point: the old way to feed a backend was one
   * `rpc` per frame. See transports/channelIn.js for why the carrier is batched
   * invoke rather than a Channel.
   */
  uplink(pluginId, ch, { sink, params = null, onEnd } = {}) {
    return this.stream(pluginId, 'channel-in', {
      provider: 'plugin',
      ch,
      params: { sink, params },
      onEnd,
      requires: Capability.UPLINK,
    });
  }

  pty(pluginId, ch, { program, args, cwd, env, cols, rows, onFrame, onEnd } = {}) {
    return this.stream(pluginId, 'pty-stream', {
      provider: 'pty',
      ch,
      params: { program, args, cwd, env, cols, rows },
      onFrame,
      onEnd,
    });
  }

  /** Explicitly cancel a stream (also happens automatically on its terminal frame). */
  async close(pluginId, ch) {
    const key = `${pluginId}/${ch}`;
    const handle = this.streams.get(key);
    if (!handle) return false;
    await handle.close?.();
    this.streams.delete(key);
    return true;
  }

  /** Live endpoints the host knows about — sidecars, streams and ptys alike. */
  sessions(pluginId) {
    return this.request(pluginId, 'host', 'sessions');
  }

  /**
   * Frame/event rates per channel, highest first.
   *
   * Exposed so the boot watchdog can put the busiest producer into `debug.log`
   * when the bridge stops answering: "the UI is dead" and "channel X was doing
   * 400 frames/s" are the two halves of one report, and the second half is the
   * one that says what to fix.
   */
  trafficReport() {
    return trafficReport();
  }

  // ------------------------------- broadcast ---------------------------------

  /**
   * Publish by topic. `scheme` defaults to the cross-window bus; pass
   * 'in-process' when the message genuinely cannot leave this window.
   */
  publish(pluginId, topic, payload = null, { scheme = 'event-bus' } = {}) {
    if (TRACE) trace('pub', '->', pluginId, `${scheme} "${topic}"`, preview(payload));
    return transport(scheme).publish({ pluginId, topic, payload });
  }

  /**
   * Subscribe. Defaults to the cross-window bus so the same code works in the
   * main window and in a secondary window.
   */
  async subscribe(pluginId, topic, onEvent, { scheme = 'event-bus', once = false } = {}) {
    assertSupports(scheme, Capability.PUSH);
    const trafficKey = `${scheme} "${topic}"`;

    // A listener can fire or its owner can go away while listen() is pending.
    // Detach synchronously, then release the native registration exactly once.
    const owned = this.subscriptions.get(pluginId) ?? new Set();
    this.subscriptions.set(pluginId, owned);
    let sub;
    const off = async () => {
      if (!owned.delete(off)) return;
      if (!owned.size) this.subscriptions.delete(pluginId);
      onEvent = null;
      return sub?.unsubscribe();
    };
    owned.add(off);

    // The arrival side. Wrapping the callback here is the only place that sees
    // EVERY delivery on EVERY scheme; the alternative is one trace point per
    // transport, which is exactly the duplication the funnel avoids.
    //
    // `in-process` hands the raw payload while `event-bus` hands the whole
    // envelope (a known inconsistency — see the audit). The preview tolerates
    // both: `delivered?.p ?? delivered` reads correctly either way.
    // `in-process` never leaves this window, so it costs no IPC and is not
    // metered: a same-window event storm is a plugin's own CPU, not a queue
    // that can kill the bridge.
    const wrapped = (delivered) => {
      if (!owned.has(off)) return;
      const callback = onEvent;
      if (once) void off().catch(reportUnlistenError);
      if (scheme !== 'in-process') noteTraffic(trafficKey);
      if (TRACE) {
        trace('evt', '<-', pluginId, `${scheme} "${topic}"`, preview(delivered?.p ?? delivered));
      }
      return callback?.(delivered);
    };

    try {
      sub = await transport(scheme).subscribe({ pluginId, topic, onEvent: wrapped });
    } catch (error) {
      await off();
      throw error;
    }
    if (!owned.has(off)) await sub.unsubscribe();
    if (TRACE) trace('sub', '<-', pluginId, `${scheme} "${topic}"`);
    return off;
  }

  /** Same-window, zero-IPC event (a thin alias that makes the intent explicit). */
  local(pluginId, topic, onEvent) {
    return this.subscribe(pluginId, topic, onEvent, { scheme: 'in-process' });
  }

  /**
   * Subscribe for exactly one delivery. Same signature as `subscribe`, so a
   * caller can swap between them — and between schemes — without changing shape.
   */
  once(pluginId, topic, onEvent, { scheme = 'event-bus' } = {}) {
    return this.subscribe(pluginId, topic, onEvent, { scheme, once: true });
  }

  /**
   * What the host supports: protocol version, every service with its actions,
   * and the stream providers (from the native side) plus the scheme table (from
   * here). This is the negotiation surface — a plugin asks what exists instead
   * of discovering the surface by failing.
   */
  async schema(pluginId) {
    const host = await this.request(pluginId, 'host', 'schema');
    return { ...host, schemes: describeSchemes(), transports: transportIds() };
  }

  /** Drop every subscription a plugin registered. */
  dropSubscriptions(pluginId) {
    for (const off of this.subscriptions.get(pluginId) ?? []) {
      void off().catch(reportUnlistenError);
    }
  }

  // ------------------------------ introspection -------------------------------

  /** The scheme table, for the diagnostics view. */
  schemes() {
    return describeSchemes();
  }

  /** Descriptor of the scheme a given helper would use (used by tests/docs). */
  schemeFor(kind) {
    const map = {
      request: 'rpc',
      sidecar: 'stdio-line',
      pty: 'pty-stream',
      broadcast: 'event-bus',
      local: 'in-process',
    };
    return descriptor(map[kind] ?? kind);
  }

  openStreamKeys() {
    return [...this.streams.keys()];
  }

  transports() {
    return transportIds();
  }
}

export const hub = new MessageHub();
export { Envelope, ProtocolError };
