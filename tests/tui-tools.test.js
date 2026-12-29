"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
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
} = require("../tools/lib/config-store.js");

const {
  ADAPTER_PRESETS,
  checkCliPresence,
  killProcessTree,
  probeAdapterHeadless,
} = require("../tools/lib/cli-probe.js");

const { deepMerge } = require("../skills/multi-cli-agent-router/scripts/dispatch.js");

const frameworkCfg = JSON.parse(fs.readFileSync(DEFAULT_CONFIG_PATH, "utf8"));
const presetDefaultPath = path.resolve(__dirname, "../presets/default.preset.json");
const presetCfgDefault = JSON.parse(fs.readFileSync(presetDefaultPath, "utf8"));
const defaultCfg = deepMerge(frameworkCfg, presetCfgDefault);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// config-store
// ---------------------------------------------------------------------------

test("config-store exports sensible default paths", () => {
  assert.ok(DEFAULT_CONFIG_PATH.endsWith(path.join("multi-cli-agent-router", "assets", "config.default.json")));
  assert.equal(
    DEFAULT_COOLDOWN_FILE,
    path.join(os.tmpdir(), "multi-cli-agent-router-cooldown.json")
  );
});

test("incremental writes never solidify defaultCfg and mapping edits leave lanes untouched", () => {
  const raw = {};

  setDefaultProfile(raw, defaultCfg, "budget");
  assert.equal(raw.defaultProfile, "budget");
  setDefaultProfile(raw, defaultCfg, defaultCfg.defaultProfile);
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "defaultProfile"), false);

  setDefaultProfile(raw, defaultCfg, "drain-qoder");

  upsertLogicalModel(raw, "my-model", {
    description: "自定义模型",
    tier: "low",
    reasoningEffort: "high",
    contextWindow: "200k",
  });
  assert.deepEqual(raw.models["my-model"], {
    description: "自定义模型",
    tier: "low",
    reasoningEffort: "high",
    contextWindow: "200k",
  });
  assert.equal(raw.models["minimax-m4"], undefined);

  setAdapterModelMap(raw, defaultCfg, "codebuddy", "my-model", "my-real-model");
  setAdapterModelMap(raw, defaultCfg, "codebuddy", "my-model-obj", {
    id: "obj-real",
    tier: "mid",
    reasoningEffort: "medium",
    contextWindow: "400k",
    ignored: "should-not-copy",
  });
  assert.strictEqual(raw.adapters.codebuddy.models["my-model"], "my-real-model");
  assert.deepEqual(raw.adapters.codebuddy.models["my-model-obj"], {
    id: "obj-real",
    tier: "mid",
    reasoningEffort: "medium",
    contextWindow: "400k",
  });
  assert.equal(raw.lanes, undefined);
  assert.equal(raw.version, undefined);
  assert.equal(raw.timeoutMinutes, undefined);
  assert.equal(raw.profiles, undefined);
  assert.equal(raw.disabledClis, undefined);
  assert.equal(raw.hooks, undefined);
  assert.deepEqual(Object.keys(raw).sort(), ["adapters", "defaultProfile", "models"]);

  // Deleting an override of a default mapping writes null for deepMerge deletion.
  setAdapterModelMap(raw, defaultCfg, "codebuddy", "deepseek-flash-1214", null);
  assert.strictEqual(raw.adapters.codebuddy.models["deepseek-flash-1214"], null);

  // Deleting a non-default mapping removes the key and prunes empty parents.
  setAdapterModelMap(raw, defaultCfg, "codebuddy", "my-model", null);
  assert.equal(
    Object.prototype.hasOwnProperty.call(raw.adapters.codebuddy.models, "my-model"),
    false
  );
  setAdapterModelMap(raw, defaultCfg, "codebuddy", "my-model-obj", null);
  // deepseek-flash-1214 null override still keeps the adapter object non-empty.
  assert.ok(raw.adapters.codebuddy);

  // Clearing a custom adapter's only mapping prunes empty models/adapter/adapters.
  setAdapterModelMap(raw, defaultCfg, "tempcli", "temp-model", "Temp-Real");
  assert.equal(raw.adapters.tempcli.models["temp-model"], "Temp-Real");
  setAdapterModelMap(raw, defaultCfg, "tempcli", "temp-model", null);
  assert.equal(raw.adapters.tempcli, undefined);
  assert.equal(raw.lanes, undefined);

  // updateLaneCandidates clones input and never mutates other lanes or defaults.
  const baselineLanes = JSON.parse(JSON.stringify(defaultCfg.lanes));
  const next = ["deepseek-flash-1214", { model: "minimax-m4", contextWindow: "200k" }];
  updateLaneCandidates(raw, defaultCfg, "main", next);
  assert.deepEqual(raw.lanes.main.candidates, next);
  assert.notEqual(raw.lanes.main.candidates, next);
  assert.equal(raw.lanes.scout, undefined);
  assert.deepEqual(defaultCfg.lanes, baselineLanes);
  next[1].contextWindow = "1m";
  assert.equal(raw.lanes.main.candidates[1].contextWindow, "200k");
  assert.deepEqual(defaultCfg.lanes.main.candidates[1], {
    model: "kimi-k3.2-flash",
    reasoningEffort: "high",
  });
});

test("toggle helpers, adapter upsert/delete, lane meta and profile helpers work incrementally", () => {
  const raw = {};

  toggleDisabledCli(raw, { disabledClis: [] }, "claude");
  assert.deepEqual(raw.disabledClis, ["claude"]);
  toggleDisabledCli(raw, { disabledClis: ["claude"] }, "claude");
  assert.equal(raw.disabledClis, undefined);

  toggleDisabledModel(raw, { disabledModels: [] }, "minimax-m4");
  assert.deepEqual(raw.disabledModels, ["minimax-m4"]);
  toggleDisabledModel(raw, { disabledModels: ["minimax-m4", "step-5"] }, "step-5");
  assert.deepEqual(raw.disabledModels, ["minimax-m4"]);

  upsertAdapter(raw, "mycli", {
    bin: "mycli",
    baseArgs: ["{prompt}"],
    models: { alpha: "Alpha-Real" },
  });
  assert.strictEqual(raw.adapters.mycli.bin, "mycli");
  assert.strictEqual(raw.adapters.mycli.models.alpha, "Alpha-Real");

  // Built-in adapters cannot be deleted.
  assert.equal(deleteCustomAdapter(raw, defaultCfg, "codebuddy"), false);
  assert.ok(defaultCfg.adapters.codebuddy);
  assert.strictEqual(raw.adapters.mycli.bin, "mycli");

  // Custom adapters are deleted and empty parent objects pruned.
  assert.equal(deleteCustomAdapter(raw, defaultCfg, "mycli"), true);
  assert.equal(raw.adapters, undefined);

  upsertLaneMeta(raw, "custom-lane", {
    description: "自定义泳道",
    maxTurns: 9,
    cliPriority: ["codebuddy", "qoder"],
    ignored: "nope",
  });
  assert.deepEqual(raw.lanes["custom-lane"], {
    description: "自定义泳道",
    maxTurns: 9,
    cliPriority: ["codebuddy", "qoder"],
  });

  upsertProfile(raw, "cheap", {
    allowedTiers: ["free", "low"],
    downgradeEffort: true,
  });
  assert.deepEqual(raw.profiles.cheap.allowedTiers, ["free", "low"]);
  assert.equal(raw.profiles.quality, undefined);
});

test("resetSectionToDefault removes overrides and prunes empty parent objects", () => {
  const raw = {
    defaultProfile: "budget",
    models: { custom: { tier: "low" }, keep: { tier: "mid" } },
    lanes: { main: { description: "x" }, scout: { maxTurns: 5 } },
    adapters: { custom: { bin: "custom" } },
    profiles: { custom: { allowedTiers: ["low"] } },
  };

  resetSectionToDefault(raw, "lanes", "main");
  assert.equal(raw.lanes.main, undefined);
  assert.deepEqual(raw.lanes, { scout: { maxTurns: 5 } });

  // Nested dotted section + cleaning empty ancestors.
  resetSectionToDefault(raw, "profiles.custom", "allowedTiers");
  assert.equal(raw.profiles, undefined);

  resetSectionToDefault(raw, "models", "custom");
  assert.deepEqual(raw.models, { keep: { tier: "mid" } });

  resetSectionToDefault(raw, "adapters", "custom");
  assert.equal(raw.adapters, undefined);

  resetSectionToDefault(raw, "lanes", "scout");
  assert.equal(raw.lanes, undefined);

  // Missing key/section is a no-op.
  resetSectionToDefault(raw, "not-exist", "key");
  assert.deepEqual(raw, {
    defaultProfile: "budget",
    models: { keep: { tier: "mid" } },
  });

  // Without key clears the whole section.
  resetSectionToDefault(raw, "defaultProfile");
  resetSectionToDefault(raw, "models");
  assert.deepEqual(raw, {});

  assert.deepEqual(
    pruneEmptyObjects({
      a: {},
      b: { c: {} },
      d: [],
      e: { f: {}, g: 1 },
      x: 1,
    }),
    { d: [], e: { g: 1 }, x: 1 }
  );
});

test("readRawConfig returns null data with error for corrupt JSON and never overwrites", () => {
  const dir = makeTempDir("tui-store-corrupt-");
  try {
    const missing = readRawConfig(path.join(dir, "missing.json"));
    assert.deepEqual(missing, { exists: false, data: {}, error: null });

    const file = path.join(dir, "bad.json");
    const broken = '{ "defaultProfile": "quality", ';
    fs.writeFileSync(file, broken, "utf8");
    const res = readRawConfig(file);
    assert.equal(res.exists, true);
    assert.equal(res.data, null);
    assert.equal(typeof res.error, "string");
    assert.ok(res.error.length > 0);
    assert.equal(fs.readFileSync(file, "utf8"), broken);

    // Non-object JSON root is also treated as an error.
    const arrayFile = path.join(dir, "array.json");
    fs.writeFileSync(arrayFile, "[1,2,3]", "utf8");
    const arrRes = readRawConfig(arrayFile);
    assert.equal(arrRes.exists, true);
    assert.equal(arrRes.data, null);
    assert.ok(arrRes.error);
    assert.equal(fs.readFileSync(arrayFile, "utf8"), "[1,2,3]");

    // Atomic write creates parent directories and leaves no temp files.
    const nested = path.join(dir, "sub", "deep", "nested.json");
    writeJsonAtomic(nested, { a: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(nested, "utf8")), { a: 1 });
    assert.deepEqual(fs.readdirSync(path.dirname(nested)), ["nested.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("saveRawConfig validates input, prunes empty objects, and round-trips through loadStore", () => {
  const workDir = makeTempDir("tui-store-save-work-");
  const homeDir = makeTempDir("tui-store-save-home-");
  try {
    const target = resolveTargetConfigPath({ local: false, workDir, homeDir });
    assert.throws(() => saveRawConfig(target, null), /普通对象|JSON 对象/);
    assert.throws(() => saveRawConfig(target, []), /普通对象|JSON 对象/);

    saveRawConfig(target, {
      defaultProfile: "budget",
      models: {},
      adapters: { custom: { models: {} } },
      lanes: { main: { candidates: ["a", { model: "b", contextWindow: "200k" }], empty: {} } },
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), {
      defaultProfile: "budget",
      lanes: { main: { candidates: ["a", { model: "b", contextWindow: "200k" }] } },
    });

    const store = loadStore({ local: false, workDir, homeDir });
    assert.equal(store.rawError, null);
    assert.equal(store.targetPath, target);
    assert.equal(store.mergedCfg.defaultProfile, "budget");
    assert.deepEqual(store.mergedCfg.lanes.main.candidates, [
      "a",
      { model: "b", contextWindow: "200k" },
    ]);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("loadStore merges default -> global -> project and selects target by local flag", () => {
  const workDir = makeTempDir("tui-store-merge-work-");
  const homeDir = makeTempDir("tui-store-merge-home-");
  const cooldownFile = path.join(
    os.tmpdir(),
    `tui-store-cooldown-${process.pid}-${Date.now()}.json`
  );
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        extends: presetDefaultPath,
        defaultProfile: "budget",
        lanes: { main: { maxTurns: 33 } },
        models: { "global-model": { tier: "low", reasoningEffort: "high", contextWindow: "200k" } },
      }),
      "utf8"
    );
    fs.mkdirSync(path.join(workDir, ".specs"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".specs", "router.config.json"),
      JSON.stringify({ lanes: { main: { maxTurns: 12 } } }),
      "utf8"
    );
    writeJsonAtomic(cooldownFile, {
      "codebuddy:*": Date.now() + 60000,
      "expired:key": Date.now() - 1000,
    });

    const globalStore = loadStore({ local: false, workDir, homeDir, cooldownFile });
    assert.equal(globalStore.local, false);
    assert.equal(globalStore.targetPath, path.join(homeDir, ".agent-router.json"));
    assert.equal(globalStore.rawTarget.defaultProfile, "budget");
    assert.equal(globalStore.mergedCfg.defaultProfile, "budget");
    assert.equal(globalStore.mergedCfg.lanes.main.maxTurns, 12);
    assert.equal(globalStore.mergedCfg.lanes.scout.maxTurns, 15);
    assert.equal(globalStore.mergedCfg.models["global-model"].tier, "low");
    assert.equal(globalStore.presetError, null);
    assert.ok(globalStore.activePresets.includes(path.resolve(presetDefaultPath)));
    assert.equal(globalStore.presetCfg.meta.name, "default-cn-multi-cli");
    assert.ok(globalStore.cooldowns["codebuddy:*"] > Date.now());
    assert.equal(globalStore.cooldowns["expired:key"], undefined);

    const localStore = loadStore({ local: true, workDir, homeDir, cooldownFile });
    assert.equal(localStore.local, true);
    assert.equal(localStore.targetPath, path.join(workDir, ".specs", "router.config.json"));
    assert.equal(localStore.rawTarget.lanes.main.maxTurns, 12);
    assert.deepEqual(localStore.globalRaw.lanes.main, { maxTurns: 33 });

    // Corrupt target surfaces rawError/data null without touching the file.
    const brokenFile = path.join(homeDir, ".agent-router.json");
    fs.writeFileSync(brokenFile, "{ broken json", "utf8");
    const brokenStore = loadStore({ local: false, workDir, homeDir, cooldownFile });
    assert.equal(brokenStore.rawTarget, null);
    assert.ok(brokenStore.rawError);
    assert.equal(fs.readFileSync(brokenFile, "utf8"), "{ broken json");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(cooldownFile, { force: true });
  }
});

test("detectProjectShadowing warns when project config overrides the same key", () => {
  const workDir = makeTempDir("tui-store-shadow-");
  try {
    const specsDir = path.join(workDir, ".specs");
    fs.mkdirSync(specsDir, { recursive: true });
    const projectFile = path.join(specsDir, "router.config.json");
    fs.writeFileSync(
      projectFile,
      JSON.stringify({
        lanes: { main: { maxTurns: 5 } },
        defaultProfile: "budget",
        adapters: { codebuddy: { models: { "deepseek-flash-1214": "override" } } },
      }),
      "utf8"
    );

    const warn = detectProjectShadowing(workDir, "lanes", "main");
    assert.equal(typeof warn, "string");
    assert.ok(warn.includes("router.config.json"));
    assert.ok(warn.includes("lanes.main"));
    assert.ok(detectProjectShadowing(workDir, "defaultProfile", undefined));
    assert.ok(detectProjectShadowing(workDir, "adapters.codebuddy.models", "deepseek-flash-1214"));

    assert.equal(detectProjectShadowing(workDir, "lanes", "scout"), null);
    assert.equal(detectProjectShadowing(workDir, "models", "minimax-m4"), null);
    assert.equal(detectProjectShadowing(workDir, "adapters", "qoder"), null);

    // Missing project file and corrupt project file return null.
    const noProject = makeTempDir("tui-store-shadow-none-");
    try {
      assert.equal(detectProjectShadowing(noProject, "lanes", "main"), null);
      fs.mkdirSync(path.join(noProject, ".specs"), { recursive: true });
      fs.writeFileSync(
        path.join(noProject, ".specs", "router.config.json"),
        "{ corrupt",
        "utf8"
      );
      assert.equal(detectProjectShadowing(noProject, "lanes", "main"), null);
    } finally {
      fs.rmSync(noProject, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("clearCooldown clears a single key or all keys using atomic writes", () => {
  const dir = makeTempDir("tui-store-cooldown-");
  const file = path.join(dir, "cooldown.json");
  try {
    writeJsonAtomic(file, {
      "codebuddy:*": Date.now() + 60000,
      "qoder:DeepSeek-Flash": Date.now() + 120000,
    });

    clearCooldown(file, "codebuddy:*");
    let data = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(data), ["qoder:DeepSeek-Flash"]);
    assert.deepEqual(fs.readdirSync(dir), ["cooldown.json"]);

    clearCooldown(file, null);
    data = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(data, {});
    assert.deepEqual(fs.readdirSync(dir), ["cooldown.json"]);

    // Clearing a nonexistent file creates an empty cooldown file atomically.
    const missing = path.join(dir, "new", "cd.json");
    clearCooldown(missing, null);
    assert.deepEqual(JSON.parse(fs.readFileSync(missing, "utf8")), {});
    assert.deepEqual(fs.readdirSync(path.dirname(missing)), ["cd.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("importPreset supports replace/append, preserves user fields, and validates input", () => {
  const workDir = makeTempDir("tui-import-work-");
  const homeDir = makeTempDir("tui-import-home-");
  try {
    const raw = {
      disabledClis: ["qoder"],
      disabledModels: ["step-5"],
      defaultProfile: "budget",
      adapters: { codebuddy: { bin: "C:/custom/codebuddy.cmd", models: { foo: "Bar" } } },
    };
    const replaced = importPreset(raw, presetDefaultPath, {
      workDir,
      homeDir,
      mode: "replace",
    });
    assert.equal(replaced.resolvedPath, path.resolve(presetDefaultPath));
    assert.equal(replaced.storedRef, path.resolve(presetDefaultPath));
    assert.equal(replaced.meta.name, "default-cn-multi-cli");
    assert.equal(raw.extends, replaced.storedRef);
    assert.deepEqual(raw.disabledClis, ["qoder"]);
    assert.deepEqual(raw.disabledModels, ["step-5"]);
    assert.equal(raw.adapters.codebuddy.bin, "C:/custom/codebuddy.cmd");
    assert.deepEqual(raw.adapters.codebuddy.models, { foo: "Bar" });

    const secondPreset = {
      meta: { name: "extra-preset", version: "2.0.0" },
      models: { foo: { tier: "low", reasoningEffort: "high", contextWindow: "200k" } },
      lanes: { extra: { candidates: ["foo"] } },
    };
    const secondPath = path.join(workDir, "extra.preset.json");
    fs.writeFileSync(secondPath, JSON.stringify(secondPreset, null, 2), "utf8");

    const rawAppend = {
      disabledClis: ["qoder"],
      adapters: { codebuddy: { bin: "C:/custom/codebuddy.cmd" } },
    };
    const r1 = importPreset(rawAppend, presetDefaultPath, {
      workDir,
      homeDir,
      mode: "append",
    });
    const r2 = importPreset(rawAppend, "extra.preset.json", {
      workDir,
      homeDir,
      mode: "append",
    });
    const r3 = importPreset(rawAppend, secondPath, {
      workDir,
      homeDir,
      mode: "append",
    });
    assert.ok(Array.isArray(rawAppend.extends));
    assert.deepEqual(rawAppend.extends, [r1.storedRef, r2.storedRef]);
    assert.equal(r2.storedRef, r3.storedRef);
    assert.deepEqual(rawAppend.disabledClis, ["qoder"]);
    assert.equal(rawAppend.adapters.codebuddy.bin, "C:/custom/codebuddy.cmd");

    const rawCopy = {};
    const cp = importPreset(rawCopy, secondPath, {
      workDir,
      homeDir,
      copyToPresetsDir: true,
    });
    const expectedCopy = path.join(
      homeDir,
      ".agent-router",
      "presets",
      "extra.preset.json"
    );
    assert.equal(cp.resolvedPath, expectedCopy);
    assert.equal(cp.storedRef, expectedCopy);
    assert.equal(rawCopy.extends, expectedCopy);
    assert.ok(fs.existsSync(expectedCopy));

    const broken = path.join(workDir, "broken.preset.json");
    fs.writeFileSync(broken, "{ bad json", "utf8");
    assert.throws(() => importPreset({}, broken, { workDir, homeDir }), /解析|JSON/i);
    const empty = path.join(workDir, "empty.preset.json");
    fs.writeFileSync(empty, JSON.stringify({ meta: { name: "empty" } }), "utf8");
    assert.throws(
      () => importPreset({}, empty, { workDir, homeDir }),
      /为空|models|adapters|lanes|profiles/
    );
    const nonObject = path.join(workDir, "array.preset.json");
    fs.writeFileSync(nonObject, "[1,2,3]", "utf8");
    assert.throws(() => importPreset({}, nonObject, { workDir, homeDir }), /普通对象/);
    assert.throws(
      () => importPreset({}, path.join(workDir, "missing.preset.json"), { workDir, homeDir }),
      /未找到/
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("exportPreset strips local dirty fields and sanitizes adapter bin paths", () => {
  const dir = makeTempDir("tui-export-");
  try {
    const merged = JSON.parse(JSON.stringify(defaultCfg));
    merged.disabledClis = ["qoder"];
    merged.disabledModels = ["step-5"];
    merged.hooks = { preDispatch: ["git status"], postVerify: ["npm test"] };
    merged.adapters.qoder.bin =
      "C:\\Users\\demo\\AppData\\Roaming\\npm\\qoder.cmd";
    merged.adapters.codebuddy.bin = "/usr/local/bin/codebuddy";
    merged.models["local-only"] = {
      description: "local model",
      tier: "low",
      reasoningEffort: "high",
      contextWindow: "200k",
    };
    const outPath = path.join(dir, "exported.preset.json");
    const exported = exportPreset(merged, outPath, {
      name: "team-preset",
      description: "团队定位包",
    });
    assert.equal(exported.meta.name, "team-preset");
    assert.equal(exported.meta.version, defaultCfg.meta.version);
    assert.equal(exported.meta.description, "团队定位包");
    assert.equal(Object.prototype.hasOwnProperty.call(exported, "disabledClis"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(exported, "disabledModels"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(exported, "hooks"), false);
    assert.equal(exported.adapters.codebuddy.bin, "codebuddy");
    assert.equal(exported.adapters.qoder.bin, "qoder");
    assert.ok(exported.models["local-only"]);
    assert.ok(exported.lanes.main);
    assert.ok(exported.profiles.quality);
    assert.deepEqual(exported.commanderHints, defaultCfg.commanderHints);
    assert.deepEqual(exported.defaultCliPriority, defaultCfg.defaultCliPriority);
    assert.deepEqual(JSON.parse(fs.readFileSync(outPath, "utf8")), exported);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getItemSource distinguishes framework, preset, user and project sources", () => {
  const data = {
    frameworkCfg: {
      models: { fwOnly: { tier: "low" } },
      profiles: { quality: {} },
    },
    presetCfg: {
      models: { presetOnly: {} },
      adapters: { codebuddy: {} },
    },
    globalRaw: {
      models: { userOnly: {}, shared: {} },
      disabledClis: ["qoder"],
    },
    projectRaw: {
      models: { projectOnly: {}, shared: {} },
      lanes: { main: {} },
    },
  };
  assert.equal(getItemSource(data, "models", "projectOnly"), "project");
  assert.equal(getItemSource(data, "models", "shared"), "project");
  assert.equal(getItemSource(data, "models", "userOnly"), "user");
  assert.equal(getItemSource(data, "models", "presetOnly"), "preset");
  assert.equal(getItemSource(data, "adapters", "codebuddy"), "preset");
  assert.equal(getItemSource(data, "profiles", "quality"), "framework");
  assert.equal(getItemSource(data, "lanes", "main"), "project");
  assert.equal(getItemSource(data, "disabledClis", undefined), "user");
  assert.equal(getItemSource(data, "models", "missing"), "unknown");

  const workDir = makeTempDir("tui-source-work-");
  const homeDir = makeTempDir("tui-source-home-");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: presetDefaultPath, disabledClis: ["qoder"] }),
      "utf8"
    );
    fs.mkdirSync(path.join(workDir, ".specs"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, ".specs", "router.config.json"),
      JSON.stringify({ lanes: { main: { maxTurns: 7 } } }),
      "utf8"
    );
    const store = loadStore({ local: false, workDir, homeDir });
    assert.equal(store.presetError, null);
    assert.equal(getItemSource(store, "adapters", "codebuddy"), "preset");
    assert.equal(getItemSource(store, "profiles", "quality"), "preset");
    assert.equal(getItemSource(store, "lanes", "scout"), "preset");
    assert.equal(getItemSource(store, "lanes", "main"), "project");
    assert.equal(getItemSource(store, "disabledClis", undefined), "user");
    assert.equal(getItemSource(store, "cooldownMinutes", undefined), "framework");

    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: "missing.preset.json" }),
      "utf8"
    );
    const brokenStore = loadStore({ local: false, workDir, homeDir });
    assert.ok(brokenStore.presetError);
    assert.match(brokenStore.presetError, /未找到|定位包/);
    assert.deepEqual(Object.keys(brokenStore.mergedCfg.lanes), ["main"]);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("renderScreen fits 76x16, 80x24 and 120x30 without preset and with imported preset", () => {
  const workDir = makeTempDir("tui-render-preset-work-");
  const homeDir = makeTempDir("tui-render-preset-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  const sizes = [
    [76, 16],
    [80, 24],
    [120, 30],
  ];
  const assertFits = (label, state) => {
    for (const [cols, rows] of sizes) {
      const output = renderScreen(state, cols, rows);
      const lines = output.split("\n");
      assert.ok(
        lines.length <= rows,
        `${label} @ ${cols}x${rows}: lines ${lines.length} > ${rows}`
      );
      for (const line of lines) {
        const width = displayWidth(stripAnsi(line));
        assert.ok(
          width <= cols,
          `${label} @ ${cols}x${rows}: width ${width} > ${cols}: ${line}`
        );
      }
    }
  };
  try {
    const state = createInitialState({
      workDir,
      homeDir,
      cooldownFile,
    });
    assert.equal(state.activePresets.length, 0);
    assert.equal(state.presetError, null);

    state.activeTab = "profiles";
    const noPresetOut = renderScreen(state, 120, 30);
    assert.ok(noPresetOut.includes("Active Preset:"));
    assert.ok(noPresetOut.includes("No Preset (press 3 -> i to import)"));
    assertFits("no-preset-profiles", state);
    state.activeTab = "platforms";
    state.subView = null;
    assertFits("no-preset-platforms", state);
    state.activeTab = "models";
    state.laneMode = "lanes";
    assertFits("no-preset-models", state);

    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        extends: presetDefaultPath,
        disabledClis: ["qoder"],
        adapters: { codebuddy: { bin: "C:/my/codebuddy.cmd" } },
        models: {
          "my-local-model": {
            description: "本地模型",
            tier: "low",
            reasoningEffort: "high",
            contextWindow: "200k",
          },
        },
        lanes: {
          "custom-lane": {
            description: "自定义泳道",
            maxTurns: 8,
            candidates: ["minimax-m4"],
          },
        },
        profiles: { quality: { description: "本地覆盖质量策略" } },
      }),
      "utf8"
    );
    refreshState(state);
    assert.equal(state.presetError, null);
    assert.equal(state.activePresets.length, 1);

    state.activeTab = "platforms";
    state.subView = null;
    const platformOut = renderScreen(state, 120, 30);
    assert.ok(platformOut.includes("[preset]"));
    assert.ok(platformOut.includes("[user]"));
    assertFits("preset-platforms", state);

    state.activeTab = "models";
    state.laneMode = "lanes";
    state.selLane = 0;
    state.selCandidate = 0;
    state.laneFocus = "left";
    const modelsOut = renderScreen(state, 120, 30);
    assert.ok(modelsOut.includes("[preset]"));
    assert.ok(modelsOut.includes("[user]"));
    assertFits("preset-models-lanes", state);

    state.laneMode = "catalog";
    const catalogOut = renderScreen(state, 120, 30);
    assert.ok(catalogOut.includes("[preset]"));
    assert.ok(catalogOut.includes("[user]"));
    assertFits("preset-models-catalog", state);

    state.activeTab = "profiles";
    state.profileFocus = "profiles";
    const profilesOut = renderScreen(state, 120, 30);
    assert.ok(profilesOut.includes("Active Preset: default-cn-multi-cli (1)"));
    assert.ok(profilesOut.includes("[preset]"));
    assert.ok(profilesOut.includes("[user]"));
    assertFits("preset-profiles", state);

    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: "missing.preset.json" }),
      "utf8"
    );
    refreshState(state);
    assert.ok(state.presetError);
    state.activeTab = "profiles";
    const errOut = renderScreen(state, 120, 30);
    assert.ok(errOut.includes("Preset Error:") || errOut.includes("!PRESET"));
    assertFits("preset-error-profiles", state);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("TUI handleKeypress imports and exports presets through Tab3 i/x forms", () => {
  const workDir = makeTempDir("tui-keypreset-work-");
  const homeDir = makeTempDir("tui-keypreset-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const presetsDir = path.join(workDir, "presets");
    fs.mkdirSync(presetsDir, { recursive: true });
    const localPreset = path.join(presetsDir, "default.preset.json");
    fs.copyFileSync(presetDefaultPath, localPreset);
    const state = createInitialState({ workDir, homeDir, cooldownFile });
    state.activeTab = "profiles";

    handleKeypress(state, "i", { name: "i" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "preset-import");
    const presetField = state.modal.fields.find((f) => f.key === "presetPath");
    assert.equal(presetField.value, localPreset);
    handleKeypress(state, "s", { name: "s", ctrl: true });
    assert.equal(state.modal, null);
    assert.equal(state.presetError, null);
    assert.equal(state.activePresets.length, 1);
    assert.ok(state.mergedCfg.lanes.main);
    assert.ok(state.statusMessage.includes("已导入定位包"));

    const outPath = path.join(workDir, "out.preset.json");
    handleKeypress(state, "x", { name: "x" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "preset-export");
    state.modal.fields.find((f) => f.key === "outputPath").value = outPath;
    state.modal.fields.find((f) => f.key === "name").value = "cli-test";
    state.modal.fields.find((f) => f.key === "description").value = "TUI 导出测试";
    handleKeypress(state, "s", { name: "s", ctrl: true });
    assert.equal(state.modal, null);
    assert.ok(fs.existsSync(outPath));
    const exported = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(exported.meta.name, "cli-test");
    assert.equal(exported.meta.description, "TUI 导出测试");
    assert.equal(Object.prototype.hasOwnProperty.call(exported, "disabledClis"), false);
    assert.ok(state.statusMessage.includes("已脱敏导出定位包"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// cli-probe
// ---------------------------------------------------------------------------

function writeMockScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `"use strict";\n${body}\n`, "utf8");
  return file;
}

function makeMockAdapter(script, extra = {}) {
  return {
    bin: process.execPath,
    baseArgs: [script, "--model", "{model}", "{prompt}"],
    effortFlag: "",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex: "",
    models: {},
    ...extra,
  };
}

test("ADAPTER_PRESETS exposes required presets and fields", () => {
  for (const key of ["opencode", "qoder", "qodercn", "doubao", "claude", "codex", "pi", "commandcode", "custom"]) {
    const preset = ADAPTER_PRESETS[key];
    assert.ok(preset, `preset ${key} exists`);
    for (const field of [
      "key",
      "label",
      "bin",
      "baseArgs",
      "effortFlag",
      "contextFlag",
      "attachFlag",
      "positionalPrompt",
      "quotaErrorRegex",
      "sampleModel",
    ]) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(preset, field),
        `${key}.${field} exists`
      );
    }
    assert.equal(preset.key, key);
    assert.ok(Array.isArray(preset.baseArgs));
    assert.equal(typeof preset.bin, "string");
    assert.equal(typeof preset.sampleModel, "string");
  }
});

test("checkCliPresence resolves an existing binary and reports missing commands", () => {
  const found = checkCliPresence(process.execPath);
  assert.equal(found.exists, true);
  assert.equal(found.error, null);
  assert.equal(found.resolvedPath, path.resolve(process.execPath));
  assert.ok(found.version.length > 0);

  const missingBin = `definitely-missing-cli-${process.pid}-${Date.now()}`;
  const missing = checkCliPresence(missingBin);
  assert.equal(missing.exists, false);
  assert.equal(missing.resolvedPath, null);
  assert.equal(missing.version, "");
  assert.ok(missing.error);
});

test("killProcessTree is a safe no-op for invalid input", () => {
  assert.doesNotThrow(() => killProcessTree(null));
  assert.doesNotThrow(() => killProcessTree({}));
});

test(
  "probeAdapterHeadless returns PASS and passes the mapped resolvedModel to the CLI",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-pass-");
    const verifyFile = path.join(dir, "verify.txt");
    const script = writeMockScript(
      dir,
      "pass.js",
      `
const fs = require("node:fs");
const args = process.argv.slice(2);
const idx = args.indexOf("--model");
const model = idx >= 0 ? args[idx + 1] : "";
const prompt = idx >= 0 ? args[idx + 2] : "";
fs.writeFileSync(${JSON.stringify(verifyFile)}, JSON.stringify({ model, prompt }), "utf8");
console.log("OK " + model);
process.exit(0);
`
    );
    try {
      const adapter = makeMockAdapter(script, {
        models: { "logical-ds": "mapped-real-model" },
      });
      const result = await probeAdapterHeadless("mock-pass", adapter, "logical-ds", {
        timeoutMs: 5000,
      });
      assert.equal(result.status, "PASS");
      assert.equal(result.stage, "probe");
      assert.equal(result.resolvedModel, "mapped-real-model");
      assert.equal(result.exitCode, 0);
      assert.equal(result.timedOut, false);
      assert.equal(result.resolvedPath, path.resolve(process.execPath));
      assert.ok(result.durationMs >= 0);
      assert.ok(result.commandPreview.includes("mapped-real-model"));
      assert.ok(result.stdoutSnippet.includes("OK"));
      assert.equal(result.stderrSnippet, "");
      assert.ok(result.reason.length > 0);

      const passed = JSON.parse(fs.readFileSync(verifyFile, "utf8"));
      assert.equal(passed.model, "mapped-real-model");
      assert.ok(passed.prompt.includes("Reply with OK only"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "probeAdapterHeadless returns WARN on quota/auth errors",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-warn-");
    const script = writeMockScript(
      dir,
      "quota.js",
      `
console.error("429 rate limit exceeded");
process.exit(1);
`
    );
    try {
      const adapter = makeMockAdapter(script, {
        models: { "quota-logical": "quota-real-model" },
      });
      const result = await probeAdapterHeadless("mock-quota", adapter, "quota-logical", {
        timeoutMs: 5000,
      });
      assert.equal(result.status, "WARN");
      assert.equal(result.stage, "probe");
      assert.equal(result.resolvedModel, "quota-real-model");
      assert.equal(result.exitCode, 1);
      assert.equal(result.timedOut, false);
      assert.ok(result.stderrSnippet.includes("429"));
      assert.ok(result.reason.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "probeAdapterHeadless returns WARN for pseudo-success exit 0 with auth error output",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-pseudo-");
    const script = writeMockScript(
      dir,
      "pseudo.js",
      `
console.log("认证失败，没有设置环境变量CODEARTS_CLI_AK/CODEARTS_CLI_SK");
process.exit(0);
`
    );
    try {
      const adapter = makeMockAdapter(script, {
        models: { "pseudo-logical": "pseudo-real-model" },
      });
      const result = await probeAdapterHeadless("mock-pseudo", adapter, "pseudo-logical", {
        timeoutMs: 5000,
      });
      assert.equal(result.status, "WARN");
      assert.equal(result.stage, "probe");
      assert.equal(result.exitCode, 0);
      assert.equal(result.timedOut, false);
      assert.match(result.reason, /伪成功|认证|信任|额度/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "probeAdapterHeadless kills a hanging CLI after timeoutMs and returns FAIL with timedOut",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-hang-");
    const script = writeMockScript(
      dir,
      "hang.js",
      `
process.stdin.resume();
setInterval(() => {}, 1000);
`
    );
    try {
      const adapter = makeMockAdapter(script);
      const started = Date.now();
      const result = await probeAdapterHeadless("mock-hang", adapter, "hang-model", {
        timeoutMs: 600,
      });
      const elapsed = Date.now() - started;
      assert.equal(result.status, "FAIL");
      assert.equal(result.stage, "probe");
      assert.equal(result.timedOut, true);
      assert.equal(result.resolvedModel, "hang-model");
      assert.ok(elapsed >= 400, `elapsed ${elapsed}ms should reflect timeout`);
      assert.ok(elapsed < 8000, `elapsed ${elapsed}ms should resolve promptly`);
      assert.match(result.reason, /超时|timeout/i);
      assert.ok(result.commandPreview.includes("hang-model"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T11 probeAdapterHeadless auto-trusts probeDir during probe and cleans it up afterwards",
  { timeout: 15000 },
  async () => {
    const tm = require("../tools/lib/trust-manager.js");
    const dir = makeTempDir("tui-probe-trust-");
    const homeDir = makeTempDir("tui-probe-trust-home-");
    const markerFile = path.join(dir, "marker.json");
    const settingsPath = path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json");
    const script = writeMockScript(
      dir,
      "trust.js",
      `
const fs = require("node:fs");
let data = null;
try { data = JSON.parse(fs.readFileSync(${JSON.stringify(settingsPath)}, "utf8")); } catch {}
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ cwd: process.cwd(), settings: data }), "utf8");
console.log("OK");
process.exit(0);
`
    );
    try {
      const adapter = makeMockAdapter(script, { models: {} });
      const result = await probeAdapterHeadless("codearts", adapter, "trust-model", {
        timeoutMs: 5000,
        homeDir,
      });
      assert.equal(result.status, "PASS");
      const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
      assert.ok(marker.cwd.includes("agent-router-probe-"));
      assert.ok(marker.settings && marker.settings.security);
      const folders = marker.settings.security.trustedFolders;
      assert.ok(Array.isArray(folders));
      assert.ok(folders.includes(tm.normalizeTrustPath(marker.cwd, "native")));
      assert.equal(fs.existsSync(marker.cwd), false, "probeDir should be removed after probe");
      const after = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.deepEqual(after.security.trustedFolders, []);
      assert.equal(JSON.stringify(after).includes("agent-router-probe-"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }
);

test(
  "T22 probeAdapterHeadless qodercn returns WARN on 403 pricingUrl/error_code 112 and PASS on success",
  { timeout: 20000 },
  async () => {
    const tm = require("../tools/lib/trust-manager.js");
    const dir = makeTempDir("tui-probe-qodercn-");
    const homeDir = makeTempDir("tui-probe-qodercn-home-");
    const markerFile = path.join(dir, "marker.json");
    const qoderCnSettings = path.join(homeDir, ".qoder-cn", "settings.json");
    const qoderSettings = path.join(homeDir, ".qoder", "settings.json");
    fs.mkdirSync(path.dirname(qoderSettings), { recursive: true });
    const qoderBefore = JSON.stringify({ permissions: { trustDirectories: ["/only-intl"] } });
    fs.writeFileSync(qoderSettings, qoderBefore, "utf8");

    const warnScript = writeMockScript(
      dir,
      "qodercn-403.js",
      `
console.log(JSON.stringify({type:"result",subtype:"error_during_execution",is_error:true,errors:["inference.remoteChat.stream failed (403): {\\"pricingUrl\\":\\"https://qoder.com.cn/pricing?client=qoder\\"}"],error_code:"112",error_message:"{\\"pricingUrl\\":\\"https://qoder.com.cn/pricing?client=qoder\\"}"}));
process.exit(1);
`
    );
    const passScript = writeMockScript(
      dir,
      "qodercn-pass.js",
      `
const fs = require("node:fs");
let data = null;
try { data = JSON.parse(fs.readFileSync(${JSON.stringify(qoderCnSettings)}, "utf8")); } catch {}
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ cwd: process.cwd(), settings: data }), "utf8");
console.log('{"type":"result","subtype":"success","is_error":false}');
process.exit(0);
`
    );
    try {
      const warnAdapter = makeMockAdapter(warnScript, {
        quotaErrorRegex: ADAPTER_PRESETS.qodercn.quotaErrorRegex,
        models: ADAPTER_PRESETS.qodercn.models,
      });
      const warnRes = await probeAdapterHeadless("qodercn", warnAdapter, "deepseek-flash-1214", {
        timeoutMs: 5000,
        homeDir,
      });
      assert.equal(warnRes.status, "WARN");
      assert.equal(warnRes.stage, "probe");
      assert.equal(warnRes.exitCode, 1);

      // Probe again with exit 0 to exercise the pseudo-success guard on the same payload.
      const pseudoScript = writeMockScript(
        dir,
        "qodercn-403-exit0.js",
        `
console.log(JSON.stringify({type:"result",subtype:"error_during_execution",is_error:true,errors:["inference.remoteChat.stream failed (403): {\\"pricingUrl\\":\\"https://qoder.com.cn/pricing?client=qoder\\"}"],error_code:"112",error_message:"{\\"pricingUrl\\":\\"https://qoder.com.cn/pricing?client=qoder\\"}"}));
process.exit(0);
`
      );
      const pseudoRes = await probeAdapterHeadless(
        "qodercn",
        makeMockAdapter(pseudoScript, {
          quotaErrorRegex: ADAPTER_PRESETS.qodercn.quotaErrorRegex,
        }),
        "deepseek-flash-1214",
        { timeoutMs: 5000, homeDir }
      );
      assert.equal(pseudoRes.status, "WARN");
      assert.equal(pseudoRes.exitCode, 0);

      const passAdapter = makeMockAdapter(passScript, {
        quotaErrorRegex: ADAPTER_PRESETS.qodercn.quotaErrorRegex,
        models: ADAPTER_PRESETS.qodercn.models,
      });
      const passRes = await probeAdapterHeadless("qodercn", passAdapter, "deepseek-flash-1214", {
        timeoutMs: 5000,
        homeDir,
      });
      assert.equal(passRes.status, "PASS");
      assert.equal(passRes.stage, "probe");
      assert.equal(passRes.resolvedModel, "DeepSeek-Flash");

      const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
      assert.ok(marker.cwd.includes("agent-router-probe-"));
      const folders = marker.settings && marker.settings.permissions && marker.settings.permissions.trustDirectories;
      assert.ok(Array.isArray(folders));
      assert.ok(folders.includes(tm.normalizeTrustPath(marker.cwd, "native")));
      assert.equal(fs.existsSync(marker.cwd), false, "probeDir should be removed after probe");

      const cnAfter = JSON.parse(fs.readFileSync(qoderCnSettings, "utf8"));
      assert.deepEqual(cnAfter.permissions.trustDirectories, []);
      assert.equal(JSON.stringify(cnAfter).includes("agent-router-probe-"), false);
      assert.equal(fs.readFileSync(qoderSettings, "utf8"), qoderBefore);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }
);

test(
  "probeAdapterHeadless returns FAIL on unknown option errors",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-unknown-");
    const script = writeMockScript(
      dir,
      "unknown.js",
      `
console.error("error: unknown option '--bad'");
process.exit(2);
`
    );
    try {
      const adapter = makeMockAdapter(script);
      const result = await probeAdapterHeadless("mock-unknown", adapter, "some-model", {
        timeoutMs: 5000,
      });
      assert.equal(result.status, "FAIL");
      assert.equal(result.stage, "probe");
      assert.equal(result.exitCode, 2);
      assert.equal(result.timedOut, false);
      assert.ok(result.stderrSnippet.includes("unknown option"));
      assert.match(result.reason, /参数|选项/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T12 probeAdapterHeadless passes successful NDJSON output even when text contains quota",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-ndjson-pass-");
    const script = writeMockScript(
      dir,
      "ndjson-pass.js",
      `
console.log(JSON.stringify({ type: "text", part: { text: "quota usage info OK" } }));
console.log(JSON.stringify({ type: "step_finish", part: { reason: "stop" } }));
process.exit(0);
`
    );
    try {
      const adapter = makeMockAdapter(script);
      const result = await probeAdapterHeadless("mock-ndjson", adapter, "ndjson-model", {
        timeoutMs: 5000,
      });
      assert.equal(result.status, "PASS");
      assert.equal(result.exitCode, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T12 probeAdapterHeadless returns WARN for NDJSON error event with Model not found and exit 0",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-ndjson-err-");
    const script = writeMockScript(
      dir,
      "ndjson-err.js",
      `
console.log(JSON.stringify({ type: "error", error: { message: "ProviderModelNotFoundError: Model not found" } }));
process.exit(0);
`
    );
    try {
      const adapter = makeMockAdapter(script, {
        quotaErrorRegex:
          "(认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK|ProviderModelNotFoundError|Model not found|\"type\":\"error\")",
      });
      const result = await probeAdapterHeadless("mock-ndjson-err", adapter, "ndjson-model", {
        timeoutMs: 5000,
      });
      assert.equal(result.status, "WARN");
      assert.equal(result.exitCode, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T13 probeAdapterHeadless clamps supportedEfforts and passes Doubao JSON result",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-doubao-pass-");
    const script = writeMockScript(
      dir,
      "doubao-pass.js",
      `
const args = process.argv.slice(2);
const eIdx = args.indexOf("--effort");
const effort = eIdx >= 0 ? args[eIdx + 1] : "";
if (effort !== "low") {
  console.log(JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    errors: ["此模型不支持所选的推理强度。 可用强度：low, high, max。"],
    error: { code: "invalid_arguments" }
  }));
  process.exit(2);
}
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: { type: "text", content: "OK" }
}));
process.exit(0);
`
    );
    try {
      const adapter = makeMockAdapter(script, {
        effortFlag: "--effort",
        quotaErrorRegex: ADAPTER_PRESETS.doubao.quotaErrorRegex,
        models: {
          "glm-5.3-flash": {
            id: "person-glm-5-3-flash-261111",
            supportedEfforts: ["low", "high", "max"],
          },
        },
      });
      const result = await probeAdapterHeadless("doubao", adapter, "glm-5.3-flash", {
        timeoutMs: 5000,
        modelCatalog: {
          "glm-5.3-flash": { tier: "low", reasoningEffort: "medium", contextWindow: "200k" },
        },
      });
      assert.equal(result.status, "PASS");
      assert.equal(result.exitCode, 0);
      assert.equal(result.resolvedModel, "person-glm-5-3-flash-261111");
      assert.ok(result.commandPreview.includes("--effort low"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T13 probeAdapterHeadless returns WARN for Doubao auth_unavailable and is_error pseudo-success",
  { timeout: 15000 },
  async () => {
    const dir = makeTempDir("tui-probe-doubao-warn-");
    const authScript = writeMockScript(
      dir,
      "doubao-auth.js",
      `
console.error("auth_unavailable: 无法连接身份验证服务，请运行 \`doubao login\` 后重试。");
process.exit(3);
`
    );
    const errJsonScript = writeMockScript(
      dir,
      "doubao-errjson.js",
      `
console.log(JSON.stringify({
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  errors: ["不支持此模型"]
}));
process.exit(0);
`
    );
    try {
      const authRes = await probeAdapterHeadless(
        "doubao",
        makeMockAdapter(authScript, { quotaErrorRegex: ADAPTER_PRESETS.doubao.quotaErrorRegex }),
        "person-deepseek-v4-1-flash-261017",
        { timeoutMs: 5000 }
      );
      assert.equal(authRes.status, "WARN");
      assert.equal(authRes.exitCode, 3);

      const errJsonRes = await probeAdapterHeadless(
        "doubao",
        makeMockAdapter(errJsonScript, { quotaErrorRegex: ADAPTER_PRESETS.doubao.quotaErrorRegex }),
        "bad-model",
        { timeoutMs: 5000 }
      );
      assert.equal(errJsonRes.status, "WARN");
      assert.equal(errJsonRes.exitCode, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test("probeAdapterHeadless returns FAIL at presence stage for a missing binary", async () => {
  const missingBin = `definitely-missing-cli-${process.pid}-${Date.now()}`;
  const adapter = {
    bin: missingBin,
    baseArgs: ["{prompt}"],
    effortFlag: "",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    quotaErrorRegex: "",
    models: {},
  };
  const result = await probeAdapterHeadless("missing-cli", adapter, "some-model", {
    timeoutMs: 1000,
  });
  assert.equal(result.status, "FAIL");
  assert.equal(result.stage, "presence");
  assert.equal(result.resolvedPath, null);
  assert.equal(result.version, "");
  assert.equal(result.commandPreview, "");
  assert.equal(result.resolvedModel, "");
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.durationMs, 0);
  assert.equal(result.stdoutSnippet, "");
  assert.equal(result.stderrSnippet, "");
  assert.ok(result.reason.includes(missingBin));
});

// ---------------------------------------------------------------------------
// screen & tui
// ---------------------------------------------------------------------------

const { spawnSync } = require("node:child_process");

const {
  stripAnsi,
  displayWidth,
  truncateWidth,
  padRightWidth,
  buildLanePreview,
  getHelpRowCount,
  renderScreen,
} = require("../tools/lib/screen.js");

const {
  parseTuiArgs,
  createInitialState,
  refreshState,
  handleKeypress,
  HELP_TEXT,
  parseBaseArgsInput,
} = require("../tools/tui.js");

test("displayWidth/truncateWidth/padRightWidth align CJK, fullwidth and ANSI strings", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("中文"), 4);
  assert.equal(displayWidth("中a文"), 5);
  assert.equal(displayWidth("ＡＢ，。"), 8);
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(displayWidth("\x1b[31m中文\x1b[0m"), 4);
  assert.equal(stripAnsi("\x1b[31m中文\x1b[0m"), "中文");

  const truncated = truncateWidth("中文ABC", 5);
  assert.equal(truncated, "中文A");
  assert.ok(displayWidth(truncated) <= 5);
  // Never split a double-width character when only one column remains.
  const tight = truncateWidth("中文", 3);
  assert.equal(tight, "中");
  assert.ok(displayWidth(tight) <= 3);
  assert.equal(truncateWidth("abc", 0), "");

  assert.equal(padRightWidth("中文", 6), "中文  ");
  assert.equal(displayWidth(padRightWidth("中文", 6)), 6);
  assert.equal(displayWidth(padRightWidth("abcdef", 4)), 4);
  assert.equal(displayWidth(padRightWidth("中文", 3)), 3);

  const ansiTruncated = truncateWidth("\x1b[32m中文字符\x1b[0m", 5);
  assert.ok(displayWidth(ansiTruncated) <= 5);
  assert.equal(displayWidth(stripAnsi(ansiTruncated)), 4);
});

test("buildLanePreview expands lanes, applies tuning and reports filter reasons", () => {
  const cfg = JSON.parse(JSON.stringify(defaultCfg));
  cfg.disabledClis = ["qoder"];
  cfg.disabledModels = ["minimax-m4"];
  const cooldowns = { "codebuddy:*": Date.now() + 120000 };
  const preview = buildLanePreview("main", cfg, cooldowns);
  assert.ok(Array.isArray(preview.activeChain));
  assert.ok(Array.isArray(preview.filteredItems));
  for (const item of preview.activeChain) {
    assert.ok(item.label.includes(":"));
    assert.ok(typeof item.effort === "string");
    assert.ok(typeof item.context === "string");
  }
  const reasons = preview.filteredItems.map((x) => x.reason).join("\n");
  assert.ok(reasons.includes("DISABLED: cli") || reasons.includes("COOLDOWN"));
});

test("renderScreen fits 76x16, 80x24 and 120x30 across all six views", () => {
  const workDir = makeTempDir("tui-screen-work-");
  const homeDir = makeTempDir("tui-screen-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = createInitialState({ workDir, homeDir, cooldownFile });
    state.cooldowns = {
      "codebuddy:*": Date.now() + 120000,
      "qoder:MiniMax-M4": Date.now() + 45000,
    };
    const sizes = [
      [76, 16],
      [80, 24],
      [120, 30],
    ];
    const views = [];

    state.activeTab = "platforms";
    state.subView = null;
    views.push({ name: "tab1-platforms", make: () => state });

    state.subView = "mapping";
    state.selAdapter = 0;
    state.selMapping = 1;
    views.push({ name: "tab1-mapping", make: () => state });
    state.subView = null;

    state.activeTab = "models";
    state.laneMode = "lanes";
    state.selLane = 1;
    state.selCandidate = 0;
    state.laneFocus = "right";
    views.push({ name: "tab2-lanes", make: () => state });

    state.activeTab = "profiles";
    state.profileFocus = "profiles";
    views.push({ name: "tab3-profiles", make: () => state });

    state.modal = {
      type: "form",
      title: "编辑平台: codebuddy 中文表单",
      fields: [
        { key: "name", label: "名称(平台键)", value: "codebuddy", type: "text" },
        { key: "bin", label: "可执行命令", value: "codebuddy", type: "text" },
        { key: "positionalPrompt", label: "positionalPrompt", value: true, type: "enum", options: [true, false] },
        { key: "probeModel", label: "探活模型", value: "deepseek-中文", type: "text" },
      ],
      focusIndex: 3,
      editing: true,
    };
    views.push({ name: "modal-form", make: () => state });

    for (const status of ["PASS", "WARN", "FAIL"]) {
      state.modal = {
        type: "probe",
        phase: "result",
        adapterName: "mock-cli",
        probeModel: "中文模型",
        result: {
          status,
          stage: "probe",
          reason: `探活结果 ${status}: 中英文混合说明`,
          durationMs: 1234,
          resolvedModel: "mapped-real-model",
          commandPreview: "node mock.js --model mapped-real-model \"Reply with OK only\"",
          stdoutSnippet: status === "PASS" ? "OK mapped-real-model" : "",
          stderrSnippet: status === "PASS" ? "" : "429 rate limit exceeded 中文错误",
        },
      };
      views.push({ name: `modal-probe-${status}`, make: () => state });
    }

    for (const [cols, rows] of sizes) {
      for (const view of views) {
        const output = renderScreen(view.make(), cols, rows);
        const lines = output.split("\n");
        assert.ok(
          lines.length <= rows,
          `${view.name} @ ${cols}x${rows}: lines ${lines.length} > rows ${rows}`
        );
        for (const line of lines) {
          const width = displayWidth(stripAnsi(line));
          assert.ok(
            width <= cols,
            `${view.name} @ ${cols}x${rows}: width ${width} > cols ${cols}: ${line}`
          );
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("renderScreen shows alerts for corrupt JSON and project shadowing", () => {
  const workDir = makeTempDir("tui-screen-alert-");
  const homeDir = makeTempDir("tui-screen-alert-home-");
  try {
    const state = createInitialState({ workDir, homeDir });
    state.shadowWarning = "检测到项目级配置覆盖 lanes.main";
    const output = renderScreen(state, 80, 24);
    assert.ok(output.includes("!SHADOW") || output.includes("覆盖"));
    state.shadowWarning = null;
    state.rawError = "Unexpected token";
    const rawOut = renderScreen(state, 80, 24);
    assert.ok(rawOut.includes("!RAW-JSON") || rawOut.includes("RAW JSON ERROR"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("parseTuiArgs parses --local, --dir and --help", () => {
  assert.deepEqual(parseTuiArgs([]), { local: false, dir: null, help: false, error: null });
  const parsed = parseTuiArgs(["--local", "--dir", "D:/work", "--help"]);
  assert.equal(parsed.local, true);
  assert.equal(parsed.dir, "D:/work");
  assert.equal(parsed.help, true);
  assert.equal(parsed.error, null);
  assert.ok(HELP_TEXT.includes("--local"));
});

test("non-TTY pipes exit immediately with Chinese guidance and --help exits 0", () => {
  const tuiPath = path.resolve(__dirname, "..", "tools", "tui.js");
  const started = Date.now();
  const nonTty = spawnSync(process.execPath, [tuiPath], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["pipe", "pipe", "pipe"],
    input: "",
    timeout: 3000,
    encoding: "utf8",
  });
  assert.equal(nonTty.status, 1);
  assert.ok(Date.now() - started < 3000);
  assert.ok(nonTty.stderr.includes("非交互终端"));
  assert.ok(nonTty.stderr.includes("npm run tui"));

  const help = spawnSync(process.execPath, [tuiPath, "--help"], {
    cwd: path.resolve(__dirname, ".."),
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 3000,
    encoding: "utf8",
  });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes("Usage"));
  assert.ok(help.stdout.includes("--local"));
});

test("Tab1 add platform opens vertical preset list with up/down selection, no left/right switch, 7-row default and window-adaptive height", () => {
  const workDir = makeTempDir("tui-preset-select-work-");
  const homeDir = makeTempDir("tui-preset-select-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = createInitialState({ workDir, homeDir, cooldownFile });
    state.activeTab = "platforms";

    handleKeypress(state, "a", { name: "a" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "select");
    assert.equal(state.modal.purpose, "adapter-preset");
    assert.equal(state.modal.defaultRows, 7);
    assert.equal(state.modal.focusIndex, 0);
    const presetKeys = Object.keys(ADAPTER_PRESETS);
    assert.deepEqual(
      state.modal.items.map((it) => it.key),
      presetKeys
    );

    // Left / right arrows must NOT change selection.
    handleKeypress(state, "", { name: "right" });
    assert.equal(state.modal.focusIndex, 0);
    handleKeypress(state, "", { name: "left" });
    assert.equal(state.modal.focusIndex, 0);

    // Up at top clamps to 0; Down moves vertically.
    handleKeypress(state, "", { name: "up" });
    assert.equal(state.modal.focusIndex, 0);
    handleKeypress(state, "", { name: "down" });
    assert.equal(state.modal.focusIndex, 1);
    handleKeypress(state, "", { name: "down" });
    assert.equal(state.modal.focusIndex, 2);
    // Left / right still do nothing mid-list.
    handleKeypress(state, "", { name: "left" });
    assert.equal(state.modal.focusIndex, 2);
    handleKeypress(state, "", { name: "right" });
    assert.equal(state.modal.focusIndex, 2);
    handleKeypress(state, "", { name: "up" });
    assert.equal(state.modal.focusIndex, 1);

    // Count visible list rows inside modal box across window heights.
    const countModalDataRows = (cols, rows) => {
      const out = stripAnsi(renderScreen(state, cols, rows, { theme: "mono", glyphs: "ascii" }));
      const lines = out.split("\n");
      const topIdx = lines.findIndex((l) => l.includes("+- ") && l.includes(state.modal.title));
      assert.ok(topIdx >= 0, `modal top border missing @ ${cols}x${rows}`);
      let botIdx = -1;
      const footerMarker = `${state.modal.focusIndex + 1}/${presetKeys.length} +`;
      for (let i = topIdx + 1; i < lines.length; i++) {
        if (lines[i].includes("+-") && lines[i].includes(footerMarker)) {
          botIdx = i;
          break;
        }
      }
      assert.ok(botIdx > topIdx, `modal bottom border missing @ ${cols}x${rows}`);
      // Inside box: 1 header row + N data rows
      return {
        out,
        boxH: botIdx - topIdx + 1,
        dataRows: botIdx - topIdx - 2,
      };
    };

    // Standard 80x24 shows default 7 data rows with arrow select hint.
    const std = countModalDataRows(80, 24);
    assert.equal(std.dataRows, 7);
    assert.ok(std.out.includes("↑/↓"));
    assert.equal(std.out.includes("Up/Down"), false);
    assert.equal(std.out.includes("<- ->"), false);

    // Small 40x10 shrinks adaptively below 7 rows without overflow.
    const small = countModalDataRows(40, 10);
    assert.equal(small.dataRows, 3);

    // Tall 120x30 expands adaptively beyond 7 rows (capped by modal height).
    const tall = countModalDataRows(120, 30);
    assert.ok(tall.dataRows > std.dataRows);
    assert.equal(tall.dataRows, Math.min(presetKeys.length, 9));

    // Enter confirms selected preset (index 1 -> codebuddy) and opens adapter-add form.
    handleKeypress(state, "\r", { name: "return" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "form");
    assert.equal(state.modal.purpose, "adapter-add");
    assert.equal(
      state.modal.fields.find((f) => f.key === "name").value,
      presetKeys[1]
    );

    // Esc cancels from preset select modal cleanly.
    handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);
    handleKeypress(state, "a", { name: "a" });
    assert.equal(state.modal.type, "select");
    handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("TUI frame rendering uses process.stdout.write instead of raw fd fs.writeSync for Windows Unicode safety", () => {
  const tuiSource = fs.readFileSync(
    path.resolve(__dirname, "..", "tools", "tui.js"),
    "utf8"
  );
  assert.ok(tuiSource.includes("process.stdout.write(`\\x1b[H${framed}\\x1b[J`)"));
  assert.equal(tuiSource.includes("fs.writeSync(1, `\\x1b[H${framed}\\x1b[J`)"), false);
});

test("getOrderedAdapterNames and setCliPriority normalize, fallback and reset priority", () => {
  const cfg = {
    cliPriority: ["qoder", "missing", "codebuddy"],
    adapters: { codebuddy: {}, qoder: {}, codearts: {} },
  };
  assert.deepEqual(getOrderedAdapterNames(cfg), ["qoder", "codebuddy", "codearts"]);
  assert.deepEqual(
    getOrderedAdapterNames({
      defaultCliPriority: ["codearts", "ghost"],
      adapters: { codebuddy: {}, qoder: {}, codearts: {} },
    }),
    ["codearts", "codebuddy", "qoder"]
  );
  assert.deepEqual(
    getOrderedAdapterNames({ adapters: { codebuddy: {}, qoder: {}, codearts: {} } }),
    ["codebuddy", "qoder", "codearts"]
  );

  const raw = { keep: 1 };
  setCliPriority(raw, [" qoder ", "", "qoder", "codearts"], {});
  assert.deepEqual(raw.cliPriority, ["qoder", "codearts"]);
  setCliPriority(raw, null, { cliPriority: [] });
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "cliPriority"), false);
  assert.deepEqual(raw, { keep: 1 });

  const rawNested = { adapters: {} };
  setCliPriority(rawNested, [], { cliPriority: [] });
  assert.deepEqual(rawNested, {});

  const rawDefault = {};
  setCliPriority(rawDefault, [], { cliPriority: ["preset-order"] });
  assert.deepEqual(rawDefault.cliPriority, []);
});

test("getItemSource resolves top-level cliPriority source without a key", () => {
  assert.equal(getItemSource({ projectRaw: { cliPriority: ["a"] } }, "cliPriority", undefined), "project");
  assert.equal(getItemSource({ globalRaw: { cliPriority: ["a"] } }, "cliPriority", undefined), "user");
  assert.equal(getItemSource({ presetCfg: { cliPriority: ["a"] } }, "cliPriority", undefined), "preset");
  assert.equal(getItemSource({ frameworkCfg: { cliPriority: [] } }, "cliPriority", undefined), "framework");
  assert.equal(getItemSource({}, "cliPriority", undefined), "unknown");
});

test("TUI Tab1 priority shortcuts p/j/k/R persist cliPriority, track selAdapter and sync Tab2 preview", () => {
  const workDir = makeTempDir("tui-priority-work-");
  const homeDir = makeTempDir("tui-priority-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: presetDefaultPath }),
      "utf8"
    );
    const state = createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    state.activeTab = "platforms";
    state.subView = null;
    assert.deepEqual(getOrderedAdapterNames(state.mergedCfg), [
      "codebuddy",
      "qoder",
      "qodercn",
      "codearts",
      "doubao",
      "codex",
    ]);

    state.selAdapter = 1;
    handleKeypress(state, "p", { name: "p" });
    let raw = JSON.parse(fs.readFileSync(path.join(homeDir, ".agent-router.json"), "utf8"));
    assert.deepEqual(raw.cliPriority, ["qoder", "codebuddy", "qodercn", "codearts", "doubao", "codex"]);
    assert.equal(state.selAdapter, 0);
    assert.deepEqual(getOrderedAdapterNames(state.mergedCfg), [
      "qoder",
      "codebuddy",
      "qodercn",
      "codearts",
      "doubao",
      "codex",
    ]);
    let preview = buildLanePreview("main", state.mergedCfg, {});
    assert.equal(preview.activeChain[0].cli, "qoder");

    // j moves selected platform up; k moves it down.
    handleKeypress(state, "j", { name: "j" });
    raw = JSON.parse(fs.readFileSync(path.join(homeDir, ".agent-router.json"), "utf8"));
    assert.deepEqual(raw.cliPriority, ["qoder", "codebuddy", "qodercn", "codearts", "doubao", "codex"]);
    assert.equal(state.selAdapter, 0);

    handleKeypress(state, "k", { name: "k" });
    raw = JSON.parse(fs.readFileSync(path.join(homeDir, ".agent-router.json"), "utf8"));
    assert.deepEqual(raw.cliPriority, ["codebuddy", "qoder", "qodercn", "codearts", "doubao", "codex"]);
    assert.equal(state.selAdapter, 1);
    assert.equal(getOrderedAdapterNames(state.mergedCfg)[1], "qoder");
    preview = buildLanePreview("main", state.mergedCfg, {});
    assert.equal(preview.activeChain[0].cli, "codebuddy");

    handleKeypress(state, "J", { name: "J" });
    raw = JSON.parse(fs.readFileSync(path.join(homeDir, ".agent-router.json"), "utf8"));
    assert.deepEqual(raw.cliPriority, ["qoder", "codebuddy", "qodercn", "codearts", "doubao", "codex"]);
    assert.equal(state.selAdapter, 0);
    assert.equal(getOrderedAdapterNames(state.mergedCfg)[0], "qoder");

    handleKeypress(state, "K", { name: "K" });
    raw = JSON.parse(fs.readFileSync(path.join(homeDir, ".agent-router.json"), "utf8"));
    assert.deepEqual(raw.cliPriority, ["codebuddy", "qoder", "qodercn", "codearts", "doubao", "codex"]);
    assert.equal(state.selAdapter, 1);

    handleKeypress(state, "R", { name: "R" });
    raw = JSON.parse(fs.readFileSync(path.join(homeDir, ".agent-router.json"), "utf8"));
    assert.equal(Object.prototype.hasOwnProperty.call(raw, "cliPriority"), false);
    assert.deepEqual(getOrderedAdapterNames(state.mergedCfg), [
      "codebuddy",
      "qoder",
      "qodercn",
      "codearts",
      "doubao",
      "codex",
    ]);
    preview = buildLanePreview("main", state.mergedCfg, {});
    assert.equal(preview.activeChain[0].cli, "codebuddy");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("renderScreen renders Tab1 priority column and title in zh/en within 76x16, 80x24 and 120x30", () => {
  const workDir = makeTempDir("tui-priority-render-work-");
  const homeDir = makeTempDir("tui-priority-render-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        extends: presetDefaultPath,
        cliPriority: ["qoder", "codebuddy"],
      }),
      "utf8"
    );
    const state = createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    state.activeTab = "platforms";
    state.subView = null;
    for (const lang of ["zh", "en"]) {
      for (const [cols, rows] of [
        [76, 16],
        [80, 24],
        [120, 30],
      ]) {
        const out = renderScreen(state, cols, rows, { lang, theme: "mono", glyphs: "ascii" });
        const lines = out.split("\n");
        assert.ok(lines.length <= rows, `${lang} @ ${cols}x${rows}: lines ${lines.length} > ${rows}`);
        for (const line of lines) {
          assert.ok(
            displayWidth(stripAnsi(line)) <= cols,
            `${lang} @ ${cols}x${rows}: width overflow: ${line}`
          );
        }
        const plain = stripAnsi(out);
        assert.ok(plain.includes("#1"), `${lang} @ ${cols}x${rows}: missing #1`);
        assert.ok(plain.includes("#2"), `${lang} @ ${cols}x${rows}: missing #2`);
        assert.ok(
          plain.includes(
            lang === "zh"
              ? "优先: qoder > codebuddy"
              : "Priority: qoder > codebuddy"
          ),
          `${lang} @ ${cols}x${rows}: priority title missing`
        );
        assert.ok(plain.includes("[user]"), `${lang} @ ${cols}x${rows}: source tag missing`);
        if (lang === "en") {
          assert.equal(plain.match(/[\u4e00-\u9fff]/), null, `${cols}x${rows}: CJK leak`);
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T7: arrow hints and j/k navigation
// ---------------------------------------------------------------------------

const FORBIDDEN_ASCII_RE = /[╭╮╰╯─│●○▸☑☐⊘█░…→★]/;

function makeArrowTestState() {
  const workDir = makeTempDir("tui-t7-work-");
  const homeDir = makeTempDir("tui-t7-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  fs.writeFileSync(
    path.join(homeDir, ".agent-router.json"),
    JSON.stringify({
      extends: presetDefaultPath,
      adapters: {
        codebuddy: {
          models: { "j-m1": "real-j1", "j-m2": "real-j2", "j-m3": "real-j3" },
        },
      },
      models: {
        "j-model-a": { tier: "low", reasoningEffort: "high", contextWindow: "200k" },
        "j-model-b": { tier: "mid", reasoningEffort: "medium", contextWindow: "400k" },
      },
      lanes: {
        "j-lane-a": { candidates: ["j-model-a", "j-model-b"] },
        "j-lane-b": { candidates: ["j-model-b"] },
      },
      profiles: {
        "j-profile-a": { allowedTiers: ["low"], downgradeEffort: false, capContext: "" },
        "j-profile-b": { allowedTiers: ["mid"], downgradeEffort: false, capContext: "" },
      },
    }),
    "utf8"
  );
  const state = createInitialState({ workDir, homeDir, cooldownFile, env: {} });
  return {
    state,
    workDir,
    homeDir,
    cleanup: () => {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
    },
  };
}

test("T7 footer and modal hints render arrows and ascii never emits forbidden glyphs", () => {
  const { state, cleanup } = makeArrowTestState();
  try {
    state.activeTab = "platforms";
    state.subView = null;
    state.modal = null;
    const tab1 = stripAnsi(renderScreen(state, 120, 30, { theme: "mono", glyphs: "ascii" }));
    assert.ok(tab1.includes("↑/↓"));
    assert.equal(tab1.includes("Up/Down"), false);
    assert.equal(FORBIDDEN_ASCII_RE.test(tab1), false);

    state.activeTab = "trust";
    state.selTrust = 0;
    const trustOut = stripAnsi(renderScreen(state, 160, 45, { theme: "mono", glyphs: "ascii" }));
    assert.ok(trustOut.includes("↑/↓"));
    assert.equal(trustOut.includes("Up/Down"), false);

    // left/right hints adapt to glyph mode
    state.activeTab = "models";
    state.laneMode = "lanes";
    const modelsUni = stripAnsi(renderScreen(state, 160, 45, { theme: "mono", glyphs: "unicode" }));
    assert.ok(modelsUni.includes("←/→"));
    state.activeTab = "profiles";
    const profilesUni = stripAnsi(renderScreen(state, 160, 45, { theme: "mono", glyphs: "unicode" }));
    assert.ok(profilesUni.includes("←/→"));

    state.modal = {
      type: "form",
      title: "表单",
      fields: [{ key: "a", label: "A", value: "", type: "text" }],
      focusIndex: 0,
      editing: false,
    };
    const formUni = stripAnsi(renderScreen(state, 160, 45, { theme: "mono", glyphs: "unicode" }));
    assert.ok(formUni.includes("← →"));

    state.modal = { type: "help", title: "快捷键帮助" };
    const helpUni = stripAnsi(renderScreen(state, 120, 30, { theme: "mono", glyphs: "unicode" }));
    assert.ok(helpUni.includes("←/→"));

    state.modal = {
      type: "select",
      purpose: "adapter-preset",
      title: "选择预设",
      items: [
        { key: "a", label: "A" },
        { key: "b", label: "B" },
      ],
      focusIndex: 0,
    };
    const selectOut = stripAnsi(renderScreen(state, 120, 30, { theme: "mono", glyphs: "ascii" }));
    assert.ok(selectOut.includes("↑/↓"));
    assert.equal(selectOut.includes("Up/Down"), false);

    const modals = [
      null,
      { type: "help", title: "帮助" },
      {
        type: "select",
        purpose: "adapter-preset",
        title: "选择",
        items: [{ key: "a", label: "A" }],
        focusIndex: 0,
      },
      {
        type: "language",
        title: "语言",
        options: [
          { id: "zh", label: "中文", sublabel: "zh" },
          { id: "en", label: "English", sublabel: "en" },
        ],
        focusIndex: 0,
        currentLang: "zh",
      },
      {
        type: "form",
        title: "表单",
        fields: [{ key: "a", label: "A", value: "", type: "text" }],
        focusIndex: 0,
        editing: false,
      },
    ];
    for (const modal of modals) {
      for (const tab of ["platforms", "models", "profiles", "trust"]) {
        state.modal = modal;
        state.activeTab = tab;
        state.subView = tab === "platforms" ? "mapping" : null;
        const out = stripAnsi(renderScreen(state, 120, 30, { theme: "mono", glyphs: "ascii" }));
        assert.equal(
          FORBIDDEN_ASCII_RE.test(out),
          false,
          `ascii leaked forbidden glyph on tab=${tab} modal=${modal && modal.type}`
        );
        assert.equal(out.includes("Up/Down"), false);
      }
    }
  } finally {
    cleanup();
  }
});

test("T7 lowercase j/k navigates non-reorder views and editing form still types j/k", () => {
  const { state, cleanup } = makeArrowTestState();
  try {
    // Tab1 mapping subview
    state.activeTab = "platforms";
    state.subView = "mapping";
    state.selMapping = 0;
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selMapping, 1);
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selMapping, 2);
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.selMapping, 1);

    // Tab2 catalog
    state.subView = null;
    state.activeTab = "models";
    state.laneMode = "catalog";
    state.selCatalog = 0;
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selCatalog, 1);
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.selCatalog, 0);

    // Tab3 profiles and cooldowns
    state.activeTab = "profiles";
    state.profileFocus = "profiles";
    state.selProfile = 0;
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selProfile, 1);
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.selProfile, 0);

    state.cooldowns = {
      "a:*": Date.now() + 60000,
      "b:*": Date.now() + 120000,
      "c:*": Date.now() + 180000,
    };
    state.profileFocus = "cooldowns";
    state.selCooldown = 1;
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selCooldown, 2);
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.selCooldown, 1);

    // Tab4 trust
    state.activeTab = "trust";
    state.trustEntries = [
      { id: "cli-a", supported: true },
      { id: "cli-b", supported: true },
      { id: "cli-c", supported: true },
    ];
    state.selTrust = 0;
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selTrust, 1);
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.selTrust, 2);
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.selTrust, 1);

    // Non-editing form j/k moves focus
    state.modal = {
      type: "form",
      title: "表单",
      fields: [
        { key: "a", label: "A", value: "x", type: "text" },
        { key: "b", label: "B", value: "y", type: "text" },
        { key: "c", label: "C", value: "z", type: "text" },
      ],
      focusIndex: 0,
      editing: false,
    };
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.modal.focusIndex, 1);
    handleKeypress(state, "j", { name: "j" });
    assert.equal(state.modal.focusIndex, 2);
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.modal.focusIndex, 1);

    // Editing form j/k types into current field instead of moving focus
    state.modal.focusIndex = 0;
    state.modal.editing = true;
    handleKeypress(state, "j", { name: "j" });
    handleKeypress(state, "k", { name: "k" });
    assert.equal(state.modal.focusIndex, 0);
    assert.equal(state.modal.fields[0].value, "xjk");
  } finally {
    cleanup();
  }
});

test("T7 both lowercase j/k and uppercase J/K reorder in Tab1/Tab2 (j=up, k=down) while arrows select", () => {
  const { state, homeDir, cleanup } = makeArrowTestState();
  try {
    const configPath = path.join(homeDir, ".agent-router.json");
    const readRaw = () => JSON.parse(fs.readFileSync(configPath, "utf8"));

    // Tab1: arrows move selection without reordering; j/J up, k/K down
    state.activeTab = "platforms";
    state.subView = null;
    state.selAdapter = 1;
    const namesBefore = getOrderedAdapterNames(state.mergedCfg);
    assert.ok(namesBefore.length >= 2);
    assert.equal(Object.prototype.hasOwnProperty.call(readRaw(), "cliPriority"), false);

    handleKeypress(state, "", { name: "up" });
    assert.equal(state.selAdapter, 0);
    assert.equal(Object.prototype.hasOwnProperty.call(readRaw(), "cliPriority"), false);

    handleKeypress(state, "", { name: "down" });
    assert.equal(state.selAdapter, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(readRaw(), "cliPriority"), false);

    handleKeypress(state, "j", { name: "j" });
    let raw = readRaw();
    assert.deepEqual(raw.cliPriority, [namesBefore[1], namesBefore[0], ...namesBefore.slice(2)]);
    assert.equal(state.selAdapter, 0);

    handleKeypress(state, "k", { name: "k" });
    raw = readRaw();
    assert.deepEqual(raw.cliPriority, namesBefore);
    assert.equal(state.selAdapter, 1);

    handleKeypress(state, "J", { name: "j", shift: true });
    raw = readRaw();
    assert.deepEqual(raw.cliPriority, [namesBefore[1], namesBefore[0], ...namesBefore.slice(2)]);
    assert.equal(state.selAdapter, 0);

    handleKeypress(state, "K", { name: "k", shift: true });
    raw = readRaw();
    assert.deepEqual(raw.cliPriority, namesBefore);
    assert.equal(state.selAdapter, 1);

    // Tab2 lanes candidates: arrows select; j/J up, k/K down
    state.activeTab = "models";
    state.laneMode = "lanes";
    const lanes = Object.keys(state.mergedCfg.lanes || {});
    const laneIdx = lanes.indexOf("j-lane-a");
    assert.ok(laneIdx >= 0);
    state.laneFocus = "right";
    state.selLane = laneIdx;
    state.selCandidate = 1;

    handleKeypress(state, "", { name: "up" });
    assert.equal(state.selCandidate, 0);
    raw = readRaw();
    assert.deepEqual(raw.lanes["j-lane-a"].candidates, ["j-model-a", "j-model-b"]);

    handleKeypress(state, "j", { name: "j" });
    raw = readRaw();
    assert.deepEqual(raw.lanes["j-lane-a"].candidates, ["j-model-a", "j-model-b"]);
    assert.equal(state.selCandidate, 0);

    state.selCandidate = 1;
    handleKeypress(state, "j", { name: "j" });
    raw = readRaw();
    assert.deepEqual(raw.lanes["j-lane-a"].candidates, ["j-model-b", "j-model-a"]);
    assert.equal(state.selCandidate, 0);

    handleKeypress(state, "k", { name: "k" });
    raw = readRaw();
    assert.deepEqual(raw.lanes["j-lane-a"].candidates, ["j-model-a", "j-model-b"]);
    assert.equal(state.selCandidate, 1);

    handleKeypress(state, "J", { name: "j", shift: true });
    raw = readRaw();
    assert.deepEqual(raw.lanes["j-lane-a"].candidates, ["j-model-b", "j-model-a"]);
    assert.equal(state.selCandidate, 0);

    handleKeypress(state, "K", { name: "k", shift: true });
    raw = readRaw();
    assert.deepEqual(raw.lanes["j-lane-a"].candidates, ["j-model-a", "j-model-b"]);
    assert.equal(state.selCandidate, 1);
  } finally {
    cleanup();
  }
});

test("T8 help modal scrolls with arrows/PageUp/PageDown/Home/End and closes only on Esc/q/?/Enter", () => {
  const { state, cleanup } = makeArrowTestState();
  try {
    const total = getHelpRowCount();
    assert.ok(total >= 30, `expected many help rows, got ${total}`);

    state.activeTab = "platforms";
    state.subView = null;
    state.modal = null;
    handleKeypress(state, "?", { name: "?" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "help");
    assert.equal(state.modal.focusIndex, 0);

    handleKeypress(state, "", { name: "down" });
    assert.ok(state.modal);
    assert.equal(state.modal.focusIndex, 1);
    handleKeypress(state, "", { name: "down" });
    assert.equal(state.modal.focusIndex, 2);
    handleKeypress(state, "", { name: "up" });
    assert.equal(state.modal.focusIndex, 1);

    handleKeypress(state, "", { name: "pagedown" });
    assert.ok(state.modal);
    assert.equal(state.modal.focusIndex, 7);
    handleKeypress(state, "", { name: "pageup" });
    assert.equal(state.modal.focusIndex, 1);

    handleKeypress(state, "", { name: "end" });
    assert.ok(state.modal);
    assert.equal(state.modal.focusIndex, total - 1);
    handleKeypress(state, "", { name: "down" });
    assert.equal(state.modal.focusIndex, total - 1);
    handleKeypress(state, "", { name: "up" });
    assert.equal(state.modal.focusIndex, total - 2);
    handleKeypress(state, "", { name: "home" });
    assert.equal(state.modal.focusIndex, 0);

    // Unrelated keys do not close the help modal.
    handleKeypress(state, "x", { name: "x" });
    assert.ok(state.modal);
    assert.equal(state.modal.focusIndex, 0);

    // In a short 80x20 terminal the Tab4 help section becomes visible after scrolling to the end.
    const plainTop = stripAnsi(renderScreen(state, 80, 20, { theme: "mono", glyphs: "ascii" }));
    assert.equal(plainTop.includes("Tab4"), false);
    handleKeypress(state, "", { name: "end" });
    assert.ok(state.modal);
    assert.equal(state.modal.focusIndex, total - 1);
    const plainBottom = stripAnsi(renderScreen(state, 80, 20, { theme: "mono", glyphs: "ascii" }));
    assert.ok(plainBottom.includes("Tab4"));
    assert.ok(plainBottom.includes(`${total}/${total}`));

    // Esc closes.
    handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);
    // q closes.
    handleKeypress(state, "?", { name: "?" });
    assert.ok(state.modal);
    handleKeypress(state, "q", { name: "q" });
    assert.equal(state.modal, null);
    // ? closes.
    handleKeypress(state, "?", { name: "?" });
    assert.ok(state.modal);
    handleKeypress(state, "?", { name: "?" });
    assert.equal(state.modal, null);
    // Enter closes.
    handleKeypress(state, "?", { name: "?" });
    assert.ok(state.modal);
    handleKeypress(state, "\r", { name: "return" });
    assert.equal(state.modal, null);
    handleKeypress(state, "?", { name: "?" });
    assert.ok(state.modal);
    handleKeypress(state, "\r", { name: "enter" });
    assert.equal(state.modal, null);
  } finally {
    cleanup();
  }
});

test("T7 Tab and Shift+Tab cycle through all four tabs and clear subView/status", () => {
  const { state, cleanup } = makeArrowTestState();
  try {
    state.activeTab = "platforms";
    state.subView = "mapping";
    state.statusMessage = "stale";
    state.modal = null;

    handleKeypress(state, "\t", { name: "tab" });
    assert.equal(state.activeTab, "models");
    assert.equal(state.subView, null);
    assert.equal(state.statusMessage, "");

    state.statusMessage = "stale2";
    handleKeypress(state, "\t", { name: "tab" });
    assert.equal(state.activeTab, "profiles");
    assert.equal(state.statusMessage, "");

    handleKeypress(state, "\t", { name: "tab" });
    assert.equal(state.activeTab, "trust");
    assert.ok(Array.isArray(state.trustEntries));

    handleKeypress(state, "\t", { name: "tab" });
    assert.equal(state.activeTab, "platforms");

    handleKeypress(state, "\t", { name: "tab", shift: true });
    assert.equal(state.activeTab, "trust");
    handleKeypress(state, "\x1b[Z", { name: "tab", shift: true });
    assert.equal(state.activeTab, "profiles");
    handleKeypress(state, "", { name: "backtab" });
    assert.equal(state.activeTab, "models");
  } finally {
    cleanup();
  }
});

test("renderScreen Tab2/Tab3 show bilingual short lane/profile descriptions and stay exact at 80x24 and 120x30", () => {
  const workDir = makeTempDir("tui-desc-work-");
  const homeDir = makeTempDir("tui-desc-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        extends: presetDefaultPath,
        lanes: {
          "custom-lane": {
            description: "自定泳道说明",
            candidates: ["minimax-m4"],
          },
        },
        profiles: {
          "custom-profile": {
            description: "自定策略说明",
            poolPriority: ["codebuddy"],
            allowedTiers: ["mid"],
          },
        },
      }),
      "utf8"
    );
    const state = createInitialState({ workDir, homeDir, cooldownFile, env: {} });

    const assertExact = (label, out, cols, rows) => {
      const lines = out.split("\n");
      assert.equal(lines.length, rows, `${label}: lines ${lines.length} != ${rows}`);
      for (const line of lines) {
        const w = displayWidth(stripAnsi(line));
        assert.equal(w, cols, `${label}: width ${w} != ${cols}`);
      }
    };

    state.activeTab = "models";
    state.laneMode = "lanes";
    state.modal = null;
    state.laneFocus = "left";

    for (const [cols, rows] of [[80, 24], [120, 30]]) {
      for (const lang of ["zh", "en"]) {
        const out = renderScreen(state, cols, rows, {
          lang,
          theme: "mono",
          glyphs: "ascii",
        });
        assertExact(`models/${lang}@${cols}x${rows}`, out, cols, rows);
      }
    }

    const zhModels = stripAnsi(
      renderScreen(state, 120, 30, { lang: "zh", theme: "mono", glyphs: "ascii" })
    );
    assert.ok(zhModels.includes("主力编码/排错"), "zh tab2 missing main lane desc");
    assert.ok(zhModels.includes("只读侦察/压日志"), "zh tab2 missing scout lane desc");
    assert.ok(zhModels.includes("自定泳道说明"), "zh tab2 missing custom lane desc");

    const laneNames = Object.keys(state.mergedCfg.lanes || {});
    const mainIdx = laneNames.indexOf("main");
    assert.ok(mainIdx >= 0);
    state.selLane = mainIdx;
    const enModels = stripAnsi(
      renderScreen(state, 120, 30, { lang: "en", theme: "mono", glyphs: "ascii" })
    );
    assert.ok(enModels.includes("Purpose"), "en tab2 missing Purpose header");
    assert.ok(enModels.includes("Main code & debug"), "en tab2 missing main lane desc");
    assert.ok(enModels.includes("自定泳道说明"), "en tab2 missing custom lane desc");
    assert.equal(enModels.includes("主力编码/排错"), false, "en tab2 leaked zh short desc");
    const enWide = stripAnsi(
      renderScreen(state, 160, 45, { lang: "en", theme: "mono", glyphs: "ascii" })
    );
    assert.ok(enWide.includes("Scout & log trim"), "en wide tab2 missing scout lane desc");

    state.activeTab = "profiles";
    state.profileFocus = "profiles";
    for (const [cols, rows] of [[80, 24], [120, 30]]) {
      for (const lang of ["zh", "en"]) {
        const out = renderScreen(state, cols, rows, {
          lang,
          theme: "mono",
          glyphs: "ascii",
        });
        assertExact(`profiles/${lang}@${cols}x${rows}`, out, cols, rows);
      }
    }

    const zhProfiles = stripAnsi(
      renderScreen(state, 120, 30, { lang: "zh", theme: "mono", glyphs: "ascii" })
    );
    assert.ok(zhProfiles.includes("质量优先，按序回退"), "zh tab3 missing quality desc");
    assert.ok(zhProfiles.includes("省分：低档+降思考"), "zh tab3 missing budget desc");
    assert.ok(zhProfiles.includes("优先耗 Qoder 池"), "zh tab3 missing drain desc");
    assert.ok(zhProfiles.includes("自定策略说明"), "zh tab3 missing custom profile desc");

    const enProfiles = stripAnsi(
      renderScreen(state, 120, 30, { lang: "en", theme: "mono", glyphs: "ascii" })
    );
    assert.ok(enProfiles.includes("Purpose"), "en tab3 missing Purpose header");
    assert.ok(enProfiles.includes("Quality first, fallback"), "en tab3 missing quality desc");
    assert.ok(enProfiles.includes("Budget: low tier & cap"), "en tab3 missing budget desc");
    assert.ok(enProfiles.includes("Drain Qoder pool"), "en tab3 missing drain desc");
    assert.ok(enProfiles.includes("自定策略说明"), "en tab3 missing custom profile desc");
    assert.equal(enProfiles.includes("质量优先，按序回退"), false, "en tab3 leaked zh desc");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T10 Tab2 candidate footer shows override note in zh/en and keeps geometry exact", () => {
  const workDir = makeTempDir("tui-t10-note-work-");
  const homeDir = makeTempDir("tui-t10-note-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: presetDefaultPath }),
      "utf8"
    );
    const state = createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    for (const [name, lane] of Object.entries(state.mergedCfg.lanes)) {
      lane.description = `Lane ${name}`;
    }
    state.activeTab = "models";
    state.laneMode = "lanes";
    state.modal = null;
    const lanes = Object.keys(state.mergedCfg.lanes || {});
    const mainIdx = lanes.indexOf("main");
    assert.ok(mainIdx >= 0);
    state.selLane = mainIdx;
    state.laneFocus = "right";

    const expected = {
      zh: "* 表示当前泳道已覆写默认参数 (tier/effort/ctx)",
      en: "* = lane overrides default params (tier/effort/ctx)",
    };
    for (const lang of ["zh", "en"]) {
      for (const [cols, rows] of [
        [40, 10],
        [80, 24],
        [120, 30],
      ]) {
        const out = renderScreen(state, cols, rows, {
          lang,
          theme: "mono",
          glyphs: "ascii",
        });
        const lines = out.split("\n");
        assert.equal(lines.length, rows, `${lang}@${cols}x${rows}: rows mismatch`);
        for (const line of lines) {
          assert.equal(
            displayWidth(stripAnsi(line)),
            cols,
            `${lang}@${cols}x${rows}: width mismatch`
          );
        }
        if (cols >= 80) {
          const plain = stripAnsi(out);
          assert.ok(
            plain.includes(expected[lang]),
            `${lang}@${cols}x${rows}: missing override note`
          );
        }
        if (lang === "en") {
          assert.equal(stripAnsi(out).match(/[\u4e00-\u9fff]/), null, "en CJK leak");
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T10 Tab2 preview only expands multi-platform and abnormal items while preserving preview shape", () => {
  const workDir = makeTempDir("tui-t10-preview-work-");
  const homeDir = makeTempDir("tui-t10-preview-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({ extends: presetDefaultPath }),
      "utf8"
    );
    const state = createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    const previewMain = buildLanePreview("main", state.mergedCfg, {});
    assert.deepEqual(
      Object.keys(previewMain).sort(),
      ["activeChain", "filteredItems"],
      "buildLanePreview shape changed"
    );

    state.activeTab = "models";
    state.laneMode = "lanes";
    state.modal = null;
    const lanes = Object.keys(state.mergedCfg.lanes || {});
    const laneIdx = (name) => {
      const idx = lanes.indexOf(name);
      assert.ok(idx >= 0, `lane ${name} missing`);
      return idx;
    };

    // main lane: multi-platform full expansion, no single-platform normal repeat
    state.selLane = laneIdx("main");
    const mainOut = stripAnsi(
      renderScreen(state, 120, 30, {
        lang: "zh",
        theme: "mono",
        glyphs: "unicode",
      })
    );
    const previewIdx = mainOut.split("\n").findIndex((l) => l.includes("Preview"));
    assert.ok(previewIdx >= 0, "main preview separator missing");
    const previewPart = mainOut
      .split("\n")
      .slice(previewIdx)
      .join("\n");
    assert.ok(
      previewPart.includes("deepseek-flash-1214 (+3): ① codebuddy:deepseek-v4.1-flash → ② qoder:DeepSeek-Flash → ③ qodercn:DeepSeek-Flash → ④ doubao"),
      `main deepseek expansion missing: ${previewPart}`
    );
    const mainWideOut = stripAnsi(
      renderScreen(state, 160, 45, {
        lang: "zh",
        theme: "mono",
        glyphs: "unicode",
      })
    );
    const mainWidePreview = mainWideOut
      .split("\n")
      .slice(mainWideOut.split("\n").findIndex((l) => l.includes("Preview")))
      .join("\n");
    assert.ok(
      mainWidePreview.includes("deepseek-flash-1214 (+3): ① codebuddy:deepseek-v4.1-flash → ② qoder:DeepSeek-Flash → ③ qodercn:DeepSeek-Flash → ④ doubao:person-deepseek-v4-1-flash-261017"),
      `main wide deepseek-flash-1214 multi-platform expansion missing: ${mainWidePreview}`
    );
    assert.ok(
      mainWidePreview.includes("kimi-k3.2-flash (+1): ① codebuddy:kimi-k3.2-flash → ② doubao:person-kimi-k3-2-flash"),
      `main kimi-k3.2-flash multi-platform expansion missing: ${mainWidePreview}`
    );

    // algo-opt lane: deepseek-flash-1214 expands across 4 CLIs including doubao, while single-platform deepseek-flash-1017 (codearts only) is not expanded
    state.selLane = laneIdx("algo-opt");
    const algoWideOut = stripAnsi(
      renderScreen(state, 160, 45, {
        lang: "zh",
        theme: "mono",
        glyphs: "unicode",
      })
    );
    const algoWidePreview = algoWideOut
      .split("\n")
      .slice(algoWideOut.split("\n").findIndex((l) => l.includes("Preview")))
      .join("\n");
    assert.ok(
      algoWidePreview.includes("deepseek-flash-1214 (+3): ① codebuddy:deepseek-v4.1-flash → ② qoder:DeepSeek-Flash → ③ qodercn:DeepSeek-Flash → ④ doubao:person-deepseek-v4-1-flash-261017"),
      `algo-opt deepseek-flash-1214 multi-platform expansion missing: ${algoWidePreview}`
    );
    assert.equal(
      algoWidePreview.includes("deepseek-flash-1017"),
      false,
      `single-platform codearts deepseek-flash-1017 must not be expanded: ${algoWidePreview}`
    );

    // heavy-alt lane: single-platform codebuddy:kimi-k3.1-pro must not be expanded
    state.selLane = laneIdx("heavy-alt");
    const heavyOut = stripAnsi(
      renderScreen(state, 160, 45, {
        lang: "zh",
        theme: "mono",
        glyphs: "unicode",
      })
    );
    const heavyPreview = heavyOut
      .split("\n")
      .slice(heavyOut.split("\n").findIndex((l) => l.includes("Preview")))
      .join("\n");
    assert.equal(
      heavyPreview.includes("kimi-k3.1-pro"),
      false,
      "single-platform CodeBuddy candidate must not be expanded in the preview"
    );

    // single-platform-only lane -> no-special hint in zh/en
    const savedApexCandidates = state.mergedCfg.lanes.apex.candidates;
    state.mergedCfg.lanes.apex.candidates = ["gpt-6.3-astra", "gpt-6.2-sol"];
    state.selLane = laneIdx("apex");
    try {
      for (const lang of ["zh", "en"]) {
        const out = stripAnsi(
          renderScreen(state, 120, 30, {
            lang,
            theme: "mono",
            glyphs: "ascii",
          })
        );
        const lines = out.split("\n");
        assert.equal(lines.length, 30);
        for (const line of lines) {
          assert.equal(displayWidth(line), 120);
        }
        assert.ok(
          out.includes(
            lang === "zh"
              ? "无多平台展开或异常项（均按上方单平台顺位执行）"
              : "No multi-platform or filtered items (runs in candidate order)"
          ),
          `${lang}: apex preview no-special hint missing`
        );
      }
    } finally {
      state.mergedCfg.lanes.apex.candidates = savedApexCandidates;
    }

    // multimodal lane: full mimo-v2.6-pro expansion across qoder, qodercn, codebuddy and doubao
    state.selLane = laneIdx("multimodal");
    const mmOut = stripAnsi(
      renderScreen(state, 160, 45, {
        lang: "zh",
        theme: "mono",
        glyphs: "unicode",
      })
    );
    const mmPreviewIdx = mmOut.split("\n").findIndex((l) => l.includes("Preview"));
    assert.ok(mmPreviewIdx >= 0, "multimodal preview separator missing");
    const mmPreview = mmOut.split("\n").slice(mmPreviewIdx).join("\n");
    assert.ok(
      mmPreview.includes(
        "mimo-v2.6-pro (+3): ① qoder:MiMo-V2.6-Pro → ② qodercn:MiMo-V2.6-Pro → ③ codebuddy:mimo-v2.6-pro → ④ doubao:person-mimo-v2-6-pro"
      ),
      `multimodal expansion missing: ${mmPreview}`
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("package.json exposes agent-router-tui bin, files whitelist, and LF shebangs", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const pkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")
  );
  assert.equal(
    pkg.bin["agent-router"],
    "./skills/multi-cli-agent-router/scripts/dispatch.js"
  );
  assert.equal(pkg.bin["agent-router-tui"], "./tools/tui.js");
  assert.ok(Array.isArray(pkg.files));
  for (const requiredEntry of ["skills/", "tools/", "presets/"]) {
    assert.ok(
      pkg.files.includes(requiredEntry),
      `package.json files missing ${requiredEntry}`
    );
  }

  for (const relBin of Object.values(pkg.bin)) {
    const absBin = path.resolve(repoRoot, relBin);
    assert.ok(fs.existsSync(absBin), `bin target missing: ${relBin}`);
    const firstLine = fs.readFileSync(absBin, "utf8").split("\n")[0];
    assert.equal(
      firstLine.replace(/\r$/, ""),
      "#!/usr/bin/env node",
      `bin target missing node shebang: ${relBin}`
    );
  }

  const tuiFirstLine = fs
    .readFileSync(path.join(repoRoot, "tools", "tui.js"), "utf8")
    .split("\n")[0];
  assert.equal(tuiFirstLine, "#!/usr/bin/env node");
  assert.ok(HELP_TEXT.includes("agent-router-tui"));
});

test("Tab3 import preset defaults to bundled preset with copyToLocal enabled outside repo", () => {
  const workDir = makeTempDir("tui-bundled-preset-work-");
  const homeDir = makeTempDir("tui-bundled-preset-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  const bundledDefault = path.resolve(
    __dirname,
    "..",
    "presets",
    "default.preset.json"
  );
  try {
    const state = createInitialState({ workDir, homeDir, cooldownFile });
    state.activeTab = "profiles";

    handleKeypress(state, "i", { name: "i" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "preset-import");
    const presetField = state.modal.fields.find((f) => f.key === "presetPath");
    const copyField = state.modal.fields.find((f) => f.key === "copyToLocal");
    assert.equal(presetField.value, bundledDefault);
    assert.equal(copyField.value, true);

    handleKeypress(state, "s", { name: "s", ctrl: true });
    assert.equal(state.modal, null);
    assert.equal(state.presetError, null);
    const copiedPreset = path.join(
      homeDir,
      ".agent-router",
      "presets",
      "default.preset.json"
    );
    assert.ok(fs.existsSync(copiedPreset));
    assert.equal(state.rawTarget.extends, copiedPreset);
    assert.ok(state.mergedCfg.lanes.main);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test(
  "T14 probeAdapterHeadless recognizes Pi NDJSON success with quota text and rejects Pi/Claude/OpenCode errors",
  { timeout: 20000 },
  async () => {
    const dir = makeTempDir("tui-probe-t14-");
    const piPassScript = writeMockScript(
      dir,
      "pi-pass.js",
      `
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: "quota usage info OK" } }));
console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", content: "quota usage info OK" }] }));
process.exit(0);
`
    );
    const piErrorScript = writeMockScript(
      dir,
      "pi-error.js",
      `
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "model_not_supported" } }));
console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "model_not_supported" }] }));
process.exit(0);
`
    );
    const claudeErrorScript = writeMockScript(
      dir,
      "claude-error.js",
      `
console.error("[claude-code:unrecognized_model] There's an issue with the selected model");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 404, result: "There's an issue with the selected model" }));
process.exit(1);
`
    );
    const opencodeErrorScript = writeMockScript(
      dir,
      "opencode-error.js",
      `
console.log(JSON.stringify({ type: "error", error: { type: "provider.no-route", message: "Model unavailable: demo" } }));
process.exit(1);
`
    );
    try {
      const piPass = await probeAdapterHeadless(
        "pi",
        makeMockAdapter(piPassScript, {
          quotaErrorRegex: ADAPTER_PRESETS.pi.quotaErrorRegex,
        }),
        "github-copilot-auto/auto",
        { timeoutMs: 5000 }
      );
      assert.equal(piPass.status, "PASS");
      assert.equal(piPass.exitCode, 0);

      const piError = await probeAdapterHeadless(
        "pi",
        makeMockAdapter(piErrorScript, {
          quotaErrorRegex: ADAPTER_PRESETS.pi.quotaErrorRegex,
        }),
        "github-copilot-auto/auto",
        { timeoutMs: 5000 }
      );
      assert.equal(piError.status, "WARN");
      assert.equal(piError.exitCode, 0);

      const claudeError = await probeAdapterHeadless(
        "claude",
        makeMockAdapter(claudeErrorScript, {
          quotaErrorRegex: ADAPTER_PRESETS.claude.quotaErrorRegex,
        }),
        "sonnet",
        { timeoutMs: 5000 }
      );
      assert.equal(claudeError.status, "WARN");
      assert.equal(claudeError.exitCode, 1);

      const opencodeError = await probeAdapterHeadless(
        "opencode",
        makeMockAdapter(opencodeErrorScript, {
          quotaErrorRegex: ADAPTER_PRESETS.opencode.quotaErrorRegex,
        }),
        "opencode/deepseek-v4.1-flash-free",
        { timeoutMs: 5000 }
      );
      assert.equal(opencodeError.status, "WARN");
      assert.equal(opencodeError.exitCode, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test(
  "T21 CommandCode probe handles mixed text+NDJSON and auth/model/effort errors; TUI form keeps trust and models",
  { timeout: 20000 },
  async () => {
    const trustManager = require("../tools/lib/trust-manager.js");
    const tui = require("../tools/tui.js");
    const dir = makeTempDir("tui-t21-");
    const ccPass = writeMockScript(
      dir,
      "cc-pass.js",
      `
console.log("Reasoning effort set to low for DeepSeek V4.1 Flash (latest).");
console.log(JSON.stringify({ type: "event", event: { type: "run_start" } }));
console.log(JSON.stringify({ type: "event", event: { type: "turn_start" } }));
console.log(JSON.stringify({ type: "event", event: { type: "run_end", result: { stopReason: "end_turn" } } }));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  sessionId: "s1",
  stopReason: "end_turn",
  usage: { input_tokens: 1 },
  durationMs: 1,
  finalText: "OK quota usage info"
}));
process.exit(0);
`
    );
    const ccAuth = writeMockScript(
      dir,
      "cc-auth.js",
      `
console.log("Reasoning effort set to low for DeepSeek V4.1 Flash (latest).");
console.log(JSON.stringify({ type: "event", event: { type: "run_error", message: "Authentication failed" } }));
console.log(JSON.stringify({
  type: "result",
  subtype: "error",
  sessionId: "s1",
  usage: {},
  durationMs: 1,
  finalText: "",
  error: "Error: Authentication failed. Please run \\"cmdc login\\" first."
}));
process.exit(3);
`
    );
    const ccUnknownModel = writeMockScript(
      dir,
      "cc-unknown-model.js",
      `
console.log('unknown model "deepseek/missing"');
process.exit(1);
`
    );
    const ccUnknownEffort = writeMockScript(
      dir,
      "cc-unknown-effort.js",
      `
console.log('Unknown effort "turbo". Supported: off, low, high, max.');
process.exit(1);
`
    );
    try {
      const ccAdapter = makeMockAdapter(ccPass, {
        effortFlag: "--effort",
        quotaErrorRegex: ADAPTER_PRESETS.commandcode.quotaErrorRegex,
        models: ADAPTER_PRESETS.commandcode.models,
      });
      const pass = await probeAdapterHeadless(
        "commandcode",
        ccAdapter,
        "deepseek-flash-1214",
        { timeoutMs: 5000, autoTrust: false }
      );
      assert.equal(pass.status, "PASS");
      assert.equal(pass.exitCode, 0);
      assert.equal(pass.resolvedModel, "deepseek/deepseek-v4.1-flash");
      assert.ok(pass.commandPreview.includes("--effort high"));

      const auth = await probeAdapterHeadless(
        "commandcode",
        makeMockAdapter(ccAuth, {
          quotaErrorRegex: ADAPTER_PRESETS.commandcode.quotaErrorRegex,
        }),
        "deepseek/deepseek-v4.1-flash",
        { timeoutMs: 5000, autoTrust: false }
      );
      assert.equal(auth.status, "WARN");
      assert.equal(auth.exitCode, 3);

      const unknownModel = await probeAdapterHeadless(
        "commandcode",
        makeMockAdapter(ccUnknownModel, {
          quotaErrorRegex: ADAPTER_PRESETS.commandcode.quotaErrorRegex,
        }),
        "deepseek/deepseek-v4.1-flash",
        { timeoutMs: 5000, autoTrust: false }
      );
      assert.equal(unknownModel.status, "WARN");
      assert.equal(unknownModel.exitCode, 1);

      const unknownEffort = await probeAdapterHeadless(
        "commandcode",
        makeMockAdapter(ccUnknownEffort, {
          quotaErrorRegex: ADAPTER_PRESETS.commandcode.quotaErrorRegex,
        }),
        "deepseek/deepseek-v4.1-flash",
        { timeoutMs: 5000, autoTrust: false }
      );
      assert.equal(unknownEffort.status, "WARN");
      assert.equal(unknownEffort.exitCode, 1);

      const workDir = path.join(dir, "work");
      const homeDir = path.join(dir, "home");
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const state = createInitialState({
        workDir,
        homeDir,
        cooldownFile: path.join(workDir, "cd.json"),
      });

      tui.openAdapterForm(state, "commandcode", null, { isEdit: false });
      assert.deepEqual(state.modal.meta.trust, ADAPTER_PRESETS.commandcode.trust);
      const built = tui.buildAdapterFromForm(state.modal);
      assert.equal(built.probeModel, "reflection/beam-contributor:free");
      assert.equal(built.adapter.effortFlag, "--effort");
      assert.equal(built.adapter.positionalPrompt, false);
      assert.deepEqual(built.adapter.models, ADAPTER_PRESETS.commandcode.models);
      assert.notEqual(built.adapter.models, ADAPTER_PRESETS.commandcode.models);
      assert.deepEqual(built.adapter.trust, ADAPTER_PRESETS.commandcode.trust);
      assert.notEqual(built.adapter.trust, ADAPTER_PRESETS.commandcode.trust);

      const entries = trustManager.buildTrustEntries(
        { adapters: { commandcode: built.adapter } },
        workDir,
        homeDir
      );
      const ccEntry = entries.find((entry) => entry.id === "commandcode");
      assert.ok(ccEntry && ccEntry.supported);
      assert.equal(
        ccEntry.configPath,
        path.join(homeDir, ".commandcode", "trusted-projects.json")
      );

      // Editing an existing adapter keeps its existing models mapping.
      const existing = {
        ...built.adapter,
        models: { "custom-logical": { id: "custom/id", supportedEfforts: ["off"] } },
      };
      tui.openAdapterForm(state, "commandcode", existing, {
        isEdit: true,
        name: "commandcode",
      });
      const edited = tui.buildAdapterFromForm(state.modal);
      assert.deepEqual(edited.adapter.models, existing.models);
      assert.deepEqual(edited.adapter.trust, ADAPTER_PRESETS.commandcode.trust);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test("T14 TUI openAdapterForm claude preset round-trips disallowedTools arg with spaces and comma", () => {
  const workDir = makeTempDir("tui-t14-form-work-");
  const homeDir = makeTempDir("tui-t14-form-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = createInitialState({ workDir, homeDir, cooldownFile });
    state.activeTab = "platforms";
    state.subView = null;
    handleKeypress(state, "a", { name: "a" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "adapter-preset");
    const claudeIdx = state.modal.items.findIndex((it) => it.key === "claude");
    assert.ok(claudeIdx >= 0);
    state.modal.focusIndex = claudeIdx;
    handleKeypress(state, "\r", { name: "return" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "adapter-add");
    assert.equal(state.modal.fields.find((f) => f.key === "name").value, "claude");
    const baseArgsText = state.modal.fields.find((f) => f.key === "baseArgs").value;
    const roundTripped = parseBaseArgsInput(baseArgsText);
    assert.deepEqual(roundTripped, ADAPTER_PRESETS.claude.baseArgs);
    assert.ok(roundTripped.includes("Bash(git commit:*),Bash(git push:*)"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test(
  "T15 codex probe recognizes JSONL results and TUI form retains effortTemplate",
  { timeout: 20000 },
  async () => {
    const tui = require("../tools/tui.js");
    const dir = makeTempDir("tui-t15-");

    const codexOk = writeMockScript(
      dir,
      "codex-ok.js",
      `
console.log(JSON.stringify({ type: "text", text: "quota info OK" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1 } }));
process.exit(0);
`
    );
    const codexFail = writeMockScript(
      dir,
      "codex-fail.js",
      `
console.log(JSON.stringify({ type: "turn.failed", error: { message: "boom" } }));
process.exit(1);
`
    );

    try {
      // ① Codex JSONL
      const codexPass = await probeAdapterHeadless(
        "codex",
        makeMockAdapter(codexOk, { quotaErrorRegex: ADAPTER_PRESETS.codex.quotaErrorRegex }),
        "gpt-x",
        { timeoutMs: 5000 }
      );
      assert.equal(codexPass.status, "PASS");
      const codexWarn = await probeAdapterHeadless(
        "codex",
        makeMockAdapter(codexFail, { quotaErrorRegex: ADAPTER_PRESETS.codex.quotaErrorRegex }),
        "gpt-x",
        { timeoutMs: 5000 }
      );
      assert.equal(codexWarn.status, "WARN");
      assert.equal(codexWarn.exitCode, 1);

      // ② TUI form retention
      const workDir = path.join(dir, "work");
      const homeDir = path.join(dir, "home");
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const state = tui.createInitialState({
        workDir,
        homeDir,
        cooldownFile: path.join(workDir, "cd.json"),
      });

      tui.openAdapterForm(state, "codex", null, { isEdit: false });
      const codexBuilt = tui.buildAdapterFromForm(state.modal);
      assert.equal(codexBuilt.adapter.effortTemplate, "model_reasoning_effort={effort}");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test("probe retry restores adapter form modal with type=form instead of empty generic modal", () => {
  const workDir = makeTempDir("tui-probe-retry-work-");
  const homeDir = makeTempDir("tui-probe-retry-home-");
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = createInitialState({ workDir, homeDir, cooldownFile });
    state.activeTab = "platforms";
    state.subView = null;
    const tui = require("../tools/tui.js");

    tui.openAdapterForm(state, "commandcode", null, { isEdit: false });
    assert.equal(state.modal.type, "form");
    // Point bin to a guaranteed nonexistent executable so probe fails deterministically.
    const binField = state.modal.fields.find((f) => f.key === "bin");
    binField.value = "__nonexistent_cmdc_bin_for_retry_test__";
    state.modal.editing = true;

    // Submit form -> enters probe modal.
    handleKeypress(state, "", { name: "s", ctrl: true });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "probe");
    assert.ok(state.modal.formSnapshot);
    assert.equal(state.modal.formSnapshot.type, "form");

    // Abort any background timer/probe and simulate failed result, then press 'e' to return to edit form.
    if (state.modal.controller) state.modal.controller.abort();
    if (state._probeTimer) {
      clearInterval(state._probeTimer);
      state._probeTimer = null;
    }
    state.modal.phase = "result";
    state.modal.result = { status: "FAIL", stage: "presence", reason: "missing binary" };

    handleKeypress(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "form");
    assert.equal(state.modal.purpose, "adapter-add");
    assert.equal(state.modal.editing, false);
    assert.equal(
      state.modal.fields.find((f) => f.key === "bin").value,
      "__nonexistent_cmdc_bin_for_retry_test__"
    );

    const rendered = renderScreen(state, { cols: 120, rows: 30, theme: "mono", glyphs: "unicode" });
    assert.match(rendered, /__nonexistent_cmdc_bin_for_retry_test__/);
    assert.doesNotMatch(rendered, /│ Esc 关闭\s+│/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T24 setOffloadLineThreshold and setScoutReadPolicy validate bounds and keep incremental config", () => {
  const cs = require("../tools/lib/config-store.js");
  assert.equal(cs.MIN_OFFLOAD_LINE_THRESHOLD, 300);
  assert.equal(cs.DEFAULT_OFFLOAD_LINE_THRESHOLD, 500);
  assert.equal(cs.DEFAULT_SCOUT_READ_LINES, 3000);
  assert.equal(cs.DEFAULT_SCOUT_READ_FILES, 5);

  const defaults = { offloadLineThreshold: 500, scoutReadLinesThreshold: 3000, scoutReadFilesThreshold: 5 };
  const raw = {};
  for (const bad of [299, 0, -10, 300.5, "299", "10.5", "abc", NaN, Infinity, true]) {
    assert.throws(() => cs.setOffloadLineThreshold(raw, defaults, bad));
  }
  assert.deepEqual(raw, {});

  cs.setOffloadLineThreshold(raw, defaults, 300);
  assert.equal(raw.offloadLineThreshold, 300);
  cs.setOffloadLineThreshold(raw, defaults, 800);
  assert.equal(raw.offloadLineThreshold, 800);
  cs.setOffloadLineThreshold(raw, defaults, 500);
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "offloadLineThreshold"), false);
  cs.setOffloadLineThreshold(raw, defaults, 800);
  cs.setOffloadLineThreshold(raw, defaults, "");
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "offloadLineThreshold"), false);
  cs.setOffloadLineThreshold(raw, defaults, 700);
  cs.setOffloadLineThreshold(raw, defaults, null);
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "offloadLineThreshold"), false);

  cs.setScoutReadPolicy(raw, defaults, { lines: 4000, files: 7 });
  assert.equal(raw.scoutReadLinesThreshold, 4000);
  assert.equal(raw.scoutReadFilesThreshold, 7);
  for (const badLines of [99, 0, -1, 100.5, "abc"]) {
    assert.throws(() => cs.setScoutReadPolicy(raw, defaults, { lines: badLines, files: 3 }));
  }
  for (const badFiles of [0, -2, 1.5, "abc"]) {
    assert.throws(() => cs.setScoutReadPolicy(raw, defaults, { lines: 200, files: badFiles }));
  }
  assert.equal(raw.scoutReadLinesThreshold, 4000);
  assert.equal(raw.scoutReadFilesThreshold, 7);

  cs.setScoutReadPolicy(raw, defaults, { lines: 100, files: 1 });
  assert.equal(raw.scoutReadLinesThreshold, 100);
  assert.equal(raw.scoutReadFilesThreshold, 1);
  cs.setScoutReadPolicy(raw, defaults, { lines: 3000, files: 5 });
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "scoutReadLinesThreshold"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "scoutReadFilesThreshold"), false);
  cs.setScoutReadPolicy(raw, defaults, { lines: 2000, files: 3 });
  cs.setScoutReadPolicy(raw, defaults, { lines: "", files: null });
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "scoutReadLinesThreshold"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "scoutReadFilesThreshold"), false);
});
