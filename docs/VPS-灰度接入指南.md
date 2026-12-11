# VPS 灰度接入指南（Shadow Mode 先看效果，1 秒可回退）

> 适用环境：Ubuntu 22.04 + Node 22 + 现有 Node 聊天桥（示例路径 `/opt/chat-bridge/bridge.js`，按实际路径替换）。  
> 核心原则：**零常驻进程（不额外吃 2G 内存）、不改现有长期记忆与心跳、先灰度观察几天 `header.md` 再开注入、任何异常 1 秒回退。**

---

## 第一步：把代码放到 VPS 并做冒烟自检（不碰现有聊天）

1. 先确认服务器每日自动备份正常，顺手给 `bridge.js` 留一份只读副本：
   ```bash
   cp /opt/chat-bridge/bridge.js /opt/chat-bridge/bridge.js.before-stm
   ```
2. 把本机整个 `stm-buffer/` 目录传到 VPS 的 `/opt/chat-bridge/stm-buffer/`，在 VPS 上跑一遍一键 CI 门禁确认在 Node 22 上 100% 全绿：
   ```bash
   cd /opt/chat-bridge/stm-buffer
   node scripts/ci-check.mjs
   ```
3. 在 `/opt/chat-bridge/stm-data/` 放独立数据目录（与现有 `messages.json` 完全物理隔离，互不覆盖）：
   ```bash
   mkdir -p /opt/chat-bridge/stm-data
   ```

---

## 第二步：配置 `config.json`（先保持 `shadowMode: true`）

把 `/opt/chat-bridge/stm-buffer/config.json` 的关键项确认好：
- `"shadowMode": true`：**灰度观察模式**。会正常记 `events.jsonl`、提炼快照、写出 `header.md` 给你肉眼检查，但 `injectText` 为空，**绝对不会改变当前任何一句真实对话**。
- `distill` 驱动二选一（API key 放环境变量，不要写死进 `config.json`）：
  - **推荐 A（OpenAI 兼容便宜小模型，如 DeepSeek）**：不占 Claude Pro 聊天额度，也不抢 `session.lock`；
  - **备选 B（本机 `claude-cli` + `claude-sonnet-4-6`）**：零额外 API 费用，但注意与现有聊天共享订阅额度。

---

## 第三步：在 `bridge.js` 里只接 3 个极薄挂钩点

等把 `bridge.js` 里“收发消息”和“换窗开新 session”的代码段拉出来核对后，只需接入以下 3 处（全部用 `try / catch` 包裹，STM 任何异常只打日志、**绝不阻塞主聊天**）：

### 1. 每轮收发消息后（CAPTURE）
```js
import {
  appendEvent,
  loadConfig,
  readEvents,
  deriveState,
  distillAndAppend,
  renderSessionHeader,
  writeHeaderArtifact,
  planConsolidation,
} from './stm-buffer/src/index.mjs';

const STM_DIR = '/opt/chat-bridge/stm-data';
const LOG_PATH = `${STM_DIR}/events.jsonl`;
const STORE_PATH = `${STM_DIR}/stm.json`;
const HEADER_DIR = `${STM_DIR}/headers`;

// 收到用户消息或助手回复完成后，仅追加 1 行（耗时 <1ms）
try {
  appendEvent(LOG_PATH, {
    ts: new Date().toISOString(),
    type: 'turn',
    session_id: currentSessionId,
    role: isUser ? 'user' : 'assistant',
    text: messageText,
  });
} catch (err) {
  console.error('[stm capture]', err.message);
}
```

### 2. 识别 `/pin` 与 `/unpin`（你的纠正权）
```js
// 如果用户消息以 "/pin " 开头，直接写入 pin_add（不自动衰减，永远置顶）
appendEvent(LOG_PATH, {
  ts: new Date().toISOString(),
  type: 'pin_add',
  id: `pin-${Date.now()}`,
  text: pinText,
});
```

### 3. 换窗开新 session 时（只读一次：补捞 + 渲染 + 沉淀）
```js
const config = loadConfig('/opt/chat-bridge/stm-buffer/config.json');
const nowMs = Date.now();
const events = readEvents(LOG_PATH);
let state = deriveState(events, nowMs, config);

// 崩机补捞：如果上次窗口没走完 session_end 就断了，先补做一次 distill
if (state.needsCatchupDistill) {
  await distillAndAppend({
    logPath: LOG_PATH,
    storePath: STORE_PATH,
    sid: previousSessionId,
    turns: state.undistilledTurns,
    nowMs,
    config,
  });
  state = deriveState(readEvents(LOG_PATH), nowMs, config);
}

// 渲染 header 并落盘供你肉眼检查；shadowMode=true 时 injectText 为空字符串
// ✅ 正确（命名参数）：renderSessionHeader({ view: state, nowMs, config })
// ❌ 避免位置参数：renderSessionHeader(state, { nowMs, config })
const rendered = renderSessionHeader({ view: state, nowMs, config });
writeHeaderArtifact(HEADER_DIR, new Date(nowMs).toISOString(), rendered);

// 如果 shadowMode=false，把 rendered.injectText 拼到新窗口首轮 system header 中
const stmHeaderToInject = rendered.injectText;

// 记录新窗口开始，并执行到期沉淀计划（纯日志事件，不直接改 ob）
appendEvent(LOG_PATH, { ts: new Date(nowMs).toISOString(), type: 'session_start', session_id: newSessionId });
const plan = planConsolidation(readEvents(LOG_PATH), nowMs, config);
```

---

## 第四步：3 天灰度验收 → 一行切正式 / 1 秒回退

1. **观察 2–3 天**：去 `/opt/chat-bridge/stm-data/headers/` 里打开几份 `header.md`，重点看三件事：
   - 情绪、语气、未完话题抓得准不准、像不像真实温度；
   - `elapsed` 四档开场提示是否自然；
   - `/pin` 是否稳稳排在最上面，总 token 有没有贴着 400 以内。
2. **正式生效**：确认满意后，把 `config.json` 里的 `"shadowMode"` 改成 `false` 即可开始正式注入。
3. **1 秒无损回退**：
   - 只要把 `"shadowMode"` 改回 `true`，立刻停止注入（仍保留日志）；
   - 或者用备份恢复 `bridge.js` 并重启聊天桥服务，100% 回到接入前状态。
