# 各 CLI 适配器无头调用与避坑手册

本文面向人类用户，记录 `multi-cli-agent-router` 内置 CLI（CodeBuddy / Qoder（国际版）/ Qoder CN（国内版）/ Huawei CodeArts / Doubao CLI / Codex CLI）与 TUI 一键预设 CLI（Claude Code / OpenCode / Pi / Antigravity CLI / CommandCode CLI）的无头调用方式、参数差异和实测避坑要点。所有配置均可在 `npm run tui` 配置台中修改，或通过 `~/.agent-router.json` 与 `.specs/router.config.json` 三层合并覆盖。

## 1. 核心内置 CLI 能力与无头参数对比

| 能力项 | CodeBuddy | Qoder（国际版） | Qoder CN（国内版） | Huawei CodeArts | Doubao CLI |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 无头入口 | `codebuddy -p "<prompt>"` | `qoder -p "<prompt>"` | `qodercn -p "<prompt>"`（Windows 别名 `qoder-cn.cmd`） | `codearts run ... "<prompt>"`（位置参数） | `doubao -C <workDir> -p "<prompt>"` |
| 审批/自动执行参数 | `-y` | `--yolo` | `--yolo` | `--auto`（沙箱自动审批）或 `--full-access`（完全访问） | `--permission-mode always_allow` |
| 模型参数 | `--model <model>` | `-m <model>` | `-m <model>` | `--model <provider/model>` | `--model <id>` |
| 思考深度参数 | `--effort <effort>` | `--reasoning-effort <effort>` | `--reasoning-effort <effort>` | `--variant <effort>` | `--effort <effort>` |
| 上下文窗口参数 | `--context-window` | 禁用（`contextFlag: ""`） | 禁用（`contextFlag: ""`） | 无 | 无 |
| 附件参数 | 无 | `--attachment <file>` | `--attachment <file>` | `-f <file>` | 无 |
| 输出格式 | `--output-format json` | `-o json` | `-o json` | `--format json` | `--output-format json` |
| 原生 `--max-turns` | 支持 | 支持 | 支持 | 不支持（需 Prompt 铁律兜底） | 不支持（需 Prompt 铁律兜底） |
| 原生 `--disallowed-tools` | 支持 `--disallowedTools` | 支持 `--disallowed-tools` | 支持 `--disallowed-tools` | 不支持（需 Prompt 铁律 + `hooks.postVerify` 兜底） | 不支持（需 Prompt 铁律 + `hooks.postVerify` 兜底） |
| 工作目录参数 | 由进程 `cwd` 决定 | `-w <workDir>` | `-w <workDir>` | 由进程 `cwd` 决定 | `-C <workDir>` |
| 配置与目录信任文件 | `~/.codebuddy/settings.json` | `~/.qoder/settings.json` | `~/.qoder-cn/settings.json` | `~/.codeartsdoer/cli-data/settings.json` | 无需目录信任 |

### 1.1 CommandCode CLI 总览对比

| 平台 | 无头入口 | 自动执行 | 模型 / 思考参数 | 输出格式 | 工作目录与信任 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **CommandCode CLI** (`commandcode`，实测 `1.100.3`) | `commandcode -p "<prompt>"`（`positionalPrompt: false`） | `--yolo -t` | `--model <provider/model>` / `--effort <effort>` | `--output-format json`（首行可能为纯文本 + NDJSON + `result`） | 无 `-C`/`-w` 目录参数，依赖子进程 `cwd`；`~/.commandcode/trusted-projects.json` 声明式信任 |

## 2. CodeBuddy 接入与排错

- **无头调用**：`codebuddy -p "<prompt>" --model <model> -y --effort <effort> --max-turns <n> --disallowedTools "Bash(git commit:*),Bash(git push:*)" --output-format json`。
- **`-y`**：无人值守自动批准工具调用，缺少该参数会在无头模式下等待交互确认而卡死。
- **`--model`**：必须传平台真实模型 ID，逻辑模型到平台 ID 的映射在 `adapters.codebuddy.models` 中维护。
- **`--effort`**：控制思考深度；路由器的 `budget` 策略会为付费模型自动降一档，`hy4flash-free` 保持原配置不降档。
- **`hy4flash-free` 免费池与付费 429 区分**：`hy4flash-free` 属于免费池，遇到 429/额度拦截通常是该免费池限流，应冷却后切换其他候选；付费模型出现 429 则需检查账号额度与积分余额，必要时在配置中断开该模型或切换 `--profile`。
- **`/login` 重登录**：若探活或派单提示未登录/鉴权失败，先在交互终端执行 `/login` 重新登录 CodeBuddy 账号，再运行 `npm run tui` 探活确认。

## 3. Qoder（国际版）与 Qoder CN（国内版）接入与排错

> **两个完全独立的 CLI 与配额池**：国际版 `qoder`（实测 `qoder 1.1.107`，`bin: "qoder"`，配置/信任文件 `~/.qoder/settings.json`，Windows 入口 `~\.qoder\entry\qoder.cmd`）与国内版 `qodercn`（实测 `qodercn 1.2.2`，`bin: "qodercn"`，Windows 入口 `~\.qoder-cn\entry\qodercn.cmd`，别名 `qoder-cn.cmd`，配置/信任文件 `~/.qoder-cn/settings.json`）在定位包中分别声明为 `adapters.qoder` 与 `adapters.qodercn`，并对应独立策略 `drain-qoder` 与 `drain-qodercn`。

### 3.1 共用无头参数

- **无头调用**：`qoder` / `qodercn` 均为 `-p "<prompt>" -m <model> -w <workDir> --yolo --max-turns <n> --disallowed-tools "Bash(git commit:*),Bash(git push:*)" -o json`。
- **`--yolo`**：自动批准执行，替代交互确认。
- **`-m`**：指定模型，注意模型名大小写与连字符格式（如 `Qwen3.8-Flash`、`DeepSeek-Flash`、`MiniMax-M4`）。
- **`-w`**：显式指定工作目录，配合 `git worktree` 隔离并发任务时尤为重要。
- **`--attachment`**：多模态附件参数，可重复传入多个文件；不支持的候选会被路由器在带附件派单时自动过滤。
- **`--reasoning-effort`**：思考深度档位；`positionalPrompt: false`，Prompt 通过 `-p` 传入。
- **模型名格式**：逻辑模型名与平台模型名可能不同，统一通过 `adapters.qoder.models` / `adapters.qodercn.models` 映射，探活时校验实际传入的解析后模型 ID。

### 3.2 致命坑点：`--context-window` 仅接受纯整数

- `qoder` / `qodercn` 的 `--context-window` **仅接受纯整数**，传入档位写法 `"200k"` 会直接崩溃退出：`Invalid context window: 200k. Must be a positive integer.`。
- 因此定位包中 `adapters.qoder.contextFlag` 与 `adapters.qodercn.contextFlag` 均为 `""`，TUI 一键预设 `ADAPTER_PRESETS.qoder` / `ADAPTER_PRESETS.qodercn` 的 `contextFlag` 同样均为 `""`（`buildAdapterCommand` 不会输出 `--context-window`）。

### 3.3 错误特征与登录/额度排错

- **国际版未登录**：报错 `Not logged in. Run \`qodercli login\` to authenticate.`，需先在交互终端执行 `qodercli login`。
- **国内版无额度/未订阅**：返回 `exit=1` + 单行 JSON，包含 `"subtype":"error_during_execution"`、`"is_error":true`、`"error_code":"112"` 与 `"pricingUrl":"https://qoder.com.cn/pricing?client=qoder"`（上游 `inference.remoteChat.stream failed (403)`）。
- 上述 `qodercli login`、`pricingUrl`、`"error_code":"112"`、`"is_error":true`、`"subtype":"error_during_execution"` 等特征已纳入 `quality` 定位包 `adapters.qoder` / `adapters.qodercn` 的 `quotaErrorRegex`、TUI 探活预设以及 `dispatch.js` / `cli-probe.js` 的额度、冷却与伪成功拦截正则。

### 3.4 独立目录信任映射

- `resolveTrustIdsForCli("qoder", ...)` 维护国际版 `qoder` 的既有行为（`~/.qoder/settings.json`，检测到 `.qoder-cn` 或 `qoder-cn` 可执行名时兼容映射到 `qoder-cn`）。
- `resolveTrustIdsForCli("qodercn", ...)` 与 `resolveTrustIdsForCli("qoder-cn", ...)` 精确映射到内置驱动 `["qoder-cn"]`，`ensureAutoTrustForCli("qodercn", ...)` 只写入 `~/.qoder-cn/settings.json`，绝不触碰 `~/.qoder/settings.json`。

## 4. 华为云码道（CodeArts CLI）特殊调用与避坑清单

### 4.1 Windows 安装路径与 PATH

- 默认安装路径为 `%USERPROFILE%\.codeartsdoer\installers\codearts.cmd`。
- 将该目录加入 `PATH`（或直接在适配器 `bin` 中填写命令名并确保 `PATH` 可见），即可在任意目录执行 `codearts`。Windows 下 `.cmd` 包装脚本由路由器的 `resolveSpawnSpec` 自动转为 shell 调用并转义参数。

### 4.2 无头入口与权限模式

- 常规无头入口为 `codearts run --model <provider/model> "<prompt>"`。
- 权限模式对比：
  - `--auto`：沙箱内自动审批，适合无人值守派单，默认适配器已内置该参数；
  - `--full-access`：完全访问权限，仅在可信隔离目录或特殊场景显式使用；
  - `--manual`：需人工逐步确认，**禁止**用于无头自动化。
- 路由器默认命令：`codearts run --model <model> --auto --format json --variant <effort> "<prompt>"`。

### 4.3 必填环境变量 `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK`

使用前必须配置华为云访问密钥环境变量 `CODEARTS_CLI_AK` 与 `CODEARTS_CLI_SK`：

```powershell
# PowerShell（当前会话生效）
$env:CODEARTS_CLI_AK = "your-ak"
$env:CODEARTS_CLI_SK = "your-sk"
```

```bash
# Bash（当前会话生效）
export CODEARTS_CLI_AK="your-ak"
export CODEARTS_CLI_SK="your-sk"
```

> 安全提醒：切勿将密钥 CSV 或 AK/SK 明文提交入仓库（包括配置文件、脚本、日志与测试夹具）。环境变量缺失时 CodeArts 可能输出“认证失败，没有设置环境变量CODEARTS_CLI_AK/CODEARTS_CLI_SK”。

### 4.4 文件夹信任机制

- 报错“文件夹未被信任”表示当前工作目录尚未加入 CodeArts CLI 的受信任列表。
- 处理方式一：交互运行一次并按提示授权信任。
- 处理方式二：编辑 `%USERPROFILE%\.codeartsdoer\cli-data\settings.json`，在 `security.trustedFolders` 中加入**父工作目录**。信任父目录可同时兼容不同 `git worktree` 子目录，避免为每个临时工作树重复授权。

### 4.5 模型 ID 格式与 `--variant`

- CodeArts 的模型 ID 采用 `provider/model` 格式，不要猜测模型名；先运行 `codearts models` 获取本账号真实可用的模型 ID。
- 模型 ID 必须是 `codearts models` 输出的 `huaweicloud-maas/<id>` 全称且小写（例如 `huaweicloud-maas/deepseek-v4.1-flash-1017`）；缺少前缀或大小写不符时 `codearts run` 可能以 exit=0 输出 `ProviderModelNotFoundError`，被路由器伪成功正则拦截。
- 获取后用 `npm run tui` 在适配器模型映射中填入真实 ID 并执行探活。
- `--variant` 用于思考深度档位，不同模型对 `--variant` 的支持或取值可能不同；若某模型不兼容，可在 `adapters.codearts.models` 中按模型对象配置或调整候选的 `reasoningEffort`，必要时去掉对应档位。

### 4.6 原生参数兜底与伪成功拦截

- CodeArts CLI 原生不支持 `--max-turns` 与 `--disallowed-tools`。兜底方案：
  1. 在任务 Prompt 中写入铁律（禁止越界修改、禁止 `git commit`/`git push`、失败 3 次停手）；
  2. 使用 `--auto` 实现自动审批；
  3. 在项目 `.specs/router.config.json` 中配置 `hooks.postVerify` 本地跑测试/校验，防止模型谎报完成。
- **认证失败返回退出码 0 的自动拦截**：CodeArts 在未配置 AK/SK 或文件夹未被信任时可能以退出码 `0` 结束并输出错误文本。路由器已内置防御：
  - `adapters.codearts.quotaErrorRegex` 命中 `认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK` 时，`isPseudoSuccessError` 会判定为伪成功，不进入成功或 `postVerify` 分支；
  - 伪成功会进入失败回退流程，命中平台级错误特征时记录 `<cli>:*` 冷却并顺延下一候选；
  - 若已是最后一级候选，路由器以非 0 退出码 `1` 结束并打印“伪成功/认证或额度错误”，绝不以 `0` 伪装成功；
  - `npm run tui` 的两阶段探活同样将“退出码 0 但命中认证/额度特征”判为 `WARN`，不会误报 `PASS`。

### 4.7 实测要点

- `--auto` 沙箱允许写文件、允许执行命令，但网络策略为 `deny_all`（需要联网的任务需另行评估权限模式）。
- `-f` 为 yargs `[array]` 参数，带附件时若直接追加位置 Prompt 会被吞为文件名并报 `File not found: <prompt>`；路由器在带附件且 `positionalPrompt` 为真时会自动在 Prompt 前插入 `--`。
- 图片附件会触发 CodeArts 内置 `analyzeImage` 工具而非模型原生多模态，耗时较长；纯文本附件正常。
- CodeArts 对不支持的 `--variant` 档位不会报错（静默忽略或按默认执行）。
- `codearts.cmd` 默认可能弹出交互式自动升级提示并等待 stdin；路由器已为派单子进程关闭 stdin（`stdio: ["ignore", "pipe", "pipe"]`）规避卡死，并优先解析 `.exe`/`.cmd` 可执行文件。

## 5. 字节跳动 Doubao CLI 无头接入与避坑清单

### 5.1 安装与登录鉴权

- 安装 `@bytedance/doubao-cli` 后确保 `doubao` 命令在 `PATH` 中（本机实测 `doubao 2.41.1`）。
- 首次使用先在交互终端执行 `doubao login` 完成账号登录；可用 `doubao auth status` 检查当前鉴权状态。
- 未登录或身份验证服务不可达时会报 `auth_unavailable: 无法连接身份验证服务，请检查网络后重试请运行 \`doubao login\` 后重试。`（exit 3）；路由器会将 `auth_unavailable` / `doubao login` / `无法连接身份验证服务` 识别为额度/鉴权故障并记录冷却（`doubao:*` 平台级冷却），同时探活阶段判为 `WARN`。

### 5.2 无头调用与权限模式

- 路由器默认命令：`doubao -C {workDir} -p {prompt} --model {model} --permission-mode always_allow --output-format json --effort {effort}`。
- `--permission-mode always_allow`：允许文件读写与 Bash 执行且保留沙箱（不弹窗、不阻塞，免目录信任配置）。
- 不要在自动派单中使用 `--dangerously-bypass-approvals-and-sandbox`：它会完全关闭沙箱与审批，风险更高；`always_allow` 已足够无人值守执行。
- `--output-format json` 成功输出形如 `{"type":"result","subtype":"success","is_error":false,"session_id":"...","result":{"type":"text","content":"..."}}`；失败时（exit 2）输出 `{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["..."],"error":{"code":"invalid_arguments"}}`。路由器已把 `"is_error":true` 与 `"subtype":"error_during_execution"` 纳入伪成功/错误拦截正则。

### 5.3 真实模型 ID 与分模型 `--effort` 强校验

- 使用 `doubao model list --json` 查询当前账号真实模型 ID 与每个模型严格允许的 `efforts` 列表；严禁凭直觉猜测模型 ID。
- Doubao CLI 会对 `--effort` 做分模型强校验：传入模型不支持的档位会直接 exit=2 报错 `此模型不支持所选的推理强度。 可用强度：low, high, max。`（例如给 `person-glm-5-3-flash-261111` 传 `medium`）。
- 默认定位包 `adapters.doubao.models` 已内置 8 个真实模型映射及各自 `supportedEfforts`：
  - `qwen3.8-flash` → `person-qwen3-8-flash`（low/high/xhigh）
  - `deepseek-flash-1017` → `person-deepseek-v4-1-flash-261017`（low/medium/high/xhigh/max）
  - `minimax-m4` → `person-minimax-m4`（low/medium/high/xhigh/max）
  - `step-5` → `person-step-5`（low/medium/high/xhigh/max）
  - `qwen4-max` → `person-qwen4-max`（low/high/xhigh）
  - `kimi-k3.1-pro` → `person-kimi-k3-1-pro-261111`（low/medium/high/xhigh/max）
  - `glm-5.3-flash` → `person-glm-5-3-flash-261111`（low/high/max）
  - `mimo-v2.6-pro` → `person-mimo-v2-6-pro`（low/medium/high）
- **路由器自动夹紧**：`dispatch.js` 的 `clampEffortToSupported` 会在 `resolveTuning` 中按 `EFFORT_RANK` 选择不超过目标档位的最高受支持档位（全部高于目标时选最低档位），因此 `budget` 降档或候选覆写 `reasoningEffort: "medium"` 时给 `glm-5.3-flash` 会落到 `low`、给 `qwen3.8-flash` 会落到 `low`、给 `mimo-v2.6-pro` 传 `xhigh` 会落到 `high`；探活 `probeAdapterHeadless` 同样透传 `supportedEfforts` 自动夹紧。

### 5.4 目录信任与原生参数兜底

- Doubao CLI 的 `always_allow` 模式**不需要**目录信任配置，路由器不会为其写入任何信任文件。
- Doubao CLI 不支持 `--max-turns`、`--disallowed-tools`、`--context-window`、`--attach`。兜底方案：
  1. 依赖 Prompt 中的任务铁律（禁止越界修改、禁止 `git commit`/`git push`、失败 3 次停手）；
  2. 需要防谎报时在项目 `.specs/router.config.json` 配置 `hooks.postVerify`；
  3. 需要附件时不要选择 `doubao`（路由器带 `--attach` 派单时会因 `attachFlag` 为空自动过滤）。

### 5.5 冷启动与探活超时

- Doubao 冷启动首次准备运行时与沙箱可能需要 ~32s（热启动 ~12s）。路由器默认探活超时已从 25s 调整为 45s（`DEFAULT_PROBE_TIMEOUT_MS = 45000`），避免冷启动被误判为超时失败。

## 6. Claude Code / OpenCode / Pi 无头接入与避坑清单（TUI 一键预设，已真机实测）

三家均可在 `npm run tui` 的 Tab 1 按 `a` 一键选择预设并两阶段探活接入，核心无头参数对比如下：

| 能力项 | Claude Code (`2.1.x`) | OpenCode (`v2.3.x`) | Pi (`1.8.x`) |
| :--- | :--- | :--- | :--- |
| 无头入口 | `claude -p ... "<prompt>"`（位置参数） | `opencode run ... "<prompt>"`（位置参数） | `pi -p ... "<prompt>"`（位置参数） |
| 审批/自动执行参数 | `--permission-mode bypassPermissions` | `--auto` | `--approve`（`-a`，信任本项目文件） |
| 模型参数 | `--model <alias\|id>`（如 `sonnet`/`opus`/`haiku`） | `--model <provider/model>` | `--model <provider/id>` |
| 思考深度参数 | `--effort <low\|medium\|high\|xhigh\|max>` | 无独立 flag（预设 `effortFlag: ""`） | `--thinking <off\|minimal\|low\|medium\|high\|xhigh\|max>` |
| 附件参数 | 无 | `-f <file>`（路由器自动插 `--`） | `@<absPath>`（`attachFlag: "@"`，路由器自动插 `--`） |
| 输出格式 | `--output-format json`（单 JSON） | `--format json`（NDJSON） | `--mode json`（NDJSON） |
| 原生 `--max-turns` | 支持 | 不支持（Prompt 铁律兜底） | 不支持（Prompt 铁律兜底） |
| 原生 `--disallowed-tools` | 支持 `--disallowedTools` | 不支持（Prompt 铁律 + `postVerify`） | 仅支持工具名级 `--exclude-tools`（防 git 提交仍靠 Prompt + `postVerify`） |
| 目录信任 | `-p` 自动跳过弹窗；内置 `~/.claude.json` 驱动 | 无需目录信任配置 | `--approve` 单次放行，无需信任文件 |

### 6.1 Claude Code（实测 `2.1.252`）

- 预设命令：`claude -p --model {model} --permission-mode bypassPermissions --max-turns {maxTurns} --disallowedTools "Bash(git commit:*),Bash(git push:*)" --output-format json --effort {effort} "<prompt>"`。
- `-p` 为布尔开关，`prompt` 走位置参数（`positionalPrompt: true`），避免与可变长 `--disallowedTools <tools...>` 参数解析冲突。
- 鉴权检查：`claude auth status`；模型不存在或无权限时以 `exit=1` 返回 `"is_error":true`、`api_error_status: 404` 及 stderr `[claude-code:unrecognized_model]`，已纳入探活 `WARN` 与冷却正则。

### 6.2 OpenCode（实测 `v2.3.0`）

- 预设命令：`opencode run --model {model} --auto --format json [-f <file> --] "<prompt>"`。
- **无 `--reasoning-effort` / `--variant` 坑点**：OpenCode v2.3.0 传入这两个参数会直接报 `Unrecognized flag`；变体语法为内联 `provider/model#variant`，且遇模型不支持的变体会以 `exit=1` 报 `Variant unavailable`。因此默认预设将 `effortFlag` 置空 `""`，需要指定变体时直接写在模型 ID 中即可。
- 使用 `opencode models` 查询可用模型（含开箱免费的 `opencode/deepseek-v4.1-flash-free` 等 `opencode/*-free` 模型，无需额外部署密钥）；使用 `opencode auth list` 检查已登录 Provider。
- 失败时返回 `{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable: ..."}}`；成功时 NDJSON 含 `step_finish`（`reason: "stop"`）。

### 6.3 Pi（实测 `1.8.0`）

- 预设命令：`pi -p --mode json --model {model} --no-session --approve --thinking {effort} [-- @<absPath>] "<prompt>"`。
- `--no-session` 保持无头调用无状态不污染会话列表；`--approve` 放行项目内文件；附件使用单 token 前缀 `@<absPath>`，路由器在 `attachFlag === "@"` 时自动渲染 `-- @<absPath> "<prompt>"`。
- **关键坑点（`exit=0` 伪成功）**：上游 API 返回 400/401/429（例如 `model_not_supported`、`model_deprecated`）时，`pi` 仍以 **退出码 `0`** 结束，并在 NDJSON 的 `message_end` / `agent_end` 中写入 `"stopReason":"error"` 与 `"errorMessage"`。路由器已在 `dispatch.js`（`isPseudoSuccessError`）与 `cli-probe.js`（`isStructuredJsonSuccess`）中识别 `agent_end` / `message_end` 的 `stopReason`，确保正常 `"stop"` 判 `PASS`、`"error"` 判 `WARN`/触发回退，绝不误判成功。
- 使用 `pi --list-models` 查看当前账号可用模型（如 `github-copilot-auto/auto`），使用 `pi auth check --provider <name>` 检查鉴权状态。

## 7. Codex CLI 与 Antigravity CLI (`agy`) 无头接入与避坑清单

### 7.1 Codex CLI（实测 `0.152.0`）

- 预设无头命令：`codex exec --model {model} -C {workDir} --sandbox workspace-write -c approval_policy=never --skip-git-repo-check --ephemeral --json [-c model_reasoning_effort={effort}] [-i <file> --] "<prompt>"`。
- **坑点 1（`--ask-for-approval` 不能放在 `exec` 之后）**：`codex exec --ask-for-approval never` 会以 `exit=2` 报 `unexpected argument '--ask-for-approval' found`（该参数仅属顶层 `codex` 而非 `codex exec`）；`codex exec` 应改用 `-c approval_policy=never` 声明式关闭审批。
- **坑点 2（`effortTemplate` 未生效曾传出非法 `-c high`）**：`default.preset.json` 声明 `"effortFlag": "-c"`、`"effortTemplate": "model_reasoning_effort={effort}"`，`dispatch.js` 的 `buildAdapterCommand` 会对 `{effort}` 插值生成 `["-c", "model_reasoning_effort=medium"]`，避免直接传出无效的 `-c high`。
- **坑点 3（非 Git 目录拒绝执行）**：缺少 `--skip-git-repo-check` 时，`codex exec` 在临时探活目录会拒绝运行；预设补齐 `-C {workDir}`、`--skip-git-repo-check`、`--ephemeral` 后可在非 Git 目录写文件并 `exit 0`。
- **坑点 4（JSONL 事件识别）**：`codex exec --json` 成功输出 NDJSON 含 `{"type":"turn.completed","usage":{...}}`；失败（`exit 1`）含 `{"type":"error",...}` 与 `{"type":"turn.failed","error":{...}}`。路由器已在 `cli-probe.js`（`isStructuredJsonSuccess`）与 `dispatch.js`（`isPseudoSuccessError` / 冷却正则）中识别 `turn.completed` / `turn.failed`。
- **图片附件**：`-i <file>`（`attachFlag: "-i"`），带附件且为位置参数提示时路由器自动补 `--` 再追加 prompt。
- **目录信任**：内置 `~/.codex/config.toml` 无损 TOML 驱动，无需修改 `trust-manager.js`。

### 7.2 Antigravity CLI（`agy`，实测 `1.6.4`）

- 安装与路径：通过官方脚本安装后位于 Windows `%LOCALAPPDATA%\agy\bin\agy.exe`（原生 `.exe`，`resolveSpawnSpec` 直接无 shell 启动）；使用 `agy login --status` 检查登录状态（与 Antigravity App 共享统一 OAuth 登录态）。
- 预设无头命令：`agy -p {prompt} --model {model} --dangerously-skip-permissions --output-format json [--effort {effort}]`（`positionalPrompt: false`，`attachFlag: ""`，`contextFlag: ""`）。
- **关键坑点（`--model` 档位后缀与 `--effort` 冲突）**：`agy models` 列出的完整 slug 通常带有思考档位后缀（如 `gemini-4-hydrogen-medium`、`gemini-4-neon-high`、`claude-sonnet-5-5-high`），若同时传入不同的 `--effort` 值会直接以 `exit 1` 报错 `--model gemini-4-hydrogen-medium conflicts with --effort=high`。因此启用 `effortFlag: "--effort"` 时，模型映射应使用**不带档位后缀的基础模型名**（如 `gemini-4-hydrogen`、`gemini-4-neon`、`gemini-4-carbon`、`gemini-helium`、`claude-opus-5-5`、`claude-sonnet-5-5`），实测可与 `--effort low|medium|high|xhigh` 及 `budget` 降档无缝配合；若使用固定档位模型（如 `gemini-pro-orchestrator-neon`），请将 `effortFlag` 置空或配置对应 `supportedEfforts`。
- **单 JSON 信封**：`--output-format json` 返回单个 JSON——成功为 `{"conversation_id":"...","status":"SUCCESS","response":"...","duration_seconds":...,"num_turns":1,"usage":{...}}`；失败（`exit 1`）为 `{"conversation_id":"","status":"ERROR","response":"","error":"invalid model selection ..."}`。路由器已识别 `status: "SUCCESS"|"ERROR"` 信封，并纳入 `WARN` 与额度正则。
- **NDJSON 信封**：`--output-format stream-json` 末尾事件为 `{"event":"result","result":{"status":"SUCCESS",...}}`，同样可通过 `event === "result"` 判定成功/失败。
- **声明式目录信任**：官方 `settings.json` 位于 `~/.gemini/antigravity-cli/settings.json`，字段 `"trustedWorkspaces": string[]`；适配器在 `trust` 中声明 `json-array` 驱动（`keyPath: ["trustedWorkspaces"]`、`pathStyle: "native"`），无缝复用 `trust-manager.js` 的自定义驱动机制，无需修改 `trust-manager.js`。
- **实测要点**：`--dangerously-skip-permissions` 在新建临时目录中可直接读写文件（无需目录信任弹窗）并返回 `status: "SUCCESS"`；原生不支持 `--max-turns` 与 `--disallowed-tools`，由 Prompt 铁律与 `hooks.postVerify` 兜底。

## 8. CommandCode CLI (`commandcode`) 实测接入与避坑（实测 `1.100.3`）

- **一键预设**：在 `npm run tui` 的 Tab 1 按 `a` 选择 **CommandCode CLI**，预设会保留全部常用模型映射、`supportedEfforts` 与声明式 `trust` 配置。
- **禁止使用 `cmd` 作为二进制名或别名**：Windows 下 `cmd` 会与系统 `cmd.exe` 冲突；预设固定使用 `commandcode`（产品别名 `command-code` / `cmdc`，不要写成 `cmd`）。
- **无头命令模板**：`commandcode -p {prompt} --model {model} --yolo -t --max-turns {maxTurns} --output-format json --no-session --skip-onboarding --no-auto-update [--effort {effort}]`。CommandCode 没有 `-C`/`-w <dir>` 目录切换参数（`-w` 表示 worktree 模式），直接依赖子进程 `cwd`；`contextFlag: ""`、`attachFlag: ""`、`positionalPrompt: false`。
- **混合文本 + NDJSON 输出**：传入 `--effort` 时，stdout 首行会先输出纯文本（例如 `Reasoning effort set to low for DeepSeek V4.1 Flash (latest).`），随后才是事件 NDJSON 行与末尾汇总行。成功汇总行为 `{"type":"result","subtype":"success","sessionId":"...","stopReason":"...","usage":{...},"durationMs":...,"finalText":"OK"}`（无 `is_error` 字段）；失败汇总行为 `{"type":"result","subtype":"error",...,"error":"Error: Authentication failed. Please run \"cmdc login\" first."}`。路由器在整体 JSON 解析失败或首字符非 `[`/`{` 时自动回退逐行 NDJSON 扫描，识别 `result.subtype=success/error`、`event.type=run_error` 与 `run_end.result.stopReason=run_error`，且成功文本即使包含 `quota` 等字样也不会误判。
- **鉴权 / 模型 / 思考档位错误特征**：认证失败（`exit=3`）包含 `Authentication failed`、`Your API key has expired`、`cmdc login` / `cmd login`；未知模型（`exit=1`）包含 `unknown model "..."`；非法 `--effort`（`exit=1`）包含 `Unknown effort "...". Supported: off, low, high, max.` 或 `has no adjustable reasoning effort`；`--max-turns` 达到上限时退出码为 `8`。上述特征已纳入探活/冷却/伪成功拦截。
- **分模型 `--effort` 强校验与免费探活模型**：默认探活模型采用免费账号可用的 `reflection/beam-contributor:free`（支持 `low/medium/high/xhigh/max` 全部常规档位，避开不支持 `--effort` 的 `recursive/flint-v1.1:free`）。预设内置 11 个核心模型映射：
  - `hy4flash-free` → `reflection/beam-contributor:free`（`low/medium/high/xhigh/max`，免费探活与零成本侦察）
  - `deepseek-flash-1214` → `deepseek/deepseek-v4.1-flash`（`off/low/high/max`）
  - `minimax-m4` → `minimax/minimax-m4`（`low/medium/high/xhigh/max`）
  - `minimax-m3.1-flash` → `minimax/minimax-m3.1-flash`（`low/medium/high/xhigh/max`）
  - `glm-5.3-flash` → `z-ai/glm-5.3-flash`（`low/high/max`）
  - `mimo-v2.6-pro` → `xiaomi/mimo-v2.6-pro`（`off/high`）
  - `hy4flash` → `tencent/hy4-flash`（`off/high`）
  - `qwen3.8-flash` → `qwen/qwen3.8-flash`、`step-5` → `stepfun/step-5`、`gpt-6.3-astra` → `gpt-6.3-astra`、`gpt-6.2-sol` → `gpt-6.2-sol`
  - `EFFORT_RANK` 已将 `off` 与 `none` 置于同级 `0`，`clampEffortToSupported` 会把 `deepseek/deepseek-v4.1-flash` 的 `medium`/`xhigh` 分别夹紧为 `low`/`high`，把 `xiaomi/mimo-v2.6-pro` 的 `low` 夹紧为 `off`，避免直接触发 exit=1。
- **目录信任声明式配置**：配置文件为 `~/.commandcode/trusted-projects.json`，严格匹配 Zod Schema：`version: 1`，`projects` 为对象映射；Windows（或含盘符路径）下 key 使用小写原生路径，POSIX 下为原生路径；value 为 `{ trustedAt: <ISO string>, source: "prompt"|"flag"|"worktree"|"empty-directory"|"legacy" }`；精确匹配目录、**不继承父目录**。预设声明：
  ```json
  {
    "file": "~/.commandcode/trusted-projects.json",
    "format": "json-project-record",
    "keyPath": ["projects"],
    "pathStyle": "native-lower-win32",
    "version": 1,
    "source": "flag"
  }
  ```
  写入时保留已有顶层字段（如 `legacy`），取消信任时仅删除目标项目 key，不破坏其他项目记录。

## 9. 接入其他自定义 CLI（`codex` / `gemini` 等）

1. 运行 `npm run tui` 打开独立于 `skills/` 的零依赖配置台（0 额外 Skill Token）。
2. 在平台页一键选择内置预设（`opencode` / `claude` / `codex` / `gemini` / `commandcode` / 自定义）并保存到目标配置层（全局 `~/.agent-router.json` 或项目 `.specs/router.config.json`）。
3. 执行两阶段探活：先检查可执行文件是否存在与版本（presence 阶段），再以最小提示词无头调用验证参数、模型与鉴权（probe 阶段，结果区分 `PASS` / `WARN` / `FAIL`）。
4. 在 `adapters.<cli>.models` 中配置逻辑模型到平台模型 ID 的映射（支持字符串或带 `id`/档位覆盖的对象），再运行 `npm run lanes` 与 `npm run doctor` 核对生效链与可执行状态。
