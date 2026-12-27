import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Keep the private link out of the worktree, child process environment and provider list.
const project = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 16);
export const linkFile = path.join(os.homedir(), '.config', 'dark-post-bot', project + '.link');
export const boxModel = 'qwen3:4b';

export function parsePrivateLink(link: string) {
  let url: URL;
  try { url = new URL(link.trim()); } catch { throw Error('Invalid private link'); }
  const token = url.searchParams.get('_token') || '';
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !/^11435-[a-z0-9-]+\.instabox\.(tech|sh)$/i.test(url.hostname) ||
      url.pathname !== '/' || !/^ibp_[a-zA-Z0-9_-]+$/.test(token)) {
    throw Error('Expected the private InstaBox port 11435 link including _token.');
  }
  return { endpoint: url.origin + '/v1/chat/completions', token };
}

export function loadBox() {
  try {
    return parsePrivateLink(fs.readFileSync(linkFile, 'utf8'));
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    console.error('Cannot read private InstaBox link. Reconnect using connect-instabox.sh.');
    // Never route a broken private configuration to hosted providers.
    return { endpoint: '', token: '' };
  }
}
