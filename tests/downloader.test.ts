import test from 'node:test';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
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

test('mobile TikTok fallback sends only the matching public canonical URL and rejects unrelated media', async (t) => {
  const { createRequire } = await import('node:module');
  const load = createRequire(import.meta.url);
  const axios = load('axios');
  const { createDownloader } = await import('../server/downloader.js');
  const original = process.env.YTDLP_BIN;
  const mirror = process.env.TIKTOK_MIRROR;
  t.after(() => {
    process.env.YTDLP_BIN = original;
    if (mirror === undefined) delete process.env.TIKTOK_MIRROR;
    else process.env.TIKTOK_MIRROR = mirror;
  });
  process.env.YTDLP_BIN = join(dir, 'missing-tool');
  process.env.TIKTOK_MIRROR = 'on';
  t.mock.method(load('node:dns').promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const page = 'https://www.tiktok.com/@example/video/7123456789123456789';
  const id = page.split('/').at(-1);
  const lookups: string[] = [];
  let resultId = id,
    privateItem = false;
  let play = 'https://example.tiktokcdn.com/clip.mp4';
  t.mock.method(axios, 'get', async (url: string, options: any) => {
    if (url.startsWith('https://vt.tiktok.com/'))
      return { status: 301, headers: { location: page + '?_t=secret' } };
    if (url === 'https://www.tikwm.com/api/') {
      lookups.push(options.params.url);
      return { data: { code: 0, data: { id: resultId, play } } };
    }
    const itemStruct = { id, privateItem, video: { playAddr: 'https://127.0.0.1/not-public' } };
    const payload = { __DEFAULT_SCOPE__: { 'webapp.reflow.video.detail': { itemInfo: { itemStruct } } } };
    return { status: 200, data: '<script type="application/json">' + JSON.stringify(payload) + '</script>' };
  });
  const uploads: Buffer[] = [];
  const edits: any[] = [];
  const session = createDownloader(
    {
      callApi: async (method: string, payload: any) => {
        if (method === 'sendVideo') {
          const chunks = [];
          for await (const bytes of payload.video.source) chunks.push(bytes);
          uploads.push(Buffer.concat(chunks));
          return { message_id: 3 };
        }
        edits.push(payload);
      },
      sendMessage: async () => ({ message_id: 2 }),
      deleteMessage: async () => {},
      editMessageText: async (_id: number, _msg: number, _inline: unknown, text: string, opts: any) =>
        edits.push({ text, ...opts })
    },
    111
  );
  const check = async () => {
    await session.message({ chat: { id: 111 }, message_id: 1, text: 'https://vt.tiktok.com/Example/' });
    return edits.at(-1);
  };
  assert.match((await check()).reply_markup.inline_keyboard[0][0].text, /Original/);
  assert.deepEqual(lookups, [page]);
  resultId = '123';
  assert.ok(!(await check()).reply_markup);
  resultId = id;
  play = 'https://unrelated.example/clip.mp4';
  assert.ok(!(await check()).reply_markup);
  privateItem = true;
  assert.match((await check()).text, /public/);
  privateItem = false;
  process.env.TIKTOK_MIRROR = 'off';
  assert.ok(!(await check()).reply_markup);
  assert.equal(lookups.length, 3);

  await t.test('expired CDN link refreshes once and MP4 upload works without ffprobe', async () => {
    process.env.TIKTOK_MIRROR = 'on';
    const path = process.env.PATH;
    process.env.PATH = dir;
    t.after(() => {
      process.env.PATH = path;
    });
    const box = (type: string, body: Buffer) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(body.length + 8);
      header.write(type, 4);
      return Buffer.concat([header, body]);
    };
    const handler = box('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from('vide')]));
    const clip = Buffer.concat([
      box('ftyp', Buffer.from('isom')),
      box('moov', box('trak', box('mdia', handler))),
      box('mdat', Buffer.from('sample'))
    ]);
    let body = clip;
    t.mock.method(load('node:https'), 'get', (url: URL, _options: any, resolve: any) => {
      const expired = url.hostname !== 'example.tiktokcdn.com' || url.pathname === '/expired';
      const response = Object.assign(Readable.from([body]), {
        statusCode: expired ? 403 : 200,
        headers: { 'content-type': 'video/mp4' }
      });
      queueMicrotask(() => resolve(response));
      return Object.assign(new EventEmitter(), { setTimeout() {} });
    });
    const choose = async () => {
      const menu = await check();
      play = 'https://example.tiktokcdn.com/new';
      await session.tap({
        message: { message_id: 2, chat: { id: 111, type: 'private' } },
        data: menu.reply_markup.inline_keyboard[0][0].callback_data
      });
    };
    play = 'https://example.tiktokcdn.com/expired';
    await choose();
    assert.equal(lookups.length, 5);
    assert.deepEqual(uploads, [clip]);
    body = clip.subarray(0, clip.length - 2);
    await choose();
    assert.match(edits.at(-1).text, /incomplete/);
    assert.equal(uploads.length, 1);
  });
  session.close();
});

test('AI uses supplied links, waits for upload, deduplicates and stays in AI mode', async t => {
  const { upsertAiProviderConfig } = await import('../server/db.ts');
  upsertAiProviderConfig({ provider: 'openai', apiKey: 'mock-test-only', enabled: true });
  const original = process.env.YTDLP_BIN, previousPath = process.env.PATH;
  t.after(() => { process.env.YTDLP_BIN = original; process.env.PATH = previousPath; });
  process.env.PATH = dir + ':' + previousPath;
  process.env.YTDLP_BIN = join(dir, 'ai-yt-dlp');
  writeFileSync(process.env.YTDLP_BIN, `#!/bin/sh
case "$*" in
  *93.184.216.34/sample*) ;;
  *) exit 1 ;;
esac
case "$*" in
  *--dump-single-json*) echo '{"formats":[{"format_id":"18","ext":"mp4","height":360,"vcodec":"h264","acodec":"aac"}]}' ;;
  *) printf video > sample.mp4 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(dir, 'ffprobe'), '#!/bin/sh\necho 2\n', {mode: 0o700});
  writeFileSync(join(dir, 'ffmpeg'), '#!/bin/sh\nfor last do :; done\nprintf audio > "$last"\n', {mode: 0o700});
  const bot = new Telegraf<any>('fake');
  bot.botInfo = { id: 42, username: 'testbot', first_name: 'Test', is_bot: true } as any;
  configureBotHandlers(bot);
  const uploads: string[] = [], results: any[] = [], replies: string[] = [];
  let n = 0, mode = 'video', exposed = false;
  t.mock.method(Telegram.prototype, 'callApi', async (method: string, data: any) => {
    if (method === 'sendVideo' || method === 'sendAudio') {
      const chunks = [];
      for await (const chunk of (data.video || data.audio).source) chunks.push(chunk);
      uploads.push(data.chat_id + '/' + method + '/' + Buffer.concat(chunks).toString());
    }
    if (method === 'sendMessage') replies.push(data.text.normalize('NFKC'));
    return { message_id: ++n };
  });
  t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    exposed = body.tools.some((tool: any) => tool.function.name === 'download_media');
    const tools = body.messages.filter((m: any) => m.role === 'tool');
    if (tools.length) results.push({ uploads: uploads.length, ...JSON.parse(tools.at(-1).content) });
    const message = tools.length >= 2 ? { content: 'Finished request.' } : {
      content: null, tool_calls: [{ id: String(++n), type: 'function', function: {
        name: 'download_media', arguments: JSON.stringify({ mode, link: 1, url: 'https://example.org/invented', extra: tools.length })
      } }]
    };
    return Response.json({choices: [{message}]});
  });
  const chat = { id: 111, type: 'private', first_name: 'Admin' } as const;
  const from = { id: 111, is_bot: false, first_name: 'Admin' };
  const link = 'https://93.184.216.34/sample';
  for (const text of ['/ai download video ' + link, 'MP3 please']) {
    const command = text.startsWith('/');
    mode = command ? 'video' : 'audio';
    await bot.handleUpdate({update_id: ++n, message: {
      chat, from, date: 1, text, message_id: n,
      ...(command ? {entities: [{ type: 'bot_command', offset: 0, length: 3 }]} :
        {reply_to_message: {chat, from, date: 1, message_id: 100, text: link}})
    }} as any);
    for (let i = 0; i < 150 && !replies.includes('Finished request.'); i++) await wait(20);
    assert.ok(replies.includes('Finished request.'), replies.join('\n'));
    replies.length = 0;
  }
  assert.ok(exposed);
  assert.deepEqual(uploads, ['111/sendVideo/video', '111/sendAudio/audio']);
  assert.deepEqual(results.map(r => [r.uploads, r.sent]), [[1,true],[1,true],[2,true],[2,true]]);
});
