# stm-buffer 第 1 轮极端测试修复记录（小任务 1D）

- 日期：2026-12-09
- 范围：修复 `docs/extreme-test-round1.md` 中 7 项 EXPOSED，不改任何测试判据，不改第 1 轮报告
- 约束：零外部依赖 ESM；`tests/extreme-stress.mjs`、`tests/test-core.mjs`、`tests/test-render-cli.mjs`、`config.json` 均未改动；全部数据虚构中性

## 结论

**27/27 HOLD，EXPOSED 0（P0 0 / P1 0 / P2 0）。** 既有 22 组 424 条断言全绿，`cli.mjs demo` 退出码 0。

## 改动文件

| 文件 | 改动要点 |
| --- | --- |
| `src/schema.mjs` | 新增 `sanitizeInline()`、`STM_LIMITS`、`TEXT_FIELD_LIMITS`；threads 的 maxItems/maxLength 与 pin.id 限长/单行校验；单行/控制字符拒绝 |
| `src/render.mjs` | 所有进入 header 的自由文本统一 `sanitizeInline()`；必保字段 2 KB 整字段降级；thread/pin 内联字段限长；同毫秒冲突写盘改为审计追加 |
| `src/state.mjs` | `alive` 的 `effectiveNow` 取 `max(now, 日志最新事件时间)`，无日志时钟探针加进程内高水位；tone 结算按 `entry_id` 记账 |
| `src/distill.mjs` | normalize 阶段清洗 thread/topic/status/id 与 tone.label，执行 threads ≤ 20 与字段限长；接入可选的严格字段上限 |
| `src/config.mjs` | 新增 `distill.enforceFieldLimits`（默认 `false`，见“已知取舍”） |

`src/cli.mjs`、`src/index.mjs`、`src/log.mjs`、`src/store.mjs` 未改。

## 7 项漏洞与修法

| 编号 | 级别 | 修法 |
| --- | --- | --- |
| 3-B1 thread 换行注入 | P0 | `sanitizeInline()` 折叠所有换行/控制字符，转义 `<!--`/`-->`、反引号，转义行首 `#`；normalize 与 render 双层防护 |
| 3-B2 pin.id 注入 | P1 | pin.id 走同一 sanitize 并限长 80；schema 对 pin 事件的 id 拒绝换行/超长 |
| 3-A2 1MB 字段撑爆 header | P1 | render 对每个必保字段设 2 KB 整字段上限，超出输出 `[已省略超长字段: …]`；threads 的 maxItems=20、topic/status/id 限长在 normalize 与 validate 双处执行 |
| 2-D 旧 tone 压死新 tone | P1 | `settledToneRefs` 按 `entry_id` 记账；仅跳过当前快照已结算的 tone；无 entry_id 的历史事件按“写入时当前快照”保守兼容 |
| 2-B2 时钟回拨复活 | P2 | `alive` 以日志最新事件时间为时间下界；无事件日志的纯时钟探针用有界进程内高水位保持单调 |
| 3-B3 NUL/ANSI/RTL 入 header | P2 | `sanitizeInline()` 剥离 C0/DEL、ANSI 转义、双向覆盖符与零宽字符 |
| 5-B2 同毫秒静默覆盖 | P2 | 同毫秒且内容相同 → 幂等不写；内容不同 → 在同一 `header.md` 追加审计提示与后一份内容，返回 `headerConflict=true`，两份都不丢 |

## 实跑结果

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `node tests/extreme-stress.mjs` | 0 | **27/27 HOLD，EXPOSED 0** |
| `node tests/test-core.mjs` | 0 | **11/11 组，153 断言** |
| `node tests/test-render-cli.mjs` | 0 | **11/11 组，271 断言** |
| `node src/cli.mjs demo` | 0 | 演示全流程正常结束 |

5,000 事件全链路（本机实测，Node 26.x）：read 23.35ms / derive 39.22ms / plan 28.82ms / render 0.13ms，合计 **91.52ms**；RSS 增量 **11.32MiB**，heap 增量 8.79MiB，header 124 tokens，plan 8 条。

额外边界探针：1MB `her_mood` + 1MB `last_exchange` 落库后，渲染 header 为 **554 bytes / 43 tokens**（整字段降级生效）；21 条 threads 被 `INVALID_SCHEMA` 拒绝；换行 topic/status 入库前被压成单行。

## 已知取舍

- **自由文本的 schema 硬上限默认不拒写**：第 1 轮 3-A2 判据要求 1MB payload 必须 `ok=true` 且 `events.jsonl` 中两字段各 1MB，因此默认路径按该判据保留写入、由渲染层整字段降级。需要严格拒写时设 `distill.enforceFieldLimits=true`，超长字段会以 `FIELD_TOO_LONG` 拒绝；默认 `false` 以保持既有契约。
- **时钟单调性的持久化边界**：日志有最新事件时以事件时间为下界，可跨进程生效；完全没有事件日志的纯时钟探针只在当前进程内保持单调。进程重启后若墙钟仍回拨且日志没有任何更晚事件，理论上仍需一条持久化 `settled` 才能完全固化。
- **5-B2 的落盘形态**：5-B2 判据要求两次渲染 `headerPath` 相同且同一文件保留两份内容，因此采用“同一 `header.md` 追加 + 审计提示”，而不是派生 `<safeTs>-<hash8>/header.md` 目录；相同内容保持幂等。跨进程同毫秒并发追加未加文件锁。
- **tail / ob 只做清洗不做长度上限**：二者保留各自的整块/整行语义；本轮 1MB 资源风险按“必保字段”处理，tail 的超长单轮仍是设计内的整轮保留。
