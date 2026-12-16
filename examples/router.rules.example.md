# 项目级路由红线补丁（`.specs/router.rules.md` 示例）

> 将本文件复制到目标仓库的 `.specs/router.rules.md` 后，指挥官在首次会话自省时会自动读取并合并以下项目级约束。

## 1. 受保护目录与只读契约

- `prisma/schema.prisma`、`src/contracts/**`、`package-lock.json` 默认视作**只读契约文件**，外部 CLI Worker 严禁修改；如发现契约缺字段或类型冲突，必须触发契约缺陷熔断并上报指挥官。
- `.github/workflows/**` 与 `infra/**` 严禁派给外部 CLI 修改。

## 2. 项目专属泳道映射

- 文档与示例同步任务统一派给 `.specs/router.config.json` 中定义的 `docs-sync` 泳道。
- 涉及核心支付或鉴权逻辑的改动，单次任务必须限制在单一模块内，优先使用 `--lane main --profile quality`，且终审必须由 `Claude Opus 5.5` 亲自复核 `git diff`。

## 3. 强制验收命令与分支纪律

- 所有外部 Worker 严禁在 `main` / `master` 分支直接开工，必须使用 `git worktree add ../wt-T<N>-<slug> -b feat/T<N>-<slug>`。
- 任何代码改动交付前必须在 SPEC 中写明并执行对应局部单测命令，并在 `.specs/router.config.json` 的 `hooks.postVerify` 中挂载回归测试以防谎报通过。
