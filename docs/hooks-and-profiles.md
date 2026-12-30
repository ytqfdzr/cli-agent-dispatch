# Profiles 策略与 Hooks 门禁说明

## 1. `--profile` 配额池策略

不同 CLI 平台的积分体系不可直接按倍率换算，因此 `multi-cli-agent-router` 统一使用**平台内档位（`free` / `low` / `mid` / `high`）**与 **`profiles`** 组合调度：

| Profile | 适用场景 | 筛选与排序行为 | 思考/窗口调节 |
| :--- | :--- | :--- | :--- |
| `quality`（默认） | 日常主力开发与排错 | 严格遵循各泳道预设顺序，遇额度/环境故障跨 CLI 顺延 | 保持候选默认 `reasoningEffort` 与 `contextWindow` |
| `budget` | 常规小改与全平台省分 | 仅保留 `free`/`low` 档位候选，按 `free -> low` 排序（若泳道全为 `mid` 则自动保留原列表） | 非 `free` 模型思考降一档（`high -> medium` 等），窗口封顶 `200k`；`free` 模型保持原配置不降档 |
| `drain-codearts` | 优先消耗华为 CodeArts 每日/临期积分池 | 候选按 `codearts -> codebuddy -> qoder` 优先排序 | 保持候选默认参数 |
| `drain-codebuddy` | 优先消耗腾讯 CodeBuddy 积分池 | 候选按 `codebuddy -> qoder -> codearts` 优先排序 | 保持候选默认参数 |
| `drain-qoder` | 优先消耗 Qoder 积分池 | 候选按 `qoder -> codebuddy -> codearts` 优先排序 | 保持候选默认参数 |

> 命令行显式传入 `--effort` 或 `--context` 时，优先级高于 Profile 的自动降档/封顶规则。

### 自定义 Profile

可在 `~/.agent-router.json` 或 `.specs/router.config.json` 中新增或覆盖 `profiles.<name>`：

```json
{
  "profiles": {
    "budget-codearts": {
      "description": "优先消耗 CodeArts 且仅允许 free/low 档位",
      "poolPriority": ["codearts", "codebuddy", "qoder"],
      "allowedTiers": ["free", "low"],
      "downgradeEffort": true,
      "capContext": "200k"
    }
  }
}
```

## 2. Hooks 门禁机制与退出码

可在项目 `.specs/router.config.json` 中配置 `hooks.preDispatch` 与 `hooks.postVerify`（支持字符串或命令数组，按顺序在 `workDir` 下通过 Shell 执行；参考 `examples/project-override.example.json`）：

- **`hooks.preDispatch`**：在调用任何外部 CLI 之前执行。典型用途是拦截 `main`/`master` 分支直接改码、检查工作区依赖是否就绪。任一命令返回非 0 时立即终止派单，**退出码为 `23`**。
- **`hooks.postVerify`**：在外部 CLI 返回退出码 `0` 后立即在本地执行。典型用途是自动运行单元测试、类型检查或 Lint，防止外部模型口头宣称“已通过”。任一命令返回非 0 时判定验收失败并记录指标，**退出码为 `24`**（不会自动切换到下一个候选，避免脏工作区被二次覆盖）。

### 单任务命令行覆盖（`--writable-paths` / `--post-verify`）

除项目级配置外，单任务派单还可通过命令行追加针对本次任务的契约（`--batch` 编排时由 Manifest 的 `writablePaths` / `ignorePaths` / `postVerify` 自动透传为以下参数）：

- **`--post-verify <cmd>`**：可重复传入多条命令，在 `hooks.postVerify` 之后按顺序于 `workDir` 下通过 Shell 执行；任一失败即判定验收失败并退出 `24`（`--skip-hooks` 会同时跳过 `hooks` 与命令行 `--post-verify`）。示例：`--post-verify "npm test" --post-verify "npm run lint"`。
- **`--writable-paths <globs>`**：逗号分隔的独占可写 glob，可重复传入累加。外部 CLI 返回 `0` 后审计全部改动，超出范围的文件触发 `SCOPE_VIOLATION`（**退出码 `26`**）。
- **`--ignore-paths <globs>`**：逗号分隔的忽略 glob，可重复传入累加，不计入 `SCOPE_VIOLATION` 与脏工作区快照（如 `build/**,install/**,**/__pycache__/**`）。

多波次 DAG 并发编排（`--batch`）及其 `25` / `27` 退出码的完整说明见 [parallel-dispatch.md](parallel-dispatch.md)。

### 统计指标与结构化结果回传

- **`--stats [--since <dur>] [--json]`**：聚合 `~/.agent-router-metrics.jsonl` 中的历史派单指标。`--since` 支持 `30m` / `24h` / `7d` / `1w` 等时长格式；`--json` 输出机器可读 JSON（也可直接运行 `npm run stats`）。示例：
  ```bash
  node ./skills/multi-cli-agent-router/scripts/dispatch.js --stats --since 24h
  node ./skills/multi-cli-agent-router/scripts/dispatch.js --stats --json
  npm run stats
  ```
- **`--result-file <path>`**：将本次派单终态以原子写入方式保存为结构化 JSON（`schemaVersion` / `ok` / `exitCode` / `executedBy` / `model` / `logicalModel` / `effort` / `context` / `durationSec` / `inputTokens` / `outputTokens` / `speedTokPerSec` / `speedMode` / `reason` / `fallbackCount` / `attempts` 等字段），供 `--batch` 编排器与外部脚本消费。

### 退出码速查

| 退出码 | 含义 |
| :--- | :--- |
| `0` | 执行成功（或 `--doctor` / `--list-lanes` / `--dry-run` 正常结束） |
| `1` | 参数错误、SPEC 文件缺失、无可用候选模型，或外部 CLI 改码后报错退出 |
| `23` | `hooks.preDispatch` 门禁校验失败，已阻止派单 |
| `24` | 外部 CLI 返回 0，但本地 `hooks.postVerify` 或命令行 `--post-verify` 验收校验失败 |
| `25` | 编排预检失败：DAG 存在环依赖，或同波次（无偏序关系）任务 `writablePaths` 存在并发冲突 |
| `26` | `SCOPE_VIOLATION`：外部 CLI 越界修改了 `--writable-paths` / `writablePaths` 之外的文件 |
| `27` | `DEP_CONFLICT`：多波次下游任务合并上游只读快照时发生 cherry-pick 冲突 |

> 调试或紧急场景可通过 `--skip-hooks` 临时跳过 `preDispatch` 与 `postVerify`；通过 `--no-cooldown` 临时忽略 15 分钟冷却缓存。
