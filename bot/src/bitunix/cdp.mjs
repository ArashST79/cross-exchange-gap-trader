
import { writeFileSync } from 'node:fs';
export async function connect(port = 18801, { trackEvents = true } = {}) {
  const v = await fetch('http://127.0.0.1:' + port + '/json/version').then(r => r.json());
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  let id = 0; const pend = new Map(); const events = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id) {
      const q = pend.get(m.id);
      if (q) {
        pend.delete(m.id);
        clearTimeout(q.timer);
        if (m.error) q.reject(Error(JSON.stringify(m.error).slice(0, 200)));
        else q.resolve(m.result);
      }
    } else if (trackEvents) events.push(m);
  };
  await new Promise((res, rej) => {
    const timer = setTimeout(() => { ws.close(); rej(Error('ws timeout')); }, 8000);
    ws.onopen = () => { clearTimeout(timer); res(); };
    ws.onerror = () => { clearTimeout(timer); rej(Error('ws error')); };
    ws.onclose = () => { clearTimeout(timer); rej(Error('ws closed during connection')); };
  });
  ws.onclose = () => {
    for (const q of pend.values()) {
      clearTimeout(q.timer);
      q.reject(Error('browser CDP connection closed'));
    }
    pend.clear();
  };
  const raw = (method, params = {}, sessionId, tmo = 25000) => {
    const i = ++id;
    return new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) { rej(Error('browser CDP connection unavailable')); return; }
      const timer = setTimeout(() => { pend.delete(i); rej(Error('t/o ' + method)); }, tmo);
      pend.set(i, { resolve: res, reject: rej, timer });
      try {
        ws.send(JSON.stringify({ id: i, method, params, sessionId }));
      } catch (error) {
        pend.delete(i);
        clearTimeout(timer);
        rej(error);
      }
    });
  };
  let sessionId = null, targetId = null;
  async function attachPage(origin = 'https://www.bitunix.com') {
    const tg = await raw('Target.getTargets');
    const p = tg.targetInfos.find(t => {
      if (t.type !== 'page') return false;
      try { return new URL(t.url).origin === origin; } catch { return false; }
    });
    if (!p) throw Error('no page at ' + origin);
    targetId = p.targetId;
    sessionId = (await raw('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    return p.url;
  }
  const send = (m, p, tmo) => raw(m, p, sessionId, tmo);
  const evaluate = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r.exceptionDetails) throw Error('eval: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text || 'unknown').slice(0, 300));
    return r.result.value;
  };
  const click = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const typeText = async (t) => { await send('Input.insertText', { text: t }); };
  const netOn = () => send('Network.enable', {});
  return { ws, raw, send, evaluate, click, typeText, attachPage, events, netOn, meta: () => ({ targetId, sessionId }), close: () => ws.close() };
}
export const save = (f, o) => writeFileSync(f, JSON.stringify(o, null, 1));
export const sleep = ms => new Promise(r => setTimeout(r, ms));
