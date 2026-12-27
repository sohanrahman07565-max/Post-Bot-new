import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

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

type Machine = {id:string; name:string; state:string};
type Control = {id:string; key:string};
type Box = ReturnType<typeof parsePrivateLink> & { control?: Control };
type WakeState = 'ready' | 'auth' | 'offline' | 'api-auth' | 'limited' | 'machine';
const pause = (ms:number) => new Promise<void>(resolve => setTimeout(resolve,ms));

class ApiError extends Error {
  status: number;
  constructor(status:number) {
    super('InstaBox HTTP ' + status);
    this.status = status;
  }
}

// Never forward the workspace credential to the model, a redirect or a user-supplied URL.
async function machineApi(key:string, suffix:string, body?:object) {
  const response = await fetch('https://api.instabox.sh/v1/machines' + suffix, {
    method:body ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{'X-API-Key':key,...(body ? {
      'Content-Type':'application/json','Idempotency-Key':randomUUID()
    } : {})},
    body:body ? JSON.stringify(body) : undefined
  });
  if (!response.ok) throw new ApiError(response.status);
  return response.status === 204 ? {} : response.json();
}

function validateControl(control:Control) {
  if (!/^m_[a-z0-9_-]+$/i.test(control?.id || '') || !/^ibk_[^\s]+$/.test(control?.key || '')) {
    throw Error('Invalid machine ID or API key');
  }
}

type Progress = (stage:string) => void;
async function ensureRunning(control:Control, progress?:Progress) {
  progress?.('Checking InstaBox status…');
  validateControl(control);
  const {id,key} = control;
  const deadline = Date.now()+90000;
  let requested = false;
  let sawTransition = false;
  while (Date.now() < deadline) {
    const machine:Machine = await machineApi(key,'/'+id);
    if (machine.state === 'running') return requested || sawTransition;
    if (['suspended','paused','stopped'].includes(machine.state)) {
      if (!requested) {
        requested = true;
        progress?.(machine.state === 'stopped' ? 'Starting InstaBox…' : 'Resuming InstaBox…');
        // /start resumes a suspended VM and boots a stopped one.
        try { await machineApi(key,'/'+id+'/start',{}); }
        catch (err) {
          if (!(err instanceof ApiError && err.status === 409)) throw err;
        }
      }
    } else if (!['starting','resuming','suspending','stopping','creating'].includes(machine.state)) {
      throw Error('Machine unavailable');
    } else if (!requested) {
      progress?.(machine.state === 'resuming' ? 'Resuming InstaBox…'
        : machine.state === 'starting' ? 'Starting InstaBox…' : 'Waiting for InstaBox…');
    }
    sawTransition = true;
    await pause(2000);
  }
  throw Error('Machine not ready');
}

function failure(err:unknown):WakeState {
  if (err instanceof ApiError) {
    if ([401,403].includes(err.status)) return 'api-auth';
    if ([429,503].includes(err.status)) return 'limited';
  }
  return 'machine';
}

export function loadBox(): Box | null {
  try {
    const saved = fs.readFileSync(linkFile, 'utf8').trim();
    if (!saved.startsWith('{')) return parsePrivateLink(saved);
    const {link,control} = JSON.parse(saved);
    validateControl(control);
    return {...parsePrivateLink(link),control};
  } catch (err: any) {
    if (err.code === 'ENOENT') return null;
    console.error('Cannot read InstaBox settings. Reconnect using connect-instabox.sh.');
    return { endpoint: '', token: '' };
  }
}

export async function configureMachine(raw:string, target:string) {
  const key = raw.trim();
  if (!/^ibk_[^\s]+$/.test(key)) throw Error('Use the ibk_ API key from InstaBox API Keys.');
  let stage = 'Finding machine';
  try {
    const list = /^m_[a-z0-9_-]+$/i.test(target)
      ? [await machineApi(key,'/'+target)] : await machineApi(key,'');
    const machines:Machine[] = Array.isArray(list) ? list : list.machines ?? list.items ?? list.sandboxes ?? list.data?.machines ?? list.data;
    if (!Array.isArray(machines)) throw Error();
    const matches = machines.filter(m => m.state !== 'deleted' && (!target || m.name === target || m.id === target));
    if (matches.length !== 1) {
      stage = 'Specify exactly one machine using bash connect-instabox.sh --api MACHINE_NAME';
      throw Error();
    }
    const control = {key,id:matches[0].id};
    stage = 'Starting or resuming machine';
    console.log(stage);
    await ensureRunning(control);
    stage = 'Connecting private port 11435';
    console.log(stage);
    fs.mkdirSync(path.dirname(linkFile),{recursive:true,mode:0o700});
    const port = await machineApi(key,'/'+control.id+'/ports',{port:11435,access:'private',rotateToken:true});
    if (port.access !== 'private' || port.machineId !== control.id || port.port !== 11435) throw Error();
    const box = parsePrivateLink(port.tokenUrl);
    // Rotation invalidates the old token. Keep the new one even during a cold boot.
    stage = 'Saving private connection';
    const tmp = linkFile+'.'+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify({control,link:port.tokenUrl}),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,linkFile);
    console.log('API configured. Checking Qwen3...');
    const result = await waitForModel(box);
    if (result !== 'ready') {
      console.error('API saved but the model is not ready. Check dark-box-ollama and dark-box-chat on InstaBox.');
      process.exitCode=1;
      return;
    }
    console.log('InstaBox connected. Restart the bot.');
  } catch (err) {
    const hint = failure(err);
    const message = hint === 'api-auth' ? ' Check API key and machines:write permission.'
      : hint === 'limited' ? ' Check plan limits and machine capacity.' : '';
    throw Error(stage + ' failed.' + (err instanceof ApiError ? ' HTTP '+err.status : '') + message);
  }
}

async function waitForModel(box:Box):Promise<WakeState> {
  const deadline = Date.now()+30000;
  for (;;) {
    const state = await checkModel(box);
    if (state !== 'offline' || Date.now() >= deadline) return state;
    await pause(3000);
  }
}

type WakeJob = {result:Promise<WakeState>; stage:string; listeners:Set<Progress>};
const pending = new WeakMap<Box,WakeJob>();
function observe(job:WakeJob, listener?:Progress) {
  if (listener) {
    job.listeners.add(listener);
    if (job.stage) listener(job.stage);
  }
  return job.result;
}
export function wakeInstaBox(box:Box, promptFollows = false, listener?:Progress):Promise<WakeState> {
  if (!box.token || !box.endpoint) return Promise.resolve('auth');
  const previous = pending.get(box);
  if (previous) return observe(previous, listener);
  const job:WakeJob = {stage:'', listeners:new Set(), result:Promise.resolve('offline')};
  const progress = (stage:string) => {
    if (stage === job.stage) return;
    job.stage = stage;
    for (const notify of job.listeners) notify(stage);
  };
  job.result = (async () => {
    if (!box.control) {
      progress('Checking AI model…');
      return checkModel(box);
    }
    const started = Date.now();
    const resumed = await ensureRunning(box.control, progress);
    console.info('[InstaBox] machine ready ms=%d resumed=%s',Date.now()-started,resumed);
    // The actual prompt already exercises the model on a running VM.
    if (promptFollows && !resumed) return 'ready' as const;
    progress('Checking AI model…');
    const probeStart = Date.now();
    const result = await waitForModel(box);
    console.info('[InstaBox] model probe ms=%d state=%s',Date.now()-probeStart,result);
    return result;
  })().catch(failure).finally(()=>pending.delete(box));
  pending.set(box,job);
  return observe(job, listener);
}

export function pendingWake(box:Box, listener?:Progress) {
  const job = pending.get(box);
  return job && observe(job, listener);
}

async function checkModel(box: Box): Promise<WakeState> {
  try {
    const response = await fetch(box.endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: {'Content-Type':'application/json', Authorization:'Bearer ' + box.token},
      body: JSON.stringify({model:boxModel, stream:false, max_tokens:1, reasoning_effort:"none",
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
