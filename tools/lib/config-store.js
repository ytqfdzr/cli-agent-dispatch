"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  deepMerge,
  resolveExtendsPath,
  loadConfigFileWithExtends,
  loadCooldowns,
} = require("../../skills/multi-cli-agent-router/scripts/dispatch.js");

const DEFAULT_CONFIG_PATH = path.resolve(
  __dirname,
  "../../skills/multi-cli-agent-router/assets/config.default.json"
);
const DEFAULT_COOLDOWN_FILE = path.join(
  os.tmpdir(),
  "multi-cli-agent-router-cooldown.json"
);

const RETRY_DELAYS_MS = [30, 80, 150];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = cloneValue(val);
    }
    return out;
  }
  return value;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function resolveTargetConfigPath({
  local = false,
  workDir = process.cwd(),
  homeDir = os.homedir(),
} = {}) {
  return local
    ? path.join(workDir, ".specs", "router.config.json")
    : path.join(homeDir, ".agent-router.json");
}

function readRawConfig(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {}, error: null };
  }
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        data: null,
        error: "配置文件根节点必须为 JSON 对象",
      };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return {
      exists: true,
      data: null,
      error: err && err.message ? err.message : String(err),
    };
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const retryable = err && (err.code === "EPERM" || err.code === "EBUSY");
        if (!retryable || attempt >= RETRY_DELAYS_MS.length) {
          throw err;
        }
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
    if (lastError) throw lastError;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

function pruneEmptyObjects(value) {
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (isPlainObject(val)) {
      const cleaned = pruneEmptyObjects(val);
      if (Object.keys(cleaned).length > 0) out[key] = cleaned;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function pruneInPlace(target) {
  const cleaned = pruneEmptyObjects(target);
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, cleaned);
  return target;
}

function loadDefaultConfig() {
  return JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, "utf8"));
}

function omitExtends(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "extends") continue;
    out[key] = value;
  }
  return out;
}

function collectExtendsPresets(raw, configPath, workDir, homeDir, activePresets) {
  let merged = {};
  let error = null;
  if (!isPlainObject(raw)) return { cfg: merged, error };
  const extendsRefs = Array.isArray(raw.extends)
    ? raw.extends
    : typeof raw.extends === "string"
      ? [raw.extends]
      : [];
  const baseDir = path.dirname(configPath);
  for (const ref of extendsRefs) {
    if (typeof ref !== "string" || ref.trim().length === 0) continue;
    try {
      const resolved = resolveExtendsPath(ref, baseDir, workDir, homeDir);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`未找到定位包/预设文件: ${resolved}`);
      }
      const loadedFrom = [];
      const presetPart = loadConfigFileWithExtends(
        resolved,
        workDir,
        new Set(),
        loadedFrom,
        homeDir
      );
      for (const file of loadedFrom) {
        if (!activePresets.includes(file)) activePresets.push(file);
      }
      merged = deepMerge(merged, presetPart);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      error = error ? `${error}; ${msg}` : msg;
    }
  }
  return { cfg: merged, error };
}

function collectCliPresets(presetRefs, workDir, homeDir, activePresets) {
  let merged = {};
  let error = null;
  for (const ref of presetRefs) {
    if (typeof ref !== "string" || ref.trim().length === 0) continue;
    try {
      const resolved = resolveExtendsPath(ref, workDir, workDir, homeDir);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error(`未找到定位包/预设文件: ${resolved}`);
      }
      const loadedFrom = [];
      const presetPart = loadConfigFileWithExtends(
        resolved,
        workDir,
        new Set(),
        loadedFrom,
        homeDir
      );
      for (const file of loadedFrom) {
        if (!activePresets.includes(file)) activePresets.push(file);
      }
      merged = deepMerge(merged, presetPart);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      error = error ? `${error}; ${msg}` : msg;
    }
  }
  return { cfg: merged, error };
}

function loadStore({
  local = false,
  workDir = process.cwd(),
  homeDir = os.homedir(),
  cooldownFile = DEFAULT_COOLDOWN_FILE,
  presets = [],
} = {}) {
  const frameworkCfg = loadDefaultConfig();
  const targetPath = resolveTargetConfigPath({ local, workDir, homeDir });
  const globalPath = resolveTargetConfigPath({ local: false, workDir, homeDir });
  const projectPath = resolveTargetConfigPath({ local: true, workDir, homeDir });

  const globalResult = readRawConfig(globalPath);
  const projectResult = readRawConfig(projectPath);
  const targetResult = local ? projectResult : globalResult;

  const globalRaw = isPlainObject(globalResult.data) ? globalResult.data : {};
  const projectRaw = isPlainObject(projectResult.data) ? projectResult.data : {};

  const activePresets = [];
  const cliPresetRefs = Array.isArray(presets)
    ? presets
    : typeof presets === "string" && presets.trim().length > 0
      ? [presets]
      : [];
  const cliPresetResult = collectCliPresets(
    cliPresetRefs,
    workDir,
    homeDir,
    activePresets
  );
  const globalPresetResult = collectExtendsPresets(
    globalRaw,
    globalPath,
    workDir,
    homeDir,
    activePresets
  );
  const projectPresetResult = collectExtendsPresets(
    projectRaw,
    projectPath,
    workDir,
    homeDir,
    activePresets
  );
  const cliPresetCfg = cliPresetResult.cfg;
  const globalPresetCfg = globalPresetResult.cfg;
  const projectPresetCfg = projectPresetResult.cfg;
  const presetError = [
    cliPresetResult.error,
    globalPresetResult.error,
    projectPresetResult.error,
  ]
    .filter(Boolean)
    .join("; ") || null;

  const presetCfg = deepMerge(
    deepMerge(cliPresetCfg, globalPresetCfg),
    projectPresetCfg
  );
  const baseCfg = deepMerge(frameworkCfg, presetCfg);
  const mergedCfg = deepMerge(
    deepMerge(
      deepMerge(
        deepMerge(deepMerge(frameworkCfg, cliPresetCfg), globalPresetCfg),
        omitExtends(globalRaw)
      ),
      projectPresetCfg
    ),
    omitExtends(projectRaw)
  );
  const cooldowns = loadCooldowns(cooldownFile);

  return {
    targetPath,
    local,
    workDir,
    defaultCfg: baseCfg,
    frameworkCfg,
    presetCfg,
    baseCfg,
    activePresets,
    presetError,
    rawTarget: targetResult.data,
    rawError: targetResult.error,
    mergedCfg,
    globalRaw,
    projectRaw,
    cooldownFile,
    cooldowns,
  };
}

function hasConfigPath(obj, section, key) {
  if (!isPlainObject(obj)) return false;
  const parts = String(section == null ? "" : section)
    .split(".")
    .filter(Boolean);
  if (parts.length === 0) return false;
  let cursor = obj;
  for (const part of parts) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, part)) {
      return false;
    }
    cursor = cursor[part];
  }
  if (key === undefined || key === null) return true;
  return isPlainObject(cursor) && Object.prototype.hasOwnProperty.call(cursor, key);
}

function getItemSource(storeData, section, key) {
  const data = storeData || {};
  if (hasConfigPath(data.projectRaw, section, key)) return "project";
  if (hasConfigPath(data.globalRaw, section, key)) return "user";
  if (hasConfigPath(data.presetCfg, section, key)) return "preset";
  if (hasConfigPath(data.frameworkCfg, section, key)) return "framework";
  return "unknown";
}

function getOrderedAdapterNames(cfg) {
  const safeCfg = isPlainObject(cfg) ? cfg : {};
  const adapters = isPlainObject(safeCfg.adapters) ? safeCfg.adapters : {};
  const declared = Object.keys(adapters);
  const priorityList = (list) =>
    Array.isArray(list) && list.length > 0 ? list : null;
  const priority =
    priorityList(safeCfg.cliPriority) ||
    priorityList(safeCfg.defaultCliPriority) ||
    declared;
  const order = [];
  for (const name of priority) {
    if (Object.prototype.hasOwnProperty.call(adapters, name) && !order.includes(name)) {
      order.push(name);
    }
  }
  for (const name of declared) {
    if (!order.includes(name)) order.push(name);
  }
  return order;
}

function setCliPriority(rawTarget, nextOrder, defaultCfg) {
  if (!isPlainObject(rawTarget)) {
    throw new Error("rawTarget 必须为 JSON 普通对象");
  }
  let normalized = null;
  if (Array.isArray(nextOrder)) {
    normalized = [];
    for (const item of nextOrder) {
      const name = String(item == null ? "" : item).trim();
      if (name && !normalized.includes(name)) normalized.push(name);
    }
  }
  if (normalized === null || normalized.length === 0) {
    const defaultPriority =
      defaultCfg && Array.isArray(defaultCfg.cliPriority) ? defaultCfg.cliPriority : [];
    if (defaultPriority.length > 0) {
      rawTarget.cliPriority = [];
    } else {
      delete rawTarget.cliPriority;
      pruneInPlace(rawTarget);
    }
  } else {
    rawTarget.cliPriority = normalized;
  }
  return rawTarget;
}

function importPreset(rawTarget, presetPath, opts = {}) {
  if (!isPlainObject(rawTarget)) {
    throw new Error("rawTarget 必须为 JSON 普通对象");
  }
  const workDir = opts.workDir || process.cwd();
  const homeDir = opts.homeDir || os.homedir();
  const ref = String(presetPath == null ? "" : presetPath).trim();
  if (!ref) throw new Error("定位包路径不能为空");

  let resolvedPath = resolveExtendsPath(ref, workDir, workDir, homeDir);
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`未找到定位包文件: ${resolvedPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (err) {
    throw new Error(
      `定位包 JSON 解析失败: ${err && err.message ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error("定位包根节点必须为 JSON 普通对象");
  }
  const contentKeys = ["models", "adapters", "lanes", "profiles"];
  const hasContent = contentKeys.some(
    (key) => isPlainObject(parsed[key]) && Object.keys(parsed[key]).length > 0
  );
  if (!hasContent) {
    throw new Error(
      "定位包为空：至少需包含 models / adapters / lanes / profiles 之一且不能为空对象"
    );
  }

  if (opts.copyToPresetsDir) {
    const destDir = path.join(homeDir, ".agent-router", "presets");
    fs.mkdirSync(destDir, { recursive: true });
    const destPath = path.join(destDir, path.basename(resolvedPath));
    if (path.resolve(destPath) !== path.resolve(resolvedPath)) {
      fs.copyFileSync(resolvedPath, destPath);
    }
    resolvedPath = destPath;
  }

  const storedRef = resolvedPath;
  const mode = opts.mode === "append" ? "append" : "replace";
  if (mode === "append") {
    const existing = rawTarget.extends;
    const list = Array.isArray(existing)
      ? existing.slice()
      : typeof existing === "string" && existing.trim()
        ? [existing]
        : [];
    if (!list.includes(storedRef)) list.push(storedRef);
    rawTarget.extends = list;
  } else {
    rawTarget.extends = storedRef;
  }

  const meta = isPlainObject(parsed.meta)
    ? cloneValue(parsed.meta)
    : {
        name: path.basename(resolvedPath),
        version: "1.0.0",
        description: "",
      };
  return { resolvedPath, meta, storedRef };
}

function sanitizeBinName(bin) {
  const raw = String(bin == null ? "" : bin);
  if (!/[\\/]/.test(raw)) return raw;
  const base = raw.split(/[\\/]/).pop() || "";
  return base.replace(/\.(cmd|exe|bat|com)$/i, "");
}

function exportPreset(mergedCfg, outputPath, meta = {}) {
  const cfg = isPlainObject(mergedCfg) ? mergedCfg : {};
  const baseMeta = isPlainObject(cfg.meta) ? cfg.meta : {};
  const outMeta = {
    name: (meta && meta.name) || baseMeta.name || "custom-preset",
    version: (meta && meta.version) || baseMeta.version || "1.0.0",
    description: Object.prototype.hasOwnProperty.call(meta || {}, "description")
      ? String(meta.description == null ? "" : meta.description)
      : String(baseMeta.description || ""),
  };
  const adapters = {};
  for (const [cli, adapter] of Object.entries(
    isPlainObject(cfg.adapters) ? cfg.adapters : {}
  )) {
    if (!isPlainObject(adapter)) continue;
    const cloned = cloneValue(adapter);
    if (cloned.bin !== undefined) cloned.bin = sanitizeBinName(cloned.bin);
    adapters[cli] = cloned;
  }
  const preset = {
    meta: outMeta,
    commanderHints: cloneValue(Array.isArray(cfg.commanderHints) ? cfg.commanderHints : []),
    defaultCliPriority: cloneValue(
      Array.isArray(cfg.defaultCliPriority) ? cfg.defaultCliPriority : []
    ),
    models: cloneValue(isPlainObject(cfg.models) ? cfg.models : {}),
    adapters,
    lanes: cloneValue(isPlainObject(cfg.lanes) ? cfg.lanes : {}),
    profiles: cloneValue(isPlainObject(cfg.profiles) ? cfg.profiles : {}),
  };
  writeJsonAtomic(outputPath, preset);
  return preset;
}

function saveRawConfig(targetPath, rawTarget) {
  if (!isPlainObject(rawTarget)) {
    throw new Error("配置内容必须为 JSON 普通对象");
  }
  const pruned = pruneEmptyObjects(rawTarget);
  writeJsonAtomic(targetPath, pruned);
  return pruned;
}

function detectProjectShadowing(workDir, section, key) {
  const projectPath = path.join(
    workDir || process.cwd(),
    ".specs",
    "router.config.json"
  );
  const res = readRawConfig(projectPath);
  if (!res.exists || res.error || !isPlainObject(res.data)) return null;

  const parts = String(section)
    .split(".")
    .filter(Boolean);
  if (parts.length === 0) return null;

  let cursor = res.data;
  for (const part of parts) {
    if (!isPlainObject(cursor)) return null;
    if (!Object.prototype.hasOwnProperty.call(cursor, part)) return null;
    cursor = cursor[part];
  }
  if (key !== undefined && key !== null) {
    if (!isPlainObject(cursor)) return null;
    if (!Object.prototype.hasOwnProperty.call(cursor, key)) return null;
  }
  const field =
    key !== undefined && key !== null
      ? `${parts.join(".")}.${key}`
      : parts.join(".");
  return `检测到项目级配置 .specs/router.config.json 覆盖了 ${field}，全局配置中的该项修改将被项目配置遮蔽；如需编辑项目级配置，请运行 npm run tui -- --local。`;
}

function ensureObject(parent, key) {
  if (!isPlainObject(parent[key])) parent[key] = {};
  return parent[key];
}

function setDefaultProfile(rawTarget, defaultCfg, profileName) {
  const defaultProfile = defaultCfg && defaultCfg.defaultProfile;
  if (profileName === defaultProfile) {
    delete rawTarget.defaultProfile;
  } else {
    rawTarget.defaultProfile = profileName;
  }
  return rawTarget;
}

function toggleDisabledCli(rawTarget, mergedCfg, cliName, baseDisabled) {
  const current =
    mergedCfg && Array.isArray(mergedCfg.disabledClis)
      ? mergedCfg.disabledClis
      : [];
  const set = new Set(current);
  if (set.has(cliName)) set.delete(cliName);
  else set.add(cliName);
  const next = [...set];
  if (next.length === 0) {
    if (Array.isArray(baseDisabled) && baseDisabled.length > 0) {
      rawTarget.disabledClis = [];
    } else {
      delete rawTarget.disabledClis;
    }
  } else {
    rawTarget.disabledClis = next;
  }
  return rawTarget;
}

function toggleDisabledModel(rawTarget, mergedCfg, modelKey, baseDisabled) {
  const current =
    mergedCfg && Array.isArray(mergedCfg.disabledModels)
      ? mergedCfg.disabledModels
      : [];
  const set = new Set(current);
  if (set.has(modelKey)) set.delete(modelKey);
  else set.add(modelKey);
  const next = [...set];
  if (next.length === 0) {
    if (Array.isArray(baseDisabled) && baseDisabled.length > 0) {
      rawTarget.disabledModels = [];
    } else {
      delete rawTarget.disabledModels;
    }
  } else {
    rawTarget.disabledModels = next;
  }
  return rawTarget;
}

function upsertAdapter(rawTarget, cliName, adapterObj) {
  if (!isPlainObject(adapterObj)) {
    throw new Error("adapterObj 必须为 JSON 普通对象");
  }
  const adapters = ensureObject(rawTarget, "adapters");
  adapters[cliName] = cloneValue(adapterObj);
  return rawTarget;
}

function deleteCustomAdapter(rawTarget, defaultCfg, cliName) {
  const builtinAdapters =
    defaultCfg && isPlainObject(defaultCfg.adapters)
      ? defaultCfg.adapters
      : {};
  if (Object.prototype.hasOwnProperty.call(builtinAdapters, cliName)) {
    return false;
  }
  if (
    isPlainObject(rawTarget.adapters) &&
    Object.prototype.hasOwnProperty.call(rawTarget.adapters, cliName)
  ) {
    delete rawTarget.adapters[cliName];
  }
  pruneInPlace(rawTarget);
  return true;
}

function setAdapterModelMap(
  rawTarget,
  defaultCfg,
  cliName,
  logicalModel,
  mappingValue
) {
  if (mappingValue === null) {
    const defaultModels =
      defaultCfg &&
      defaultCfg.adapters &&
      isPlainObject(defaultCfg.adapters[cliName]) &&
      isPlainObject(defaultCfg.adapters[cliName].models)
        ? defaultCfg.adapters[cliName].models
        : {};
    const hasDefaultMapping = Object.prototype.hasOwnProperty.call(
      defaultModels,
      logicalModel
    );
    if (hasDefaultMapping) {
      const adapters = ensureObject(rawTarget, "adapters");
      const adapter = ensureObject(adapters, cliName);
      const models = ensureObject(adapter, "models");
      models[logicalModel] = null;
    } else {
      const adapter = isPlainObject(rawTarget.adapters)
        ? rawTarget.adapters[cliName]
        : null;
      if (isPlainObject(adapter) && isPlainObject(adapter.models)) {
        delete adapter.models[logicalModel];
      }
      pruneInPlace(rawTarget);
    }
    return rawTarget;
  }

  let normalized;
  if (typeof mappingValue === "string") {
    normalized = mappingValue;
  } else if (isPlainObject(mappingValue)) {
    normalized = {};
    for (const field of ["id", "tier", "reasoningEffort", "contextWindow", "supportedEfforts"]) {
      if (mappingValue[field] !== undefined) {
        normalized[field] = cloneValue(mappingValue[field]);
      }
    }
  } else {
    throw new Error("mappingValue 必须为字符串、对象或 null");
  }

  const adapters = ensureObject(rawTarget, "adapters");
  const adapter = ensureObject(adapters, cliName);
  const models = ensureObject(adapter, "models");
  models[logicalModel] = normalized;
  return rawTarget;
}

function upsertLogicalModel(rawTarget, modelName, modelObj) {
  if (!isPlainObject(modelObj)) {
    throw new Error("modelObj 必须为 JSON 普通对象");
  }
  const models = ensureObject(rawTarget, "models");
  models[modelName] = cloneValue(modelObj);
  return rawTarget;
}

function updateLaneCandidates(rawTarget, mergedCfg, laneName, nextCandidates) {
  if (!Array.isArray(nextCandidates)) {
    throw new Error("nextCandidates 必须为数组");
  }
  const lanes = ensureObject(rawTarget, "lanes");
  const lane = ensureObject(lanes, laneName);
  lane.candidates = cloneValue(nextCandidates);
  return rawTarget;
}

function upsertLaneMeta(rawTarget, laneName, meta) {
  if (!isPlainObject(meta)) {
    throw new Error("meta 必须为 JSON 普通对象");
  }
  const lanes = ensureObject(rawTarget, "lanes");
  const lane = ensureObject(lanes, laneName);
  for (const field of ["description", "maxTurns", "cliPriority"]) {
    if (!Object.prototype.hasOwnProperty.call(meta, field)) continue;
    const value = meta[field];
    if (value === undefined) continue;
    if (value === null) delete lane[field];
    else lane[field] = cloneValue(value);
  }
  return rawTarget;
}

function upsertProfile(rawTarget, profileName, profileObj) {
  if (!isPlainObject(profileObj)) {
    throw new Error("profileObj 必须为 JSON 普通对象");
  }
  const profiles = ensureObject(rawTarget, "profiles");
  profiles[profileName] = cloneValue(profileObj);
  return rawTarget;
}

function resetSectionToDefault(rawTarget, section, key) {
  if (!isPlainObject(rawTarget)) return rawTarget;
  const parts = String(section)
    .split(".")
    .filter(Boolean);
  if (parts.length === 0) return rawTarget;

  let parent = rawTarget;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(parent[parts[i]])) return rawTarget;
    parent = parent[parts[i]];
  }
  const leaf = parts[parts.length - 1];
  if (!isPlainObject(parent)) return rawTarget;
  if (key === undefined || key === null) {
    delete parent[leaf];
  } else if (isPlainObject(parent[leaf])) {
    delete parent[leaf][key];
  }
  pruneInPlace(rawTarget);
  return rawTarget;
}

function clearCooldown(cooldownFile, keyOrNull) {
  let data = {};
  try {
    if (fs.existsSync(cooldownFile)) {
      const parsed = JSON.parse(fs.readFileSync(cooldownFile, "utf8"));
      if (isPlainObject(parsed)) data = parsed;
    }
  } catch {
    data = {};
  }
  if (keyOrNull === null || keyOrNull === undefined) {
    data = {};
  } else {
    delete data[keyOrNull];
  }
  writeJsonAtomic(cooldownFile, data);
  return data;
}

const MIN_OFFLOAD_LINE_THRESHOLD = 300;
const DEFAULT_OFFLOAD_LINE_THRESHOLD = 500;
const DEFAULT_SCOUT_READ_LINES = 3000;
const DEFAULT_SCOUT_READ_FILES = 5;

function isEmptyThresholdInput(value) {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "")
  );
}

function parseStrictInteger(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function resolveDefaultThreshold(defaultCfg, key, fallback) {
  if (defaultCfg && isPlainObject(defaultCfg)) {
    const parsed = parseStrictInteger(defaultCfg[key]);
    if (parsed !== null) return parsed;
  }
  return fallback;
}

function setOffloadLineThreshold(rawTarget, defaultCfg, value) {
  if (!isPlainObject(rawTarget)) {
    throw new Error("rawTarget 必须为 JSON 普通对象");
  }
  const defaultValue = resolveDefaultThreshold(
    defaultCfg,
    "offloadLineThreshold",
    DEFAULT_OFFLOAD_LINE_THRESHOLD
  );
  if (isEmptyThresholdInput(value)) {
    delete rawTarget.offloadLineThreshold;
    pruneInPlace(rawTarget);
    return rawTarget;
  }
  const parsed = parseStrictInteger(value);
  if (parsed === null || parsed < MIN_OFFLOAD_LINE_THRESHOLD) {
    throw new Error(
      `offloadLineThreshold 必须为不小于 ${MIN_OFFLOAD_LINE_THRESHOLD} 的整数`
    );
  }
  if (parsed === defaultValue) {
    delete rawTarget.offloadLineThreshold;
    pruneInPlace(rawTarget);
  } else {
    rawTarget.offloadLineThreshold = parsed;
  }
  return rawTarget;
}

function setScoutReadPolicy(rawTarget, defaultCfg, policy = {}) {
  if (!isPlainObject(rawTarget)) {
    throw new Error("rawTarget 必须为 JSON 普通对象");
  }
  const input = isPlainObject(policy) ? policy : {};
  const defaultLines = resolveDefaultThreshold(
    defaultCfg,
    "scoutReadLinesThreshold",
    DEFAULT_SCOUT_READ_LINES
  );
  const defaultFiles = resolveDefaultThreshold(
    defaultCfg,
    "scoutReadFilesThreshold",
    DEFAULT_SCOUT_READ_FILES
  );

  let nextLines;
  if (isEmptyThresholdInput(input.lines)) {
    nextLines = null;
  } else {
    const parsedLines = parseStrictInteger(input.lines);
    if (parsedLines === null || parsedLines < 100) {
      throw new Error("scoutReadLinesThreshold 必须为不小于 100 的整数");
    }
    nextLines = parsedLines === defaultLines ? null : parsedLines;
  }

  let nextFiles;
  if (isEmptyThresholdInput(input.files)) {
    nextFiles = null;
  } else {
    const parsedFiles = parseStrictInteger(input.files);
    if (parsedFiles === null || parsedFiles < 1) {
      throw new Error("scoutReadFilesThreshold 必须为不小于 1 的整数");
    }
    nextFiles = parsedFiles === defaultFiles ? null : parsedFiles;
  }

  if (nextLines === null) delete rawTarget.scoutReadLinesThreshold;
  else rawTarget.scoutReadLinesThreshold = nextLines;
  if (nextFiles === null) delete rawTarget.scoutReadFilesThreshold;
  else rawTarget.scoutReadFilesThreshold = nextFiles;
  pruneInPlace(rawTarget);
  return rawTarget;
}

module.exports = {
  MIN_OFFLOAD_LINE_THRESHOLD,
  DEFAULT_OFFLOAD_LINE_THRESHOLD,
  DEFAULT_SCOUT_READ_LINES,
  DEFAULT_SCOUT_READ_FILES,
  setOffloadLineThreshold,
  setScoutReadPolicy,
  DEFAULT_CONFIG_PATH,
  DEFAULT_COOLDOWN_FILE,
  resolveTargetConfigPath,
  readRawConfig,
  writeJsonAtomic,
  pruneEmptyObjects,
  loadStore,
  getItemSource,
  getOrderedAdapterNames,
  setCliPriority,
  importPreset,
  exportPreset,
  saveRawConfig,
  detectProjectShadowing,
  setDefaultProfile,
  toggleDisabledCli,
  toggleDisabledModel,
  upsertAdapter,
  deleteCustomAdapter,
  setAdapterModelMap,
  upsertLogicalModel,
  updateLaneCandidates,
  upsertLaneMeta,
  upsertProfile,
  resetSectionToDefault,
  clearCooldown,
};
