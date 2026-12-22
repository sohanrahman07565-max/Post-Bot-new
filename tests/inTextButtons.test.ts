import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegraf, Telegram } from 'telegraf';
import { parseInText, richPost, findButtonMatches } from '../server/inTextButtons.ts';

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
  assert.deepEqual(findButtonMatches(text, entities, 'কপি'), []);
  assert.equal(richPost('a', []), undefined);
});
test('premium emojis inside a button label survive marker removal', () => {
  const source = '😀 [[copy|  Copy 📋  |ABC]]';
  const { text, entities } = parseInText(source, [
    { type: 'custom_emoji', custom_emoji_id: '123', offset: source.indexOf('📋'), length: 2 }
  ]);
  assert.deepEqual(richPost(text, entities)!.blocks[0].text[1].button.text, [
    'Copy ',
    { type: 'custom_emoji', custom_emoji_id: '123', alternative_text: '📋' }
  ]);
});
test('matches count blank lines, UTF-16 offsets and occupied occurrences', () => {
  const text = '😀 Go\n\nGo Go';
  assert.deepEqual(findButtonMatches(text, [{ type: 'post_button', offset: 7, length: 2 }], 'Go'), [
    { offset: 3, line: 1, occurrence: 1 },
    { offset: 10, line: 3, occurrence: 2 }
  ]);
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
  let editFailure = '';
  t.mock.method(Telegram.prototype, 'callApi', async (method: string, data: any) => {
    events.push({ method, ...data });
    if (editFailure && method === 'editMessageText' && data.rich_message) throw Error(editFailure);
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
  const rich = () => events.filter((e) => e.rich_message).at(-1);
  const richCount = () => events.filter((e) => e.method === 'sendRichMessage').length;
  const editor = () => db.prepare('SELECT preview_message_id, panel_message_id FROM post_drafts WHERE admin_id=111').get();
  const initial = editor();
  assert.ok(initial.preview_message_id < initial.panel_message_id);
  assert.equal(rich().rich_message.blocks[0].text.find((p: any) => p.button).button.copy_text.text, 'ABC-123');
  await tap('btn:add_menu');
  await tap('btn:inside:link');
  await send('এখানে চাপুন');
  await send('https://example.com');
  await tap('btn:pick_color:success');
  assert.equal(richCount(), 1);
  assert.equal(rich().method, 'editMessageText');
  assert.equal(rich().message_id, initial.preview_message_id);
  assert.deepEqual(editor(), initial);
  const buttons = rich().rich_message.blocks[0].text.filter((p: any) => p.button);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[1].button.url, 'https://example.com');
  const saved = db.prepare('SELECT preview_message_id, btn_draft_json FROM post_drafts WHERE admin_id=111').get();
  assert.equal(JSON.parse(saved.btn_draft_json).bot_made_message_id, saved.preview_message_id);
  await tap('btn:done');
  assert.equal(richCount(), 1);
  await tap('post:preview_chat');
  assert.equal(richCount(), 2);
  assert.deepEqual(editor(), initial);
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
  const plain = editor();
  const beforeCopy = richCount();
  await tap('btn:add_menu');
  await tap('btn:inside:copy');
  await send('sample');
  await send('EXACT-123');
  await tap('btn:pick_color:primary');
  assert.equal(richCount(), beforeCopy);
  assert.equal(rich().message_id, plain.preview_message_id);
  assert.deepEqual(editor(), plain);
  assert.equal(rich().rich_message.blocks[0].text.find((p: any) => p.button).button.copy_text.text, 'EXACT-123');
  await tap('btn:done');
  await tap('post:preview_chat');
  assert.equal(richCount(), beforeCopy + 1);
  assert.deepEqual(editor(), plain);
  await tap('btn:add_menu');
  await tap('btn:pick_type:link');
  await send('More');
  await send('https://example.org');
  await tap('btn:pick_color:success');
  const edit = events.filter((e) => e.method === 'editMessageText' && e.rich_message).at(-1);
  assert.equal(edit.message_id, plain.preview_message_id);
  assert.equal(richCount(), beforeCopy + 1);
  assert.deepEqual(editor(), plain);
  assert.equal(edit.reply_markup.inline_keyboard[0][0].url, 'https://example.org');
  assert.equal(edit.rich_message.blocks[0].text.find((p: any) => p.button).button.text, 'sample');

  for (const [emoji, id] of [
    ['📋', '12345'],
    ['🔗', '67890']
  ]) {
    db.prepare('INSERT OR REPLACE INTO bot_emoji_mappings VALUES (?,?,?,?,CURRENT_TIMESTAMP)').run(
      emoji,
      emoji,
      id,
      emoji
    );
  }
  const menu = (prefix: string) =>
    events
      .map((e) => e.reply_markup?.inline_keyboard?.flat())
      .filter((rows) => rows?.some((b: any) => b.callback_data?.startsWith(prefix)))
      .at(-1);
  await send('Create Post');
  const body = 'Go Go\n\n' + Array(8).fill('Go').join('\n');
  await send(body);
  await tap('btn:add_menu');
  const types = menu('btn:inside:');
  for (const [type, style, id] of [
    ['copy', 'primary', '12345'],
    ['link', 'success', '67890']
  ]) {
    const button = types.find((b: any) => b.callback_data === 'btn:inside:' + type);
    assert.equal(button.style, style);
    assert.equal(button.icon_custom_emoji_id, id);
  }
  await tap('btn:inside:copy');
  await send('Go');
  const first = menu('btn:where:');
  assert.match(first[1].text, /১.*২/);
  await tap(first[8].callback_data);
  const second = menu('btn:where:');
  assert.match(second[1].text, /১০/);
  await tap(second[1].callback_data);
  await tap(first[0].callback_data);
  await send('last');
  await tap('btn:pick_color:primary');
  const entities = () =>
    JSON.parse(db.prepare('SELECT raw_entities_json FROM post_drafts WHERE admin_id=111').get().raw_entities_json);
  assert.equal(entities()[0].offset, body.lastIndexOf('Go'));
  await tap('btn:add_more');
  await tap('btn:inside:link');
  await send('Go');
  await tap(menu('btn:where:')[1].callback_data);
  await send('https://example.org');
  await tap('btn:pick_color:success');
  assert.equal(entities()[1].offset, 3);

  await send('Create Post');
  await send('New post');
  const beforeFailure = editor();
  const previousCount = richCount();
  await tap('btn:add_menu');
  await tap('btn:inside:copy');
  await send('post');
  await send('123');
  editFailure = 'Bad Request: invalid rich content';
  await tap('btn:pick_color:primary');
  assert.equal(richCount(), previousCount);
  assert.deepEqual(editor(), beforeFailure);
  assert.equal(entities().length, 0);

  // If the user deleted the editable post, put a new panel underneath its replacement.
  editFailure = 'Bad Request: message to edit not found';
  await tap('btn:pick_color:primary');
  editFailure = '';
  const repaired = editor();
  assert.equal(richCount(), previousCount + 1);
  assert.ok(repaired.preview_message_id > beforeFailure.panel_message_id);
  assert.ok(repaired.panel_message_id > repaired.preview_message_id);
  await tap('btn:done');
  assert.deepEqual(editor(), repaired);
  assert.equal(richCount(), previousCount + 1);
});
