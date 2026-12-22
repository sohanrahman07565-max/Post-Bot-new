import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegraf, Telegram } from 'telegraf';
import { parseInText, richPost, locateButton } from '../server/inTextButtons.ts';

test('inline copy and URL preserve UTF-16 formatting and media', () => {
  const original = '😀 [[copy|কপি|ABC🙂]] বা [[link|খুলুন|https://example.org/a?b=1&c=2]] শেষ';
  const { text, entities } = parseInText(original, [
    { type: 'bold', offset: original.indexOf('শেষ'), length: 3 },
    { type: 'url', offset: original.indexOf('https'), length: 29 }
  ]);
  assert.equal(text, '😀 কপি বা খুলুন শেষ');
  const rich = richPost(text, entities, 'photo', 'sample')!;
  assert.deepEqual(rich.blocks[0], { type: 'photo', photo: { type: 'photo', media: 'sample' } });
  assert.deepEqual(rich.blocks[1].text, [
    '😀 ',
    { type: 'button', button: { text: 'কপি', style: 'primary', copy_text: { text: 'ABC🙂' } } },
    ' বা ',
    { type: 'button', button: { text: 'খুলুন', style: 'success', url: 'https://example.org/a?b=1&c=2' } },
    ' ',
    { type: 'bold', text: 'শেষ' }
  ]);
  assert.equal(locateButton(text, entities, 'কপি'), -1);
  assert.equal(richPost('a', []), undefined);
});
test('rejects invalid actions without outputting the payload', () => {
  for (const s of [
    '[[link|open|javascript:alert(1)]]',
    '[[copy||123]]',
    '[[copy|button|]]',
    '[[link|open',
    '[[copy|test|' + 'x'.repeat(257) + ']]'
  ])
    assert.throws(() => parseInText(s));
});
test('Post editor adds a button by phrase, refreshes a rich preview and forwards it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'post-inline-'));
  process.env.DB_PATH = join(dir, 'test.db');
  process.env.AP_CONFIG_PATH = join(dir, 'ap.json');
  process.env.AI_INBOX_CONFIG_PATH = join(dir, 'ai.json');
  process.env.ADMIN_IDS = '111';
  const { db } = await import('../server/db.ts');
  const { configureBotHandlers } = await import('../server/bot.ts');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec("INSERT INTO user_targets(id,user_id,chat_id,title) VALUES (1,111,'-100123','Test')");
  const bot = new Telegraf<any>('fake');
  bot.botInfo = { id: 42, username: 'testbot', first_name: 'Test', is_bot: true } as any;
  configureBotHandlers(bot);
  const events: any[] = [];
  let n = 0;
  t.mock.method(Telegram.prototype, 'callApi', async (method: string, data: any) => {
    events.push({ method, ...data });
    if (method === 'getMe') return bot.botInfo;
    if (method === 'getChatMember') return { status: 'creator' };
    return { message_id: data.message_id || ++n };
  });
  const chat = { id: 111, type: 'private', first_name: 'Admin' } as const;
  const from = { id: 111, is_bot: false, first_name: 'Admin' };
  const send = (text: string) =>
    bot.handleUpdate({ update_id: ++n, message: { message_id: n, chat, from, date: 1, text } });
  const tap = (data: string) =>
    bot.handleUpdate({
      update_id: ++n,
      callback_query: {
        id: String(n),
        from,
        chat_instance: '1',
        data,
        message: { chat, message_id: n, date: 1, text: 'menu' }
      }
    } as any);
  await send('Create Post');
  await send('কোড [[copy|কপি করুন|ABC-123]]\nএখানে চাপুন');
  const rich = () => events.filter((e) => e.method === 'sendRichMessage').at(-1);
  assert.equal(rich().rich_message.blocks[0].text.find((p: any) => p.button).button.copy_text.text, 'ABC-123');
  await tap('btn:add_menu');
  await tap('btn:inside:link');
  await send('এখানে চাপুন');
  await send('https://example.com');
  await tap('btn:pick_color:success');
  const buttons = rich().rich_message.blocks[0].text.filter((p: any) => p.button);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[1].button.url, 'https://example.com');
  const saved = db.prepare('SELECT preview_message_id, btn_draft_json FROM post_drafts WHERE admin_id=111').get();
  assert.equal(JSON.parse(saved.btn_draft_json).bot_made_message_id, saved.preview_message_id);
  await tap('btn:done');
  await tap('post:preview_chat');
  assert.deepEqual(
    rich().rich_message.blocks[0].text.filter((p: any) => p.button),
    buttons
  );
  const preview = db.prepare('SELECT preview_message_id FROM post_drafts WHERE admin_id=111').get();
  await tap('send:to:1');
  const forwarded = events.find((e) => e.method === 'forwardMessage');
  assert.equal(forwarded.message_id, preview.preview_message_id);
  assert.equal(forwarded.chat_id, '-100123');
  assert.ok(!events.some((e) => e.method === 'sendMessage' && e.chat_id === '-100123'));
  await send('Create Post');
  await send('Plain text sample');
  const richCount = events.filter((e) => e.method === 'sendRichMessage').length;
  await tap('btn:add_menu');
  await tap('btn:inside:copy');
  await send('sample');
  await send('EXACT-123');
  await tap('btn:pick_color:primary');
  assert.equal(events.filter((e) => e.method === 'sendRichMessage').length, richCount + 1);
  assert.equal(rich().rich_message.blocks[0].text.find((p: any) => p.button).button.copy_text.text, 'EXACT-123');
  await tap('btn:add_more');
  await tap('btn:pick_type:link');
  await send('More');
  await send('https://example.org');
  await tap('btn:pick_color:success');
  const edit = events.filter((e) => e.method === 'editMessageText' && e.rich_message).at(-1);
  assert.equal(edit.reply_markup.inline_keyboard[0][0].url, 'https://example.org');
  assert.equal(edit.rich_message.blocks[0].text.find((p: any) => p.button).button.text, 'sample');
});
