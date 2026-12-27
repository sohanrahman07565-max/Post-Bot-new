// Load only Node built-ins until the first-run installer has finished.
import { setup } from './server/setup.mjs';

try {
  await setup();
} catch (error) {
  console.error('[!] ' + (error instanceof Error ? error.message : 'Setup failed'));
  process.exit(1);
}
if (!process.argv.includes('--setup-only')) {
  await import('dotenv/config');
  // Lightweight default. Set BOT_AUTOMATION=0 in .env to re-enable the model agent.
  process.env.BOT_AUTOMATION ??= '1';
  await import('./server/app.ts');
}
