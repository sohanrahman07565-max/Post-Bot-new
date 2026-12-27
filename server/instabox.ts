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
  let clean = link.replace(/[\s\u200B-\u200F\u2060\uFEFF]/gu, '').replace(/^["'<]|["'>]$/g, '');
  // A non-clickable code prevents mobile browsers stripping the URL query.
  const pair = /^BOX:([a-z0-9-]+\.instabox\.(?:tech|sh)):(ibp_[a-z0-9_-]+)$/i.exec(clean);
  if (pair) clean = 'https://11435-' + pair[1] + '/?_token=' + pair[2];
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

// The private port wakes an idle VM. A single token loads the model without
// sending user data, invoking tools or needing a workspace management key.
type Box = ReturnType<typeof parsePrivateLink>;
type WakeState = 'ready' | 'auth' | 'offline';
let waking: Promise<WakeState> | undefined;
export function wakeInstaBox(box: Box): Promise<WakeState> {
  if (!box.token || !box.endpoint) return Promise.resolve('auth');
  if (!waking) {
    waking = checkModel(box).finally(() => { waking = undefined; });
  }
  return waking;
}

async function checkModel(box: Box): Promise<WakeState> {
  try {
    const response = await fetch(box.endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: {'Content-Type':'application/json', Authorization:'Bearer ' + box.token},
      body: JSON.stringify({model:boxModel, stream:false, max_tokens:1,
        messages:[{role:'user',content:'Reply OK. /no_think'}]})
    });
    if (response.status === 401 || response.status === 403) return 'auth';
    if (!response.ok) return 'offline';
    const data = await response.json();
    return data?.choices?.[0]?.message?.role === 'assistant' ? 'ready' : 'offline';
  } catch {
    return 'offline';
  }
}
