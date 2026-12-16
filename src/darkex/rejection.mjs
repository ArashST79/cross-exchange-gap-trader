// Serialized into the existing venue adapter only for order calls. The response
// body stays in the page. Return limited, plain-text error fields, never request
// headers, the submitted order, wallet information, or the raw exception.
export function rejectionDetails(response) {
  const clean = value => {
    if (typeof value !== 'string') return '';
    const text = value.slice(0, 1000).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ').trim();
    if (!text || /[<>{}]|https?:\/\/|@|bearer\b|cookie|secret|passw|token|session|signature|api.?key|authorization|access.?key|(?:account|user|client|wallet)[_ -]?id\b|\buid\b/i.test(text)) return '';
    return text.replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, '[redacted]')
      .replace(/\d{9,}/g, '[redacted]').slice(0, 180);
  };
  const details = [];
  let code;
  const message = value => {
    const text = clean(value);
    if (text && !details.includes(text) && details.length < 3) details.push(text);
  };
  function read(item, depth) {
    if (!item || depth > 3) return;
    if (Array.isArray(item)) {
      for (const child of item.slice(0, 5)) read(child, depth + 1);
      return;
    }
    if (typeof item === 'string') { message(item); return; }
    if (typeof item !== 'object') return;
    for (const key of ['errorCode','messageCode','code','errorKey']) {
      const field = item[key];
      if (typeof field !== 'string' && !Number.isSafeInteger(field)) continue;
      const label = String(field);
      if (/^(?:-?\d{1,8}|[a-z][a-z0-9_.-]{1,39})$/i.test(label) && !/\d{9,}/.test(label) &&
          !['0','200'].includes(label) && clean(label) === label) code ??= label;
    }
    for (const key of ['message','errorMessage','description','text','msg','reason','detail','title']) message(item[key]);
    for (const key of ['messageList','error','errors','messages','warning']) read(item[key], depth + 1);
  }
  read(response, 0);
  if (typeof response?.data === 'object') read(response.data, 1);
  return { ...(code ? { code } : {}), ...(details.length ? { message: details.join(' · ').slice(0, 240) } : {}) };
}
