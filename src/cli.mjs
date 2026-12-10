/**
 * STM Buffer — thin CLI (zero dependencies).
 *
 *   node src/cli.mjs capture --sid s1 --role user --text "..." [--ts ISO]
 *   node src/cli.mjs pin --text "..." [--id p1]
 *   node src/cli.mjs unpin --id p1
 *   node src/cli.mjs session-start --sid s1 [--now ISO]
 *   node src/cli.mjs session-end --sid s1 [--tokens N] [--distill]
 *   node src/cli.mjs distill --sid s1
 *   node src/cli.mjs sweep
 *   node src/cli.mjs render [--now ISO]
 *   node src/cli.mjs demo
 *
 * Global flags: `--data-dir <dir>`, `--config <path>`, `--json`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, resolveConfig } from './config.mjs';
import { appendEvent, readEvents } from './log.mjs';
import { deriveState, planConsolidation } from './state.mjs';
import { atomicWriteJson } from './store.mjs';
import { parseTimestamp, toIso, validateEvent } from './schema.mjs';
import { distillAndAppend } from './distill.mjs';
import { renderSessionHeader, writeHeaderArtifact } from './render.mjs';

export class CliError extends Error {
  constructor(message, code = 'CLI_ERROR') {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* argument parsing + context                                          */
/* ------------------------------------------------------------------ */

export function parseArgv(argv = []) {
  const flags = {};
  let command = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    if (arg.startsWith('--')) {
      const raw = arg.slice(2);
      const eq = raw.indexOf('=');
      let key;
      let value;
      if (eq >= 0) {
        key = raw.slice(0, eq);
        value = raw.slice(eq + 1);
      } else {
        key = raw;
        const next = argv[i + 1];
        if (next !== undefined && !String(next).startsWith('--')) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      if (!key) throw new CliError('empty flag name', 'USAGE');
      flags[key] = value;
    } else if (command === null) {
      command = arg;
    } else {
      throw new CliError(`unexpected argument "${arg}"`, 'USAGE');
    }
  }

  return { command, flags };
}

function isTrue(value) {
  return value === true || value === 'true' || value === '1';
}

function requireFlag(flags, name, { allowEmpty = false } = {}) {
  const value = flags[name];
  if (value === undefined || value === true || typeof value !== 'string') {
    throw new CliError(`--${name} is required`, 'USAGE');
  }
  if (!allowEmpty && value.length === 0) throw new CliError(`--${name} must not be empty`, 'USAGE');
  return value;
}

function parseWhen(flags, name = 'now', fallback = Date.now()) {
  const value = flags[name];
  if (value === undefined) return fallback;
  if (value === true || typeof value !== 'string') {
    throw new CliError(`--${name} needs an ISO-8601 timestamp`, 'USAGE');
  }
  return parseTimestamp(value, `--${name}`);
}

function parseTokenCount(flags) {
  const value = flags.tokens;
  if (value === undefined) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new CliError('--tokens must be a non-negative integer', 'USAGE');
  }
  return number;
}

export function loadContext(flags = {}, cwd = process.cwd()) {
  const base = path.resolve(cwd);
  const dataDir = path.resolve(
    base,
    typeof flags['data-dir'] === 'string'
      ? flags['data-dir']
      : process.env.STM_DATA_DIR || 'data',
  );
  const configPath =
    typeof flags.config === 'string' ? path.resolve(base, flags.config) : path.join(base, 'config.json');
  const config = loadConfig(configPath);

  return {
    dataDir,
    configPath,
    config,
    logPath: path.join(dataDir, 'events.jsonl'),
    storePath: path.join(dataDir, 'stm.json'),
    headerDir: path.join(dataDir, 'headers'),
  };
}

function materializeStore(ctx, nowMs, events) {
  const list = events || readEvents(ctx.logPath);
  const view = deriveState(list, nowMs, ctx.config);
  const backupPath = path.join(path.dirname(ctx.storePath), ctx.config.storage.backupFile);
  atomicWriteJson(ctx.storePath, view, { backupPath });
  return view;
}

function append(ctx, event) {
  validateEvent(event);
  appendEvent(ctx.logPath, event);
  return event;
}

function eventCount(ctx) {
  return readEvents(ctx.logPath).length;
}

/* ------------------------------------------------------------------ */
/* commands                                                            */
/* ------------------------------------------------------------------ */

export function runCapture(ctx, { sid, role, text, ts }) {
  if (!['user', 'assistant'].includes(role)) {
    throw new CliError('--role must be "user" or "assistant"', 'USAGE');
  }
  if (typeof text !== 'string' || !text.length) {
    throw new CliError('--text must not be empty', 'USAGE');
  }
  const nowMs = ts === undefined ? Date.now() : parseTimestamp(ts, '--ts');
  const event = append(ctx, {
    type: 'turn',
    ts: toIso(nowMs),
    session_id: sid,
    role,
    text,
  });
  materializeStore(ctx, nowMs);
  return {
    ok: true,
    command: 'capture',
    event,
    eventCount: eventCount(ctx),
    storePath: ctx.storePath,
  };
}

export function runPin(ctx, { text, id, nowMs = Date.now() }) {
  if (typeof text !== 'string' || !text.length) {
    throw new CliError('--text must not be empty', 'USAGE');
  }
  const event = { type: 'pin_add', ts: toIso(nowMs), text };
  if (id) event.id = id;
  append(ctx, event);
  materializeStore(ctx, nowMs);
  return { ok: true, command: 'pin', event, eventCount: eventCount(ctx) };
}

export function runUnpin(ctx, { id, text, nowMs = Date.now() }) {
  if (!id && !text) throw new CliError('unpin needs --id (or --text)', 'USAGE');
  const event = { type: 'pin_remove', ts: toIso(nowMs) };
  if (id) event.id = id;
  if (text) event.text = text;
  append(ctx, event);
  materializeStore(ctx, nowMs);
  return { ok: true, command: 'unpin', event, eventCount: eventCount(ctx) };
}

function planItemToEvent(item, nowIso) {
  if (item.action === 'promote') {
    return {
      type: 'promote',
      ts: nowIso,
      ...(item.thread_id ? { thread_id: item.thread_id } : {}),
      ...(item.topic ? { topic: item.topic } : {}),
      target: item.target || 'ob',
      reason: item.reason || '',
    };
  }
  if (item.action === 'settled') {
    return {
      type: 'settled',
      ts: nowIso,
      ...(item.thread_id ? { thread_id: item.thread_id } : {}),
      ...(item.topic ? { topic: item.topic } : {}),
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.entry_id ? { entry_id: item.entry_id } : {}),
      reason: item.reason || '',
    };
  }
  throw new CliError(`unknown consolidation action "${item.action}"`, 'INTERNAL');
}

export function runSweep(ctx, { nowMs = Date.now() } = {}) {
  const nowIso = toIso(nowMs);
  const events = readEvents(ctx.logPath);
  const plan = planConsolidation(events, nowMs, ctx.config);
  const actions = [];

  for (const item of plan) {
    const event = planItemToEvent(item, nowIso);
    append(ctx, event);
    actions.push({
      action: item.action,
      priority: item.priority,
      thread_id: item.thread_id || null,
      topic: item.topic || null,
      kind: item.kind || null,
      reason: item.reason || null,
    });
  }

  const view = materializeStore(ctx, nowMs);
  return {
    ok: true,
    command: 'sweep',
    now: nowIso,
    planned: plan.length,
    written: actions.length,
    actions,
    eventCount: events.length + actions.length,
    snapshotAt: view.snapshotAt,
  };
}

export async function runDistill(ctx, { sid, nowMs = Date.now() }) {
  const events = readEvents(ctx.logPath);
  const view = deriveState(events, nowMs, ctx.config);
  const turns = view.undistilledTurns;

  if (!turns.length) {
    return {
      ok: true,
      command: 'distill',
      sid,
      skipped: true,
      reason: 'no-undistilled-turns',
      undistilled: 0,
      attempts: 0,
    };
  }

  const previousSnapshot =
    view.snapshotAlive && view.snapshot
      ? { ...view.snapshot, threads: view.threads, snapshotAlive: true }
      : null;

  const result = await distillAndAppend({
    logPath: ctx.logPath,
    storePath: ctx.storePath,
    sid,
    turns,
    nowMs,
    config: ctx.config,
    previousSnapshot,
  });

  return {
    ok: result.ok,
    command: 'distill',
    sid,
    undistilled: turns.length,
    attempts: result.attempts,
    source: result.source || null,
    model: result.model || null,
    degraded: !result.ok,
    error: result.error || null,
    snapshot: result.ok
      ? {
          her_mood: result.view.snapshot.her_mood,
          last_exchange: result.view.snapshot.last_exchange,
          threads: result.view.snapshot.threads.length,
          snapshotAt: result.view.snapshotAt,
        }
      : result.snapshot
        ? {
            her_mood: result.snapshot.her_mood,
            last_exchange: result.snapshot.last_exchange,
            threads: Array.isArray(result.snapshot.threads) ? result.snapshot.threads.length : 0,
          }
        : null,
    tailTurns: Array.isArray(result.tailTurns) ? result.tailTurns.length : 0,
  };
}

function summarizeRender(rendered, { includeMarkdown = false } = {}) {
  return {
    ok: true,
    command: 'render',
    shadowMode: rendered.shadowMode,
    headerPath: rendered.headerPath || null,
    headerConflict: Boolean(rendered.headerConflict),
    opening: {
      mode: rendered.opening.mode,
      elapsedLabel: rendered.opening.elapsedLabel,
      line: rendered.opening.line,
    },
    stm: {
      tokens: rendered.stm.tokens,
      budget: rendered.stm.budget,
      dropped: rendered.stm.dropped,
      budgetOverflow: rendered.stm.budgetOverflow,
      pins: rendered.stm.pins,
    },
    tail: {
      turnsIncluded: rendered.tail.turnsIncluded,
      turnsDropped: rendered.tail.turnsDropped,
      overflow: rendered.tail.overflow,
    },
    meta: rendered.meta,
    injectText: rendered.injectText,
    ...(includeMarkdown ? { headerMarkdown: rendered.headerMarkdown } : {}),
  };
}

export function runRender(ctx, { nowMs = Date.now(), sid } = {}) {
  const events = readEvents(ctx.logPath);
  const rendered = renderSessionHeader({
    events,
    config: ctx.config,
    nowMs,
    outputDir: ctx.headerDir,
    sid,
  });
  return summarizeRender(rendered, { includeMarkdown: true });
}

/**
 * Iron Rule 06: one read at session open, catch up on undistilled turns, then
 * render + write header.md + sweep due promote/settled events.
 */
export async function runSessionStart(ctx, { sid, nowMs = Date.now() }) {
  const nowIso = toIso(nowMs);
  const openEvents = readEvents(ctx.logPath);
  const before = deriveState(openEvents, nowMs, ctx.config);

  const catchup = {
    needed: before.needsCatchupDistill,
    attempted: false,
    ok: null,
    attempts: 0,
    undistilledTurnCount: before.undistilledTurnCount,
    degraded: false,
    error: null,
    source: null,
    model: null,
  };

  if (before.needsCatchupDistill) {
    catchup.attempted = true;
    const previousSnapshot =
      before.snapshotAlive && before.snapshot
        ? { ...before.snapshot, threads: before.threads, snapshotAlive: true }
        : null;
    const result = await distillAndAppend({
      logPath: ctx.logPath,
      storePath: ctx.storePath,
      sid,
      turns: before.undistilledTurns,
      nowMs,
      config: ctx.config,
      previousSnapshot,
    });
    catchup.ok = result.ok;
    catchup.attempts = result.attempts;
    catchup.source = result.source || null;
    catchup.model = result.model || null;
    if (!result.ok) {
      catchup.degraded = true;
      catchup.error = result.error;
      catchup.snapshot = result.snapshot
        ? { her_mood: result.snapshot.her_mood, last_exchange: result.snapshot.last_exchange }
        : null;
      catchup.tailTurns = Array.isArray(result.tailTurns) ? result.tailTurns.length : 0;
    }
  }

  append(ctx, { type: 'session_start', ts: nowIso, session_id: sid });
  const events = readEvents(ctx.logPath);
  const rendered = renderSessionHeader({
    events,
    config: ctx.config,
    nowMs,
    outputDir: ctx.headerDir,
    sid,
  });
  // Render first (what the model sees at open), then settle due consolidation.
  const sweep = runSweep(ctx, { nowMs });

  return {
    ok: true,
    command: 'session-start',
    sid,
    now: nowIso,
    catchup,
    opening: {
      mode: rendered.opening.mode,
      elapsedLabel: rendered.opening.elapsedLabel,
      line: rendered.opening.line,
    },
    render: summarizeRender(rendered),
    sweep,
    headerPath: rendered.headerPath || null,
    eventCount: events.length + sweep.written,
  };
}

export async function runSessionEnd(ctx, { sid, tokens = null, distill = false, nowMs = Date.now() }) {
  let distillSummary = null;
  if (distill) {
    distillSummary = await runDistill(ctx, { sid, nowMs });
  }

  const event = { type: 'session_end', ts: toIso(nowMs), session_id: sid };
  if (tokens !== null) event.meta = { tokens };
  append(ctx, event);
  materializeStore(ctx, nowMs);

  return {
    ok: true,
    command: 'session-end',
    sid,
    tokens,
    distill: distillSummary,
    eventCount: eventCount(ctx),
  };
}

/* ------------------------------------------------------------------ */
/* offline demo                                                        */
/* ------------------------------------------------------------------ */

function demoThreads(base) {
  return Array.from({ length: 8 }, (_, index) => ({
    id: `th-demo-${index + 1}`,
    topic: `虚构线索 ${index + 1}：这是一条刻意写得很长的中性演示话题，用来触发整字段预算裁剪`,
    status: 'open',
    heat: Math.max(0.1, 0.9 - index * 0.1),
    updatedAt: base,
  }));
}

export async function runDemo() {
  const lines = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stm-buffer-demo-'));
  try {
    const base = Date.UTC(2026, 2, 1, 9, 0, 0);
    const config = resolveConfig({ shadowMode: true, distill: { driver: 'heuristic' } });
    const ctx = {
      dataDir: dir,
      config,
      logPath: path.join(dir, 'events.jsonl'),
      storePath: path.join(dir, 'stm.json'),
      headerDir: path.join(dir, 'headers'),
    };

    lines.push('============================================================');
    lines.push('STM Buffer 离线演示（全部虚构中性数据，零联网）');
    lines.push('============================================================');

    lines.push('');
    lines.push('## 1. 捕获原始对话（capture）');
    const turns = [
      { role: 'user', text: '下周的搬家计划还没定，房东那边也没回我。', ts: base },
      { role: 'assistant', text: '那我们先把能定的定下来，房东那边我陪你一起等消息。', ts: base + 60_000 },
      { role: 'user', text: '有点烦，今天还下雨，跑了一天很累。', ts: base + 120_000 },
      { role: 'assistant', text: '先歇一会儿，搬家清单我记着，等你缓过来再排。', ts: base + 180_000 },
    ];
    append(ctx, { type: 'session_start', ts: toIso(base), session_id: 'demo-crash' });
    for (const turn of turns) {
      append(ctx, {
        type: 'turn',
        ts: toIso(turn.ts),
        session_id: 'demo-crash',
        role: turn.role,
        text: turn.text,
      });
    }
    lines.push(`已写入 ${turns.length} 条 turn，故意不写 session-end，模拟崩溃。`);

    lines.push('');
    lines.push('## 2. 崩机补捞（session-start 读一次 → 按需 distill）');
    const started = await runSessionStart(ctx, { sid: 'demo-crash', nowMs: base + 20 * 60_000 });
    lines.push(`needsCatchupDistill=${started.catchup.needed}，distill ok=${started.catchup.ok}，attempts=${started.catchup.attempts}`);
    lines.push(`开场模式=${started.opening.mode}；sweep 写入 ${started.sweep.written} 条；header=${started.headerPath}`);

    lines.push('');
    lines.push('## 3. /pin 置顶（永远排在模型推断之前）');
    append(ctx, {
      type: 'pin_add',
      ts: toIso(base + 21 * 60_000),
      id: 'pin-demo',
      text: '她下周要搬家，房东还没回复；别催她。',
    });
    materializeStore(ctx, base + 21 * 60_000);
    const pinned = renderSessionHeader({
      events: readEvents(ctx.logPath),
      config,
      nowMs: base + 22 * 60_000,
      outputDir: ctx.headerDir,
      sid: 'demo-crash',
    });
    const pinAt = pinned.stm.text.indexOf('📌');
    const moodAt = pinned.stm.text.indexOf('her_mood');
    lines.push(pinned.stm.text.split('\n').slice(0, 5).join('\n'));
    lines.push(`置顶存在=${pinAt >= 0}，且在模型推断之前=${pinAt >= 0 && pinAt < moodAt}`);

    lines.push('');
    lines.push('## 4. 四档时间开场（只由 elapsed 决定）');
    const lastHer = base + 120_000;
    const offsets = [
      ['3 分钟', 3 * 60_000, 'continue'],
      ['1 小时', 60 * 60_000, 'light_pickup'],
      ['4 小时', 4 * 60 * 60_000, 'natural_reentry'],
      ['10 小时', 10 * 60 * 60_000, 'new_day'],
    ];
    for (const [label, offset, expected] of offsets) {
      const rendered = renderSessionHeader({
        events: readEvents(ctx.logPath),
        config,
        nowMs: lastHer + offset,
      });
      lines.push(`${label.padEnd(8)} → ${rendered.opening.mode}（预期 ${expected}）`);
    }

    lines.push('');
    lines.push('## 5. 预算裁剪：整字段丢弃，绝不半句截断（演示收紧到 160 tokens）');
    const syntheticState = {
      schema_version: 1,
      her_mood: '平静但有点疲惫',
      my_state: '放慢节奏，先接住情绪',
      tone: { label: '温和稳定', ttlRotations: 2 },
      threads: demoThreads(base),
      tension: '房东没有回复，搬家日期一直悬着',
      body_context: '今天下雨跑了一天，身体很累，需要先休息。'.repeat(6),
      last_exchange: '她：有点烦，今天还下雨，跑了一天很累。',
      pending_intent: '等房东回复后确认搬家日期',
      ttl: { rotations: 5, clockHours: 48 },
    };
    const syntheticEvents = [
      { type: 'distill', ts: base, session_id: 'demo-budget', state: syntheticState },
      { type: 'pin_add', ts: base + 1, id: 'pin-budget', text: '置顶内容也必须完整保留。' },
      { type: 'turn', ts: base + 2, session_id: 'demo-budget', role: 'user', text: '原始尾部也要保留。' },
    ];
    const tightConfig = resolveConfig({ shadowMode: true, budgets: { stm: 160 } });
    const budgeted = renderSessionHeader({
      events: syntheticEvents,
      config: tightConfig,
      nowMs: base + 5_000,
    });
    lines.push(`STM tokens=${budgeted.stm.tokens}/${budgeted.stm.budget}，dropped=${JSON.stringify(budgeted.stm.dropped)}`);
    lines.push(`budgetOverflow=${budgeted.stm.budgetOverflow}`);
    lines.push(
      `必保字段仍在：pin=${budgeted.stm.text.includes('置顶内容也必须完整保留')}, her_mood=${Boolean(budgeted.stm.fields.her_mood)}, last_exchange=${Boolean(budgeted.stm.fields.last_exchange)}, pending_intent=${Boolean(budgeted.stm.fields.pending_intent)}`,
    );

    lines.push('');
    lines.push('## 6. shadowMode 开关');
    const freeConfig = resolveConfig({ ...config, shadowMode: false });
    const shadowOn = renderSessionHeader({
      events: readEvents(ctx.logPath),
      config,
      nowMs: base + 22 * 60_000,
      outputDir: ctx.headerDir,
    });
    const shadowOff = renderSessionHeader({
      events: readEvents(ctx.logPath),
      config: freeConfig,
      nowMs: base + 22 * 60_000,
      outputDir: ctx.headerDir,
    });
    lines.push(`shadowMode=true：injectText 长度=${shadowOn.injectText.length}，header.md 仍写盘=${Boolean(shadowOn.headerPath)}`);
    lines.push(`shadowMode=false：injectText 长度=${shadowOff.injectText.length}`);
    lines.push(`header.md 已落盘（临时演示目录，结束后自动清理）：${shadowOn.headerPath}`);
    lines.push('');
    lines.push('演示结束；临时数据目录已在 finally 中清理。');

    return { ok: true, command: 'demo', text: lines.join('\n') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* text output + entry point                                           */
/* ------------------------------------------------------------------ */

function printUsage(stream = process.stdout) {
  stream.write(
    [
      'STM Buffer CLI',
      '',
      '用法：node src/cli.mjs <command> [flags]',
      '',
      '命令：',
      '  capture --sid <sid> --role <user|assistant> --text <text> [--ts <iso>]',
      '  pin --text <text> [--id <id>]',
      '  unpin --id <id> [--text <text>]',
      '  session-start --sid <sid> [--now <iso>]',
      '  session-end --sid <sid> [--tokens <n>] [--distill]',
      '  distill --sid <sid> [--now <iso>]',
      '  sweep [--now <iso>]',
      '  render [--now <iso>] [--sid <sid>]',
      '  demo',
      '',
      '全局：--data-dir <dir>  --config <path>  --json',
      '',
    ].join('\n'),
  );
}

function printText(result) {
  if (!result) return;
  switch (result.command) {
    case 'capture':
      console.log(`captured ${result.event.role} turn; events=${result.eventCount}`);
      break;
    case 'pin':
      console.log(`pinned${result.event.id ? ` [${result.event.id}]` : ''}; events=${result.eventCount}`);
      break;
    case 'unpin':
      console.log(`unpinned${result.event.id ? ` [${result.event.id}]` : ''}; events=${result.eventCount}`);
      break;
    case 'distill':
      if (result.skipped) {
        console.log('distill skipped: no undistilled turns');
      } else if (result.ok) {
        console.log(
          `distill ok: attempts=${result.attempts}, source=${result.source}, threads=${result.snapshot.threads}`,
        );
      } else {
        console.error(
          `distill degraded: ${result.error ? result.error.code : 'UNKNOWN'}; old snapshot kept; tail=${result.tailTurns}`,
        );
      }
      break;
    case 'sweep':
      console.log(`sweep: planned=${result.planned}, written=${result.written}`);
      for (const action of result.actions) {
        console.log(`  - ${action.action} ${action.topic || action.kind || action.thread_id || ''}`);
      }
      break;
    case 'session-start':
      console.log(
        `session-start ${result.sid}: catchup=${result.catchup.needed ? `yes(ok=${result.catchup.ok})` : 'no'}, opening=${result.opening.mode}, sweep=${result.sweep.written}`,
      );
      console.log(`shadowMode=${result.render.shadowMode}, header=${result.headerPath}`);
      break;
    case 'session-end':
      console.log(
        `session-end ${result.sid}: tokens=${result.tokens === null ? '-' : result.tokens}, distill=${result.distill ? (result.distill.ok ? 'ok' : 'degraded') : 'skipped'}`,
      );
      break;
    case 'render':
      process.stdout.write(result.headerMarkdown || result.injectText || '');
      break;
    case 'demo':
      console.log(result.text);
      break;
    default:
      console.log(JSON.stringify(result));
      break;
  }
}

/**
 * Entry point. Returns a process exit code instead of calling process.exit so
 * tests can import it if they need to.
 */
export async function main(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }

  const { command, flags } = parsed;
  if (!command || isTrue(flags.help)) {
    printUsage(stdout);
    return command ? 0 : 2;
  }

  const json = isTrue(flags.json);
  let ctx;
  try {
    ctx = loadContext(flags, options.cwd || process.cwd());
  } catch (error) {
    if (json) stdout.write(`${JSON.stringify({ ok: false, command, error: { code: error.code || 'CONFIG_ERROR', message: error.message } })}\n`);
    else stderr.write(`config error: ${error.message}\n`);
    return 2;
  }

  try {
    let result;
    switch (command) {
      case 'capture':
        result = runCapture(ctx, {
          sid: requireFlag(flags, 'sid'),
          role: requireFlag(flags, 'role'),
          text: requireFlag(flags, 'text', { allowEmpty: false }),
          ts: flags.ts,
        });
        break;
      case 'pin':
        result = runPin(ctx, {
          text: requireFlag(flags, 'text'),
          id: typeof flags.id === 'string' ? flags.id : undefined,
          nowMs: parseWhen(flags, 'now'),
        });
        break;
      case 'unpin':
        result = runUnpin(ctx, {
          id: typeof flags.id === 'string' ? flags.id : undefined,
          text: typeof flags.text === 'string' ? flags.text : undefined,
          nowMs: parseWhen(flags, 'now'),
        });
        break;
      case 'session-start':
        result = await runSessionStart(ctx, {
          sid: requireFlag(flags, 'sid'),
          nowMs: parseWhen(flags, 'now'),
        });
        break;
      case 'session-end':
        result = await runSessionEnd(ctx, {
          sid: requireFlag(flags, 'sid'),
          tokens: parseTokenCount(flags),
          distill: isTrue(flags.distill),
          nowMs: parseWhen(flags, 'now'),
        });
        break;
      case 'distill':
        result = await runDistill(ctx, {
          sid: requireFlag(flags, 'sid'),
          nowMs: parseWhen(flags, 'now'),
        });
        break;
      case 'sweep':
        result = runSweep(ctx, { nowMs: parseWhen(flags, 'now') });
        break;
      case 'render':
        result = runRender(ctx, {
          nowMs: parseWhen(flags, 'now'),
          sid: typeof flags.sid === 'string' ? flags.sid : undefined,
        });
        break;
      case 'demo':
        result = await runDemo();
        break;
      default:
        throw new CliError(`unknown command "${command}"`, 'USAGE');
    }

    if (json) stdout.write(`${JSON.stringify(result)}\n`);
    else printText(result);
    return result && result.ok === false ? 1 : 0;
  } catch (error) {
    const payload = {
      ok: false,
      command,
      error: { code: error.code || 'CLI_ERROR', message: error.message },
    };
    if (json) stdout.write(`${JSON.stringify(payload)}\n`);
    else stderr.write(`error: ${error.message}\n`);
    return error instanceof CliError ? 2 : 1;
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error && error.stack ? error.stack : error);
      process.exitCode = 1;
    });
}
