/**
 * STM Buffer — CAPTURE layer (Iron Rule 02).
 *
 * `events.jsonl` is the single source of truth and is append-only. Reads never
 * write. A torn/corrupt trailing line never crashes the reader silently: it is
 * reported in `corruptLines`, or thrown as a coded error in strict mode.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './debug.mjs';
import { validateEvent } from './schema.mjs';

const log = createLogger({ module: 'log' });

export class LogError extends Error {
  constructor(message, code = 'LOG_ERROR', details = {}) {
    super(message);
    this.name = 'LogError';
    this.code = code;
    Object.assign(this, details);
  }
}

function capRaw(raw, max = 500) {
  if (typeof raw !== 'string') return '';
  return raw.length <= max ? raw : `${raw.slice(0, max)}…`;
}

/**
 * Strictly validate then append exactly one JSON line (with trailing newline)
 * to the event log. Creates the parent directory when needed. The write is a
 * single `writeSync` on an append-mode descriptor, so a concurrent reader never
 * sees a half-written line from this process.
 */
export function appendEvent(logPath, event) {
  if (typeof logPath !== 'string' || logPath.length === 0) {
    throw new LogError('logPath must be a non-empty string', 'INVALID_LOG_PATH');
  }
  validateEvent(event);

  let line;
  try {
    line = `${JSON.stringify(event)}\n`;
  } catch (error) {
    throw new LogError(`event is not JSON-serializable: ${error.message}`, 'EVENT_NOT_SERIALIZABLE', {
      cause: error,
    });
  }

  const dir = path.dirname(path.resolve(logPath));
  fs.mkdirSync(dir, { recursive: true });

  const fd = fs.openSync(logPath, 'a');
  try {
    const buffer = Buffer.from(line, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  const bytes = Buffer.byteLength(line, 'utf8');
  log.debug('appendEvent', () => ({ type: event.type, bytes }));
  return { path: path.resolve(logPath), bytes };
}

/**
 * Read `events.jsonl` line by line.
 *
 * - missing file -> []
 * - blank lines are ignored
 * - a malformed / invalid line is recorded in the returned array's
 *   `corruptLines` property and skipped by default
 * - `tolerateCorruptTail: false` (or `strict: true`) throws LogError with
 *   code `CORRUPT_LOG` and the same `corruptLines` detail
 *
 * Each corrupt entry: { line, raw, code, message }
 */
export function readEvents(logPath, options = {}) {
  const { tolerateCorruptTail = true, strict = false, validate = true } = options;
  if (typeof logPath !== 'string' || logPath.length === 0) {
    throw new LogError('logPath must be a non-empty string', 'INVALID_LOG_PATH');
  }

  let text;
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      const empty = [];
      empty.corruptLines = [];
      return empty;
    }
    throw new LogError(`cannot read event log: ${error.message}`, 'LOG_IO_ERROR', {
      path: logPath,
      cause: error,
    });
  }

  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const lines = text.split(/\r?\n/);
  const events = [];
  const corruptLines = [];

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (raw.trim() === '') continue;

    let parsed;
    try {
      parsed = JSON.parse(raw);
      if (validate) validateEvent(parsed);
    } catch (error) {
      corruptLines.push({
        line: index + 1,
        raw: capRaw(raw),
        code: error && error.code ? error.code : 'INVALID_JSON',
        message: error && error.message ? error.message : String(error),
      });
      continue;
    }
    events.push(parsed);
  }

  events.corruptLines = corruptLines;

  if (corruptLines.length > 0 && (strict || !tolerateCorruptTail)) {
    throw new LogError(
      `event log contains ${corruptLines.length} corrupt line(s); first at line ${corruptLines[0].line}`,
      'CORRUPT_LOG',
      { corruptLines, path: logPath },
    );
  }

  return events;
}
