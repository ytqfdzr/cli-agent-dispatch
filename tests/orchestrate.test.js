"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dispatch = require("../skills/multi-cli-agent-router/scripts/dispatch.js");
const orchestrate = require("../skills/multi-cli-agent-router/scripts/orchestrate.js");

const DISPATCH_SCRIPT = path.resolve(
  __dirname,
  "..",
  "skills",
  "multi-cli-agent-router",
  "scripts",
  "dispatch.js"
);

const MOCK_CLI_SOURCE = `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const cliLabel = process.argv[2] || "unknown";
const cwd = process.cwd();
const taskId = process.env.MOCK_TASK_ID || "unknown";
const slot = process.env.ROS_DOMAIN_ID || "";
const recordDir = process.env.MOCK_RECORD_DIR;
const planPath = process.env.MOCK_PLAN;
const record = (obj) => {
  try {
    fs.mkdirSync(recordDir, { recursive: true });
    fs.appendFileSync(path.join(recordDir, taskId + ".jsonl"), JSON.stringify(obj) + "\\n");
  } catch {}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  record({ phase: "start", cli: cliLabel, slot, cwd, taskId, env: { ROS_DOMAIN_ID: slot } });
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  const cfg = (plan.tasks && plan.tasks[taskId]) || {};
  if (cfg.sleepMs) await sleep(cfg.sleepMs);
  if (Array.isArray(cfg.quotaClis) && cfg.quotaClis.includes(cliLabel)) {
    const marker = path.join(recordDir, taskId + ".quota." + cliLabel + ".marker");
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, "1");
      console.error("[MockCLI] 429 rate limit exceeded for " + taskId + " on " + cliLabel);
      record({ phase: "quota", cli: cliLabel, slot, taskId });
      process.exit(1);
    }
  }
  if (cfg.failAlways) {
    console.error("[MockCLI] simulated failure for " + taskId + " on " + cliLabel);
    record({ phase: "fail", cli: cliLabel, slot, taskId });
    process.exit(cfg.failExitCode || 1);
  }
  for (const rel of cfg.requireFiles || []) {
    if (!fs.existsSync(path.join(cwd, rel))) {
      console.error("[MockCLI] missing required file: " + rel);
      record({ phase: "missing", cli: cliLabel, slot, taskId, rel });
      process.exit(3);
    }
  }
  for (const [rel, content] of Object.entries(cfg.files || {})) {
    const abs = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  for (const [rel, content] of Object.entries(cfg.ignoredFiles || {})) {
    const abs = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  record({ phase: "done", cli: cliLabel, slot, cwd, taskId, files: Object.keys(cfg.files || {}) });
  console.log("[MockCLI] done task=" + taskId + " cli=" + cliLabel + " slot=" + slot);
  process.exit(0);
})().catch((err) => {
  console.error("[MockCLI] fatal " + (err && err.stack ? err.stack : String(err)));
  process.exit(9);
});
`;

function mkTmpRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-router-t19-${label}-`));
}

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
}

function initRepo(repoDir, files = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  let r = git(repoDir, ["init", "-q"]);
  assert.equal(r.status, 0, r.stderr);
  git(repoDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(repoDir, ["config", "user.name", "t19-test"]);
  git(repoDir, ["config", "user.email", "t19@example.com"]);
  git(repoDir, ["config", "core.autocrlf", "false"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  const base = {
    ".gitignore": ".specs/.runs/\n",
    "README.md": "# t19 test repo\n",
    "src/shared.txt": "line1\nline2\n",
    ...files,
  };
  for (const [rel, content] of Object.entries(base)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  r = git(repoDir, ["add", "-A"]);
  assert.equal(r.status, 0, r.stderr);
  r = git(repoDir, ["commit", "-q", "-m", "chore: init"]);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return git(repoDir, ["rev-parse", "HEAD"]).stdout.trim();
}

function writeConfig(tmpRoot) {
  const cfgPath = path.join(tmpRoot, "router.config.json");
  const mockCli = path.join(tmpRoot, "mock-cli.js");
  fs.writeFileSync(mockCli, MOCK_CLI_SOURCE, "utf8");
  const adapter = (label) => ({
    bin: process.execPath,
    baseArgs: [mockCli, label, "{model}", "{prompt}", "{workDir}"],
    effortFlag: "",
    contextFlag: "",
    attachFlag: "",
    positionalPrompt: false,
    models: { "model-a": "model-a" },
  });
  const cfg = {
    adapters: {
      cli1: adapter("cli1"),
      cli2: adapter("cli2"),
      cli3: adapter("cli3"),
    },
    lanes: {
      "t19-main": {
        description: "t19 test lane",
        maxTurns: 5,
        cliPriority: ["cli1", "cli2", "cli3"],
        candidates: ["model-a"],
      },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  return { cfgPath, mockCli };
}

function writeSpec(tmpRoot, name) {
  const dir = path.join(tmpRoot, "specs");
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${name}.md`);
  fs.writeFileSync(p, `# spec ${name}\n`, "utf8");
  return `specs/${name}.md`; // relative to manifest dir (fallback resolution)
}

function writePlan(tmpRoot, plan) {
  const planPath = path.join(tmpRoot, "mock-plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), "utf8");
  return planPath;
}

function writeManifest(tmpRoot, name, manifest) {
  const p = path.join(tmpRoot, `${name}.manifest.json`);
  fs.writeFileSync(p, JSON.stringify(manifest, null, 2), "utf8");
  return p;
}

function makeEnv(tmpRoot) {
  const envTmp = path.join(tmpRoot, "envtmp");
  const home = path.join(tmpRoot, "home");
  fs.mkdirSync(envTmp, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    TEMP: envTmp,
    TMP: envTmp,
    TMPDIR: envTmp,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
  };
}

function runCli(tmpRoot, repoDir, cfgPath, args) {
  return spawnSync(process.execPath, [DISPATCH_SCRIPT, "--config", cfgPath, "--dir", repoDir, "--no-auto-trust", ...args], {
    cwd: repoDir,
    encoding: "utf8",
    env: makeEnv(tmpRoot),
    maxBuffer: 50 * 1024 * 1024,
  });
}

function findRunIds(repoDir) {
  const runsRoot = path.join(repoDir, ".specs", ".runs");
  if (!fs.existsSync(runsRoot)) return [];
  return fs
    .readdirSync(runsRoot)
    .filter((d) => fs.existsSync(path.join(runsRoot, d, "state.json")))
    .sort();
}

function readState(repoDir, runId) {
  return JSON.parse(fs.readFileSync(path.join(repoDir, ".specs", ".runs", runId, "state.json"), "utf8"));
}

function readRecords(tmpRoot, taskId) {
  const p = path.join(tmpRoot, "records", `${taskId}.jsonl`);
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function rmTmp(tmpRoot) {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {}
}

// ---------------------------------------------------------------------------
// 1. buildDagPlan unit tests
// ---------------------------------------------------------------------------

test("buildDagPlan: diamond DAG waves, topoOrder, ancestors, transitive deps", () => {
  const tasks = [
    { id: "a" },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["a"] },
    { id: "d", dependsOn: ["b", "c"] },
  ];
  const dag = orchestrate.buildDagPlan(tasks);
  assert.deepEqual(dag.waves, [["a"], ["b", "c"], ["d"]]);
  assert.deepEqual(dag.waveOf, { a: 1, b: 2, c: 2, d: 3 });
  assert.equal(dag.topoOrder.length, 4);
  assert.equal(dag.topoOrder[0], "a");
  assert.equal(dag.topoOrder[3], "d");
  assert.deepEqual([...dag.ancestors.get("d")].sort(), ["a", "b", "c"]);
  assert.deepEqual(dag.getTransitiveDeps("d"), ["a", "b", "c"]);
  assert.deepEqual(dag.getTransitiveDeps("a"), []);
});

test("buildDagPlan: cycle, missing dependency, invalid id all throw", () => {
  assert.throws(
    () => orchestrate.buildDagPlan([{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]),
    (err) => /循环依赖/.test(err.message) && err.message.includes("a") && err.message.includes("b")
  );
  assert.throws(
    () => orchestrate.buildDagPlan([{ id: "a", dependsOn: ["ghost"] }]),
    /不存在|缺失/
  );
  assert.throws(() => orchestrate.buildDagPlan([{ id: "bad id!" }]), /非法|ID/);
  assert.throws(() => orchestrate.buildDagPlan([{ id: "a", dependsOn: ["a"] }]), /自依赖/);
});

test("loadAndValidateManifest: defaults, spec fallback resolution, ignorePaths merge, task validation", () => {
  const tmpRoot = mkTmpRoot("manifest");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const { cfg } = dispatch.loadMergedConfig(tmpRoot, cfgPath, {});
    const specA = writeSpec(tmpRoot, "a");
    const mp = writeManifest(tmpRoot, "m1", {
      tasks: [
        {
          id: "t1",
          spec: specA,
          lane: "t19-main",
          ignorePaths: ["custom/**"],
          writablePaths: ["src/a/**"],
        },
      ],
    });
    const m = orchestrate.loadAndValidateManifest(mp, cfg, { baseDir: path.join(tmpRoot, "repo") });
    assert.equal(m.name, "m1.manifest");
    assert.equal(m.baseRef, "HEAD");
    assert.equal(m.maxConcurrency, 3);
    assert.equal(m.maxPerCli, 1);
    assert.equal(m.cliDistribution, "spread");
    assert.equal(m.failFast, false);
    assert.equal(m.allowDirtyBase, false);
    assert.ok(m.ignorePaths.includes("build/**"));
    assert.ok(m.tasks[0].specPath.endsWith(path.join("specs", "a.md")));
    assert.equal(m.tasks[0].ignorePaths.includes("custom/**"), true);
    assert.equal(m.tasks[0].ignorePaths.includes("build/**"), true);
    assert.deepEqual(m.tasks[0].writablePaths, ["src/a/**"]);

    const mpExplicit = writeManifest(tmpRoot, "m2", {
      ignorePaths: [],
      tasks: [{ id: "t1", spec: specA, lane: "t19-main" }],
    });
    const m2 = orchestrate.loadAndValidateManifest(mpExplicit, cfg, { baseDir: tmpRoot });
    assert.deepEqual(m2.ignorePaths, []);
    assert.deepEqual(m2.tasks[0].ignorePaths, []);

    const mpBadLane = writeManifest(tmpRoot, "m3", {
      tasks: [{ id: "t1", spec: specA, lane: "no-such-lane" }],
    });
    assert.throws(() => orchestrate.loadAndValidateManifest(mpBadLane, cfg, { baseDir: tmpRoot }), /lane/);

    const mpBadSpec = writeManifest(tmpRoot, "m4", {
      tasks: [{ id: "t1", spec: "specs/missing.md", lane: "t19-main" }],
    });
    assert.throws(() => orchestrate.loadAndValidateManifest(mpBadSpec, cfg, { baseDir: tmpRoot }), /spec/);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 2. patternsMayOverlap & detectConcurrentScopeConflicts
// ---------------------------------------------------------------------------

test("patternsMayOverlap: overlap detection and non-overlap exclusion", () => {
  const { patternsMayOverlap } = orchestrate;
  assert.equal(patternsMayOverlap("src/**", "src/a.cpp"), true);
  assert.equal(patternsMayOverlap("src/**", "src/deep/a.cpp"), true);
  assert.equal(patternsMayOverlap("src/a.py", "src"), true);
  assert.equal(patternsMayOverlap("src/a.py", "src/a.py"), true);
  assert.equal(patternsMayOverlap("src/**/*.py", "src/**/*.cpp"), false);
  assert.equal(patternsMayOverlap("**/*.py", "**/*.cpp"), false);
  assert.equal(patternsMayOverlap("docs/**", "src/**"), false);
  assert.equal(patternsMayOverlap("src/a.py", "src/**/*.cpp"), false);
  assert.equal(patternsMayOverlap("src/*.ts", "src/*.tsx"), false);
  assert.equal(patternsMayOverlap("src/**", "src/**"), true);
});

test("detectConcurrentScopeConflicts: same wave overlap, ordered dep allowed, py vs cpp no false positive", () => {
  const { detectConcurrentScopeConflicts } = orchestrate;
  const sameWave = [
    { id: "a", writablePaths: ["src/**"] },
    { id: "b", writablePaths: ["src/pkg/**"] },
  ];
  const c1 = detectConcurrentScopeConflicts(sameWave, orchestrate.buildDagPlan(sameWave));
  assert.equal(c1.length, 1);
  assert.equal(c1[0].taskA, "a");
  assert.equal(c1[0].taskB, "b");

  const ordered = [
    { id: "a", writablePaths: ["src/**"] },
    { id: "b", dependsOn: ["a"], writablePaths: ["src/**"] },
  ];
  assert.deepEqual(detectConcurrentScopeConflicts(ordered, orchestrate.buildDagPlan(ordered)), []);

  const langs = [
    { id: "py", writablePaths: ["src/**/*.py"] },
    { id: "cpp", writablePaths: ["src/**/*.cpp"] },
  ];
  assert.deepEqual(detectConcurrentScopeConflicts(langs, orchestrate.buildDagPlan(langs)), []);

  const emptyWritable = [{ id: "a", writablePaths: [] }, { id: "b", writablePaths: ["src/**"] }];
  assert.deepEqual(
    detectConcurrentScopeConflicts(emptyWritable, orchestrate.buildDagPlan(emptyWritable)),
    []
  );
});

test("CLI precheck: same-wave path conflict and cycle return exit code 25 even with --dry-run", () => {
  const tmpRoot = mkTmpRoot("precheck");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const s1 = writeSpec(tmpRoot, "s1");
    const conflictManifest = writeManifest(tmpRoot, "conflict", {
      tasks: [
        { id: "a", spec: s1, lane: "t19-main", writablePaths: ["src/**"] },
        { id: "b", spec: s1, lane: "t19-main", writablePaths: ["src/sub/**"] },
      ],
    });
    let res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", conflictManifest, "--dry-run"]);
    assert.equal(res.status, 25, res.stderr);
    assert.match(res.stderr, /冲突/);
    assert.equal(fs.existsSync(path.join(repoDir, ".specs", ".runs")), false);

    const cycleManifest = writeManifest(tmpRoot, "cycle", {
      tasks: [
        { id: "a", spec: s1, lane: "t19-main", dependsOn: ["b"] },
        { id: "b", spec: s1, lane: "t19-main", dependsOn: ["a"] },
      ],
    });
    res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", cycleManifest, "--dry-run"]);
    assert.equal(res.status, 25, res.stderr);
    assert.match(res.stderr, /循环依赖/);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 3. selectSpreadRouting & renderEnvVars
// ---------------------------------------------------------------------------

function unitCfg() {
  return {
    defaultProfile: "quality",
    profiles: { quality: {} },
    adapters: {
      cli1: { models: { "model-a": "model-a" } },
      cli2: { models: { "model-a": "model-a" } },
      cli3: { models: { "model-a": "model-a" } },
    },
    lanes: {
      laneA: { cliPriority: ["cli1", "cli2", "cli3"], candidates: ["model-a"] },
    },
  };
}

test("selectSpreadRouting: spread staggered queues, maxPerCli limit, explicit cli, priority, cooldown skip", () => {
  const cfg = unitCfg();
  const task = { id: "t", lane: "laneA" };
  const opts = { maxPerCli: 1, cliDistribution: "spread" };

  let r = orchestrate.selectSpreadRouting(task, cfg, {}, {}, opts);
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli1");
  assert.equal(r.cliFilter, null);
  assert.deepEqual(r.cliPriority, ["cli1", "cli2", "cli3"]);
  assert.deepEqual(r.availableClis, ["cli1", "cli2", "cli3"]);

  r = orchestrate.selectSpreadRouting(task, cfg, {}, { cli1: 1 }, opts);
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli2");
  assert.deepEqual(r.cliPriority, ["cli2", "cli3", "cli1"]);

  r = orchestrate.selectSpreadRouting(task, cfg, {}, { cli1: 1, cli2: 1 }, opts);
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli3");

  r = orchestrate.selectSpreadRouting(task, cfg, {}, { cli1: 1, cli2: 1, cli3: 1 }, opts);
  assert.equal(r.ready, false);
  assert.equal(r.reason, "maxPerCli");

  // explicit cli
  r = orchestrate.selectSpreadRouting({ ...task, cli: "cli2" }, cfg, {}, {}, opts);
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli2");
  assert.equal(r.cliFilter, "cli2");
  assert.equal(r.cliPriority, null);
  r = orchestrate.selectSpreadRouting({ ...task, cli: "cli2" }, cfg, {}, { cli2: 1 }, opts);
  assert.equal(r.ready, false);
  assert.equal(r.reason, "maxPerCli");

  // priority mode
  r = orchestrate.selectSpreadRouting(task, cfg, {}, {}, { maxPerCli: 1, cliDistribution: "priority" });
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli1");
  assert.deepEqual(r.cliPriority, ["cli1", "cli2", "cli3"]);
  r = orchestrate.selectSpreadRouting(task, cfg, {}, { cli1: 1 }, { maxPerCli: 1, cliDistribution: "priority" });
  assert.equal(r.ready, false);
  assert.equal(r.reason, "maxPerCli");

  // explicit cliPriority
  r = orchestrate.selectSpreadRouting(
    { ...task, cliPriority: ["cli2", "cli3"] },
    cfg,
    {},
    {},
    opts
  );
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli2");
  assert.deepEqual(r.cliPriority, ["cli2", "cli3", "cli1"]);

  // cooldown platform skip
  const cd = { "cli1:model-a": Date.now() + 60000 };
  r = orchestrate.selectSpreadRouting(task, cfg, cd, {}, opts);
  assert.equal(r.ready, true);
  assert.equal(r.assignedCli, "cli2");
  assert.deepEqual(r.availableClis, ["cli2", "cli3"]);
});

test("renderEnvVars: merges task env over base and renders all placeholders", () => {
  const out = orchestrate.renderEnvVars(
    { PATH: "/usr/bin", FOO: "base", KEEP: 3 },
    {
      FOO: "task-{slot}",
      ROS_DOMAIN_ID: "{slot}",
      WORK: "{workDir}",
      BASE: "{baseDir}",
      TASK: "{taskId}",
      RUN: "{runId}",
      NUM: 7,
    },
    { slot: 2, workDir: "/w/task", baseDir: "/b", taskId: "t1", runId: "r-1" }
  );
  assert.equal(out.PATH, "/usr/bin");
  assert.equal(out.FOO, "task-2");
  assert.equal(out.ROS_DOMAIN_ID, "2");
  assert.equal(out.WORK, "/w/task");
  assert.equal(out.BASE, "/b");
  assert.equal(out.TASK, "t1");
  assert.equal(out.RUN, "r-1");
  assert.equal(out.NUM, 7);
  assert.equal(out.KEEP, 3);
});

test("dispatch parseArgs: batch flags and bool flags parsed", () => {
  const args = dispatch.parseArgs([
    "--batch",
    "m.json",
    "--allow-dirty-base",
    "--force",
    "--dry-run",
  ]);
  assert.equal(args.batch, "m.json");
  assert.equal(args.allowDirtyBase, true);
  assert.equal(args.force, true);
  assert.equal(args.dryRun, true);
  assert.equal(dispatch.parseArgs(["--batch-resume", "r1"]).batchResume, "r1");
  assert.equal(dispatch.parseArgs(["--batch-status", "r1"]).batchStatus, "r1");
  assert.equal(dispatch.parseArgs(["--batch-check-conflicts", "r1"]).batchCheckConflicts, "r1");
  assert.equal(dispatch.parseArgs(["--batch-cleanup", "r1"]).batchCleanup, "r1");
});

// ---------------------------------------------------------------------------
// 4. E2E diamond DAG (ROS 2 simulation)
// ---------------------------------------------------------------------------

test("E2E diamond DAG: wave snapshots propagate read-only, spread CLIs/slots isolated, main branch untouched", () => {
  const tmpRoot = mkTmpRoot("diamond");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    const headBefore = initRepo(repoDir);
    const statusBefore = git(repoDir, ["status", "--porcelain"]).stdout;
    const plan = {
      tasks: {
        msgs: { files: { "src/nav_msgs/msg/Goal.msg": "float64 x\nfloat64 y\n" } },
        cpp_pkg: {
          sleepMs: 350,
          requireFiles: ["src/nav_msgs/msg/Goal.msg"],
          files: { "src/cpp_pkg/planner.cpp": "// planner\n" },
          ignoredFiles: { "build/foo.o": "binary-object" },
        },
        py_pkg: {
          sleepMs: 350,
          requireFiles: ["src/nav_msgs/msg/Goal.msg"],
          files: { "src/py_pkg/node.py": "print('node')\n" },
          ignoredFiles: { "src/py_pkg/__pycache__/a.pyc": "pyc" },
        },
        bringup: {
          requireFiles: [
            "src/nav_msgs/msg/Goal.msg",
            "src/cpp_pkg/planner.cpp",
            "src/py_pkg/node.py",
          ],
          files: { "src/bringup/launch.py": "# launch\n" },
        },
      },
    };
    const planPath = writePlan(tmpRoot, plan);
    const sMsgs = writeSpec(tmpRoot, "msgs");
    const sCpp = writeSpec(tmpRoot, "cpp");
    const sPy = writeSpec(tmpRoot, "py");
    const sBringup = writeSpec(tmpRoot, "bringup");
    const manifest = writeManifest(tmpRoot, "ros-diamond", {
      name: "ros-diamond",
      worktreeRoot: "../.agent-wt",
      maxConcurrency: 2,
      maxPerCli: 1,
      cliDistribution: "spread",
      env: {
        MOCK_PLAN: planPath,
        MOCK_RECORD_DIR: path.join(tmpRoot, "records"),
      },
      tasks: [
        {
          id: "msgs",
          spec: sMsgs,
          lane: "t19-main",
          writablePaths: ["src/nav_msgs/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "cpp_pkg",
          spec: sCpp,
          lane: "t19-main",
          dependsOn: ["msgs"],
          writablePaths: ["src/cpp_pkg/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "py_pkg",
          spec: sPy,
          lane: "t19-main",
          dependsOn: ["msgs"],
          writablePaths: ["src/py_pkg/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "bringup",
          spec: sBringup,
          lane: "t19-main",
          dependsOn: ["cpp_pkg", "py_pkg"],
          writablePaths: ["src/bringup/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
      ],
    });

    const res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    const runIds = findRunIds(repoDir);
    assert.equal(runIds.length, 1);
    const runId = runIds[0];
    const state = readState(repoDir, runId);
    for (const id of ["msgs", "cpp_pkg", "py_pkg", "bringup"]) {
      assert.equal(state.tasks[id].status, "passed", `${id} status`);
      assert.ok(state.tasks[id].snapshotCommit, `${id} snapshotCommit`);
      assert.equal(state.tasks[id].exitCode, 0);
    }
    assert.deepEqual(state.tasks.msgs.changedFiles, ["src/nav_msgs/msg/Goal.msg"]);
    assert.deepEqual(state.tasks.cpp_pkg.changedFiles, ["src/cpp_pkg/planner.cpp"]);
    assert.deepEqual(state.tasks.py_pkg.changedFiles, ["src/py_pkg/node.py"]);
    // ignored build artifacts not counted as changes
    assert.equal(state.tasks.cpp_pkg.changedFiles.includes("build/foo.o"), false);
    assert.equal(state.tasks.py_pkg.changedFiles.includes("src/py_pkg/__pycache__/a.pyc"), false);
    // diagnostic info in records
    const cppRecs = readRecords(tmpRoot, "cpp_pkg").filter((r) => r.phase === "done");
    const pyRecs = readRecords(tmpRoot, "py_pkg").filter((r) => r.phase === "done");
    assert.equal(cppRecs.length, 1);
    assert.equal(pyRecs.length, 1);
    assert.notEqual(cppRecs[0].cli, pyRecs[0].cli, "wave2 tasks should spread to different CLIs");
    assert.deepEqual([cppRecs[0].slot, pyRecs[0].slot].sort(), ["1", "2"]);
    assert.equal(state.tasks.cpp_pkg.slot, cppRecs[0].slot === "1" ? 1 : 2);
    assert.equal(String(state.tasks.cpp_pkg.slot), cppRecs[0].slot);
    assert.equal(String(state.tasks.py_pkg.slot), pyRecs[0].slot);
    assert.notEqual(state.tasks.cpp_pkg.slot, state.tasks.py_pkg.slot);
    // snapshots distinct commits (wave1 + wave2 + wave3)
    assert.notEqual(state.tasks.msgs.snapshotCommit, state.tasks.cpp_pkg.snapshotCommit);
    // bringup worktree saw all three upstream files
    const wtBring = state.tasks.bringup.worktree;
    assert.ok(fs.existsSync(path.join(wtBring, "src/nav_msgs/msg/Goal.msg")));
    assert.ok(fs.existsSync(path.join(wtBring, "src/cpp_pkg/planner.cpp")));
    assert.ok(fs.existsSync(path.join(wtBring, "src/py_pkg/node.py")));
    assert.ok(fs.existsSync(path.join(wtBring, "src/bringup/launch.py")));
    // wave3 snapshot only contains its own change
    assert.deepEqual(state.tasks.bringup.changedFiles, ["src/bringup/launch.py"]);
    // main branch & workspace untouched
    assert.equal(git(repoDir, ["rev-parse", "HEAD"]).stdout.trim(), headBefore);
    assert.equal(git(repoDir, ["status", "--porcelain"]).stdout, statusBefore);
    assert.equal(fs.existsSync(path.join(repoDir, "src/cpp_pkg/planner.cpp")), false);
    assert.equal(fs.existsSync(path.join(repoDir, "src/nav_msgs/msg/Goal.msg")), false);
    // summary table printed
    assert.match(res.stdout, /\[Wave 1\]\[START\]/);
    assert.match(res.stdout, /\[DONE\]/);
    assert.match(res.stdout, /=== Batch Summary ===/);

    // check-conflicts: clean
    const chk = runCli(tmpRoot, repoDir, cfgPath, ["--batch-check-conflicts", runId]);
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.match(chk.stdout, /无/);
    // status
    const st = runCli(tmpRoot, repoDir, cfgPath, ["--batch-status", runId]);
    assert.equal(st.status, 0, st.stdout + st.stderr);
    assert.match(st.stdout, /bringup/);
    assert.match(st.stdout, /passed/);
    assert.match(st.stdout, /state|\.log/i);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 5. Scope violation blocks downstream wave (exit 26)
// ---------------------------------------------------------------------------

test("scope violation: wave1 out-of-scope write exits 26 and downstream wave2 is skipped without launching", () => {
  const tmpRoot = mkTmpRoot("scope");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const planPath = writePlan(tmpRoot, {
      tasks: {
        w1: { files: { "src/forbidden/secret.txt": "oops\n" } },
        w2: { files: { "src/ok/a.txt": "ok\n" } },
      },
    });
    const s1 = writeSpec(tmpRoot, "w1");
    const s2 = writeSpec(tmpRoot, "w2");
    const manifest = writeManifest(tmpRoot, "scope", {
      name: "scope",
      maxConcurrency: 2,
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        {
          id: "w1",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/allowed/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "w2",
          spec: s2,
          lane: "t19-main",
          dependsOn: ["w1"],
          writablePaths: ["src/ok/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
      ],
    });
    const res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(res.status, 26, res.stdout + res.stderr);
    const runId = findRunIds(repoDir)[0];
    const state = readState(repoDir, runId);
    assert.equal(state.tasks.w1.status, "scope_violation");
    assert.equal(state.tasks.w1.exitCode, 26);
    assert.ok(state.tasks.w1.violations.includes("src/forbidden/secret.txt"), JSON.stringify(state.tasks.w1.violations));
    assert.equal(state.tasks.w2.status, "skipped");
    assert.equal(fs.existsSync(path.join(state.tasks.w2.worktree, "src/ok/a.txt")), false);
    assert.deepEqual(readRecords(tmpRoot, "w2"), []);
    assert.match(res.stdout, /SKIPPED_BY_DEP/);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 6. Dependency merge conflict (exit 27) & check-conflicts detects overlap
// ---------------------------------------------------------------------------

test("dep conflict: two same-wave tasks changing same line make downstream baseline fail with exit 27 and dep_conflict", () => {
  const tmpRoot = mkTmpRoot("depconflict");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const planPath = writePlan(tmpRoot, {
      tasks: {
        a: { files: { "src/shared.txt": "line1-A\nline2\n" } },
        b: { files: { "src/shared.txt": "line1-B\nline2\n" } },
        c: { files: { "src/c/c.txt": "c\n" } },
      },
    });
    const s1 = writeSpec(tmpRoot, "a");
    const manifest = writeManifest(tmpRoot, "depconflict", {
      name: "depconflict",
      maxConcurrency: 2,
      maxPerCli: 1,
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        {
          id: "a",
          spec: s1,
          lane: "t19-main",
          writablePaths: [],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "b",
          spec: s1,
          lane: "t19-main",
          writablePaths: [],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "c",
          spec: s1,
          lane: "t19-main",
          dependsOn: ["a", "b"],
          writablePaths: ["src/c/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
      ],
    });
    const res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(res.status, 27, res.stdout + res.stderr);
    const runId = findRunIds(repoDir)[0];
    const state = readState(repoDir, runId);
    assert.equal(state.tasks.a.status, "passed");
    assert.equal(state.tasks.b.status, "passed");
    assert.equal(state.tasks.c.status, "dep_conflict");
    assert.equal(state.tasks.c.exitCode, 27);
    assert.ok(
      state.tasks.c.conflicts.some((f) => String(f).includes("src/shared.txt")),
      JSON.stringify(state.tasks.c.conflicts)
    );
    assert.deepEqual(readRecords(tmpRoot, "c"), []);
    assert.match(res.stdout, /DEP_CONFLICT/);

    // check-conflicts should detect overlap & conflict
    const chk = runCli(tmpRoot, repoDir, cfgPath, ["--batch-check-conflicts", runId]);
    assert.equal(chk.status, 1, chk.stdout + chk.stderr);
    assert.match(chk.stdout, /src\/shared\.txt/);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 7. Shared cooldown across tasks
// ---------------------------------------------------------------------------

test("shared cooldown: task A hits cli1 429 then falls back to cli2 and writes cooldown; task B avoids cli1", () => {
  const tmpRoot = mkTmpRoot("cooldown");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const planPath = writePlan(tmpRoot, {
      tasks: {
        a: { quotaClis: ["cli1"], files: { "src/a/a.txt": "a\n" } },
        b: { files: { "src/b/b.txt": "b\n" } },
      },
    });
    const s1 = writeSpec(tmpRoot, "a");
    const manifest = writeManifest(tmpRoot, "cooldown", {
      name: "cooldown",
      maxConcurrency: 1,
      maxPerCli: 1,
      cliDistribution: "spread",
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        {
          id: "a",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/a/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "b",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/b/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
      ],
    });
    const res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const runId = findRunIds(repoDir)[0];
    const state = readState(repoDir, runId);
    assert.equal(state.tasks.a.status, "passed");
    assert.equal(state.tasks.b.status, "passed");
    assert.equal(state.tasks.a.executedBy, "cli2:model-a");
    assert.equal(state.tasks.b.executedBy, "cli2:model-a");
    const aStarts = readRecords(tmpRoot, "a").filter((r) => r.phase === "start");
    assert.deepEqual(aStarts.map((r) => r.cli), ["cli1", "cli2"]);
    const bRecs = readRecords(tmpRoot, "b").filter((r) => r.phase === "done");
    assert.equal(bRecs[0].cli, "cli2");
    const cooldownFile = path.join(tmpRoot, "envtmp", "multi-cli-agent-router-cooldown.json");
    assert.equal(fs.existsSync(cooldownFile), true);
    const cd = JSON.parse(fs.readFileSync(cooldownFile, "utf8"));
    assert.ok(Object.keys(cd).some((k) => k.startsWith("cli1:")), JSON.stringify(cd));
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 8. Resume
// ---------------------------------------------------------------------------

test("resume: skips passed tasks, cleans failed/skipped residues, reruns failed + downstream to green", () => {
  const tmpRoot = mkTmpRoot("resume");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const plan = {
      tasks: {
        w1: { files: { "src/w1/a.txt": "w1\n" } },
        w2a: { failAlways: true },
        w2b: { files: { "src/w2b/b.txt": "w2b\n" } },
        w3: {
          requireFiles: ["src/w1/a.txt", "src/w2a/a.txt", "src/w2b/b.txt"],
          files: { "src/w3/c.txt": "w3\n" },
        },
      },
    };
    const planPath = writePlan(tmpRoot, plan);
    const s1 = writeSpec(tmpRoot, "r");
    const mkTask = (id, extra = {}) => ({
      id,
      spec: s1,
      lane: "t19-main",
      writablePaths: [`src/${id}/**`],
      env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
      ...extra,
    });
    const manifest = writeManifest(tmpRoot, "resume", {
      name: "resume",
      maxConcurrency: 2,
      maxPerCli: 1,
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        mkTask("w1"),
        mkTask("w2a", { dependsOn: ["w1"] }),
        mkTask("w2b", { dependsOn: ["w1"] }),
        mkTask("w3", { dependsOn: ["w2a", "w2b"] }),
      ],
    });
    const first = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(first.status, 1, first.stdout + first.stderr);
    const runId = findRunIds(repoDir)[0];
    let state = readState(repoDir, runId);
    assert.equal(state.tasks.w1.status, "passed");
    assert.equal(state.tasks.w2a.status, "failed");
    assert.equal(state.tasks.w2b.status, "passed");
    assert.equal(state.tasks.w3.status, "skipped");
    const w1Started = state.tasks.w1.startedAt;
    const w2bStarted = state.tasks.w2b.startedAt;
    assert.deepEqual(readRecords(tmpRoot, "w3"), []);

    // fix the failing task in plan
    plan.tasks.w2a = { files: { "src/w2a/a.txt": "w2a\n" } };
    writePlan(tmpRoot, plan);

    const second = runCli(tmpRoot, repoDir, cfgPath, ["--batch-resume", runId]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    state = readState(repoDir, runId);
    for (const id of ["w1", "w2a", "w2b", "w3"]) {
      assert.equal(state.tasks[id].status, "passed", `${id}: ${state.tasks[id].status} ${state.tasks[id].error || ""}`);
    }
    // passed tasks were not rerun
    assert.equal(state.tasks.w1.startedAt, w1Started);
    assert.equal(state.tasks.w2b.startedAt, w2bStarted);
    assert.equal(readRecords(tmpRoot, "w1").filter((r) => r.phase === "done").length, 1);
    assert.equal(readRecords(tmpRoot, "w2b").filter((r) => r.phase === "done").length, 1);
    assert.equal(readRecords(tmpRoot, "w2a").filter((r) => r.phase === "done").length, 1);
    assert.equal(readRecords(tmpRoot, "w3").filter((r) => r.phase === "done").length, 1);
    const wtW3 = state.tasks.w3.worktree;
    assert.ok(fs.existsSync(path.join(wtW3, "src/w1/a.txt")));
    assert.ok(fs.existsSync(path.join(wtW3, "src/w2a/a.txt")));
    assert.ok(fs.existsSync(path.join(wtW3, "src/w2b/b.txt")));
    assert.match(second.stdout, /断点续跑/);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 9. Management subcommands: dry-run, status, cleanup protect/force
// ---------------------------------------------------------------------------

test("management: dry-run creates nothing & previews routing/env; cleanup protects dirty worktree then --force removes", () => {
  const tmpRoot = mkTmpRoot("mgmt");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const planPath = writePlan(tmpRoot, {
      tasks: { t1: { files: { "src/t1/a.txt": "t1\n" } } },
    });
    const s1 = writeSpec(tmpRoot, "t1");
    const manifest = writeManifest(tmpRoot, "mgmt", {
      name: "mgmt",
      maxConcurrency: 2,
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        {
          id: "t1",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/t1/**"],
          setupCmd: [
            `node -e "const fs=require('fs');fs.mkdirSync('src/t1',{recursive:true});fs.writeFileSync('src/t1/setup-ran.txt','setup-ok')"`,
          ],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}", SETUP_SLOT: "{slot}" },
        },
      ],
    });

    // dry-run
    const dry = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest, "--dry-run"]);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /\[Dry-Run\]/);
    assert.match(dry.stdout, /Wave 1/);
    assert.match(dry.stdout, /routing:/);
    assert.match(dry.stdout, /slot=1/);
    assert.match(dry.stdout, /ROS_DOMAIN_ID=1/);
    assert.match(dry.stdout, /SETUP_SLOT=1/);
    assert.match(dry.stdout, /worktree:/);
    assert.equal(fs.existsSync(path.join(repoDir, ".specs", ".runs")), false);
    assert.equal(fs.existsSync(path.join(tmpRoot, ".agent-wt")), false);
    assert.deepEqual(readRecords(tmpRoot, "t1"), []);
    assert.equal(git(repoDir, ["branch", "--list", "agent-router/*"]).stdout.trim(), "");

    // real run (also exercises setupCmd in worktree)
    const run = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const runId = findRunIds(repoDir)[0];
    const state = readState(repoDir, runId);
    assert.equal(state.tasks.t1.status, "passed");
    assert.ok(fs.existsSync(path.join(state.tasks.t1.worktree, "src/t1/setup-ran.txt")));
    assert.equal(
      fs.readFileSync(path.join(state.tasks.t1.worktree, "src/t1/setup-ran.txt"), "utf8"),
      "setup-ok"
    );

    // cleanup without --force protects dirty worktree
    const c1 = runCli(tmpRoot, repoDir, cfgPath, ["--batch-cleanup", runId]);
    assert.equal(c1.status, 0, c1.stdout + c1.stderr);
    assert.match(c1.stdout, /PROTECTED/);
    assert.equal(fs.existsSync(state.tasks.t1.worktree), true);
    assert.notEqual(git(repoDir, ["branch", "--list", state.tasks.t1.branch]).stdout.trim(), "");

    // cleanup with --force removes worktree & branch
    const c2 = runCli(tmpRoot, repoDir, cfgPath, ["--batch-cleanup", runId, "--force"]);
    assert.equal(c2.status, 0, c2.stdout + c2.stderr);
    assert.match(c2.stdout, /REMOVED/);
    assert.equal(fs.existsSync(state.tasks.t1.worktree), false);
    assert.equal(git(repoDir, ["branch", "--list", state.tasks.t1.branch]).stdout.trim(), "");
    assert.equal(git(repoDir, ["worktree", "list", "--porcelain"]).stdout.includes(state.tasks.t1.worktree), false);

    // status on missing runId fails cleanly
    const bad = runCli(tmpRoot, repoDir, cfgPath, ["--batch-status", "no-such-run"]);
    assert.equal(bad.status, 1);
  } finally {
    rmTmp(tmpRoot);
  }
});

test("batch ignorePaths auto-protects CLI metadata dirs, extractFailureReason summarizes logs, and preflight catches missing CLIs", () => {
  const tmpRoot = mkTmpRoot("meta-preflight");
  try {
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const s1 = writeSpec(tmpRoot, "t1");
    const { cfgPath } = writeConfig(tmpRoot);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));

    // 1. Default and custom non-empty ignorePaths both include CLI metadata dirs
    const mDefault = orchestrate.loadAndValidateManifest(
      writeManifest(tmpRoot, "m-def", {
        tasks: [{ id: "t1", spec: s1, lane: "t19-main" }],
      }),
      cfg,
      { baseDir: repoDir }
    );
    assert.ok(mDefault.ignorePaths.includes(".codeartsdoer/**"));
    assert.ok(mDefault.ignorePaths.includes(".security/**"));

    const mCustom = orchestrate.loadAndValidateManifest(
      writeManifest(tmpRoot, "m-cust", {
        ignorePaths: ["custom/**"],
        tasks: [{ id: "t1", spec: s1, lane: "t19-main" }],
      }),
      cfg,
      { baseDir: repoDir }
    );
    assert.ok(mCustom.ignorePaths.includes("custom/**"));
    assert.ok(mCustom.ignorePaths.includes(".codeartsdoer/**"));

    // 2. extractFailureReason pulls high-signal lines from log tail
    const fakeLog = path.join(tmpRoot, "fail.log");
    fs.writeFileSync(
      fakeLog,
      [
        "===== [agent-router] START =====",
        "[agent-router] worktree ready: /tmp/wt",
        "[Dispatch Fallback] cli1:m1 触发额度/套餐/启动故障，记录冷却(cli1:*)并切换下一候选...",
        "[Dispatch Summary] FAILED (exit=1) | ExecutedBy=cli2:m2 | Model=m2 | DirtyChanged=false",
        "===== [agent-router] END code=1 signal= time=2026-12-29 =====",
      ].join("\n"),
      "utf8"
    );
    const reason = orchestrate.extractFailureReason(fakeLog);
    assert.ok(reason && reason.includes("[Dispatch Summary] FAILED (exit=1)"));
    assert.ok(reason.includes("[Dispatch Fallback]"));

    // 3. preflightBatchClis catches missing CLI bins without touching git worktrees
    const missingCfg = {
      adapters: {
        ghost: { bin: "definitely-nonexistent-cli-xyz-99999", baseArgs: [], models: { m1: "m1" } },
      },
      lanes: {
        "t19-main": { maxTurns: 10, candidates: [{ cli: "ghost", model: "m1" }] },
      },
    };
    const issues = orchestrate.preflightBatchClis(mDefault, missingCfg, {
      binChecker: () => null,
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].taskId, "t1");
    assert.match(issues[0].reason, /不可执行|未在 PATH/);

    const okIssues = orchestrate.preflightBatchClis(mDefault, missingCfg, {
      binChecker: () => "/usr/bin/ghost",
    });
    assert.equal(okIssues.length, 0);
  } finally {
    rmTmp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// T23: Speed extraction and --batch-status Speed display
// ---------------------------------------------------------------------------

test("T23 orchestrate parses Speed from task logs and shows it in batch status", async () => {
  const tmpRoot = mkTmpRoot("speed-status");
  try {
    const runId = "t23-speed-run";
    const runDir = path.join(tmpRoot, ".specs", ".runs", runId);
    fs.mkdirSync(runDir, { recursive: true });
    const logPath = path.join(runDir, "task-a.log");
    fs.writeFileSync(
      logPath,
      [
        "[Dispatch Progress] fake1:m1 | OutTokens=10 | Speed=1.0 token/s | Elapsed=1.0s",
        "\u001b[0m[Dispatch Summary] SUCCESS | ExecutedBy=fake1:m1 | Model=m1 | Duration=20s | OutTokens=1240 | Speed=62.0 token/s",
      ].join("\n") + "\n",
      "utf8"
    );
    assert.equal(orchestrate.extractSpeedFromLog(logPath), "62.0 token/s");
    assert.equal(
      orchestrate.parseSpeedFromText("... | Speed=~40.0 token/s | next=1"),
      "~40.0 token/s"
    );
    assert.equal(
      orchestrate.parseSpeedFromText("... | Speed=-- token/s"),
      "-- token/s"
    );

    const state = {
      runId,
      name: "speed-test",
      manifestPath: path.join(tmpRoot, "manifest.json"),
      baseCommit: "deadbeef",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      tasks: {
        a: {
          id: "a",
          wave: 1,
          status: "passed",
          executedBy: "fake1:m1",
          speed: "62.0 token/s",
          exitCode: 0,
          changedFiles: [],
          durationSec: 20,
          logPath,
          worktree: path.join(tmpRoot, "wt-a"),
        },
      },
    };
    fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify(state, null, 2), "utf8");
    const lines = [];
    const origLog = console.log;
    console.log = (...args) => lines.push(args.join(" "));
    try {
      const code = await orchestrate.showBatchStatus(runId, {}, { workDir: tmpRoot });
      assert.equal(code, 0);
    } finally {
      console.log = origLog;
    }
    const out = lines.join("\n");
    assert.ok(out.includes("Speed"), out);
    assert.ok(out.includes("62.0 token/s"), out);
  } finally {
    rmTmp(tmpRoot);
  }
});
// ---------------------------------------------------------------------------
// T26: structured --result-file, failFast cancellation, hotspot routing
// ---------------------------------------------------------------------------

test("T26 structured result file is consumed and missing result falls back to log regex", () => {
  const tmpRoot = mkTmpRoot("result-file");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const planPath = writePlan(tmpRoot, {
      tasks: { t1: { files: { "src/t1/a.txt": "ok\n" } } },
    });
    const s1 = writeSpec(tmpRoot, "t1");
    const manifest = writeManifest(tmpRoot, "result", {
      name: "result",
      maxConcurrency: 2,
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        {
          id: "t1",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/t1/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
      ],
    });
    const res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const runId = findRunIds(repoDir)[0];
    const state = readState(repoDir, runId);
    const t1 = state.tasks.t1;
    assert.equal(t1.status, "passed");
    assert.equal(t1.executedBy, "cli1:model-a");
    assert.equal(t1.model, "model-a");
    assert.equal(t1.logicalModel, "model-a");
    assert.ok(t1.resultPath, "resultPath recorded in state");
    assert.equal(fs.existsSync(t1.resultPath), true);
    const resultJson = JSON.parse(fs.readFileSync(t1.resultPath, "utf8"));
    assert.equal(resultJson.schemaVersion, 1);
    assert.equal(resultJson.exitCode, 0);
    assert.equal(resultJson.executedBy, "cli1:model-a");

    // Pure unit: structured JSON preferred over log text.
    const structuredPath = path.join(tmpRoot, "structured.result.json");
    fs.writeFileSync(
      structuredPath,
      JSON.stringify({
        executedBy: "cliX:mA",
        model: "mA",
        logicalModel: "mA-logical",
        effort: "high",
        context: "200k",
        durationSec: 7,
        inputTokens: 120,
        outputTokens: 45,
        speedTokPerSec: 12.5,
        speedMode: "measured",
        reason: null,
        fallbackCount: 1,
      }),
      "utf8"
    );
    const unitLog = path.join(tmpRoot, "unit.log");
    fs.writeFileSync(
      unitLog,
      "[Dispatch Summary] SUCCESS | ExecutedBy=cliY:mB | Speed=99.0 tok/s\n",
      "utf8"
    );
    const tStruct = orchestrate.extractTaskTelemetry(structuredPath, unitLog);
    assert.equal(tStruct.executedBy, "cliX:mA");
    assert.equal(tStruct.logicalModel, "mA-logical");
    assert.equal(tStruct.inputTokens, 120);
    assert.equal(tStruct.outputTokens, 45);
    assert.equal(tStruct.speedTokPerSec, 12.5);
    assert.equal(tStruct.speedMode, "measured");
    assert.equal(tStruct.speed, "12.5 tok/s");
    assert.equal(tStruct.durationSec, 7);
    assert.equal(tStruct.fallbackCount, 1);

    // Missing result file -> fallback to log regex.
    const tFallback = orchestrate.extractTaskTelemetry(
      path.join(tmpRoot, "missing.result.json"),
      unitLog
    );
    assert.equal(tFallback.executedBy, "cliY:mB");
    assert.equal(tFallback.speed, "99.0 tok/s");
  } finally {
    rmTmp(tmpRoot);
  }
});

test("T26 failFast aborts in-flight slow task and marks it cancelled", () => {
  const tmpRoot = mkTmpRoot("failfast");
  try {
    const { cfgPath } = writeConfig(tmpRoot);
    const repoDir = path.join(tmpRoot, "repo");
    initRepo(repoDir);
    const planPath = writePlan(tmpRoot, {
      tasks: {
        fast: { failAlways: true },
        slow: { sleepMs: 12000, files: { "src/slow/a.txt": "never\n" } },
      },
    });
    const s1 = writeSpec(tmpRoot, "ff");
    const manifest = writeManifest(tmpRoot, "failfast", {
      name: "failfast",
      maxConcurrency: 2,
      maxPerCli: 1,
      cliDistribution: "spread",
      failFast: true,
      env: { MOCK_PLAN: planPath, MOCK_RECORD_DIR: path.join(tmpRoot, "records") },
      tasks: [
        {
          id: "fast",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/fast/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
        {
          id: "slow",
          spec: s1,
          lane: "t19-main",
          writablePaths: ["src/slow/**"],
          env: { MOCK_TASK_ID: "{taskId}", ROS_DOMAIN_ID: "{slot}" },
        },
      ],
    });
    const startedAt = Date.now();
    const res = runCli(tmpRoot, repoDir, cfgPath, ["--batch", manifest]);
    const wallMs = Date.now() - startedAt;
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.ok(wallMs < 10000, `failFast should cancel slow task quickly, took ${wallMs}ms`);
    const runId = findRunIds(repoDir)[0];
    const state = readState(repoDir, runId);
    assert.equal(state.tasks.fast.status, "failed");
    assert.equal(state.tasks.slow.status, "cancelled");
    assert.match(state.tasks.slow.error || "", /failFast/);
    assert.equal(
      readRecords(tmpRoot, "slow").some((r) => r.phase === "done"),
      false
    );
  } finally {
    rmTmp(tmpRoot);
  }
});

test("T26 selectSpreadRouting avoids cli:model hotspot when CLI loads tie", () => {
  const cfg = unitCfg();
  const task = { id: "t", lane: "laneA" };
  const opts = { maxPerCli: 2, cliDistribution: "spread" };
  const rHot = orchestrate.selectSpreadRouting(
    task,
    cfg,
    {},
    { cli1: 1, cli2: 1, cli3: 1 },
    {
      ...opts,
      inFlightByKey: { "cli1:model-a": 1, "cli2:model-a": 0, "cli3:model-a": 0 },
    }
  );
  assert.equal(rHot.ready, true);
  assert.equal(rHot.assignedCli, "cli2");
  assert.equal(rHot.assignedKey, "cli2:model-a");

  const rPlain = orchestrate.selectSpreadRouting(task, cfg, {}, { cli1: 1, cli2: 1, cli3: 1 }, opts);
  assert.equal(rPlain.assignedCli, "cli1");
  assert.equal(rPlain.assignedKey, "cli1:model-a");
});
