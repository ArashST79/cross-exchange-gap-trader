const orderPath = '/fapi/trade/v1/order/create';
const duration = (start, end) => Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end >= start
  ? end - start : null;

export function traceOrderLatency(cdp, { symbol, side, price, quantity }, now = () => performance.now()) {
  const began = now();
  let requestId, requestTime, requestWall, headersSeen, responseTiming, reused, protocol, ambiguous = false;
  const removeRequest = cdp.on('Network.requestWillBeSent', ({ requestId: id, request, timestamp, wallTime }) => {
    const url = new URL(request.url);
    if (url.origin !== 'https://www.bitbase.com' || url.pathname !== orderPath || request.method !== 'POST') return;
    const form = new URLSearchParams(request.postData ?? '');
    if (form.get('symbol') !== symbol || form.get('orderSide') !== (side === 'long' ? 'BUY' : 'SELL') ||
        Number(form.get('price')) !== price || Number(form.get('origQty')) !== quantity ||
        form.get('orderType') !== 'LIMIT') return;
    if (requestId !== undefined) { ambiguous = true; return; }
    requestId = id;
    requestTime = timestamp;
    requestWall = now();
  });
  const removeResponse = cdp.on('Network.responseReceived', ({ requestId: id, response, timestamp }) => {
    if (id !== requestId) return;
    headersSeen = now();
    const timing = response.timing;
    responseTiming = {
      requestToHeadersMs: duration(requestTime * 1000, timestamp * 1000),
      requestToHttpSendMs: timing?.sendStart >= 0
        ? duration(requestTime * 1000, timing.requestTime * 1000 + timing.sendStart) : null,
      httpSendEndToFirstHeaderMs: duration(timing?.sendEnd, timing?.receiveHeadersStart),
    };
    reused = response.connectionReused ?? null;
    protocol = response.protocol ?? null;
  });
  return {
    read() {
      return requestId === undefined || ambiguous ? null : {
        transportToRequestObservedMs: duration(began, requestWall),
        ...responseTiming,
        headersObservedToAckMs: duration(headersSeen, now()),
        connectionReused: reused ?? null,
        protocol: protocol ?? null,
      };
    },
    stop() { removeRequest(); removeResponse(); },
  };
}
