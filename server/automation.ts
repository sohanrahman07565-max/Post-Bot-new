import type { BroadcastReport } from './broadcast.ts';

export const automationHelp = [
  '⚙️ লোকাল অটোমেশন চালু',
  'যেকোনো একটি নির্দেশ লিখুন',
  '• স্ট্যাটাস  /  user koto',
  '• user 123456  /  user @username',
  '• আমার চ্যানেল  /  groups',
  '• bots  /  bot restart KEY  /  bot stop KEY  /  bot start KEY',
  '• video LINK  /  mp3 LINK',
  '• inbox status  /  inbox on  /  inbox off',
  '• owner online  /  owner offline  /  owner auto',
  '• broadcast: আপনার বার্তা',
  '• বন্ধ করো'
].join('\n');

type Context = {
  run: (tool: string, args: Record<string, unknown>) => Promise<any>;
  confirm: (question: string) => Promise<boolean>;
  hasLink: boolean;
  canBroadcast: boolean;
};
const digits = (s: string) => s.replace(/[০-৯]/g, c => String('০১২৩৪৫৬৭৮৯'.indexOf(c)));
const failure = (r: any) => r.error?.includes('Permission denied') ? '⛔ এই কাজের অনুমতি নেই।'
  : r.error === 'User not found in database.' ? 'ইউজার পাওয়া যায়নি।'
  : '⚠️ কাজটি সম্পন্ন হয়নি। ' + String(r.error || '').slice(0, 240);

// Only exact commands can change state. Never treat user text as shell code.
export async function automate(input: string, ctx: Context): Promise<string> {
  const raw = input.trim();
  const text = digits(raw.normalize('NFC')).toLowerCase().replace(/\s+/g,' ')
    .replace(/[?!।]+$/,'').replace(/^(?:please|ভাই|vai|bhai) /,'')
    .replace(/ (?:দেখাও|দাও|dekhao|dekhaw|dao|daw)$/,'');
  if (/^(?:help|হেল্প|সাহায্য|hi|hello|হ্যালো|হাই|সালাম|আসসালামু আলাইকুম)$/.test(text)) return automationHelp;
  if (/^(?:(?:bot|বট|check) )?(?:status|স্ট্যাটাস|stats|অবস্থা|বটের অবস্থা|users?|ইউজার|ইউজার সংখ্যা|কতজন ইউজার|কত ইউজার|koto user|user count|uptime|active users?)$/.test(text) ||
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
  if (/^(?:(?:আমার|my|amar|list) )?(?:channels?|চ্যানেল|groups?|গ্রুপ)(?: list| তালিকা)?$/.test(text)) {
    const r = await ctx.run('list_channels_groups',{scope:'mine',chatType:/group|গ্রুপ/.test(text)?'group':'channel'});
    if (!r.ok) return failure(r);
    return ['মোট '+r.count,...r.items.slice(0,25).map((x:any)=>x.title+' · '+x.chatId)].join('\n');
  }
  if (/^(?:bots|my bots|bot list|amar bot|আমার বট|বট লিস্ট|বটের তালিকা)$/.test(text)) {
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
  if (/^(?:download|video|audio|mp3|ভিডিও|অডিও|গান|ডাউনলোড)(?:\s+(?:download|ডাউনলোড|করো|করে|দাও|koro|kore|dao|daw|https?:\/\/\S+))*$/i.test(raw) || /^https?:\/\/\S+$/i.test(raw)) {
    if (!ctx.hasLink) return 'ভিডিওর লিংক দিন অথবা লিংকে রিপ্লাই করুন।';
    const r = await ctx.run('download_media',{mode:/^(?:audio|mp3|অডিও|গান)/i.test(raw)?'audio':'video',link:1});
    return r.ok && r.sent ? '✅ পাঠানো হয়েছে।' : failure(r);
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
  return 'নির্দেশটি বুঝিনি।\n'+automationHelp;
}
