# Dedicated InstaBox worker

The main Telegram bot, SQLite and web panel stay on the Linux VPS. Use a separate, authorized Linux machine with Docker, Python 3, a writable /data disk and rsync (the installer attempts installation on Debian). The worker machine account must have Docker access. The AI machine and Business Chat configuration stay separate.

## Enable from the main VPS

Use the same Linux account and project directory as PM2. Run only after creating the worker. Stop any independent copies of user bots before migrating. Leave the main bot online until setup finishes.

```bash
cd /root/Post-Bot-new
git pull --ff-only
bash worker.sh setup
```

The script checks for the official InstaBox CLI, invoking its interactive installer if missing. Enter the worker ID and its dedicated API key at the prompts. Use the narrowest workspace permissions available. Never paste credentials in chat. Setup builds the sandbox image, saves pairing outside git in ~/.config/dark-post-bot/worker.json, creates a recovery key and verifies a first encrypted backup before enabling USER_BOT_BACKEND=instabox and WORKER_BACKUPS=1 in .env.

**Save a secure offline copy of ~/.config/dark-post-bot/recovery.key immediately.** Losing this file makes the backups unusable. Keep the key away from the worker. Keep a separate copy of the worker ID, access details and external secrets.

```bash
pm2 restart DARK-PREMIUM-BOT --update-env
bash worker.sh save
```

Use the actual PM2 process name if different. Check /runner from a private owner chat, or say “ইউজার বটগুলো চালু করো” in AI mode. Owners come from ADMIN_IDS or ADMIN_ID. The request checks the machine, starts or resumes it if necessary and reconciles verified launches. Retry after any cooldown displayed. A main bot restart checks an already running worker. Sleeping machines wait for a request. No continuous uptime guarantee.

## Operations and limitations

* Project shell commands and managed processes run in separate limited Docker containers on the worker. The project editor, ZIP preparation, directory navigation and terminal history remain on the VPS. This is a command console, not a host SSH shell. A process ID in the panel identifies the VPS transport. Check logs and Telegram replies for application health.
* Regular files sync to a directory keyed by the relative working folder under /data/dark-runner/projects. Run installs and launches from the same project directory. Newer files win. Shell changes sync back on completion. Deletions, symlinks, .git, node_modules, .python, .venv and __pycache__ do not sync. Avoid simultaneous edits and stop a bot before changing its runtime data. Managed runtime writes stay on the worker. Fresh launches install missing Node dependencies and requirements.txt in the container. Custom environments may need manual setup.
* Detached containers can survive SSH disconnects. Stop managed bots before disabling the backend or moving to another machine, otherwise polling may overlap. A saved launch is retained across a lost connection. Stop removes it. The default sandbox capacity is four concurrent sessions per main process. Keep a trusted single supervisor. Use only trusted projects, separate credentials and monitor disk usage. This setup does not enforce a per-user disk quota.
* Every 30 minutes the main bot checks whether a backup is due (six hours since the last successful upload). Scheduled backups defer while the machine sleeps. Manual save can wake it. Only the newest 14 verified backup names are retained. Monitor PM2 backup logs. Maintain an additional independent offline backup.
* The archive includes the live SQLite snapshot, AP and AI inbox JSON files if present, .ai_master.key if present, .env if present and any active AI_KEY_SECRET. It does not include user projects, the worker credentials, separate Gemini or InstaBox pairing files, or other externally configured secrets. Keep those separately. The worker stores encrypted archives under /data/dark-runner/backups outside all project mounts.

## Recover on a fresh VPS

Install the same repository and dependencies with Node 24 and Python 3. Do not start a second Telegram poller. Use the original worker and transfer the offline recovery.key securely to ~/.config/dark-post-bot/recovery.key with mode 600. Use pair instead of setup to avoid creating a new key or uploading an empty database.

```bash
npm install
bash worker.sh pair
bash worker.sh list
bash worker.sh restore BACKUP_FILENAME /root/post-restore
```

Replace BACKUP_FILENAME with a listed name. The destination must not exist. Only an authenticated archive with a valid SQLite integrity check is promoted. Review the restored .env privately. Restore .env to the project root and postmaker.db, .ai_master.key and JSON files to data/ or the configured paths. Set AI_KEY_SECRET from the recovered file if used. Make sure USER_BOT_BACKEND=instabox and WORKER_BACKUPS=1 are set before starting PM2, especially with the first pre-activation backup. Re-pair the AI provider if needed. Stop the previous VPS before starting the new one. Use /runner to reconnect to saved projects on the original worker. Missing empty project directories can be repopulated from the worker for saved launches. Keep the staging folder private.
