import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Keep the private link out of the worktree, child process environment and provider list.
const project = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 16);
export const linkFile = path.join(os.homedir(), '.config', 'dark-post-bot', project + '.link');
export const boxModel = 'qwen3:4b';

export function parsePrivateLink(link: string) {
  // Mobile terminals sometimes copy a visually wrapped link as several lines.
  const clean = link.replace(/[\s\u200B-\u200F\u2060\uFEFF]/gu, '').replace(/^["'<]|["'>]$/g, '');
  if (!clean) throw Error('Nothing pasted. Paste the full private link and press Enter.');
  let url: URL;
  try { url = new URL(clean); } catch { throw Error('Paste the entire URL beginning with https://11435-'); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !/^11435-[a-z0-9-]+\.instabox\.(tech|sh)$/i.test(url.hostname) ||
      url.pathname !== '/' || url.hash) {
    throw Error('Expected the original HTTPS link for InstaBox port 11435.');
  }
  const token = url.searchParams.get('_token');
  if (!token) throw Error('Missing ?_token=. Copy the private link from the terminal, including the last line.');
  if (url.searchParams.size !== 1 || !/^ibp_[a-zA-Z0-9_-]+$/.test(token)) {
    throw Error('Invalid port token format. Copy only the private link.');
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
