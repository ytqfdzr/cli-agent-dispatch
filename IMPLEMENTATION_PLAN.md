# `multi-cli-agent-router` 仓库初始化与实现方案

本文档用于指导 AI 编码代理将当前目录（`D:\code\cli_skill`）中由浏览器下载并被重命名的种子文件，整理、修复、补全并验证为可发布的零依赖开源项目 **`multi-cli-agent-router`**（Node.js >= 18，MIT 协议）。

---

## 1. 当前目录种子文件映射与核验规则

由于浏览器下载改写了文件名，且将部分配置文件保存为 `.md`，执行迁移前**必须先读取各文件内容核验真实身份**，再按以下映射归位并删除根目录残留的旧种子文件：

| 当前根目录文件名 | 内容校验特征 | 目标路径 | 转换注意事项 |
| :--- | :--- | :--- | :--- |
| `cli.js` | 包含 `deepMerge`、`selectCandidates`、`buildAdapterCommand` | `skills/multi-cli-agent-router/scripts/dispatch.js` | 原样移动；确保 `package.json` 的 `bin` 与单测路径一致 |
| `code_artifact.js` | 包含 `node:test` / `assert` 单元测试 | `tests/dispatch.test.js` | 移动后检查顶部 `require(...)` 路径，确保指向 `../skills/multi-cli-agent-router/scripts/dispatch.js` |
| `skill.md` | 包含 YAML frontmatter `name: multi-cli-agent-router` | `skills/multi-cli-agent-router/SKILL.md` | 核验 frontmatter 合法，且正文中所有脚本路径为 `scripts/dispatch.js` |
| `开源项目说明文档.md` | 项目标题、安装步骤与使用说明 | `README.md` | 原样移动并核对命令路径无误 |
| `项目包配置.md` | JSON 格式，含 `"name": "multi-cli-agent-router"` | `package.json` | **剥离可能存在的 Markdown 标题或 ` ```json ` 外壳**，校验为合法 JSON |
| `github_actions_ci.md` | YAML 格式，含 `on:` / `jobs:` / `node --test` | `.github/workflows/ci.yml` | **剥离可能存在的 Markdown 标题或 ` ```yaml ` 外壳**，校验为合法 YAML |
| `git.md` | 忽略规则，含 `.specs/`、`*.jsonl` 等 | `.gitignore` | **剥离可能存在的 Markdown 标题或代码块外壳**，保留纯规则行 |
| `code_artifact.md` *(或另一未替换的大 `.md`)* | JSON 格式，含 `"adapters"`、`"profiles"`、`"lanes"` | `skills/multi-cli-agent-router/assets/config.default.json` | **剥离可能存在的 Markdown 标题或 ` ```json ` 外壳**，校验为合法 JSON |
| `IMPLEMENTATION_PLAN.md` | 本方案文档 | 保留在根目录或执行完毕后按需保留 | 执行过程中只读参考 |

> **关键防御**：如果 `code_artifact.md` 与另一个大 `.md` 的身份与上表相反，以文件内容特征（JSON 配置 vs 文档）为准，绝不盲目覆盖。

---

## 2. 目标仓库标准目录结构

整理与补全后，仓库目录必须严格符合以下结构（兼容 `npx skills add <owner>/<repo>` 规范）：

```text
multi-cli-agent-router/
├── .github/
│   └── workflows/
│       └── ci.yml
├── .gitignore
├── IMPLEMENTATION_PLAN.md
├── LICENSE
├── README.md
├── package.json
├── docs/
│   ├── customization.md
│   └── hooks-and-profiles.md
├── examples/
│   ├── project-override.example.json
│   ├── router.rules.example.md
│   └── user-config.example.json
├── skills/
│   └── multi-cli-agent-router/
│       ├── SKILL.md
│       ├── assets/
│       │   ├── config.default.json
│       │   └── spec.template.md
│       └── scripts/
│           └── dispatch.js
└── tests/
    └── dispatch.test.js
```

---

## 3. 缺失与待补全文件清单

### 3.1 缺失的核心模板：`skills/multi-cli-agent-router/assets/spec.template.md`

请直接按以下完整内容创建该文件：

```markdown
# Task SPEC: T<N>-<任务简述>

- 派单命令: `node scripts/dispatch.js --lane <scout|main|heavy-build|ui-layout|data-opt|flash-video|multimodal> --profile <quality|budget|drain-codearts|drain-codebuddy|drain-qoder> --spec .specs/T<N>-<slug>.md --dir <工作目录> [--effort low|medium|high|xhigh] [--context 200k|400k|1m]`
- 步数上限: `maxTurns = <15-40>`
- 工作目录与分支: `../wt-T<N>-<slug>` (`feat/T<N>-<slug>`) (单任务填当前目录)
- 基线 Commit: `<Base Commit Hash>`

## 1. 目标与文件权限边界 (严格互斥)

- 目标: <一句话定义交付物；常规业务交给 main (`1214`)，小改传 `--context 200k` 控费>
- 独占可写文件: <精确路径或 glob，如 `src/auth/**`, `tests/auth/**`>
- 只读参考文件 (严禁修改): <共享契约与公共类型路径>
- 禁止触碰: 除独占可写区外的任何文件 (含公共配置、依赖锁文件)；严禁执行 `git commit` 或 `git push`

## 2. 精确代码锚点与逐项验收清单

- 代码锚点: <文件:行号区间 + 关键函数签名 / 结构体定义>
- 必做清单 (严禁漏项，防 Step-5 等模型跳过非功能需求):
  - [ ] <核心功能点 1>
  - [ ] <边界条件 / 错误处理 / 缓存或限流等非功能要求>
  - [ ] <对应局部单元测试>

## 3. 预验证定向验收命令

- 局部构建与测试命令: `<已验证可直接运行的 CLI 命令>`
- 交付要求: 必须运行上述命令并原样贴出完整终端输出与退出码，禁止口头宣称通过；回复保持精简。

## 4. 操作节拍与强制熔断规则 (严禁违反)

- **操作节拍**: 第 1 轮并发读取全部目标与参考文件；同文件多处修改合并写入 (200 行以内文件优先整文件覆写防 Diff 失配)；完成完整逻辑块后再统一编译跑测。
- **累计失败熔断**: 本次任务中无论报错是否相同，累计编译或测试失败达到 3 次时必须立即停手，严禁追修级联报错或篡改/删除测试断言。
- **契约缺陷熔断**: 发现只读参考文件或公共契约存在字段缺失、类型冲突或设计缺陷时，严禁私自修改只读文件或自行绕过，立即停手。
- **步数软着陆 (防硬截断)**: 若距离 `maxTurns` 仅剩约 5 轮仍未通过验收，禁止继续尝试修复，立刻将已完成改动、未解决报错堆栈、已尝试方案与下一步建议写入 `.specs/T<N>-handoff.md` 后主动结束。
```

### 3.2 需补齐的开源配套文件

1. **`LICENSE`**：标准 MIT License（Copyright 2026）。
2. **`examples/user-config.example.json`**：演示用户复制到 `~/.agent-router.json` 后如何配置 `disabledClis`、`defaultProfile` 以及零改代码接入自定义 CLI 适配器（如 `opencode`）。
3. **`examples/project-override.example.json`**：演示复制到 `.specs/router.config.json` 后如何挂载 `hooks.preDispatch`（禁止在 `main`/`master` 分支直接派单）、`hooks.postVerify`（自动跑单测防谎报）以及项目专属泳道。
4. **`examples/router.rules.example.md`**：演示复制到 `.specs/router.rules.md` 后为指挥官追加项目级红线与目录保护规则。
5. **`docs/customization.md` & `docs/hooks-and-profiles.md`**：简洁实用的扩展文档，说明三级配置深度合并规则（内置基准 → `~/.agent-router.json` → `.specs/router.config.json`、`null` 删键规则）、`adapters` 占位符语法（`{prompt}` / `{model}` / `{workDir}` / `{maxTurns}`）、以及 `profiles` 与 `hooks` 退出码（23 = `preDispatch` 失败，24 = `postVerify` 失败）。

---

## 4. 2026-12 Agentic 榜单校准后的一体化一致性检查项

在归位文件后，必须检查 `SKILL.md`、`config.default.json`、`dispatch.js`、`tests/dispatch.test.js` 四者完全一致：

1. **7 条核心泳道一致**：`scout`、`main`、`heavy-build`、`ui-layout`、`data-opt`、`flash-video`、`multimodal`（不再保留旧版 `ultra-heavy` 或 `visual-strict` 作为主力执行泳道；`Kimi-K3.1-Pro` 与 `GLM-5.4` 移出主力链）。
2. **CLI 适配器一致**：`codebuddy`、`qoder`、`codearts`、`doubao`，不使用跨平台倍率数字比价，统一使用平台内 `tier`（`free` / `low` / `mid` / `high`）与 `profiles`（`quality`、`budget`、`drain-codearts`、`drain-codebuddy`、`drain-qoder`）。
3. **指挥层降级链一致**：Antigravity 一级双池 `Gemini 4 Neon`（规划/优化 `Perfect`）+ `Claude Opus 5.5`（终审/Debug `6/A`/Metal `6/A`）；二级平替 `Gemini 4 Hydrogen (high)`（外部熔断后第一级 Debug/优化救火官）；纯外部平替 `DeepSeek-V4.1-Flash-1214` + `MiniMax-M4`。
4. **跨平台兼容**：`dispatch.js` 零第三方依赖，在 Windows PowerShell 与 Linux/macOS Bash 下均可直接运行 `node ./skills/multi-cli-agent-router/scripts/dispatch.js`。

---

## 5. 分步施工与验收清单（AI 必须按序执行）

1. **只读巡检**：读取根目录全部现有文件，核验每个文件的真实内容与是否存在 Markdown 包装壳。
2. **建目录与归位**：创建目标目录树，写入/移动 8 个种子文件至对应路径，确保所有 `.json` / `.yml` / `.gitignore` 为纯净有效格式，并删除根目录已迁移的旧乱名文件（`cli.js`、`code_artifact.*`、`git.md`、`github_actions_ci.md`、`skill.md`、`开源项目说明文档.md`、`项目包配置.md`）。
3. **补全缺失文件**：创建 `skills/multi-cli-agent-router/assets/spec.template.md`、`LICENSE`、`examples/*` 与 `docs/*`。
4. **修复引用与校验**：
   - 检查 `package.json` 的 `bin`、`scripts` 路径与真实文件路径匹配；
   - 检查 `tests/dispatch.test.js` 的 `require` 路径及测试用例与当前 7 泳道配置匹配（如旧单测仍引用已改名的泳道，同步更新并扩充覆盖 `deepMerge`、`selectCandidates`、`buildAdapterCommand` 与 `hooks`）；
   - 使用 `node -e` 校验仓库内全部 `.json` 文件均可 `JSON.parse` 通过。
5. **运行全部验收命令并贴出真实输出与退出码**：
   ```bash
   npm test
   npm run doctor
   node ./skills/multi-cli-agent-router/scripts/dispatch.js --list-lanes
   ```
   另创建一个临时测试 SPEC 文件，对 `main` 与 `flash-video` 各跑一次 `--dry-run`（含 `--profile drain-codearts` 与 `--profile budget`），确认命令渲染无误后删除该临时 SPEC 文件。
6. **终态清理检查**：列出最终项目完整文件树，确认无任何临时文件或旧种子文件名残留。
