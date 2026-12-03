Combined Telegram bot
=====================
One Telegraf process and one BOT_TOKEN polling connection.

- Persistent keyboard includes 🎬 Video Downloader.
- Tap it: video-link messages are routed to downloader only.
- Tap ✨ Create Post: downloader mode turns off and Post Maker resumes.
- ADMIN_IDS is optional; public usage is not restricted by this integration.
- Keep your existing .env and data/postmaker.db when deploying.
- Requires Node.js 22+, yt-dlp and FFmpeg on the VPS.

Install dependencies with: npm install
Start with: npm start

Do not copy .env.example over your existing .env.
Do not overwrite data/postmaker.db.
