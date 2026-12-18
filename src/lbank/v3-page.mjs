// Executed in the signed-in LBank document. Authentication stays in Chrome.
// Module IDs/methods verified against LBank's deployed client on 2026-12-18.
export async function lbankAccountPage({ operation = 'identity', params = {}, id, pinnedUid } = {}) {
  if (!['https://www.lbank.com', 'https://lbank.com', 'https://www.lbank.info', 'https://lbank.info'].includes(location.origin) ||
      !/^\/(futures|perpetual)\//.test(location.pathname)) throw Error('lbank_futures_page_required');
  const profile = JSON.parse(localStorage.getItem('userInfo') || '{}');
  const root = JSON.parse(localStorage.getItem('persist:root') || '{}');
  const persisted = root.state || root;
  if (Number(profile.accountMode) === 1 && location.pathname.startsWith('/futures/')) {
    const uid = persisted.userInfo?.openId || profile.openId;
    if (!uid || !persisted.auth?.token || profile.openId && String(uid) !== String(profile.openId))
      throw Error('lbank_signed_in_account_required');
    if (operation !== 'identity') throw Error('lbank_v3_account_required');
    return { engine: 'V2', mode: 1, uid: String(uid) };
  }
  const key = '__lbankKharakiV3_v1';
  if (!globalThis[key]) {
    if (typeof TURBOPACK === 'undefined') throw Error('lbank_v3_client_not_ready');
    const moduleId = 'lbank-kharaki-v3-session-v1';
    TURBOPACK.push([moduleId, moduleId, ctx => { globalThis[key] = { load: n => ctx.i(n), writes: new Map() }; }]);
    TURBOPACK.push([moduleId, { otherChunks: [], runtimeModuleIds: [moduleId] }]);
    await Promise.resolve();
    await Promise.resolve();
  }
  const bridge = globalThis[key];
  const state = bridge.load(573107);
  const mode = Number(state.getAccountMode());
  const uid = state.globalState.get(s => s.userInfo?.openId ?? s.userInfo?.userId);
  if (mode !== 2 || !uid) throw Error('lbank_v3_futures_account_required');
  if (pinnedUid && String(uid) !== pinnedUid) throw Error('lbank_account_changed');
  if (operation === 'identity') return { engine: 'V3', mode, uid: String(uid) };
  const methods = {
    wallet: 'postFutureTradingQueryLivingQueryWallet',
    positions: 'postFutureTradingQueryLivingQueryPositions',
    orders: 'postFutureTradingQueryLivingQueryOrders',
    fills: 'postFutureTradingQueryHisQueryTradeHis',
    history: 'postFutureTradingQueryHisQueryOrdersHis',
    create: 'postTradingContractApiOrderCreate',
    cancel: 'postTradingContractApiOrderCancel',
    leverage: 'postTradingContractApiPositionSetLeverage',
  };
  const sdk = bridge.load(250474);
  if (operation === 'metadata') {
    for (const method of Object.values(methods)) if (typeof sdk[method] !== 'function') throw Error('lbank_v3_client_changed');
    return { engine: 'V3', mode, uid: String(uid) };
  }
  const write = ['create', 'cancel', 'leverage'].includes(operation);
  if (write && !id) throw Error('lbank_v3_request_id_required');
  // A lost CDP reply must never create another order if this request is inspected again.
  const writeKey = String(uid) + ':' + id;
  if (write && bridge.writes.has(writeKey)) return bridge.writes.get(writeKey);
  const work = (async () => {
    const started = performance.now(), sentAt = Date.now();
    try {
      let data;
      if (operation === 'catalog') {
        const response = await fetch('https://uuapi.rerrkvifj.com/cfd/instrment/v1/instrumentConfig?productGroup=SwapU');
        const reply = await response.json();
        if (!response.ok || Number(reply.code) !== 200) return { ok: false, code: Number(reply.code) || null };
        data = reply.data;
      } else if (operation === 'rules') {
        data = await bridge.load(811618).getCfdInstrmentV1TradeRuleDetail(params, { retry: 0 });
      } else if (operation === 'tiers') {
        data = await bridge.load(994842).getFeatureMarginV1FuturesTierMarginrate(params, { retry: 0 });
      } else {
        if (!methods[operation]) throw Error('lbank_v3_operation_unsupported');
        data = await sdk[methods[operation]](params, { retry: 0 });
      }
      return { ok: true, data, elapsedMs: performance.now() - started, sentAt };
    } catch (error) {
      const code = Number(error?.code);
      return { ok: false, code: Number.isSafeInteger(code) && code > 0 ? code : null,
        elapsedMs: performance.now() - started, sentAt };
    }
  })();
  if (write) {
    bridge.writes.set(writeKey, work);
    if (bridge.writes.size > 1000) bridge.writes.delete(bridge.writes.keys().next().value);
  }
  return work;
}
