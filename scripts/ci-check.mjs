/**
 * stm-buffer · Local & GitHub Actions CI Gate (zero dependencies)
 */

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const CHECKS = [
  { name: 'Core skeleton tests (1A: 11 groups / 153 assertions)', args: ['tests/test-core.mjs'], mustMatch: [/11\/11 test groups passed/] },
  { name: 'Distill / Render / CLI tests (1B: 11 groups / 271 assertions)', args: ['tests/test-render-cli.mjs'], mustMatch: [/11\/11 test groups passed/] },
  { name: 'Round 1 extreme & crash stress gate (27 cases, EXPOSED 0)', args: ['tests/extreme-stress.mjs'], mustMatch: [/HOLD 27｜EXPOSED 0/] },
  { name: 'Round 2 security hardening red-team gate (20 cases, EXPOSED 0)', args: ['tests/extreme-security.mjs'], mustMatch: [/HOLD 20｜EXPOSED 0/] },
  { name: 'Stage 0 debug logger extreme red-team gate (16 cases, EXPOSED 0)', args: ['tests/extreme-debug.mjs'], mustMatch: [/HOLD 16｜EXPOSED 0/] },
  { name: 'v0.4.x evolution, granularity, render-safety & DeepSeek red-team gate (20 cases, EXPOSED 0)', args: ['tests/extreme-evolution.mjs'], mustMatch: [/HOLD 20｜EXPOSED 0/] },
  { name: 'Round 2 patch & crash-leftover verification (4 cases)', args: ['tests/test-round2-verify.mjs'], mustMatch: [/0 failed/] },
  { name: 'End-to-end offline demo', args: ['src/cli.mjs', 'demo'], mustMatch: [/演示结束/] },
];

function runCheck(check) {
  const start = Date.now();
  const proc = spawnSync(process.execPath, check.args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const ms = Date.now() - start;
  const out = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;
  if (proc.status !== 0) return { ok: false, ms, detail: `exit ${proc.status}: ${out.slice(-500)}` };
  for (const re of check.mustMatch) {
    if (!re.test(out)) return { ok: false, ms, detail: `missing match ${re}` };
  }
  return { ok: true, ms, detail: 'ok' };
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function checkHygiene() {
  const start = Date.now();
  const issues = [];
  for (const rel of [
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'package.json',
    'config.json',
    '.github/workflows/ci.yml',
    'docs/VPS-灰度接入指南.md',
  ]) {
    try {
      const st = statSync(join(ROOT, rel));
      if (!st.isFile() || st.size === 0) issues.push(`missing or empty ${rel}`);
    } catch {
      issues.push(`missing ${rel}`);
    }
  }
  const forbidden = [
    { label: 'Windows user path', regex: /[A-Za-z]:\\Users\\/ },
    { label: 'macOS user path', regex: /\/Users\/[A-Za-z0-9._-]+\// },
    { label: 'Hardcoded private IP', regex: /\b(?!(?:127\.0\.0\.1|0\.0\.0\.0|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+))\d{1,3}(?:\.\d{1,3}){3}\b/ },
  ];
  for (const file of walk(ROOT)) {
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    if (rel === 'scripts/ci-check.mjs') continue;
    if (rel.endsWith('.tmp')) {
      issues.push(`leftover tmp: ${rel}`);
      continue;
    }
    const text = readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      if (rule.regex.test(text)) issues.push(`${rule.label} in ${rel}`);
    }
  }
  return { ok: issues.length === 0, ms: Date.now() - start, detail: issues.join('; ') };
}

console.log('======================================================================');
console.log(` stm-buffer · CI Gate Runner (Node ${process.version} | ${process.platform})`);
console.log('======================================================================\n');

let passed = 0;
let failed = 0;
for (const check of CHECKS) {
  const r = runCheck(check);
  if (r.ok) {
    passed += 1;
    console.log(`  [PASS] ${check.name} (${r.ms}ms)`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${check.name} (${r.ms}ms)\n         ${r.detail}`);
  }
}

const h = checkHygiene();
if (h.ok) {
  passed += 1;
  console.log(`  [PASS] Repository hygiene, bilingual README & privacy check (${h.ms}ms)`);
} else {
  failed += 1;
  console.error(`  [FAIL] Repository hygiene, bilingual README & privacy check (${h.ms}ms)\n         ${h.detail}`);
}

console.log('\n======================================================================');
console.log(` Summary: ${passed} passed / ${failed} failed (total ${passed + failed} gates)`);
console.log('======================================================================');
process.exit(failed === 0 ? 0 : 1);
