/**
 * STM Buffer — RENDER (Iron Rule 06 + 400-token discipline).
 *
 * Turns the derived view into the exact text a model would see:
 *
 *   - four deterministic opening modes, chosen only from `elapsed`, never by
 *     the distiller;
 *   - `/pin` entries first and never dropped;
 *   - when the STM block exceeds its budget, whole fields are dropped in this
 *     strict order: lowest-heat threads one by one -> body_context -> my_state
 *     -> tone. A field is never cut mid-sentence.
 *   - when the snapshot is missing/stale or raw turns are undistilled, the
 *     newest whole turns are appended as a degraded `tail` block;
 *   - shadow mode returns the full markdown for audit but injects "" on the
 *     wire, and every render can be written to `<outputDir>/<safeTs>/header.md`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { resolveConfig } from './config.mjs';
import { createLogger } from './debug.mjs';
import { parseTimestamp, sanitizeInline, STM_LIMITS, toIso } from './schema.mjs';
import { deriveState } from './state.mjs';

const log = createLogger({ module: 'render' });

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const CJK_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3040-\u30FF\uAC00-\uD7AF]/u;

/* ------------------------------------------------------------------ */
/* deterministic token estimate                                        */
/* ------------------------------------------------------------------ */

/**
 * Stable, dependency-free estimate: CJK ~1.5 chars/token, everything else
 * ~4 chars/token. Deliberately conservative and identical on every machine.
 */
export function estimateTokens(text) {
  if (text === undefined || text === null) return 0;
  const value = String(text);
  if (!value) return 0;
  let cjk = 0;
  let other = 0;
  for (const char of value) {
    if (/\s/u.test(char)) continue;
    if (CJK_RE.test(char)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

/* ------------------------------------------------------------------ */
/* opening modes                                                       */
/* ------------------------------------------------------------------ */

const OPENING_RULES = Object.freeze({
  fresh: '没有可用的历史时间，按第一次对话自然开场。',
  continue: '直接接着说，不寒暄。',
  light_pickup: '轻轻接上刚才的话，不要重新自我介绍。',
  natural_reentry: '自然回归，简短带过间隔，不夸张。',
  new_day: '新的一天：先问候，再关心近况。',
});

export function openingModeFor(elapsedMs) {
  if (elapsedMs === null || elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return 'fresh';
  }
  if (elapsedMs < 5 * MINUTE) return 'continue';
  if (elapsedMs < 2 * HOUR) return 'light_pickup';
  if (elapsedMs < 8 * HOUR) return 'natural_reentry';
  return 'new_day';
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < MINUTE) return `${Math.max(0, Math.round(ms / 1000))} 秒`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} 分钟`;
  if (ms < 24 * HOUR) {
    const hours = Math.floor(ms / HOUR);
    const minutes = Math.floor((ms % HOUR) / MINUTE);
    return minutes ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  }
  const days = Math.floor(ms / (24 * HOUR));
  const hours = Math.floor((ms % (24 * HOUR)) / HOUR);
  return hours ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

export function buildOpening(elapsedMs, budgets = {}) {
  const mode = openingModeFor(elapsedMs);
  const label = elapsedMs === null || elapsedMs === undefined ? '无历史' : formatDuration(elapsedMs);
  const line =
    mode === 'fresh'
      ? OPENING_RULES.fresh
      : `距上一轮约 ${label}：${OPENING_RULES[mode]}`;
  const budget = Number.isInteger(budgets.elapsed) ? budgets.elapsed : 50;
  const tokens = estimateTokens(line);
  if (tokens > budget) {
    const compact = `开场模式：${mode}（自动）。`;
    return {
      mode,
      elapsedMs: elapsedMs === null || elapsedMs === undefined ? null : elapsedMs,
      elapsedLabel: label,
      instruction: OPENING_RULES[mode],
      line: compact,
      tokens: estimateTokens(compact),
      compacted: true,
    };
  }
  return {
    mode,
    elapsedMs: elapsedMs === null || elapsedMs === undefined ? null : elapsedMs,
    elapsedLabel: label,
    instruction: OPENING_RULES[mode],
    line,
    tokens,
    compacted: false,
  };
}

/* ------------------------------------------------------------------ */
/* small text helpers                                                  */
/* ------------------------------------------------------------------ */

/**
 * Per-field safety ceiling for free text rendered into the header. A value
 * above it is replaced whole by a short marker instead of being injected
 * (never half a sentence); 2 KB is far above any legitimate field but keeps a
 * corrupted 1 MB model answer from turning the 400-token header into megabytes.
 */
const MAX_FIELD_CHARS = 2048;

function boundedField(value, label) {
  if (value === undefined || value === null) return '';
  const raw = String(value);
  if (raw.length > MAX_FIELD_CHARS) {
    return `[已省略超长字段: ${label}（${raw.length} 字符）]`;
  }
  return sanitizeInline(raw);
}

function toneLabel(tone) {
  if (typeof tone === 'string') return tone;
  if (tone && typeof tone === 'object' && typeof tone.label === 'string') return tone.label;
  return '';
}

function threadKey(thread, index) {
  const id = thread && typeof thread.id === 'string' && thread.id ? thread.id : 'no-id';
  return `${index}:${id}`;
}

/* ------------------------------------------------------------------ */
/* STM block + strict whole-field drops                                */
/* ------------------------------------------------------------------ */

function initialStateModel(view) {
  const snapshot = view && view.snapshot ? view.snapshot : null;
  // Prefer the derived view: its threads already carry decayed heat and have
  // been filtered by the visibility threshold. Fall back to the raw snapshot
  // only for hand-built views that do not expose `threads`.
  const snapshotThreads = snapshot && Array.isArray(snapshot.threads) ? snapshot.threads : [];
  const threads = view && Array.isArray(view.threads) ? view.threads : snapshotThreads;
  const pins = (Array.isArray(view && view.herPins) ? view.herPins : []).map((pin) => ({
    ...pin,
    id:
      pin && typeof pin.id === 'string'
        ? sanitizeInline(pin.id, { maxLength: STM_LIMITS.pin_id })
        : '',
    text: pin ? boundedField(pin.text, 'pin.text') : '',
  }));
  return {
    snapshot,
    pins,
    her_mood: snapshot ? boundedField(snapshot.her_mood, 'her_mood') : '',
    my_state: snapshot ? boundedField(snapshot.my_state, 'my_state') : '',
    tone: snapshot ? boundedField(toneLabel(snapshot.tone), 'tone') : '',
    tension: snapshot ? boundedField(snapshot.tension, 'tension') : '',
    body_context: snapshot ? boundedField(snapshot.body_context, 'body_context') : '',
    last_exchange: snapshot ? boundedField(snapshot.last_exchange, 'last_exchange') : '',
    pending_intent: snapshot ? boundedField(snapshot.pending_intent, 'pending_intent') : '',
    threads: threads
      .map((thread, index) => ({
        key: threadKey(thread, index),
        id: sanitizeInline(thread && typeof thread.id === 'string' ? thread.id : '', {
          maxLength: STM_LIMITS.thread_id,
        }),
        topic: sanitizeInline(thread && typeof thread.topic === 'string' ? thread.topic : '', {
          maxLength: STM_LIMITS.thread_topic,
        }),
        status:
          sanitizeInline(thread && typeof thread.status === 'string' ? thread.status : 'open', {
            maxLength: STM_LIMITS.thread_status,
          }) || 'open',
        heat: thread && typeof thread.heat === 'number' && Number.isFinite(thread.heat) ? thread.heat : 0,
      }))
      .filter((thread) => thread.topic)
      .sort((a, b) => b.heat - a.heat || a.topic.localeCompare(b.topic)),
    droppedThreads: new Set(),
    dropped: new Set(),
  };
}

function assembleStm(model) {
  const lines = [];

  if (model.pins.length) {
    lines.push('### 置顶（/pin，永不丢弃）');
    for (const pin of model.pins) {
      const id = pin && typeof pin.id === 'string' && pin.id ? ` [${pin.id}]` : '';
      lines.push(`- 📌${id} ${pin ? pin.text : ''}`);
    }
  }

  const snapshotLines = [];
  if (model.snapshot) {
    if (model.her_mood) snapshotLines.push(`- her_mood: ${model.her_mood}`);
    if (model.my_state && !model.dropped.has('my_state')) {
      snapshotLines.push(`- my_state: ${model.my_state}`);
    }
    if (model.tone && !model.dropped.has('tone')) {
      snapshotLines.push(`- tone: ${model.tone}`);
    }
    const liveThreads = model.threads.filter((thread) => !model.droppedThreads.has(thread.key));
    if (liveThreads.length) {
      snapshotLines.push('- threads:');
      for (const thread of liveThreads) {
        snapshotLines.push(`  - [${thread.heat.toFixed(2)}] ${thread.topic}（${thread.status}）`);
      }
    }
    if (model.tension) snapshotLines.push(`- tension: ${model.tension}`);
    if (model.body_context && !model.dropped.has('body_context')) {
      snapshotLines.push(`- body_context: ${model.body_context}`);
    }
    if (model.last_exchange) snapshotLines.push(`- last_exchange: ${model.last_exchange}`);
    if (model.pending_intent) snapshotLines.push(`- pending_intent: ${model.pending_intent}`);
  }

  if (snapshotLines.length) {
    lines.push('### 模型推断快照');
    lines.push(...snapshotLines);
  }

  return lines.join('\n');
}

function lowestHeatLiveThread(model) {
  const live = model.threads.filter((thread) => !model.droppedThreads.has(thread.key));
  if (!live.length) return null;
  return [...live].sort((a, b) => a.heat - b.heat || a.topic.localeCompare(b.topic))[0];
}

function nextDrop(model) {
  const thread = lowestHeatLiveThread(model);
  if (thread) {
    return {
      kind: 'thread',
      key: thread.key,
      label: `threads:${thread.id || thread.topic}`,
      apply() {
        model.droppedThreads.add(thread.key);
      },
    };
  }
  if (model.body_context && !model.dropped.has('body_context')) {
    return {
      kind: 'body_context',
      label: 'body_context',
      apply() {
        model.dropped.add('body_context');
      },
    };
  }
  if (model.my_state && !model.dropped.has('my_state')) {
    return {
      kind: 'my_state',
      label: 'my_state',
      apply() {
        model.dropped.add('my_state');
      },
    };
  }
  if (model.tone && !model.dropped.has('tone')) {
    return {
      kind: 'tone',
      label: 'tone',
      apply() {
        model.dropped.add('tone');
      },
    };
  }
  return null;
}

export function buildStmBlock(view, budgets = {}) {
  const budget = Number.isInteger(budgets.stm) ? budgets.stm : 400;
  const model = initialStateModel(view);
  let text = assembleStm(model);
  const tokensBefore = estimateTokens(text);
  const dropped = [];

  while (estimateTokens(text) > budget) {
    const drop = nextDrop(model);
    if (!drop) break;
    drop.apply();
    dropped.push(drop.label);
    text = assembleStm(model);
  }

  const tokens = estimateTokens(text);
  const liveThreads = model.threads
    .filter((thread) => !model.droppedThreads.has(thread.key))
    .map((thread) => ({ id: thread.id, topic: thread.topic, status: thread.status, heat: thread.heat }));

  return {
    text,
    tokens,
    tokensBefore,
    budget,
    dropped,
    droppedThreads: model.threads
      .filter((thread) => model.droppedThreads.has(thread.key))
      .map((thread) => thread.id || thread.topic),
    budgetOverflow: tokens > budget,
    pins: model.pins.length,
    fields: {
      her_mood: model.her_mood || null,
      my_state: model.my_state && !model.dropped.has('my_state') ? model.my_state : null,
      tone: model.tone && !model.dropped.has('tone') ? model.tone : null,
      threads: liveThreads,
      tension: model.tension || null,
      body_context:
        model.body_context && !model.dropped.has('body_context') ? model.body_context : null,
      last_exchange: model.last_exchange || null,
      pending_intent: model.pending_intent || null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* degraded tail + ob                                                  */
/* ------------------------------------------------------------------ */

function tailLine(turn) {
  const role = turn && typeof turn.role === 'string' ? turn.role : 'user';
  return `- [${role}] ${sanitizeInline(turn && turn.text)}`;
}

export function buildTailBlock(view, budgets = {}) {
  const budget = Number.isInteger(budgets.tail) ? budgets.tail : 800;
  const turns = Array.isArray(view && view.undistilledTurns) ? view.undistilledTurns : [];
  const selected = [];
  let tokens = 0;
  let turnsDropped = 0;
  let overflow = false;

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const line = tailLine(turns[i]);
    const cost = estimateTokens(line);
    if (selected.length > 0 && tokens + cost > budget) {
      turnsDropped = i + 1;
      break;
    }
    if (selected.length === 0 && cost > budget) {
      // The newest whole turn is kept even when it alone exceeds the budget;
      // it is never cut in half.
      selected.unshift(line);
      tokens += cost;
      turnsDropped = i;
      overflow = true;
      break;
    }
    selected.unshift(line);
    tokens += cost;
    if (i === 0) turnsDropped = 0;
  }

  if (!turns.length) {
    return { text: '', tokens: 0, budget, turnsIncluded: 0, turnsDropped: 0, overflow: false };
  }

  const header = '## 原始对话尾部（降级保护：整轮保留，最新轮优先）';
  const text = [header, ...selected].join('\n');
  return {
    text,
    tokens,
    budget,
    turnsIncluded: selected.length,
    turnsDropped,
    overflow,
  };
}

export function buildObBlock(obText, budgets = {}) {
  const budget = Number.isInteger(budgets.ob) ? budgets.ob : 1500;
  const raw = String(obText ?? '');
  if (!raw.trim()) {
    return { text: '', tokens: 0, budget, linesIncluded: 0, linesDropped: 0, overflow: false };
  }

  // ob is free text from long-term memory: keep its line structure but strip
  // control characters and any token that could forge the block boundary or a
  // heading inside the memory header.
  let lines = raw
    .split(/\r?\n/)
    .map((line) => sanitizeInline(line))
    .filter((line) => line !== '');
  const dropped = [];
  let overflow = false;

  while (lines.length > 0 && estimateTokens(lines.join('\n')) > budget) {
    if (lines.length === 1) {
      // Never cut the last surviving line; flag the overflow instead.
      overflow = true;
      break;
    }
    dropped.unshift(lines[lines.length - 1]);
    lines = lines.slice(0, -1);
  }

  if (!lines.length) {
    return { text: '', tokens: 0, budget, linesIncluded: 0, linesDropped: dropped.length, overflow };
  }
  const text = ['## 长期记忆（ob）', ...lines].join('\n');
  return {
    text,
    tokens: estimateTokens(lines.join('\n')),
    budget,
    linesIncluded: lines.length,
    linesDropped: dropped.length,
    overflow,
  };
}

/* ------------------------------------------------------------------ */
/* header assembly                                                     */
/* ------------------------------------------------------------------ */

function lastSessionId(events) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && typeof event.session_id === 'string' && event.session_id) return event.session_id;
  }
  return null;
}

function isDerivedViewLike(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if ('view' in value || 'events' in value) return false;
  return (
    'snapshot' in value &&
    ('herPins' in value || 'undistilledTurns' in value || 'snapshotAlive' in value)
  );
}

/**
 * Render the complete header.
 *
 * Preferred signature: `renderSessionHeader({ view, events, config, nowMs, outputDir, obText, sid })`.
 * Also defensively accepts legacy positional calls `renderSessionHeader(view, options)` or
 * `renderSessionHeader(events, options)` so a mismatched caller never silently renders an empty snapshot.
 *
 * When `outputDir` is present, the same text is atomically written to
 * `<outputDir>/<safeTs>/header.md` and `headerPath` is returned.
 */
export function renderSessionHeader(input = {}, legacyOptions) {
  let opts;
  if (isDerivedViewLike(input)) {
    const extra = legacyOptions && typeof legacyOptions === 'object' ? legacyOptions : {};
    opts = { ...extra, view: input };
    log.warn('renderSessionHeader:legacyPositionalArgs', () => ({
      kind: 'view',
      hint: 'Use named options: renderSessionHeader({ view, nowMs, config })',
    }));
  } else if (Array.isArray(input)) {
    const extra = legacyOptions && typeof legacyOptions === 'object' ? legacyOptions : {};
    opts = { ...extra, events: input };
    log.warn('renderSessionHeader:legacyPositionalArgs', () => ({
      kind: 'events',
      hint: 'Use named options: renderSessionHeader({ events, nowMs, config })',
    }));
  } else {
    opts = input && typeof input === 'object' ? input : {};
  }

  const {
    events,
    view,
    config,
    nowMs = Date.now(),
    outputDir,
    obText = '',
    sid,
  } = opts;
  const cfg = config && config.budgets ? config : resolveConfig(config || {});
  const now = Number.isFinite(nowMs) ? Math.trunc(nowMs) : Date.now();
  const state = view || deriveState(Array.isArray(events) ? events : [], now, cfg);
  const ts = toIso(now);
  const sessionId = sid || lastSessionId(events) || null;

  const opening = buildOpening(state.elapsedMs, cfg.budgets);
  const stm = buildStmBlock(state, cfg.budgets);
  const tail = buildTailBlock(state, cfg.budgets);
  const ob = buildObBlock(obText, cfg.budgets);

  const headerLines = [
    `<!-- stm-buffer schema=1 rendered_at_utc=${ts} opening=${opening.mode} shadow=${cfg.shadowMode} -->`,
    '# 会话记忆头（STM Buffer）',
    '',
    '> 冲突覆盖原则（含时间隔离）：本块仅记录换窗前的历史短期状态切面，不代表当前时间；判断现在几点、早晚或已过去多久一律以当前系统时钟与用户最新消息为准，不得把快照时间或旧时段措辞（如“早上/刚才”）当成此刻；若用户当下表达与本快照冲突，以当下为准。',
    '',
    '## 开场',
    opening.line,
    '',
    '## 短期记忆（STM）',
    stm.text || '（暂无可用快照）',
  ];

  if (stm.budgetOverflow) {
    headerLines.push('');
    headerLines.push(
      `> 预算提示：仅保留必保字段后仍有 ${stm.tokens} tokens（预算 ${stm.budget}），已标 budgetOverflow，未做半句截断。`,
    );
  }
  if (tail.text) {
    headerLines.push('');
    headerLines.push(tail.text);
    if (tail.overflow) {
      headerLines.push(`> tail 提示：最新一轮单独超过 ${tail.budget} tokens，整轮保留并标记溢出。`);
    }
  }
  if (ob.text) {
    headerLines.push('');
    headerLines.push(ob.text);
    if (ob.overflow) {
      headerLines.push(`> ob 提示：单行超过 ${ob.budget} tokens，整行保留并标记溢出。`);
    }
  }
  headerLines.push('');
  headerLines.push('<!-- /stm-buffer -->');

  const headerMarkdown = `${headerLines.join('\n')}\n`;
  const snapshotStale = Boolean(state.snapshot) && state.snapshotAlive === false;
  const degraded = !state.snapshot || snapshotStale || state.undistilledTurnCount > 0;

  const rendered = {
    ok: true,
    ts,
    sid: sessionId,
    shadowMode: cfg.shadowMode === true,
    headerMarkdown,
    injectText: cfg.shadowMode === true ? '' : headerMarkdown,
    opening,
    stm,
    tail,
    ob,
    meta: {
      ts,
      sid: sessionId,
      shadowMode: cfg.shadowMode === true,
      degraded,
      snapshotStale,
      hasSnapshot: Boolean(state.snapshot),
      snapshotAlive: Boolean(state.snapshotAlive),
      undistilledTurnCount: state.undistilledTurnCount || 0,
      elapsedMs: state.elapsedMs,
      budgets: { ...cfg.budgets },
      budgetOverflow: stm.budgetOverflow,
      tailOverflow: tail.overflow,
      obOverflow: ob.overflow,
      tokens: {
        opening: opening.tokens,
        stm: stm.tokens,
        ob: ob.tokens,
        tail: tail.tokens,
        total: estimateTokens(headerMarkdown),
      },
    },
  };

  if (outputDir) {
    const artifact = writeHeaderArtifact(outputDir, now, rendered);
    rendered.headerPath = artifact.path;
    rendered.headerSafeTs = artifact.safeTs;
    rendered.headerConflict = artifact.conflict === true;
  }

  log.debug('renderSessionHeader', () => ({
    openingMode: opening.mode,
    stmTokens: stm.tokens,
    stmDropped: stm.dropped,
    tailTurnsIncluded: tail.turnsIncluded,
  }));

  return rendered;
}

/* ------------------------------------------------------------------ */
/* header.md artifact                                                  */
/* ------------------------------------------------------------------ */

let tempCounter = 0;

function atomicWriteText(targetPath, text) {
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
    fs.renameSync(tempPath, resolved);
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

/**
 * Atomically write the rendered header to `<outputDir>/<safeTs>/header.md`.
 * `ts` may be ISO-8601 or epoch milliseconds; colons and dots are replaced so
 * the directory name is portable on Windows.
 *
 * Same millisecond + byte-identical content stays idempotent. Same millisecond
 * but different content must never silently replace the earlier audit copy:
 * both are preserved in the same `header.md`, separated by an explicit audit
 * notice, and the result carries `conflict: true`. (The 5-B2 contract requires
 * the two renders to share one path, so the copy is appended, not diverted to
 * a sibling file.)
 */
const AUDIT_CONFLICT_NOTICE =
  '\n> 审计副本：同一毫秒内的另一次渲染（内容不同），已追加保留，未覆盖前一份。\n';

export function writeHeaderArtifact(outputDir, ts, rendered) {
  if (typeof outputDir !== 'string' || !outputDir) {
    throw new TypeError('writeHeaderArtifact: outputDir must be a non-empty string');
  }
  const ms = typeof ts === 'object' && ts !== null ? ts.ts : ts;
  const iso = toIso(parseTimestamp(ms, 'header ts'));
  const safeTs = iso.replace(/[:.]/g, '-');
  const markdown =
    typeof rendered === 'string'
      ? rendered
      : rendered && typeof rendered.headerMarkdown === 'string'
        ? rendered.headerMarkdown
        : null;
  if (markdown === null) {
    throw new TypeError('writeHeaderArtifact: rendered.headerMarkdown is required');
  }

  const dir = path.join(path.resolve(outputDir), safeTs);
  const file = path.join(dir, 'header.md');

  let existing = null;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }

  if (existing !== null && existing === markdown) {
    return { path: file, dir, safeTs, bytes: Buffer.byteLength(markdown, 'utf8'), conflict: false };
  }

  if (existing !== null) {
    const combined = `${existing.replace(/\n*$/, '\n')}${AUDIT_CONFLICT_NOTICE}${markdown}`;
    const written = atomicWriteText(file, combined);
    return {
      path: written.path,
      dir,
      safeTs,
      bytes: written.bytes,
      conflict: true,
      contentHash: crypto.createHash('sha256').update(markdown, 'utf8').digest('hex').slice(0, 8),
    };
  }

  const written = atomicWriteText(file, markdown);
  return { path: written.path, dir, safeTs, bytes: written.bytes, conflict: false };
}

export const OPENING_MODES = Object.freeze(['fresh', 'continue', 'light_pickup', 'natural_reentry', 'new_day']);
