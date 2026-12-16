import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../darkex/live.mjs', import.meta.url));

export function darkexControl({ launch = spawn, locked = () => existsSync(
  'runtime/darkex-micro-' + (process.env.DARKEX_CDP_PORT ?? 18802) + '.lock') || existsSync('runtime/darkex-stop') } = {}) {
  let child, stopping = false, status = 'Ready for manual start';
  function state() {
    const blocked = !child && locked();
    return { venue: 'Darkex', cdpPort: Number(process.env.DARKEX_CDP_PORT ?? 18802),
      canStart: !child && !blocked, canStop: Boolean(child?.connected && !stopping),
      status: blocked ? 'Runner lock or stop file present. Check the current session.' : status };
  }
  function action(name) {
    if (name === 'stop-live' && state().canStop) {
      stopping = true;
      status = 'Stopping after the current order is reconciled';
      child.send('drain', error => { if (error) { stopping = false; status = 'Stop request failed'; } });
      return true;
    }
    if (name !== 'start-live' || !state().canStart) return false;
    child = launch(process.execPath, [script, '--live'], {
      windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    status = 'Starting Darkex live session';
    child.on('message', message => { if (message === 'ready' && !stopping) status = 'Darkex live session active'; });
    child.once('error', () => { status = 'Could not launch Darkex runner'; });
    child.once('close', code => {
      child = undefined;
      stopping = false;
      status = code === 0 ? 'Darkex session ended' : 'Darkex runner stopped with an error';
    });
    return true;
  }
  return { state, action };
}
