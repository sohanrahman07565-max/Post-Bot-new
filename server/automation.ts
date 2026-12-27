import type { BroadcastReport } from './broadcast.ts';

export const automationHelp = [
  '⚙️ লোকাল কমান্ড',
  'নিজের ভাষায় বলতে পারেন। যেমন',
  '• স্ট্যাটাস  /  user koto',
  '• user 123456  /  user @username',
  '• আমার চ্যানেল  /  groups',
  '• bots  /  bot restart KEY  /  bot stop KEY  /  bot start KEY',
  '• ভিডিওটা ডাউনলোড করে দাও  /  গানটা পাঠাও',
  '• inbox status  /  inbox on  /  inbox off',
  '• owner online  /  owner offline  /  owner auto',
  '• broadcast: আপনার বার্তা',
  '• বন্ধ করো'
].join('\n');

type Context = {
  unavailableText?: string;
  run: (tool: string, args: Record<string, unknown>) => Promise<any>;
  confirm: (question: string) => Promise<boolean>;
  hasLink: boolean;
  pendingFormat?: MediaChoice;
  rememberFormat?: (mode: MediaChoice) => void;
  chooseFormat?: () => Promise<Format | undefined>;
  chooseBot?: (action: BotAction, keys: string[]) => Promise<string | undefined>;
  canBroadcast: boolean;
};
const digits = (s: string) => s.replace(/[০-৯]/g, c => String('০১২৩৪৫৬৭৮৯'.indexOf(c)));
const failure = (r: any) => r.error?.includes('Permission denied') ? '⛔ এই কাজের অনুমতি নেই।'
  : r.error === 'User not found in database.' ? 'ইউজার পাওয়া যায়নি।'
  : '⚠️ কাজটি সম্পন্ন হয়নি। ' + String(r.error || '').slice(0, 240);

type Format = 'audio' | 'video';
export type MediaChoice = Format | 'ask';
const words = (s: string) => digits(s.normalize('NFC')).toLowerCase()
  .replace(/https?:\/\/\S+/gi,' ').replace(/[^\p{L}\p{M}\p{N}]+/gu,' ').trim();

function formatOf(text: string): MediaChoice {
  const audio = /(?:^| )(?:audio|odio|mp3|gaan|gan|song|music|অডিও|অডিয়ো|এমপি3|গান|সাউন্ড)(?:টা|টি|টাই|টুকু|ta|ti)?(?: |$)/u.test(text);
  const video = /(?:^| )(?:video|vidio|vdo|mp4|ভিডিও|ভিডিয়ো|এমপি4)(?:টা|টি|টাই|টার|ta|ti|tar)?(?: |$)/u.test(text);
  if (audio && video && /থেকে|theke|extract|convert to mp3/.test(text) && !/নাকি| naki | or /.test(text)) {
    if (/(?:ভিডিও|video).*?(?:থেকে|theke|convert to).*?(?:গান|অডিও|audio|mp3)/.test(text)) return 'audio';
  }
  return audio === video ? 'ask' : audio ? 'audio' : 'video';
}

const negative = /(?:^| )(?:না|নাই|নেই|করোনা|চাইনা|লাগবেনা|বাদ|বাতিল|na|nai|koro na|korona|cancel|stop|not|never|don t|dont|no)(?: |$)/;
export function parseFormatAnswer(answer: string): Format | undefined {
  const text = words(answer);
  if (negative.test(text)) return;
  if (text === '1') return 'video';
  if (text === '2') return 'audio';
  const mode = formatOf(text);
  if (mode !== 'ask') return mode;
}

function mediaRequest(raw: string, hasLink: boolean): MediaChoice | undefined {
  const text = words(raw);
  if (negative.test(text) || /কীভাবে|কিভাবে|কেন|(?:^| )(?:how|why|kivabe|keno|error|failed|problem|সমস্যা|পারছি)(?: |$)/.test(text)) return;
  const mode = formatOf(text);
  const download = /(?:^| )(?:ডাউনলোড|ডাউনলোডটা|ডাউনলোডের|download|downlod|ডাউনলোড করে|নামিয়ে|নামিয়ে|নামাও|নামাইয়া|namiye|namaiya|save)(?: |$)/.test(text);
  const want = /(?:^| )(?:দাও|দিও|দেন|দিন|পাঠাও|পাঠান|চাই|লাগবে|করো|করেন|dao|daw|den|dio|chai|lagbe|pathao|koro|send|get|give)(?: |$)/.test(text);
  if (download || (mode !== 'ask' && (want || hasLink || !text.includes(' '))) ||
      (hasLink && (!text || want || /^(?:এইটা|এটা|eta|this|link|লিংক)$/.test(text)))) return mode;
}

// Match complete commands only. A bare "stop" still exits AI mode.
export function botIntent(input: string) {
  const text = input.normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ')
    .replace(/[!।.]+$/,'').replace(/^(?:(?:please|pls|ভাই|vai|bhai|এখন|now) )+/,'')
    .replace(/ (?:please|তো|to)$/,'');
  const verb = '(run|start|on|chalu|calu|চালু|রান|অন|স্টার্ট|off|stop|bondho|bandho|bondh|অফ|বন্ধ|স্টপ|restart|রিস্টার্ট)';
  const target = '(?:(?:আমার|amar|amr|my|the|এই) )?(?:bot|বট)(?: ?(?:ta|ti|টা|টি))?';
  const ending = '(?: (?:koro|kor|koren|kore (?:dao|daw|den|dio)|dao|daw|করো|কর|করেন|করে (?:দাও|দিন|দেন|দিও)|দাও|দিন))?';
  const match = text.match(new RegExp('^'+target+' '+verb+ending+'$')) ||
    text.match(new RegExp('^(?:turn )?'+verb+' '+target+'$')) ||
    text.match(new RegExp('^turn '+target+' (on|off)$'));
  if (!match) return;
  if (/^(?:off|stop|bondho|bandho|bondh|অফ|বন্ধ|স্টপ)$/.test(match[1])) return 'stop';
  if (/^(?:restart|রিস্টার্ট)$/.test(match[1])) return 'restart';
  return 'start';
}

type BotAction = NonNullable<ReturnType<typeof botIntent>>;
async function controlBot(action: BotAction, ctx: Context) {
  const list = await ctx.run('manage_user_bot',{action:'list'});
  if (!list.ok) return failure(list);
  const bots = list.processes || [];
  if (!bots.length) return action === 'stop' ? 'বন্ধ করার মতো কোনো ম্যানেজড বট পাওয়া যায়নি।'
    : 'আগে চালানো কোনো বট পাওয়া যায়নি। প্রজেক্টের ফোল্ডারের নাম বা ZIP ফাইল পাঠান।';
  let bot = bots[0];
  if (bots.length > 1) {
    const keys = bots.map((p:any)=>p.projectKey);
    if (!ctx.chooseBot || keys.length > 8 || keys.some((key:string)=>key.length>64))
      return 'বটের কী দিয়ে লিখুন। যেমন bot '+action+' '+keys[0]+'\n'+keys.join('\n');
    const answer = await ctx.chooseBot(action,keys);
    bot = bots.find((p:any)=>p.projectKey===answer);
    if (!bot) return 'কোনো বট পরিবর্তন করা হয়নি।';
  }
  const projectKey = bot.projectKey;
  if (action === 'start' && bot.status === 'running') {
    const check = await ctx.run('manage_user_bot',{action:'logs',projectKey});
    if (!check.ok) return failure(check);
    if (check.status !== 'running' || !check.pid) return 'বটের অবস্থা বদলেছে। আবার স্ট্যাটাস দেখুন।';
    const conflict = check.logs?.some((line:string)=>/409.*conflict|terminated by other getUpdates/i.test(line));
    return '✅ '+projectKey+' আগে থেকেই চলছে। PID '+check.pid+
      '\nনতুন করে চালাইনি।'+(conflict?'\n⚠️ সাম্প্রতিক লগে 409 Conflict আছে।':'');
  }
  if (action === 'stop' && bot.status === 'stopped') return projectKey+' আগে থেকেই বন্ধ আছে।';
  const result = await ctx.run('manage_user_bot',{action,projectKey});
  if (!result.ok) return failure(result);
  if (action === 'stop' && result.status === 'stopped') return '✅ '+projectKey+' বন্ধ হয়েছে।';
  if (action !== 'stop' && result.status === 'running' && result.pid)
    return '✅ '+projectKey+(action === 'restart'?' রিস্টার্ট হয়েছে।':' চলছে।')+' PID '+result.pid;
  return 'বটের বর্তমান অবস্থা নিশ্চিত করা যায়নি।';
}

// Only exact commands can change state. Never treat user text as shell code.
export async function automate(input: string, ctx: Context): Promise<string> {
  const intent = botIntent(input);
  if (intent) return controlBot(intent,ctx);
  const raw = input.trim();
  const text = digits(raw.normalize('NFC')).toLowerCase().replace(/\s+/g,' ')
    .replace(/[?!।]+$/,'').replace(/^(?:please|ভাই|vai|bhai) /,'')
    .replace(/ (?:দেখাও|দাও|dekhao|dekhaw|dao|daw)$/,'');
  const query = words(raw);
  const lookup = !negative.test(query) && !/https?:|^(?:broadcast|ব্রডকাস্ট)\s*[:ঃ]/i.test(raw);
  const stats = lookup && (
    /(?:ইউজার|ইউজারের|মেম্বার|users?|members?)/.test(query) &&
      /কত|কয়জন|কয়জন|সংখ্যা|koto|koyjon|how many|count/.test(query) ||
    /(?:বটের|bot|বট) (?:অবস্থা|স্ট্যাটাস|status|stats|কেমন চলছে|kemon cholche)/.test(query));
  if (/^(?:help|হেল্প|সাহায্য)$/.test(text)) return automationHelp;
  if (/^(?:hi|hello|হ্যালো|হাই|সালাম|আসসালামু আলাইকুম)$/.test(text)) return 'হ্যালো! কী করতে চান?';
  if (stats || /^(?:(?:bot|বট|check) )?(?:status|স্ট্যাটাস|stats|অবস্থা|বটের অবস্থা|users?|ইউজার|ইউজার সংখ্যা|কতজন ইউজার|কত ইউজার|koto user|user count|uptime|active users?)$/.test(text) ||
      /^(?:মোট |সক্রিয় |একটিভ |total |active |mot )?(?:ইউজার|ব্যবহারকারী|users?) (?:কত|কতজন|কয়জন|কয়জন|koto|koyjon)(?: আছে| ase| ache)?$/.test(text)) {
    const r = await ctx.run('get_bot_status',{});
    if (!r.ok) return failure(r);
    return ['📊 বটের অবস্থা','মোট ইউজার '+r.totalUsersCount,'২৪ ঘণ্টায় সক্রিয় '+r.activeUsers24h,
      'ব্যান '+r.bannedUsersCount,'চ্যানেল ও গ্রুপ '+r.totalTargetsCount,'চালু আছে '+r.uptime].join('\n');
  }
  const user = text.match(/^(?:user|ইউজার) (@[a-z0-9_]{1,32}|\d{1,16})$/);
  if (user) {
    const r = await ctx.run('get_user_details',user[1].startsWith('@') ? {username:user[1]} : {userId:user[1]});
    if (!r.ok) return failure(r);
    return [r.name, 'ID '+r.userId, r.banned ? 'ব্যান করা আছে' : 'ব্যান করা নেই',
      'ব্যবহার '+r.uses, 'শেষ ব্যবহার (UTC) '+r.lastSeen].join('\n');
  }
  const targets = lookup && /(?:চ্যানেল|গ্রুপ|channels?|groups?)/.test(query) &&
    /তালিকা|লিস্ট|দেখা|কত|dekha|list|show|koto/.test(query);
  if (targets || /^(?:(?:আমার|my|amar|list) )?(?:channels?|চ্যানেল|groups?|গ্রুপ)(?: list| তালিকা)?$/.test(text)) {
    const r = await ctx.run('list_channels_groups',{scope:'mine',chatType:/group|গ্রুপ/.test(text)?'group':'channel'});
    if (!r.ok) return failure(r);
    return ['মোট '+r.count,...r.items.slice(0,25).map((x:any)=>x.title+' · '+x.chatId)].join('\n');
  }
  if ((lookup && /(?:বট|bots?)/.test(query) && /কোন কোন|কোনগুলো|চলছে|লিস্ট|তালিকা|list|running|cholche|choltese/.test(query)) ||
      /^(?:bots|my bots|bot list|amar bot|আমার বট|বট লিস্ট|বটের তালিকা)$/.test(text)) {
    const r = await ctx.run('manage_user_bot',{action:'list'});
    if (!r.ok) return failure(r);
    return r.processes.map((p:any)=>p.projectKey+' · '+p.status).join('\n') || 'কোনো ইউজার বট পাওয়া যায়নি।';
  }
  const bot = raw.match(/^(?:bot|বট) (start|restart|stop|চালু|রিস্টার্ট|বন্ধ) ([a-z0-9_.-]{1,60})$/i);
  if (bot) {
    const action = bot[1]==='চালু'?'start':bot[1]==='বন্ধ'?'stop':bot[1]==='রিস্টার্ট'?'restart':bot[1].toLowerCase();
    const list = await ctx.run('manage_user_bot',{action:'list'});
    if (!list.ok) return failure(list);
    if (!list.processes.some((p:any)=>p.projectKey===bot[2])) return 'আগে bots লিখে সঠিক KEY দেখুন।';
    const r = await ctx.run('manage_user_bot',{action,projectKey:bot[2]});
    return r.ok ? bot[2]+' · '+r.status : failure(r);
  }
  const inbox = text.match(/^(?:inbox|ইনবক্স)(?: (on|off|status|চালু|বন্ধ|স্ট্যাটাস))?$/);
  if (inbox) {
    const status = !inbox[1] || ['status','স্ট্যাটাস'].includes(inbox[1]);
    const r = status ? await ctx.run('get_ai_config',{}) :
      await ctx.run('set_inbox_ai_enabled',{enabled:['on','চালু'].includes(inbox[1])});
    if (!r.ok) return failure(r);
    return (r.inboxAiEnabled?'ইনবক্স অটো রিপ্লাই চালু':'ইনবক্স অটো রিপ্লাই বন্ধ') +
      (status ? '\nOwner '+r.ownerPresence.manualStatus+(r.ownerPresence.paused?' · বিরতি':'') : '');
  }
  const owner = text.match(/^(?:owner|আমি|ami) (online|offline|auto|অনলাইন|অফলাইন|অটো)$/);
  if (owner) {
    const mode = owner[1]==='অনলাইন'?'online':owner[1]==='অফলাইন'?'offline':owner[1]==='অটো'?'auto':owner[1];
    const r = await ctx.run('set_owner_presence',{manualStatus:mode});
    return r.ok ? 'Owner · '+r.ownerPresence.manualStatus : failure(r);
  }
  const broadcast = raw.match(/^(?:broadcast|ব্রডকাস্ট)\s*[:ঃ]\s*([\s\S]+)$/i);
  if (broadcast) {
    if (!ctx.canBroadcast) return '⛔ ব্রডকাস্টের অনুমতি নেই।';
    const message = broadcast[1].trim();
    if (!message || message.length>4000) return '১–৪০০০ অক্ষরের বার্তা দিন।';
    if (!await ctx.confirm('📢 ব্রডকাস্টের বার্তা\n'+message.slice(0,700)+(message.length>700?'…':'')+'\nব্যান ছাড়া সব ইউজারকে পাঠাব?'))
      return 'ব্রডকাস্ট বাতিল হয়েছে।';
    const r = await ctx.run('broadcast_message',{targetMode:'all',text:message});
    if (!r.ok) return failure(r);
    if (!r.broadcastJob.completion) return 'এই ব্রডকাস্ট আগেই শুরু হয়েছে।';
    const report: BroadcastReport = await r.broadcastJob.completion;
    return '📢 ব্রডকাস্ট শেষ। মোট '+report.totalTargeted+' · পাঠানো '+report.deliveredCount+
      ' · ব্যর্থ '+report.failedCount+' · অনিশ্চিত '+report.unknownCount;
  }
  const request = mediaRequest(raw,ctx.hasLink);
  if (request) {
    if (!ctx.hasLink) {
      ctx.rememberFormat?.(request);
      return 'লিংকটা পাঠান অথবা লিংকের মেসেজে রিপ্লাই করুন।';
    }
    let mode = request === 'ask' && !words(raw) ? ctx.pendingFormat || request : request;
    if (mode === 'ask') {
      const choice = await ctx.chooseFormat?.();
      if (!choice) return 'ডাউনলোড করিনি। ভিডিও বা অডিও লিখে আবার বলুন।';
      mode = choice;
    }
    const r = await ctx.run('download_media',{mode,link:1});
    return r.ok && r.sent ? '✅ পাঠানো হয়েছে।' : failure(r);
  }
  return ctx.unavailableText || 'লোকাল অটোমেশনে এই কাজটি নেই। কমান্ড দেখতে help লিখুন।';
}
