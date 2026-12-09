/**
 * STM Buffer — Round 2 Security Hardening Extreme Red-Team Suite
 *
 * Stress-tests the security hardening surfaces (Claude review #2 & #4 and
 * adjacent parser / config / driver boundaries):
 *   Group A (10 cases): extractJsonPayload, prose/fence parsing, streaming HTTP
 *                       & CLI stdout/stderr output bombs, depth/length bypasses.
 *   Group B (10 cases): deepMerge, resolveConfig, loadConfig prototype pollution,
 *                       Object.prototype method shadowing, toJSON/thenable hijack,
 *                       array-nested payloads, reduce/depth footgun, file-size DoS.
 *
 * Zero external dependencies. Uses synthetic data only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  ConfigError,
  DEFAULT_CONFIG,
  deepMerge,
  loadConfig,
  resolveConfig,
} from '../src/config.mjs';
import {
  DistillError,
  MAX_DISTILL_OUTPUT_CHARS,
  MAX_NESTED_DISTILL_OUTPUT_CHARS,
  distillContext,
  extractJsonPayload,
  normalizeDistillState,
} from '../src/distill.mjs';
import { renderSessionHeader } from '../src/render.mjs';

const RESULTS = [];

function validSnapshot(extra = {}) {
  return {
    schema_version: 1,
    her_mood: '平静',
    my_state: '平稳回应',
    tone: { label: '温和', ttlRotations: 2 },
    threads: [{ id: 'th-1', topic: '测试线索', status: 'open', heat: 0.7 }],
    tension: '',
    body_context: '',
    last_exchange: '她：测试一下',
    pending_intent: '',
    ttl: { rotations: 5, clockHours: 48 },
    ...extra,
  };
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

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function expectErrorCode(fn, expectedCode, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${label}: expected error ${expectedCode}, but succeeded`);
  assert(
    caught.code === expectedCode,
    `${label}: expected code ${expectedCode}, got ${caught.code || caught.name} (${caught.message})`,
  );
  return caught;
}

async function expectAsyncErrorCode(fn, expectedCode, label) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${label}: expected error ${expectedCode}, but succeeded`);
  assert(
    caught.code === expectedCode,
    `${label}: expected code ${expectedCode}, got ${caught.code || caught.name} (${caught.message})`,
  );
  return caught;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stm-sec-extreme-'));

try {
  console.log('======================================================================');
  console.log(' stm-buffer · Round 2 Security Hardening Extreme Red-Team Suite');
  console.log('======================================================================\n');

  /* ================================================================== */
  /* Group A: extractJsonPayload & Distill Output Bombs                 */
  /* ================================================================== */

  await runCase('S-A1', '4-layer 10MB nested JSON string bomb fast-rejected before parse', () => {
    const inner = JSON.stringify({ pad: 'a'.repeat(10 * 1024 * 1024) });
    const layered = JSON.stringify(JSON.stringify(JSON.stringify(inner)));
    const t0 = performance.now();
    const err = expectErrorCode(() => extractJsonPayload(layered), 'OUTPUT_TOO_LARGE', 'S-A1');
    const elapsed = performance.now() - t0;
    assert(elapsed < 25, `took too long (${elapsed.toFixed(1)}ms), likely attempted parse`);
    assert(err.depth === 0, `expected depth 0 rejection, got depth ${err.depth}`);
    return `rejected ${(layered.length / 1024 / 1024).toFixed(1)}MB in ${elapsed.toFixed(2)}ms`;
  });

  await runCase('S-A2', 'Exact boundary off-by-one at depth=0 and depth=1', () => {
    const maxChars = 4096;
    const maxNestedChars = 1024;

    const prefix0 = '{"a":"';
    const suffix0 = '"}';
    const exact0 = prefix0 + 'x'.repeat(maxChars - prefix0.length - suffix0.length) + suffix0;
    assert(exact0.length === maxChars, 'setup exact0');
    const ok0 = extractJsonPayload(exact0, 0, { maxChars, maxNestedChars });
    assert(ok0.a.length === maxChars - prefix0.length - suffix0.length, 'depth=0 exact should pass');
    const over0 = prefix0 + 'x'.repeat(maxChars - prefix0.length - suffix0.length + 1) + suffix0;
    expectErrorCode(
      () => extractJsonPayload(over0, 0, { maxChars, maxNestedChars }),
      'OUTPUT_TOO_LARGE',
      'depth=0 +1',
    );

    const exactInner = prefix0 + 'y'.repeat(maxNestedChars - prefix0.length - suffix0.length) + suffix0;
    assert(exactInner.length === maxNestedChars, 'setup exactInner');
    const ok1 = extractJsonPayload(JSON.stringify({ result: exactInner }), 0, {
      maxChars,
      maxNestedChars,
    });
    assert(ok1.a.length === maxNestedChars - prefix0.length - suffix0.length, 'depth=1 exact should pass');

    const overInner = prefix0 + 'y'.repeat(maxNestedChars - prefix0.length - suffix0.length + 1) + suffix0;
    const err1 = expectErrorCode(
      () => extractJsonPayload(JSON.stringify({ result: overInner }), 0, { maxChars, maxNestedChars }),
      'OUTPUT_TOO_LARGE',
      'depth=1 +1',
    );
    assert(err1.depth === 1, `expected depth=1 error, got ${err1.depth}`);
    return 'depth=0 and depth=1 exact-limit vs +1 boundaries exact';
  });

  await runCase('S-A3', 'Depth-0 under 4MB hiding 3MB nested string inside result wrapper', () => {
    const hugeInner = JSON.stringify({ pad: 'z'.repeat(3 * 1024 * 1024) });
    const wrapper = JSON.stringify({ result: hugeInner });
    assert(wrapper.length < MAX_DISTILL_OUTPUT_CHARS, 'wrapper must pass depth=0');
    assert(hugeInner.length > MAX_NESTED_DISTILL_OUTPUT_CHARS, 'inner must exceed nested cap');
    const err = expectErrorCode(() => extractJsonPayload(wrapper), 'OUTPUT_TOO_LARGE', 'S-A3');
    assert(err.depth === 1, `expected depth=1 reject, got ${err.depth}`);
    return `depth=1 rejected ${(hugeInner.length / 1024 / 1024).toFixed(1)}MB nested payload`;
  });

  await runCase('S-A4', 'Adversarial 3.5MB unclosed/backtick Markdown fence (no ReDoS)', () => {
    const unclosed = '```json\n' + ' '.repeat(3_500_000) + '``';
    const t0 = performance.now();
    expectErrorCode(() => extractJsonPayload(unclosed), 'INVALID_JSON', 'unclosed fence');
    const dt1 = performance.now() - t0;

    const closedInvalid = '```json\n' + ' '.repeat(1_500_000) + 'not-json' + ' '.repeat(1_500_000) + '```';
    const t1 = performance.now();
    expectErrorCode(() => extractJsonPayload(closedInvalid), 'INVALID_JSON', 'closed invalid fence');
    const dt2 = performance.now() - t1;

    assert(dt1 < 120 && dt2 < 120, `possible ReDoS/slowdown: dt1=${dt1.toFixed(1)}ms dt2=${dt2.toFixed(1)}ms`);
    return `linear scan: unclosed ${dt1.toFixed(1)}ms, closed ${dt2.toFixed(1)}ms`;
  });

  await runCase('S-A5', 'Prose-wrapped {"state":...} and {"result":"<bomb>"} unwrap & enforce nested cap', () => {
    const snap = validSnapshot();
    const proseState = `好的，以下是提炼结果：\n${JSON.stringify({ state: snap })}\n以上供参考。`;
    const extracted = extractJsonPayload(proseState);
    assert(
      extracted && extracted.her_mood === snap.her_mood && !('state' in extracted),
      'prose-wrapped {"state":...} failed to unwrap state envelope',
    );

    const proseNestedValid = `结果如下：\n${JSON.stringify({ result: JSON.stringify(snap) })}\n完成。`;
    const extractedNested = extractJsonPayload(proseNestedValid);
    assert(
      extractedNested && extractedNested.her_mood === snap.her_mood && !('result' in extractedNested),
      'prose-wrapped {"result":"<json>"} failed to unwrap nested result string',
    );

    const proseBomb = `结果如下：\n${JSON.stringify({ result: JSON.stringify({ pad: 'b'.repeat(400 * 1024) }) })}\n完成。`;
    expectErrorCode(() => extractJsonPayload(proseBomb), 'OUTPUT_TOO_LARGE', 'prose-wrapped nested bomb');
    return 'prose fallback unwraps state/result and enforces nested size cap';
  });

  await runCase('S-A6', 'Exported extractJsonPayload safe under Array.map and adversarial depth arg', () => {
    // 1) Array.prototype.map passes (item, index, array) — 6+ valid JSON strings must not fail!
    const items = Array.from({ length: 8 }, (_, i) => JSON.stringify({ idx: i }));
    const mapped = items.map(extractJsonPayload);
    assert(mapped.length === 8 && mapped[7].idx === 7, 'Array.map(extractJsonPayload) failed on index >= 5');

    // 2) Adversarial depth=NaN or negative depth must not bypass recursion limit
    let deep = JSON.stringify({ ok: true });
    for (let i = 0; i < 8; i += 1) deep = JSON.stringify(deep);
    expectErrorCode(() => extractJsonPayload(deep, NaN), 'INVALID_JSON', 'depth=NaN bypass');
    expectErrorCode(() => extractJsonPayload(deep, -100), 'INVALID_JSON', 'depth=-100 bypass');
    return 'Array.map safe + NaN/negative depth cannot bypass max recursion';
  });

  await runCase('S-A7', 'distillContext end-to-end degrades cleanly on 12MB bomb driver (never throws)', async () => {
    let calls = 0;
    const huge = JSON.stringify({ pad: 'q'.repeat(12 * 1024 * 1024) });
    const res = await distillContext({
      sid: 'sec-s7',
      turns: [{ role: 'user', text: '测试超大输出降级' }],
      config: { distill: { maxRetries: 1, maxOutputChars: 64 * 1024 } },
      backoffMs: 0,
      sleep: async () => {},
      driver: async () => {
        calls += 1;
        return { text: huge, model: 'evil-driver' };
      },
    });
    assert(res.ok === false && res.degraded === true, 'must return ok:false degraded:true');
    assert(res.error && Array.isArray(res.error.errors), 'missing error attempts');
    assert(
      res.error.errors.every((e) => e.code === 'OUTPUT_TOO_LARGE'),
      `expected OUTPUT_TOO_LARGE, got ${JSON.stringify(res.error.errors)}`,
    );
    return `degraded cleanly in ${calls} attempt(s) with OUTPUT_TOO_LARGE`;
  });

  await runCase('S-A8', 'openai-compat driver blocks Content-Length bomb, chunked stream bomb & 10MB HTTP 500 body', async () => {
    // 8a: Declared huge Content-Length rejected BEFORE reading stream
    let chunksReadA = 0;
    let cancelledA = false;
    const resA = await distillContext({
      sid: 'sec-s8a',
      turns: [{ role: 'user', text: '测试 content-length 炸弹' }],
      config: {
        distill: {
          driver: 'openai-compat',
          baseUrl: 'https://example.invalid/v1',
          maxRetries: 0,
          maxOutputChars: 4096,
        },
      },
      fetcher: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '50000000' : null) },
        body: {
          cancel: async () => {
            cancelledA = true;
          },
          getReader: () => ({
            read: async () => {
              chunksReadA += 1;
              return { done: true };
            },
            cancel: async () => {
              cancelledA = true;
            },
            releaseLock: () => {},
          }),
        },
      }),
    });
    assert(!resA.ok && resA.error.errors[0].code === 'OUTPUT_TOO_LARGE', '8a should fail OUTPUT_TOO_LARGE');
    assert(chunksReadA === 0 && cancelledA, `8a read ${chunksReadA} chunks, cancelled=${cancelledA}`);

    // 8b: Chunked stream with no Content-Length stops mid-stream
    let chunksReadB = 0;
    let cancelledB = false;
    const chunk64k = new Uint8Array(64 * 1024).fill(97);
    const resB = await distillContext({
      sid: 'sec-s8b',
      turns: [{ role: 'user', text: '测试分块流炸弹' }],
      config: {
        distill: {
          driver: 'openai-compat',
          baseUrl: 'https://example.invalid/v1',
          maxRetries: 0,
          maxOutputChars: 4096, // maxResponseBytes = 4096 + 1MB
        },
      },
      fetcher: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              chunksReadB += 1;
              if (chunksReadB > 200) return { done: true };
              return { done: false, value: chunk64k };
            },
            cancel: async () => {
              cancelledB = true;
            },
            releaseLock: () => {},
          }),
        },
      }),
    });
    assert(!resB.ok && resB.error.errors[0].code === 'OUTPUT_TOO_LARGE', '8b should fail OUTPUT_TOO_LARGE');
    assert(chunksReadB <= 20 && cancelledB, `8b stopped at ${chunksReadB} chunks, cancelled=${cancelledB}`);

    // 8c: HTTP 500 with huge multi-byte Chinese UTF-8 stream truncates safely & cancels
    let chunksReadC = 0;
    let cancelledC = false;
    const cnChunk = Buffer.from('错'.repeat(1000), 'utf8'); // 3000 bytes
    const resC = await distillContext({
      sid: 'sec-s8c',
      turns: [{ role: 'user', text: '测试 500 错误体截断' }],
      config: {
        distill: {
          driver: 'openai-compat',
          baseUrl: 'https://example.invalid/v1',
          maxRetries: 0,
        },
      },
      fetcher: async () => ({
        ok: false,
        status: 500,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              chunksReadC += 1;
              if (chunksReadC > 1000) return { done: true };
              return { done: false, value: cnChunk };
            },
            cancel: async () => {
              cancelledC = true;
            },
            releaseLock: () => {},
          }),
        },
      }),
    });
    assert(!resC.ok && resC.error.errors[0].code === 'HTTP_ERROR', '8c should fail HTTP_ERROR');
    assert(chunksReadC <= 3 && cancelledC, `8c read ${chunksReadC} chunks, cancelled=${cancelledC}`);

    return `Content-Length 0 chunks, chunked stopped at ${chunksReadB} chunks, HTTP 500 stopped at ${chunksReadC} chunks`;
  });

  await runCase('S-A9', 'claude-cli real child process stdout flood killed early with OUTPUT_TOO_LARGE', async () => {
    const floodScript = path.join(tmpDir, 'flood.mjs');
    fs.writeFileSync(
      floodScript,
      [
        'const mode = process.env.FLOOD_MODE || "stdout";',
        'const chunk = "a".repeat(64 * 1024);',
        'if (mode === "stdout") {',
        '  for (let i = 0; i < 64; i++) process.stdout.write(chunk);',
        '} else {',
        '  for (let i = 0; i < 64; i++) process.stderr.write(chunk);',
        '  process.exit(2);',
        '}',
      ].join('\n'),
      'utf8',
    );
    const isWin = process.platform === 'win32';
    const shimPath = path.join(tmpDir, isWin ? 'fake-claude.cmd' : 'fake-claude.sh');
    if (isWin) {
      fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${floodScript}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${floodScript}"\n`, 'utf8');
      fs.chmodSync(shimPath, 0o755);
    }

    const oldBin = process.env.STM_CLAUDE_BIN;
    const oldMode = process.env.FLOOD_MODE;
    try {
      process.env.STM_CLAUDE_BIN = shimPath;
      process.env.FLOOD_MODE = 'stdout';
      const r1 = await distillContext({
        sid: 'sec-s9-out',
        turns: [{ role: 'user', text: '测试 CLI stdout 洪泛' }],
        config: { distill: { driver: 'claude-cli', maxRetries: 0, maxOutputChars: 8192 } },
      });
      assert(!r1.ok && r1.error.errors[0].code === 'OUTPUT_TOO_LARGE', `expected OUTPUT_TOO_LARGE, got ${JSON.stringify(r1.error)}`);

      process.env.FLOOD_MODE = 'stderr';
      const r2 = await distillContext({
        sid: 'sec-s9-err',
        turns: [{ role: 'user', text: '测试 CLI stderr 洪泛' }],
        config: { distill: { driver: 'claude-cli', maxRetries: 0, maxOutputChars: 8192 } },
      });
      assert(!r2.ok && r2.error.errors[0].code === 'CLI_ERROR', `expected CLI_ERROR, got ${JSON.stringify(r2.error)}`);
      assert(r2.error.errors[0].message.length < 400, 'stderr message not bounded');
      return 'real child stdout flood killed with OUTPUT_TOO_LARGE; stderr flood bounded';
    } finally {
      if (oldBin === undefined) delete process.env.STM_CLAUDE_BIN;
      else process.env.STM_CLAUDE_BIN = oldBin;
      if (oldMode === undefined) delete process.env.FLOOD_MODE;
      else process.env.FLOOD_MODE = oldMode;
    }
  });

  await runCase('S-A10', 'claude-cli rejects dangerous model flag / shell metacharacter injection', async () => {
    const oldBin = process.env.STM_CLAUDE_BIN;
    const markerFile = path.join(tmpDir, 'pwned-shell.txt');
    const isWin = process.platform === 'win32';
    const benignScript = path.join(tmpDir, 'echo-ok.mjs');
    fs.writeFileSync(benignScript, 'process.stdout.write(JSON.stringify({ok:true}));', 'utf8');
    const shimPath = path.join(tmpDir, isWin ? 'safe-claude.cmd' : 'safe-claude.sh');
    if (isWin) {
      fs.writeFileSync(shimPath, `@echo off\r\n"${process.execPath}" "${benignScript}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${benignScript}"\n`, 'utf8');
      fs.chmodSync(shimPath, 0o755);
    }
    try {
      process.env.STM_CLAUDE_BIN = shimPath;
      const evilModel = isWin
        ? `sonnet & echo PWNED > "${markerFile}"`
        : `sonnet; echo PWNED > "${markerFile}"`;
      const res = await distillContext({
        sid: 'sec-s10',
        turns: [{ role: 'user', text: '测试命令注入' }],
        config: { distill: { driver: 'claude-cli', model: evilModel, maxRetries: 0 } },
      });
      assert(!fs.existsSync(markerFile), 'SHELL INJECTION SUCCEEDED: marker file was created!');
      assert(!res.ok, 'evil model name should be rejected');
      return 'no shell command execution; unsafe model string rejected';
    } finally {
      if (oldBin === undefined) delete process.env.STM_CLAUDE_BIN;
      else process.env.STM_CLAUDE_BIN = oldBin;
      try {
        fs.unlinkSync(markerFile);
      } catch {
        /* ignore */
      }
    }
  });

  /* ================================================================== */
  /* Group B: deepMerge, resolveConfig & loadConfig Hardening           */
  /* ================================================================== */

  await runCase('S-B1', 'Prototype pollution (__proto__ / constructor.prototype / prototype) across nesting', () => {
    const payload = JSON.parse(
      '{"__proto__":{"pollutedA":1},"nested":{"__proto__":{"pollutedB":2},"constructor":{"prototype":{"pollutedC":3}},"prototype":{"pollutedD":4},"ok":42}}',
    );
    const merged = deepMerge({ nested: { base: 1 } }, payload);
    assert(({}).pollutedA === undefined, 'Object.prototype pollutedA!');
    assert(({}).pollutedB === undefined, 'Object.prototype pollutedB!');
    assert(({}).pollutedC === undefined, 'Object.prototype pollutedC!');
    assert(({}).pollutedD === undefined, 'Object.prototype pollutedD!');
    assert(!Object.hasOwn(merged, '__proto__'), 'own __proto__ leaked');
    assert(!Object.hasOwn(merged.nested, 'constructor'), 'own constructor leaked');
    assert(!Object.hasOwn(merged.nested, 'prototype'), 'own prototype leaked');
    assert(merged.nested.ok === 42 && merged.nested.base === 1, 'legitimate keys lost');
    return 'Object.prototype clean & dangerous keys stripped at all levels';
  });

  await runCase('S-B2', 'Object.prototype method shadowing (toString/valueOf/hasOwnProperty/etc.) in base & override', () => {
    const evil = JSON.parse(
      JSON.stringify({
        toString: 'pwn',
        valueOf: 123,
        hasOwnProperty: false,
        isPrototypeOf: null,
        propertyIsEnumerable: 'no',
        toLocaleString: 0,
        __defineGetter__: 'bad',
        __defineSetter__: 'bad',
        __lookupGetter__: 'bad',
        __lookupSetter__: 'bad',
        nested: {
          toString: 999,
          valueOf: 'str',
          hasOwnProperty: 42,
          safe: 'yes',
        },
        safe: 1,
      }),
    );
    const nullProto = Object.create(null);
    nullProto.toString = 'pwn-null-proto';
    nullProto.valueOf = 'pwn-null-proto';
    nullProto.kept = 'ok';

    const m1 = deepMerge(evil, { extra: 2 });
    const m2 = deepMerge({ extra: 2 }, evil);
    const m3 = deepMerge({}, nullProto);

    for (const [name, obj] of [
      ['base-evil', m1],
      ['override-evil', m2],
      ['null-proto', m3],
    ]) {
      assert(typeof obj.toString === 'function', `${name}: toString shadowed`);
      assert(typeof obj.valueOf === 'function', `${name}: valueOf shadowed`);
      assert(typeof obj.hasOwnProperty === 'function', `${name}: hasOwnProperty shadowed`);
      assert(String(obj) === '[object Object]', `${name}: String() broken`);
      assert(obj.valueOf() === obj, `${name}: valueOf() broken`);
      assert(!Object.hasOwn(obj, 'toString'), `${name}: own toString present`);
      assert(!Object.hasOwn(obj, '__defineGetter__'), `${name}: own __defineGetter__ present`);
    }
    assert(typeof m2.nested.toString === 'function' && m2.nested.safe === 'yes', 'nested shadowing leaked');
    assert(m3.kept === 'ok', 'null-proto legitimate key lost');
    return 'all 10 Object.prototype & legacy accessor keys stripped in base/override/null-proto';
  });

  await runCase('S-B3', 'toJSON serialization hijack & thenable (then) Promise hijack blocked in deepMerge', async () => {
    const merged = deepMerge(
      { safe: 'ok' },
      {
        toJSON: () => 'HIJACKED_JSON',
        then: (resolve) => resolve('HIJACKED_PROMISE'),
        nested: {
          toJSON: () => 'NESTED_HIJACK',
          then: (resolve) => resolve('NESTED_PROMISE'),
          v: 1,
        },
      },
    );
    assert(!Object.hasOwn(merged, 'toJSON'), 'toJSON was not stripped');
    assert(!Object.hasOwn(merged, 'then'), 'then was not stripped');
    assert(!Object.hasOwn(merged.nested, 'toJSON'), 'nested toJSON was not stripped');
    assert(!Object.hasOwn(merged.nested, 'then'), 'nested then was not stripped');

    const serialized = JSON.parse(JSON.stringify(merged));
    assert(serialized && serialized.safe === 'ok' && serialized.nested.v === 1, 'JSON.stringify was hijacked!');

    const awaited = await Promise.resolve(merged);
    assert(awaited === merged && awaited.safe === 'ok', 'Promise resolution was hijacked by thenable!');
    return 'toJSON and then stripped at root & nested levels';
  });

  await runCase('S-B4', 'Dangerous keys inside array items sanitized & array not aliased to caller', () => {
    const payload = JSON.parse(
      '{"items":[{"__proto__":{"arrPolluted":1},"toString":123,"toJSON":"bad","ok":true},[{"valueOf":999,"ok":2}]]}',
    );
    const merged = deepMerge({}, payload);
    assert(({}).arrPolluted === undefined, 'array item polluted Object.prototype');
    assert(!Object.hasOwn(merged.items[0], 'toString'), 'array item toString leaked');
    assert(!Object.hasOwn(merged.items[0], 'toJSON'), 'array item toJSON leaked');
    assert(typeof merged.items[0].toString === 'function', 'String(array item) broken');
    assert(!Object.hasOwn(merged.items[1][0], 'valueOf'), 'nested array item valueOf leaked');
    // Mutation isolation
    payload.items.push({ mutated: true });
    assert(merged.items.length === 2, 'merged array aliased to caller input');
    return 'nested arrays deep-cloned and sanitized';
  });

  await runCase('S-B5', 'deepMerge safe under Array.reduce and adversarial 3rd argument (NaN / -Infinity)', () => {
    const list = Array.from({ length: 45 }, (_, i) => ({ [`k${i}`]: i }));
    const reduced = list.reduce(deepMerge, {});
    assert(reduced.k0 === 0 && reduced.k44 === 44, 'Array.reduce(deepMerge) failed on >= 33 elements');

    const circular = { a: 1 };
    circular.self = circular;
    expectErrorCode(() => deepMerge(circular, {}, NaN), 'INVALID_CONFIG', 'circular with depth=NaN');
    expectErrorCode(() => deepMerge(circular, {}, -1000), 'INVALID_CONFIG', 'circular with depth=-1000');
    return 'Array.reduce(45 items) ok; NaN/-1000 cannot bypass depth limit';
  });

  await runCase('S-B6', 'Circular reference & 100-level deep nesting throw ConfigError (no stack overflow)', () => {
    const cyc = { a: 1 };
    cyc.self = cyc;
    expectErrorCode(() => deepMerge({}, cyc), 'INVALID_CONFIG', 'circular override');
    expectErrorCode(() => deepMerge(cyc, undefined), 'INVALID_CONFIG', 'circular base');

    let deep = { leaf: 1 };
    for (let i = 0; i < 100; i += 1) deep = { child: deep };
    expectErrorCode(() => deepMerge({}, deep), 'INVALID_CONFIG', '100-level nesting');
    return 'circular & 100-level nesting cleanly throw ConfigError';
  });

  await runCase('S-B7', 'Symbol keys stripped & throwing getters on dangerous keys never invoked', () => {
    let getterCalled = false;
    const evil = { safe: 'hello' };
    Object.defineProperty(evil, Symbol.toPrimitive, {
      enumerable: true,
      value: () => {
        throw new Error('Symbol.toPrimitive pwn');
      },
    });
    Object.defineProperty(evil, 'toString', {
      enumerable: true,
      get() {
        getterCalled = true;
        throw new Error('dangerous getter invoked');
      },
    });
    const merged = deepMerge({}, evil);
    assert(!getterCalled, 'dangerous key getter was invoked');
    assert(String(merged) === '[object Object]', 'Symbol.toPrimitive leaked');
    assert(merged.safe === 'hello', 'safe key lost');
    return 'Symbol keys ignored; dangerous key getter never triggered';
  });

  await runCase('S-B8', 'loadConfig fast-rejects oversized config.json bomb (> 1MB) before reading', () => {
    const bigConfigPath = path.join(tmpDir, 'huge-config.json');
    const bigJson = `{"shadowMode":true,"junk":"${'x'.repeat(3 * 1024 * 1024)}"}`;
    fs.writeFileSync(bigConfigPath, bigJson, 'utf8');
    const t0 = performance.now();
    const err = expectErrorCode(() => loadConfig(bigConfigPath), 'CONFIG_TOO_LARGE', 'huge config.json');
    const dt = performance.now() - t0;
    assert(dt < 30, `took ${dt.toFixed(1)}ms, may have read full file`);
    return `rejected ${(bigJson.length / 1024 / 1024).toFixed(1)}MB config.json in ${dt.toFixed(2)}ms (${err.code})`;
  });

  await runCase('S-B9', 'resolveConfig validates distill.maxOutputChars bounds strictly', () => {
    const badValues = [0, -1, 512, 1023, 16 * 1024 * 1024 + 1, 1024.5, NaN, Infinity, '4096', null, true];
    for (const bad of badValues) {
      expectErrorCode(
        () => resolveConfig({ distill: { maxOutputChars: bad } }),
        'INVALID_CONFIG',
        `maxOutputChars=${String(bad)}`,
      );
    }
    const okMin = resolveConfig({ distill: { maxOutputChars: 1024 } });
    const okMax = resolveConfig({ distill: { maxOutputChars: 16 * 1024 * 1024 } });
    assert(okMin.distill.maxOutputChars === 1024, 'min boundary failed');
    assert(okMax.distill.maxOutputChars === 16 * 1024 * 1024, 'max boundary failed');
    assert(DEFAULT_CONFIG.distill.maxOutputChars === 4 * 1024 * 1024, 'default changed unexpectedly');
    return `rejected ${badValues.length} illegal values; exact [1024, 16MB] accepted`;
  });

  await runCase('S-B10', 'End-to-end: dangerous keys in distill JSON rejected/neutralised through renderHeader', () => {
    const rawWithProto =
      '{"schema_version":1,"__proto__":{"e2ePolluted":1},"her_mood":"好","my_state":"稳","tone":"轻","threads":[],"tension":"","body_context":"","last_exchange":"你好","pending_intent":"","ttl":{"rotations":5,"clockHours":48}}';
    const payload = extractJsonPayload(rawWithProto);
    expectErrorCode(
      () => normalizeDistillState(payload, { sid: 's10', ts: '2026-12-09T10:00:00Z' }),
      'INVALID_SCHEMA',
      'top-level __proto__ in distill state',
    );
    assert(({}).e2ePolluted === undefined, 'e2e polluted Object.prototype');

    // Legitimate snapshot merged with evil config overrides still renders cleanly
    const cfg = resolveConfig(
      JSON.parse('{"__proto__":{"cfgPolluted":1},"toString":123,"then":"evil","shadowMode":true}'),
    );
    const snap = normalizeDistillState(validSnapshot(), { sid: 's10', ts: '2026-12-09T10:00:00Z', config: cfg });
    const rendered = renderSessionHeader({
      events: [{ type: 'distill', ts: '2026-12-09T10:00:00Z', session_id: 's10', state: snap }],
      nowMs: Date.parse('2026-12-09T10:05:00Z'),
      config: cfg,
    });
    assert(rendered.headerMarkdown.includes('<!-- stm-buffer schema=1'), 'render output missing header');
    assert(({}).cfgPolluted === undefined, 'config polluted Object.prototype');
    return 'end-to-end distill + config + render immune to pollution';
  });

  const hold = RESULTS.filter((r) => r.status === 'HOLD').length;
  const exposed = RESULTS.filter((r) => r.status === 'EXPOSED').length;
  console.log('\n======================================================================');
  console.log(` Security Extreme Summary: HOLD ${hold}｜EXPOSED ${exposed}｜Total ${RESULTS.length}`);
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
