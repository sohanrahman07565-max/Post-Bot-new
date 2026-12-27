import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'ai-local-'));
process.env.HOME = temp;
process.env.DB_PATH = path.join(temp,'test.db');
process.env.LOCAL_AI_MODEL = 'qwen3:4b';
process.env.OPENAI_API_KEY = 'never-use-this';
const { db, getOrderedActiveAiCredentials } = await import('../server/db.ts');
const ai = await import('../server/ai.ts');
test.after(()=>{db.close();fs.rmSync(temp,{recursive:true,force:true});});
const input = {history:[],systemInstruction:'test',userPrompt:'Check users',
  toolDeclarations:[{name:'get_user_details'}],audioInput:null};
test('local-only agent uses a tool result, then replies and handles inbox locally',async t=>{
  assert.deepEqual(getOrderedActiveAiCredentials().available.map(c=>c.id),['local:ollama']);
  const requests:any[]=[];
  t.mock.method(globalThis,'fetch',async (url:string,init:any)=>{
    requests.push({url,init,body:JSON.parse(init.body)});
    return Response.json({choices:[{message:requests.length===1?
      {tool_calls:[{id:'t',type:'function',function:{name:'get_user_details',arguments:'{}'}}]}:
      {content:'All checks finished.'}}]});
  });
  const result=await ai.runMultiProviderAgentTurn({...input,executeTool:async()=>({ok:true,count:42})});
  assert.equal(result.text,'All checks finished.');
  assert.match(requests[1].body.messages.at(-1).content,/42/);
  const inbox=await ai.runMultiProviderInboxReply({senderName:'T',history:[],instructions:'test',messageText:'hello'});
  assert.ok(inbox.text);
  assert.equal(requests.length,3);
  for(const {url,body,init} of requests){
    assert.equal(url,'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,undefined);
    assert.equal(body.model,'qwen3:4b');
  }
});
test('offline model and voice cannot fall back to hosted keys',async t=>{
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:string)=>{calls.push(url);throw Error('offline');});
  const turn={...input,executeTool:async()=>({ok:true})};
  assert.equal((await ai.runMultiProviderAgentTurn(turn)).allFailed,true);
  const audioInput={mimeType:'audio/ogg',data:'QQ=='};
  await ai.runMultiProviderAgentTurn({...turn,userPrompt:'',audioInput});
  await ai.runMultiProviderInboxReply({senderName:'T',history:[],instructions:'test',messageText:'',audioInput});
  assert.deepEqual(calls,['http://127.0.0.1:11434/v1/chat/completions']);
});
test('stale status expires and a different job cannot clear a live tool',t=>{
  t.mock.timers.enable({apis:['Date'],now:1});
  const owner=Symbol();
  ai.setLiveAiActivity({active:true,phase:'working',source:'telegram_ai',owner});
  ai.clearLiveAiActivity('telegram_ai',Symbol());
  assert.equal(ai.getLiveAiActivitySnapshot().active,true);
  t.mock.timers.tick(31000);
  assert.equal(ai.getLiveAiActivitySnapshot().active,false);
});
