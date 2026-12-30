"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const DISPATCH_PATH = path.resolve(
  __dirname,
  "../skills/multi-cli-agent-router/scripts/dispatch.js"
);
const UTILS_PATH = path.resolve(
  __dirname,
  "../skills/multi-cli-agent-router/scripts/lib/utils.js"
);
const ERRORS_PATH = path.resolve(
  __dirname,
  "../skills/multi-cli-agent-router/scripts/lib/errors.js"
);
const METRICS_PATH = path.resolve(
  __dirname,
  "../skills/multi-cli-agent-router/scripts/lib/metrics.js"
);

const utils = require(UTILS_PATH);
const errors = require(ERRORS_PATH);
const metrics = require(METRICS_PATH);
const dispatch = require(DISPATCH_PATH);

const IS_WIN = process.platform === "win32";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

function runNodeChild(scriptPath, args = [], opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    child.on("error", (err) => resolve({ status: null, stdout, stderr: String(err) }));
  });
}

// ---------------------------------------------------------------------------
// lib/utils.js
// ---------------------------------------------------------------------------

test("T25 utils exports zero-dependency primitives and atomic writers work", () => {
  for (const name of [
    "isPlainObject",
    "sleepSync",
    "writeTextAtomic",
    "writeJsonAtomic",
    "killChildProcessTree",
    "checkBinExists",
    "escapeCmdArg",
    "unwrapNpmCmdShim",
    "resolveSpawnSpec",
  ]) {
    assert.equal(typeof utils[name], "function", `${name} exported`);
  }
  assert.equal(utils.isPlainObject({}), true);
  assert.equal(utils.isPlainObject([]), false);
  assert.equal(utils.isPlainObject(null), false);
  assert.doesNotThrow(() => utils.sleepSync(1));
  assert.doesNotThrow(() => utils.killChildProcessTree(null));

  const dir = makeTempDir("t25-utils-");
  try {
    const txt = path.join(dir, "a", "b", "note.txt");
    utils.writeTextAtomic(txt, "hello");
    assert.equal(fs.readFileSync(txt, "utf8"), "hello");
    const jsonPath = path.join(dir, "c", "data.json");
    utils.writeJsonAtomic(jsonPath, { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath, "utf8")), { ok: true });
    assert.equal(fs.readdirSync(path.dirname(jsonPath)).filter((f) => f.endsWith(".tmp")).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T25 resolveSpawnSpec L1 non-win32 and L2 win32 .exe/.com stay shell-free", () => {
  const args = ["-p", "hello world"];
  assert.deepEqual(utils.resolveSpawnSpec("codebuddy", args, "linux", () => "/usr/bin/codebuddy"), {
    cmd: "codebuddy",
    args,
    shell: false,
  });
  assert.deepEqual(utils.resolveSpawnSpec("codebuddy", args, "win32", () => "C:\\bin\\codebuddy.EXE"), {
    cmd: "C:\\bin\\codebuddy.EXE",
    args,
    shell: false,
  });
  assert.deepEqual(utils.resolveSpawnSpec("tool", args, "win32", () => "C:\\bin\\tool.COM"), {
    cmd: "C:\\bin\\tool.COM",
    args,
    shell: false,
  });
});

test("T25 unwrapNpmCmdShim recognizes npm cmd-shim variants and rejects custom SET .cmd", () => {
  const dir = makeTempDir("t25-shim-");
  try {
    const cliJs = writeFile(path.join(dir, "node_modules", "pkg", "cli.js"), "console.log('ok');\n");
    const shimA = writeFile(
      path.join(dir, "tool-a.cmd"),
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        "",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        "",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*',
      ].join("\r\n")
    );
    const unwrappedA = utils.unwrapNpmCmdShim(shimA);
    assert.ok(unwrappedA);
    assert.equal(unwrappedA.scriptPath, cliJs);
    assert.equal(unwrappedA.nodeBin, process.execPath);

    const entryJs = writeFile(path.join(dir, "entry.js"), "console.log('entry');\n");
    const shimB = writeFile(
      path.join(dir, "tool-b.cmd"),
      [
        "@SETLOCAL",
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\entry.js" %*',
        ") ELSE (",
        "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
        '  node  "%~dp0\\entry.js" %*',
        ")",
      ].join("\r\n")
    );
    const unwrappedB = utils.unwrapNpmCmdShim(shimB);
    assert.ok(unwrappedB);
    assert.equal(unwrappedB.scriptPath, entryJs);
    assert.equal(unwrappedB.nodeBin, process.execPath);

    const customCmd = writeFile(
      path.join(dir, "custom.cmd"),
      [
        "@echo off",
        "SET CUSTOM_FLAG=1",
        'node "%~dp0\\entry.js" %*',
      ].join("\r\n")
    );
    assert.equal(utils.unwrapNpmCmdShim(customCmd), null);
    assert.equal(utils.unwrapNpmCmdShim(path.join(dir, "missing.cmd")), null);

    const missingEntryCmd = writeFile(
      path.join(dir, "missing-entry.cmd"),
      shimA.replace("pkg\\cli.js", "pkg\\not-there.js")
    );
    assert.equal(utils.unwrapNpmCmdShim(missingEntryCmd), null);

    const padded = writeFile(
      path.join(dir, "padded.cmd"),
      `rem ${"x".repeat(4200)}\r\n${fs.readFileSync(shimA, "utf8")}`
    );
    assert.equal(utils.unwrapNpmCmdShim(padded), null, "only first 4KB is inspected");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T25 unwrapNpmCmdShim prefers sibling node.exe when present", () => {
  const dir = makeTempDir("t25-shim-node-");
  try {
    const entryJs = writeFile(path.join(dir, "entry.js"), "console.log('x');\n");
    const siblingNode = writeFile(path.join(dir, "node.exe"), "fake");
    const cmdPath = writeFile(
      path.join(dir, "pkg.cmd"),
      [
        "@SETLOCAL",
        '@IF EXIST "%~dp0\\node.exe" (',
        '  "%~dp0\\node.exe"  "%~dp0\\entry.js" %*',
        ") ELSE (",
        "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
        '  node  "%~dp0\\entry.js" %*',
        ")",
      ].join("\r\n")
    );
    const unwrapped = utils.unwrapNpmCmdShim(cmdPath);
    assert.deepEqual(unwrapped, { nodeBin: siblingNode, scriptPath: entryJs });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T25 resolveSpawnSpec L2 unwraps npm .cmd shim directly to node script", () => {
  const dir = makeTempDir("t25-l2-");
  try {
    const cliJs = writeFile(path.join(dir, "cli.js"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const shim = writeFile(
      path.join(dir, "demo.cmd"),
      [
        "@ECHO off",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & "%_prog%"  "%dp0%\\cli.js" %*',
        "EXIT /b %errorlevel%",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
      ].join("\r\n")
    );
    const spec = utils.resolveSpawnSpec(shim, ["--model", "m1", "say hi"], "win32");
    assert.equal(spec.shell, false);
    assert.equal(spec.cmd, process.execPath);
    assert.deepEqual(spec.args, [cliJs, "--model", "m1", "say hi"]);
    assert.equal(spec.windowsVerbatimArguments, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "T25 L2 real npm .cmd shim runs node script directly with exact args",
  { skip: !IS_WIN },
  async () => {
    const dir = makeTempDir("t25-l2-run-");
    try {
      const cliJs = writeFile(
        path.join(dir, "cli.js"),
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n"
      );
      const shim = writeFile(
        path.join(dir, "demo.cmd"),
        [
          "@ECHO off",
          "GOTO start",
          ":find_dp0",
          "SET dp0=%~dp0",
          "EXIT /b",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ") ELSE (",
          '  SET "_prog=node"',
          "  SET PATHEXT=%PATHEXT:;.JS;=;%",
          ")",
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\cli.js" %*',
        ].join("\r\n")
      );
      const args = ["--flag", "hello & world", "a b", "100%"];
      const spec = utils.resolveSpawnSpec(shim, args, "win32");
      assert.equal(spec.cmd, process.execPath);
      assert.equal(spec.args[0], cliJs);
      const res = await dispatch.runAdapterAsync(spec, { timeoutMs: 15000 });
      assert.equal(res.status, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.stdout), args);
      assert.ok(!/DEP0190/.test(res.stderr || ""));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test("T25 resolveSpawnSpec L3 wraps custom SET .cmd via ComSpec /d /s /c without shell:true", () => {
  const args = ["-p", "hello & world", "100%", "a b", "x|y"];
  const spec = utils.resolveSpawnSpec("codebuddy", args, "win32", () => "C:\\bin\\codebuddy.cmd");
  assert.equal(spec.cmd, process.env.ComSpec || "cmd.exe");
  assert.equal(spec.shell, false);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(
    spec.args[3],
    `"${[
      "C:\\bin\\codebuddy.cmd",
      "-p",
      '"hello & world"',
      '"100%%"',
      '"a b"',
      '"x|y"',
    ].join(" ")}"`
  );

  // Unresolved command still falls into the explicit ComSpec L3 form.
  const unresolved = utils.resolveSpawnSpec("not-a-real-cli", ["a b"], "win32", () => null);
  assert.equal(unresolved.cmd, process.env.ComSpec || "cmd.exe");
  assert.equal(unresolved.shell, false);
  assert.equal(unresolved.windowsVerbatimArguments, true);
  assert.equal(unresolved.args[3], `"not-a-real-cli "a b""`);
});

test(
  "T25 L3 custom SET .cmd forwards & / % / spaces and emits no DEP0190",
  { skip: !IS_WIN },
  async () => {
    const dir = makeTempDir("t25-l3-run-");
    try {
      const echoJs = writeFile(
        path.join(dir, "echo-args.js"),
        "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n"
      );
      const customCmd = writeFile(
        path.join(dir, "custom.cmd"),
        [
          "@echo off",
          "SET CUSTOM_FLAG=1",
          `"${process.execPath}" "%~dp0\\echo-args.js" %*`,
        ].join("\r\n")
      );
      assert.equal(utils.unwrapNpmCmdShim(customCmd), null);
      const args = ["hello & world", "a b", "100%", "x|y"];
      const spec = utils.resolveSpawnSpec(customCmd, args, "win32");
      assert.equal(spec.cmd, process.env.ComSpec || "cmd.exe");
      assert.equal(spec.shell, false);
      assert.equal(spec.windowsVerbatimArguments, true);

      // Run through an isolated child process so any Node DEP0190 warning on
      // its stderr is observable, regardless of the host Node version.
      const runner = writeFile(
        path.join(dir, "runner.js"),
        [
          '"use strict";',
          `const dispatch = require(${JSON.stringify(DISPATCH_PATH)});`,
          `const utils = require(${JSON.stringify(UTILS_PATH)});`,
          `(async () => {`,
          `  const spec = utils.resolveSpawnSpec(${JSON.stringify(customCmd)}, ${JSON.stringify(args)}, "win32");`,
          `  const res = await dispatch.runAdapterAsync(spec, { timeoutMs: 15000 });`,
          `  process.stdout.write(JSON.stringify(res));`,
          `})();`,
        ].join("\n")
      );
      const child = await runNodeChild(runner, [], {
        env: { ...process.env, NODE_NO_WARNINGS: "0" },
      });
      assert.equal(child.status, 0, child.stderr);
      assert.ok(!/DEP0190/.test(child.stderr), `unexpected DEP0190: ${child.stderr}`);
      const res = JSON.parse(child.stdout);
      assert.equal(res.status, 0, res.stderr);
      assert.ok(!/DEP0190/.test(res.stderr || ""));
      const argv = JSON.parse(res.stdout);
      assert.equal(argv[0], "hello & world");
      assert.equal(argv[1], "a b");
      assert.equal(argv[2].replace(/%%/g, "%"), "100%");
      assert.ok(argv[2].includes("100%"));
      assert.equal(argv[3], "x|y");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

// ---------------------------------------------------------------------------
// lib/errors.js
// ---------------------------------------------------------------------------

test("T25 errors.js exports unified regex constants", () => {
  assert.ok(errors.DEFAULT_QUOTA_RE instanceof RegExp);
  assert.ok(errors.PLATFORM_COOLDOWN_RE instanceof RegExp);
  assert.ok(errors.PSEUDO_SUCCESS_RE instanceof RegExp);
  assert.ok(errors.UNKNOWN_OPTION_RE instanceof RegExp);
  assert.equal(errors.DEFAULT_QUOTA_RE.test("HTTP 429 rate limit"), true);
  assert.equal(errors.PLATFORM_COOLDOWN_RE.test("401 unauthorized"), true);
  assert.equal(errors.PSEUDO_SUCCESS_RE.test("认证失败"), true);
  assert.equal(errors.UNKNOWN_OPTION_RE.test("unknown option --foo"), true);

  // dispatch re-exports stay in sync with errors.js (single source of truth).
  assert.equal(dispatch.DEFAULT_QUOTA_RE, errors.DEFAULT_QUOTA_RE);
  assert.equal(dispatch.PLATFORM_COOLDOWN_RE, errors.PLATFORM_COOLDOWN_RE);
});

test("T25 isStructuredJsonError / isStructuredJsonSuccess recognize result and NDJSON error shapes", () => {
  assert.equal(errors.isStructuredJsonError(JSON.stringify({ type: "result", is_error: true })), true);
  assert.equal(errors.isStructuredJsonError(JSON.stringify({ type: "result", subtype: "error" })), true);
  assert.equal(
    errors.isStructuredJsonError(JSON.stringify({ type: "result", subtype: "error_during_execution" })),
    true
  );
  assert.equal(errors.isStructuredJsonError(JSON.stringify({ type: "result", error: "boom" })), true);
  assert.equal(
    errors.isStructuredJsonError(JSON.stringify({ type: "result", api_error_status: 400 })),
    true
  );
  for (const type of ["turn.failed", "error", "run_error"]) {
    assert.equal(errors.isStructuredJsonError(JSON.stringify({ type })), true, type);
  }
  assert.equal(errors.isStructuredJsonError(JSON.stringify({ stopReason: "error" })), true);
  assert.equal(errors.isStructuredJsonError(JSON.stringify({ stopReason: "run_error" })), true);
  assert.equal(
    errors.isStructuredJsonError(
      [JSON.stringify({ type: "message" }), JSON.stringify({ type: "result", is_error: true })].join("\n")
    ),
    true
  );
  assert.equal(errors.isStructuredJsonError(JSON.stringify({ type: "result", subtype: "success" })), false);
  assert.equal(errors.isStructuredJsonError("plain text output"), false);
  assert.equal(errors.isStructuredJsonError(""), false);

  assert.equal(
    errors.isStructuredJsonSuccess(JSON.stringify({ type: "result", subtype: "success", is_error: false })),
    true
  );
  assert.equal(
    errors.isStructuredJsonSuccess(JSON.stringify({ type: "result", subtype: "success", is_error: true })),
    false
  );
  assert.equal(
    errors.isStructuredJsonSuccess(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } }),
      ].join("\n")
    ),
    true
  );
  assert.equal(
    errors.isStructuredJsonSuccess(
      JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] })
    ),
    true
  );
  assert.equal(
    errors.isStructuredJsonSuccess(
      JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] })
    ),
    false
  );
  assert.equal(errors.isStructuredJsonSuccess("OK"), false);
});

test("T25 isPseudoSuccessError prioritizes structured JSON errors even when files changed", () => {
  const structuredError = {
    status: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "quota exceeded",
    }),
    stderr: "",
  };
  const adapter = { quotaErrorRegex: "(认证失败|文件夹未被信任)" };

  // Structured JSON error must be flagged regardless of noFilesModified.
  assert.equal(errors.isPseudoSuccessError(structuredError, adapter, true), true);
  assert.equal(errors.isPseudoSuccessError(structuredError, adapter, false), true);
  assert.equal(errors.isPseudoSuccessError(structuredError, {}, false), true);
  assert.equal(errors.isPseudoSuccessError(structuredError, null, false), true);

  const structuredTurnFailed = {
    status: 0,
    stdout: JSON.stringify({ type: "turn.failed", error: { message: "rate limit" } }),
    stderr: "",
  };
  assert.equal(errors.isPseudoSuccessError(structuredTurnFailed, adapter, false), true);

  // Legacy regex path only applies when files were not modified.
  const authText = { status: 0, stdout: "认证失败，缺少环境变量", stderr: "" };
  assert.equal(errors.isPseudoSuccessError(authText, adapter, true), true);
  assert.equal(errors.isPseudoSuccessError(authText, adapter, false), false);
  assert.equal(errors.isPseudoSuccessError(authText, adapter, undefined), true);
  assert.equal(errors.isPseudoSuccessError({ status: 1, stdout: "认证失败" }, adapter, true), false);
  assert.equal(
    errors.isPseudoSuccessError({ status: 0, stdout: "", stderr: "", error: new Error("x") }, adapter, true),
    false
  );
  assert.equal(
    errors.isPseudoSuccessError({ status: 0, stdout: "normal OK", stderr: "" }, adapter, true),
    false
  );
});

// ---------------------------------------------------------------------------
// lib/metrics.js
// ---------------------------------------------------------------------------

test("T25 metrics appendMetric adds schemaVersion, creates dirs and parseSinceDuration parses units", () => {
  const dir = makeTempDir("t25-metrics-");
  try {
    const file = path.join(dir, "nested", "metrics.jsonl");
    assert.equal(
      metrics.appendMetric(file, { lane: "main", status: 0, executedBy: "cli:m" }),
      true
    );
    metrics.appendMetric(file, { schemaVersion: 9, lane: "scout", status: 1, executedBy: "cli2:m2" });
    const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    const first = JSON.parse(lines[0]);
    assert.equal(first.schemaVersion, 1);
    assert.equal(first.lane, "main");
    const second = JSON.parse(lines[1]);
    assert.equal(second.schemaVersion, 9);
    assert.equal(fs.existsSync(`${file}.lock`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(metrics.parseSinceDuration("30m"), 30 * 60 * 1000);
  assert.equal(metrics.parseSinceDuration("24h"), 24 * 60 * 60 * 1000);
  assert.equal(metrics.parseSinceDuration("7d"), 7 * 24 * 60 * 60 * 1000);
  assert.equal(metrics.parseSinceDuration("1w"), 7 * 24 * 60 * 60 * 1000);
  assert.equal(metrics.parseSinceDuration("1h30m"), 90 * 60 * 1000);
  for (const bad of ["", "abc", "10x", "-5m", "24", null, undefined, 12345]) {
    assert.equal(metrics.parseSinceDuration(bad), null, `invalid duration ${String(bad)}`);
  }
});

test("T25 metrics appendMetric is safe under concurrent multi-process writes", { timeout: 30000 }, async () => {
  const dir = makeTempDir("t25-metrics-conc-");
  try {
    const file = path.join(dir, "metrics.jsonl");
    const worker = writeFile(
      path.join(dir, "worker.js"),
      [
        '"use strict";',
        `const { appendMetric } = require(${JSON.stringify(METRICS_PATH)});`,
        "const file = process.argv[2];",
        "const workerId = process.argv[3];",
        "for (let i = 0; i < 12; i++) {",
        "  const ok = appendMetric(file, {",
        "    ts: new Date().toISOString(),",
        '    lane: "main",',
        '    executedBy: `cli${workerId}:m${i % 2}`,',
        "    status: i % 3 === 0 ? 1 : 0,",
        "    fallbackCount: i % 2,",
        "    durationSec: 2,",
        "    inputTokens: 10,",
        "    outputTokens: 20,",
        "    tokensPerSec: 10,",
        "  });",
        "  if (!ok) process.exit(2);",
        "}",
      ].join("\n")
    );
    const workers = 4;
    const results = await Promise.all(
      Array.from({ length: workers }, (_, idx) =>
        runNodeChild(worker, [file, String(idx)])
      )
    );
    for (const res of results) {
      assert.equal(res.status, 0, res.stderr);
    }
    const records = metrics.readMetrics(file);
    assert.equal(records.length, workers * 12);
    assert.equal(fs.existsSync(`${file}.lock`), false);
    const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, workers * 12);
    for (const line of lines) {
      const rec = JSON.parse(line);
      assert.equal(rec.schemaVersion, 1);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T25 metrics readMetrics supports --since filtering and skips malformed lines", () => {
  const dir = makeTempDir("t25-metrics-read-");
  try {
    const file = path.join(dir, "metrics.jsonl");
    const now = Date.now();
    const oldTs = new Date(now - 48 * 60 * 60 * 1000).toISOString();
    const recentTs = new Date(now - 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ schemaVersion: 1, ts: oldTs, lane: "main", status: 1 }),
        "not-json-garbage",
        "",
        JSON.stringify({ schemaVersion: 1, ts: recentTs, lane: "main", status: 0 }),
        JSON.stringify({ schemaVersion: 1, lane: "scout", status: 0 }),
      ].join("\n") + "\n",
      "utf8"
    );
    assert.equal(metrics.readMetrics(file).length, 3);
    assert.deepEqual(
      metrics.readMetrics(file, { since: "24h" }).map((r) => r.status),
      [0]
    );
    assert.deepEqual(
      metrics.readMetrics(file, { since: "7d" }).map((r) => r.status),
      [1, 0]
    );
    assert.deepEqual(
      metrics.readMetrics(file, { since: 7 * 24 * 60 * 60 * 1000 }).map((r) => r.status),
      [1, 0]
    );
    assert.throws(() => metrics.readMetrics(file, { since: "bogus" }), /since/);
    assert.deepEqual(metrics.readMetrics(path.join(dir, "missing.jsonl")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T25 metrics aggregateMetrics computes totals, dimensions and formatMetricsReport renders them", () => {
  const records = [
    {
      ts: new Date().toISOString(),
      lane: "main",
      executedBy: "cliA:m1",
      status: 0,
      fallbackCount: 0,
      durationSec: 10,
      inputTokens: 100,
      outputTokens: 200,
      tokensPerSec: 20,
    },
    {
      ts: new Date().toISOString(),
      lane: "main",
      executedBy: "cliA:m1",
      status: 1,
      fallbackCount: 1,
      durationSec: 20,
      inputTokens: 50,
      outputTokens: 0,
      tokensPerSec: 0,
    },
    {
      ts: new Date().toISOString(),
      lane: "scout",
      executedBy: "cliB:m2",
      status: 0,
      fallbackCount: 0,
      durationSec: 30,
      inputTokens: 10,
      outputTokens: 40,
      tokensPerSec: 10,
    },
  ];
  const summary = metrics.aggregateMetrics(records);
  assert.equal(summary.total, 3);
  assert.equal(summary.success, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.successRate, 0.6667);
  assert.equal(summary.fallbackTotal, 1);
  assert.equal(summary.avgDurationSec, 20);
  assert.equal(summary.totalInputTokens, 160);
  assert.equal(summary.totalOutputTokens, 240);
  assert.equal(summary.avgSpeedTokPerSec, 15);

  assert.equal(summary.byCli.cliA.total, 2);
  assert.equal(summary.byCli.cliA.success, 1);
  assert.equal(summary.byCli.cliA.failed, 1);
  assert.equal(summary.byCli.cliA.successRate, 0.5);
  assert.equal(summary.byCli.cliA.fallbackTotal, 1);
  assert.equal(summary.byCli.cliA.avgDurationSec, 15);
  assert.equal(summary.byCli.cliA.avgSpeedTokPerSec, 20);
  assert.equal(summary.byCli.cliB.total, 1);
  assert.equal(summary.byModel.m1.total, 2);
  assert.equal(summary.byModel.m2.total, 1);
  assert.equal(summary.byLane.main.total, 2);
  assert.equal(summary.byLane.scout.total, 1);
  assert.equal(summary.byLane.scout.successRate, 1);

  const empty = metrics.aggregateMetrics([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.successRate, 0);
  assert.deepEqual(empty.byCli, {});
  assert.deepEqual(empty.byModel, {});
  assert.deepEqual(empty.byLane, {});

  const report = metrics.formatMetricsReport(summary);
  assert.match(report, /Agent Router Metrics/);
  assert.match(report, /Total: 3/);
  assert.match(report, /SuccessRate: 66\.7%/);
  assert.match(report, /AvgSpeedTokPerSec: 15\.0 token\/s/);
  assert.match(report, /speed=20\.0 token\/s/);
  assert.match(report, /By CLI:/);
  assert.match(report, /cliA/);
  assert.match(report, /By Model:/);
  assert.match(report, /m2/);
  assert.match(report, /By Lane:/);
  assert.match(report, /scout/);
});

// ---------------------------------------------------------------------------
// dispatch.js: runAdapterAsync AbortSignal, parseArgs, --result-file, --stats, cooldown
// ---------------------------------------------------------------------------

test("T25 runAdapterAsync supports pre-aborted and mid-flight AbortSignal with ABORT_ERR", async () => {
  const pre = new AbortController();
  pre.abort();
  const preRes = await dispatch.runAdapterAsync(
    { cmd: process.execPath, args: ["-e", "console.log('never')"], shell: false },
    { timeoutMs: 5000, signal: pre.signal }
  );
  assert.equal(preRes.status, null);
  assert.ok(preRes.error);
  assert.equal(preRes.error.code, "ABORT_ERR");
  assert.equal(preRes.stdout, "");

  const ac = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => ac.abort(), 150);
  const res = await dispatch.runAdapterAsync(
    {
      cmd: process.execPath,
      args: ["-e", "console.log('started'); setInterval(() => {}, 1000);"],
      shell: false,
    },
    { timeoutMs: 10000, signal: ac.signal }
  );
  clearTimeout(timer);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `abort should resolve promptly (elapsed=${elapsed}ms)`);
  assert.ok(res.error, "expected abort error");
  assert.equal(res.error.code, "ABORT_ERR");
  assert.notEqual(res.status, 0);
  assert.ok(res.stdout.includes("started"));
});

test("T25 dispatch parseArgs supports --result-file, --stats, --since and --json", () => {
  const parsed = dispatch.parseArgs([
    "--stats",
    "--json",
    "--since",
    "24h",
    "--result-file",
    "out.json",
  ]);
  assert.equal(parsed.stats, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.since, "24h");
  assert.equal(parsed.resultFile, "out.json");
  assert.throws(() => dispatch.parseArgs(["--since"]), /缺少值/);
  assert.throws(() => dispatch.parseArgs(["--result-file"]), /缺少值/);
});

function initE2ERepo() {
  const root = makeTempDir("t25-e2e-");
  const repo = path.join(root, "repo");
  const aux = path.join(root, "aux");
  const tempDir = path.join(root, "tmp");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(aux, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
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
  return { root, repo, aux, tempDir };
}

function writeE2EConfig(aux, candidates) {
  const adapters = {};
  const laneCandidates = [];
  for (const c of candidates) {
    adapters[c.cli] = {
      bin: process.execPath,
      baseArgs: [c.scriptPath],
      effortFlag: "",
      contextFlag: "",
      attachFlag: "",
      positionalPrompt: false,
      models: {
        [c.model]: { tier: "low", reasoningEffort: "low", contextWindow: "200k" },
      },
    };
    laneCandidates.push({ cli: c.cli, model: c.model });
  }
  const configPath = path.join(aux, "router.config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        adapters,
        lanes: { main: { maxTurns: 10, candidates: laneCandidates } },
        hooks: { preDispatch: [], postVerify: [] },
      },
      null,
      2
    ),
    "utf8"
  );
  return configPath;
}

function runDispatchE2E(ctx, configPath, extraArgs = [], extraEnv = {}) {
  const specPath = path.join(ctx.aux, "T25-spec.md");
  if (!fs.existsSync(specPath)) fs.writeFileSync(specPath, "# spec\n", "utf8");
  const env = {
    ...process.env,
    USERPROFILE: ctx.aux,
    HOME: ctx.aux,
    TEMP: ctx.tempDir,
    TMP: ctx.tempDir,
    TMPDIR: ctx.tempDir,
    ...extraEnv,
  };
  const res = spawnSync(
    process.execPath,
    [
      DISPATCH_PATH,
      "--lane",
      "main",
      "--spec",
      specPath,
      "--dir",
      ctx.repo,
      "--config",
      configPath,
      "--no-cooldown",
      "--no-auto-trust",
      ...extraArgs,
    ],
    { cwd: ctx.repo, encoding: "utf8", shell: false, env }
  );
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

test("T25 dispatch --result-file writes structured success result", () => {
  const ctx = initE2ERepo();
  try {
    const script = writeFile(
      path.join(ctx.aux, "fake-ok.js"),
      [
        '"use strict";',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), "src"), { recursive: true });',
        'fs.writeFileSync(path.join(process.cwd(), "src", "out.txt"), "ok\\n", "utf8");',
        'console.log(JSON.stringify({ type: "result", usage: { input_tokens: 7, output_tokens: 70 }, num_turns: 1 }));',
        "process.exit(0);",
      ].join("\n")
    );
    const configPath = writeE2EConfig(ctx.aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const resultFile = path.join(ctx.aux, "result-success.json");
    const res = runDispatchE2E(ctx, configPath, ["--result-file", resultFile]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.ok(fs.existsSync(resultFile));
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.lane, "main");
    assert.equal(result.profile, "quality");
    assert.equal(result.cli, "fake1");
    assert.equal(result.logicalModel, "m1");
    assert.equal(result.model, "m1");
    assert.equal(result.executedBy, "fake1:m1");
    assert.equal(result.effort, "low");
    assert.equal(result.context, "200k");
    assert.equal(typeof result.durationSec, "number");
    assert.equal(result.dirtyChanged, true);
    assert.equal(result.fallbackCount, 0);
    assert.equal(result.inputTokens, 7);
    assert.equal(result.outputTokens, 70);
    assert.ok(result.speedTokPerSec > 0);
    assert.equal(result.speedMode, "measured");
    assert.equal(result.reason, "success");
    assert.ok(Array.isArray(result.attempts));
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].status, 0);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test("T25 dispatch --result-file writes structured failure result", () => {
  const ctx = initE2ERepo();
  try {
    const script = writeFile(
      path.join(ctx.aux, "fake-fail.js"),
      ['"use strict";', 'console.error("boom failure");', "process.exit(1);"].join("\n")
    );
    const configPath = writeE2EConfig(ctx.aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const resultFile = path.join(ctx.aux, "result-failure.json");
    const res = runDispatchE2E(ctx, configPath, ["--result-file", resultFile]);
    assert.equal(res.status, 1, `stderr=${res.stderr}`);
    const result = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.cli, "fake1");
    assert.equal(result.executedBy, "fake1:m1");
    assert.equal(result.fallbackCount, 0);
    assert.equal(result.reason, "failed");
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0].status, 1);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test("T25 dispatch --stats --json aggregates metrics with --since filtering", () => {
  const ctx = initE2ERepo();
  try {
    const now = Date.now();
    const metricsFile = path.join(ctx.aux, ".agent-router-metrics.jsonl");
    fs.writeFileSync(
      metricsFile,
      [
        JSON.stringify({
          schemaVersion: 1,
          ts: new Date(now - 48 * 60 * 60 * 1000).toISOString(),
          lane: "main",
          executedBy: "cliA:m1",
          status: 0,
          durationSec: 5,
          inputTokens: 10,
          outputTokens: 20,
          tokensPerSec: 10,
          fallbackCount: 0,
        }),
        JSON.stringify({
          schemaVersion: 1,
          ts: new Date(now - 60 * 60 * 1000).toISOString(),
          lane: "main",
          executedBy: "cliA:m1",
          status: 1,
          durationSec: 15,
          inputTokens: 30,
          outputTokens: 40,
          tokensPerSec: 20,
          fallbackCount: 2,
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const env = {
      ...process.env,
      USERPROFILE: ctx.aux,
      HOME: ctx.aux,
      TEMP: ctx.tempDir,
      TMP: ctx.tempDir,
      TMPDIR: ctx.tempDir,
    };
    const runStats = (extra) =>
      spawnSync(process.execPath, [DISPATCH_PATH, "--stats", ...extra], {
        cwd: ctx.repo,
        env,
        encoding: "utf8",
        shell: false,
      });

    const all = runStats(["--json"]);
    assert.equal(all.status, 0, all.stderr);
    const summary = JSON.parse(all.stdout);
    assert.equal(summary.total, 2);
    assert.equal(summary.success, 1);
    assert.equal(summary.failed, 1);
    assert.equal(summary.successRate, 0.5);
    assert.equal(summary.fallbackTotal, 2);
    assert.equal(summary.avgDurationSec, 10);
    assert.equal(summary.totalInputTokens, 40);
    assert.equal(summary.totalOutputTokens, 60);
    assert.equal(summary.avgSpeedTokPerSec, 15);
    assert.equal(summary.byCli.cliA.total, 2);
    assert.equal(summary.byModel.m1.total, 2);
    assert.equal(summary.byLane.main.total, 2);

    const filtered = runStats(["--json", "--since", "24h"]);
    assert.equal(filtered.status, 0, filtered.stderr);
    const recent = JSON.parse(filtered.stdout);
    assert.equal(recent.total, 1);
    assert.equal(recent.failed, 1);

    const textReport = runStats([]);
    assert.equal(textReport.status, 0, textReport.stderr);
    assert.match(textReport.stdout, /Agent Router Metrics/);
    assert.match(textReport.stdout, /Total: 2/);

    const badSince = runStats(["--json", "--since", "not-a-duration"]);
    assert.equal(badSince.status, 1);
    assert.match(badSince.stderr, /since/);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});

test("T25 dispatch writes cooldown for last candidate explicit environment failure", () => {
  const ctx = initE2ERepo();
  try {
    const script = writeFile(
      path.join(ctx.aux, "fake-auth-fail.js"),
      ['"use strict";', 'console.error("HTTP 401 unauthorized");', "process.exit(1);"].join("\n")
    );
    const configPath = writeE2EConfig(ctx.aux, [{ cli: "fake1", model: "m1", scriptPath: script }]);
    const specPath = path.join(ctx.aux, "T25-spec.md");
    fs.writeFileSync(specPath, "# spec\n", "utf8");
    const env = {
      ...process.env,
      USERPROFILE: ctx.aux,
      HOME: ctx.aux,
      TEMP: ctx.tempDir,
      TMP: ctx.tempDir,
      TMPDIR: ctx.tempDir,
    };
    const res = spawnSync(
      process.execPath,
      [
        DISPATCH_PATH,
        "--lane",
        "main",
        "--spec",
        specPath,
        "--dir",
        ctx.repo,
        "--config",
        configPath,
        "--no-auto-trust",
      ],
      { cwd: ctx.repo, encoding: "utf8", shell: false, env }
    );
    assert.equal(res.status, 1, `stderr=${res.stderr}`);
    const cooldownFile = path.join(ctx.tempDir, "multi-cli-agent-router-cooldown.json");
    assert.ok(fs.existsSync(cooldownFile), `cooldown file missing; stderr=${res.stderr}`);
    const data = JSON.parse(fs.readFileSync(cooldownFile, "utf8"));
    assert.ok(data["fake1:*"] > Date.now(), JSON.stringify(data));
    assert.equal(fs.existsSync(`${cooldownFile}.lock`), false);
  } finally {
    fs.rmSync(ctx.root, { recursive: true, force: true });
  }
});


test("T25 speed tracker ignores user/tool_result events, tracks streamTokensPerSec/ttftSec/turns, and isolates pauses", () => {
  let now = 0;
  const tracker = dispatch.createSpeedTracker({
    startMs: 0,
    now: () => now,
    noProgress: true,
    charsPerToken: 4,
  });

  // User/tool_result message must never be counted as model output
  now = 1000;
  tracker.push(
    JSON.stringify({
      type: "user",
      message: {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "X".repeat(4000) }],
      },
    }) + "\n"
  );
  assert.equal(tracker.snapshot().estOutputTokens, 0);
  assert.equal(tracker.snapshot().ttftSec, null);

  // Assistant tool_use turn (Doubao style, no usage)
  now = 5000;
  tracker.push(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "m-tool-1",
        role: "assistant",
        content: [{ type: "tool_use", name: "Write", input: { code: "A".repeat(400) } }],
      },
    }) + "\n"
  );

  // Long tool execution pause (15s), then streaming text_delta burst (200 tok/s)
  now = 20000;
  tracker.push(
    JSON.stringify({
      type: "stream_event",
      message_id: "m-final",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "B".repeat(400) } },
    }) + "\n"
  );
  now = 20500;
  tracker.push(
    JSON.stringify({
      type: "stream_event",
      message_id: "m-final",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "C".repeat(400) } },
    }) + "\n"
  );
  now = 21000;
  tracker.push(
    JSON.stringify({
      type: "stream_event",
      message_id: "m-final",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "D".repeat(400) } },
    }) + "\n"
  );
  tracker.push(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "m-final",
        role: "assistant",
        content: [{ type: "text", text: "B".repeat(400) + "C".repeat(400) + "D".repeat(400) }],
      },
    }) + "\n"
  );

  now = 22000;
  const snap = tracker.finish();
  assert.equal(snap.outputTokens, 0);
  assert.ok(snap.estOutputTokens >= 400, `expected >=400 est tokens, got ${snap.estOutputTokens}`);
  assert.equal(snap.turns, 2);
  assert.equal(snap.ttftSec, 5);
  // 200 tokens over 1.0s active streaming window => 200.0 token/s (isolated from 15s tool pause)
  assert.equal(snap.streamTokensPerSec, 200);
});

test("T25 metrics aggregates estOutputTokens, streamTokensPerSec, ttftSec and marks estimated-only speeds", () => {
  const summary = metrics.aggregateMetrics([
    {
      ts: new Date().toISOString(),
      lane: "main",
      executedBy: "doubao:person-deepseek-v4-1-flash-261017",
      status: 0,
      durationSec: 100,
      inputTokens: 0,
      outputTokens: 0,
      estOutputTokens: 5000,
      tokensPerSec: 50,
      streamTokensPerSec: 240,
      ttftSec: 12,
      speedMode: "estimated",
      speedLabel: "~50.0 token/s",
    },
  ]);
  assert.equal(summary.totalOutputTokens, 0);
  assert.equal(summary.totalEstOutputTokens, 5000);
  assert.equal(summary.avgSpeedTokPerSec, 50);
  assert.equal(summary.avgStreamSpeedTokPerSec, 240);
  assert.equal(summary.avgTtftSec, 12);
  assert.equal(summary.speedEstimatedOnly, true);
  assert.equal(summary.byCli.doubao.totalEstOutputTokens, 5000);
  assert.equal(summary.byCli.doubao.avgStreamSpeedTokPerSec, 240);
  assert.equal(summary.byCli.doubao.speedEstimatedOnly, true);

  const report = metrics.formatMetricsReport(summary);
  assert.match(report, /tokens=0\/~5000/);
  assert.match(report, /speed=~50\.0 token\/s/);
  assert.match(report, /stream=~240\.0 token\/s/);
});

// ---------------------------------------------------------------------------
// T27: diagnostic text isolation, narrowed regexes, prompt cache protection
// ---------------------------------------------------------------------------

test("T27 extractErrorDiagnosticText isolates structured error frames and non-JSON lines", () => {
  const { extractErrorDiagnosticText, isStructuredJsonError } = errors;

  // Structured success/tool_result frames must never leak source/report text into diagnostics.
  const noisyStdout = [
    JSON.stringify({ type: "tool_result", content: "quota exceeded 认证失败 package.xml License credit" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "HTTP 429 rate limit report" }] } }),
    "plain diagnostic line",
    JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done 认证失败" }),
  ].join("\n");
  const diag1 = extractErrorDiagnosticText(noisyStdout, "stderr-always-included");
  assert.match(diag1, /plain diagnostic line/);
  assert.match(diag1, /stderr-always-included/);
  assert.equal(diag1.includes("tool_result"), false);
  assert.equal(diag1.includes("quota exceeded"), false);
  assert.equal(diag1.includes("认证失败"), false);
  assert.equal(diag1.includes("rate limit report"), false);

  // Error frames (including Qoder CN error_code/pricingUrl) are extracted verbatim.
  const qoderFrame = { error_code: "112", pricingUrl: "https://qoder.com.cn/pricing" };
  const noisyErrorStdout = [
    JSON.stringify({ type: "tool_result", content: "认证失败 quota exceeded" }),
    JSON.stringify(qoderFrame),
    "tail note",
  ].join("\n");
  const diag2 = extractErrorDiagnosticText(noisyErrorStdout, "");
  assert.match(diag2, /"error_code":"112"/);
  assert.match(diag2, /pricingUrl/);
  assert.match(diag2, /tail note/);
  assert.equal(diag2.includes("tool_result"), false);
  assert.equal(diag2.includes("quota exceeded"), false);

  // itemHasErrorMarker recognizes Qoder CN frames even without type/result wrapper.
  assert.equal(isStructuredJsonError(JSON.stringify(qoderFrame)), true);
  assert.equal(isStructuredJsonError(JSON.stringify({ error_code: "112" })), true);
  assert.equal(isStructuredJsonError(JSON.stringify({ pricingUrl: "https://qoder.com.cn/pricing" })), true);
  assert.equal(isStructuredJsonError(JSON.stringify({ type: "result", subtype: "success", is_error: false })), false);

  // Whole-array JSON stdout: only error items survive.
  const arrStdout = JSON.stringify([
    { type: "tool_result", content: "认证失败 quota exceeded" },
    { type: "result", is_error: true, result: "boom" },
  ]);
  const diag3 = extractErrorDiagnosticText(arrStdout, "");
  assert.match(diag3, /"is_error":true/);
  assert.equal(diag3.includes("tool_result"), false);

  // stderr is always kept, tail-capped at 8 KB.
  const longStderr = `${"HEAD-MARKER"}${"S".repeat(9000)}`;
  const diag4 = extractErrorDiagnosticText("", longStderr);
  assert.equal(diag4.length, 8192);
  assert.equal(diag4.includes("HEAD-MARKER"), false);
  assert.equal(diag4, longStderr.slice(longStderr.length - 8192));
  const diag4b = extractErrorDiagnosticText("plain", longStderr);
  assert.equal(diag4b, `plain\n${longStderr.slice(longStderr.length - 8192)}`);

  // Plain stdout: <= 4096 keeps full text, larger keeps only tail 2048 chars.
  const smallPlain = "P".repeat(4096);
  assert.equal(extractErrorDiagnosticText(smallPlain, ""), smallPlain);
  const largePlain = `${"H".repeat(5000)}${"T".repeat(2048)}`;
  const diag5 = extractErrorDiagnosticText(largePlain, "");
  assert.equal(diag5.length, 2048);
  assert.equal(diag5, "T".repeat(2048));
});

test("T27 isPseudoSuccessError skips regex on structured success and catches Qoder CN frames", () => {
  const preset = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../presets/default.preset.json"), "utf8")
  );
  const qoderAdapter = preset.adapters.qodercn;

  // Success report body mentions quota/rate-limit keywords -> must NOT be treated as failure.
  const successWithNoisyReport = {
    status: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "previous failure reason: HTTP 429 rate limit quota exceeded 认证失败 unauthorized",
    }),
    stderr: "",
  };
  assert.equal(errors.isPseudoSuccessError(successWithNoisyReport, qoderAdapter, true), false);

  // NDJSON with tool_result source + final success result -> not flagged.
  const ndjsonSuccess = {
    status: 0,
    stdout: [
      JSON.stringify({ type: "tool_result", content: "quota exceeded 认证失败" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK" }),
    ].join("\n"),
    stderr: "",
  };
  assert.equal(errors.isPseudoSuccessError(ndjsonSuccess, qoderAdapter, true), false);

  // Qoder CN pricing frame without type/is_error is a structured JSON error.
  const qoderFrame = {
    status: 0,
    stdout: '{"error_code":"112","pricingUrl":"https://qoder.com.cn/pricing"}',
    stderr: "",
  };
  assert.equal(errors.isPseudoSuccessError(qoderFrame, qoderAdapter, false), true);
  assert.equal(errors.isPseudoSuccessError(qoderFrame, qoderAdapter, true), true);

  // Plain-text auth failure still caught via diagnostic text.
  assert.equal(
    errors.isPseudoSuccessError(
      { status: 0, stdout: "Not logged in. Run `qodercli login`.", stderr: "" },
      qoderAdapter,
      true
    ),
    true
  );
});

test("T27 narrowed quota regexes ignore false positives while keeping contextual matches", () => {
  const preset = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../presets/default.preset.json"), "utf8")
  );
  assert.equal(preset.adapters.qoder.quotaErrorRegex, preset.adapters.qodercn.quotaErrorRegex);
  const qoderRe = new RegExp(preset.adapters.qoder.quotaErrorRegex, "i");
  const all = [
    errors.DEFAULT_QUOTA_RE,
    errors.PLATFORM_COOLDOWN_RE,
    errors.PSEUDO_SUCCESS_RE,
    qoderRe,
  ];
  for (const sample of [
    "// Rate-limited",
    "package.xml",
    "src/app.js:403",
    "line 403",
    "License credit",
    "credit balance",
    "no package found",
  ]) {
    for (const re of all) {
      assert.equal(re.test(sample), false, `${re} should not match: ${sample}`);
    }
  }
  for (const sample of ["HTTP 429 rate limit", "status=403", "error 401", "insufficient_quota", "Rate-limited"]) {
    assert.equal(qoderRe.test(sample), true, `qoder regex should match: ${sample}`);
  }
  assert.equal(errors.DEFAULT_QUOTA_RE.test("HTTP 429"), true);
  assert.equal(errors.PLATFORM_COOLDOWN_RE.test("code: 403"), true);
  assert.equal(errors.PSEUDO_SUCCESS_RE.test("insufficient credit"), true);

  // Transient disconnects stay in model-level regexes only, not platform cooldown.
  for (const transient of ["auth_unavailable", "运行时与共享服务断开连接"]) {
    assert.equal(errors.DEFAULT_QUOTA_RE.test(transient), true, transient);
    assert.equal(errors.PSEUDO_SUCCESS_RE.test(transient), true, transient);
    assert.equal(errors.PLATFORM_COOLDOWN_RE.test(transient), false, transient);
  }
});

test("T27 config defaults and preset lane idle/timeout budgets", () => {
  const cfg = JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, "../skills/multi-cli-agent-router/assets/config.default.json"),
      "utf8"
    )
  );
  assert.equal(cfg.idleTimeoutSec, 120);
  assert.equal(cfg.maxFallbackWaitSec, 360);

  const preset = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../presets/default.preset.json"), "utf8")
  );
  const expected = {
    scout: [4, 90],
    "flash-video": [6, 120],
    multimodal: [8, 120],
    main: [10, 120],
    "algo-opt": [12, 150],
    "heavy-alt": [12, 150],
    "ui-visual": [12, 150],
    apex: [20, 180],
  };
  for (const [lane, [timeoutMinutes, idleTimeoutSec]] of Object.entries(expected)) {
    assert.equal(preset.lanes[lane].timeoutMinutes, timeoutMinutes, `${lane}.timeoutMinutes`);
    assert.equal(preset.lanes[lane].idleTimeoutSec, idleTimeoutSec, `${lane}.idleTimeoutSec`);
  }

  assert.equal(dispatch.parseArgs(["--idle-timeout", "0", "--max-fallback-sec", "0"]).idleTimeoutSec, 0);
  assert.equal(dispatch.parseArgs(["--idle-timeout", "45"]).idleTimeoutSec, 45);
  assert.equal(dispatch.parseArgs(["--max-fallback-sec", "12.5"]).maxFallbackSec, 12.5);
  assert.throws(() => dispatch.parseArgs(["--idle-timeout", "-1"]), /非负数字/);
  assert.throws(() => dispatch.parseArgs(["--max-fallback-sec", "abc"]), /非负数字/);
  assert.throws(() => dispatch.parseArgs(["--idle-timeout"]), /缺少值/);
});

test("T27 runAdapterAsync enforces idleTimeoutMs, resets on output, and returns ESTALLED", async () => {
  const stalled = await dispatch.runAdapterAsync(
    { cmd: process.execPath, args: ["-e", "setInterval(() => {}, 1000);"] },
    { timeoutMs: 10000, idleTimeoutMs: 200 }
  );
  assert.equal(stalled.status, null);
  assert.ok(stalled.error);
  assert.equal(stalled.error.code, "ESTALLED");
  assert.ok(stalled.durationMs < 5000, `stalled duration=${stalled.durationMs}`);

  const script = [
    "let n = 0;",
    "const t = setInterval(() => {",
    "  n++;",
    "  process.stdout.write('tick-' + n + '\\n');",
    "  if (n >= 4) { clearInterval(t); process.exit(0); }",
    "}, 150);",
  ].join(" ");
  const streamed = await dispatch.runAdapterAsync(
    { cmd: process.execPath, args: ["-e", script] },
    { timeoutMs: 10000, idleTimeoutMs: 500 }
  );
  assert.equal(streamed.status, 0, JSON.stringify(streamed));
  assert.equal(streamed.error, undefined);
  assert.match(streamed.stdout, /tick-1/);
  assert.match(streamed.stdout, /tick-4/);
});
