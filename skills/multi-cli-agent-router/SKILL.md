---
name: multi-cli-agent-router
description: 可扩展多 CLI 纯代码多 Agent 协同路由技能 (Antigravity 分级指挥 + CodeBuddy / Qoder / Huawei CodeArts 及自定义 CLI 适配器执行)。严格锁定 Antigravity 指挥层按专长分工 (Gemini 4 Neon 主规划与性能优化、Claude Opus 5.5 终极 Debug/Metal/Layout 裁判、Gemini 4 Hydrogen 次级指挥与一级救火)，绝不下场写常规业务代码；通过声明式脚本 scripts/dispatch.js 读取三级合并配置、按平台内档位与 Profile 配额池策略派单，并支持 --list-lanes 自省、.specs/router.rules.md 项目规则扩展与 git worktree 并行施工。当用户询问多 CLI 任务分工、跨配额池派单、定制路由器扩展、动态调节思考等级与上下文、多对话并行开发或压缩 Pro 额度消耗时使用此技能。
---

# multi-cli-agent-router

构建“分级旗舰按专长指挥 + 外部多 CLI 独立配额池施工 + 声明式扩展 + 物理隔离并发”的纯代码闭环工作流。

## 适用场景

- 拆分新功能开发、代码重构、编译/测试排错或音视频/布局工程任务的多 Agent 分工与派单命令。
- 通过 `--profile` 灵活切换“质量优先”、“全平台省分”或“优先消耗某平台每日/临期积分池”。
- 在 2 个及以上外部 CLI 会话并行写码时配置 `git worktree` 隔离、跨配额池分流与逐分支终审。
- 需要为当前项目扩展自定义 CLI 适配器、专属泳道或仓库级路由红线。

## 一、首次会话自省与扩展钩子 (强制执行)

进入新仓库或首次派单前，必须执行两项检查以确保遵守用户的本地定制:

1. **读取实时生效的泳道与策略**: 运行 `node <skill-dir>/scripts/dispatch.js --list-lanes` (若项目根目录存在 `./scripts/dispatch.js` 则优先调用项目版)，以实际输出的泳道、可用模型与 `profiles` 为准。
2. **加载项目专属规则补丁**: 检查当前仓库是否存在 `.specs/router.rules.md`; 若存在，必须先读取并合并其约束 (例如专属泳道映射、禁止修改目录、定制验收命令)。

## 二、核心架构: 分级指挥体系 + 7 条基础泳道

严守三条铁律: **大脑不搬砖、手脚不拍板、外部 CLI Worker 永不 `git commit`**。

### 1. 指挥层 (Antigravity Pro 分级分工与降级链)

- **Gemini 4 Neon (一级主指挥，日常 `high` / 攻坚 `xhigh`)**: 负责全局架构规划、长上下文拆 SPEC、动画/建模把关与深度性能优化 (`Optimization Perfect`)。单任务开新会话，窗口上限 512K。
- **Claude Opus 5.5 (一级王牌裁判，`high` / `max`)**: 负责压缩上下文 (不超过 256K) 后的核心 `git diff` 终审、极端 Debug (`6/A`)、Metal/GPU 底层 (`6/A`)、顶尖科学算法、复杂 UI Layout 兜底与独立池接力。
- **Gemini 4 Hydrogen (二级平替 & 一级救火官，`high`)**: Neon/Opus 额度紧张时的第一顺位次级指挥; 也是外部国产模型触发 3 次熔断后的第一级闭源救火手 (Debug 与 Optimization 全面压制国产且成本极低)。
- **纯外部平替 (`DeepSeek-V4.1-Flash-1214` + `MiniMax-M4`)**: 仅当 Antigravity 全部额度池耗尽时启用，由 `1214` 承担拆解与排错、由 `MiniMax-M4` 承担重型构筑与布局，严格依赖本地测试命令与人工 `git diff` 把关。

### 2. 外部执行层 (默认 7 泳道，跨平台不直接比倍率)

各厂商积分换算不透明，严禁跨平台直接比倍率数字; 统一以**平台内档位 (`free`/`low`/`mid`/`high`)** 与 **`--profile` 配额池策略**分流:

| 泳道 (`--lane`) | 核心职责 | 默认主力组合 (以 `--list-lanes` 实时输出为准) |
| :--- | :--- | :--- |
| `scout` | 零成本/低分只读侦察、提代码坐标、压万行编译日志、补注释/Lint/Mock (严禁复杂逻辑) | CB `hy4flash-free` (`free`) / CB `hy4flash` / CA `OpenPangu-2.1-Pro` / QD `Qwen3.8-Flash` |
| `main` | 85% 全能编码与外部首选 Debug 主力 (回退 CA `1017` 时严禁接复杂 Debug) | CB & QD `DeepSeek-V4.1-Flash (1214)` -> QD `MiniMax-M4` -> CA `DeepSeek-V4.1-Flash-1017` |
| `heavy-build` | 从零构筑、科学计算、动画交互与视频重型开发 (禁派 Metal 底层任务; `Step-5` 须写死验收清单) | QD & CB `MiniMax-M4` / `Step-5` |
| `ui-layout` | 前端布局与页面还原主力 (国产以 M4 布局最优; 极难界面直接升指挥层 `Opus 5.5`) | QD `MiniMax-M4` / `Step-5` -> CB `minimax-m4` -> QD `Qwen4-Max` |
| `data-opt` | 数据处理、Rust 工程 (`1017` 强项) 与常规性能调优 (`hy4std` 严禁碰前端布局) | CB `1214` -> CA `1017` -> CB `hy4std` -> QD `1214` |
| `flash-video` | 操作录屏/截图 Bug 初诊、图表解析与低分批量单测 | CB `minimax-m3.1-flash` / CA & CB `GLM-5.3-Flash` / QD `Qwen3.8-Flash` |
| `multimodal` | 原生音频+视频全模态特种兵 (速度慢，仅异步调用) | QD / CB `MiMo-V2.6-Pro` |

## 三、标准 4 步闭环流程与熔断升级路线

1. **入站侦察与坐标提取**: 大仓库或万行编译日志先派 `scout` 压缩至 150K 以内并提取精确代码行号锚点; 带录屏 Bug 派 `flash-video` 并带 `--attach` 翻译复现步骤。
2. **指挥官立契约与控粒度**: 由 `Gemini 4 Neon` (或 `Hydrogen`) 参照 `assets/spec.template.md` 写入 `.specs/T<N>-<slug>.md`，明确独占可写区、只读契约区、逐项必做清单与预验证局部测试命令。
3. **统一脚本无头派单**:

   ```bash
   # 默认质量优先派单
   node scripts/dispatch.js --lane main --spec .specs/T1-auth.md --dir ../wt-T1-auth

   # 优先消耗华为 CodeArts 每日赠送/临期积分池
   node scripts/dispatch.js --lane main --profile drain-codearts --spec .specs/T1-auth.md

   # 全平台省分模式 (仅选 free/low 档 + 思考降一档 + 窗口封顶 200k)
   node scripts/dispatch.js --lane main --profile budget --spec .specs/T2-crud.md

   # 带录屏/截图附件派单 (自动筛选带 attachFlag 的 Qoder / CodeArts 适配器)
   node scripts/dispatch.js --lane flash-video --spec .specs/T3-bug.md --attach ./repro.mp4
   ```

   脚本仅在额度/套餐/429 故障或未修改任何文件即退出时记录 15 分钟冷却并自动切换下一候选; 若已改动文件但测试失败 (含 `postVerify` 返回码 24) 则直接停下防止脏现场覆盖。

4. **双验证、熔断升级与指挥官提交**:
   - **绝不轻信自报通过**: 指挥官亲自重跑验收命令核对真实退出码，并审 `git diff`。10 行内小修直接人工或派 `scout`/`main` 收口。
   - **派发完成报告必须附带模型型号**: 外部 Worker 交付及指挥官汇总 SPEC 派发结果时，必须在报告中明确列出**实际执行使用的 CLI 与模型型号**（即 `[Dispatch Summary]` 中的 `ExecutedBy=<cli>:<model>` / `Model=<model>`，以及 `effort`、`context` 与是否发生回退）。
   - **熔断升级路线**: `main (1214)` 3 次熔断 -> `heavy-build (M4 / Step-5)` 异构试探 1 轮 -> 仍失败直接交 Antigravity `Gemini 4 Hydrogen (high)` -> 极端死锁或 Metal 底层终极交 `Claude Opus 5.5`。
   - **提交权归指挥官**: 全部验收通过后由指挥官或人工执行 `git commit`。

## 四、多对话并行施工规范 (2 个及以上并发必守)

1. **基线冻结**: 并发前由主指挥将公共类型与接口 Schema 提交至主分支，所有并发任务视契约文件为只读。
2. **物理隔离 (`git worktree`)**: 为每个任务建独立工作树与分支 (`git worktree add ../wt-T<N>-<slug> -b feat/T<N>-<slug>`)，发车前确保依赖与虚拟环境就绪。
3. **三 CLI 天然错峰并发**: 并行时通过 `--cli` 或 `--profile` 将不同任务分流至 CodeBuddy、Qoder、CodeArts 三个独立配额池，且独占可写路径零交集; 合并时逐分支终审，合并后跑全量集成测试并清理 worktree。
