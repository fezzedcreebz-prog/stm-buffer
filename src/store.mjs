/**
 * STM Buffer — atomic store (Iron Rule 04).
 *
 * `stm.json` is only a materialized view. Writes go to a unique sibling temp
 * file, are fsync'd, then renamed over the target. The previous valid view is
 * kept as `stm.last_good.json`. Reads try primary -> last_good -> full replay
 * from `events.jsonl`, and never write anything.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readEvents } from './log.mjs';
import { deriveState } from './state.mjs';

export class StoreError extends Error {
  constructor(message, code = 'STORE_ERROR', details = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    Object.assign(this, details);
  }
}

let tempCounter = 0;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin as a last resort */
    }
  }
}

function defaultBackupPath(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  if (base.toLowerCase().endsWith('.json')) {
    return path.join(dir, `${base.slice(0, -'.json'.length)}.last_good.json`);
  }
  return `${filePath}.last_good`;
}

function fsyncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is not supported on Windows; best effort only.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function renameWithRetry(from, to, attempts = 12) {
  const retryable = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'EAGAIN']);
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!error || !retryable.has(error.code)) throw error;
      if (attempt < attempts) sleepSync(Math.min(10 * attempt, 100));
    }
  }

  // Last-resort Windows fallback: the destination can be briefly locked by an
  // indexer or antivirus. Removing it is not atomic, but keeps the store usable
  // after the retry budget is exhausted.
  try {
    fs.rmSync(to, { force: true });
    fs.renameSync(from, to);
  } catch {
    throw lastError;
  }
}

/** Write raw text atomically (temp -> fsync -> rename), without a backup. */
function writeTextAtomic(targetPath, text) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  tempCounter += 1;
  const tempPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${Date.now()}.${tempCounter}.tmp`,
  );

  let fd;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeSync(fd, Buffer.from(text, 'utf8'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tempPath, resolved);
    fsyncDirectory(dir);
    return { path: resolved, bytes: Buffer.byteLength(text, 'utf8') };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function tryReadJson(filePath, validate) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: { code: error && error.code ? error.code : 'READ_ERROR', message: error.message },
    };
  }
  if (raw.trim() === '') {
    return { ok: false, error: { code: 'EMPTY_FILE', message: 'file is empty' } };
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: { code: 'INVALID_JSON', message: error.message } };
  }
  if (validate) {
    try {
      if (!validate(value)) {
        return { ok: false, error: { code: 'INVALID_SHAPE', message: 'view failed validation' } };
      }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'INVALID_SHAPE', message: error.message },
      };
    }
  } else if (!isPlainObject(value)) {
    return {
      ok: false,
      error: { code: 'INVALID_SHAPE', message: 'view must be a JSON object' },
    };
  }
  return { ok: true, value, raw };
}

/**
 * Atomically write a JSON view.
 *
 * Before replacing a *valid* current primary, it is copied to `backupPath`
 * (also atomically). An already-corrupt primary never overwrites the last
 * known-good backup.
 */
export function atomicWriteJson(filePath, data, options = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new StoreError('filePath must be a non-empty string', 'INVALID_PATH');
  }

  let text;
  try {
    const serialized = JSON.stringify(data, null, 2);
    if (serialized === undefined) {
      throw new StoreError('data is not JSON-serializable (undefined)', 'NOT_SERIALIZABLE');
    }
    text = `${serialized}\n`;
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError(`data is not JSON-serializable: ${error.message}`, 'NOT_SERIALIZABLE', {
      cause: error,
    });
  }

  const resolved = path.resolve(filePath);
  const backupPath = path.resolve(options.backupPath || defaultBackupPath(resolved));
  let backedUp = false;

  if (options.skipBackup !== true && backupPath !== resolved && fs.existsSync(resolved)) {
    const current = tryReadJson(resolved, options.validate);
    if (current.ok) {
      writeTextAtomic(backupPath, current.raw);
      backedUp = true;
    }
  }

  const written = writeTextAtomic(resolved, text);
  return { path: written.path, backupPath, bytes: written.bytes, backedUp };
}

/**
 * Read the view with automatic fallback.
 *
 * Returns `{ view, source, errors, replay? }` where source is one of
 * `primary`, `last_good`, `replayed`, `none`.
 */
export function readViewWithFallback(filePath, options = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new StoreError('filePath must be a non-empty string', 'INVALID_PATH');
  }

  const resolved = path.resolve(filePath);
  const backupPath = path.resolve(options.backupPath || defaultBackupPath(resolved));
  const errors = [];

  const primary = tryReadJson(resolved, options.validate);
  if (primary.ok) {
    return { view: primary.value, state: primary.value, source: 'primary', errors, backupPath };
  }
  errors.push({ source: 'primary', ...primary.error });

  const backup = tryReadJson(backupPath, options.validate);
  if (backup.ok) {
    return { view: backup.value, state: backup.value, source: 'last_good', errors, backupPath };
  }
  errors.push({ source: 'last_good', ...backup.error });

  if (options.logPath) {
    const logPath = path.resolve(options.logPath);
    if (fs.existsSync(logPath)) {
      try {
        const events = readEvents(logPath, { tolerateCorruptTail: true });
        const view = deriveState(
          events,
          typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
            ? options.nowMs
            : Date.now(),
          options.config || {},
        );
        return {
          view,
          state: view,
          source: 'replayed',
          errors,
          backupPath,
          replay: {
            eventCount: events.length,
            corruptLines: events.corruptLines || [],
          },
        };
      } catch (error) {
        errors.push({
          source: 'replay',
          code: error && error.code ? error.code : 'REPLAY_ERROR',
          message: error.message,
        });
      }
    } else {
      errors.push({ source: 'replay', code: 'ENOENT', message: `event log not found: ${logPath}` });
    }
  }

  return { view: null, state: null, source: 'none', errors, backupPath };
}

export { defaultBackupPath };
