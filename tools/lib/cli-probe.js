"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  resolveAdapterModel,
  buildAdapterCommand,
  resolveSpawnSpec,
} = require("../../skills/multi-cli-agent-router/scripts/dispatch.js");
const trustManager = require("./trust-manager.js");

const PROBE_PROMPT = "Reply with OK only. Do not modify files or invoke tools.";
const DEFAULT_PROBE_TIMEOUT_MS = 45000;
const PRESENCE_TIMEOUT_MS = 5000;

const UNKNOWN_OPTION_RE =
  /(unknown option|unrecognized option|unknown flag|invalid option|unknown argument|not recognized)/i;
const DEFAULT_QUOTA_RE =
  /(429|rate[_ -]?limit|quota|insufficient|balance|credit|exceeded|unauthorized|401|403|forbidden|not available in your plan|unsupported model|model not found|subscription|package|service unavailable|502|503|ECONNRESET|ETIMEDOUT|认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|Not logged in|auth_unavailable|doubao login|无法连接身份验证服务|不支持此模型|model_not_supported|model_deprecated|provider\.no-route|Model unavailable|Variant unavailable|unrecognized_model|There's an issue with the selected model|No API key|"stopReason":"error"|invalid_request_error|"type":"turn\.failed"|authentication required|invalid model selection|"status":"ERROR"|Your API key has expired|cmdc login|cmd login|unknown model|"subtype":"error"|"stopReason":"run_error"|"type":"run_error"|Unknown effort|has no adjustable reasoning effort|qodercli login|pricingUrl|"error_code":"112")/i;
const PSEUDO_SUCCESS_RE =
  /(认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|Not logged in|authentication failed|unauthorized|rate[_ -]?limit|quota exceeded|insufficient (?:balance|credit|quota)|not available in your plan|unsupported model|model not found|auth_unavailable|doubao login|无法连接身份验证服务|不支持此模型|model_not_supported|model_deprecated|provider\.no-route|Model unavailable|Variant unavailable|unrecognized_model|There's an issue with the selected model|No API key|"stopReason":"error"|invalid_request_error|"type":"turn\.failed"|authentication required|invalid model selection|"status":"ERROR"|Your API key has expired|cmdc login|cmd login|unknown model|"subtype":"error"|"stopReason":"run_error"|"type":"run_error"|Unknown effort|has no adjustable reasoning effort|qodercli login|pricingUrl|"error_code":"112")/i;

function isStructuredJsonSuccess(stdoutText) {
  const trimmed = String(stdoutText || "").trim();
  if (!trimmed) return false;
  const resultOutcome = (item) => {
    if (!isPlainObject(item) || item.type !== "result") return null;
    if (
      item.subtype === "error" ||
      item.is_error === true ||
      Boolean(item.error) ||
      Boolean(item.api_error_status)
    ) {
      return false;
    }
    if (
      item.subtype === "success" &&
      item.is_error !== true &&
      !item.error &&
      !item.api_error_status
    ) {
      return true;
    }
    return null;
  };

  if (trimmed[0] === "[" || trimmed[0] === "{") {
    try {
      const parsed = JSON.parse(trimmed);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      let hasResultSuccess = false;
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (!isPlainObject(item)) continue;
        const outcome = resultOutcome(item);
        if (outcome === false) return false;
        if (outcome === true) {
          hasResultSuccess = true;
          continue;
        }
        if (
          typeof item.status === "string" &&
          Object.prototype.hasOwnProperty.call(item, "conversation_id")
        ) {
          return item.status === "SUCCESS" && !item.error;
        }
      }
      return hasResultSuccess;
    } catch {}
  }
  // NDJSON event stream fallback (e.g. CodeArts / OpenCode / Pi / CommandCode mixed output)
  let hasStopFinish = false;
  let hasPiAgentSuccess = false;
  let hasCodexTurnCompleted = false;
  let hasAgyStreamSuccess = false;
  let hasResultSuccess = false;
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(item)) continue;
    const outcome = resultOutcome(item);
    if (outcome === false) return false;
    if (outcome === true) {
      hasResultSuccess = true;
      continue;
    }
    if (
      item.type === "event" &&
      isPlainObject(item.event) &&
      (item.event.type === "run_error" ||
        (item.event.type === "run_end" &&
          isPlainObject(item.event.result) &&
          item.event.result.stopReason === "run_error"))
    ) {
      return false;
    }
    if (item.type === "error") return false;
    if (item.type === "turn.failed") return false;
    if (item.type === "turn.completed") hasCodexTurnCompleted = true;
    if (item.event === "result" && isPlainObject(item.result)) {
      if (item.result.status === "SUCCESS" && !item.result.error) {
        hasAgyStreamSuccess = true;
      } else {
        return false;
      }
    }
    if (
      item.type === "message_end" &&
      isPlainObject(item.message) &&
      item.message.stopReason === "error"
    ) {
      return false;
    }
    if (item.type === "agent_end" && Array.isArray(item.messages) && item.messages.length > 0) {
      const last = item.messages[item.messages.length - 1];
      if (isPlainObject(last)) {
        if (last.stopReason === "error") return false;
        if (
          last.stopReason === "stop" ||
          last.stopReason === "end_turn" ||
          last.stopReason === "length"
        ) {
          hasPiAgentSuccess = true;
        }
      }
    }
    if (item.type === "step_finish" && isPlainObject(item.part) && item.part.reason === "stop") {
      hasStopFinish = true;
    }
  }
  return (
    hasStopFinish ||
    hasPiAgentSuccess ||
    hasCodexTurnCompleted ||
    hasAgyStreamSuccess ||
    hasResultSuccess
  );
}

const ADAPTER_PRESETS = {
  opencode: {
    key: "opencode",
    label: "OpenCode",
    bin: "opencode",
    baseArgs: ["run", "--model", "{model}", "--auto", "--format", "json"],
    effortFlag: "",
    contextFlag: "",
    attachFlag: "-f",
    positionalPrompt: true,
    quotaErrorRegex:
      "(provider\\.no-route|Model unavailable|Variant unavailable|\"type\":\"error\"|unauthorized|rate[_ -]?limit|insufficient|429)",
    sampleModel: "opencode/deepseek-v4.1-flash-free",
  },
  codebuddy: {
    key: "codebuddy",
    label: "CodeBuddy",
    bin: "codebuddy",
    baseArgs: [
      "-p",
      "{prompt}",
      "--model",
      "{model}",
      "-y",
      "--max-turns",
      "{maxTurns}",
      "--disallowedTools",
      "Bash(git commit:*),Bash(git push:*)",
      "--output-format",
      "json",
    ],
    effortFlag: "--effort",
    contextFlag: "--context-window",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex: "",
    sampleModel: "deepseek-v4.1-flash",
  },
  qoder: {
    key: "qoder",
    label: "Qoder",
    bin: "qoder",
    baseArgs: [
      "-p",
      "{prompt}",
      "-m",
      "{model}",
      "-w",
      "{workDir}",
      "--yolo",
      "--max-turns",
      "{maxTurns}",
      "--disallowed-tools",
      "Bash(git commit:*),Bash(git push:*)",
      "-o",
      "json",
    ],
    effortFlag: "--reasoning-effort",
    contextFlag: "",
    attachFlag: "--attachment",
    positionalPrompt: false,
    quotaErrorRegex:
      "(Not logged in|qodercli login|pricingUrl|\"error_code\":\"112\"|\"is_error\":true|\"subtype\":\"error_during_execution\"|quota|rate[_ -]?limit|insufficient|unauthorized|401|403|429)",
    sampleModel: "DeepSeek-Flash",
  },
  qodercn: {
    key: "qodercn",
    label: "Qoder (CN)",
    bin: "qodercn",
    baseArgs: [
      "-p",
      "{prompt}",
      "-m",
      "{model}",
      "-w",
      "{workDir}",
      "--yolo",
      "--max-turns",
      "{maxTurns}",
      "--disallowed-tools",
      "Bash(git commit:*),Bash(git push:*)",
      "-o",
      "json",
    ],
    effortFlag: "--reasoning-effort",
    contextFlag: "",
    attachFlag: "--attachment",
    positionalPrompt: false,
    quotaErrorRegex:
      "(Not logged in|qodercli login|pricingUrl|\"error_code\":\"112\"|\"is_error\":true|\"subtype\":\"error_during_execution\"|quota|rate[_ -]?limit|insufficient|unauthorized|401|403|429)",
    sampleModel: "DeepSeek-Flash",
    models: {
      "qwen3.8-flash": "Qwen3.8-Flash",
      "deepseek-flash-1214": "DeepSeek-Flash",
      "minimax-m4": "MiniMax-M4",
      "step-5": "Step-5",
      "qwen4-max": "Qwen4-Max",
      "mimo-v2.6-pro": "MiMo-V2.6-Pro",
    },
  },
  codearts: {
    key: "codearts",
    label: "Huawei CodeArts",
    bin: "codearts",
    baseArgs: ["run", "--model", "{model}", "--auto", "--format", "json"],
    effortFlag: "--variant",
    contextFlag: "",
    attachFlag: "-f",
    positionalPrompt: true,
    quotaErrorRegex: "(认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|ProviderModelNotFoundError|Model not found|\"type\":\"error\")",
    sampleModel: "huaweicloud-maas/deepseek-v4.1-flash-1017",
  },
  doubao: {
    key: "doubao",
    label: "Doubao CLI",
    bin: "doubao",
    baseArgs: [
      "-C",
      "{workDir}",
      "-p",
      "{prompt}",
      "--model",
      "{model}",
      "--permission-mode",
      "always_allow",
      "--output-format",
      "json",
    ],
    effortFlag: "--effort",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex:
      "(auth_unavailable|doubao login|无法连接身份验证服务|不支持此模型|\"is_error\":true|\"subtype\":\"error_during_execution\")",
    sampleModel: "person-deepseek-v4-1-flash-261017",
  },
  claude: {
    key: "claude",
    label: "Claude Code",
    bin: "claude",
    baseArgs: [
      "-p",
      "--model",
      "{model}",
      "--permission-mode",
      "bypassPermissions",
      "--max-turns",
      "{maxTurns}",
      "--disallowedTools",
      "Bash(git commit:*),Bash(git push:*)",
      "--output-format",
      "json",
    ],
    effortFlag: "--effort",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: true,
    quotaErrorRegex:
      "(unrecognized_model|There's an issue with the selected model|\"is_error\":true|authentication_error|rate[_ -]?limit|overloaded_error|insufficient|429)",
    sampleModel: "sonnet",
  },
  codex: {
    key: "codex",
    label: "Codex CLI",
    bin: "codex",
    baseArgs: [
      "exec",
      "--model",
      "{model}",
      "-C",
      "{workDir}",
      "--sandbox",
      "workspace-write",
      "-c",
      "approval_policy=never",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
    ],
    effortFlag: "-c",
    effortTemplate: "model_reasoning_effort={effort}",
    contextFlag: "",
    attachFlag: "-i",
    positionalPrompt: true,
    quotaErrorRegex:
      "(usage limit|rate limit|insufficient_quota|Not logged in|invalid_request_error|\"type\":\"turn\\.failed\"|\"type\":\"error\"|429)",
    sampleModel: "gpt-6.3-astra",
  },
  gemini: {
    key: "gemini",
    label: "Gemini CLI",
    bin: "gemini",
    baseArgs: ["-p", "{prompt}", "--model", "{model}"],
    effortFlag: "",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex: "",
    sampleModel: "gemini-2.5-flash",
  },
  pi: {
    key: "pi",
    label: "Pi",
    bin: "pi",
    baseArgs: [
      "-p",
      "--mode",
      "json",
      "--model",
      "{model}",
      "--no-session",
      "--approve",
    ],
    effortFlag: "--thinking",
    contextFlag: "",
    attachFlag: "@",
    positionalPrompt: true,
    quotaErrorRegex:
      "(\"stopReason\":\"error\"|model_not_supported|model_deprecated|API error|No API key|not_ready|rate[_ -]?limit|quota|insufficient|unauthorized|401|403|429)",
    sampleModel: "github-copilot-auto/auto",
  },
  agy: {
    key: "agy",
    label: "Antigravity CLI",
    bin: "agy",
    baseArgs: [
      "-p",
      "{prompt}",
      "--model",
      "{model}",
      "--dangerously-skip-permissions",
      "--output-format",
      "json",
    ],
    effortFlag: "--effort",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex:
      "(authentication required|invalid model selection|\"status\":\"ERROR\"|quota|rate[_ -]?limit|insufficient|unauthorized|401|403|429)",
    sampleModel: "gemini-4-hydrogen",
    trust: {
      file: "~/.gemini/antigravity-cli/settings.json",
      format: "json-array",
      keyPath: ["trustedWorkspaces"],
      pathStyle: "native",
    },
  },
  commandcode: {
    key: "commandcode",
    label: "CommandCode CLI",
    bin: "commandcode",
    baseArgs: [
      "-p",
      "{prompt}",
      "--model",
      "{model}",
      "--yolo",
      "-t",
      "--max-turns",
      "{maxTurns}",
      "--output-format",
      "json",
      "--no-session",
      "--skip-onboarding",
      "--no-auto-update",
    ],
    effortFlag: "--effort",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex:
      "(Authentication failed|Your API key has expired|cmdc login|cmd login|unknown model|\"subtype\":\"error\"|\"stopReason\":\"run_error\"|\"type\":\"run_error\"|Unknown effort|has no adjustable reasoning effort|quota|rate[_ -]?limit|insufficient|unauthorized|401|403|429)",
    sampleModel: "reflection/beam-contributor:free",
    models: {
      "hy4flash-free": {
        id: "reflection/beam-contributor:free",
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      },
      "deepseek-flash-1214": {
        id: "deepseek/deepseek-v4.1-flash",
        supportedEfforts: ["off", "low", "high", "max"],
      },
      "minimax-m4": {
        id: "minimax/minimax-m4",
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      },
      "minimax-m3.1-flash": {
        id: "minimax/minimax-m3.1-flash",
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      },
      "glm-5.3-flash": {
        id: "z-ai/glm-5.3-flash",
        supportedEfforts: ["low", "high", "max"],
      },
      "mimo-v2.6-pro": {
        id: "xiaomi/mimo-v2.6-pro",
        supportedEfforts: ["off", "high"],
      },
      hy4flash: {
        id: "tencent/hy4-flash",
        supportedEfforts: ["off", "high"],
      },
      "qwen3.8-flash": "qwen/qwen3.8-flash",
      "step-5": "stepfun/step-5",
      "gpt-6.3-astra": "gpt-6.3-astra",
      "gpt-6.2-sol": "gpt-6.2-sol",
    },
    trust: {
      file: "~/.commandcode/trusted-projects.json",
      format: "json-project-record",
      keyPath: ["projects"],
      pathStyle: "native-lower-win32",
      version: 1,
      source: "flag",
    },
  },
  custom: {
    key: "custom",
    label: "自定义 CLI",
    bin: "custom-cli",
    baseArgs: ["-p", "{prompt}", "--model", "{model}"],
    effortFlag: "",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex: "",
    sampleModel: "default",
  },
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function checkCliPresence(bin, opts = {}) {
  if (!bin || typeof bin !== "string") {
    return {
      exists: false,
      resolvedPath: null,
      version: "",
      error: "未提供可执行命令名",
    };
  }
  const versionTimeoutMs = Number.isFinite(opts.timeoutMs)
    ? opts.timeoutMs
    : PRESENCE_TIMEOUT_MS;

  let resolvedPath = null;
  if (fs.existsSync(bin)) {
    try {
      if (fs.statSync(bin).isFile()) resolvedPath = path.resolve(bin);
    } catch {}
  }
  if (!resolvedPath) {
    const checker = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(checker, [bin], {
      encoding: "utf8",
      shell: false,
      timeout: PRESENCE_TIMEOUT_MS,
      windowsHide: true,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const lines = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const first =
        process.platform === "win32"
          ? lines.find((line) => /\.(exe|cmd|bat|com)$/i.test(line)) || lines[0]
          : lines[0];
      if (first) resolvedPath = first;
    }
  }
  if (!resolvedPath) {
    return {
      exists: false,
      resolvedPath: null,
      version: "",
      error: `未在 PATH 中找到可执行命令: ${bin}`,
    };
  }

  let version = "";
  const isBatchScript = /\.(cmd|bat)$/i.test(resolvedPath);
  const versionCmd = isBatchScript && /\s/.test(resolvedPath) ? `"${resolvedPath}"` : resolvedPath;
  const ver = spawnSync(versionCmd, ["--version"], {
    encoding: "utf8",
    shell: isBatchScript,
    timeout: versionTimeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!ver.error) {
    const text = `${ver.stdout || ""}\n${ver.stderr || ""}`.trim();
    if (text) {
      version =
        text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) || "";
    }
  }
  return { exists: true, resolvedPath, version, error: null };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function makeSnippet(text) {
  const raw = String(text || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!raw) return "";
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  let out = lines.slice(0, 3).join("\n");
  if (out.length > 300) out = out.slice(-300);
  return out;
}

function buildQuotaRegexes(adapter) {
  const list = [DEFAULT_QUOTA_RE];
  const custom = adapter && adapter.quotaErrorRegex;
  if (custom) {
    if (custom instanceof RegExp) {
      list.push(custom);
    } else {
      try {
        list.push(new RegExp(String(custom), "i"));
      } catch {}
    }
  }
  return list;
}

function formatCommand(cmd, args) {
  return [cmd, ...(args || [])]
    .map((part) => String(part))
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

async function probeAdapterHeadless(adapterName, adapter, probeModel, opts = {}) {
  const safeAdapter = isPlainObject(adapter) ? adapter : {};
  const startMs = Date.now();
  const bin = safeAdapter.bin || adapterName;
  const presence = checkCliPresence(bin, opts);
  if (!presence.exists) {
    return {
      status: "FAIL",
      stage: "presence",
      resolvedPath: null,
      version: "",
      commandPreview: "",
      resolvedModel: "",
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      stdoutSnippet: "",
      stderrSnippet: "",
      reason: presence.error || `未找到可执行命令: ${bin}`,
    };
  }

  const models = isPlainObject(safeAdapter.models) ? safeAdapter.models : {};
  const fallbackModel =
    Object.keys(models)[0] || safeAdapter.sampleModel || adapterName;
  const modelRef = probeModel || fallbackModel;
  const catalog = isPlainObject(opts.modelCatalog)
    ? opts.modelCatalog
    : isPlainObject(opts.models)
      ? opts.models
      : {};
  const resolved = resolveAdapterModel(modelRef, safeAdapter, catalog);
  const resolvedModel = resolved.resolvedModel || resolved.model || modelRef;
  const candidate = {
    cli: adapterName,
    logicalModel: modelRef,
    model: resolvedModel,
    resolvedModel,
    tier: resolved.tier,
    reasoningEffort: resolved.reasoningEffort,
    contextWindow: resolved.contextWindow,
    supportedEfforts: resolved.supportedEfforts,
  };
  const profile = isPlainObject(opts.profile)
    ? opts.profile
    : { downgradeEffort: false, capContext: "" };

  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-router-probe-"));
  const probeCfg = { adapters: { [adapterName]: safeAdapter } };
  let newlyTrustedIds = [];
  try {
    if (opts.autoTrust !== false) {
      try {
        const trustRes = trustManager.ensureAutoTrustForCli(
          adapterName,
          probeCfg,
          probeDir,
          { homeDir: opts.homeDir }
        );
        newlyTrustedIds = Array.isArray(trustRes.applied) ? trustRes.applied : [];
      } catch {
        newlyTrustedIds = [];
      }
    }
    const built = buildAdapterCommand(
      candidate,
      safeAdapter,
      { prompt: PROBE_PROMPT, workDir: probeDir, maxTurns: 1 },
      { attachments: [] },
      profile
    );
    const spawnSpec = resolveSpawnSpec(built.cmd, built.args);
    const commandPreview = formatCommand(spawnSpec.cmd, spawnSpec.args);
    const timeoutMs = Number.isFinite(opts.timeoutMs)
      ? opts.timeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;
    const quotaRegexes = buildQuotaRegexes(safeAdapter);

    return await new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let spawnError = null;
      let timer = null;
      let child = null;

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        if (child) {
          killProcessTree(child);
          try {
            child.kill();
          } catch {}
        }
        finish(null);
      };

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (opts.signal) {
          try {
            opts.signal.removeEventListener("abort", onAbort);
          } catch {}
        }
      };

      const finish = (code) => {
        if (settled) return;
        settled = true;
        cleanup();

        const exitCode = typeof code === "number" ? code : null;
        const combined = `${spawnError && spawnError.message ? spawnError.message : ""}\n${stdout}\n${stderr}`;
        let status;
        let reason;
        if (timedOut) {
          status = "FAIL";
          reason = `探活超时（${timeoutMs}ms），已强制终止挂起进程`;
        } else if (aborted) {
          status = "FAIL";
          reason = "探活已被中止";
        } else if (exitCode === 0 && !spawnError) {
          const customRegexes = quotaRegexes.slice(1);
          const jsonSuccess = isStructuredJsonSuccess(stdout);
          const hitPseudo =
            !jsonSuccess &&
            (PSEUDO_SUCCESS_RE.test(combined) ||
              customRegexes.some((re) => re.test(combined)));
          if (hitPseudo) {
            status = "WARN";
            reason =
              "CLI 返回退出码 0，但输出命中认证/信任/额度拦截特征（伪成功），请检查鉴权或环境配置";
          } else {
            status = "PASS";
            reason = "探活成功，CLI 正常返回";
          }
        } else if (
          UNKNOWN_OPTION_RE.test(combined) ||
          (spawnError && spawnError.code === "ENOENT")
        ) {
          status = "FAIL";
          reason =
            spawnError && spawnError.code === "ENOENT"
              ? `可执行文件不存在 (ENOENT): ${spawnSpec.cmd}`
              : "CLI 不支持当前参数（未知选项/参数）";
        } else if (quotaRegexes.some((re) => re.test(combined))) {
          status = "WARN";
          reason =
            "入口连通但命中额度/鉴权/模型限制错误，请更换探活模型或检查账号额度";
        } else if (spawnError) {
          status = "FAIL";
          reason = `启动失败: ${spawnError.message}`;
        } else {
          status = "FAIL";
          reason = `CLI 以非 0 退出码结束: ${exitCode}`;
        }

        resolve({
          status,
          stage: "probe",
          resolvedPath: presence.resolvedPath,
          version: presence.version,
          commandPreview,
          resolvedModel,
          exitCode,
          timedOut,
          durationMs: Date.now() - startMs,
          stdoutSnippet: makeSnippet(stdout),
          stderrSnippet: makeSnippet(stderr),
          reason,
        });
      };

      if (opts.signal) {
        if (opts.signal.aborted) {
          aborted = true;
          finish(null);
          return;
        }
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        child = spawn(spawnSpec.cmd, spawnSpec.args, {
          cwd: probeDir,
          stdio: ["ignore", "pipe", "pipe"],
          shell: spawnSpec.shell,
          windowsHide: true,
        });
      } catch (err) {
        spawnError = err;
        finish(null);
        return;
      }

      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(child);
        try {
          child.kill();
        } catch {}
        finish(null);
      }, timeoutMs);

      if (child.stdout) {
        child.stdout.on("data", (chunk) => {
          if (stdout.length < 1024 * 1024) stdout += chunk.toString();
        });
      }
      if (child.stderr) {
        child.stderr.on("data", (chunk) => {
          if (stderr.length < 1024 * 1024) stderr += chunk.toString();
        });
      }
      child.on("error", (err) => {
        spawnError = err;
        finish(null);
      });
      child.on("close", (code) => {
        finish(code);
      });
    });
  } finally {
    if (newlyTrustedIds.length > 0) {
      try {
        const entries = trustManager.buildTrustEntries(probeCfg, probeDir, opts.homeDir);
        trustManager.removeTrustBatch(entries, newlyTrustedIds, probeDir, {
          homeDir: opts.homeDir,
        });
      } catch {}
    }
    try {
      fs.rmSync(probeDir, { recursive: true, force: true });
    } catch {}
  }
}

module.exports = {
  ADAPTER_PRESETS,
  checkCliPresence,
  killProcessTree,
  probeAdapterHeadless,
};
