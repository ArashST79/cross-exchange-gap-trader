#!/usr/bin/env node
// Automated LBank signup/login for the bot VPS. Attaches to the dedicated
// Chrome (CDP_PORT from .env, same as scripts/start.mjs) and drives the real
// LBank signup flow as probed live:
//   1. signup page: email + Continue
//   2. password step: "Please set your login password first" + Continue
//   3. 6-digit verification boxes + Confirm
// The 6-digit code comes from the controller:
//   - preferred: last-verification.json (agent POST /fill-verification), or
//   - fallback: verification-code.txt (one line, the code) in the project root.
//
// Usage (bot VPS): node scripts/auto-signup.mjs <email>
// Env: BOT_EMAIL, CDP_PORT. Password is generated, shown here once, and written
// to runtime/signup-credentials.json for the controller to fetch.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
if (existsSync(join(root, '.env'))) {
  Object.assign(process.env, parseEnv(readFileSync(join(root, '.env'), 'utf8')));
}
process.chdir(root);

const pause = ms => new Promise(r => setTimeout(r, ms));
const log = (...parts) => console.error('[signup]', new Date().toISOString(), ...parts);

const email = (process.argv[2] || process.env.BOT_EMAIL || '').trim();
const providedPassword = process.argv[3] || process.env.BOT_PASSWORD || '';
// Persist the account password to .env so later logins and start-runner have it.
function persistPassword(password) {
  try {
    const envPath = resolve(root, '.env');
    let text = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    if (/^BOT_PASSWORD=/m.test(text)) {
      text = text.replace(/^BOT_PASSWORD=.*$/m, 'BOT_PASSWORD=' + password);
    } else {
      text = text.trimEnd() + '\nBOT_PASSWORD=' + password + '\n';
    }
    writeFileSync(envPath, text, { mode: 0o600 });
  } catch { /* non-fatal */ }
}
if (!email) {
  console.error('Usage: node scripts/auto-signup.mjs <email>   (or set BOT_EMAIL)');
  process.exit(64);
}

function readVerification() {
  const files = [
    resolve('C:/gapbot/last-verification.json'),
    resolve('C:/gapbot-manual/last-verification.json'),
    resolve('verification-code.txt'),
  ];
  for (const file of files) {
    try {
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8').trim();
      if (!text) continue;
      if (file.endsWith('.json')) {
        const record = JSON.parse(text);
        const code = typeof record.code === 'string' ? record.code.trim() : '';
        if (/^\d{6}$/.test(code)) return { code, file };
      } else if (/^\d{6}$/.test(text)) {
        return { code: text, file };
      }
    } catch { /* next file */ }
  }
  return null;
}

const waitVerification = async ({ timeoutMs = 15 * 60_000 } = {}) => {
  const started = Date.now();
  for (;;) {
    const found = readVerification();
    if (found) return found;
    if (Date.now() - started > timeoutMs) throw new Error('verification_code_timeout');
    await pause(2000);
  }
};

const { findPage, CDP } = await import('../src/lbank/cdp.mjs');

const page = await findPage();
if (!page) {
  console.error('No LBank tab open. Run the launcher first (Gapbot Manual Login task).');
  process.exit(1);
}
const cdp = await new CDP(page.webSocketDebuggerUrl).connect();

const navigate = async url => {
  await cdp.send('Page.navigate', { url });
  await pause(3000);
  for (let i = 0; i < 20; i++) {
    const ready = await cdp.eval(`document.readyState === 'complete'`).catch(() => false);
    if (ready) break;
    await pause(1000);
  }
  await pause(2000);
};

const visibleInput = predicateExpr => evalJson(`(() => {
  const inputs = [...document.querySelectorAll('input')].filter(i =>
    i.offsetParent !== null && !i.disabled && !i.readOnly);
  const check = i => ${predicateExpr};
  const el = inputs.find(check);
  return el ? { ok: true } : { ok: false, error: 'input_not_found',
    placeholders: inputs.map(i => i.placeholder).join('|') };
})()`);

const fillInput = (predicateExpr, value) => evalJson(`(() => {
  const inputs = [...document.querySelectorAll('input')].filter(i =>
    i.offsetParent !== null && !i.disabled && !i.readOnly);
  const check = i => ${predicateExpr};
  const el = inputs.find(check);
  if (!el) return { ok: false, error: 'input_not_found' };
  el.scrollIntoView({ block: 'center' });
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(el, '');
  el.focus();
  if (el.maxLength !== 1) {
    document.execCommand('insertText', false, ${JSON.stringify(value)});
    setter.call(el, ${JSON.stringify(value)});
  } else {
    for (const ch of ${JSON.stringify(value)}) {
      document.execCommand('insertText', false, ch);
    }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, value: el.value };
})()`);

const clickButton = text => evalJson(`(() => {
  const needle = ${JSON.stringify(text)}.toLowerCase();
  const btn = [...document.querySelectorAll('button')].find(b =>
    b.offsetParent !== null && (b.innerText || '').toLowerCase().includes(needle));
  if (!btn) return { ok: false, error: 'button_not_found:' + needle };
  btn.scrollIntoView({ block: 'center' });
  btn.click();
  return { ok: true, clicked: (btn.innerText || '').trim().slice(0, 40) };
})()`);

const clickSignupTab = () => evalJson(`(() => {
  const els = [...document.querySelectorAll('button, [role=tab], a')].filter(e =>
    e.offsetParent !== null && (e.innerText || '').trim() === 'Sign up');
  if (!els.length) return { ok: false, error: 'no_signup_tab' };
  els[0].click();
  return { ok: true, clicked: els[0].tagName };
})()`);

const clickBack = () => evalJson(`(() => {
  const btn = [...document.querySelectorAll('button')].find(b =>
    b.offsetParent !== null && (b.innerText || '').includes('Back'));
  if (!btn) return { ok: false, error: 'no_back' };
  btn.click();
  return { ok: true };
})()`);

const evalJson = async expression => {
  const result = await cdp.eval(expression);
  if (result && typeof result === 'object' && 'ok' in result) return result;
  if (result && typeof result === 'object') return { ok: true, ...result };
  return { ok: false, error: 'unexpected_eval_result', value: result };
};

const bodyText = () => cdp.eval(`document.body ? document.body.innerText.slice(0, 500) : ''`);

// Which step of the auth wizard is showing?
const step = () => evalJson(`(() => {
  const q = s => [...document.querySelectorAll(s)];
  const visible = el => el && el.offsetParent !== null;
  const inputs = q('input').filter(i => visible(i) && !i.disabled && !i.readOnly);
  const text = document.body ? document.body.innerText : '';
  const codeBoxes = inputs.filter(i => i.maxLength === 1).length;
  const emailInput = inputs.some(i => (i.placeholder || '').includes('Email'));
  const pwSet = inputs.some(i => i.type === 'password' && (i.placeholder || '').toLowerCase().includes('set'));
  const pwLogin = inputs.some(i => i.type === 'password' && (i.placeholder || '').toLowerCase().includes('login password') && !pwSet);
  const onSignup = /signup|tab=register/.test(location.href) || /sign up/i.test(text.slice(0, 300));
  const invited = inputs.some(i => (i.placeholder || '').includes('Invitation'));
  return { codeBoxes, emailInput, pwSet, pwLogin, onSignup, invited, url: location.href };
})()`);

const waitFor = async (predicate, { timeoutMs = 20_000, pollMs = 1000, label } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await step();
    if (predicate(state)) return state;
    if (Date.now() > deadline) throw new Error('wait_timeout: ' + label + '; state=' + JSON.stringify(state));
    await pause(pollMs);
  }
};

const summary = { email, startedAt: new Date().toISOString() };
if (providedPassword) summary.password = providedPassword;
try {
  log('opening signup page');
  await navigate('https://www.lbank.info/ref/680AV?qcode=9i49x');
  const state = await step();
  if (!state.onSignup) {
    // Landed on the login wizard: switch to the Sign up tab.
    const clicked = await clickSignupTab();
    if (!clicked.ok) throw new Error('signup_tab_not_found');
    await pause(2500);
  }
  // If the wizard sat on the password step from a previous run, back out.
  const s0 = await step();
  if (s0.pwSet || s0.pwLogin) {
    await clickBack();
    await pause(2000);
  }

  // Step 1: email + Continue.
  await waitFor(s => s.emailInput, { label: 'email_step' });
  let fill = await fillInput(`i => (i.placeholder || '').includes('Email')`, email);
  if (!fill.ok) throw new Error('email_fill_failed');
  log('email filled');
  await pause(800);
  let clicked = await clickButton('Continue');
  if (!clicked.ok) throw new Error('continue_1_failed');
  log('step 1 submitted');

  // Step 2: password ("set your login password first") + Continue.
  await waitFor(s => s.pwSet || s.pwLogin, { timeoutMs: 30_000, label: 'password_step' });
  const s2 = await step();
  if (s2.pwSet) {
    const password = 'Aa7!' + randomBytes(10).toString('hex');
    summary.password = password;
    persistPassword(password);
    fill = await fillInput(`i => i.type === 'password'`, password);
    if (!fill.ok) throw new Error('password_fill_failed');
    log('password filled');
    await pause(800);
    clicked = await clickButton('Continue');
    if (!clicked.ok) throw new Error('continue_2_failed');
    log('step 2 submitted');
    summary.passwordSubmittedAt = new Date().toISOString();
  } else {
    // Already-registered email: the login wizard appeared instead.
    summary.alreadyRegistered = true;
    log('email already registered; login password step shown');
  }

  // Step 3: 6-digit verification boxes + Confirm. The code must arrive from
  // the controller before it can be typed.
  await waitFor(s => s.codeBoxes >= 6 || s.pwLogin, { timeoutMs: 30_000, label: 'code_step' });
  const s3 = await step();
  if (s3.pwLogin && !s3.codeBoxes) {
    // Account exists: type the account password and log in.
    if (!summary.password) throw new Error('login_step_no_password');
    fill = await fillInput(`i => i.type === 'password'`, summary.password);    if (!fill.ok) throw new Error('login_fill_failed');
    await pause(500);
    clicked = await clickButton('Continue');
    if (!clicked.ok) throw new Error('login_continue_failed');
    log('login submitted (existing account)');
    summary.loginSubmittedAt = new Date().toISOString();
  } else {
    log('waiting for verification code from controller');
    const verification = await waitVerification({ timeoutMs: 15 * 60_000 });
    log('code received from', verification.file);
    fill = await fillInput(`i => i.maxLength === 1`, verification.code);
    if (!fill.ok) throw new Error('code_fill_failed');
    log('code filled into boxes');
    summary.codeFilledAt = new Date().toISOString();
    await pause(1000);
    clicked = await clickButton('Confirm');
    if (!clicked.ok) throw new Error('confirm_failed');
    log('Confirm pressed');
    summary.confirmedAt = new Date().toISOString();
  }

  // Login detection: the same persist:root check scripts/start.mjs uses.
  const loginDeadline = Date.now() + 90_000;
  let loggedIn = false;
  while (Date.now() < loginDeadline) {
    try {
      loggedIn = await cdp.eval(`(() => { try { const root = JSON.parse(localStorage.getItem('persist:root') || '{}'); const state = root.state || root; return Boolean((state.auth || {}).token); } catch { return false; } })()`);
      if (loggedIn) break;
    } catch { /* navigation replaces the page */ }
    await pause(2000);
  }
  summary.loggedIn = Boolean(loggedIn);
  summary.finishedAt = new Date().toISOString();
  mkdirSync('runtime', { recursive: true });
  writeFileSync(resolve('runtime', 'signup-credentials.json'),
    JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ ok: true, ...summary }));
  if (!loggedIn) process.exitCode = 2;
} catch (error) {
  summary.error = String(error?.message ?? error).slice(0, 300);
  summary.bodyAtError = await bodyText().catch(() => '');
  mkdirSync('runtime', { recursive: true });
  writeFileSync(resolve('runtime', 'signup-credentials.json'),
    JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.error(JSON.stringify({ ok: false, ...summary }));
  process.exitCode = 1;
} finally {
  cdp.close();
}
