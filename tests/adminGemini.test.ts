import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('Bengali admin tools use verified Gemini only and keep the inbox isolated',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'admin-gemini-'));
  process.env.HOME=dir;
  process.env.DB_PATH=path.join(dir,'test.db');
  process.env.ADMIN_IDS='111';
  const {enableAdminGemini,geminiFile}=await import('../server/adminGemini.ts');
  const {linkFile}=await import('../server/instabox.ts');
  const calls:{url:string;body:any}[]=[];
  let limited=false;
  const status={role:'model',parts:[{functionCall:{name:'get_bot_status',args:{}},thoughtSignature:'sig'}]};
  t.mock.method(globalThis,'fetch',async(input:any,init:any)=>{
    const url=String(input.url||input);
    const body=JSON.parse(init?.body || await input.text());
    calls.push({url,body});
    if(limited) return Response.json({error:{code:429,message:'Quota exhausted',status:'RESOURCE_EXHAUSTED'}},{status:429});
    const content=body.contents.length===1?status:{role:'model',parts:[{text:'মোট ৪২ জন ইউজার আছেন।'}]};
    const data={candidates:[{content,finishReason:'STOP'}]};
    if(!url.includes('streamGenerateContent'))return Response.json(data);
    return new Response('data: '+JSON.stringify(data)+'\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  await enableAdminGemini('fake-key');
  assert.equal(fs.statSync(geminiFile).mode & 0o777,0o600);
  fs.writeFileSync(linkFile,'https://11435-test.instabox.tech/?_token=ibp_test');
  const {db,getOrderedActiveAiCredentials,agentCredentials}=await import('../server/db.ts');
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  assert.equal(getOrderedActiveAiCredentials().available[0].id,'local:ollama');
  assert.equal(agentCredentials().available[0].id,'agent:gemini');
  const {runMultiProviderAgentTurn}=await import('../server/ai.ts');
  let executions=0;
  const run=()=>runMultiProviderAgentTurn({history:[],systemInstruction:'test',userPrompt:'আমাদের এখানে কয়জন মানুষ আছে দেখো তো',
    toolDeclarations:[{name:'get_bot_status'}],audioInput:null,
    executeTool:async(name)=>{assert.equal(name,'get_bot_status');executions++;return {ok:true,count:42,logs:['BOT_TOKEN=example-value-private']};}});
  const answer=await run();
  assert.match(answer.text,/৪২/);
  assert.equal(executions,1);
  assert.doesNotMatch(JSON.stringify(calls[2].body),/example-value-private/);
  assert.equal(calls[2].body.contents[1].parts[0].thoughtSignature,'sig');
  limited=true;
  const failed=await run();
  assert.equal(failed.allFailed,true);
  assert.match(failed.text,/সীমা/);
  assert.equal(calls.length,4);
  assert.equal(executions,1);
  assert.ok(calls.every(c=>c.url.includes('gemini-3.5-flash-lite')));
  await assert.rejects(enableAdminGemini('invalid-key'));
  assert.equal(JSON.parse(fs.readFileSync(geminiFile,'utf8')).apiKey,'fake-key');
});

test('shared punctuation never drops Bengali replies or conversation context',async()=>{
  const {detectReplyLanguageMismatch,sanitizeConversationHistoryForLanguage}=await import('../server/ai.ts');
  const userText='আমার বট চলছে কি';
  for(const replyText of ['বট চলছে।','আগেই চালু আছে॥']){
    assert.equal(detectReplyLanguageMismatch({userText,replyText}).mismatched,false);
    assert.equal(sanitizeConversationHistoryForLanguage([{role:'model',text:replyText}]).length,1);
  }
  assert.equal(detectReplyLanguageMismatch({userText:'হ্যালো।',replyText:'नमस्ते।'}).mismatched,true);
});
