"use strict";

const { isPlainObject } = require("./utils.js");

const DEFAULT_QUOTA_RE =
  /(429|rate[_ -]?limit|quota|insufficient|balance|credit|exceeded|unauthorized|401|403|forbidden|not available in your plan|unsupported model|model not found|subscription|package|service unavailable|502|503|ECONNRESET|ETIMEDOUT|auth_unavailable|doubao login|无法连接身份验证服务|不支持此模型|model_not_supported|model_deprecated|provider\.no-route|Model unavailable|Variant unavailable|unrecognized_model|There's an issue with the selected model|No API key|"stopReason":"error"|invalid_request_error|"type":"turn\.failed"|Your API key has expired|cmdc login|cmd login|unknown model|"subtype":"error"|"stopReason":"run_error"|"type":"run_error"|Unknown effort|has no adjustable reasoning effort|qodercli login|pricingUrl|"error_code":"112")/i;

const PLATFORM_COOLDOWN_RE =
  /(unauthorized|401|403|forbidden|insufficient|balance|credit|subscription|package|not available in your plan|ENOENT|认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|Not logged in|auth_unavailable|doubao login|无法连接身份验证服务|No API key|not_ready|invalid_api_key|authentication_error|Authentication failed|Your API key has expired|cmdc login|cmd login|qodercli login|pricingUrl|"error_code":"112")/i;

const PSEUDO_SUCCESS_RE =
  /(认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|Not logged in|authentication failed|unauthorized|rate[_ -]?limit|quota exceeded|insufficient (?:balance|credit|quota)|not available in your plan|unsupported model|model not found|auth_unavailable|doubao login|无法连接身份验证服务|不支持此模型|model_not_supported|model_deprecated|provider\.no-route|Model unavailable|Variant unavailable|unrecognized_model|There's an issue with the selected model|No API key|"stopReason":"error"|invalid_request_error|"type":"turn\.failed"|Your API key has expired|cmdc login|cmd login|unknown model|"subtype":"error"|"stopReason":"run_error"|"type":"run_error"|Unknown effort|has no adjustable reasoning effort|qodercli login|pricingUrl|"error_code":"112")/i;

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

function isPseudoSuccessError(res, adapter, noFilesModified) {
  if (!res || res.status !== 0 || res.error) return false;
  if (isStructuredJsonError(res.stdout)) return true;
  if (noFilesModified === false) return false;
  if (adapter && adapter.quotaErrorRegex) {
    try {
      let re = adapter.quotaErrorRegex;
      if (re instanceof RegExp) {
        if (!re.flags.includes("i")) re = new RegExp(re.source, re.flags + "i");
      } else {
        re = new RegExp(String(re), "i");
      }
      const output = `${res.stdout || ""}\n${res.stderr || ""}`;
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
  isPseudoSuccessError,
};
