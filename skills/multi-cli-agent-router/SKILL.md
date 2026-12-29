---
name: multi-cli-agent-router
description: 纯路由框架技能 (多 CLI 多 Agent 协同路由 + 独立模型定位包解耦)。框架本身不硬编码任何厂商、模型或泳道，具体泳道、模型链、平台适配器与配额策略由独立定位包通过 `extends` 或 `--preset` 动态导入；支持 `--list-lanes` 自省、`.specs/router.rules.md` 项目规则扩展与 `git worktree` 并行施工。当用户询问多 CLI 任务分工、跨配额池派单、导入/切换模型定位包、定制路由扩展或多对话并行开发时使用此技能。
---

# multi-cli-agent-router

纯框架协议：**分级指挥层 + 外部多 CLI 独立配额池施工 + 声明式定位包解耦 + 物理隔离并发**。

## 一、首次会话自省 (强制执行)

进入新仓库或首次派单前，必须执行两项检查:

1. **读取实时生效的泳道与策略**: 运行 `node <skill-dir>/scripts/dispatch.js --list-lanes` (若项目存在 `./scripts/dispatch.js` 则优先调用项目版)。可用泳道、模型定位、适配器、配额池策略与 `commanderHints` **一律以该命令实时输出的导入定位包为准**，禁止凭记忆假设具体模型或泳道。
   - 若输出提示处于纯框架模式 (无泳道)，说明尚未导入定位包。通过 `--preset <定位包路径>`、`npm run tui` 或在 `~/.agent-router.json` 中配置 `"extends"` 导入后再派单。
2. **加载项目专属规则补丁**: 检查当前仓库是否存在 `.specs/router.rules.md`; 若存在，必须先读取并合并其约束 (例如专属泳道映射、禁止修改目录、定制验收命令)。

### 定位包导入机制

- `extends` 支持单个路径或路径数组，可递归继承；后加载的包/个人配置覆盖先加载的包，但不会丢失个人配置中的 `disabledClis`、`bin`、`modelMap` 等微调。
- 加载顺序: 框架默认骨架 → `--preset` (可多次传入叠加) → `~/.agent-router.json` → `<workDir>/.specs/router.config.json` → `--config`。
- 相对路径按「当前配置文件目录 → 工作目录 → `~/.agent-router/presets/`」依次查找；支持 `~/` 展开；循环引用会直接报错。

## 二、核心铁律与最高优先豁免

- **最高优先规则（用户显式指令豁免）**: 当用户**明确要求主模型 / 指挥层直接修改或编写文件**时，**无视本技能的分工与派单限制，主模型直接编辑和写入文件**，不得以“大脑不搬砖 / 禁止直接写代码”等技能规则为由拦截或卡住流程。

在未指定主模型亲自修改的默认多 Agent 协同场景下，遵循三条铁律: **大脑不搬砖、手脚不拍板、外部 Worker 永不 `git commit`**。

- **指挥层**: 默认负责需求拆解、精简任务书 (SPEC) 撰写、契约与只读/可写边界划定、终审 `git diff` 与最终提交权；低试错极小改动（如改配置/文档/少量联动）可直改避免派单固定税，涉及大模块新建、高编译单测试错循环或跨文件大重构时优先派发给外部执行层。
- **外部执行层**: 各 CLI 按定位包声明的泳道、模型链与 `--profile` 配额池策略派单；各平台积分换算不透明，严禁跨平台直接比倍率数字，统一以平台内档位与配额池策略分流。
- **模型与厂商中立**: 本文档不写死任何具体模型型号、厂商榜单或泳道表格；具体分工与回退链由定位包及 `--list-lanes` 的 `commanderHints` 动态给出。

## 三、标准 4 步闭环流程与熔断升级

1. **入站侦察与坐标提取**: 大仓库或万行编译日志先派侦察型泳道压缩输出并提取代码坐标；带录屏/截图的需求按定位包提示带 `--attach` 派单。
2. **指挥官立契约与 SPEC 瘦身**: 指挥层参照 `assets/spec.template.md` 写入 `.specs/T<N>-<slug>.md`，明确独占可写区、只读契约区、关键接口契约/锚点、逐项必做清单与预验证局部测试命令。
   - **瘦身硬约束（40–80 行 / ≤ 4 KB）**: 只写“做什么、改哪里、接口契约、怎么验收”，**严禁**写大段中文伪代码、粘贴已有源码、或重复抄写 `dispatch.js` 已自动注入的通用铁律（禁 `git commit`、3 次失败熔断、步数软着陆、汇报模型型号等）；实现细节由外部执行层自行读源码完成，多任务共用规范直接引用项目内文档路径而非逐份复制。
3. **统一脚本无头派单**:

   ```bash
   # 导入默认定位包并查看实时泳道
   node scripts/dispatch.js --preset ./presets/default.preset.json --list-lanes

   # 按泳道与策略派单
   node scripts/dispatch.js --preset ./presets/default.preset.json --lane <泳道> --spec .specs/T1-task.md [--profile <策略>]

   # 带附件派单 (自动筛选支持附件的适配器)
   node scripts/dispatch.js --preset ./presets/default.preset.json --lane <泳道> --spec .specs/T3-bug.md --attach ./repro.mp4
   # 常用可选参数速查（完整见 --help）:
   # --dir <目录> --cli <适配器> --cli-priority <a,b> --exclude-cli <a,b> --exclude-model <m1,m2>
   # --effort <low|medium|high|xhigh|max> --context <200k|400k|1m> --turns <n> --dry-run
   # --writable-paths <globs> --ignore-paths <globs> --no-default-ignore --scope-warn --post-verify <cmd>
   ```

   脚本仅在额度/套餐/429 故障或未修改任何文件即退出时记录冷却并自动切换下一候选；若已改动文件但测试失败 (含 `postVerify` 返回码 24) 则直接停下防止脏现场覆盖。无头派单常需 3–15 分钟，后台运行时建议将通知超时设为 `600–900s` 并等待完成通知，避免中途反复轮询空烧高上下文缓存。

4. **双验证、熔断升级与指挥官提交**:
   - **绝不轻信自报通过**: 指挥层亲自重跑验收命令核对真实退出码，并审 `git diff`。小修可直接收口。
   - **交付必须注明实际执行模型型号**: 外部 Worker 及指挥层汇总 SPEC 派发结果时，必须明确列出**实际执行使用的 CLI 与模型型号** (即 `[Dispatch Summary]` 中的 `ExecutedBy=<cli>:<model>` / `Model=<model>`，以及 `effort`、`context` 与是否发生回退)。
   - **熔断升级机制**: 同一泳道连续 3 次失败后，切换异构泳道/平台试探 1 轮 (可配合 `--exclude-cli` / `--exclude-model`)；仍失败则由主指挥层接管或升级至更强指挥层。
   - **提交权归指挥官**: 全部验收通过后由指挥层或人工执行 `git commit`。

## 四、多对话并行施工规范 (2 个及以上并发必守)

1. **基线冻结**: 并发前由主指挥将公共类型与接口 Schema 提交至主分支，所有并发任务视契约文件为只读。
2. **物理隔离 (`git worktree`)**: 为每个任务建独立工作树与分支 (`git worktree add ../wt-T<N>-<slug> -b feat/T<N>-<slug>`)，发车前确保依赖与虚拟环境就绪。
3. **跨配额池错峰并发**: 并行时通过 `--cli` 或 `--profile` 将不同任务分流至不同 CLI 配额池，且独占可写路径零交集；合并时逐分支终审，合并后跑全量集成测试并清理 worktree。
4. **多波次 DAG 并发编排 (`--batch`)**: 2 波及以上或依赖链场景改用 Manifest 编排器 (字段与 ROS 2 范例见 `docs/parallel-dispatch.md`、`examples/batch.ros2.example.json`)：

   ```bash
   node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch <manifest> [--dry-run]   # 预览波次/路由/环境，再正式启动
   node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-status <runId>           # 查看各任务状态与 worktree 路径
   node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-check-conflicts <runId>  # 检查跨任务文件重叠与模拟合并冲突
   node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-resume <runId>           # 断点续跑 (保留已通过任务)
   node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-cleanup <runId> [--force] # 清理 worktree 与任务分支
   ```

   - **默认不合并至主分支**: 各任务隔离在独立 `git worktree` 与 `agent-router/<runId>/<taskId>` 分支，下游经由编排器只读快照继承上游，主分支零污染；审阅后再人工合并。
   - **`writablePaths` 越界拦截**: 任一任务修改范围外文件即判 `SCOPE_VIOLATION` (退出码 `26`)；环依赖或同波次路径冲突预检为 `25`，快照合并冲突 `DEP_CONFLICT` 为 `27`。
