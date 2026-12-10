// Bounded, non-blocking snapshot publisher.
// One message in flight. A slow worker drops intermediate snapshots instead of
// delaying the market or dispatch loop. This module is the only dashboard-facing
// code the live runner imports.
export function createPublisher({ workerFactory, metadata = {}, onWarning = () => {} }) {
  let worker = null;
  let online = false;
  let busy = false;
  let warnings = [];
  const warn = message => {
    warnings.push(message);
    if (warnings.length > 5) warnings.shift();
    try { onWarning(message); } catch { /* diagnostics never interrupt execution */ }
  };
  try {
    worker = workerFactory();
    online = true;
    worker.on('message', () => { busy = false; });
    worker.on('error', () => { online = false; busy = false; warn('Live status publisher error'); });
    worker.on('exit', () => { online = false; busy = false; warn('Live status publisher stopped'); });
  } catch {
    online = false;
    warn('Live status publisher unavailable');
  }
  let sent = 0;
  let dropped = 0;
  return {
    get online() { return online; },
    get stats() { return { sent, dropped, warnings: [...warnings] }; },
    offer(payload) {
      if (!online || busy || !worker) { dropped++; return { accepted: false, reason: 'busy' }; }
      busy = true;
      try {
        worker.postMessage({ metadata, payload });
        sent++;
        return { accepted: true };
      } catch {
        busy = false;
        online = false;
        warn('Live status publish failed');
        return { accepted: false, reason: 'failed' };
      }
    },
    async close() {
      online = false;
      await Promise.resolve(worker?.terminate?.()).catch(() => {});
      worker = null;
    },
  };
}
