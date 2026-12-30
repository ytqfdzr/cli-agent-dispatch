#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const store = require("./lib/config-store.js");
const probeLib = require("./lib/cli-probe.js");
const screenLib = require("./lib/screen.js");
const {
  resolveUiOptions,
  detectCapabilities,
  THEME_OPTIONS,
} = require("./lib/theme.js");
const { createFrameRenderer } = require("./lib/frame-diff.js");
const trustManager = require("./lib/trust-manager.js");
const {
  LANG_OPTIONS,
  normalizeLang,
  resolveLang,
  createTranslator,
} = require("./lib/i18n.js");
const dispatchLib = require("../skills/multi-cli-agent-router/scripts/dispatch.js");

const { ADAPTER_PRESETS, probeAdapterHeadless, checkCliPresence } = probeLib;

const TIERS = ["free", "low", "mid", "high"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CONTEXT_OPTIONS = ["200k", "400k", "1m"];

const HELP_TEXT = `Usage: agent-router-tui [--local] [--dir <path>] [--preset <path>] [--theme <mono|dark|light>] [--ascii|--unicode] [--lang <zh|en>] [--help]
   or: node ./tools/tui.js [options]

零依赖原生 ANSI 终端配置台（默认操作 ~/.agent-router.json）。
  --local        编辑当前工作目录下的 .specs/router.config.json
  --dir <path>   指定工作目录
  --preset <path> 指定定位包/预设文件（可重复传入）
  --theme <mono|dark|light> 指定配色主题（默认自动：支持 256 色时 dark，否则 mono；NO_COLOR 强制 mono）
  --theme=<x>    等同于 --theme <x>
  --ascii        使用 ASCII 字形（框线用 +-|）
  --unicode      使用 Unicode 字形（框线用制表符）
  --lang <zh|en> 指定界面语言（默认 zh，英文 en）
  --lang=<x>     等同于 --lang <x>
  --help, -h     显示本帮助并退出
  T              运行时打开主题切换弹窗（Nord 深色 / Nord 浅色 / 无色极简），Enter 应用并保存至配置 tui.theme

环境变量:
  ROUTER_TUI_THEME   默认主题（mono|dark|light）
  ROUTER_TUI_GLYPHS  默认字形（ascii|unicode）
  ROUTER_TUI_LANG    默认界面语言（zh|en）
  NO_COLOR           设置任意非空值时强制使用无色主题（mono）
`;

const THEME_VALUES = ["mono", "dark", "light"];

const NON_TTY_MESSAGE =
  "当前为非交互终端（stdin/stdout 不是 TTY），TUI 无法启动。请在交互式终端运行 agent-router-tui 或 npm run tui（加 --local 编辑项目级配置），也可以直接编辑 ~/.agent-router.json。\n";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tr(state, key, vars) {
  return createTranslator(state && state.ui && state.ui.lang).t(key, vars);
}

function parseTuiArgs(argv = process.argv.slice(2)) {
  const out = { local: false, dir: null, help: false, error: null };
  Object.defineProperty(out, "presets", {
    value: [],
    enumerable: false,
    writable: true,
    configurable: true,
  });
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--local") {
      out.local = true;
    } else if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--dir") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        out.error = "--dir 需要一个目录参数";
      } else {
        out.dir = value;
        i++;
      }
    } else if (arg.startsWith("--dir=")) {
      const value = arg.slice("--dir=".length);
      if (!value) out.error = "--dir 需要一个目录参数";
      else out.dir = value;
    } else if (arg === "--preset") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        out.error = "--preset 需要一个定位包路径参数";
      } else {
        out.presets.push(value);
        i++;
      }
    } else if (arg.startsWith("--preset=")) {
      const value = arg.slice("--preset=".length);
      if (!value) out.error = "--preset 需要一个定位包路径参数";
      else out.presets.push(value);
    } else if (arg === "--theme") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        out.error = "--theme 需要一个主题参数（可选 mono|dark|light）";
      } else {
        i++;
        if (!THEME_VALUES.includes(value)) {
          out.error = `未知主题: ${value}（可选 mono|dark|light）`;
        } else {
          out.theme = value;
        }
      }
    } else if (arg.startsWith("--theme=")) {
      const value = arg.slice("--theme=".length);
      if (!value) {
        out.error = "--theme 需要一个主题参数（可选 mono|dark|light）";
      } else if (!THEME_VALUES.includes(value)) {
        out.error = `未知主题: ${value}（可选 mono|dark|light）`;
      } else {
        out.theme = value;
      }
    } else if (arg === "--ascii") {
      out.glyphs = "ascii";
    } else if (arg === "--unicode") {
      out.glyphs = "unicode";
    } else if (arg === "--lang") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        out.error = "--lang 需要一个语言参数（可选 zh|en）";
      } else {
        i++;
        const normalized = normalizeLang(value);
        if (!normalized) out.error = `未知语言: ${value}（可选 zh|en）`;
        else out.lang = normalized;
      }
    } else if (arg.startsWith("--lang=")) {
      const value = arg.slice("--lang=".length);
      if (!value) {
        out.error = "--lang 需要一个语言参数（可选 zh|en）";
      } else {
        const normalized = normalizeLang(value);
        if (!normalized) out.error = `未知语言: ${value}（可选 zh|en）`;
        else out.lang = normalized;
      }
    } else {
      out.error = `未知参数: ${arg}`;
    }
  }
  return out;
}

function clampSelection(value, length) {
  if (!Number.isFinite(value) || length <= 0) return 0;
  if (value < 0) return 0;
  if (value >= length) return length - 1;
  return Math.floor(value);
}

// `colorDepth` is stored non-enumerably so `Object.keys(state.ui)` keeps the
// historical ["glyphs", "lang", "theme"] contract while renderScreen can still
// read the detected depth.
function setUiColorDepth(state, depth) {
  if (!state || !state.ui || typeof state.ui !== "object") return;
  const value = Number.isFinite(Number(depth)) ? Number(depth) : 1;
  try {
    Object.defineProperty(state.ui, "colorDepth", {
      value,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  } catch {}
}

function setUiTheme(state, nextTheme) {
  const depth = state && state.ui ? state.ui.colorDepth : undefined;
  state.ui = { ...(state.ui || {}), theme: nextTheme };
  if (depth !== undefined) setUiColorDepth(state, depth);
}

function createInitialState(options = {}) {
  const baseWorkDir = options.workDir || process.cwd();
  const workDir = options.dir
    ? path.resolve(baseWorkDir, options.dir)
    : baseWorkDir;
  const state = {
    local: Boolean(options.local),
    dir: options.dir || null,
    workDir,
    homeDir: options.homeDir || os.homedir(),
    cooldownFile: options.cooldownFile || store.DEFAULT_COOLDOWN_FILE,
    presets: Array.isArray(options.presets) ? options.presets.slice() : [],
    targetPath: "",
    defaultCfg: {},
    frameworkCfg: {},
    presetCfg: {},
    activePresets: [],
    presetError: null,
    rawTarget: {},
    rawError: null,
    mergedCfg: {},
    cooldowns: {},
    globalRaw: {},
    projectRaw: {},
    shadowWarning: null,
    statusMessage: "",
    statusAt: 0,
    errorMessage: "",
    ui: { theme: "mono", glyphs: "ascii", lang: "zh" },
    uiTick: 0,
    activeTab: "platforms",
    subView: null,
    laneMode: "lanes",
    laneFocus: "left",
    profileFocus: "profiles",
    selAdapter: 0,
    selMapping: 0,
    selLane: 0,
    selCandidate: 0,
    selCatalog: 0,
    selProfile: 0,
    selCooldown: 0,
    trustTargetDir: trustManager.normalizeTrustPath(
      options.trustTargetDir || baseWorkDir,
      "native"
    ),
    selTrust: 0,
    trustSelected: {},
    trustEntries: [],
    trustLastResults: [],
    probeCache: {},
    modal: null,
    probeTimeoutMs: options.probeTimeoutMs || 45000,
    _probeTimer: null,
    _toastTimer: null,
    _resizeTimer: null,
    _keypressHandler: null,
  };
  refreshState(state);
  const env = options.env || {};
  const stdout = options.stdout;
  const configTheme =
    state.mergedCfg && state.mergedCfg.tui && state.mergedCfg.tui.theme;
  const ui = resolveUiOptions(
    { theme: options.theme, glyphs: options.glyphs, configTheme },
    { env, stdout }
  );
  state.ui = {
    theme: ui.theme,
    glyphs: ui.glyphs,
    lang: resolveLang(
      {
        lang: options.lang,
        configLang:
          state.mergedCfg && state.mergedCfg.tui && state.mergedCfg.tui.lang,
      },
      { env }
    ),
  };
  setUiColorDepth(state, detectCapabilities({ env, stdout }).colorDepth);
  return state;
}

function refreshState(state) {
  const opts = {
    local: state.local,
    workDir: state.workDir,
    homeDir: state.homeDir,
    presets: state.presets,
  };
  if (state.cooldownFile) opts.cooldownFile = state.cooldownFile;
  const data = store.loadStore(opts);
  state.targetPath = data.targetPath;
  state.defaultCfg = data.defaultCfg;
  state.frameworkCfg = data.frameworkCfg || {};
  state.presetCfg = data.presetCfg || data.defaultCfg || {};
  state.activePresets = Array.isArray(data.activePresets) ? data.activePresets : [];
  state.presetError = data.presetError || null;
  state.rawTarget = data.rawTarget;
  state.rawError = data.rawError;
  state.mergedCfg = data.mergedCfg;
  state.cooldowns = data.cooldowns;
  state.globalRaw = data.globalRaw;
  state.projectRaw = data.projectRaw;
  if (state.rawError) {
    state.shadowWarning = null;
  }
  clampAllSelections(state);
  refreshTrustEntries(state);
  return state;
}

function refreshTrustEntries(state) {
  state.trustEntries = trustManager.buildTrustEntries(
    state.mergedCfg,
    state.trustTargetDir,
    state.homeDir
  );
  state.selTrust = clampSelection(state.selTrust, state.trustEntries.length);
  const validIds = new Set(
    state.trustEntries.filter((entry) => entry.supported).map((entry) => entry.id)
  );
  const prev = isPlainObject(state.trustSelected) ? state.trustSelected : {};
  const next = {};
  for (const [id, val] of Object.entries(prev)) {
    if (val && validIds.has(id)) next[id] = true;
  }
  state.trustSelected = next;
}

function clampAllSelections(state) {
  const cfg = state.mergedCfg || {};
  const adapterNames = store.getOrderedAdapterNames(cfg);
  state.selAdapter = clampSelection(state.selAdapter, adapterNames.length);
  const lanes = cfg.lanes || {};
  state.selLane = clampSelection(state.selLane, Object.keys(lanes).length);
  state.selCatalog = clampSelection(
    state.selCatalog,
    Object.keys(cfg.models || {}).length
  );
  state.selProfile = clampSelection(
    state.selProfile,
    Object.keys(cfg.profiles || {}).length
  );
  const laneNames = Object.keys(lanes);
  const lane = lanes[laneNames[state.selLane]] || {};
  state.selCandidate = clampSelection(
    state.selCandidate,
    Array.isArray(lane.candidates) ? lane.candidates.length : 0
  );
  state.selCooldown = clampSelection(
    state.selCooldown,
    Object.keys(state.cooldowns || {}).length
  );
}

function getRaw(state) {
  if (isPlainObject(state.rawTarget)) return state.rawTarget;
  state.rawTarget = {};
  return state.rawTarget;
}

function persist(state, section, key) {
  if (state.rawError) {
    state.errorMessage = tr(state, "err.configCorrupt");
    state.statusMessage = "";
    return false;
  }
  const raw = getRaw(state);
  try {
    state.rawTarget = store.saveRawConfig(state.targetPath, raw);
  } catch (err) {
    state.errorMessage = err && err.message ? err.message : String(err);
    state.statusMessage = "";
    return false;
  }
  refreshState(state);
  if (state.rawError) {
    state.errorMessage = state.rawError;
    return false;
  }
  state.errorMessage = "";
  if (!state.local) {
    try {
      state.shadowWarning = store.detectProjectShadowing(state.workDir, section, key);
    } catch {
      state.shadowWarning = null;
    }
  } else {
    state.shadowWarning = null;
  }
  return true;
}

function appendStatus(state, message) {
  state.statusMessage = message;
  if (message) state.statusAt = Date.now();
  state.errorMessage = "";
}

// ---------------------------------------------------------------------------
// form helpers
// ---------------------------------------------------------------------------

function parseBaseArgsInput(text) {
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x));
    } catch {}
  }
  const parts = raw.match(/"[^"]*"|'[^']*'|[^\s,]+/g) || [];
  return parts.map((p) => {
    if (
      (p.startsWith('"') && p.endsWith('"')) ||
      (p.startsWith("'") && p.endsWith("'"))
    ) {
      return p.slice(1, -1);
    }
    return p;
  });
}

function parseListInput(text) {
  return String(text == null ? "" : text)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function makeField(key, label, value, type = "text", options = null, optionLabels = null) {
  const field = { key, label, value: value === undefined || value === null ? "" : value, type };
  if (options) field.options = options;
  if (optionLabels) field.optionLabels = optionLabels;
  return field;
}

function enumOptionsWith(value, base) {
  const list = [...base];
  if (value !== undefined && value !== null && value !== "" && !list.includes(value)) {
    if (!(base.length === 1 && base[0] === "")) list.unshift(value);
    else list.push(value);
  }
  return list;
}

function openModal(state, modal) {
  state.modal = modal;
  state.errorMessage = "";
}

function closeModal(state) {
  if (state._probeTimer) {
    clearInterval(state._probeTimer);
    state._probeTimer = null;
  }
  state.modal = null;
}

function openAdapterPresetForm(state) {
  const items = Object.keys(ADAPTER_PRESETS).map((key) => {
    const preset = ADAPTER_PRESETS[key] || {};
    return {
      key,
      label: key === "custom" ? tr(state, "preset.custom.label") : preset.label || key,
      labelKey: key === "custom" ? "preset.custom.label" : null,
      bin: preset.bin || key,
    };
  });
  openModal(state, {
    type: "select",
    purpose: "adapter-preset",
    title: tr(state, "form.title.addPlatformPreset"),
    items,
    focusIndex: 0,
    defaultRows: 7,
    meta: {},
  });
}

function openAdapterForm(state, presetKey, existingAdapter, opts = {}) {
  const preset = isPlainObject(ADAPTER_PRESETS[presetKey])
    ? ADAPTER_PRESETS[presetKey]
    : ADAPTER_PRESETS.custom;
  const base = opts.isEdit && isPlainObject(existingAdapter)
    ? existingAdapter
    : {
        bin: preset.bin,
        baseArgs: preset.baseArgs,
        effortFlag: preset.effortFlag,
        effortTemplate: preset.effortTemplate,
        contextFlag: preset.contextFlag,
        attachFlag: preset.attachFlag,
        positionalPrompt: preset.positionalPrompt,
        quotaErrorRegex: preset.quotaErrorRegex,
        sampleModel: preset.sampleModel,
        trust: preset.trust,
        models: isPlainObject(preset.models)
          ? JSON.parse(JSON.stringify(preset.models))
          : {},
      };
  const adapterName = opts.isEdit
    ? opts.name
    : presetKey === "custom"
      ? ""
      : presetKey;
  const baseArgs = Array.isArray(base.baseArgs)
    ? base.baseArgs
        .map((a) => (/[\s,]/.test(String(a)) ? JSON.stringify(String(a)) : String(a)))
        .join(" ")
    : String(base.baseArgs || "");
  const fields = [
    makeField("name", tr(state, "form.field.platformKey"), adapterName),
    makeField("bin", tr(state, "form.field.bin"), base.bin || ""),
    makeField("baseArgs", tr(state, "form.field.baseArgs"), baseArgs),
    makeField("effortFlag", "effortFlag", base.effortFlag || ""),
    makeField("contextFlag", "contextFlag", base.contextFlag || ""),
    makeField("attachFlag", "attachFlag", base.attachFlag || ""),
    makeField("positionalPrompt", "positionalPrompt", Boolean(base.positionalPrompt), "enum", [true, false]),
    makeField("quotaErrorRegex", "quotaErrorRegex", base.quotaErrorRegex || ""),
    makeField(
      "probeModel",
      tr(state, "form.field.probeModel"),
      opts.probeModel ||
        base.sampleModel ||
        Object.keys(isPlainObject(base.models) ? base.models : {})[0] ||
        ""
    ),
  ];
  openModal(state, {
    type: "form",
    purpose: "adapter-add",
    title: opts.isEdit
      ? tr(state, "form.title.editPlatform", { name: opts.name })
      : tr(state, "form.title.addPlatform"),
    fields,
    focusIndex: 0,
    editing: false,
    meta: {
      isEdit: Boolean(opts.isEdit),
      originalName: opts.isEdit ? opts.name : null,
      presetKey,
      originalAdapter: opts.isEdit ? existingAdapter : null,
      sampleModel: base.sampleModel || "",
      effortTemplate: base.effortTemplate,
      trust: base.trust,
    },
  });
}

function getFieldValues(modal) {
  const values = {};
  for (const field of modal.fields || []) {
    values[field.key] = field.value;
  }
  return values;
}

function buildAdapterFromForm(modal) {
  const values = getFieldValues(modal);
  const meta = modal.meta || {};
  const existing = isPlainObject(meta.originalAdapter) ? meta.originalAdapter : {};
  const preset = isPlainObject(ADAPTER_PRESETS[meta.presetKey])
    ? ADAPTER_PRESETS[meta.presetKey]
    : {};
  const modelsSource = isPlainObject(existing.models)
    ? existing.models
    : isPlainObject(preset.models)
      ? preset.models
      : null;
  const adapter = {
    bin: String(values.bin || "").trim(),
    baseArgs: parseBaseArgsInput(values.baseArgs),
    effortFlag: String(values.effortFlag || "").trim(),
    contextFlag: String(values.contextFlag || "").trim(),
    attachFlag: String(values.attachFlag || "").trim(),
    positionalPrompt: Boolean(values.positionalPrompt),
    quotaErrorRegex: String(values.quotaErrorRegex || "").trim(),
    models: modelsSource ? JSON.parse(JSON.stringify(modelsSource)) : {},
  };
  if (existing.sampleModel) adapter.sampleModel = existing.sampleModel;
  const effortTemplate = [existing.effortTemplate, preset.effortTemplate].find(
    (value) => typeof value === "string" && value.trim().length > 0
  );
  if (effortTemplate) adapter.effortTemplate = effortTemplate;
  const streamOutputFormat = [existing.streamOutputFormat, preset.streamOutputFormat].find(
    (value) => typeof value === "string" && value.trim().length > 0
  );
  if (streamOutputFormat) adapter.streamOutputFormat = streamOutputFormat;
  const streamExtraArgs = Array.isArray(existing.streamExtraArgs)
    ? existing.streamExtraArgs
    : Array.isArray(preset.streamExtraArgs)
      ? preset.streamExtraArgs
      : null;
  if (streamExtraArgs && streamExtraArgs.length > 0) {
    adapter.streamExtraArgs = streamExtraArgs.slice();
  }
  const trustSource = isPlainObject(existing.trust)
    ? existing.trust
    : isPlainObject(preset.trust)
      ? preset.trust
      : null;
  if (trustSource) adapter.trust = JSON.parse(JSON.stringify(trustSource));
  return {
    name: String(values.name || "").trim(),
    probeModel: String(values.probeModel || "").trim(),
    adapter,
  };
}

function submitForm(state, modal) {
  const values = getFieldValues(modal);
  const meta = modal.meta || {};
  switch (modal.purpose) {
    case "adapter-preset": {
      const preset = String(values.preset || "custom");
      openAdapterForm(state, preset, null, { isEdit: false });
      return;
    }
    case "adapter-add":
    case "adapter-edit": {
      const built = buildAdapterFromForm(modal);
      if (!built.name) {
        modal.message = tr(state, "err.platformNameRequired");
        return;
      }
      if (!built.adapter.bin) {
        modal.message = tr(state, "err.binRequired");
        return;
      }
      if (!Array.isArray(built.adapter.baseArgs) || built.adapter.baseArgs.length === 0) {
        modal.message = tr(state, "err.baseArgsInvalid");
        return;
      }
      if (!built.probeModel) {
        modal.message = tr(state, "err.probeModelRequired");
        return;
      }
      const formSnapshot = {
        type: modal.type || "form",
        purpose: modal.purpose,
        title: modal.title,
        fields: modal.fields.map((f) => ({ ...f })),
        focusIndex: modal.focusIndex,
        editing: false,
        message: "",
        meta: { ...meta },
      };
      closeModal(state);
      startAdapterProbe(state, built.name, built.adapter, built.probeModel, formSnapshot);
      return;
    }
    case "mapping-add":
    case "mapping-edit": {
      const logical = String(values.logicalModel || "").trim();
      const resolvedId = String(values.resolvedId || "").trim();
      if (!logical) {
        modal.message = tr(state, "err.logicalModelRequired");
        return;
      }
      if (!resolvedId) {
        modal.message = tr(state, "err.resolvedModelRequired");
        return;
      }
      const cli = meta.cli;
      const raw = getRaw(state);
      if (meta.originalLogical && meta.originalLogical !== logical) {
        store.setAdapterModelMap(raw, state.defaultCfg, cli, meta.originalLogical, null);
      }
      const tier = String(values.tier || "").trim();
      const effort = String(values.reasoningEffort || "").trim();
      const ctx = String(values.contextWindow || "").trim();
      let mappingValue;
      if (tier || effort || ctx) {
        mappingValue = { id: resolvedId };
        if (tier) mappingValue.tier = tier;
        if (effort) mappingValue.reasoningEffort = effort;
        if (ctx) mappingValue.contextWindow = ctx;
      } else {
        mappingValue = resolvedId;
      }
      store.setAdapterModelMap(raw, state.defaultCfg, cli, logical, mappingValue);
      closeModal(state);
      if (persist(state, `adapters.${cli}.models`, logical)) {
        appendStatus(
          state,
          tr(state, "status.mappingSaved", { cli, logical, resolved: resolvedId })
        );
      }
      return;
    }
    case "lane-new": {
      const name = String(values.name || "").trim();
      if (!name) {
        modal.message = tr(state, "err.laneNameRequired");
        return;
      }
      const raw = getRaw(state);
      store.updateLaneCandidates(raw, state.mergedCfg, name, []);
      const lane = raw.lanes[name];
      if (String(values.description || "").trim()) {
        lane.description = String(values.description).trim();
      }
      const maxTurns = Number(values.maxTurns);
      if (Number.isFinite(maxTurns) && maxTurns > 0) lane.maxTurns = Math.floor(maxTurns);
      const priority = parseListInput(values.cliPriority);
      if (priority.length > 0) lane.cliPriority = priority;
      closeModal(state);
      if (persist(state, "lanes", name)) {
        appendStatus(state, tr(state, "status.laneCreated", { name }));
      }
      return;
    }
    case "lane-edit": {
      const raw = getRaw(state);
      const laneName = meta.laneName;
      const metaObj = {};
      const desc = String(values.description || "").trim();
      metaObj.description = desc || null;
      const maxTurns = Number(values.maxTurns);
      metaObj.maxTurns =
        String(values.maxTurns || "").trim() && Number.isFinite(maxTurns) && maxTurns > 0
          ? Math.floor(maxTurns)
          : null;
      const priority = parseListInput(values.cliPriority);
      metaObj.cliPriority = priority.length > 0 ? priority : null;
      store.upsertLaneMeta(raw, laneName, metaObj);
      closeModal(state);
      if (persist(state, "lanes", laneName)) {
        appendStatus(state, tr(state, "status.laneUpdated", { name: laneName }));
      }
      return;
    }
    case "lane-candidate-add": {
      const logical = String(values.logicalModel || "").trim();
      const cli = String(values.cli || "").trim();
      if (!logical) {
        const modelField = (modal.fields || []).find((f) => f && f.key === "logicalModel");
        const hasCallable =
          modelField &&
          Array.isArray(modelField.options) &&
          modelField.options.some((opt) => String(opt || "").trim() !== "");
        modal.message = tr(
          state,
          hasCallable ? "err.callableModelRequired" : "err.noCallableModels"
        );
        return;
      }
      const raw = getRaw(state);
      const overrides = {};
      if (cli) overrides.cli = cli;
      if (String(values.tier || "").trim()) overrides.tier = String(values.tier).trim();
      if (String(values.reasoningEffort || "").trim()) {
        overrides.reasoningEffort = String(values.reasoningEffort).trim();
      }
      if (String(values.contextWindow || "").trim()) {
        overrides.contextWindow = String(values.contextWindow).trim();
      }
      const candidate =
        Object.keys(overrides).length > 0 ? { model: logical, ...overrides } : logical;
      const laneName = meta.laneName;
      const lane = (state.mergedCfg.lanes || {})[laneName] || {};
      const next = Array.isArray(lane.candidates) ? lane.candidates.slice() : [];
      next.push(candidate);
      store.updateLaneCandidates(raw, state.mergedCfg, laneName, next);
      closeModal(state);
      if (persist(state, `lanes.${laneName}`, "candidates")) {
        appendStatus(
          state,
          tr(state, "status.candidateAdded", { lane: laneName, model: logical })
        );
      }
      return;
    }
    case "lane-candidate-edit": {
      const logical = String(values.logicalModel || "").trim();
      const cli = String(values.cli || "").trim();
      if (!logical) {
        const modelField = (modal.fields || []).find((f) => f && f.key === "logicalModel");
        const hasCallable =
          modelField &&
          Array.isArray(modelField.options) &&
          modelField.options.some((opt) => String(opt || "").trim() !== "");
        modal.message = tr(
          state,
          hasCallable ? "err.callableModelRequired" : "err.noCallableModels"
        );
        return;
      }
      const raw = getRaw(state);
      const laneName = meta.laneName;
      const lane = (state.mergedCfg.lanes || {})[laneName] || {};
      const next = Array.isArray(lane.candidates) ? lane.candidates.slice() : [];
      const idx = meta.index;
      const existing = next[idx];
      const wasObject = isPlainObject(existing);
      const base = wasObject ? { ...existing } : {};
      delete base.cli;
      delete base.tier;
      delete base.reasoningEffort;
      delete base.contextWindow;
      base.model = logical;
      if (cli) base.cli = cli;
      if (String(values.tier || "").trim()) base.tier = String(values.tier).trim();
      if (String(values.reasoningEffort || "").trim()) {
        base.reasoningEffort = String(values.reasoningEffort).trim();
      }
      if (String(values.contextWindow || "").trim()) {
        base.contextWindow = String(values.contextWindow).trim();
      }
      const onlyModel = Object.keys(base).length === 1 && base.model;
      const candidate = onlyModel ? logical : base;
      next[idx] = candidate;
      store.updateLaneCandidates(raw, state.mergedCfg, laneName, next);
      closeModal(state);
      if (persist(state, `lanes.${laneName}`, "candidates")) {
        appendStatus(
          state,
          tr(state, "status.candidateUpdated", {
            lane: laneName,
            index: idx + 1,
          })
        );
      }
      return;
    }
    case "catalog-add":
    case "catalog-edit": {
      const name = String(values.name || "").trim();
      if (!name) {
        modal.message = tr(state, "err.logicalModelRequired");
        return;
      }
      const raw = getRaw(state);
      if (meta.originalName && meta.originalName !== name) {
        store.resetSectionToDefault(raw, "models", meta.originalName);
      }
      const existing =
        (state.mergedCfg.models || {})[meta.originalName || name] || {};
      const description =
        values.description !== undefined ? String(values.description).trim() : existing.description || "";
      const tier = String(values.tier || "low").trim();
      const effort = String(values.reasoningEffort || "high").trim();
      const ctx = String(values.contextWindow || "400k").trim();
      store.upsertLogicalModel(raw, name, {
        description,
        tier,
        reasoningEffort: effort,
        contextWindow: ctx,
      });
      closeModal(state);
      if (persist(state, "models", name)) {
        appendStatus(state, tr(state, "status.modelSaved", { name }));
      }
      return;
    }
    case "profile-new":
    case "profile-edit": {
      const name = String(values.name || "").trim();
      if (!name) {
        modal.message = tr(state, "err.profileNameRequired");
        return;
      }
      const raw = getRaw(state);
      if (meta.originalName && meta.originalName !== name) {
        store.resetSectionToDefault(raw, "profiles", meta.originalName);
      }
      const existing =
        (state.mergedCfg.profiles || {})[meta.originalName || name] || {};
      const poolPriority = parseListInput(values.poolPriority);
      const allowedTiers = parseListInput(values.allowedTiers);
      const downgradeEffort =
        values.downgradeEffort === true || values.downgradeEffort === "true";
      const capContext = String(values.capContext || "").trim();
      const profileObj = {
        description: existing.description || "",
        poolPriority,
        allowedTiers,
        downgradeEffort,
        capContext,
      };
      store.upsertProfile(raw, name, profileObj);
      closeModal(state);
      if (persist(state, "profiles", name)) {
        appendStatus(state, tr(state, "status.profileSaved", { name }));
      }
      return;
    }
    case "preset-import": {
      const presetPath = String(values.presetPath || "").trim();
      if (!presetPath) {
        modal.message = tr(state, "err.presetPathRequired");
        return;
      }
      const mode = values.mode === "append" ? "append" : "replace";
      const copyToPresetsDir =
        values.copyToLocal === true || values.copyToLocal === "true";
      const raw = getRaw(state);
      let result;
      try {
        result = store.importPreset(raw, presetPath, {
          workDir: state.workDir,
          homeDir: state.homeDir,
          mode,
          copyToPresetsDir,
        });
      } catch (err) {
        modal.message = err && err.message ? err.message : String(err);
        return;
      }
      closeModal(state);
      if (persist(state, "extends", undefined)) {
        const laneCount = Object.keys((state.mergedCfg && state.mergedCfg.lanes) || {})
          .length;
        const presetName =
          (result.meta && result.meta.name) ||
          (state.presetCfg && state.presetCfg.meta && state.presetCfg.meta.name) ||
          "preset";
        const copied = copyToPresetsDir ? tr(state, "status.presetCopied") : "";
        appendStatus(
          state,
          tr(state, "status.presetImportedDetail", {
            name: presetName,
            lanes: laneCount,
            mode,
            copied,
          })
        );
      }
      return;
    }
    case "preset-export": {
      const outputPath = String(values.outputPath || "").trim();
      if (!outputPath) {
        modal.message = tr(state, "err.outputPathRequired");
        return;
      }
      const name = String(values.name || "").trim();
      const description = String(values.description || "").trim();
      const resolvedOutputPath = path.isAbsolute(outputPath)
        ? outputPath
        : path.resolve(state.workDir || process.cwd(), outputPath);
      try {
        store.exportPreset(state.mergedCfg, resolvedOutputPath, { name, description });
      } catch (err) {
        modal.message = err && err.message ? err.message : String(err);
        return;
      }
      closeModal(state);
      appendStatus(
        state,
        `${tr(state, "status.presetExported")} -> ${resolvedOutputPath}`
      );
      return;
    }
    case "trust-dir": {
      const val = String(values.dir || "").trim();
      if (!val) {
        modal.message = tr(state, "err.targetDirRequired");
        return;
      }
      closeModal(state);
      state.trustTargetDir = trustManager.normalizeTrustPath(val, "native");
      state.trustLastResults = [];
      refreshTrustEntries(state);
      appendStatus(
        state,
        tr(state, "status.targetDirUpdated", { dir: state.trustTargetDir })
      );
      return;
    }
    case "offload-policy": {
      const parseThreshold = (rawValue, minValue, errKey) => {
        if (rawValue === null || rawValue === undefined || String(rawValue).trim() === "") {
          return { ok: true, value: null };
        }
        const text = typeof rawValue === "string" ? rawValue.trim() : rawValue;
        if (typeof text === "string" && !/^[+-]?\d+$/.test(text)) {
          return { ok: false, message: tr(state, errKey) };
        }
        const num = typeof text === "number" ? text : Number(text);
        if (!Number.isSafeInteger(num) || num < minValue) {
          return { ok: false, message: tr(state, errKey) };
        }
        return { ok: true, value: num };
      };
      const offload = parseThreshold(
        values.offloadLineThreshold,
        300,
        "err.offloadLineThresholdInvalid"
      );
      const lines = parseThreshold(
        values.scoutReadLinesThreshold,
        100,
        "err.scoutReadLinesInvalid"
      );
      const files = parseThreshold(
        values.scoutReadFilesThreshold,
        1,
        "err.scoutReadFilesInvalid"
      );
      if (!offload.ok) {
        modal.message = offload.message;
        return;
      }
      if (!lines.ok) {
        modal.message = lines.message;
        return;
      }
      if (!files.ok) {
        modal.message = files.message;
        return;
      }
      const raw = getRaw(state);
      try {
        store.setOffloadLineThreshold(raw, state.defaultCfg, offload.value);
        store.setScoutReadPolicy(raw, state.defaultCfg, {
          lines: lines.value,
          files: files.value,
        });
      } catch (err) {
        modal.message = err && err.message ? err.message : String(err);
        return;
      }
      closeModal(state);
      if (persist(state, "offloadLineThreshold", undefined)) {
        const policy = dispatchLib.resolveOffloadPolicy(state.mergedCfg);
        appendStatus(
          state,
          tr(state, "status.offloadPolicySaved", {
            offload: policy.lineThreshold,
            lines: policy.scoutReadLinesThreshold,
            files: policy.scoutReadFilesThreshold,
          })
        );
      }
      return;
    }
    default:
      closeModal(state);
  }
}

// ---------------------------------------------------------------------------
// probe flow
// ---------------------------------------------------------------------------

function startAdapterProbe(state, adapterName, adapterObj, probeModel, formSnapshot) {
  const modal = {
    type: "probe",
    phase: "running",
    adapterName,
    adapterObj,
    probeModel,
    elapsedMs: 0,
    startedAt: Date.now(),
    result: null,
    controller: new AbortController(),
    formSnapshot,
    mode: "adapter",
    allowForceDisabled: true,
  };
  const onSave = (saveMode) => finalizeAdapterSave(state, modal, saveMode);
  const onRetry = () => {
    closeModal(state);
    if (formSnapshot) {
      openModal(state, {
        type: "form",
        ...formSnapshot,
        editing: false,
        message: "",
        fields: formSnapshot.fields.map((f) => ({ ...f })),
      });
    }
  };
  modal.onSave = onSave;
  modal.onRetry = onRetry;
  openModal(state, modal);
  runProbe(state, modal);
}

function startSimpleProbe(state, adapterName, adapterObj, probeModel) {
  const modal = {
    type: "probe",
    phase: "running",
    adapterName,
    probeModel,
    adapterObj,
    elapsedMs: 0,
    startedAt: Date.now(),
    result: null,
    controller: new AbortController(),
    formSnapshot: null,
    mode: "test",
    allowForceDisabled: false,
  };
  modal.onSave = () => closeModal(state);
  modal.onRetry = () => closeModal(state);
  openModal(state, modal);
  runProbe(state, modal);
}

function runProbe(state, modal) {
  if (state._probeTimer) clearInterval(state._probeTimer);
  state._probeTimer = setInterval(() => {
    if (!state.modal || state.modal !== modal || modal.phase !== "running") return;
    state.uiTick = (state.uiTick || 0) + 1;
    modal.elapsedMs = Date.now() - modal.startedAt;
    safeRender(state);
  }, 100);
  if (state._probeTimer && typeof state._probeTimer.unref === "function") {
    state._probeTimer.unref();
  }
  probeAdapterHeadless(modal.adapterName, modal.adapterObj, modal.probeModel, {
    modelCatalog: (state.mergedCfg && state.mergedCfg.models) || {},
    timeoutMs: state.probeTimeoutMs || 45000,
    signal: modal.controller.signal,
  })
    .then((result) => {
      if (state._probeTimer) {
        clearInterval(state._probeTimer);
        state._probeTimer = null;
      }
      if (result && (result.resolvedPath || result.version)) {
        state.probeCache = {
          ...(state.probeCache || {}),
          [modal.adapterName]: {
            resolvedPath: result.resolvedPath || "",
            version: result.version || "",
            status: result.status || "",
          },
        };
      }
      modal.result = result;
      modal.elapsedMs = result.durationMs;
      modal.phase = "result";
      safeRender(state);
    })
    .catch((err) => {
      if (state._probeTimer) {
        clearInterval(state._probeTimer);
        state._probeTimer = null;
      }
      modal.result = {
        status: "FAIL",
        stage: "probe",
        reason: err && err.message ? err.message : String(err),
        durationMs: Date.now() - modal.startedAt,
        stderrSnippet: "",
        stdoutSnippet: "",
        commandPreview: "",
      };
      modal.phase = "result";
      safeRender(state);
    });
}

function ensureDisabledCli(raw, mergedCfg, cliName) {
  const current = Array.isArray(mergedCfg.disabledClis) ? mergedCfg.disabledClis : [];
  if (current.includes(cliName)) return;
  raw.disabledClis = [...current, cliName];
}

function finalizeAdapterSave(state, modal, saveMode) {
  const snap = modal.formSnapshot;
  if (!snap) {
    closeModal(state);
    return;
  }
  const built = buildAdapterFromForm(snap);
  const name = built.name;
  const raw = getRaw(state);
  const meta = snap.meta || {};
  const result = modal.result || {};

  if (saveMode === "disabled") {
    ensureDisabledCli(raw, state.mergedCfg, name);
  }
  if (meta.isEdit && meta.originalName && meta.originalName !== name) {
    const builtinAdapters = (state.defaultCfg && state.defaultCfg.adapters) || {};
    if (!Object.prototype.hasOwnProperty.call(builtinAdapters, meta.originalName)) {
      if (isPlainObject(raw.adapters) && raw.adapters[meta.originalName]) {
        delete raw.adapters[meta.originalName];
      }
    }
  }
  store.upsertAdapter(raw, name, built.adapter);

  if (saveMode !== "disabled" && result.status !== "FAIL") {
    if (built.probeModel) {
      const resolvedId = result.resolvedModel || built.probeModel;
      store.setAdapterModelMap(
        raw,
        state.defaultCfg,
        name,
        built.probeModel,
        resolvedId
      );
    }
    const drainName = `drain-${name}`;
    const profiles = (state.mergedCfg && state.mergedCfg.profiles) || {};
    if (!Object.prototype.hasOwnProperty.call(profiles, drainName)) {
      const priority = [name];
      for (const c of (state.defaultCfg && state.defaultCfg.defaultCliPriority) || []) {
        if (!priority.includes(c)) priority.push(c);
      }
      store.upsertProfile(raw, drainName, {
        description: tr(state, "config.drainProfileDesc", { name }),
        poolPriority: priority,
        allowedTiers: [],
        downgradeEffort: false,
        capContext: "",
      });
    }
  }

  closeModal(state);
  if (persist(state, `adapters.${name}`, undefined)) {
    if (saveMode === "disabled") {
      appendStatus(
        state,
        tr(state, "status.adapterSavedDisabled", { name })
      );
    } else if (result.status === "WARN") {
      appendStatus(state, tr(state, "status.adapterSavedWarn", { name }));
    } else {
      appendStatus(state, tr(state, "status.adapterSavedPass", { name }));
    }
  }
}

// ---------------------------------------------------------------------------
// opening forms for other tabs
// ---------------------------------------------------------------------------

function openMappingForm(state, cli, logicalName) {
  const adapter = ((state.mergedCfg.adapters || {})[cli]) || {};
  const models = isPlainObject(adapter.models) ? adapter.models : {};
  const existing = logicalName !== undefined && Object.prototype.hasOwnProperty.call(models, logicalName)
    ? models[logicalName]
    : undefined;
  const resolved = logicalName
    ? dispatchLib.resolveAdapterModel(
        logicalName,
        adapter,
        state.mergedCfg.models || {}
      )
    : { resolvedModel: "", tier: "", reasoningEffort: "", contextWindow: "" };
  const entryObj = isPlainObject(existing) ? existing : {};
  openModal(state, {
    type: "form",
    purpose: existing !== undefined ? "mapping-edit" : "mapping-add",
    title: `${cli} Model Mapping`,
    fields: [
      makeField("logicalModel", tr(state, "form.field.logicalModel"), logicalName || ""),
      makeField(
        "resolvedId",
        tr(state, "form.field.resolvedIdShort"),
        existing === undefined
          ? ""
          : resolved.resolvedModel || resolved.model || logicalName || ""
      ),
      makeField(
        "tier",
        tr(state, "form.field.overrideTier"),
        entryObj.tier || "",
        "enum",
        enumOptionsWith(entryObj.tier || "", ["", ...TIERS])
      ),
      makeField(
        "reasoningEffort",
        tr(state, "form.field.overrideEffort"),
        entryObj.reasoningEffort || "",
        "text"
      ),
      makeField(
        "contextWindow",
        tr(state, "form.field.overrideContext"),
        entryObj.contextWindow || "",
        "enum",
        enumOptionsWith(entryObj.contextWindow || "", ["", ...CONTEXT_OPTIONS])
      ),
    ],
    focusIndex: 0,
    editing: false,
    meta: { cli, originalLogical: logicalName || null },
  });
}

function getMappingEntries(state, cli) {
  const adapter = ((state.mergedCfg.adapters || {})[cli]) || {};
  const adapterModels = isPlainObject(adapter.models) ? adapter.models : {};
  const set = new Set(Object.keys(adapterModels));
  for (const lane of Object.values(state.mergedCfg.lanes || {})) {
    if (!lane || !Array.isArray(lane.candidates)) continue;
    for (const raw of lane.candidates) {
      const logical = typeof raw === "string" ? raw : raw && raw.model;
      if (typeof logical !== "string" || !logical) continue;
      if (
        Object.prototype.hasOwnProperty.call(adapterModels, logical) ||
        (isPlainObject(raw) && raw.cli === cli)
      ) {
        set.add(logical);
      }
    }
  }
  return [...set];
}

function openCatalogForm(state, modelName) {
  const existing =
    modelName !== undefined ? (state.mergedCfg.models || {})[modelName] || {} : {};
  openModal(state, {
    type: "form",
    purpose: modelName !== undefined ? "catalog-edit" : "catalog-add",
    title:
      modelName !== undefined
        ? tr(state, "form.title.editModel", { name: modelName })
        : tr(state, "form.title.addModel"),
    fields: [
      makeField("name", tr(state, "form.field.logicalModel"), modelName || ""),
      makeField("description", tr(state, "form.field.description"), existing.description || ""),
      makeField("tier", "tier", existing.tier || "low", "enum", enumOptionsWith(existing.tier || "", TIERS)),
      makeField("reasoningEffort", "reasoningEffort", existing.reasoningEffort || "high", "enum", enumOptionsWith(existing.reasoningEffort || "", EFFORTS)),
      makeField("contextWindow", "contextWindow", existing.contextWindow || "400k", "enum", enumOptionsWith(existing.contextWindow || "", CONTEXT_OPTIONS)),
    ],
    focusIndex: 0,
    editing: false,
    meta: { originalName: modelName || null },
  });
}

function openLaneNewForm(state) {
  openModal(state, {
    type: "form",
    purpose: "lane-new",
    title: tr(state, "form.title.addLane"),
    fields: [
      makeField("name", tr(state, "form.field.laneName"), ""),
      makeField("description", tr(state, "form.field.description"), ""),
      makeField("maxTurns", "maxTurns", "25"),
      makeField("cliPriority", tr(state, "form.field.cliPriority"), ""),
    ],
    focusIndex: 0,
    editing: false,
    meta: {},
  });
}

function openLaneEditForm(state, laneName) {
  const lane = (state.mergedCfg.lanes || {})[laneName] || {};
  openModal(state, {
    type: "form",
    purpose: "lane-edit",
    title: tr(state, "form.title.editLane", { name: laneName }),
    fields: [
      makeField("description", tr(state, "form.field.description"), lane.description || ""),
      makeField("maxTurns", "maxTurns", lane.maxTurns === undefined ? "" : String(lane.maxTurns)),
      makeField(
        "cliPriority",
        tr(state, "form.field.cliPriority"),
        Array.isArray(lane.cliPriority) ? lane.cliPriority.join(",") : ""
      ),
    ],
    focusIndex: 0,
    editing: false,
    meta: { laneName },
  });
}

function getLaneCandidate(state, laneName, index) {
  const lane = (state.mergedCfg.lanes || {})[laneName] || {};
  const list = Array.isArray(lane.candidates) ? lane.candidates : [];
  return { lane, list, item: list[index] };
}

function getLaneCliOrder(cfg, laneCfg) {
  const adapters = (cfg && cfg.adapters) || {};
  const declared = Object.keys(adapters);
  const priority =
    laneCfg && Array.isArray(laneCfg.cliPriority) && laneCfg.cliPriority.length > 0
      ? laneCfg.cliPriority
      : Array.isArray(cfg && cfg.defaultCliPriority) && cfg.defaultCliPriority.length > 0
        ? cfg.defaultCliPriority
        : declared;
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

function buildCallableModelOptions(state, laneName, cli, existingModel = "") {
  const cfg = state.mergedCfg || {};
  const adapters = cfg.adapters || {};
  const catalog = cfg.models || {};
  const lane = (cfg.lanes || {})[laneName] || {};
  const options = [];
  const optionLabels = {};

  if (cli) {
    const adapter = adapters[cli];
    const modelMap = adapter && isPlainObject(adapter.models) ? adapter.models : {};
    for (const [logical, entry] of Object.entries(modelMap)) {
      if (entry === null || entry === undefined) continue;
      options.push(logical);
      const resolved = dispatchLib.resolveAdapterModel(logical, adapter, catalog);
      const realId = resolved.resolvedModel || resolved.model || logical;
      optionLabels[logical] = realId !== logical ? `${logical} -> ${realId}` : logical;
    }
  } else {
    const cliOrder = getLaneCliOrder(cfg, lane);
    const modelClis = new Map();
    for (const adapterKey of cliOrder) {
      const adapter = adapters[adapterKey];
      const modelMap = adapter && isPlainObject(adapter.models) ? adapter.models : {};
      for (const [logical, entry] of Object.entries(modelMap)) {
        if (entry === null || entry === undefined) continue;
        if (!modelClis.has(logical)) modelClis.set(logical, []);
        modelClis.get(logical).push(adapterKey);
      }
    }
    for (const [logical, clis] of modelClis.entries()) {
      options.push(logical);
      optionLabels[logical] = `${logical} (${clis.join(", ")})`;
    }
  }

  const hasCallable = options.length > 0;
  if (existingModel && !options.includes(existingModel)) {
    options.unshift(existingModel);
    optionLabels[existingModel] = `${existingModel} (${tr(state, "form.option.unmapped")})`;
  }
  if (options.length === 0) {
    options.push("");
    optionLabels[""] = tr(state, "form.option.noCallableModels");
  }
  return { options, optionLabels, hasCallable };
}

function syncCandidateModelField(state, modal) {
  if (!modal || (modal.purpose !== "lane-candidate-add" && modal.purpose !== "lane-candidate-edit")) {
    return;
  }
  const fields = modal.fields || [];
  const cliField = fields.find((f) => f && f.key === "cli");
  const modelField = fields.find((f) => f && f.key === "logicalModel");
  if (!cliField || !modelField) return;
  const laneName = modal.meta && modal.meta.laneName;
  const existingModel = (modal.meta && modal.meta.existingModel) || "";
  const { options, optionLabels, hasCallable } = buildCallableModelOptions(
    state,
    laneName,
    String(cliField.value || ""),
    existingModel
  );
  modelField.options = options;
  modelField.optionLabels = optionLabels;
  if (!options.includes(modelField.value)) {
    modelField.value = options[0] || "";
  }
  const noCallableMsg = tr(state, "err.noCallableModels");
  if (!hasCallable && !existingModel) {
    modal.message = noCallableMsg;
  } else if (modal.message === noCallableMsg) {
    modal.message = "";
  }
}

function openCandidateAddForm(state, laneName) {
  const lane = (state.mergedCfg.lanes || {})[laneName] || {};
  const adapters = getLaneCliOrder(state.mergedCfg, lane);
  const cliOptions = ["", ...adapters];
  const cliLabels = { "": tr(state, "form.option.autoPlatform") };
  const { options, optionLabels, hasCallable } = buildCallableModelOptions(state, laneName, "");
  openModal(state, {
    type: "form",
    purpose: "lane-candidate-add",
    title: tr(state, "form.title.addCandidate", { lane: laneName }),
    fields: [
      makeField("cli", tr(state, "form.field.platform"), "", "enum", cliOptions, cliLabels),
      makeField(
        "logicalModel",
        tr(state, "form.field.callableModel"),
        options[0] || "",
        "enum",
        options,
        optionLabels
      ),
      makeField("tier", tr(state, "form.field.tier"), "", "enum", ["", ...TIERS]),
      makeField("reasoningEffort", tr(state, "form.field.effort"), "", "enum", ["", ...EFFORTS]),
      makeField("contextWindow", tr(state, "form.field.contextOptional"), "", "enum", ["", ...CONTEXT_OPTIONS]),
    ],
    focusIndex: 1,
    editing: false,
    message: hasCallable ? "" : tr(state, "err.noCallableModels"),
    meta: { laneName },
  });
}

function openCandidateEditForm(state, laneName, index) {
  const { lane, item } = getLaneCandidate(state, laneName, index);
  if (item === undefined) return;
  const obj = isPlainObject(item) ? item : { model: item };
  const adapters = getLaneCliOrder(state.mergedCfg, lane);
  const cli = obj.cli || "";
  const cliOptions = enumOptionsWith(cli, ["", ...adapters]);
  const cliLabels = { "": tr(state, "form.option.autoPlatform") };
  const currentModel = obj.model || "";
  const { options, optionLabels, hasCallable } = buildCallableModelOptions(
    state,
    laneName,
    cli,
    currentModel
  );
  openModal(state, {
    type: "form",
    purpose: "lane-candidate-edit",
    title: tr(state, "form.title.editCandidate", {
      lane: laneName,
      index: index + 1,
    }),
    fields: [
      makeField("cli", tr(state, "form.field.platform"), cli, "enum", cliOptions, cliLabels),
      makeField(
        "logicalModel",
        tr(state, "form.field.callableModel"),
        currentModel || options[0] || "",
        "enum",
        options,
        optionLabels
      ),
      makeField("tier", tr(state, "form.field.tier"), obj.tier || "", "enum", enumOptionsWith(obj.tier || "", ["", ...TIERS])),
      makeField("reasoningEffort", tr(state, "form.field.effort"), obj.reasoningEffort || "", "enum", enumOptionsWith(obj.reasoningEffort || "", ["", ...EFFORTS])),
      makeField("contextWindow", tr(state, "form.field.contextOptional"), obj.contextWindow || "", "enum", enumOptionsWith(obj.contextWindow || "", ["", ...CONTEXT_OPTIONS])),
    ],
    focusIndex: 1,
    editing: false,
    message: hasCallable || currentModel ? "" : tr(state, "err.noCallableModels"),
    meta: { laneName, index, existingModel: currentModel },
  });
}

function openOffloadPolicyForm(state) {
  const policy = dispatchLib.resolveOffloadPolicy(state.mergedCfg || {});
  const offloadThreshold =
    policy.offloadLineThreshold !== undefined
      ? policy.offloadLineThreshold
      : policy.lineThreshold;
  openModal(state, {
    type: "form",
    purpose: "offload-policy",
    title: tr(state, "form.title.offloadPolicy"),
    fields: [
      makeField(
        "offloadLineThreshold",
        tr(state, "form.field.offloadLineThreshold"),
        String(offloadThreshold)
      ),
      makeField(
        "scoutReadLinesThreshold",
        tr(state, "form.field.scoutReadLinesThreshold"),
        String(policy.scoutReadLinesThreshold)
      ),
      makeField(
        "scoutReadFilesThreshold",
        tr(state, "form.field.scoutReadFilesThreshold"),
        String(policy.scoutReadFilesThreshold)
      ),
    ],
    focusIndex: 0,
    message: "",
    meta: {},
  });
}

function openImportPresetForm(state) {
  const localDefault = path.join(
    state.workDir || process.cwd(),
    "presets",
    "default.preset.json"
  );
  const repoDefault = path.resolve(
    __dirname,
    "..",
    "presets",
    "default.preset.json"
  );
  let presetPath = "";
  let copyByDefault = false;
  try {
    if (fs.existsSync(localDefault)) {
      presetPath = localDefault;
    } else if (fs.existsSync(repoDefault)) {
      presetPath = repoDefault;
      copyByDefault = true;
    }
  } catch {}
  openModal(state, {
    type: "form",
    purpose: "preset-import",
    title: tr(state, "form.title.importPreset"),
    fields: [
      makeField("presetPath", tr(state, "form.field.presetPath"), presetPath),
      makeField("mode", tr(state, "form.field.importMode"), "replace", "enum", ["replace", "append"]),
      makeField("copyToLocal", tr(state, "form.field.copyToPresets"), copyByDefault, "bool"),
    ],
    focusIndex: 0,
    editing: false,
    meta: {},
  });
}

function openExportPresetForm(state) {
  const cfg = state.mergedCfg || {};
  const meta = isPlainObject(cfg.meta) ? cfg.meta : {};
  openModal(state, {
    type: "form",
    purpose: "preset-export",
    title: tr(state, "form.title.exportPreset"),
    fields: [
      makeField("outputPath", tr(state, "form.field.outputPath"), "./my-router.preset.json"),
      makeField("name", tr(state, "form.field.presetName"), meta.name || "custom-preset"),
      makeField("description", tr(state, "form.field.description"), meta.description || ""),
    ],
    focusIndex: 0,
    editing: false,
    meta: {},
  });
}

function openProfileForm(state, profileName) {
  const existing = profileName !== undefined
    ? (state.mergedCfg.profiles || {})[profileName] || {}
    : {};
  openModal(state, {
    type: "form",
    purpose: profileName !== undefined ? "profile-edit" : "profile-new",
    title:
      profileName !== undefined
        ? tr(state, "form.title.editProfile", { name: profileName })
        : tr(state, "form.title.addProfile"),
    fields: [
      makeField("name", tr(state, "form.field.profileName"), profileName || ""),
      makeField(
        "poolPriority",
        tr(state, "form.field.poolPriority"),
        Array.isArray(existing.poolPriority) ? existing.poolPriority.join(",") : ""
      ),
      makeField(
        "allowedTiers",
        tr(state, "form.field.allowedTiers"),
        Array.isArray(existing.allowedTiers) ? existing.allowedTiers.join(",") : ""
      ),
      makeField("downgradeEffort", "downgradeEffort", Boolean(existing.downgradeEffort), "enum", [true, false]),
      makeField("capContext", "capContext", existing.capContext || "", "enum", enumOptionsWith(existing.capContext || "", ["", ...CONTEXT_OPTIONS])),
    ],
    focusIndex: 0,
    editing: false,
    meta: { originalName: profileName || null },
  });
}

// ---------------------------------------------------------------------------
// key handling
// ---------------------------------------------------------------------------

function cycleField(field, dir) {
  const options = Array.isArray(field.options) && field.options.length > 0
    ? field.options
    : field.type === "bool"
      ? [true, false]
      : [];
  if (options.length === 0) return;
  let idx = options.indexOf(field.value);
  if (idx === -1) idx = 0;
  const nextIdx = (idx + dir + options.length) % options.length;
  field.value = options[nextIdx];
}

function openLanguageModal(state) {
  const currentLang = (state.ui && state.ui.lang) || "zh";
  const focusIndex = Math.max(
    0,
    LANG_OPTIONS.findIndex((o) => o.id === currentLang)
  );
  openModal(state, {
    type: "language",
    title: "语言切换 / Language",
    options: LANG_OPTIONS,
    focusIndex,
    currentLang,
  });
}

function applyLanguageSelection(state, nextLang) {
  const normalized = normalizeLang(nextLang) || "zh";
  const uiDepth = state.ui ? state.ui.colorDepth : undefined;
  state.ui = {
    ...(state.ui || { theme: "mono", glyphs: "ascii" }),
    lang: normalized,
  };
  if (uiDepth !== undefined) setUiColorDepth(state, uiDepth);
  const hadRawError = Boolean(state.rawError);
  let saved = false;
  if (!hadRawError) {
    const rawTarget = getRaw(state);
    rawTarget.tui = {
      ...(isPlainObject(rawTarget.tui) ? rawTarget.tui : {}),
      lang: normalized,
    };
    saved = persist(state, "tui", "lang");
    state.ui = { ...(state.ui || {}), lang: normalized };
    if (uiDepth !== undefined) setUiColorDepth(state, uiDepth);
  }
  closeModal(state);
  const base = tr(state, "status.langSwitched");
  const sessionOnly = hadRawError || !saved;
  state.statusMessage = sessionOnly
    ? `${base} (${tr(state, "status.langSessionOnly")})`
    : base;
  state.statusAt = Date.now();
  if (!sessionOnly) state.errorMessage = "";
}

function handleLanguageKey(state, modal, str, key) {
  const options =
    Array.isArray(modal.options) && modal.options.length > 0
      ? modal.options
      : LANG_OPTIONS;
  const len = options.length;
  if (len === 0) {
    closeModal(state);
    return;
  }
  let idx = Number.isInteger(modal.focusIndex) ? modal.focusIndex : 0;
  if (idx < 0 || idx >= len) idx = 0;
  const name = key && key.name;
  if (name === "up" || str === "k") {
    modal.focusIndex = (idx - 1 + len) % len;
    return;
  }
  if (name === "down" || str === "j") {
    modal.focusIndex = (idx + 1) % len;
    return;
  }
  if (str === "1" || str === "2") {
    const target = options[Number(str) - 1];
    if (target) applyLanguageSelection(state, target.id);
    return;
  }
  if (
    name === "return" ||
    name === "enter" ||
    name === "space" ||
    str === " "
  ) {
    const target = options[idx];
    if (target) applyLanguageSelection(state, target.id);
    return;
  }
  if (name === "escape" || str === "q") {
    closeModal(state);
  }
}

function openThemeModal(state) {
  const options = THEME_OPTIONS;
  const currentTheme = (state.ui && state.ui.theme) || "mono";
  const focusIndex = Math.max(
    0,
    options.findIndex((o) => o && o.id === currentTheme)
  );
  openModal(state, {
    type: "theme",
    title: tr(state, "themeModal.title"),
    options,
    focusIndex,
    originalTheme: currentTheme,
    savedTheme: currentTheme,
    noColor: Boolean(process.env && process.env.NO_COLOR),
  });
}

function applyThemeSelection(state, nextTheme) {
  const theme = THEME_VALUES.includes(nextTheme) ? nextTheme : "mono";
  setUiTheme(state, theme);
  const hadRawError = Boolean(state.rawError);
  let saved = false;
  if (!hadRawError) {
    const rawTarget = getRaw(state);
    rawTarget.tui = {
      ...(isPlainObject(rawTarget.tui) ? rawTarget.tui : {}),
      theme,
    };
    saved = persist(state, "tui", "theme");
    setUiTheme(state, theme);
  }
  closeModal(state);
  const base = tr(state, "status.themeSwitched", { theme });
  const sessionOnly = hadRawError || !saved;
  state.statusMessage = sessionOnly
    ? `${base} (${tr(state, "status.themeSessionOnly")})`
    : base;
  state.statusAt = Date.now();
  if (!sessionOnly) state.errorMessage = "";
}

function handleThemeKey(state, modal, str, key) {
  const options =
    Array.isArray(modal.options) && modal.options.length > 0
      ? modal.options
      : THEME_OPTIONS;
  const len = options.length;
  if (len === 0) {
    closeModal(state);
    return;
  }
  let idx = Number.isInteger(modal.focusIndex) ? modal.focusIndex : 0;
  if (idx < 0 || idx >= len) idx = 0;
  const name = key && key.name;
  if (name === "up" || str === "k") {
    modal.focusIndex = (idx - 1 + len) % len;
    const target = options[modal.focusIndex];
    if (target) setUiTheme(state, target.id);
    return;
  }
  if (name === "down" || str === "j") {
    modal.focusIndex = (idx + 1) % len;
    const target = options[modal.focusIndex];
    if (target) setUiTheme(state, target.id);
    return;
  }
  if (str === "1" || str === "2" || str === "3") {
    const target = options[Number(str) - 1];
    if (target) applyThemeSelection(state, target.id);
    return;
  }
  if (
    name === "return" ||
    name === "enter" ||
    name === "space" ||
    str === " "
  ) {
    const target = options[idx];
    if (target) applyThemeSelection(state, target.id);
    return;
  }
  if (name === "escape" || str === "q") {
    setUiTheme(state, modal.originalTheme || "mono");
    closeModal(state);
  }
}

function handleSelectKey(state, modal, str, key) {
  const items = Array.isArray(modal.items) ? modal.items : [];
  const len = items.length;
  const name = key && key.name;
  if (name === "escape" || str === "q") {
    closeModal(state);
    return;
  }
  if (len === 0) return;
  let idx = Number.isInteger(modal.focusIndex) ? modal.focusIndex : 0;
  if (idx < 0 || idx >= len) idx = 0;

  if (name === "up" || str === "k") {
    modal.focusIndex = Math.max(0, idx - 1);
    return;
  }
  if (name === "down" || str === "j") {
    modal.focusIndex = Math.min(len - 1, idx + 1);
    return;
  }
  if (name === "pageup") {
    const step =
      Number.isInteger(modal.defaultRows) && modal.defaultRows > 0
        ? modal.defaultRows
        : 7;
    modal.focusIndex = Math.max(0, idx - step);
    return;
  }
  if (name === "pagedown") {
    const step =
      Number.isInteger(modal.defaultRows) && modal.defaultRows > 0
        ? modal.defaultRows
        : 7;
    modal.focusIndex = Math.min(len - 1, idx + step);
    return;
  }
  if (name === "home") {
    modal.focusIndex = 0;
    return;
  }
  if (name === "end") {
    modal.focusIndex = len - 1;
    return;
  }
  if (name === "return" || name === "enter") {
    const chosen = items[idx];
    if (!chosen) return;
    if (modal.purpose === "adapter-preset") {
      openAdapterForm(state, chosen.key, null, { isEdit: false });
    } else if (typeof modal.onSelect === "function") {
      closeModal(state);
      modal.onSelect(chosen, idx);
    } else {
      closeModal(state);
    }
  }
}

function isNavUp(str, key) {
  key = key || {};
  return key.name === "up" || (!key.ctrl && !key.meta && !key.shift && str === "k");
}

function isNavDown(str, key) {
  key = key || {};
  return key.name === "down" || (!key.ctrl && !key.meta && !key.shift && str === "j");
}

function isReorderUp(str, key) {
  key = key || {};
  return !key.ctrl && !key.meta && (str === "j" || str === "J" || key.name === "j");
}

function isReorderDown(str, key) {
  key = key || {};
  return !key.ctrl && !key.meta && (str === "k" || str === "K" || key.name === "k");
}

function handleHelpKey(state, modal, str, key) {
  const total = Math.max(1, Number(screenLib.getHelpRowCount && screenLib.getHelpRowCount()) || 1);
  const maxIdx = Math.max(0, total - 1);
  let idx = Number.isInteger(modal.focusIndex) ? modal.focusIndex : 0;
  if (idx < 0) idx = 0;
  if (idx > maxIdx) idx = maxIdx;
  modal.focusIndex = idx;
  const name = key && key.name;
  if (name === "up") {
    modal.focusIndex = Math.max(0, idx - 1);
    return;
  }
  if (name === "down") {
    modal.focusIndex = Math.min(maxIdx, idx + 1);
    return;
  }
  if (name === "pageup") {
    modal.focusIndex = Math.max(0, idx - 6);
    return;
  }
  if (name === "pagedown") {
    modal.focusIndex = Math.min(maxIdx, idx + 6);
    return;
  }
  if (name === "home") {
    modal.focusIndex = 0;
    return;
  }
  if (name === "end") {
    modal.focusIndex = maxIdx;
    return;
  }
  if (name === "escape" || name === "return" || name === "enter" || str === "q" || str === "Q" || str === "?") {
    closeModal(state);
  }
}

function handleFormKey(state, modal, str, key) {
  const fields = modal.fields || [];
  const current = fields[modal.focusIndex];
  const isEnter = key.name === "return" || key.name === "enter";
  const isEsc = key.name === "escape";
  const isBackspace = key.name === "backspace";
  const isCtrlS = key.ctrl && (key.name === "s");
  const left = key.name === "left";
  const right = key.name === "right";

  if (isCtrlS) {
    modal.editing = false;
    submitForm(state, modal);
    return "handled";
  }
  if (modal.editing) {
    if (current && (current.type === "enum" || current.type === "bool")) {
      if (left) {
        cycleField(current, -1);
        if (current.key === "cli") syncCandidateModelField(state, modal);
      } else if (right) {
        cycleField(current, 1);
        if (current.key === "cli") syncCandidateModelField(state, modal);
      } else if (isEnter || isEsc) modal.editing = false;
      return "handled";
    }
    if (isEsc) {
      modal.editing = false;
      return "handled";
    }
    if (isEnter) {
      modal.editing = false;
      return "handled";
    }
    if (isBackspace) {
      const s = String(current.value == null ? "" : current.value);
      current.value = s.slice(0, -1);
      return "handled";
    }
    if (str && !key.ctrl && !key.meta) {
      const s = String(current.value == null ? "" : current.value);
      current.value = s + str;
      return "handled";
    }
    return "handled";
  }

  if (isEsc) {
    closeModal(state);
    return "handled";
  }
  if (isNavUp(str, key)) {
    modal.focusIndex = Math.max(0, modal.focusIndex - 1);
    return "handled";
  }
  if (isNavDown(str, key)) {
    modal.focusIndex = Math.min(fields.length - 1, modal.focusIndex + 1);
    return "handled";
  }
  if (left || right) {
    if (current && (current.type === "enum" || current.type === "bool")) {
      cycleField(current, left ? -1 : 1);
      if (current.key === "cli") syncCandidateModelField(state, modal);
    }
    return "handled";
  }
  if (isEnter) {
    if (current && (current.type === "enum" || current.type === "bool")) {
      modal.editing = true;
      return "handled";
    }
    modal.editing = true;
    return "handled";
  }
  if (str === " " && current && (current.type === "enum" || current.type === "bool")) {
    cycleField(current, 1);
    if (current.key === "cli") syncCandidateModelField(state, modal);
    return "handled";
  }
  return "handled";
}

function handleProbeKey(state, modal, str, key) {
  const isEsc = key.name === "escape";
  const isEnter = key.name === "return" || key.name === "enter";
  if (modal.phase === "running") {
    if (isEsc) {
      if (modal.controller && !modal.controller.signal.aborted) {
        modal.controller.abort();
      }
    }
    return;
  }
  const result = modal.result || {};
  const status = result.status || "FAIL";
  if (status === "PASS") {
    if (isEnter) {
      if (typeof modal.onSave === "function") modal.onSave("save");
    } else if (isEsc) {
      if (modal.mode === "adapter" && typeof modal.onRetry === "function") {
        modal.onRetry();
      } else {
        closeModal(state);
      }
    }
  } else if (status === "WARN") {
    if (str === "r") {
      if (typeof modal.onRetry === "function") modal.onRetry();
    } else if (str === "y") {
      if (typeof modal.onSave === "function") modal.onSave("force");
    } else if (isEsc) {
      if (typeof modal.onRetry === "function") modal.onRetry();
      else closeModal(state);
    }
  } else {
    if (isEsc || str === "e") {
      if (typeof modal.onRetry === "function") modal.onRetry();
      else closeModal(state);
    } else if (str === "F" || (key.shift && str === "f")) {
      if (modal.mode === "adapter" && modal.allowForceDisabled && typeof modal.onSave === "function") {
        modal.onSave("disabled");
      }
    }
  }
}

function handleConfirmKey(state, modal, str, key) {
  const isEsc = key.name === "escape";
  const isEnter = key.name === "return" || key.name === "enter";
  if (isEnter || str === "y" || str === "Y") {
    const action = modal.action;
    closeModal(state);
    if (typeof action === "function") action();
  } else if (isEsc || str === "n" || str === "N") {
    closeModal(state);
  }
}

function handleMappingSubViewKey(state, str, key) {
  const cfg = state.mergedCfg || {};
  const adapterNames = store.getOrderedAdapterNames(cfg);
  const cli = adapterNames[state.selAdapter];
  if (!cli) return;
  const entries = getMappingEntries(state, cli);
  const sel = clampSelection(state.selMapping, entries.length);
  state.selMapping = sel;
  const logical = entries[sel];

  if (isNavUp(str, key)) {
    state.selMapping = Math.max(0, sel - 1);
    return;
  }
  if (isNavDown(str, key)) {
    state.selMapping = Math.min(Math.max(0, entries.length - 1), sel + 1);
    return;
  }
  if (str === "a") {
    openMappingForm(state, cli, undefined);
    return;
  }
  if (str === "e") {
    if (!logical) {
      state.errorMessage = tr(state, "err.noEditableMapping");
      return;
    }
    openMappingForm(state, cli, logical);
    return;
  }
  if (str === "d") {
    if (!logical) return;
    const raw = getRaw(state);
    store.setAdapterModelMap(raw, state.defaultCfg, cli, logical, null);
    if (persist(state, `adapters.${cli}.models`, logical)) {
      appendStatus(
        state,
        tr(state, "status.mappingDeleted", { cli, logical })
      );
    }
    return;
  }
  if (str === "t") {
    if (!logical) {
      state.errorMessage = tr(state, "err.noProbeMapping");
      return;
    }
    const adapter = (cfg.adapters || {})[cli];
    startSimpleProbe(state, cli, adapter, logical);
    return;
  }
}

function getLocalBaseDisabledList(state, field) {
  const out = [];
  const add = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!out.includes(item)) out.push(item);
    }
  };
  add(state.defaultCfg && state.defaultCfg[field]);
  add(state.globalRaw && state.globalRaw[field]);
  return out;
}

function toggleAdapterDisabled(state) {
  const cfg = state.mergedCfg || {};
  const adapterNames = store.getOrderedAdapterNames(cfg);
  const cli = adapterNames[state.selAdapter];
  if (!cli) return;
  const raw = getRaw(state);
  const baseDisabled = state.local
    ? getLocalBaseDisabledList(state, "disabledClis")
    : undefined;
  store.toggleDisabledCli(raw, cfg, cli, baseDisabled);
  if (persist(state, "disabledClis", undefined)) {
    const nowDisabled =
      Array.isArray(state.mergedCfg.disabledClis) &&
      state.mergedCfg.disabledClis.includes(cli);
    appendStatus(
      state,
      tr(
        state,
        nowDisabled ? "status.adapterDisabled" : "status.adapterEnabled",
        { name: cli }
      )
    );
  }
}

function deleteSelectedAdapter(state) {
  const cfg = state.mergedCfg || {};
  const adapterNames = store.getOrderedAdapterNames(cfg);
  const cli = adapterNames[state.selAdapter];
  if (!cli) return;
  const raw = getRaw(state);
  const ok = store.deleteCustomAdapter(raw, state.defaultCfg, cli);
  if (!ok) {
    state.errorMessage = tr(state, "err.builtinUndeletable", { name: cli });
    return;
  }
  if (persist(state, "adapters", cli)) {
    appendStatus(state, tr(state, "status.adapterDeleted", { name: cli }));
  }
}

function probeSelectedAdapter(state) {
  const cfg = state.mergedCfg || {};
  const adapterNames = store.getOrderedAdapterNames(cfg);
  const cli = adapterNames[state.selAdapter];
  if (!cli) return;
  const adapter = cfg.adapters[cli] || {};
  let probeModel = "";
  if (isPlainObject(adapter.models)) {
    probeModel = Object.keys(adapter.models)[0] || "";
  }
  if (!probeModel) probeModel = adapter.sampleModel || cli;
  const preset = ADAPTER_PRESETS[cli];
  if (!probeModel && preset) probeModel = preset.sampleModel;
  try {
    const presence = checkCliPresence(adapter.bin || cli);
    state.probeCache = {
      ...(state.probeCache || {}),
      [cli]: presence,
    };
  } catch {}
  startSimpleProbe(state, cli, adapter, probeModel);
}

function handlePlatformsTabKey(state, str, key) {
  if (state.subView === "mapping") {
    handleMappingSubViewKey(state, str, key);
    return;
  }
  const cfg = state.mergedCfg || {};
  const names = store.getOrderedAdapterNames(cfg);
  const sel = clampSelection(state.selAdapter, names.length);
  state.selAdapter = sel;
  const cli = names[sel];
  if (key.name === "up") {
    state.selAdapter = Math.max(0, sel - 1);
    state.selMapping = 0;
    return;
  }
  if (key.name === "down") {
    state.selAdapter = Math.min(Math.max(0, names.length - 1), sel + 1);
    state.selMapping = 0;
    return;
  }
  if (str === "a") {
    openAdapterPresetForm(state);
    return;
  }
  if (str === "e") {
    if (!cli) return;
    openAdapterForm(state, cli, cfg.adapters[cli], { isEdit: true, name: cli });
    return;
  }
  if (str === "t") {
    probeSelectedAdapter(state);
    return;
  }
  if (key.name === "space" || str === " ") {
    toggleAdapterDisabled(state);
    return;
  }
  if (str === "d") {
    deleteSelectedAdapter(state);
    return;
  }
  if (isReorderUp(str, key)) {
    if (!cli || sel <= 0) return;
    const next = names.slice();
    [next[sel - 1], next[sel]] = [next[sel], next[sel - 1]];
    const raw = getRaw(state);
    store.setCliPriority(raw, next, state.defaultCfg);
    if (persist(state, "cliPriority", undefined)) {
      state.selAdapter = sel - 1;
      appendStatus(state, tr(state, "status.cliPriorityUpdated", { order: next.join(" > ") }));
    }
    return;
  }
  if (isReorderDown(str, key)) {
    if (!cli || sel >= names.length - 1) return;
    const next = names.slice();
    [next[sel + 1], next[sel]] = [next[sel], next[sel + 1]];
    const raw = getRaw(state);
    store.setCliPriority(raw, next, state.defaultCfg);
    if (persist(state, "cliPriority", undefined)) {
      state.selAdapter = sel + 1;
      appendStatus(state, tr(state, "status.cliPriorityUpdated", { order: next.join(" > ") }));
    }
    return;
  }
  if (str === "p") {
    if (!cli) return;
    const next = [cli, ...names.filter((name) => name !== cli)];
    const raw = getRaw(state);
    store.setCliPriority(raw, next, state.defaultCfg);
    if (persist(state, "cliPriority", undefined)) {
      state.selAdapter = 0;
      appendStatus(state, tr(state, "status.cliPriorityPinned", { name: cli }));
    }
    return;
  }
  if (str === "R") {
    const raw = getRaw(state);
    store.resetSectionToDefault(raw, "cliPriority");
    if (persist(state, "cliPriority", undefined)) {
      appendStatus(state, tr(state, "status.cliPriorityRestored"));
    }
    return;
  }
  if (str === "m") {
    if (!names.length) return;
    state.subView = "mapping";
    state.selMapping = 0;
    state.errorMessage = "";
    state.statusMessage = "";
  }
}

function getSelectedLaneName(state) {
  const laneNames = Object.keys((state.mergedCfg || {}).lanes || {});
  if (!laneNames.length) return "";
  state.selLane = clampSelection(state.selLane, laneNames.length);
  return laneNames[state.selLane];
}

function handleCatalogModeKey(state, str, key) {
  const cfg = state.mergedCfg || {};
  const modelNames = Object.keys(cfg.models || {});
  if (isNavUp(str, key)) {
    state.selCatalog = Math.max(0, clampSelection(state.selCatalog, modelNames.length) - 1);
    return;
  }
  if (isNavDown(str, key)) {
    state.selCatalog = Math.min(
      Math.max(0, modelNames.length - 1),
      clampSelection(state.selCatalog, modelNames.length) + 1
    );
    return;
  }
  if (str === "a") {
    openCatalogForm(state, undefined);
    return;
  }
  if (str === "e") {
    const name = modelNames[state.selCatalog];
    if (!name) return;
    openCatalogForm(state, name);
    return;
  }
  if (str === "R") {
    const name = modelNames[state.selCatalog];
    if (!name) return;
    const raw = getRaw(state);
    store.resetSectionToDefault(raw, "models", name);
    if (persist(state, "models", name)) {
      appendStatus(state, tr(state, "status.modelRestored", { name }));
    }
  }
}

function toggleCandidateDisabled(state, laneName, index) {
  const { item } = getLaneCandidate(state, laneName, index);
  if (item === undefined) return;
  const logical = typeof item === "string" ? item : item && item.model;
  if (!logical) return;
  const raw = getRaw(state);
  const baseDisabled = state.local
    ? getLocalBaseDisabledList(state, "disabledModels")
    : undefined;
  store.toggleDisabledModel(raw, state.mergedCfg, logical, baseDisabled);
  if (persist(state, "disabledModels", undefined)) {
    const disabled =
      Array.isArray(state.mergedCfg.disabledModels) &&
      state.mergedCfg.disabledModels.includes(logical);
    appendStatus(
      state,
      tr(
        state,
        disabled ? "status.candidateDisabled" : "status.candidateEnabled",
        { model: logical }
      )
    );
  }
}

function moveCandidate(state, laneName, index, action) {
  const { lane, list } = getLaneCandidate(state, laneName, index);
  if (!Array.isArray(list) || index < 0 || index >= list.length) return;
  const next = list.slice();
  if (action === "up" && index > 0) {
    [next[index - 1], next[index]] = [next[index], next[index - 1]];
    state.selCandidate = index - 1;
  } else if (action === "down" && index < next.length - 1) {
    [next[index + 1], next[index]] = [next[index], next[index + 1]];
    state.selCandidate = index + 1;
  } else if (action === "top" && index > 0) {
    const [item] = next.splice(index, 1);
    next.unshift(item);
    state.selCandidate = 0;
  } else {
    return;
  }
  const raw = getRaw(state);
  store.updateLaneCandidates(raw, state.mergedCfg, laneName, next);
  if (persist(state, `lanes.${laneName}`, "candidates")) {
    appendStatus(
      state,
      tr(state, "status.candidateReordered", { lane: laneName })
    );
  }
}

function removeCandidate(state, laneName, index) {
  const { list } = getLaneCandidate(state, laneName, index);
  if (!Array.isArray(list) || index < 0 || index >= list.length) return;
  const next = list.slice();
  const [removed] = next.splice(index, 1);
  const raw = getRaw(state);
  store.updateLaneCandidates(raw, state.mergedCfg, laneName, next);
  if (persist(state, `lanes.${laneName}`, "candidates")) {
    const name = typeof removed === "string" ? removed : removed && removed.model;
    appendStatus(
      state,
      tr(state, "status.candidateRemoved", {
        lane: laneName,
        model: name || tr(state, "common.candidate"),
      })
    );
  }
}

function handleModelsTabKey(state, str, key) {
  if (str === "M") {
    state.laneMode = state.laneMode === "catalog" ? "lanes" : "catalog";
    state.errorMessage = "";
    appendStatus(
      state,
      tr(
        state,
        state.laneMode === "catalog"
          ? "status.switchedCatalog"
          : "status.switchedLanes"
      )
    );
    return;
  }
  if (state.laneMode === "catalog") {
    handleCatalogModeKey(state, str, key);
    return;
  }
  const cfg = state.mergedCfg || {};
  const laneName = getSelectedLaneName(state);
  if (!laneName) {
    if (str === "n") openLaneNewForm(state);
    return;
  }
  const { lane, list } = getLaneCandidate(state, laneName, state.selCandidate);
  const sel = clampSelection(state.selCandidate, list.length);
  state.selCandidate = sel;

  if (key.name === "left") {
    state.laneFocus = "left";
    return;
  }
  if (key.name === "right") {
    state.laneFocus = "right";
    return;
  }
  if (key.name === "up") {
    if (state.laneFocus === "left") {
      state.selLane = Math.max(0, state.selLane - 1);
      state.selCandidate = 0;
    } else {
      state.selCandidate = Math.max(0, sel - 1);
    }
    return;
  }
  if (key.name === "down") {
    if (state.laneFocus === "left") {
      const laneNames = Object.keys(cfg.lanes || {});
      state.selLane = Math.min(Math.max(0, laneNames.length - 1), state.selLane + 1);
      state.selCandidate = 0;
    } else {
      state.selCandidate = Math.min(Math.max(0, list.length - 1), sel + 1);
    }
    return;
  }

  if (str === "n") {
    openLaneNewForm(state);
    return;
  }
  if (str === "E") {
    openLaneEditForm(state, laneName);
    return;
  }
  if (str === "R") {
    const raw = getRaw(state);
    store.resetSectionToDefault(raw, "lanes", laneName);
    if (persist(state, "lanes", laneName)) {
      appendStatus(state, tr(state, "status.laneRestored", { name: laneName }));
    }
    return;
  }
  if (str === "a") {
    openCandidateAddForm(state, laneName);
    return;
  }
  if (str === "e") {
    if (list.length === 0) {
      state.errorMessage = tr(state, "err.noCandidatesInLane");
      return;
    }
    openCandidateEditForm(state, laneName, sel);
    return;
  }
  if (isReorderUp(str, key)) {
    moveCandidate(state, laneName, sel, "up");
    return;
  }
  if (isReorderDown(str, key)) {
    moveCandidate(state, laneName, sel, "down");
    return;
  }
  if (str === "p") {
    moveCandidate(state, laneName, sel, "top");
    return;
  }
  if (key.name === "space" || str === " ") {
    if (list.length === 0) return;
    toggleCandidateDisabled(state, laneName, sel);
    return;
  }
  if (str === "d") {
    if (list.length === 0) return;
    removeCandidate(state, laneName, sel);
  }
}

function getActiveCooldownKeys(state) {
  const now = Date.now();
  return Object.entries(state.cooldowns || {})
    .filter(([, exp]) => Number(exp) > now)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
}

function handleProfilesTabKey(state, str, key) {
  const cfg = state.mergedCfg || {};
  const profileNames = Object.keys(cfg.profiles || {});
  const cdEntries = getActiveCooldownKeys(state);
  const selProfile = clampSelection(state.selProfile, profileNames.length);
  const selCooldown = clampSelection(state.selCooldown, cdEntries.length);
  state.selProfile = selProfile;
  state.selCooldown = selCooldown;

  if (key.name === "left") {
    state.profileFocus = "profiles";
    return;
  }
  if (key.name === "right") {
    state.profileFocus = "cooldowns";
    return;
  }
  if (isNavUp(str, key)) {
    if (state.profileFocus === "cooldowns") {
      state.selCooldown = Math.max(0, selCooldown - 1);
    } else {
      state.selProfile = Math.max(0, selProfile - 1);
    }
    return;
  }
  if (isNavDown(str, key)) {
    if (state.profileFocus === "cooldowns") {
      state.selCooldown = Math.min(Math.max(0, cdEntries.length - 1), selCooldown + 1);
    } else {
      state.selProfile = Math.min(Math.max(0, profileNames.length - 1), selProfile + 1);
    }
    return;
  }

  if (str === "c") {
    const entry = cdEntries[selCooldown];
    if (!entry) {
      state.errorMessage = tr(state, "err.noCooldownToClear");
      return;
    }
    store.clearCooldown(state.cooldownFile, entry[0]);
    refreshState(state);
    appendStatus(state, tr(state, "status.cooldownCleared", { key: entry[0] }));
    return;
  }
  if (str === "C") {
    store.clearCooldown(state.cooldownFile, null);
    refreshState(state);
    appendStatus(state, tr(state, "status.allCooldownsCleared"));
    return;
  }

  if (str === "i") {
    openImportPresetForm(state);
    return;
  }
  if (str === "x") {
    openExportPresetForm(state);
    return;
  }
  if (str === "o") {
    openOffloadPolicyForm(state);
    return;
  }

  if (state.profileFocus === "cooldowns") return;
  const profileName = profileNames[selProfile];
  const isEnter = key.name === "return" || key.name === "enter";
  if (isEnter && profileName) {
    const raw = getRaw(state);
    store.setDefaultProfile(raw, state.defaultCfg, profileName);
    if (persist(state, "defaultProfile", undefined)) {
      appendStatus(
        state,
        tr(state, "status.defaultProfileSet", { name: profileName })
      );
    }
    return;
  }
  if (str === "a") {
    openProfileForm(state, undefined);
    return;
  }
  if (str === "e") {
    if (!profileName) return;
    openProfileForm(state, profileName);
    return;
  }
  if (str === "R") {
    if (!profileName) return;
    const raw = getRaw(state);
    store.resetSectionToDefault(raw, "profiles", profileName);
    if (persist(state, "profiles", profileName)) {
      appendStatus(
        state,
        tr(state, "status.profileRestored", { name: profileName })
      );
    }
  }
}

function buildTrustConfirmModal(state, mode, selectedEntries) {
  const isRemove = mode === "remove";
  const lines = [
    tr(state, "trust.confirm.targetDir", { dir: state.trustTargetDir }),
  ];
  if (!fs.existsSync(state.trustTargetDir)) {
    lines.push(tr(state, "trust.confirm.missingWarn"));
  }
  lines.push(
    tr(
      state,
      isRemove ? "trust.confirm.removeIntro" : "trust.confirm.applyIntro",
      { count: selectedEntries.length }
    )
  );
  const preview = selectedEntries.slice(0, 6);
  for (const entry of preview) {
    lines.push(`  ${entry.id} -> ${entry.displayConfigPath || entry.configPath}`);
  }
  if (selectedEntries.length > preview.length) {
    lines.push(
      tr(state, "trust.confirm.more", { count: selectedEntries.length })
    );
  }
  const selectedIds = selectedEntries.map((entry) => entry.id);
  return {
    type: "confirm",
    title: isRemove
      ? tr(state, "confirm.trustRemove")
      : tr(state, "confirm.trustApply"),
    lines,
    action: () => {
      const results = isRemove
        ? trustManager.removeTrustBatch(
            state.trustEntries,
            selectedIds,
            state.trustTargetDir,
            { homeDir: state.homeDir }
          )
        : trustManager.applyTrustBatch(
            state.trustEntries,
            selectedIds,
            state.trustTargetDir,
            { homeDir: state.homeDir }
          );
      state.trustLastResults = results;
      refreshTrustEntries(state);
      const okCount = results.filter((r) => r.status === "OK").length;
      const skipCount = results.filter((r) => r.status === "SKIP").length;
      const failResults = results.filter((r) => r.status === "FAIL");
      const summary = tr(
        state,
        isRemove ? "status.trustRemoved" : "status.trustApplied",
        { ok: okCount, skip: skipCount, fail: failResults.length }
      );
      state.statusMessage = summary;
      state.statusAt = Date.now();
      if (failResults.length > 0) {
        const first = failResults[0];
        state.errorMessage = `${first.id}: ${first.message}`;
      } else {
        state.errorMessage = "";
      }
    },
  };
}

function handleTrustTabKey(state, str, key) {
  if (!Array.isArray(state.trustEntries) || state.trustEntries.length === 0) {
    refreshTrustEntries(state);
  }
  const entries = Array.isArray(state.trustEntries) ? state.trustEntries : [];
  const sel = clampSelection(state.selTrust, entries.length);
  state.selTrust = sel;
  if (!isPlainObject(state.trustSelected)) state.trustSelected = {};

  if (isNavUp(str, key)) {
    state.selTrust = Math.max(0, sel - 1);
    return;
  }
  if (isNavDown(str, key)) {
    state.selTrust = Math.min(Math.max(0, entries.length - 1), sel + 1);
    return;
  }
  if (key.name === "space" || str === " " || str === "space") {
    const entry = entries[sel];
    if (!entry) return;
    if (!entry.supported) {
      state.errorMessage = tr(state, "err.trustUnsupported", { id: entry.id });
      state.statusMessage = "";
      return;
    }
    if (state.trustSelected[entry.id]) {
      delete state.trustSelected[entry.id];
    } else {
      state.trustSelected[entry.id] = true;
    }
    state.errorMessage = "";
    return;
  }
  if (str === "a") {
    const supported = entries.filter((entry) => entry.supported);
    if (supported.length === 0) {
      state.errorMessage = tr(state, "err.noSupportedCli");
      state.statusMessage = "";
      return;
    }
    if (supported.every((entry) => state.trustSelected[entry.id])) {
      state.trustSelected = {};
      appendStatus(state, tr(state, "status.trustAllCleared"));
    } else {
      const next = {};
      for (const entry of supported) next[entry.id] = true;
      state.trustSelected = next;
      appendStatus(
        state,
        tr(state, "status.trustAllSelected", { count: supported.length })
      );
    }
    return;
  }
  if (str === "e") {
    openModal(state, {
      type: "form",
      purpose: "trust-dir",
      title: tr(state, "form.title.trustDir"),
      fields: [makeField("dir", tr(state, "form.field.targetDir"), state.trustTargetDir)],
      focusIndex: 0,
      editing: false,
      meta: {},
    });
    return;
  }
  if (str === "u") {
    const parent = path.dirname(state.trustTargetDir);
    if (trustManager.pathsEqual(parent, state.trustTargetDir)) {
      state.errorMessage = tr(state, "err.alreadyRootDir");
      state.statusMessage = "";
      return;
    }
    state.trustTargetDir = trustManager.normalizeTrustPath(parent, "native");
    state.trustLastResults = [];
    refreshTrustEntries(state);
    appendStatus(
      state,
      tr(state, "status.targetDirUpdated", { dir: state.trustTargetDir })
    );
    return;
  }
  if (key.name === "return" || key.name === "enter") {
    const selectedEntries = entries.filter(
      (entry) => entry.supported && state.trustSelected[entry.id]
    );
    if (selectedEntries.length === 0) {
      state.errorMessage = tr(state, "err.selectCliFirst");
      state.statusMessage = "";
      return;
    }
    openModal(state, buildTrustConfirmModal(state, "apply", selectedEntries));
    return;
  }
  if (str === "x") {
    const selectedEntries = entries.filter(
      (entry) => entry.supported && state.trustSelected[entry.id]
    );
    if (selectedEntries.length === 0) {
      state.errorMessage = tr(state, "err.selectCliFirst");
      state.statusMessage = "";
      return;
    }
    openModal(state, buildTrustConfirmModal(state, "remove", selectedEntries));
  }
}

let exitHandler = null;

function handleKeypress(state, str, key) {
  key = key || {};
  if (state.errorMessage && !state.modal) state.errorMessage = "";
  if (key.ctrl && key.name === "c") {
    requestExit(0);
    return;
  }
  if (state.modal) {
    const modal = state.modal;
    if (modal.type === "form") {
      handleFormKey(state, modal, str, key);
    } else if (modal.type === "select") {
      handleSelectKey(state, modal, str, key);
    } else if (modal.type === "probe") {
      handleProbeKey(state, modal, str, key);
    } else if (modal.type === "confirm") {
      handleConfirmKey(state, modal, str, key);
    } else if (modal.type === "language") {
      handleLanguageKey(state, modal, str, key);
    } else if (modal.type === "theme") {
      handleThemeKey(state, modal, str, key);
    } else if (modal.type === "help") {
      handleHelpKey(state, modal, str, key);
    } else {
      closeModal(state);
    }
    safeRender(state);
    return;
  }

  if (str === "L" || str === "l") {
    openLanguageModal(state);
    safeRender(state);
    return;
  }
  if (str === "T") {
    openThemeModal(state);
    safeRender(state);
    return;
  }
  if (str === "q") {
    requestExit(0);
    return;
  }
  if (str === "?") {
    openModal(state, { type: "help", title: tr(state, "help.title"), focusIndex: 0 });
    safeRender(state);
    return;
  }
  if (str === "1") {
    state.activeTab = "platforms";
    state.subView = null;
    state.statusMessage = "";
    safeRender(state);
    return;
  }
  if (str === "2") {
    state.activeTab = "models";
    state.subView = null;
    state.statusMessage = "";
    safeRender(state);
    return;
  }
  if (str === "3") {
    state.activeTab = "profiles";
    state.subView = null;
    state.statusMessage = "";
    safeRender(state);
    return;
  }
  if (str === "4") {
    state.activeTab = "trust";
    state.subView = null;
    state.statusMessage = "";
    refreshTrustEntries(state);
    safeRender(state);
    return;
  }
  if (
    key.name === "tab" ||
    key.name === "backtab" ||
    str === "\t" ||
    str === "\x1b[Z"
  ) {
    const tabs = ["platforms", "models", "profiles", "trust"];
    const cur = tabs.indexOf(state.activeTab);
    const back = Boolean(key.shift) || key.name === "backtab" || str === "\x1b[Z";
    let next;
    if (cur < 0) {
      next = back ? tabs[tabs.length - 1] : tabs[0];
    } else {
      next = tabs[(cur + (back ? -1 : 1) + tabs.length) % tabs.length];
    }
    state.activeTab = next;
    state.subView = null;
    state.statusMessage = "";
    if (next === "trust") refreshTrustEntries(state);
    safeRender(state);
    return;
  }
  if (key.name === "escape") {
    if (state.subView === "mapping") {
      state.subView = null;
      state.statusMessage = "";
      state.errorMessage = "";
    }
    safeRender(state);
    return;
  }

  if (state.activeTab === "models") {
    handleModelsTabKey(state, str, key);
  } else if (state.activeTab === "profiles") {
    handleProfilesTabKey(state, str, key);
  } else if (state.activeTab === "trust") {
    handleTrustTabKey(state, str, key);
  } else {
    handlePlatformsTabKey(state, str, key);
  }
  safeRender(state);
}

// ---------------------------------------------------------------------------
// terminal lifecycle
// ---------------------------------------------------------------------------

let terminalActive = false;
let appState = null;
const frameRenderer = createFrameRenderer();

function cleanupTerminal() {
  if (!terminalActive) return;
  terminalActive = false;
  if (appState) {
    if (appState._probeTimer) {
      clearInterval(appState._probeTimer);
      appState._probeTimer = null;
    }
    if (appState._toastTimer) {
      clearInterval(appState._toastTimer);
      appState._toastTimer = null;
    }
    if (appState._resizeTimer) {
      clearTimeout(appState._resizeTimer);
      appState._resizeTimer = null;
    }
    if (appState.modal && appState.modal.controller) {
      try {
        appState.modal.controller.abort();
      } catch {}
    }
  }
  try {
    process.stdin.setRawMode && process.stdin.setRawMode(false);
  } catch {}
  try {
    if (process.platform === "win32" && process.stdout.isTTY) {
      process.stdout.write("\x1b[?25h\x1b[?1049l");
    } else {
      fs.writeSync(1, "\x1b[?25h\x1b[?1049l");
    }
  } catch {}
}

function requestExit(code) {
  cleanupTerminal();
  process.exit(code);
}

function safeRender(state) {
  if (!terminalActive) return;
  try {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    const output = screenLib.renderScreen(state, cols, rows, {
      ...state.ui,
      colorDepth: state.ui && state.ui.colorDepth,
      tick: state.uiTick || 0,
    });
    const lines = output.split("\n");
    const res = frameRenderer.render(lines, cols, rows);
    if (res.full) {
      const framed = res.framed;
      process.stdout.write(`\x1b[H${framed}\x1b[J`);
    } else if (res.patch) {
      process.stdout.write(res.patch);
    }
  } catch (err) {
    cleanupTerminal();
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exit(1);
  }
}

function startApp(state) {
  appState = state;
  terminalActive = true;
  exitHandler = () => cleanupTerminal();
  process.on("exit", exitHandler);
  process.on("SIGINT", () => requestExit(0));
  process.on("SIGTERM", () => requestExit(0));
  process.on("uncaughtException", (err) => {
    cleanupTerminal();
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exit(1);
  });

  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(true);
    } catch {}
  }
  process.stdin.resume();

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  state._keypressHandler = (str, key) => {
    try {
      handleKeypress(state, str, key);
    } catch (err) {
      cleanupTerminal();
      process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
      process.exit(1);
    }
  };
  process.stdin.on("keypress", state._keypressHandler);
  process.stdout.on("resize", () => {
    if (state._resizeTimer) clearTimeout(state._resizeTimer);
    state._resizeTimer = setTimeout(() => {
      state._resizeTimer = null;
      frameRenderer.reset();
      safeRender(state);
    }, 30);
    if (state._resizeTimer && typeof state._resizeTimer.unref === "function") {
      state._resizeTimer.unref();
    }
  });
  state._toastTimer = setInterval(() => {
    if (!state.statusMessage) return;
    if (state.modal) return;
    if (Date.now() - (state.statusAt || 0) <= 4000) return;
    state.statusMessage = "";
    safeRender(state);
  }, 500);
  if (state._toastTimer && typeof state._toastTimer.unref === "function") {
    state._toastTimer.unref();
  }
  safeRender(state);
}

function main() {
  const parsed = parseTuiArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n\n${HELP_TEXT}`);
    process.exit(1);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(NON_TTY_MESSAGE);
    process.exit(1);
  }
  const state = createInitialState({
    local: parsed.local,
    dir: parsed.dir,
    presets: parsed.presets,
    lang: parsed.lang,
    env: process.env,
  });
  const ui = resolveUiOptions(
    {
      theme: parsed.theme,
      glyphs: parsed.glyphs,
      configTheme:
        state.mergedCfg && state.mergedCfg.tui && state.mergedCfg.tui.theme,
    },
    { env: process.env, stdout: process.stdout }
  );
  state.ui = {
    theme: ui.theme,
    glyphs: ui.glyphs,
    lang: resolveLang(
      {
        lang: parsed.lang,
        configLang:
          state.mergedCfg && state.mergedCfg.tui && state.mergedCfg.tui.lang,
      },
      { env: process.env }
    ),
  };
  setUiColorDepth(
    state,
    detectCapabilities({
      env: process.env,
      stdout: process.stdout,
    }).colorDepth
  );
  startApp(state);
}

if (require.main === module) {
  main();
}

module.exports = {
  parseTuiArgs,
  createInitialState,
  refreshState,
  persist,
  handleKeypress,
  main,
  HELP_TEXT,
  NON_TTY_MESSAGE,
  parseBaseArgsInput,
  openAdapterForm,
  buildAdapterFromForm,
};
