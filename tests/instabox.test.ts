import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(),'box-test-'));
process.env.HOME = home;
process.env.ADMIN_IDS = '111';
process.env.DB_PATH = path.join(home, 'test.db');
process.env.OPENAI_API_KEY = 'never-use';
const {linkFile, parsePrivateLink} = await import('../server/instabox.ts');
const host = 'https://11435-example.instabox.tech';
fs.mkdirSync(path.dirname(linkFile), {recursive:true});
fs.writeFileSync(linkFile,host+'/?_token=ibp_mock');
process.env.AI_INBOX_CONFIG_PATH=path.join(home,'ai.json');
const {db,getOrderedActiveAiCredentials,instaBox,agentCredentials,upsertAiProviderConfig} = await import('../server/db.ts');
const {runMultiProviderAgentTurn} = await import('../server/ai.ts');
test.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true});});

test('reject public links, plaintext and unrelated hosts',()=>{
  for (const link of [host,host.replace('https','http')+'/?_token=ibp_mock',
    host+'.example.org/?_token=ibp_mock']) assert.throws(()=>parsePrivateLink(link));
  assert.doesNotMatch(JSON.stringify(getOrderedActiveAiCredentials()),/ibp_mock/);
});

test('use the private chat route, then fail without external retries while paused',async t=>{
  const calls:any[]=[];
  t.mock.method(globalThis,'fetch',async (url:string, init:any)=>{
    calls.push({url,init});
    if(calls.length>1) return new Response('Paused',{status:503});
    return Response.json({choices:[{message:{content:'Ready.'}}]});
  });
  const run=()=>runMultiProviderAgentTurn({history:[],systemInstruction:'test',userPrompt:'Hi',
    toolDeclarations:[{name:'get_bot_status'}],audioInput:null,executeTool:async()=>({ok:true})});
  assert.equal((await run()).text,'Ready.');
  assert.equal((await run()).allFailed,true);
  assert.equal(calls.length,2);
  for(const {url,init} of calls){
    assert.equal(url,host+'/v1/chat/completions');
    assert.equal(init.headers.Authorization,'Bearer ibp_mock');
    assert.equal(init.redirect,'error');
    assert.equal(JSON.parse(init.body).model,'qwen3:4b');
    assert.doesNotMatch(init.body,/ibp_mock/);
  }
});

test('accept wrapped mobile links and diagnose missing private tokens without exposing input',()=>{
  const input = host.replace('example','exa\nmple')+'/?_\n token=ibp_aB-\u200b\nCd_2';
  assert.deepEqual(parsePrivateLink(input),{endpoint:host+'/v1/chat/completions',token:'ibp_aB-Cd_2'});
  assert.throws(()=>parsePrivateLink(host+'/?_'),/Missing/);
  assert.throws(()=>parsePrivateLink(''),/Nothing pasted/);
  assert.throws(()=>parsePrivateLink(host+'/?_token=ibp_sensitive!'),err=>!String(err).includes('sensitive'));
});

test('connector accepts address and token separately without printing the token',async()=>{
  const {spawnSync} = await import('node:child_process');
  const mock = path.join(home,'connector.mjs');
  fs.writeFileSync(mock,`
    globalThis.fetch = async (url,init) => {
      if (url !== 'https://11435-example.instabox.tech/v1/chat/completions') throw Error();
      if (!init.headers) return new Response('',{status:401});
      if (init.headers.Authorization !== 'Bearer ibp_fake-test') throw Error();
      return Response.json({choices:[{message:{content:'OK'}}]});
    };`);
  for (const input of ['BOX:example.instabox.tech:ibp_fake-test',host+'\nibp_fake-test',host+'/?_\ntoken=ibp_fake-test',host+'/?_token=ibp_fake-test']) {
    const res=spawnSync('bash',['connect-instabox.sh'],{
      input:input+'\n',encoding:'utf8',timeout:8000,
      env:{...process.env,BOT_AUTOMATION:'auto',NODE_OPTIONS:'--import='+mock}
    });
    assert.equal(res.status,0);
    assert.match(res.stdout,/InstaBox connected/);
    assert.doesNotMatch(res.stdout+res.stderr,/ibp_fake-test/);
    assert.equal(fs.readFileSync(linkFile,'utf8'),host+'/?_token=ibp_fake-test');
  }
});

test('authorized /ai wakes a sleeping box once per concurrent activation',async t=>{
  const { Telegraf, Telegram } = await import('telegraf');
  const { configureBotHandlers } = await import('../server/bot.ts');
  const bot=new Telegraf<any>('fake');
  bot.botInfo={id:42,username:'testbot',first_name:'test',is_bot:true} as any;
  configureBotHandlers(bot);
  const box = instaBox!;
  box.control = {id:'m_example',key:'ibk_test'};
  t.after(()=>{delete box.control;});
  let checks=0;
  const requests:any[]=[];
  const sent:string[]=[];
  const stages:string[]=[];
  t.mock.method(Telegram.prototype,'callApi',async(method:string,p:any)=>{
    if (method==='editMessageText') stages.push(p.text);
    if (method==='sendMessage') sent.push(p.text.normalize('NFKC'));
    return {message_id:123};
  });
  let release!:()=>void;
  const pending=new Promise<void>(done=>{release=done;});
  t.mock.method(globalThis,'fetch',async(url:string,init:any)=>{
    if (url === 'https://api.instabox.sh/v1/machines/m_example') {
      checks++;
      return Response.json({state:'running'});
    }
    requests.push({url,init});
    await pending;
    if (requests.length===2) return Response.json({choices:[{message:{role:'assistant',content:'',
      tool_calls:[{id:'expand',type:'function',function:{name:'load_more_tools',arguments:'{}'}}]}}]});
    if(requests.length===3) return Response.json({choices:[{message:{role:'assistant',content:'',
      tool_calls:[{id:'inspect',type:'function',function:{name:'manage_user_bot',arguments:'{"action":"list"}'}}]}}]});
    return Response.json({choices:[{message:{role:'assistant',content:'চালু বট পাওয়া যায়নি।'}}]});
  });
  let id=1;
  const send=(uid:number,text='/ai')=>bot.handleUpdate({update_id:++id,message:{message_id:id,date:123,
    chat:{id:uid,type:'private',first_name:'A'},from:{id:uid,is_bot:false,first_name:'A'},
    text,entities:text.startsWith('/ai')?[{offset:0,length:3,type:'bot_command'}]:[]}});
  await send(999);
  assert.equal(requests.length,0);
  await send(111);
  await send(111);
  assert.equal(checks,1);
  assert.ok(sent.includes('Checking InstaBox status...'));
  assert.ok(stages.includes('Checking AI model…'));
  assert.ok(!stages.includes('Resuming InstaBox…'));
  for (const text of ['হাই!', 'Hello 👋', '/ai হ্যালো ভাই', 'user koto','মোট ইউজার কত আছে?','uptime','আমার বটটা অফ করো']) {
    const before=sent.length;
    await send(111,text);
    await new Promise(r=>setTimeout(r,20));
    assert.ok(sent.length>before);
    assert.match(sent.at(-1) || '', /Hello!|হ্যালো!|মোট ইউজার|বন্ধ করার মতো/);
  }
  release();
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,host+'/v1/chat/completions');
  assert.equal(requests[0].init.headers.Authorization,'Bearer ibp_mock');
  assert.equal(JSON.parse(requests[0].init.body).max_tokens,1);
  await send(111,'হাই, বটের লগ দেখাও');
  for(let i=0; i<80 && requests.length<4; i++) await new Promise(r=>setTimeout(r,10));
  assert.equal(requests.length,4);
  assert.deepEqual(JSON.parse(JSON.parse(requests[3].init.body).messages.at(-1).content).processes,[]);
  assert.ok(stages.includes('AI mode on'));
  const first = JSON.parse(requests[1].init.body).tools;
  const full = JSON.parse(requests[2].init.body).tools;
  const names = first.map((tool:any)=>tool.function.name);
  assert.ok(names.includes('manage_user_bot') && names.includes('load_more_tools'));
  assert.ok(!names.includes('broadcast_message'));
  assert.ok(full.some((tool:any)=>tool.function.name==='broadcast_message'));
  assert.ok(!full.some((tool:any)=>tool.function.name==='load_more_tools'));
  const sizes = [first,full].map(tools=>Buffer.byteLength(JSON.stringify(tools)));
  console.log('Log lookup tool catalog, focused/full:',first.length,full.length,sizes);
  assert.ok(sizes[0] < sizes[1]/2);
  assert.equal(JSON.parse(requests[1].init.body).reasoning_effort,'none');
});

test('machine API selects one VM, resumes it, provisions private access and starts only on demand',async t=>{
  const {configureMachine,loadBox,wakeInstaBox} = await import('../server/instabox.ts');
  const base = 'https://api.instabox.sh/v1/machines';
  const vm = {id:'m_example',name:'demo',state:'suspended'};
  const calls:any[]=[];
  t.mock.method(globalThis,'fetch',async(url:string,init:any)=>{
    calls.push({url,init});
    if(url===base) return Response.json({machines:[vm]});
    if(url===base+'/m_example') return Response.json(vm);
    if(url===base+'/m_example/start'){
      vm.state='running';
      return Response.json({state:'queued'},{status:202});
    }
    if(url===base+'/m_example/ports') return Response.json({machineId:vm.id,port:11435,access:'private',tokenUrl:host+'/?_token=ibp_demo'});
    if(url===host+'/v1/chat/completions') return Response.json({choices:[{message:{role:'assistant'}}]});
    throw Error('Unexpected URL');
  });
  await assert.rejects(configureMachine('ibk_test','wrong'));
  assert.equal(calls.length,1);
  await configureMachine('ibk_test','demo');
  const box = loadBox()!;
  assert.equal(box.control?.id,vm.id);
  assert.equal(fs.statSync(linkFile).mode & 0o777,0o600);
  vm.state='paused';
  const stages:string[]=[];
  assert.equal(await wakeInstaBox(box,false,s=>stages.push(s)),'ready');
  assert.deepEqual(stages,['Checking InstaBox status…','Resuming InstaBox…','Checking AI model…']);
  const before = calls.length;
  assert.equal(await wakeInstaBox(box,true),'ready');
  assert.equal(calls.length,before+1);
  assert.equal(calls.at(-1).url,base+'/m_example');
  assert.equal(calls.filter(c=>c.url.endsWith('/start')).length,2);
  vm.state='stopped';
  stages.length=0;
  assert.deepEqual(await Promise.all([wakeInstaBox(box,false,s=>stages.push(s)),wakeInstaBox(box)]),['ready','ready']);
  assert.equal(calls.filter(c=>c.url.endsWith('/start')).length,3);
  assert.deepEqual(stages,['Checking InstaBox status…','Starting InstaBox…','Checking AI model…']);
  const ports = calls.filter(c=>c.url.endsWith('/ports'));
  assert.equal(ports.length,1);
  assert.deepEqual(JSON.parse(ports[0].init.body),{port:11435,access:'private',rotateToken:true});
  for(const {url,init} of calls){
    assert.equal(init.redirect,'error');
    if(url.startsWith(base)){
      assert.equal(init.headers['X-API-Key'],'ibk_test');
      if(init.method==='POST') assert.ok(init.headers['Idempotency-Key']);
    } else {
      assert.equal(init.headers.Authorization,'Bearer ibp_demo');
      assert.doesNotMatch(JSON.stringify(init),/ibk_test/);
    }
  }
});

test('API rejects unauthorized requests without falling through to the model',async t=>{
  const {wakeInstaBox} = await import('../server/instabox.ts');
  const mock=t.mock.method(globalThis,'fetch',async()=>new Response('',{status:403}));
  assert.equal(await wakeInstaBox({endpoint:host,token:'ibp_demo',control:{key:'ibk_test',id:'m_example'}}),'api-auth');
  assert.equal(mock.mock.callCount(),1);
});

test('paired agent stays on InstaBox while business replies use panel instructions without tools',async t=>{
  const {runMultiProviderInboxReply}=await import('../server/ai.ts');
  const {provider}=upsertAiProviderConfig({provider:'gemini',model:'gemini-3.5-flash-lite',enabled:true,apiKey:'panel-demo'});
  assert.equal(agentCredentials().available[0].id,'local:ollama');
  assert.deepEqual(getOrderedActiveAiCredentials().available.map(c=>c.id),[provider.id]);
  const requests:any[]=[];
  t.mock.method(globalThis,'fetch',async(input:any,init:any)=>{
    const body=JSON.parse(init?.body || await input.text());
    requests.push({url:String(input.url||input),body});
    return Response.json({candidates:[{content:{role:'model',parts:[{text:'[REACTION: NONE]\nআপনাকে স্বাগতম।'}]},finishReason:'STOP'}]});
  });
  const ask=()=>runMultiProviderInboxReply({senderName:'Visitor',history:[],messageText:'হ্যালো',instructions:'custom-inbox-rule'});
  assert.match((await ask()).text,/স্বাগতম/);
  assert.equal(requests.length,1);
  assert.match(requests[0].url,/gemini-3.5-flash-lite/);
  assert.match(JSON.stringify(requests[0].body.systemInstruction),/custom-inbox-rule/);
  assert.equal(requests[0].body.tools,undefined);
  upsertAiProviderConfig({id:provider.id,provider:'gemini',enabled:false});
  assert.equal((await ask()).silentSkip,true);
  assert.equal(requests.length,1);
  assert.equal(agentCredentials().available[0].id,'local:ollama');
});

test('InstaBox admin agent answers Business Chat AI status through its own tool call',async t=>{
  const requests:any[]=[];
  t.mock.method(globalThis,'fetch',async(url:string,init:any)=>{
    const body=JSON.parse(init.body);
    requests.push({url,body});
    if(requests.length===1) return Response.json({choices:[{message:{role:'assistant',content:'',
      tool_calls:[{id:'status',type:'function',function:{name:'get_ai_config',arguments:'{}'}}]}}]});
    return Response.json({choices:[{message:{role:'assistant',content:'Business Chat AI চালু আছে।'}}]});
  });
  let executed=0;
  const result=await runMultiProviderAgentTurn({
    history:[],systemInstruction:'Answer admin questions using tools when needed.',
    userPrompt:'Business Set er AI ki ON ache?',audioInput:null,
    toolDeclarations:[{name:'get_ai_config'}],
    executeTool:async name=>{
      assert.equal(name,'get_ai_config');
      executed++;
      return {ok:true,inboxAiEnabled:true};
    }
  });
  assert.equal(result.text,'Business Chat AI চালু আছে।');
  assert.equal(result.allFailed,false);
  assert.equal(executed,1);
  assert.equal(requests.length,2);
  assert.ok(requests[0].body.tools.some((tool:any)=>tool.function.name==='get_ai_config'));
  assert.ok(requests[1].body.messages.some((message:any)=>message.role==='tool' && /inboxAiEnabled/.test(message.content)));
});
