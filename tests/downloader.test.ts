import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Telegraf, Telegram } from 'telegraf';

const dir = mkdtempSync(join(tmpdir(), 'post-downloader-test-'));
process.env.DB_PATH = join(dir, 'test.db');
process.env.AP_CONFIG_PATH = join(dir, 'ap.json');
process.env.AI_INBOX_CONFIG_PATH = join(dir, 'ai.json');
process.env.ADMIN_IDS = '111';
process.env.YTDLP_BIN = join(dir, 'yt-dlp');
writeFileSync(
  process.env.YTDLP_BIN,
  `#!/bin/sh
case "$*" in
  *--dump-single-json*) echo '{"title":"Sample","formats":[{"format_id":"18","ext":"mp4","height":360,"vcodec":"h264","acodec":"aac"}]}' ;;
  *) exec sleep 10 ;;
esac
`,
  { mode: 0o700 }
);
const { db } = await import('../server/db.ts');
const { configureBotHandlers } = await import('../server/bot.ts');
test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('menu, links, MP3, cancellation and Back use one Telegram bot', async (t) => {
  const bot = new Telegraf<any>('fake');
  bot.botInfo = { id: 42, username: 'testbot', first_name: 'Test', is_bot: true } as any;
  configureBotHandlers(bot);
  const events: any[] = [];
  let sequence = 100;
  t.mock.method(Telegram.prototype, 'callApi', async (method: string, data: any) => {
    const message_id = data.message_id || ++sequence;
    events.push({ method, ...data, message_id });
    return { message_id };
  });
  const chat = { id: 111, type: 'private', first_name: 'Admin' } as const;
  const from = { id: 111, first_name: 'Admin', is_bot: false };
  const send = (text: string) =>
    bot.handleUpdate({
      update_id: ++sequence,
      message: {
        chat,
        from,
        date: 1,
        text,
        message_id: sequence,
        entities: text.startsWith('/')
          ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }]
          : []
      }
    });
  const tap = (data: string, message_id: number) =>
    bot.handleUpdate({
      update_id: ++sequence,
      callback_query: {
        id: String(sequence),
        from,
        data,
        chat_instance: '1',
        message: { chat, date: 1, message_id, text: 'menu' }
      }
    } as any);
  const find = async (pattern: RegExp) => {
    for (let i = 0; i < 100; i++) {
      const item = events.find((e) => pattern.test((e.text || '').normalize('NFKC')));
      if (item) return item;
      await wait(15);
    }
    assert.fail('Missing ' + pattern + ' in ' + JSON.stringify(events.map((e) => e.text)));
  };
  await send('🎬 Video Downloader');
  const welcome = await find(/Hi! Send me a video link/);
  const back = welcome.reply_markup.keyboard[0][0].text;
  assert.match(back.normalize('NFKC'), /Back to Post Bot/i);
  await send('/help');
  await find(/public video link/);
  await send('/send');
  await find(/Add the video link/);
  await send('http://127.0.0.1/private');
  await find(/original video link/);
  await send('https://93.184.216.34/sample');
  const menu = await find(/Pick a video quality/);
  const rows = menu.reply_markup.inline_keyboard;
  assert.match(rows[0][0].text, /360p/);
  assert.match(rows[1][0].text, /MP3/);
  await tap(rows[0][0].callback_data, menu.message_id);
  const progress = await find(/Starting download/);
  await tap(progress.reply_markup.inline_keyboard[0][0].callback_data, menu.message_id);
  await find(/Cancelled/);
  events.length = 0;
  await send(back);
  assert.ok(events.some((e) => e.reply_markup?.keyboard?.length > 1));
  await tap(rows[1][0].callback_data, menu.message_id);
  await send('https://93.184.216.34/sample');
  assert.ok(!events.some((e) => /Checking your link|menu has expired/.test(e.text)));
  await send('/dlstart');
  await find(/Hi! Send me a video link/);
  await send('Back to Premium Bot');
  assert.ok(events.filter((e) => e.reply_markup?.keyboard?.length > 1).length >= 2);
});
