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
  // Prefer providers on each turn. BOT_AUTOMATION=1 explicitly forces offline automation.
  process.env.BOT_AUTOMATION ??= 'auto';
  await import('./server/app.ts');
}
