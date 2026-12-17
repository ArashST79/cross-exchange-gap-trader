import { Wallet, getAddress, isAddress } from 'ethers';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export function validateAgent(input) {
  if (!input || input.user && !isAddress(input.user)) throw Error('Enter a valid Aster main account address, or leave it blank.');
  let wallet;
  try { wallet = new Wallet(input.privateKey); } catch { throw Error('Enter a valid dedicated Agent Wallet private key.'); }
  const user = input.user ? getAddress(input.user) : null;
  if (user === wallet.address) throw Error('Use the dedicated API Agent key, not the main wallet key.');
  if (input.signer && (!isAddress(input.signer) || getAddress(input.signer) !== wallet.address)) throw Error('Agent address does not match its key.');
  return { user, signer: wallet.address, privateKey: wallet.privateKey };
}
export class AgentStore {
  constructor(path) { this.path = path; this.value = null; }
  async load() {
    try { this.value = validateAgent(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw Error('Aster local Agent configuration is invalid.'); }
    return this;
  }
  publicStatus() { return this.value ? { configured: true, user: this.value.user, signer: this.value.signer } : { configured: false }; }
  async save(input) {
    const value = validateAgent(input);
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = this.path + '.tmp';
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await rename(tmp, this.path); this.value = value;
    return this.publicStatus();
  }
}
