/** Main-page adapter; native code owns the total deadline and final exit. */
export function createShutdownClient({ listen, invoke, prepare, report = console.warn }) {
  let installation;
  let work;
  const handle = (request) => {
    if (work) return work;
    work = (async () => {
      try { await prepare(); }
      catch (error) { report('[shutdown] plugin preparation failed', error); }
      finally {
        try { await invoke('host_shutdown_complete', { id: request.id }); }
        catch (error) { report('[shutdown] acknowledgement failed', error); }
      }
    })();
    return work;
  };
  return {
    get preparing() { return Boolean(work); },
    install() {
      return installation ??= (async () => {
        await listen('host:prepare-exit', ({ payload }) => { void handle(payload); });
        // Cover a quit request made before this page installed its listener.
        const pending = await invoke('host_shutdown_pending');
        if (pending) void handle(pending);
      })();
    },
  };
}
