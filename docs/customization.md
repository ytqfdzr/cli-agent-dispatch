# 配置定制与扩展指南

`multi-cli-agent-router` 采用**零代码声明式配置**，支持通过三级 JSON 深度合并覆盖适配器、泳道、冷却时间与策略，无需修改 `skills/multi-cli-agent-router/scripts/dispatch.js`。

## 1. 三级配置加载与深度合并规则

`dispatch.js` 按以下优先级从低到高依次读取并执行 `deepMerge`（后加载层覆盖先加载层）：

1. **内置基准层**：`skills/multi-cli-agent-router/assets/config.default.json`
2. **个人全局层**：`~/.agent-router.json`（适合屏蔽未安装的 CLI、设定个人默认 `defaultProfile`、接入自定义 CLI 适配器）
3. **单项目覆盖层**：`<workDir>/.specs/router.config.json`（适合挂载项目专属 `hooks` 与自定义泳道）
4. **命令行显式层**（可选）：`--config <path>`，优先级最高

### 合并行为说明

- **普通对象（Plain Object）**：按 key 递归深度合并，未声明的兄弟字段自动保留。
- **数组与基本类型**：整体替换（例如覆盖 `lanes.main.candidates` 时会用新数组替换默认候选链）。
- **`null` 删键规则**：在高层配置中将任意字段显式设为 `null`，`deepMerge` 会直接从最终配置中删除该键。例如在 `.specs/router.config.json` 中删除某个不需要的泳道或禁用某个内置策略：

```json
{
  "lanes": {
    "multimodal": null
  }
}
```

## 2. 声明式 CLI 适配器与占位符语法

在 `adapters.<name>` 中声明任意新 CLI（如 `opencode`、本地脚本或自研代理），完整示例见 `examples/user-config.example.json`：

```json
{
  "adapters": {
    "opencode": {
      "bin": "opencode",
      "baseArgs": ["run", "--model", "{model}", "--format", "json"],
      "effortFlag": "",
      "contextFlag": "",
      "attachFlag": "-f",
      "positionalPrompt": true,
      "quotaErrorRegex": "(quota|rate[_ -]?limit|429)"
    }
  }
}
```

### 字段与占位符说明

| 字段 / 占位符 | 说明 |
| :--- | :--- |
| `bin` | 可执行命令名或绝对路径；缺省时回退为适配器 key 名 |
| `baseArgs` | 固定参数数组，支持 `{prompt}`、`{model}`、`{workDir}`、`{maxTurns}` 四种占位符插值 |
| `effortFlag` | 思考深度参数名（如 `--reasoning-effort`、`--variant`）；留空则不追加 |
| `contextFlag` | 上下文窗口参数名；留空则不追加 |
| `attachFlag` | 多模态附件参数名（如 `--attachment`、`-f`）；传入 `--attach` 时仅保留非空适配器 |
| `positionalPrompt` | 设为 `true` 时，将完整提示词作为最后一个位置参数追加到命令末尾（适用于 `codearts run` 等子命令风格） |
| `quotaErrorRegex` | 平台专属额度/限流错误正则（不区分大小写），与内置通用正则共同触发 15 分钟冷却与自动回退 |

## 3. 常用个人定制速查

- **屏蔽本机未安装的 CLI**：在 `~/.agent-router.json` 设置 `"disabledClis": ["qoder"]`。
- **屏蔽特定模型**：设置 `"disabledModels": ["codearts:DeepSeek-V4.1-Flash-1017"]`（支持 `cli:model` 或仅 `model`）。
- **追加项目级指挥官规范**：将 `examples/router.rules.example.md` 复制为项目内 `.specs/router.rules.md`。
- **实时核验合并结果**：运行 `npm run doctor` 检查可执行文件状态，运行 `npm run lanes` 查看合并后生效的配置层、策略与 7 泳道候选链。
