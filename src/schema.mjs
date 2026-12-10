/**
 * STM Buffer — schema & strict validation (Design v0.4)
 *
 * Iron Rule 03: `schema_version: 1` lives INSIDE the `distill` event's `state`
 * object only. It must never be repeated on the event envelope.
 *
 * This module is pure (no IO).
 */

export const SCHEMA_VERSION = 1;

export const EVENT_TYPES = Object.freeze([
  'turn',
  'session_start',
  'session_end',
  'distill',
  'pin_add',
  'pin_remove',
  'promote',
  'settled',
]);

export const EVENT_TYPE_SET = new Set(EVENT_TYPES);

export const TURN_ROLES = Object.freeze(['user', 'assistant', 'system']);

const MAX_DATE_MS = 8.64e15;

/**
 * Structural limits that protect the rendered `header.md`. Free-text snapshot
 * fields are bounded at render time as whole fields; these limits cover the
 * array and the inline (single-line) fields that must never break the block.
 */
export const STM_LIMITS = Object.freeze({
  threads: 20,
  thread_id: 80,
  thread_topic: 160,
  thread_status: 40,
  tone_label: 60,
  pin_id: 80,
});

/**
 * `maxLength` declared by DISTILL_JSON_SCHEMA for free-text fields. Exposed so
 * `distill.mjs` can enforce them when `distill.enforceFieldLimits` is on,
 * without maintaining a second copy of the numbers.
 */
export const TEXT_FIELD_LIMITS = Object.freeze({
  her_mood: 180,
  my_state: 180,
  tension: 300,
  body_context: 400,
  last_exchange: 500,
  pending_intent: 400,
});

const ANSI_ESCAPE_RE =
  /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const BIDI_OVERRIDE_RE = /[\u061C\u202A-\u202E\u2066-\u2069]/g;
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * Make a value safe to place inside one Markdown line of the memory header.
 *
 * - strips NUL / C0 / DEL control characters and ANSI escape sequences;
 * - strips bidi overrides (U+202A..U+202E, U+2066..U+2069) and zero-width
 *   characters so a line cannot visually rewrite itself;
 * - folds every line break and run of whitespace into a single space, so the
 *   value can never open a new Markdown block;
 * - neutralises fenced-code backticks, HTML comment boundaries (`<!--`/`-->`)
 *   and leading heading markers;
 * - optionally truncates to `maxLength` characters (with an ellipsis).
 */
export function sanitizeInline(text, { maxLength } = {}) {
  if (text === undefined || text === null) return '';
  let value = String(text);
  value = value.replace(ANSI_ESCAPE_RE, '');
  value = value.replace(CONTROL_CHARS_RE, '');
  value = value.replace(BIDI_OVERRIDE_RE, '');
  value = value.replace(ZERO_WIDTH_RE, '');
  value = value.replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' ');
  value = value.replace(/\s+/g, ' ').trim();
  // Neutralise block-boundary tokens even when they appear mid-line: an
  // unclosed HTML comment or a fence can still swallow the rest of the header.
  value = value.replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  value = value.replace(/`/g, '\u02CB');
  // A leading ATX heading marker must not survive as a heading.
  value = value.replace(/^(\s*)(#{1,6})(?=\s)/, (match, lead, hashes) => `${lead}\\${hashes}`);
  if (Number.isInteger(maxLength) && maxLength > 0 && value.length > maxLength) {
    value = `${value.slice(0, Math.max(0, maxLength - 1))}\u2026`;
  }
  return value;
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

export class SchemaError extends Error {
  constructor(message, code = 'SCHEMA_INVALID', details = {}) {
    super(message);
    this.name = 'SchemaError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(message, code, details) {
  throw new SchemaError(message, code, details);
}

function daysInMonth(year, month) {
  // month is 1-based
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Accepts either an integer epoch-milliseconds number or a strict ISO-8601
 * string with an explicit zone (Z or ±HH:MM). Returns epoch milliseconds.
 * Throws SchemaError('INVALID_TIMESTAMP') for anything else.
 */
export function parseTimestamp(value, label = 'timestamp') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      fail(`${label} must be an integer epoch-milliseconds number`, 'INVALID_TIMESTAMP', { value });
    }
    if (value < 0 || value > MAX_DATE_MS) {
      fail(`${label} is outside the representable date range`, 'INVALID_TIMESTAMP', { value });
    }
    return value;
  }

  if (typeof value === 'string') {
    const m = ISO_RE.exec(value);
    if (!m) {
      fail(`${label} must be an ISO-8601 timestamp with a timezone`, 'INVALID_TIMESTAMP', { value });
    }
    const [, ys, mos, ds, hs, mis, ss, frac, zone] = m;
    const year = Number(ys);
    const month = Number(mos);
    const day = Number(ds);
    const hour = Number(hs);
    const minute = Number(mis);
    const second = Number(ss);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      fail(`${label} is not a real calendar date`, 'INVALID_TIMESTAMP', { value });
    }
    if (hour > 23 || minute > 59 || second > 59) {
      fail(`${label} has an out-of-range clock time`, 'INVALID_TIMESTAMP', { value });
    }
    if (zone !== 'Z') {
      const zh = Number(zone.slice(1, 3));
      const zm = Number(zone.slice(4, 6));
      if (zh > 14 || zm > 59) {
        fail(`${label} has an out-of-range timezone offset`, 'INVALID_TIMESTAMP', { value });
      }
    }
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_DATE_MS) {
      fail(`${label} cannot be parsed`, 'INVALID_TIMESTAMP', { value });
    }
    return ms;
  }

  fail(`${label} must be an ISO-8601 string or integer epoch milliseconds`, 'INVALID_TIMESTAMP', {
    valueType: typeof value,
  });
}

export function toIso(ms) {
  return new Date(parseTimestamp(ms)).toISOString();
}

export function eventTimeMs(event) {
  if (!isPlainObject(event)) {
    fail('event must be a plain object', 'INVALID_EVENT');
  }
  return parseTimestamp(event.ts, 'event.ts');
}

function requireNonEmptyString(obj, key, path) {
  const value = obj[key];
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${path}.${key} must be a non-empty string`, 'SCHEMA_INVALID', { path: `${path}.${key}` });
  }
  return value;
}

function requireString(obj, key, path, { allowEmpty = true } = {}) {
  const value = obj[key];
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    fail(
      `${path}.${key} must be ${allowEmpty ? 'a string' : 'a non-empty string'}`,
      'SCHEMA_INVALID',
      { path: `${path}.${key}` },
    );
  }
  return value;
}

function requireFiniteNumber(obj, key, path, { min, max, integer = false } = {}) {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${path}.${key} must be a finite number`, 'SCHEMA_INVALID', { path: `${path}.${key}` });
  }
  if (integer && !Number.isInteger(value)) {
    fail(`${path}.${key} must be an integer`, 'SCHEMA_INVALID', { path: `${path}.${key}` });
  }
  if (min !== undefined && value < min) {
    fail(`${path}.${key} must be >= ${min}`, 'SCHEMA_INVALID', { path: `${path}.${key}` });
  }
  if (max !== undefined && value > max) {
    fail(`${path}.${key} must be <= ${max}`, 'SCHEMA_INVALID', { path: `${path}.${key}` });
  }
  return value;
}

function rejectUnknownKeys(obj, allowed, path, code = 'SCHEMA_UNKNOWN_FIELD') {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(`${path} has an unknown field "${key}"`, code, { path: `${path}.${key}` });
    }
  }
}

function validateTtl(ttl, path) {
  if (!isPlainObject(ttl)) {
    fail(`${path} must be an object`, 'SCHEMA_INVALID', { path });
  }
  rejectUnknownKeys(ttl, ['rotations', 'clockHours'], path);
  requireFiniteNumber(ttl, 'rotations', path, { min: 0, integer: true });
  requireFiniteNumber(ttl, 'clockHours', path, { min: 0 });
  return ttl;
}

function validateTone(tone, path) {
  if (typeof tone === 'string') {
    if (tone.length === 0) {
      fail(`${path} must be a non-empty string or an object`, 'SCHEMA_INVALID', { path });
    }
    if (tone.length > STM_LIMITS.tone_label) {
      fail(`${path} must be at most ${STM_LIMITS.tone_label} characters`, 'FIELD_TOO_LONG', {
        path,
        maxLength: STM_LIMITS.tone_label,
      });
    }
    return tone;
  }
  if (!isPlainObject(tone)) {
    fail(`${path} must be a string or an object`, 'SCHEMA_INVALID', { path });
  }
  rejectUnknownKeys(tone, ['label', 'expiresAt', 'expires_at', 'ttlRotations', 'ttl_rotations'], path);
  requireNonEmptyString(tone, 'label', path);
  if (tone.label.length > STM_LIMITS.tone_label) {
    fail(`${path}.label must be at most ${STM_LIMITS.tone_label} characters`, 'FIELD_TOO_LONG', {
      path: `${path}.label`,
      maxLength: STM_LIMITS.tone_label,
    });
  }
  if (tone.expiresAt !== undefined) parseTimestamp(tone.expiresAt, `${path}.expiresAt`);
  if (tone.expires_at !== undefined) parseTimestamp(tone.expires_at, `${path}.expires_at`);
  if (tone.ttlRotations !== undefined) {
    requireFiniteNumber(tone, 'ttlRotations', path, { min: 0, integer: true });
  }
  if (tone.ttl_rotations !== undefined) {
    requireFiniteNumber(tone, 'ttl_rotations', path, { min: 0, integer: true });
  }
  return tone;
}

function validateThreads(threads, path) {
  if (!Array.isArray(threads)) {
    fail(`${path} must be an array`, 'SCHEMA_INVALID', { path });
  }
  if (threads.length > STM_LIMITS.threads) {
    fail(`${path} must contain at most ${STM_LIMITS.threads} items`, 'TOO_MANY_ITEMS', {
      path,
      maxItems: STM_LIMITS.threads,
      count: threads.length,
    });
  }
  threads.forEach((thread, index) => {
    const p = `${path}[${index}]`;
    if (!isPlainObject(thread)) {
      fail(`${p} must be an object`, 'SCHEMA_INVALID', { path: p });
    }
    rejectUnknownKeys(
      thread,
      ['id', 'topic', 'status', 'heat', 'updatedAt', 'updated_at', 'ts', 'resolvedAt', 'firstSeenAt'],
      p,
    );
    requireNonEmptyString(thread, 'topic', p);
    requireNonEmptyString(thread, 'status', p);
    if (thread.topic.length > STM_LIMITS.thread_topic) {
      fail(`${p}.topic must be at most ${STM_LIMITS.thread_topic} characters`, 'FIELD_TOO_LONG', {
        path: `${p}.topic`,
        maxLength: STM_LIMITS.thread_topic,
      });
    }
    if (thread.status.length > STM_LIMITS.thread_status) {
      fail(`${p}.status must be at most ${STM_LIMITS.thread_status} characters`, 'FIELD_TOO_LONG', {
        path: `${p}.status`,
        maxLength: STM_LIMITS.thread_status,
      });
    }
    if (/[\r\n\u0000-\u001F\u007F]/.test(thread.topic) || /[\r\n\u0000-\u001F\u007F]/.test(thread.status)) {
      fail(`${p}.topic/.status must be a single line`, 'INLINE_REQUIRED', { path: p });
    }
    if (thread.id !== undefined) {
      requireNonEmptyString(thread, 'id', p);
      if (thread.id.length > STM_LIMITS.thread_id) {
        fail(`${p}.id must be at most ${STM_LIMITS.thread_id} characters`, 'FIELD_TOO_LONG', {
          path: `${p}.id`,
          maxLength: STM_LIMITS.thread_id,
        });
      }
      if (/[\r\n\u0000-\u001F\u007F]/.test(thread.id)) {
        fail(`${p}.id must be a single line`, 'INLINE_REQUIRED', { path: `${p}.id` });
      }
    }
    requireFiniteNumber(thread, 'heat', p, { min: 0, max: 1 });
    for (const k of ['updatedAt', 'updated_at', 'ts', 'resolvedAt', 'firstSeenAt']) {
      if (thread[k] !== undefined) parseTimestamp(thread[k], `${p}.${k}`);
    }
  });
  return threads;
}

/**
 * Validate a `distill` event's state object (the schema_version carrier).
 * `options.enforceTextLimits` additionally enforces the free-text maxLength
 * values (off by default so the historical permissive contract still holds).
 */
export function validateDistillState(state, path = 'state', options = {}) {
  if (!isPlainObject(state)) {
    fail(`${path} must be an object`, 'SCHEMA_INVALID', { path });
  }
  const required = [
    'schema_version',
    'her_mood',
    'my_state',
    'tone',
    'threads',
    'tension',
    'body_context',
    'last_exchange',
    'pending_intent',
    'ttl',
  ];
  for (const key of required) {
    if (!(key in state)) {
      fail(`${path}.${key} is required`, 'MISSING_FIELD', { path: `${path}.${key}` });
    }
  }
  rejectUnknownKeys(
    state,
    [...required, 'entry_id', 'distilled_at', 'model', 'source'],
    path,
  );
  if (state.schema_version !== SCHEMA_VERSION) {
    fail(
      `${path}.schema_version must be ${SCHEMA_VERSION}`,
      'SCHEMA_VERSION_MISMATCH',
      { path: `${path}.schema_version`, value: state.schema_version },
    );
  }
  requireNonEmptyString(state, 'her_mood', path);
  requireNonEmptyString(state, 'my_state', path);
  validateTone(state.tone, `${path}.tone`);
  validateThreads(state.threads, `${path}.threads`);
  requireString(state, 'tension', path);
  requireString(state, 'body_context', path);
  requireString(state, 'last_exchange', path);
  requireString(state, 'pending_intent', path);
  if (options.enforceTextLimits === true) {
    for (const [key, maxLength] of Object.entries(TEXT_FIELD_LIMITS)) {
      if (state[key].length > maxLength) {
        fail(`${path}.${key} must be at most ${maxLength} characters`, 'FIELD_TOO_LONG', {
          path: `${path}.${key}`,
          maxLength,
          length: state[key].length,
        });
      }
    }
  }
  validateTtl(state.ttl, `${path}.ttl`);
  if (state.entry_id !== undefined) requireNonEmptyString(state, 'entry_id', path);
  if (state.distilled_at !== undefined) parseTimestamp(state.distilled_at, `${path}.distilled_at`);
  if (state.model !== undefined) requireString(state, 'model', path, { allowEmpty: true });
  if (state.source !== undefined) requireString(state, 'source', path, { allowEmpty: true });
  return state;
}

const COMMON_KEYS = ['type', 'ts', 'id', 'session_id', 'entry_id', 'meta'];

const ALLOWED_KEYS = Object.freeze({
  turn: [...COMMON_KEYS, 'role', 'text'],
  session_start: [...COMMON_KEYS],
  session_end: [...COMMON_KEYS],
  distill: [...COMMON_KEYS, 'state', 'model', 'source'],
  pin_add: [...COMMON_KEYS, 'text'],
  pin_remove: [...COMMON_KEYS, 'text'],
  promote: [...COMMON_KEYS, 'thread_id', 'topic', 'target', 'reason'],
  settled: [...COMMON_KEYS, 'thread_id', 'topic', 'kind', 'reason'],
});

/**
 * Strictly validate one event. Returns the same event object (not a copy).
 * Throws SchemaError with a stable `code`.
 */
export function validateEvent(event) {
  if (!isPlainObject(event)) {
    fail('event must be a plain object', 'INVALID_EVENT');
  }

  // Iron Rule 03: never on the envelope, whichever event type it is.
  if (Object.prototype.hasOwnProperty.call(event, 'schema_version')) {
    fail(
      'schema_version must live inside distill.state, never on the event envelope',
      'SCHEMA_VERSION_ON_ENVELOPE',
      { path: 'schema_version' },
    );
  }

  if (typeof event.type !== 'string' || !EVENT_TYPE_SET.has(event.type)) {
    fail('event.type must be one of the known event types', 'INVALID_EVENT_TYPE', {
      value: event.type,
    });
  }

  const allowed = ALLOWED_KEYS[event.type];
  rejectUnknownKeys(event, allowed, `event(${event.type})`);
  parseTimestamp(event.ts, 'event.ts');

  if (event.id !== undefined) requireNonEmptyString(event, 'id', 'event');
  if (event.session_id !== undefined) requireNonEmptyString(event, 'session_id', 'event');
  if (event.entry_id !== undefined) requireNonEmptyString(event, 'entry_id', 'event');
  if (event.meta !== undefined && !isPlainObject(event.meta)) {
    fail('event.meta must be a plain object', 'SCHEMA_INVALID', { path: 'event.meta' });
  }
  if ((event.type === 'pin_add' || event.type === 'pin_remove') && event.id !== undefined) {
    if (event.id.length > STM_LIMITS.pin_id) {
      fail(`event(${event.type}).id must be at most ${STM_LIMITS.pin_id} characters`, 'FIELD_TOO_LONG', {
        path: 'event.id',
        maxLength: STM_LIMITS.pin_id,
      });
    }
    if (/[\r\n\u0000-\u001F\u007F]/.test(event.id)) {
      fail(`event(${event.type}).id must be a single line`, 'INLINE_REQUIRED', { path: 'event.id' });
    }
  }

  switch (event.type) {
    case 'turn': {
      if (typeof event.role !== 'string' || !TURN_ROLES.includes(event.role)) {
        fail('turn.role must be "user", "assistant" or "system"', 'INVALID_ROLE', {
          value: event.role,
        });
      }
      requireString(event, 'text', 'event(turn)');
      break;
    }
    case 'session_start':
    case 'session_end': {
      requireNonEmptyString(event, 'session_id', 'event');
      break;
    }
    case 'distill': {
      if (!('state' in event)) {
        fail('distill.state is required', 'MISSING_FIELD', { path: 'event.state' });
      }
      validateDistillState(event.state, 'event.state');
      if (event.model !== undefined) requireString(event, 'model', 'event(distill)');
      if (event.source !== undefined) requireString(event, 'source', 'event(distill)');
      break;
    }
    case 'pin_add': {
      requireNonEmptyString(event, 'text', 'event(pin_add)');
      break;
    }
    case 'pin_remove': {
      if (event.id === undefined && event.text === undefined) {
        fail('pin_remove needs an id or text', 'MISSING_FIELD', { path: 'event(pin_remove)' });
      }
      if (event.text !== undefined) requireNonEmptyString(event, 'text', 'event(pin_remove)');
      break;
    }
    case 'promote': {
      if (event.thread_id === undefined && event.topic === undefined) {
        fail('promote needs thread_id or topic', 'MISSING_FIELD', { path: 'event(promote)' });
      }
      if (event.thread_id !== undefined) requireNonEmptyString(event, 'thread_id', 'event(promote)');
      if (event.topic !== undefined) requireNonEmptyString(event, 'topic', 'event(promote)');
      if (event.target !== undefined) requireNonEmptyString(event, 'target', 'event(promote)');
      if (event.reason !== undefined) requireString(event, 'reason', 'event(promote)');
      break;
    }
    case 'settled': {
      if (
        event.thread_id === undefined &&
        event.topic === undefined &&
        event.kind === undefined &&
        event.entry_id === undefined
      ) {
        fail('settled needs thread_id, topic, kind or entry_id', 'MISSING_FIELD', {
          path: 'event(settled)',
        });
      }
      for (const k of ['thread_id', 'topic', 'kind']) {
        if (event[k] !== undefined) requireNonEmptyString(event, k, 'event(settled)');
      }
      if (event.reason !== undefined) requireString(event, 'reason', 'event(settled)');
      break;
    }
    default:
      break;
  }

  return event;
}

export function isValidEvent(event) {
  try {
    validateEvent(event);
    return true;
  } catch {
    return false;
  }
}
