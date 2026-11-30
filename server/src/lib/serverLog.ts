import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { env } from './env.js';

/// The server's own operational log: startup, every API/auth request, and
/// every error that used to go only to the console. Each entry is written
/// both to stdout (so `docker logs` still shows it) and, as JSON lines, to
/// a file on the same mounted volume as the other diagnostic logs — so it
/// survives the stack being recreated, which `docker logs` does not.
///
/// The file is size-rotated (server-log.jsonl → .1 → .2 ...) so a busy or
/// long-running instance can't fill the host's disk.

export type LogLevel = 'info' | 'warn' | 'error';

export interface JsonlLoggerOptions {
  filePath: string;
  maxBytes: number;
  keep: number;
  /// Mirror each line to stdout/stderr. Off in tests.
  console?: boolean;
}

export interface JsonlLogger {
  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void;
}

function rotate(filePath: string, keep: number): void {
  // Oldest falls off the end; every other file shifts up by one.
  fs.rmSync(`${filePath}.${keep}`, { force: true });
  for (let i = keep - 1; i >= 1; i--) {
    if (fs.existsSync(`${filePath}.${i}`)) fs.renameSync(`${filePath}.${i}`, `${filePath}.${i + 1}`);
  }
  fs.renameSync(filePath, `${filePath}.1`);
}

/// Turns an Error into something JSON.stringify keeps — by default its
/// message/stack are non-enumerable and would serialize as `{}`.
export function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const out: Record<string, unknown> = { name: err.name, message: err.message, stack: err.stack };
    // `code` on Node/Prisma request errors, `errorCode` on Prisma
    // initialization errors (e.g. P1001 on the very first connect).
    const { code, errorCode } = err as { code?: unknown; errorCode?: unknown };
    if (code !== undefined) out.code = code;
    if (errorCode !== undefined) out.errorCode = errorCode;
    return out;
  }
  return { message: String(err) };
}

export function createJsonlLogger(opts: JsonlLoggerOptions): JsonlLogger {
  let size: number | null = null;
  return {
    log(level, msg, fields) {
      const line = JSON.stringify({ timestamp: new Date().toISOString(), level, msg, ...fields }) + '\n';
      if (opts.console) (level === 'info' ? process.stdout : process.stderr).write(line);
      try {
        if (size === null) size = fs.existsSync(opts.filePath) ? fs.statSync(opts.filePath).size : 0;
        if (size > 0 && size + Buffer.byteLength(line) > opts.maxBytes) {
          rotate(opts.filePath, opts.keep);
          size = 0;
        }
        fs.appendFileSync(opts.filePath, line);
        size += Buffer.byteLength(line);
      } catch (err) {
        // Logging is a side effect, never allowed to break whatever it's
        // attached to. Re-stat next time in case the file was moved away.
        size = null;
        console.error('serverLog: failed to append', err);
      }
    },
  };
}

const DEFAULT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../server-log.jsonl');

const logger = createJsonlLogger({
  filePath: env.SERVER_LOG_PATH || DEFAULT_PATH,
  maxBytes: 10 * 1024 * 1024,
  keep: 5,
  console: true,
});

export const log = {
  info: (msg: string, fields?: Record<string, unknown>) => logger.log('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => logger.log('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => logger.log('error', msg, fields),
};
