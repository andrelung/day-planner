import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// serverLog.ts reads lib/env.ts, which validates process.env at import time.
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/db';
process.env.TOKEN_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
process.env.SESSION_JWT_SECRET ??= 'test-secret';
process.env.PUBLIC_APP_URL ??= 'http://localhost:3000';
process.env.SERVER_LOG_PATH ??= path.join(os.tmpdir(), 'serverlog-module-default.jsonl');

const { createJsonlLogger, serializeError } = await import('./serverLog.js');

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'serverlog-')), 'server-log.jsonl');
}

void test('writes one parseable JSON line per entry', () => {
  const file = tmpFile();
  const logger = createJsonlLogger({ filePath: file, maxBytes: 1_000_000, keep: 3 });
  logger.log('info', 'request', { status: 200 });
  logger.log('error', 'boom');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].msg, 'request');
  assert.equal(lines[0].status, 200);
  assert.equal(lines[1].level, 'error');
  assert.ok(!Number.isNaN(Date.parse(lines[0].timestamp)));
});

void test('rotates when the size limit would be exceeded and keeps at most `keep` old files', () => {
  const file = tmpFile();
  const logger = createJsonlLogger({ filePath: file, maxBytes: 300, keep: 2 });
  for (let i = 0; i < 40; i++) logger.log('info', `entry ${i}`, { pad: 'x'.repeat(50) });
  assert.ok(fs.statSync(file).size <= 300);
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.existsSync(`${file}.2`));
  assert.ok(!fs.existsSync(`${file}.3`));
  // The newest entry is in the live file.
  assert.match(fs.readFileSync(file, 'utf8'), /entry 39/);
});

void test('serializeError keeps message, stack and code', () => {
  const err = Object.assign(new Error('Cannot reach db'), { code: 'P1001' });
  const out = serializeError(err);
  assert.equal(out.message, 'Cannot reach db');
  assert.equal(out.code, 'P1001');
  assert.equal(typeof out.stack, 'string');
  assert.deepEqual(serializeError('plain'), { message: 'plain' });
});
