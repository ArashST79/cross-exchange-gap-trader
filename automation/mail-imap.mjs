// Minimal IMAP client over implicit TLS. Built-in modules only, matching the
// repo's no-dependency convention. Supports exactly what the mail flow needs:
// LOGIN, SELECT INBOX, SEARCH, FETCH BODY.PEEK[], STORE \Seen, LOGOUT.
//
// Protocol model: one command in flight. The socket reader handles two syntax
// shapes — lines, and IMAP literals (`{N}` followed by exactly N raw bytes,
// e.g. a full RFC822 message inside a FETCH response). Every produced event
// goes through the same small parser: tagged lines resolve the pending
// command; untagged lines are classified (SEARCH results, FETCH literal
// openings, EXISTS counts) and stored on the pending record.

import tls from 'node:tls';

export class ImapClient {
  #socket = null;
  #buffer = '';
  #pending = null;
  #tag = 0;

  async connect({ host = 'imap.gmail.com', port = 993, user, password,
    timeoutMs = 20_000 } = {}) {
    this.#socket = tls.connect({ host, port, servername: host });
    this.#socket.setEncoding('utf8');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('imap_connect_timeout')), timeoutMs).unref();
      this.#socket.once('secureConnect', () => { clearTimeout(timer); resolve(); });
      this.#socket.once('error', error => { clearTimeout(timer); reject(error); });
    });
    this.#socket.on('data', this.#onData.bind(this));
    // Server greeting must be consumed before LOGIN.
    await this.#exec('NOOP');
    const login = await this.#exec(`LOGIN "${user}" "${password}"`);
    if (login.status !== 'OK') {
      throw new Error('imap_login_failed: ' + (login.lines.at(-1)?.text ?? '').slice(0, 120));
    }
    return this;
  }

  async selectInbox() {
    const r = await this.#exec('SELECT INBOX');
    if (r.status !== 'OK') throw new Error('imap_select_failed');
    return r;
  }

  async search(criteria) {
    const r = await this.#exec('SEARCH ' + criteria);
    if (r.status !== 'OK') throw new Error('imap_search_failed');
    return r.search ?? [];
  }

  async fetchRaw(seq, { timeoutMs = 30_000 } = {}) {
    const r = await this.#exec(`FETCH ${seq} (BODY.PEEK[])`, { timeoutMs });
    return r.raw ?? '';
  }

  async markSeen(seq) {
    await this.#exec(`STORE ${seq} +FLAGS.SILENT (\\Seen)`);
  }

  async logout() {
    try { await this.#exec('LOGOUT', { timeoutMs: 10_000 }); } catch { /* best effort */ }
    this.#socket?.end();
    this.#socket = null;
  }

  async destroy() {
    this.#socket?.destroy();
    this.#socket = null;
  }

  #exec(command, { timeoutMs = 45_000 } = {}) {
    const tag = 'A' + (++this.#tag);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending = null;
        reject(new Error('imap_timeout: ' + command.slice(0, 40)));
      }, timeoutMs).unref();
      this.#pending = {
        tag, timer, command,
        lines: [], literals: [], raw: null,
        search: null, exists: null, status: null, capabilities: null,
        expectLiteral: 0, literalGot: 0,
        resolve, reject,
      };
      this.#socket.write(tag + ' ' + command + '\r\n');
    });
  }

  #onData(chunk) {
    let p = this.#pending;
    this.#buffer += chunk;
    if (!p) return; // greeting before any command uses NOOP's pending record
    for (;;) {
      if (p.expectLiteral > 0) {
        const need = p.expectLiteral - p.literalGot;
        if (this.#buffer.length < need) {
          p.raw ??= '';
          p.raw += this.#buffer;
          p.literalGot += this.#buffer.length;
          this.#buffer = '';
          return;                          // literal continues in the next chunk
        }
        p.raw ??= '';
        p.raw += this.#buffer.slice(0, need);
        this.#buffer = this.#buffer.slice(need);
        p.expectLiteral = 0;
        continue;
      }
      const eol = this.#buffer.indexOf('\r\n');
      if (eol < 0) return;
      const line = this.#buffer.slice(0, eol);
      this.#buffer = this.#buffer.slice(eol + 2);
      const tagged = /^(A\d+) (OK|NO|BAD)\b(.*)$/.exec(line);
      if (tagged && tagged[1] === p.tag) {
        p.status = tagged[2];
        const timer = p.timer;
        this.#pending = null;
        clearTimeout(timer);
        if (tagged[2] === 'OK') p.resolve(p);
        else p.reject(new Error('imap_' + tagged[2] + ': ' + tagged[3].slice(0, 150)));
        return;
      }
      // Untagged traffic.
      let literal = false;
      const search = /^\* SEARCH (.*)$/.exec(line);
      if (search) { p.search = search[1].trim().split(/\s+/).map(Number).filter(Number.isFinite); continue; }
      const fetchLit = /^\* \d+ FETCH \(.*\{(\d+)\}$/.exec(line);
      if (fetchLit) {
        p.expectLiteral = Number(fetchLit[1]);
        p.literalGot = 0;
        p.raw ??= '';
        literal = true;
        continue;
      }
      const exists = /^\* (\d+) EXISTS$/.exec(line);
      if (exists) { p.exists = Number(exists[1]); continue; }
      const caps = /^\* CAPABILITY (.*)$/.exec(line);
      if (caps) { p.capabilities = caps[1]; continue; }
      // Anything else (FETCH enders, PERIODIC flags): consumed and ignored.
    }
  }
}
