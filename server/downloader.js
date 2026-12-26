// Telegram features from Video-Downloader-bot 9c37c91. The host owns polling.
import { createRequire } from 'node:module';
import { Input } from 'telegraf';
const require = createRequire(import.meta.url);
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const { pipeline } = require('node:stream/promises');
const axios = require('axios');
const FormData = require('form-data');

const ACRCLOUD_HOST = process.env.ACRCLOUD_HOST || '';
const ACRCLOUD_ACCESS_KEY = process.env.ACRCLOUD_ACCESS_KEY || '';
const ACRCLOUD_ACCESS_SECRET = process.env.ACRCLOUD_ACCESS_SECRET || '';
// Optional private yt-dlp cookies file for user-authorized account sessions (YouTube/TikTok).
function ytDlpAuthArgs() {
  const cookies = [
    process.env.YTDLP_COOKIES_FILE,
    process.env.YTDLP_COOKIES_PATH,
    'cookies.txt',
    'data/cookies.txt'
  ].find((file) => file && fsSync.existsSync(file));
  return cookies ? ['--cookies', path.resolve(cookies)] : [];
}
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB || 49);
const MAX_FILE_SIZE = MAX_FILE_MB * 1024 * 1024;
const MAX_CONCURRENT_DOWNLOADS = Math.max(
  1,
  Math.floor(Number(process.env.MAX_CONCURRENT_DOWNLOADS || process.env.MAX_PARALLEL) || 4)
);
const AUDD_API_TOKEN = process.env.AUDD_API_TOKEN || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
let activeDownloads = 0;
const queue = [];
async function acquireSlot(signal) {
  if (activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
    activeDownloads++;
    return;
  }
  await new Promise((resolve, reject) => {
    function grant() {
      signal.removeEventListener('abort', cancel);
      resolve();
    }
    function cancel() {
      const index = queue.indexOf(grant);
      if (index >= 0) queue.splice(index, 1);
      reject(new Error('Cancelled'));
    }
    queue.push(grant);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}
function releaseSlot() {
  const next = queue.shift();
  if (next) next();
  else activeDownloads = Math.max(0, activeDownloads - 1);
}

export const downloaderHelp =
  'Send a public video link, then tap a quality to download it with sound. For an MP3, tap Download audio at the bottom.\n\nTo look up a song, type /send followed by the video link.';

// Isolate menus and cancel tokens per user and chat, sharing download slots.
export function createDownloader(telegram, chatId) {
  const closed = new AbortController();
  const bot = {
    sendMessage: (id, text) => telegram.sendMessage(id, text),
    deleteMessage: (id, message) => telegram.deleteMessage(id, message),
    editMessageText: (text, { chat_id, message_id, ...opts }) =>
      telegram.editMessageText(chat_id, message_id, undefined, text, opts),
    sendPhoto: (id, file) => telegram.sendPhoto(id, Input.fromLocalFile(file)),
    sendAudio: (id, file) => telegram.sendAudio(id, Input.fromLocalFile(file)),
    sendMediaGroup: (id, items) =>
      telegram.sendMediaGroup(
        id,
        items.map((item) => ({ ...item, media: Input.fromLocalFile(item.media) }))
      )
  };
  const choices = new Map();
  const activeJobs = new Map();
  const telegramJSON = (method, payload, timeout) =>
    telegram.callApi(method, payload, { signal: AbortSignal.timeout(timeout) });
  const remember = (menus, id, value) => {
    if (menus.size >= 50) menus.delete(menus.keys().next().value);
    menus.set(id, value);
  };
  const kbButton = (text, callback_data, style) => ({ text, callback_data, ...(style ? { style } : {}) });
  const kb = (rows) => ({ inline_keyboard: rows });
  function token() {
    return crypto.randomBytes(6).toString('hex');
  }
  function extractUrl(text = '') {
    const match = text.match(/https?:\/\/[^\s<>]+/i);
    return match ? match[0].replace(/[.,!?;:)\]}]+$/g, '') : null;
  }
  function bytes(value) {
    let n = Number(value || 0);
    for (const unit of ['B', 'KB', 'MB', 'GB']) {
      if (n < 1024 || unit === 'GB') return `${n.toFixed(1)} ${unit}`;
      n /= 1024;
    }
    return `${n.toFixed(1)} GB`;
  }
  function progressBar(percent) {
    const p = Math.min(100, Math.max(0, Number(percent) || 0));
    const index = Math.floor(p / 10);
    return '●'.repeat(index) + (index < 10 ? '◉' + '○'.repeat(9 - index) : '') + '   ' + Math.floor(p) + '%';
  }
  function progressText(phase, percent, details = '') {
    return [phase, percent == null ? '' : progressBar(percent), details].filter(Boolean).join('\n');
  }

  // Only one edit may be in flight. Keep the latest sample while Telegram is busy.
  function makeProgressReporter(chatId, statusId, jobToken, controller) {
    let timer,
      pending,
      closed = false,
      last = '',
      nextAt = 0;
    let chain = Promise.resolve();
    const send = (text, cancel = true) => {
      chain = chain.then(async () => {
        if ((cancel && controller.signal.aborted) || text === last) return;
        const rows = cancel ? [[kbButton('Cancel', 'canceljob:' + jobToken, 'danger')]] : [];
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await telegramJSON(
              'editMessageText',
              { text, chat_id: chatId, message_id: statusId, reply_markup: kb(rows) },
              6500
            );
            last = text;
            break;
          } catch (e) {
            const retry = Number(e.response?.parameters?.retry_after);
            if (attempt || !retry || retry > 15) break;
            await new Promise((resolve) => setTimeout(resolve, retry * 1000 + 100));
            if (cancel && controller.signal.aborted) break;
          }
        }
      });
      return chain;
    };
    function clear() {
      clearTimeout(timer);
      timer = null;
      pending = null;
    }
    function flush() {
      const text = pending;
      clear();
      if (!text || closed || controller.signal.aborted) return;
      nextAt = Date.now() + 1200;
      busy = true;
      send(text).then(() => {
        busy = false;
        schedule();
      });
    }
    let busy = false;
    function schedule() {
      if (!busy && !timer && pending && !closed) timer = setTimeout(flush, Math.max(0, nextAt - Date.now()));
    }
    function report(text, immediate = false) {
      if (closed || controller.signal.aborted) return;
      if (immediate) {
        clear();
        nextAt = Date.now() + 1100;
        return send(text);
      }
      pending = text;
      schedule();
    }
    report.finish = async (text) => {
      closed = true;
      clear();
      await chain;
      if (text) await send(text, false);
    };
    return report;
  }
  const downloadTemplate =
    'download:DL|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(info.vcodec)s|%(info.acodec)s|%(progress.fragment_index)s|%(progress.fragment_count)s';
  function downloadLine(line, mode) {
    if (line.startsWith('POST|')) return '②  Preparing your file…';
    if (!line.startsWith('DL|')) return;
    const [, state, raw, exact, estimate, speed, eta, video, audio, fragment, count] = line.split('|');
    const got = Number(raw),
      total = Number(exact) || Number(estimate);
    const name = mode === 'audio' || video === 'none' ? 'audio' : audio === 'none' ? 'video track' : 'video';
    if (state === 'finished') return '①  Downloaded ' + name + (got ? '  ·  ' + bytes(got) : '');
    const details = [];
    if (got >= 0) details.push(bytes(got) + (total > 0 ? ' / ' + (Number(exact) ? '' : '≈') + bytes(total) : ''));
    if (Number(fragment) > 0 && Number(count) > 0) details.push('Part ' + fragment + ' of ' + count);
    const stats = [];
    if (Number(speed) > 0) stats.push(bytes(speed) + '/s');
    if (Number(eta) > 0) stats.push(durationText(Number(eta)) + ' left');
    if (stats.length) details.push(stats.join('    ·    '));
    const pct = total > 0 && got >= 0 ? Math.min(99, (100 * got) / total) : null;
    return progressText('①  Downloading ' + name, pct, details.join('\n'));
  }
  function durationText(seconds) {
    if (!seconds) return 'Unknown';
    const s = Math.floor(seconds),
      h = Math.floor(s / 3600),
      m = Math.floor((s % 3600) / 60),
      sec = s % 60;
    return h
      ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
      : `${m}:${String(sec).padStart(2, '0')}`;
  }
  function safeDiagnostic(error) {
    let message = String(error?.message || error || 'Unknown error');
    message = message.replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
      try {
        const url = new URL(raw);
        return url.origin + url.pathname;
      } catch { return '[URL]'; }
    });
    message = message
      .replace(/((?:authorization|cookie|token|password|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
      .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, '[redacted-token]')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return message.slice(-900) || 'Unknown error';
  }
  function errorCode(error) {
    const raw = String(
      error?.response?.error_code || error?.code || error?.message?.match(/^HTTP (\d{3})$/)?.[1] || 'UNKNOWN'
    );
    return /^[A-Z0-9_]{1,40}$/.test(raw) ? raw : 'UNKNOWN';
  }
  function failureMessage(error, stage) {
    // Never log signed CDN URLs, tokens or message content.
    const safeCode = errorCode(error);
    const rawTool = String(error?.path || error?.command || '');
    const baseTool = path.basename(rawTool).toLowerCase();
    const tool = ['ffmpeg', 'ffprobe', 'yt-dlp', 'python3', 'python'].find(name => baseTool === name) || '';
    console.warn('[VIDEO DOWNLOADER]', stage, safeCode, tool, safeDiagnostic(error));
    if (missingTool(error) && tool) return 'Server tool unavailable: ' + tool + '. Please contact the bot admin.';
    if (/No module named yt_dlp|yt-dlp.*not found/i.test(error?.message))
      return 'yt-dlp is not installed or is unavailable in the bot runtime. Restart setup and check the downloader installation.';
    if (/Unsupported URL|unsupported url/i.test(error?.message))
      return 'The supplied URL format is not supported. Send the original public video URL.';
    if (/Invalid MP4|Incomplete download/i.test(error?.message))
      return 'The video file was incomplete. Please send the link again.';
    if (/ffprobe required/i.test(error?.message)) return 'This file requires ffprobe on the bot server.';
    if (stage === 'upload') return 'Telegram upload failed (' + safeCode + '). Please try again later.';
    if (['EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH'].includes(safeCode))
      return 'The server could not reach the media source (' + safeCode + '). Please try again later.';
    const message = friendlyError(error);
    return message.startsWith('I couldn’t finish that.')
      ? 'Failed during ' + stage + ' (' + safeCode + '). Please try again.'
      : message;
  }
  function friendlyError(error) {
    const s = String(error?.message || error || 'Unknown error');
    const l = s.toLowerCase();
    if (/login|authentication|sign in|private/.test(l))
      return 'I can’t open this link. Check that it’s public and try again.';
    if (/drm|protected/.test(l)) return 'This video is protected, so I can’t download it.';
    if (/photo post in console/.test(l)) return 'Send photo posts to the Telegram bot.';
    if (/tiktok unavailable/.test(l))
      return 'I couldn’t open this TikTok post. Try the full post link from your browser.';
    if (/no public video/.test(l))
      return 'I couldn’t find a playable video on that page. Try sharing the video directly.';
    if (/http error 403|http 403/.test(l)) return 'The site refused this request. Try a fresh public link.';
    if (/http error 429/.test(l)) return 'The site is busy. Try again in a few minutes.';
    if (/unsupported|not supported/.test(l))
      return 'I can’t download from this link. Try the original video link.';
    if (/timeout|timed out|connection|network/.test(l)) return 'The connection dropped. Please try again.';
    if (/too large|file exceeds/.test(l))
      return `The file is over ${MAX_FILE_MB} MB. Try a shorter clip or a lower quality.`;
    if (/could not identify/.test(l)) return 'I couldn’t place the song. Try a clip where the music is clearer.';
    if (/no streams|no audio|extract audio|audio sample/.test(l))
      return 'I couldn’t find a usable audio track in this clip.';
    if (/photos|images/.test(l)) return 'I couldn’t get the photos. Try the original TikTok link.';
    if (/invalid format selection/.test(l)) return 'Pick a number from the list.';
    return 'I couldn’t finish that. Please check the link and try again.';
  }
  async function removeStatus(chatId, id) {
    try {
      await bot.deleteMessage(chatId, id);
    } catch (e) {
      if (/message to delete not found/i.test(e.message)) return;
      const delay = Number(e.response?.parameters?.retry_after) || 1;
      await new Promise((r) => setTimeout(r, Math.min(30, delay) * 1000));
      await bot.deleteMessage(chatId, id).catch(() => console.warn('Could not remove the progress message.'));
    }
  }
  async function editSafe(chatId, messageId, text, options = {}) {
    if (closed.signal.aborted) return;
    try {
      return await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...options });
    } catch (e) {
      if (!/message is not modified/i.test(String(e.message))) console.error('[EDIT]', e.message);
    }
  }
  async function run(command, args, opts = {}) {
    const { onLine, cwd } = opts;
    const signal = opts.signal || closed.signal;
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      if (command === 'yt-dlp') {
        const [binary, ...prefix] = ytDlpCommand();
        command = binary;
        const runtime = process.versions.bun ? 'node' : 'node:' + process.execPath;
        args = [...prefix, '--ignore-config', '--js-runtimes', runtime, ...ytDlpAuthArgs(), ...args];
      }
      const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '',
        stderr = '';
      const abort = () => {
        try {
          child.kill('SIGTERM');
        } catch {}
      };
      if (signal) {
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        let buffer = '';
        stream.on('data', (chunk) => {
          if (stream === child.stdout) stdout += chunk;
          else stderr = (stderr + chunk).slice(-8192);
          if (!onLine) return;
          if (stream === child.stdout) stdout = stdout.slice(-8192);
          const parts = (buffer + chunk).split(/\r\n|[\r\n]/);
          buffer = parts.pop();
          for (const line of parts) if (line) onLine(line);
        });
        stream.on('end', () => {
          if (buffer && onLine) onLine(buffer);
        });
      }
      child.on('error', reject);
      child.on('close', (code) => {
        if (signal) signal.removeEventListener('abort', abort);
        if (signal?.aborted) return reject(new Error('Download cancelled'));
        if (code !== 0) return reject(new Error((stderr || stdout || `${command} exited ${code}`).slice(-1800)));
        resolve({ stdout, stderr });
      });
    });
  }
  async function inspectFormats(url, referer) {
    const { stdout } = await run('yt-dlp', [
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--no-playlist',
      '--socket-timeout',
      '45',
      ...(referer ? ['--referer', referer] : []),
      url
    ]);
    const result = JSON.parse(stdout);
    const info = result.entries?.find((entry) => entry?.formats?.length) || result;
    if (!info.formats?.length && !info.url) throw Error('No public video');
    if (info.formats?.length && info.formats.every((f) => f.vcodec === 'none' && f.acodec === 'none'))
      throw Error('No public video');
    const formats = (info.formats || []).filter(
      (f) => f.vcodec && f.vcodec !== 'none' && ['mp4', 'webm', 'mkv'].includes(f.ext || '')
    );
    formats.sort(
      (a, b) =>
        Number(b.height || 0) - Number(a.height || 0) ||
        (a.ext === 'mp4' ? -1 : 0) - (b.ext === 'mp4' ? -1 : 0) ||
        Number(b.fps || 0) - Number(a.fps || 0)
    );
    return {
      title: info.title || 'Video',
      formats: formats.slice(0, 40).map((f) => ({
        id: String(f.format_id),
        label: f.height ? `${f.height}p${f.fps ? ` ${f.fps}fps` : ''}` : f.width ? `${f.width}px` : 'Video',
        ext: f.ext || 'unknown',
        size: Number(f.filesize || f.filesize_approx || 0),
        type: f.acodec && f.acodec !== 'none' ? 'Video+Audio' : 'Video',
        vcodec: f.vcodec,
        acodec: f.acodec,
        height: Number(f.height || 0),
        fps: Number(f.fps || 0)
      })),
      duration: Number(info.duration || 0)
    };
  }
  // Read only ISO BMFF headers when ffprobe isn't installed. Skip media payloads,
  // and require complete top-level boxes and a matching track before upload.
  async function mp4Tracks(file) {
    const fd = await fs.open(file, 'r');
    const tracks = new Set();
    let boxes = 0,
      hasData = false,
      duration = 0;
    async function scan(start, end, parent) {
      for (let pos = start; pos < end;) {
        if (++boxes > 2048 || end - pos < 8) throw Error('Invalid MP4');
        const buf = Buffer.alloc(48);
        const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, end - pos), pos);
        const type = buf.toString('ascii', 4, 8);
        const length = buf.readUInt32BE(0);
        const header = length === 1 ? 16 : 8;
        const size = length === 1 ? Number(buf.readBigUInt64BE(8)) : length || end - pos;
        if (bytesRead < header || size < header || size > end - pos) throw Error('Invalid MP4');
        if (!pos && type !== 'ftyp') throw Error('ffprobe required');
        if (!parent && type === 'mdat' && size > header) hasData = true;
        if (
          (!parent && type === 'moov') ||
          (parent === 'moov' && type === 'trak') ||
          (parent === 'trak' && type === 'mdia')
        )
          await scan(pos + header, pos + size, type);
        if (parent === 'mdia' && type === 'hdlr' && Math.min(size, bytesRead) >= header + 12)
          tracks.add(buf.toString('ascii', header + 8, header + 12));
        if (parent === 'moov' && type === 'mvhd') {
          const wide = buf[header] === 1;
          const offset = header + (wide ? 20 : 12);
          if (Math.min(size, bytesRead) >= offset + (wide ? 12 : 8)) {
            const scale = buf.readUInt32BE(offset);
            const ticks = wide ? Number(buf.readBigUInt64BE(offset + 4)) : buf.readUInt32BE(offset + 4);
            if (scale) duration = ticks / scale;
          }
        }
        pos += size;
      }
    }
    try {
      await scan(0, (await fd.stat()).size, '');
      if (!hasData || !tracks.size) throw Error('Invalid MP4');
      return { tracks, duration };
    } finally {
      await fd.close();
    }
  }
  const missingTool = (err) => err?.code === 'ENOENT' || err?.code === 'EACCES';
  async function getDuration(file) {
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      file
    ]).catch(async (error) => {
      if (!missingTool(error)) throw error;
      const { duration } = await mp4Tracks(file);
      if (!duration) throw error;
      return { stdout: String(duration) };
    });
    const n = Number(stdout.trim());
    if (!Number.isFinite(n)) throw new Error('Unable to read media duration.');
    return n;
  }
  async function compressVideo(input, output, targetMb = 47, onProgress, signal) {
    const duration = await getDuration(input);
    if (duration <= 0) throw new Error('Invalid video duration.');
    const totalBitrate = Math.floor(((targetMb * 1024 * 1024 * 8) / duration) * 0.88);
    const audioBitrate = Math.max(48000, Math.floor(totalBitrate * 0.15));
    const videoBitrate = Math.max(120000, Math.floor(totalBitrate * 0.85));
    let lastPercent = -1;
    await run(
      'ffmpeg',
      [
        '-y',
        '-i',
        input,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-b:v',
        String(videoBitrate),
        '-maxrate',
        String(videoBitrate),
        '-bufsize',
        String(videoBitrate * 2),
        '-c:a',
        'aac',
        '-b:a',
        String(audioBitrate),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-progress',
        'pipe:1',
        '-nostats',
        '-loglevel',
        'error',
        output
      ],
      {
        signal,
        onLine(line) {
          const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
          if (m && onProgress) {
            const pct = Math.min(99.9, (Number(m[1]) / 1000000 / duration) * 100);
            if (Number.isFinite(pct) && pct - lastPercent >= 1) {
              lastPercent = pct;
              onProgress(progressText('②  Making the video smaller…', pct, `Target: ${targetMb} MB`));
            }
          }
        }
      }
    );
    return output;
  }
  async function prepareVideoForUpload(file, dir, chatId, statusId, controller, report) {
    let st = await fs.stat(file);
    if (st.size <= MAX_FILE_SIZE) return file;
    const original = st.size;
    let current = file;
    for (const [i, target] of [47, 44, 40].entries()) {
      if (controller?.signal.aborted) throw new Error('Download cancelled');
      await report(
        `②  Making the video smaller (${i + 1}/3)\n${progressBar(0)}\nOriginal: ${bytes(original)}\nTarget: ${target} MB`,
        true
      );
      const out = path.join(dir, `compressed_${i + 1}_${target}mb.mp4`);
      try {
        await compressVideo(current, out, target, report, controller?.signal);
        st = await fs.stat(out);
        if (st.size <= MAX_FILE_SIZE) return out;
        current = out;
      } catch (e) {
        console.warn('[COMPRESS PASS]', target, e.message);
        if (i === 2) throw e;
      }
    }
    st = await fs.stat(current);
    throw new Error(`Compression finished but the file is still too large (${bytes(st.size)}).`);
  }
  // Count file bytes only after the HTTPS writable has flushed each chunk.
  // Telegram confirms delivery separately in its JSON response.
  async function uploadWithProgress(chatId, file, kind, report, controller) {
    const { signal } = controller;
    const total = (await fs.stat(file)).size;
    const title = '③  Uploading ' + (kind === 'document' ? 'as a file' : kind);
    await report(progressText(title, 0, '0 B / ' + bytes(total)), true);
    signal.throwIfAborted();
    // Use the same Telegraf connection, API endpoint and agent as the rest of the bot.
    const method = { video: 'sendVideo', audio: 'sendAudio', document: 'sendDocument' }[kind];
    const stream = fsSync.createReadStream(file, { highWaterMark: 128 * 1024 });
    const started = Date.now();
    const progress = setInterval(() => {
      const sent = stream.bytesRead;
      const rate = (sent * 1000) / Math.max(1, Date.now() - started);
      const stats = rate
        ? '\n' + bytes(rate) + '/s    ·    ' + durationText(Math.ceil((total - sent) / rate)) + ' left'
        : '';
      if (sent && sent < total)
        report(progressText(title, (100 * sent) / total, bytes(sent) + ' / ' + bytes(total) + stats));
    }, 500);
    stream.once('end', () => report('③  Waiting for Telegram…\n' + bytes(total) + ' sent'));
    try {
      const result = await telegram.callApi(
        method,
        {
          chat_id: chatId,
          [kind]: Input.fromReadableStream(stream, path.basename(file).replace(/["\\\r\n]/g, '_')),
          ...(kind === 'video' ? { supports_streaming: true } : {})
        },
        { signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]) }
      );
      if (!result?.message_id) throw Error('Upload failed');
      return result;
    } finally {
      clearInterval(progress);
      stream.destroy();
    }
  }

  async function prepareAudioForUpload(file, dir, report, signal) {
    if ((await fs.stat(file)).size <= MAX_FILE_SIZE) return file;
    const duration = await getDuration(file);
    for (const bitrate of ['96k', '64k', '48k']) {
      signal.throwIfAborted();
      const out = path.join(dir, 'audio_' + bitrate + '.mp3');
      const title = '②  Reducing MP3 size · ' + bitrate;
      await report(title, true);
      await run(
        'ffmpeg',
        [
          '-y',
          '-i',
          file,
          '-vn',
          '-c:a',
          'libmp3lame',
          '-b:a',
          bitrate,
          '-ar',
          '44100',
          '-ac',
          '2',
          '-progress',
          'pipe:1',
          '-nostats',
          '-loglevel',
          'error',
          out
        ],
        {
          signal,
          onLine(line) {
            const m = line.match(/^out_time_us=(\d+)/);
            if (m && duration > 0) report(progressText(title, Math.min(99, Number(m[1]) / 10000 / duration)));
          }
        }
      );
      if ((await fs.stat(out)).size <= MAX_FILE_SIZE) return out;
    }
    throw new Error('Audio is still too large to upload.');
  }
  async function downloadMedia(options) {
    const { format, mode, dir, signal, onProgress } = options;
    let direct = format.direct;
    // A successful format lookup doesn't guarantee that the CDN URL still works.
    if (format.publicPage) {
      try {
        return direct
          ? await fetchDirect(direct, dir, mode, signal, onProgress)
          : await downloadWithYtDlp(options);
      } catch (err) {
        if (
          signal?.aborted ||
          /private video|login required|sign in|drm protected|authentication required/i.test(err.message)
        )
          throw err;
        const mirror = await tikTokMirror(format.publicPage, signal).catch(() => null);
        if (!mirror) throw err;
        direct = mirror.direct;
      }
    }
    if (!direct) return downloadWithYtDlp(options);
    // A signed URL can expire while the quality menu is open. Refresh once,
    // before uploading anything to Telegram, and never reuse a failed URL.
    const tried = new Set();
    let failure;
    for (let pass = 0; pass < 2; pass++) {
      for (const url of [direct.url, ...(direct.alternatives || [])]) {
        signal?.throwIfAborted();
        if (tried.has(url)) continue;
        tried.add(url);
        try {
          return await fetchDirect({ ...direct, url }, dir, mode, signal, onProgress);
        } catch (err) {
          if (signal?.aborted || missingTool(err) || /login required/i.test(err.message)) throw err;
          failure = err;
        }
      }
      if (
        pass ||
        !direct.refreshPage ||
        !/^HTTP (403|404|410)$|Incomplete download|Invalid MP4/i.test(failure?.message)
      )
        break;
      const refreshed = await tikTokMirror(direct.refreshPage, signal).catch(() => null);
      if (!refreshed) break;
      direct = refreshed.direct;
    }
    throw failure;
  }
  async function downloadWithYtDlp({ url, format, mode, dir, signal, onProgress }) {
    const output = path.join(dir, '%(title).80s.%(ext)s');
    const isTikTok = /(^|\.)tiktok\.com$/i.test(hostOf(url));
    let selectors;
    if (mode === 'audio') selectors = ['bestaudio/best', 'best'];
    else if (format.fallback) selectors = [format.id, 'bestvideo/best'];
    else if (format.type === 'Video')
      selectors = [`${format.id}+bestaudio/best/${format.id}`, 'bestvideo*+bestaudio/best'];
    else selectors = [`${format.id}/best`, 'best'];
    if (mode === 'video' && format.alternates?.length) {
      const ids = [format.id, ...format.alternates];
      selectors[0] =
        ids.map((id) => (format.type === 'Video' ? id + '+bestaudio' : id)).join('/') + '/best/' + ids.join('/');
    }
    if (isTikTok) {
      // TikTok sometimes exposes ephemeral format IDs which fail when requested
      // as a compound video+audio selector. Retry with yt-dlp's current best.
      selectors = [...new Set([...selectors, mode === 'audio' ? 'bestaudio/best' : 'best'])];
    }
    let finalPath = '',
      lastError;
    for (let attempt = 0; attempt < selectors.length; attempt++) {
      const selector = selectors[attempt];
      if (attempt > 0) {
        onProgress?.('That quality isn’t available. Trying another one…', true);
        // Remove partial files from the previous failed selector attempt.
        for (const name of await fs.readdir(dir)) {
          if (name.endsWith('.part') || name.endsWith('.ytdl'))
            await fs.rm(path.join(dir, name), { force: true }).catch(() => {});
        }
      }
      finalPath = '';
      const args = [
        ...(format.referer ? ['--referer', format.referer] : []),
        '--playlist-items',
        '1',
        '--newline',
        '--progress',
        '--progress-template',
        downloadTemplate,
        '--progress-template',
        'postprocess:POST|%(progress.status)s',
        '--no-warnings',
        '--no-playlist',
        '--retries',
        '8',
        '--fragment-retries',
        '8',
        '--socket-timeout',
        '45',
        '--format',
        selector,
        '--merge-output-format',
        'mp4',
        '--restrict-filenames',
        '--output',
        output,
        '--print',
        'after_move:__FINAL_PATH__=%(filepath)s',
        url
      ];
      try {
        await run('yt-dlp', args, {
          signal,
          cwd: dir,
          onLine(line) {
            const marker = line.match(/__FINAL_PATH__=(.*)$/);
            if (marker) finalPath = marker[1].trim();
            const sample = downloadLine(line, mode);
            if (sample) onProgress?.(sample);
          }
        });
        break;
      } catch (e) {
        lastError = e;
        if (
          signal?.aborted ||
          /private video|login required|sign in|drm protected|authentication required/i.test(e.message)
        )
          throw e;
        if (attempt === selectors.length - 1) {
          if (!/(^|\.)(youtube\.com|tiktok\.com|youtu\.be)$/i.test(hostOf(url))) {
            const candidate = await probePage(url, format.referer).catch(() => null);
            if (candidate?.direct) return fetchDirect(candidate, dir, mode, signal, onProgress);
          }
          throw e;
        }
      }
    }
    if (!finalPath || !(await exists(finalPath))) {
      const files = (await fs.readdir(dir)).filter((n) => !n.endsWith('.part') && !n.endsWith('.ytdl'));
      const full = await Promise.all(
        files.map(async (n) => ({ p: path.join(dir, n), s: (await fs.stat(path.join(dir, n))).size }))
      );
      full.sort((a, b) => b.s - a.s);
      finalPath = full[0]?.p;
    }
    if (!finalPath || !(await exists(finalPath))) throw lastError || new Error('Downloaded file was not found.');
    return finalPath;
  }
  async function exists(file) {
    try {
      await fs.access(file);
      return true;
    } catch {
      return false;
    }
  }
  async function sendMediaAndClean(chatId, statusId, url, selected, mode, jobToken) {
    const controller = new AbortController();
    activeJobs.set(jobToken, { controller, messageId: statusId });
    const report = makeProgressReporter(chatId, statusId, jobToken, controller);
    let dir;
    if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) void report('Queued · Waiting for a download slot…', true);
    let stage = 'download';
    let acquired = false;
    try {
      await acquireSlot(controller.signal);
      acquired = true;
      controller.signal.throwIfAborted();
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-bot-'));
      void report('①  Starting download…', true);
      const file = await downloadMedia({
        url,
        format: selected,
        mode,
        dir,
        signal: controller.signal,
        onProgress: (text, force = false) => report(text, force)
      });
      if (controller.signal.aborted) throw new Error('Download cancelled');
      stage = mode === 'audio' ? 'MP3 conversion' : 'video processing';
      if (mode === 'video') await report('②  Checking the video…', true);
      let final = file;
      if (mode === 'audio') {
        await report(`②  Making your MP3…\n${progressBar(0)}`, true);
        const duration = await getDuration(file),
          extracted = path.join(dir, 'audio_' + jobToken + '.mp3');
        await run(
          'ffmpeg',
          [
            '-y',
            '-i',
            file,
            '-vn',
            '-map',
            '0:a:0',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '128k',
            '-ar',
            '44100',
            '-ac',
            '2',
            '-progress',
            'pipe:1',
            '-nostats',
            '-loglevel',
            'error',
            extracted
          ],
          {
            signal: controller.signal,
            onLine(line) {
              const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
              if (m)
                report(
                  progressText('②  Making your MP3…', Math.min(99.9, (Number(m[1]) / 1000000 / duration) * 100))
                );
            }
          }
        );
        final = await prepareAudioForUpload(extracted, dir, report, controller.signal);
      } else final = await prepareVideoForUpload(file, dir, chatId, statusId, controller, report);
      if (controller.signal.aborted) throw new Error('Download cancelled');
      const st = await fs.stat(final);
      if (st.size > MAX_FILE_SIZE) throw new Error(`File exceeds ${MAX_FILE_MB} MB limit.`);
      stage = 'upload';
      try {
        await uploadWithProgress(chatId, final, mode, report, controller);
      } catch (e) {
        if (
          controller.signal.aborted ||
          mode !== 'video' ||
          e.code !== 400 ||
          !/video|media|content type/i.test(e.message)
        )
          throw e;
        await uploadWithProgress(chatId, final, 'document', report, controller);
      }
      await report.finish();
      await removeStatus(chatId, statusId);
      return { ok: true, sent: true, mode };
    } catch (e) {
      const cancelled = controller.signal.aborted;
      const error = cancelled ? 'Cancelled.' : failureMessage(e, stage);
      await report.finish(error);
      const diagnostic = safeDiagnostic(e);
      const code = errorCode(e);
      return { ok: false, cancelled, error, stage, code, diagnostic, retryable: !cancelled && stage !== 'upload' };
    } finally {
      activeJobs.delete(jobToken);
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      if (acquired) releaseSlot();
    }
  }
  // ---------------------------------------------------------------------------
  // Source-site validation, TikTok photo carousels, and audio recognition.
  // ---------------------------------------------------------------------------
  const UA = 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36';

  const songChoices = new Map();
  function hostOf(url) {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  const tikHost = (url) => /(^|\.)tiktok\.com$/i.test(hostOf(url));
  function tikPost(raw, base) {
    try {
      const u = new URL(raw, base);
      if (!tikHost(u.href) || !/^https?:$/.test(u.protocol) || u.username || u.password || u.port) return null;
      const m = u.pathname.match(/^\/@([^/]+)\/(video|photo)\/(\d+)\/?$/);
      if (!m) return null;
      return { id: m[3], photo: m[2] === 'photo', url: 'https://www.tiktok.com' + u.pathname.replace(/\/$/, '') };
    } catch {
      return null;
    }
  }
  function primaryItem(objects, id) {
    for (const obj of objects) {
      const scope = obj?.__DEFAULT_SCOPE__ || obj;
      for (const detail of [scope?.['webapp.video-detail'], scope?.['webapp.reflow.video.detail'], obj]) {
        const item = detail?.itemInfo?.itemStruct || detail?.itemStruct || (id && obj?.ItemModule?.[id]);
        if (item?.id && /^\d+$/.test(String(item.id)) && (!id || String(item.id) === id)) return item;
      }
    }
  }
  async function resolveTikTok(raw) {
    let url = raw,
      post = tikPost(raw),
      html = '';
    const visited = new Set();
    const signal = AbortSignal.timeout(20000);
    for (let i = 0; i < 7 && !visited.has(url); i++) {
      visited.add(url);
      const current = new URL(url);
      if (
        !tikHost(url) ||
        current.port ||
        current.username ||
        current.password ||
        !/^https?:$/.test(current.protocol)
      )
        break;
      const response = await axios
        .get(url, {
          maxRedirects: 0,
          timeout: 12000,
          signal,
          maxContentLength: 8000000,
          headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
          validateStatus: () => true
        })
        .catch(() => null);
      if (!response) break;
      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        let next;
        try {
          next = new URL(response.headers.location, url).href;
        } catch {
          break;
        }
        const found = tikPost(next);
        if (found && post && found.id !== post.id) break;
        if (found) post = found;
        url = next;
        continue;
      }
      if (response.status !== 200 || typeof response.data !== 'string') break;
      html = response.data;
      if (!post) {
        for (const [tag] of html.matchAll(/<(?:meta|link)\b[^>]*>/gi)) {
          if (!/(?:rel|property)\s*=\s*["'](?:canonical|og:url)["']/i.test(tag)) continue;
          const target = tag.match(/(?:href|content)\s*=\s*["']([^"']+)/i)?.[1];
          post = target && tikPost(target, url);
          if (post) break;
        }
      }
      break;
    }
    const objects = tikObjects(html);
    const item = primaryItem(objects, post?.id);
    const author = item?.author?.uniqueId;
    if (!post && author)
      post = tikPost('https://www.tiktok.com/@' + encodeURIComponent(author) + '/video/' + item.id);
    const page = post?.url || raw;
    const assets = post || item ? parsePhotoAssets(html, page, objects, item?.id) : null;
    return { page, assets, photo: Boolean(assets || post?.photo), item, html };
  }
  // Send only the canonical public post URL, never the original share parameters.
  async function tikTokMirror(page, signal) {
    const post = tikPost(page);
    if (!post || post.photo || process.env.TIKTOK_MIRROR === 'off') return null;
    const { data } = await axios.get('https://www.tikwm.com/api/', {
      params: { url: post.url, hd: 1 },
      timeout: 18000,
      signal,
      maxRedirects: 0,
      maxContentLength: 1000000
    });
    const result = data?.data;
    if (data?.code !== 0 || String(result?.id) !== post.id || result.images?.length) return null;
    const urls = [];
    for (const value of [result.play, result.hdplay, result.wmplay]) {
      if (!value || typeof value !== 'string') continue;
      try {
        const url = new URL(value, 'https://www.tikwm.com/');
        if (url.protocol !== 'https:' || url.username || url.password || url.port) continue;
        if (!/(^|\.)(tikwm\.com|tiktokcdn(?:-us)?\.com|tiktokv\.(com|us)|tiktok\.com)$/i.test(url.hostname))
          continue;
        if (!urls.includes(url.href)) urls.push(url.href);
      } catch {}
    }
    if (!urls.length) return null;
    return {
      title: result.title || 'TikTok video',
      url: post.url,
      formats: [{ id: 'direct', label: 'Original', ext: 'mp4', size: Number(result.size) || 0 }],
      direct: { url: urls[0], ext: 'mp4', alternatives: urls.slice(1), refreshPage: post.url }
    };
  }

  async function discoverTikTok(raw) {
    const { page, assets, photo, item, html } = await resolveTikTok(raw);
    if (item?.privateItem || item?.secret || item?.forFriend) throw Error('Private video');
    if (photo) return { url: page, photo: true, assets };
    const publicPage = item?.video && String(item.id) === tikPost(page)?.id ? page : undefined;
    let problem;
    for (const candidate of new Set([page, raw])) {
      try {
        return { ...(await inspectFormats(candidate)), url: candidate, publicPage };
      } catch (e) {
        if (/private video|login required|sign in|drm protected|authentication required/i.test(e.message)) throw e;
        closed.signal.throwIfAborted();
        problem = e;
        if (e.code === 'ENOENT' || /no module named yt_dlp|no such option/i.test(e.message)) break;
      }
    }
    const video = item?.video;
    const candidates = [video?.playAddr, video?.downloadAddr, ...pageSources(html, page)].flatMap((v) =>
      typeof v === 'string' ? [v] : v?.urlList || v?.UrlList || []
    );
    for (const candidate of [...new Set(candidates)].slice(0, 4)) {
      try {
        if (!/^https?:\/\//i.test(candidate)) continue;
        const media = await probePage(candidate, page);
        if (media.direct && !media.audioOnly)
          return {
            url: media.url,
            publicPage,
            direct: media,
            title: item?.desc || 'TikTok video',
            formats: [
              { id: 'direct', label: 'Original', ext: media.ext === 'bin' ? '' : media.ext, size: media.size }
            ]
          };
      } catch {}
    }
    if (publicPage) {
      const mirror = await tikTokMirror(publicPage, closed.signal).catch(() => null);
      if (mirror) return mirror;
    }
    if (/timeout|network|connection|http error 429/i.test(problem?.message)) throw problem;
    throw Error('TikTok unavailable');
  }
  function looksImage(u) {
    const x = String(u).toLowerCase().split('?')[0];
    return (
      /\.(jpe?g|png|webp|heic)$/.test(x) ||
      (/(tiktokcdn|ibytedtos|byteimg)/.test(x) && !/\.(mp4|m3u8|mpd)$/.test(x))
    );
  }
  function collectImageUrls(node) {
    const out = [];
    const walk = (v, parent = '') => {
      if (!v) return;
      if (Array.isArray(v)) {
        for (const x of v) walk(x, parent);
        return;
      }
      if (typeof v !== 'object') return;
      for (const [k, x] of Object.entries(v)) {
        const key = k.toLowerCase();
        if (['imageurl', 'image_url', 'urllist', 'url_list'].includes(key)) {
          const vals = Array.isArray(x) ? x : typeof x === 'string' ? [x] : [];
          for (const u of vals)
            if (typeof u === 'string' && /^https?:\/\//i.test(u) && looksImage(u))
              out.push(u.replaceAll('\\/', '/').replaceAll('\\u002F', '/'));
          if (x && typeof x === 'object' && !Array.isArray(x)) walk(x, key);
        } else if (
          ['url', 'urlpattern'].includes(key) &&
          /image|photo/.test(parent) &&
          typeof x === 'string' &&
          /^https?:\/\//i.test(x) &&
          looksImage(x)
        )
          out.push(x.replaceAll('\\/', '/'));
        else if (typeof x === 'object') walk(x, key);
      }
    };
    walk(node);
    return [...new Set(out)];
  }
  function findImagePost(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const x of node) findImagePost(x, out);
      return out;
    }
    for (const [k, v] of Object.entries(node)) {
      if (k.toLowerCase().replaceAll('_', '') === 'imagepost' && v && typeof v === 'object') out.push(v);
      findImagePost(v, out);
    }
    return out;
  }
  function exactCarouselImages(obj) {
    for (const post of findImagePost(obj)) {
      for (const key of ['images', 'imageList', 'image_list']) {
        if (!Array.isArray(post[key])) continue;
        const urls = post[key].map((item) => collectImageUrls(item)[0]).filter(Boolean);
        if (urls.length) return [...new Set(urls)];
      }
      for (const val of Object.values(post))
        if (Array.isArray(val) && val.length && val.every((x) => x && typeof x === 'object')) {
          const urls = val.map((item) => collectImageUrls(item)[0]).filter(Boolean);
          if (urls.length) return [...new Set(urls)];
        }
    }
    return [];
  }
  function musicLinks(root) {
    const links = new Set();
    function visit(value, insideMusic = false, play = false) {
      if (typeof value === 'string') {
        if (play && /^https?:\/\//i.test(value)) links.add(value.replaceAll('&amp;', '&'));
        return;
      }
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (const entry of value) visit(entry, insideMusic, play);
        return;
      }
      for (const [key, item] of Object.entries(value)) {
        const k = key.toLowerCase().replaceAll('_', '');
        const music = insideMusic || /^(music|musicinfo|audio|sound)$/.test(k);
        const source =
          /^(musicurl|audiourl|musicplayurl)$/.test(k) ||
          (music && /^(playurl|playaddr|playurls|downloadurl|downloadaddr)$/.test(k)) ||
          (play && /^(url|urllist|src)$/.test(k));
        visit(item, music, source);
      }
    }
    visit(root);
    return [...links].slice(0, 5);
  }
  function photoItem(obj, id) {
    if (!obj || typeof obj !== 'object') return;
    if ((obj.imagePost || obj.image_post) && (!id || !obj.id || String(obj.id) === id)) return obj;
    for (const child of Object.values(obj)) {
      const match = photoItem(child, id);
      if (match) return match;
    }
  }
  async function postAudio(page, urls, dir) {
    const output = path.join(dir, 'post.mp3');
    const convert = async (file) => {
      await run('ffmpeg', [
        '-y',
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        file,
        '-map',
        '0:a:0',
        '-vn',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        '-loglevel',
        'error',
        output
      ]);
      return (await fs.stat(output)).size <= MAX_FILE_SIZE ? output : null;
    };
    for (const link of urls) {
      try {
        const input = path.join(dir, 'music-source');
        const { response } = await openMedia(link, page, AbortSignal.timeout(45000));
        await pipeline(response, fsSync.createWriteStream(input));
        const mp3 = await convert(input);
        if (mp3) return mp3;
      } catch {}
    }
    try {
      const file = await downloadMedia({
        url: page,
        format: {},
        mode: 'audio',
        dir: await fs.mkdtemp(path.join(dir, 'sound-'))
      });
      return await convert(file);
    } catch {
      return null;
    }
  }
  async function extractTikTokPhotoAssets(url) {
    const response = await axios.get(url, {
      timeout: 30000,
      maxRedirects: 8,
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Referer: 'https://www.tiktok.com/' }
    });
    const assets = parsePhotoAssets(response.data, url);
    if (!assets) throw Error('No photos available');
    return assets;
  }
  function tikObjects(html) {
    const scripts = [...String(html).matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1].trim())
      .filter(Boolean);
    const objects = [];
    for (const raw of scripts) {
      if (raw[0] === '{' || raw[0] === '[') {
        try {
          objects.push(JSON.parse(raw));
        } catch {}
      }
      for (const marker of ['__UNIVERSAL_DATA_FOR_REHYDRATION__', 'SIGI_STATE']) {
        const pos = raw.indexOf(marker);
        if (pos >= 0) {
          const brace = raw.indexOf('{', pos);
          if (brace >= 0) {
            try {
              objects.push(JSON.parse(raw.slice(brace).replace(/;\s*$/, '')));
            } catch {}
          }
        }
      }
    }
    return objects;
  }
  function parsePhotoAssets(html, url, objects = tikObjects(html), expectedId) {
    const id = tikPost(url)?.id || expectedId;
    for (const obj of objects) {
      const item = photoItem(obj, id);
      if (!item) continue;
      const images = exactCarouselImages(item);
      if (images.length) return { images, audio: musicLinks(item) };
    }
    return null;
  }
  async function downloadUrl(url, dest, referer = 'https://www.tiktok.com/') {
    let last;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await axios.get(url, {
          responseType: 'stream',
          timeout: 90000,
          headers: { 'User-Agent': UA, Accept: '*/*', Referer: referer, Origin: 'https://www.tiktok.com' },
          maxRedirects: 8
        });
        await pipeline(r.data, fsSync.createWriteStream(dest));
        const st = await fs.stat(dest);
        if (st.size) return dest;
        throw new Error('Empty media response');
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }
    throw new Error(`Could not download media: ${last?.message || 'unknown error'}`);
  }
  async function handleTikTokPhoto(msg, status, page, cached) {
    let dir;
    try {
      await editSafe(msg.chat.id, status.message_id, 'Looking for photos in this post…');
      const { images, audio } = cached || (await extractTikTokPhotoAssets(page));
      closed.signal.throwIfAborted();
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tiktok_photos_'));
      const paths = [];
      for (let i = 0; i < images.length; i++) {
        closed.signal.throwIfAborted();
        const ext = (new URL(images[i]).pathname.match(/\.(jpe?g|png|webp|heic)$/i) || [])[0] || '.jpg';
        const dest = path.join(dir, `photo_${String(i + 1).padStart(2, '0')}${ext}`);
        await editSafe(msg.chat.id, status.message_id, `Downloading photo ${i + 1}/${images.length}`);
        try {
          await downloadUrl(images[i], dest, page);
          paths.push(dest);
        } catch (e) {
          console.warn('[PHOTO SKIP]', e.message);
        }
      }
      if (!paths.length) throw new Error('No photos could be downloaded.');
      for (let i = 0; i < paths.length; i += 10) {
        const files = paths.slice(i, i + 10);
        if (closed.signal.aborted) return;
        if (files.length === 1) await bot.sendPhoto(msg.chat.id, files[0]);
        else {
          try {
            await bot.sendMediaGroup(
              msg.chat.id,
              files.map((media) => ({ type: 'photo', media }))
            );
          } catch {
            for (const f of files) {
              if (closed.signal.aborted) return;
              await bot.sendPhoto(msg.chat.id, f);
            }
          }
        }
      }
      await editSafe(msg.chat.id, status.message_id, 'Getting the music…');
      const track = await postAudio(page, audio, dir);
      if (track && !closed.signal.aborted) await bot.sendAudio(msg.chat.id, track);
      else console.warn('The post audio could not be retrieved.');
      await removeStatus(msg.chat.id, status.message_id);
    } catch (e) {
      await editSafe(msg.chat.id, status.message_id, friendlyError(e));
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  function canonicalLink(raw) {
    const value = raw.replaceAll('&amp;', '&');
    const url = new URL(
      /^(?:www\.|m\.)?(?:youtube\.com|youtu\.be|tiktok\.com)\//i.test(value) ? 'https://' + value : value
    );
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('Unsupported URL');
    const host = url.hostname.toLowerCase();
    let id;
    if (/^(www\.)?youtu\.be$/.test(host)) id = url.pathname.split('/')[1];
    if (/(^|\.)youtube(-nocookie)?\.com$/.test(host)) {
      id = url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/]+)/)?.[1];
    }
    if (/^[\w-]{11}$/.test(id || '')) return 'https://www.youtube.com/watch?v=' + id;
    url.hash = '';
    return url.href;
  }
  function publicAddress(address) {
    const ip = address.replace(/^\[|\]$/g, '');
    if (require('node:net').isIPv4(ip)) {
      const [a, b] = ip.split('.').map(Number);
      return (
        a > 0 &&
        a !== 10 &&
        a !== 127 &&
        a < 224 &&
        !(a === 169 && b === 254) &&
        !(a === 172 && b >= 16 && b <= 31) &&
        !(a === 192 && b === 168) &&
        !(a === 100 && b >= 64 && b < 128) &&
        !(a === 198 && (b === 18 || b === 19))
      );
    }
    return /^[23][\da-f]{3}:/i.test(ip) && !/^2001:db8:/i.test(ip);
  }
  async function publicTarget(raw) {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error('Unsupported URL');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await require('node:dns').promises.lookup(host, { all: true });
    if (!addresses.length || !addresses.every((a) => publicAddress(a.address))) throw Error('Unsupported address');
    return addresses.find((a) => a.family === 4) || addresses[0];
  }
  // Follow a bounded number of public redirects, pinning each request to the checked address.
  async function openMedia(raw, referer, signal, redirects = 5) {
    const url = new URL(raw);
    const addr = await publicTarget(url);
    const client = url.protocol === 'https:' ? require('node:https') : require('node:http');
    const headers = { 'User-Agent': UA, 'Accept-Encoding': 'identity', Accept: '*/*' };
    if (referer) headers.Referer = referer;
    const response = await new Promise((resolve, reject) => {
      const req = client.get(
        url,
        {
          headers,
          signal,
          family: addr.family,
          lookup: (_host, _opts, cb) => cb(null, addr.address, addr.family)
        },
        resolve
      );
      req.on('error', reject);
      req.setTimeout(30000, () => req.destroy(Error('Connection timeout')));
    });
    const status = response.statusCode;
    if (status >= 300 && status < 400 && redirects && response.headers.location) {
      response.destroy();
      return openMedia(new URL(response.headers.location, url).href, referer, signal, redirects - 1);
    }
    if (status !== 200 && status !== 206) {
      response.destroy();
      throw Error(status === 401 ? 'Login required' : 'HTTP ' + status);
    }
    return { response, url: url.href };
  }
  function pageSources(html, base) {
    const links = new Set();
    const add = (value) => {
      if (!value) return;
      try {
        const u = new URL(value.replaceAll('&amp;', '&').replaceAll('&#38;', '&').trim(), base);
        if (/^https?:$/.test(u.protocol) && u.href !== base) links.add(u.href);
      } catch {}
    };
    for (const [tag] of html.matchAll(/<(?:video|source|meta|iframe)\b[^>]*>/gi)) {
      const attrs = {};
      for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
        attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
      if (/^<meta/i.test(tag)) {
        if (/^(og:video(:url|:secure_url)?|twitter:player:stream)$/i.test(attrs.property || attrs.name))
          add(attrs.content);
      } else if (!/^<iframe/i.test(tag) || /youtube(?:-nocookie)?\.com\/embed\//i.test(attrs.src))
        add(attrs.src || attrs['data-src']);
    }
    for (const m of html.matchAll(/"contentUrl"\s*:\s*("(?:[^"\\]|\\.)*")/gi)) {
      try {
        add(JSON.parse(m[1]));
      } catch {}
    }
    return [...links].slice(0, 6);
  }
  async function probePage(raw, referer) {
    const { response, url } = await openMedia(raw, referer, AbortSignal.timeout(18000));
    const type = (response.headers['content-type'] || '').toLowerCase().split(';')[0];
    const size = Number(response.headers['content-length']) || 0;
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of response) {
        chunks.push(chunk);
        length += chunk.length;
        if (length >= 1500000 || (!type.includes('html') && length >= 4096)) break;
      }
    } finally {
      response.destroy();
    }
    const buf = Buffer.concat(chunks);
    const text = buf.toString('utf8');
    if (!buf.length) throw Error('Empty response');
    if (/^\s*#EXTM3U/.test(text) || /<MPD[\s>]/i.test(text.slice(0, 1024))) return { url, manifest: true };
    if (/^\s*</.test(text) || type.includes('html')) return { url, links: pageSources(text, url) };
    const mp4 = buf.toString('ascii', 4, 8) === 'ftyp';
    const webm = buf.toString('hex', 0, 4) === '1a45dfa3';
    if (mp4 || webm || /^(video|audio)\//.test(type)) {
      const ext = mp4
        ? 'mp4'
        : webm
          ? 'webm'
          : type === 'video/quicktime'
            ? 'mov'
            : type === 'video/mp4'
              ? 'mp4'
              : 'bin';
      return { url, direct: true, ext, size, referer, audioOnly: type.startsWith('audio/') };
    }
    throw Error('No public video');
  }
  async function discover(raw) {
    const url = canonicalLink(raw);
    await publicTarget(url);
    if (tikHost(url)) return discoverTikTok(url);
    try {
      return { ...(await inspectFormats(url)), url };
    } catch (error) {
      if (/private video|login required|sign in|drm protected|authentication required/i.test(error.message))
        throw error;
      if (/(^|\.)youtube\.com$/.test(hostOf(url))) throw error;
      const page = await probePage(url).catch(() => null);
      if (!page) throw error;
      const candidates = page.links || [page.url];
      for (const link of candidates) {
        try {
          const candidate = canonicalLink(link);
          if (/(^|\.)youtube\.com$/.test(hostOf(candidate)))
            return { ...(await inspectFormats(candidate)), url: candidate };
          const media = page.links ? await probePage(candidate, page.url) : page;
          if (media.direct)
            return {
              url: media.url,
              title: 'Video',
              direct: media,
              formats: [
                { id: 'direct', label: 'Original', size: media.size, ext: media.ext === 'bin' ? '' : media.ext }
              ]
            };
          if (media.manifest && page.links)
            return { ...(await inspectFormats(media.url, page.url)), url: media.url, referer: page.url };
        } catch {}
      }
      throw Error('No public video');
    }
  }
  async function fetchDirect(media, dir, mode, signal, onProgress) {
    const { response } = await openMedia(media.url, media.referer, signal);
    if (/^(text\/|application\/json)/i.test(response.headers['content-type'] || '')) {
      response.destroy();
      throw Error('No public video');
    }
    const total = Number(response.headers['content-length']) || 0;
    const file = path.join(dir, 'original.' + media.ext);
    let received = 0;
    const start = Date.now();
    const meter = new (require('node:stream').Transform)({
      transform(chunk, enc, cb) {
        received += chunk.length;
        const elapsed = (Date.now() - start) / 1000;
        onProgress?.(
          progressText(
            '①  Downloading original',
            total ? Math.min(99, (received * 100) / total) : null,
            bytes(received) +
              (total ? ' / ' + bytes(total) : '') +
              (elapsed > 0.5 ? ' · ' + bytes(received / elapsed) + '/s' : '')
          )
        );
        cb(null, chunk);
      }
    });
    await pipeline(response, meter, fsSync.createWriteStream(file), { signal });
    if (!received || (total && total !== received)) throw Error('Incomplete download');
    try {
      const { stdout } = await run(
        'ffprobe',
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-show_entries',
          'stream=codec_type',
          '-of',
          'json',
          file
        ],
        { signal }
      );
      if (!JSON.parse(stdout).streams?.some((s) => s.codec_type === mode))
        throw Error(mode === 'audio' ? 'No audio' : 'No public video');
    } catch (err) {
      if (!missingTool(err)) throw err;
      const { tracks } = await mp4Tracks(file);
      if (!tracks.has(mode === 'audio' ? 'soun' : 'vide'))
        throw Error(mode === 'audio' ? 'No audio' : 'No public video');
    }
    return file;
  }
  function downloadOptions(formats) {
    const videos = formats.length
      ? formats
      : [{ id: 'bestvideo*+bestaudio/best', label: 'Best available', fallback: true }];
    const options = videos.map((f) => ({
      ...f,
      button: ['🎬 Video', f.label, f.ext?.toUpperCase(), f.size && '~' + bytes(f.size)]
        .filter(Boolean)
        .join(' · ')
    }));
    const unique = new Map();
    for (const option of options) {
      const existing = unique.get(option.button);
      if (!existing) unique.set(option.button, option);
      else if (existing.id !== option.id) (existing.alternates ??= []).push(option.id);
    }
    return [...unique.values(), { audio: true, button: '🎵 Download audio · MP3' }];
  }

  function mediaChoices(info) {
    return downloadOptions(info.formats).map((f) => ({
      ...f,
      direct: info.direct,
      publicPage: info.publicPage,
      referer: info.referer
    }));
  }

  // The agent uses the same validated sources, queue, conversion and upload as the menu.
  async function download(url, mode = 'video') {
    let status;
    let stage = 'link lookup';
    try {
      status = await bot.sendMessage(chatId, 'Checking your link…');
      const info = await discover(url);
      if (closed.signal.aborted) {
        await removeStatus(chatId, status.message_id);
        return { ok: false, cancelled: true };
      }
      if (info.photo) throw Error('No public video');
      const choices = mediaChoices(info);
      const selected = mode === 'audio' ? choices.find(f => f.audio)
        : choices.find(f => !f.audio && (!f.size || f.size <= MAX_FILE_SIZE)) || choices[0];
      return await sendMediaAndClean(chatId, status.message_id, info.url || url, selected, mode, token());
    } catch (e) {
      const cancelled = closed.signal.aborted;
      const error = cancelled ? 'Cancelled.' : failureMessage(e, status ? stage : 'Telegram status');
      const diagnostic = safeDiagnostic(e);
      const code = errorCode(e);
      if (status?.message_id) await editSafe(chatId, status.message_id, error);
      return { ok: false, cancelled, error, stage: status ? stage : 'Telegram status', code, diagnostic, retryable: !cancelled };
    }
  }

  function showFormats(chatId, messageId, url, info, title = info.title) {
    if (closed.signal.aborted) return;
    const id = token();
    const formats = mediaChoices(info);
    url = info.url || url;
    remember(choices, id, { url, formats, chatId, messageId, createdAt: Date.now() });
    const rows = formats.map((f, i) => [kbButton(f.button, `fmt:${id}:${i}`, f.audio ? 'success' : 'primary')]);
    rows.push([kbButton('Cancel', `cancel:${id}`, 'danger')]);
    const heading = title ? title.slice(0, 180) + '\n\n' : '';
    return editSafe(chatId, messageId, heading + 'Pick a video quality or tap MP3 for the audio.', {
      reply_markup: kb(rows)
    });
  }
  async function audioSampleClips(url, dir) {
    const { stdout } = await run('yt-dlp', [
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--no-playlist',
      '--format',
      'bestaudio/best',
      url
    ]);
    const info = JSON.parse(stdout),
      duration = Number(info.duration || 0);
    const positions =
      duration <= 20
        ? [0]
        : duration <= 45
          ? [0, Math.max(0, Math.floor((duration - 20) / 2)), Math.max(0, Math.floor(duration - 20))]
          : [
              0,
              Math.floor(Math.max(0, duration - 20) * 0.3),
              Math.floor(Math.max(0, duration - 20) * 0.6),
              Math.max(0, Math.floor(duration - 20))
            ];
    const audio = path.join(dir, 'source_audio.%(ext)s');
    await run('yt-dlp', [
      '--no-warnings',
      '--no-playlist',
      '--format',
      'bestaudio/best',
      '--extract-audio',
      '--audio-format',
      'mp3',
      '--audio-quality',
      '5',
      '--output',
      audio,
      url
    ]);
    const mp3 = (await fs.readdir(dir)).map((n) => path.join(dir, n)).find((f) => /source_audio.*\.mp3$/i.test(f));
    if (!mp3) throw new Error('Could not extract audio from the source video.');
    const clips = [];
    for (let i = 0; i < [...new Set(positions)].length; i++) {
      const start = [...new Set(positions)][i],
        out = path.join(dir, `music_clip_${i}.mp3`);
      await run('ffmpeg', [
        '-y',
        '-ss',
        String(start),
        '-i',
        mp3,
        '-t',
        '20',
        '-vn',
        '-ac',
        '2',
        '-ar',
        '44100',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        out,
        '-loglevel',
        'error'
      ]);
      if ((await fs.stat(out)).size > 20000) clips.push({ path: out, start, index: i });
    }
    if (!clips.length) throw new Error('Could not create an audio sample.');
    return clips;
  }
  async function recognizeGemini(clips) {
    if (!GEMINI_API_KEY) return null;
    for (const c of clips) {
      try {
        const data = (await fs.readFile(c.path)).toString('base64');
        const resp = await axios.post(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
          {
            contents: [
              {
                parts: [
                  {
                    text: 'Listen to this audio and identify the original song. Ignore filename and metadata. Return ONLY JSON: {"found":true/false,"title":"","artist":"","confidence":0}. If uncertain set found=false.'
                  },
                  { inline_data: { mime_type: 'audio/mpeg', data } }
                ]
              }
            ],
            generationConfig: { temperature: 0, responseMimeType: 'application/json' }
          },
          { timeout: 90000 }
        );
        const raw = resp.data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '{}';
        const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
        if (parsed.found && parsed.title && parsed.artist)
          return { title: String(parsed.title).trim(), artist: String(parsed.artist).trim() };
      } catch (e) {
        console.warn('[GEMINI]', e.response?.data || e.message);
      }
    }
    return null;
  }
  async function recognizeAudD(clips) {
    if (!AUDD_API_TOKEN) return null;
    for (const c of clips) {
      for (const mode of ['clean', 'pitch_down', 'pitch_up', 'speed_down', 'speed_up', 'music_focus']) {
        let file = c.path,
          tmp = null;
        try {
          if (mode !== 'clean') {
            tmp = path.join(path.dirname(file), `${path.basename(file, '.mp3')}_${mode}.mp3`);
            const filters = {
              pitch_down: 'asetrate=44100*0.84089642,aresample=44100,atempo=1.18920712',
              pitch_up: 'asetrate=44100*1.18920712,aresample=44100,atempo=0.84089642',
              speed_down: 'atempo=0.94',
              speed_up: 'atempo=1.06',
              music_focus: 'highpass=f=80,lowpass=f=12000,loudnorm=I=-16:TP=-1.5:LRA=11'
            };
            await run('ffmpeg', [
              '-y',
              '-i',
              file,
              '-vn',
              '-af',
              filters[mode],
              '-codec:a',
              'libmp3lame',
              '-b:a',
              '160k',
              tmp,
              '-loglevel',
              'error'
            ]);
            file = tmp;
          }
          const form = new FormData();
          form.append('api_token', AUDD_API_TOKEN);
          form.append('return', 'apple_music,spotify');
          form.append('file', fsSync.createReadStream(file));
          const resp = await axios.post('https://api.audd.io/', form, {
            headers: form.getHeaders(),
            timeout: 60000,
            maxBodyLength: Infinity
          });
          const song = resp.data?.result;
          if (song?.artist && song?.title) return song;
        } catch (e) {
          console.warn('[AUDD]', mode, e.response?.data || e.message);
        } finally {
          if (tmp) await fs.rm(tmp, { force: true }).catch(() => {});
        }
      }
    }
    return null;
  }
  async function recognizeAcrCloud(clips) {
    if (!ACRCLOUD_HOST || !ACRCLOUD_ACCESS_KEY || !ACRCLOUD_ACCESS_SECRET) return null;
    const crypto = require('node:crypto');
    for (const c of clips) {
      const wav = path.join(path.dirname(c.path), `acr_${c.index}.wav`);
      try {
        await run('ffmpeg', [
          '-y',
          '-i',
          c.path,
          '-t',
          '12',
          '-vn',
          '-ac',
          '1',
          '-ar',
          '44100',
          '-c:a',
          'pcm_s16le',
          wav,
          '-loglevel',
          'error'
        ]);
        const st = await fs.stat(wav);
        if (!st.size || st.size >= 5 * 1024 * 1024) continue;
        const host = ACRCLOUD_HOST.replace(/^https?:\/\//, '').replace(/\/$/, '');
        const timestamp = String(Math.floor(Date.now() / 1000));
        const toSign = `POST\n/v1/identify\n${ACRCLOUD_ACCESS_KEY}\naudio\n1\n${timestamp}`;
        const signature = crypto.createHmac('sha1', ACRCLOUD_ACCESS_SECRET).update(toSign).digest('base64');
        const form = new FormData();
        form.append('access_key', ACRCLOUD_ACCESS_KEY);
        form.append('sample_bytes', String(st.size));
        form.append('timestamp', timestamp);
        form.append('signature', signature);
        form.append('data_type', 'audio');
        form.append('signature_version', '1');
        form.append('sample', fsSync.createReadStream(wav));
        const resp = await axios.post(`https://${host}/v1/identify`, form, {
          headers: form.getHeaders(),
          timeout: 45000,
          maxBodyLength: Infinity
        });
        const song = resp.data?.metadata?.music?.sort((a, b) => (b.result?.score || 0) - (a.result?.score || 0))[0]
          ?.result;
        if (song?.title && song?.artists?.[0]?.name)
          return { title: song.title, artist: song.artists[0].name, album: song.album?.name || '' };
      } catch (e) {
        console.warn('[ACRCLOUD]', e.response?.data || e.message);
      } finally {
        await fs.rm(wav, { force: true }).catch(() => {});
      }
    }
    return null;
  }
  async function searchVerifiedSongVideos(artist, title) {
    const queries = [`${artist} ${title} official`, `${artist} ${title} full song`, `${artist} ${title}`],
      seen = new Set(),
      results = [];
    for (const q of queries) {
      try {
        const { stdout } = await run('yt-dlp', [
          '--dump-single-json',
          '--flat-playlist',
          '--skip-download',
          '--no-warnings',
          'ytsearch10:' + q
        ]);
        const data = JSON.parse(stdout);
        for (const e of data.entries || []) {
          const id = e.id;
          if (!id || seen.has(id)) continue;
          const url = e.url?.startsWith('http') ? e.url : `https://www.youtube.com/watch?v=${id}`;
          try {
            const { stdout: verify } = await run('yt-dlp', [
              '--dump-single-json',
              '--skip-download',
              '--no-warnings',
              '--no-playlist',
              url
            ]);
            const v = JSON.parse(verify);
            if (Number(v.duration || 0) < 30) continue;
            seen.add(id);
            results.push({
              id,
              title: v.title || e.title || 'Unknown video',
              url,
              duration: Number(v.duration || 0),
              channel: v.channel || v.uploader || 'Unknown'
            });
          } catch {}
          if (results.length >= 8) break;
        }
      } catch (e) {
        console.warn('[YOUTUBE SONG SEARCH]', e.message);
      }
      if (results.length >= 8) break;
    }
    return results.sort((a, b) => b.duration - a.duration).slice(0, 8);
  }
  async function handleMessage(msg) {
    const text = msg.text || msg.caption || '';
    if (text.startsWith('/')) return;
    const entity = (msg.entities || msg.caption_entities || []).find(
      (x) => x.type === 'text_link' || x.type === 'url'
    );
    const url =
      entity?.url || (entity && text.slice(entity.offset, entity.offset + entity.length)) || extractUrl(text);
    if (!url) return;
    const chatId = msg.chat.id;
    const status = await bot.sendMessage(chatId, 'Checking your link…');
    try {
      const info = await discover(url);
      if (closed.signal.aborted) return removeStatus(chatId, status.message_id);
      await bot.deleteMessage(chatId, msg.message_id).catch(() => {});
      if (info.photo) return handleTikTokPhoto(msg, status, info.url, info.assets);
      await showFormats(chatId, status.message_id, url, info);
    } catch (e) {
      await editSafe(chatId, status.message_id, failureMessage(e, 'link lookup'));
    }
  }
  const pendingMenus = new Set();
  async function handleTap(q) {
    const data = q.data || '';
    const chatId = q.message?.chat?.id;
    const messageId = q.message?.message_id;
    if (!chatId || !messageId) return;
    const menuKey = data.split(':')[1];
    const owner = songChoices.get(menuKey) || choices.get(menuKey) || activeJobs.get(menuKey);
    if (owner && owner.messageId !== messageId) return;
    if (!owner && q.message.chat.type !== 'private') return;
    if (!owner && (data.startsWith('cancel:') || data.startsWith('songcancel:'))) return;
    if (data.startsWith('songcancel:')) {
      songChoices.delete(data.split(':')[1]);
      return editSafe(chatId, messageId, 'Search cancelled.');
    }
    if (data.startsWith('songpick:')) {
      const [, sid, index] = data.split(':');
      const pack = songChoices.get(sid);
      const selected = pack?.results?.[Number(index)];
      if (!selected) return editSafe(chatId, messageId, 'This search has expired. Try /send again.');
      songChoices.delete(sid);
      await publicTarget(selected.url);
      const info = await inspectFormats(selected.url).catch(() => ({ formats: [] }));
      return showFormats(chatId, messageId, selected.url, info, selected.title);
    }
    if (data.startsWith('canceljob:')) {
      const jobId = data.split(':')[1];
      const controller = activeJobs.get(jobId)?.controller;
      if (controller) controller.abort();

      return;
    }
    const menuId = data.split(':')[1];
    if (pendingMenus.has(menuId)) return;
    const menu = choices.get(menuId);
    if (menu && (menu.chatId !== chatId || menu.messageId !== messageId)) return;
    if (data.startsWith('cancel:')) {
      choices.delete(data.split(':')[1]);
      await editSafe(chatId, messageId, 'Cancelled.');
      return;
    }
    if (data.startsWith('fmt:')) {
      const [, id, index] = data.split(':');
      const item = choices.get(id);
      const selected = item?.formats?.[Number(index)];
      if (!selected || !Number.isInteger(Number(index)))
        return editSafe(chatId, messageId, 'This menu has expired. Send the link again.');
      choices.delete(id);
      pendingMenus.add(id);
      try {
        await sendMediaAndClean(
          chatId,
          messageId,
          item.url,
          selected,
          selected.audio ? 'audio' : 'video',
          token()
        );
      } finally {
        pendingMenus.delete(id);
      }
    }
  }
  // /send reproduces the source bot's audio recognition -> verified YouTube search -> user selection flow.
  async function handleSong(msg, match) {
    let url = extractUrl(match?.[1] || '');
    if (!url) return bot.sendMessage(msg.chat.id, 'Add the video link after /send so I can listen to it.');
    const acr = ACRCLOUD_HOST && ACRCLOUD_ACCESS_KEY && ACRCLOUD_ACCESS_SECRET;
    if (!GEMINI_API_KEY && !AUDD_API_TOKEN && !acr)
      return bot.sendMessage(
        msg.chat.id,
        'Song lookup isn’t available right now. You can still send a link to download the video or MP3.'
      );
    const status = await bot.sendMessage(msg.chat.id, 'Let me listen to a short clip…');
    let dir;
    try {
      url = canonicalLink(url);
      await publicTarget(url);
      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'song-bot-'));
      const clips = await audioSampleClips(url, dir);
      await editSafe(msg.chat.id, status.message_id, 'Looking for a match…');
      let song = GEMINI_API_KEY ? await recognizeGemini(clips) : null;
      if (!song && AUDD_API_TOKEN) song = await recognizeAudD(clips);
      if (!song && acr) song = await recognizeAcrCloud(clips);
      if (!song)
        throw new Error(
          'Could not identify a song from the audio. Speech/noise may cover the music, or it may not be in the recognition database.'
        );
      const { artist, title } = song;
      await editSafe(
        msg.chat.id,
        status.message_id,
        `Sounds like “${title}” by ${artist}. Looking for the full song…`
      );
      const results = await searchVerifiedSongVideos(artist, title);
      if (!results.length)
        return editSafe(
          msg.chat.id,
          status.message_id,
          `Sounds like “${title}” by ${artist}. I couldn’t find the full song on YouTube.`
        );
      const sid = token();
      remember(songChoices, sid, { messageId: status.message_id, artist, title, results });
      const rows = results.map((r, i) => [
        kbButton(`🎵 ${r.title.slice(0, 44)} • ${durationText(r.duration)}`, `songpick:${sid}:${i}`, 'primary')
      ]);
      rows.push([kbButton('Cancel', 'songcancel:' + sid, 'danger')]);
      await editSafe(msg.chat.id, status.message_id, `${artist} — ${title}\n\nWhich version would you like?`, {
        reply_markup: kb(rows)
      });
    } catch (e) {
      console.error('[SONG FINDER]', e.response?.data || e.message);
      await editSafe(msg.chat.id, status.message_id, friendlyError(e));
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  return {
    chatId,
    download,
    close() {
      closed.abort();
      for (const { controller } of activeJobs.values()) controller.abort();
      choices.clear();
      songChoices.clear();
    },
    async message(msg) {
      if (closed.signal.aborted || msg.chat.id !== chatId) return;
      const match = msg.text?.match(/^\/send(?:@\w+)?(?:\s+(.+))?$/);
      if (match) return handleSong(msg, match);
      return handleMessage(msg);
    },
    async tap(query) {
      if (closed.signal.aborted || query.message?.chat.id !== chatId) return;
      return handleTap(query);
    }
  };
}

// Also support the standalone Termux installation and existing Post Bot settings.
export function ytDlpCommand() {
  const configured = process.env.YTDLP_BIN || process.env.YT_DLP_PATH;
  if (configured) return [configured.includes('/') ? path.resolve(configured) : configured];
  const local = path.join(os.homedir(), '.node_video_bot_deps', 'bin', 'yt-dlp');
  if (fsSync.existsSync(local)) return [local];
  if ((process.env.PATH || '').split(path.delimiter).some((dir) => fsSync.existsSync(path.join(dir, 'yt-dlp'))))
    return ['yt-dlp'];
  return ['python3', '-m', 'yt_dlp'];
}
