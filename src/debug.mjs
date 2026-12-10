/**
 * STM Buffer — lightweight, opt-in debug logger (zero dependencies).
 *
 * Pure environment-variable control (never mutates config.json):
 *   - STM_DEBUG       : unset / "0" / "false" -> zero-overhead no-op
 *                       "1" / "true" / "yes" / "on" -> enabled
 *   - STM_DEBUG_LEVEL : "debug" | "info" | "warn" | "error"
 *   - STM_DEBUG_FILE  : unset -> stderr; set -> append JSONL to file
 *
 * Safety guarantees:
 *   - every write is wrapped in try/catch and silently swallows IO errors
 *     so logging can NEVER disrupt the chat path;
 *   - `data` payloads are bounded to MAX_DEBUG_DATA_BYTES (8 KiB UTF-8);
 *   - sensitive keys / bearer tokens / API keys are redacted;
 *   - circular objects, BigInts, throwing getters and deep trees never throw.
 */

import fs from 'node:fs';
import path from 'node:path';

export const MAX_DEBUG_DATA_BYTES = 8 * 1024;

export const DEBUG_LEVELS = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

const TRUTHY_ENV_RE = /^(?:1|true|yes|on)$/i;
const SENSITIVE_KEY_RE =
  /(?:^|[^a-z])(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|bearer[-_]?token|session[-_]?token|id[-_]?token|secret|password|passwd|cookie|private[-_]?key)(?:$|[^a-z])|^token$|ApiKey$|AuthToken$|AccessToken$|Secret$/i;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const API_KEY_TOKEN_RE = /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g;
const DANGEROUS_LOG_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toJSON',
  'then',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);
const MAX_DEBUG_MODULE_CHARS = 128;
const MAX_DEBUG_MESSAGE_CHARS = 1024;
const MAX_CLONE_DEPTH = 10;
const MAX_ARRAY_ITEMS = 200;
const MAX_OBJECT_KEYS = 200;

export function isDebugEnabled(explicitEnabled) {
  if (explicitEnabled === true) return true;
  if (explicitEnabled === false) return false;
  const raw = process.env.STM_DEBUG;
  if (typeof raw !== 'string') return false;
  return TRUTHY_ENV_RE.test(raw.trim());
}

function normalizeLevel(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return Object.hasOwn(DEBUG_LEVELS, key) ? key : null;
}

function resolveEffectiveLevel(explicitLevel, explicitEnabled) {
  const fromEnv = normalizeLevel(process.env.STM_DEBUG_LEVEL);
  if (fromEnv) return fromEnv;
  const fromOpt = normalizeLevel(explicitLevel);
  if (fromOpt) return fromOpt;
  // When activated via STM_DEBUG=1 without an explicit level, show debug hooks
  // immediately; programmatic createLogger({ enabled: true }) defaults to info.
  return explicitEnabled === true ? 'info' : 'debug';
}

function resolveOutputPath(explicitOutputPath) {
  if (typeof explicitOutputPath === 'string' && explicitOutputPath.trim().length > 0) {
    return explicitOutputPath.trim();
  }
  const envPath = process.env.STM_DEBUG_FILE;
  if (typeof envPath === 'string' && envPath.trim().length > 0) {
    return envPath.trim();
  }
  return '';
}

function redactString(text) {
  let value = text;
  if (BEARER_TOKEN_RE.test(value)) {
    BEARER_TOKEN_RE.lastIndex = 0;
    value = value.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]');
  }
  if (API_KEY_TOKEN_RE.test(value)) {
    API_KEY_TOKEN_RE.lastIndex = 0;
    value = value.replace(API_KEY_TOKEN_RE, '[REDACTED]');
  }
  return value;
}

function sanitizeForLog(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') return redactString(value);
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (t === 'boolean') return value;
  if (t === 'bigint') return `${value}n`;
  if (t === 'symbol') return String(value);
  if (t === 'function') return '[Function]';

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (value instanceof RegExp) return String(value);
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
    return `[Binary ${value.byteLength} bytes]`;
  }
  if (value instanceof Error) {
    const errOut = {
      name: redactString(String(value.name || 'Error')),
      message: redactString(String(value.message || '')),
    };
    if (value.code !== undefined) errOut.code = String(value.code);
    return errOut;
  }

  if (depth >= MAX_CLONE_DEPTH) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const limit = Math.min(value.length, MAX_ARRAY_ITEMS);
      const arr = [];
      for (let i = 0; i < limit; i += 1) {
        let item;
        try {
          item = value[i];
        } catch {
          arr.push('[Unreadable]');
          continue;
        }
        arr.push(sanitizeForLog(item, depth + 1, seen));
      }
      if (value.length > limit) {
        arr.push(`[+${value.length - limit} more items]`);
      }
      return arr;
    }

    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return '[UnreadableObject]';
    }
    const limit = Math.min(keys.length, MAX_OBJECT_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (DANGEROUS_LOG_KEYS.has(key)) continue;
      if (SENSITIVE_KEY_RE.test(key)) {
        Object.defineProperty(out, key, {
          value: '[REDACTED]',
          enumerable: true,
          writable: true,
          configurable: true,
        });
        continue;
      }
      let prop;
      try {
        prop = value[key];
      } catch {
        Object.defineProperty(out, key, {
          value: '[Unreadable]',
          enumerable: true,
          writable: true,
          configurable: true,
        });
        continue;
      }
      if (prop !== undefined) {
        Object.defineProperty(out, key, {
          value: sanitizeForLog(prop, depth + 1, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    if (keys.length > limit) {
      out._omittedKeys = keys.length - limit;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function clipUtf8Safe(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  // Binary search on UTF-16 code units, then back off if ending on a lone high surrogate.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let end = mid;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    const bytes = Buffer.byteLength(text.slice(0, end), 'utf8');
    if (bytes <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function boundDataPayload(data, maxBytes = MAX_DEBUG_DATA_BYTES) {
  if (data === undefined) return undefined;
  const sanitized = sanitizeForLog(data);
  const serialized = JSON.stringify(sanitized);
  if (serialized === undefined) return undefined;
  const originalBytes = Buffer.byteLength(serialized, 'utf8');
  if (originalBytes <= maxBytes) return sanitized;

  const shell = { _truncated: true, originalBytes, preview: '' };
  const shellBytes = Buffer.byteLength(JSON.stringify(shell), 'utf8');
  const budget = Math.max(0, maxBytes - shellBytes);
  // JSON escaping of preview may grow slightly (quotes/backslashes), so trim
  // conservatively until the final JSON.stringify fits strictly within maxBytes.
  let previewBudget = budget;
  let preview = clipUtf8Safe(serialized, previewBudget);
  let wrapped = { _truncated: true, originalBytes, preview };
  while (Buffer.byteLength(JSON.stringify(wrapped), 'utf8') > maxBytes && preview.length > 0) {
    previewBudget = Math.floor(previewBudget * 0.8);
    preview = clipUtf8Safe(serialized, previewBudget);
    wrapped = { _truncated: true, originalBytes, preview };
  }
  return wrapped;
}

function writeLine(outputPath, line) {
  if (outputPath) {
    const resolved = path.resolve(outputPath);
    const dir = path.dirname(resolved);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(resolved, line, 'utf8');
    return;
  }
  process.stderr.write(line);
}

function clipCharsSafe(text, maxChars) {
  if (text.length <= maxChars) return text;
  let end = Math.max(0, maxChars - 1);
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end)}\u2026`;
}

/**
 * Create a module-scoped debug logger.
 *
 * `data` may be a plain value OR a zero-arg function `() => ({ ... })` so hot
 * paths avoid allocating payload objects when STM_DEBUG is off.
 */
export function createLogger({
  level,
  outputPath,
  module: moduleName = 'stm',
  enabled,
  maxDataBytes = MAX_DEBUG_DATA_BYTES,
} = {}) {
  const safeModule =
    typeof moduleName === 'string' && moduleName.trim()
      ? clipCharsSafe(redactString(moduleName.trim()), MAX_DEBUG_MODULE_CHARS)
      : 'stm';
  const safeMaxBytes =
    Number.isInteger(maxDataBytes) && maxDataBytes >= 128 ? maxDataBytes : MAX_DEBUG_DATA_BYTES;

  function emit(entryLevel, message, data) {
    if (!isDebugEnabled(enabled)) return;
    const minLevel = resolveEffectiveLevel(level, enabled);
    if (DEBUG_LEVELS[entryLevel] < DEBUG_LEVELS[minLevel]) return;

    try {
      const resolvedData = typeof data === 'function' ? data() : data;
      const safeMessage = clipCharsSafe(redactString(String(message ?? '')), MAX_DEBUG_MESSAGE_CHARS);
      const record = {
        ts: new Date().toISOString(),
        level: entryLevel,
        module: safeModule,
        message: safeMessage,
      };
      const bounded = boundDataPayload(resolvedData, safeMaxBytes);
      if (bounded !== undefined) record.data = bounded;

      const json = JSON.stringify(record)
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
      const target = resolveOutputPath(outputPath);
      writeLine(target, `${json}\n`);
    } catch {
      /* logging must never throw or disturb the chat path */
    }
  }

  return Object.freeze({
    debug(message, data) {
      emit('debug', message, data);
    },
    info(message, data) {
      emit('info', message, data);
    },
    warn(message, data) {
      emit('warn', message, data);
    },
    error(message, data) {
      emit('error', message, data);
    },
  });
}
