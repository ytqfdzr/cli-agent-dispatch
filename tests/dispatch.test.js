"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  deepMerge,
  resolveExtendsPath,
  loadConfigFileWithExtends,
  loadMergedConfig,
  printLanes,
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
  runHooks,
  parseArgs,
  resolveSpawnSpec,
  escapeCmdArg,
  getGitDirtySnapshot,
  isPseudoSuccessError,
  runTrustCommand,
} = require("../skills/multi-cli-agent-router/scripts/dispatch.js");

const frameworkCfg = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "../skills/multi-cli-agent-router/assets/config.default.json"),
    "utf8"
  )
);
const presetCfg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../presets/default.preset.json"), "utf8")
);
const defaultCfg = deepMerge(frameworkCfg, presetCfg);

function captureLogs(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return lines.join("\n");
}

test("framework config default is a clean pure-framework skeleton", () => {
  assert.equal(frameworkCfg.version, "2.0.0");
  assert.equal(frameworkCfg.cooldownMinutes, 15);
  assert.equal(frameworkCfg.timeoutMinutes, 30);
  assert.equal(frameworkCfg.autoTrust, true);
  assert.equal(frameworkCfg.defaultProfile, "quality");
  assert.deepEqual(frameworkCfg.disabledClis, []);
  assert.deepEqual(frameworkCfg.disabledModels, []);
  assert.deepEqual(frameworkCfg.defaultCliPriority, []);
  assert.deepEqual(frameworkCfg.cliPriority, []);
  assert.deepEqual(frameworkCfg.commanderHints, []);
  assert.deepEqual(frameworkCfg.hooks, { preDispatch: [], postVerify: [] });
  assert.deepEqual(Object.keys(frameworkCfg.models), []);
  assert.deepEqual(Object.keys(frameworkCfg.adapters), []);
  assert.deepEqual(Object.keys(frameworkCfg.lanes), []);
  assert.deepEqual(Object.keys(frameworkCfg.profiles), ["quality", "budget"]);
  assert.equal(frameworkCfg.meta, undefined);
});

test("default config defines the 8 core lanes, 5 adapters, and 7 profiles", () => {
  assert.deepEqual(Object.keys(defaultCfg.lanes), [
    "scout",
    "main",
    "algo-opt",
    "ui-visual",
    "heavy-alt",
    "flash-video",
    "multimodal",
    "apex",
  ]);
  assert.deepEqual(Object.keys(defaultCfg.adapters), [
    "codebuddy",
    "qoder",
    "codearts",
    "doubao",
    "codex",
  ]);
  assert.deepEqual(Object.keys(defaultCfg.profiles), [
    "quality",
    "budget",
    "drain-codebuddy",
    "drain-qoder",
    "drain-codearts",
    "drain-doubao",
    "drain-codex",
  ]);
  assert.deepEqual(defaultCfg.defaultCliPriority, [
    "codebuddy",
    "qoder",
    "codearts",
    "doubao",
    "codex",
  ]);
  assert.equal(defaultCfg.timeoutMinutes, 30);
  assert.equal(Object.keys(defaultCfg.models).length, 15);
  for (const [name, model] of Object.entries(defaultCfg.models)) {
    assert.ok(model.description, `model ${name} has description`);
    assert.ok(["free", "low", "mid", "high"].includes(model.tier), `model ${name} has valid tier`);
    assert.ok(model.reasoningEffort, `model ${name} has reasoningEffort`);
    assert.ok(model.contextWindow, `model ${name} has contextWindow`);
  }
  for (const [laneName, lane] of Object.entries(defaultCfg.lanes)) {
    const expanded = expandLaneCandidates(lane, defaultCfg);
    assert.ok(expanded.length > 0, `${laneName} expands to candidates`);
    for (const c of expanded) {
      assert.ok(defaultCfg.adapters[c.cli], `${laneName} references valid adapter ${c.cli}`);
      assert.ok(typeof c.model === "string" && c.model.length > 0, `${laneName} has resolved model`);
      assert.ok(
        typeof c.logicalModel === "string" && c.logicalModel.length > 0,
        `${laneName} has logicalModel`
      );
      assert.ok(["free", "low", "mid", "high"].includes(c.tier), `${laneName}:${c.model} has valid tier`);
    }
  }
});

test("deepMerge merges nested objects and deletes null keys", () => {
  const base = { a: 1, nested: { x: 10, y: 20 }, removeMe: true };
  const override = { nested: { y: 99, z: 30 }, removeMe: null };
  const merged = deepMerge(base, override);
  assert.deepEqual(merged, { a: 1, nested: { x: 10, y: 99, z: 30 } });
});

test("drain-qoder profile prioritizes qoder candidates", () => {
  const { queue } = selectCandidates(
    defaultCfg.lanes.main,
    defaultCfg,
    { profile: "drain-qoder", attachments: [] },
    {}
  );
  assert.equal(queue[0].cli, "qoder");
  assert.equal(queue[0].model, "DeepSeek-Flash");
});

test("budget profile filters to free/low tiers and downgrades paid effort", () => {
  const { queue, profile } = selectCandidates(
    defaultCfg.lanes.main,
    defaultCfg,
    { profile: "budget", attachments: [] },
    {}
  );
  assert.ok(queue.every((c) => c.tier === "free" || c.tier === "low"));
  const tuning = resolveTuning(queue[0], profile, {});
  assert.equal(tuning.effort, "medium");
  assert.equal(tuning.context, "200k");
});

test("budget profile keeps free-tier candidate effort and context unchanged", () => {
  const { queue, profile } = selectCandidates(
    defaultCfg.lanes.scout,
    defaultCfg,
    { profile: "budget", attachments: [] },
    {}
  );
  assert.equal(queue[0].tier, "free");
  const tuning = resolveTuning(queue[0], profile, {});
  assert.equal(tuning.effort, "high");
  assert.equal(tuning.context, "1m");
});

test("attachments filter keeps only adapters with attachFlag", () => {
  const { queue } = selectCandidates(
    defaultCfg.lanes["flash-video"],
    defaultCfg,
    { profile: "quality", attachments: ["./demo.mp4"] },
    {}
  );
  assert.deepEqual(queue.map((candidate) => candidate.cli), ["codearts", "qoder"]);
  assert.ok(queue.every((candidate) => defaultCfg.adapters[candidate.cli].attachFlag));
});

test("buildAdapterCommand renders positionalPrompt for positional CLI adapters", () => {
  const positionalAdapter = {
    bin: "custom-pos",
    baseArgs: ["run", "--model", "{model}", "--auto", "--format", "json"],
    effortFlag: "--variant",
    contextFlag: "",
    attachFlag: "-f",
    positionalPrompt: true,
  };
  const candidate = { cli: "custom-pos", model: "Pos-Model", tier: "low", reasoningEffort: "high" };
  const res = buildAdapterCommand(
    candidate,
    positionalAdapter,
    { prompt: "RUN_SPEC", workDir: "/tmp", maxTurns: 15 },
    { attachments: [] },
    defaultCfg.profiles.quality
  );
  assert.equal(res.cmd, "custom-pos");
  assert.equal(res.args[res.args.length - 1], "RUN_SPEC");
  assert.ok(res.args.includes("--variant"));
  assert.equal(res.args.includes("--"), false);
});

test("T12 buildAdapterCommand inserts -- before positional prompt when attachments are added", () => {
  const candidate = {
    cli: "codearts",
    model: "huaweicloud-maas/glm-5.3-flash",
    tier: "low",
    reasoningEffort: "medium",
  };
  const adapter = defaultCfg.adapters.codearts;
  const vars = { prompt: "RUN_SPEC", workDir: "/tmp", maxTurns: 15 };
  const withAttach = buildAdapterCommand(
    candidate,
    adapter,
    vars,
    { attachments: ["./demo.txt"] },
    defaultCfg.profiles.quality
  );
  assert.deepEqual(withAttach.args.slice(-2), ["--", vars.prompt]);
  const dashIdx = withAttach.args.lastIndexOf("--");
  const fIdx = withAttach.args.indexOf("-f");
  assert.ok(fIdx >= 0 && fIdx < dashIdx);

  const noAttach = buildAdapterCommand(
    candidate,
    adapter,
    vars,
    { attachments: [] },
    defaultCfg.profiles.quality
  );
  assert.equal(noAttach.args.includes("--"), false);
  assert.equal(noAttach.args[noAttach.args.length - 1], vars.prompt);
});

test("T12 preset codearts model IDs all use lowercase huaweicloud-maas/ prefix", () => {
  const models = presetCfg.adapters.codearts.models;
  for (const id of Object.values(models)) {
    assert.equal(typeof id, "string");
    assert.ok(id.startsWith("huaweicloud-maas/"), `bad model id: ${id}`);
    assert.equal(id, id.toLowerCase(), `model id must be lowercase: ${id}`);
  }
});

test("T12 isPseudoSuccessError detects ProviderModelNotFoundError on exit 0 with preset codearts regex", () => {
  const res = {
    status: 0,
    stdout: 'ProviderModelNotFoundError: model DeepSeek-V4.1-Flash-1017 not found\n{"type":"error"}',
    stderr: "",
  };
  assert.equal(isPseudoSuccessError(res, presetCfg.adapters.codearts, true), true);
});

test("buildAdapterCommand interpolates baseArgs and attachments for qoder", () => {
  const candidate = { cli: "qoder", model: "Qwen3.8-Flash", tier: "low", reasoningEffort: "medium" };
  const res = buildAdapterCommand(
    candidate,
    defaultCfg.adapters.qoder,
    { prompt: "INSPECT_VIDEO", workDir: "/repo", maxTurns: 20 },
    { attachments: ["./clip.mp4"] },
    defaultCfg.profiles.quality
  );
  assert.equal(res.cmd, "qoder");
  assert.ok(res.args.includes("INSPECT_VIDEO"));
  assert.ok(res.args.includes("/repo"));
  assert.ok(res.args.includes("--attachment"));
  assert.ok(res.args.includes(path.resolve("./clip.mp4")));
});

test("runHooks returns true on passing commands and false on failing commands", () => {
  const passCmd = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
  const failCmd = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`;
  assert.equal(runHooks([passCmd], process.cwd(), "preDispatch"), true);
  assert.equal(runHooks([passCmd, failCmd], process.cwd(), "postVerify"), false);
});

test("buildPrompt requires reporting the executed model identifier", () => {
  const prompt = buildPrompt("/repo/.specs/T1-demo.md", 25, {
    cli: "codebuddy",
    model: "deepseek-v4.1-flash",
  });
  assert.ok(prompt.includes("/repo/.specs/T1-demo.md"));
  assert.ok(prompt.includes("maxTurns (25)"));
  assert.ok(prompt.includes("codebuddy:deepseek-v4.1-flash"));
  assert.ok(prompt.includes("模型型号"));
});

test("buildPrompt returns a single line without CR/LF", () => {
  const prompt = buildPrompt("/repo/.specs/T1-demo.md", 25, {
    cli: "codebuddy",
    model: "deepseek-v4.1-flash",
  });
  assert.ok(!prompt.includes("\n"));
  assert.ok(!prompt.includes("\r"));
  assert.equal(prompt.split("\n").length, 1);
});

test("escapeCmdArg normalizes newlines and quotes/escapes unsafe characters", () => {
  assert.equal(escapeCmdArg("plain-arg"), "plain-arg");
  assert.equal(escapeCmdArg("line1\r\nline2"), '"line1 line2"');
  assert.equal(escapeCmdArg("a b"), '"a b"');
  assert.equal(escapeCmdArg("a&b"), '"a&b"');
  assert.equal(escapeCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(escapeCmdArg("100%"), '"100%%"');
});

test("T11 parseArgs parses --trust and --no-auto-trust flags", () => {
  assert.deepEqual(parseArgs(["--trust"]), { attachments: [], trust: true });
  assert.deepEqual(parseArgs(["--no-auto-trust"]), { attachments: [], noAutoTrust: true });
  const combos = parseArgs(["--trust", "--no-auto-trust", "--cli", "codebuddy"]);
  assert.equal(combos.trust, true);
  assert.equal(combos.noAutoTrust, true);
  assert.equal(combos.cliFilter, "codebuddy");
});

test("T11 runTrustCommand writes trust per adapter, respects filters/disabledClis and blocks unsafe dirs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-trust-cmd-"));
  const homeDir = path.join(root, "home");
  const workDir = path.join(root, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  try {
    const cfg = {
      adapters: {
        codebuddy: { bin: "codebuddy" },
        codearts: { bin: "codearts" },
        qoder: { bin: "qoder" },
        codex: { bin: "codex" },
        disabledcli: { bin: "disabledcli" },
      },
      disabledClis: ["disabledcli"],
    };

    const allOut = captureLogs(() => {
      assert.equal(runTrustCommand(cfg, workDir, { trust: true, homeDir }), 0);
    });
    assert.ok(allOut.includes(workDir));
    assert.ok(allOut.includes("[OK]"));
    assert.ok(allOut.includes("codebuddy"));
    assert.ok(!allOut.includes("disabledcli"));
    assert.ok(fs.existsSync(path.join(homeDir, ".codebuddy", "settings.json")));
    assert.ok(fs.existsSync(path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json")));
    assert.ok(fs.existsSync(path.join(homeDir, ".qoder", "settings.json")));
    assert.ok(fs.existsSync(path.join(homeDir, ".codex", "config.toml")));

    // Filtered: only the requested CLI is written, also skipping already-trusted cleanly.
    const otherWork = path.join(root, "other-work");
    fs.mkdirSync(otherWork, { recursive: true });
    const filteredOut = captureLogs(() => {
      assert.equal(
        runTrustCommand(cfg, otherWork, { trust: true, homeDir, cliFilter: "codex" }),
        0
      );
    });
    assert.ok(filteredOut.includes("codex"));
    assert.ok(!filteredOut.includes("codebuddy"));
    assert.equal(fs.existsSync(path.join(homeDir, ".gemini")), false);

    // Unsafe dirs blocked and exit 1, no new writes.
    for (const unsafeDir of ["/", homeDir]) {
      const before = fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
      const out = captureLogs(() => {
        assert.equal(runTrustCommand(cfg, unsafeDir, { trust: true, homeDir }), 1);
      });
      assert.ok(out.includes("BLOCKED"));
      assert.equal(fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8"), before);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSpawnSpec uses no shell on non-win32 platforms", () => {
  const args = ["-p", "hello world"];
  const spec = resolveSpawnSpec("codebuddy", args, "linux", () => "/usr/bin/codebuddy");
  assert.deepEqual(spec, { cmd: "codebuddy", args, shell: false });
});

test("resolveSpawnSpec on win32 resolves .exe to direct spawn without shell", () => {
  const args = ["-p", "a & b"];
  const spec = resolveSpawnSpec("codebuddy", args, "win32", () => "C:\\bin\\codebuddy.EXE");
  assert.deepEqual(spec, { cmd: "C:\\bin\\codebuddy.EXE", args, shell: false });
});

test("resolveSpawnSpec on win32 escapes args and uses shell for .cmd", () => {
  const args = ["-p", "hello & world", "100%"];
  const spec = resolveSpawnSpec("codebuddy", args, "win32", () => "C:\\bin\\codebuddy.cmd");
  assert.equal(spec.cmd, "codebuddy");
  assert.equal(spec.shell, true);
  assert.deepEqual(spec.args, ["-p", '"hello & world"', '"100%%"']);
});

test("resolveSpawnSpec on win32 uses existing path directly", () => {
  const exe = path.join(os.tmpdir(), `router-test-${Date.now()}.exe`);
  fs.writeFileSync(exe, "");
  try {
    const spec = resolveSpawnSpec(exe, ["a b"], "win32", () => {
      throw new Error("should not call resolver");
    });
    assert.equal(spec.cmd, path.resolve(exe));
    assert.equal(spec.shell, false);
  } finally {
    fs.rmSync(exe, { force: true });
  }
});

test("getGitDirtySnapshot detects content change of an already modified tracked file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-git-test-"));
  const git = (args) =>
    spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      shell: process.platform === "win32",
    });
  try {
    git(["init"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    const file = path.join(dir, "tracked.txt");
    fs.writeFileSync(file, "v1\n", "utf8");
    git(["add", "tracked.txt"]);
    git(["commit", "-m", "init"]);

    fs.writeFileSync(file, "v2\n", "utf8");
    const status = git(["status", "--porcelain"]);
    assert.match(status.stdout, /^ ?M tracked\.txt/m);
    const snap1 = getGitDirtySnapshot(dir);
    assert.ok(snap1 && typeof snap1 === "string");

    fs.writeFileSync(file, "v3 changed\n", "utf8");
    const snap2 = getGitDirtySnapshot(dir);
    assert.ok(snap2 && typeof snap2 === "string");
    assert.notEqual(snap1, snap2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("getGitDirtySnapshot returns null outside a git repository", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-nogit-test-"));
  try {
    assert.equal(getGitDirtySnapshot(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseArgs rejects unknown flags, missing values, and invalid turns", () => {
  assert.throws(() => parseArgs(["--proflie", "quality"]), /未知参数/);
  assert.throws(() => parseArgs(["unexpected"]), /未知参数/);
  assert.throws(() => parseArgs(["--lane"]), /缺少值/);
  assert.throws(() => parseArgs(["--lane", "--spec", "x.md"]), /缺少值/);
  assert.throws(() => parseArgs(["--turns", "abc"]), /正整数/);
  assert.throws(() => parseArgs(["--turns", "0"]), /正整数/);
  assert.throws(() => parseArgs(["--turns", "-3"]), /正整数/);
  assert.deepEqual(parseArgs(["--lane", "main", "--turns", "12", "--dry-run"]), {
    attachments: [],
    lane: "main",
    turnsOverride: 12,
    dryRun: true,
  });
});

test("resolveAdapterModel merges catalog defaults, platform overrides, and rename mappings", () => {
  const cfg = {
    models: {
      "alias-model": { tier: "low", reasoningEffort: "high", contextWindow: "400k" },
    },
    adapters: {
      p1: { models: { "alias-model": { id: "Real-Model", contextWindow: "200k" } } },
      p2: { models: { "alias-model": null } },
    },
  };
  const renamed = resolveAdapterModel("alias-model", cfg.adapters.p1, cfg.models);
  assert.equal(renamed.logicalModel, "alias-model");
  assert.equal(renamed.model, "Real-Model");
  assert.equal(renamed.resolvedModel, "Real-Model");
  assert.equal(renamed.tier, "low");
  assert.equal(renamed.reasoningEffort, "high");
  assert.equal(renamed.contextWindow, "200k");
  assert.equal(renamed.mapped, true);

  const removed = resolveAdapterModel("alias-model", cfg.adapters.p2, cfg.models);
  assert.equal(removed.mapped, false);
  assert.equal(removed.model, "alias-model");
  assert.equal(removed.tier, "low");
});

test("expandLaneCandidates expands logical models across CLI priority and auto-includes custom CLI", () => {
  const cfg = {
    defaultCliPriority: ["codebuddy", "qoder"],
    models: {
      alpha: { tier: "low", reasoningEffort: "high", contextWindow: "400k" },
      beta: { tier: "mid", reasoningEffort: "high", contextWindow: "400k" },
    },
    adapters: {
      codebuddy: { models: { alpha: "Alpha-CB", beta: "Beta-CB" } },
      qoder: { models: { alpha: "Alpha-Q" } },
      custom: { models: { alpha: "Alpha-Custom" } },
    },
    lanes: {
      main: {
        cliPriority: ["qoder", "codebuddy"],
        candidates: ["alpha", { model: "beta", contextWindow: "200k" }],
      },
    },
  };
  const expanded = expandLaneCandidates(cfg.lanes.main, cfg);
  assert.deepEqual(
    expanded.map((c) => [c.cli, c.logicalModel, c.model]),
    [
      ["qoder", "alpha", "Alpha-Q"],
      ["codebuddy", "alpha", "Alpha-CB"],
      ["custom", "alpha", "Alpha-Custom"],
      ["codebuddy", "beta", "Beta-CB"],
    ]
  );
  assert.equal(expanded[1].tier, "low");
  assert.equal(expanded[3].tier, "mid");
  assert.equal(expanded[3].contextWindow, "200k");
});

test("expandLaneCandidates keeps legacy explicit cli candidates compatible", () => {
  const cfg = {
    models: { renamed: { tier: "low", reasoningEffort: "high", contextWindow: "400k" } },
    adapters: {
      codebuddy: { models: { renamed: "renamed-real" } },
    },
  };
  const laneCfg = {
    candidates: [
      { cli: "codebuddy", model: "renamed", tier: "mid", contextWindow: "200k" },
      {
        cli: "codebuddy",
        model: "Legacy-Model",
        tier: "mid",
        reasoningEffort: "high",
        contextWindow: "400k",
      },
    ],
  };
  const expanded = expandLaneCandidates(laneCfg, cfg);
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].cli, "codebuddy");
  assert.equal(expanded[0].logicalModel, "renamed");
  assert.equal(expanded[0].model, "renamed-real");
  assert.equal(expanded[0].tier, "mid");
  assert.equal(expanded[0].contextWindow, "200k");
  assert.equal(expanded[1].model, "Legacy-Model");
  assert.equal(expanded[1].tier, "mid");
});

test("selectCandidates matches logical and resolved names for disabledModels and exclude options", () => {
  const cfg = {
    defaultCliPriority: ["codebuddy", "qoder"],
    models: { ds: { tier: "low", reasoningEffort: "high", contextWindow: "400k" } },
    adapters: {
      codebuddy: { baseArgs: [], models: { ds: "DeepSeek-Real" } },
      qoder: { baseArgs: [], models: { ds: "DeepSeek-Q" } },
    },
    profiles: { quality: { poolPriority: [], allowedTiers: [] } },
    lanes: { main: { candidates: ["ds"] } },
  };
  const lane = cfg.lanes.main;
  const byLogical = selectCandidates(lane, { ...cfg, disabledModels: ["ds"] }, { attachments: [] }, {});
  assert.equal(byLogical.queue.length, 0);

  const byResolved = selectCandidates(
    lane,
    cfg,
    { attachments: [], excludeModels: ["DeepSeek-Real"] },
    {}
  );
  assert.deepEqual(byResolved.queue.map((c) => c.cli), ["qoder"]);

  const byPrefixedLogical = selectCandidates(
    lane,
    cfg,
    { attachments: [], excludeModels: ["qoder:ds"] },
    {}
  );
  assert.deepEqual(byPrefixedLogical.queue.map((c) => c.cli), ["codebuddy"]);

  const byExcludeCli = selectCandidates(lane, cfg, { attachments: [], excludeClis: ["codebuddy"] }, {});
  assert.deepEqual(byExcludeCli.queue.map((c) => c.cli), ["qoder"]);
});

test("platform cooldown blocks all models of a CLI and all-cooled fallback sorts by earliest expiry", () => {
  const cfg = {
    defaultCliPriority: ["codebuddy", "qoder"],
    models: { ds: { tier: "low", reasoningEffort: "high", contextWindow: "400k" } },
    adapters: {
      codebuddy: { models: { ds: "DeepSeek-Real" } },
      qoder: { models: { ds: "DeepSeek-Q" } },
    },
    profiles: { quality: { poolPriority: [], allowedTiers: [] } },
    lanes: { main: { candidates: ["ds"] } },
  };
  const lane = cfg.lanes.main;
  const now = Date.now();

  const partial = selectCandidates(lane, cfg, { attachments: [] }, {
    "codebuddy:*": now + 60000,
  });
  assert.deepEqual(partial.queue.map((c) => c.cli), ["qoder"]);

  const cooldowns = {
    "codebuddy:*": now + 60000,
    "qoder:DeepSeek-Q": now + 120000,
  };
  const allCooled = selectCandidates(lane, cfg, { attachments: [] }, cooldowns);
  assert.deepEqual(allCooled.queue.map((c) => c.cli), ["codebuddy", "qoder"]);
  assert.equal(getCooldownExpiry(allCooled.queue[0], cooldowns), now + 60000);
  assert.equal(getCooldownExpiry(allCooled.queue[1], cooldowns), now + 120000);
  assert.equal(getCooldownExpiry({ cli: "qoder", model: "X" }, {}), 0);
});

test("saveCooldown writes atomically and loadCooldowns drops expired entries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-cooldown-test-"));
  const file = path.join(dir, "cooldown.json");
  try {
    saveCooldown(file, "codebuddy:*", 60000);
    saveCooldown(file, "qoder:DeepSeek-Q", 120000);
    const loaded = loadCooldowns(file);
    assert.ok(loaded["codebuddy:*"] > Date.now());
    assert.ok(loaded["qoder:DeepSeek-Q"] > Date.now());
    assert.deepEqual(fs.readdirSync(dir), ["cooldown.json"]);

    fs.writeFileSync(
      file,
      JSON.stringify({
        "expired:key": Date.now() - 1000,
        "live:key": Date.now() + 60000,
      }),
      "utf8"
    );
    const filtered = loadCooldowns(file);
    assert.deepEqual(Object.keys(filtered), ["live:key"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseArgs parses and accumulates comma-separated --exclude-cli and --exclude-model", () => {
  const args = parseArgs([
    "--lane",
    "main",
    "--exclude-cli",
    "codebuddy,codearts",
    "--exclude-cli",
    "qoder",
    "--exclude-model",
    "deepseek-flash-1214, codebuddy:deepseek-v4.1-flash",
    "--exclude-model",
    "minimax-m4",
  ]);
  assert.deepEqual(args.excludeClis, ["codebuddy", "codearts", "qoder"]);
  assert.deepEqual(args.excludeModels, [
    "deepseek-flash-1214",
    "codebuddy:deepseek-v4.1-flash",
    "minimax-m4",
  ]);
});

test("buildPrompt renders logical->resolved mapping tag when names differ", () => {
  const prompt = buildPrompt("/repo/.specs/T2.md", 25, {
    cli: "qoder",
    logicalModel: "deepseek-flash-1214",
    model: "DeepSeek-Flash",
  });
  assert.ok(prompt.includes("qoder:deepseek-flash-1214->DeepSeek-Flash"));
});

test("isPseudoSuccessError detects auth/quota text on exit 0 unless files were modified", () => {
  const adapter = {
    quotaErrorRegex: "(认证失败|文件夹未被信任|CODEARTS_CLI_AK|CODEARTS_CLI_SK)",
  };
  const authRes = {
    status: 0,
    stdout: "认证失败，没有设置环境变量CODEARTS_CLI_AK/CODEARTS_CLI_SK",
    stderr: "",
  };
  assert.equal(isPseudoSuccessError(authRes, adapter, true), true);
  assert.equal(isPseudoSuccessError(authRes, adapter, false), false);

  const normalRes = { status: 0, stdout: "OK done", stderr: "" };
  assert.equal(isPseudoSuccessError(normalRes, adapter, true), false);
  assert.equal(
    isPseudoSuccessError({ status: 1, stdout: "认证失败", stderr: "" }, adapter, true),
    false
  );
  assert.equal(
    isPseudoSuccessError(
      { status: 0, stdout: "Not Logged In", stderr: "" },
      { quotaErrorRegex: "Not logged in" },
      true
    ),
    true
  );
});

test("resolveExtendsPath expands home paths and tries baseDir, workDir, then home presets dir", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "router-home-"));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "router-base-"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "router-work-"));
  try {
    fs.writeFileSync(path.join(base, "base.json"), "{}", "utf8");
    fs.writeFileSync(path.join(work, "work.json"), "{}", "utf8");
    fs.mkdirSync(path.join(home, ".agent-router", "presets"), { recursive: true });
    fs.writeFileSync(path.join(home, ".agent-router", "presets", "home.json"), "{}", "utf8");

    assert.equal(resolveExtendsPath("~/x.json", base, work, home), path.resolve(home, "x.json"));
    assert.equal(resolveExtendsPath("base.json", base, work, home), path.join(base, "base.json"));
    assert.equal(resolveExtendsPath("work.json", base, work, home), path.join(work, "work.json"));
    assert.equal(
      resolveExtendsPath("home.json", base, work, home),
      path.join(home, ".agent-router", "presets", "home.json")
    );
    assert.equal(
      resolveExtendsPath("missing.json", base, work, home),
      path.join(base, "missing.json")
    );
  } finally {
    for (const dir of [home, base, work]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extends single file inherits preset and keeps personal overrides", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "router-home-"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "router-work-"));
  try {
    const basePreset = {
      meta: { name: "base-preset", version: "1.0.0" },
      commanderHints: ["hint-from-base"],
      models: { alpha: { tier: "low", reasoningEffort: "high", contextWindow: "400k" } },
      adapters: {
        maincli: {
          bin: "maincli",
          baseArgs: [],
          models: { alpha: "Base-Alpha" },
        },
      },
      lanes: { main: { candidates: ["alpha"] } },
    };
    fs.writeFileSync(
      path.join(work, "base.preset.json"),
      JSON.stringify(basePreset, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      path.join(home, ".agent-router.json"),
      JSON.stringify({
        extends: "base.preset.json",
        disabledClis: ["legacy"],
        adapters: { maincli: { models: { alpha: "Personal-Alpha" } } },
      }),
      "utf8"
    );

    const { cfg, loadedFrom } = loadMergedConfig(work, null, { homeDir: home });
    assert.deepEqual(cfg.disabledClis, ["legacy"]);
    assert.equal(cfg.adapters.maincli.models.alpha, "Personal-Alpha");
    assert.equal(cfg.meta.name, "base-preset");
    assert.deepEqual(Object.keys(cfg.lanes), ["main"]);
    assert.ok(loadedFrom.some((f) => f.endsWith("base.preset.json")));
    assert.ok(loadedFrom.some((f) => f.endsWith(".agent-router.json")));
  } finally {
    for (const dir of [home, work]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extends array merges multiple presets with later packages overriding earlier ones", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "router-work-"));
  try {
    fs.writeFileSync(
      path.join(work, "p1.json"),
      JSON.stringify({
        meta: { name: "p1", version: "1.0.0" },
        models: { alpha: { tier: "low" } },
        lanes: { main: { description: "from-p1", candidates: ["alpha"] } },
        commanderHints: ["p1-hint"],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(work, "p2.json"),
      JSON.stringify({
        meta: { name: "p2", version: "2.0.0" },
        models: { alpha: { tier: "mid" } },
        lanes: { main: { description: "from-p2" } },
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(work, "child.json"),
      JSON.stringify({ extends: ["p1.json", "p2.json"], timeoutMinutes: 42 }),
      "utf8"
    );

    const loadedFrom = [];
    const merged = loadConfigFileWithExtends(
      path.join(work, "child.json"),
      work,
      new Set(),
      loadedFrom
    );
    assert.equal(merged.meta.name, "p2");
    assert.equal(merged.models.alpha.tier, "mid");
    assert.equal(merged.lanes.main.description, "from-p2");
    assert.deepEqual(merged.lanes.main.candidates, ["alpha"]);
    assert.equal(merged.timeoutMinutes, 42);
    assert.deepEqual(loadedFrom, [
      path.join(work, "p1.json"),
      path.join(work, "p2.json"),
      path.join(work, "child.json"),
    ]);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("extends detects circular references with a clear error", () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "router-cycle-"));
  try {
    fs.writeFileSync(path.join(work, "a.json"), JSON.stringify({ extends: "b.json" }), "utf8");
    fs.writeFileSync(path.join(work, "b.json"), JSON.stringify({ extends: "a.json" }), "utf8");
    assert.throws(
      () => loadConfigFileWithExtends(path.join(work, "a.json"), work),
      /检测到配置文件 extends 循环引用/
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("parseArgs accumulates --preset and loadMergedConfig loads preset with home override", () => {
  const args = parseArgs([
    "--preset",
    "./presets/default.preset.json",
    "--preset",
    "custom.preset.json",
  ]);
  assert.deepEqual(args.presets, ["./presets/default.preset.json", "custom.preset.json"]);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "router-home-"));
  try {
    fs.writeFileSync(
      path.join(home, ".agent-router.json"),
      JSON.stringify({ timeoutMinutes: 45, disabledClis: ["qoder"] }),
      "utf8"
    );
    const repoRoot = path.resolve(__dirname, "..");
    const { cfg, loadedFrom } = loadMergedConfig(repoRoot, null, {
      presetPath: "./presets/default.preset.json",
      homeDir: home,
    });
    assert.equal(cfg.meta.name, "default-cn-multi-cli");
    assert.ok(cfg.lanes.main);
    assert.equal(cfg.timeoutMinutes, 45);
    assert.deepEqual(cfg.disabledClis, ["qoder"]);
    assert.ok(loadedFrom.some((f) => f.endsWith(path.join("presets", "default.preset.json"))));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("printLanes shows import guidance without preset and Active Preset/Commander Hints with preset", () => {
  const emptyOut = captureLogs(() => printLanes(frameworkCfg, ["framework"]));
  assert.match(emptyOut, /纯框架模式/);
  assert.match(emptyOut, /--preset \.\/presets\/default\.preset\.json/);
  assert.match(emptyOut, /npm run tui/);
  assert.match(emptyOut, /extends/);

  const presetOut = captureLogs(() => printLanes(defaultCfg, ["framework", "preset"]));
  assert.match(presetOut, /Active Preset: default-cn-multi-cli/);
  assert.match(presetOut, /Commander Hints:/);
  assert.match(presetOut, /常规 85% 编码与外部排错优先走 main/);
  assert.match(presetOut, /scout/);
  assert.match(presetOut, /flash-video/);
});

test("global cfg.cliPriority reorders candidates across platforms and overrides lane cliPriority", () => {
  const cfg = JSON.parse(JSON.stringify(defaultCfg));
  cfg.cliPriority = ["qoder", "codebuddy"];
  const { queue } = selectCandidates(
    cfg.lanes.main,
    cfg,
    { profile: "quality", attachments: [] },
    {}
  );
  assert.deepEqual(
    queue.map((c) => c.cli),
    ["qoder", "qoder", "codebuddy", "codearts", "doubao"]
  );
  assert.equal(queue[0].model, "DeepSeek-Flash");
  assert.deepEqual(
    queue.filter((c) => c.cli === "qoder").map((c) => c.logicalModel),
    ["deepseek-flash-1214", "minimax-m4"]
  );
  assert.deepEqual(
    queue.filter((c) => c.cli === "codebuddy").map((c) => c.logicalModel),
    ["deepseek-flash-1214"]
  );

  const expandCfg = {
    cliPriority: ["custom", "codebuddy"],
    defaultCliPriority: ["codebuddy", "qoder"],
    adapters: {
      codebuddy: { models: { alpha: "Alpha-CB" } },
      qoder: { models: { alpha: "Alpha-Q" } },
      custom: { models: { alpha: "Alpha-Custom" } },
    },
  };
  const laneCfg = { cliPriority: ["qoder", "codebuddy"], candidates: ["alpha"] };
  assert.deepEqual(
    expandLaneCandidates(laneCfg, expandCfg).map((c) => c.cli),
    ["custom", "codebuddy", "qoder"]
  );
});

test("cliPriority arbitration: --cli-priority > profile.poolPriority > global cfg.cliPriority", () => {
  const cfg = JSON.parse(JSON.stringify(defaultCfg));
  cfg.cliPriority = ["qoder", "codebuddy"];
  const drain = cfg.profiles["drain-codebuddy"];

  assert.deepEqual(
    resolveEffectivePlatformPriority(cfg, drain, { cliPriority: ["qoder"] }),
    ["qoder"]
  );
  assert.deepEqual(resolveEffectivePlatformPriority(cfg, drain, {}), [
    "codebuddy",
    "qoder",
    "codearts",
    "doubao",
    "codex",
  ]);
  assert.deepEqual(resolveEffectivePlatformPriority(cfg, cfg.profiles.quality, {}), [
    "qoder",
    "codebuddy",
  ]);
  assert.deepEqual(resolveEffectivePlatformPriority(cfg, {}, {}), [
    "qoder",
    "codebuddy",
  ]);

  const withOpts = selectCandidates(
    cfg.lanes.main,
    cfg,
    { profile: "drain-codebuddy", cliPriority: ["qoder", "codebuddy"], attachments: [] },
    {}
  );
  assert.equal(withOpts.queue[0].cli, "qoder");

  const profileWins = selectCandidates(
    cfg.lanes.main,
    cfg,
    { profile: "drain-codebuddy", attachments: [] },
    {}
  );
  assert.equal(profileWins.queue[0].cli, "codebuddy");

  const globalWins = selectCandidates(
    cfg.lanes.main,
    cfg,
    { profile: "quality", attachments: [] },
    {}
  );
  assert.equal(globalWins.queue[0].cli, "qoder");

  const emptyCfg = JSON.parse(JSON.stringify(defaultCfg));
  delete emptyCfg.defaultCliPriority;
  assert.deepEqual(resolveEffectivePlatformPriority(emptyCfg, emptyCfg.profiles.quality, {}), []);
});

test("cfg.cliPriority composes orthogonally with budget allowedTiers", () => {
  const cfg = JSON.parse(JSON.stringify(defaultCfg));
  cfg.cliPriority = ["qoder", "codebuddy"];
  const { queue } = selectCandidates(
    cfg.lanes.main,
    cfg,
    { profile: "budget", attachments: [] },
    {}
  );
  assert.ok(queue.every((c) => c.tier === "free" || c.tier === "low"));
  assert.deepEqual(queue.map((c) => c.cli), ["qoder", "codebuddy", "codearts", "doubao"]);
  assert.equal(queue[0].model, "DeepSeek-Flash");
  assert.ok(queue.every((c) => c.logicalModel !== "minimax-m4"));
});

test("parseArgs parses --cli-priority and accumulates deduped values across repeats", () => {
  const args = parseArgs([
    "--cli-priority",
    "qoder,codearts",
    "--cli-priority",
    "codebuddy,qoder",
  ]);
  assert.deepEqual(args.cliPriority, ["qoder", "codearts", "codebuddy"]);
  assert.throws(() => parseArgs(["--cli-priority"]), /缺少值/);
  assert.throws(() => parseArgs(["--cli-priority", " , "]), /缺少值/);
});

test("printLanes prints Global CLI Priority and prioritized chains when cfg.cliPriority is set", () => {
  const cfg = JSON.parse(JSON.stringify(defaultCfg));
  cfg.cliPriority = ["qoder", "codebuddy"];
  const out = captureLogs(() => printLanes(cfg, ["framework", "preset"]));
  assert.ok(out.includes("Global CLI Priority: qoder -> codebuddy"));
  assert.ok(out.includes("qoder:deepseek-flash-1214->DeepSeek-Flash[low]"));
  const lines = out.split("\n");
  const mainIdx = lines.findIndex((l) => /^\s*- main \(/.test(l));
  assert.ok(mainIdx >= 0);
  const chain = lines[mainIdx + 1];
  const qd = chain.indexOf("qoder:deepseek-flash-1214");
  const cb = chain.indexOf("codebuddy:deepseek-flash-1214");
  assert.ok(qd >= 0 && cb > qd);
  const plainOut = captureLogs(() => printLanes(defaultCfg, ["framework", "preset"]));
  assert.equal(plainOut.includes("Global CLI Priority:"), false);
});

test("T13 clampEffortToSupported clamps unsupported efforts for Doubao models and budget downgrade", () => {
  assert.equal(clampEffortToSupported("medium", ["low", "high", "max"]), "low");
  assert.equal(clampEffortToSupported("medium", ["low", "high", "xhigh"]), "low");
  assert.equal(clampEffortToSupported("xhigh", ["low", "medium", "high"]), "high");
  assert.equal(clampEffortToSupported("none", ["low", "high"]), "low");
  assert.equal(clampEffortToSupported("high", ["low", "high", "max"]), "high");
  assert.equal(clampEffortToSupported("high", undefined), "high");

  // glm-5.3-flash (catalog medium) -> low on doubao
  const flashExpanded = expandLaneCandidates(defaultCfg.lanes["flash-video"], defaultCfg);
  const doubaoGlm = flashExpanded.find(
    (c) => c.cli === "doubao" && c.logicalModel === "glm-5.3-flash"
  );
  assert.ok(doubaoGlm);
  assert.equal(doubaoGlm.model, "person-glm-5-3-flash-261111");
  assert.equal(resolveTuning(doubaoGlm, defaultCfg.profiles.quality, {}).effort, "low");

  // qwen3.8-flash in flash-video (override medium) -> low on doubao
  const doubaoQwen = flashExpanded.find(
    (c) => c.cli === "doubao" && c.logicalModel === "qwen3.8-flash"
  );
  assert.ok(doubaoQwen);
  assert.equal(resolveTuning(doubaoQwen, defaultCfg.profiles.quality, {}).effort, "low");

  // qwen4-max under budget downgrade (high -> medium -> low) on doubao
  const qwen4Resolved = resolveAdapterModel(
    "qwen4-max",
    defaultCfg.adapters.doubao,
    defaultCfg.models
  );
  assert.equal(
    resolveTuning(
      { cli: "doubao", ...qwen4Resolved },
      defaultCfg.profiles.budget,
      {}
    ).effort,
    "low"
  );

  // mimo-v2.6-pro with --effort xhigh -> high on doubao
  const multiExpanded = expandLaneCandidates(defaultCfg.lanes.multimodal, defaultCfg);
  const doubaoMimo = multiExpanded.find((c) => c.cli === "doubao");
  assert.ok(doubaoMimo);
  assert.equal(
    resolveTuning(doubaoMimo, defaultCfg.profiles.quality, { effortOverride: "xhigh" }).effort,
    "high"
  );
});

test("T13 buildAdapterCommand, drain-doubao, attachments filter, and pseudo-success for Doubao CLI", () => {
  const { queue: doubaoMain } = selectCandidates(
    defaultCfg.lanes.main,
    defaultCfg,
    { profile: "drain-doubao", attachments: [] },
    {}
  );
  assert.equal(doubaoMain[0].cli, "doubao");
  assert.equal(doubaoMain[0].model, "person-deepseek-v4-1-flash-261017");

  const cmd = buildAdapterCommand(
    doubaoMain[0],
    defaultCfg.adapters.doubao,
    { prompt: "RUN_DOUBAO", workDir: "/repo/wt", maxTurns: 25 },
    { attachments: [] },
    defaultCfg.profiles["drain-doubao"]
  );
  assert.equal(cmd.cmd, "doubao");
  assert.deepEqual(cmd.args, [
    "-C",
    "/repo/wt",
    "-p",
    "RUN_DOUBAO",
    "--model",
    "person-deepseek-v4-1-flash-261017",
    "--permission-mode",
    "always_allow",
    "--output-format",
    "json",
    "--effort",
    "high",
  ]);

  // Attachments filter excludes doubao (attachFlag is empty)
  const { queue: attachQueue } = selectCandidates(
    defaultCfg.lanes["flash-video"],
    defaultCfg,
    { profile: "drain-doubao", attachments: ["./clip.mp4"] },
    {}
  );
  assert.equal(attachQueue.some((c) => c.cli === "doubao"), false);

  // Pseudo-success catches Doubao JSON is_error:true and auth_unavailable
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["bad"]}',
        stderr: "",
      },
      presetCfg.adapters.doubao,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: "auth_unavailable: 无法连接身份验证服务，请运行 `doubao login` 后重试。",
        stderr: "",
      },
      presetCfg.adapters.doubao,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: '{"type":"result","subtype":"success","is_error":false,"result":{"type":"text","content":"OK"}}',
        stderr: "",
      },
      presetCfg.adapters.doubao,
      true
    ),
    false
  );
});

test("T14 buildAdapterCommand supports Pi @ attachments, OpenCode -f attachments and Claude headless args", () => {
  const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
  const profile = { downgradeEffort: false, capContext: "" };
  const absA = path.resolve("./a.md");
  const absB = path.resolve("./b.txt");

  const piCandidate = {
    cli: "pi",
    model: "github-copilot-auto/auto",
    tier: "low",
    reasoningEffort: "medium",
  };
  const piWithAttach = buildAdapterCommand(
    piCandidate,
    ADAPTER_PRESETS.pi,
    { prompt: "PI_PROMPT", workDir: "/repo/wt", maxTurns: 25 },
    { attachments: ["./a.md", "./b.txt"] },
    profile
  );
  assert.equal(piWithAttach.cmd, "pi");
  assert.deepEqual(piWithAttach.args, [
    "-p",
    "--mode",
    "json",
    "--model",
    "github-copilot-auto/auto",
    "--no-session",
    "--approve",
    "--thinking",
    "medium",
    "--",
    "@" + absA,
    "@" + absB,
    "PI_PROMPT",
  ]);
  const piNoAttach = buildAdapterCommand(
    piCandidate,
    ADAPTER_PRESETS.pi,
    { prompt: "PI_PROMPT", workDir: "/repo/wt", maxTurns: 25 },
    { attachments: [] },
    profile
  );
  assert.deepEqual(piNoAttach.args, [
    "-p",
    "--mode",
    "json",
    "--model",
    "github-copilot-auto/auto",
    "--no-session",
    "--approve",
    "--thinking",
    "medium",
    "PI_PROMPT",
  ]);
  assert.equal(piNoAttach.args.includes("--"), false);

  const opencodeCandidate = {
    cli: "opencode",
    model: "opencode/deepseek-v4.1-flash-free",
    tier: "free",
    reasoningEffort: "high",
  };
  const opencodeCmd = buildAdapterCommand(
    opencodeCandidate,
    ADAPTER_PRESETS.opencode,
    { prompt: "OC_PROMPT", workDir: "/repo/wt", maxTurns: 25 },
    { attachments: ["./a.md"] },
    profile
  );
  assert.equal(opencodeCmd.cmd, "opencode");
  assert.deepEqual(opencodeCmd.args, [
    "run",
    "--model",
    "opencode/deepseek-v4.1-flash-free",
    "--auto",
    "--format",
    "json",
    "-f",
    absA,
    "--",
    "OC_PROMPT",
  ]);
  assert.equal(ADAPTER_PRESETS.opencode.effortFlag, "");
  assert.equal(opencodeCmd.args.includes("--effort"), false);

  const claudeCandidate = {
    cli: "claude",
    model: "sonnet",
    tier: "mid",
    reasoningEffort: "medium",
  };
  const claudeCmd = buildAdapterCommand(
    claudeCandidate,
    ADAPTER_PRESETS.claude,
    { prompt: "CLAUDE_PROMPT", workDir: "/repo/wt", maxTurns: 30 },
    { attachments: [] },
    profile
  );
  assert.equal(claudeCmd.cmd, "claude");
  assert.deepEqual(claudeCmd.args, [
    "-p",
    "--model",
    "sonnet",
    "--permission-mode",
    "bypassPermissions",
    "--max-turns",
    "30",
    "--disallowedTools",
    "Bash(git commit:*),Bash(git push:*)",
    "--output-format",
    "json",
    "--effort",
    "medium",
    "CLAUDE_PROMPT",
  ]);
});

test("T14 isPseudoSuccessError catches Pi stopReason error, Claude is_error and OpenCode error event", () => {
  const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: JSON.stringify({
          type: "message_end",
          message: { stopReason: "error", errorMessage: "model_not_supported" },
        }),
        stderr: "",
      },
      ADAPTER_PRESETS.pi,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout:
          JSON.stringify({ type: "message_end", message: { stopReason: "stop" } }) +
          "\n" +
          JSON.stringify({ type: "agent_end", messages: [{ stopReason: "stop" }] }),
        stderr: "",
      },
      ADAPTER_PRESETS.pi,
      true
    ),
    false
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout:
          '{"type":"result","subtype":"success","is_error":true,"api_error_status":404,"result":"There\'s an issue with the selected model"}',
        stderr: "[claude-code:unrecognized_model]",
      },
      ADAPTER_PRESETS.claude,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout:
          '{"type":"error","error":{"type":"provider.no-route","message":"Model unavailable"}}',
        stderr: "",
      },
      ADAPTER_PRESETS.opencode,
      true
    ),
    true
  );
});

test("T15 buildAdapterCommand interpolates codex effortTemplate/attachments and agy headless args", () => {
  const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
  const profile = { downgradeEffort: false, capContext: "" };
  const vars = { prompt: "RUN_SPEC", workDir: "/repo/wt", maxTurns: 30 };

  // ① codex: effortTemplate -> ["-c", "model_reasoning_effort=medium"]
  const codexCandidate = {
    cli: "codex",
    model: "gpt-6.3-astra",
    tier: "high",
    reasoningEffort: "medium",
  };
  const codexRes = buildAdapterCommand(
    codexCandidate,
    ADAPTER_PRESETS.codex,
    vars,
    { attachments: [] },
    profile
  );
  assert.equal(codexRes.cmd, "codex");
  const tmplIdx = codexRes.args.indexOf("model_reasoning_effort=medium");
  assert.ok(tmplIdx >= 1, "effortTemplate value present");
  assert.equal(codexRes.args[tmplIdx - 1], "-c");
  assert.equal(codexRes.args.includes("high"), false, "must not emit raw -c high");
  for (const token of ["exec", "-C", "/repo/wt", "--skip-git-repo-check", "--ephemeral", "--json"]) {
    assert.ok(codexRes.args.includes(token), `codex args include ${token}`);
  }

  // codex with -i attachment inserts -- before positional prompt
  const absShot = path.resolve("./shot.png");
  const codexAttach = buildAdapterCommand(
    codexCandidate,
    ADAPTER_PRESETS.codex,
    vars,
    { attachments: ["./shot.png"] },
    profile
  );
  const attachIdx = codexAttach.args.indexOf("-i");
  assert.ok(attachIdx >= 0 && codexAttach.args[attachIdx + 1] === absShot);
  const dashIdx = codexAttach.args.lastIndexOf("--");
  assert.ok(dashIdx >= 0 && dashIdx > attachIdx);
  assert.equal(codexAttach.args[dashIdx + 1], vars.prompt);

  // adapter without effortTemplate is unaffected (raw effort passed through)
  const plainRes = buildAdapterCommand(
    { cli: "plain", model: "m", tier: "low", reasoningEffort: "medium" },
    { bin: "plain", baseArgs: [], effortFlag: "--effort", contextFlag: "", attachFlag: "", positionalPrompt: false },
    vars,
    { attachments: [] },
    profile
  );
  assert.deepEqual(plainRes.args, ["--effort", "medium"]);

  // ② agy: -p, --model, --dangerously-skip-permissions, --output-format json, --effort
  const agyCandidate = {
    cli: "agy",
    model: "gemini-4-hydrogen",
    tier: "mid",
    reasoningEffort: "high",
  };
  const agyRes = buildAdapterCommand(
    agyCandidate,
    ADAPTER_PRESETS.agy,
    { prompt: "RUN_AGY", workDir: "/repo/wt", maxTurns: 15 },
    { attachments: [] },
    profile
  );
  assert.equal(agyRes.cmd, "agy");
  assert.equal(agyRes.args[0], "-p");
  assert.equal(agyRes.args[1], "RUN_AGY");
  const agyModelIdx = agyRes.args.indexOf("--model");
  assert.ok(agyModelIdx >= 0 && agyRes.args[agyModelIdx + 1] === "gemini-4-hydrogen");
  assert.ok(agyRes.args.includes("--dangerously-skip-permissions"));
  const ofIdx = agyRes.args.indexOf("--output-format");
  assert.ok(ofIdx >= 0 && agyRes.args[ofIdx + 1] === "json");
  const agyEffortIdx = agyRes.args.indexOf("--effort");
  assert.ok(agyEffortIdx >= 0 && agyRes.args[agyEffortIdx + 1] === "high");
  assert.equal(agyRes.args.includes("RUN_SPEC"), false);
});

test("T15 isPseudoSuccessError detects codex turn.failed and agy ERROR/authentication required", () => {
  const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: '{"type":"turn.failed","error":{"message":"boom"}}',
        stderr: "",
      },
      ADAPTER_PRESETS.codex,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: '{"conversation_id":"","status":"ERROR","response":"","error":"invalid model selection"}',
        stderr: "",
      },
      ADAPTER_PRESETS.agy,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      { status: 0, stdout: "authentication required", stderr: "" },
      ADAPTER_PRESETS.agy,
      true
    ),
    true
  );
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout: '{"conversation_id":"c1","status":"SUCCESS","response":"done"}',
        stderr: "",
      },
      ADAPTER_PRESETS.agy,
      true
    ),
    false
  );
});
