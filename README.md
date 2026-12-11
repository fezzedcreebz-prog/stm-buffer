# stm-buffer

[![CI](https://github.com/fezzedcreebz-prog/stm-buffer/actions/workflows/ci.yml/badge.svg)](https://github.com/fezzedcreebz-prog/stm-buffer/actions/workflows/ci.yml)
![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

**English** | [简体中文](./README.zh-CN.md)

> A zero-dependency short-term memory buffer layer for LLM chat bridges (implementing **STM Buffer Design v0.4**), engineered for a **credible seam across context-window rotations**—preserving conversational warmth, open threads, and elapsed-time awareness without uncanny fake continuity.

Built with pure Node.js ESM (**Node >= 20**)—**no `npm install`, no background daemon, no external database**. Import it directly into a Node.js chat bridge (`<1ms` per turn) or invoke it via its lightweight CLI.

---

## Why This Exists

Long-term memory stores durable facts; the active context window holds what is happening right now. Every time a session rotates, the **temperature of the conversation**—mood, tone, unfinished threads, and how long it has been since the last message—falls through the crack.

`stm-buffer` bridges that gap with four decoupled components and six strict iron rules:

1. **CAPTURE (`src/log.mjs`)**: Single-writer append-only `events.jsonl` as the sole source of truth. Tolerates and reports corrupt/torn lines without crashing replay.
2. **DECAY & Pure State (`src/state.mjs`)**: Zero IO, deep-frozen immutable outputs.
   - Only **substantial sessions (`>= 3` turns)** count toward TTL—repeated quick reconnects never drain the buffer;
   - `elapsed` is measured strictly from the **user's last turn**, never reset by system/distill events;
   - Crash recovery (`findUndistilledTurns`) triggers catch-up distillation even when `session_end` was never written;
   - Pure, idempotent consolidation planning (`planConsolidation`): open threads surviving `>= 3` rotations promote at high priority; peacefully resolved threads promote at low priority (preventing LTM from becoming a "conflict museum"); expired temporary tone settles per `entry_id`.
3. **DISTILL (`src/distill.mjs`)**: Independent structured-JSON distillation (supports `openai-compat`, local `claude-cli`, and deterministic offline drivers) with bounded backoff retries and graceful fallback to **last completed snapshot + raw transcript tail**.
4. **INJECT & Budgeted Render (`src/render.mjs`)**:
   - **Intent vs. Behavior Split**: `distill` stores time-independent facts; `render` picks `opening_mode` strictly from `elapsed` (`<5m continue` · `5m–2h light_pickup` · `2h–8h natural_reentry` · `8h+ new_day`);
   - **User `/pin` Override**: Sticky pins never decay on TTL, always render above model inferences, and are never dropped;
   - **Hard 400-Token Budget with Whole-Field Clipping**: Drops `lowest-heat threads → body_context → my_state → tone` whole—never truncates mid-sentence, never drops `/pin`, `her_mood`, `last_exchange`, or `pending_intent`;
   - **Prompt/Markdown Boundary Hardening**: Inline sanitization strips NUL, ANSI escapes, bidi overrides, zero-width characters, line breaks, and forged fences/HTML comments;
   - **Shadow Mode (`shadowMode: true` by default)**: Writes `header.md` to disk for human inspection while injecting `""` into live chat until you flip one config flag.

---

## Architecture

```mermaid
flowchart TD
    A["Chat turns & session rotations"] --> B["CAPTURE: log.mjs<br/>Append-only events.jsonl (single writer)"]
    B --> C["DECAY: state.mjs<br/>Zero-IO pure state, TTL & elapsed"]
    C -->|Undistilled turns found| D["DISTILL: distill.mjs<br/>Structured JSON + retry + fallback"]
    D --> E["STORE: store.mjs<br/>Atomic stm.json + stm.last_good.json"]
    C --> F["RENDER: render.mjs<br/>4-tier elapsed + 400-token whole-field clip + /pin"]
    F --> G["Write header.md artifact<br/>Shadow mode first, 1-flag cutover"]
    C --> H["planConsolidation<br/>High/low promote or per-entry settled"]
```

---

## Quick Start

Requires **Node.js >= 20**. Zero dependencies to install.

```bash
# 1. Run the full local CI gate (1A core + 1B render/CLI + 27 extreme cases + Round 2 verify + demo + hygiene)
node scripts/ci-check.mjs

# 2. Run the offline end-to-end walkthrough demo
node src/cli.mjs demo
```

CLI commands for shell / bridge integration:

```bash
node src/cli.mjs capture --data-dir ./data --sid s1 --role user --text "Just finished up"
node src/cli.mjs pin --data-dir ./data --id deadline --text "Busy week ahead, keep things light"
node src/cli.mjs session-start --data-dir ./data --sid s2 --json
node src/cli.mjs session-end --data-dir ./data --sid s2 --distill
node src/cli.mjs sweep --data-dir ./data --json
node src/cli.mjs unpin --data-dir ./data --id deadline
```

---

## Library Usage

```js
import {
  appendEvent,
  loadConfig,
  readEvents,
  deriveState,
  distillAndAppend,
  renderSessionHeader,
  writeHeaderArtifact,
} from './src/index.mjs';

const config = loadConfig('./config.json');
appendEvent('./data/events.jsonl', {
  ts: new Date().toISOString(),
  type: 'turn',
  session_id: 's1',
  role: 'user',
  text: 'Back from my meeting!',
});

const nowMs = Date.now();
const state = deriveState(readEvents('./data/events.jsonl'), nowMs, config);
const rendered = renderSessionHeader({ view: state, nowMs, config });
writeHeaderArtifact('./data/headers', new Date(nowMs).toISOString(), rendered);
// In shadowMode=true, rendered.injectText is "" while header.md is written for audit
```

---

## Test Suite, Extreme Audits & CI

GitHub Actions (`.github/workflows/ci.yml`) runs `node scripts/ci-check.mjs` across **Ubuntu & Windows × Node 20 / 22**:

| Suite | Command | Coverage |
|---|---|---|
| Core skeleton (1A) | `node tests/test-core.mjs` | 11 groups / 153 assertions: substantial-session TTL, monotonicity, crash catch-up, `/pin`, pure freeze, atomic store + 3-level fallback |
| Distill / Render / CLI (1B) | `node tests/test-render-cli.mjs` | 11 groups / 271 assertions: 4-tier opening modes, whole-field 400-token clipping, retries & graceful fallback, Shadow Mode, E2E CLI |
| Round 1 extreme & crash stress | `node tests/extreme-stress.mjs` | 27/27 HOLD (0 EXPOSED): multi-process concurrent writes, mid-file corrupt lines, 20 rotations + 15 reconnects, injection defense, 5,000-event perf (~88ms) |
| Round 2 patch & crash-leftover verify | `node tests/test-round2-verify.mjs` | 4/4 pass: `enforceFieldLimits`, multi-vector breakout defense, multi-generation per-entry `tone` settlement, orphaned `.tmp` recovery |

Full audit reports & rollout docs:
- [docs/extreme-test-round1.md](./docs/extreme-test-round1.md) & [docs/fix-round1.md](./docs/fix-round1.md)
- [docs/VPS-灰度接入指南.md](./docs/VPS-灰度接入指南.md) (Shadow Mode rollout & 1-second rollback guide)

---

## Repository Layout

```text
stm-buffer/
├── .github/workflows/ci.yml        # Cross-platform GitHub Actions CI
├── scripts/ci-check.mjs            # Shared local & cloud CI gate
├── config.json                     # Externalized TTL, budgets & shadowMode
├── package.json                    # Zero-dependency ESM
├── README.md                       # English README (this file)
├── README.zh-CN.md                 # 简体中文 README
├── LICENSE                         # MIT
├── src/
│   ├── schema.mjs                  # Versioned schema + inline sanitizer
│   ├── config.mjs                  # Safe config loader & validation
│   ├── log.mjs                     # Append-only events.jsonl
│   ├── state.mjs                   # Zero-IO pure decay, catch-up & consolidation
│   ├── store.mjs                   # Atomic JSON writes + last_good fallback
│   ├── distill.mjs                 # Structured LLM distillation + retry/fallback
│   ├── render.mjs                  # 4-tier opening + budgeted whole-field render
│   ├── cli.mjs                     # Lightweight CLI & offline demo
│   └── index.mjs                   # Public API exports
├── tests/                          # 4 automated suites (all enforced in CI)
└── docs/                           # Architecture plan, stress reports & VPS guide
```

## License

MIT
