"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  deepMerge,
  selectCandidates,
  resolveTuning,
  buildAdapterCommand,
  runHooks,
} = require("../skills/multi-cli-agent-router/scripts/dispatch.js");

const defaultCfg = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "../skills/multi-cli-agent-router/assets/config.default.json"),
    "utf8"
  )
);

test("default config defines exactly the 7 core lanes, 4 adapters, and 5 profiles", () => {
  assert.deepEqual(Object.keys(defaultCfg.lanes), [
    "scout",
    "main",
    "heavy-build",
    "ui-layout",
    "data-opt",
    "flash-video",
    "multimodal",
  ]);
  assert.deepEqual(Object.keys(defaultCfg.adapters), ["codebuddy", "qoder", "codearts", "doubao"]);
  assert.deepEqual(Object.keys(defaultCfg.profiles), [
    "quality",
    "budget",
    "drain-codearts",
    "drain-codebuddy",
    "drain-qoder",
  ]);
  for (const [laneName, lane] of Object.entries(defaultCfg.lanes)) {
    assert.ok(Array.isArray(lane.candidates) && lane.candidates.length > 0, `${laneName} has candidates`);
    for (const c of lane.candidates) {
      assert.ok(defaultCfg.adapters[c.cli], `${laneName} references valid adapter ${c.cli}`);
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

test("drain-codearts profile prioritizes codearts candidates", () => {
  const { queue } = selectCandidates(
    defaultCfg.lanes.main,
    defaultCfg,
    { profile: "drain-codearts", attachments: [] },
    {}
  );
  assert.equal(queue[0].cli, "codearts");
  assert.equal(queue[0].model, "DeepSeek-V4.1-Flash-1017");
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
  assert.ok(queue.length > 0);
  assert.ok(queue.every((c) => c.cli === "codearts" || c.cli === "qoder"));
});

test("buildAdapterCommand renders positionalPrompt for codearts", () => {
  const candidate = { cli: "codearts", model: "OpenPangu-2.1-Pro", tier: "low", reasoningEffort: "high" };
  const res = buildAdapterCommand(
    candidate,
    defaultCfg.adapters.codearts,
    { prompt: "RUN_SPEC", workDir: "/tmp", maxTurns: 15 },
    { attachments: [] },
    defaultCfg.profiles.quality
  );
  assert.equal(res.cmd, "codearts");
  assert.equal(res.args[res.args.length - 1], "RUN_SPEC");
  assert.ok(res.args.includes("--variant"));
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

test("MiniMax M4 candidates use Doubao's high-speed model and native effort flag", () => {
  const m4Candidates = ["main", "heavy-build", "ui-layout"]
    .flatMap((lane) => defaultCfg.lanes[lane].candidates)
    .filter((candidate) => candidate.model.toLowerCase().includes("minimax-m4"));

  assert.ok(m4Candidates.length > 0);
  assert.ok(m4Candidates.every((candidate) =>
    candidate.cli === "doubao" && candidate.model === "person-minimax-m4-highspeed"
  ));

  const res = buildAdapterCommand(
    m4Candidates[0],
    defaultCfg.adapters.doubao,
    { prompt: "RUN_SPEC", workDir: "/repo", maxTurns: 40 },
    { attachments: [] },
    defaultCfg.profiles.quality
  );
  assert.equal(res.cmd, "doubao");
  assert.deepEqual(res.args.slice(0, 8), [
    "-C", "/repo", "-p", "RUN_SPEC", "--model", "person-minimax-m4-highspeed",
    "--output-format", "json"
  ]);
  assert.ok(res.args.includes("--effort"));
});

test("runHooks returns true on passing commands and false on failing commands", () => {
  const passCmd = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
  const failCmd = `${JSON.stringify(process.execPath)} -e "process.exit(1)"`;
  assert.equal(runHooks([passCmd], process.cwd(), "preDispatch"), true);
  assert.equal(runHooks([passCmd, failCmd], process.cwd(), "postVerify"), false);
});
