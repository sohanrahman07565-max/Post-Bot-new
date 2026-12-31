// Only fixed, recognized error labels may reach Telegram, never arbitrary log text.
const signatures: [RegExp,string,string][] = [
  [/ENOSPC|no space left on device/i,'ডিস্কে জায়গা নেই (ENOSPC)','Disk full (ENOSPC)'],
  [/EADDRINUSE|address already in use/i,'পোর্টটি ব্যবহৃত হচ্ছে (EADDRINUSE)','Port already in use (EADDRINUSE)'],
  [/409.*conflict|terminated by other getUpdates/i,'Telegram polling সংঘাত (409)','Telegram polling conflict (409)'],
  [/NODE_MODULE_VERSION|compiled against a different Node/i,'Node.js ও নেটিভ মডিউলের ভার্সন মিলছে না','Native module built for another Node.js version'],
  [/Could not locate the bindings file|ERR_DLOPEN_FAILED/i,'নেটিভ মডিউল লোড হয়নি','Native binding could not be loaded'],
  [/cannot find module ['"]better-sqlite3['"]|cannot find package ['"]better-sqlite3['"]/i,'better-sqlite3 মডিউল পাওয়া যায়নি','Missing better-sqlite3 module'],
  [/could not find any python|can.t find python executable|python3?: (?:command )?not found/i,'বিল্ডের জন্য Python পাওয়া যায়নি','Python unavailable for build'],
  [/(?:g\+\+|make|gcc): (?:command )?not found|not found: (?:make|g\+\+|gcc)|spawn make ENOENT/i,'C++ বিল্ড টুল পাওয়া যায়নি','Missing native build tools'],
  [/EACCES|permission denied|access denied/i,'অনুমতি নেই','Permission denied'],
  [/ETARGET|No matching version found/i,'প্যাকেজের চাওয়া ভার্সন পাওয়া যায়নি','Requested package version unavailable'],
  [/ERESOLVE/i,'প্যাকেজের ভার্সনে দ্বন্দ্ব (ERESOLVE)','Dependency conflict (ERESOLVE)'],
  [/EAI_AGAIN|ENOTFOUND/i,'সার্ভারের ঠিকানা খুঁজে পাওয়া যায়নি','DNS lookup failed'],
  [/ETIMEDOUT|ECONNRESET/i,'নেটওয়ার্ক সংযোগে সমস্যা','Network timeout or reset'],
  [/killed signal terminated program cc1(?:plus)?/i,'কম্পাইলার বন্ধ হয়েছে, মেমোরির চাপ থাকতে পারে','Native compiler killed, possible memory pressure'],
  [/gyp ERR!|node-gyp.*failed/i,'নেটিভ মডিউল বিল্ড ব্যর্থ (node-gyp)','Native build failed (node-gyp)'],
  [/MODULE_NOT_FOUND|Cannot find (?:module|package)|ModuleNotFoundError/i,'প্রয়োজনীয় মডিউল পাওয়া যায়নি','Required module missing'],
  [/SyntaxError:/i,'কোডে সিনট্যাক্স এরর','Syntax error'],
  [/cannot connect to the docker daemon|sandbox unavailable|spawn docker ENOENT/i,'Docker রানার পাওয়া যায়নি','Docker runner unavailable'],
  [/no such file|not a directory|ENOENT/i,'ফাইল বা ফোল্ডার পাওয়া যায়নি','File or folder missing'],
  [/command not found/i,'কমান্ড পাওয়া যায়নি','Command not found']
];

export function diagnose(result:any) {
  const text=[result?.stderr,result?.stdout,result?.output,result?.error,
    Array.isArray(result?.logs)?result.logs.join('\n'):result?.logs]
    .map(v=>String(v??'').slice(-64000)).join('\n').replace(/\x1b\[[0-9;]*m/g,'');
  const match=signatures.find(([pattern])=>pattern.test(text));
  if(!match) return;
  return {bn:match[1],en:match[2]};
}

export function recoveryHint(result:any) {
  if(result.uncertain || result.timedOut || result.stillRunning)
    return 'Outcome unknown. Inspect state only. Never replay the command.';
  const cause=result.diagnostic?.en || '';
  if(/compiler killed/i.test(cause))
    return 'Do not replace the database or repeat npm install. For an authorized run, check managed processes and use manage_user_bot start once. The worker verifies and repairs better-sqlite3 in a dedicated build container. Otherwise inspect memory limits.';
  if(/native|better-sqlite3|python/i.test(cause))
    return 'Inspect Node version and ABI, installed and locked dependency versions, Python, make and g++ in the same project sandbox. Read the first build error. Preserve the database and driver. Never migrate or replace storage without explicit approval.';
  return 'Use a different read-only diagnostic in the same project. Inspect the failure before changing anything. Retry only after a relevant fix. Preserve existing data.';
}
