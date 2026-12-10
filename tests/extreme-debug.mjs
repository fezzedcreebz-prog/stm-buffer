/**
 * STM Buffer — Stage 0 Debug Logger Extreme Red-Team Suite
 *
 * Stress-tests `src/debug.mjs` and all 8 instrumentation hooks across:
 *   - All 8 hook activations (stderr + JSONL file + retry hook)
 *   - Zero-overhead & zero-output when STM_DEBUG is off
 *   - Level filtering & invalid env handling
 *   - 8 KiB UTF-8 truncation (ASCII, CJK, emoji surrogate pairs, escape bombs)
 *   - Secret & API key redaction (env-style keys, nested tokens, Bearer, sk-*)
 *   - Silent failure on unwritable paths (EISDIR, NUL byte) without harming chat path
 *   - Adversarial JS values (cycles, 100-depth, BigInt, throwing getter/toJSON)
 *   - JSONL newline & U+2028/U+2029 injection resistance
 *   - Giant 10MB object / 100k array / 50k key DoS & unbounded message DoS
 *   - CLI `--json` stdout purity while STM_DEBUG=1 writes to stderr
 *   - Pure deriveState idempotency under STM_DEBUG=1
 *   - Dynamic env toggling mid-process
 *
 * Zero external dependencies. Synthetic data only.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { MAX_DEBUG_DATA_BYTES, createLogger, isDebugEnabled } from '../src/debug.mjs';
import { distillContext, extractJsonPayload } from '../src/distill.mjs';
import { appendEvent, readEvents } from '../src/log.mjs';
import { renderSessionHeader } from '../src/render.mjs';
import { deriveState } from '../src/state.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const RESULTS = [];

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function runCase(id, title, fn) {
  const t0 = performance.now();
  try {
    const note = await fn();
    const ms = (performance.now() - t0).toFixed(1);
    RESULTS.push({ id, title, status: 'HOLD', ms, detail: note || 'ok' });
    console.log(`  [HOLD]    ${id} ${title} (${ms}ms) — ${note || 'ok'}`);
  } catch (error) {
    const ms = (performance.now() - t0).toFixed(1);
    const detail = error && error.message ? error.message : String(error);
    RESULTS.push({ id, title, status: 'EXPOSED', ms, detail });
    console.log(`  [EXPOSED] ${id} ${title} (${ms}ms) — ${detail}`);
  }
}

function withEnv(patch, fn) {
  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  const restore = () => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function readJsonl(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split('\n').filter((line) => line.length > 0);
  return lines.map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`invalid JSONL on line ${i + 1}: ${err.message}`);
    }
  });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stm-debug-extreme-'));

try {
  console.log('======================================================================');
  console.log(' stm-buffer · Stage 0 Debug Logger Extreme Red-Team Suite');
  console.log('======================================================================\n');

  await runCase('D-01', 'All 8 instrumentation hooks emit valid JSONL to stderr & file (including retry)', async () => {
    // 1) Subprocess demo -> stderr
    const procStderr = spawnSync(process.execPath, ['src/cli.mjs', 'demo'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, STM_DEBUG: '1', STM_DEBUG_FILE: '', STM_DEBUG_LEVEL: '' },
    });
    assert(procStderr.status === 0, `demo stderr exited ${procStderr.status}`);
    const stderrLines = procStderr.stderr
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const messages = new Set(stderrLines.map((e) => e.message));
    for (const expected of [
      'distillContext:start',
      'extractJsonPayload',
      'normalizeDistillState',
      'distillContext:success',
      'appendEvent',
      'deriveState',
      'renderSessionHeader',
    ]) {
      assert(messages.has(expected), `missing hook "${expected}" in stderr`);
    }

    // 2) Subprocess demo -> STM_DEBUG_FILE
    const demoLog = path.join(tmpDir, 'd01-demo.jsonl');
    const procFile = spawnSync(process.execPath, ['src/cli.mjs', 'demo'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, STM_DEBUG: '1', STM_DEBUG_FILE: demoLog, STM_DEBUG_LEVEL: '' },
    });
    assert(procFile.status === 0, `demo file exited ${procFile.status}`);
    assert(procFile.stderr.trim() === '', `expected clean stderr when STM_DEBUG_FILE set, got: ${procFile.stderr.slice(0, 120)}`);
    const fileRecords = readJsonl(demoLog);
    assert(fileRecords.length >= 10, `too few file records: ${fileRecords.length}`);
    for (const rec of fileRecords) {
      assert(typeof rec.ts === 'string' && typeof rec.level === 'string' && typeof rec.module === 'string' && typeof rec.message === 'string', 'missing envelope field');
    }
    const successRec = fileRecords.find((r) => r.message === 'distillContext:success');
    assert(successRec && successRec.data && successRec.data.state && successRec.data.state.her_mood, 'distillContext:success missing full state');

    // 3) Retry hook
    const retryLog = path.join(tmpDir, 'd01-retry.jsonl');
    await withEnv({ STM_DEBUG: '1', STM_DEBUG_FILE: retryLog, STM_DEBUG_LEVEL: 'debug' }, async () => {
      await distillContext({
        sid: 'retry-s1',
        turns: [{ role: 'user', text: '测试重试日志' }],
        config: { distill: { maxRetries: 1 } },
        backoffMs: 0,
        sleep: async () => {},
        driver: async () => ({ text: 'not-valid-json', model: 'bad' }),
      });
    });
    const retryRecs = readJsonl(retryLog);
    const retries = retryRecs.filter((r) => r.message === 'distillContext:retry');
    assert(retries.length === 2, `expected 2 retry records, got ${retries.length}`);
    assert(retries[0].data.attempt === 1 && retries[0].data.errorCode === 'INVALID_JSON', 'retry payload mismatch');

    return `8/8 hooks verified (${stderrLines.length} stderr lines, ${fileRecords.length} file lines, 2 retry records)`;
  });

  await runCase('D-02', 'Zero-output & zero-overhead no-op when STM_DEBUG is off/0/false', () => {
    const unusedFile = path.join(tmpDir, 'd02-must-not-exist.jsonl');
    const procOff = spawnSync(process.execPath, ['src/cli.mjs', 'demo'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, STM_DEBUG: '0', STM_DEBUG_FILE: unusedFile },
    });
    assert(procOff.status === 0, 'demo with STM_DEBUG=0 failed');
    assert(procOff.stderr === '', `unexpected stderr when STM_DEBUG=0: ${procOff.stderr.slice(0, 100)}`);
    assert(!fs.existsSync(unusedFile), 'debug file was created while STM_DEBUG=0');

    let lazyCalled = 0;
    const logger = createLogger({ module: 'perf', outputPath: unusedFile });
    const t0 = performance.now();
    withEnv({ STM_DEBUG: '0', STM_DEBUG_FILE: unusedFile }, () => {
      assert(!isDebugEnabled(), 'isDebugEnabled should be false for STM_DEBUG=0');
      for (let i = 0; i < 50_000; i += 1) {
        logger.debug('hot-loop', () => {
          lazyCalled += 1;
          return { i };
        });
      }
    });
    const elapsed = performance.now() - t0;
    assert(lazyCalled === 0, `lazy builder invoked ${lazyCalled} times while disabled`);
    assert(!fs.existsSync(unusedFile), 'file created during no-op loop');
    assert(elapsed < 120, `50k no-op calls too slow: ${elapsed.toFixed(1)}ms`);
    return `50,000 no-op calls in ${elapsed.toFixed(1)}ms; 0 lazy allocations; 0 bytes written`;
  });

  await runCase('D-03', 'Level filtering (debug/info/warn/error) & invalid STM_DEBUG_LEVEL fallback', () => {
    const f1 = path.join(tmpDir, 'd03-warn.jsonl');
    const log = createLogger({ module: 'lvl', outputPath: f1 });
    withEnv({ STM_DEBUG: '1', STM_DEBUG_LEVEL: 'warn' }, () => {
      let debugCalled = false;
      log.debug('d', () => {
        debugCalled = true;
        return { x: 1 };
      });
      log.info('i', { x: 2 });
      log.warn('w', { x: 3 });
      log.error('e', { x: 4 });
      assert(!debugCalled, 'lazy data evaluated despite level filter');
    });
    const recs1 = readJsonl(f1);
    assert(recs1.length === 2 && recs1[0].level === 'warn' && recs1[1].level === 'error', `unexpected warn filter: ${JSON.stringify(recs1)}`);

    // Programmatic enabled:true defaults to info
    const f2 = path.join(tmpDir, 'd03-default-info.jsonl');
    const prog = createLogger({ module: 'prog', outputPath: f2, enabled: true });
    withEnv({ STM_DEBUG: undefined, STM_DEBUG_LEVEL: undefined }, () => {
      prog.debug('should-skip', { a: 1 });
      prog.info('should-keep', { a: 2 });
    });
    const recs2 = readJsonl(f2);
    assert(recs2.length === 1 && recs2[0].level === 'info', `programmatic default level mismatch: ${JSON.stringify(recs2)}`);

    // Invalid level in env falls back cleanly without throwing
    const f3 = path.join(tmpDir, 'd03-invalid-lvl.jsonl');
    const log3 = createLogger({ module: 'badlvl', outputPath: f3 });
    withEnv({ STM_DEBUG: '1', STM_DEBUG_LEVEL: 'SUPER_INVALID_LEVEL' }, () => {
      log3.debug('still-works', { ok: true });
    });
    assert(readJsonl(f3).length === 1, 'invalid level broke logger');
    return 'warn filter, programmatic info default, and invalid env fallback all hold';
  });

  await runCase('D-04', '8 KiB UTF-8 data truncation (ASCII, CJK, emoji surrogate pairs & quote-escape bomb)', () => {
    const f = path.join(tmpDir, 'd04-trunc.jsonl');
    const log = createLogger({ module: 'trunc', outputPath: f, enabled: true, level: 'debug' });
    const t0 = performance.now();
    log.debug('ascii-50k', { text: 'a'.repeat(50_000) });
    log.debug('cjk-60kb', { text: '测'.repeat(20_000) });
    log.debug('emoji-60kb', { text: '🔥'.repeat(15_000) });
    log.debug('escape-bomb', { text: '"\\'.repeat(25_000) });
    const dt = performance.now() - t0;

    const recs = readJsonl(f);
    assert(recs.length === 4, `expected 4 lines, got ${recs.length}`);
    for (const rec of recs) {
      assert(rec.data && rec.data._truncated === true, `${rec.message}: not marked _truncated`);
      const dataBytes = Buffer.byteLength(JSON.stringify(rec.data), 'utf8');
      assert(dataBytes <= MAX_DEBUG_DATA_BYTES, `${rec.message}: data=${dataBytes}B > ${MAX_DEBUG_DATA_BYTES}B`);
      assert(!rec.data.preview.includes('\uFFFD'), `${rec.message}: broken UTF-8 replacement char`);
      assert(rec.data.preview.isWellFormed(), `${rec.message}: broken UTF-16 surrogate pair!`);
    }
    assert(dt < 200, `truncation too slow: ${dt.toFixed(1)}ms`);
    return `4×50KB payloads bounded <= ${MAX_DEBUG_DATA_BYTES}B with well-formed UTF-8/UTF-16 in ${dt.toFixed(1)}ms`;
  });

  await runCase('D-05', 'Secret & credential redaction (headers, env-style keys, token fields, sk-*, Bearer)', () => {
    const f = path.join(tmpDir, 'd05-redact.jsonl');
    const log = createLogger({ module: 'sec', outputPath: f, enabled: true, level: 'debug' });
    const secrets = [
      'eyJhbGciOiJIUzI1NiJ9.supersecretjwt',
      'sk-ant-api03-1234567890abcdef1234567890',
      'sk-proj-abcdef1234567890xyz9876',
      'my_deep_api_key_val_999',
      'my_plain_token_val_888',
      'my_openai_key_777',
      'my_cookie_session_666',
    ];
    log.debug(`calling upstream with Bearer ${secrets[0]} and ${secrets[1]}`, {
      authorization: `Bearer ${secrets[0]}`,
      apiKey: secrets[1],
      STM_DISTILL_API_KEY: secrets[3],
      token: secrets[4],
      openaiApiKey: secrets[5],
      cookie: secrets[6],
      nested: {
        headerNote: `Auth: Bearer ${secrets[0]} key=${secrets[2]}`,
        safeField: 'hello-world',
        stmTokens: 120,
      },
    });
    const raw = fs.readFileSync(f, 'utf8');
    for (const secret of secrets) {
      assert(!raw.includes(secret), `SECRET LEAKED into debug.jsonl: ${secret}`);
    }
    const recs = readJsonl(f);
    assert(recs[0].data.nested.safeField === 'hello-world', 'legitimate field corrupted');
    assert(recs[0].data.nested.stmTokens === 120, 'stmTokens was falsely redacted!');
    return 'zero secret leaks across 7 credential shapes';
  });

  await runCase('D-06', 'Silent failure on unwritable paths (EISDIR + NUL byte) never disrupts chat pipeline', async () => {
    const dirAsFile = path.join(tmpDir, 'existing-dir');
    fs.mkdirSync(dirAsFile, { recursive: true });
    const badPaths = [dirAsFile, path.join(tmpDir, 'bad\0path.jsonl')];
    const workDir = path.join(tmpDir, 'd06-work');
    const logPath = path.join(workDir, 'events.jsonl');

    for (const badPath of badPaths) {
      await withEnv({ STM_DEBUG: '1', STM_DEBUG_FILE: badPath, STM_DEBUG_LEVEL: 'debug' }, async () => {
        const res = appendEvent(logPath, {
          type: 'turn',
          ts: '2026-12-10T02:00:00Z',
          session_id: 'd06',
          role: 'user',
          text: '日志写盘失败时主链路必须完全正常。',
        });
        assert(res.bytes > 0, 'appendEvent failed');
        const events = readEvents(logPath);
        const view = deriveState(events, Date.parse('2026-12-10T02:01:00Z'));
        assert(view.undistilledTurnCount > 0, 'deriveState failed');
        const dist = await distillContext({
          sid: 'd06',
          turns: view.undistilledTurns,
          nowMs: Date.parse('2026-12-10T02:01:00Z'),
        });
        assert(dist.ok === true, 'distillContext failed');
        const rendered = renderSessionHeader({ events, nowMs: Date.parse('2026-12-10T02:02:00Z') });
        assert(rendered.ok === true, 'renderSessionHeader failed');
      });
    }
    return 'EISDIR and NUL-byte debug paths silently swallowed; full pipeline unaffected';
  });

  await runCase('D-07', 'Adversarial JS objects (cycle, 100-depth, BigInt, Symbol, throwing getter/toJSON, null-proto)', () => {
    const f = path.join(tmpDir, 'd07-adv.jsonl');
    const log = createLogger({ module: 'adv', outputPath: f, enabled: true, level: 'debug' });

    const cyc = { name: 'cycle' };
    cyc.self = cyc;

    let deep = { leaf: 1 };
    for (let i = 0; i < 100; i += 1) deep = { child: deep };

    const evilGetter = { ok: true };
    Object.defineProperty(evilGetter, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter explosion');
      },
    });
    evilGetter.toJSON = () => {
      throw new Error('toJSON explosion');
    };

    class EvilProtoToJson {
      constructor() {
        this.safe = 42;
      }
      toJSON() {
        throw new Error('proto toJSON explosion');
      }
    }

    const nullProto = Object.create(null);
    nullProto.k = 'v';

    log.debug('all-adversarial', {
      cyc,
      deep,
      big: 9007199254740993123456n,
      sym: Symbol('s'),
      evilGetter,
      evilProto: new EvilProtoToJson(),
      nullProto,
      err: Object.assign(new Error('sample err'), { code: 'E_SAMPLE' }),
      buf: Buffer.from('abc'),
      fn: () => {},
      badDate: new Date('invalid'),
      nanVal: NaN,
      infVal: Infinity,
    });
    // Throwing lazy builder must also never throw
    log.debug('throwing-lazy', () => {
      throw new Error('lazy boom');
    });

    const recs = readJsonl(f);
    assert(recs.length === 1, `expected 1 valid line (throwing lazy swallowed), got ${recs.length}`);
    assert(recs[0].data.cyc.self === '[Circular]', 'cycle marker missing');
    assert(recs[0].data.evilGetter.boom === '[Unreadable]', 'throwing getter not caught');
    assert(recs[0].data.evilProto.safe === 42, 'proto toJSON class lost field');
    assert(recs[0].data.nullProto.k === 'v', 'null-proto field lost');
    assert(recs[0].data.big === '9007199254740993123456n', 'BigInt formatting mismatch');
    return 'all 13 adversarial JS types serialized cleanly without throwing';
  });

  await runCase('D-08', 'JSONL newline injection & U+2028/U+2029 line-separator neutralised', () => {
    const f = path.join(tmpDir, 'd08-jsonl-inj.jsonl');
    const log = createLogger({ module: 'inj\n{"forged":1}', outputPath: f, enabled: true, level: 'debug' });
    log.debug('line1\n{"level":"error","forged":true}\r\n\u2028\u2029tail', {
      text: 'a\n{"forged":2}\r\n\u2028\u2029b',
    });
    const raw = fs.readFileSync(f, 'utf8');
    const physicalLines = raw.split('\n').filter((l) => l.length > 0);
    assert(physicalLines.length === 1, `JSONL injection broke into ${physicalLines.length} lines!`);
    assert(!raw.includes('\u2028') && !raw.includes('\u2029'), 'raw U+2028/U+2029 leaked');
    const parsed = JSON.parse(physicalLines[0]);
    assert(parsed.forged === undefined, 'forged field parsed at top level');
    return 'single physical line preserved; no U+2028/U+2029 or forged JSONL record';
  });

  await runCase('D-09', 'Giant 10MB string / 100k array / 50k keys DoS bounded & fast', () => {
    const f = path.join(tmpDir, 'd09-dos.jsonl');
    const log = createLogger({ module: 'dos', outputPath: f, enabled: true, level: 'debug' });
    const hugeStr = 'x'.repeat(10 * 1024 * 1024);
    const hugeArr = Array.from({ length: 100_000 }, (_, i) => i);
    const hugeObj = {};
    for (let i = 0; i < 50_000; i += 1) hugeObj[`k${i}`] = i;

    const t0 = performance.now();
    log.debug('giant-str', { blob: hugeStr });
    log.debug('giant-arr', { arr: hugeArr });
    log.debug('giant-obj', hugeObj);
    const dt = performance.now() - t0;

    const recs = readJsonl(f);
    assert(recs.length === 3, `expected 3 records, got ${recs.length}`);
    for (const rec of recs) {
      const bytes = Buffer.byteLength(JSON.stringify(rec.data), 'utf8');
      assert(bytes <= MAX_DEBUG_DATA_BYTES, `${rec.message}: exceeded 8KB (${bytes}B)`);
    }
    assert(dt < 120, `giant payload logging too slow (${dt.toFixed(1)}ms) — likely scanned full 10MB string`);
    return `10MB string + 100k array + 50k keys logged safely in ${dt.toFixed(1)}ms`;
  });

  await runCase('D-10', 'Giant 500KB message & module string bounded (cannot bypass 8KB cap via message)', () => {
    const f = path.join(tmpDir, 'd10-msg-cap.jsonl');
    const log = createLogger({ module: 'm'.repeat(10_000), outputPath: f, enabled: true, level: 'debug' });
    log.debug('M'.repeat(500_000), { ok: true });
    const raw = fs.readFileSync(f, 'utf8');
    const lineBytes = Buffer.byteLength(raw, 'utf8');
    assert(lineBytes <= MAX_DEBUG_DATA_BYTES + 2048, `single log line exploded to ${lineBytes} bytes via giant message/module!`);
    const recs = readJsonl(f);
    assert(recs[0].module.length <= 128, `module not bounded: ${recs[0].module.length}`);
    assert(recs[0].message.length <= 1024, `message not bounded: ${recs[0].message.length}`);
    return `giant module/message capped cleanly (total line ${lineBytes}B)`;
  });

  await runCase('D-11', 'Prototype pollution keys stripped in logged data', () => {
    const f = path.join(tmpDir, 'd11-proto.jsonl');
    const log = createLogger({ module: 'proto', outputPath: f, enabled: true, level: 'debug' });
    const payload = JSON.parse('{"__proto__":{"dbgPwn":1},"constructor":{"prototype":{"dbgPwn2":1}},"toJSON":"bad","ok":1}');
    log.debug('proto-test', payload);
    assert(({}).dbgPwn === undefined && ({}).dbgPwn2 === undefined, 'Object.prototype polluted');
    const recs = readJsonl(f);
    assert(recs[0].data.ok === 1 && !Object.hasOwn(recs[0].data, '__proto__') && !Object.hasOwn(recs[0].data, 'toJSON'), 'dangerous keys leaked into log data');
    return 'prototype & toJSON keys stripped cleanly';
  });

  await runCase('D-12', 'CLI --json stdout stays 100% pure JSON while STM_DEBUG=1 writes to stderr', () => {
    const cliDir = path.join(tmpDir, 'd12-cli');
    const cap = spawnSync(
      process.execPath,
      ['src/cli.mjs', 'capture', '--sid', 'd12', '--role', 'user', '--text', '你好，今天天气真好', '--data-dir', cliDir, '--json'],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, STM_DEBUG: '1', STM_DEBUG_FILE: '', STM_DEBUG_LEVEL: '' } },
    );
    assert(cap.status === 0, `capture failed: ${cap.stderr}`);
    const capJson = JSON.parse(cap.stdout);
    assert(capJson.ok === true && capJson.command === 'capture', 'capture stdout JSON corrupted');
    assert(cap.stderr.includes('appendEvent'), 'capture stderr missing debug log');

    const ren = spawnSync(
      process.execPath,
      ['src/cli.mjs', 'render', '--data-dir', cliDir, '--json'],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, STM_DEBUG: '1', STM_DEBUG_FILE: '', STM_DEBUG_LEVEL: '' } },
    );
    assert(ren.status === 0, `render failed: ${ren.stderr}`);
    const renJson = JSON.parse(ren.stdout);
    assert(renJson.ok === true && renJson.command === 'render', 'render stdout JSON corrupted');
    assert(ren.stderr.includes('renderSessionHeader'), 'render stderr missing debug log');
    return 'stdout JSON 100% clean; debug JSONL isolated on stderr';
  });

  await runCase('D-13', 'Rapid burst of 200 log appends produces 200 valid ordered JSONL lines', () => {
    const f = path.join(tmpDir, 'd13-burst.jsonl');
    const log = createLogger({ module: 'burst', outputPath: f, enabled: true, level: 'debug' });
    for (let i = 0; i < 200; i += 1) {
      log.debug('seq', { i });
    }
    const recs = readJsonl(f);
    assert(recs.length === 200, `expected 200 lines, got ${recs.length}`);
    for (let i = 0; i < 200; i += 1) {
      assert(recs[i].data.i === i, `order mismatch at ${i}`);
    }
    return '200/200 burst JSONL records intact and ordered';
  });

  await runCase('D-14', 'deriveState remains pure, frozen & idempotent when STM_DEBUG=1', () => {
    const f = path.join(tmpDir, 'd14-pure.jsonl');
    const events = Object.freeze([
      Object.freeze({
        type: 'turn',
        ts: '2026-12-10T01:00:00Z',
        session_id: 'd14',
        role: 'user',
        text: '测试纯函数不变性',
      }),
    ]);
    const nowMs = Date.parse('2026-12-10T01:05:00Z');
    withEnv({ STM_DEBUG: '1', STM_DEBUG_FILE: f, STM_DEBUG_LEVEL: 'debug' }, () => {
      const v1 = deriveState(events, nowMs);
      const v2 = deriveState(events, nowMs);
      assert(Object.isFrozen(v1) && Object.isFrozen(v2), 'derived view not frozen');
      assert(JSON.stringify(v1) === JSON.stringify(v2), 'deriveState non-idempotent under STM_DEBUG=1');
    });
    assert(readJsonl(f).length === 2, 'expected 2 deriveState debug logs');
    return 'frozen + byte-identical outputs across repeated calls under STM_DEBUG=1';
  });

  await runCase('D-15', 'extractJsonPayload 10MB bomb still fast-rejects & never logs raw 10MB body', () => {
    const f = path.join(tmpDir, 'd15-bomb.jsonl');
    const bomb = JSON.stringify({ pad: 'a'.repeat(10 * 1024 * 1024) });
    let errCode = null;
    const dt = withEnv({ STM_DEBUG: '1', STM_DEBUG_FILE: f, STM_DEBUG_LEVEL: 'debug' }, () => {
      const t0 = performance.now();
      try {
        extractJsonPayload(bomb);
      } catch (e) {
        errCode = e.code;
      }
      return performance.now() - t0;
    });
    assert(errCode === 'OUTPUT_TOO_LARGE', `expected OUTPUT_TOO_LARGE, got ${errCode}`);
    assert(dt < 30, `too slow with debug enabled: ${dt.toFixed(1)}ms`);
    const fileSize = fs.statSync(f).size;
    assert(fileSize < 512, `logged raw bomb? fileSize=${fileSize}B`);
    const recs = readJsonl(f);
    assert(recs[0].data.depth === 0 && recs[0].data.textLength === bomb.length, 'depth/textLength mismatch');
    return `rejected in ${dt.toFixed(2)}ms; log entry only ${fileSize}B`;
  });

  await runCase('D-16', 'Dynamic env toggling mid-process (0 -> fileA -> fileB -> 0)', () => {
    const fileA = path.join(tmpDir, 'd16-a.jsonl');
    const fileB = path.join(tmpDir, 'd16-b.jsonl');
    const log = createLogger({ module: 'dyn' });

    withEnv({ STM_DEBUG: '0', STM_DEBUG_FILE: fileA }, () => log.debug('off-1', { step: 0 }));
    assert(!fs.existsSync(fileA), 'wrote while off-1');

    withEnv({ STM_DEBUG: '1', STM_DEBUG_FILE: fileA }, () => log.debug('on-a', { step: 1 }));
    withEnv({ STM_DEBUG: '1', STM_DEBUG_FILE: fileB }, () => log.debug('on-b', { step: 2 }));
    withEnv({ STM_DEBUG: '0', STM_DEBUG_FILE: fileB }, () => log.debug('off-2', { step: 3 }));

    const recsA = readJsonl(fileA);
    const recsB = readJsonl(fileB);
    assert(recsA.length === 1 && recsA[0].message === 'on-a', 'fileA mismatch');
    assert(recsB.length === 1 && recsB[0].message === 'on-b', 'fileB mismatch');
    return 'dynamic toggle 0 -> A -> B -> 0 routed cleanly';
  });

  const hold = RESULTS.filter((r) => r.status === 'HOLD').length;
  const exposed = RESULTS.filter((r) => r.status === 'EXPOSED').length;
  console.log('\n======================================================================');
  console.log(` Debug Extreme Summary: HOLD ${hold}｜EXPOSED ${exposed}｜Total ${RESULTS.length}`);
  console.log('======================================================================');
  if (exposed > 0) {
    console.log('\nExposed cases:');
    for (const r of RESULTS.filter((x) => x.status === 'EXPOSED')) {
      console.log(`  - ${r.id} (${r.title}): ${r.detail}`);
    }
  }
  process.exitCode = exposed === 0 ? 0 : 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
