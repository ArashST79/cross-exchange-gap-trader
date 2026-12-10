import { createOrderUpdates } from './order-updates.mjs';

const endpoint = 'wss://fstream.bitbase.com/ws/market?type=USER';

export function createDirectOrderStream(readListenKey, { Socket = WebSocket, clock = Date.now } = {}) {
  const orders = createOrderUpdates();
  const state = { connected: false, lastPongAt: null, lastOrderUpdateAt: null, updates: 0 };
  let running = false, socket, retry, heartbeat, connectTimeout, delay = 2000;

  function reconnect() {
    if (!running) return;
    retry = setTimeout(() => void connect(), delay).unref();
    delay = Math.min(30_000, delay * 2);
  }

  async function connect() {
    try {
      const result = await readListenKey();
      if (!running) return;
      const key = typeof result === 'string' ? result : result?.listenKey;
      if (typeof key !== 'string' || !key) throw Error('Bitbase listen key unavailable');
      const current = new Socket(endpoint);
      socket = current;
      const disconnect = () => {
        if (socket !== current) return;
        socket = null;
        state.connected = false;
        clearInterval(heartbeat);
        clearTimeout(connectTimeout);
        current.close();
        reconnect();
      };
      connectTimeout = setTimeout(disconnect, 8000).unref();
      current.addEventListener('open', () => {
        if (socket !== current) return;
        clearTimeout(connectTimeout);
        state.connected = true;
        state.lastPongAt = null;
        const openedAt = clock();
        try {
          current.send(JSON.stringify({ method: 'subscribe', params: ['order@' + key] }));
          current.send('ping');
        } catch { disconnect(); return; }
        heartbeat = setInterval(() => {
          if (clock() - (state.lastPongAt ?? openedAt) > 15_000) disconnect();
          else if (current.readyState === Socket.OPEN) {
            try { current.send('ping'); } catch { disconnect(); }
          }
        }, 5000).unref();
      });
      current.addEventListener('message', ({ data }) => {
        if (socket !== current || typeof data !== 'string') return;
        if (data === 'pong') { state.lastPongAt = clock(); delay = 2000; return; }
        const accepted = orders.receive({ response: { payloadData: data } });
        if (accepted) { state.updates += accepted; state.lastOrderUpdateAt = clock(); }
      });
      current.addEventListener('close', disconnect);
      current.addEventListener('error', disconnect);
    } catch { reconnect(); }
  }

  return {
    state, get: orders.get, waitForNew: orders.waitForNew,
    start() { if (!running) { running = true; void connect(); } },
    stop() {
      running = false;
      clearTimeout(retry);
      clearTimeout(connectTimeout);
      clearInterval(heartbeat);
      const current = socket;
      socket = null;
      state.connected = false;
      current?.close();
    },
  };
}
