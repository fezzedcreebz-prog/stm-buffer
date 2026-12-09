/**
 * stm-buffer — render / distill / CLI acceptance tests (zero dependencies).
 *
 * Run: node tests/test-render-cli.mjs
 * All fixtures are neutral invented data. Every temp directory lives under
 * os.tmpdir() and is removed in `finally`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as lib from '../src/index.mjs';
import { resolveConfig } from '../src/config.mjs';
import { appendEvent, readEvents } from '../src/log.mjs';
import { deriveState } from '../src/state.mjs';
import { distillAndAppend, distillContext, heuristicDistill, DISTILL_SYSTEM_PROMPT } from '../src/distill.mjs';
import {
  buildStmBlock,
  estimateTokens,
  openingModeFor,
  renderSessionHeader,
  writeHeaderArtifact,
} from '../src/render.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

let assertionCount = 0;
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function eq(actual, expected, message) {
  assertionCount += 1;
  assert.deepStrictEqual(actual, expected, message);
}

function ok(value, message) {
  assertionCount += 1;
  assert.ok(value, message);
}

function includes(haystack, needle, message) {
  assertionCount += 1;
  assert.ok(String(haystack).includes(needle), message || `expected to include ${needle}`);
}

function excludes(haystack, needle, message) {
  assertionCount += 1;
  assert.ok(!String(haystack).includes(needle), message || `expected NOT to include ${needle}`);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeState(overrides = {}) {
  return {
    schema_version: 1,
    her_mood: '平静',
    my_state: '稳定回应',
    tone: '温和',
    threads: [],
    tension: '',
    body_context: '',
    last_exchange: '好',
    pending_intent: '',
    ttl: { rotations: 5, clockHours: 48 },
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  return resolveConfig(overrides);
}

/* ------------------------------------------------------------------ */
/* 1. four opening modes: boundaries are inclusive at the lower edge   */
/* ------------------------------------------------------------------ */

test('opening modes: <5m continue, 5m-2h light, 2h-8h reentry, 8h+ new_day, no history fresh', () => {
  const events = [{ type: 'turn', ts: T0, role: 'user', text: 'hi', session_id: 's' }];
  const cases = [
    [0, 'continue'],
    [5 * MINUTE - 1, 'continue'],
    [5 * MINUTE, 'light_pickup'],
    [2 * HOUR - 1, 'light_pickup'],
    [2 * HOUR, 'natural_reentry'],
    [8 * HOUR - 1, 'natural_reentry'],
    [8 * HOUR, 'new_day'],
    [24 * HOUR, 'new_day'],
  ];
  for (const [delta, mode] of cases) {
    const rendered = renderSessionHeader({
      events,
      config: makeConfig({ shadowMode: false }),
      nowMs: T0 + delta,
    });
    eq(rendered.opening.mode, mode, `elapsed ${delta}ms should be ${mode}`);
    ok(rendered.opening.tokens <= 50, 'opening line stays inside the elapsed budget');
  }

  eq(openingModeFor(null), 'fresh');
  eq(openingModeFor(-1), 'fresh');
  const fresh = renderSessionHeader({ events: [], config: makeConfig({ shadowMode: false }), nowMs: T0 });
  eq(fresh.opening.mode, 'fresh');
  includes(fresh.headerMarkdown, '没有可用的历史时间', 'fresh opening is explicit');
});

/* ------------------------------------------------------------------ */
/* 2. deterministic token estimate                                     */
/* ------------------------------------------------------------------ */

test('token estimate: deterministic, empty=0, CJK denser than Latin', () => {
  eq(estimateTokens(''), 0);
  eq(estimateTokens(null), 0);
  eq(estimateTokens('你好世界'), estimateTokens('你好世界'), 'same input, same estimate');
  ok(estimateTokens('你好世界') > 0);
  const chinese = '这是一段中文内容'.repeat(10);
  const latin = 'a'.repeat(chinese.length);
  ok(estimateTokens(chinese) > estimateTokens(latin), 'CJK is estimated denser than Latin');
});

/* ------------------------------------------------------------------ */
/* 3. hard 400-token style trimming: strict order, whole fields only  */
/* ------------------------------------------------------------------ */

function trimmingFixture() {
  const state = makeState({
    her_mood: 'MOOD-PROTECTED 有点累但稳',
    my_state: 'MY-STATE-UNIQUE 放慢节奏，先接住情绪',
    tone: { label: 'TONE-UNIQUE 温和稳定', ttlRotations: 2 },
    threads: [
      {
        id: 'th-t1',
        topic: 'THREAD-ONE 下周的搬家计划还没定，房东那边一直没回我',
        status: 'open',
        heat: 0.95,
        updatedAt: T0,
      },
      {
        id: 'th-t2',
        topic: 'THREAD-TWO 周末想去看一场电影，但还没选好片子',
        status: 'open',
        heat: 0.75,
        updatedAt: T0,
      },
      {
        id: 'th-t3',
        topic: 'THREAD-THREE 她今天下雨跑了一天，身体有点累',
        status: 'open',
        heat: 0.55,
        updatedAt: T0,
      },
      {
        id: 'th-t4',
        topic: 'THREAD-FOUR 房东一直没有回复，搬家日期悬着',
        status: 'open',
        heat: 0.35,
        updatedAt: T0,
      },
    ],
    tension: 'TENSION-PROTECTED 房东一直没回复',
    body_context: 'BODY-UNIQUE 今天下雨跑了一天，身体很累，需要先休息。'.repeat(24),
    last_exchange: 'LAST-EXCHANGE-PROTECTED 她：有点烦，今天还下雨。',
    pending_intent: 'PENDING-PROTECTED 等房东回复后确认搬家日期',
  });

  const events = [
    { type: 'distill', ts: T0, session_id: 's', state },
    { type: 'pin_add', ts: T0 - 5000, id: 'p1', text: 'PIN-PROTECTED-A 别催她' },
    { type: 'pin_add', ts: T0 - 4000, id: 'p2', text: 'PIN-PROTECTED-B 记住搬家' },
    { type: 'turn', ts: T0 + 1000, role: 'user', text: '有点烦', session_id: 's' },
  ];
  const config = makeConfig({});
  const view = deriveState(events, T0 + 2000, config);
  return { view, config, state, events };
}

test('STM trimming: lowest-heat threads -> body_context -> my_state -> tone, whole fields only', () => {
  const { view, events } = trimmingFixture();
  const expectedOrder = [
    'threads:th-t4',
    'threads:th-t3',
    'threads:th-t2',
    'threads:th-t1',
    'body_context',
    'my_state',
    'tone',
  ];
  const full = buildStmBlock(view, { stm: 100000 });
  eq(full.dropped, [], 'a huge budget drops nothing');
  ok(full.tokens > 0);
  ok(full.text.indexOf('PIN-PROTECTED-A') < full.text.indexOf('her_mood'), 'pins lead the STM block');

  let lastLength = -1;
  for (let budget = full.tokens; budget >= 0; budget -= 1) {
    const block = buildStmBlock(view, { stm: budget });
    if (block.dropped.length !== lastLength) {
      lastLength = block.dropped.length;
      eq(block.dropped, expectedOrder.slice(0, lastLength), `budget ${budget}: drop order`);

      includes(block.text, 'PIN-PROTECTED-A', 'pin A survives every budget');
      includes(block.text, 'PIN-PROTECTED-B', 'pin B survives every budget');
      includes(block.text, 'MOOD-PROTECTED', 'her_mood is never dropped');
      includes(block.text, 'LAST-EXCHANGE-PROTECTED', 'last_exchange is never dropped');
      includes(block.text, 'PENDING-PROTECTED', 'pending_intent is never dropped');

      for (const thread of block.fields.threads) {
        includes(block.text, thread.topic, 'a surviving thread is present in full');
      }
      for (const topic of [
        'THREAD-ONE',
        'THREAD-TWO',
        'THREAD-THREE',
        'THREAD-FOUR',
      ]) {
        const live = block.fields.threads.some((thread) => thread.topic.includes(topic));
        if (!live) excludes(block.text, topic, `${topic} is dropped whole, never partially kept`);
      }
      ok(!block.text.includes('…THREAD'), 'no half-truncated thread marker');
    }
  }

  const empty = buildStmBlock(view, { stm: 0 });
  eq(empty.dropped, expectedOrder, 'a zero budget drops every eligible field in the strict order');
  eq(empty.fields.body_context, null);
  eq(empty.fields.my_state, null);
  eq(empty.fields.tone, null);
  ok(empty.fields.her_mood, 'her_mood still present');
  eq(empty.fields.last_exchange, 'LAST-EXCHANGE-PROTECTED 她：有点烦，今天还下雨。');
  eq(empty.fields.pending_intent, 'PENDING-PROTECTED 等房东回复后确认搬家日期');
  ok(empty.budgetOverflow, 'mandatory-only overflow is explicitly flagged');
  ok(empty.text.includes('PIN-PROTECTED-A'), 'pins survive a zero budget');
  ok(empty.tokens > 0);

  const at400 = buildStmBlock(view, { stm: 400 });
  eq(at400.dropped, expectedOrder.slice(0, at400.dropped.length), '400-token default keeps the same order');
  ok(at400.dropped.length > 0, 'the default 400-token budget really does force whole-field drops');
  ok(at400.tokens <= 400 || at400.budgetOverflow, 'either it fits, or overflow is flagged');
  includes(at400.text, 'MOOD-PROTECTED');

  const defaultRender = renderSessionHeader({
    events,
    config: makeConfig({ shadowMode: false }),
    nowMs: T0 + 2000,
  });
  eq(
    defaultRender.stm.dropped,
    expectedOrder.slice(0, defaultRender.stm.dropped.length),
    'renderSessionHeader applies the same order at the default budget',
  );
  ok(defaultRender.stm.dropped.length > 0);
  includes(defaultRender.headerMarkdown, 'PIN-PROTECTED-A');
  includes(defaultRender.headerMarkdown, '冲突覆盖原则');
  ok(defaultRender.meta.budgets.stm === 400);
});

/* ------------------------------------------------------------------ */
/* 4. distill retries, schema rejection, graceful degradation          */
/* ------------------------------------------------------------------ */

test('distill retries with backoff, then refuses invalid schema without throwing', async () => {
  const turns = [{ role: 'user', text: '今天很开心。' }];
  const config = makeConfig({ distill: { driver: 'heuristic', maxRetries: 2 } });

  let calls = 0;
  const delays = [];
  const failing = async () => {
    calls += 1;
    throw new Error('boom');
  };
  const failed = await distillContext({
    sid: 's',
    turns,
    nowMs: T0,
    config,
    driver: failing,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  eq(failed.ok, false);
  eq(failed.attempts, 3, 'maxRetries=2 means three attempts');
  eq(calls, 3);
  eq(delays.length, 2, 'backoff only between attempts');
  ok(delays[1] > delays[0], 'backoff grows');
  eq(failed.error.code, 'DISTILL_FAILED');
  eq(failed.error.errors.length, 3);

  const invalid = await distillContext({
    sid: 's',
    turns,
    nowMs: T0,
    config,
    driver: async () => '{"schema_version":1}',
    sleep: async () => {},
  });
  eq(invalid.ok, false, 'incomplete JSON is rejected');
  eq(invalid.attempts, 3);

  let attempt = 0;
  const flaky = async () => {
    attempt += 1;
    if (attempt < 3) throw new Error('temporary');
    return JSON.stringify(heuristicDistill({ sid: 's', turns, nowMs: T0, config }));
  };
  const recovered = await distillContext({
    sid: 's',
    turns,
    nowMs: T0,
    config,
    driver: flaky,
    sleep: async () => {},
  });
  eq(recovered.ok, true);
  eq(recovered.attempts, 3);
  eq(recovered.state.her_mood, '愉快');
});

test('distill failure degrades to last good snapshot + raw tail, never crashes', async () => {
  const dir = tempDir('stm-degrade-');
  try {
    const logPath = path.join(dir, 'events.jsonl');
    const storePath = path.join(dir, 'stm.json');
    const config = makeConfig({ distill: { maxRetries: 1 }, budgets: { tail: 800 } });

    const oldState = makeState({ her_mood: '旧快照心情', last_exchange: '旧快照最后一句' });
    appendEvent(logPath, { type: 'session_start', ts: iso(T0), session_id: 's' });
    appendEvent(logPath, { type: 'turn', ts: iso(T0 + MINUTE), role: 'user', text: '旧对话', session_id: 's' });
    appendEvent(logPath, { type: 'distill', ts: iso(T0 + 3 * MINUTE), session_id: 's', state: oldState });
    const finalText = '崩溃前最后一句：这条必须完整保留，不能被半句截断。'.repeat(2);
    appendEvent(logPath, {
      type: 'turn',
      ts: iso(T0 + 10 * MINUTE),
      role: 'assistant',
      text: '崩溃前的回复',
      session_id: 's',
    });
    appendEvent(logPath, {
      type: 'turn',
      ts: iso(T0 + 11 * MINUTE),
      role: 'user',
      text: finalText,
      session_id: 's',
    });

    const before = readEvents(logPath).length;
    let calls = 0;
    const result = await distillAndAppend({
      logPath,
      storePath,
      sid: 's',
      turns: readEvents(logPath).filter((event) => event.type === 'turn').slice(-2),
      nowMs: T0 + 20 * MINUTE,
      config,
      driver: async () => {
        calls += 1;
        throw new Error('network down');
      },
      sleep: async () => {},
    });

    eq(result.ok, false);
    eq(result.phase, 'distill');
    eq(result.degraded, true);
    eq(calls, 2);
    eq(readEvents(logPath).length, before, 'a failed distill appends no event');
    ok(result.snapshot, 'the last good snapshot is returned');
    eq(result.snapshot.her_mood, '旧快照心情');
    eq(result.tailTurns.length, 2);

    const rendered = renderSessionHeader({
      events: readEvents(logPath),
      config,
      nowMs: T0 + 20 * MINUTE,
    });
    includes(rendered.headerMarkdown, '旧快照心情', 'old snapshot retained');
    includes(rendered.headerMarkdown, finalText, 'raw tail retained');
    eq(rendered.tail.turnsIncluded, 2);
    eq(rendered.meta.degraded, true);
    ok(rendered.meta.undistilledTurnCount >= 2);

    const tinyTail = renderSessionHeader({
      events: readEvents(logPath),
      config: makeConfig({ budgets: { tail: 1 } }),
      nowMs: T0 + 20 * MINUTE,
    });
    eq(tinyTail.tail.overflow, true, 'a single newest turn over budget is flagged');
    includes(tinyTail.tail.text, finalText, 'the newest whole turn is kept, never half-truncated');
    eq(tinyTail.tail.turnsIncluded, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('distillAndAppend writes stm.json atomically and keeps stm.last_good.json', async () => {
  const dir = tempDir('stm-store-');
  try {
    const logPath = path.join(dir, 'events.jsonl');
    const storePath = path.join(dir, 'stm.json');
    const config = makeConfig({});
    const first = await distillAndAppend({
      logPath,
      storePath,
      sid: 's',
      turns: [{ role: 'user', text: '今天很开心。' }],
      nowMs: T0,
      config,
    });
    eq(first.ok, true);
    ok(fs.existsSync(storePath));
    const primary1 = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    eq(primary1.snapshot.her_mood, '愉快');

    const second = await distillAndAppend({
      logPath,
      storePath,
      sid: 's',
      turns: [{ role: 'user', text: '今天有点难过。' }],
      nowMs: T0 + HOUR,
      config,
    });
    eq(second.ok, true);
    eq(second.store.backedUp, true);

    const backupPath = path.join(dir, config.storage.backupFile);
    ok(fs.existsSync(backupPath), 'last_good exists after the second write');
    const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    const primary2 = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    eq(backup.snapshot.her_mood, '愉快', 'backup keeps the previous valid view');
    eq(primary2.snapshot.her_mood, '低落', 'primary holds the newest view');
    eq(readEvents(logPath).filter((event) => event.type === 'distill').length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 5. drivers: openai-compat via injected fetch, claude-cli via runner */
/* ------------------------------------------------------------------ */

test('openai-compat driver sends the expected request and parses fenced JSON', async () => {
  const envKey = 'STM_TEST_API_KEY';
  const old = process.env[envKey];
  process.env[envKey] = 'test-key-not-real';
  try {
    const turns = [{ role: 'user', text: '今天很开心。' }];
    const config = makeConfig({
      distill: {
        driver: 'openai-compat',
        baseUrl: 'https://example.invalid/v1/',
        model: 'demo-model',
        apiKeyEnv: envKey,
        maxRetries: 0,
      },
    });
    const payload = heuristicDistill({ sid: 's', turns, nowMs: T0, config });
    const calls = [];
    const fetcher = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: `\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`` } }] };
        },
      };
    };
    const result = await distillContext({ sid: 's', turns, nowMs: T0, config, fetcher });
    eq(result.ok, true);
    eq(calls.length, 1);
    eq(calls[0].url, 'https://example.invalid/v1/chat/completions');
    eq(calls[0].init.headers.authorization, 'Bearer test-key-not-real');
    const body = JSON.parse(calls[0].init.body);
    eq(body.model, 'demo-model');
    eq(body.response_format, { type: 'json_object' });
    eq(body.messages.length, 2);
    includes(body.messages[0].content, 'pending_intent', 'system prompt states the hard rules');

    let count = 0;
    const flakyFetcher = async () => {
      count += 1;
      if (count === 1) {
        return { ok: false, status: 500, async text() { return 'server down'; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content: JSON.stringify(payload) } }] };
        },
      };
    };
    const retried = await distillContext({
      sid: 's',
      turns,
      nowMs: T0,
      config: makeConfig({ ...config, distill: { ...config.distill, maxRetries: 1 } }),
      fetcher: flakyFetcher,
      sleep: async () => {},
    });
    eq(retried.ok, true);
    eq(retried.attempts, 2);
  } finally {
    if (old === undefined) delete process.env[envKey];
    else process.env[envKey] = old;
  }
});

test('claude-cli driver uses -p --output-format json --model and parses the wrapper', async () => {
  const turns = [{ role: 'user', text: '今天很开心。' }];
  const config = makeConfig({ distill: { driver: 'claude-cli', model: '', maxRetries: 0 } });
  const payload = heuristicDistill({ sid: 's', turns, nowMs: T0, config });
  let captured = null;
  const runner = async (request) => {
    captured = request;
    return {
      code: 0,
      stdout: JSON.stringify({ type: 'result', result: JSON.stringify(payload) }),
      stderr: '',
    };
  };
  const result = await distillContext({ sid: 's', turns, nowMs: T0, config, runner });
  eq(result.ok, true);
  eq(result.source, 'claude-cli');
  eq(captured.command, 'claude');
  eq(captured.args, ['-p', '--output-format', 'json', '--model', 'claude-sonnet-4-6']);
  includes(captured.input, DISTILL_SYSTEM_PROMPT);
  includes(captured.input, '今天很开心');

  const bad = await distillContext({
    sid: 's',
    turns,
    nowMs: T0,
    config,
    runner: async () => ({ code: 2, stdout: '', stderr: 'not signed in' }),
  });
  eq(bad.ok, false);
  eq(bad.error.errors[0].code, 'CLI_ERROR');
});

/* ------------------------------------------------------------------ */
/* 6. shadow mode + header.md artifact                                 */
/* ------------------------------------------------------------------ */

test('shadow mode injects "" but still writes header.md; free mode injects markdown', () => {
  const dir = tempDir('stm-header-');
  try {
    const events = [
      { type: 'distill', ts: T0, session_id: 's', state: makeState({ her_mood: '稳定的心情' }) },
      { type: 'pin_add', ts: T0 + 1, id: 'p1', text: 'PIN-HEADER 永远置顶' },
      { type: 'turn', ts: T0 + 2, role: 'user', text: '你好', session_id: 's' },
    ];
    const now = T0 + 10 * MINUTE;
    const shadow = renderSessionHeader({
      events,
      config: makeConfig({ shadowMode: true }),
      nowMs: now,
      outputDir: path.join(dir, 'headers'),
    });
    eq(shadow.shadowMode, true);
    eq(shadow.injectText, '', 'shadow mode injects nothing');
    ok(shadow.headerMarkdown.length > 0);
    includes(shadow.headerMarkdown, 'PIN-HEADER');
    ok(shadow.headerPath, 'header artifact path returned');
    ok(fs.existsSync(shadow.headerPath), 'header.md exists on disk');
    eq(fs.readFileSync(shadow.headerPath, 'utf8'), shadow.headerMarkdown);
    includes(shadow.headerPath, '2026-01-01T00-10-00-000Z', 'safe directory name has no colons');
    eq(fs.readdirSync(path.dirname(shadow.headerPath)), ['header.md'], 'no temp file left behind');

    const free = renderSessionHeader({
      events,
      config: makeConfig({ shadowMode: false }),
      nowMs: now,
      outputDir: path.join(dir, 'headers'),
    });
    eq(free.shadowMode, false);
    eq(free.injectText, free.headerMarkdown, 'free mode injects the rendered markdown');

    const raw = writeHeaderArtifact(path.join(dir, 'raw'), T0, '# raw header\n');
    eq(fs.readFileSync(raw.path, 'utf8'), '# raw header\n');
    includes(raw.safeTs, '2026-01-01T00-00-00-000Z');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 7. public surface                                                   */
/* ------------------------------------------------------------------ */

test('index.mjs exposes the 1A + 1B public surface', () => {
  const names = [
    'validateEvent',
    'deriveState',
    'atomicWriteJson',
    'distillContext',
    'distillAndAppend',
    'heuristicDistill',
    'renderSessionHeader',
    'writeHeaderArtifact',
    'estimateTokens',
    'openingModeFor',
  ];
  for (const name of names) ok(typeof lib[name] !== 'undefined', `index exports ${name}`);
  eq(lib.SCHEMA_VERSION, 1);
});

/* ------------------------------------------------------------------ */
/* 8. CLI end-to-end: capture -> pin -> crash -> session-start -> unpin*/
/* ------------------------------------------------------------------ */

let cliTempCounter = 0;

function runCli(args, dataDir, configPath) {
  // Redirect the child's stdio to files instead of pipes: this keeps the CLI
  // fully end-to-end while staying within constrained sandboxes that refuse
  // named-pipe stdio.
  cliTempCounter += 1;
  const outFile = path.join(os.tmpdir(), `stm-cli-out-${process.pid}-${cliTempCounter}.log`);
  const errFile = path.join(os.tmpdir(), `stm-cli-err-${process.pid}-${cliTempCounter}.log`);
  const outFd = fs.openSync(outFile, 'w');
  const errFd = fs.openSync(errFile, 'w');
  let result;
  try {
    result = spawnSync(
      process.execPath,
      [path.join(ROOT, 'src', 'cli.mjs'), ...args, '--data-dir', dataDir, '--config', configPath, '--json'],
      { cwd: ROOT, stdio: ['ignore', outFd, errFd], timeout: 120000 },
    );
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = String(fs.readFileSync(outFile, 'utf8')).trim();
  const stderr = String(fs.readFileSync(errFile, 'utf8')).trim();
  fs.rmSync(outFile, { force: true });
  fs.rmSync(errFile, { force: true });
  let json = null;
  try {
    json = JSON.parse(stdout.split(/\r?\n/).pop());
  } catch {
    json = null;
  }
  return {
    code: result.status,
    signal: result.signal || null,
    spawnError: result.error ? result.error.code : null,
    stdout,
    stderr,
    json,
  };
}

function captureTrio(run, sid, startMs) {
  const turns = [
    ['user', '搬家计划还没定，房东还没回复。', startMs],
    ['assistant', '我们先把能定的定下来，房东那边一起等。', startMs + MINUTE],
    ['user', '有点累，那我先列个清单？', startMs + 2 * MINUTE],
  ];
  for (const [role, text, ts] of turns) {
    run(['capture', '--sid', sid, '--role', role, '--text', text, '--ts', iso(ts)]);
  }
}

test('CLI end-to-end: crash catch-up, /pin top, sweep promote, unpin, shadow', () => {
  const dir = tempDir('stm-cli-');
  try {
    const dataDir = path.join(dir, 'data');
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        shadowMode: true,
        distill: { driver: 'heuristic' },
        budgets: { stm: 400, elapsed: 50, ob: 1500, tail: 800 },
      }),
      'utf8',
    );
    const run = (args) => {
      const result = runCli(args, dataDir, configPath);
      if (result.code !== 0) {
        throw new Error(`CLI ${args.join(' ')} exited ${result.code}: ${result.stderr} ${result.stdout}`);
      }
      ok(result.json, `CLI ${args[0]} returned JSON`);
      return result.json;
    };

    captureTrio(run, 'A', T0);
    eq(run(['session-end', '--sid', 'A', '--now', iso(T0 + 3 * MINUTE)]).ok, true);
    const firstDistill = run(['distill', '--sid', 'A', '--now', iso(T0 + 4 * MINUTE)]);
    eq(firstDistill.ok, true);
    ok(firstDistill.snapshot.threads >= 1);

    captureTrio(run, 'B', T0 + 1 * HOUR);
    captureTrio(run, 'C', T0 + 2 * HOUR);
    captureTrio(run, 'D', T0 + 3 * HOUR);

    const pin = run([
      'pin',
      '--text',
      'PIN-E2E 她下周要搬家，房东还没回复；别催她。',
      '--id',
      'pin-e2e',
      '--now',
      iso(T0 + 3 * HOUR + 30 * MINUTE),
    ]);
    eq(pin.ok, true);

    // Session E crashes: turns exist, no session-end.
    captureTrio(run, 'E', T0 + 4 * HOUR);

    const started = run(['session-start', '--sid', 'E', '--now', iso(T0 + 10 * HOUR)]);
    eq(started.ok, true);
    eq(started.catchup.needed, true, 'crash is detected');
    eq(started.catchup.attempted, true);
    eq(started.catchup.ok, true);
    ok(started.catchup.attempts >= 1);
    ok(started.sweep.written >= 1, 'a surviving open thread is promoted');
    ok(started.sweep.actions.some((action) => action.action === 'promote'));
    eq(started.render.shadowMode, true);
    eq(started.render.injectText, '');
    eq(started.opening.mode, 'natural_reentry');
    ok(started.headerPath && fs.existsSync(started.headerPath));

    const header = fs.readFileSync(started.headerPath, 'utf8');
    includes(header, 'PIN-E2E', 'pin appears at session start');
    includes(header, '冲突覆盖原则', 'conflict override guardrail is in the header');
    const pinAt = header.indexOf('PIN-E2E');
    const moodAt = header.indexOf('her_mood');
    ok(pinAt >= 0 && pinAt < moodAt, 'pin is above model inference');

    const unpin = run(['unpin', '--id', 'pin-e2e', '--now', iso(T0 + 10 * HOUR + 5 * MINUTE)]);
    eq(unpin.ok, true);

    const rendered = run(['render', '--now', iso(T0 + 10 * HOUR + 10 * MINUTE)]);
    eq(rendered.shadowMode, true);
    eq(rendered.injectText, '');
    ok(rendered.headerPath && fs.existsSync(rendered.headerPath));
    const afterUnpin = fs.readFileSync(rendered.headerPath, 'utf8');
    excludes(afterUnpin, 'PIN-E2E', 'unpin removes the pin from the rendered header');

    const events = readEvents(path.join(dataDir, 'events.jsonl'));
    const count = (type) => events.filter((event) => event.type === type).length;
    eq(count('turn'), 15);
    ok(count('distill') >= 2, 'first distill plus crash catch-up');
    ok(count('promote') >= 1, 'sweep wrote a promote event');
    eq(count('pin_add'), 1);
    eq(count('pin_remove'), 1);
    eq(count('session_end'), 1);

    const secondSweep = run(['sweep', '--now', iso(T0 + 10 * HOUR + 15 * MINUTE)]);
    eq(secondSweep.planned, 0, 'sweep is idempotent');
    eq(secondSweep.written, 0);

    // Shadow off: the same render now injects the header Markdown.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ shadowMode: false, distill: { driver: 'heuristic' } }),
      'utf8',
    );
    const free = run(['render', '--now', iso(T0 + 10 * HOUR + 20 * MINUTE)]);
    eq(free.shadowMode, false);
    ok(free.injectText.length > 0, 'free mode injects text');
    eq(free.injectText, free.headerMarkdown);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* runner                                                              */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures = [];

for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL - ${name}`);
    console.error(error && error.stack ? error.stack : error);
  }
}

console.log(`\n${passed}/${tests.length} test groups passed, ${assertionCount} assertions`);

if (failures.length > 0) {
  console.error(`\n${failures.length} group(s) failed`);
  process.exitCode = 1;
}
