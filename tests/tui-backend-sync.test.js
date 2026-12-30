"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const store = require("../tools/lib/config-store.js");
const tui = require("../tools/tui.js");
const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
const dispatch = require("../skills/multi-cli-agent-router/scripts/dispatch.js");

const repoRoot = path.resolve(__dirname, "..");
const presetDefaultPath = path.join(repoRoot, "presets", "default.preset.json");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function press(state, str, key) {
  tui.handleKeypress(state, str, key || { name: str });
}

function fieldValue(modal, key) {
  const field = (modal.fields || []).find((f) => f.key === key);
  return field ? field.value : undefined;
}

function setFieldValue(modal, key, value) {
  const field = (modal.fields || []).find((f) => f.key === key);
  assert.ok(field, `field ${key} exists`);
  field.value = value;
}

function submitFormKey(state) {
  press(state, "s", { name: "s", ctrl: true });
}

async function waitFor(predicate, timeoutMs = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const COMPARE_KEYS = [
  "adapters",
  "models",
  "lanes",
  "profiles",
  "defaultProfile",
  "disabledClis",
  "disabledModels",
];

test("store.loadStore and dispatch.loadMergedConfig merge identically with global, project and --preset", () => {
  const workDir = makeTempDir("t7-sync-merge-work-");
  const homeDir = makeTempDir("t7-sync-merge-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        extends: presetDefaultPath,
        disabledClis: ["qoder"],
        disabledModels: ["mimo-v2.6-pro"],
        defaultProfile: "budget",
        adapters: {
          codebuddy: { bin: "codebuddy-custom" },
        },
        models: {
          "deepseek-flash-1214": {
            description: "global override",
            tier: "mid",
            reasoningEffort: "medium",
            contextWindow: "1m",
          },
        },
        lanes: {
          scout: { maxTurns: 18 },
        },
        profiles: {
          quality: { description: "global quality override" },
        },
      }),
      "utf8"
    );
    fs.mkdirSync(path.join(workDir, ".specs"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".specs", "router.config.json"),
      JSON.stringify({
        disabledModels: ["glm-5.3-flash"],
        adapters: {
          qoder: { bin: "qoder-custom" },
        },
        models: {
          "minimax-m4": { description: "project override" },
        },
        lanes: {
          main: { maxTurns: 33 },
        },
      }),
      "utf8"
    );

    const storeData = store.loadStore({
      local: false,
      workDir,
      homeDir,
      cooldownFile,
      presets: [presetDefaultPath],
    });
    const backendData = dispatch.loadMergedConfig(workDir, null, {
      homeDir,
      presetPath: [presetDefaultPath],
    });

    assert.equal(storeData.presetError, null);
    assert.ok(storeData.activePresets.includes(path.resolve(presetDefaultPath)));
    for (const key of COMPARE_KEYS) {
      assert.deepEqual(
        storeData.mergedCfg[key],
        backendData.cfg[key],
        `mergedCfg.${key} must match backend`
      );
    }
    assert.equal(storeData.mergedCfg.defaultProfile, "budget");
    assert.deepEqual(storeData.mergedCfg.disabledClis, ["qoder"]);
    assert.deepEqual(storeData.mergedCfg.disabledModels, ["glm-5.3-flash"]);
    assert.equal(storeData.mergedCfg.adapters.codebuddy.bin, "codebuddy-custom");
    assert.equal(storeData.mergedCfg.adapters.qoder.bin, "qoder-custom");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("TUI edits via handleKeypress stay 100% consistent with backend loadMergedConfig", () => {
  const workDir = makeTempDir("t7-sync-tui-work-");
  const homeDir = makeTempDir("t7-sync-tui-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = tui.createInitialState({
      workDir,
      homeDir,
      cooldownFile,
    });

    // Tab3 -> i imports the repository default preset.
    press(state, "3", { name: "3" });
    press(state, "i", { name: "i" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "preset-import");
    assert.equal(
      fieldValue(state.modal, "presetPath"),
      path.resolve(repoRoot, "presets", "default.preset.json")
    );
    submitFormKey(state);
    assert.equal(state.modal, null);
    assert.equal(state.presetError, null);
    assert.ok(state.activePresets.length >= 1);

    // Tab1 shows the six configured platforms.
    press(state, "1", { name: "1" });
    const adapterNames = Object.keys(state.mergedCfg.adapters || {});
    assert.deepEqual(adapterNames, ["codebuddy", "qoder", "qodercn", "codearts", "doubao", "codex"]);

    // Tab2 shows the configured logical models and lanes.
    press(state, "2", { name: "2" });
    assert.equal(Object.keys(state.mergedCfg.models || {}).length, 16);
    assert.equal(Object.keys(state.mergedCfg.lanes || {}).length, 8);

    // Edit model mapping: m -> e -> Ctrl+S.
    press(state, "1", { name: "1" });
    state.selAdapter = 0;
    press(state, "m", { name: "m" });
    assert.equal(state.subView, "mapping");
    press(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "mapping-edit");
    assert.equal(fieldValue(state.modal, "logicalModel"), "hy4.1-flash-free");
    setFieldValue(state.modal, "resolvedId", "hy4.1-flash-custom");
    submitFormKey(state);
    assert.equal(state.modal, null);
    assert.equal(
      state.mergedCfg.adapters.codebuddy.models["hy4.1-flash-free"],
      "hy4.1-flash-custom"
    );
    press(state, "escape", { name: "escape" });

    // Edit lane candidate: e -> Ctrl+S.
    press(state, "2", { name: "2" });
    state.selLane = 0;
    state.selCandidate = 0;
    state.laneFocus = "left";
    press(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "lane-candidate-edit");
    assert.equal(fieldValue(state.modal, "logicalModel"), "hy4.1-flash-free");
    setFieldValue(state.modal, "contextWindow", "1m");
    submitFormKey(state);
    assert.equal(state.modal, null);
    assert.deepEqual(state.mergedCfg.lanes.scout.candidates[0], {
      model: "hy4.1-flash-free",
      contextWindow: "1m",
    });

    // Switch default profile: Enter on "budget".
    press(state, "3", { name: "3" });
    state.selProfile = 0;
    press(state, "down", { name: "down" });
    assert.equal(state.selProfile, 1);
    press(state, "return", { name: "return" });
    assert.equal(state.mergedCfg.defaultProfile, "budget");

    const backendData = dispatch.loadMergedConfig(workDir, null, { homeDir });
    for (const key of COMPARE_KEYS) {
      assert.deepEqual(
        state.mergedCfg[key],
        backendData.cfg[key],
        `backend ${key} must match TUI state after writes`
      );
    }

    // Relative export path must resolve against state.workDir.
    press(state, "3", { name: "3" });
    press(state, "x", { name: "x" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "preset-export");
    setFieldValue(state.modal, "outputPath", "relative-out.preset.json");
    setFieldValue(state.modal, "name", "sync-export");
    submitFormKey(state);
    assert.equal(state.modal, null);
    const expectedExport = path.join(workDir, "relative-out.preset.json");
    assert.ok(fs.existsSync(expectedExport));
    assert.equal(
      JSON.parse(fs.readFileSync(expectedExport, "utf8")).meta.name,
      "sync-export"
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("MODULE_NOT_FOUND regressions: mapping edit, candidate edit, mapping probe and adapter edit work", async () => {
  const workDir = makeTempDir("t7-sync-reg-work-");
  const homeDir = makeTempDir("t7-sync-reg-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const preset = JSON.parse(fs.readFileSync(presetDefaultPath, "utf8"));
    // Keep mappings/model catalog but make the probe executable a fast mock.
    preset.adapters.codebuddy = {
      ...preset.adapters.codebuddy,
      bin: process.execPath,
      baseArgs: ["-e", "process.exit(0)"],
      effortFlag: "",
      contextFlag: "",
      attachFlag: "",
      positionalPrompt: false,
      quotaErrorRegex: "",
    };
    const mockPresetPath = path.join(workDir, "mock.preset.json");
    fs.writeFileSync(mockPresetPath, JSON.stringify(preset, null, 2), "utf8");

    const state = tui.createInitialState({
      workDir,
      homeDir,
      cooldownFile,
      presets: [mockPresetPath],
    });
    assert.equal(Object.keys(state.mergedCfg.adapters).length, 6);
    assert.equal(state.presetError, null);

    // Mapping subview edit (openMappingForm).
    press(state, "1", { name: "1" });
    state.selAdapter = 0;
    press(state, "m", { name: "m" });
    assert.equal(state.subView, "mapping");
    press(state, "down", { name: "down" });
    press(state, "down", { name: "down" });
    assert.equal(state.selMapping, 2);
    press(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "mapping-edit");
    assert.equal(fieldValue(state.modal, "logicalModel"), "deepseek-flash-1214");
    assert.equal(fieldValue(state.modal, "resolvedId"), "deepseek-v4.1-flash");
    press(state, "escape", { name: "escape" });
    assert.equal(state.modal, null);

    // Mapping subview probe (t) passes logical model name, resolves via catalog,
    // and writes probeCache.
    press(state, "t", { name: "t" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "probe");
    assert.equal(state.modal.probeModel, "deepseek-flash-1214");
    await waitFor(() => state.modal && state.modal.result);
    assert.equal(state.modal.result.status, "PASS");
    assert.equal(state.modal.result.resolvedModel, "deepseek-v4.1-flash");
    assert.ok(state.probeCache.codebuddy);
    assert.ok(state.probeCache.codebuddy.resolvedPath);
    assert.ok(state.probeCache.codebuddy.version);
    assert.equal(state.probeCache.codebuddy.status, "PASS");
    press(state, "escape", { name: "escape" });
    assert.equal(state.modal, null);

    // Exit mapping subview, then candidate edit (openCandidateEditForm).
    press(state, "escape", { name: "escape" });
    assert.equal(state.subView, null);
    press(state, "2", { name: "2" });
    state.selLane = 0;
    state.selCandidate = 0;
    press(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "lane-candidate-edit");
    assert.equal(fieldValue(state.modal, "logicalModel"), "hy4.1-flash-free");
    assert.equal(
      state.modal.fields.some((f) => f.key === "resolvedId"),
      false,
      "lane candidate edit must not ask for platform resolvedId"
    );
    const modelField = state.modal.fields.find((f) => f.key === "logicalModel");
    assert.equal(modelField.type, "enum");
    assert.ok(modelField.options.includes("hy4.1-flash-free"));
    press(state, "escape", { name: "escape" });

    // Edit preset adapter (e): probeModel falls back to first mapped model key.
    press(state, "1", { name: "1" });
    state.selAdapter = 0;
    press(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "adapter-add");
    assert.equal(fieldValue(state.modal, "name"), "codebuddy");
    assert.equal(
      fieldValue(state.modal, "probeModel"),
      Object.keys(preset.adapters.codebuddy.models)[0]
    );
    press(state, "escape", { name: "escape" });

    // Import form default path falls back to repository preset when workDir has none.
    press(state, "3", { name: "3" });
    press(state, "i", { name: "i" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "preset-import");
    assert.equal(
      fieldValue(state.modal, "presetPath"),
      path.resolve(repoRoot, "presets", "default.preset.json")
    );
    press(state, "escape", { name: "escape" });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("default preset adapter flags match the selected CLI capabilities", () => {
  const preset = JSON.parse(fs.readFileSync(presetDefaultPath, "utf8"));
  assert.equal(preset.adapters.codebuddy.effortFlag, "--effort");
  assert.equal(preset.adapters.codebuddy.contextFlag, "--context-window");
  assert.equal(preset.adapters.qoder.contextFlag, "");
  assert.equal(preset.adapters.codearts.effortFlag, "--variant");
  assert.equal(preset.adapters.codearts.attachFlag, "-f");
  assert.equal(preset.adapters.doubao.effortFlag, "--effort");
  assert.equal(preset.adapters.doubao.attachFlag, "");
  assert.equal(preset.adapters.doubao.positionalPrompt, false);
  assert.equal(preset.adapters.codex.effortFlag, "-c");

  for (const key of [
    "codebuddy",
    "qoder",
    "qodercn",
    "codearts",
    "doubao",
    "opencode",
    "claude",
    "codex",
    "pi",
    "commandcode",
    "custom",
  ]) {
    assert.ok(ADAPTER_PRESETS[key], `ADAPTER_PRESETS.${key} exists`);
  }
  assert.equal(ADAPTER_PRESETS.agy, undefined);
  assert.equal(ADAPTER_PRESETS.gemini, undefined);
  assert.equal(ADAPTER_PRESETS.codebuddy.effortFlag, "--effort");
  assert.equal(ADAPTER_PRESETS.codebuddy.contextFlag, "--context-window");
  assert.equal(ADAPTER_PRESETS.qoder.effortFlag, "--reasoning-effort");
  assert.equal(ADAPTER_PRESETS.qoder.contextFlag, "");
  assert.equal(ADAPTER_PRESETS.qoder.attachFlag, "--attachment");
  assert.equal(
    ADAPTER_PRESETS.qoder.quotaErrorRegex,
    "(Not logged in|qodercli login|pricingUrl|\"error_code\":\"112\"|\"is_error\":true|\"subtype\":\"error_during_execution\"|quota exceeded|insufficient[ _-]?(?:balance|credit|credits|quota)|unauthorized|(?<!//[ ]*)rate[_ -]?limit(?:ed)?\\b|(?:http|status|code|error)[\\s:=/]*4(?:01|03|29)\\b)"
  );
  assert.equal(ADAPTER_PRESETS.qoder.quotaErrorRegex, preset.adapters.qoder.quotaErrorRegex);
  assert.equal(ADAPTER_PRESETS.qodercn.quotaErrorRegex, preset.adapters.qoder.quotaErrorRegex);
  assert.equal(ADAPTER_PRESETS.qodercn.key, "qodercn");
  assert.equal(ADAPTER_PRESETS.qodercn.label, "Qoder (CN)");
  assert.equal(ADAPTER_PRESETS.qodercn.bin, "qodercn");
  assert.equal(ADAPTER_PRESETS.qodercn.effortFlag, "--reasoning-effort");
  assert.equal(ADAPTER_PRESETS.qodercn.contextFlag, "");
  assert.equal(ADAPTER_PRESETS.qodercn.attachFlag, "--attachment");
  assert.equal(ADAPTER_PRESETS.qodercn.positionalPrompt, false);
  assert.equal(ADAPTER_PRESETS.qodercn.sampleModel, "DeepSeek-Flash");
  for (const field of ["bin", "baseArgs", "effortFlag", "contextFlag", "attachFlag", "quotaErrorRegex", "models"]) {
    assert.deepEqual(
      ADAPTER_PRESETS.qodercn[field],
      preset.adapters.qodercn[field],
      `qodercn.${field} matches preset adapters.qodercn`
    );
  }
  assert.equal(ADAPTER_PRESETS.codearts.effortFlag, "--variant");
  assert.equal(ADAPTER_PRESETS.codearts.attachFlag, "-f");
  assert.equal(ADAPTER_PRESETS.codearts.positionalPrompt, true);
  assert.equal(
    ADAPTER_PRESETS.codearts.quotaErrorRegex,
    "(认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|ProviderModelNotFoundError|Model not found|\"type\":\"error\")"
  );
  assert.equal(ADAPTER_PRESETS.doubao.bin, "doubao");
  assert.equal(ADAPTER_PRESETS.doubao.effortFlag, "--effort");
  assert.equal(ADAPTER_PRESETS.doubao.attachFlag, "");
  assert.equal(ADAPTER_PRESETS.doubao.positionalPrompt, false);
  assert.equal(ADAPTER_PRESETS.doubao.quotaErrorRegex, preset.adapters.doubao.quotaErrorRegex);
  for (const key of ["codebuddy", "qoder", "qodercn", "doubao"]) {
    assert.deepEqual(
      ADAPTER_PRESETS[key].baseArgs,
      preset.adapters[key].baseArgs,
      `${key}.baseArgs matches preset`
    );
  }
});

test("--local overrides global disabledClis with an empty array", () => {
  const workDir = makeTempDir("t7-sync-local-work-");
  const homeDir = makeTempDir("t7-sync-local-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: presetDefaultPath, disabledClis: ["qoder"] }),
      "utf8"
    );
    const state = tui.createInitialState({
      local: true,
      workDir,
      homeDir,
      cooldownFile,
    });
    assert.ok(state.mergedCfg.disabledClis.includes("qoder"));

    const names = Object.keys(state.mergedCfg.adapters || {});
    state.selAdapter = names.indexOf("qoder");
    assert.ok(state.selAdapter >= 0);
    press(state, " ", { name: "space" });

    assert.equal(state.errorMessage, "");
    assert.ok(!state.mergedCfg.disabledClis.includes("qoder"));
    assert.ok(state.statusMessage.includes("启用"));
    const projectRaw = JSON.parse(
      fs.readFileSync(path.join(workDir, ".specs", "router.config.json"), "utf8")
    );
    assert.deepEqual(projectRaw.disabledClis, []);

    const backendData = dispatch.loadMergedConfig(workDir, null, { homeDir });
    assert.ok(!backendData.cfg.disabledClis.includes("qoder"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("TUI parseTuiArgs supports repeated --preset and createInitialState applies presets", () => {
  const parsed = tui.parseTuiArgs([
    "--preset",
    "a.preset.json",
    "--preset=b.preset.json",
  ]);
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.presets, ["a.preset.json", "b.preset.json"]);

  const parsedLocal = tui.parseTuiArgs([
    "--local",
    "--dir",
    "work",
    "--preset",
    "one.json",
  ]);
  assert.equal(parsedLocal.local, true);
  assert.equal(parsedLocal.dir, "work");
  assert.deepEqual(parsedLocal.presets, ["one.json"]);

  assert.ok(tui.HELP_TEXT.includes("--preset"));
});

test("lane candidate add/edit uses callable model enum options without resolvedId input", () => {
  const { renderScreen, stripAnsi } = require("../tools/lib/screen.js");
  const workDir = makeTempDir("t9-cand-opt-work-");
  const homeDir = makeTempDir("t9-cand-opt-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: presetDefaultPath }),
      "utf8"
    );
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile });
    const adaptersBefore = JSON.parse(JSON.stringify(state.mergedCfg.adapters));

    // Tab 2 -> add candidate
    press(state, "2", { name: "2" });
    state.selLane = 0; // scout
    press(state, "a", { name: "a" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "lane-candidate-add");
    assert.equal(
      state.modal.fields.some((f) => f.key === "resolvedId"),
      false
    );

    const cliField = state.modal.fields.find((f) => f.key === "cli");
    const modelField = state.modal.fields.find((f) => f.key === "logicalModel");
    assert.equal(cliField.type, "enum");
    assert.equal(cliField.value, "");
    assert.equal(modelField.type, "enum");
    assert.ok(modelField.options.includes("deepseek-flash-1214"));
    assert.ok(modelField.options.includes("qwen4-max"));

    // Preview shows friendly Auto label in zh and en
    const zhPreview = stripAnsi(renderScreen(state, 100, 20, { theme: "mono", glyphs: "unicode", lang: "zh" }));
    assert.ok(zhPreview.includes("自动 (全部平台)"));
    assert.ok(zhPreview.includes("可调用模型"));
    assert.equal(zhPreview.includes("平台真实映射 ID"), false);

    // Move focus to cli (field 0) and cycle to qoder
    press(state, "", { name: "up" });
    assert.equal(state.modal.focusIndex, 0);
    while (cliField.value !== "qoder") {
      press(state, "", { name: "right" });
    }
    // Model options dynamically narrow to qoder mapped models
    assert.deepEqual(
      modelField.options,
      Object.keys(state.mergedCfg.adapters.qoder.models)
    );
    assert.ok(modelField.options.includes(modelField.value));
    assert.ok(
      modelField.optionLabels["qwen4-max"].includes("Qwen4-Max")
    );

    // Select qwen4-max and submit -> pins cli: qoder without touching adapters
    setFieldValue(state.modal, "logicalModel", "qwen4-max");
    submitFormKey(state);
    assert.equal(state.modal, null);
    const scoutCands = state.mergedCfg.lanes.scout.candidates;
    assert.deepEqual(scoutCands[scoutCands.length - 1], {
      cli: "qoder",
      model: "qwen4-max",
    });
    assert.deepEqual(state.mergedCfg.adapters, adaptersBefore);

    // Edit that candidate -> switch cli back to Auto ("") -> unpins cli to bare string
    state.selCandidate = scoutCands.length - 1;
    press(state, "e", { name: "e" });
    assert.equal(state.modal.purpose, "lane-candidate-edit");
    assert.equal(fieldValue(state.modal, "cli"), "qoder");
    assert.equal(fieldValue(state.modal, "logicalModel"), "qwen4-max");
    press(state, "", { name: "up" }); // focus cli
    while (state.modal.fields[0].value !== "") {
      press(state, "", { name: "left" });
    }
    assert.equal(fieldValue(state.modal, "logicalModel"), "qwen4-max");
    submitFormKey(state);
    assert.equal(state.modal, null);
    assert.equal(
      state.mergedCfg.lanes.scout.candidates[scoutCands.length - 1],
      "qwen4-max"
    );

    // Pure framework (no mappings): cannot submit empty callable model
    const emptyHome = makeTempDir("t9-cand-empty-home-");
    try {
      const emptyState = tui.createInitialState({
        workDir,
        homeDir: emptyHome,
        cooldownFile,
        lang: "en",
      });
      emptyState.mergedCfg.lanes = { demo: { description: "d", candidates: [] } };
      press(emptyState, "2", { name: "2" });
      press(emptyState, "a", { name: "a" });
      assert.ok(emptyState.modal);
      assert.equal(fieldValue(emptyState.modal, "logicalModel"), "");
      const enPreview = stripAnsi(renderScreen(emptyState, 100, 20, { theme: "mono", glyphs: "unicode", lang: "en" }));
      assert.ok(enPreview.includes("Auto (All Platforms)"));
      assert.ok(enPreview.includes("(no callable models)"));
      submitFormKey(emptyState);
      assert.ok(emptyState.modal, "must stay open when no callable model is selected");
      assert.ok(emptyState.modal.message.includes("No callable models"));
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T14 ADAPTER_PRESETS includes pi and matches real claude/opencode/pi adapter fields", () => {
  assert.ok(ADAPTER_PRESETS.pi, "ADAPTER_PRESETS.pi exists");
  assert.equal(ADAPTER_PRESETS.pi.key, "pi");
  assert.equal(ADAPTER_PRESETS.pi.bin, "pi");
  assert.deepEqual(ADAPTER_PRESETS.pi.baseArgs, [
    "-p",
    "--mode",
    "json",
    "--model",
    "{model}",
    "--no-session",
    "--approve",
  ]);
  assert.equal(ADAPTER_PRESETS.pi.effortFlag, "--thinking");
  assert.equal(ADAPTER_PRESETS.pi.contextFlag, "");
  assert.equal(ADAPTER_PRESETS.pi.attachFlag, "@");
  assert.equal(ADAPTER_PRESETS.pi.positionalPrompt, true);
  assert.equal(
    ADAPTER_PRESETS.pi.quotaErrorRegex,
    "(\"stopReason\":\"error\"|model_not_supported|model_deprecated|API error|No API key|not_ready|rate[_ -]?limit|quota|insufficient|unauthorized|401|403|429)"
  );
  assert.equal(ADAPTER_PRESETS.pi.sampleModel, "github-copilot-auto/auto");

  assert.equal(ADAPTER_PRESETS.claude.key, "claude");
  assert.equal(ADAPTER_PRESETS.claude.bin, "claude");
  assert.deepEqual(ADAPTER_PRESETS.claude.baseArgs, [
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
  ]);
  assert.equal(ADAPTER_PRESETS.claude.effortFlag, "--effort");
  assert.equal(ADAPTER_PRESETS.claude.attachFlag, "");
  assert.equal(ADAPTER_PRESETS.claude.positionalPrompt, true);
  assert.equal(
    ADAPTER_PRESETS.claude.quotaErrorRegex,
    "(unrecognized_model|There's an issue with the selected model|\"is_error\":true|authentication_error|rate[_ -]?limit|overloaded_error|insufficient|429)"
  );
  assert.equal(ADAPTER_PRESETS.claude.sampleModel, "sonnet");

  assert.equal(ADAPTER_PRESETS.opencode.key, "opencode");
  assert.equal(ADAPTER_PRESETS.opencode.bin, "opencode");
  assert.deepEqual(ADAPTER_PRESETS.opencode.baseArgs, [
    "run",
    "--model",
    "{model}",
    "--auto",
    "--format",
    "json",
  ]);
  assert.equal(ADAPTER_PRESETS.opencode.effortFlag, "");
  assert.equal(ADAPTER_PRESETS.opencode.contextFlag, "");
  assert.equal(ADAPTER_PRESETS.opencode.attachFlag, "-f");
  assert.equal(ADAPTER_PRESETS.opencode.positionalPrompt, true);
  assert.equal(
    ADAPTER_PRESETS.opencode.quotaErrorRegex,
    "(provider\\.no-route|Model unavailable|Variant unavailable|\"type\":\"error\"|unauthorized|rate[_ -]?limit|insufficient|429)"
  );
  assert.equal(ADAPTER_PRESETS.opencode.sampleModel, "opencode/deepseek-v4.1-flash-free");
});

test("T21 ADAPTER_PRESETS includes commandcode after pi with verified models and trust", () => {
  const cc = ADAPTER_PRESETS.commandcode;
  assert.ok(cc, "ADAPTER_PRESETS.commandcode exists");
  assert.equal(cc.key, "commandcode");
  assert.equal(cc.label, "CommandCode CLI");
  assert.equal(cc.bin, "commandcode");
  assert.deepEqual(cc.baseArgs, [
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
  ]);
  assert.equal(cc.effortFlag, "--effort");
  assert.equal(cc.contextFlag, "");
  assert.equal(cc.attachFlag, "");
  assert.equal(cc.positionalPrompt, false);
  assert.equal(
    cc.quotaErrorRegex,
    "(Authentication failed|Your API key has expired|cmdc login|cmd login|unknown model|\"subtype\":\"error\"|\"stopReason\":\"run_error\"|\"type\":\"run_error\"|Unknown effort|has no adjustable reasoning effort|quota|rate[_ -]?limit|insufficient|unauthorized|401|403|429)"
  );
  assert.equal(cc.sampleModel, "reflection/beam-contributor:free");
  assert.deepEqual(cc.models["hy4flash-free"], {
    id: "reflection/beam-contributor:free",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
  });
  assert.deepEqual(cc.models, {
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
  });
  assert.deepEqual(cc.trust, {
    file: "~/.commandcode/trusted-projects.json",
    format: "json-project-record",
    keyPath: ["projects"],
    pathStyle: "native-lower-win32",
    version: 1,
    source: "flag",
  });
  const keys = Object.keys(ADAPTER_PRESETS);
  assert.ok(keys.indexOf("commandcode") > keys.indexOf("pi"));
  assert.ok(keys.indexOf("commandcode") < keys.indexOf("custom"));
});

test("T15 ADAPTER_PRESETS codex stays byte-identical to preset adapters.codex", () => {
  const preset = JSON.parse(fs.readFileSync(presetDefaultPath, "utf8"));
  assert.equal(ADAPTER_PRESETS.agy, undefined);
  assert.equal(ADAPTER_PRESETS.gemini, undefined);

  // codex preset fields fully identical to the shipped default preset
  const codex = ADAPTER_PRESETS.codex;
  const presetCodex = preset.adapters.codex;
  assert.deepEqual(codex.baseArgs, presetCodex.baseArgs);
  assert.equal(codex.effortFlag, presetCodex.effortFlag);
  assert.equal(codex.effortTemplate, presetCodex.effortTemplate);
  assert.equal(codex.contextFlag, presetCodex.contextFlag);
  assert.equal(codex.attachFlag, presetCodex.attachFlag);
  assert.equal(codex.positionalPrompt, presetCodex.positionalPrompt);
  assert.equal(codex.quotaErrorRegex, presetCodex.quotaErrorRegex);
  assert.equal(codex.effortTemplate, "model_reasoning_effort={effort}");
});

test("T24 Tab3 o opens offload-policy form, validates, persists and matches backend policy", () => {
  const workDir = makeTempDir("t24-offload-work-");
  const homeDir = makeTempDir("t24-offload-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile });
    state.profileFocus = "cooldowns";
    press(state, "3", { name: "3" });
    press(state, "o", { name: "o" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "form");
    assert.equal(state.modal.purpose, "offload-policy");
    assert.equal(fieldValue(state.modal, "offloadLineThreshold"), "500");
    assert.equal(fieldValue(state.modal, "scoutReadLinesThreshold"), "3000");
    assert.equal(fieldValue(state.modal, "scoutReadFilesThreshold"), "5");

    // Invalid offload threshold (299) blocks submission and writes nothing.
    setFieldValue(state.modal, "offloadLineThreshold", "299");
    setFieldValue(state.modal, "scoutReadLinesThreshold", "4000");
    submitFormKey(state);
    assert.ok(state.modal, "invalid form stays open");
    assert.equal(state.modal.purpose, "offload-policy");
    assert.ok(state.modal.message && state.modal.message.length > 0);
    assert.equal(fs.existsSync(state.targetPath), false);

    // Other invalid fields are also intercepted before any write.
    setFieldValue(state.modal, "offloadLineThreshold", "800");
    setFieldValue(state.modal, "scoutReadLinesThreshold", "99");
    submitFormKey(state);
    assert.ok(state.modal);
    setFieldValue(state.modal, "scoutReadLinesThreshold", "4000");
    setFieldValue(state.modal, "scoutReadFilesThreshold", "0");
    submitFormKey(state);
    assert.ok(state.modal);
    assert.equal(fs.existsSync(state.targetPath), false);

    // Valid values persist and agree with backend loadMergedConfig + resolveOffloadPolicy.
    setFieldValue(state.modal, "scoutReadFilesThreshold", "7");
    submitFormKey(state);
    assert.equal(state.modal, null);
    assert.ok(state.statusMessage && state.statusMessage.length > 0);
    const savedRaw = JSON.parse(fs.readFileSync(state.targetPath, "utf8"));
    assert.equal(savedRaw.offloadLineThreshold, 800);
    assert.equal(savedRaw.scoutReadLinesThreshold, 4000);
    assert.equal(savedRaw.scoutReadFilesThreshold, 7);

    const backend = dispatch.loadMergedConfig(workDir, null, { homeDir });
    const tuiPolicy = dispatch.resolveOffloadPolicy(state.mergedCfg);
    const backendPolicy = dispatch.resolveOffloadPolicy(backend.cfg);
    assert.equal(tuiPolicy.lineThreshold, 800);
    assert.equal(tuiPolicy.scoutReadLinesThreshold, 4000);
    assert.equal(tuiPolicy.scoutReadFilesThreshold, 7);
    assert.deepEqual(tuiPolicy, backendPolicy);

    // Re-open pre-fills current effective values; empty strings restore defaults.
    state.profileFocus = "profiles";
    press(state, "o", { name: "o" });
    assert.equal(fieldValue(state.modal, "offloadLineThreshold"), "800");
    assert.equal(fieldValue(state.modal, "scoutReadLinesThreshold"), "4000");
    assert.equal(fieldValue(state.modal, "scoutReadFilesThreshold"), "7");
    setFieldValue(state.modal, "offloadLineThreshold", "");
    setFieldValue(state.modal, "scoutReadLinesThreshold", "");
    setFieldValue(state.modal, "scoutReadFilesThreshold", "");
    submitFormKey(state);
    assert.equal(state.modal, null);
    const resetRaw = JSON.parse(fs.readFileSync(state.targetPath, "utf8"));
    assert.equal(Object.prototype.hasOwnProperty.call(resetRaw, "offloadLineThreshold"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(resetRaw, "scoutReadLinesThreshold"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(resetRaw, "scoutReadFilesThreshold"), false);
    const resetBackend = dispatch.loadMergedConfig(workDir, null, { homeDir });
    assert.deepEqual(
      dispatch.resolveOffloadPolicy(state.mergedCfg),
      dispatch.resolveOffloadPolicy(resetBackend.cfg)
    );
    assert.equal(dispatch.resolveOffloadPolicy(state.mergedCfg).lineThreshold, 500);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T27 qoder/qodercn quota regexes are narrowed, synced, and ignore source false positives", () => {
  const preset = JSON.parse(fs.readFileSync(presetDefaultPath, "utf8"));
  const qoderRe = new RegExp(ADAPTER_PRESETS.qoder.quotaErrorRegex, "i");
  const qoderCnRe = new RegExp(ADAPTER_PRESETS.qodercn.quotaErrorRegex, "i");
  assert.equal(ADAPTER_PRESETS.qoder.quotaErrorRegex, ADAPTER_PRESETS.qodercn.quotaErrorRegex);
  assert.equal(ADAPTER_PRESETS.qoder.quotaErrorRegex, preset.adapters.qoder.quotaErrorRegex);
  assert.equal(ADAPTER_PRESETS.qodercn.quotaErrorRegex, preset.adapters.qodercn.quotaErrorRegex);

  for (const re of [qoderRe, qoderCnRe]) {
    for (const text of ["// Rate-limited", "package.xml", "src/main.cpp:403", "License credit"]) {
      assert.equal(re.test(text), false, `regex=${re} unexpected match: ${text}`);
    }
    for (const text of [
      "quota exceeded",
      "insufficient_quota",
      "HTTP 429",
      "status: 403",
      "Rate-limited",
      "unauthorized",
      "Not logged in",
    ]) {
      assert.equal(re.test(text), true, `regex=${re} should match: ${text}`);
    }
  }

  const lanes = preset.lanes;
  assert.equal(lanes.scout.timeoutMinutes, 4);
  assert.equal(lanes.scout.idleTimeoutSec, 90);
  assert.equal(lanes.main.timeoutMinutes, 10);
  assert.equal(lanes.main.idleTimeoutSec, 120);
  assert.equal(lanes.apex.timeoutMinutes, 20);
  assert.equal(lanes.apex.idleTimeoutSec, 180);
});
