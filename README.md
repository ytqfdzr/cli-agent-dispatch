# multi-cli-agent-router

一个**零第三方依赖、声明式可扩展**的多 CLI 编程 Agent 协同路由引擎与标准 Agent Skill。

通过将**顶层规划/终审（Antigravity Pro）**与**底层多 CLI 代码执行（CodeBuddy / Qoder / Qoder CN / CodeArts / Doubao / Codex / Claude / OpenCode / Pi / AGY / CommandCode 等）**彻底解耦，实现多配额池错峰并发、故障自动冷却切换、动态思考/上下文控费与物理隔离并行开发。

## 核心特性

- **纯框架 Skill 与模型定位包解耦**：`skills/multi-cli-agent-router/` 是不含任何具体模型、平台、泳道的纯调度框架；具体模型定位以单个 `.preset.json` 文件独立分发与导入，按需切换。
- **零依赖单文件引擎**：仅需 Node.js `>= 18`，开箱即用。
- **拒绝跨平台盲目比价**：各平台积分换算不透明，统一采用**平台内档位（`free`/`low`/`mid`/`high`）**与 **`--profile` 配额池策略**（如 `quality`、`budget`、`drain-qoder`）调度。
- **声明式 CLI 适配器**：在定位包或用户配置中声明新 CLI 的命令模板即可接入任意 CLI（支持 `effortTemplate` 参数插值、`supportedEfforts` 分模型思考深度自动夹紧、`-f`/`--attachment`/`@` 多样式附件及声明式 `trust` 目录信任），无需修改 `dispatch.js`。
- **分层配置深度合并**：纯框架基准（`config.default.json`）→ 导入定位包（`extends`，只读底座 `[preset]`）→ 个人增量 `~/.agent-router.json`（`[user]`）→ 单项目覆盖 `.specs/router.config.json`（`[project]`）。
- **可插拔门禁 Hooks**：支持 `preDispatch`（防主分支误操作）与 `postVerify`（本地跑测试防外部模型谎报通过）。
- **多波次 DAG 并发编排**：`--batch <manifest>` 按 `dependsOn` 自动分波次并行调度，跨 CLI 错峰分摊（`spread` + `maxPerCli` + 共享冷却锁），每个任务隔离在独立 `git worktree` / 分支，下游经只读快照继承上游且**默认不自动合并至主分支**；`writablePaths` 越界拦截（退出码 `25`/`26`/`27`），支持 `--dry-run`、断点续跑、状态查看、冲突检查与清理。详见 [docs/parallel-dispatch.md](docs/parallel-dispatch.md) 与 ROS 2 范例 [examples/batch.ros2.example.json](examples/batch.ros2.example.json)。
- **故障冷却与伪成功拦截**：支持平台级（`<cli>:*`）与模型级自动冷却、多格式 JSON/NDJSON 结果识别（CodeBuddy/Claude/Doubao `result`、CodeArts/OpenCode `step_finish`、Pi `agent_end`、Codex `turn.completed`、AGY `status` 信封）、`exit=0` 认证/额度/模型错误伪成功拦截，以及 `--exclude-cli` / `--exclude-model` 运行时熔断排除。
- **零依赖可视化配置台**：全局安装后在任意目录运行 `agent-router-tui` 即可打开独立于 `skills/` 的终端配置界面（0 额外 Skill Token），涵盖 4 大视图（平台与映射、模型与泳道、策略与冷却、目录信任），支持定位包一键导入/脱敏导出、两阶段无头探活、多 CLI 目录信任批量管理与中/英双语切换。

## 纯框架与模型定位解耦

| 角色 | 位置 | 内容 |
| :--- | :--- | :--- |
| **纯框架 Skill** | `skills/multi-cli-agent-router/` | 零硬编码具体模型的调度引擎；`assets/config.default.json` 仅保留 `version`、`cooldownMinutes`、`timeoutMinutes`、空的 `models` / `adapters` / `lanes`，以及基础 `quality` / `budget` 策略与空 `hooks` |
| **官方默认定位包** | [presets/default.preset.json](presets/default.preset.json) | 仓库自带的六 CLI（CodeBuddy / Qoder / Qoder CN / Huawei CodeArts / Doubao CLI / Codex CLI）8 泳道模型定位包，含具体模型目录、CLI 模板、泳道与策略 |
| **用户增量配置** | `~/.agent-router.json` | 个人全局定制：`extends` 指向定位包，以及 `disabledClis`、自定义 `adapters.<name>.bin`、映射与个人策略微调 |
| **项目级覆盖** | `.specs/router.config.json` | 单项目专属泳道、hooks 与局部覆盖（同样支持 `extends`） |

未导入任何定位包时，路由器处于**纯框架模式**：`--list-lanes` 会提示如何导入定位包，不会报错崩溃。

## 快速开始

### 1. 安装方式

- **方式 A（推荐）：全局安装 Skill + TUI / CLI（任意目录可直接打开 TUI，0 额外 Skill Token）**
  1. 安装纯后端 Skill：
     ```bash
     npx skills add ytqfdzr/cli-agent-dispatch --skill multi-cli-agent-router
     ```
  2. 全局安装命令行与可视化配置台（二选一）：
     ```bash
     # 免 git clone，直接从 GitHub 全局安装（推荐）
     npm i -g github:ytqfdzr/cli-agent-dispatch

     # 或已克隆本地仓库时，在仓库根目录全局安装
     npm i -g .
     ```
  3. 安装完成后，即可在**任意目录**直接启动 TUI 或无头 CLI：
     ```bash
     agent-router-tui               # 在任意目录打开可视化配置台（编辑 ~/.agent-router.json）
     agent-router-tui --local       # 编辑当前项目目录下的 .specs/router.config.json
     agent-router --doctor          # 环境体检
     agent-router --list-lanes      # 查看实时生效泳道与策略
     ```
  > 提示：`agent-router-tui` 可在**任意目录**启动；`npm run tui` **仅限在克隆后的仓库根目录**运行（在其他目录执行会因找不到 `package.json` 报 `ENOENT`）。

- **其他可选方式**
  - **免安装临时运行 TUI**（任意目录可用）：
    ```bash
    npx -p github:ytqfdzr/cli-agent-dispatch agent-router-tui
    ```
  - **仅安装纯后端 Skill**（最轻量，不安装 TUI）：
    ```bash
    npx skills add ytqfdzr/cli-agent-dispatch --skill multi-cli-agent-router
    ```
    或将 `skills/multi-cli-agent-router/` 复制到全局技能目录（如 `~/.gemini/config/skills/`），通过手写 `~/.agent-router.json` 的 `extends` 或 `--preset <path>` 引入定位包。
  - **本地克隆仓库开发运行**（仅限仓库根目录）：
    ```bash
    git clone https://github.com/ytqfdzr/cli-agent-dispatch.git
    cd cli-agent-dispatch
    npm run tui
    ```

  `tools/` 下的 TUI 独立于 `skills/` 目录，不增加任何 Skill Token，两者共享同一份 `~/.agent-router.json`。首次启动 `agent-router-tui` 后，在 Tab 3 按 `i` 即可一键导入包内置的 `default.preset.json`（在非仓库目录启动时默认勾选复制到 `~/.agent-router/presets/`，即使通过全局安装或 `npx` 运行也可持久化生效）。

### 2. 已适配的 CLI 平台

状态说明：`✓` 适配完成 ｜ `×` 适配失败（附失败原因） ｜ `?` 未适配 / 待实测

| 平台 | 适配状态 | 接入方式 | 说明 / 失败原因 |
| :--- | :---: | :--- | :--- |
| **CodeBuddy** | `✓` | 默认定位包内置 | 已预置在 `presets/default.preset.json`：无头命令模板、逻辑模型映射、冷却正则与目录信任驱动 |
| **Qoder** | `✓` | 默认定位包内置 | 已真机实测 `1.1.107`（国际版 `qoder`，`~/.qoder/settings.json`）：无头命令模板、`--attachment` 附件支持、逻辑模型映射与目录信任驱动 |
| **Qoder CN (`qodercn`)** | `✓` | 默认定位包内置 | 已真机实测 `1.2.2`（国内版 `qodercn` / `qoder-cn`，独立配额池与 `~/.qoder-cn/settings.json` 信任映射）：支持 `--attachment`、`--reasoning-effort`，规避 `--context-window 200k` 崩溃，拦截 `qodercli login` 与 `403 pricingUrl / error_code:"112"` |
| **Huawei CodeArts（码道）** | `✓` | 默认定位包内置 | 已真机实测（模型 ID/附件/伪成功拦截/目录信任）；预置无头命令模板、`--auto` 目录信任驱动与伪 `exit=0` 拦截 |
| **Doubao CLI（豆包）** | `✓` | 默认定位包内置 | 已真机实测（真实模型 ID/分模型 effort 强校验自动夹紧/JSON 输出与伪成功拦截/免目录信任沙箱执行） |
| **Claude Code** | `✓` | TUI 一键预设 | 已真机实测 `2.1.x`（`-p` + `bypassPermissions` + `--disallowedTools` + `--effort`/JSON 与模型错误拦截/内置 `~/.claude.json` 目录信任驱动） |
| **OpenCode** | `✓` | TUI 一键预设 | 已真机实测 `v2.3.0`（`opencode run --auto --format json`/`-f` 附件 `--` 分隔/NDJSON 识别/规避无 `--variant` 坑点/免目录信任） |
| **Pi** | `✓` | TUI 一键预设 | 已真机实测 `1.8.0`（`-p --mode json --no-session --approve --thinking`/`@file` 附件/NDJSON `agent_end` 与 `exit=0` `stopReason:"error"` 伪成功拦截） |
| **Codex CLI** | `✓` | 默认定位包内置 | 已真机实测 `0.152.0`（`codex exec -c approval_policy=never` / `effortTemplate` / `--skip-git-repo-check` / JSONL 识别 / 无损 TOML 目录信任驱动） |
| **Antigravity CLI (agy)** | `✓` | TUI 一键预设 | 已真机实测 `1.6.4`（`-p --output-format json` / 基础模型名防 `--effort` 冲突 / `status` 信封识别 / `~/.gemini/antigravity-cli/settings.json` `trustedWorkspaces` 信任驱动） |
| **CommandCode CLI** | `✓` | TUI 一键预设 | 已真机实测 `1.100.3`（`commandcode -p --yolo -t --output-format json` / 混合文本+NDJSON `result` 与 `run_error` 识别 / 分模型 `--effort` 自动夹紧 / `~/.commandcode/trusted-projects.json` 声明式信任；禁止用 `cmd` 别名） |
| **Gemini CLI** | `?` | TUI 一键预设 | TUI 提供可选模板与目录信任驱动，待实测适配 |
| **自定义 CLI** | `?` | TUI / 声明式配置 | 在 `agent-router-tui` 按 `a` 选自定义模板，经“存在性 + 隔离无头探活”两阶段校验后按需接入 |

> 适配说明：以上标注 `✓` 的 11 家 CLI 均已完成真机无头执行、错误/伪成功拦截与探活验证（其中 CodeBuddy / Qoder / Qoder CN / Huawei CodeArts / Doubao CLI / Codex CLI 内置在 `presets/default.preset.json`，Claude Code / OpenCode / Pi / Antigravity CLI / CommandCode CLI 可在 `agent-router-tui` Tab 1 按 `a` 一键添加）。各平台无头参数对比、鉴权变量、目录信任及实测避坑细节见 [docs/adapters.md](docs/adapters.md)。

### 3. 环境体检与查看泳道
```bash
# 全局安装后，可在任意目录直接运行：
agent-router --doctor
agent-router --list-lanes
agent-router-tui               # 编辑全局 ~/.agent-router.json
agent-router-tui --local       # 编辑当前项目的 .specs/router.config.json

# 仅在克隆后的仓库根目录开发时，也可使用 npm 脚本：
npm run doctor
node ./skills/multi-cli-agent-router/scripts/dispatch.js --preset ./presets/default.preset.json --list-lanes
npm run tui
```

#### TUI 配置台 4 大视图与快捷键

全局快捷键：`1`/`2`/`3`/`4` 或 `Tab` / `Shift+Tab` 切换标签页，`L`/`l` 切换中/英语言，`?` 打开可滚动快捷键帮助，`q` / `Ctrl+C` 退出。

| 视图 | 核心能力与常用快捷键 |
| :--- | :--- |
| **Tab 1：平台与映射** | 管理 CLI 适配器：按 `a` 从内置预设（OpenCode / CodeBuddy / Qoder / Qoder (CN) / Huawei CodeArts / Doubao CLI / Claude Code / Codex CLI / Antigravity CLI (agy) / CommandCode CLI / Gemini CLI / Pi / 自定义）新增，按 `e` 编辑、`Space` 启停、`d` 删除、`t` 执行两阶段无头探活（存在性 + 隔离无头调用，返回 `PASS`/`WARN`/`FAIL`）、`m` 进入逻辑模型到平台 ID 的映射子视图；按 `j`/`k`（或 `J`/`K`）上移/下移平台优先级、`p` 置顶为 `#1`、`R` 恢复默认 |
| **Tab 2：模型与泳道** | 按 `M` 在“泳道与候选”和“逻辑模型目录”之间切换，支持增删改泳道与候选、`j`/`k`（或 `J`/`K`）调序、`p` 置顶、单泳道参数覆写（标 `*`），并在底部实时预览生效回退链与过滤/冷却状态 |
| **Tab 3：策略与冷却** | 按 `Enter` 设为默认策略、`a`/`e` 新建或编辑策略、`c`/`C` 清除单个或全部冷却记录、`i` 一键导入定位包、`x` 导出脱敏定位包 |
| **Tab 4：目录信任** | 跨 CLI 批量管理工作目录信任，避免无头派单触发“文件夹未被信任”。内置 **7 个驱动**：CodeArts、CodeBuddy、Qoder、Qoder (CN)、Claude Code、Codex（无损 TOML 编辑）、Gemini CLI，并支持自定义适配器声明 `adapters.<name>.trust`（`json-array` / `json-map` / `json-nested-bool` / `json-project-record`）。自动识别精确信任、父目录继承信任与损坏配置保护；按 `Space` 勾选、`a` 全选/全不选、`e` 修改目标目录、`u` 切上级目录（便于为多个 `git worktree` 统一信任父目录）、`Enter` 批量应用信任、`x` 批量取消信任 |

#### 主题与字形

- 默认主题采用 **Nord 北欧灰蓝**风格并按色深自动适配：支持 24-bit TrueColor 时启用精细 RGB，256 色终端自动降级到 256 色，低色深回退 `mono`（无色，仅粗体/反显）；运行时可按 **`T`** 键实时预览并切换主题（`Nord 深色 / Nord 浅色 / 无色极简`，写入 `tui.theme` 持久化）。
- 表格列宽按内容与窗口宽度自适应；双栏区分聚焦/非聚焦选中行，并对 `tier` 档位、状态、星标、Preview 链条语义着色；窗口较窄时「模型与泳道」页自动改为上下布局。
- `--theme dark` 或 `--theme light`（也可写 `--theme=dark`）切换深/浅色配色；非法值会报错退出。
- `--ascii` 强制 ASCII 字形（框线使用 `+-|`），`--unicode` 强制 Unicode 字形（制表符框线）。
- 环境变量：`ROUTER_TUI_THEME`（`mono|dark|light`）、`ROUTER_TUI_GLYPHS`（`ascii|unicode`）、`NO_COLOR`（非空时强制 `mono` 无色）。
- 在中文/日文/韩文（CJK）locale 终端中若出现框线错位或宽字符渲染异常，请使用 `--ascii`（或设置 `ROUTER_TUI_GLYPHS=ascii`）。

#### 语言切换 / Language

- 支持中文 / 英文双语界面（默认中文）。在 TUI 内按 `L`（或 `l`）打开语言切换窗口，选择后立即生效并持久化保存到配置文件的 `tui.lang`，下次启动自动恢复。
- 也可通过启动参数 `--lang zh|en`（或 `--lang=zh|en`）临时指定界面语言，或设置环境变量 `ROUTER_TUI_LANG` 作为默认语言。

### 4. 派单示例
```bash
# 全局安装并导入定位包后，在任意项目目录直接运行（未配置 extends 时可加 --preset <定位包路径>）：
agent-router --lane main --spec .specs/T1-auth.md --dir ../wt-T1-auth

# 优先消耗 Qoder 积分池
agent-router --lane main --profile drain-qoder --spec .specs/T1-auth.md

# 全平台省分模式（仅选 free/low 档 + 付费模型思考降一档 + 窗口封顶 200k）
agent-router --lane main --profile budget --spec .specs/T2-crud.md

# 熔断试探：临时排除指定 CLI 或模型（逗号分隔，可重复传入）
agent-router --lane main --spec .specs/T1-auth.md --exclude-cli codebuddy --exclude-model deepseek-flash-1214

# 干跑预览完整回退链与实际渲染命令
agent-router --lane main --spec .specs/T1-auth.md --dry-run

# 多波次 DAG 并发：干跑预览波次 / 路由 / {slot} 环境（范例为 ROS 2 Python + C++ 3 波次菱形 DAG）
agent-router --batch examples/batch.ros2.example.json --dry-run
agent-router --batch <manifest.json>                # 正式启动（主工作区需干净，否则加 --allow-dirty-base）

# 批次管理：状态 / 冲突检查 / 断点续跑 / 清理（默认保护未提交改动的 worktree，--force 强制）
agent-router --batch-status <runId>
agent-router --batch-check-conflicts <runId>
agent-router --batch-resume <runId>
agent-router --batch-cleanup <runId> [--force]
```
> 若未全局安装，可将上述 `agent-router` 替换为 `node <skill-dir>/scripts/dispatch.js`（并在需要时附加 `--preset <path>`）。多波次 Manifest 字段、跨 CLI 错峰与退出码说明见 [docs/parallel-dispatch.md](docs/parallel-dispatch.md)。

## 导入定位包与分层合并

### 1. 三种导入定位包的方式

1. **个人配置 `extends`（声明式，支持单包或数组叠加）**

   编辑 `~/.agent-router.json`：

   ```json
   {
     "extends": "./presets/default.preset.json"
   }
   ```

   或叠加多个定位包（后者覆盖前者，适合“通用底座 + 团队补充包”）：

   ```json
   {
     "extends": ["./presets/base.preset.json", "./presets/team-extra.preset.json"],
     "disabledClis": ["qoder"],
     "adapters": {
       "codebuddy": { "bin": "C:/tools/codebuddy.cmd" }
     }
   }
   ```

   路径可为相对当前工作目录/配置文件目录的相对路径、绝对路径或 `~/` 路径；也可直接把预设文件放进 `~/.agent-router/presets/`，在 `extends` 中只写文件名。

2. **TUI 一键导入 / 脱敏导出**

   在任意目录运行 `agent-router-tui`（本地仓库开发时也可用 `npm run tui`），进入 **Tab 3（Profiles & Cooldown）**：
   - 按 `i` 打开“导入模型定位包”表单：若当前工作目录存在 `presets/default.preset.json` 则默认预填该文件，否则自动预填包内置的 `default.preset.json` 并默认勾选复制到 `~/.agent-router/presets/`（避免依赖临时 `npx` 缓存路径）；可选 `replace`（替换）或 `append`（数组去重叠加）。
   - 按 `x` 打开“导出脱敏定位包”表单：默认输出 `./my-router.preset.json`，可填写名称与描述。导出时会自动剔除 `disabledClis`、`disabledModels`、`hooks`，并把含路径分隔符的 `adapter.bin`（如 `C:\Users\...\qoder.cmd`）还原为纯命令名（如 `qoder`）。

3. **命令行临时指定 `--preset`**

   ```bash
   agent-router --preset ./presets/default.preset.json --list-lanes
   ```

   `--preset` 可重复传入多个文件，按传入顺序叠加，且不会改写本地配置文件。

### 2. 导入包（只读底座）与用户包（可写增量）的合并与来源标记

合并顺序与 TUI 来源标记对应关系：

```
[fw]      纯框架基准 skills/.../assets/config.default.json
              ↓
[preset]  导入定位包（~/.agent-router.json 与 .specs/router.config.json 的 extends）
              ↓
[user]    ~/.agent-router.json 个人增量（disabledClis、个人 bin、微调等）
              ↓
[project] .specs/router.config.json 项目级局部覆盖
```

| 来源标记 | 含义 | 是否可写 |
| :--- | :--- | :--- |
| `[fw]` | 纯框架基准（`config.default.json`） | 只读，随 Skill 升级 |
| `[preset]` | 已导入的模型定位包（`extends` 解析结果） | 只读底座，只通过导入/切换定位包更新 |
| `[user]` | `~/.agent-router.json` 中用户显式写入的项 | 可写，由用户或 TUI 增量修改 |
| `[project]` | `.specs/router.config.json` 中项目级显式覆盖 | 可写，仅作用于当前项目 |

**升级 / 切换定位包不会覆盖本机个人配置**：`extends` 只决定“底座”来源，用户自己的 `disabledClis`、`disabledModels`、自定义 `adapters.<name>.bin` 路径、模型映射与策略微调始终保存在 `~/.agent-router.json` 中并位于定位包之上；TUI 顶部/列表会以 `[preset]`、`[user]`、`[project]`、`[fw]` 区分来源，Tab 3 会显示当前 `Active Preset` 与解析错误提示。

## 调用平台优先顺序 (CLI Platform Priority)

默认按各泳道预设的 `cliPriority` 顺序选择平台；可全局覆盖调用平台的优先顺序，支持 3 种设定方式：

1. **TUI Tab 1（平台与映射）快捷键**：列表第 1 列以 `#1` / `#2` / `#3` 显示当前优先顺序。按 `j` / `k`（或 `J` / `K`）将选中平台上移/下移 1 位，按 `p` 一键置顶为 `#1`，按 `R` 恢复默认按泳道顺序；修改实时写入 `~/.agent-router.json`（`--local` 时写入 `.specs/router.config.json`）并立即反映到 Tab 2 生效预览。
2. **配置文件 `cliPriority` 数组**：在 `~/.agent-router.json`（或项目级 `.specs/router.config.json`）中设置：

   ```json
   {
     "extends": "./presets/default.preset.json",
     "cliPriority": ["qoder", "codebuddy"]
   }
   ```

3. **命令行 `--cli-priority <a,b,c>`**：临时覆盖本次派单的平台优先顺序，不修改配置文件：

   ```bash
   agent-router --lane main --spec .specs/T1-auth.md --cli-priority qoder,codebuddy --dry-run
   ```

优先级关系（由高到低）：命令行 `--cli-priority` > 非空 `profile.poolPriority`（如 `drain-qoder` 等配额池策略）> 全局配置 `cliPriority` > 各泳道预设 `cliPriority` > 顶层 `defaultCliPriority`。跨平台排序仅调整平台顺序，同一平台内仍保留原有模型顺位（与 `budget` 档位过滤正交生效）。

## 个人全局与项目级定制

- **屏蔽未安装的 CLI、接入新 CLI 或声明自定义目录信任驱动**：在用户目录创建 `~/.agent-router.json`，配置 `disabledClis`、`adapters.<name>`（含可选 `models` 映射与 `trust` 目录信任配置，参考 [examples/user-config.example.json](examples/user-config.example.json) 与 [docs/customization.md](docs/customization.md)）。这些增量位于定位包之上，切换/升级定位包后仍然保留。
- **单项目专属泳道与防谎报验证**：在项目根目录创建 `.specs/router.config.json` 挂载 `hooks.preDispatch` / `hooks.postVerify`（参考 [examples/project-override.example.json](examples/project-override.example.json) 与 [docs/hooks-and-profiles.md](docs/hooks-and-profiles.md)）。
- **项目级指挥官红线**：在项目根目录创建 `.specs/router.rules.md`，指挥官在首次派单前会自动读取并合并（参考 [examples/router.rules.example.md](examples/router.rules.example.md)）。
- **各 CLI 无头参数与避坑细节**：见 [docs/adapters.md](docs/adapters.md)。

## 文档索引

| 文档 | 内容 |
| :--- | :--- |
| [docs/parallel-dispatch.md](docs/parallel-dispatch.md) | 多波次 DAG `--batch` 并发编排：安全模型、Manifest 字段表、跨 CLI 错峰与冷却锁、ROS 2 Python/C++ 实战要点、命令速查与退出码 `25`/`26`/`27` |
| [examples/batch.ros2.example.json](examples/batch.ros2.example.json) | 开箱即用的 ROS 2 (Python + C++) 3 波次菱形 DAG Manifest 范例（`{slot}` 隔离 `ROS_DOMAIN_ID`、`ignorePaths` 与定向 `postVerify`） |
| [docs/hooks-and-profiles.md](docs/hooks-and-profiles.md) | `--profile` 配额池策略、Hooks 门禁、`--post-verify` 命令行覆盖与完整退出码速查 |
| [docs/adapters.md](docs/adapters.md) | 各 CLI 平台无头参数、鉴权变量、目录信任与实测适配细节 |
| [docs/customization.md](docs/customization.md) | 个人全局配置、自定义适配器与目录信任驱动定制 |

## 安全边界声明

本工具在无头调用外部 CLI 时会启用自动执行参数（如 `-y` / `--yolo` / `--auto` / `--permission-mode always_allow` / `--permission-mode bypassPermissions` / `-c approval_policy=never` / `--approve` / `--dangerously-skip-permissions`）。**强烈建议**：
1. 任何并发或高风险改码任务务必使用 `git worktree` 独立目录与独立分支隔离。
2. 保持默认禁止外部 CLI 执行 `git commit` / `git push` 的配置；对于无命令级黑名单的 CLI（如 `codearts run`、`doubao`、`opencode`、`pi`、`codex`、`agy`、`commandcode`），请在项目 `AGENTS.md` 或 `hooks.postVerify` 中做好权限与校验兜底。

## License

MIT
