import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Point Prisma at a port nothing listens on, reproducing production's
// "Can't reach database server" (P1001) that used to crash the process.
const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-')), 'server-log.jsonl');
process.env.DATABASE_URL = 'postgresql://user:pass@127.0.0.1:1/db?connect_timeout=2';
process.env.TOKEN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
process.env.SESSION_JWT_SECRET ??= 'test-secret';
process.env.PUBLIC_APP_URL ??= 'http://localhost:3000';
process.env.SERVER_LOG_PATH = logFile;

const { runQueue } = await import('./pendingActionQueue.js');
const { prisma } = await import('./prisma.js');

void test('a run with the database unreachable is logged once instead of crashing the process', async () => {
  let unhandled: unknown = null;
  const onUnhandled = (reason: unknown) => {
    unhandled = reason;
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    runQueue();
    // Wait for the failure to be logged.
    const deadline = Date.now() + 15_000;
    while (!(fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('run failed'))) {
      if (Date.now() > deadline) assert.fail('queue failure was never logged');
      await new Promise((r) => setTimeout(r, 100));
    }
    // A second failing run must not add another line (logged on change only).
    runQueue();
    await new Promise((r) => setTimeout(r, 3_000));
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const failures = lines.filter((l) => l.msg.includes('run failed'));
    assert.equal(failures.length, 1);
    assert.match(failures[0].error.message, /Can't reach database server/);
    assert.equal(unhandled, null);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await prisma.$disconnect();
  }
});
