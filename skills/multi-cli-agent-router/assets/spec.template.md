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
- 交付要求: 必须运行上述命令并原样贴出完整终端输出与退出码，在完成报告中明确注明**实际使用的 CLI 与模型型号**（如 `codebuddy:deepseek-v4.1-flash`、`qoder:MiniMax-M4`、`codearts:GLM-5.3-Flash`），禁止口头宣称通过；回复保持精简。

## 4. 操作节拍与强制熔断规则 (严禁违反)

- **操作节拍**: 第 1 轮并发读取全部目标与参考文件；同文件多处修改合并写入 (200 行以内文件优先整文件覆写防 Diff 失配)；完成完整逻辑块后再统一编译跑测。
- **累计失败熔断**: 本次任务中无论报错是否相同，累计编译或测试失败达到 3 次时必须立即停手，严禁追修级联报错或篡改/删除测试断言。
- **契约缺陷熔断**: 发现只读参考文件或公共契约存在字段缺失、类型冲突或设计缺陷时，严禁私自修改只读文件或自行绕过，立即停手。
- **步数软着陆 (防硬截断)**: 若距离 `maxTurns` 仅剩约 5 轮仍未通过验收，禁止继续尝试修复，立刻将使用模型型号、已完成改动、未解决报错堆栈、已尝试方案与下一步建议写入 `.specs/T<N>-handoff.md` 后主动结束。
