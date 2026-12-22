import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBroadcast } from '../server/broadcast.ts';

const dir = mkdtempSync(join(tmpdir(), 'broadcast-test-'));
process.env.DB_PATH = join(dir, 'test.db');
process.env.AI_INBOX_CONFIG_PATH = join(dir, 'ai.json');
process.env.AP_CONFIG_PATH = join(dir, 'ap.json');
process.env.ADMIN_IDS = '111';
const { db, upsertAiProviderConfig } = await import('../server/db.ts');
test.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

test('same request cannot restart during delivery or after completion', async () => {
  const sends: number[] = [];
  const start = (key: string) => startBroadcast(db, key, [1, 2, 2, 3],
    async id => sends.push(id), String, () => {}, async () => {});
  const job = start('one');
  assert.equal(start('one').completion, null);
  assert.equal((await job.completion)?.deliveredCount, 3);
  assert.equal(start('one').completion, null);
  assert.deepEqual(sends, [1, 2, 3]);
  await start('two').completion;
  assert.deepEqual(sends, [1, 2, 3, 1, 2, 3]);
});

test('only explicit rate limits retry, with bounded backoff', async () => {
  const attempts: number[] = [], waits: number[] = [];
  const job = startBroadcast(db, 'limits', [1, 2, 3, 4, 5], async id => {
    attempts.push(id);
    if (attempts.length === 1 || id === 4) throw { response: { error_code: 429, parameters: { retry_after: 3 } } };
    if (id === 2) throw new Error('lost response');
    if (id === 3) throw { response: { error_code: 403 } };
  }, String, () => {}, async ms => { waits.push(ms); });
  const result = await job.completion;
  assert.deepEqual(attempts, [1, 1, 2, 3, 4, 4, 4, 4, 5]);
  assert.deepEqual(waits.filter(ms => ms !== 50), [3000, 3000, 3000, 3000]);
  assert.equal(result?.deliveredCount, 2);
  assert.equal(result?.failedCount, 2);
  assert.equal(result?.unknownCount, 1);
});

test('provider returns control before delivery and skips repeated tool calls', async t => {
  upsertAiProviderConfig({ provider: 'openai', apiKey: 'mock-test-only', enabled: true });
  const { runMultiProviderAgentTurn } = await import('../server/ai.ts');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: {
    role: 'assistant', content: null, tool_calls: ['broadcast_message', 'broadcastMessage'].map((name, id) =>
      ({ id: String(id), type: 'function', function: { name, arguments: '{"text":"hello"}' } }))
  }}]}));
  const job = { completion: new Promise<never>(() => {}) };
  const result = await runMultiProviderAgentTurn({
    systemInstruction: 'Test', history: [], userPrompt: 'broadcast hello', audioInput: null,
    toolDeclarations: [{ name: 'broadcast_message' }],
    executeTool: async name => { calls.push(name); return { ok: true, broadcastJob: job }; }
  });
  assert.deepEqual(calls, ['broadcast_message']);
  assert.equal(result.broadcastJob, job);
});

test('Telegram handler detaches, excludes banned users and reports after delivery', async t => {
  const { Telegraf, Telegram } = await import('telegraf');
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn: () => void, ms: number) => interval(fn, ms).unref());
  const { configureBotHandlers } = await import('../server/bot.ts');
  const bot = new Telegraf<any>('fake');
  bot.botInfo = { id: 42, username: 'testbot', first_name: 'test', is_bot: true } as any;
  configureBotHandlers(bot);
  db.exec("INSERT INTO bot_users(user_id,name,banned) VALUES (222,'A',0),(333,'B',1)");
  const sent: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let notify!: (text: string) => void;
  const notified = new Promise<string>(resolve => { notify = resolve; });
  t.mock.method(Telegram.prototype, 'callApi', async (method: string, payload: any) => {
    if (method === 'sendMessage') {
      if (String(payload.text).normalize('NFKC') === 'hello') {
        sent.push(payload.chat_id);
        await gate;
      }
      if (String(payload.text).includes('Unconfirmed')) notify(payload.text);
    }
    return { message_id: 5 };
  });
  let summarized = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    if (!body.tools) summarized = true;
    return Response.json({ choices: [{ message: body.tools ? {
      role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function',
        function: { name: 'broadcast_message', arguments: '{"text":"hello"}' } }]
    } : { role: 'assistant', content: 'Broadcast completed.' } }] });
  });
  await bot.handleUpdate({ update_id: 1, message: { message_id: 100, date: Math.floor(Date.now()/1000),
    chat: { id: 111, type: 'private', first_name: 'Admin' },
    from: { id: 111, is_bot: false, first_name: 'Admin' }, text: '/ai broadcast hello',
    entities: [{ offset: 0, length: 3, type: 'bot_command' }] } });
  assert.equal(summarized, false);
  release();
  const text = await Promise.race([notified, new Promise<string>(resolve => setTimeout(() => resolve(''), 2000))]);
  assert.match(text, /Broadcast completed/);
  assert.equal(sent.filter(id => id === 222).length, 1);
  assert.ok(!sent.includes(333));
});
