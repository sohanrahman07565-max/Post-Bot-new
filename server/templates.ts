import { db, registerDbPostInitHook } from './db.ts';

export interface TemplateVariable {
  token: string;
  label: string;
}

export interface MessageTemplateDef {
  key: string;
  label: string;
  category: string;
  text: string;
  variables: TemplateVariable[];
}

export interface ButtonTemplateDef {
  key: string;
  kind: 'inline' | 'keyboard';
  group_name: string;
  label: string;
  emoji: string;
  style: 'primary' | 'success' | 'danger' | 'default';
}

const BASE_VARS: TemplateVariable[] = [
  { token: '{name}', label: 'Name' },
  { token: '{username}', label: 'Username' },
  { token: '{user_id}', label: 'User ID' }
];

export const DEFAULT_MESSAGE_TEMPLATES: MessageTemplateDef[] = [
  {
    key: 'welcome_verified',
    label: 'Welcome / Start Message',
    category: 'General',
    text: '✅ ভেরিফায়েড! স্বাগতম {name} 🎉\nনিচের মেনু থেকে বেছে নিন 👇',
    variables: BASE_VARS
  },
  {
    key: 'fsub_prompt',
    label: 'Force Sub Prompt',
    category: 'Force Sub',
    text: '📢 ঘোষণা: Premium Post Bot সবার জন্য সম্পূর্ণ ফ্রি। টাকা দিয়ে কিনবেন না বা বিক্রি করবেন না। ❤️\n\n👋 স্বাগতম {name}\n🚀 চালিয়ে যেতে সব চ্যানেলে জয়েন বা রিকোয়েস্ট দিন।',
    variables: BASE_VARS
  },
  {
    key: 'fsub_prompt_retry',
    label: 'Force Sub Retry Warning',
    category: 'Force Sub',
    text: '📢 ঘোষণা: Premium Post Bot সবার জন্য সম্পূর্ণ ফ্রি। টাকা দিয়ে কিনবেন না বা বিক্রি করবেন না। ❤️\n\n👋 স্বাগতম {name}\n⚠️ আগে সব চ্যানেলে জয়েন বা রিকোয়েস্ট দিন।',
    variables: BASE_VARS
  },
  {
    key: 'my_account',
    label: 'My Account Info',
    category: 'Account',
    text: '👤 আমার অ্যাকাউন্ট\n• নাম: {name} | ID: {user_id}\n• Channel: {channels} | Group: {groups}',
    variables: [
      ...BASE_VARS,
      { token: '{channels}', label: 'Channels' },
      { token: '{groups}', label: 'Groups' }
    ]
  },
  {
    key: 'my_channels_header',
    label: 'My Channels Header',
    category: 'Channels',
    text: '📢 আপনার চ্যানেল ও গ্রুপ: {total_targets} টি',
    variables: [...BASE_VARS, { token: '{total_targets}', label: 'Total Targets' }]
  },
  {
    key: 'my_channels_empty',
    label: 'My Channels Empty',
    category: 'Channels',
    text: 'কোনো চ্যানেল বা গ্রুপ যোগ করা নেই।',
    variables: BASE_VARS
  },
  {
    key: 'help_guide',
    label: 'Help & Guide',
    category: 'General',
    text: '📖 হেল্প ও গাইড (ফ্রি বট ❤️)\n• Forward Tag ছাড়া পোস্ট করতে @ChannelHelpBot ব্যবহার করুন।\n• ১. এখানে পোস্ট ও Premium Emoji তৈরি করুন।\n• ২. পোস্টটি @ChannelHelpBot-এ ফরোয়ার্ড করে Publish দিন।',
    variables: BASE_VARS
  },
  {
    key: 'create_post_no_target',
    label: 'No Channel/Group Added Warning',
    category: 'Post Maker',
    text: '⚠️ পরবর্তী ধাপে যেতে আগে আপনার Group অথবা Channel যোগ করুন। বটকে সেখানে Admin হিসেবে যুক্ত করে Add Group অথবা Add Channel ব্যবহার করুন।',
    variables: BASE_VARS
  },
  {
    key: 'create_post_prompt',
    label: 'Create Post Input Prompt',
    category: 'Post Maker',
    text: '📝 পোস্টের টেক্সট বা মিডিয়া পাঠান 👇\n✨ সাধারণ ইমোজিগুলো অটো Premium ইমোজিতে বদলে যাবে।\n⚠️ ক্যাপশন সর্বোচ্চ ১০২৪ অক্ষরের মধ্যে রাখুন।',
    variables: BASE_VARS
  },
  {
    key: 'media_saved_ask_caption',
    label: 'Media Saved Ask Caption',
    category: 'Post Maker',
    text: '🖼 মিডিয়া সেভ হয়েছে। এবার পোস্টের টেক্সট বা ক্যাপশন পাঠান:',
    variables: BASE_VARS
  },
  {
    key: 'post_processing',
    label: 'Post Processing Notice',
    category: 'Post Maker',
    text: '⏳ পোস্ট প্রসেস হচ্ছে...',
    variables: BASE_VARS
  },
  {
    key: 'post_manager',
    label: 'Post Manager Panel',
    category: 'Post Maker',
    text: '👑 পোস্ট ম্যানেজার\n👉 Preview: পোস্টের প্রিভিউ দেখুন\n👉 Refresh Emoji: ইমোজি বদলান\n👉 Add Button: Copy বা Link বাটন দিন\n👉 Post Now: চ্যানেল বা গ্রুপে পাঠান',
    variables: BASE_VARS
  },
  {
    key: 'add_btn_type_menu',
    label: 'Add Button Type Menu',
    category: 'Post Buttons',
    text: '🔘 কোন বাটন যোগ করবেন?\nনিচে Copy বা Link বাটন বেছে নিন 👇',
    variables: BASE_VARS
  },
  {
    key: 'ask_btn_name_copy',
    label: 'Ask Copy Button Name',
    category: 'Post Buttons',
    text: '📋 Copy Button\n\n👉 Please enter button name:',
    variables: BASE_VARS
  },
  {
    key: 'ask_btn_name_link',
    label: 'Ask Link Button Name',
    category: 'Post Buttons',
    text: '🔗 Link Button\n\n👉 Please enter button name:',
    variables: BASE_VARS
  },
  {
    key: 'ask_btn_copy_text',
    label: 'Ask Copy Button Text',
    category: 'Post Buttons',
    text: '📋 Copy বাটন: কপি করার টেক্সট পাঠান 👇',
    variables: BASE_VARS
  },
  {
    key: 'ask_btn_url',
    label: 'Ask Link Button URL',
    category: 'Post Buttons',
    text: '🔗 Link বাটন: লিংক পাঠান (https://...) 👇',
    variables: BASE_VARS
  },
  {
    key: 'choose_btn_color',
    label: 'Choose Button Color',
    category: 'Post Buttons',
    text: '🎨 বাটনের রঙ বেছে নিন 👇',
    variables: BASE_VARS
  },
  {
    key: 'post_now_menu',
    label: 'Post Now Options',
    category: 'Post Maker',
    text: '🚀 আপনি কীভাবে পোস্ট করতে চান?\n\n👉 Direct Post: সরাসরি আপনার Group অথবা Channel-এ পোস্ট পাঠান।\n👉 Post Channel Help Bot: Forward Tag ছাড়া পোস্ট করতে Channel Help Bot-এর ইনবক্স খুলুন।',
    variables: BASE_VARS
  },
  {
    key: 'post_sent_success',
    label: 'Direct Post Sent Success',
    category: 'Post Maker',
    text: '✅ {target_title}-এ পোস্ট পাঠানো হয়েছে!',
    variables: [...BASE_VARS, { token: '{target_title}', label: 'Target Title' }]
  },
  {
    key: 'post_deleted_success',
    label: 'Direct Post Deleted Notice',
    category: 'Post Maker',
    text: '🗑️ {target_title} থেকে পোস্ট ডিলিট করা হয়েছে।',
    variables: [...BASE_VARS, { token: '{target_title}', label: 'Target Title' }]
  },
  {
    key: 'target_added_success',
    label: 'Channel/Group Added',
    category: 'Channels',
    text: '✅ {target_type} যোগ হয়েছে: {target_title}',
    variables: [
      ...BASE_VARS,
      { token: '{target_type}', label: 'Target Type' },
      { token: '{target_title}', label: 'Target Title' }
    ]
  },
  {
    key: 'target_admin_error',
    label: 'Bot Not Admin Error',
    category: 'Channels',
    text: '❌ এই {target_type}-এ বটকে অ্যাডমিন ও পোস্ট পারমিশন দিন।',
    variables: [...BASE_VARS, { token: '{target_type}', label: 'Target Type' }]
  },
  {
    key: 'downloader_activated',
    label: 'Video Downloader Activated',
    category: 'Downloader',
    text: '🎬 Video Downloader চালু হয়েছে।\nপাবলিক ভিডিও লিংক পাঠান। পোস্ট বটে ফিরতে “✨ Create Post” চাপুন।',
    variables: BASE_VARS
  },
  {
    key: 'downloader_welcome',
    label: 'Downloader Welcome (/dlstart)',
    category: 'Downloader',
    text: 'Hi! Send me a video link and I’ll show you the available qualities. Want the audio? Tap MP3.',
    variables: BASE_VARS
  },
  {
    key: 'cancelled',
    label: 'Cancelled Message',
    category: 'General',
    text: '❌ বাতিল করা হয়েছে।',
    variables: BASE_VARS
  },
  {
    key: 'banned_notice',
    label: 'Banned User Notice',
    category: 'Moderation',
    text: '🚫 You are banned from using this bot.',
    variables: BASE_VARS
  }
];

export const DEFAULT_BUTTON_TEMPLATES: ButtonTemplateDef[] = [
  // Keyboard / Reply buttons
  { key: 'kb_my_account', kind: 'keyboard', group_name: 'Main Keyboard', label: 'My Account', emoji: '👤', style: 'primary' },
  { key: 'kb_add_channel', kind: 'keyboard', group_name: 'Main Keyboard', label: 'Add Channel', emoji: '➕', style: 'primary' },
  { key: 'kb_my_channel', kind: 'keyboard', group_name: 'Main Keyboard', label: 'My Channel', emoji: '📢', style: 'success' },
  { key: 'kb_add_group', kind: 'keyboard', group_name: 'Main Keyboard', label: 'Add Group', emoji: '👥', style: 'success' },
  { key: 'kb_video_downloader', kind: 'keyboard', group_name: 'Main Keyboard', label: 'Video Downloader', emoji: '🎬', style: 'success' },
  { key: 'kb_help_guide', kind: 'keyboard', group_name: 'Main Keyboard', label: 'Help & Guide', emoji: '📖', style: 'success' },
  { key: 'kb_poll_post', kind: 'keyboard', group_name: 'Main Keyboard', label: 'Poll Post', emoji: '📊', style: 'success' },
  { key: 'kb_create_post', kind: 'keyboard', group_name: 'Main Keyboard', label: 'Create Post', emoji: '✨', style: 'primary' },
  { key: 'kb_back_to_premium_bot', kind: 'keyboard', group_name: 'Video Downloader', label: 'Back to Post Bot', emoji: '', style: 'primary' },

  // Inline buttons
  { key: 'inl_fsub_join', kind: 'inline', group_name: 'Force Sub', label: 'Join Channel', emoji: '📢', style: 'primary' },
  { key: 'inl_fsub_verify', kind: 'inline', group_name: 'Force Sub', label: 'Verify', emoji: '✅', style: 'success' },
  { key: 'inl_pm_preview', kind: 'inline', group_name: 'Post Manager', label: 'Preview', emoji: '✔️', style: 'primary' },
  { key: 'inl_pm_refresh', kind: 'inline', group_name: 'Post Manager', label: 'Refresh Emoji', emoji: '🔄', style: 'primary' },
  { key: 'inl_pm_add_btn', kind: 'inline', group_name: 'Post Manager', label: 'Add Button', emoji: '➕', style: 'primary' },
  { key: 'inl_pm_post_now', kind: 'inline', group_name: 'Post Manager', label: 'Post Now', emoji: '🚀', style: 'success' },
  { key: 'inl_poll_your_polls', kind: 'inline', group_name: 'Poll Post', label: 'Your Polls', emoji: '📋', style: 'primary' },
  { key: 'inl_poll_create', kind: 'inline', group_name: 'Poll Post', label: 'Create Poll', emoji: '➕', style: 'success' },
  { key: 'inl_poll_style_bold', kind: 'inline', group_name: 'Poll Post', label: 'Bold', emoji: '', style: 'primary' },
  { key: 'inl_poll_style_italic', kind: 'inline', group_name: 'Poll Post', label: 'Italic', emoji: '', style: 'primary' },
  { key: 'inl_poll_style_mono', kind: 'inline', group_name: 'Poll Post', label: 'Mono', emoji: '', style: 'primary' },
  { key: 'inl_poll_style_normal', kind: 'inline', group_name: 'Poll Post', label: 'Normal', emoji: '🔄', style: 'default' },
  { key: 'inl_poll_continue', kind: 'inline', group_name: 'Poll Post', label: 'Continue', emoji: '➡️', style: 'success' },
  { key: 'inl_poll_add_btn', kind: 'inline', group_name: 'Poll Post', label: 'Create Button', emoji: '➕', style: 'primary' },
  { key: 'inl_poll_preview', kind: 'inline', group_name: 'Poll Post', label: 'Preview', emoji: '👁️', style: 'primary' },
  { key: 'inl_poll_post_now', kind: 'inline', group_name: 'Poll Post', label: 'Post Now', emoji: '🚀', style: 'success' },
  { key: 'inl_poll_text_style', kind: 'inline', group_name: 'Poll Post', label: 'Text Style', emoji: '🎨', style: 'primary' },
  { key: 'inl_poll_edit', kind: 'inline', group_name: 'Poll Post', label: 'Edit', emoji: '✏️', style: 'primary' },
  { key: 'inl_poll_edit_post', kind: 'inline', group_name: 'Poll Post', label: 'Edit Post', emoji: '✏️', style: 'default' },
  { key: 'inl_poll_edit_msg', kind: 'inline', group_name: 'Poll Post', label: 'Edit Message', emoji: '📝', style: 'primary' },
  { key: 'inl_poll_edit_btns', kind: 'inline', group_name: 'Poll Post', label: 'Edit Buttons', emoji: '🔘', style: 'primary' },
  { key: 'inl_poll_btn_like', kind: 'inline', group_name: 'Poll Post', label: 'Like Button', emoji: '👍', style: 'success' },
  { key: 'inl_poll_quick_like', kind: 'inline', group_name: 'Poll Post', label: 'Use "Like"', emoji: '👍', style: 'success' },
  { key: 'inl_poll_btn_vote', kind: 'inline', group_name: 'Poll Post', label: 'Vote Button', emoji: '🗳️', style: 'primary' },
  { key: 'inl_poll_btn_edit_text', kind: 'inline', group_name: 'Poll Post', label: 'Edit Text', emoji: '✏️', style: 'primary' },
  { key: 'inl_poll_btn_edit_color', kind: 'inline', group_name: 'Poll Post', label: 'Edit Color', emoji: '🎨', style: 'primary' },
  { key: 'inl_poll_btn_toggle_kind', kind: 'inline', group_name: 'Poll Post', label: 'Switch Like/Vote', emoji: '🔄', style: 'default' },
  { key: 'inl_poll_btn_delete', kind: 'inline', group_name: 'Poll Post', label: 'Delete Button', emoji: '🗑️', style: 'danger' },
  { key: 'inl_poll_save_changes', kind: 'inline', group_name: 'Poll Post', label: 'Save Changes', emoji: '💾', style: 'success' },
  { key: 'inl_poll_arrange', kind: 'inline', group_name: 'Poll Post', label: 'Arrange Buttons', emoji: '🎛️', style: 'primary' },
  { key: 'inl_poll_arrange_done', kind: 'inline', group_name: 'Poll Post', label: 'Done', emoji: '✅', style: 'success' },
  { key: 'inl_poll_rm_last', kind: 'inline', group_name: 'Poll Post', label: 'Remove Last', emoji: '🗑️', style: 'danger' },
  { key: 'inl_fb_add_btn', kind: 'inline', group_name: 'Feedback', label: 'Add Button', emoji: '➕', style: 'default' },
  { key: 'inl_fb_edit_btn', kind: 'inline', group_name: 'Feedback', label: 'Edit Button', emoji: '✏️', style: 'primary' },
  { key: 'inl_fb_edit_text', kind: 'inline', group_name: 'Feedback', label: 'Edit Text', emoji: '📝', style: 'default' },
  { key: 'inl_fb_rm_btn', kind: 'inline', group_name: 'Feedback', label: 'Remove Button', emoji: '🗑️', style: 'danger' },
  { key: 'inl_fb_test_me', kind: 'inline', group_name: 'Feedback', label: 'Test Me', emoji: '🧪', style: 'primary' },
  { key: 'inl_fb_send_all', kind: 'inline', group_name: 'Feedback', label: 'Send All', emoji: '🚀', style: 'success' },
  { key: 'inl_fb_cancel', kind: 'inline', group_name: 'Feedback', label: 'Cancel', emoji: '❌', style: 'danger' },
  { key: 'inl_poll_channel_btn', kind: 'inline', group_name: 'Poll Post', label: 'Channel Target', emoji: '', style: 'success' },
  { key: 'inl_poll_item', kind: 'inline', group_name: 'Poll Post', label: 'Poll List Item', emoji: '', style: 'primary' },
  { key: 'inl_poll_prev', kind: 'inline', group_name: 'Poll Post', label: 'Prev', emoji: '⬅️', style: 'default' },
  { key: 'inl_poll_next', kind: 'inline', group_name: 'Poll Post', label: 'Next', emoji: '➡️', style: 'default' },
  { key: 'inl_poll_refresh', kind: 'inline', group_name: 'Poll Post', label: 'Refresh', emoji: '🔄', style: 'primary' },
  { key: 'inl_poll_delete', kind: 'inline', group_name: 'Poll Post', label: 'Delete Poll', emoji: '🗑️', style: 'danger' },
  { key: 'inl_btn_copy', kind: 'inline', group_name: 'Button Builder', label: 'Copy Button', emoji: '📋', style: 'primary' },
  { key: 'inl_btn_link', kind: 'inline', group_name: 'Button Builder', label: 'Link Button', emoji: '🔗', style: 'success' },
  { key: 'inl_btn_arrange', kind: 'inline', group_name: 'Button Builder', label: 'Arrange Buttons', emoji: '🎛️', style: 'primary' },
  { key: 'inl_arr_up', kind: 'inline', group_name: 'Button Builder', label: '', emoji: '⬆️', style: 'primary' },
  { key: 'inl_arr_down', kind: 'inline', group_name: 'Button Builder', label: '', emoji: '⬇️', style: 'primary' },
  { key: 'inl_arr_left', kind: 'inline', group_name: 'Button Builder', label: '', emoji: '⬅️', style: 'primary' },
  { key: 'inl_arr_right', kind: 'inline', group_name: 'Button Builder', label: '', emoji: '➡️', style: 'primary' },
  { key: 'inl_btn_color_primary', kind: 'inline', group_name: 'Button Colors', label: 'Primary', emoji: '🔵', style: 'primary' },
  { key: 'inl_btn_color_success', kind: 'inline', group_name: 'Button Colors', label: 'Success', emoji: '🟢', style: 'success' },
  { key: 'inl_btn_color_danger', kind: 'inline', group_name: 'Button Colors', label: 'Danger', emoji: '🔴', style: 'danger' },
  { key: 'inl_btn_color_default', kind: 'inline', group_name: 'Button Colors', label: 'Default', emoji: '⚪', style: 'default' },
  { key: 'inl_btn_add_more', kind: 'inline', group_name: 'Button Builder', label: 'Add More Button', emoji: '➕', style: 'primary' },
  { key: 'inl_btn_done', kind: 'inline', group_name: 'Button Builder', label: 'Done', emoji: '✅', style: 'success' },
  { key: 'inl_btn_apply_done', kind: 'inline', group_name: 'Button Builder', label: 'Apply & Done', emoji: '✅', style: 'success' },
  { key: 'inl_post_direct', kind: 'inline', group_name: 'Post Now', label: 'Direct Post', emoji: '📤', style: 'success' },
  { key: 'inl_post_chelp', kind: 'inline', group_name: 'Post Now', label: 'Post Channel Help Bot', emoji: '🤖', style: 'primary' },
  { key: 'inl_post_delete', kind: 'inline', group_name: 'Post Now', label: 'Delete Post', emoji: '🗑️', style: 'danger' },
  { key: 'inl_back', kind: 'inline', group_name: 'Navigation', label: 'Back', emoji: '⬅️', style: 'primary' },
  { key: 'inl_cancel', kind: 'inline', group_name: 'Navigation', label: 'Cancel', emoji: '❌', style: 'danger' },
  { key: 'inl_dl_audio', kind: 'inline', group_name: 'Video Downloader', label: 'Audio (MP3)', emoji: '📥', style: 'success' },
  { key: 'inl_dl_cancel', kind: 'inline', group_name: 'Video Downloader', label: 'Cancel', emoji: '❌', style: 'danger' }
];

export function ensureTemplateTablesAndSeed(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_message_templates (
      template_key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      category TEXT NOT NULL,
      text TEXT NOT NULL,
      default_text TEXT NOT NULL,
      variables_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS bot_button_templates (
      button_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      group_name TEXT NOT NULL,
      label TEXT NOT NULL,
      emoji TEXT NOT NULL DEFAULT '',
      style TEXT NOT NULL DEFAULT 'primary',
      default_label TEXT NOT NULL,
      default_emoji TEXT NOT NULL DEFAULT '',
      default_style TEXT NOT NULL DEFAULT 'primary',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const insMsg = db.prepare(`
    INSERT OR IGNORE INTO bot_message_templates (
      template_key, label, category, text, default_text, variables_json
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const m of DEFAULT_MESSAGE_TEMPLATES) {
    insMsg.run(m.key, m.label, m.category, m.text, m.text, JSON.stringify(m.variables));
  }

  const insBtn = db.prepare(`
    INSERT OR IGNORE INTO bot_button_templates (
      button_key, kind, group_name, label, emoji, style, default_label, default_emoji, default_style
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const b of DEFAULT_BUTTON_TEMPLATES) {
    insBtn.run(b.key, b.kind, b.group_name, b.label, b.emoji, b.style, b.label, b.emoji, b.style);
  }

  // Replace only legacy defaults. Keep admin-edited captions and labels.
  const welcome = DEFAULT_MESSAGE_TEMPLATES.find(m => m.key === 'downloader_welcome')!.text;
  db.prepare(`
    UPDATE bot_message_templates SET text = CASE WHEN text = default_text THEN ? ELSE text END,
      default_text = ? WHERE template_key = 'downloader_welcome' AND default_text = ?
  `).run(welcome, welcome, 'Hello! Send me any video or audio link and I will download it for you.\n\nSupported: YouTube, Facebook, Instagram, TikTok, Twitter/X, Reddit, SoundCloud and many more sites.');
  db.prepare(`
    UPDATE bot_button_templates SET label = CASE WHEN label = default_label THEN ? ELSE label END,
      default_label = ? WHERE button_key = 'kb_back_to_premium_bot' AND default_label = 'Back to Premium Bot'
  `).run('Back to Post Bot', 'Back to Post Bot');

  db.prepare(`
    UPDATE bot_message_templates
    SET text = ?, default_text = ?, updated_at = datetime('now')
    WHERE template_key = 'post_sent_success' AND text = ?
  `).run(
    '✅ {target_title}-এ পোস্ট পাঠানো হয়েছে!',
    '✅ {target_title}-এ পোস্ট পাঠানো হয়েছে!',
    '✅ {target_title}-এ পোস্ট পাঠানো হয়েছে এবং ড্রাফট ও প্রিভিউ মুছে ফেলা হয়েছে।'
  );
}

ensureTemplateTablesAndSeed();
registerDbPostInitHook(ensureTemplateTablesAndSeed);

const messageTemplateCache = new Map<string, string>();
const buttonTemplateCache = new Map<string, { label: string; emoji: string; style: 'primary' | 'success' | 'danger' | 'default' }>();

export function invalidateTemplateCache(): void {
  messageTemplateCache.clear();
  buttonTemplateCache.clear();
}

export function getMessageTemplate(key: string): string {
  if (messageTemplateCache.has(key)) {
    return messageTemplateCache.get(key)!;
  }
  const row = db
    .prepare(`SELECT text FROM bot_message_templates WHERE template_key = ?`)
    .get(key) as { text: string } | undefined;
  const fallback = DEFAULT_MESSAGE_TEMPLATES.find((m) => m.key === key)?.text || '';
  const val = row ? String(row.text) : fallback;
  messageTemplateCache.set(key, val);
  return val;
}

export function formatMessageTemplate(
  key: string,
  vars: Record<string, string | number | null | undefined> = {}
): string {
  let text = getMessageTemplate(key);
  for (const [k, v] of Object.entries(vars)) {
    const token = k.startsWith('{') ? k : `{${k}}`;
    text = text.split(token).join(String(v ?? ''));
  }
  return text;
}

export function getButtonTemplate(key: string): {
  label: string;
  emoji: string;
  style: 'primary' | 'success' | 'danger' | 'default';
} {
  if (buttonTemplateCache.has(key)) {
    return buttonTemplateCache.get(key)!;
  }
  const row = db
    .prepare(`SELECT label, emoji, style FROM bot_button_templates WHERE button_key = ?`)
    .get(key) as { label: string; emoji: string; style: string } | undefined;
  const def = DEFAULT_BUTTON_TEMPLATES.find((b) => b.key === key);
  const rawStyle = String(row?.style || def?.style || 'primary').toLowerCase();
  const style =
    rawStyle === 'success' || rawStyle === 'danger' || rawStyle === 'default'
      ? rawStyle
      : 'primary';
  const result = {
    label: row ? String(row.label) : def?.label || key,
    emoji: row ? String(row.emoji || '') : def?.emoji || '',
    style: style as 'primary' | 'success' | 'danger' | 'default'
  };
  buttonTemplateCache.set(key, result);
  return result;
}

export function getButtonCombinedText(key: string, suffix = ''): string {
  const tpl = getButtonTemplate(key);
  const emoji = tpl.emoji.trim();
  const label = tpl.label.trim();
  const base = emoji ? (label ? (label.startsWith(emoji) ? label : `${emoji} ${label}`) : emoji) : label;
  return suffix ? `${base}${suffix}` : base;
}

export function listAllMessageTemplates() {
  const rows = db
    .prepare(
      `SELECT template_key, label, category, text, default_text, variables_json, updated_at
       FROM bot_message_templates
       ORDER BY rowid ASC`
    )
    .all() as any[];
  return rows.map((r) => ({
    key: String(r.template_key),
    label: String(r.label),
    category: String(r.category),
    text: String(r.text),
    defaultText: String(r.default_text),
    variables: JSON.parse(r.variables_json || '[]') as TemplateVariable[],
    updatedAt: String(r.updated_at || '')
  }));
}

export function listAllButtonTemplates() {
  const rows = db
    .prepare(
      `SELECT button_key, kind, group_name, label, emoji, style, default_label, default_emoji, default_style, updated_at
       FROM bot_button_templates
       ORDER BY rowid ASC`
    )
    .all() as any[];
  return rows.map((r) => ({
    key: String(r.button_key),
    kind: (r.kind === 'keyboard' ? 'keyboard' : 'inline') as 'inline' | 'keyboard',
    groupName: String(r.group_name),
    label: String(r.label),
    emoji: String(r.emoji || ''),
    style: (r.style || 'primary') as 'primary' | 'success' | 'danger' | 'default',
    defaultLabel: String(r.default_label),
    defaultEmoji: String(r.default_emoji || ''),
    defaultStyle: (r.default_style || 'primary') as 'primary' | 'success' | 'danger' | 'default',
    updatedAt: String(r.updated_at || '')
  }));
}
