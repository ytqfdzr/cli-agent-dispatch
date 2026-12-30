#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SKILL_DIR = path.resolve(__dirname, "..");
const trustManager = require("./trust-manager.js");
const {
  isPlainObject,
  sleepSync,
  writeJsonAtomic,
  killChildProcessTree,
  checkBinExists,
  escapeCmdArg,
  unwrapNpmCmdShim,
  resolveSpawnSpec,
} = require("./lib/utils.js");
const {
  DEFAULT_QUOTA_RE,
  PLATFORM_COOLDOWN_RE,
  PSEUDO_SUCCESS_RE,
  UNKNOWN_OPTION_RE,
  isStructuredJsonSuccess,
  isStructuredJsonError,
  extractErrorDiagnosticText,
  isPseudoSuccessError,
} = require("./lib/errors.js");
const {
  DEFAULT_METRICS_FILE,
  appendMetric,
  parseSinceDuration,
  readMetrics,
  aggregateMetrics,
  formatMetricsReport,
} = require("./lib/metrics.js");
const TIER_RANK = { free: 0, low: 1, mid: 2, high: 3 };
const EFFORT_DOWNGRADE = { max: "xhigh", xhigh: "high", high: "medium", medium: "low", low: "low" };
const EFFORT_RANK = { off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };
const MIN_OFFLOAD_LINE_THRESHOLD = 300;
const DEFAULT_OFFLOAD_LINE_THRESHOLD = 500;
const DEFAULT_SCOUT_READ_LINES_THRESHOLD = 3000;
const DEFAULT_SCOUT_READ_FILES_THRESHOLD = 5;
const DEFAULT_MAX_BUFFER = 50 * 1024 * 1024;

function resolveOffloadPolicy(cfg) {
  const safeCfg = isPlainObject(cfg) ? cfg : {};
  const rawOffload = Number(safeCfg.offloadLineThreshold);
  const offloadLineThreshold =
    safeCfg.offloadLineThreshold !== null &&
    safeCfg.offloadLineThreshold !== "" &&
    Number.isFinite(rawOffload)
      ? Math.max(MIN_OFFLOAD_LINE_THRESHOLD, Math.floor(rawOffload))
      : DEFAULT_OFFLOAD_LINE_THRESHOLD;
  const rawLines = Number(safeCfg.scoutReadLinesThreshold);
  const rawFiles = Number(safeCfg.scoutReadFilesThreshold);
  const scoutReadLinesThreshold =
    safeCfg.scoutReadLinesThreshold !== null &&
    safeCfg.scoutReadLinesThreshold !== "" &&
    Number.isFinite(rawLines) &&
    rawLines > 0
      ? Math.floor(rawLines)
      : DEFAULT_SCOUT_READ_LINES_THRESHOLD;
  const scoutReadFilesThreshold =
    safeCfg.scoutReadFilesThreshold !== null &&
    safeCfg.scoutReadFilesThreshold !== "" &&
    Number.isFinite(rawFiles) &&
    rawFiles > 0
      ? Math.floor(rawFiles)
      : DEFAULT_SCOUT_READ_FILES_THRESHOLD;
  const policy = { lineThreshold: offloadLineThreshold, scoutReadLinesThreshold, scoutReadFilesThreshold };
  Object.defineProperties(policy, {
    offloadLineThreshold: { value: offloadLineThreshold, enumerable: false },
    codeLineThreshold: { value: offloadLineThreshold, enumerable: false },
  });
  return policy;
}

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
    "--prompt": (v) => (args.prompt = v),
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
    "--idle-timeout": (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`参数 --idle-timeout 必须为非负数字，收到: ${v}`);
      }
      args.idleTimeoutSec = n;
    },
    "--max-fallback-sec": (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(`参数 --max-fallback-sec 必须为非负数字，收到: ${v}`);
      }
      args.maxFallbackSec = n;
    },
    "--batch": (v) => (args.batch = v),
    "--batch-resume": (v) => (args.batchResume = v),
    "--batch-status": (v) => (args.batchStatus = v),
    "--batch-check-conflicts": (v) => (args.batchCheckConflicts = v),
    "--batch-cleanup": (v) => (args.batchCleanup = v),
    "--result-file": (v) => (args.resultFile = v),
    "--since": (v) => (args.since = v),
  };
  const boolFlags = {
    "--help": () => (args.help = true),
    "-h": () => (args.help = true),
    "--no-cooldown": () => (args.noCooldown = true),
    "--skip-hooks": () => (args.skipHooks = true),
    "--dry-run": () => (args.dryRun = true),
    "--no-progress": () => (args.noProgress = true),
    "--list-lanes": () => (args.listLanes = true),
    "--doctor": () => (args.doctor = true),
    "--no-auto-trust": () => (args.noAutoTrust = true),
    "--trust": () => (args.trust = true),
    "--no-default-ignore": () => (args.noDefaultIgnore = true),
    "--scope-warn": () => (args.scopeWarn = true),
    "--allow-dirty-base": () => (args.allowDirtyBase = true),
    "--force": () => (args.force = true),
    "--stats": () => (args.stats = true),
    "--json": () => (args.json = true),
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
  const hasExplicitCliPriority =
    Array.isArray(safeOpts.cliPriority) && safeOpts.cliPriority.length > 0;
  const hasProfilePoolPriority =
    Array.isArray(profile.poolPriority) && profile.poolPriority.length > 0;
  const onlyGlobalCliPriority =
    poolPriority.length > 0 &&
    !hasExplicitCliPriority &&
    !hasProfilePoolPriority &&
    !safeOpts.cliFilter &&
    Array.isArray(safeCfg.cliPriority) &&
    safeCfg.cliPriority.length > 0;
  const indexed = list.map((item, idx) => ({ item, idx }));
  indexed.sort((a, b) => {
    if (onlyGlobalCliPriority) {
      const aFree = a.item.tier === "free";
      const bFree = b.item.tier === "free";
      if (aFree !== bFree) return aFree ? -1 : 1;
    }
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

function buildPrompt(specPath, maxTurns, candidate, opts) {
  let modelTag = "<cli>:<model>";
  if (candidate) {
    modelTag =
      candidate.logicalModel && candidate.logicalModel !== candidate.model
        ? `${candidate.cli}:${candidate.logicalModel}->${candidate.model}`
        : `${candidate.cli}:${candidate.model}`;
  }
  const safeOpts = opts || {};
  const hasPromptText =
    typeof safeOpts.promptText === "string" && safeOpts.promptText.trim().length > 0;
  const cleanInline = (s) => String(s == null ? "" : s).replace(/[\r\n]+/g, " ").trim();
  if (safeOpts.readOnly) {
    const target = hasPromptText
      ? cleanInline(safeOpts.promptText)
      : `侦察任务书 ${cleanInline(specPath) || "<task>"} 及相关代码`;
    return `只读侦察任务：${target}。铁律: 1. 严禁创建、修改或删除任何文件，严禁执行任何写操作与 git commit 或 git push，只允许只读检索、阅读与分析; 2. 必须输出精确的 文件路径:行号 坐标与压缩结论，严禁大段贴源码; 3. 距离 maxTurns (${maxTurns}) 仅剩 5 轮仍未完成时，立刻停止探索并输出已有结论; 4. 最终报告必须明确注明使用的模型型号 (${modelTag})，回复保持精简。`;
  }
  if (hasPromptText) {
    return `请执行以下任务：${cleanInline(safeOpts.promptText)}（优先自行并发读取目标与只读参考源码理清实现细节，同文件多处改动合并写入）。铁律: 1. 严禁修改只读参考文件与越界文件，发现只读契约缺失或类型冲突立即停手; 2. 严禁执行 git commit 或 git push; 3. 累计编译或测试失败达 3 次立即停手输出堆栈，严禁篡改或删除测试断言; 4. 距离 maxTurns (${maxTurns}) 仅剩 5 轮未通过时，立刻停止修复并将进度写入对应 handoff.md（含使用模型型号 ${modelTag}）; 5. 完成后必须运行验收命令，在最终报告中明确注明使用的模型型号 (${modelTag})，并原样贴出完整终端输出与退出码，回复保持精简。`;
  }
  return `严格按照任务书 ${specPath} 执行开发与验收（优先自行并发读取目标与只读参考源码理清实现细节，同文件多处改动合并写入）。铁律: 1. 严禁修改只读参考文件与越界文件，发现只读契约缺失或类型冲突立即停手; 2. 严禁执行 git commit 或 git push; 3. 累计编译或测试失败达 3 次立即停手输出堆栈，严禁篡改或删除测试断言; 4. 距离 maxTurns (${maxTurns}) 仅剩 5 轮未通过时，立刻停止修复并将进度写入对应 handoff.md（含使用模型型号 ${modelTag}）; 5. 完成后必须运行 SPEC 中的验收命令，在最终报告中明确注明使用的模型型号 (${modelTag})，并原样贴出完整终端输出与退出码，回复保持精简。`;
}

function resolveRuntimeStreamArgs(args, adapter, opts) {
  const list = Array.isArray(args) ? args.slice() : [];
  const safeOpts = opts || {};
  const format = adapter && adapter.streamOutputFormat;
  if (safeOpts.noProgress || safeOpts.dryRun || !format) return list;
  const extraArgs = Array.isArray(adapter && adapter.streamExtraArgs)
    ? adapter.streamExtraArgs.filter((a) => typeof a === "string" && a.length > 0)
    : [];
  const out = [];
  let insertAfterIdx = -1;
  for (let i = 0; i < list.length; i++) {
    const cur = list[i];
    const next = list[i + 1];
    if ((cur === "--output-format" || cur === "-o") && next === "json") {
      out.push(cur, format);
      insertAfterIdx = out.length;
      i++;
    } else if (cur === "--output-format=json") {
      out.push(`--output-format=${format}`);
      insertAfterIdx = out.length;
    } else if (cur === "-o=json") {
      out.push(`-o=${format}`);
      insertAfterIdx = out.length;
    } else {
      out.push(cur);
    }
  }
  if (extraArgs.length > 0) {
    const toInsert = extraArgs.filter((flag) => !out.includes(flag));
    if (toInsert.length > 0) {
      if (insertAfterIdx >= 0) {
        out.splice(insertAfterIdx, 0, ...toInsert);
      } else {
        const sepIdx = out.indexOf("--");
        if (sepIdx >= 0) out.splice(sepIdx, 0, ...toInsert);
        else out.push(...toInsert);
      }
    }
  }
  return out;
}

const CJK_FULLWIDTH_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

function estimateTokensFromText(text, customCharsPerToken) {
  if (typeof text !== "string" || text.length === 0) return 0;
  if (Number.isFinite(customCharsPerToken) && customCharsPerToken > 0) {
    return text.length / customCharsPerToken;
  }
  const cjkMatches = text.match(CJK_FULLWIDTH_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  return cjkCount / 1.5 + otherCount / 4;
}

function toFiniteNumber(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function extractUsageNumbers(u) {
  if (!isPlainObject(u)) return {};
  const inputTokens = toFiniteNumber(
    u.input_tokens !== undefined ? u.input_tokens
      : u.inputTokens !== undefined ? u.inputTokens
        : u.prompt_tokens !== undefined ? u.prompt_tokens
          : u.promptTokens !== undefined ? u.promptTokens
            : u.input
  );
  const outputTokens = toFiniteNumber(
    u.output_tokens !== undefined ? u.output_tokens
      : u.outputTokens !== undefined ? u.outputTokens
        : u.completion_tokens !== undefined ? u.completion_tokens
          : u.completionTokens !== undefined ? u.completionTokens
            : u.output !== undefined ? u.output
              : u.reasoning !== undefined ? u.reasoning
                : u.reasoning_tokens !== undefined ? u.reasoning_tokens
                  : u.reasoningTokens
  );
  const out = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  return out;
}

function serializeModelPayload(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (typeof block === "string") {
      out += block;
    } else if (isPlainObject(block)) {
      if (typeof block.text === "string") out += block.text;
      if (typeof block.thinking === "string") out += block.thinking;
      if (typeof block.reasoning === "string") out += block.reasoning;
      if (typeof block.reasoning_content === "string") out += block.reasoning_content;
      const bType = String(block.type || "");
      if (bType === "tool_use" || bType === "function_call" || bType === "tool-call") {
        if (block.input !== undefined) out += serializeModelPayload(block.input);
        else if (block.arguments !== undefined) out += serializeModelPayload(block.arguments);
      }
    }
  }
  return out;
}

function extractDeltaText(container) {
  if (!isPlainObject(container)) return "";
  const d = container.delta;
  if (typeof d === "string" && d) return d;
  if (isPlainObject(d)) {
    if (typeof d.text === "string" && d.text) return d.text;
    if (typeof d.thinking === "string" && d.thinking) return d.thinking;
    if (typeof d.reasoning === "string" && d.reasoning) return d.reasoning;
    if (typeof d.reasoning_content === "string" && d.reasoning_content) return d.reasoning_content;
    if (typeof d.partial_json === "string" && d.partial_json) return d.partial_json;
    if (typeof d.content === "string" && d.content) return d.content;
    if (typeof d.arguments === "string" && d.arguments) return d.arguments;
  }
  if (isPlainObject(container.assistantMessageEvent)) {
    const ame = container.assistantMessageEvent;
    const nestedAme = extractDeltaText(ame);
    if (nestedAme) return nestedAme;
    if (typeof ame.text === "string" && ame.text) return ame.text;
    if (typeof ame.thinking === "string" && ame.thinking) return ame.thinking;
  }
  if (isPlainObject(container.event) && container !== container.event) {
    const nested = extractDeltaText(container.event);
    if (nested) return nested;
  }
  return "";
}

function extractModelUsageTotals(modelUsage) {
  if (!isPlainObject(modelUsage)) return {};
  let sumIn = 0;
  let sumOut = 0;
  let hasIn = false;
  let hasOut = false;
  for (const entry of Object.values(modelUsage)) {
    const u = extractUsageNumbers(entry);
    if (u.inputTokens !== undefined) { sumIn += u.inputTokens; hasIn = true; }
    if (u.outputTokens !== undefined) { sumOut += u.outputTokens; hasOut = true; }
  }
  const out = {};
  if (hasIn) out.inputTokens = sumIn;
  if (hasOut) out.outputTokens = sumOut;
  return out;
}

function extractStreamMetrics(event) {
  let ev = event;
  if (typeof ev === "string") {
    try { ev = JSON.parse(ev); } catch { return null; }
  }
  if (!isPlainObject(ev)) return null;
  const inner = isPlainObject(ev.event) ? ev.event : null;
  const type = String(ev.type || (inner && inner.type) || "");
  const subtype = String(ev.subtype || (inner && inner.subtype) || "");
  const meta = isPlainObject(ev._meta) ? ev._meta : null;
  const sessionCostUsage =
    meta && isPlainObject(meta["codebuddy.ai/sessionCost"]) && isPlainObject(meta["codebuddy.ai/sessionCost"].total)
      ? meta["codebuddy.ai/sessionCost"].total.usage
      : null;
  const turnUsageMeta =
    meta && isPlainObject(meta["codebuddy.ai/turnUsage"]) ? meta["codebuddy.ai/turnUsage"] : null;
  const turnUsage =
    turnUsageMeta && isPlainObject(turnUsageMeta.total) ? turnUsageMeta.total.usage : null;
  const partTokens = isPlainObject(ev.part) && isPlainObject(ev.part.tokens)
    ? ev.part.tokens
    : isPlainObject(ev.tokens) ? ev.tokens : null;

  const usageCandidates = [
    { u: ev.usage, source: "usage" },
    { u: isPlainObject(ev.message) ? ev.message.usage : null, source: "message" },
    { u: isPlainObject(ev.result) ? ev.result.usage : null, source: "result" },
    { u: isPlainObject(ev.response) ? ev.response.usage : null, source: "response" },
    { u: sessionCostUsage, source: "sessionCost" },
    { u: turnUsage, source: "turnUsage" },
    { u: partTokens, source: "partTokens" },
    { u: inner && inner.usage, source: "inner" },
    { u: inner && isPlainObject(inner.message) ? inner.message.usage : null, source: "innerMessage" },
    { u: inner && isPlainObject(inner.delta) ? inner.delta.usage : null, source: "innerDelta" },
    { u: inner && isPlainObject(inner.response) ? inner.response.usage : null, source: "innerResponse" },
  ];
  let tokens = {};
  let usageSource = "";
  for (const item of usageCandidates) {
    const found = extractUsageNumbers(item.u);
    if (found.inputTokens !== undefined || found.outputTokens !== undefined) {
      tokens = found;
      usageSource = item.source;
      break;
    }
  }
  if (
    (tokens.outputTokens === undefined || tokens.outputTokens === 0) &&
    isPlainObject(ev.modelUsage)
  ) {
    const mu = extractModelUsageTotals(ev.modelUsage);
    if (mu.outputTokens !== undefined && mu.outputTokens > 0) {
      tokens = {
        ...(tokens.inputTokens !== undefined && tokens.inputTokens > 0
          ? { inputTokens: tokens.inputTokens }
          : mu.inputTokens !== undefined
            ? { inputTokens: mu.inputTokens }
            : {}),
        outputTokens: mu.outputTokens,
      };
      usageSource = "modelUsage";
    }
  }
  if (
    tokens.inputTokens === undefined &&
    tokens.outputTokens === undefined &&
    (/usage/i.test(type) || /usage/i.test(subtype))
  ) {
    tokens = extractUsageNumbers(ev);
    usageSource = "topLevelUsage";
  }

  let inputTokens = tokens.inputTokens;
  let outputTokens = tokens.outputTokens;
  if (type === "agent_end" && Array.isArray(ev.messages)) {
    let sumIn = 0;
    let sumOut = 0;
    let hasIn = false;
    let hasOut = false;
    for (const msg of ev.messages) {
      const mu = isPlainObject(msg) ? extractUsageNumbers(msg.usage) : {};
      if (mu.inputTokens !== undefined) { sumIn += mu.inputTokens; hasIn = true; }
      if (mu.outputTokens !== undefined) { sumOut += mu.outputTokens; hasOut = true; }
    }
    if (hasIn) inputTokens = sumIn;
    if (hasOut) outputTokens = sumOut;
  }

  const deltaText =
    extractDeltaText(ev) ||
    (inner ? extractDeltaText(inner) : "") ||
    (isPlainObject(ev.part) && typeof ev.part.delta === "string" ? ev.part.delta : "") ||
    (type.includes("delta") && typeof ev.text === "string" ? ev.text : "") ||
    (inner && typeof inner.text === "string" && String(inner.type || "").includes("delta") ? inner.text : "");

  const isUserEvent =
    type === "user" ||
    (isPlainObject(ev.message) && ev.message.role === "user") ||
    (inner && isPlainObject(inner.message) && inner.message.role === "user");

  let messageText = "";
  if (!isUserEvent) {
    if (isPlainObject(ev.message)) messageText = extractContentText(ev.message.content);
    if (!messageText && Array.isArray(ev.content)) messageText = extractContentText(ev.content);
    if (!messageText && inner && isPlainObject(inner.message)) messageText = extractContentText(inner.message.content);
  }
  if (!messageText && isPlainObject(ev.part)) {
    const partType = String(ev.part.type || type || "");
    if (partType === "text" || partType === "reasoning" || type === "text" || type === "reasoning") {
      if (typeof ev.part.text === "string") messageText += ev.part.text;
      if (typeof ev.part.reasoning === "string") messageText += ev.part.reasoning;
    } else if (
      (partType === "tool" || partType === "tool_use" || partType === "tool-invocation") &&
      isPlainObject(ev.part.state) &&
      ev.part.state.input !== undefined
    ) {
      messageText += serializeModelPayload(ev.part.state.input);
    }
  }
  if (!messageText && isPlainObject(ev.item) && type === "item.completed") {
    const itemType = String(ev.item.type || "");
    if (itemType !== "command_execution" && itemType !== "tool_result") {
      if (typeof ev.item.text === "string") messageText += ev.item.text;
      if (Array.isArray(ev.item.content)) messageText += extractContentText(ev.item.content);
      if (ev.item.arguments !== undefined) messageText += serializeModelPayload(ev.item.arguments);
    }
  }
  if (!messageText && type === "result") {
    if (typeof ev.result === "string") messageText = ev.result;
    else if (isPlainObject(ev.result) && typeof ev.result.content === "string") messageText = ev.result.content;
    else if (typeof ev.finalText === "string") messageText = ev.finalText;
  }

  const turns = toFiniteNumber(
    ev.num_turns !== undefined ? ev.num_turns
      : ev.numTurns !== undefined ? ev.numTurns
        : ev.turns !== undefined ? ev.turns
          : inner ? (inner.num_turns !== undefined ? inner.num_turns : inner.numTurns) : undefined
  );

  const isSessionUsageUpdate =
    usageSource === "sessionCost" ||
    type === "usage_update" ||
    type.includes("usage_update");
  const mode =
    type === "result" || type === "agent_end"
      ? "total"
      : type === "turn.completed" || partTokens
        ? "step"
        : isSessionUsageUpdate
          ? "cumulative"
          : "message";

  const messageId = String(
    ev.message_id ||
      ev._messageId ||
      (isPlainObject(ev.message) && ev.message.id) ||
      (inner && isPlainObject(inner.message) && inner.message.id) ||
      (turnUsageMeta && isPlainObject(turnUsageMeta.stage) && turnUsageMeta.stage.messageId) ||
      ""
  );
  const eventId = String(ev.uuid || "");

  const out = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (turns !== undefined) out.turns = turns;
  const text = deltaText || messageText;
  if (text) out.text = text;
  Object.defineProperties(out, {
    deltaText: { value: deltaText, enumerable: false },
    messageText: { value: messageText, enumerable: false },
    mode: { value: mode, enumerable: false },
    type: { value: type, enumerable: false },
    subtype: { value: subtype, enumerable: false },
    messageId: { value: messageId, enumerable: false },
    eventId: { value: eventId, enumerable: false },
  });
  if (Object.keys(out).length === 0) return null;
  return out;
}

function createSpeedTracker(meta) {
  const opts = isPlainObject(meta) ? meta : typeof meta === "string" ? { label: meta } : {};
  const nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
  const startMs = Number.isFinite(opts.startMs) ? opts.startMs : nowFn();
  const customCharsPerToken =
    Number.isFinite(opts.charsPerToken) && opts.charsPerToken > 0 ? opts.charsPerToken : null;
  const stream = opts.stream || opts.stderr || process.stderr;
  const writeOut =
    typeof opts.writeProgress === "function"
      ? opts.writeProgress
      : (s) => { if (stream && typeof stream.write === "function") stream.write(s); };
  const isTTY = opts.isTTY !== undefined ? Boolean(opts.isTTY) : Boolean(stream && stream.isTTY);
  const noProgress = Boolean(opts.noProgress);
  const label = opts.label || "";

  let lineBuf = Buffer.alloc(0);
  let bytes = 0;
  const seenEventIds = new Set();
  const msgEstById = new Map();
  let unkeyedDeltaTokens = 0;
  let unkeyedBlockTokens = 0;
  let resultFallbackTokens = 0;

  const msgUsageById = new Map();
  let unkeyedAccInput = 0;
  let unkeyedAccOutput = 0;
  let hasAccInput = false;
  let hasAccOutput = false;
  let cumInput = 0;
  let cumOutput = 0;
  let hasCumInput = false;
  let hasCumOutput = false;
  let reportedInput = null;
  let reportedOutput = null;
  let turnCount = 0;
  let turnsFromEvent = false;
  const seenAssistantTurnIds = new Set();
  let firstOutputAt = null;
  let prevDeltaAt = null;
  let prevDeltaMsgId = null;
  let activeStreamMs = 0;
  let activeStreamTokens = 0;
  const STREAM_BURST_MAX_GAP_MS = 2000;
  const STREAM_MIN_WINDOW_MS = 200;
  let lastProgressAt = -Infinity;
  let ttyLineOpen = false;
  let timer = null;
  let finished = false;

  const sumMsgUsage = (field) => {
    let total = 0;
    for (const entry of msgUsageById.values()) total += entry[field];
    return total;
  };
  const currentAccInput = () => unkeyedAccInput + sumMsgUsage("in");
  const currentAccOutput = () => unkeyedAccOutput + sumMsgUsage("out");
  const currentInput = () => {
    if (reportedInput !== null && reportedInput > 0) return reportedInput;
    const acc = hasAccInput ? currentAccInput() : 0;
    const cum = hasCumInput ? cumInput : 0;
    const best = Math.max(acc, cum);
    if (best > 0) return best;
    return reportedInput !== null ? reportedInput : 0;
  };
  const currentOutput = () => {
    if (reportedOutput !== null && reportedOutput > 0) return reportedOutput;
    const acc = hasAccOutput ? currentAccOutput() : 0;
    const cum = hasCumOutput ? cumOutput : 0;
    const best = Math.max(acc, cum);
    if (best > 0) return best;
    return reportedOutput !== null ? reportedOutput : 0;
  };
  const currentEstimatedTokens = () => {
    let total = 0;
    for (const entry of msgEstById.values()) {
      total += Math.max(entry.deltaTokens, entry.blockTokens);
    }
    total += Math.max(unkeyedDeltaTokens, unkeyedBlockTokens);
    if (total === 0 && resultFallbackTokens > 0) return resultFallbackTokens;
    return total;
  };

  function applyEvent(ev) {
    const m = extractStreamMetrics(ev);
    if (!m) return null;
    const mode = m.mode || "message";
    const msgId = m.messageId || "";
    const evId = m.eventId || "";

    if (m.inputTokens !== undefined) {
      if (mode === "total") {
        if (m.inputTokens > 0 || reportedInput === null) reportedInput = m.inputTokens;
      } else if (mode === "cumulative") {
        cumInput = Math.max(cumInput, m.inputTokens);
        hasCumInput = true;
      } else if (mode === "message" && msgId) {
        const entry = msgUsageById.get(msgId) || { in: 0, out: 0 };
        entry.in = Math.max(entry.in, m.inputTokens);
        msgUsageById.set(msgId, entry);
        hasAccInput = true;
      } else {
        unkeyedAccInput += m.inputTokens;
        hasAccInput = true;
      }
    }
    if (m.outputTokens !== undefined) {
      if (mode === "total") {
        if (m.outputTokens > 0 || reportedOutput === null) reportedOutput = m.outputTokens;
      } else if (mode === "cumulative") {
        cumOutput = Math.max(cumOutput, m.outputTokens);
        hasCumOutput = true;
      } else if (mode === "message" && msgId) {
        const entry = msgUsageById.get(msgId) || { in: 0, out: 0 };
        entry.out = Math.max(entry.out, m.outputTokens);
        msgUsageById.set(msgId, entry);
        hasAccOutput = true;
      } else {
        unkeyedAccOutput += m.outputTokens;
        hasAccOutput = true;
      }
    }

    const isDupEvent = Boolean(evId && seenEventIds.has(evId));
    if (evId) seenEventIds.add(evId);
    const evNow = nowFn();
    if (
      firstOutputAt === null &&
      ((m.outputTokens !== undefined && m.outputTokens > 0) || Boolean(m.deltaText) || Boolean(m.messageText))
    ) {
      firstOutputAt = evNow;
    }
    if (!isDupEvent) {
      if (m.deltaText) {
        const est = estimateTokensFromText(m.deltaText, customCharsPerToken);
        if (msgId) {
          const entry = msgEstById.get(msgId) || { deltaTokens: 0, blockTokens: 0 };
          entry.deltaTokens += est;
          msgEstById.set(msgId, entry);
        } else {
          unkeyedDeltaTokens += est;
        }
        const sameBurst =
          prevDeltaAt !== null &&
          (msgId === prevDeltaMsgId || (!msgId && !prevDeltaMsgId));
        if (sameBurst) {
          const dt = evNow - prevDeltaAt;
          if (dt > 0 && dt <= STREAM_BURST_MAX_GAP_MS) {
            activeStreamMs += dt;
            activeStreamTokens += est;
          }
        }
        prevDeltaAt = evNow;
        prevDeltaMsgId = msgId;
      } else if (m.messageText) {
        const est = estimateTokensFromText(m.messageText, customCharsPerToken);
        if (m.type === "result") {
          resultFallbackTokens = Math.max(resultFallbackTokens, est);
        } else if (msgId) {
          const entry = msgEstById.get(msgId) || { deltaTokens: 0, blockTokens: 0 };
          entry.blockTokens += est;
          msgEstById.set(msgId, entry);
        } else {
          unkeyedBlockTokens += est;
        }
      }
    }

    if (m.turns !== undefined) {
      turnCount = m.turns;
      turnsFromEvent = true;
    } else if (!turnsFromEvent) {
      if (m.type === "turn.completed") {
        turnCount += 1;
      } else if (m.type === "assistant") {
        if (msgId) {
          if (!seenAssistantTurnIds.has(msgId)) {
            seenAssistantTurnIds.add(msgId);
            turnCount += 1;
          }
        } else {
          turnCount += 1;
        }
      }
    }
    return m;
  }

  function processLine(raw) {
    const line = String(raw || "").trim();
    if (!line) return null;
    try {
      return applyEvent(JSON.parse(line));
    } catch {
      return null;
    }
  }

  function compute() {
    const elapsedSec = Math.max(0.001, (nowFn() - startMs) / 1000);
    const inputTokens = currentInput();
    const outputTokens = currentOutput();
    const rawEstTokens = currentEstimatedTokens();
    const estOutputTokens = Math.round(rawEstTokens);
    let tokensPerSec = 0;
    let speedLabel = "";
    let speedMode = finished ? "none" : "pending";
    if (outputTokens > 0) {
      tokensPerSec = Number((outputTokens / elapsedSec).toFixed(1));
      speedLabel = `${tokensPerSec.toFixed(1)} token/s`;
      speedMode = "measured";
    } else if (rawEstTokens > 0) {
      tokensPerSec = Number((rawEstTokens / elapsedSec).toFixed(1));
      speedLabel = `~${tokensPerSec.toFixed(1)} token/s`;
      speedMode = "estimated";
    } else if (finished) {
      tokensPerSec = 0;
      speedLabel = "0.0 token/s";
      speedMode = "none";
    } else {
      tokensPerSec = 0;
      speedLabel = "-- token/s";
      speedMode = "pending";
    }
    const ttftSec =
      firstOutputAt !== null
        ? Number((Math.max(0, firstOutputAt - startMs) / 1000).toFixed(2))
        : null;
    const streamTokensPerSec =
      activeStreamMs >= STREAM_MIN_WINDOW_MS && activeStreamTokens > 0
        ? Number((activeStreamTokens / (activeStreamMs / 1000)).toFixed(1))
        : 0;
    return {
      inputTokens,
      outputTokens,
      estOutputTokens,
      turns: turnCount,
      tokensPerSec,
      streamTokensPerSec,
      ttftSec,
      speedLabel,
      speedMode,
      bytes,
      durationSec: elapsedSec,
    };
  }

  function progressText() {
    const s = compute();
    const tag = label ? `${label} | ` : "";
    const outDisplay =
      s.outputTokens > 0
        ? String(s.outputTokens)
        : s.estOutputTokens > 0
          ? `~${s.estOutputTokens}`
          : "0";
    return `[Dispatch Progress] ${tag}OutTokens=${outDisplay} | Speed=${s.speedLabel} | Elapsed=${s.durationSec.toFixed(1)}s`;
  }

  function tick(force = false) {
    if (noProgress || finished) return;
    const now = nowFn();
    const interval = isTTY ? 1000 : 10000;
    if (!force && lastProgressAt !== -Infinity && now - lastProgressAt < interval) return;
    lastProgressAt = now;
    if (isTTY) {
      writeOut(`\r${progressText()}`);
      ttyLineOpen = true;
    } else {
      writeOut(`${progressText()}\n`);
    }
  }

  function closeProgressLine() {
    if (ttyLineOpen) {
      writeOut("\n");
      ttyLineOpen = false;
    }
  }

  const api = {
    push(chunk) {
      if (chunk === null || chunk === undefined || finished) return compute();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      bytes += buf.length;
      lineBuf = lineBuf.length > 0 ? Buffer.concat([lineBuf, buf]) : buf;
      let nl;
      while ((nl = lineBuf.indexOf(10)) !== -1) {
        const lineText = lineBuf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
        lineBuf = lineBuf.subarray(nl + 1);
        processLine(lineText);
      }
      tick(false);
      return compute();
    },
    pushLine(line) {
      const raw = String(line || "");
      bytes += Buffer.byteLength(raw, "utf8") + 1;
      processLine(raw);
      return compute();
    },
    tick,
    start() {
      if (timer || noProgress || finished) return;
      timer = setInterval(() => tick(false), isTTY ? 1000 : 2000);
      if (timer && typeof timer.unref === "function") timer.unref();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      closeProgressLine();
    },
    finish() {
      if (finished) return compute();
      if (lineBuf.length > 0) processLine(lineBuf.toString("utf8"));
      lineBuf = Buffer.alloc(0);
      finished = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      closeProgressLine();
      return compute();
    },
    getSummary: compute,
    snapshot: compute,
    summary: compute,
  };
  api.feed = api.push;
  api.write = api.push;
  api.update = api.push;
  api.end = api.finish;
  api.getMetrics = compute;
  api.processLine = (line) => {
    const raw = String(line || "");
    bytes += Buffer.byteLength(raw, "utf8");
    const m = processLine(raw);
    return m || compute();
  };
  Object.defineProperties(api, {
    inputTokens: { get: currentInput },
    outputTokens: { get: currentOutput },
    tokensPerSec: { get: () => compute().tokensPerSec },
    speedLabel: { get: () => compute().speedLabel },
  });
  return api;
}

function runAdapterAsync(spawnSpec, execOpts) {
  const spec = spawnSpec || {};
  const opts = execOpts || {};
  const maxBuffer = Number.isFinite(opts.maxBuffer) && opts.maxBuffer > 0
    ? opts.maxBuffer
    : DEFAULT_MAX_BUFFER;
  const cmd = spec.cmd || spec.command;
  const args = Array.isArray(spec.args) ? spec.args : [];
  const shell = spec.shell !== undefined ? Boolean(spec.shell) : Boolean(opts.shell);
  const timeoutMs = Number(opts.timeoutMs);
  const idleTimeoutMs = Number(opts.idleTimeoutMs);
  const abortSignal = opts.signal && typeof opts.signal === "object" ? opts.signal : null;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    if (abortSignal && abortSignal.aborted) {
      const abortErr = new Error("Process aborted");
      abortErr.code = "ABORT_ERR";
      resolve({
        status: null,
        signal: null,
        stdout: "",
        stderr: "",
        error: abortErr,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env || process.env,
        shell,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
        detached: process.platform !== "win32",
      });
    } catch (err) {
      resolve({
        status: null,
        signal: null,
        stdout: "",
        stderr: "",
        error: err,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let spawnError = null;
    let timeoutError = null;
    let stallError = null;
    let abortError = null;
    let bufferError = null;
    let timer = null;
    let idleTimer = null;

    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armIdleTimer = () => {
      clearIdleTimer();
      if (settled) return;
      if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        if (settled) return;
        stallError = new Error(`Process stalled: no output for ${idleTimeoutMs}ms`);
        stallError.code = "ESTALLED";
        killChildProcessTree(child);
        try {
          child.kill("SIGKILL");
        } catch {}
      }, idleTimeoutMs);
    };

    const onAbort = () => {
      if (settled) return;
      abortError = new Error("Process aborted");
      abortError.code = "ABORT_ERR";
      killChildProcessTree(child);
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(null, null);
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearIdleTimer();
      if (abortSignal && typeof abortSignal.removeEventListener === "function") {
        try {
          abortSignal.removeEventListener("abort", onAbort);
        } catch {}
      }
    };

    const finish = (code, signalName) => {
      if (settled) return;
      settled = true;
      cleanup();
      const error = stallError || timeoutError || bufferError || abortError || spawnError || undefined;
      const status =
        stallError || timeoutError || bufferError || abortError
          ? null
          : typeof code === "number"
            ? code
            : null;
      resolve({
        status,
        signal: signalName || null,
        stdout,
        stderr,
        ...(error ? { error } : {}),
        durationMs: Date.now() - startedAt,
      });
    };

    if (abortSignal && typeof abortSignal.addEventListener === "function") {
      abortSignal.addEventListener("abort", onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timeoutError = new Error(`Process timed out after ${timeoutMs}ms`);
        timeoutError.code = "ETIMEDOUT";
        clearIdleTimer();
        killChildProcessTree(child);
        try { child.kill("SIGKILL"); } catch {}
      }, timeoutMs);
    }
    armIdleTimer();

    child.stdout.on("data", (chunk) => {
      armIdleTimer();
      const text = chunk.toString("utf8");
      outBytes += chunk.length;
      if (outBytes + errBytes <= maxBuffer) stdout += text;
      else if (!bufferError) {
        bufferError = new Error(`maxBuffer exceeded (${maxBuffer} bytes)`);
        bufferError.code = "ENOBUFS";
        killChildProcessTree(child);
      }
      if (typeof opts.onStdout === "function") {
        try { opts.onStdout(text, chunk); } catch {}
      }
    });

    child.stderr.on("data", (chunk) => {
      armIdleTimer();
      const text = chunk.toString("utf8");
      errBytes += chunk.length;
      if (outBytes + errBytes <= maxBuffer) stderr += text;
      else if (!bufferError) {
        bufferError = new Error(`maxBuffer exceeded (${maxBuffer} bytes)`);
        bufferError.code = "ENOBUFS";
        killChildProcessTree(child);
      }
      if (typeof opts.onStderr === "function") {
        try { opts.onStderr(text, chunk); } catch {}
      }
    });

    child.on("error", (err) => {
      spawnError = spawnError || err;
      finish(null, null);
    });
    child.on("close", (code, signalName) => {
      finish(code, signalName);
    });
  });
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

function getWorkspaceSessionFilePath(workDir) {
  const normalized = path.resolve(String(workDir || process.cwd()));
  const key =
    process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(normalized)
      ? normalized.toLowerCase()
      : normalized;
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  return path.join(os.tmpdir(), "agent-router-active", `${hash}.json`);
}

const LOCAL_WORKSPACE_SESSION_IDS = new Set();

function readWorkspaceSessionsRaw(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(parsed)) return parsed;
    if (isPlainObject(parsed) && Array.isArray(parsed.sessions)) return parsed.sessions;
    return [];
  } catch {
    return [];
  }
}

function normalizeWorkspaceSessions(rawSessions) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(rawSessions) ? rawSessions : []) {
    if (!isPlainObject(item)) continue;
    const pid = Number(item.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!trustManager.isProcessAlive(pid)) continue;
    const id = typeof item.id === "string" && item.id ? item.id : `${pid}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const writablePaths = Array.isArray(item.writablePaths)
      ? item.writablePaths.filter((p) => typeof p === "string" && p.trim()).map((p) => String(p).trim())
      : [];
    out.push({
      id,
      pid,
      writablePaths,
      startedAt: item.startedAt || null,
    });
  }
  return out;
}

function updateWorkspaceSessions(workDir, mutator) {
  const filePath = getWorkspaceSessionFilePath(workDir);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {}
  let result = [];
  let dirty = false;
  try {
    trustManager.withFileLock(filePath, () => {
      const raw = readWorkspaceSessionsRaw(filePath);
      const live = normalizeWorkspaceSessions(raw);
      if (live.length !== raw.length) dirty = true;
      const next = mutator(live);
      if (Array.isArray(next)) {
        dirty = true;
        result = next;
      } else {
        result = live;
      }
      if (dirty) {
        if (result.length === 0) {
          try {
            fs.rmSync(filePath, { force: true });
          } catch {}
        } else {
          writeJsonAtomic(filePath, result);
        }
      }
    });
  } catch {
    result = [];
  }
  return result;
}

function registerWorkspaceSession(workDir, writablePaths, options = {}) {
  let pathsArg = writablePaths;
  let opts = isPlainObject(options) ? options : {};
  if (isPlainObject(writablePaths) && !Array.isArray(writablePaths)) {
    opts = writablePaths;
    pathsArg = opts.writablePaths || opts.paths || [];
  }
  const patterns = Array.isArray(pathsArg)
    ? pathsArg.filter((p) => typeof p === "string" && p.trim()).map((p) => String(p).trim())
    : [];
  const pid = Number.isInteger(Number(opts.pid)) && Number(opts.pid) > 0 ? Number(opts.pid) : process.pid;
  const id =
    typeof opts.sessionId === "string" && opts.sessionId
      ? opts.sessionId
      : typeof opts.id === "string" && opts.id
        ? opts.id
        : `${pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const record = {
    id,
    pid,
    writablePaths: patterns,
    startedAt: new Date().toISOString(),
  };
  updateWorkspaceSessions(workDir, (sessions) => {
    const filtered = sessions.filter((s) => s.id !== id);
    filtered.push(record);
    return filtered;
  });
  if (pid === process.pid) LOCAL_WORKSPACE_SESSION_IDS.add(id);
  return id;
}

function unregisterWorkspaceSession(workDir, sessionIdOrPid) {
  let removed = 0;
  const target =
    isPlainObject(sessionIdOrPid)
      ? sessionIdOrPid.sessionId || sessionIdOrPid.id
      : sessionIdOrPid;
  updateWorkspaceSessions(workDir, (sessions) => {
    const next = sessions.filter((s) => {
      let match = false;
      if (target === undefined || target === null) {
        match = s.pid === process.pid && LOCAL_WORKSPACE_SESSION_IDS.has(s.id);
      } else if (typeof target === "string") {
        match = s.id === target || String(s.pid) === target;
      } else if (typeof target === "number") {
        match = s.pid === target;
      }
      if (match) {
        removed++;
        if (s.pid === process.pid) LOCAL_WORKSPACE_SESSION_IDS.delete(s.id);
      }
      return !match;
    });
    return next;
  });
  return removed;
}

function getSiblingActiveWritablePaths(workDir, options) {
  const opts = isPlainObject(options) ? options : {};
  const explicitPid =
    typeof options === "number"
      ? options
      : Number.isInteger(Number(opts.pid)) && Number(opts.pid) > 0
        ? Number(opts.pid)
        : null;
  const explicitId =
    typeof options === "string"
      ? options
      : typeof opts.sessionId === "string"
        ? opts.sessionId
        : typeof opts.id === "string"
          ? opts.id
          : null;
  const includeSelf = opts.includeSelf === true;
  const sessions = updateWorkspaceSessions(workDir, () => null);
  const patterns = [];
  const seen = new Set();
  for (const session of sessions) {
    if (explicitId && session.id === explicitId) continue;
    if (explicitPid !== null && session.pid === explicitPid) continue;
    if (!includeSelf) {
      if (LOCAL_WORKSPACE_SESSION_IDS.has(session.id)) continue;
      if (session.pid === process.pid && LOCAL_WORKSPACE_SESSION_IDS.size > 0) {
        const hasLocal = sessions.some((s) => LOCAL_WORKSPACE_SESSION_IDS.has(s.id));
        if (hasLocal && session.pid === process.pid) continue;
      }
    }
    for (const p of session.writablePaths || []) {
      if (seen.has(p)) continue;
      seen.add(p);
      patterns.push(p);
    }
  }
  return patterns;
}

function patternBaseDir(pattern) {
  const norm = normalizeRelPath(pattern);
  if (!norm) return "";
  const segs = norm.split("/");
  const base = [];
  for (const seg of segs) {
    if (/[*?\[\]{}]/.test(seg)) break;
    base.push(seg);
  }
  return base.join("/");
}

function writablePatternsOverlap(patternsA, patternsB) {
  const listA = Array.isArray(patternsA) ? patternsA : [];
  const listB = Array.isArray(patternsB) ? patternsB : [];
  const normalizeList = (list) =>
    list
      .filter((p) => typeof p === "string")
      .map((p) => normalizeRelPath(p))
      .filter(Boolean);
  const aList = normalizeList(listA);
  const bList = normalizeList(listB);
  for (const a of aList) {
    for (const b of bList) {
      if (a === b) return true;
      const aHasWild = /[*?\[\]{}]/.test(a);
      const bHasWild = /[*?\[\]{}]/.test(b);
      if (!aHasWild && !bHasWild) {
        if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
        continue;
      }
      if (!aHasWild && matchesPathPattern(a, b)) return true;
      if (!bHasWild && matchesPathPattern(b, a)) return true;
      const baseA = patternBaseDir(a);
      const baseB = patternBaseDir(b);
      if (baseA === baseB) return true;
      if (baseA && baseB && (baseA.startsWith(`${baseB}/`) || baseB.startsWith(`${baseA}/`))) {
        return true;
      }
    }
  }
  return false;
}

function auditWritableScope(cwd, writablePaths, opts = {}) {
  const baseIgnore = Array.isArray(opts && opts.ignorePaths) ? opts.ignorePaths : [];
  const siblingAtStart =
    opts && Array.isArray(opts.siblingWritablePaths) ? opts.siblingWritablePaths : [];
  let siblingAtEnd = [];
  try {
    siblingAtEnd = getSiblingActiveWritablePaths(cwd);
  } catch {}
  const mergedIgnore = [];
  const seenIgnore = new Set();
  for (const raw of [...baseIgnore, ...siblingAtStart, ...siblingAtEnd]) {
    if (typeof raw !== "string") continue;
    const norm = normalizeRelPath(raw);
    if (!norm || seenIgnore.has(norm)) continue;
    seenIgnore.add(norm);
    mergedIgnore.push(norm);
  }
  const ignorePaths = mergedIgnore;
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
  const result = {
    ok: violations.length === 0,
    auditedFiles,
    ignoredFiles,
    violations,
  };
  if (violations.length > 0) {
    const inScopeFiles = auditedFiles.filter((rel) => matchesAnyPattern(rel, writablePaths));
    if (inScopeFiles.length > 0) {
      result.inScopeFiles = inScopeFiles;
      result.hint =
        `[Dispatch Scope Hint] 真越界且目标内文件已改动(${inScopeFiles.length})；` +
        "如为共享工作区并行派单，请加 --scope-warn 降级为告警，并禁止同期在同仓库并行修改（建议改用独立 git worktree）。";
    }
  }
  return result;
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
  const offloadPolicy = resolveOffloadPolicy(cfg);
  console.log(
    `Offload Policy: code >= ${offloadPolicy.lineThreshold} lines (min ${MIN_OFFLOAD_LINE_THRESHOLD}) | scout read >= ${offloadPolicy.scoutReadLinesThreshold} lines or >= ${offloadPolicy.scoutReadFilesThreshold} files`
  );
  console.log("");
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
    "  node scripts/dispatch.js --lane <泳道> (--spec <SPEC路径> | --prompt <text>) [选项]",
    "  node scripts/dispatch.js --batch <manifest.json> [--dry-run] [--allow-dirty-base]",
    "",
    "核心派单选项:",
    "  --lane <name>            目标泳道（必填，见 --list-lanes）",
    "  --spec <path>            任务书路径（与 --prompt 二选一，建议 40–80 行 / ≤ 4 KB）",
    "  --prompt <text>          直接传入任务文本（与 --spec 二选一；scout 等只读泳道自动生成只读侦察指令）",
    "  --no-progress            关闭运行中 stderr 实时速度进度输出（同时保留基础 json 输出格式）",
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
    "  --idle-timeout <sec>     空闲早断超时秒数（0 禁用，默认 120）",
    "  --max-fallback-sec <sec> 回退总时长预算秒数（0 禁用，默认 360）",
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
    "  --result-file <path>     将终态结构化结果原子写入 JSON 文件",
    "  --stats [--since <dur>]  聚合 ~/.agent-router-metrics.jsonl 指标（--json 输出 JSON，支持 24h/7d/30m/1w）",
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

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误: ${err.message}`);
    return 1;
  }
  const workDir = path.resolve(opts.dir || process.cwd());
  const resultFile = opts.resultFile ? path.resolve(opts.resultFile) : null;
  const resultBase = {
    schemaVersion: 1,
    ok: false,
    exitCode: null,
    lane: opts.lane || null,
    profile: null,
    cli: null,
    logicalModel: null,
    model: null,
    executedBy: null,
    effort: null,
    context: null,
    durationSec: 0,
    dirtyChanged: false,
    fallbackCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    speedTokPerSec: 0,
    speedMode: null,
    reason: null,
    attempts: [],
  };
  const writeResult = (fields) => {
    if (!resultFile) return;
    const payload = { ...resultBase, ...(fields || {}) };
    payload.schemaVersion = 1;
    payload.ok = payload.exitCode === 0;
    if (!Array.isArray(payload.attempts)) payload.attempts = [];
    try {
      writeJsonAtomic(resultFile, payload);
    } catch (err) {
      console.error(
        `[Dispatch Result] 写入失败: ${err && err.message ? err.message : String(err)}`
      );
    }
  };

  if (opts.stats) {
    let sinceMs = null;
    if (opts.since !== undefined) {
      sinceMs = parseSinceDuration(opts.since);
      if (sinceMs === null) {
        console.error(`参数错误: 无效的 --since 时长: ${opts.since}`);
        writeResult({ exitCode: 1, reason: "invalid_since" });
        return 1;
      }
    }
    const records = readMetrics(DEFAULT_METRICS_FILE, sinceMs === null ? {} : { since: sinceMs });
    const summary = aggregateMetrics(records);
    if (opts.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(formatMetricsReport(summary));
    writeResult({ exitCode: 0, reason: "stats" });
    return 0;
  }

  if (opts.help) {
    let lanes = {};
    try {
      const loaded = loadMergedConfig(workDir, opts.configPath, {
        presetPath: opts.presets,
      });
      lanes = (loaded.cfg && loaded.cfg.lanes) || {};
    } catch {}
    printHelp(lanes);
    writeResult({ exitCode: 0, reason: "help" });
    return 0;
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
    try {
      let code;
      if (opts.batch) code = await orchestrate.runBatch(opts, ctx);
      else if (opts.batchResume) code = await orchestrate.resumeBatch(opts.batchResume, opts, ctx);
      else if (opts.batchStatus) code = await orchestrate.showBatchStatus(opts.batchStatus, opts, ctx);
      else if (opts.batchCheckConflicts)
        code = await orchestrate.checkBatchConflicts(opts.batchCheckConflicts, opts, ctx);
      else code = await orchestrate.cleanupBatch(opts.batchCleanup, opts, ctx);
      const exitCode = typeof code === "number" ? code : 0;
      writeResult({ exitCode, reason: "batch" });
      return exitCode;
    } catch (err) {
      console.error((err && err.stack) || String(err));
      writeResult({ exitCode: 1, reason: "batch_error" });
      return 1;
    }
  }

  if (opts.doctor) {
    runDoctor(cfg, loadedFrom);
    writeResult({ exitCode: 0, reason: "doctor" });
    return 0;
  }
  if (opts.listLanes) {
    printLanes(cfg, loadedFrom);
    writeResult({ exitCode: 0, reason: "list_lanes" });
    return 0;
  }
  if (opts.trust) {
    const exitCode = runTrustCommand(cfg, workDir, opts);
    writeResult({ exitCode, reason: "trust" });
    return exitCode;
  }

  const lanes = cfg.lanes || {};
  if (!opts.lane || !lanes[opts.lane] || (!opts.spec && !opts.prompt)) {
    console.error(
      "用法: node scripts/dispatch.js --lane <泳道> (--spec <SPEC路径> | --prompt <任务文本>) [--dir <目录>] [--profile <策略>] [--cli-priority <a,b,c>] [--effort low|medium|high|xhigh] [--context 200k|400k|1m] [--cli <适配器>] [--exclude-cli <a,b>] [--exclude-model <m1,m2>] [--attach <文件>] [--writable-paths <globs>] [--ignore-paths <globs>] [--post-verify <cmd>] [--preset <定位包路径>] [--no-progress] [--trust] [--no-auto-trust] [--dry-run] [--list-lanes] [--doctor]\n" +
        "        批处理: [--batch <manifest>] [--batch-resume <runId>] [--batch-status <runId>] [--batch-check-conflicts <runId>] [--batch-cleanup <runId>] [--allow-dirty-base] [--force]\n" +
        `可用泳道: ${Object.keys(lanes).join(", ")}`
    );
    writeResult({ exitCode: 1, reason: "invalid_args" });
    return 1;
  }

  const specPath = opts.spec ? path.resolve(opts.spec) : null;
  if (specPath && !fs.existsSync(specPath)) {
    console.error(`错误: 找不到 SPEC 文件 -> ${specPath}`);
    writeResult({ exitCode: 1, reason: "spec_not_found" });
    return 1;
  }

  const laneCfg = lanes[opts.lane];
  const promptBuildOpts = {
    readOnly: Boolean(laneCfg.readOnly),
    promptText: opts.prompt,
  };
  const maxTurns = opts.turnsOverride || laneCfg.maxTurns || 25;
  const cooldownMs = (cfg.cooldownMinutes || 15) * 60 * 1000;
  const cooldownFile = path.join(os.tmpdir(), "multi-cli-agent-router-cooldown.json");
  const metricsFile = DEFAULT_METRICS_FILE;
  const cooldowns = opts.noCooldown ? {} : loadCooldowns(cooldownFile);

  const { queue, profileName, profile } = selectCandidates(laneCfg, cfg, opts, cooldowns);
  if (queue.length === 0) {
    console.error("错误: 当前筛选条件下无可用候选模型（检查 disabledClis 或 --attach 支持情况）。");
    writeResult({
      exitCode: 1,
      lane: opts.lane,
      profile: profileName || opts.profile || null,
      reason: "no_candidates",
    });
    return 1;
  }

  console.error(`[Dispatch] Profile=${profileName} | Lane=${opts.lane} | Layers=${loadedFrom.length}`);

  if (opts.dryRun) {
    console.log(`[Dry-Run] 泳道=${opts.lane} | 策略=${profileName} | 回退链 (${queue.length} 级):`);
    queue.forEach((c, idx) => {
      const adapter = cfg.adapters[c.cli];
      const prompt = buildPrompt(specPath || "<prompt>", maxTurns, c, promptBuildOpts);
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
    writeResult({
      exitCode: 0,
      lane: opts.lane,
      profile: profileName,
      reason: "dry_run",
    });
    return 0;
  }

  if (!opts.skipHooks && cfg.hooks && cfg.hooks.preDispatch) {
    if (!runHooks(cfg.hooks.preDispatch, workDir, "preDispatch")) {
      writeResult({
        exitCode: 23,
        lane: opts.lane,
        profile: profileName,
        reason: "pre_dispatch_failed",
      });
      return 23;
    }
  }

  const primaryModel = `${queue[0].cli}:${queue[0].model}`;
  const attempts = [];
  const writablePaths = Array.isArray(opts.writablePaths) ? opts.writablePaths : [];
  const ignorePaths = resolveEffectiveIgnorePaths(cfg, opts);
  const runStartMs = Date.now();
  const rawIdleTimeoutSec =
    opts.idleTimeoutSec !== undefined
      ? opts.idleTimeoutSec
      : laneCfg.idleTimeoutSec !== undefined
        ? laneCfg.idleTimeoutSec
        : cfg.idleTimeoutSec;
  const idleTimeoutSecNum = Number(rawIdleTimeoutSec);
  const idleTimeoutMs =
    Number.isFinite(idleTimeoutSecNum) && idleTimeoutSecNum > 0 ? idleTimeoutSecNum * 1000 : 0;
  const rawMaxFallbackSec =
    opts.maxFallbackSec !== undefined ? opts.maxFallbackSec : cfg.maxFallbackWaitSec;
  const maxFallbackSecNum = Number(rawMaxFallbackSec);
  const maxFallbackWaitMs =
    Number.isFinite(maxFallbackSecNum) && maxFallbackSecNum > 0 ? maxFallbackSecNum * 1000 : 0;
  const cooledPlatformsInRun = new Set();
  let workspaceSessionId = null;
  let siblingWritablePathsAtStart = [];
  if (writablePaths.length > 0) {
    try {
      siblingWritablePathsAtStart = getSiblingActiveWritablePaths(workDir);
    } catch {
      siblingWritablePathsAtStart = [];
    }
    if (!opts.scopeWarn && writablePatternsOverlap(writablePaths, siblingWritablePathsAtStart)) {
      console.error(
        `[Dispatch Conflict] 同工作区存在活跃写任务且可写路径重叠 (exit=25): 本任务=${writablePaths.join(",")} | 兄弟任务=${siblingWritablePathsAtStart.join(",")}（请等待其结束、改用独立 git worktree，或加 --scope-warn 强制并行）`
      );
      writeResult({
        exitCode: 25,
        lane: opts.lane,
        profile: profileName,
        reason: "concurrent_scope_conflict",
      });
      return 25;
    }
    workspaceSessionId = registerWorkspaceSession(workDir, writablePaths);
  }
  let lastFallbackFailure = null;

  try {
  for (let i = 0; i < queue.length; i++) {
    const candidate = queue[i];
    const adapter = cfg.adapters[candidate.cli];
    const key = `${candidate.cli}:${candidate.model}`;
    if (cooledPlatformsInRun.has(candidate.cli)) {
      console.error(
        `[Dispatch Skip] ${candidate.cli} 本轮已写入平台级冷却(${candidate.cli}:*)，跳过候选 ${key}`
      );
      continue;
    }
    const logicalModel = candidate.logicalModel || candidate.model;
    const prompt = buildPrompt(specPath || "<prompt>", maxTurns, candidate, promptBuildOpts);
    const builtCmd = buildAdapterCommand(
      candidate,
      adapter,
      { prompt, workDir, maxTurns },
      opts,
      profile
    );
    const { cmd, effort, context } = builtCmd;
    const runtimeArgs = resolveRuntimeStreamArgs(builtCmd.args, adapter, opts);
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
    const spawnSpec = resolveSpawnSpec(cmd, runtimeArgs);
    const timeoutMs = (laneCfg.timeoutMinutes || cfg.timeoutMinutes || 30) * 60 * 1000;
    const tracker = createSpeedTracker({
      label: key,
      isTTY: Boolean(process.stderr.isTTY),
      noProgress: opts.noProgress,
      stderr: process.stderr,
    });
    tracker.start();
    const res = await runAdapterAsync(spawnSpec, {
      cwd: workDir,
      timeoutMs,
      idleTimeoutMs,
      maxBuffer: DEFAULT_MAX_BUFFER,
      onStdout: (text) => tracker.push(text),
    });
    const speedStats = tracker.finish();
    const outTokensPart =
      speedStats.outputTokens > 0
        ? ` | OutTokens=${speedStats.outputTokens}`
        : speedStats.estOutputTokens > 0
          ? ` | OutTokens=~${speedStats.estOutputTokens}`
          : "";
    const streamSpeedPart =
      speedStats.streamTokensPerSec > 0
        ? ` | StreamSpeed=~${speedStats.streamTokensPerSec.toFixed(1)} token/s`
        : "";
    const speedSuffix = `${outTokensPart} | Speed=${speedStats.speedLabel}${streamSpeedPart}`;
    const speedMode =
      speedStats.speedMode ||
      (speedStats.outputTokens > 0
        ? "measured"
        : speedStats.tokensPerSec > 0
          ? "estimated"
          : "none");
    const metricSpeedFields = {
      inputTokens: speedStats.inputTokens,
      outputTokens: speedStats.outputTokens,
      estOutputTokens: speedStats.estOutputTokens,
      turns: speedStats.turns,
      tokensPerSec: speedStats.tokensPerSec,
      streamTokensPerSec: speedStats.streamTokensPerSec,
      ttftSec: speedStats.ttftSec,
      speedMode,
      speedLabel: speedStats.speedLabel,
    };
    const durationSec = Math.round((Date.now() - startMs) / 1000);
    const resultAttemptFields = {
      lane: opts.lane,
      profile: profileName,
      cli: candidate.cli,
      logicalModel,
      model: candidate.model,
      executedBy: key,
      effort,
      context,
      durationSec,
      fallbackCount: i,
      inputTokens: speedStats.inputTokens,
      outputTokens: speedStats.outputTokens,
      estOutputTokens: speedStats.estOutputTokens,
      speedTokPerSec: speedStats.tokensPerSec,
      streamTokensPerSec: speedStats.streamTokensPerSec,
      ttftSec: speedStats.ttftSec,
      speedMode,
    };

    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error && res.error.code === "ETIMEDOUT") {
      console.error(
        `[Dispatch Timeout] ${key} 执行超时（${Math.round(timeoutMs / 60000)} 分钟），已终止。`
      );
    }
    if (res.error && res.error.code === "ESTALLED") {
      console.error(
        `[Dispatch Stall] ${key} 连续无输出超过空闲阈值（${Math.round(idleTimeoutMs / 1000)}s），已早断以保护主对话 Prompt Cache。`
      );
    }

    const diagnosticText = `${res.error?.message || ""}\n${extractErrorDiagnosticText(
      res.stdout,
      res.stderr
    )}`;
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
          siblingWritablePaths: siblingWritablePathsAtStart,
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
            if (scopeRes.hint) console.error(scopeRes.hint);
          } else {
            console.error(
              `[Dispatch Scope Violation] 检测到越界修改 (${scopeRes.violations.length} 个文件): ${scopeRes.violations.join(", ")}${inScopeNote}`
            );
            if (scopeRes.hint) console.error(scopeRes.hint);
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
              ...metricSpeedFields,
              attempts,
            });
            console.error(
              `[Dispatch Summary] SCOPE_VIOLATION (exit=26) | ExecutedBy=${key} | Model=${candidate.model} | Violations=${scopeRes.violations.join(",")}${speedSuffix}`
            );
            writeResult({
              ...resultAttemptFields,
              exitCode: 26,
              dirtyChanged: !noFilesModified,
              reason: "scope_violation",
              attempts: attempts.slice(),
            });
            return 26;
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
        ...metricSpeedFields,
        attempts,
      });
      if (!verifyOk) {
        console.error(`\n[Dispatch Summary] VERIFY_FAILED (exit=24) | ExecutedBy=${key} | Model=${candidate.model}${speedSuffix}`);
        writeResult({
          ...resultAttemptFields,
          exitCode: 24,
          dirtyChanged: !noFilesModified,
          reason: "verify_failed",
          attempts: attempts.slice(),
        });
        return 24;
      }
      const warnSuffix =
        scopeWarnings.length > 0 ? ` | ScopeWarn=${scopeWarnings.join(",")}` : "";
      console.error(
        `\n[Dispatch Summary] SUCCESS | ExecutedBy=${key} | Model=${candidate.model} | Effort=${effort} | Context=${context} | Duration=${durationSec}s${warnSuffix}${speedSuffix}`
      );
      writeResult({
        ...resultAttemptFields,
        exitCode: 0,
        dirtyChanged: !noFilesModified,
        reason: "success",
        attempts: attempts.slice(),
      });
      return 0;
    }

    if (pseudoSuccess) {
      console.error(
        `[Dispatch Pseudo-Success] ${key} 伪成功/认证或额度错误：CLI 返回 exit=0 但输出命中认证/额度拦截特征，拒绝进入成功分支。`
      );
    }

    const isExplicitEnvFail =
      pseudoSuccess ||
      Boolean(res.error) ||
      DEFAULT_QUOTA_RE.test(diagnosticText) ||
      Boolean(customRe && customRe.test(diagnosticText));
    const isTimeout = Boolean(res.error && res.error.code === "ETIMEDOUT");
    const isStall = Boolean(res.error && res.error.code === "ESTALLED");
    const finalStatus = pseudoSuccess ? 1 : res.status ?? 1;
    const failureReason = pseudoSuccess
      ? "pseudo_success"
      : isStall
        ? "stalled"
        : isTimeout
          ? "timeout"
          : res.error
            ? res.error.code === "ABORT_ERR"
              ? "aborted"
              : res.error.code || "spawn_error"
            : "failed";

    let shouldFallback = false;
    if (isExplicitEnvFail) {
      // 超时/空闲早断但已经修改了文件时，不得视为环境故障切换下一候选
      shouldFallback = !((isTimeout || isStall) && !noFilesModified);
    } else if (noFilesModified && durationSec <= 15) {
      shouldFallback = true;
    }

    let savedCooldownKey = null;
    if (shouldFallback) {
      const usePlatformCooldown =
        res.error?.code === "ENOENT" || PLATFORM_COOLDOWN_RE.test(diagnosticText);
      const cooldownKey = usePlatformCooldown ? `${candidate.cli}:*` : key;
      const isLastCandidate = i >= queue.length - 1;
      // 末级候选命中显式环境/额度故障时同样写入冷却，避免冷却状态缺失。
      if (!isLastCandidate || isExplicitEnvFail) {
        saveCooldown(cooldownFile, cooldownKey, cooldownMs);
        savedCooldownKey = cooldownKey;
        if (usePlatformCooldown) cooledPlatformsInRun.add(candidate.cli);
      }
      if (!isLastCandidate) {
        const elapsedMs = Date.now() - runStartMs;
        if (maxFallbackWaitMs > 0 && elapsedMs >= maxFallbackWaitMs) {
          console.error(
            `[Dispatch Budget] 已累计耗时 ${Math.round(elapsedMs / 1000)}s 达到回退总时长预算 ${Math.round(maxFallbackWaitMs / 1000)}s，中止继续回退以保护主对话 Prompt Cache。`
          );
          attempts.push({
            cli: candidate.cli,
            logicalModel,
            model: candidate.model,
            status: finalStatus,
            durationSec,
            cooldownKey,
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
            reason: "fallback_budget_exceeded",
            ...metricSpeedFields,
            attempts,
          });
          console.error(
            `\n[Dispatch Summary] FAILED (exit=${finalStatus}) | ExecutedBy=${key} | Model=${candidate.model} | DirtyChanged=${!noFilesModified} | 回退预算耗尽${speedSuffix}`
          );
          writeResult({
            ...resultAttemptFields,
            exitCode: finalStatus,
            dirtyChanged: !noFilesModified,
            reason: "fallback_budget_exceeded",
            attempts: attempts.slice(),
          });
          return finalStatus;
        }
        console.error(
          `[Dispatch Fallback] ${key} 触发额度/套餐/启动故障，记录冷却(${cooldownKey})并切换下一候选...`
        );
        attempts.push({
          cli: candidate.cli,
          logicalModel,
          model: candidate.model,
          status: res.status ?? 1,
          durationSec,
          cooldownKey,
        });
        lastFallbackFailure = {
          exitCode: finalStatus,
          metric: {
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
            reason: failureReason,
            ...metricSpeedFields,
            attempts: attempts.slice(),
          },
          fields: {
            ...resultAttemptFields,
            exitCode: finalStatus,
            dirtyChanged: !noFilesModified,
            reason: failureReason,
            attempts: attempts.slice(),
          },
        };
        continue;
      }
      if (isExplicitEnvFail) {
        console.error(
          `[Dispatch Cooldown] ${key} 末级候选触发环境/额度故障，记录冷却(${cooldownKey})`
        );
      }
    }

    attempts.push({
      cli: candidate.cli,
      logicalModel,
      model: candidate.model,
      status: finalStatus,
      durationSec,
      cooldownKey: savedCooldownKey,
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
      ...metricSpeedFields,
      attempts: attempts.slice(),
    });
    console.error(
      `\n[Dispatch Summary] FAILED (exit=${finalStatus}) | ExecutedBy=${key} | Model=${candidate.model} | DirtyChanged=${!noFilesModified}${pseudoSuccess ? " | 伪成功/认证或额度错误" : ""}${isStall ? " | 空闲早断" : ""}${speedSuffix}`
    );
    writeResult({
      ...resultAttemptFields,
      exitCode: finalStatus,
      dirtyChanged: !noFilesModified,
      reason: failureReason,
      attempts: attempts.slice(),
    });
    return finalStatus;
  }
  if (lastFallbackFailure) {
    if (lastFallbackFailure.metric) {
      appendMetric(metricsFile, lastFallbackFailure.metric);
    }
    console.error(
      `\n[Dispatch Summary] FAILED (exit=${lastFallbackFailure.exitCode}) | 后续候选均已跳过或未执行 | Reason=${lastFallbackFailure.fields.reason}`
    );
    writeResult(lastFallbackFailure.fields);
    return lastFallbackFailure.exitCode;
  }
  writeResult({ exitCode: 1, lane: opts.lane, profile: profileName, reason: "no_attempt" });
  return 1;
  } finally {
    if (workspaceSessionId) {
      try {
        unregisterWorkspaceSession(workDir, workspaceSessionId);
      } catch {}
    }
  }
}

module.exports = {
  MIN_OFFLOAD_LINE_THRESHOLD,
  DEFAULT_OFFLOAD_LINE_THRESHOLD,
  resolveOffloadPolicy,
  resolveRuntimeStreamArgs,
  estimateTokensFromText,
  createSpeedTracker,
  extractStreamMetrics,
  runAdapterAsync,
  main,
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
  DEFAULT_QUOTA_RE,
  PLATFORM_COOLDOWN_RE,
  PSEUDO_SUCCESS_RE,
  UNKNOWN_OPTION_RE,
  isStructuredJsonSuccess,
  isStructuredJsonError,
  isPlainObject,
  sleepSync,
  writeJsonAtomic,
  killChildProcessTree,
  unwrapNpmCmdShim,
  DEFAULT_METRICS_FILE,
  appendMetric,
  parseSinceDuration,
  readMetrics,
  aggregateMetrics,
  formatMetricsReport,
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
  registerWorkspaceSession,
  unregisterWorkspaceSession,
  getSiblingActiveWritablePaths,
  writablePatternsOverlap,
};

if (require.main === module) {
  main()
    .then((code) => {
      if (typeof code === "number") process.exitCode = code;
    })
    .catch((err) => {
      console.error((err && err.stack) || String(err));
      process.exitCode = 1;
    });
}
