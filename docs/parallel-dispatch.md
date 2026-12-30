# 多波次 DAG 并发派单指南 (`--batch`)

`dispatch.js --batch <manifest>` 由零依赖编排器 `scripts/orchestrate.js` 驱动：把一个 Manifest 中的多个 SPEC 任务按 `dependsOn` 拆成多波次 DAG，同一波次内并行、波次之间按依赖自动衔接，所有改动均落在各自隔离的 `git worktree` 与任务分支中，**默认绝不自动合并到主分支**。

- 开箱即用的 ROS 2 (Python + C++) 菱形 DAG 范例：[examples/batch.ros2.example.json](../examples/batch.ros2.example.json)
- 单任务派单、Profile 与 Hooks 详见 [hooks-and-profiles.md](hooks-and-profiles.md)

---

## 1. 核心工作流与「默认不合并」安全模型

```text
Manifest JSON ──▶ 校验 & Kahn 拓扑排序 ──▶ 分波次 (wave 1..N)
                                          │
                    ┌─────────────────────┼─────────────────────┐
                    ▼                     ▼                     ▼
             Wave 1: taskA        Wave 2: taskB        Wave 2: taskC   (并行)
                    │                     ▲                     ▲
                    └── 只读快照 snapshot ─┴─────────────────────┘
                                          │
                                   Wave 3: taskD (依赖 B、C)
```

1. **基线冻结**：启动前校验 `baseDir` 为合法 git 仓库，解析 `baseRef` 为具体 `baseCommit`。若主工作区存在未提交改动，默认拒绝启动（防止未提交契约丢失），需显式 `--allow-dirty-base` 或 `manifest.allowDirtyBase: true`。
2. **静态预检**：先做 DAG 校验（环依赖、自依赖、悬空依赖）与无偏序关系的任务间 `writablePaths` 重叠预检；命中循环依赖或路径冲突时直接以退出码 `25` 终止，不创建任何 worktree、不调用任何外部 CLI。
3. **物理隔离**：每个任务在 `<worktreeRoot>/<runId>/<taskId>` 新建独立 worktree，分支名 `agent-router/<runId>/<taskId>`，均从同一 `baseCommit` 起步；`runId` 形如 `<name>-YYYYMMDD-HHMMSS-<4位hex>`。
4. **执行与审计**：worker 以 `--dir <worktree>` 调起 `dispatch.js --lane ... --spec ...`，自动注入 `--cli` / `--cli-priority`、`--writable-paths`、`--ignore-paths`、`--post-verify`，并继承 `{slot}` 等渲染后的环境变量。越界修改触发 `SCOPE_VIOLATION`（`26`），`postVerify` 失败触发 `VERIFY_FAILED`（`24`）。
5. **只读快照向上传递**：任务成功（exit 0）后，编排器用临时 `GIT_INDEX_FILE` 把 worktree 中受 `ignorePaths` 过滤后的改动写入一个挂在 `HEAD` 之下的独立 snapshot commit（`agent-router snapshot: <taskId>`）。该提交**不改动任务分支、不改动主分支、不写入主工作区**。
6. **下游继承**：下一波任务从 `baseCommit` 建 worktree 后，按拓扑顺序对全部祖先依赖的 snapshot 逐个 `git cherry-pick --no-commit`，再一次性生成 `chore(agent-router): apply deps [...]` 基线提交。若快照合并冲突，立即中止 cherry-pick、重置到 `baseCommit`，标记 `DEP_CONFLICT`（`27`），下游任务自动 `skipped`。
7. **默认不合并**：主分支与主工作区零污染。全部任务结束后打印汇总表与 Worktree 路径，由指挥层人工审阅：
   - 进入对应 Worktree 执行 `git diff` / `git status` 核对改动；
   - 用 `--batch-check-conflicts <runId>` 检查跨任务文件重叠与模拟合并冲突；
   - 确认后再人工 cherry-pick / merge 到目标分支，并用 `--batch-cleanup <runId>` 清理。
8. **中断与续跑**：`Ctrl+C`（SIGINT/SIGTERM）会终止全部活跃子进程、把运行中任务标记为 `cancelled` 并原子落盘，退出码 `130`；随后可 `--batch-resume <runId>` 续跑。状态与日志保存在 `<baseDir>/.specs/.runs/<runId>/state.json` 与 `<taskId>.log`。
9. **结构化结果回传**：编排器为每个任务分配独立结果文件 `<runDir>/results/<taskId>.result.json`，并在启动 `dispatch.js` 时自动追加 `--result-file <resultPath>`。任务结束后优先解析该 JSON，提取 `executedBy` / `model` / `logicalModel` / `effort` / `context` / `durationSec` / `inputTokens` / `outputTokens` / `speedTokPerSec` / `speedMode` / `reason` / `fallbackCount` 写入任务状态；若结果文件缺失或解析失败（如自定义 mock runner），自动回退到日志正则解析（`ExecutedBy=` / `Speed=`），保持完全向后兼容。
10. **`failFast` 立即取消在飞任务**：当 `failFast: true` 且某任务进入失败终态时，编排器立即 abort 共享 `AbortController`，对全部在飞子进程调用 `killChildProcessTree` 强制终止（含子进程树），将其标记为 `cancelled`（`error` 含 `failFast`），并等待清理退出；尚未启动的 `pending` 任务同样记为 `cancelled`，已落盘的终态不会被覆盖。

---

## 2. Manifest 完整字段参考

Manifest 为纯 JSON 对象，任务 `spec` 的相对路径按 `baseDir` / Manifest 所在目录解析。

### 2.1 顶层字段

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `name` | string | Manifest 文件名 | 批次名，用于生成 `runId` 前缀 |
| `baseRef` | string | `"HEAD"` | 基线引用（分支名 / tag / commit） |
| `worktreeRoot` | string | `"../.agent-wt"` | worktree 根目录；相对路径相对 `baseDir` 解析 |
| `maxConcurrency` | int ≥ 1 | `3` | 全局最大并发任务数；同时决定 `{slot}` 编号范围 |
| `maxPerCli` | int ≥ 1 | `1` | 单个 CLI 同时允许在飞的最大任务数 |
| `cliDistribution` | `"spread"` \| `"priority"` \| `"explicit"` | `"spread"` | 跨 CLI 路由策略，见第 3 节 |
| `profile` | string | 无 | 批次级默认 `--profile`（任务级可覆盖） |
| `env` | object<string,string> | `{}` | 注入所有任务与其 `setupCmd` 的环境变量，支持占位符 |
| `setupCmd` | string \| string[] | `[]` | 每个任务 worktree 就绪、依赖合并后、派单前执行的准备命令（任一失败则任务 `setup_failed`） |
| `ignorePaths` | string[] | 内置 7 条 ROS/通用构建产物模式 | 审计越界与快照采集时忽略的 glob（见 2.3） |
| `failFast` | boolean | `false` | 任一任务失败后停止调度新任务，剩余 `pending` 记为 `cancelled` |
| `allowDirtyBase` | boolean | `false` | 允许主工作区存在未提交改动时启动 |

### 2.2 `tasks[]` 字段

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | string (`[a-zA-Z0-9._-]+`) | 是 | 任务唯一标识，用作 worktree 目录名与分支名 |
| `spec` | string | 是 | SPEC 文件路径（绝对路径，或相对 `baseDir` / Manifest 目录） |
| `lane` | string | 是 | 泳道名，必须在生效配置的 `lanes` 中已定义 |
| `dependsOn` | string[] | 否 | 上游任务 `id` 列表；决定波次与快照继承 |
| `writablePaths` | string[] | 否 | 独占可写 glob；非空时开启越界审计（越界退出码 `26`） |
| `ignorePaths` | string[] | 否 | 任务级追加忽略模式（与顶层 `ignorePaths` 合并去重） |
| `profile` | string | 否 | 覆盖批次级 `--profile` |
| `cli` | string | 否 | 显式指定 CLI（`explicit` 模式）；不可用或在飞已满时本任务等待 |
| `cliPriority` | string[] | 否 | 本任务的 CLI 尝试顺序（会禁用 `spread`，按优先级首选，额度故障时沿顺序回退） |
| `effort` | string | 否 | 透传 `--effort` |
| `context` | string | 否 | 透传 `--context` |
| `turns` | int > 0 | 否 | 透传 `--turns`（覆盖泳道 `maxTurns`） |
| `attach` | string[] | 否 | 透传 `--attach`（相对路径按 `baseDir` 解析） |
| `env` | object<string,string> | 否 | 任务级环境变量，覆盖顶层同名键 |
| `setupCmd` | string \| string[] | 否 | 追加到顶层 `setupCmd` 之后，仅在本任务 worktree 执行 |
| `postVerify` | string \| string[] | 否 | 透传为多个 `--post-verify`，在 `writablePaths` 审计通过后、于 worktree 内执行 |

> 额外可用全局开关：`--preset`、`--config`、`--skip-hooks`、`--no-cooldown`、`--no-auto-trust`、`--allow-dirty-base`、`--force`（仅清理用）。

### 2.3 环境变量占位符

`env` 值（顶层与任务级合并后）按以下占位符做字符串替换；`setupCmd` 与 worker 子进程均使用渲染后的环境：

| 占位符 | 含义 |
| :--- | :--- |
| `{slot}` | 当前任务占用的并发槽位编号（`1..maxConcurrency`），任务结束即释放复用 |
| `{workDir}` | 当前任务 worktree 的绝对路径 |
| `{baseDir}` | 主工作目录绝对路径 |
| `{taskId}` | 当前任务 `id` |
| `{runId}` | 本次批次 `runId` |

### 2.4 默认 `ignorePaths`

未显式声明时默认使用 `dispatch.js` 的 `DEFAULT_IGNORED_PATHS`（7 条构建产物 + 6 条常见外部 CLI 运行时元数据目录）：

```json
[
  "build/**",
  "install/**",
  "log/**",
  "**/__pycache__/**",
  "**/*.pyc",
  ".pytest_cache/**",
  "compile_commands.json",
  ".codeartsdoer/**",
  ".security/**",
  ".pytest_tmp/**",
  ".claude/**",
  ".qoder/**",
  ".codebuddy/**"
]
```

> 即使在 Manifest 中自定义了非空 `ignorePaths`，编排器仍会自动附加 6 条 CLI 元数据忽略模式（防止 `codearts` 等工具自建隐藏配置目录误触 `SCOPE_VIOLATION`）；仅当显式写 `ignorePaths: []` 时才彻底关闭默认忽略。单任务派单同样默认启用该忽略集，可用 `--no-default-ignore` 关闭，或在非 worktree 共享工作区加 `--scope-warn` 降级为告警不中断。

`ignorePaths` 同时作用于：越界审计（忽略的改动不计入 `SCOPE_VIOLATION`）、成功后的快照采集（忽略的产物不进入 snapshot）、冲突检查时的文件统计。

---

## 3. 跨 CLI 错峰分摊与共享冷却锁

### 3.1 路由策略 `cliDistribution`

编排器每轮调度都会先读取共享冷却表，再按泳道 / Profile / 排除项展开候选，最后结合当前各 CLI 在飞数量 `inFlightByCli` 选择 CLI：

| 模式 | 行为 |
| :--- | :--- |
| `spread`（默认） | 从候选可用 CLI 中选在飞任务数最少的一个（并列时按候选原始顺序）；同时将剩余候选顺序作为 `--cli-priority` 传给 worker，主 CLI 遇额度故障时仍可沿链回退 |
| `priority` | 按候选/泳道优先级始终首选排在前面的 CLI（受 `maxPerCli` 限制） |
| `explicit` | 以任务级 `cli` 为准；未指定 `cli` 的任务按 `priority` 行为回退处理 |

所有模式都受 `maxPerCli` 约束：若目标 CLI 在飞数已达上限，本任务保持 `pending`，下一轮调度或其它任务完成后空闲出来再启动。任务还支持 `cliPriority` 数组，声明后该任务不走 `spread`，按给定顺序在可用 CLI 中择优。

### 3.2 多进程共享冷却锁

- 冷却表文件位于系统临时目录 `multi-cli-agent-router-cooldown.json`（`os.tmpdir()`），由编排器与每个 worker 子进程共同读写。
- worker 侧 `dispatch.js` 在命中额度/套餐/429/认证失败/启动故障时调用 `saveCooldown`：先通过文件锁（`trust-manager.withFileLock`）串行化，再写临时文件并原子重命名覆盖，避免多进程并发写坏 JSON；平台级故障记 `<cli>:*`，模型级故障记 `<cli>:<model>`。
- 编排器每次调度循环都会重新加载未过期冷却项；`dispatch.selectCandidates` 会先排除处于冷却的候选，只在全部冷却时按最早到期顺序回退。
- 冷却信息跨任务、跨批次共享，因此一个任务触发某 CLI 限额后，同批次其它任务会自动错峰到其它 CLI，无需人工干预。
- `--no-cooldown` 可忽略冷却表（仍会正常写入），适合调试；`--no-auto-trust` 可跳过 worktree 父目录的自动信任预热。

### 3.3 共享工作区单波轻并发（内置活跃会话锁）

对于单波次、2–3 个**可写路径严格零交集**且不想建多个 `git worktree` 的轻量并行任务，可在同一 `--dir` 同时发起多条 `dispatch.js --writable-paths <globs>`（建议配合 `--cli` 错峰分流至不同 CLI）：

- 每个带 `--writable-paths` 的写任务会在 `os.tmpdir()/agent-router-active/<workDirHash>.json` 注册活跃会话（含 `pid` 与 `writablePaths`，结束自动注销并自动清理已退出 PID）。
- **冲突拦截**：若新启动任务的 `writablePaths` 与同目录活跃兄弟任务存在重叠（且未传 `--scope-warn`），直接返回退出码 `25`（`concurrent_scope_conflict`）阻止并发踩踏。
- **防越界互杀**：`auditWritableScope` 会自动合并启动时与结束时观测到的活跃兄弟 `writablePaths` 到临时忽略集，避免零重叠并行任务互相误触 `SCOPE_VIOLATION`（`26`）。
- **指挥层红线**：后台外部派单运行期间，主代理不得直接修改同一工作区文件（如需同期改动请用 `--batch` 独立 worktree，或等派单全部完成后统一收口）。

---

## 4. Python / C++ / ROS 2 并发实战要点

完整示例见 [examples/batch.ros2.example.json](../examples/batch.ros2.example.json)（3 波次菱形 DAG：`wave1-msgs` → 并行 `wave2-cpp-planner` + `wave2-py-behavior` → `wave3-bringup`）。

1. **`ROS_DOMAIN_ID: "{slot}"` 隔离 DDS 域**：并发的多波次任务在同一台机器上运行节点/单测，若共享默认 domain 会互相“串台”（话题、服务、`ros2 node list` 串扰）。用 `{slot}` 让每个并发槽位独占一个 domain（1..`maxConcurrency`），槽位释放后复用。搭配 `ROS_LOCALHOST_ONLY: "1"` 可进一步限制 DDS 流量仅走回环，避免局域网发现到无关节点。
2. **`CMAKE_BUILD_PARALLEL_LEVEL: "4"` 防编译 OOM**：多个 C++ 任务并发触发 `colcon build` 时，默认的 `-j $(nproc)` 会叠加成数倍并行编译，极易耗尽内存。统一在 `env` 中设定适中并行度，同时可显式传给 CMake：`colcon build --packages-select cpp_planner --cmake-args -DCMAKE_BUILD_PARALLEL_LEVEL=4`。
3. **Overlay/Underlay 增量 `colcon build --packages-select`**：`setupCmd` 先 `source /opt/ros/humble/setup.bash && colcon list` 校验工作区可解析；`postVerify` 仅编译当前任务的包（`--packages-select nav_msgs` 等），而不是全量 `colcon build`，既缩短校验时间又避免顺手编译无关包造成产物污染。下游任务通过快照继承上游源码后重新 `--packages-select` 即可获得增量构建。
4. **`ignorePaths` 防构建产物误报越界**：`colcon build` 生成的 `build/**`、`install/**`、`log/**`、`compile_commands.json`，Python 的 `**/__pycache__/**`、`**/*.pyc`、`.pytest_cache/**` 都是未跟踪产物；若未列入 `ignorePaths`，会被越界审计判定为 `SCOPE_VIOLATION`（`26`），也会被打进依赖快照造成下游冲突。示例 Manifest 已显式列出全部 7 条，自定义包也可按需追加。
5. **按目录切分 `writablePaths`**：ROS 2 工作区天然按 `src/<package>/**` 分目录，把每个任务的可写范围收窄到对应包目录，既满足同波次无交集预检，也让下游只要不写回上游目录就几乎不会出现快照冲突。
6. **定向 `postVerify`**：每个任务只校验自己改的包（`colcon build --packages-select <pkg>` / `colcon test --packages-select <pkg> --event-handlers console_direct+` / `pytest -q src/py_behavior/test` / `ros2 pkg executables nav_bringup`），失败立即返回 `24` 且不切换到其它候选，保留现场供审阅。
7. **跨语言并行建议**：C++（`algo-opt` 泳道，可用 `qoder`/`codearts`）与 Python（`main` 泳道）分到不同 CLI 与不同 `slot`，借助 `maxPerCli: 1` + `spread` 让二者同时在飞且互不占同一配额池。

---

## 5. 命令速查与退出码

### 5.1 常用命令

```bash
# 1) 干跑预览：打印波次、依赖、writablePaths、slot、路由与渲染后的 env（不建 worktree、不调 CLI）
node ./skills/multi-cli-agent-router/scripts/dispatch.js --preset ./presets/default.preset.json \
  --batch examples/batch.ros2.example.json --dry-run

# 2) 启动多波次并发批次（主工作区需干净；如确有未提交改动可加 --allow-dirty-base）
node ./skills/multi-cli-agent-router/scripts/dispatch.js --preset ./presets/default.preset.json \
  --batch examples/batch.ros2.example.json

# 3) 查看运行状态（任务表、退出码、日志路径、worktree 路径、进度）
node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-status <runId>

# 4) 检查跨任务冲突：文件重叠 + 在临时 detached worktree 中模拟 cherry-pick 全部快照
node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-check-conflicts <runId>

# 5) 断点续跑：保留已通过任务及其 worktree/快照，清理并重置其余任务后继续调度
node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-resume <runId>

# 6) 清理 worktree 与任务分支（默认保护含未提交改动的 worktree，加 --force 强制清理）
node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-cleanup <runId>
node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-cleanup <runId> --force

# 7) 允许脏基线启动
node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch examples/batch.ros2.example.json --allow-dirty-base
```

全局安装后可将 `node ./skills/multi-cli-agent-router/scripts/dispatch.js` 替换为 `agent-router`。单任务参数 `--writable-paths <globs>`、`--ignore-paths <globs>`、`--post-verify <cmd>` 可独立使用，Manifest 中同名字段会被编排器透传为这些参数。

### 5.2 退出码表

| 退出码 | 常量 / 触发点 | 含义 |
| :---: | :--- | :--- |
| `0` | 成功 | 全部任务 `passed`；或 `--dry-run` / `--batch-status` / `--batch-check-conflicts`（无冲突）/ `--batch-cleanup` 正常结束 |
| `1` | 通用错误 | 参数/Manifest 校验失败、DAG 非法（自依赖/悬空依赖）、非 git 仓库、脏基线被拒、冲突检查发现冲突、批次内任务失败（未命中 26/27 时） |
| `23` | `preDispatch` | 单任务 `hooks.preDispatch` 门禁校验失败，已阻止派单 |
| `24` | `postVerify` | 外部 CLI 返回 0，但本地 `hooks.postVerify` 或 `--post-verify` / `postVerify` 验收失败（批次中该任务状态 `verify_failed`） |
| `25` | `precheck` | DAG 环依赖、无偏序任务间 `writablePaths` 重叠预检失败，或共享工作区并发活跃写任务路径重叠冲突（`concurrent_scope_conflict`）；建 worktree / 派单前直接退出 |
| `26` | `SCOPE_VIOLATION` | 任务改动超出 `writablePaths`（`ignorePaths` 之外的未授权文件）；单任务直接退出，批次中该任务状态 `scope_violation` 且批次最终退出码为 `26` |
| `27` | `DEP_CONFLICT` | 下游 worktree 合并上游只读快照时发生 cherry-pick 冲突；该任务状态 `dep_conflict`，批次最终退出码为 `27` |
| `130` | 中断 | 收到 SIGINT/SIGTERM，已终止活跃子进程、保存 `state.json`，可用 `--batch-resume` 续跑 |

> 批次最终退出码优先级：存在 `scope_violation` 任务 → `26`；否则存在 `dep_conflict` 任务 → `27`；否则只要存在非 `passed` 任务 → `1`；全部 `passed` → `0`。