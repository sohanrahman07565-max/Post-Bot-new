import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'agent-test-'));
process.env.HOME = dir;
process.env.DB_PATH = join(dir, 'test.db');
process.env.AI_INBOX_CONFIG_PATH = join(dir, 'ai.json');
process.env.AP_CONFIG_PATH = join(dir, 'ap.json');
process.env.ADMIN_IDS = '111';
const { db, upsertAiProviderConfig } = await import('../server/db.ts');
const { runMultiProviderAgentTurn, boxTools } = await import('../server/ai.ts');
upsertAiProviderConfig({ provider: 'openai', apiKey: 'mock-test-only', enabled: true });
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const input = {
  systemInstruction: 'Test', history: [], userPrompt: 'Check these users', audioInput: null,
  toolDeclarations: [{ name: 'get_user_details' }, { name: 'send_bot_message' }]
};
function reply(name?: string, args: any = {}) {
  return Response.json({ choices: [{ message: name ? {
    role: 'assistant', content: null, tool_calls: [{ id: 't', type: 'function',
      function: { name, arguments: JSON.stringify(args) } }]
  } : { role: 'assistant', content: 'All checks finished.' } }] });
}

test('waits for actual results and continues beyond six rounds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const events: any[] = [];
  const gate = signal();
  const started = signal();
  const requests: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    requests.push(JSON.parse(init.body));
    return ++calls <= 8 ? reply('get_user_details', { id: calls }) : reply();
  });
  const pending = runMultiProviderAgentTurn({
    ...input, onActivity: event => events.push(event),
    executeTool: async (_name, args) => {
      started.resolve();
      await gate.promise;
      return { ok: true, id: args.id };
    }
  });
  await started.promise;
  t.mock.timers.tick(200_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(events.at(-1).toolName, 'get_user_details');
  gate.resolve();
  assert.equal((await pending).text, 'All checks finished.');
  assert.equal(calls, 9);
  assert.deepEqual(events.filter(e => e.step).map(e => e.step), [1,2,3,4,5,6,7,8]);
  assert.deepEqual(requests.slice(1).map(r => JSON.parse(r.messages.at(-1).content).id), [1,2,3,4,5,6,7,8]);
});

test('progress is generated in the same request and is never an action argument or cache key', async t => {
  const requests: any[] = [];
  const steps: any[] = [];
  const sends: any[] = [];
  const sentences = ['আপনার ঘোষণাটি পাঠাচ্ছি।', 'একই ঘোষণাটি পাঠাচ্ছি।'];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    requests.push(JSON.parse(init.body));
    return requests.length <= 2
      ? reply('send_bot_message', { text: 'hello', progress_text: sentences[requests.length - 1] })
      : reply();
  });
  await runMultiProviderAgentTurn({
    ...input, onActivity: ev => { if (ev.step) steps.push(ev); },
    executeTool: async (_name, args) => { sends.push(args); return { ok: true }; }
  });
  assert.equal(requests.length, 3);
  for (const tool of requests[0].tools) {
    assert.ok(tool.function.parameters.required.includes('progress_text'));
    assert.equal(tool.function.parameters.properties.progress_text.type, 'string');
  }
  assert.deepEqual(sends, [{ text: 'hello' }]);
  assert.deepEqual(steps.map(e => e.progressText), [sentences[0]]);
});

test('missing and unsafe progress fall back without an extra model call', async t => {
  let calls = 0;
  const steps: any[] = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls === 1) return reply('get_user_details', { id: 1 });
    if (calls === 2) return reply('get_user_details', { id: 2, progress_text: 'Looking up token=abc123' });
    return reply();
  });
  await runMultiProviderAgentTurn({
    ...input, onActivity: ev => { if (ev.step) steps.push(ev); },
    executeTool: async () => ({ ok: true })
  });
  assert.equal(calls, 3);
  assert.equal(steps.length, 2);
  assert.ok(steps.every(e => !e.progressText && e.detail === 'Reading user details'));
});

test('repeated writes stop without a false success message', async t => {
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => reply('send_bot_message', { text: 'hello' }));
  const result = await runMultiProviderAgentTurn({
    ...input, executeTool: async () => { sends++; return { ok: false, error: 'private detail' }; }
  });
  assert.equal(sends, 1);
  assert.match(result.text, /Stopped.*\n.*\n❌ Sending message/);
  assert.doesNotMatch(result.text, /private detail/);
});

test('temporary provider failure resumes with tool results without sending twice', async t => {
  const requests: any[] = [];
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 2) return Response.json({ error: { message: 'Service unavailable' } }, { status: 503 });
    if (requests.length === 4) return reply();
    return reply('send_bot_message', requests.length === 1 ? { text: 'hello', id: 1 } : { id: 1, text: 'hello' });
  });
  const result = await runMultiProviderAgentTurn({
    ...input, executeTool: async () => { sends++; return { ok: true, receipt: 'receipt-111' }; }
  });
  assert.equal(result.text, 'All checks finished.');
  assert.equal(sends, 1);
  assert.match(requests[2].messages.at(-1).content, /receipt-111/);
});

test('closing the agent during a tool prevents the next inference', async t => {
  let cancelled = false, calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return reply('get_user_details'); });
  await runMultiProviderAgentTurn({
    ...input, isCancelled: () => cancelled,
    executeTool: async () => { cancelled = true; return { ok: true }; }
  });
  assert.equal(calls, 1);
});

test('Telegram shows the specific tool while awaiting the next model request and blocks overlapping work', async t => {
  const { Telegraf, Telegram } = await import('telegraf');
  const { configureBotHandlers } = await import('../server/bot.ts');
  const bot = new Telegraf<any>('fake');
  bot.botInfo = { id: 42, username: 'testbot', first_name: 'test', is_bot: true } as any;
  configureBotHandlers(bot);
  const messages: string[] = [];
  const edits:number[]=[];
  const removed:number[]=[];
  const gate = signal();
  const evaluating = signal();
  const done = signal();
  let calls = 0;
  t.mock.method(Telegram.prototype, 'callApi', async (_method: string, payload: any) => {
    if (_method==='editMessageText') edits.push(payload.message_id);
    if (_method==='deleteMessage') removed.push(payload.message_id);
    if (payload.text) {
      const text = payload.text.normalize('NFKC');
      messages.push(text);
      if (text.includes('All checks finished')) done.resolve();
    }
    return { message_id: 5 };
  });
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return reply('get_bot_status', { progress_text: 'I am checking how many users can receive your broadcast.' });
    evaluating.resolve();
    await gate.promise;
    return reply();
  });
  const send = (n: number) => bot.handleUpdate({ update_id: n, message: {
    message_id: n, date: Math.floor(Date.now()/1000), chat: { id: 111, type: 'private', first_name: 'Admin' },
    from: { id: 111, is_bot: false, first_name: 'Admin' }, text: '/ai check status',
    entities: [{ offset: 0, length: 3, type: 'bot_command' }]
  } });
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(Error('job timeout')), 3000).unref());
  try {
    await Promise.race([send(1), timeout]);
    await Promise.race([evaluating.promise, timeout]);
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(messages.at(-1)?.includes('ফল পেয়েছি'.normalize('NFKC')) && messages.at(-1)?.includes('how many users can receive your broadcast'),messages.join('|'));
    assert.ok(edits.length && edits.every(id=>id===5));
    assert.ok(!removed.includes(5));
    await send(2);
    assert.equal(calls, 2);
    assert.doesNotMatch(messages.join('\n'), /get_bot_status|Step 1 ·/);
    assert.ok(messages.some(text => text.includes('আগের কাজটি')));
  } finally { gate.resolve(); }
  await Promise.race([done.promise, timeout]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(removed.includes(5));
});

test('AI waits for one owner answer, resumes the tool chain and cancels stale questions', async t => {
  const { Telegraf, Telegram } = await import('telegraf');
  const { configureBotHandlers } = await import('../server/bot.ts');
  const bot = new Telegraf<any>('fake');
  bot.botInfo = { id: 42, username: 'testbot', first_name: 'Test', is_bot: true } as any;
  configureBotHandlers(bot);
  let n = 100;
  const menus: any[] = [], requests: any[] = [], edits: any[] = [];
  const chat = { id: 111, type: 'private', first_name: 'Admin' };
  const from = { id: 111, is_bot: false, first_name: 'Admin' };
  const send = (text: string) => bot.handleUpdate({ update_id: ++n, message: {
    message_id: n, chat, from, date: 1, text,
    entities: text.startsWith('/ai') ? [{ type: 'bot_command', offset: 0, length: 3 }] : []
  }} as any);
  const tap = (menu: any, option: number, user = 111, messageId = menu.message_id) =>
    bot.handleUpdate({ update_id: ++n, callback_query: {
      id: String(n), from: {...from, id: user}, data: menu.buttons[option].callback_data, chat_instance: '1',
      message: { chat, date: 1, message_id: messageId, text: menu.text }
    }} as any);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  t.mock.method(Telegram.prototype, 'callApi', async (method: string, data: any) => {
    const message_id = data.message_id || ++n;
    const buttons = data.reply_markup?.inline_keyboard?.flat();
    if (method === 'sendMessage' && buttons?.[0]?.callback_data?.startsWith('aiq:'))
      menus.push({ message_id, buttons, text: data.text });
    if (method === 'editMessageText') edits.push(data);
    return { message_id };
  });
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.messages.at(-1).role === 'tool') {
      const result=JSON.parse(body.messages.at(-1).content);
      if(result.ok===false) return Response.json({choices:[{message:{content:'The question could not be sent.'}}]});
      return reply();
    }
    if (body.messages.at(-1).content.includes('clone my repo'))
      return reply('ask_inline_question',{question:'GitHub থেকে আনব নাকি ZIP আপলোড করবেন?',options:['GitHub','ZIP আপলোড']});
    if (body.messages.at(-1).content === 'check progress')
      return reply('ask_inline_question', { question: 'Installation complete.', options: ['OK', 'Continue'] });
    return reply('ask_inline_question', { question: 'Which format?', options: ['Video', 'MP3'] });
  });

  await send('/ai ask me using buttons');
  await settle();
  assert.ok(requests[0].tools.some((tool: any) => tool.function.name === 'ask_inline_question'));
  assert.equal(requests.length, 1);
  const first = menus[0];
  assert.equal(first.text, 'Which format?');
  assert.deepEqual(first.buttons.slice(0, 2).map((b: any) => b.text.normalize('NFKC')), ['Video', 'MP3']);
  await tap(first, 0, 222);
  await tap(first, 0, 111, first.message_id + 1);
  assert.equal(requests.length, 1);
  await Promise.all([tap(first, 1), tap(first, 0)]);
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[1].messages.at(-1).content).answer, 'MP3');
  assert.ok(edits.some(e => e.message_id === first.message_id && e.reply_markup.inline_keyboard.length === 0));

  await send('Ask another question');
  await settle();
  await tap(first, 1);
  assert.equal(requests.length, 3);
  await tap(menus[1], 2);
  await settle();
  assert.equal(requests.length, 3);
  await send('Ask me again');
  await settle();
  assert.equal(menus[2].buttons.length, 3);
  assert.match(menus[2].buttons[2].callback_data, /:cancel$/);
  assert.equal(requests.length, 4);
  await send('Audio only');
  await settle();
  assert.equal(JSON.parse(requests[4].messages.at(-1).content).answer, 'Audio only');
  await send('check progress');
  await settle();
  assert.equal(menus.length, 3);
  assert.match(JSON.parse(requests[6].messages.at(-1).content).error, /ordinary text/);
  await send('https://github.com/example/test');
  await settle();
  assert.equal(requests.length,7);
  await send('ক্লোন করে রান করো না');
  await settle();
  assert.equal(requests.length,7);
  await send('explain git clone my repo workflow');
  await settle();
  assert.equal(menus.length,3);
  assert.equal(JSON.parse(requests[8].messages.at(-1).content).skipped,true);
});

test('ZIP during an active turn is extracted once and resumes the request', async t => {
  const { Telegraf, Telegram } = await import('telegraf');
  const { configureBotHandlers } = await import('../server/bot.ts');
  const { execFileSync } = await import('node:child_process');
  const { readFileSync } = await import('node:fs');
  const zip = execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.stdout.buffer,"w"); z.writestr("nested/bot.py","print(1)"); z.close()']);
  const bot = new Telegraf<any>('fake');
  bot.botInfo = {id:42, username:'testbot', first_name:'test', is_bot:true} as any;
  configureBotHandlers(bot);
  const gate = signal(), started = signal(), processed = signal(), asked = signal(), resumed = signal();
  const messages: string[] = [];
  let calls = 0, downloads = 0, n = 1;
  const send = (body: any) => bot.handleUpdate({update_id: ++n, message: {
    message_id:n,date:1,chat:{id:111,type:'private'},from:{id:111,is_bot:false,first_name:'Admin'}, ...body
  }} as any);
  t.mock.method(Telegram.prototype, 'getFileLink', async () => new URL('https://example.test/upload.zip'));
  t.mock.method(Telegram.prototype, 'callApi', async (_method:string, data:any) => {
    if (data.text) messages.push(data.text.normalize('NFKC'));
    if (data.text === 'Upload ZIP?') asked.resolve();
    return {message_id:++n};
  });
  t.mock.method(globalThis, 'fetch', async (url:string, init:any) => {
    if (url === 'https://example.test/upload.zip') {downloads++; return new Response(zip);}
    if (++calls === 1) {started.resolve(); await gate.promise; return Response.json({choices:[{message:{content:'Which bot?'}}]});}
    if (calls === 3) return reply('ask_inline_question', {question:'Upload ZIP?', options:['Upload ZIP','Skip']});
    if (init.body.includes('~/users/111/Project') && init.body.includes('nested')) processed.resolve();
    if (calls === 4 && init.body.includes('review my new project') && init.body.includes('~/users/111/Second')) resumed.resolve();
    return reply();
  });
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_,reject) => { timer = setTimeout(() => reject(Error(messages.join('\n'))),5000); });
  t.after(() => clearTimeout(timer));
  await send({text:'/ai run my bot', entities:[{type:'bot_command',offset:0,length:3}]});
  await Promise.race([started.promise,timeout]);
  const doc = {document:{file_name:'Project.zip',file_id:'a',file_unique_id:'same',file_size:zip.length}};
  await send(doc);
  await send(doc);
  assert.equal(downloads,0);
  gate.resolve();
  await Promise.race([processed.promise,timeout]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads,1);
  assert.equal(readFileSync(join(dir,'bot-terminal-home/users/111/Project/nested/bot.py'),'utf8'),'print(1)');
  assert.ok(messages.some(x=>x.includes('ZIP খুলেছি')));
  await send({text:'review my new project'});
  await Promise.race([asked.promise,timeout]);
  await new Promise(resolve => setImmediate(resolve));
  await send({document:{...doc.document,file_id:'b',file_unique_id:'other',file_name:'Second.zip'}});
  await Promise.race([resumed.promise,timeout]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(downloads,2);
});

test('fresh process logs reach the model and stalled polling gets a final answer', async t => {
  const bodies:any[] = [];
  let logs = 0;
  t.mock.method(globalThis,'fetch',async (_url:string, init:any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return body.tools?.length ? reply('manage_user_bot',{action:'logs'}) : reply();
  });
  const result = await runMultiProviderAgentTurn({...input,toolDeclarations:[{name:'manage_user_bot'}],
    executeTool:async () => ({ok:true,status:'running',logs:[...Array(40).fill('setup'.repeat(50)),++logs===1?'installing':'ready now']})});
  assert.equal(logs,4);
  assert.match(JSON.parse(bodies[2].messages.at(-1).content).logs,/ready now$/);
  assert.match(result.text,/All checks finished/);
});

test('failed command keeps its error tail and retries after a fix',async t=>{
  let runs=0;
  const calls:any[]=[];
  t.mock.method(globalThis,'fetch',async (_url:string,init:any)=>{
    calls.push(JSON.parse(init.body));
    return calls.length>3 ? reply() : reply('run_terminal_command',{command:calls.length===2?'cd correct':'npm test'});
  });
  await runMultiProviderAgentTurn({...input,toolDeclarations:[{name:'run_terminal_command'}],
    executeTool:async (_name,args)=>args.command==='cd correct'?{ok:true,cwd:'correct'}:
      {ok:++runs>1,exitCode:runs===1?7:0,stdout:'x'.repeat(4000),stderr:'y'.repeat(4000)+'missing module'}});
  const first = JSON.parse(calls[1].messages.at(-1).content);
  assert.equal(first.exitCode,7);
  assert.match(first.stderr,/missing module$/);
  assert.equal(runs,2);
});

test('short activation, provider first, local fallback and recovery without replay',async t=>{
  const { Telegraf, Telegram } = await import('telegraf');
  const { configureBotHandlers } = await import('../server/bot.ts');
  const bot=new Telegraf<any>('fake');
  bot.botInfo={id:42,username:'testbot',first_name:'test',is_bot:true} as any;
  configureBotHandlers(bot);
  const messages:string[]=[];
  let calls=0, id=0;
  t.mock.method(Telegram.prototype,'callApi',async(method:string,p:any)=>{
    if (method==='sendMessage') messages.push(p.text.normalize('NFKC'));
    return {message_id:123};
  });
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    if(calls===2 || calls===5) return Response.json({error:{message:'Bad request'}},{status:400});
    if(calls===4) return reply('get_bot_status');
    return reply();
  });
  const send=async(text:string)=>{
    const offset=messages.length;
    await bot.handleUpdate({update_id:++id,message:{message_id:id,date:123,chat:{id:111,type:'private',first_name:'Admin'},
      from:{id:111,is_bot:false,first_name:'Admin'},text,entities:[{offset:0,length:3,type:'bot_command'}]}});
    for(let i=0;i<100 && messages.length===offset;i++) await new Promise(r=>setTimeout(r,10));
    await new Promise(r=>setImmediate(r));
    return messages.slice(offset).join('\n');
  };
  assert.equal(await send('/ai'),'AI mode on');
  assert.equal(calls,0);
  assert.match(await send('/ai user koto'),/All checks finished/);
  assert.match(await send('/ai user koto'),/মোট ইউজার/);
  assert.match(await send('/ai user koto'),/All checks finished/);
  const afterTool=await send('/ai user koto');
  assert.doesNotMatch(afterTool,/মোট ইউজার/);
  assert.match(afterTool,/Checking bot status/);
  assert.doesNotMatch(afterTool,/get_bot_status/);
  assert.equal(calls,5);
});

test('a wait-only plan gets one corrective turn before execution',async t=>{
  let calls=0;
  let runs=0;
  t.mock.method(globalThis,'fetch',async (_url:string,init:any)=>{
    calls++;
    if(calls===1) return Response.json({choices:[{message:{content:'File check kore nichchi. Ektu opekkha korun.'}}]});
    if(calls===2){
      assert.match(JSON.parse(init.body).messages.at(-1).content,/No tool ran/);
      return reply('get_user_details',{id:5});
    }
    return reply();
  });
  const result=await runMultiProviderAgentTurn({...input,executeTool:async()=>{runs++;return {ok:true};}});
  assert.equal(runs,1);
  assert.equal(calls,3);
  assert.equal(result.text,'All checks finished.');
});

test('a second wait-only promise cannot spin indefinitely',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    return Response.json({choices:[{message:{content:'কাজ করছি। একটু অপেক্ষা করুন।'}}]});
  });
  const result=await runMultiProviderAgentTurn({...input,executeTool:async()=>assert.fail()});
  assert.equal(calls,2);
  assert.equal(result.allFailed,true);
});

test('terminal progress uses natural narration or a purpose-specific safe fallback', async t => {
  const steps: string[] = [];
  const actions = [
    ['unzip -l upload.zip', 'run_terminal_command'],
    ['cat package.json', 'Inspecting settings -pc'],
    ['npm ci', 'Installing the libraries for your bot']
  ];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const next = actions[calls++];
    return next ? reply('run_terminal_command', { command: next[0], progress_text: next[1] }) : reply();
  });
  await runMultiProviderAgentTurn({
    ...input, toolDeclarations: [{ name: 'run_terminal_command' }],
    onActivity: ev => { if (ev.step) steps.push(ev.progressText || ev.detail || ''); },
    executeTool: async () => ({ ok: true })
  });
  assert.deepEqual(steps, ['Inspecting ZIP file', 'Inspecting project settings', 'Installing the libraries for your bot']);
  assert.equal(calls, 4);
});


test('compact InstaBox tools include user lookup for Bengali/Banglish count requests', () => {
  const tools = [
    'ask_inline_question','exit_ai_agent','get_bot_status','list_users','get_user_details',
    'run_terminal_command','manage_project_file','manage_user_bot','send_workspace_file'
  ].map(name => ({ function: { name } }));
  for (const prompt of ['আমাদের বটে ইউজার কতজন?', 'amader bot e koyjon user ache?', 'user kotogula']) {
    const selected = boxTools(tools, prompt).map(t => t.function.name);
    assert.ok(selected.includes('list_users'), prompt);
  }
});

test('compact InstaBox tools include terminal and project tools for natural file deletion requests', () => {
  const tools = [
    'ask_inline_question','exit_ai_agent','get_bot_status','list_users',
    'run_terminal_command','manage_project_file','manage_user_bot','send_workspace_file'
  ].map(name => ({ function: { name } }));
  for (const prompt of ['এই ফাইলটা মুছে দাও', 'amar project er package.json delete kore dao', 'delete this file']) {
    const selected = boxTools(tools, prompt).map(t => t.function.name);
    assert.ok(selected.includes('run_terminal_command'), prompt);
    assert.ok(selected.includes('manage_project_file'), prompt);
  }
});

test('Bengali and Banglish user-count questions fetch exact totals from the database tool before answering', async t => {
  t.mock.method(globalThis, 'fetch', async () => reply());
  for (const userPrompt of ['আমাদের বটে ইউজার কতজন?', 'amader bot e koyjon user ache?']) {
    let executed: any = null;
    const result = await runMultiProviderAgentTurn({
      ...input,
      userPrompt,
      toolDeclarations: [{ name: 'list_users' }],
      executeTool: async (name, args) => {
        executed = { name, args };
        return { ok: true, totalUsersCount: 37, activeUsersCount: 35, bannedUsersCount: 2, users: [] };
      }
    });
    assert.deepEqual(executed, { name: 'list_users', args: { filter: 'all', limit: 1 } });
    assert.equal(result.text, 'All checks finished.');
  }
});

const say=(content:string)=>Response.json({choices:[{message:{role:'assistant',content}}]});
test('an explanation cannot replace action and inspection cannot prove a successful launch',async t=>{
  const outcomes:any[]=[];
  const responses=[
    say('আপনার ব্যাকআপ ফাইল আপলোড করুন।'),
    reply('manage_project_file',{action:'list'}),
    say('বট চালু হয়েছে।'),
    reply('manage_user_bot',{action:'start'}),
    say('বটের প্রসেস চলছে।')
  ];
  t.mock.method(globalThis,'fetch',async()=>responses.shift()!);
  const result=await runMultiProviderAgentTurn({...input,userPrompt:'https://github.com/example/bot এটা ঠিক করে বট চালু করো',
    toolDeclarations:[{name:'manage_project_file'},{name:'manage_user_bot'}],
    onObservation:step=>outcomes.push(step),
    executeTool:async name=>name==='manage_project_file'?{ok:true,files:['bot.py']}:{ok:true,status:'running',pid:123}});
  assert.equal(result.text,'বটের প্রসেস চলছে।');
  assert.deepEqual(outcomes.map(o=>o.changed),[false,true]);
  assert.equal(responses.length,0);
});

test('only first action runs before a result, false completion after error prompts diagnosis',async t=>{
  const commands:string[]=[];
  let n=0;
  t.mock.method(globalThis,'fetch',async(_url:string,init:any)=>{
    const last=JSON.parse(init.body).messages.at(-1);
    switch(++n){
      case 1: return Response.json({choices:[{message:{role:'assistant',tool_calls:['npm test','npm start'].map((command,id)=>({
        type:'function',id:String(id),function:{name:'run_terminal_command',arguments:JSON.stringify({command})}}))}}]});
      case 2: assert.equal(JSON.parse(last.content).skipped,true);return say('Done!');
      case 3: assert.match(last.content,/did not confirm/);return reply('run_terminal_command',{command:'pwd'});
      default:return say('Tests failed because the current folder has no package.json.');
    }
  });
  const result=await runMultiProviderAgentTurn({...input,userPrompt:'check this project',toolDeclarations:[{name:'run_terminal_command'}],
    executeTool:async(_,args)=>{commands.push(args.command);return commands.length===1?{ok:false,exitCode:1,stderr:'ENOENT'}:{ok:true,exitCode:0};}});
  assert.deepEqual(commands,['npm test','pwd']);
  assert.match(result.text,/Tests failed/);
});

test('timeout followed by another change cannot replay an uncertain operation',async t=>{
  let calls=0;
  const actions:string[]=[];
  t.mock.method(globalThis,'fetch',async()=>++calls===4?say('The initial result remains unknown.'):
    reply('run_terminal_command',{command:calls===2?'cd other':'npm run publish'}));
  await runMultiProviderAgentTurn({...input,userPrompt:'check publishing',toolDeclarations:[{name:'run_terminal_command'}],
    executeTool:async(_,args)=>{actions.push(args.command);return actions.length===1?{ok:false,timedOut:true}:{ok:true};}});
  assert.deepEqual(actions,['npm run publish','cd other']);
});

test('long local histories retain the original task and matched call/result pairs',async()=>{
  const {compactTurns}=await import('../server/agentLoop.ts');
  const messages:any[]=[{role:'system',content:'policy'},{role:'user',content:'fix project'}];
  for(let i=0;i<12;i++){
    messages.push({role:'assistant',tool_calls:[{id:i}]},{role:'tool',tool_call_id:i,content:'data'});
    compactTurns(messages,2,[],'fix project');
  }
  assert.match(messages[1].content,/^fix project/);
  assert.ok(messages.length<=10);
  for(let i=2;i<messages.length;i+=2) assert.equal(messages[i].tool_calls[0].id,messages[i+1].tool_call_id);
});

test('crash and native build diagnostics survive noisy tails without sending secrets or retrying installs',async t=>{
  const seen:any[]=[];
  const ran:string[]=[];
  t.mock.method(globalThis,'fetch',async(_url:string,init:any)=>{
    const last=JSON.parse(init.body).messages.at(-1);
    if(last.role==='tool') seen.push(JSON.parse(last.content));
    if(!seen.length) return reply('manage_user_bot',{action:'start'});
    return reply('run_terminal_command',{command:seen.length===2?'node -v':'npm install'});
  });
  const result=await runMultiProviderAgentTurn({...input,userPrompt:'বটটা ঠিক করো',
    toolDeclarations:[{name:'manage_user_bot'},{name:'run_terminal_command'}],
    executeTool:async(name,args)=>{
      ran.push(args.command||name);
      if(name==='manage_user_bot') return {ok:false,status:'crashed',exitCode:1,logs:[
        "Error: Cannot find module 'better-sqlite3'",'sensitive-value'.repeat(200)]};
      if(args.command==='node -v') return {ok:true,exitCode:0,stdout:'v24'};
      return {ok:false,exitCode:1,stderr:'gyp ERR! build error\n'+'sensitive-value'.repeat(200)};
    }});
  assert.deepEqual(ran,['manage_user_bot','npm install','node -v']);
  assert.match(seen[1].guidance,/Preserve the database/);
  assert.equal(seen[3].cached,true);
  assert.match(result.text,/better-sqlite3/);
  assert.match(result.text,/node-gyp/);
  assert.match(result.text,/বারবার/);
  assert.doesNotMatch(result.text,/sensitive-value/);
});
