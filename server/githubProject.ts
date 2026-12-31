import {diagnose} from './agentDiagnostics.ts';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {safePath, sandboxPlan, launchSandbox, removeSandbox, workerEnabled} from './sandbox.ts';
import {getTerminalHomeDir, getUserWorkspaceDir, listManagedBotProcesses, manageUserBotProcess,
  rememberUserWorkspaceProject, runningTokenOwner} from './terminal.ts';

export type RepositoryContext = {pendingClone?:{at:number,run:boolean},repo?: {slug:string, at:number, token?:boolean}};
const links = /https?:\/\/[^\s<>]+|\b(?:www\.)?github\.com\/[^\s<>]+/gi;
function urls(text:string,msg:any):string[] {
  return [...new Set([...(text.match(links)||[]), ...(msg?.entities||msg?.caption_entities||[])
    .filter((e:any)=>e.type==='text_link').map((e:any)=>String(e.url))].map(s=>s.replace(/[.,!?;)।]+$/g,'')))];
}

export function repositoryRequest(session:RepositoryContext, prompt:string, msg:any) {
  const pending=session.pendingClone;
  session.pendingClone=undefined;
  const previous=session.repo;
  session.repo=undefined;
  const fresh=previous && Date.now()-previous.at<15*60000 ? previous : undefined;
  const token=prompt.trim().match(/^\d{6,12}:[A-Za-z0-9_-]{25,}$/)?.[0];
  if(token && fresh?.token) return {slug:fresh.slug,run:true,token};
  if(/\d{6,12}:[A-Za-z0-9_-]{25,}/.test(prompt)) return;
  const text=prompt.replace(links,' ').normalize('NFKC').toLowerCase().trim();
  const clone=/\bclone\b|ক্লোন|ক্লন|গিটহাব থেকে নিয়ে/.test(text);
  const run=/\b(run|start|chalu)\b|রান|চালু|স্টার্ট/.test(text);
  const reply=msg?.reply_to_message;
  const direct=urls(prompt,msg);
  const input=direct.length?direct:urls(reply?.text||reply?.caption||'',reply);
  const github=input.some(s=>/^(?:https?:\/\/)?(?:www\.)?(github\.com|raw\.githubusercontent\.com)(?:\/|$)/i.test(s));
  const simple=text.split(/[\s,.!।]+/).every(w=>/^(?:|ভাই|দয়া|দয়া|এটা|এইটা|এটাকে|ওটা|এটি|এই|ওই|আমার|বট|বটটা|রিপো|রিপোটা|লিংক|লিংকটা|থেকে|গিটহাব|প্রজেক্ট|প্রজেক্টটা|ক্লোন|ক্লন|রান|চালু|স্টার্ট|নিয়ে|নিয়ে|এবং|আর|তারপর|করে|কর|করো|করুন|করেন|দাও|দিও|দেন|দিন|তো|এখন|প্লিজ|ভাইয়া|please|just|git|github|clone|and|then|run|start|chalu|it|this|the|my|repo|repository|project|bot|ta|eta|eita|vai|bhai|kore|koro|koren|kor|dao|daw|den|now)$/i.test(w));
  if(!input.length && !reply && !fresh && clone && simple) {
    session.pendingClone={at:Date.now(),run};
    return {error:'GitHub রিপোর লিংক দিন।'};
  }
  if(!github && (input.length || reply || !fresh || !(clone || (run && simple)))) return;
  const slug=input.length===1 ? input[0].match(/^(?:https:\/\/)?(?:www\.)?github\.com\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100})\/?(?:[?#].*)?$/i)?.[1].replace(/\.git$/i,'') : !input.length ? fresh?.slug : undefined;
  if(!slug || /\/\.*$/.test(slug)) return {error:'একটি সম্পূর্ণ রিপো লিংক দিন। যেমন https://github.com/owner/repo'};
  if((!text || /^(?:এটা|এইটা|here|repo|লিংক)$/.test(text)) && direct.length) {
    if(pending && Date.now()-pending.at<15*60000) return {slug,run:pending.run};
    session.repo={slug,at:Date.now()};
    return {error:slug+' পেয়েছি। ক্লোন করতে বা চালাতে বলুন।'};
  }
  if(!clone && !run) return;
  if(!github && !simple && fresh) return {error:'ক্লোন বা রান করার নির্দেশটি স্পষ্ট নয়। কোনো কাজ শুরু করিনি।'};
  if(!simple) {
    if(/(?:^|\s)(?:না|নাহ|না।|na|no|not|never|don['’]?t|without)(?:[\s.!?।]|$)|করোনা|চাই না|দিয়ো না|দিও না/.test(text))
      return {error:'কিছু চালাইনি।'};
    return;
  }
  return {slug,run};
}

async function shell(dir:string,command:string) {
  const plan=sandboxPlan(getTerminalHomeDir(),dir,command,false);
  const child=launchSandbox(plan);
  let tail='';
  for(const stream of [child.stdout,child.stderr]) stream.on('data',b=>{tail=(tail+b).slice(-64000)});
  child.stdin.on('error',()=>{});
  if(!workerEnabled()) child.stdin.end();
  const timer=setTimeout(()=>{void removeSandbox(child); child.kill('SIGTERM')},plan.nativeBuild?360000:180000);
  try {
    const code=await new Promise(resolve=>{
      child.once('error',()=>resolve(-1));
      child.once('close',resolve);
    });
    return code===0 ? '' : /repository not found|authentication failed|could not read username/i.test(tail)
      ? 'রিপো পাওয়া যায়নি বা প্রাইভেট। লিংক যাচাই করুন অথবা ZIP দিন।'
      : (diagnose({output:tail})?.bn || 'কমান্ড ব্যর্থ হয়েছে')+' (exit '+String(code)+')।';
  } finally {clearTimeout(timer)}
}

export async function handleRepository(uid:number,session:RepositoryContext,prompt:string,msg:any,member:boolean,
  progress:(s:string)=>void,current:()=>boolean, runtime={shell,start:manageUserBotProcess}) {
  const job=repositoryRequest(session,prompt,msg);
  if(!job) return;
  if(job.error || !job.slug) return job.error;
  if(member && !workerEnabled()) return 'বট চালানোর সার্ভারটি এখনো সংযুক্ত হয়নি।';
  const slug=job.slug.toLowerCase();
  const folder='github_'+createHash('sha256').update(slug).digest('hex').slice(0,20);
  const owner=String(uid);
  const base=getUserWorkspaceDir(uid), dir=path.join(base,folder);
  const file=(name:string)=>safePath(base,path.join(dir,name)) && fs.statSync(path.join(dir,name),{throwIfNoEntry:false})?.isFile();
  let stage='প্রজেক্ট পরীক্ষা';
  try {
    if(!safePath(base,dir)) return 'প্রজেক্টের পাথ নিরাপদ নয়।';
    const running=listManagedBotProcesses(owner).find(p=>p.cwd==='~/users/'+uid+'/'+folder && p.status==='running');
    if(running) {
      rememberUserWorkspaceProject(uid,folder);
      return job.slug+' আগে থেকেই চলছে।';
    }
    if(!fs.existsSync(dir)) {
      if(job.token) return 'প্রজেক্টটি আর পাওয়া যাচ্ছে না।';
      stage='ক্লোন';
      progress('Cloning '+job.slug);
      fs.mkdirSync(dir,{mode:0o700});
      const error=await runtime.shell(dir,'GIT_TERMINAL_PROMPT=0 git clone --depth=1 -- https://github.com/'+slug+'.git .');
      if(error) {
        if(fs.readdirSync(dir).length===0) fs.rmdirSync(dir);
        return 'ক্লোন হয়নি। '+error;
      }
      fs.writeFileSync(path.join(dir,'.dark-cloned'),slug,{flag:'wx'});
    }
    if(!current()) return '';
    if(!file('.dark-cloned') || fs.statSync(path.join(dir,'.dark-cloned')).size!==slug.length ||
      fs.readFileSync(path.join(dir,'.dark-cloned'),'utf8')!==slug) return 'আগের ফোল্ডারটি যাচাই করা যায়নি। কোনো ফাইল বদলাইনি।';
    rememberUserWorkspaceProject(uid,folder);
    if(!job.run) {
      session.repo={slug,at:Date.now()};
      return job.slug+' প্রস্তুত। ফোল্ডার '+folder;
    }
    stage='প্রজেক্ট পরীক্ষা';
    progress('Inspecting project settings');
    const read=(name:string)=>file(name) && fs.statSync(path.join(dir,name)).size<524288 ? fs.readFileSync(path.join(dir,name),'utf8'):'';
    const pkg=JSON.parse(read('package.json')||'{}');
    const entry=['index.js','main.js','bot.js','app.js','server.js','index.mjs','bot.py','main.py','app.py','start.sh'].find(file);
    const command=pkg?.scripts?.start ? 'npm start' : entry ? (entry.endsWith('.py')?'python3 ':entry==='start.sh'?'bash ':'node ')+entry : '';
    if(!command) return job.slug+' পেয়েছি। রুটে npm start বা পরিচিত স্টার্ট ফাইল নেই। কোন ফাইল চালাব?';
    if(job.token && fs.existsSync(path.join(dir,'.env'))) return 'প্রজেক্টের .env বদলেছে। টোকেন ব্যবহার করিনি।';
    if(!file('.env') && /\b(BOT_TOKEN|TELEGRAM_BOT_TOKEN|TOKEN)\b/.test(read('.env.example')+' '+read(entry||'index.js')+' '+read('package.json'))) {
      if(!job.token) {
        session.repo={slug,at:Date.now(),token:true};
        return job.slug+'-এ টোকেনের উল্লেখ আছে। কোডটি বিশ্বাস করলে নিজের বটের টোকেন আলাদা মেসেজে দিন।';
      }
      const t=job.token;
      if(['TOKEN','BOT_TOKEN','TELEGRAM_BOT_TOKEN'].some(k=>process.env[k]?.trim()===t) || runningTokenOwner(owner,t)) return 'এই টোকেন ব্যবহার করা যাবে না।';
      fs.writeFileSync(path.join(dir,'.env'),'BOT_TOKEN='+t+'\nTELEGRAM_BOT_TOKEN='+t+'\nTOKEN='+t+'\n',{flag:'wx',mode:0o600});
    }
    if(!current()) return '';
    stage='প্যাকেজ ইনস্টল';
    const installs=[file('package.json')?(file('package-lock.json')?'npm ci':'npm install'):'',
      file('requirements.txt')?'python3 -m pip install --user -r requirements.txt':''].filter(Boolean);
    if(installs.length) {
      progress('Installing project dependencies');
      const error=await runtime.shell(dir,installs.join(' && '));
      if(error) return 'প্যাকেজ ইনস্টল হয়নি। '+error;
    }
    if(!current()) return '';
    stage='বট চালু';
    progress('Starting and checking the bot process');
    const projectKey='member_'+createHash('sha256').update(folder).digest('hex').slice(0,16);
    const result=await runtime.start({action:'start',actor:{id:owner,name:'GitHub project'},projectFolder:folder,projectKey,command});
    if(result.ok && result.status==='running') return job.slug+(result.alreadyRunning?' আগে থেকেই চলছে।':' এর প্রসেস চলছে।')+' ('+command+')';
    const cause=diagnose(result);
    if(cause) return job.slug+' চালু নিশ্চিত হয়নি। '+cause.bn+'।';
    return job.slug+' চালু নিশ্চিত হয়নি। '+(result.status==='crashed'?'প্রসেস বন্ধ হয়ে গেছে।':'রানারের অবস্থা ও লগ দেখুন।');
  } catch {return stage+' সম্পন্ন হয়নি। রানার ও প্রজেক্ট ফাইল পরীক্ষা করুন।'}
}
