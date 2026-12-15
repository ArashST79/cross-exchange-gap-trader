// Executed inside the selected LBank tab. Return only the identity and numeric
// margin fields, never page contents or authentication material.
export function readClassicPage() {
  const profile = JSON.parse(localStorage.getItem('userInfo') || '{}');
  const root = JSON.parse(localStorage.getItem('persist:root') || '{}');
  const state = root.state || root;
  const uid = profile.openId;
  if (!uid || !state.auth?.token || Number(profile.accountMode) !== 1 ||
      (state.userInfo?.openId && String(state.userInfo.openId) !== String(uid)) ||
      !location.pathname.split('/').includes('futures')) return null;
  const lines = document.body.innerText.split('\n').map(x => x.trim()).filter(Boolean);
  const full = /^(?:available balance|available margin|موجودی قابل استفاده|موجودی در دسترس)\s*[:：]?\s*/i;
  function amount(text, requireUnit) {
    const match = /^((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)\s*(USDT)?$/i.exec(text || '');
    if (!match || (requireUnit && !match[2])) return null;
    const value = Number(match[1].replaceAll(',', ''));
    return Number.isFinite(value) ? value : null;
  }
  const labels = lines.flatMap((s,i) => full.test(s) ? [i] : []);
  const i = labels[0], j = lines.indexOf('Avail');
  const primary = labels.length === 1 ? amount(lines[i].replace(full,'') || lines[i+1],false) : null;
  const panel = j >= 0 && j === lines.lastIndexOf('Avail') && /^Open Long(?=[0-9 ]|$)/.test(lines[j+2] || '')
    ? amount(lines[j+1],true) : null;
  return {uid:String(uid), primary, panel, ambiguous:labels.length > 1 || (labels.length === 1 && primary === null)};
}

export const marginQuery = {path:'/cfd/agg/v1/sendQryAll', method:'POST',
  body:{productGroup:'SwapU',instrumentID:'BTCUSDT',asset:'USDT'}};

function decimal(v) {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v))) return null;
  return Number.isFinite(+v) && +v >= 0 ? +v : null;
}

export function chooseMargin(response, page, lastGood, now) {
  const panel = page.primary ?? page.panel;
  const conflict = page.primary != null && page.panel != null && Math.abs(page.primary-page.panel)>0.000101;
  if (response) {
    const a = response.data?.assetBalance;
    const available = decimal(a?.available), real = decimal(a?.realAvailable);
    if (response.status !== 200 || response.code !== 200 || available === null || real === null)
      return {error:'invalid_api_margin',code:response.code};
    const balance = Math.min(available,real);
    return {balance,source:'api',panel,discrepancy:conflict || (panel != null && Math.abs(panel-balance)>0.000101)};
  }
  // Bridge a brief network interruption only. Stale UI data cannot increase
  // sizing, override an explicit rejection or keep the runner trading indefinitely.
  if (!lastGood || now-lastGood.at>30000 || page.ambiguous || conflict || panel == null ||
      Math.abs(lastGood.balance-panel)>0.000101) return {error:'unverified_margin'};
  return {balance:Math.min(panel,lastGood.balance),source:page.primary!=null?'browser_full':'browser_avail'};
}

export function classicReader(transport, readPage, uid) {
  let lastGood;
  return async reason => {
    if (reason === 'confirmed_close') lastGood=null;
    const at = Date.now();
    if ((await readPage())?.uid !== uid) { lastGood=null; return {error:'account_changed'}; }
    let response;
    try { response=await transport.request(marginQuery); }
    catch (error) {
      if (!['transport_request_timeout','transport_error'].includes(error.message)) throw error;
    }
    const page = await readPage();
    if (page?.uid !== uid) { lastGood=null; return {error:'account_changed'}; }
    if (Date.now()-at>=15000) return {error:'slow_margin_read'};
    const result=chooseMargin(response,page,lastGood,Date.now());
    if (response) lastGood=result.source==='api'?{balance:result.balance,at}:null;
    return {...result,at};
  };
}

export function reachedTarget(balance,start,profit) {
  return Number.isFinite(balance) && Number.isFinite(start) && profit>0 &&
    Math.round(balance*1e8)>=Math.round((start+profit)*1e8);
}
