// Keep control decisions separate from user text and untrusted tool output.
export type Observation = {
  tool:string;
  action?:string;
  state:'failed'|'unknown'|'ok'|'observed';
  changed:boolean;
  status?:string;
  exitCode?:number;
};

export function observe(tool:string,args:any,result:any):Observation {
  const action=typeof args.action==='string' && /^[a-z_]{1,32}$/.test(args.action) ? args.action : undefined;
  const status=['running','stopped','crashed'].includes(result?.status)?result.status:undefined;
  const exitCode=Number.isInteger(result?.exitCode)?result.exitCode:undefined;
  const uncertain=result?.uncertain || result?.timedOut || result?.stillRunning;
  const failed=result?.ok===false || result?.skipped || status==='crashed' ||
    (tool==='run_terminal_command' && exitCode!==undefined && exitCode!==0);
  const state=uncertain?'unknown':failed?'failed':result?.ok===true?'ok':'observed';
  const inspection=/^(?:get_|list_|read_|search_|recall_|ask_)/.test(tool) ||
    ['list','logs','read','status','get','search'].includes(action||'') ||
    (tool==='run_terminal_command' && /^\s*(?:pwd|ls|cat|stat|head|tail|which|cd|find|grep|git\s+(?:status|log|diff))(?:\s|$)/.test(args.command||''));
  return {tool,action,state,changed:!inspection && state==='ok',status,exitCode};
}

// No extra inference for a normal conversation. A corrective turn may inspect
// a blocker, but must not repeat an unconfirmed effect.
export function reviewReply(request:string,reply:string,steps:Observation[]) {
  const last=steps.at(-1);
  const raw=request.startsWith('Telegram ZIP extracted successfully in ') ? request.split('\nAdmin request: ').at(-1) || '' : request;
  const task=raw.normalize('NFKC').replace(/https?:\/\/\S+/g,' ').split('\n[')[0].trim();
  const text=reply.normalize('NFKC').trim();
  const promise=/please wait|one moment|hang on|bear with me|একটু অপেক্ষা|অপেক্ষা করুন|এক মুহূর্ত|ope[kc]+ha|opeksha|ektu wait/i.test(text) &&
    /checking|starting|running|installing|looking into|i.ll|করছি|খুঁজছি|দেখছি|করব|করা হবে|korchi|korsi|korchhi|kortesi|kore (?:nichchi|nicchi|nechi)|kora hobe|korbo/i.test(text);
  if(promise) return 'Work is still pending.';
  const question=/^(?:how (?:do|to|can i)|why|explain|what does|কিভাবে|কীভাবে|কেন)|করো না|করবেন না|দিও না|\b(?:do not|don't|never|koro na)\b/i.test(task);
  const imperative=!question && /(?:করো|করুন|করেন|দাও|দিন|পাঠাও|দেখাও|দেখুন|লাগাও|খোঁজো|দেখে দে|চালাও|বানাও|বাদ দে|\b(?:koro|korun|koren|dao|daw|kore den|pathao|dekhao|check|run|start|restart|stop|clone|install|fix|deploy|update|send|download|create|edit|remove|delete|add|publish|verify)\b)/i.test(task);
  const negative=/failed|failure|could not|did not|was not|not (?:yet |able |running|done|complete)|cannot|can't|unable|missing|denied|error|ব্যর্থ|হয়নি|হয়নি|পারিনি|পাইনি|করিনি|যায়নি|যায়নি|হলো না|হয় নাই|সমস্যা|ত্রুটি|হচ্ছে না|চলছে না/i.test(text);
  const success=!negative && /\b(?:done|successfully|completed|finished|started|fixed|deployed|installed|sent|updated|running|ready|hoise|hoyeche|korechi)\b|সম্পন্ন|সফল|করেছি|দিয়েছি|দিয়েছি|চলছে|হয়েছে|হয়েছে|✅/i.test(text);
  if(last?.tool==='ask_inline_question' && !imperative) return;
  if(last && ['failed','unknown'].includes(last.state) && success)
    return 'The last result did not confirm success. Diagnose safely or report the precise blocker.';
  if(!imperative) return;
  if(last?.state==='failed' && ['run_terminal_command','manage_user_bot'].includes(last.tool)
    && /\b(?:fix|repair|debug|troubleshoot)\b|ঠিক কর|সমাধান কর/i.test(task)
    && steps.filter(s=>s.state==='failed').length===1 && negative && !/permission|denied|credentials|token|অনুমতি|টোকেন/i.test(text))
    return 'Check the cause using a different read-only diagnostic before giving up. Respect permissions and missing input.';
  if(!last) {
    const needsInput=/[?？]|confirm|which|specify|কোন|নিশ্চিত|লিংক দিন|অনুমতি|টোকেন|প্রয়োজন|প্রয়োজন/i.test(text);
    if(!needsInput || success || /backup|upload|ব্যাকআপ|আপলোড/i.test(text) && /github\.com|\.zip/i.test(request))
      return 'No evidence for the requested work. Inspect the supplied target first.';
    return;
  }
  if(!success) return;
  const failedAt=steps.map(s=>s.state==='failed'||s.state==='unknown').lastIndexOf(true);
  if(failedAt>=0 && !steps.slice(failedAt+1).some(s=>s.changed || s.status==='running') &&
     /\b(?:fix|install|deploy|edit|send|update|repair)\b|ঠিক কর|পাঠাও|ইনস্টল|বদল/i.test(task))
    return 'A diagnosis alone does not confirm recovery. Verify the requested effect or report the unresolved failure.';
  if(/\b(?:run|start|restart|chalu)\b|চালু|রান|রিস্টার্ট/i.test(task) &&
    /\bbot\b|বট|github\.com|\.zip/i.test(request) && !steps.some(s=>s.tool==='manage_user_bot' && s.status==='running' && s.state==='ok'))
    return 'Verify the requested bot with manage_user_bot. A file listing or install cannot prove it is running.';
  if(!steps.some(s=>s.changed) && /\b(?:install|edit|fix|send|deploy|publish|create|update|delete|remove|clone)\b|পাঠাও|এডিট|ঠিক কর|বদল|মুছে|ক্লোন|ইনস্টল/i.test(task)
    && !/already|আগে থেকেই|প্রয়োজন নেই|প্রয়োজন নেই/i.test(text))
    return 'Only inspection is confirmed. Complete the requested change or state why it is unnecessary or blocked.';
}

// Keep the original task and whole assistant/tool exchanges together. Dropping
// an individual tool response makes OpenAI-compatible histories invalid.
export function compactTurns(messages:any[],start:number,steps:Observation[],original:string) {
  if(messages.length-start<8) return;
  const rounds:number[]=[];
  for(let i=start;i<messages.length;i++) if(messages[i].role==='assistant') rounds.push(i);
  if(rounds.length<=4) return;
  const boundary=rounds.at(-3)!;
  const anchor=messages[start-1];
  if(typeof anchor?.content!=='string') return;

  anchor.content=original+'\n[Earlier tool observations] '+JSON.stringify(steps.map(s=>
    [s.tool,s.action,s.state,s.status||s.exitCode]))+'\nDo not repeat completed operations. Use the latest real results.';
  messages.splice(start,boundary-start);
}
