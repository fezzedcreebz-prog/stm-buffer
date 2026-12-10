/**
 * STM Buffer — DECAY & derived state (Iron Rule 01).
 *
 * This module performs ZERO IO and NEVER mutates its inputs. Every input is
 * only read; every returned structure is a fresh deep-frozen value. Running any
 * function twice on the same frozen inputs therefore yields identical output.
 */

import { createLogger } from './debug.mjs';
import { eventTimeMs, isPlainObject } from './schema.mjs';

const log = createLogger({ module: 'state' });

const HOUR_MS = 60 * 60 * 1000;

const DEFAULT_TTL = Object.freeze({ rotations: 5, clockHours: 48 });
const DEFAULT_TURN_DECAY = 0.85;
const DEFAULT_HALF_LIFE_HOURS = 6;
const DEFAULT_VISIBLE_HEAT = 0.2;
const RESOLVED_STATUSES = new Set([
  'resolved',
  'settled',
  'closed',
  'done',
  'peace',
  'solved',
  'archived',
]);

/* ------------------------------------------------------------------ */
/* small pure helpers                                                  */
/* ------------------------------------------------------------------ */

export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value;
  return structuredClone(value);
}

function safeTime(event) {
  try {
    return eventTimeMs(event);
  } catch {
    return null;
  }
}

function safeTimeValue(value) {
  if (value === undefined || value === null) return null;
  try {
    if (typeof value === 'number') {
      return Number.isFinite(value) && Number.isInteger(value) && value >= 0 ? value : null;
    }
    return eventTimeMs({ ts: value });
  } catch {
    return null;
  }
}

/**
 * Newest timestamp present in the event log. It is a persistent lower bound
 * for "now": a wall-clock rollback must not take the view back before evidence
 * that already exists on disk.
 */
function latestEventTimeMs(events) {
  let latest = null;
  for (const event of Array.isArray(events) ? events : []) {
    const ts = safeTime(event);
    if (ts !== null && (latest === null || ts > latest)) latest = ts;
  }
  return latest;
}

/**
 * In-process high-water mark for clock-only probes (an `alive` check with no
 * event log to anchor on). `alive` is a pure function of its arguments, so a
 * rollback can only be resisted by remembering the furthest clock we already
 * observed for that entry. Entries are keyed by their stable id and the map is
 * bounded, so a long-running process cannot grow it without limit.
 */
const CLOCK_WATERMARK_LIMIT = 1024;
const clockWatermarks = new Map();

function clockWatermarkKey(entry, created) {
  for (const key of ['entry_id', 'id']) {
    if (typeof entry[key] === 'string' && entry[key].length > 0) return `${key}:${entry[key]}`;
  }
  return `created:${created}`;
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function minTurnsFrom(config) {
  const value = config && config.substantialMinTurns;
  return Number.isInteger(value) && value >= 1 ? value : 3;
}

function visibleHeatFrom(config) {
  const value = config && config.decay && config.decay.visibleHeatThreshold;
  return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_VISIBLE_HEAT;
}

function isResolvedStatus(status) {
  return RESOLVED_STATUSES.has(String(status || '').toLowerCase());
}

function eventRefs(event) {
  const refs = [];
  for (const key of ['id', 'entry_id', 'thread_id', 'topic']) {
    if (typeof event[key] === 'string' && event[key].length > 0) refs.push(event[key]);
  }
  return refs;
}

function entryRefs(entry) {
  const refs = [];
  for (const key of ['id', 'entry_id', 'thread_id', 'topic']) {
    if (typeof entry[key] === 'string' && entry[key].length > 0) refs.push(entry[key]);
  }
  return refs;
}

function refsIntersect(a, b) {
  for (const value of a) if (b.has(value)) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* sessions & TTL                                                      */
/* ------------------------------------------------------------------ */

/**
 * Segment the log into session rotations. A `session_start` always opens a
 * fresh rotation, even when a client reuses the same `session_id`, so repeated
 * short reconnects can never be merged into one artificial long session.
 * Turns that appear without a start (crash, late write) open an implicit
 * session anchored at the first turn.
 */
function collectSessions(events) {
  const finished = [];
  const open = new Map();

  const ensure = (key, ts) => {
    let session = open.get(key);
    if (!session) {
      session = { key, anchor: ts, turns: [] };
      open.set(key, session);
    }
    return session;
  };

  for (const event of events) {
    if (!isPlainObject(event)) continue;
    const ts = safeTime(event);
    if (ts === null) continue;

    if (event.type === 'session_start') {
      const key =
        typeof event.session_id === 'string' && event.session_id.length > 0
          ? event.session_id
          : '__anonymous__';
      const previous = open.get(key);
      if (previous) {
        finished.push(previous);
        open.delete(key);
      }
      open.set(key, { key, anchor: ts, turns: [] });
    } else if (event.type === 'turn') {
      const key =
        typeof event.session_id === 'string' && event.session_id.length > 0
          ? event.session_id
          : '__anonymous__';
      const session = ensure(key, ts);
      session.anchor = Math.min(session.anchor, ts);
      session.turns.push(ts);
    } else if (event.type === 'session_end') {
      const key =
        typeof event.session_id === 'string' && event.session_id.length > 0
          ? event.session_id
          : '__anonymous__';
      const session = open.get(key);
      if (session) {
        finished.push(session);
        open.delete(key);
      }
    }
  }

  return [...finished, ...open.values()];
}

/**
 * Count "substantial" sessions whose first activity is strictly after
 * `sinceMs` and which contain at least `minTurns` turn events. Short
 * reconnect churn (0–2 turns) costs no TTL.
 */
export function countSubstantialSessions(events, sinceMs, options = {}) {
  const minTurns = Number.isInteger(options.minTurns) && options.minTurns >= 1 ? options.minTurns : 3;
  const since = typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? sinceMs : -Infinity;

  let count = 0;
  for (const session of collectSessions(Array.isArray(events) ? events : [])) {
    if (session.turns.length >= minTurns && session.anchor > since) count += 1;
  }
  return count;
}

/* ------------------------------------------------------------------ */
/* time anchors                                                        */
/* ------------------------------------------------------------------ */

/** Latest turn authored by her (`herRole`, default `user`). Never a system event. */
export function lastHerTurnTime(events, options = {}) {
  const herRole = typeof options.herRole === 'string' ? options.herRole : 'user';
  let latest = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!isPlainObject(event) || event.type !== 'turn' || event.role !== herRole) continue;
    const ts = safeTime(event);
    if (ts === null) continue;
    if (latest === null || ts > latest) latest = ts;
  }
  return latest;
}

function lastSessionEnd(events) {
  let latest = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!isPlainObject(event) || event.type !== 'session_end') continue;
    const ts = safeTime(event);
    if (ts === null) continue;
    if (latest === null || ts > latest) latest = ts;
  }
  return latest;
}

/* ------------------------------------------------------------------ */
/* distill / catch-up                                                  */
/* ------------------------------------------------------------------ */

function latestDistill(events) {
  let latest = null;
  let latestTs = -Infinity;
  for (const event of Array.isArray(events) ? events : []) {
    if (!isPlainObject(event) || event.type !== 'distill') continue;
    const ts = safeTime(event);
    if (ts === null) continue;
    if (ts >= latestTs) {
      latestTs = ts;
      latest = event;
    }
  }
  return latest ? { event: latest, ts: latestTs } : null;
}

/**
 * Turns newer than the latest `distill`. Works without a `session_end`, which
 * is what makes crash catch-up distilling possible.
 */
export function findUndistilledTurns(events) {
  const list = Array.isArray(events) ? events : [];
  const latest = latestDistill(list);
  const since = latest ? latest.ts : -Infinity;
  const turns = [];
  for (const event of list) {
    if (!isPlainObject(event) || event.type !== 'turn') continue;
    const ts = safeTime(event);
    if (ts === null) continue;
    if (ts > since) turns.push(deepClone(event));
  }
  turns.sort((a, b) => eventTimeMs(a) - eventTimeMs(b));
  return turns;
}

/* ------------------------------------------------------------------ */
/* pins                                                                */
/* ------------------------------------------------------------------ */

/**
 * Replay `/pin` events into the currently active pin list. Pins never decay
 * with TTL; only an explicit `pin_remove` removes one.
 */
export function activePins(events) {
  const pins = new Map();
  let autoId = 0;

  for (const event of Array.isArray(events) ? events : []) {
    if (!isPlainObject(event)) continue;
    const ts = safeTime(event);
    if (ts === null) continue;

    if (event.type === 'pin_add' && typeof event.text === 'string' && event.text.length > 0) {
      let id = typeof event.id === 'string' && event.id.length > 0 ? event.id : null;
      if (id === null) {
        do {
          autoId += 1;
          id = `pin-${autoId}`;
        } while (pins.has(id));
      }
      pins.set(id, {
        id,
        text: event.text,
        addedAt: ts,
        addedAtIso: new Date(ts).toISOString(),
      });
    } else if (event.type === 'pin_remove') {
      if (typeof event.id === 'string' && pins.has(event.id)) {
        pins.delete(event.id);
      } else if (typeof event.text === 'string' && event.text.length > 0) {
        for (const [id, pin] of pins) {
          if (pin.text === event.text) {
            pins.delete(id);
            break;
          }
        }
      }
    }
  }

  return deepFreeze([...pins.values()]);
}

/* ------------------------------------------------------------------ */
/* alive / terminal                                                    */
/* ------------------------------------------------------------------ */

function entryCreatedMs(entry) {
  for (const key of ['createdAt', 'created_at', 'distilledAt', 'distilled_at']) {
    if (entry[key] !== undefined) {
      const ts = safeTimeValue(entry[key]);
      if (ts !== null) return ts;
    }
  }
  if (entry.ts !== undefined) return safeTimeValue(entry.ts);
  return null;
}

function isTerminalEntry(entry, events, sinceMs = -Infinity) {
  if (entry && isResolvedStatus(entry.status)) return true;
  if (entry && (entry.settledAt !== undefined || entry.promotedAt !== undefined)) return true;

  const refs = new Set(entryRefs(entry || {}));
  if (refs.size === 0) return false;

  for (const event of events) {
    if (!isPlainObject(event)) continue;
    if (event.type !== 'settled' && event.type !== 'promote') continue;
    const ts = safeTime(event);
    // A stale terminal event from before this entry existed must not kill it.
    if (ts !== null && ts < sinceMs) continue;
    if (refsIntersect(refs, new Set(eventRefs(event)))) return true;
  }
  return false;
}

/**
 * Whether a distill entry is still alive. Monotonic: once a terminal event
 * exists, the clock passes its TTL, or it accumulates `ttl.rotations`
 * substantial sessions, the answer can never become true again.
 */
export function alive(entry, events, nowMs, config = {}) {
  if (!entry || typeof entry !== 'object') return false;
  const list = Array.isArray(events) ? events : [];
  const created = entryCreatedMs(entry);
  if (created === null) return false;

  const requestedNow = finiteOr(nowMs, Date.now());
  let now = requestedNow;

  // Never evaluate against a clock that is older than evidence already on
  // disk: the newest event timestamp is a persistent lower bound.
  const newestEvent = latestEventTimeMs(list);
  if (newestEvent !== null && newestEvent > now) now = newestEvent;

  // A clock-only probe has no log to anchor on; remember the furthest clock we
  // have already observed for this entry so a rollback cannot resurrect it.
  const clockOnly = list.length === 0;
  const watermarkKey = clockOnly ? clockWatermarkKey(entry, created) : null;
  if (clockOnly) {
    const observedFloor = clockWatermarks.get(watermarkKey);
    if (typeof observedFloor === 'number' && observedFloor > now) now = observedFloor;
  }

  let result;
  if (isTerminalEntry(entry, list, created)) {
    result = false;
  } else {
    const ttl = entry.ttl && typeof entry.ttl === 'object' ? entry.ttl : (config && config.ttl) || DEFAULT_TTL;
    const rotations = finiteOr(ttl.rotations, DEFAULT_TTL.rotations);
    const rawClockHours = ttl.clockHours !== undefined ? ttl.clockHours : ttl.clock_hours;
    const clockHours = finiteOr(rawClockHours, DEFAULT_TTL.clockHours);

    if (rotations <= 0) {
      result = false;
    } else {
      const age = now - created;
      if (age >= clockHours * HOUR_MS) {
        result = false;
      } else {
        const substantial = countSubstantialSessions(list, created, {
          minTurns: minTurnsFrom(config),
        });
        result = substantial < rotations;
      }
    }
  }

  if (clockOnly) {
    clockWatermarks.delete(watermarkKey);
    clockWatermarks.set(watermarkKey, Math.max(now, requestedNow));
    if (clockWatermarks.size > CLOCK_WATERMARK_LIMIT) {
      const oldest = clockWatermarks.keys().next().value;
      clockWatermarks.delete(oldest);
    }
  }

  return result;
}

/* ------------------------------------------------------------------ */
/* thread heat                                                         */
/* ------------------------------------------------------------------ */

function threadTimestamp(thread) {
  for (const key of ['updatedAt', 'updated_at', 'ts', 'firstSeenAt']) {
    if (thread[key] !== undefined) {
      const ts = safeTimeValue(thread[key]);
      if (ts !== null) return ts;
    }
  }
  return null;
}

/**
 * Monotone decay: heat only falls as wall-clock time passes and as turns are
 * appended. Resolved threads and threads terminated by `promote`/`settled`
 * decay to 0.
 */
export function computeThreadHeat(thread, events, nowMs, config = {}) {
  if (!thread || typeof thread !== 'object') return 0;
  const list = Array.isArray(events) ? events : [];
  const now = finiteOr(nowMs, Date.now());
  const base = Math.min(1, Math.max(0, finiteOr(thread.heat, 0)));

  if (isResolvedStatus(thread.status)) return 0;

  const refs = new Set(entryRefs(thread));
  for (const event of list) {
    if (!isPlainObject(event)) continue;
    if (event.type !== 'promote' && event.type !== 'settled') continue;
    if (refs.size > 0 && refsIntersect(refs, new Set(eventRefs(event)))) return 0;
  }

  const updated = threadTimestamp(thread);
  const halfLifeHours =
    (config && config.decay && finiteOr(config.decay.threadHalfLifeHours, DEFAULT_HALF_LIFE_HOURS)) ||
    DEFAULT_HALF_LIFE_HOURS;
  let timeFactor = 1;
  if (updated !== null) {
    const ageMs = Math.max(0, now - updated);
    timeFactor = Math.pow(0.5, ageMs / (halfLifeHours * HOUR_MS));
  }

  const turnDecay =
    config && config.decay && typeof config.decay.turnDecay === 'number' && Number.isFinite(config.decay.turnDecay)
      ? config.decay.turnDecay
      : DEFAULT_TURN_DECAY;
  let turnsSince = 0;
  for (const event of list) {
    if (!isPlainObject(event) || event.type !== 'turn') continue;
    const ts = safeTime(event);
    if (ts === null) continue;
    if (updated === null || ts > updated) turnsSince += 1;
  }
  const turnFactor = Math.pow(turnDecay, turnsSince);

  const heat = base * timeFactor * turnFactor;
  return Math.min(1, Math.max(0, heat));
}

/* ------------------------------------------------------------------ */
/* derived view                                                        */
/* ------------------------------------------------------------------ */

/**
 * Build the full derived view. Pure: the returned object is deep-frozen and
 * shares no mutable references with `events`, `nowMs` or `config`.
 */
export function deriveState(events, nowMs, config = {}) {
  const list = Array.isArray(events) ? events : [];
  const now = finiteOr(nowMs, Date.now());
  const latest = latestDistill(list);

  let snapshot = null;
  let snapshotAt = null;
  let snapshotAlive = false;
  let threads = [];

  if (latest) {
    snapshot = deepClone(latest.event.state);
    snapshotAt = latest.ts;
    const entry = {
      ...snapshot,
      createdAt: snapshotAt,
      id:
        typeof snapshot.entry_id === 'string' && snapshot.entry_id.length > 0
          ? snapshot.entry_id
          : `distill:${snapshotAt}`,
    };
    snapshotAlive = alive(entry, list, now, config);

    const threshold = visibleHeatFrom(config);
    threads = (Array.isArray(snapshot.threads) ? snapshot.threads : [])
      .map((thread) => ({
        ...deepClone(thread),
        heat: computeThreadHeat(thread, list, now, config),
      }))
      .filter((thread) => thread.heat > threshold)
      .sort((a, b) => b.heat - a.heat);
  }

  const lastHerTurnAt = lastHerTurnTime(list);
  const undistilledTurns = findUndistilledTurns(list);

  const view = {
    snapshot,
    snapshotAt,
    snapshotAlive,
    elapsedMs: lastHerTurnAt === null ? null : Math.max(0, now - lastHerTurnAt),
    lastHerTurnAt,
    lastSessionEndAt: lastSessionEnd(list),
    threads,
    herPins: activePins(list),
    undistilledTurns,
    undistilledTurnCount: undistilledTurns.length,
    needsCatchupDistill: undistilledTurns.length > 0,
  };

  log.debug('deriveState', () => ({
    snapshotAlive,
    undistilledTurnCount: undistilledTurns.length,
    threadsLength: threads.length,
  }));

  return deepFreeze(view);
}

/* ------------------------------------------------------------------ */
/* consolidation planning                                              */
/* ------------------------------------------------------------------ */

function firstSeenAt(events, thread) {
  const topic = typeof thread.topic === 'string' ? thread.topic : null;
  const id = typeof thread.id === 'string' ? thread.id : null;
  let earliest = null;

  for (const event of events) {
    if (!isPlainObject(event) || event.type !== 'distill') continue;
    const ts = safeTime(event);
    if (ts === null) continue;
    const state = event.state;
    if (!state || !Array.isArray(state.threads)) continue;
    const match = state.threads.some(
      (candidate) =>
        (topic !== null && candidate && candidate.topic === topic) ||
        (id !== null && candidate && candidate.id === id),
    );
    if (match && (earliest === null || ts < earliest)) earliest = ts;
  }

  if (earliest === null) {
    for (const key of ['firstSeenAt', 'updatedAt', 'updated_at', 'ts']) {
      if (thread[key] !== undefined) {
        const ts = safeTimeValue(thread[key]);
        if (ts !== null) return ts;
      }
    }
  }
  return earliest;
}

function toneExpiry(events, snapshot, snapshotAt, nowMs, config) {
  const tone = snapshot && snapshot.tone;
  if (!tone || typeof tone !== 'object') return null;

  const expiresAt = safeTimeValue(tone.expiresAt !== undefined ? tone.expiresAt : tone.expires_at);
  if (expiresAt !== null && nowMs >= expiresAt) {
    return { reason: 'tone expired by wall clock' };
  }

  const ttlRotations = finiteOr(
    tone.ttlRotations !== undefined ? tone.ttlRotations : tone.ttl_rotations,
    null,
  );
  if (ttlRotations !== null && snapshotAt !== null) {
    const rotations = countSubstantialSessions(events, snapshotAt, {
      minTurns: minTurnsFrom(config),
    });
    if (rotations >= ttlRotations) {
      return { reason: `tone expired after ${rotations} substantial rotations` };
    }
  }
  return null;
}

const PRIORITY_RANK = Object.freeze({ high: 0, normal: 1, low: 2 });

/**
 * Pure consolidation plan. Returns what SHOULD be promoted/settled; it never
 * writes a file and never calls the `ob` layer. Entries already covered by a
 * `promote`/`settled` event are not planned again (idempotent).
 */
export function planConsolidation(events, nowMs, config = {}) {
  const list = Array.isArray(events) ? events : [];
  const now = finiteOr(nowMs, Date.now());
  const latest = latestDistill(list);
  if (!latest) return deepFreeze([]);

  const snapshot = latest.event.state;
  const snapshotAt = latest.ts;

  const handledRefs = new Set();
  const settledToneRefs = new Set();
  let legacyToneSettledAt = null;
  for (const event of list) {
    if (!isPlainObject(event)) continue;
    if (event.type !== 'promote' && event.type !== 'settled') continue;
    for (const ref of eventRefs(event)) handledRefs.add(ref);
    if (event.type === 'settled' && event.kind === 'tone') {
      // Tone settlements are per entry. A legacy event without entry_id is
      // read as covering whatever snapshot was current when it was written.
      const ref =
        typeof event.entry_id === 'string'
          ? event.entry_id
          : typeof event.id === 'string'
            ? event.id
            : null;
      if (ref !== null) {
        settledToneRefs.add(ref);
      } else {
        const ts = safeTime(event);
        if (ts !== null && (legacyToneSettledAt === null || ts > legacyToneSettledAt)) {
          legacyToneSettledAt = ts;
        }
      }
    }
  }

  const isHandled = (thread) => {
    const refs = entryRefs(thread);
    return refs.length > 0 && refsIntersect(new Set(refs), handledRefs);
  };

  const threshold = Number.isInteger(config && config.consolidation && config.consolidation.openThreadRotations)
    ? config.consolidation.openThreadRotations
    : 3;

  const plan = [];
  const seen = new Set();

  const push = (item) => {
    const key = `${item.action}:${item.kind || ''}:${item.topic || item.thread_id || item.entry_id || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    plan.push(item);
  };

  for (const thread of Array.isArray(snapshot.threads) ? snapshot.threads : []) {
    const resolved = isResolvedStatus(thread.status);
    if (isHandled(thread)) continue;

    if (resolved) {
      // Low priority: keep peaceful resolutions visible in long-term memory.
      push({
        action: 'promote',
        priority: 'low',
        target: 'ob',
        thread_id: thread.id,
        topic: thread.topic,
        status: thread.status,
        reason: 'peacefully resolved thread not yet promoted',
      });
      continue;
    }

    const seenAt = firstSeenAt(list, thread);
    if (seenAt === null) continue;
    const rotations = countSubstantialSessions(list, seenAt, {
      minTurns: minTurnsFrom(config),
    });
    if (rotations >= threshold) {
      push({
        action: 'promote',
        priority: 'high',
        target: 'ob',
        thread_id: thread.id,
        topic: thread.topic,
        status: thread.status,
        rotations,
        reason: `open thread survived ${rotations} substantial rotations`,
      });
    }
  }

  const currentEntryId =
    typeof snapshot.entry_id === 'string' && snapshot.entry_id.length > 0
      ? snapshot.entry_id
      : `distill:${snapshotAt}`;
  const toneHandled =
    settledToneRefs.has(currentEntryId) ||
    (legacyToneSettledAt !== null && snapshotAt <= legacyToneSettledAt);

  if (!toneHandled) {
    let expiry = toneExpiry(list, snapshot, snapshotAt, now, config);
    if (!expiry && snapshot.tone) {
      const entry = {
        ...snapshot,
        createdAt: snapshotAt,
        id: currentEntryId,
      };
      if (!alive(entry, list, now, config)) {
        expiry = { reason: 'snapshot TTL expired; temporary tone settled' };
      }
    }
    if (expiry) {
      push({
        action: 'settled',
        priority: 'normal',
        kind: 'tone',
        entry_id: currentEntryId,
        reason: expiry.reason,
      });
    }
  }

  plan.sort(
    (a, b) =>
      (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
      String(a.topic || a.kind || '').localeCompare(String(b.topic || b.kind || '')),
  );

  return deepFreeze(plan);
}
