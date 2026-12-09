/**
 * STM Buffer — external configuration.
 *
 * Reads `config.json`, safely merges it over the built-in defaults and rejects
 * illegal values (negative / non-numeric TTLs and token budgets). Unknown keys
 * are deliberately dropped: nothing outside the known shape can leak into the
 * runtime config.
 */

import fs from 'node:fs';

export class ConfigError extends Error {
  constructor(message, code = 'INVALID_CONFIG', details = {}) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
    Object.assign(this, details);
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

export const DEFAULT_CONFIG = deepFreeze({
  shadowMode: true,
  ttl: { rotations: 5, clockHours: 48 },
  substantialMinTurns: 3,
  budgets: { stm: 400, elapsed: 50, ob: 1500, tail: 800 },
  distill: {
    driver: 'deterministic',
    model: '',
    baseUrl: '',
    apiKeyEnv: 'STM_DISTILL_API_KEY',
    timeoutMs: 60000,
    maxRetries: 2,
    temperature: 0.2,
    maxInputChars: 24000,
    maxOutputChars: 4 * 1024 * 1024,
    // Off by default: the round-1 3-A2 contract requires an oversized but
    // structurally valid payload to be accepted and persisted, with the render
    // layer bounding its impact. Set true to reject overlong text fields.
    enforceFieldLimits: false,
  },
  consolidation: { openThreadRotations: 3 },
  decay: { threadHalfLifeHours: 6, turnDecay: 0.85, visibleHeatThreshold: 0.2 },
  storage: { viewFile: 'stm.json', backupFile: 'stm.last_good.json', eventLog: 'events.jsonl' },
});

export const MAX_CONFIG_FILE_BYTES = 1024 * 1024;

const DANGEROUS_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'toJSON',
  'then',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const MAX_MERGE_DEPTH = 32;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defineSafeProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeArray(arr, depth) {
  if (depth > MAX_MERGE_DEPTH) {
    throw new ConfigError(
      `deepMerge exceeded maximum nesting depth (${MAX_MERGE_DEPTH})`,
      'INVALID_CONFIG',
    );
  }
  return arr.map((item) => {
    if (isPlainObject(item)) return deepMergeInternal({}, item, depth + 1);
    if (Array.isArray(item)) return sanitizeArray(item, depth + 1);
    return item;
  });
}

function cloneSafeValue(value, depth) {
  if (isPlainObject(value)) return deepMergeInternal({}, value, depth + 1);
  if (Array.isArray(value)) return sanitizeArray(value, depth + 1);
  return value;
}

function deepMergeInternal(base, override, depth) {
  if (depth > MAX_MERGE_DEPTH) {
    throw new ConfigError(
      `deepMerge exceeded maximum nesting depth (${MAX_MERGE_DEPTH})`,
      'INVALID_CONFIG',
    );
  }
  if (override === undefined) {
    return cloneSafeValue(base, depth);
  }
  if (!isPlainObject(override)) {
    return Array.isArray(override) ? sanitizeArray(override, depth + 1) : override;
  }
  const out = {};
  if (isPlainObject(base)) {
    for (const key of Object.keys(base)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      defineSafeProperty(out, key, cloneSafeValue(base[key], depth));
    }
  }
  for (const key of Object.keys(override)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    const next = override[key];
    if (isPlainObject(next) && isPlainObject(out[key])) {
      defineSafeProperty(out, key, deepMergeInternal(out[key], next, depth + 1));
    } else if (next !== undefined) {
      defineSafeProperty(out, key, cloneSafeValue(next, depth));
    }
  }
  return out;
}

/**
 * Recursively merge plain objects. Arrays and scalars replace (arrays are
 * deep-cloned and any plain objects inside them are sanitised). Unknown keys
 * are kept here and filtered later by `validateConfig`. Prototype-pollution,
 * Object.prototype method-shadowing, serialization (`toJSON`) and thenable
 * (`then`) hijack keys are stripped at every nesting level.
 */
export function deepMerge(base, override) {
  return deepMergeInternal(base, override, 0);
}

function fail(path, message) {
  throw new ConfigError(`${path}: ${message}`, 'INVALID_CONFIG', { path });
}

function requireObject(value, path) {
  if (!isPlainObject(value)) fail(path, 'must be an object');
  return value;
}

function requireBoolean(value, path) {
  if (typeof value !== 'boolean') fail(path, 'must be true or false');
  return value;
}

function requireString(value, path, { allowEmpty = true } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    fail(path, allowEmpty ? 'must be a string' : 'must be a non-empty string');
  }
  return value;
}

function requireNumber(value, path, { min, max, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number');
  }
  if (integer && !Number.isInteger(value)) fail(path, 'must be an integer');
  if (min !== undefined && value < min) fail(path, `must be >= ${min}`);
  if (max !== undefined && value > max) fail(path, `must be <= ${max}`);
  return value;
}

/**
 * Merge overrides over the defaults, validate, and return a fresh deep-frozen
 * config containing only known keys.
 */
export function resolveConfig(overrides = {}) {
  if (overrides === null) overrides = {};
  if (!isPlainObject(overrides)) {
    throw new ConfigError('config root must be a JSON object', 'INVALID_CONFIG', { path: '' });
  }
  const merged = deepMerge(DEFAULT_CONFIG, overrides);
  const ttl = requireObject(merged.ttl, 'ttl');
  const budgets = requireObject(merged.budgets, 'budgets');
  const distill = requireObject(merged.distill, 'distill');
  const consolidation = requireObject(merged.consolidation, 'consolidation');
  const decay = requireObject(merged.decay, 'decay');
  const storage = requireObject(merged.storage, 'storage');

  const config = {
    shadowMode: requireBoolean(merged.shadowMode, 'shadowMode'),
    ttl: {
      rotations: requireNumber(ttl.rotations, 'ttl.rotations', { min: 0, max: 1000, integer: true }),
      clockHours: requireNumber(ttl.clockHours, 'ttl.clockHours', { min: 0, max: 87600 }),
    },
    substantialMinTurns: requireNumber(merged.substantialMinTurns, 'substantialMinTurns', {
      min: 1,
      max: 100,
      integer: true,
    }),
    budgets: {
      stm: requireNumber(budgets.stm, 'budgets.stm', { min: 0, max: 1e7, integer: true }),
      elapsed: requireNumber(budgets.elapsed, 'budgets.elapsed', { min: 0, max: 1e7, integer: true }),
      ob: requireNumber(budgets.ob, 'budgets.ob', { min: 0, max: 1e7, integer: true }),
      tail: requireNumber(budgets.tail, 'budgets.tail', { min: 0, max: 1e7, integer: true }),
    },
    distill: {
      driver: requireString(distill.driver, 'distill.driver', { allowEmpty: false }),
      model: requireString(distill.model, 'distill.model'),
      baseUrl: requireString(distill.baseUrl, 'distill.baseUrl'),
      apiKeyEnv: requireString(distill.apiKeyEnv, 'distill.apiKeyEnv'),
      timeoutMs: requireNumber(distill.timeoutMs, 'distill.timeoutMs', {
        min: 1,
        max: 3600000,
        integer: true,
      }),
      maxRetries: requireNumber(distill.maxRetries, 'distill.maxRetries', {
        min: 0,
        max: 20,
        integer: true,
      }),
      temperature: requireNumber(distill.temperature, 'distill.temperature', { min: 0, max: 2 }),
      maxInputChars: requireNumber(distill.maxInputChars, 'distill.maxInputChars', {
        min: 1,
        max: 1e7,
        integer: true,
      }),
      maxOutputChars: requireNumber(distill.maxOutputChars, 'distill.maxOutputChars', {
        min: 1024,
        max: 16 * 1024 * 1024,
        integer: true,
      }),
      enforceFieldLimits: requireBoolean(
        distill.enforceFieldLimits,
        'distill.enforceFieldLimits',
      ),
    },
    consolidation: {
      openThreadRotations: requireNumber(
        consolidation.openThreadRotations,
        'consolidation.openThreadRotations',
        { min: 1, max: 1000, integer: true },
      ),
    },
    decay: {
      threadHalfLifeHours: requireNumber(decay.threadHalfLifeHours, 'decay.threadHalfLifeHours', {
        min: 0.0001,
        max: 87600,
      }),
      turnDecay: requireNumber(decay.turnDecay, 'decay.turnDecay', { min: 0, max: 1 }),
      visibleHeatThreshold: requireNumber(decay.visibleHeatThreshold, 'decay.visibleHeatThreshold', {
        min: 0,
        max: 1,
      }),
    },
    storage: {
      viewFile: requireString(storage.viewFile, 'storage.viewFile', { allowEmpty: false }),
      backupFile: requireString(storage.backupFile, 'storage.backupFile', { allowEmpty: false }),
      eventLog: requireString(storage.eventLog, 'storage.eventLog', { allowEmpty: false }),
    },
  };

  return deepFreeze(config);
}

/** Alias used by callers that only have a partial object. */
export function mergeConfig(overrides = {}) {
  return resolveConfig(overrides);
}

/**
 * Read a config file. A missing file yields the defaults; malformed JSON or an
 * illegal value throws ConfigError.
 */
export function loadConfig(configPath = 'config.json') {
  let stat;
  try {
    stat = fs.statSync(configPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return resolveConfig({});
    throw new ConfigError(`cannot read config file: ${error.message}`, 'CONFIG_IO_ERROR', {
      path: configPath,
      cause: error,
    });
  }
  if (stat.size > MAX_CONFIG_FILE_BYTES) {
    throw new ConfigError(
      `config file exceeds max size (${stat.size} > ${MAX_CONFIG_FILE_BYTES} bytes)`,
      'CONFIG_TOO_LARGE',
      { path: configPath, bytes: stat.size, maxBytes: MAX_CONFIG_FILE_BYTES },
    );
  }

  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return resolveConfig({});
    throw new ConfigError(`cannot read config file: ${error.message}`, 'CONFIG_IO_ERROR', {
      path: configPath,
      cause: error,
    });
  }
  const actualBytes = Buffer.byteLength(raw, 'utf8');
  if (actualBytes > MAX_CONFIG_FILE_BYTES) {
    throw new ConfigError(
      `config file exceeds max size (${actualBytes} > ${MAX_CONFIG_FILE_BYTES} bytes)`,
      'CONFIG_TOO_LARGE',
      { path: configPath, bytes: actualBytes, maxBytes: MAX_CONFIG_FILE_BYTES },
    );
  }

  let parsed;
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`config.json is not valid JSON: ${error.message}`, 'INVALID_CONFIG_JSON', {
      path: configPath,
      cause: error,
    });
  }
  return resolveConfig(parsed);
}

export { deepFreeze };
