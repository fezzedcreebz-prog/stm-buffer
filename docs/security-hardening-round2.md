# 第 2 轮安全加固与极端红队复测记录

本轮针对代码审查指出的两类安全面（`distill.mjs` 超大/多层嵌套输出解析、`config.mjs` `deepMerge` 原型与方法覆写）完成加固后，编写并实跑了 20 项独立红队用例（`tests/extreme-security.mjs`）。

## 1. 首轮红队实跑暴露的 7 项真弱点（初跑：13 HOLD / 7 EXPOSED）

| 用例 | 严重度 | 暴露现象 | 优化修复 |
| --- | :---: | --- | --- |
| `S-A10` | **P0** | Windows 下 `claude-cli` 驱动使用 `shell: true` 且未校验 `distill.model`，恶意模型名 `sonnet & echo PWNED > file` 成功执行任意命令并触发 Node `DEP0190` 警告 | 严格白名单校验 `model`（`SAFE_CLI_MODEL_RE`）与命令路径；非 `.cmd/.bat` 关闭 `shell`，Windows 批处理调用前强制拒绝对 shell 元字符的传入 |
| `S-A5` | **P1** | 正文包裹 `{"state":...}` 或 `{"result":"<nested>"}` 走回退分支时直接 `JSON.parse(slice)`，既未解包 `state`/`result` 又绕过了嵌套长度上限 | 抽取统一 `unwrapParsedPayload()`，正反分支共用解包与 `maxNestedChars` 门禁 |
| `S-B3` | **P1** | `deepMerge` 过滤了 `Object.prototype` 常见方法，但未过滤 `toJSON`（劫持 `JSON.stringify`）与 `then`（把普通对象伪装成 Thenable 劫持 `await`） | 将 `toJSON` 与 `then` 加入 `DANGEROUS_KEYS` 黑名单 |
| `S-B4` | **P1** | `deepMerge` 遇到数组直接透传引用，数组内对象携带的 `toString`/`toJSON`/`__proto__` 逃逸且与调用方共享引用 | 新增 `sanitizeArray()` / `cloneSafeValue()`，在深度上限内递归深拷贝数组并清洗其中对象 |
| `S-B8` | **P1** | `loadConfig` 读取 `config.json` 前未检查文件体积，恶意大配置文件可直接撑爆内存 | 新增 `MAX_CONFIG_FILE_BYTES`（1 MiB），读前 `statSync` + 读后字节双检，超限抛出 `CONFIG_TOO_LARGE` |
| `S-A6` | **P2** | `extractJsonPayload(text, depth, opts)` 直接暴露 `depth`，传入 `Array.map` 时第 6 项起因 `index >= 5` 误报超深，传入 `NaN` / 负数可绕过深度上限 | 隔离内部 `extractJsonPayloadInternal()`，公开入口兼容 `Array.map` 并对非法 `depth` 归一化归零 |
| `S-B5` | **P2** | `deepMerge(base, override, depth)` 暴露内部 `depth`，在 `Array.reduce(deepMerge, {})` 超过 33 项时误触发嵌套上限，传 `NaN` 可绕过循环引用保护 | 隔离内部 `deepMergeInternal()`，公开 `deepMerge(base, override)` 恒从 `depth = 0` 起算 |

## 2. 二次实跑与全量 CI 门禁验证

- `node tests/extreme-security.mjs`：**HOLD 20｜EXPOSED 0｜Total 20**（零 `DEP0190` 警告）
- `node scripts/ci-check.mjs`：**7/7 门禁全绿**（已将 `tests/extreme-security.mjs` 永久纳入本地与 GitHub Actions CI 门禁）。
