# multi-cli-agent-router

一个**零第三方依赖、声明式可扩展**的多 CLI 编程 Agent 协同路由引擎与标准 Agent Skill。

通过将**顶层规划/终审（Antigravity Pro）**与**底层多 CLI 代码执行（CodeBuddy / Qoder / Huawei CodeArts / Doubao / 自定义 CLI）**彻底解耦，实现多配额池错峰并发、故障自动冷却切换、动态思考/上下文控费与物理隔离并行开发。

## 核心特性

- **零依赖单文件引擎**：仅需 Node.js `>= 18`，开箱即用。
- **拒绝跨平台盲目比价**：各平台积分换算不透明，统一采用**平台内档位（`free`/`low`/`mid`/`high`）**与 **`--profile` 配额池策略**（如 `quality`、`budget`、`drain-codearts`）调度。
- **声明式 CLI 适配器**：在 JSON 中声明新 CLI 的命令模板即可接入第 4 个、第 5 个 CLI（如 OpenCode、Codex 等），无需修改 `dispatch.js`。
- **三级配置深度合并**：`config.default.json`（内置基准）→ `~/.agent-router.json`（个人全局定制）→ `.specs/router.config.json`（单项目局部覆盖）。
- **可插拔门禁 Hooks**：支持 `preDispatch`（防主分支误操作）与 `postVerify`（本地跑测试防外部模型谎报通过）。

## 快速开始

### 1. 安装 Skill
```bash
npx skills add ytqfdzr/cli-agent-dispatch --skill multi-cli-agent-router
```
或直接克隆本仓库并将 `skills/multi-cli-agent-router/` 复制到你的全局技能目录（如 `~/.gemini/config/skills/`）。

### 2. 环境体检与查看泳道
```bash
# 扫描本机已安装的 CLI
npm run doctor

# 查看当前生效的全部泳道与策略
npm run lanes
```

### 3. 派单示例
```bash
# 默认质量优先派单
node skills/multi-cli-agent-router/scripts/dispatch.js --lane main --spec .specs/T1-auth.md --dir ../wt-T1-auth

# 优先消耗华为 CodeArts 每日/临期积分池
node skills/multi-cli-agent-router/scripts/dispatch.js --lane main --profile drain-codearts --spec .specs/T1-auth.md

# 全平台省分模式（仅选 free/low 档 + 付费模型思考降一档 + 窗口封顶 200k）
node skills/multi-cli-agent-router/scripts/dispatch.js --lane main --profile budget --spec .specs/T2-crud.md

# 干跑预览完整回退链与实际渲染命令
node skills/multi-cli-agent-router/scripts/dispatch.js --lane main --spec .specs/T1-auth.md --dry-run
```

## 个人全局与项目级定制

- **屏蔽未安装的 CLI 或接入新 CLI**：在用户目录创建 `~/.agent-router.json`，配置 `disabledClis` 或新增 `adapters.<name>`（参考 `examples/user-config.example.json` 与 `docs/customization.md`）。
- **单项目专属泳道与防谎报验证**：在项目根目录创建 `.specs/router.config.json` 挂载 `hooks.preDispatch` / `hooks.postVerify`（参考 `examples/project-override.example.json` 与 `docs/hooks-and-profiles.md`）。
- **项目级指挥官红线**：在项目根目录创建 `.specs/router.rules.md`，指挥官在首次派单前会自动读取并合并（参考 `examples/router.rules.example.md`）。

## 安全边界声明

本工具在无头调用外部 CLI 时会启用自动执行参数（如 `-y` / `--yolo`）。**强烈建议**：
1. 任何并发或高风险改码任务务必使用 `git worktree` 独立目录与独立分支隔离。
2. 保持默认禁止外部 CLI 执行 `git commit` / `git push` 的配置；对于无命令行工具黑名单的 CLI（如 `codearts run`），请在项目 `AGENTS.md` 或 `hooks.postVerify` 中做好权限与校验兜底。

## License

MIT
