import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { CdpSession } from '../src/bitbase/cdp-session.mjs';
import { validPort } from './start.mjs';

const port = validPort(process.env.DARKEX_CDP_PORT ?? 18802);
if (existsSync(new URL('../runtime/darkex-micro-' + port + '.lock', import.meta.url))) {
  throw Error('This probe reloads the page. A Darkex session holds the lock.');
}
const origin = 'https://www.darkex.com';
const hosts = new Set(['api.darkex.com', 'api-orderbook-1.darkex.com', 'socket.darkex.com']);
const accountPaths = new Set(['/user/me', '/order/futures/getallopenorder', '/wallet/get',
  '/orderbook/futures/init', '/GlobalHub/negotiate']);
const cdp = new CdpSession({ host: '127.0.0.1', port });
try {
  await cdp.connect({ discover: async ({ host, port }) => {
    const response = await fetch('http://' + host + ':' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    });
    const pages = await response.json();
    const tab = pages.find(page => page.type === 'page' &&
      new URL(page.url).origin === origin && /\/futures\/[^/]+/.test(new URL(page.url).pathname));
    if (!tab) throw Error('Open the dedicated Darkex futures tab first.');
    return [tab];
  } });
  const requests = new Map(), endpoints = new Map(), hubEvents = new Set();
  cdp.on('Network.requestWillBeSent', ({ requestId, request }) => requests.set(requestId, request.method));
  cdp.on('Network.responseReceived', ({ requestId, response, type }) => {
    const url = new URL(response.url);
    if (!hosts.has(url.hostname) || !['XHR', 'Fetch'].includes(type)) return;
    if (!accountPaths.has(url.pathname) && !/position/i.test(url.pathname)) return;
    endpoints.set(url.hostname + url.pathname, { method: requests.get(requestId), status: response.status });
  });
  cdp.on('Network.webSocketFrameReceived', ({ response }) => {
    for (const payload of response.payloadData.split(String.fromCharCode(30))) {
      try {
        const { target } = JSON.parse(payload);
        if (typeof target === 'string' && /^[a-z]+$/i.test(target)) hubEvents.add(target);
      } catch {
        // Ignore non-JSON frames.
      }
    }
  });
  await cdp.send('Network.enable');
  await cdp.send('Page.reload');
  await delay(12000);
  console.log(JSON.stringify({ endpoints: Object.fromEntries(endpoints), hubEvents: [...hubEvents] }, null, 2));
  if (endpoints.get('api.darkex.com/user/me')?.status !== 200 ||
      endpoints.get('api.darkex.com/order/futures/getallopenorder')?.status !== 200) process.exitCode = 1;
} finally {
  cdp.close();
}
