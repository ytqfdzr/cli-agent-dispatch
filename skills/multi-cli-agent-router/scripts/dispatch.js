#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SKILL_DIR = path.resolve(__dirname, "..");
const trustManager = require("./trust-manager.js");

const DEFAULT_QUOTA_RE =
  /(429|rate[_ -]?limit|quota|insufficient|balance|credit|exceeded|unauthorized|401|403|forbidden|not available in your plan|unsupported model|model not found|subscription|package|service unavailable|502|503|ECONNRESET|ETIMEDOUT|auth_unavailable|doubao login|无法连接身份验证服务|不支持此模型|model_not_supported|model_deprecated|provider\.no-route|Model unavailable|Variant unavailable|unrecognized_model|There's an issue with the selected model|No API key|"stopReason":"error"|invalid_request_error|"type":"turn\.failed"|authentication required|invalid model selection|"status":"ERROR"|Your API key has expired|cmdc login|cmd login|unknown model|"subtype":"error"|"stopReason":"run_error"|"type":"run_error"|Unknown effort|has no adjustable reasoning effort|qodercli login|pricingUrl|"error_code":"112")/i;

const PLATFORM_COOLDOWN_RE =
  /(unauthorized|401|403|forbidden|insufficient|balance|credit|subscription|package|not available in your plan|ENOENT|认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|Not logged in|auth_unavailable|doubao login|无法连接身份验证服务|No API key|not_ready|invalid_api_key|authentication_error|authentication required|Authentication failed|Your API key has expired|cmdc login|cmd login|qodercli login|pricingUrl|"error_code":"112")/i;

const TIER_RANK = { free: 0, low: 1, mid: 2, high: 3 };
const EFFORT_DOWNGRADE = { max: "xhigh", xhigh: "high", high: "medium", medium: "low", low: "low" };
const EFFORT_RANK = { off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };

function clampEffortToSupported(effort, supportedEfforts) {
  if (
    !Array.isArray(supportedEfforts) ||
    supportedEfforts.length === 0 ||
    !effort ||
    supportedEfforts.includes(effort)
  ) {
    return effort;
  }
  if (!Object.prototype.hasOwnProperty.call(EFFORT_RANK, effort)) {
    return supportedEfforts[0];
  }
  const targetRank = EFFORT_RANK[effort];
  let below = null;
  for (const value of supportedEfforts) {
    if (!Object.prototype.hasOwnProperty.call(EFFORT_RANK, value)) continue;
    const rank = EFFORT_RANK[value];
    if (rank <= targetRank && (below === null || rank > EFFORT_RANK[below])) {
      below = value;
    }
  }
  if (below !== null) return below;
  let min = supportedEfforts[0];
  for (const value of supportedEfforts) {
    if (!Object.prototype.hasOwnProperty.call(EFFORT_RANK, value)) continue;
    if (
      !Object.prototype.hasOwnProperty.call(EFFORT_RANK, min) ||
      EFFORT_RANK[value] < EFFORT_RANK[min]
    ) {
      min = value;
    }
  }
  return min;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function deepMerge(base, override) {
  if (!isPlainObject(base)) return override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v === null) {
      delete out[k];
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function resolveExtendsPath(ref, baseDir, workDir, homeDir = os.homedir()) {
  const raw = String(ref);
  if (raw === "~" ) return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.resolve(homeDir, raw.slice(2));
  }
  if (path.isAbsolute(raw)) return path.resolve(raw);
  const candidates = [
    path.resolve(baseDir, raw),
    path.resolve(workDir, raw),
    path.join(homeDir, ".agent-router", "presets", raw),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return candidates[0];
}

function loadConfigFileWithExtends(
  filePath,
  workDir,
  visiting = new Set(),
  loadedFrom = [],
  homeDir = os.homedir()
) {
  const resolved = path.resolve(filePath);
  if (visiting.has(resolved)) {
    throw new Error(`检测到配置文件 extends 循环引用: ${resolved}`);
  }
  visiting.add(resolved);
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    let merged = {};
    const extendsList = Array.isArray(parsed.extends)
      ? parsed.extends
      : typeof parsed.extends === "string"
        ? [parsed.extends]
        : [];
    const baseDir = path.dirname(resolved);
    for (const ref of extendsList) {
      if (typeof ref !== "string" || ref.trim().length === 0) continue;
      const parentPath = resolveExtendsPath(ref, baseDir, workDir, homeDir);
      const parentCfg = loadConfigFileWithExtends(
        parentPath,
        workDir,
        visiting,
        loadedFrom,
        homeDir
      );
      merged = deepMerge(merged, parentCfg);
    }
    const own = { ...parsed };
    delete own.extends;
    merged = deepMerge(merged, own);
    loadedFrom.push(resolved);
    return merged;
  } finally {
    visiting.delete(resolved);
  }
}

function loadMergedConfig(workDir, customConfigPath, opts = {}) {
  const homeDir = opts.homeDir || os.homedir();
  const presetInput = opts.presetPath;
  const presetRefs = Array.isArray(presetInput)
    ? presetInput
    : presetInput
      ? [presetInput]
      : [];
  const presetFiles = presetRefs.map((ref) => {
    const resolved = resolveExtendsPath(ref, workDir, workDir, homeDir);
    if (!fs.existsSync(resolved)) {
      throw new Error(`未找到定位包/预设文件: ${resolved}`);
    }
    return resolved;
  });

  const layers = [
    path.join(SKILL_DIR, "assets", "config.default.json"),
    ...presetFiles,
    path.join(homeDir, ".agent-router.json"),
    path.join(workDir, ".specs", "router.config.json"),
    customConfigPath && path.resolve(customConfigPath),
  ].filter(Boolean);

  let merged = {};
  const loadedFrom = [];
  for (const file of layers) {
    if (fs.existsSync(file)) {
      const parsed = loadConfigFileWithExtends(file, workDir, new Set(), loadedFrom, homeDir);
      merged = deepMerge(merged, parsed);
    }
  }
  if (loadedFrom.length === 0) {
    throw new Error("未找到任何配置文件，请确认 assets/config.default.json 存在。");
  }
  return { cfg: merged, loadedFrom };
}

function parseArgs(argv) {
  const args = { attachments: [] };
  const valueFlags = {
    "--lane": (v) => (args.lane = v),
    "--spec": (v) => (args.spec = v),
    "--dir": (v) => (args.dir = v),
    "--cli": (v) => (args.cliFilter = v),
    "--profile": (v) => (args.profile = v),
    "--effort": (v) => (args.effortOverride = v),
    "--context": (v) => (args.contextOverride = v),
    "--config": (v) => (args.configPath = v),
    "--preset": (v) => (args.presets = (args.presets || []).concat(v)),
    "--cli-priority": (v) => {
      const items = String(v)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        throw new Error(`参数 --cli-priority 缺少值`);
      }
      const next = Array.isArray(args.cliPriority) ? args.cliPriority.slice() : [];
      for (const item of items) {
        if (!next.includes(item)) next.push(item);
      }
      args.cliPriority = next;
    },
    "--exclude-cli": (v) => {
      const items = String(v).split(",").map((s) => s.trim()).filter(Boolean);
      args.excludeClis = (args.excludeClis || []).concat(items);
    },
    "--exclude-model": (v) => {
      const items = String(v).split(",").map((s) => s.trim()).filter(Boolean);
      args.excludeModels = (args.excludeModels || []).concat(items);
    },
    "--attach": (v) => args.attachments.push(v),
    "--writable-paths": (v) => {
      const items = String(v)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        throw new Error(`参数 --writable-paths 缺少值`);
      }
      const next = Array.isArray(args.writablePaths) ? args.writablePaths.slice() : [];
      for (const item of items) {
        if (!next.includes(item)) next.push(item);
      }
      args.writablePaths = next;
    },
    "--ignore-paths": (v) => {
      const items = String(v)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        throw new Error(`参数 --ignore-paths 缺少值`);
      }
      const next = Array.isArray(args.ignorePaths) ? args.ignorePaths.slice() : [];
      for (const item of items) {
        if (!next.includes(item)) next.push(item);
      }
      args.ignorePaths = next;
    },
    "--post-verify": (v) => {
      args.postVerify = (args.postVerify || []).concat(v);
    },
    "--turns": (v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`参数 --turns 必须为正整数，收到: ${v}`);
      }
      args.turnsOverride = n;
    },
    "--batch": (v) => (args.batch = v),
    "--batch-resume": (v) => (args.batchResume = v),
    "--batch-status": (v) => (args.batchStatus = v),
    "--batch-check-conflicts": (v) => (args.batchCheckConflicts = v),
    "--batch-cleanup": (v) => (args.batchCleanup = v),
  };
  const boolFlags = {
    "--help": () => (args.help = true),
    "-h": () => (args.help = true),
    "--no-cooldown": () => (args.noCooldown = true),
    "--skip-hooks": () => (args.skipHooks = true),
    "--dry-run": () => (args.dryRun = true),
    "--list-lanes": () => (args.listLanes = true),
    "--doctor": () => (args.doctor = true),
    "--no-auto-trust": () => (args.noAutoTrust = true),
    "--trust": () => (args.trust = true),
    "--no-default-ignore": () => (args.noDefaultIgnore = true),
    "--scope-warn": () => (args.scopeWarn = true),
    "--allow-dirty-base": () => (args.allowDirtyBase = true),
    "--force": () => (args.force = true),
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (Object.prototype.hasOwnProperty.call(valueFlags, k)) {
      const next = argv[i + 1];
      if (next === undefined || /^--/.test(next)) {
        throw new Error(`参数 ${k} 缺少值`);
      }
      i++;
      valueFlags[k](next);
    } else if (Object.prototype.hasOwnProperty.call(boolFlags, k)) {
      boolFlags[k]();
    } else {
      throw new Error(`未知参数: ${k}`);
    }
  }
  return args;
}

function resolveAdapterModel(modelRef, adapter, modelCatalog = {}) {
  const entry = adapter && adapter.models ? adapter.models[modelRef] : undefined;
  const catalogEntry = isPlainObject(modelCatalog) && isPlainObject(modelCatalog[modelRef])
    ? modelCatalog[modelRef]
    : {};
  const baseProps = {
    tier: catalogEntry.tier,
    reasoningEffort: catalogEntry.reasoningEffort,
    contextWindow: catalogEntry.contextWindow,
  };
  if (!entry) {
    const supportedEfforts =
      Array.isArray(catalogEntry.supportedEfforts) && catalogEntry.supportedEfforts.length > 0
        ? catalogEntry.supportedEfforts
        : undefined;
    return {
      logicalModel: modelRef,
      model: modelRef,
      resolvedModel: modelRef,
      ...baseProps,
      ...(supportedEfforts ? { supportedEfforts } : {}),
      mapped: false,
    };
  }
  let resolvedId = modelRef;
  let platformProps = {};
  if (typeof entry === "string") {
    resolvedId = entry;
  } else if (isPlainObject(entry)) {
    resolvedId = entry.id || modelRef;
    platformProps = entry;
  }
  const merged = { ...baseProps, ...platformProps };
  const platformEfforts =
    Array.isArray(platformProps.supportedEfforts) && platformProps.supportedEfforts.length > 0
      ? platformProps.supportedEfforts
      : null;
  const catalogEfforts =
    Array.isArray(catalogEntry.supportedEfforts) && catalogEntry.supportedEfforts.length > 0
      ? catalogEntry.supportedEfforts
      : null;
  const supportedEfforts = platformEfforts || catalogEfforts;
  return {
    logicalModel: modelRef,
    model: resolvedId,
    resolvedModel: resolvedId,
    tier: merged.tier,
    reasoningEffort: merged.reasoningEffort,
    contextWindow: merged.contextWindow,
    ...(supportedEfforts ? { supportedEfforts } : {}),
    mapped: Boolean(entry),
  };
}

function resolveEffectivePlatformPriority(cfg, profile, opts) {
  if (Array.isArray(opts && opts.cliPriority) && opts.cliPriority.length > 0) {
    return opts.cliPriority;
  }
  if (Array.isArray(profile && profile.poolPriority) && profile.poolPriority.length > 0) {
    return profile.poolPriority;
  }
  if (Array.isArray(cfg && cfg.cliPriority) && cfg.cliPriority.length > 0) {
    return cfg.cliPriority;
  }
  return [];
}

function getCliOrder(laneCfg, cfg, effectivePriority) {
  const adapters = (cfg && cfg.adapters) || {};
  const declared = Object.keys(adapters);
  const lanePriority =
    laneCfg && Array.isArray(laneCfg.cliPriority) && laneCfg.cliPriority.length > 0
      ? laneCfg.cliPriority
      : null;
  const defaultPriority =
    cfg && Array.isArray(cfg.defaultCliPriority) && cfg.defaultCliPriority.length > 0
      ? cfg.defaultCliPriority
      : null;
  const overridePriority =
    Array.isArray(effectivePriority) && effectivePriority.length > 0
      ? effectivePriority
      : null;
  const priority = overridePriority || lanePriority || defaultPriority || declared;
  const order = [];
  for (const cli of priority) {
    if (Object.prototype.hasOwnProperty.call(adapters, cli) && !order.includes(cli)) {
      order.push(cli);
    }
  }
  for (const cli of declared) {
    if (!order.includes(cli)) order.push(cli);
  }
  return order;
}

function expandLaneCandidates(laneCfg, cfg, opts, profile) {
  const safeCfg = cfg || {};
  const adapters = safeCfg.adapters || {};
  const catalog = safeCfg.models || {};
  const rawCandidates = Array.isArray(laneCfg && laneCfg.candidates) ? laneCfg.candidates : [];
  const effectivePriority = resolveEffectivePlatformPriority(safeCfg, profile, opts);
  const cliOrder = getCliOrder(laneCfg, safeCfg, effectivePriority);
  const expanded = [];

  const expandLogical = (modelRef, overrides) => {
    if (typeof modelRef !== "string" || modelRef.length === 0) return;
    for (const cli of cliOrder) {
      const adapter = adapters[cli];
      const modelMap = adapter && isPlainObject(adapter.models) ? adapter.models : null;
      if (!modelMap) continue;
      if (!Object.prototype.hasOwnProperty.call(modelMap, modelRef)) continue;
      const rawEntry = modelMap[modelRef];
      if (rawEntry === null || rawEntry === undefined) continue;
      const resolved = resolveAdapterModel(modelRef, adapter, catalog);
      const item = {
        cli,
        logicalModel: modelRef,
        model: resolved.model,
        resolvedModel: resolved.model,
        tier: resolved.tier,
        reasoningEffort: resolved.reasoningEffort,
        contextWindow: resolved.contextWindow,
      };
      if (resolved.supportedEfforts) item.supportedEfforts = resolved.supportedEfforts;
      if (isPlainObject(overrides)) {
        for (const key of ["tier", "reasoningEffort", "contextWindow"]) {
          if (overrides[key] !== undefined) item[key] = overrides[key];
        }
        if (overrides.supportedEfforts !== undefined) {
          item.supportedEfforts = overrides.supportedEfforts;
        }
      }
      expanded.push(item);
    }
  };

  for (const raw of rawCandidates) {
    if (typeof raw === "string") {
      expandLogical(raw, null);
      continue;
    }
    if (!isPlainObject(raw)) continue;
    if (!raw.cli) {
      expandLogical(raw.model, raw);
      continue;
    }
    const adapter = adapters[raw.cli];
    const resolved = adapter ? resolveAdapterModel(raw.model, adapter, catalog) : null;
    if (resolved && resolved.mapped) {
      const supportedEfforts =
        raw.supportedEfforts !== undefined ? raw.supportedEfforts : resolved.supportedEfforts;
      expanded.push({
        ...raw,
        logicalModel: raw.model,
        model: resolved.model,
        resolvedModel: resolved.model,
        tier: raw.tier !== undefined ? raw.tier : resolved.tier,
        reasoningEffort:
          raw.reasoningEffort !== undefined ? raw.reasoningEffort : resolved.reasoningEffort,
        contextWindow:
          raw.contextWindow !== undefined ? raw.contextWindow : resolved.contextWindow,
        ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
      });
    } else {
      const supportedEfforts =
        raw.supportedEfforts !== undefined
          ? raw.supportedEfforts
          : resolved && resolved.supportedEfforts;
      expanded.push({
        ...raw,
        logicalModel: raw.model,
        resolvedModel: raw.model,
        ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
      });
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const c of expanded) {
    const dedupeKey = `${c.cli}:${c.model}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    deduped.push(c);
  }
  return deduped;
}

function getCooldownExpiry(candidate, cooldowns) {
  if (!candidate || !cooldowns) return 0;
  const platformExp = Number(cooldowns[`${candidate.cli}:*`]) || 0;
  const modelExp = Number(cooldowns[`${candidate.cli}:${candidate.model}`]) || 0;
  return Math.max(platformExp, modelExp);
}

function selectCandidates(laneCfg, cfg, opts, cooldowns) {
  const safeOpts = opts || {};
  const safeCfg = cfg || {};
  const profileName = safeOpts.profile || safeCfg.defaultProfile || "quality";
  const profile = (safeCfg.profiles && safeCfg.profiles[profileName]) || {};
  const disabledClis = new Set(safeCfg.disabledClis || []);
  const disabledModels = new Set(safeCfg.disabledModels || []);
  const excludeClis = new Set(safeOpts.excludeClis || []);
  const excludeModels = new Set(safeOpts.excludeModels || []);
  const adapters = safeCfg.adapters || {};

  const expanded = expandLaneCandidates(laneCfg, safeCfg, safeOpts, profile);
  let list = expanded.filter((c) => {
    const adapter = adapters[c.cli];
    if (!adapter) return false;
    if (disabledClis.has(c.cli) || excludeClis.has(c.cli)) return false;
    if (safeOpts.cliFilter && c.cli !== safeOpts.cliFilter) return false;
    if (safeOpts.attachments && safeOpts.attachments.length > 0 && !adapter.attachFlag) return false;
    const modelKeys = [c.logicalModel, c.model];
    if (c.logicalModel) modelKeys.push(`${c.cli}:${c.logicalModel}`);
    if (c.model) modelKeys.push(`${c.cli}:${c.model}`);
    if (modelKeys.some((k) => disabledModels.has(k) || excludeModels.has(k))) return false;
    return true;
  });

  if (Array.isArray(profile.allowedTiers) && profile.allowedTiers.length > 0) {
    const allowed = new Set(profile.allowedTiers);
    const filtered = list.filter((c) => allowed.has(c.tier || "mid"));
    if (filtered.length > 0) list = filtered;
  }

  const poolPriority = resolveEffectivePlatformPriority(safeCfg, profile, safeOpts);
  const indexed = list.map((item, idx) => ({ item, idx }));
  indexed.sort((a, b) => {
    if (poolPriority.length > 0) {
      const pa = poolPriority.indexOf(a.item.cli);
      const pb = poolPriority.indexOf(b.item.cli);
      const ra = pa === -1 ? 999 : pa;
      const rb = pb === -1 ? 999 : pb;
      if (ra !== rb) return ra - rb;
    }
    if (profile.allowedTiers && profile.allowedTiers.length > 0) {
      const ta = TIER_RANK[a.item.tier] ?? 2;
      const tb = TIER_RANK[b.item.tier] ?? 2;
      if (ta !== tb) return ta - tb;
    }
    return a.idx - b.idx;
  });

  const ordered = indexed.map((x) => x.item);
  const active = ordered.filter((c) => !(getCooldownExpiry(c, cooldowns) > 0));
  if (active.length > 0) {
    return { queue: active, profileName, profile };
  }
  const cooled = ordered
    .map((item, idx) => ({ item, idx, expiry: getCooldownExpiry(item, cooldowns) }))
    .sort((a, b) => a.expiry - b.expiry || a.idx - b.idx)
    .map((x) => x.item);
  return { queue: cooled, profileName, profile };
}

function resolveTuning(candidate, profile, opts) {
  const isFree = candidate.tier === "free";
  let effort = opts.effortOverride || candidate.reasoningEffort || "high";
  let context = opts.contextOverride || candidate.contextWindow || "200k";

  if (profile.downgradeEffort && !isFree && !opts.effortOverride && EFFORT_DOWNGRADE[effort]) {
    effort = EFFORT_DOWNGRADE[effort];
  }
  if (profile.capContext && !isFree && !opts.contextOverride) {
    context = profile.capContext;
  }
  effort = clampEffortToSupported(effort, candidate.supportedEfforts);
  return { effort, context };
}

function buildPrompt(specPath, maxTurns, candidate) {
  let modelTag = "<cli>:<model>";
  if (candidate) {
    modelTag =
      candidate.logicalModel && candidate.logicalModel !== candidate.model
        ? `${candidate.cli}:${candidate.logicalModel}->${candidate.model}`
        : `${candidate.cli}:${candidate.model}`;
  }
  return `严格按照任务书 ${specPath} 执行开发与验收（优先自行并发读取目标与只读参考源码理清实现细节，同文件多处改动合并写入）。铁律: 1. 严禁修改只读参考文件与越界文件，发现只读契约缺失或类型冲突立即停手; 2. 严禁执行 git commit 或 git push; 3. 累计编译或测试失败达 3 次立即停手输出堆栈，严禁篡改或删除测试断言; 4. 距离 maxTurns (${maxTurns}) 仅剩 5 轮未通过时，立刻停止修复并将进度写入对应 handoff.md（含使用模型型号 ${modelTag}）; 5. 完成后必须运行 SPEC 中的验收命令，在最终报告中明确注明使用的模型型号 (${modelTag})，并原样贴出完整终端输出与退出码，回复保持精简。`;
}

function buildAdapterCommand(candidate, adapter, vars, opts, profile) {
  const { effort, context } = resolveTuning(candidate, profile, opts);
  const interpolate = (str) =>
    String(str)
      .replaceAll("{prompt}", vars.prompt)
      .replaceAll("{model}", candidate.model)
      .replaceAll("{workDir}", vars.workDir)
      .replaceAll("{maxTurns}", String(vars.maxTurns));

  const args = (adapter.baseArgs || []).map(interpolate);
  if (effort && adapter.effortFlag) {
    const effortValue = adapter.effortTemplate
      ? String(adapter.effortTemplate).replaceAll("{effort}", effort)
      : effort;
    args.push(adapter.effortFlag, effortValue);
  }
  if (context && adapter.contextFlag) args.push(adapter.contextFlag, context);
  let attachmentsAdded = false;
  let dashInserted = false;
  if (adapter.attachFlag && opts.attachments && opts.attachments.length > 0) {
    if (adapter.attachFlag === "@") {
      if (adapter.positionalPrompt) {
        args.push("--");
        dashInserted = true;
      }
      for (const f of opts.attachments) {
        args.push("@" + path.resolve(f));
        attachmentsAdded = true;
      }
    } else {
      for (const f of opts.attachments) {
        args.push(adapter.attachFlag, path.resolve(f));
        attachmentsAdded = true;
      }
    }
  }
  if (adapter.positionalPrompt) {
    if (attachmentsAdded && !dashInserted) args.push("--");
    args.push(vars.prompt);
  }
  return { cmd: adapter.bin || candidate.cli, args, effort, context };
}

function loadCooldowns(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const now = Date.now();
    return Object.fromEntries(Object.entries(data).filter(([, exp]) => exp > now));
  } catch {
    return {};
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function saveCooldown(filePath, key, ms) {
  let tmpPath = null;
  const cleanupTmp = () => {
    if (!tmpPath) return;
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    tmpPath = null;
  };
  try {
    trustManager.withFileLock(filePath, () => {
      try {
        const data = loadCooldowns(filePath);
        data[key] = Date.now() + ms;
        tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
        let lastErr = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            fs.renameSync(tmpPath, filePath);
            tmpPath = null;
            return;
          } catch (err) {
            lastErr = err;
            const retryable = err && (err.code === "EPERM" || err.code === "EBUSY");
            if (!retryable || attempt >= 3) throw err;
            sleepSync(15 * (attempt + 1));
          }
        }
        throw lastErr;
      } finally {
        cleanupTmp();
      }
    });
  } catch {
    cleanupTmp();
  }
}

function appendMetric(filePath, rec) {
  try {
    fs.appendFileSync(filePath, JSON.stringify(rec) + "\n", "utf8");
  } catch {}
}

function normalizeRelPath(p) {
  let s = String(p == null ? "" : p).trim().replace(/\\/g, "/");
  s = s.replace(/\/+/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

function globToRegExp(pattern) {
  const pat = normalizeRelPath(pattern);
  let re = "^";
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        let j = i;
        while (pat[j] === "*") j++;
        if (pat[j] === "/") {
          re += "(?:[^/]+/)*";
          i = j + 1;
        } else if (j === pat.length) {
          if (re.endsWith("/")) {
            re = re.slice(0, -1) + "(?:/.*)?";
          } else {
            re += ".*";
          }
          i = j;
        } else {
          re += ".*";
          i = j;
        }
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i++;
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return new RegExp(`${re}$`);
}

function matchesPathPattern(relPath, pattern) {
  const rel = normalizeRelPath(relPath);
  const normPat = normalizeRelPath(pattern);
  if (!rel || !normPat) return false;
  if (!/[*?]/.test(normPat)) {
    return rel === normPat || rel.startsWith(`${normPat}/`);
  }
  return globToRegExp(normPat).test(rel);
}

function matchesAnyPattern(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((pattern) => matchesPathPattern(relPath, pattern));
}

const DEFAULT_IGNORED_BUILD_PATHS = [
  "build/**",
  "install/**",
  "log/**",
  "**/__pycache__/**",
  "**/*.pyc",
  ".pytest_cache/**",
  "compile_commands.json",
];

const DEFAULT_IGNORED_CLI_META_PATHS = [
  ".codeartsdoer/**",
  ".security/**",
  ".pytest_tmp/**",
  ".claude/**",
  ".qoder/**",
  ".codebuddy/**",
];

const DEFAULT_IGNORED_PATHS = [
  ...DEFAULT_IGNORED_BUILD_PATHS,
  ...DEFAULT_IGNORED_CLI_META_PATHS,
];

function resolveEffectiveIgnorePaths(cfg, opts) {
  const safeCfg = isPlainObject(cfg) ? cfg : {};
  const safeOpts = opts || {};
  const parts = [];
  if (!safeOpts.noDefaultIgnore) {
    parts.push(...DEFAULT_IGNORED_PATHS);
  }
  if (Array.isArray(safeCfg.ignorePaths)) {
    parts.push(...safeCfg.ignorePaths);
  }
  if (Array.isArray(safeOpts.ignorePaths)) {
    parts.push(...safeOpts.ignorePaths);
  }
  const seen = new Set();
  const out = [];
  for (const raw of parts) {
    const norm = normalizeRelPath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function collectGitChangedFiles(cwd, ignorePaths = []) {
  const res = spawnSync("git", ["status", "--porcelain=v1", "-uall", "-z"], {
    cwd,
    encoding: "utf8",
    shell: false,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (!res || res.error || res.status !== 0) return null;
  const ignoreList = Array.isArray(ignorePaths) ? ignorePaths : [];
  const tokens = String(res.stdout || "").split("\0");
  const files = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (rel) files.add(normalizeRelPath(rel));
    if (/[RC]/.test(code)) {
      const src = tokens[i + 1];
      if (src) files.add(normalizeRelPath(src));
      i++;
    }
  }
  return Array.from(files)
    .filter((rel) => rel && !(ignoreList.length > 0 && matchesAnyPattern(rel, ignoreList)))
    .sort();
}

function hashChangedFileState(cwd, rel) {
  try {
    const abs = path.join(cwd, rel);
    const st = fs.statSync(abs);
    if (!st.isFile()) return "__DELETED__";
    return crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch {
    return "__DELETED__";
  }
}

function snapshotChangedFileStates(cwd, ignorePaths = []) {
  const files = collectGitChangedFiles(cwd, ignorePaths);
  if (files === null) return null;
  const states = new Map();
  for (const rel of files) {
    states.set(rel, hashChangedFileState(cwd, rel));
  }
  return states;
}

function auditWritableScope(cwd, writablePaths, opts = {}) {
  const ignorePaths = Array.isArray(opts && opts.ignorePaths) ? opts.ignorePaths : [];
  const beforeStates = opts && opts.beforeStates instanceof Map ? opts.beforeStates : null;
  if (!Array.isArray(writablePaths) || writablePaths.length === 0) {
    return { ok: true, auditedFiles: [], ignoredFiles: [], violations: [] };
  }
  const allChanged = collectGitChangedFiles(cwd, []);
  if (allChanged === null) {
    return { ok: true, auditedFiles: [], ignoredFiles: [], violations: [] };
  }
  const ignoredFiles = [];
  const candidates = [];
  for (const rel of allChanged) {
    if (matchesAnyPattern(rel, ignorePaths)) ignoredFiles.push(rel);
    else candidates.push(rel);
  }
  let auditedFiles = candidates;
  if (beforeStates) {
    auditedFiles = candidates.filter((rel) => {
      if (!beforeStates.has(rel)) return true;
      return hashChangedFileState(cwd, rel) !== beforeStates.get(rel);
    });
  }
  const violations = auditedFiles.filter((rel) => !matchesAnyPattern(rel, writablePaths));
  return {
    ok: violations.length === 0,
    auditedFiles,
    ignoredFiles,
    violations,
  };
}

function getGitDirtySnapshot(cwd, ignorePaths = []) {
  const ignoreList = Array.isArray(ignorePaths) ? ignorePaths.filter(Boolean) : [];
  const isIgnored = (rel) => ignoreList.length > 0 && matchesAnyPattern(rel, ignoreList);
  const run = (args) =>
    spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      shell: false,
      maxBuffer: 50 * 1024 * 1024,
    });
  const status = run(["status", "--porcelain"]);
  if (status.error || status.status !== 0) return null;

  let statusOut = status.stdout || "";
  if (ignoreList.length > 0 && statusOut) {
    const rawLines = statusOut.split(/\r?\n/);
    const keptLines = rawLines.filter((line) => {
      if (!line.startsWith("?? ")) return true;
      return !isIgnored(normalizeRelPath(line.slice(3)));
    });
    if (keptLines.length !== rawLines.length) statusOut = keptLines.join("\n");
  }

  const diffWork = run(["diff"]);
  const diffStaged = run(["diff", "--cached"]);
  const diffHead = run(["diff", "HEAD"]);
  const untracked = run(["ls-files", "--others", "--exclude-standard", "-z"]);

  const hash = crypto.createHash("sha256");
  hash.update("status\0");
  hash.update(statusOut);
  hash.update("\0diff\0");
  hash.update(diffWork.stdout || "");
  hash.update("\0staged\0");
  hash.update(diffStaged.stdout || "");
  hash.update("\0head\0");
  hash.update(diffHead.status === 0 ? diffHead.stdout || "" : "");
  hash.update("\0untracked\0");
  const files = (untracked.status === 0 && untracked.stdout ? untracked.stdout.split("\0") : [])
    .filter(Boolean)
    .filter((rel) => !isIgnored(normalizeRelPath(rel)))
    .sort();
  for (const rel of files) {
    let size = -1;
    let mtimeMs = -1;
    try {
      const st = fs.statSync(path.join(cwd, rel));
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {}
    hash.update(`u\0${rel}\0${size}\0${mtimeMs}\0`);
  }
  return hash.digest("hex");
}

function isPseudoSuccessError(res, adapter, noFilesModified) {
  if (!res || res.status !== 0 || res.error) return false;
  if (noFilesModified === false) return false;
  if (adapter && adapter.quotaErrorRegex) {
    let re = adapter.quotaErrorRegex;
    if (re instanceof RegExp) {
      if (!re.flags.includes("i")) re = new RegExp(re.source, re.flags + "i");
    } else {
      re = new RegExp(String(re), "i");
    }
    const output = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (re.test(output)) return true;
  }
  return false;
}

function runHooks(commands, cwd, stage) {
  const list = Array.isArray(commands) ? commands : commands ? [commands] : [];
  for (const cmdStr of list) {
    console.error(`[Hook:${stage}] 运行 -> ${cmdStr}`);
    const res = spawnSync(cmdStr, { cwd, stdio: "inherit", shell: true });
    if (res.status !== 0) {
      console.error(`[Hook:${stage}] 校验失败 (exit=${res.status ?? 1})`);
      return false;
    }
  }
  return true;
}

function checkBinExists(bin) {
  if (bin && fs.existsSync(bin)) {
    try {
      if (fs.statSync(bin).isFile()) return path.resolve(bin);
    } catch {}
  }
  const checker = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(checker, [bin], { encoding: "utf8", shell: false });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  if (process.platform === "win32") {
    return lines.find((line) => /\.(exe|cmd|bat|com)$/i.test(line)) || lines[0];
  }
  return lines[0];
}

function escapeCmdArg(arg) {
  const s = String(arg).replace(/[\r\n]+/g, " ");
  if (!/[\s&|<>^()%!"]/.test(s)) return s;
  const escaped = s.replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${escaped}"`;
}

function resolveSpawnSpec(cmd, args, platform = process.platform, binResolver = checkBinExists) {
  if (platform !== "win32") {
    return { cmd, args, shell: false };
  }
  let resolvedPath = null;
  if (cmd && fs.existsSync(cmd)) {
    resolvedPath = path.resolve(cmd);
  } else if (typeof binResolver === "function") {
    resolvedPath = binResolver(cmd);
  }
  if (resolvedPath && /\.(exe|com)$/i.test(resolvedPath)) {
    return { cmd: resolvedPath, args, shell: false };
  }
  return { cmd, args: args.map(escapeCmdArg), shell: true };
}

function printLanes(cfg, loadedFrom) {
  console.log(`Loaded Config Layers:\n  - ${loadedFrom.join("\n  - ")}\n`);
  if (cfg.meta && cfg.meta.name) {
    console.log(
      `Active Preset: ${cfg.meta.name}${cfg.meta.version ? ` (v${cfg.meta.version})` : ""}`
    );
    if (cfg.meta.description) console.log(`  ${cfg.meta.description}`);
    console.log("");
  }
  if (Array.isArray(cfg.commanderHints) && cfg.commanderHints.length > 0) {
    console.log("Commander Hints:");
    for (const hint of cfg.commanderHints) {
      console.log(`  - ${hint}`);
    }
    console.log("");
  }
  const hasGlobalPriority =
    Array.isArray(cfg.cliPriority) && cfg.cliPriority.length > 0;
  if (hasGlobalPriority) {
    console.log(`Global CLI Priority: ${cfg.cliPriority.join(" -> ")}`);
    console.log("");
  }
  console.log("Available Profiles:");
  for (const [name, p] of Object.entries(cfg.profiles || {})) {
    console.log(`  - ${name}: ${p.description || ""}`);
  }
  const lanes = cfg.lanes || {};
  if (Object.keys(lanes).length === 0) {
    console.log("\nAvailable Lanes:");
    console.log("  (无)");
    console.log(
      "\n当前为纯框架模式，尚未导入任何模型定位包。请通过以下方式之一导入定位包:\n" +
        "  - 命令行: --preset ./presets/default.preset.json\n" +
        "  - 桌面/终端: npm run tui\n" +
        '  - 个人配置: 在 ~/.agent-router.json 中加入 "extends": "<定位包路径>"'
    );
    return;
  }
  console.log("\nAvailable Lanes:");
  for (const [name, lane] of Object.entries(lanes)) {
    const chainCandidates = selectCandidates(lane, cfg, {}, {}).queue;
    const models = chainCandidates
      .map((c) => {
        const tag =
          c.logicalModel && c.logicalModel !== c.model
            ? `${c.cli}:${c.logicalModel}->${c.model}`
            : `${c.cli}:${c.model}`;
        return `${tag}[${c.tier || "mid"}]`;
      })
      .join(" -> ");
    console.log(`  - ${name} (maxTurns=${lane.maxTurns || 25}): ${lane.description || ""}`);
    console.log(`    chain: ${models}`);
  }
}

function runDoctor(cfg, loadedFrom) {
  console.log("=== Agent Router Doctor ===");
  console.log("Config Layers:");
  loadedFrom.forEach((f) => console.log(`  [OK] ${f}`));
  console.log("\nCLI Adapters:");
  const disabled = new Set(cfg.disabledClis || []);
  for (const [name, adapter] of Object.entries(cfg.adapters || {})) {
    if (disabled.has(name)) {
      console.log(`  [DISABLED] ${name}`);
      continue;
    }
    const found = checkBinExists(adapter.bin || name);
    const attach = adapter.attachFlag ? `attach=${adapter.attachFlag}` : "no-attach";
    console.log(
      found
        ? `  [OK]      ${name} (${found}, ${attach})`
        : `  [MISSING] ${name} (未在 PATH 中找到 "${adapter.bin || name}"，可在 ~/.agent-router.json 加入 disabledClis)`
    );
  }
}

function runTrustCommand(cfg, workDir, opts = {}) {
  if (!opts || !opts.trust) return 0;
  const safeCfg = isPlainObject(cfg) ? cfg : {};
  const disabled = new Set(safeCfg.disabledClis || []);
  const adapters = isPlainObject(safeCfg.adapters) ? safeCfg.adapters : {};
  let targets;
  if (opts.cliFilter) {
    targets = [opts.cliFilter];
  } else {
    targets = Object.keys(adapters).filter((name) => !disabled.has(name));
  }
  const homeDir = opts.homeDir || os.homedir();
  console.log("=== Agent Router Trust ===");
  console.log(`目标目录: ${workDir}`);
  if (targets.length === 0) {
    console.log("  (无可用适配器)");
  }
  let anyBlocked = false;
  let anyFail = false;
  for (const cli of targets) {
    const res = trustManager.ensureAutoTrustForCli(cli, safeCfg, workDir, { homeDir });
    if (res.blocked) {
      anyBlocked = true;
      console.log(`  [BLOCKED] ${cli}: ${res.reason}`);
      continue;
    }
    for (const r of res.results || []) {
      if (r.status === "FAIL") anyFail = true;
      console.log(`  [${r.status}] ${cli} (${r.id}): ${r.message}`);
    }
  }
  if (anyBlocked) return 1;
  if (anyFail) return 1;
  return 0;
}

function printHelp(lanes = {}) {
  const laneNames = Object.keys(lanes || {});
  const lines = [
    "multi-cli-agent-router (dispatch.js)",
    "",
    "用法:",
    "  node scripts/dispatch.js --lane <泳道> --spec <SPEC路径> [选项]",
    "  node scripts/dispatch.js --batch <manifest.json> [--dry-run] [--allow-dirty-base]",
    "",
    "核心派单选项:",
    "  --lane <name>            目标泳道（必填，见 --list-lanes）",
    "  --spec <path>            任务书路径（必填，建议 40–80 行 / ≤ 4 KB）",
    "  --dir <path>             执行目录（默认当前目录，并发请用 git worktree）",
    "  --profile <name>         配额池策略（如 quality / budget / drain-*）",
    "  --preset <path>          导入模型定位包（可重复叠加）",
    "  --config <path>          额外配置文件路径",
    "",
    "路由与调优选项:",
    "  --cli <name>             限定单个 CLI 适配器",
    "  --cli-priority <a,b,c>   覆盖平台尝试优先顺序",
    "  --exclude-cli <a,b>      临时排除指定 CLI（逗号分隔，可重复）",
    "  --exclude-model <m1,m2>  临时排除指定模型（逻辑名或 cli:model）",
    "  --effort <level>         覆盖思考深度 (low|medium|high|xhigh|max)",
    "  --context <size>         覆盖上下文窗口 (200k|400k|1m)",
    "  --turns <n>              覆盖最大步数 maxTurns",
    "  --attach <file>          附带截图/录屏/文件（可重复）",
    "  --no-cooldown            忽略冷却记录（仍会写入新冷却）",
    "  --skip-hooks             跳过配置中的 preDispatch / postVerify hooks",
    "  --no-auto-trust          跳过自动目录信任写入",
    "  --dry-run                干跑预览回退链与完整命令，不实际执行",
    "",
    "范围审计与验证选项:",
    "  --writable-paths <globs> 独占可写路径（逗号分隔，默认自动忽略构建产物与 CLI 元数据）",
    "  --ignore-paths <globs>   追加审计忽略路径（与默认忽略集及 cfg.ignorePaths 合并）",
    "  --no-default-ignore      关闭内置默认忽略集（仅用 cfg.ignorePaths 与 --ignore-paths）",
    "  --scope-warn             越界仅告警不中断（适合非 worktree 共享工作区）",
    "  --post-verify <cmd>      本地验收命令（可重复，失败返回 24）",
    "",
    "自省与维护选项:",
    "  --list-lanes             查看已加载配置层、Commander Hints、策略与泳道回退链",
    "  --doctor                 检查配置层与各 CLI 可执行文件状态",
    "  --trust                  为当前 --dir 批量写入目录信任",
    "  --help, -h               打印本帮助并退出 (exit 0)",
    "",
    "多波次 DAG 并发编排:",
    "  --batch <manifest>              按 DAG 启动多波次 worktree 并发任务",
    "  --batch-status <runId>          查看批次任务表、退出码、日志与 worktree 路径",
    "  --batch-check-conflicts <runId> 检查跨任务文件重叠与模拟合并冲突",
    "  --batch-resume <runId>          断点续跑（保留已通过任务）",
    "  --batch-cleanup <runId>         清理 worktree 与任务分支（加 --force 强制清理脏树）",
    "  --allow-dirty-base              允许主工作区含未提交改动时启动批次",
    "",
    "退出码:",
    "  0=成功  1=参数/执行失败  23=preDispatch失败  24=postVerify失败",
    "  25=DAG/路径冲突预检失败  26=SCOPE_VIOLATION越界  27=DEP_CONFLICT快照冲突  130=中断",
  ];
  if (laneNames.length > 0) {
    lines.push("", `当前可用泳道: ${laneNames.join(", ")}`);
  }
  console.log(lines.join("\n"));
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误: ${err.message}`);
    process.exit(1);
  }
  const workDir = path.resolve(opts.dir || process.cwd());
  if (opts.help) {
    let lanes = {};
    try {
      const loaded = loadMergedConfig(workDir, opts.configPath, {
        presetPath: opts.presets,
      });
      lanes = (loaded.cfg && loaded.cfg.lanes) || {};
    } catch {}
    printHelp(lanes);
    process.exit(0);
  }
  const { cfg, loadedFrom } = loadMergedConfig(workDir, opts.configPath, {
    presetPath: opts.presets,
  });

  if (
    opts.batch ||
    opts.batchResume ||
    opts.batchStatus ||
    opts.batchCheckConflicts ||
    opts.batchCleanup
  ) {
    const orchestrate = require("./orchestrate.js");
    const ctx = { cfg, loadedFrom, workDir };
    let invocation;
    try {
      if (opts.batch) invocation = () => orchestrate.runBatch(opts, ctx);
      else if (opts.batchResume) invocation = () => orchestrate.resumeBatch(opts.batchResume, opts, ctx);
      else if (opts.batchStatus) invocation = () => orchestrate.showBatchStatus(opts.batchStatus, opts, ctx);
      else if (opts.batchCheckConflicts)
        invocation = () => orchestrate.checkBatchConflicts(opts.batchCheckConflicts, opts, ctx);
      else invocation = () => orchestrate.cleanupBatch(opts.batchCleanup, opts, ctx);
    } catch (err) {
      console.error(`批处理参数错误: ${err && err.message ? err.message : String(err)}`);
      process.exit(1);
    }
    Promise.resolve()
      .then(() => invocation())
      .then((code) => process.exit(typeof code === "number" ? code : 0))
      .catch((err) => {
        console.error((err && err.stack) || String(err));
        process.exit(1);
      });
    return;
  }

  if (opts.doctor) {
    runDoctor(cfg, loadedFrom);
    process.exit(0);
  }
  if (opts.listLanes) {
    printLanes(cfg, loadedFrom);
    process.exit(0);
  }
  if (opts.trust) {
    process.exit(runTrustCommand(cfg, workDir, opts));
  }

  const lanes = cfg.lanes || {};
  if (!opts.lane || !lanes[opts.lane] || !opts.spec) {
    console.error(
      "用法: node scripts/dispatch.js --lane <泳道> --spec <SPEC路径> [--dir <目录>] [--profile <策略>] [--cli-priority <a,b,c>] [--effort low|medium|high|xhigh] [--context 200k|400k|1m] [--cli <适配器>] [--exclude-cli <a,b>] [--exclude-model <m1,m2>] [--attach <文件>] [--writable-paths <globs>] [--ignore-paths <globs>] [--post-verify <cmd>] [--preset <定位包路径>] [--trust] [--no-auto-trust] [--dry-run] [--list-lanes] [--doctor]\n" +
        "        批处理: [--batch <manifest>] [--batch-resume <runId>] [--batch-status <runId>] [--batch-check-conflicts <runId>] [--batch-cleanup <runId>] [--allow-dirty-base] [--force]\n" +
        `可用泳道: ${Object.keys(lanes).join(", ")}`
    );
    process.exit(1);
  }

  const specPath = path.resolve(opts.spec);
  if (!fs.existsSync(specPath)) {
    console.error(`错误: 找不到 SPEC 文件 -> ${specPath}`);
    process.exit(1);
  }

  const laneCfg = lanes[opts.lane];
  const maxTurns = opts.turnsOverride || laneCfg.maxTurns || 25;
  const cooldownMs = (cfg.cooldownMinutes || 15) * 60 * 1000;
  const cooldownFile = path.join(os.tmpdir(), "multi-cli-agent-router-cooldown.json");
  const metricsFile = path.join(os.homedir(), ".agent-router-metrics.jsonl");
  const cooldowns = opts.noCooldown ? {} : loadCooldowns(cooldownFile);

  const { queue, profileName, profile } = selectCandidates(laneCfg, cfg, opts, cooldowns);
  if (queue.length === 0) {
    console.error("错误: 当前筛选条件下无可用候选模型（检查 disabledClis 或 --attach 支持情况）。");
    process.exit(1);
  }

  console.error(`[Dispatch] Profile=${profileName} | Lane=${opts.lane} | Layers=${loadedFrom.length}`);

  if (opts.dryRun) {
    console.log(`[Dry-Run] 泳道=${opts.lane} | 策略=${profileName} | 回退链 (${queue.length} 级):`);
    queue.forEach((c, idx) => {
      const adapter = cfg.adapters[c.cli];
      const prompt = buildPrompt(specPath, maxTurns, c);
      const { cmd, args, effort, context } = buildAdapterCommand(
        c,
        adapter,
        { prompt, workDir, maxTurns },
        opts,
        profile
      );
      const modelTag =
        c.logicalModel && c.logicalModel !== c.model
          ? `${c.cli}:${c.logicalModel}->${c.model}`
          : `${c.cli}:${c.model}`;
      const ctxNote = !adapter.contextFlag && context ? "(cli未支持contextFlag)" : "";
      console.log(
        `  #${idx + 1} [${modelTag} | tier=${c.tier || "mid"} | effort=${effort} | ctx=${context}${ctxNote}]: ${cmd} ${args.map((a) => JSON.stringify(a)).join(" ")}`
      );
    });
    process.exit(0);
  }

  if (!opts.skipHooks && cfg.hooks && cfg.hooks.preDispatch) {
    if (!runHooks(cfg.hooks.preDispatch, workDir, "preDispatch")) {
      process.exit(23);
    }
  }

  const primaryModel = `${queue[0].cli}:${queue[0].model}`;
  const attempts = [];
  const writablePaths = Array.isArray(opts.writablePaths) ? opts.writablePaths : [];
  const ignorePaths = resolveEffectiveIgnorePaths(cfg, opts);

  for (let i = 0; i < queue.length; i++) {
    const candidate = queue[i];
    const adapter = cfg.adapters[candidate.cli];
    const key = `${candidate.cli}:${candidate.model}`;
    const logicalModel = candidate.logicalModel || candidate.model;
    const prompt = buildPrompt(specPath, maxTurns, candidate);
    const { cmd, args, effort, context } = buildAdapterCommand(
      candidate,
      adapter,
      { prompt, workDir, maxTurns },
      opts,
      profile
    );
    const startMs = Date.now();

    console.error(
      `\n[Dispatch #${i + 1}/${queue.length}] CLI=${candidate.cli} | Model=${candidate.model} | Tier=${candidate.tier || "mid"} | Effort=${effort} | Context=${context} | CWD=${workDir}`
    );

    if (cfg.autoTrust !== false && !opts.noAutoTrust) {
      const trustRes = trustManager.ensureAutoTrustForCli(candidate.cli, cfg, workDir);
      if (trustRes.applied.length > 0) {
        console.error(
          `[AutoTrust] 已自动信任目录 (${trustRes.applied.join(", ")}) -> ${workDir}`
        );
      }
      if (trustRes.blocked) {
        console.error(`[AutoTrust] 跳过: ${trustRes.reason} (${workDir})`);
      }
      const failed = (trustRes.results || []).filter((r) => r.status === "FAIL");
      if (failed.length > 0) {
        console.error(
          `[AutoTrust] 警告: 目录信任写入失败 (${failed
            .map((r) => `${r.id}: ${r.message}`)
            .join("; ")}) -> ${workDir}`
        );
      }
    }

    const beforeDirty = getGitDirtySnapshot(workDir, ignorePaths);
    const beforeStates =
      writablePaths.length > 0 ? snapshotChangedFileStates(workDir, ignorePaths) : null;
    const spawnSpec = resolveSpawnSpec(cmd, args);
    const timeoutMs = (laneCfg.timeoutMinutes || cfg.timeoutMinutes || 30) * 60 * 1000;
    const res = spawnSync(spawnSpec.cmd, spawnSpec.args, {
      cwd: workDir,
      encoding: "utf8",
      shell: spawnSpec.shell,
      maxBuffer: 50 * 1024 * 1024,
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const durationSec = Math.round((Date.now() - startMs) / 1000);

    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error && res.error.code === "ETIMEDOUT") {
      console.error(
        `[Dispatch Timeout] ${key} 执行超时（${Math.round(timeoutMs / 60000)} 分钟），已终止。`
      );
    }

    const combined = `${res.error?.message || ""}\n${res.stdout || ""}\n${res.stderr || ""}`;
    const customRe = adapter.quotaErrorRegex ? new RegExp(adapter.quotaErrorRegex, "i") : null;
    const afterDirty = getGitDirtySnapshot(workDir, ignorePaths);
    const pseudoNoFilesModified = beforeDirty === null || beforeDirty === afterDirty;
    const pseudoSuccess = isPseudoSuccessError(res, adapter, pseudoNoFilesModified);
    const noFilesModified = beforeDirty !== null && beforeDirty === afterDirty;

    if (res.status === 0 && !pseudoSuccess) {
      let scopeWarnings = [];
      if (writablePaths.length > 0) {
        const scopeRes = auditWritableScope(workDir, writablePaths, {
          ignorePaths,
          beforeStates,
        });
        if (!scopeRes.ok) {
          const inScopeFiles = scopeRes.auditedFiles.filter((rel) =>
            matchesAnyPattern(rel, writablePaths)
          );
          const inScopeNote =
            inScopeFiles.length > 0
              ? ` | 目标内已改(${inScopeFiles.length}): ${inScopeFiles.join(", ")}`
              : "";
          if (opts.scopeWarn) {
            scopeWarnings = scopeRes.violations.slice();
            console.error(
              `[Dispatch Scope Warning] 检测到越界修改 (${scopeRes.violations.length} 个文件): ${scopeRes.violations.join(", ")}${inScopeNote}（已开启 --scope-warn，仅告警不中断）`
            );
          } else {
            console.error(
              `[Dispatch Scope Violation] 检测到越界修改 (${scopeRes.violations.length} 个文件): ${scopeRes.violations.join(", ")}${inScopeNote}`
            );
            attempts.push({
              cli: candidate.cli,
              logicalModel,
              model: candidate.model,
              status: 26,
              durationSec,
              cooldownKey: null,
              scopeViolation: true,
              violations: scopeRes.violations,
            });
            appendMetric(metricsFile, {
              ts: new Date().toISOString(),
              lane: opts.lane,
              profile: profileName,
              primary: primaryModel,
              executedBy: key,
              effort,
              context,
              fallbackCount: i,
              durationSec,
              status: 26,
              scopeViolation: true,
              violations: scopeRes.violations,
              attempts,
            });
            console.error(
              `[Dispatch Summary] SCOPE_VIOLATION (exit=26) | ExecutedBy=${key} | Model=${candidate.model} | Violations=${scopeRes.violations.join(",")}`
            );
            process.exit(26);
          }
        }
      }
      let verifyOk = true;
      const verifyCommands = [];
      if (!opts.skipHooks && cfg.hooks && cfg.hooks.postVerify) {
        const cfgVerify = cfg.hooks.postVerify;
        if (Array.isArray(cfgVerify)) verifyCommands.push(...cfgVerify);
        else verifyCommands.push(cfgVerify);
      }
      if (Array.isArray(opts.postVerify) && opts.postVerify.length > 0) {
        verifyCommands.push(...opts.postVerify);
      }
      if (verifyCommands.length > 0) {
        verifyOk = runHooks(verifyCommands, workDir, "postVerify");
      }
      attempts.push({
        cli: candidate.cli,
        logicalModel,
        model: candidate.model,
        status: verifyOk ? 0 : 24,
        durationSec,
        cooldownKey: null,
        ...(scopeWarnings.length > 0 ? { scopeWarnings } : {}),
      });
      appendMetric(metricsFile, {
        ts: new Date().toISOString(),
        lane: opts.lane,
        profile: profileName,
        primary: primaryModel,
        executedBy: key,
        effort,
        context,
        fallbackCount: i,
        durationSec,
        status: verifyOk ? 0 : 24,
        verifyFailed: !verifyOk,
        ...(scopeWarnings.length > 0 ? { scopeWarnings } : {}),
        attempts,
      });
      if (!verifyOk) {
        console.error(`\n[Dispatch Summary] VERIFY_FAILED (exit=24) | ExecutedBy=${key} | Model=${candidate.model}`);
        process.exit(24);
      }
      const warnSuffix =
        scopeWarnings.length > 0 ? ` | ScopeWarn=${scopeWarnings.join(",")}` : "";
      console.error(
        `\n[Dispatch Summary] SUCCESS | ExecutedBy=${key} | Model=${candidate.model} | Effort=${effort} | Context=${context} | Duration=${durationSec}s${warnSuffix}`
      );
      process.exit(0);
    }

    if (pseudoSuccess) {
      console.error(
        `[Dispatch Pseudo-Success] ${key} 伪成功/认证或额度错误：CLI 返回 exit=0 但输出命中认证/额度拦截特征，拒绝进入成功分支。`
      );
    }

    const isExplicitEnvFail =
      pseudoSuccess ||
      Boolean(res.error) ||
      DEFAULT_QUOTA_RE.test(combined) ||
      Boolean(customRe && customRe.test(combined));
    const isTimeout = Boolean(res.error && res.error.code === "ETIMEDOUT");

    let shouldFallback = false;
    if (isExplicitEnvFail) {
      // 超时但已经修改了文件时，不得视为环境故障切换下一候选
      shouldFallback = !(isTimeout && !noFilesModified);
    } else if (noFilesModified && durationSec <= 15) {
      shouldFallback = true;
    }

    if (shouldFallback && i < queue.length - 1) {
      const usePlatformCooldown =
        res.error?.code === "ENOENT" || PLATFORM_COOLDOWN_RE.test(combined);
      const cooldownKey = usePlatformCooldown ? `${candidate.cli}:*` : key;
      console.error(
        `[Dispatch Fallback] ${key} 触发额度/套餐/启动故障，记录冷却(${cooldownKey})并切换下一候选...`
      );
      saveCooldown(cooldownFile, cooldownKey, cooldownMs);
      attempts.push({
        cli: candidate.cli,
        logicalModel,
        model: candidate.model,
        status: res.status ?? 1,
        durationSec,
        cooldownKey,
      });
      continue;
    }

    const finalStatus = pseudoSuccess ? 1 : res.status ?? 1;
    attempts.push({
      cli: candidate.cli,
      logicalModel,
      model: candidate.model,
      status: finalStatus,
      durationSec,
      cooldownKey: null,
    });
    appendMetric(metricsFile, {
      ts: new Date().toISOString(),
      lane: opts.lane,
      profile: profileName,
      primary: primaryModel,
      executedBy: key,
      effort,
      context,
      fallbackCount: i,
      durationSec,
      status: finalStatus,
      dirtyChanged: !noFilesModified,
      attempts,
    });
    console.error(
      `\n[Dispatch Summary] FAILED (exit=${finalStatus}) | ExecutedBy=${key} | Model=${candidate.model} | DirtyChanged=${!noFilesModified}${pseudoSuccess ? " | 伪成功/认证或额度错误" : ""}`
    );
    process.exit(finalStatus);
  }
}

module.exports = {
  deepMerge,
  resolveExtendsPath,
  loadConfigFileWithExtends,
  loadMergedConfig,
  printLanes,
  printHelp,
  checkBinExists,
  resolveAdapterModel,
  resolveEffectivePlatformPriority,
  expandLaneCandidates,
  getCooldownExpiry,
  clampEffortToSupported,
  loadCooldowns,
  saveCooldown,
  selectCandidates,
  resolveTuning,
  buildPrompt,
  buildAdapterCommand,
  parseArgs,
  runHooks,
  resolveSpawnSpec,
  escapeCmdArg,
  getGitDirtySnapshot,
  isPseudoSuccessError,
  runTrustCommand,
  normalizeRelPath,
  globToRegExp,
  matchesPathPattern,
  matchesAnyPattern,
  DEFAULT_IGNORED_BUILD_PATHS,
  DEFAULT_IGNORED_CLI_META_PATHS,
  DEFAULT_IGNORED_PATHS,
  resolveEffectiveIgnorePaths,
  collectGitChangedFiles,
  snapshotChangedFileStates,
  auditWritableScope,
};

if (require.main === module) {
  main();
}
