/**
 * STM Buffer — public surface (1A core + 1B distill/render).
 *
 * Zero dependencies, pure Node.js ESM. The CLI is intentionally not re-exported
 * here so importing the library never starts a command line run.
 */

export {
  SCHEMA_VERSION,
  EVENT_TYPES,
  EVENT_TYPE_SET,
  TURN_ROLES,
  SchemaError,
  isPlainObject,
  parseTimestamp,
  toIso,
  eventTimeMs,
  validateDistillState,
  validateEvent,
  isValidEvent,
} from './schema.mjs';

export {
  ConfigError,
  DEFAULT_CONFIG,
  MAX_CONFIG_FILE_BYTES,
  deepMerge,
  resolveConfig,
  mergeConfig,
  loadConfig,
} from './config.mjs';

export { LogError, appendEvent, readEvents } from './log.mjs';

export {
  deepFreeze,
  countSubstantialSessions,
  lastHerTurnTime,
  findUndistilledTurns,
  activePins,
  alive,
  computeThreadHeat,
  deriveState,
  planConsolidation,
} from './state.mjs';

export {
  StoreError,
  atomicWriteJson,
  readViewWithFallback,
  defaultBackupPath,
} from './store.mjs';

export {
  DistillError,
  MAX_DISTILL_OUTPUT_CHARS,
  MAX_NESTED_DISTILL_OUTPUT_CHARS,
  MAX_PREVIOUS_SNAPSHOT_CHARS,
  DISTILL_JSON_SCHEMA,
  DISTILL_SYSTEM_PROMPT,
  sanitizePreviousSnapshot,
  buildDistillPrompt,
  extractTopicTokens,
  areTopicsSimilar,
  heuristicDistill,
  mockDistill,
  resolveDriver,
  extractJsonPayload,
  normalizeDistillState,
  distillContext,
  distillAndAppend,
} from './distill.mjs';

export {
  MAX_DEBUG_DATA_BYTES,
  DEBUG_LEVELS,
  isDebugEnabled,
  createLogger,
} from './debug.mjs';

export {
  estimateTokens,
  openingModeFor,
  formatDuration,
  buildOpening,
  buildStmBlock,
  buildTailBlock,
  buildObBlock,
  renderSessionHeader,
  writeHeaderArtifact,
  OPENING_MODES,
} from './render.mjs';
