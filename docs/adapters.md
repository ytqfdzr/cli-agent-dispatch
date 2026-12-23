# 各 CLI 适配器无头调用与避坑手册

本文面向人类用户，记录 `multi-cli-agent-router` 内置三家 CLI（CodeBuddy / Qoder / Huawei CodeArts）与自定义 CLI 的无头调用方式、参数差异和实测避坑要点。所有配置均可在 `npm run tui` 配置台中修改，或通过 `~/.agent-router.json` 与 `.specs/router.config.json` 三层合并覆盖。

## 1. 三家内置 CLI 能力与无头参数对比

| 能力项 | CodeBuddy | Qoder | Huawei CodeArts |
| :--- | :--- | :--- | :--- |
| 无头入口 | `codebuddy -p "<prompt>"` | `qoder -p "<prompt>"` | `codearts run ... "<prompt>"`（位置参数） |
| 审批/自动执行参数 | `-y` | `--yolo` | `--auto`（沙箱自动审批）或 `--full-access`（完全访问） |
| 模型参数 | `--model <model>` | `-m <model>` | `--model <provider/model>` |
| 思考深度参数 | `--effort <effort>` | `--reasoning-effort <effort>` | `--variant <effort>` |
| 附件参数 | 无 | `--attachment <file>` | `-f <file>` |
| 输出格式 | `--output-format json` | `-o json` | `--format json` |
| 原生 `--max-turns` | 支持 | 支持 | 不支持（需 Prompt 铁律兜底） |
| 原生 `--disallowed-tools` | 支持 `--disallowedTools` | 支持 `--disallowed-tools` | 不支持（需 Prompt 铁律 + `hooks.postVerify` 兜底） |
| 工作目录参数 | 由进程 `cwd` 决定 | `-w <workDir>` | 由进程 `cwd` 决定 |

## 2. CodeBuddy 接入与排错

- **无头调用**：`codebuddy -p "<prompt>" --model <model> -y --effort <effort> --max-turns <n> --disallowedTools "Bash(git commit:*),Bash(git push:*)" --output-format json`。
- **`-y`**：无人值守自动批准工具调用，缺少该参数会在无头模式下等待交互确认而卡死。
- **`--model`**：必须传平台真实模型 ID，逻辑模型到平台 ID 的映射在 `adapters.codebuddy.models` 中维护。
- **`--effort`**：控制思考深度；路由器的 `budget` 策略会为付费模型自动降一档，`hy4flash-free` 保持原配置不降档。
- **`hy4flash-free` 免费池与付费 429 区分**：`hy4flash-free` 属于免费池，遇到 429/额度拦截通常是该免费池限流，应冷却后切换其他候选；付费模型出现 429 则需检查账号额度与积分余额，必要时在配置中断开该模型或切换 `--profile`。
- **`/login` 重登录**：若探活或派单提示未登录/鉴权失败，先在交互终端执行 `/login` 重新登录 CodeBuddy 账号，再运行 `npm run tui` 探活确认。

## 3. Qoder 接入与排错

- **无头调用**：`qoder -p "<prompt>" -m <model> -w <workDir> --yolo --max-turns <n> --disallowed-tools "Bash(git commit:*),Bash(git push:*)" -o json`。
- **`--yolo`**：自动批准执行，替代交互确认。
- **`-m`**：指定模型，注意模型名大小写与连字符格式（如 `Qwen3.8-Flash`、`DeepSeek-Flash`、`MiniMax-M4`）。
- **`-w`**：显式指定工作目录，配合 `git worktree` 隔离并发任务时尤为重要。
- **`--attachment`**：多模态附件参数，可重复传入多个文件；不支持的候选会被路由器在带附件派单时自动过滤。
- **`/login` 登录**：提示未登录或鉴权失败时，先在交互终端执行 `/login` 重新完成登录，再用探活验证。
- **模型名格式**：逻辑模型名与平台模型名可能不同，统一通过 `adapters.qoder.models` 映射，探活时校验实际传入的解析后模型 ID。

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

## 5. 接入自定义 CLI（`opencode` / `claude` / `codex` / `gemini` 等）

1. 运行 `npm run tui` 打开独立于 `skills/` 的零依赖配置台（0 额外 Skill Token）。
2. 在平台页一键选择内置预设（`opencode` / `claude` / `codex` / `gemini` / 自定义）并保存到目标配置层（全局 `~/.agent-router.json` 或项目 `.specs/router.config.json`）。
3. 执行两阶段探活：先检查可执行文件是否存在与版本（presence 阶段），再以最小提示词无头调用验证参数、模型与鉴权（probe 阶段，结果区分 `PASS` / `WARN` / `FAIL`）。
4. 在 `adapters.<cli>.models` 中配置逻辑模型到平台模型 ID 的映射（支持字符串或带 `id`/档位覆盖的对象），再运行 `npm run lanes` 与 `npm run doctor` 核对生效链与可执行状态。
