// Local RPC bridge to the page.
//
// Every order previously cost a CDP `Runtime.evaluate` round trip. The page now
// holds a socket to this process instead: Node writes a request, the page signs
// and fetches, and the answer comes straight back. Only the venue round trip
// remains.
import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';

const MD5 = `(function(){function m(s){function r(n,c){return n<<c|n>>>32-c}function a(x,y){var b=(x&65535)+(y&65535);return((x>>16)+(y>>16)+(b>>16)&65535)<<16|b&65535}
var hx='0123456789abcdef';function t(n){var s='';for(var i=0;i<4;i++)s+=hx.charAt(n>>i*8+4&15)+hx.charAt(n>>i*8&15);return s}
var bs=[];for(var i=0;i<s.length;i++){var c=s.charCodeAt(i);if(c<128)bs.push(c);else if(c<2048){bs.push(192|c>>6,128|c&63)}else{bs.push(224|c>>12,128|c>>6&63,128|c&63)}}
var bl=bs.length*8;bs.push(128);while(bs.length%64!=56)bs.push(0);for(var i=0;i<8;i++)bs.push(bl>>i*8&255);
var h0=1732584193,h1=-271733879,h2=-1732584194,h3=271733878;
for(var o=0;o<bs.length;o+=64){var w=[];for(var i=0;i<16;i++)w.push(bs[o+i*4]|bs[o+i*4+1]<<8|bs[o+i*4+2]<<16|bs[o+i*4+3]<<24);
var A=h0,B=h1,C=h2,D=h3,F,k;for(var i=0;i<64;i++){if(i<16){F=B&C|~B&D;k=i}else if(i<32){F=D&B|~D&C;k=5*i+1&15}else if(i<48){F=B^C^D;k=3*i+5&15}else{F=C^(B|~D);k=7*i&15}
var tmp=D;D=C;C=B;B=a(B,r(a(a(A,F),a(w[k],T[i])),S[i]));A=tmp}h0=a(h0,A);h1=a(h1,B);h2=a(h2,C);h3=a(h3,D)}
return t(h0)+t(h1)+t(h2)+t(h3)}var S=[7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
var T=[];for(var i=0;i<64;i++)T.push(Math.floor(Math.abs(Math.sin(i+1))*4294967296));return m})()`;

// Runs in the page: signs and fetches on request from this process.
export function pageBridgeScript({ port, gateway, vs, terminalCode, token, appVersion }) {
  return `(() => {
    const md5 = ${MD5};
    const gateway = ${JSON.stringify(gateway)};
    const state = { vs: ${JSON.stringify(vs)}, terminalCode: ${JSON.stringify(terminalCode)},
      token: ${JSON.stringify(token)}, appVersion: ${JSON.stringify(appVersion)} };
    let socket = null, id = 0;
    const pending = new Map();
    const connect = () => {
      socket = new WebSocket('ws://127.0.0.1:${port}');
      socket.addEventListener('open', () => { window.__weexBridgeReady = true; });
      socket.addEventListener('close', () => { window.__weexBridgeReady = false; setTimeout(connect, 1000); });
      socket.addEventListener('error', () => { try { socket.close(); } catch {} });
      socket.addEventListener('message', async event => {
        const request = JSON.parse(event.data);
        try {
          const ts = Date.now().toString();
          const response = await fetch(gateway + request.path, { method: request.method,
            headers: { 'Content-Type': 'application/json;charset=utf-8', 'X-Origin': location.origin,
              terminaltype: '1', vs: state.vs, appVersion: state.appVersion, bundleid: '',
              'X-TIMESTAMP': ts, 'X-SIG': md5('weex' + ts + state.vs + '1' + state.appVersion + state.terminalCode),
              terminalCode: state.terminalCode, 'U-TOKEN': state.token, language: 'en_US', locale: 'en_US',
              traceId: crypto.randomUUID() },
            ...(request.method === 'GET' ? {} : { body: JSON.stringify(request.body ?? {}) }) });
          const text = await response.text();
          socket.send(JSON.stringify({ id: request.id, status: response.status, text }));
        } catch (error) {
          socket.send(JSON.stringify({ id: request.id, status: 0, text: String(error.message) }));
        }
      });
    };
    window.__weexBridgeUpdate = next => Object.assign(state, next);
    window.__weexBridgeCall = (path, body, method) => new Promise(resolve => {
      const key = ++id;
      pending.set(key, resolve);
      socket.send(JSON.stringify({ id: key, path, body, method: method ?? 'POST' }));
    });
    connect();
  })()`;
}

export function startBridge({ port }) {
  const server = new WebSocketServer({ host: '127.0.0.1', port });
  const waiting = new Map();
  let peer = null;
  server.on('connection', socket => {
    peer = socket;
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      const resolve = waiting.get(message.id);
      if (resolve) { waiting.delete(message.id); resolve(message); }
    });
    socket.on('close', () => { if (peer === socket) peer = null; });
  });
  return {
    get ready() { return Boolean(peer); },
    async call(path, body, method = 'POST', timeoutMs = 15000) {
      if (!peer) throw Error('bridge_not_connected');
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(id); reject(Error('bridge_timeout')); }, timeoutMs);
        waiting.set(id, message => { clearTimeout(timer); resolve(message); });
        peer.send(JSON.stringify({ id, path, body, method }));
      });
    },
    close() { try { peer?.close(); } catch {} server.close(); },
  };
}
