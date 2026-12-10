// Run the Weex stack: depth feed -> signal side -> live runner (IOC market orders).
import { createWeexAdapter } from '../src/weex/adapter.mjs';
import { startWeexFeed } from '../src/weex/feed.mjs';
import { startWeexPaper } from '../src/weex/paper-runner.mjs';
import { createWeexLive } from '../src/weex/live-runner.mjs';
import { startBridge, pageBridgeScript } from '../src/weex/bridge.mjs';

const bridgeServer = startBridge({ port: 8796 });
const bridge = {
  get ready() { return bridgeServer.ready; },
  call: (...args) => bridgeServer.call(...args),
  script: options => pageBridgeScript({ port: 8796, gateway: 'https://http-gateway2.janapw.com', appVersion: '2.0.2', ...options }),
};

const adapter = createWeexAdapter({ directory: 'journals/weex', bridge });
const live = createWeexLive(adapter, {}, { directory: 'journals/weex' });
await adapter.attestation();
await adapter.installBridge();
const feed = await startWeexFeed(adapter, { log: message => console.log('feed', message) });

const paper = startWeexPaper(adapter, feed, {
  onCandidate: entry => {
    console.log('candidate', entry.symbol, entry.side, Math.round(entry.gapBps));
    // buy/sell -> long/short for the runner
    const side = entry.side === 'buy' ? 'long' : 'short';
    live.candidate({ ...entry, side, leverage: 50 }).catch(error => console.log('candidate_failed', error.message));
  },
});

await paper.start();
console.log('paper: pairs', paper.state.pairs, 'threshold', paper.state.thresholdBps);

// Their edge fails CORS preflight in bursts; wait it out rather than dying.
const retry = async (fn, attempts = 12) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await fn(); } catch (error) {
      if (attempt === attempts - 1) throw error;
      await new Promise(r => setTimeout(r, 2000));
    }
  }
};
const status = await retry(() => adapter.status());
console.log('account', JSON.stringify({ balance: status.availableMargin, positions: status.positions }));
if (status.positions === 0 && status.availableMargin > 0) {
  await retry(() => live.start(), 3);
  console.log('live', live.state.status);
}

setInterval(async () => {
  const state = await adapter.status().catch(() => null);
  console.log('tick', JSON.stringify({ weex: paper.state.weexBookPairs, bin: paper.state.binanceBookPairs,
    eval: paper.state.evaluated, cand: paper.state.candidates, err: paper.state.lastError, live: live.state.status, reason: live.state.lastReason,
    balance: state?.availableMargin, positions: state?.positions }));
}, 30000);

process.on('SIGINT', async () => { paper.stop(); await feed.close(); await live.stop(); await adapter.close(); process.exit(0); });





