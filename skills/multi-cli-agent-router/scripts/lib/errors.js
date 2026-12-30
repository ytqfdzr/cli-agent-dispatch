"use strict";

const { isPlainObject } = require("./utils.js");

const CONTEXT_4XX_PATTERN = "(?:http|status|code|error)[\\s:=/]*4(?:01|03|29)\\b";
const RATE_LIMIT_PATTERN = "(?<!\\/\\/[ \\t]*)rate[_ -]?limit(?:ed)?\\b";
const INSUFFICIENT_PATTERN = "insufficient[ _-]?(?:balance|credit|credits|quota)";

const DEFAULT_QUOTA_RE = new RegExp(
  "(" +
    [
      CONTEXT_4XX_PATTERN,
      RATE_LIMIT_PATTERN,
      "quota",
      INSUFFICIENT_PATTERN,
      "exceeded",
      "unauthorized",
      "forbidden",
      "not available in your plan",
      "unsupported model",
      "model not found",
      "subscription",
      "service unavailable",
      "\\b50[23]\\b",
      "ECONNRESET",
      "ETIMEDOUT",
      "auth_unavailable",
      "运行时与共享服务断开连接",
      "doubao login",
      "无法连接身份验证服务",
      "不支持此模型",
      "model_not_supported",
      "model_deprecated",
      "provider\\.no-route",
      "Model unavailable",
      "Variant unavailable",
      "unrecognized_model",
      "There's an issue with the selected model",
      "No API key",
      '"stopReason":"error"',
      "invalid_request_error",
      '"type":"turn\\.failed"',
      "Your API key has expired",
      "cmdc login",
      "cmd login",
      "unknown model",
      '"subtype":"error"',
      '"stopReason":"run_error"',
      '"type":"run_error"',
      "Unknown effort",
      "has no adjustable reasoning effort",
      "qodercli login",
      "pricingUrl",
      '"error_code":"112"',
    ].join("|") +
    ")",
  "i"
);

const PLATFORM_COOLDOWN_RE = new RegExp(
  "(" +
    [
      "unauthorized",
      "forbidden",
      CONTEXT_4XX_PATTERN,
      INSUFFICIENT_PATTERN,
      "subscription",
      "not available in your plan",
      "ENOENT",
      "认证失败",
      "文件夹未被信任",
      "CODEARTS_CLI_AK",
      "CODEARTS_CLI_SK",
      "Not logged in",
      "doubao login",
      "无法连接身份验证服务",
      "No API key",
      "not_ready",
      "invalid_api_key",
      "authentication_error",
      "Authentication failed",
      "Your API key has expired",
      "cmdc login",
      "cmd login",
      "qodercli login",
      "pricingUrl",
      '"error_code":"112"',
    ].join("|") +
    ")",
  "i"
);

const PSEUDO_SUCCESS_RE = new RegExp(
  "(" +
    [
      "认证失败",
      "文件夹未被信任",
      "CODEARTS_CLI_AK",
      "CODEARTS_CLI_SK",
      "Not logged in",
      "authentication failed",
      "unauthorized",
      RATE_LIMIT_PATTERN,
      "quota exceeded",
      INSUFFICIENT_PATTERN,
      "not available in your plan",
      "unsupported model",
      "model not found",
      "auth_unavailable",
      "运行时与共享服务断开连接",
      "doubao login",
      "无法连接身份验证服务",
      "不支持此模型",
      "model_not_supported",
      "model_deprecated",
      "provider\\.no-route",
      "Model unavailable",
      "Variant unavailable",
      "unrecognized_model",
      "There's an issue with the selected model",
      "No API key",
      '"stopReason":"error"',
      "invalid_request_error",
      '"type":"turn\\.failed"',
      "Your API key has expired",
      "cmdc login",
      "cmd login",
      "unknown model",
      '"subtype":"error"',
      '"stopReason":"run_error"',
      '"type":"run_error"',
      "Unknown effort",
      "has no adjustable reasoning effort",
      "qodercli login",
      "pricingUrl",
      '"error_code":"112"',
    ].join("|") +
    ")",
  "i"
);

const UNKNOWN_OPTION_RE =
  /(unknown option|unrecognized option|unknown flag|invalid option|unknown argument|not recognized)/i;

function collectJsonItems(stdoutText) {
  const trimmed = String(stdoutText || "").trim();
  if (!trimmed) return [];
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {}
  }
  const items = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) items.push(...parsed);
      else items.push(parsed);
    } catch {}
  }
  return items;
}

function itemHasErrorMarker(item) {
  if (!isPlainObject(item)) return false;
  if (item.error_code !== undefined && item.error_code !== null && item.error_code !== "") {
    return true;
  }
  if (Boolean(item.pricingUrl)) return true;
  if (item.type === "result") {
    if (item.is_error === true) return true;
    if (item.subtype === "error" || item.subtype === "error_during_execution") return true;
    if (Boolean(item.error)) return true;
    if (Boolean(item.api_error_status)) return true;
  }
  if (item.type === "turn.failed" || item.type === "error" || item.type === "run_error") {
    return true;
  }
  if (item.stopReason === "error" || item.stopReason === "run_error") return true;
  if (
    isPlainObject(item.message) &&
    (item.message.stopReason === "error" || item.message.stopReason === "run_error")
  ) {
    return true;
  }
  if (isPlainObject(item.event)) {
    const ev = item.event;
    if (ev.type === "run_error") return true;
    if (ev.stopReason === "error" || ev.stopReason === "run_error") return true;
    if (
      ev.type === "run_end" &&
      isPlainObject(ev.result) &&
      (ev.result.stopReason === "error" || ev.result.stopReason === "run_error")
    ) {
      return true;
    }
  }
  if (item.type === "agent_end" && Array.isArray(item.messages) && item.messages.length > 0) {
    const last = item.messages[item.messages.length - 1];
    if (
      isPlainObject(last) &&
      (last.stopReason === "error" || last.stopReason === "run_error")
    ) {
      return true;
    }
  }
  return false;
}

function isStructuredJsonError(stdoutText) {
  const items = collectJsonItems(stdoutText);
  if (items.length === 0) return false;
  return items.some((item) => itemHasErrorMarker(item));
}

function resultOutcome(item) {
  if (!isPlainObject(item) || item.type !== "result") return null;
  if (
    item.subtype === "error" ||
    item.subtype === "error_during_execution" ||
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
}

function isStructuredJsonSuccess(stdoutText) {
  const items = collectJsonItems(stdoutText);
  if (items.length === 0) return false;
  let hasStopFinish = false;
  let hasPiAgentSuccess = false;
  let hasCodexTurnCompleted = false;
  let hasResultSuccess = false;
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    if (item.type === "result") {
      const outcome = resultOutcome(item);
      if (outcome === false) return false;
      if (outcome === true) {
        hasResultSuccess = true;
        continue;
      }
    }
    if (itemHasErrorMarker(item)) return false;
    if (item.type === "turn.completed") hasCodexTurnCompleted = true;
    if (item.type === "agent_end" && Array.isArray(item.messages) && item.messages.length > 0) {
      const last = item.messages[item.messages.length - 1];
      if (isPlainObject(last)) {
        if (last.stopReason === "error" || last.stopReason === "run_error") return false;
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
  return hasStopFinish || hasPiAgentSuccess || hasCodexTurnCompleted || hasResultSuccess;
}

function truncateTail(text, maxChars) {
  const str = String(text == null ? "" : text);
  if (str.length <= maxChars) return str;
  return str.slice(str.length - maxChars);
}

function extractErrorDiagnosticText(stdout, stderr) {
  const rawStderr = String(stderr == null ? "" : stderr);
  const stderrPart = truncateTail(rawStderr, 8192);
  const rawStdout = String(stdout == null ? "" : stdout);
  let stdoutPart = "";
  const items = collectJsonItems(rawStdout);
  if (items.length > 0) {
    const trimmed = rawStdout.trim();
    let wholeParsed = null;
    if (trimmed[0] === "{" || trimmed[0] === "[") {
      try {
        wholeParsed = JSON.parse(trimmed);
      } catch {}
    }
    if (wholeParsed !== null) {
      const list = Array.isArray(wholeParsed) ? wholeParsed : [wholeParsed];
      const errorItems = list.filter((item) => itemHasErrorMarker(item));
      stdoutPart = errorItems.map((item) => JSON.stringify(item)).join("\n");
    } else {
      const kept = [];
      for (const rawLine of rawStdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let parsed = null;
        let isJson = false;
        try {
          parsed = JSON.parse(line);
          isJson = true;
        } catch {}
        if (!isJson) {
          kept.push(rawLine);
          continue;
        }
        const list = Array.isArray(parsed) ? parsed : [parsed];
        if (list.some((item) => itemHasErrorMarker(item))) kept.push(rawLine);
      }
      stdoutPart = kept.join("\n");
    }
  } else if (rawStdout.length <= 4096) {
    stdoutPart = rawStdout;
  } else {
    stdoutPart = rawStdout.slice(rawStdout.length - 2048);
  }
  return [stdoutPart, stderrPart].filter(Boolean).join("\n");
}

function isPseudoSuccessError(res, adapter, noFilesModified) {
  if (!res || res.status !== 0 || res.error) return false;
  if (isStructuredJsonError(res.stdout)) return true;
  if (isStructuredJsonSuccess(res.stdout)) return false;
  if (noFilesModified === false) return false;
  if (adapter && adapter.quotaErrorRegex) {
    try {
      let re = adapter.quotaErrorRegex;
      if (re instanceof RegExp) {
        if (!re.flags.includes("i")) re = new RegExp(re.source, re.flags + "i");
      } else {
        re = new RegExp(String(re), "i");
      }
      const output = extractErrorDiagnosticText(res.stdout, res.stderr);
      if (re.test(output)) return true;
    } catch {}
  }
  return false;
}

module.exports = {
  DEFAULT_QUOTA_RE,
  PLATFORM_COOLDOWN_RE,
  PSEUDO_SUCCESS_RE,
  UNKNOWN_OPTION_RE,
  isStructuredJsonSuccess,
  isStructuredJsonError,
  extractErrorDiagnosticText,
  isPseudoSuccessError,
};
