/**
 * stm-buffer — core acceptance tests (zero dependencies).
 *
 * Run: node tests/test-core.mjs
 * All fixtures are neutral invented data and all temp files live under
 * os.tmpdir() and are removed in `finally`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SCHEMA_VERSION,
  parseTimestamp,
  validateEvent,
} from '../src/schema.mjs';
import { DEFAULT_CONFIG, loadConfig, resolveConfig } from '../src/config.mjs';
import { appendEvent, readEvents } from '../src/log.mjs';
import {
  activePins,
  alive,
  computeThreadHeat,
  countSubstantialSessions,
  deriveState,
  findUndistilledTurns,
  lastHerTurnTime,
  planConsolidation,
} from '../src/state.mjs';
import { atomicWriteJson, readViewWithFallback } from '../src/store.mjs';

const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
const HOUR = 60 * 60 * 1000;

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

function throwsCode(fn, code, message) {
  assertionCount += 1;
  assert.throws(fn, (error) => error && error.code === code, message);
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function assertDeepFrozen(value, label = 'value') {
  if (value === null || typeof value !== 'object') return;
  assertionCount += 1;
  assert.ok(Object.isFrozen(value), `${label} should be deeply frozen`);
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], `${label}.${key}`);
}

/* ------------------------------------------------------------------ */
/* fixtures                                                            */
/* ------------------------------------------------------------------ */

function makeState(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    her_mood: 'calm',
    my_state: 'steady',
    tone: 'warm',
    threads: [],
    tension: '',
    body_context: '',
    last_exchange: 'hello',
    pending_intent: '',
    ttl: { rotations: 5, clockHours: 48 },
    ...overrides,
  };
}

function distill(ts, stateOverrides = {}, extra = {}) {
  return { type: 'distill', ts, state: makeState(stateOverrides), ...extra };
}

function thread(id, topic, status = 'open', heat = 0.9, ts = T0) {
  return { id, topic, status, heat, updatedAt: ts };
}

function pushSession(events, startMs, id, turns = 3) {
  events.push({ type: 'session_start', ts: startMs, session_id: id });
  for (let i = 0; i < turns; i += 1) {
    events.push({
      type: 'turn',
      ts: startMs + 100 + i * 100,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `line ${i}`,
      session_id: id,
    });
  }
  events.push({ type: 'session_end', ts: startMs + 100 + turns * 100, session_id: id });
}

const CONFIG = resolveConfig({});

/* ------------------------------------------------------------------ */
/* 1. substantial sessions / TTL rotations                             */
/* ------------------------------------------------------------------ */

test('substantial sessions: short reconnects cost no TTL, >=3-turn sessions count', () => {
  const events = [];
  // Five 1–2 turn reconnects: noise, never a rotation.
  for (let i = 0; i < 5; i += 1) {
    const start = T0 + i * 100_000;
    events.push({ type: 'session_start', ts: start, session_id: `short-${i}` });
    const turns = 1 + (i % 2);
    for (let t = 0; t < turns; t += 1) {
      events.push({
        type: 'turn',
        ts: start + 100 + t * 100,
        role: 'user',
        text: 'short',
        session_id: `short-${i}`,
      });
    }
    events.push({ type: 'session_end', ts: start + 900, session_id: `short-${i}` });
  }

  eq(countSubstantialSessions(events, T0 - 1, { minTurns: 3 }), 0, 'short reconnects are not rotations');

  // A client that reuses one session_id across five 2-turn reconnects must not
  // be merged into one artificial 10-turn session.
  const reusedId = [];
  for (let i = 0; i < 5; i += 1) {
    pushSession(reusedId, T0 + i * 10_000, 'same-id', 2);
  }
  eq(
    countSubstantialSessions(reusedId, T0 - 1, { minTurns: 3 }),
    0,
    'reused session_id is segmented by session_start/session_end',
  );

  const substantialStart = T0 + 1_000_000;
  for (let s = 0; s < 3; s += 1) {
    pushSession(events, substantialStart + s * 100_000, `sub-${s}`, 3);
  }

  eq(countSubstantialSessions(events, T0 - 1, { minTurns: 3 }), 3, 'three substantial sessions');
  eq(
    countSubstantialSessions(events, substantialStart + 1_000, { minTurns: 3 }),
    2,
    'only sessions anchored after sinceMs count',
  );
  eq(
    countSubstantialSessions(events, substantialStart, { minTurns: 3 }),
    2,
    'the boundary session at exactly sinceMs is excluded',
  );
  eq(
    countSubstantialSessions(events, substantialStart + 200_000, { minTurns: 3 }),
    0,
    'nothing after the last anchor',
  );

  deepFreeze(events);
  eq(countSubstantialSessions(events, T0 - 1, { minTurns: 3 }), 3, 'works on deep-frozen events');
});

/* ------------------------------------------------------------------ */
/* 2. alive: monotone, no revival, terminal events bite                */
/* ------------------------------------------------------------------ */

test('alive is monotone and terminal entries never revive', () => {
  const entry = { id: 'entry-a', createdAt: T0, ttl: { rotations: 2, clockHours: 48 } };
  const events = [];

  ok(alive(entry, events, T0 + 1, CONFIG), 'fresh entry is alive');
  pushSession(events, T0 + 1_000, 'a-1', 3);
  ok(alive(entry, events, T0 + 2_000, CONFIG), 'one substantial session still alive');
  pushSession(events, T0 + 200_000, 'a-2', 3);
  ok(!alive(entry, events, T0 + 300_000, CONFIG), 'two substantial sessions exhaust rotations=2');
  pushSession(events, T0 + 400_000, 'a-3', 3);
  ok(!alive(entry, events, T0 + 500_000, CONFIG), 'still dead after a third session');

  const clockEntry = { id: 'entry-b', createdAt: T0, ttl: { rotations: 10, clockHours: 1 } };
  ok(alive(clockEntry, [], T0 + HOUR - 1, CONFIG), 'alive just before the clock runs out');
  ok(!alive(clockEntry, [], T0 + HOUR, CONFIG), 'dead exactly at the clock TTL');

  const settledEvents = [{ type: 'settled', ts: T0 + 500, entry_id: 'entry-c', reason: 'peace' }];
  ok(
    !alive({ id: 'entry-c', createdAt: T0, ttl: { rotations: 10, clockHours: 48 } }, settledEvents, T0 + 1_000, CONFIG),
    'settled entry is dead',
  );

  const promotedEvents = [{ type: 'promote', ts: T0 + 500, thread_id: 'entry-d', reason: 'moved to ob' }];
  ok(
    !alive({ id: 'entry-d', createdAt: T0, ttl: { rotations: 10, clockHours: 48 } }, promotedEvents, T0 + 1_000, CONFIG),
    'promoted entry is dead',
  );

  // Default TTL from config is used when the entry carries none.
  const bare = { id: 'bare', createdAt: T0 };
  ok(alive(bare, [], T0 + 1_000, CONFIG), 'bare entry uses config TTL');

  // Monotone sample sequence: once false, every later sample must be false.
  const mono = { id: 'mono', createdAt: T0, ttl: { rotations: 3, clockHours: 1 } };
  const monoEvents = [];
  let sawFalse = false;
  for (let i = 0; i < 5; i += 1) {
    if (i > 0) pushSession(monoEvents, T0 + i * 10_000, `m-${i}`, 3);
    const value = alive(mono, monoEvents, T0 + i * 10_000 + 1_000, CONFIG);
    if (!value) sawFalse = true;
    if (sawFalse) ok(!value, `alive must stay false at sample ${i}`);
    else ok(value, `alive before expiry at sample ${i}`);
  }
  ok(sawFalse, 'the entry eventually expired');
  ok(!alive(mono, monoEvents, T0 + 2 * HOUR, CONFIG), 'clock expiry keeps it dead');
});

/* ------------------------------------------------------------------ */
/* 3. elapsed strictly follows her own last message                    */
/* ------------------------------------------------------------------ */

test('elapsed follows her last message, not session_end/distill/session_start', () => {
  const events = [
    { type: 'turn', ts: T0 - 5_000, role: 'user', text: 'her first line', session_id: 's1' },
    { type: 'turn', ts: T0 - 4_000, role: 'assistant', text: 'reply', session_id: 's1' },
    { type: 'session_end', ts: T0 - 3_000, session_id: 's1' },
    distill(T0 - 2_000),
    { type: 'session_start', ts: T0 - 1_000, session_id: 's2' },
    { type: 'turn', ts: T0 - 900, role: 'assistant', text: 'came back', session_id: 's2' },
    { type: 'turn', ts: T0 - 800, role: 'system', text: 'system tick', session_id: 's2' },
  ];

  eq(lastHerTurnTime(events), T0 - 5_000, 'her last turn wins');
  const view = deriveState(events, T0, CONFIG);
  eq(view.lastHerTurnAt, T0 - 5_000);
  eq(view.elapsedMs, 5_000, 'later system events do not reset elapsed');
  eq(view.lastSessionEndAt, T0 - 3_000);

  eq(
    lastHerTurnTime([...events, { type: 'turn', ts: T0 - 100, role: 'her', text: 'hi' }], { herRole: 'her' }),
    T0 - 100,
    'custom herRole is supported',
  );
  eq(
    deriveState([{ type: 'turn', ts: T0, role: 'assistant', text: 'only bot' }], T0, CONFIG).elapsedMs,
    null,
    'no her turn means no elapsed value',
  );
});

/* ------------------------------------------------------------------ */
/* 4. crash recovery: catch-up distill without session_end             */
/* ------------------------------------------------------------------ */

test('crash recovery finds undistilled turns without any session_end', () => {
  const events = [distill(T0, { last_exchange: 'before crash' })];
  eq(deriveState(events, T0 + 10_000, CONFIG).needsCatchupDistill, false, 'nothing new yet');

  events.push({ type: 'session_start', ts: T0 + 1_000, session_id: 'crash-1' });
  events.push({ type: 'turn', ts: T0 + 2_000, role: 'user', text: 'u1', session_id: 'crash-1' });
  events.push({ type: 'turn', ts: T0 + 3_000, role: 'assistant', text: 'a1', session_id: 'crash-1' });

  ok(!events.some((event) => event.type === 'session_end'), 'no session_end was written');
  const pending = findUndistilledTurns(events);
  eq(pending.length, 2, 'both post-distill turns are found');
  eq(pending.map((event) => event.text), ['u1', 'a1']);
  const view = deriveState(events, T0 + 10_000, CONFIG);
  eq(view.undistilledTurnCount, 2);
  eq(view.needsCatchupDistill, true, 'catch-up distill is needed');

  events.push(distill(T0 + 4_000, { last_exchange: 'caught up' }));
  eq(findUndistilledTurns(events).length, 0, 'a new distill clears the catch-up flag');
  eq(deriveState(events, T0 + 10_000, CONFIG).needsCatchupDistill, false);

  const noDistill = [
    { type: 'turn', ts: T0 + 1, role: 'user', text: 'x' },
    { type: 'turn', ts: T0 + 2, role: 'assistant', text: 'y' },
  ];
  eq(findUndistilledTurns(noDistill).length, 2, 'with no distill at all, every turn is undistilled');
});

/* ------------------------------------------------------------------ */
/* 5. pins: sticky, explicit removal only                              */
/* ------------------------------------------------------------------ */

test('/pin list is sticky, TTL-independent, and only pin_remove removes', () => {
  const events = [
    { type: 'pin_add', ts: T0 + 100, id: 'p1', text: 'remember alpha' },
    { type: 'pin_add', ts: T0 + 200, id: 'p2', text: 'remember beta' },
    { type: 'pin_remove', ts: T0 + 300, id: 'p1' },
    { type: 'pin_add', ts: T0 + 400, id: 'p3', text: 'remember gamma' },
    { type: 'pin_add', ts: T0 + 500, text: 'no explicit id' },
  ];

  const pins = activePins(events);
  eq(pins.map((pin) => pin.id), ['p2', 'p3', 'pin-1']);
  eq(pins.map((pin) => pin.text), ['remember beta', 'remember gamma', 'no explicit id']);
  ok(Object.isFrozen(pins), 'pin list is frozen');

  const removedByText = activePins([
    ...events,
    { type: 'pin_remove', ts: T0 + 600, text: 'remember gamma' },
  ]);
  eq(removedByText.map((pin) => pin.id), ['p2', 'pin-1']);

  eq(
    activePins([...events, { type: 'pin_remove', ts: T0 + 700, id: 'does-not-exist' }]).length,
    3,
    'removing an unknown id is a no-op',
  );

  // Even with an expired snapshot, pins survive every TTL.
  const expired = [...events, distill(T0, { ttl: { rotations: 1, clockHours: 1 } })];
  const view = deriveState(expired, T0 + 1_000 * HOUR, CONFIG);
  eq(view.snapshotAlive, false, 'snapshot is long expired');
  eq(view.herPins.length, 3, 'pins do not decay with TTL');
});

/* ------------------------------------------------------------------ */
/* 6. pure deriveState / planConsolidation on deep-frozen inputs       */
/* ------------------------------------------------------------------ */

test('deriveState and planConsolidation are pure, frozen and idempotent', () => {
  const events = [
    distill(T0, {
      tone: { label: 'warm', expiresAt: T0 + 100_000 },
      threads: [
        thread('t-open', 'project-x', 'open', 1, T0),
        thread('t-peace', 'old-conflict', 'resolved', 0.8, T0),
      ],
    }),
  ];
  for (let s = 0; s < 3; s += 1) {
    pushSession(events, T0 + 1_000 + s * 100_000, `rot-${s}`, 3);
  }
  deepFreeze(events);
  const before = JSON.stringify(events);

  const viewA = deriveState(events, T0 + 500_000, CONFIG);
  const planA = planConsolidation(events, T0 + 500_000, CONFIG);
  const viewB = deriveState(events, T0 + 500_000, CONFIG);
  const planB = planConsolidation(events, T0 + 500_000, CONFIG);

  eq(JSON.stringify(events), before, 'inputs are byte-identical after both calls');
  eq(viewA, viewB, 'deriveState is deterministic');
  eq(planA, planB, 'planConsolidation is deterministic');
  assertDeepFrozen(viewA, 'view');
  assertDeepFrozen(planA, 'plan');

  eq(viewA.threads.map((item) => item.topic), ['project-x'], 'resolved thread is filtered out');
  ok(viewA.threads[0].heat > 0.2, 'open thread is above the visibility threshold');
  eq(
    planA.map((item) => `${item.action}:${item.priority}:${item.kind || item.topic}`),
    ['promote:high:project-x', 'settled:normal:tone', 'promote:low:old-conflict'],
    'open high, expired tone normal, resolved low',
  );

  const hEarly = computeThreadHeat(thread('h', 'heat', 'open', 1, T0), [], T0 + 1_000, CONFIG);
  const hLate = computeThreadHeat(thread('h', 'heat', 'open', 1, T0), [], T0 + 24 * HOUR, CONFIG);
  ok(hEarly > hLate, 'heat decays monotonically with time');

  const promoted = [...events, { type: 'promote', ts: T0 + 400_000, thread_id: 't-open', topic: 'project-x' }];
  deepFreeze(promoted);
  const planAfterPromote = planConsolidation(promoted, T0 + 500_000, CONFIG);
  ok(!planAfterPromote.some((item) => item.topic === 'project-x'), 'promoted thread is not planned twice');

  const toneSettled = [...promoted, { type: 'settled', ts: T0 + 410_000, kind: 'tone' }];
  deepFreeze(toneSettled);
  const planAfterTone = planConsolidation(toneSettled, T0 + 500_000, CONFIG);
  ok(!planAfterTone.some((item) => item.kind === 'tone'), 'settled tone is not planned twice');
  eq(planAfterTone.map((item) => item.topic), ['old-conflict'], 'only the peaceful thread remains');
});

/* ------------------------------------------------------------------ */
/* 7. atomic store, last_good fallback, replay                         */
/* ------------------------------------------------------------------ */

test('atomic write keeps last_good, corrupt primary falls back, both corrupt replays', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stm-store-'));
  try {
    const viewPath = path.join(dir, 'stm.json');
    const backupPath = path.join(dir, 'stm.last_good.json');
    const logPath = path.join(dir, 'events.jsonl');

    const v1 = { schema_version: 1, marker: 'v1', snapshot: { her_mood: 'alpha' } };
    throwsCode(
      () =>
        atomicWriteJson(path.join(dir, 'undefined.json'), undefined, {
          backupPath: path.join(dir, 'undefined.last_good.json'),
        }),
      'NOT_SERIALIZABLE',
    );
    eq(fs.existsSync(path.join(dir, 'undefined.json')), false, 'non-serializable data writes nothing');

    const first = atomicWriteJson(viewPath, v1, { backupPath });
    eq(first.backedUp, false, 'nothing to back up on the first write');
    eq(fs.existsSync(backupPath), false);

    const v2 = { schema_version: 1, marker: 'v2', snapshot: { her_mood: 'beta' } };
    const second = atomicWriteJson(viewPath, v2, { backupPath });
    eq(second.backedUp, true, 'previous valid view was backed up');
    eq(JSON.parse(fs.readFileSync(backupPath, 'utf8')).marker, 'v1');

    let result = readViewWithFallback(viewPath, { backupPath });
    eq(result.source, 'primary');
    eq(result.view.marker, 'v2');

    // Tear the primary in half, as a crash mid-write would.
    fs.writeFileSync(viewPath, '{"schema_version":1,"marker":"v2"');
    const beforePrimary = fs.readFileSync(viewPath, 'utf8');
    const beforeBackup = fs.readFileSync(backupPath, 'utf8');
    const primaryMtime = fs.statSync(viewPath).mtimeMs;
    const backupMtime = fs.statSync(backupPath).mtimeMs;

    result = readViewWithFallback(viewPath, { backupPath });
    eq(result.source, 'last_good', 'torn primary falls back to last_good');
    eq(result.view.marker, 'v1');
    eq(result.errors[0].source, 'primary');

    eq(fs.readFileSync(viewPath, 'utf8'), beforePrimary, 'read does not rewrite primary');
    eq(fs.readFileSync(backupPath, 'utf8'), beforeBackup, 'read does not rewrite backup');
    eq(fs.statSync(viewPath).mtimeMs, primaryMtime, 'primary mtime untouched');
    eq(fs.statSync(backupPath).mtimeMs, backupMtime, 'backup mtime untouched');

    // A corrupt primary must never overwrite the known-good backup.
    atomicWriteJson(viewPath, { marker: 'v3' }, { backupPath });
    eq(JSON.parse(fs.readFileSync(backupPath, 'utf8')).marker, 'v1');

    // Break both files, then replay from events.jsonl.
    fs.writeFileSync(viewPath, '{"half":');
    fs.writeFileSync(backupPath, 'not json at all');
    appendEvent(logPath, distill(T0, { last_exchange: 'from-log' }));
    appendEvent(logPath, { type: 'turn', ts: T0 + 1_000, role: 'user', text: 'hi', session_id: 's1' });

    result = readViewWithFallback(viewPath, {
      backupPath,
      logPath,
      nowMs: T0 + 2_000,
      config: CONFIG,
    });
    eq(result.source, 'replayed', 'both corrupt -> replay events');
    eq(result.view.snapshot.last_exchange, 'from-log');
    eq(result.view.lastHerTurnAt, T0 + 1_000);
    eq(result.replay.eventCount, 2);
    eq(result.replay.corruptLines.length, 0);

    const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    eq(leftovers, [], 'no temp files are left behind');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 8. tolerant JSONL reader                                            */
/* ------------------------------------------------------------------ */

test('events.jsonl reads around a torn tail and reports corrupt lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stm-log-'));
  try {
    const logPath = path.join(dir, 'events.jsonl');

    const missing = readEvents(logPath);
    eq(missing.length, 0, 'missing log reads as empty');
    eq(missing.corruptLines, [], 'missing log has no corruption');

    appendEvent(logPath, { type: 'session_start', ts: T0, session_id: 's1' });
    appendEvent(logPath, { type: 'turn', ts: T0 + 100, role: 'user', text: 'one', session_id: 's1' });
    appendEvent(logPath, { type: 'session_end', ts: T0 + 200, session_id: 's1' });

    // A half-written tail line, then a complete but schema-invalid line.
    fs.appendFileSync(logPath, '{"type":"turn","ts":\n');
    fs.appendFileSync(logPath, '{"type":"bogus","ts":1}\n');

    const events = readEvents(logPath);
    eq(events.length, 3, 'valid events are still returned');
    eq(events.corruptLines.length, 2, 'both bad lines are reported');
    eq(events.corruptLines[0].line, 4, 'first corrupt line number');
    eq(events.corruptLines[1].code, 'INVALID_EVENT_TYPE');

    throwsCode(() => readEvents(logPath, { tolerateCorruptTail: false }), 'CORRUPT_LOG');
    throwsCode(() => readEvents(logPath, { strict: true }), 'CORRUPT_LOG');

    // BOM + CRLF + blank lines are tolerated.
    const crlfPath = path.join(dir, 'crlf.jsonl');
    fs.writeFileSync(
      crlfPath,
      `\ufeff${JSON.stringify({ type: 'session_start', ts: T0, session_id: 'x' })}\r\n\r\n${JSON.stringify({
        type: 'turn',
        ts: T0 + 1,
        role: 'user',
        text: 'crlf',
        session_id: 'x',
      })}\r\n`,
    );
    eq(readEvents(crlfPath).length, 2, 'BOM/CRLF/blank lines are handled');

    const neverPath = path.join(dir, 'never.jsonl');
    throwsCode(
      () => appendEvent(neverPath, { type: 'turn', ts: T0, role: 'user' }),
      'SCHEMA_INVALID',
    );
    eq(fs.existsSync(neverPath), false, 'an invalid event creates no file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 9. strict schema + config validation                                */
/* ------------------------------------------------------------------ */

test('schema rejects version-on-envelope, bad time, missing distill fields', () => {
  const state = makeState();
  const event = { type: 'distill', ts: T0, state };
  eq(validateEvent(event), event, 'valid distill passes');

  const missingVersion = { ...state };
  delete missingVersion.schema_version;
  throwsCode(
    () => validateEvent({ type: 'distill', ts: T0, state: missingVersion }),
    'MISSING_FIELD',
  );

  throwsCode(
    () => validateEvent({ type: 'distill', ts: T0, schema_version: 1, state }),
    'SCHEMA_VERSION_ON_ENVELOPE',
  );

  throwsCode(
    () => validateEvent({ type: 'turn', ts: '2026-02-30T00:00:00Z', role: 'user', text: 'x' }),
    'INVALID_TIMESTAMP',
  );
  throwsCode(
    () => validateEvent({ type: 'turn', ts: 'yesterday', role: 'user', text: 'x' }),
    'INVALID_TIMESTAMP',
  );
  throwsCode(
    () => validateEvent({ type: 'turn', ts: T0, role: 'narrator', text: 'x' }),
    'INVALID_ROLE',
  );

  const parsed = parseTimestamp('2026-01-01T08:00:00+08:00');
  eq(parsed, T0, 'ISO offsets normalize to the same instant');
  const turn = validateEvent({ type: 'turn', ts: '2026-01-01T08:00:00+08:00', role: 'user', text: 'x' });
  eq(turn.type, 'turn');
});

test('config merges safely and rejects negative/non-numeric budgets and TTLs', () => {
  const config = resolveConfig({});
  eq(config.ttl, { rotations: 5, clockHours: 48 });
  eq(config.budgets, { stm: 400, elapsed: 50, ob: 1500, tail: 800 });
  ok(config.shadowMode === true);
  ok(Object.isFrozen(config) && Object.isFrozen(config.ttl));
  eq(config.consolidation.openThreadRotations, 3);
  eq(DEFAULT_CONFIG.substantialMinTurns, 3);
  eq(DEFAULT_CONFIG.distill.driver, 'deterministic');

  const merged = resolveConfig({ ttl: { rotations: 2 }, budgets: { stm: 0 }, unknownKey: 123 });
  eq(merged.ttl, { rotations: 2, clockHours: 48 }, 'partial TTL keeps the other default');
  eq(merged.budgets.stm, 0, 'zero budget is legal');
  eq(merged.budgets.tail, 800, 'partial budgets keep defaults');
  ok(!('unknownKey' in merged), 'unknown keys are dropped');

  throwsCode(() => resolveConfig({ ttl: { rotations: -1 } }), 'INVALID_CONFIG');
  throwsCode(() => resolveConfig({ ttl: { clockHours: '48' } }), 'INVALID_CONFIG');
  throwsCode(() => resolveConfig({ budgets: { stm: -5 } }), 'INVALID_CONFIG');
  throwsCode(() => resolveConfig({ budgets: { elapsed: 'fifty' } }), 'INVALID_CONFIG');
  throwsCode(() => resolveConfig({ substantialMinTurns: 0 }), 'INVALID_CONFIG');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stm-config-'));
  try {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ ttl: { rotations: 1 }, budgets: { tail: 42 } }));
    const loaded = loadConfig(configPath);
    eq(loaded.ttl.rotations, 1);
    eq(loaded.ttl.clockHours, 48);
    eq(loaded.budgets.tail, 42);
    eq(loaded.budgets.stm, 400);

    const missing = loadConfig(path.join(dir, 'missing.json'));
    eq(missing.ttl.rotations, 5, 'missing config falls back to defaults');

    const bomPath = path.join(dir, 'bom.json');
    fs.writeFileSync(bomPath, `\ufeff${JSON.stringify({ ttl: { rotations: 3 } })}`);
    eq(loadConfig(bomPath).ttl.rotations, 3, 'a UTF-8 BOM is tolerated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 10. empty log shape                                                 */
/* ------------------------------------------------------------------ */

test('empty history derives a safe empty view', () => {
  const view = deriveState([], T0, CONFIG);
  eq(view.snapshot, null);
  eq(view.snapshotAlive, false);
  eq(view.elapsedMs, null);
  eq(view.lastHerTurnAt, null);
  eq(view.herPins, []);
  eq(view.undistilledTurnCount, 0);
  eq(view.needsCatchupDistill, false);
  assertDeepFrozen(view, 'empty view');
});

/* ------------------------------------------------------------------ */
/* runner                                                              */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures = [];

for (const { name, fn } of tests) {
  try {
    fn();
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
