"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");

const {
  deepMerge,
  resolveExtendsPath,
  loadConfigFileWithExtends,
  loadMergedConfig,
  printLanes,
  printHelp,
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

test("default config defines the 8 core lanes, 6 adapters, and 8 profiles", () => {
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
    "qodercn",
    "codearts",
    "doubao",
    "codex",
  ]);
  assert.deepEqual(Object.keys(defaultCfg.profiles), [
    "quality",
    "budget",
    "drain-codebuddy",
    "drain-qoder",
    "drain-qodercn",
    "drain-codearts",
    "drain-doubao",
    "drain-codex",
  ]);
  assert.deepEqual(defaultCfg.defaultCliPriority, [
    "codebuddy",
    "qoder",
    "qodercn",
    "codearts",
    "doubao",
    "codex",
  ]);
  assert.equal(defaultCfg.timeoutMinutes, 30);
  assert.equal(Object.keys(defaultCfg.models).length, 16);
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

test("drain-qodercn profile prioritizes qodercn candidates", () => {
  assert.ok(defaultCfg.profiles["drain-qodercn"], "drain-qodercn profile exists");
  assert.equal(defaultCfg.profiles["drain-qodercn"].description, "优先消耗 Qoder CN（国内版）积分池");
  const { queue, profile } = selectCandidates(
    defaultCfg.lanes.main,
    defaultCfg,
    { profile: "drain-qodercn", attachments: [] },
    {}
  );
  assert.equal(queue[0].cli, "qodercn");
  assert.equal(queue[0].model, "DeepSeek-Flash");
  assert.equal(profile.poolPriority[0], "qodercn");
  assert.equal(profile.poolPriority[1], "qoder");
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
  assert.deepEqual(queue.map((candidate) => candidate.cli), ["codearts", "qoder", "qodercn"]);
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
  assert.equal(res.args.includes("--context-window"), false);
});

test("buildAdapterCommand renders qodercn without --context-window", () => {
  assert.equal(defaultCfg.adapters.qodercn.bin, "qodercn");
  assert.equal(defaultCfg.adapters.qodercn.contextFlag, "");
  const candidate = {
    cli: "qodercn",
    model: "DeepSeek-Flash",
    tier: "low",
    reasoningEffort: "medium",
  };
  const res = buildAdapterCommand(
    candidate,
    defaultCfg.adapters.qodercn,
    { prompt: "RUN_QODERCN", workDir: "/repo/wt", maxTurns: 25 },
    { attachments: [] },
    defaultCfg.profiles.quality
  );
  assert.equal(res.cmd, "qodercn");
  assert.deepEqual(res.args, [
    "-p",
    "RUN_QODERCN",
    "-m",
    "DeepSeek-Flash",
    "-w",
    "/repo/wt",
    "--yolo",
    "--max-turns",
    "25",
    "--disallowed-tools",
    "Bash(git commit:*),Bash(git push:*)",
    "-o",
    "json",
    "--reasoning-effort",
    "medium",
  ]);
  assert.equal(res.args.includes("--context-window"), false);
  assert.equal(res.args.includes("200k"), false);

  const withCap = buildAdapterCommand(
    { ...candidate, contextWindow: "200k" },
    defaultCfg.adapters.qodercn,
    { prompt: "RUN_QODERCN", workDir: "/repo/wt", maxTurns: 25 },
    { attachments: [] },
    defaultCfg.profiles.budget
  );
  assert.equal(withCap.context, "200k");
  assert.equal(withCap.args.includes("--context-window"), false);
});

test("isPseudoSuccessError catches Qoder CN pricingUrl / error_code 112 / qodercli login", () => {
  const qoderCn403 =
    '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["inference.remoteChat.stream failed (403): {\\"pricingUrl\\":\\"https://qoder.com.cn/pricing?client=qoder\\"}"],"error_code":"112","error_message":"{\\"pricingUrl\\":\\"https://qoder.com.cn/pricing?client=qoder\\"}"}';
  for (const adapter of [presetCfg.adapters.qodercn, presetCfg.adapters.qoder]) {
    assert.equal(
      isPseudoSuccessError({ status: 0, stdout: qoderCn403, stderr: "" }, adapter, true),
      true
    );
    assert.equal(
      isPseudoSuccessError(
        { status: 0, stdout: "Not logged in. Run `qodercli login` to authenticate.", stderr: "" },
        adapter,
        true
      ),
      true
    );
    assert.equal(
      isPseudoSuccessError(
        { status: 0, stdout: '{"error_code":"112","pricingUrl":"https://qoder.com.cn/pricing"}', stderr: "" },
        adapter,
        true
      ),
      true
    );
    assert.equal(
      isPseudoSuccessError(
        {
          status: 0,
          stdout: '{"type":"result","subtype":"success","is_error":false,"result":"OK"}',
          stderr: "",
        },
        adapter,
        true
      ),
      false
    );
  }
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

test("buildPrompt injects lean-SPEC runtime guardrails and spec.template.md stays concise", () => {
  const prompt = buildPrompt("/repo/.specs/T1-demo.md", 25, {
    cli: "codebuddy",
    model: "deepseek-v4.1-flash",
  });
  assert.ok(prompt.includes("自行并发读取目标与只读参考源码"));
  assert.ok(prompt.includes("只读契约缺失或类型冲突立即停手"));
  assert.ok(prompt.includes("严禁篡改或删除测试断言"));

  const tplPath = path.join(
    __dirname,
    "..",
    "skills",
    "multi-cli-agent-router",
    "assets",
    "spec.template.md"
  );
  const tpl = fs.readFileSync(tplPath, "utf8");
  assert.ok(tpl.split(/\r?\n/).length <= 35, "spec.template.md should stay compact");
  assert.ok(tpl.includes("40–80 行"), "spec.template.md should declare lean length budget");
  assert.ok(!/Step-5|MiniMax-M4|1214/.test(tpl), "spec.template.md should stay model-neutral");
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
    assert.equal(fs.existsSync(path.join(homeDir, ".claude.json")), false);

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

test("resolveSpawnSpec on win32 wraps .cmd through ComSpec /d /s /c with windowsVerbatimArguments", () => {
  const args = ["-p", "hello & world", "100%"];
  const spec = resolveSpawnSpec("codebuddy", args, "win32", () => "C:\\bin\\codebuddy.cmd");
  assert.equal(spec.cmd, process.env.ComSpec || "cmd.exe");
  assert.equal(spec.shell, false);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    spec.args[3],
    `"${["C:\\bin\\codebuddy.cmd", "-p", '"hello & world"', '"100%%"'].join(" ")}"`
  );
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
    [
      "qoder",
      "qoder",
      "codebuddy",
      "codebuddy",
      "codebuddy",
      "qodercn",
      "doubao",
      "doubao",
      "qodercn",
      "doubao",
      "codearts",
    ]
  );
  assert.equal(queue[0].model, "DeepSeek-Flash");
  assert.deepEqual(
    queue.filter((c) => c.cli === "qoder").map((c) => c.logicalModel),
    ["deepseek-flash-1214", "minimax-m4"]
  );
  assert.deepEqual(
    queue.filter((c) => c.cli === "codebuddy").map((c) => c.logicalModel),
    ["deepseek-flash-1214", "kimi-k3.2-flash", "minimax-m4"]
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
    "qodercn",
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
  assert.deepEqual(queue.map((c) => c.cli), [
    "qoder",
    "codebuddy",
    "codebuddy",
    "qodercn",
    "doubao",
    "doubao",
    "codearts",
  ]);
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

  // kimi-k3.2-flash under budget downgrade (high -> medium -> low) on doubao
  const kimiResolved = resolveAdapterModel(
    "kimi-k3.2-flash",
    defaultCfg.adapters.doubao,
    defaultCfg.models
  );
  assert.equal(kimiResolved.model, "person-kimi-k3-2-flash");
  assert.equal(
    resolveTuning(
      { cli: "doubao", ...kimiResolved },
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
  assert.equal(doubaoMain[0].logicalModel, "deepseek-flash-1214");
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

test("T15 buildAdapterCommand interpolates codex effortTemplate and attachments", () => {
  const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
  const profile = { downgradeEffort: false, capContext: "" };
  const vars = { prompt: "RUN_SPEC", workDir: "/repo/wt", maxTurns: 30 };

  // codex: effortTemplate -> ["-c", "model_reasoning_effort=medium"]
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
});

test("T15 isPseudoSuccessError detects codex turn.failed", () => {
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
});

test("T21 clampEffortToSupported recognizes off for CommandCode supportedEfforts", () => {
  assert.equal(clampEffortToSupported("medium", ["off", "low", "high", "max"]), "low");
  assert.equal(clampEffortToSupported("xhigh", ["off", "low", "high", "max"]), "high");
  assert.equal(clampEffortToSupported("low", ["off", "high"]), "off");
  assert.equal(clampEffortToSupported("off", ["off", "low", "high", "max"]), "off");
});

test("T21 buildAdapterCommand renders CommandCode template and pseudo-success catches its errors", () => {
  const { ADAPTER_PRESETS } = require("../tools/lib/cli-probe.js");
  const profile = { downgradeEffort: false, capContext: "" };
  const vars = { prompt: "RUN_COMMANDCODE", workDir: "/repo/wt", maxTurns: 30 };
  const candidate = {
    cli: "commandcode",
    model: "deepseek/deepseek-v4.1-flash",
    tier: "high",
    reasoningEffort: "medium",
    supportedEfforts: ["off", "low", "high", "max"],
  };
  const built = buildAdapterCommand(
    candidate,
    ADAPTER_PRESETS.commandcode,
    vars,
    { attachments: [] },
    profile
  );
  assert.equal(built.cmd, "commandcode");
  assert.equal(built.effort, "low");
  assert.deepEqual(built.args, [
    "-p",
    "RUN_COMMANDCODE",
    "--model",
    "deepseek/deepseek-v4.1-flash",
    "--yolo",
    "-t",
    "--max-turns",
    "30",
    "--output-format",
    "json",
    "--no-session",
    "--skip-onboarding",
    "--no-auto-update",
    "--effort",
    "low",
  ]);

  for (const stdout of [
    "Authentication failed",
    '{"type":"result","subtype":"error","error":"boom"}',
    '{"type":"event","event":{"type":"run_error","message":"boom"}}',
    'unknown model "missing/model"',
  ]) {
    assert.equal(
      isPseudoSuccessError(
        { status: 0, stdout, stderr: "" },
        ADAPTER_PRESETS.commandcode,
        true
      ),
      true,
      `expected pseudo-success for ${stdout}`
    );
  }
  assert.equal(
    isPseudoSuccessError(
      {
        status: 0,
        stdout:
          'Reasoning effort set to low for DeepSeek V4.1 Flash (latest).\n' +
          '{"type":"result","subtype":"success","finalText":"OK"}',
        stderr: "",
      },
      ADAPTER_PRESETS.commandcode,
      true
    ),
    false
  );
});

test("T18 parseArgs parses --writable-paths, --ignore-paths, --post-verify and rejects missing values", () => {
  const args = parseArgs([
    "--writable-paths",
    "src/pkg_a, src/pkg_b",
    "--writable-paths",
    "src/pkg_b,tests/**",
    "--ignore-paths",
    "build/**,install/**",
    "--ignore-paths",
    "**/__pycache__/**",
    "--post-verify",
    "node a.js",
    "--post-verify",
    "node b.js",
  ]);
  assert.deepEqual(args.writablePaths, ["src/pkg_a", "src/pkg_b", "tests/**"]);
  assert.deepEqual(args.ignorePaths, ["build/**", "install/**", "**/__pycache__/**"]);
  assert.deepEqual(args.postVerify, ["node a.js", "node b.js"]);
  assert.throws(() => parseArgs(["--writable-paths"]), /参数 --writable-paths 缺少值/);
  assert.throws(
    () => parseArgs(["--writable-paths", "--lane", "main"]),
    /参数 --writable-paths 缺少值/
  );
  assert.throws(() => parseArgs(["--writable-paths", " , "]), /参数 --writable-paths 缺少值/);
  assert.throws(() => parseArgs(["--ignore-paths"]), /参数 --ignore-paths 缺少值/);
  assert.throws(
    () => parseArgs(["--ignore-paths", "--lane", "main"]),
    /参数 --ignore-paths 缺少值/
  );
  assert.throws(() => parseArgs(["--post-verify"]), /参数 --post-verify 缺少值/);
});

test("T18 normalizeRelPath, globToRegExp and matchesPathPattern cover globs and Windows paths", () => {
  assert.equal(normalizeRelPath(".\\src\\\\pkg_a\\node.py"), "src/pkg_a/node.py");
  assert.equal(normalizeRelPath("././a//b/"), "a/b");
  assert.equal(normalizeRelPath("src/pkg_a/"), "src/pkg_a");

  const re1 = globToRegExp("src/**");
  assert.ok(re1.test("src/a.cpp"));
  assert.ok(re1.test("src/a/b/c.py"));

  const re2 = globToRegExp("**/__pycache__/**");
  assert.ok(re2.test("__pycache__/x.pyc"));
  assert.ok(re2.test("pkg/sub/__pycache__/x.pyc"));

  const re3 = globToRegExp("**/*.pyc");
  assert.ok(re3.test("a.pyc"));
  assert.ok(re3.test("a/b.pyc"));
  assert.equal(re3.test("a/b.py"), false);

  const reQ = globToRegExp("src/pkg_?/file+.txt");
  assert.ok(reQ.test("src/pkg_a/file+.txt"));
  assert.equal(reQ.test("src/pkg_ab/file+.txt"), false);
  assert.equal(reQ.test("src/pkg_a/fileXtxt"), false);

  const reMeta = globToRegExp("a/(b)/[c]/d+e^f$g|h{i}.js");
  assert.ok(reMeta.test("a/(b)/[c]/d+e^f$g|h{i}.js"));
  assert.equal(reMeta.test("a/b/c/d+e^f$g|h{i}.js"), false);

  assert.ok(matchesPathPattern("src/pkg_a/node.py", "src/pkg_a"));
  assert.equal(matchesPathPattern("src/pkg_ab/node.py", "src/pkg_a"), false);
  assert.ok(matchesPathPattern("src\\pkg_a\\node.py", "src/pkg_a"));
  assert.ok(matchesPathPattern("src/pkg_a/node.py", "src/**"));
  assert.ok(matchesAnyPattern("build/a.o", DEFAULT_IGNORED_BUILD_PATHS));
  assert.ok(matchesAnyPattern("src/pkg/__pycache__/x.pyc", DEFAULT_IGNORED_BUILD_PATHS));
  assert.ok(matchesAnyPattern("compile_commands.json", DEFAULT_IGNORED_BUILD_PATHS));
  assert.equal(matchesAnyPattern("src/pkg_a/node.py", DEFAULT_IGNORED_BUILD_PATHS), false);
  assert.deepEqual(DEFAULT_IGNORED_BUILD_PATHS, [
    "build/**",
    "install/**",
    "log/**",
    "**/__pycache__/**",
    "**/*.pyc",
    ".pytest_cache/**",
    "compile_commands.json",
  ]);
});

test("T18 saveCooldown preserves all keys under multi-process concurrent writes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-cooldown-conc-"));
  const cooldownFile = path.join(dir, "cooldown.json");
  const dispatchPath = path.resolve(
    __dirname,
    "../skills/multi-cli-agent-router/scripts/dispatch.js"
  );
  try {
    const workers = 8;
    const results = await Promise.all(
      Array.from({ length: workers }, (_, idx) => {
        return new Promise((resolve) => {
          const child = spawn(
            process.execPath,
            [
              "-e",
              "require(process.argv[1]).saveCooldown(process.argv[2], process.argv[3], 60000)",
              dispatchPath,
              cooldownFile,
              `cli:key-${idx}`,
            ],
            { stdio: ["ignore", "pipe", "pipe"] }
          );
          let stderr = "";
          child.stderr.on("data", (d) => (stderr += d));
          child.on("close", (code) => resolve({ code, stderr }));
        });
      })
    );
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    const parsed = JSON.parse(fs.readFileSync(cooldownFile, "utf8"));
    for (let idx = 0; idx < workers; idx++) {
      const exp = parsed[`cli:key-${idx}`];
      assert.equal(typeof exp, "number", `missing key-${idx}`);
      assert.ok(exp > Date.now(), `key-${idx} expiry must be in the future`);
    }
    assert.equal(fs.existsSync(`${cooldownFile}.lock`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T18 collectGitChangedFiles, snapshotChangedFileStates and auditWritableScope handle real repos", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-scope-unit-"));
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
    fs.writeFileSync(path.join(dir, "base.txt"), "v1\n", "utf8");
    git(["add", "base.txt"]);
    git(["commit", "-m", "init"]);

    fs.mkdirSync(path.join(dir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(dir, "notes", "old.txt"), "old", "utf8");
    fs.mkdirSync(path.join(dir, "build"), { recursive: true });
    fs.writeFileSync(path.join(dir, "build", "a.o"), "obj", "utf8");

    const before = snapshotChangedFileStates(dir, ["build/**"]);
    assert.ok(before instanceof Map);
    assert.ok(before.has("notes/old.txt"));
    assert.equal(before.has("build/a.o"), false);

    const ignore = ["build/**", "**/__pycache__/**", "**/*.pyc"];
    fs.mkdirSync(path.join(dir, "src", "pkg_a"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src", "pkg", "__pycache__"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "pkg_a", "ok.py"), "print(1)\n", "utf8");
    fs.writeFileSync(path.join(dir, "src", "pkg", "__pycache__", "x.pyc"), "pyc", "utf8");
    fs.writeFileSync(path.join(dir, "src", "out.py"), "bad\n", "utf8");

    const all = collectGitChangedFiles(dir);
    assert.deepEqual(all, [
      "build/a.o",
      "notes/old.txt",
      "src/out.py",
      "src/pkg/__pycache__/x.pyc",
      "src/pkg_a/ok.py",
    ]);
    assert.deepEqual(collectGitChangedFiles(dir, ignore), [
      "notes/old.txt",
      "src/out.py",
      "src/pkg_a/ok.py",
    ]);

    const rawAudit = auditWritableScope(dir, ["src/pkg_a"], { ignorePaths: ignore });
    assert.equal(rawAudit.ok, false);
    assert.ok(rawAudit.ignoredFiles.includes("build/a.o"));
    assert.ok(rawAudit.ignoredFiles.includes("src/pkg/__pycache__/x.pyc"));
    assert.deepEqual(rawAudit.violations, ["notes/old.txt", "src/out.py"]);

    const audit1 = auditWritableScope(dir, ["src/pkg_a"], {
      ignorePaths: ignore,
      beforeStates: before,
    });
    assert.equal(audit1.ok, false);
    assert.deepEqual(audit1.auditedFiles, ["src/out.py", "src/pkg_a/ok.py"]);
    assert.deepEqual(audit1.violations, ["src/out.py"]);

    fs.writeFileSync(path.join(dir, "notes", "old.txt"), "changed", "utf8");
    const audit2 = auditWritableScope(dir, ["src/pkg_a", "src/out.py"], {
      ignorePaths: ignore,
      beforeStates: before,
    });
    assert.equal(audit2.ok, false);
    assert.deepEqual(audit2.violations, ["notes/old.txt"]);

    assert.deepEqual(auditWritableScope(dir, [], {}), {
      ok: true,
      auditedFiles: [],
      ignoredFiles: [],
      violations: [],
    });

    const nogit = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-scope-nogit-"));
    try {
      assert.equal(collectGitChangedFiles(nogit), null);
      assert.equal(snapshotChangedFileStates(nogit), null);
      assert.equal(auditWritableScope(nogit, ["src/**"]).ok, true);
    } finally {
      fs.rmSync(nogit, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function initT18E2ERepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-t18-e2e-"));
  const repo = path.join(root, "repo");
  const aux = path.join(root, "aux");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(aux, { recursive: true });
  const git = (args) =>
    spawnSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      shell: process.platform === "win32",
    });
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
  git(["add", "README.md"]);
  git(["commit", "-m", "init"]);
  return { root, repo, aux };
}

function makeT18FakeCli(aux, name, actions) {
  const scriptPath = path.join(aux, `${name}.js`);
  const lines = actions.map((a) => {
    const absExpr = `path.resolve(process.cwd(), ${JSON.stringify(a.file)})`;
    return `fs.mkdirSync(path.dirname(${absExpr}), { recursive: true }); fs.writeFileSync(${absExpr}, ${JSON.stringify(a.content || "x")}, "utf8");`;
  });
  fs.writeFileSync(
    scriptPath,
    `"use strict";\nconst fs = require("node:fs");\nconst path = require("node:path");\n${lines.join("\n")}\nprocess.exit(0);\n`,
    "utf8"
  );
  return scriptPath;
}

function writeT18Config(aux, adapterSpecs, hooks = {}) {
  const adapters = {};
  for (const spec of adapterSpecs) {
    adapters[spec.cli] = {
      bin: process.execPath,
      baseArgs: [spec.scriptPath],
      effortFlag: "",
      contextFlag: "",
      attachFlag: "",
      positionalPrompt: false,
      models: {
        [spec.model]: { tier: "low", reasoningEffort: "low", contextWindow: "200k" },
      },
    };
  }
  const configPath = path.join(aux, "router.config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        adapters,
        lanes: {
          main: {
            maxTurns: 10,
            candidates: adapterSpecs.map((s) => ({ cli: s.cli, model: s.model })),
          },
        },
        hooks: { preDispatch: [], postVerify: hooks.postVerify || [] },
      },
      null,
      2
    ),
    "utf8"
  );
  return configPath;
}

function runT18Dispatch(repo, aux, configPath, extraArgs = []) {
  const specPath = path.join(aux, "T18-spec.md");
  if (!fs.existsSync(specPath)) fs.writeFileSync(specPath, "# spec\n", "utf8");
  const dispatchPath = path.resolve(
    __dirname,
    "../skills/multi-cli-agent-router/scripts/dispatch.js"
  );
  const res = spawnSync(
    process.execPath,
    [
      dispatchPath,
      "--lane",
      "main",
      "--spec",
      specPath,
      "--dir",
      repo,
      "--config",
      configPath,
      "--no-cooldown",
      "--no-auto-trust",
      ...extraArgs,
    ],
    {
      cwd: repo,
      encoding: "utf8",
      shell: false,
      env: { ...process.env, USERPROFILE: aux, HOME: aux },
    }
  );
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

test("T18 E2E CLI: legal edits within --writable-paths exit 0", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const script = makeT18FakeCli(aux, "fake-ok", [
      { file: "src/pkg_a/node.py", content: "ok\n" },
    ]);
    const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const res = runT18Dispatch(repo, aux, cfg, ["--writable-paths", "src/pkg_a,src/pkg_b"]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.match(res.stderr, /\[Dispatch Summary\] SUCCESS/);
    assert.ok(fs.existsSync(path.join(repo, "src", "pkg_a", "node.py")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T18 E2E CLI: out-of-scope edit exits 26 without falling back to next candidate", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const first = makeT18FakeCli(aux, "fake-violation", [
      { file: "src/pkg_b/node.py", content: "bad\n" },
    ]);
    const second = makeT18FakeCli(aux, "fake-second", [
      { file: "second-ran.txt", content: "ran\n" },
    ]);
    const cfg = writeT18Config(aux, [
      { cli: "fake1", model: "m1", scriptPath: first },
      { cli: "fake2", model: "m2", scriptPath: second },
    ]);
    const res = runT18Dispatch(repo, aux, cfg, ["--writable-paths", "src/pkg_a"]);
    assert.equal(res.status, 26, `stderr=${res.stderr}`);
    assert.match(res.stderr, /\[Dispatch Scope Violation\] 检测到越界修改/);
    assert.match(res.stderr, /src\/pkg_b\/node\.py/);
    assert.match(res.stderr, /\[Dispatch Summary\] SCOPE_VIOLATION \(exit=26\)/);
    assert.equal(fs.existsSync(path.join(repo, "second-ran.txt")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T18 E2E CLI: --ignore-paths ignores build artifacts and pycache", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const script = makeT18FakeCli(aux, "fake-ignore", [
      { file: "src/pkg_a/ok.py", content: "ok\n" },
      { file: "build/a.o", content: "obj\n" },
      { file: "src/pkg/__pycache__/x.pyc", content: "pyc\n" },
    ]);
    const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const res = runT18Dispatch(repo, aux, cfg, [
      "--writable-paths",
      "src/pkg_a",
      "--ignore-paths",
      "build/**,**/__pycache__/**,**/*.pyc",
    ]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.match(res.stderr, /\[Dispatch Summary\] SUCCESS/);
    assert.ok(fs.existsSync(path.join(repo, "build", "a.o")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T18 E2E CLI: pre-existing unrelated dirty files are ignored, tampering them is flagged", () => {
  const clean = initT18E2ERepo();
  try {
    fs.mkdirSync(path.join(clean.repo, "notes"), { recursive: true });
    fs.writeFileSync(path.join(clean.repo, "notes", "dirty.txt"), "preexisting\n", "utf8");
    const script = makeT18FakeCli(clean.aux, "fake-legal", [
      { file: "src/pkg_a/ok.py", content: "ok\n" },
    ]);
    const cfg = writeT18Config(clean.aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const res = runT18Dispatch(clean.repo, clean.aux, cfg, ["--writable-paths", "src/pkg_a"]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.match(res.stderr, /\[Dispatch Summary\] SUCCESS/);
  } finally {
    fs.rmSync(clean.root, { recursive: true, force: true });
  }

  const tamper = initT18E2ERepo();
  try {
    fs.mkdirSync(path.join(tamper.repo, "notes"), { recursive: true });
    fs.writeFileSync(path.join(tamper.repo, "notes", "dirty.txt"), "preexisting\n", "utf8");
    const script = makeT18FakeCli(tamper.aux, "fake-tamper", [
      { file: "src/pkg_a/ok.py", content: "ok\n" },
      { file: "notes/dirty.txt", content: "tampered\n" },
    ]);
    const cfg = writeT18Config(tamper.aux, [
      { cli: "fake1", model: "m1", scriptPath: script },
    ]);
    const res = runT18Dispatch(tamper.repo, tamper.aux, cfg, ["--writable-paths", "src/pkg_a"]);
    assert.equal(res.status, 26, `stderr=${res.stderr}`);
    assert.match(res.stderr, /notes\/dirty\.txt/);
  } finally {
    fs.rmSync(tamper.root, { recursive: true, force: true });
  }
});

test("T18 E2E CLI: --post-verify success exits 0, failure exits 24, and works with --skip-hooks", () => {
  const quote = (p) => `"${p}"`;
  const runCase = ({ extraArgs, hookFail = false, expectedStatus, expectPattern }) => {
    const { root, repo, aux } = initT18E2ERepo();
    try {
      const script = makeT18FakeCli(aux, "fake-verify", [
        { file: "src/pkg_a/ok.py", content: "ok\n" },
      ]);
      const passScript = path.join(aux, "verify-pass.js");
      const failScript = path.join(aux, "verify-fail.js");
      fs.writeFileSync(passScript, "process.exit(0);\n", "utf8");
      fs.writeFileSync(failScript, "process.exit(3);\n", "utf8");
      const passCmd = `${quote(process.execPath)} ${quote(passScript)}`;
      const failCmd = `${quote(process.execPath)} ${quote(failScript)}`;
      const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: script }], {
        postVerify: hookFail ? [failCmd] : [],
      });
      const args = [
        "--writable-paths",
        "src/pkg_a",
        ...extraArgs({ passCmd, failCmd }),
      ];
      const res = runT18Dispatch(repo, aux, cfg, args);
      assert.equal(res.status, expectedStatus, `stdout=${res.stdout}\nstderr=${res.stderr}`);
      if (expectPattern) assert.match(res.stderr, expectPattern);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  runCase({
    extraArgs: ({ passCmd }) => ["--post-verify", passCmd],
    expectedStatus: 0,
    expectPattern: /\[Dispatch Summary\] SUCCESS/,
  });
  runCase({
    extraArgs: ({ failCmd }) => ["--post-verify", failCmd],
    expectedStatus: 24,
    expectPattern: /\[Dispatch Summary\] VERIFY_FAILED \(exit=24\)/,
  });
  runCase({
    extraArgs: ({ failCmd }) => ["--skip-hooks", "--post-verify", failCmd],
    expectedStatus: 24,
    expectPattern: /\[Dispatch Summary\] VERIFY_FAILED \(exit=24\)/,
  });
  runCase({
    hookFail: true,
    extraArgs: () => [],
    expectedStatus: 24,
    expectPattern: /\[Dispatch Summary\] VERIFY_FAILED \(exit=24\)/,
  });
  runCase({
    hookFail: true,
    extraArgs: () => ["--skip-hooks"],
    expectedStatus: 0,
    expectPattern: /\[Dispatch Summary\] SUCCESS/,
  });
});

test("dispatch --help and -h exit 0 and print usage and exit codes", () => {
  const dispatchPath = path.resolve(
    __dirname,
    "../skills/multi-cli-agent-router/scripts/dispatch.js"
  );
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["--no-default-ignore", "--scope-warn"]).noDefaultIgnore, true);
  assert.equal(parseArgs(["--scope-warn"]).scopeWarn, true);

  for (const flag of ["--help", "-h"]) {
    const res = spawnSync(process.execPath, [dispatchPath, flag], {
      encoding: "utf8",
      shell: false,
    });
    assert.equal(res.status, 0, `flag=${flag} stderr=${res.stderr}`);
    assert.match(res.stdout, /--writable-paths/);
    assert.match(res.stdout, /--scope-warn/);
    assert.match(res.stdout, /--batch/);
    assert.match(res.stdout, /26=SCOPE_VIOLATION/);
  }
});

test("resolveEffectiveIgnorePaths merges defaults, cfg.ignorePaths and opts.ignorePaths and respects --no-default-ignore", () => {
  assert.ok(DEFAULT_IGNORED_CLI_META_PATHS.includes(".codeartsdoer/**"));
  assert.ok(DEFAULT_IGNORED_CLI_META_PATHS.includes(".security/**"));
  assert.ok(DEFAULT_IGNORED_PATHS.includes("build/**"));
  assert.ok(DEFAULT_IGNORED_PATHS.includes(".codeartsdoer/**"));

  const merged = resolveEffectiveIgnorePaths(
    { ignorePaths: ["memory/**", ".codeartsdoer/**"] },
    { ignorePaths: ["tmp/**"] }
  );
  assert.ok(merged.includes("build/**"));
  assert.ok(merged.includes(".codeartsdoer/**"));
  assert.ok(merged.includes("memory/**"));
  assert.ok(merged.includes("tmp/**"));
  assert.equal(
    merged.filter((p) => p === ".codeartsdoer/**").length,
    1,
    "deduped"
  );

  const customOnly = resolveEffectiveIgnorePaths(
    { ignorePaths: ["memory/**"] },
    { noDefaultIgnore: true, ignorePaths: ["tmp/**"] }
  );
  assert.deepEqual(customOnly, ["memory/**", "tmp/**"]);
});

test("E2E CLI: default ignore skips CLI metadata dirs (.codeartsdoer/.security) and --scope-warn downgrades violation", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const metaScript = makeT18FakeCli(aux, "fake-meta", [
      { file: "src/pkg_a/ok.py", content: "ok\n" },
      { file: ".codeartsdoer/mem-exp-config.json", content: "{}\n" },
      { file: ".security/scan-config.json", content: "{}\n" },
    ]);
    const cfg1 = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: metaScript }]);
    const res1 = runT18Dispatch(repo, aux, cfg1, ["--writable-paths", "src/pkg_a"]);
    assert.equal(res1.status, 0, `stderr=${res1.stderr}`);
    assert.match(res1.stderr, /\[Dispatch Summary\] SUCCESS/);

    // With --no-default-ignore, .codeartsdoer triggers SCOPE_VIOLATION (26)
    const metaScript2 = makeT18FakeCli(aux, "fake-meta2", [
      { file: ".codeartsdoer/new.json", content: "{}\n" },
    ]);
    const cfg2 = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: metaScript2 }]);
    const res2 = runT18Dispatch(repo, aux, cfg2, [
      "--writable-paths",
      "src/pkg_a",
      "--no-default-ignore",
    ]);
    assert.equal(res2.status, 26, `stderr=${res2.stderr}`);
    assert.match(res2.stderr, /SCOPE_VIOLATION/);

    // With --scope-warn, out-of-scope write logs warning and exits 0
    const warnScript = makeT18FakeCli(aux, "fake-warn", [
      { file: "src/pkg_a/a.py", content: "a\n" },
      { file: "memory/notes.md", content: "note\n" },
    ]);
    const cfg3 = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: warnScript }]);
    const res3 = runT18Dispatch(repo, aux, cfg3, [
      "--writable-paths",
      "src/pkg_a",
      "--scope-warn",
    ]);
    assert.equal(res3.status, 0, `stderr=${res3.stderr}`);
    assert.match(res3.stderr, /\[Dispatch Scope Warning\]/);
    assert.match(res3.stderr, /目标内已改\(1\): src\/pkg_a\/a\.py/);
    assert.match(res3.stderr, /ScopeWarn=memory\/notes\.md/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T23: offload policy, free-tier priority, stream args/speed/async runner, --prompt
// ---------------------------------------------------------------------------

const T23_DISPATCH = require("../skills/multi-cli-agent-router/scripts/dispatch.js");

test("T23 offload policy constants, clamping and printLanes policy line", () => {
  assert.equal(T23_DISPATCH.MIN_OFFLOAD_LINE_THRESHOLD, 300);
  assert.equal(T23_DISPATCH.DEFAULT_OFFLOAD_LINE_THRESHOLD, 500);
  assert.equal(T23_DISPATCH.resolveOffloadPolicy({}).lineThreshold, 500);
  assert.equal(T23_DISPATCH.resolveOffloadPolicy({ offloadLineThreshold: 120 }).lineThreshold, 300);
  assert.equal(T23_DISPATCH.resolveOffloadPolicy({ offloadLineThreshold: 0 }).lineThreshold, 300);
  assert.equal(T23_DISPATCH.resolveOffloadPolicy({ offloadLineThreshold: 120 }).offloadLineThreshold, 300);
  assert.equal(T23_DISPATCH.resolveOffloadPolicy({ offloadLineThreshold: 800 }).lineThreshold, 800);
  const policy = T23_DISPATCH.resolveOffloadPolicy({});
  assert.equal(policy.scoutReadLinesThreshold, 3000);
  assert.equal(policy.scoutReadFilesThreshold, 5);

  const presetRaw = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../presets/default.preset.json"), "utf8")
  );
  assert.equal(presetRaw.lanes.scout.readOnly, true);
  assert.equal(presetRaw.adapters.codebuddy.streamOutputFormat, "stream-json");
  assert.equal(presetRaw.adapters.doubao.streamOutputFormat, "stream-json");
  assert.equal(presetRaw.adapters.qoder.streamOutputFormat, "stream-json");
  assert.equal(presetRaw.adapters.qodercn.streamOutputFormat, "stream-json");
  assert.ok(presetRaw.adapters.codebuddy.baseArgs.includes("json"));
  assert.ok(presetRaw.adapters.doubao.baseArgs.includes("json"));

  const out = captureLogs(() => printLanes(defaultCfg, ["framework", "preset"]));
  assert.ok(
    out.includes("Offload Policy: code >= 500 lines (min 300) | scout read >= 3000 lines or >= 5 files")
  );
});

test("T23 selectCandidates free tier survives global cliPriority unless explicitly overridden", () => {
  const cfg = {
    defaultProfile: "quality",
    cliPriority: ["paidcli", "freecli"],
    adapters: {
      paidcli: { models: { paid: "paid-1" } },
      freecli: { models: { freeM: "free-1", paid2: "paid-2" } },
    },
    models: {
      paid: { tier: "low", reasoningEffort: "low", contextWindow: "200k" },
      paid2: { tier: "mid", reasoningEffort: "low", contextWindow: "200k" },
      freeM: { tier: "free", reasoningEffort: "low", contextWindow: "200k" },
    },
    profiles: {
      quality: { poolPriority: [], allowedTiers: [], downgradeEffort: false, capContext: "" },
      drain: { poolPriority: ["paidcli"], allowedTiers: [], downgradeEffort: false, capContext: "" },
    },
  };
  const lane = { cliPriority: ["paidcli", "freecli"], candidates: ["paid", "freeM"] };
  const q1 = selectCandidates(lane, cfg, { attachments: [] }, {}).queue;
  assert.equal(q1[0].tier, "free");
  assert.equal(q1[0].cli, "freecli");

  const lane2 = {
    candidates: [
      { cli: "paidcli", model: "paid" },
      { cli: "freecli", model: "paid2" },
      { cli: "freecli", model: "freeM" },
    ],
  };
  const q2 = selectCandidates(lane2, cfg, { attachments: [] }, {}).queue;
  assert.deepEqual(q2.map((c) => `${c.cli}:${c.model}`), [
    "freecli:free-1",
    "paidcli:paid-1",
    "freecli:paid-2",
  ]);

  const qExplicit = selectCandidates(lane, cfg, { attachments: [], cliPriority: ["paidcli"] }, {}).queue;
  assert.equal(qExplicit[0].cli, "paidcli");
  const qDrain = selectCandidates(lane, cfg, { attachments: [], profile: "drain" }, {}).queue;
  assert.equal(qDrain[0].cli, "paidcli");
  const qCli = selectCandidates(lane, cfg, { attachments: [], cliFilter: "paidcli" }, {}).queue;
  assert.ok(qCli.every((c) => c.cli === "paidcli"));
});

test("T23 parseArgs --prompt/--no-progress and buildPrompt readOnly/promptText variants", () => {
  const parsed = parseArgs(["--lane", "scout", "--prompt", "定位 foo 定义", "--no-progress"]);
  assert.equal(parsed.prompt, "定位 foo 定义");
  assert.equal(parsed.noProgress, true);
  assert.throws(() => parseArgs(["--prompt"]), /缺少值/);

  const cand = { cli: "codebuddy", model: "hy4.1-flash", logicalModel: "hy4.1-flash-free" };
  const ro = buildPrompt("/repo/.specs/a.md", 15, cand, { readOnly: true });
  assert.equal(/[\r\n]/.test(ro), false);
  assert.ok(ro.includes("文件路径:行号"));
  assert.ok(ro.includes("压缩结论"));
  assert.ok(ro.includes("codebuddy:hy4.1-flash-free->hy4.1-flash"));
  assert.ok(ro.includes("严禁"));

  const direct = buildPrompt(null, 15, cand, { promptText: "查找 main 入口", readOnly: true });
  assert.ok(direct.includes("查找 main 入口"));
  assert.ok(!direct.includes("null"));
  const normal3 = buildPrompt("/repo/.specs/a.md", 15, cand);
  assert.ok(normal3.includes("/repo/.specs/a.md"));
});

test("T23 resolveRuntimeStreamArgs replaces json flags and injects streamExtraArgs when progress enabled", () => {
  const adapter = { streamOutputFormat: "stream-json" };
  assert.deepEqual(
    T23_DISPATCH.resolveRuntimeStreamArgs(
      ["-p", "x", "--output-format", "json", "-o", "json", "--output-format", "text"],
      adapter,
      {}
    ),
    ["-p", "x", "--output-format", "stream-json", "-o", "stream-json", "--output-format", "text"]
  );
  assert.deepEqual(
    T23_DISPATCH.resolveRuntimeStreamArgs(
      ["-p", "--model", "sonnet", "--output-format", "json", "do task"],
      { streamOutputFormat: "stream-json", streamExtraArgs: ["--verbose"] },
      {}
    ),
    ["-p", "--model", "sonnet", "--output-format", "stream-json", "--verbose", "do task"]
  );
  assert.deepEqual(
    T23_DISPATCH.resolveRuntimeStreamArgs(
      ["-p", "--verbose", "--output-format", "json", "do task"],
      { streamOutputFormat: "stream-json", streamExtraArgs: ["--verbose"] },
      {}
    ),
    ["-p", "--verbose", "--output-format", "stream-json", "do task"]
  );
  assert.deepEqual(
    T23_DISPATCH.resolveRuntimeStreamArgs(["--output-format", "json"], adapter, { noProgress: true }),
    ["--output-format", "json"]
  );
  assert.deepEqual(
    T23_DISPATCH.resolveRuntimeStreamArgs(["-o", "json"], adapter, { dryRun: true }),
    ["-o", "json"]
  );
  assert.deepEqual(
    T23_DISPATCH.resolveRuntimeStreamArgs(["--output-format", "json"], {}, {}),
    ["--output-format", "json"]
  );
});

test("T23 extractStreamMetrics handles all specified multi-CLI event formats", () => {
  const cases = [
    [{ type: "usage_update", usage: { input_tokens: 10, output_tokens: 20 } }, 10, 20],
    [
      {
        type: "system",
        subtype: "usage_update",
        _meta: {
          "codebuddy.ai/sessionCost": {
            total: { usage: { inputTokens: 1000, outputTokens: 45 } },
          },
        },
      },
      1000,
      45,
    ],
    [
      {
        type: "system",
        subtype: "usage_update",
        _messageId: "msg-cb-1",
        _meta: {
          "codebuddy.ai/turnUsage": {
            stage: { messageId: "msg-cb-1" },
            total: { usage: { input_tokens: 500, output_tokens: 20 } },
          },
        },
      },
      500,
      20,
    ],
    [{ type: "assistant", message: { usage: { input_tokens: 11, output_tokens: 21 } } }, 11, 21],
    [{ type: "result", usage: { input_tokens: 12, output_tokens: 22 }, num_turns: 3 }, 12, 22],
    [
      {
        type: "result",
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: { "hy4.1-flash": { inputTokens: 120, outputTokens: 34 } },
      },
      120,
      34,
    ],
    [{ type: "assistant", message: { usage: { inputTokens: 13, outputTokens: 23 } } }, 13, 23],
    [{ type: "result", result: { usage: { input_tokens: 14, output_tokens: 24 } } }, 14, 24],
    [{ type: "step_finish", part: { tokens: { input: 15, output: 25 } } }, 15, 25],
    [{ type: "turn.completed", usage: { input_tokens: 16, output_tokens: 26 } }, 16, 26],
    [{ type: "message_end", message: { usage: { input: 17, output: 27 } } }, 17, 27],
    [
      {
        type: "agent_end",
        messages: [
          { role: "assistant", usage: { input: 5, output: 8 } },
          { role: "assistant", usage: { input: 13, output: 20 } },
        ],
      },
      18,
      28,
    ],
  ];
  for (const [ev, inp, out] of cases) {
    const m = T23_DISPATCH.extractStreamMetrics(ev);
    assert.ok(m, JSON.stringify(ev));
    assert.equal(m.inputTokens, inp);
    assert.equal(m.outputTokens, out);
  }
  const delta = T23_DISPATCH.extractStreamMetrics({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "你好" } },
  });
  assert.equal(delta.text, "你好");
  const thinkingDelta = T23_DISPATCH.extractStreamMetrics({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "step1" } },
  });
  assert.equal(thinkingDelta.text, "step1");
  const jsonDelta = T23_DISPATCH.extractStreamMetrics({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"a\":1}" } },
  });
  assert.equal(jsonDelta.text, "{\"a\":1}");
  const codeartsPart = T23_DISPATCH.extractStreamMetrics({
    type: "text",
    part: { id: "prt_1", type: "text", text: "CodeArts output" },
  });
  assert.equal(codeartsPart.text, "CodeArts output");
  const codexItem = T23_DISPATCH.extractStreamMetrics({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text: "Codex reply" },
  });
  assert.equal(codexItem.text, "Codex reply");
  const codexCmd = T23_DISPATCH.extractStreamMetrics({
    type: "item.completed",
    item: { id: "item_2", type: "command_execution", text: "ignored stdout" },
  });
  assert.equal(codexCmd, null);
  const piDelta = T23_DISPATCH.extractStreamMetrics({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "Pi chunk" },
  });
  assert.equal(piDelta.text, "Pi chunk");
  const toolBlock = T23_DISPATCH.extractStreamMetrics({
    type: "assistant",
    message: {
      id: "m-tool",
      content: [
        { type: "thinking", thinking: "think" },
        { type: "tool_use", name: "Write", input: { path: "a.js", content: "console.log(1);" } },
      ],
    },
  });
  assert.ok(toolBlock.text.includes("think"));
  assert.ok(toolBlock.text.includes("console.log(1);"));
  const res = T23_DISPATCH.extractStreamMetrics({
    type: "result",
    usage: { output_tokens: 30 },
    num_turns: 4,
  });
  assert.equal(res.turns, 4);
  assert.equal(T23_DISPATCH.extractStreamMetrics("not json"), null);
  assert.equal(T23_DISPATCH.extractStreamMetrics({ type: "ping" }), null);
});

test("T23 estimateTokensFromText weights CJK higher than ASCII and respects custom charsPerToken", () => {
  assert.equal(T23_DISPATCH.estimateTokensFromText(""), 0);
  assert.equal(T23_DISPATCH.estimateTokensFromText("abcd".repeat(20)), 20);
  assert.equal(T23_DISPATCH.estimateTokensFromText("中文测试中文测试中文测试"), 8); // 12 / 1.5
  assert.equal(T23_DISPATCH.estimateTokensFromText("中文测试中文测试中文测试", 4), 3);
});

test("T23 createSpeedTracker computes measured token/s, estimated ~token/s, pending/none without B/s, and deduplicates", () => {
  let now = 10000;
  const measured = T23_DISPATCH.createSpeedTracker({
    startMs: now,
    now: () => now,
    noProgress: true,
  });
  const line =
    JSON.stringify({ type: "assistant", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 600 } } }) +
    "\n";
  const raw = Buffer.from(line, "utf8");
  measured.push(raw.subarray(0, 19));
  assert.equal(measured.snapshot().speedLabel, "-- token/s");
  assert.equal(measured.snapshot().speedMode, "pending");
  now += 10000;
  measured.push(raw.subarray(19));
  // Same messageId usage from turnUsage + message_delta must NOT double-count
  measured.push(
    JSON.stringify({
      type: "stream_event",
      _messageId: "m1",
      event: { type: "message_delta", usage: { input_tokens: 100, output_tokens: 600 } },
    }) + "\n"
  );
  const s1 = measured.finish();
  assert.equal(s1.inputTokens, 100);
  assert.equal(s1.outputTokens, 600);
  assert.equal(s1.tokensPerSec, 60);
  assert.equal(s1.speedLabel, "60.0 token/s");
  assert.equal(s1.speedMode, "measured");

  let t2 = 0;
  const est = T23_DISPATCH.createSpeedTracker({ startMs: 0, now: () => t2, noProgress: true });
  est.push(JSON.stringify({ type: "stream_event", message_id: "dm1", event: { delta: "abcd".repeat(20) } }) + "\n");
  // Assistant message for same turn with tool_use payload should take max(delta, block) without double-counting delta
  est.push(
    JSON.stringify({
      type: "assistant",
      uuid: "u-dm1",
      message: {
        id: "dm1",
        content: [
          { type: "text", text: "abcd".repeat(20) },
          { type: "tool_use", name: "Write", input: { code: "x".repeat(80) } },
        ],
      },
    }) + "\n"
  );
  // Second turn must accumulate (not Math.max)
  est.push(
    JSON.stringify({
      type: "assistant",
      uuid: "u-dm2",
      message: { id: "dm2", content: [{ type: "thinking", thinking: "你好世界你好" }] },
    }) + "\n"
  );
  t2 = 2000;
  const s2 = est.finish();
  assert.equal(s2.outputTokens, 0);
  assert.ok(s2.estOutputTokens > 40, `expected >40 est tokens, got ${s2.estOutputTokens}`);
  assert.match(s2.speedLabel, /^~[\d.]+ token\/s$/);
  assert.equal(s2.speedMode, "estimated");

  // QoderCN-style split assistant blocks (thinking + text with same message.id, distinct uuid, usage=0)
  const qoderTracker = T23_DISPATCH.createSpeedTracker({ startMs: 0, now: () => 1000, noProgress: true });
  qoderTracker.push(
    JSON.stringify({
      type: "assistant",
      uuid: "q-1",
      message: { id: "chatcmpl-1", content: [{ type: "thinking", thinking: "a".repeat(40) }], usage: { output_tokens: 0 } },
    }) + "\n"
  );
  qoderTracker.push(
    JSON.stringify({
      type: "assistant",
      uuid: "q-2",
      message: { id: "chatcmpl-1", content: [{ type: "text", text: "b".repeat(40) }], usage: { output_tokens: 0 } },
    }) + "\n"
  );
  qoderTracker.push(JSON.stringify({ type: "result", uuid: "q-3", usage: { output_tokens: 0 }, result: "ok" }) + "\n");
  const sq = qoderTracker.finish();
  assert.equal(sq.outputTokens, 0);
  assert.equal(sq.estOutputTokens, 20);
  assert.equal(sq.speedLabel, "~20.0 token/s");
  assert.equal(sq.speedMode, "estimated");

  // Plain non-json output never falls back to B/s
  const emptyTracker = T23_DISPATCH.createSpeedTracker({
    startMs: 0,
    now: () => 1000,
    noProgress: true,
  });
  emptyTracker.push("plain non-json line\n");
  assert.equal(emptyTracker.snapshot().speedLabel, "-- token/s");
  assert.equal(emptyTracker.snapshot().speedMode, "pending");
  const sEmpty = emptyTracker.finish();
  assert.equal(sEmpty.speedLabel, "0.0 token/s");
  assert.equal(sEmpty.speedMode, "none");
  assert.ok(!sEmpty.speedLabel.includes("B/s"));

  const writes = [];
  let t3 = 0;
  const prog = T23_DISPATCH.createSpeedTracker({
    startMs: 0,
    now: () => t3,
    isTTY: false,
    writeProgress: (s) => writes.push(s),
  });
  prog.push(JSON.stringify({ type: "stream_event", event: { delta: "hello" } }) + "\n");
  t3 = 5000;
  prog.push(JSON.stringify({ type: "stream_event", event: { delta: " world" } }) + "\n");
  assert.equal(writes.length, 1);
  assert.ok(writes[0].includes("[Dispatch Progress]"));
  assert.ok(writes[0].includes("token/s"));
  assert.ok(writes[0].includes("OutTokens=~"));
  t3 = 10000;
  prog.push("\n");
  assert.equal(writes.length, 2);

  const ttyWrites = [];
  let t4 = 0;
  const tty = T23_DISPATCH.createSpeedTracker({
    startMs: 0,
    now: () => t4,
    isTTY: true,
    writeProgress: (s) => ttyWrites.push(s),
  });
  tty.push(JSON.stringify({ type: "stream_event", event: { delta: "hi" } }) + "\n");
  t4 = 1500;
  tty.tick();
  tty.finish();
  assert.ok(ttyWrites.some((w) => w.startsWith("\r")));
  assert.equal(ttyWrites[ttyWrites.length - 1], "\n");

  const quietWrites = [];
  const quiet = T23_DISPATCH.createSpeedTracker({
    isTTY: true,
    noProgress: true,
    writeProgress: (s) => quietWrites.push(s),
  });
  quiet.push("{\"type\":\"result\"}\n");
  quiet.tick(true);
  quiet.finish();
  assert.deepEqual(quietWrites, []);
});

test("T23 runAdapterAsync streams output and returns ETIMEDOUT on timeout", async () => {
  const tracker = T23_DISPATCH.createSpeedTracker({ noProgress: true });
  const ok = await T23_DISPATCH.runAdapterAsync(
    {
      cmd: process.execPath,
      args: [
        "-e",
        "console.log(JSON.stringify({type:'result',usage:{input_tokens:4,output_tokens:80},num_turns:1}));",
      ],
      shell: false,
    },
    { timeoutMs: 10000, onStdout: (text) => tracker.push(text) }
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.error, undefined);
  const stats = tracker.finish();
  assert.equal(stats.outputTokens, 80);
  assert.match(stats.speedLabel, / token\/s$/);

  const to = await T23_DISPATCH.runAdapterAsync(
    { cmd: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"], shell: false },
    { timeoutMs: 500 }
  );
  assert.ok(to.error, "expected timeout error");
  assert.equal(to.error.code, "ETIMEDOUT");
  assert.notEqual(to.status, 0);
});

test("T23 E2E CLI: --prompt without --spec streams speed summary/metrics and missing both exits 1", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const scriptPath = path.join(aux, "stream-fake.js");
    fs.writeFileSync(
      scriptPath,
      [
        '"use strict";',
        'if (!process.argv.includes("stream-json")) process.exit(7);',
        'console.log(JSON.stringify({ type: "result", usage: { input_tokens: 5, output_tokens: 100 }, num_turns: 2 }));',
        'process.exit(0);',
      ].join("\n"),
      "utf8"
    );
    const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath }]);
    const rawCfg = JSON.parse(fs.readFileSync(cfg, "utf8"));
    rawCfg.adapters.fake1.streamOutputFormat = "stream-json";
    rawCfg.adapters.fake1.baseArgs = [scriptPath, "--output-format", "json"];
    fs.writeFileSync(cfg, JSON.stringify(rawCfg, null, 2), "utf8");

    const dispatchPath = path.resolve(
      __dirname,
      "../skills/multi-cli-agent-router/scripts/dispatch.js"
    );
    const baseArgs = [
      dispatchPath,
      "--lane",
      "main",
      "--dir",
      repo,
      "--config",
      cfg,
      "--no-cooldown",
      "--no-auto-trust",
    ];
    const env = { ...process.env, USERPROFILE: aux, HOME: aux };
    const missing = spawnSync(process.execPath, baseArgs, { cwd: repo, env, encoding: "utf8", shell: false });
    assert.equal(missing.status, 1, missing.stderr);

    const ok = spawnSync(process.execPath, [...baseArgs, "--prompt", "直接执行轻量任务"], {
      cwd: repo,
      env,
      encoding: "utf8",
      shell: false,
    });
    assert.equal(ok.status, 0, `stdout=${ok.stdout}\nstderr=${ok.stderr}`);
    assert.match(ok.stderr, /\[Dispatch Summary\] SUCCESS/);
    assert.match(ok.stderr, /OutTokens=100 \| Speed=[\d.]+ token\/s/);

    const metricLines = fs
      .readFileSync(path.join(aux, ".agent-router-metrics.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    const lastMetric = JSON.parse(metricLines[metricLines.length - 1]);
    assert.equal(lastMetric.inputTokens, 5);
    assert.equal(lastMetric.outputTokens, 100);
    assert.equal(lastMetric.turns, 2);
    assert.ok(lastMetric.tokensPerSec > 0);
    assert.ok(lastMetric.speedLabel.endsWith(" token/s"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T27: fault isolation, prompt-cache protection, shared workspace lock
// ---------------------------------------------------------------------------

function waitChildSpawn(child) {
  return new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}

test("T27 writablePatternsOverlap detects exact, ancestor, descendant and glob overlaps", () => {
  assert.equal(writablePatternsOverlap(["src/pkg_a"], ["src/pkg_a"]), true);
  assert.equal(writablePatternsOverlap(["src/pkg_a"], ["src/pkg_a/a.js"]), true);
  assert.equal(writablePatternsOverlap(["src/pkg_a/**"], ["src/pkg_a"]), true);
  assert.equal(writablePatternsOverlap(["src/**"], ["src/pkg_a/a.js"]), true);
  assert.equal(writablePatternsOverlap(["src/**/*.js"], ["src/a.js"]), true);
  assert.equal(writablePatternsOverlap(["src/pkg_a"], ["src/pkg_b"]), false);
  assert.equal(writablePatternsOverlap(["src/**"], ["tests/**"]), false);
  assert.equal(writablePatternsOverlap(["src/pkg_a/file.js"], ["src/pkg_a/other.js"]), false);
  assert.equal(writablePatternsOverlap([], ["src"]), false);
  assert.equal(writablePatternsOverlap(["src", "docs"], ["tests", "src/a"]), true);
});

test("T27 workspace sessions expose live siblings, prune dead PIDs and unregister cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t27-workspace-sessions-"));
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    stdio: "ignore",
  });
  try {
    await waitChildSpawn(sleeper);
    const sibId = registerWorkspaceSession(dir, ["src/pkg_a"], {
      pid: sleeper.pid,
      id: "t27-sib",
    });
    assert.equal(sibId, "t27-sib");
    assert.deepEqual(getSiblingActiveWritablePaths(dir), ["src/pkg_a"]);

    const ownId = registerWorkspaceSession(dir, ["src/pkg_b"]);
    assert.deepEqual(getSiblingActiveWritablePaths(dir), ["src/pkg_a"]);
    assert.deepEqual(
      getSiblingActiveWritablePaths(dir, { includeSelf: true }).sort(),
      ["src/pkg_a", "src/pkg_b"]
    );

    // Dead PID entries are pruned on read and never surface as active siblings.
    registerWorkspaceSession(dir, ["src/dead"], { pid: 2147483646, id: "t27-dead" });
    assert.deepEqual(getSiblingActiveWritablePaths(dir), ["src/pkg_a"]);
    const resolvedDir = path.resolve(dir);
    const hashKey =
      process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(resolvedDir)
        ? resolvedDir.toLowerCase()
        : resolvedDir;
    const sessionFilePath = path.join(
      os.tmpdir(),
      "agent-router-active",
      `${require("node:crypto").createHash("sha1").update(hashKey).digest("hex")}.json`
    );
    const stored = JSON.parse(fs.readFileSync(sessionFilePath, "utf8"));
    assert.equal(stored.some((s) => s.id === "t27-dead"), false);
    if (process.platform === "win32" && /^[A-Za-z]:/.test(resolvedDir)) {
      const toggledDrive =
        (resolvedDir[0] === resolvedDir[0].toLowerCase()
          ? resolvedDir[0].toUpperCase()
          : resolvedDir[0].toLowerCase()) + resolvedDir.slice(1);
      assert.deepEqual(getSiblingActiveWritablePaths(toggledDrive), ["src/pkg_a"]);
    }

    unregisterWorkspaceSession(dir, ownId);
    unregisterWorkspaceSession(dir, sibId);
    assert.deepEqual(getSiblingActiveWritablePaths(dir, { includeSelf: true }), []);
    assert.equal(fs.existsSync(sessionFilePath), false);
  } finally {
    try {
      sleeper.kill();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T27 auditWritableScope merges sibling writable paths and emits a scope hint when in-scope files changed", () => {
  const { root, repo } = initT18E2ERepo();
  try {
    fs.mkdirSync(path.join(repo, "src", "pkg_a"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src", "pkg_b"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "pkg_a", "a.py"), "a\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "pkg_b", "b.py"), "b\n", "utf8");

    // Sibling's writable paths (observed at start or end) are merged into ignorePaths.
    const ignored = auditWritableScope(repo, ["src/pkg_a"], {
      ignorePaths: [],
      siblingWritablePaths: ["src/pkg_b/**"],
    });
    assert.equal(ignored.ok, true, JSON.stringify(ignored));
    assert.ok(ignored.ignoredFiles.includes("src/pkg_b/b.py"));
    assert.ok(ignored.auditedFiles.includes("src/pkg_a/a.py"));
    assert.equal(ignored.violations.length, 0);

    // True out-of-scope change together with in-scope edits gets extra hint fields.
    fs.mkdirSync(path.join(repo, "notes"), { recursive: true });
    fs.writeFileSync(path.join(repo, "notes", "n.txt"), "n\n", "utf8");
    const violation = auditWritableScope(repo, ["src/pkg_a"], { ignorePaths: [] });
    assert.equal(violation.ok, false);
    assert.deepEqual(violation.violations, ["notes/n.txt", "src/pkg_b/b.py"]);
    assert.deepEqual(violation.inScopeFiles, ["src/pkg_a/a.py"]);
    assert.match(violation.hint, /--scope-warn/);
    assert.match(violation.hint, /同仓库|git worktree/);

    // Pure out-of-scope change without in-scope edits has no hint.
    fs.rmSync(path.join(repo, "src", "pkg_a", "a.py"));
    fs.rmSync(path.join(repo, "src", "pkg_b", "b.py"));
    const pureViolation = auditWritableScope(repo, ["src/pkg_a"], { ignorePaths: [] });
    assert.equal(pureViolation.ok, false);
    assert.equal(pureViolation.hint, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 E2E CLI: overlapping active sibling blocks writable task with exit 25 unless --scope-warn", () => {
  const { root, repo, aux } = initT18E2ERepo();
  const siblingId = "t27-holder";
  try {
    const script = makeT18FakeCli(aux, "fake-conflict", [
      { file: "src/pkg_a/ok.py", content: "ok\n" },
    ]);
    const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    registerWorkspaceSession(repo, ["src/pkg_a/**"], { pid: process.pid, id: siblingId });
    try {
      const resultFile = path.join(aux, "conflict-result.json");
      const blocked = runT18Dispatch(repo, aux, cfg, [
        "--writable-paths",
        "src/pkg_a",
        "--result-file",
        resultFile,
      ]);
      assert.equal(blocked.status, 25, `stderr=${blocked.stderr}`);
      assert.match(blocked.stderr, /\[Dispatch Conflict\]/);
      assert.equal(fs.existsSync(path.join(repo, "src", "pkg_a", "ok.py")), false);
      const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      assert.equal(result.exitCode, 25);
      assert.equal(result.ok, false);
      assert.equal(result.reason, "concurrent_scope_conflict");

      // --scope-warn allows parallel execution and the dispatch session is unregistered in finally.
      const allowed = runT18Dispatch(repo, aux, cfg, [
        "--writable-paths",
        "src/pkg_a",
        "--scope-warn",
      ]);
      assert.equal(allowed.status, 0, `stderr=${allowed.stderr}`);
      assert.match(allowed.stderr, /\[Dispatch Summary\] SUCCESS/);
      assert.ok(fs.existsSync(path.join(repo, "src", "pkg_a", "ok.py")));
      assert.deepEqual(getSiblingActiveWritablePaths(repo, { includeSelf: true }), ["src/pkg_a/**"]);
    } finally {
      unregisterWorkspaceSession(repo, siblingId);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 E2E CLI: zero-overlap sibling writes are ignored by scope audit without exit 26", () => {
  const { root, repo, aux } = initT18E2ERepo();
  const siblingId = "t27-zero-overlap";
  try {
    const script = makeT18FakeCli(aux, "fake-concurrent", [
      { file: "src/pkg_a/ok.py", content: "mine\n" },
      { file: "src/pkg_b/sibling.py", content: "sibling\n" },
    ]);
    const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    registerWorkspaceSession(repo, ["src/pkg_b/**"], { pid: process.pid, id: siblingId });
    try {
      const res = runT18Dispatch(repo, aux, cfg, ["--writable-paths", "src/pkg_a"]);
      assert.equal(res.status, 0, `stderr=${res.stderr}`);
      assert.match(res.stderr, /\[Dispatch Summary\] SUCCESS/);
      assert.ok(fs.existsSync(path.join(repo, "src", "pkg_b", "sibling.py")));
    } finally {
      unregisterWorkspaceSession(repo, siblingId);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 E2E CLI: in-scope plus out-of-scope edits append --scope-warn hint line", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const script = makeT18FakeCli(aux, "fake-both", [
      { file: "src/pkg_a/ok.py", content: "ok\n" },
      { file: "notes/bad.txt", content: "bad\n" },
    ]);
    const cfg = writeT18Config(aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const res = runT18Dispatch(repo, aux, cfg, ["--writable-paths", "src/pkg_a"]);
    assert.equal(res.status, 26, `stderr=${res.stderr}`);
    assert.match(res.stderr, /\[Dispatch Scope Violation\]/);
    assert.match(res.stderr, /--scope-warn/);
    assert.match(res.stderr, /同仓库|git worktree/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 E2E CLI: platform cooldown written in run skips same-platform remaining candidates", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const markerPath = path.join(aux, "fake1-runs.txt");
    const authScript = path.join(aux, "fake-auth.js");
    fs.writeFileSync(
      authScript,
      [
        '"use strict";',
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(markerPath)}, "run\\n");`,
        'console.error("unauthorized");',
        "process.exit(1);",
      ].join("\n"),
      "utf8"
    );
    const okScript = makeT18FakeCli(aux, "fake-other-platform", [
      { file: "src/other.txt", content: "ok\n" },
    ]);
    const makeAdapter = (scriptPath, modelNames) => ({
      bin: process.execPath,
      baseArgs: [scriptPath],
      effortFlag: "",
      contextFlag: "",
      attachFlag: "",
      positionalPrompt: false,
      models: Object.fromEntries(
        modelNames.map((m) => [m, { tier: "low", reasoningEffort: "low", contextWindow: "200k" }])
      ),
    });
    const cfg = path.join(aux, "router-platform-skip.json");
    fs.writeFileSync(
      cfg,
      JSON.stringify(
        {
          adapters: {
            fake1: makeAdapter(authScript, ["m1", "m2"]),
            fake2: makeAdapter(okScript, ["m3"]),
          },
          lanes: {
            main: {
              maxTurns: 10,
              candidates: [
                { cli: "fake1", model: "m1" },
                { cli: "fake1", model: "m2" },
                { cli: "fake2", model: "m3" },
              ],
            },
          },
          hooks: { preDispatch: [], postVerify: [] },
        },
        null,
        2
      ),
      "utf8"
    );
    const resultFile = path.join(aux, "platform-skip-result.json");
    const res = runT18Dispatch(repo, aux, cfg, ["--result-file", resultFile]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.match(res.stderr, /\[Dispatch Fallback\]/);
    assert.match(res.stderr, /\[Dispatch Skip\]/);
    assert.match(res.stderr, /\[Dispatch Summary\] SUCCESS/);
    assert.equal(fs.readFileSync(markerPath, "utf8").trim().split(/\r?\n/).length, 1);
    assert.ok(fs.existsSync(path.join(repo, "src", "other.txt")));
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    assert.equal(result.executedBy, "fake2:m3");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 E2E CLI: ESTALLED falls back only when no files modified and reports reason stalled", () => {
  // Case 1: no files modified -> fallback to next candidate after [Dispatch Stall].
  {
    const { root, repo, aux } = initT18E2ERepo();
    try {
      const stallScript = path.join(aux, "fake-stall.js");
      fs.writeFileSync(stallScript, "setInterval(() => {}, 1000);\n", "utf8");
      const second = makeT18FakeCli(aux, "fake-after-stall", [
        { file: "src/second-ran.txt", content: "ran\n" },
      ]);
      const cfg = writeT18Config(aux, [
        { cli: "fake1", model: "m1", scriptPath: stallScript },
        { cli: "fake2", model: "m2", scriptPath: second },
      ]);
      const res = runT18Dispatch(repo, aux, cfg, ["--idle-timeout", "0.25"]);
      assert.equal(res.status, 0, `stderr=${res.stderr}`);
      assert.match(res.stderr, /\[Dispatch Stall\]/);
      assert.match(res.stderr, /\[Dispatch Fallback\]/);
      assert.match(res.stderr, /\[Dispatch Summary\] SUCCESS/);
      assert.ok(fs.existsSync(path.join(repo, "src", "second-ran.txt")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // Case 2: files modified before stall -> no fallback, terminal reason "stalled".
  {
    const { root, repo, aux } = initT18E2ERepo();
    try {
      const stallAfterWrite = path.join(aux, "fake-stall-write.js");
      fs.writeFileSync(
        stallAfterWrite,
        [
          '"use strict";',
          'const fs = require("node:fs");',
          'const path = require("node:path");',
          'fs.mkdirSync(path.join(process.cwd(), "src"), { recursive: true });',
          'fs.writeFileSync(path.join(process.cwd(), "src", "partial.txt"), "x\\n", "utf8");',
          "setInterval(() => {}, 1000);",
        ].join("\n"),
        "utf8"
      );
      const second = makeT18FakeCli(aux, "fake-should-not-run", [
        { file: "src/second-ran.txt", content: "ran\n" },
      ]);
      const cfg = writeT18Config(aux, [
        { cli: "fake1", model: "m1", scriptPath: stallAfterWrite },
        { cli: "fake2", model: "m2", scriptPath: second },
      ]);
      const resultFile = path.join(aux, "stall-result.json");
      const res = runT18Dispatch(repo, aux, cfg, [
        "--idle-timeout",
        "0.8",
        "--result-file",
        resultFile,
      ]);
      assert.equal(res.status, 1, `stderr=${res.stderr}`);
      assert.match(res.stderr, /\[Dispatch Stall\]/);
      assert.equal(res.stderr.includes("[Dispatch Fallback]"), false);
      assert.equal(fs.existsSync(path.join(repo, "src", "second-ran.txt")), false);
      const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      assert.equal(result.exitCode, 1);
      assert.equal(result.reason, "stalled");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("T27 E2E CLI: fallback total budget stops further fallback and --max-fallback-sec 0 disables it", () => {
  const { root, repo, aux } = initT18E2ERepo();
  try {
    const slowFailScript = path.join(aux, "fake-slow-fail.js");
    fs.writeFileSync(
      slowFailScript,
      'setTimeout(() => { console.error("unauthorized"); process.exit(1); }, 250);\n',
      "utf8"
    );
    const second = makeT18FakeCli(aux, "fake-budget-second", [
      { file: "src/second-ran.txt", content: "ran\n" },
    ]);
    const cfg = writeT18Config(aux, [
      { cli: "fake1", model: "m1", scriptPath: slowFailScript },
      { cli: "fake2", model: "m2", scriptPath: second },
    ]);
    const resultFile = path.join(aux, "budget-result.json");
    const budgeted = runT18Dispatch(repo, aux, cfg, [
      "--max-fallback-sec",
      "0.1",
      "--result-file",
      resultFile,
    ]);
    assert.equal(budgeted.status, 1, `stderr=${budgeted.stderr}`);
    assert.match(budgeted.stderr, /\[Dispatch Budget\]/);
    assert.equal(budgeted.stderr.includes("[Dispatch Fallback]"), false);
    assert.equal(fs.existsSync(path.join(repo, "src", "second-ran.txt")), false);
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    assert.equal(result.exitCode, 1);
    assert.equal(result.reason, "fallback_budget_exceeded");
    assert.equal(result.executedBy, "fake1:m1");

    const disabled = runT18Dispatch(repo, aux, cfg, ["--max-fallback-sec", "0"]);
    assert.equal(disabled.status, 0, `stderr=${disabled.stderr}`);
    assert.match(disabled.stderr, /\[Dispatch Summary\] SUCCESS/);
    assert.ok(fs.existsSync(path.join(repo, "src", "second-ran.txt")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 dispatch --help prints idle-timeout and max-fallback-sec flags", () => {
  const help = captureLogs(() => printHelp({}));
  assert.match(help, /--idle-timeout <sec>/);
  assert.match(help, /--max-fallback-sec <sec>/);
});
