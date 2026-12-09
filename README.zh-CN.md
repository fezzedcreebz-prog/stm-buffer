# stm-buffer

[![CI](https://github.com/fezzedcreebz-prog/stm-buffer/actions/workflows/ci.yml/badge.svg)](https://github.com/fezzedcreebz-prog/stm-buffer/actions/workflows/ci.yml)
![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)
![零依赖](https://img.shields.io/badge/dependencies-0-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

[English](./README.md) | **简体中文**

> 零外部依赖的短期记忆缓冲层（基于 **STM Buffer Design v0.4** 实现）——主打跨窗口切换时**“不失温”**（credible seam），而非强行假装无缝续聊。

使用纯 Node.js ESM（要求 Node >= 20），**无需 `npm install`、零常驻后台进程、零数据库**，可直接 `import` 进 Node 聊天桥（如 `bridge.js`），也提供独立 CLI 供任意脚本或定时任务调用。

---

## 它解决什么问题

每次上下文窗口轮换时，长期记忆保存“重要事实”，当前窗口装“正在聊的话”，但**当下的对话温度、情绪、未完话题、以及离上次聊了多久的时间感**很容易掉进缝里。

`stm-buffer` 用四个解耦模块与六条铁律接住这层短期缓冲：

1. **CAPTURE（`src/log.mjs`）**：单写者只追加 `events.jsonl`（唯一真相源）；读回时自动跳过半截损坏行并记明细。
2. **DECAY & 纯函数状态（`src/state.mjs`）**：零 IO、输入冻结零变异；只把 `>= 3` 轮的实质会话计入 TTL（反复短重连不耗寿命）；`elapsed` 严格按用户上一条消息计算；崩溃漏写 `session_end` 时自动触发 `catch-up distill`；到期后输出幂等沉淀计划（持续 ≥3 轮高优提进长期记忆、和平解决低优提进、临时情绪按 `entry_id` 标 `settled`）。
3. **DISTILL（`src/distill.mjs`）**：结构化 JSON Schema 提炼（支持 `openai-compat`、本机 `claude -p`、以及离线测试驱动），只写时间无关的意图，失败退避重试，全失败优雅降级为「上次快照 + 原始对话尾部」。
4. **INJECT & 预算裁剪（`src/render.mjs`）**：
   - 按 `elapsed` 四档（`<5min continue` / `5min–2hr light_pickup` / `2–8hr natural_reentry` / `8hr+ new_day`）决定开场方式；
   - `/pin` 纠正权永远置顶、不自动衰减、优先级高于模型推断；
   - 严格硬控 400 token 预算，超限时按 `lowest-heat threads → body_context → my_state → tone` **整字段丢弃、绝不半句截断**，永不丢弃 `/pin`、`her_mood`、`last_exchange`、`pending_intent`；
   - 单行清洗与控制字符剥离防 Markdown / Prompt 注入；默认 `shadowMode: true` 只写 `header.md` 不干扰真实对话。

---

## 架构图

```mermaid
flowchart TD
    A["聊天消息 / 换窗事件"] --> B["CAPTURE: log.mjs<br/>单写者只追加 events.jsonl"]
    B --> C["DECAY: state.mjs<br/>零 IO 纯函数派生状态与衰减"]
    C -->|存在未提炼对话| D["DISTILL: distill.mjs<br/>结构化 JSON + 重试 + 降级"]
    D --> E["STORE: store.mjs<br/>原子写 stm.json + last_good 兜底"]
    C --> F["RENDER: render.mjs<br/>四档 elapsed + 400 token 整字段裁剪 + /pin 置顶"]
    F --> G["落盘 header.md<br/>shadowMode 先观察，再一键开注入"]
    C --> H["planConsolidation<br/>到期高/低优 promote 或按 entry_id settled"]
```

---

## 快速开始

要求：**Node.js >= 20**，无需安装任何依赖。

```bash
# 1. 一键跑完完整 CI 门禁（核心 153 + 渲染/CLI 271 + 27 项极端压测 + 二轮验证 + 离线演示 + 隐私扫描）
node scripts/ci-check.mjs

# 2. 跑纯离线中文演示（不联网、不改仓库文件）
node src/cli.mjs demo
```

常用 CLI 子命令：

```bash
node src/cli.mjs capture --data-dir ./data --sid s1 --role user --text "刚忙完"
node src/cli.mjs pin --data-dir ./data --id deadline --text "这周赶交付，节奏放慢一点"
node src/cli.mjs session-start --data-dir ./data --sid s2 --json
node src/cli.mjs session-end --data-dir ./data --sid s2 --distill
node src/cli.mjs sweep --data-dir ./data --json
node src/cli.mjs unpin --data-dir ./data --id deadline
```

---

## 灰度接入与测试验证

- **跨平台 CI（`.github/workflows/ci.yml`）**：每次 push / PR 在 **Ubuntu + Windows × Node 20 / 22** 自动跑 `node scripts/ci-check.mjs`；
- **全套测试覆盖**：1A 核心底座（11 组 / 153 断言）+ 1B 提炼/渲染/CLI（11 组 / 271 断言）+ 第 1 轮极端与崩溃压测（**27/27 HOLD，EXPOSED 0**）+ 第 2 轮修补与强杀 `.tmp` 恢复验证（4/4）；
- **5,000 条历史事件性能实测**：全链路约 **88ms**，适合 2 核 / 2G 内存轻量 VPS 无常驻按需运行；
- **VPS 灰度接入指南**：详见 [docs/VPS-灰度接入指南.md](./docs/VPS-灰度接入指南.md)（支持 `shadowMode: true` 先落盘 `header.md` 观察、1 秒无损回退）。

## License

MIT
