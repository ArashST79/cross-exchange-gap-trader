import { isLbankPage } from './cdp.mjs';

// Keep a private reference to the function in this document. Nothing is installed on window.
export function createPageApi(cdp, mainFrameId, installExpression) {
  let context;
  let installation;

  function clear() {
    context = undefined;
    installation = undefined;
  }
  cdp.on('Page.frameNavigated', ({ frame }) => {
    if (!frame.parentId && (frame.id !== mainFrameId || !isLbankPage(frame.url))) {
      clear();
      mainFrameId = frame.id;
    }
  });
  cdp.on('Runtime.executionContextCreated', event => {
    const next = event.context;
    if (!next.auxData?.isDefault || next.auxData.frameId !== mainFrameId) return;
    clear();
    if (isLbankPage(next.origin) && next.uniqueId) context = next;
  });
  cdp.on('Runtime.executionContextsCleared', clear);
  cdp.on('Runtime.executionContextDestroyed', event => {
    if (event.executionContextUniqueId ? event.executionContextUniqueId === context?.uniqueId
      : event.executionContextId === context?.id) clear();
  });

  function prepare() {
    if (!context) throw Error('No active LBank page context');
    if (installation) return installation;
    const pending = cdp.send('Runtime.evaluate', {
      expression: installExpression(), uniqueContextId: context.uniqueId,
      awaitPromise: true, returnByValue: false,
    }).then(reply => {
      if (reply.exceptionDetails || !reply.result?.objectId) throw Error('Could not prepare the browser request helper');
      return reply.result.objectId;
    });
    installation = pending;
    pending.catch(() => { if (installation === pending) installation = undefined; });
    return pending;
  }

  async function request(path, method, body, uid = null) {
    const pending = prepare();
    const objectId = await pending;
    if (pending !== installation) throw Error('LBank page changed before dispatch');
    let reply;
    try {
      reply = await cdp.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: `function(path, method, body, uid) {
          if (uid !== null) {
            const profile = JSON.parse(localStorage.getItem('userInfo') || '{}');
            const root = JSON.parse(localStorage.getItem('persist:root') || '{}');
            const other = (root.state || root).userInfo?.openId;
            if (String(profile.openId) !== uid || (other && String(other) !== uid) ||
                Number(profile.accountMode) !== 1) throw Error('account_changed');
          }
          return this(path, method, body);
        }`,
        arguments: [{ value: path }, { value: method }, { value: body }, { value: uid }],
        awaitPromise: true, returnByValue: true, userGesture: true,
      });
    } catch (error) {
      if (installation === pending) {
        installation = undefined;
        void cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
      throw error; // Never replay a submission after a disconnect or an ambiguous reply.
    }
    if (reply.exceptionDetails) throw Error('Page request failed; verify order state before any retry');
    return reply.result.value;
  }

  return { prepare, request };
}
