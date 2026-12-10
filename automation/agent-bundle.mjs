// Bot-side agent. This file's raw source is pushed to C:/gapbot/agent.mjs on each
// VPS by the controller (pushFile reads this file's text, avoiding a build step).
import { readFile } from 'node:fs/promises';

export async function botAgentSource() {
  return readFile(new URL('./agent-source.mjs', import.meta.url), 'utf8');
}
