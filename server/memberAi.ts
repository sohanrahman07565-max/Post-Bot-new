import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {botIntent} from './automation.ts';
import {workerEnabled,safePath} from './sandbox.ts';
import {getUserWorkspaceDir,getRememberedUserWorkspaceProject,manageUserBotProcess} from './terminal.ts';

export function memberChat(ctx:any, uid:number) {
  return Number.isSafeInteger(uid) && uid > 0 && ctx.from?.id === uid && !ctx.from.is_bot &&
    ctx.chat?.type === 'private' && ctx.chat.id === uid && !ctx.message?.business_connection_id;
}

export function memberRequest(input:string, pending=false) {
  const text=input.normalize('NFKC').trim().toLowerCase();
  const link=input.match(/(?:^|\s)((?:https?:\/\/)?t\.me\/(?:c\/\d+|(?:s\/)?[a-z0-9_]{3,})\/\d+(?:\/\d+)?)(?=[?#\s.!।,]|$)/i)?.[1];
  const connect=/(?:চ্যানেল|গ্রুপ|channel|group)/.test(text) && /(?:যোগ|অ্যাড|এড|যুক্ত|কানেক্ট|add|connect)/.test(text);
  if (/(?:করো না|করবেন না|দিও না|দিয়ো না|koro na|do not|don't|না কর)/i.test(text)) return {kind:'chat'} as const;
  if (link && (pending || connect || /(?:যোগ|অ্যাড|এড|add|connect)/.test(text)))
    return {kind:'connect',link:link.replace(/t\.me\/s\//i,'t.me/')} as const;
  if (connect || link) return {kind:'askLink'} as const;
  const action=botIntent(text);
  if (action) return {kind:'bot',action} as const;
  if (/^(?:my bots|bots|bot status|আমার বট|আমার বটের অবস্থা|বটের স্ট্যাটাস)[?।!]*$/.test(text)) return {kind:'bot',action:'logs'} as const;
  if (/(?:broadcast|ব্রডকাস্ট|অ্যাডমিন|এডমিন|admin|force sub|টার্মিনাল|terminal|user list|সব ইউজার|api key|ডাটাবেজ)/i.test(text)) return {kind:'restricted'} as const;
  const url=input.match(/https?:\/\/[^\s<>]+/i)?.[0];
  if (/(?:ডাউনলোড|download|ভিডিওটা পাঠাও|গানটা পাঠাও)/.test(text) || (url && url===input.trim()))
    return {kind:'download',url} as const;
  if (/(?:পোস্ট|post)/.test(text) && /(?:তৈরি|বানাও|বানাতে|ক্রিয়েট|ক্রিয়েট|create|make|korte chai|banai|বানিয়ে|বানিয়ে)/.test(text))
    return {kind:/(?:poll|পোল|ভোট)/.test(text)?'poll':'post'} as const;
  return {kind:'chat'} as const;
}

export async function verifyMemberTarget(ctx:any, uid:number, chat:any) {
  if (!memberChat(ctx,uid) || !Number.isSafeInteger(chat?.id) || chat.id>=0 ||
      !['channel','group','supergroup'].includes(chat.type)) return false;
  const member=await ctx.telegram.getChatMember(chat.id,uid).catch(()=>null);
  return member?.status==='creator' || (member?.status==='administrator' &&
    (chat.type!=='channel' || member.can_post_messages===true));
}

// No model-provided target, command, environment, user ID or working directory.
export async function ownBot(uid:number, action:'start'|'restart'|'stop'|'logs', token?:string) {
  if (!workerEnabled()) return 'আলাদা বট সার্ভার এখনো সংযুক্ত হয়নি।';
  const folder=getRememberedUserWorkspaceProject(uid);
  if (!folder) return 'আগে আপনার বটের ZIP ফাইল পাঠান।';
  const base=getUserWorkspaceDir(uid), dir=path.resolve(base,folder);
  const file=(name:string)=>{
    const item=path.join(dir,name);
    return safePath(base,item) && fs.statSync(item,{throwIfNoEntry:false})?.isFile();
  };
  const projectKey='member_'+createHash('sha256').update(folder).digest('hex').slice(0,16);
  const actor={id:String(uid),name:'Member'};
  let command:string|undefined;
  if (action==='start' || action==='restart') {
    if (file('package.json') && fs.statSync(path.join(dir,'package.json')).size<262144) {
      try {
        const pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
        if (typeof pkg?.scripts?.start==='string') command='npm start';
      } catch {}
    }
    const entry=['index.js','bot.js','main.js','app.js','server.js','bot.py','main.py','app.py','start.sh'].find(file);
    if (!command && entry) command=(entry.endsWith('.js')?'node ':entry.endsWith('.py')?'python3 ':'bash ')+entry;
    if (!command) return 'বট চালানোর ফাইল পাইনি। ZIP-এ index.js, bot.py অথবা npm start রাখুন।';
    if (!token && !file('.env')) return 'নিজের বটের টোকেন আলাদা মেসেজে দিন। শুধু আপনার বিশ্বাসযোগ্য কোডেই টোকেন ব্যবহার করুন।';
    if (token) {
      if (['BOT_TOKEN','TELEGRAM_BOT_TOKEN','TOKEN'].some(k=>process.env[k]?.trim()===token))
        return 'অন্য বটের টোকেন ব্যবহার করুন।';
      if (file('.env')) return 'এই প্রজেক্টে .env আছে। টোকেন বদলাতে আপডেট করা ZIP পাঠান।';
      fs.writeFileSync(path.join(dir,'.env'),'BOT_TOKEN='+token+'\nTOKEN='+token+'\nTELEGRAM_BOT_TOKEN='+token+'\n',{flag:'wx',mode:0o600});
    }
  }
  const result=await manageUserBotProcess({action,actor,projectKey,projectFolder:folder,command});
  if (!result.ok) return action==='logs'?'চালু প্রসেস পাওয়া যায়নি।':'কাজটি নিশ্চিত করা যায়নি। বটের ফাইল ও সার্ভারের অবস্থা পরীক্ষা করুন।';
  if (action==='stop') return 'বটটি বন্ধ হয়েছে।';
  if (result.alreadyRunning) return 'বটটি আগে থেকেই চলছে।';
  return result.status==='running'?'বটের প্রসেস চলছে।':'বটের প্রসেস বন্ধ আছে।';
}
