// Internal entities share Telegram's UTF-16 offsets and survive the existing draft/emoji pipeline.
// Only the rich-message builder sends them to Telegram, as RichTextButton nodes.
export const IN_TEXT = 'post_button';
export const buttonHint =
  'লেখার মাঝে বাটন দিতে এভাবে লিখুন\n[[copy|কপি করুন|ABC123]]\n[[link|ওয়েবসাইট|https://example.com]]';

export function inTextButton(offset: number, label: string, kind: string, value: string, style?: string) {
  if (!label.trim() || /[\r\n]/.test(label)) throw Error('এক লাইনে বাটনের নাম দিন।');
  if (kind === 'copy') {
    if (!value.trim() || [...value].length > 256) throw Error('কপি করার জন্য ১–২৫৬ অক্ষর দিন।');
  } else {
    let url;
    try {
      url = new URL(value);
    } catch {}
    if (
      !url ||
      !/^(https?|tg):\/\//i.test(value) ||
      !url.hostname ||
      /\s/.test(value) ||
      url.username ||
      url.password
    )
      throw Error('সঠিক https://, http:// অথবা tg:// লিংক দিন।');
  }
  return {
    type: IN_TEXT,
    offset,
    length: label.length,
    action: {
      ...(style && style !== 'default' ? { style } : {}),
      ...(kind === 'copy' ? { copy_text: { text: value } } : { url: value })
    }
  };
}

export function parseInText(source: string, incoming: any[] = []) {
  const markers = /\[\[(copy|link)\|/gi;
  const inserted: any[] = [];
  const edits: { start: number; end: number; offset: number; length: number }[] = [];
  let cursor = 0,
    text = '';
  for (let match; (match = markers.exec(source));) {
    const start = match.index;
    const end = source.indexOf(']]', markers.lastIndex);
    const sep = source.indexOf('|', markers.lastIndex);
    if (end < 0 || sep < 0 || sep >= end || source.slice(markers.lastIndex, end).includes('[['))
      throw Error(buttonHint);
    const label = source.slice(markers.lastIndex, sep).trim();
    const value = source.slice(sep + 1, end).trim();
    text += source.slice(cursor, start);
    const kind = match[1].toLowerCase();
    inserted.push(inTextButton(text.length, label, kind, value, kind === 'copy' ? 'primary' : 'success'));
    const labelStart = source.indexOf(label, markers.lastIndex);
    for (const e of incoming) {
      if (e.type === 'custom_emoji' && e.offset >= labelStart && e.offset + e.length <= labelStart + label.length)
        inserted.push({ ...e, offset: text.length + e.offset - labelStart });
    }
    edits.push({ start, end: end + 2, offset: text.length, length: label.length });
    text += label;
    cursor = markers.lastIndex = end + 2;
  }
  if (!inserted.length) return { text: source, entities: incoming };
  function shift(pos: number, right: boolean) {
    let delta = 0;
    for (const edit of edits) {
      if (pos <= edit.start) break;
      if (pos < edit.end) return edit.offset + (right ? edit.length : 0);
      delta += edit.length - (edit.end - edit.start);
    }
    return pos + delta;
  }
  const entities = incoming
    .filter((e) => !edits.some((m) => e.offset >= m.start && e.offset + e.length <= m.end))
    .map((e) => {
      const offset = shift(e.offset, false);
      return { ...e, offset, length: shift(e.offset + e.length, true) - offset };
    });
  return { text: text + source.slice(cursor), entities: [...entities, ...inserted] };
}

export function findButtonMatches(text: string, entities: any[], label: string) {
  const matches: { offset: number; line: number; occurrence: number }[] = [];
  if (!label || /[\r\n]/.test(label)) return matches;
  const occupied = entities.filter((e) => e.type === IN_TEXT);
  let line = 1;
  let occurrence = 0;
  let cursor = 0;
  for (let i = text.indexOf(label); i !== -1; i = text.indexOf(label, i + 1)) {
    while (cursor < i) {
      if (text[cursor++] === '\n') {
        line++;
        occurrence = 0;
      }
    }
    occurrence++;
    if (!occupied.some((e) => e.offset < i + label.length && e.offset + e.length > i))
      matches.push({ offset: i, line, occurrence });
  }
  return matches;
}

export function richPost(text: string, entities: any[], mediaType?: string, fileId?: string) {
  const buttons = entities.filter((e) => e.type === IN_TEXT).sort((a, b) => a.offset - b.offset);
  if (!buttons.length) return undefined;
  const parts: any[] = [];
  // Split formatting across buttons, retaining custom emojis within labels.
  const spans = entities.filter(
    (e) => e.type !== IN_TEXT && e.offset >= 0 && e.length > 0 && e.offset + e.length <= text.length
  );
  const emojis = spans.filter((e) => e.type === 'custom_emoji').sort((a, b) => a.offset - b.offset);
  const cuts = [...new Set([0, text.length, ...entities.flatMap((e) => [e.offset, e.offset + e.length])])].sort(
    (a, b) => a - b
  );
  let cursor = 0;
  for (const end of cuts) {
    if (end <= cursor || end > text.length) continue;
    const btn = buttons.find((b) => b.offset === cursor);
    if (btn) {
      const limit = cursor + btn.length;
      const label: any[] = [];
      for (const e of emojis) {
        if (e.offset < cursor || e.offset + e.length > limit) continue;
        if (cursor < e.offset) label.push(text.slice(cursor, e.offset));
        cursor = e.offset + e.length;
        label.push({
          type: 'custom_emoji',
          custom_emoji_id: e.custom_emoji_id,
          alternative_text: text.slice(e.offset, cursor)
        });
      }
      if (cursor < limit) label.push(text.slice(cursor, limit));
      parts.push({ type: 'button', button: { text: label.length === 1 ? label[0] : label, ...btn.action } });
      cursor = limit;
      continue;
    }
    let node: any = text.slice(cursor, end);
    const covering = spans
      .filter((e) => e.offset <= cursor && e.offset + e.length >= end)
      .sort((a, b) => a.length - b.length);
    for (const e of covering) {
      if (e.type === 'custom_emoji')
        node = {
          type: 'custom_emoji',
          custom_emoji_id: e.custom_emoji_id,
          alternative_text: text.slice(cursor, end)
        };
      else if (e.type === 'text_link') node = { type: 'url', url: e.url, text: node };
      else if (e.type === 'text_mention' && e.user?.id)
        node = { type: 'url', url: 'tg://user?id=' + e.user.id, text: node };
      else if (['bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code', 'pre'].includes(e.type))
        node = { type: e.type === 'pre' ? 'code' : e.type, text: node };
    }
    parts.push(node);
    cursor = end;
  }
  const blocks: any[] = [];
  if (fileId && mediaType && mediaType !== 'none') {
    const type = mediaType === 'voice' ? 'voice_note' : mediaType;
    blocks.push({ type, [type]: { type, media: fileId } });
  }
  blocks.push({ type: 'paragraph', text: parts });
  return { blocks };
}
