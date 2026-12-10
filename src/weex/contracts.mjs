// Weex contract id map, persisted next to the journal.
//
// The venue's public HTTP endpoints only expose numeric contract ids, and the
// symbol-to-id link arrives over their websocket, so the map is learned: seeded
// here, extended whenever an order row can be paired with the tab's symbol.
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

// Only what has been observed on the live venue.
const SEED = { BTCUSDT: '10000001' };

export class ContractMap {
  constructor(path) { this.path = path; this.map = { ...SEED }; }

  async load() {
    try { Object.assign(this.map, JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return this;
  }

  id(symbol) {
    const id = this.map[String(symbol).toUpperCase()];
    if (!id) throw Error('contract_unknown: ' + symbol);
    return id;
  }

  has(symbol) { return Boolean(this.map[String(symbol).toUpperCase()]); }

  async learn(symbol, id) {
    const key = String(symbol).toUpperCase();
    if (!id || this.map[key] === String(id)) return;
    this.map[key] = String(id);
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(this.map, null, 2));
    await rename(temporary, this.path);
  }
}
