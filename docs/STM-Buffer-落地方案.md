# STM Buffer 接地气落地方案（基于 Design v0.4 × 当前 VPS 架构）

> 目标：在不动现有线上聊天桥的情况下，先在本地把 **STM Buffer（跨窗口“不失温”短期记忆层）** 做成可运行、过极端测试的独立模块；最后一步再通过灰度开关挂进 VPS 的聊天桥 `bridge.js`。

---

## 1. 一个务实的技术选型：为什么用零依赖 Node.js ESM（而不是 Python）

虽然原设计稿里的文件名示意是 `.py`，但结合你的真实环境，改成 **零依赖 Node.js ESM（`*.mjs`）** 明显更稳更省心：
1. **和主力入口天然无缝**：VPS 主力聊天桥 `/opt/chat-bridge/bridge.js` 本身就是 **Node 22**，同语言可以直接 `import` 调用（耗时 <1ms），不用每发一条消息就额外拉起一个 Python 子进程，对 **2G 内存轻量 VPS** 友好得多；
2. **本机立刻可实跑验证**：你这台电脑目前没有装 Python，但自带 Node，改用 Node 咱们现在就能直接实跑单元测试、崩溃写盘压测和 20 轮换窗模拟；
3. **依然保留独立 CLI**：同时提供 `node src/cli.mjs ...` 命令行入口，后面不管别的脚本或定时器想调用都能直接调。

---

## 2. 严格落实 v0.4 的 6 条铁律与 4 个组件

| 组件 | 文件 | 职责与硬边界 |
|---|---|---|
| **数据模型与版本** | `src/schema.mjs` | 第 0 天带 `schema_version: 1`（只放进 distill `state` 内，不在事件外壳重复）；校验事件、快照与 pin 结构 |
| **外部配置** | `src/config.mjs` + `config.json` | 外置全部 TTL（默认 5 次实质会话 / 48 小时）、token 预算（STM 400 / elapsed 50 / ob 1500 / tail 800）、`shadowMode: true`（先观察不注入）与 distill 模型配置 |
| **CAPTURE（唯一真相源）** | `src/log.mjs` | 只追加写 `events.jsonl`（单写者），记录 `turn` / `session_start` / `session_end` / `distill` / `pin_add` / `pin_remove` / `promote` / `settled`；读回时检测半截坏行不崩溃 |
| **DECAY & 状态派生（纯函数）** | `src/state.mjs` | **零 IO、绝不修改输入**：`countSubstantialSessions`（仅 ≥3 轮的会话计入 TTL，短重连不消耗寿命）、`alive`、`heat`、`deriveState`、`elapsed`（严格以她上一条消息为准，而非最后一条系统事件）、`findUndistilledTurns`（崩机补捞判断）、`planConsolidation`（到期提升进 `ob` 或写 `settled`，不偏心只留冲突） |
| **原子落盘** | `src/store.mjs` | 写 `stm.json` 走同目录临时文件 → fsync → rename 原子替换，并保留 `stm.last_good.json`；写一半崩溃后下次读取自动回退 `last_good` 并可从 `events.jsonl` 完整重放 |
| **DISTILL（温度提炼）** | `src/distill.mjs` | 独立调用小模型（支持 OpenAI 兼容 API 如 DeepSeek、本机 `claude -p --model claude-sonnet-4-6`、及测试用确定性驱动），强制结构化 JSON 输出；失败退避重试，重试失败优雅降级为「上一次快照 + 原始对话尾部」 |
| **INJECT（预算裁剪与渲染）** | `src/render.mjs` | 按 `elapsed` 四档（`<5min` / `5min–2hr` / `2–8hr` / `8hr+`）决定 `opening_mode`（**只由 render 决定开场动作，不和 distill 里的静态意图混写**）；`/pin` 永远置顶不自动衰减；STM 超 400 token 时按顺序整字段丢弃：`lowest-heat threads` → `body_context` → `my_state` → `tone`，**绝不半句截断，绝不丢 `her_mood` / `last_exchange` / `pending_intent`**；同步写出 `header.md` 方便人工肉眼复盘 |
| **CLI 与演示** | `src/cli.mjs` | 提供 `capture` / `session-start` / `session-end` / `pin` / `unpin` / `distill` / `sweep` / `render` / `demo` |

---

## 3. 分小步开发与验收计划（每步小块做、每步真跑测）

- **小任务 1A（核心骨架底座）**：`schema.mjs`、`config.mjs`、`log.mjs`、`state.mjs`、`store.mjs` + `tests/test-core.mjs`（验证单调性、幂等、不复活、实质会话计数、崩机补捞判断、原子写盘与 `last_good` 回退）。
- **小任务 1B（提炼、渲染与 CLI）**：`distill.mjs`、`render.mjs`、`cli.mjs` + `tests/test-render-cli.mjs`（验证 4 档时间开场、预算整字段裁剪、`/pin` 置顶、降级回退与端到端演示）。
- **小任务 1C（极端测试 & 崩溃注入 → 优化）**：写盘中途强杀/半截 JSONL 坏行、5 次短重连不耗 TTL、20 轮换窗重放、极端超长字段预算溢出、新消息推翻旧快照的冲突提示验证，打完坑修彻底。
- **小任务 2（VPS 灰度接线）**：结合你拉出的 `bridge.js` 换窗接线代码，输出带 `shadowMode` 一键开关的薄对接补丁，先试跑看 `header.md` 效果再正式打开注入。
