import type { db } from './db.ts';

export type BroadcastReport = {
  totalTargeted: number;
  deliveredCount: number;
  failedCount: number;
  unknownCount: number;
  failureSummaryByReason: Record<string, number>;
};

export type BroadcastJob = { completion: Promise<BroadcastReport> | null };

// The original Telegram message stays the same across provider retries and
// Telegram redelivery. A new admin message intentionally starts a new campaign.
export function startBroadcast(
  database: Pick<typeof db, 'exec' | 'prepare'>,
  key: string,
  recipients: number[],
  send: (id: number) => Promise<unknown>,
  reason: (err: any) => string,
  progress: (done: number, total: number) => void,
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
): BroadcastJob {
  const ids = [...new Set(recipients.filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) throw new Error('No valid recipients');
  database.exec(`CREATE TABLE IF NOT EXISTS ai_broadcast_jobs (
    request_id TEXT PRIMARY KEY, started_at TEXT DEFAULT CURRENT_TIMESTAMP,
    finished_at TEXT, report TEXT
  )`);
  const claim = database.prepare(
    'INSERT INTO ai_broadcast_jobs(request_id) VALUES (?) ON CONFLICT(request_id) DO NOTHING'
  ).run(key);
  if (!claim.changes) return { completion: null };

  const run = async () => {
    const report: BroadcastReport = {
      totalTargeted: ids.length, deliveredCount: 0, failedCount: 0, unknownCount: 0,
      failureSummaryByReason: Object.create(null)
    };
    for (const [index, id] of ids.entries()) {
      if (index) await sleep(50);
      for (let attempt = 0; ; attempt++) {
        try {
          await send(id);
          report.deliveredCount++;
          break;
        } catch (err: any) {
          const code = Number(err?.response?.error_code);
          // Only retry an explicit Telegram rejection. A lost response may
          // already have delivered the message.
          if (code === 429 && attempt < 3) {
            const seconds = Math.max(1, Number(err.response.parameters?.retry_after) || 1);
            await sleep(seconds * 1000);
            continue;
          }
          if (code >= 400 && code < 500) report.failedCount++;
          else report.unknownCount++;
          const label = reason(err);
          const counts = report.failureSummaryByReason;
          counts[label] = (counts[label] || 0) + 1;
          break;
        }
      }
      if ((index + 1) % 20 === 0) progress(index + 1, ids.length);
    }
    try {
      database.prepare('UPDATE ai_broadcast_jobs SET finished_at=CURRENT_TIMESTAMP, report=? WHERE request_id=?')
        .run(JSON.stringify(report), key);
    } catch {
      console.error('Could not persist completed broadcast report');
    }
    return report;
  };
  return { completion: run() };
}
