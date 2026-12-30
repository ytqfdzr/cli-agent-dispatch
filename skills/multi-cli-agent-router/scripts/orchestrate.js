#!/usr/bin/env node
"use strict";

/**
 * Zero-dependency multi-wave DAG parallel orchestrator for dispatch.js.
 * - Builds layered DAG plan (Kahn topological sort + wave/ancestors)
 * - Static same-wave writable path conflict pre-check (exit 25)
 * - Cross-CLI spread routing with {slot} env injection
 * - git worktree physical isolation, snapshot-based upstream propagation (never merges to main)
 * - Async concurrent execution, log isolation, atomic state persistence, resume/status/check-conflicts/cleanup
 */

const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dispatch = require("./dispatch.js");
const trustManager = require("./trust-manager.js");
const {
  isPlainObject,
  writeTextAtomic,
  writeJsonAtomic,
  killChildProcessTree,
} = require("./lib/utils.js");

const DISPATCH_SCRIPT = path.join(__dirname, "dispatch.js");
const EXIT_PRECHECK = 25;
const EXIT_SCOPE = 26;
const EXIT_DEP_CONFLICT = 27;

const FAIL_TERMINAL = new Set([
  "failed",
  "scope_violation",
  "dep_conflict",
  "skipped",
  "setup_failed",
  "cancelled",
  "verify_failed",
]);

function nowIso() {
  return new Date().toISOString();
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function safeNameOf(name) {
  return String(name || "batch").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "batch";
}

function generateRunId(name) {
  const d = new Date();
  const ts = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const rand = crypto.randomBytes(2).toString("hex");
  return `${safeNameOf(name)}-${ts}-${rand}`;
}

function normalizeCmdList(val, field) {
  if (val === undefined || val === null) return [];
  if (typeof val === "string") return val.trim() ? [val] : [];
  if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item !== "string" || !item.trim()) {
        throw new Error(`${field} 必须为非空字符串或字符串数组`);
      }
    }
    return val.slice();
  }
  throw new Error(`${field} 必须为字符串或字符串数组`);
}

function validateStringArray(val, field) {
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
    throw new Error(`${field} 必须为字符串数组`);
  }
  return val.slice();
}

function validateEnv(val, field) {
  if (val === undefined || val === null) return {};
  if (!isPlainObject(val)) throw new Error(`${field} 必须为对象`);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v !== "string") throw new Error(`${field}.${k} 必须为字符串`);
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Manifest loading & validation
// ---------------------------------------------------------------------------

function loadAndValidateManifest(manifestPath, cfg, opts = {}) {
  if (!manifestPath || typeof manifestPath !== "string") {
    throw new Error("缺少 Manifest 路径");
  }
  const resolvedPath = path.resolve(manifestPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Manifest 文件不存在: ${resolvedPath}`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
  } catch (err) {
    throw new Error(`Manifest JSON 解析失败: ${err.message}`);
  }
  if (!isPlainObject(raw)) throw new Error("Manifest 顶层必须为 JSON 对象");

  const manifestDir = path.dirname(resolvedPath);
  const baseDir = path.resolve(opts.baseDir || manifestDir);
  const lanes = (cfg && isPlainObject(cfg.lanes) ? cfg.lanes : {}) || {};

  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim()
      : path.basename(resolvedPath).replace(/\.[^.]+$/, "");
  const baseRef =
    typeof raw.baseRef === "string" && raw.baseRef.trim() ? raw.baseRef.trim() : "HEAD";
  const wtRootRaw =
    typeof raw.worktreeRoot === "string" && raw.worktreeRoot.trim()
      ? raw.worktreeRoot.trim()
      : "../.agent-wt";
  const worktreeRoot = path.isAbsolute(wtRootRaw)
    ? path.resolve(wtRootRaw)
    : path.resolve(baseDir, wtRootRaw);

  const maxConcurrency = raw.maxConcurrency === undefined ? 3 : raw.maxConcurrency;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new Error(`maxConcurrency 必须为正整数，收到: ${JSON.stringify(raw.maxConcurrency)}`);
  }
  const maxPerCli = raw.maxPerCli === undefined ? 1 : raw.maxPerCli;
  if (!Number.isInteger(maxPerCli) || maxPerCli < 1) {
    throw new Error(`maxPerCli 必须为正整数，收到: ${JSON.stringify(raw.maxPerCli)}`);
  }
  const cliDistribution = raw.cliDistribution === undefined ? "spread" : raw.cliDistribution;
  if (!["spread", "priority", "explicit"].includes(cliDistribution)) {
    throw new Error(`cliDistribution 必须为 spread | priority | explicit，收到: ${raw.cliDistribution}`);
  }
  if (raw.profile !== undefined && typeof raw.profile !== "string") {
    throw new Error("profile 必须为字符串");
  }
  const env = validateEnv(raw.env, "env");
  const setupCmd = normalizeCmdList(raw.setupCmd, "setupCmd");
  let ignorePaths;
  if (raw.ignorePaths === undefined) {
    ignorePaths = dispatch.DEFAULT_IGNORED_PATHS.slice();
  } else {
    ignorePaths = validateStringArray(raw.ignorePaths, "ignorePaths").map((p) =>
      dispatch.normalizeRelPath(p)
    );
    if (ignorePaths.length > 0) {
      for (const metaPat of dispatch.DEFAULT_IGNORED_CLI_META_PATHS || []) {
        const norm = dispatch.normalizeRelPath(metaPat);
        if (norm && !ignorePaths.includes(norm)) ignorePaths.push(norm);
      }
    }
  }
  const failFast = raw.failFast === undefined ? false : Boolean(raw.failFast);
  const allowDirtyBase = raw.allowDirtyBase === undefined ? false : Boolean(raw.allowDirtyBase);

  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) {
    throw new Error("Manifest.tasks 必须为非空数组");
  }

  const seenIds = new Set();
  const tasks = [];
  for (let i = 0; i < raw.tasks.length; i++) {
    const t = raw.tasks[i];
    if (!isPlainObject(t)) throw new Error(`tasks[${i}] 必须为对象`);
    const id = t.id;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]+$/.test(id)) {
      throw new Error(`任务 ID 非法 (需匹配 /^[a-zA-Z0-9._-]+$/): ${JSON.stringify(id)}`);
    }
    if (seenIds.has(id)) throw new Error(`任务 ID 重复: ${id}`);
    seenIds.add(id);
    if (typeof t.spec !== "string" || !t.spec.trim()) {
      throw new Error(`任务 ${id} 缺少 spec`);
    }
    if (typeof t.lane !== "string" || !t.lane.trim()) {
      throw new Error(`任务 ${id} 缺少 lane`);
    }
    if (!Object.prototype.hasOwnProperty.call(lanes, t.lane)) {
      throw new Error(`任务 ${id} 的 lane "${t.lane}" 未在配置 lanes 中定义`);
    }
    let specPath;
    const specRaw = t.spec.trim();
    if (path.isAbsolute(specRaw)) {
      specPath = path.resolve(specRaw);
      if (!fs.existsSync(specPath)) throw new Error(`任务 ${id} 的 spec 不存在: ${specPath}`);
    } else {
      const c1 = path.resolve(baseDir, specRaw);
      const c2 = path.resolve(manifestDir, specRaw);
      if (fs.existsSync(c1)) specPath = c1;
      else if (fs.existsSync(c2)) specPath = c2;
      else throw new Error(`任务 ${id} 的 spec 不存在（已尝试 ${c1} 与 ${c2}）`);
    }
    const dependsOn = validateStringArray(t.dependsOn, `任务 ${id}.dependsOn`);
    const writablePaths = validateStringArray(t.writablePaths, `任务 ${id}.writablePaths`).map(
      (p) => dispatch.normalizeRelPath(p)
    );
    let taskIgnore;
    if (t.ignorePaths === undefined) {
      taskIgnore = ignorePaths.slice();
    } else {
      const own = validateStringArray(t.ignorePaths, `任务 ${id}.ignorePaths`).map((p) =>
        dispatch.normalizeRelPath(p)
      );
      taskIgnore = [];
      for (const p of [...ignorePaths, ...own]) if (!taskIgnore.includes(p)) taskIgnore.push(p);
    }
    if (t.cli !== undefined && typeof t.cli !== "string") throw new Error(`任务 ${id}.cli 必须为字符串`);
    const cliPriority =
      t.cliPriority === undefined ? [] : validateStringArray(t.cliPriority, `任务 ${id}.cliPriority`);
    for (const f of ["profile", "effort", "context"]) {
      if (t[f] !== undefined && typeof t[f] !== "string") throw new Error(`任务 ${id}.${f} 必须为字符串`);
    }
    let turns;
    if (t.turns !== undefined) {
      if (!Number.isInteger(t.turns) || t.turns <= 0) throw new Error(`任务 ${id}.turns 必须为正整数`);
      turns = t.turns;
    }
    tasks.push({
      id,
      spec: t.spec,
      specPath,
      lane: t.lane,
      dependsOn,
      writablePaths,
      ignorePaths: taskIgnore,
      profile: t.profile,
      cli: t.cli,
      cliPriority,
      effort: t.effort,
      context: t.context,
      turns,
      attach: validateStringArray(t.attach, `任务 ${id}.attach`),
      env: validateEnv(t.env, `任务 ${id}.env`),
      setupCmd: normalizeCmdList(t.setupCmd, `任务 ${id}.setupCmd`),
      postVerify: normalizeCmdList(t.postVerify, `任务 ${id}.postVerify`),
      index: i,
    });
  }

  return {
    name,
    safeName: safeNameOf(name),
    manifestPath: resolvedPath,
    manifestDir,
    baseDir,
    baseRef,
    worktreeRoot,
    maxConcurrency,
    maxPerCli,
    cliDistribution,
    profile: raw.profile,
    env,
    setupCmd,
    ignorePaths,
    failFast,
    allowDirtyBase,
    tasks,
    rawPreset: raw.preset,
    rawConfig: raw.config,
    raw,
  };
}

// ---------------------------------------------------------------------------
// 2. DAG plan
// ---------------------------------------------------------------------------

function buildDagPlan(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("tasks 必须为非空数组");
  }
  const byId = new Map();
  const order = [];
  for (const t of tasks) {
    const id = t && t.id;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]+$/.test(id)) {
      const e = new Error(`非法任务 ID: ${JSON.stringify(id)}`);
      e.code = "DAG_INVALID";
      throw e;
    }
    if (byId.has(id)) {
      const e = new Error(`任务 ID 重复: ${id}`);
      e.code = "DAG_INVALID";
      throw e;
    }
    byId.set(id, t);
    order.push(id);
  }
  const deps = new Map();
  for (const id of order) {
    const raw = byId.get(id).dependsOn;
    const list = Array.isArray(raw) ? raw.map(String) : [];
    const uniq = [];
    for (const d of list) {
      if (d === id) {
        const e = new Error(`任务 ${id} 存在自依赖`);
        e.code = "DAG_INVALID";
        throw e;
      }
      if (!byId.has(d)) {
        const e = new Error(`任务 ${id} 依赖了不存在的任务: ${d}`);
        e.code = "DAG_INVALID";
        throw e;
      }
      if (!uniq.includes(d)) uniq.push(d);
    }
    deps.set(id, uniq);
  }

  const indeg = new Map();
  const children = new Map();
  for (const id of order) {
    indeg.set(id, deps.get(id).length);
    children.set(id, []);
  }
  for (const id of order) {
    for (const d of deps.get(id)) children.get(d).push(id);
  }
  const queue = order.filter((id) => indeg.get(id) === 0);
  const topoOrder = [];
  while (queue.length > 0) {
    const id = queue.shift();
    topoOrder.push(id);
    for (const c of children.get(id)) {
      indeg.set(c, indeg.get(c) - 1);
      if (indeg.get(c) === 0) queue.push(c);
    }
  }
  if (topoOrder.length !== order.length) {
    const remaining = order.filter((id) => !topoOrder.includes(id));
    const e = new Error(`检测到循环依赖，涉及任务: ${remaining.join(", ")}`);
    e.code = "DAG_CYCLE";
    e.tasks = remaining;
    throw e;
  }

  const waveOf = {};
  for (const id of topoOrder) {
    const ds = deps.get(id);
    waveOf[id] = ds.length === 0 ? 1 : Math.max(...ds.map((d) => waveOf[d])) + 1;
  }
  const waves = [];
  for (const id of topoOrder) {
    const w = waveOf[id];
    for (let k = waves.length; k < w; k++) waves.push([]);
    waves[w - 1].push(id);
  }
  const ancestors = new Map();
  for (const id of topoOrder) {
    const set = new Set();
    for (const d of deps.get(id)) {
      set.add(d);
      for (const a of ancestors.get(d)) set.add(a);
    }
    ancestors.set(id, set);
  }
  const getTransitiveDeps = (taskId) => {
    const set = ancestors.get(taskId);
    if (!set) return [];
    return topoOrder.filter((id) => set.has(id));
  };
  return {
    order,
    topoOrder,
    waveOf,
    waves,
    ancestors,
    getTransitiveDeps,
    nodes: order.map((id) => ({ id, wave: waveOf[id], dependsOn: deps.get(id).slice() })),
    tasks: order.map((id) => ({ id, wave: waveOf[id], dependsOn: deps.get(id).slice() })),
  };
}

// ---------------------------------------------------------------------------
// 3. Pattern overlap & concurrent scope conflicts
// ---------------------------------------------------------------------------

function staticPrefix(pat) {
  const segs = pat.split("/");
  const out = [];
  for (const seg of segs) {
    if (/[*?]/.test(seg)) break;
    out.push(seg);
  }
  return out.join("/");
}

function tailExtension(pat) {
  const m = String(pat).match(/(\.[A-Za-z0-9_+-]+)$/);
  if (!m) return null;
  return m[1].toLowerCase();
}

function patternsMayOverlap(patA, patB) {
  const a = dispatch.normalizeRelPath(patA);
  const b = dispatch.normalizeRelPath(patB);
  if (!a || !b) return false;
  if (a === b) return true;
  const wa = /[*?]/.test(a);
  const wb = /[*?]/.test(b);
  if (!wa && !wb) {
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }
  const prefA = staticPrefix(a);
  const prefB = staticPrefix(b);
  if (
    prefA &&
    prefB &&
    prefA !== prefB &&
    !prefA.startsWith(`${prefB}/`) &&
    !prefB.startsWith(`${prefA}/`)
  ) {
    return false;
  }
  if (!wa || !wb) {
    const literal = !wa ? a : b;
    const glob = !wa ? b : a;
    if (dispatch.matchesPathPattern(literal, glob)) return true;
    const globPref = staticPrefix(glob);
    if (globPref && (globPref === literal || globPref.startsWith(`${literal}/`))) return true;
    if (glob.startsWith(`${literal}/`) || glob === literal) return true;
    return false;
  }
  const extA = tailExtension(a);
  const extB = tailExtension(b);
  if (extA && extB && extA !== extB) return false;
  return true;
}

function detectConcurrentScopeConflicts(tasks, dag) {
  const list = Array.isArray(tasks) ? tasks : [];
  const plan = dag || buildDagPlan(list);
  const byId = new Map(list.map((t) => [t.id, t]));
  const ids = plan && Array.isArray(plan.topoOrder) ? plan.topoOrder : list.map((t) => t.id);
  const anc = plan && plan.ancestors instanceof Map ? plan.ancestors : new Map();
  const conflicts = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = ids[i];
      const b = ids[j];
      const setA = anc.get(a);
      const setB = anc.get(b);
      if ((setA && setA.has(b)) || (setB && setB.has(a))) continue;
      const ta = byId.get(a);
      const tb = byId.get(b);
      const wa = ta && Array.isArray(ta.writablePaths) ? ta.writablePaths : [];
      const wb = tb && Array.isArray(tb.writablePaths) ? tb.writablePaths : [];
      if (wa.length === 0 || wb.length === 0) continue;
      for (const pa of wa) {
        for (const pb of wb) {
          if (patternsMayOverlap(pa, pb)) {
            conflicts.push({ taskA: a, taskB: b, patternA: pa, patternB: pb });
          }
        }
      }
    }
  }
  return conflicts;
}

// ---------------------------------------------------------------------------
// 4. Routing & env rendering
// ---------------------------------------------------------------------------

function renderEnvVars(baseEnv, taskEnv, vars = {}) {
  const base = isPlainObject(baseEnv) ? baseEnv : {};
  const over = isPlainObject(taskEnv) ? taskEnv : {};
  const v = vars || {};
  const keys = ["slot", "workDir", "baseDir", "taskId", "runId"];
  const out = {};
  for (const [k, val] of Object.entries({ ...base, ...over })) {
    if (typeof val !== "string") {
      out[k] = val;
      continue;
    }
    let s = val;
    for (const key of keys) {
      const rep = v[key] === undefined || v[key] === null ? "" : String(v[key]);
      s = s.split(`{${key}}`).join(rep);
    }
    out[k] = s;
  }
  return out;
}

function selectSpreadRouting(task, cfg, cooldowns, inFlightByCli, opts = {}) {
  const safeCfg = cfg || {};
  const laneCfg = (safeCfg.lanes || {})[task && task.lane];
  if (!laneCfg) {
    return { ready: false, reason: "lane_not_found", availableClis: [] };
  }
  const candidateOpts = {};
  const profileName = (task && task.profile) || opts.profile;
  if (profileName) candidateOpts.profile = profileName;
  const taskPriority = Array.isArray(task && task.cliPriority) ? task.cliPriority : [];
  if (taskPriority.length > 0) candidateOpts.cliPriority = taskPriority.slice();
  const selection = dispatch.selectCandidates(laneCfg, safeCfg, candidateOpts, cooldowns || {});
  const availableClis = [];
  for (const c of (selection && selection.queue) || []) {
    if (c && c.cli && !availableClis.includes(c.cli)) availableClis.push(c.cli);
  }
  if (availableClis.length === 0) {
    return { ready: false, reason: "no_candidates", availableClis };
  }
  const maxPerCli =
    Number.isInteger(opts.maxPerCli) && opts.maxPerCli > 0 ? opts.maxPerCli : 1;
  const inFlight = isPlainObject(inFlightByCli) ? inFlightByCli : {};
  const inFlightKeys = isPlainObject(opts.inFlightByKey) ? opts.inFlightByKey : null;
  const count = (cli) => Number(inFlight[cli] || 0) || 0;
  const distribution = opts.cliDistribution || "spread";
  const queueList = (selection && selection.queue) || [];
  const keyOfCandidate = (c) =>
    c ? `${c.cli}:${c.logicalModel || c.model || "*"}` : null;
  const pickKey = (cli) => {
    const cands = queueList.filter((c) => c && c.cli === cli);
    if (cands.length === 0) return null;
    if (!inFlightKeys) return keyOfCandidate(cands[0]);
    let best = null;
    let bestCount = Infinity;
    for (const c of cands) {
      const k = keyOfCandidate(c);
      const n = Number(inFlightKeys[k] || 0) || 0;
      if (n < bestCount) {
        bestCount = n;
        best = k;
      }
    }
    return best;
  };
  const keyCount = (cli) => {
    if (!inFlightKeys) return 0;
    const k = pickKey(cli);
    return k ? Number(inFlightKeys[k] || 0) || 0 : 0;
  };

  if (task && task.cli) {
    if (!availableClis.includes(task.cli)) {
      return { ready: false, reason: "cli_unavailable", availableClis };
    }
    if (count(task.cli) >= maxPerCli) {
      return { ready: false, reason: "maxPerCli", availableClis };
    }
    return {
      ready: true,
      assignedCli: task.cli,
      assignedKey: pickKey(task.cli),
      cliFilter: task.cli,
      cliPriority: null,
      availableClis,
    };
  }

  if (distribution === "spread" && taskPriority.length === 0) {
    const ordered = availableClis.slice().sort((a, b) => {
      const diff = count(a) - count(b);
      if (diff !== 0) return diff;
      const keyDiff = keyCount(a) - keyCount(b);
      if (keyDiff !== 0) return keyDiff;
      return availableClis.indexOf(a) - availableClis.indexOf(b);
    });
    if (count(ordered[0]) >= maxPerCli) {
      return { ready: false, reason: "maxPerCli", availableClis };
    }
    return {
      ready: true,
      assignedCli: ordered[0],
      assignedKey: pickKey(ordered[0]),
      cliFilter: null,
      cliPriority: ordered,
      availableClis,
    };
  }

  // priority mode or explicit cliPriority
  let ordered;
  if (taskPriority.length > 0) {
    ordered = [];
    for (const c of taskPriority) if (availableClis.includes(c) && !ordered.includes(c)) ordered.push(c);
    for (const c of availableClis) if (!ordered.includes(c)) ordered.push(c);
  } else {
    ordered = availableClis.slice();
  }
  if (count(ordered[0]) >= maxPerCli) {
    return { ready: false, reason: "maxPerCli", availableClis };
  }
  return {
    ready: true,
    assignedCli: ordered[0],
    assignedKey: pickKey(ordered[0]),
    cliFilter: null,
    cliPriority: ordered,
    availableClis,
  };
}

// ---------------------------------------------------------------------------
// 5. Git helpers, snapshot capture, worktree preparation
// ---------------------------------------------------------------------------

function runGit(args, cwd, env) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    maxBuffer: 50 * 1024 * 1024,
    env: env || process.env,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error,
  };
}

function rmDirRobust(dir) {
  if (!dir) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return;
    } catch {}
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    } catch {}
  }
}

function cleanupTaskWorktree(baseDir, wtDir, branch) {
  let removedWt = false;
  let removedBranch = false;
  if (wtDir && fs.existsSync(wtDir)) {
    const r = runGit(["worktree", "remove", "--force", wtDir], baseDir);
    if (r.ok || !fs.existsSync(wtDir)) removedWt = true;
    if (fs.existsSync(wtDir)) {
      rmDirRobust(wtDir);
      if (!fs.existsSync(wtDir)) removedWt = true;
    }
  }
  runGit(["worktree", "prune"], baseDir);
  if (branch) {
    const hasBranch = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], baseDir);
    if (hasBranch.ok) {
      const del = runGit(["branch", "-D", branch], baseDir);
      removedBranch = del.ok;
    }
  }
  return { removedWt, removedBranch };
}

function captureTaskSnapshot(wtDir, ignorePaths, taskId) {
  const changedFiles = dispatch.collectGitChangedFiles(wtDir, ignorePaths || []);
  if (changedFiles === null) {
    throw new Error(`无法读取 worktree 变更列表: ${wtDir}`);
  }
  if (changedFiles.length === 0) {
    return { snapshotCommit: null, changedFiles: [] };
  }
  const idxFile = path.join(
    os.tmpdir(),
    `agent-router-idx-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  );
  const env = {
    ...process.env,
    GIT_INDEX_FILE: idxFile,
    GIT_AUTHOR_NAME: "agent-router",
    GIT_AUTHOR_EMAIL: "agent-router@local",
    GIT_COMMITTER_NAME: "agent-router",
    GIT_COMMITTER_EMAIL: "agent-router@local",
  };
  try {
    let r = runGit(["read-tree", "HEAD"], wtDir, env);
    if (!r.ok) throw new Error(`git read-tree 失败: ${r.stderr.trim()}`);
    const existing = [];
    const missing = [];
    for (const rel of changedFiles) {
      const abs = path.join(wtDir, rel);
      if (fs.existsSync(abs)) existing.push(rel);
      else missing.push(rel);
    }
    if (existing.length > 0) {
      r = runGit(["add", "--", ...existing], wtDir, env);
      if (!r.ok) throw new Error(`git add 失败: ${r.stderr.trim()}`);
    }
    if (missing.length > 0) {
      r = runGit(["rm", "--cached", "--ignore-unmatch", "--", ...missing], wtDir, env);
      if (!r.ok) throw new Error(`git rm --cached 失败: ${r.stderr.trim()}`);
    }
    const wt = runGit(["write-tree"], wtDir, env);
    if (!wt.ok) throw new Error(`git write-tree 失败: ${wt.stderr.trim()}`);
    const tree = wt.stdout.trim();
    const headTree = runGit(["rev-parse", "HEAD^{tree}"], wtDir);
    if (headTree.ok && headTree.stdout.trim() === tree) {
      return { snapshotCommit: null, changedFiles };
    }
    const ct = runGit(
      ["commit-tree", tree, "-p", "HEAD", "-m", `agent-router snapshot: ${taskId || "task"}`],
      wtDir,
      env
    );
    if (!ct.ok) throw new Error(`git commit-tree 失败: ${ct.stderr.trim()}`);
    return { snapshotCommit: ct.stdout.trim(), changedFiles };
  } finally {
    try {
      fs.rmSync(idxFile, { force: true });
    } catch {}
  }
}

function runSetupCommands(commands, wtDir, mergedEnv, writeLog) {
  for (const cmdStr of commands || []) {
    try {
      writeLog(`[agent-router] setupCmd -> ${cmdStr}\n`);
    } catch {}
    const res = spawnSync(cmdStr, {
      cwd: wtDir,
      env: mergedEnv,
      shell: true,
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
    });
    if (writeLog) {
      if (res.stdout) writeLog(res.stdout);
      if (res.stderr) writeLog(res.stderr);
    }
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        error: `setupCmd 执行失败 (exit=${res.status ?? 1}): ${cmdStr}${
          res.error ? ` (${res.error.message})` : ""
        }`,
      };
    }
  }
  return { ok: true };
}

function prepareTaskWorktree(params) {
  const { baseDir, baseCommit, worktreeRoot, runId, task, plan, state, mergedEnv, writeLog } = params;
  const wtDir = path.join(worktreeRoot, runId, task.id);
  const branch = `agent-router/${runId}/${task.id}`;
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  if (fs.existsSync(wtDir)) {
    cleanupTaskWorktree(baseDir, wtDir, null);
  }
  runGit(["branch", "-D", branch], baseDir);
  const add = runGit(["worktree", "add", "-b", branch, wtDir, baseCommit], baseDir);
  if (!add.ok) {
    return {
      ok: false,
      status: "failed",
      exitCode: 1,
      worktree: wtDir,
      branch,
      error: `git worktree add 失败: ${(add.stderr || add.stdout || "").trim()}`,
    };
  }
  const depIds =
    Array.isArray(task.dependsOn) && task.dependsOn.length > 0
      ? plan.getTransitiveDeps(task.id)
      : [];
  const applied = [];
  for (const depId of depIds) {
    const depState = state.tasks[depId];
    const snap = depState && depState.snapshotCommit;
    if (!snap) continue;
    const cp = runGit(["cherry-pick", "--no-commit", snap], wtDir);
    if (!cp.ok) {
      let conflicts = [];
      const u = runGit(["diff", "--name-only", "--diff-filter=U", "-z"], wtDir);
      if (u.ok && u.stdout) {
        conflicts = u.stdout
          .split("\0")
          .map((p) => dispatch.normalizeRelPath(p))
          .filter(Boolean);
      }
      if (conflicts.length === 0) {
        const text = `${cp.stdout}\n${cp.stderr}`;
        const matches = text.match(/CONFLICT[^\n]*/g);
        if (matches) conflicts = matches;
      }
      const ab = runGit(["cherry-pick", "--abort"], wtDir);
      if (!ab.ok) runGit(["cherry-pick", "--quit"], wtDir);
      runGit(["reset", "--hard", baseCommit], wtDir);
      writeLog(`[agent-router] dep_conflict while applying ${depId}: ${conflicts.join(", ")}\n`);
      return {
        ok: false,
        status: "dep_conflict",
        exitCode: EXIT_DEP_CONFLICT,
        conflicts,
        failedDependency: depId,
        worktree: wtDir,
        branch,
        error: `依赖快照合并冲突 (${depId})`,
      };
    }
    applied.push(depId);
  }
  if (applied.length > 0) {
    const commit = runGit(
      [
        "-c",
        "user.name=agent-router",
        "-c",
        "user.email=agent-router@local",
        "commit",
        "--no-verify",
        "-m",
        `chore(agent-router): apply deps [${applied.join(", ")}]`,
      ],
      wtDir
    );
    if (!commit.ok) {
      return {
        ok: false,
        status: "failed",
        exitCode: 1,
        worktree: wtDir,
        branch,
        error: `基线提交失败: ${(commit.stderr || commit.stdout || "").trim()}`,
      };
    }
  }
  if (Array.isArray(task.setupCmd) && task.setupCmd.length > 0) {
    const setupRes = runSetupCommands(task.setupCmd, wtDir, mergedEnv, writeLog);
    if (!setupRes.ok) {
      return {
        ok: false,
        status: "setup_failed",
        exitCode: 1,
        worktree: wtDir,
        branch,
        error: setupRes.error,
      };
    }
  }
  return { ok: true, worktree: wtDir, branch, appliedDeps: applied };
}

// ---------------------------------------------------------------------------
// 6. State persistence & formatting
// ---------------------------------------------------------------------------

function saveState(runDir, state) {
  state.updatedAt = nowIso();
  state.stateFile = path.join(runDir, "state.json");
  writeJsonAtomic(state.stateFile, state);
}

function statusTag(status) {
  switch (status) {
    case "passed":
      return "DONE";
    case "scope_violation":
      return "SCOPE_VIOLATION";
    case "dep_conflict":
      return "DEP_CONFLICT";
    case "skipped":
      return "SKIPPED_BY_DEP";
    default:
      return "FAIL";
  }
}

function padRight(s, w) {
  const str = String(s === undefined || s === null ? "" : s);
  return str.length >= w ? str : str + " ".repeat(w - str.length);
}

function formatTable(headers, rows, maxWidths = {}) {
  const widths = headers.map((h, i) => {
    let w = String(h).length;
    for (const r of rows) w = Math.max(w, String(r[i] === undefined || r[i] === null ? "" : r[i]).length);
    if (maxWidths[i]) w = Math.min(w, maxWidths[i]);
    return Math.min(w, 60);
  });
  const clip = (val, w) => {
    const s = String(val === undefined || val === null ? "" : val);
    return s.length > w ? s.slice(0, Math.max(0, w - 1)) + "…" : s;
  };
  const line = (cells) => cells.map((c, i) => padRight(clip(c, widths[i]), widths[i])).join(" | ");
  const out = [line(headers), widths.map((w) => "-".repeat(w)).join("-+-")];
  for (const r of rows) out.push(line(r));
  return out.join("\n");
}

function extractFailureReason(logPath) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return null;
    const raw = fs.readFileSync(logPath, "utf8");
    const tail = raw.length > 16384 ? raw.slice(-16384) : raw;
    const lines = tail
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(
        (l) =>
          l.length > 0 &&
          !/^=+\s*\[agent-router\]\s*(START|END)\b/.test(l) &&
          !/^\[agent-router\]\s*(worktree ready|dispatch args):/.test(l)
      );
    if (lines.length === 0) return null;
    const summaryLine = [...lines].reverse().find((l) => l.includes("[Dispatch Summary]"));
    const detailLine = [...lines]
      .reverse()
      .find((l) =>
        /\[(Dispatch Scope Violation|Dispatch Fallback|Dispatch Timeout|Dispatch Pseudo-Success|Hook:postVerify|AutoTrust)\]|^(错误:|参数错误:|Error:)/i.test(
          l
        )
      );
    const chosen = [];
    if (detailLine && detailLine !== summaryLine) chosen.push(detailLine);
    if (summaryLine) chosen.push(summaryLine);
    if (chosen.length === 0) {
      chosen.push(...lines.slice(-2));
    }
    const merged = chosen.join(" | ").replace(/\s+/g, " ").trim();
    return merged.length > 240 ? merged.slice(0, 237) + "..." : merged;
  } catch {
    return null;
  }
}

function parseSpeedFromText(text) {
  const re = /Speed=([^|\r\n]+)/g;
  let m;
  let last = null;
  while ((m = re.exec(String(text || "")))) {
    const v = m[1].trim();
    if (v) last = v;
  }
  return last;
}

function extractSpeedFromLog(logPath) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return null;
    const raw = fs.readFileSync(logPath, "utf8");
    const tail = raw.length > 65536 ? raw.slice(-65536) : raw;
    return parseSpeedFromText(tail);
  } catch {
    return null;
  }
}

function preflightBatchClis(manifest, cfg, opts = {}) {
  const binChecker = typeof opts.binChecker === "function" ? opts.binChecker : dispatch.checkBinExists;
  const binCache = new Map();
  const checkBin = (bin) => {
    if (!bin) return false;
    if (binCache.has(bin)) return binCache.get(bin);
    const ok = Boolean(binChecker(bin));
    binCache.set(bin, ok);
    return ok;
  };
  const issues = [];
  const adapters = (cfg && cfg.adapters) || {};
  const lanes = (cfg && cfg.lanes) || {};
  for (const task of manifest.tasks) {
    const laneCfg = lanes[task.lane];
    if (!laneCfg) {
      issues.push({ taskId: task.id, reason: `未定义泳道 "${task.lane}"` });
      continue;
    }
    const { queue } = dispatch.selectCandidates(
      laneCfg,
      cfg,
      {
        profile: task.profile || manifest.profile,
        cliFilter: task.cli,
        cliPriority: task.cliPriority,
        attachments: task.attach || [],
      },
      {}
    );
    if (queue.length === 0) {
      issues.push({
        taskId: task.id,
        reason: task.cli
          ? `指定 CLI "${task.cli}" 在泳道 "${task.lane}" 下无可用候选（检查 disabledClis 或 --attach）`
          : `泳道 "${task.lane}" 下无可用候选（检查 disabledClis / profile / attach）`,
      });
      continue;
    }
    const checked = [];
    let anyAvailable = false;
    for (const c of queue) {
      const adapter = adapters[c.cli];
      const bin = (adapter && adapter.bin) || c.cli;
      if (checkBin(bin)) {
        anyAvailable = true;
        break;
      }
      if (!checked.includes(`${c.cli}(${bin})`)) checked.push(`${c.cli}(${bin})`);
    }
    if (!anyAvailable) {
      issues.push({
        taskId: task.id,
        reason: `全部候选 CLI 均不可执行/未在 PATH 中找到: ${checked.join(", ")}`,
      });
    }
  }
  return issues;
}

function printSummary(state) {
  const tasks = Object.values(state.tasks).sort(
    (a, b) => (a.wave || 0) - (b.wave || 0)
  );
  const rows = tasks.map((t) => [
    t.id,
    t.wave,
    t.status,
    t.executedBy || "-",
    t.speed || extractSpeedFromLog(t.logPath) || "-",
    Array.isArray(t.changedFiles) ? t.changedFiles.length : 0,
    t.durationSec !== null && t.durationSec !== undefined ? `${t.durationSec}s` : "-",
    t.worktree || "-",
  ]);
  console.log("\n=== Batch Summary ===");
  console.log(
    formatTable(
      ["Task", "Wave", "Status", "ExecutedBy", "Speed", "Files", "Duration", "Worktree"],
      rows
    )
  );
  const failedTasks = tasks.filter((t) => t.status !== "passed" && t.status !== "skipped");
  if (failedTasks.length > 0) {
    console.log("\n失败详情:");
    for (const t of failedTasks) {
      const detail =
        t.error ||
        (t.violations && t.violations.length > 0 ? `violations=${t.violations.join(",")}` : "") ||
        (t.conflicts && t.conflicts.length > 0 ? `conflicts=${t.conflicts.join(",")}` : "") ||
        `exit=${t.exitCode ?? "-"}`;
      console.log(`  - ${t.id} (${t.status}): ${detail}`);
    }
  }
  console.log(`\nRunId: ${state.runId}`);
  console.log(`State: ${state.stateFile || ""}`);
  console.log("审阅指引: 任务成果保存在各自隔离的 git worktree 与 task 分支中，默认绝不自动合并到主分支；");
  console.log("  可进入对应 Worktree 目录执行 git diff / git status 审阅，或用 --batch-check-conflicts <runId> 检查跨任务冲突。");
  console.log("清理指引: node ./skills/multi-cli-agent-router/scripts/dispatch.js --batch-cleanup <runId> [--force]");
}

function printDryRun(manifest, plan, cfg) {
  console.log(`[Dry-Run] Batch=${manifest.name} | baseRef=${manifest.baseRef} | maxConcurrency=${manifest.maxConcurrency} | maxPerCli=${manifest.maxPerCli} | cliDistribution=${manifest.cliDistribution}`);
  plan.waves.forEach((ids, wi) => {
    const waveNo = wi + 1;
    console.log(`\nWave ${waveNo}:`);
    const previewInFlight = {};
    ids.forEach((id, idx) => {
      const task = manifest.tasks.find((t) => t.id === id);
      if (!task) return;
      const slot = (idx % manifest.maxConcurrency) + 1;
      const routing = selectSpreadRouting(task, cfg, {}, previewInFlight, {
        maxPerCli: manifest.maxPerCli,
        cliDistribution: manifest.cliDistribution,
        profile: task.profile || manifest.profile,
      });
      if (routing.ready) {
        previewInFlight[routing.assignedCli] = (previewInFlight[routing.assignedCli] || 0) + 1;
      }
      const wtPath = path.join(manifest.worktreeRoot, "<runId>", task.id);
      const cliDesc = routing.ready
        ? `assigned=${routing.assignedCli}${routing.cliFilter ? ` (cli=${routing.cliFilter})` : ""}${routing.cliPriority ? ` priority=[${routing.cliPriority.join(" -> ")}]` : ""}`
        : `not-ready (${routing.reason}) available=[${(routing.availableClis || []).join(",")}]`;
      console.log(`  - ${task.id} | lane=${task.lane} | spec=${task.specPath}`);
      console.log(`      dependsOn=[${task.dependsOn.join(",")}] | writable=[${task.writablePaths.join(",")}] | slot=${slot}`);
      console.log(`      routing: ${cliDesc}`);
      console.log(`      worktree: ${wtPath}`);
      const vars = {
        slot,
        workDir: path.join(manifest.worktreeRoot, "<runId>", task.id),
        baseDir: manifest.baseDir,
        taskId: task.id,
        runId: "<runId>",
      };
      const rendered = renderEnvVars({}, { ...manifest.env, ...task.env }, vars);
      const envKeys = Object.keys(rendered);
      if (envKeys.length > 0) {
        console.log(`      env: ${envKeys.map((k) => `${k}=${rendered[k]}`).join(" ")}`);
      }
    });
  });
  console.log("\n[Dry-Run] 未创建任何 worktree，未调用任何外部 CLI。");
}

// ---------------------------------------------------------------------------
// 7. Worker execution
// ---------------------------------------------------------------------------

const STRUCTURED_RESULT_FIELDS = [
  "executedBy",
  "model",
  "logicalModel",
  "effort",
  "context",
  "durationSec",
  "inputTokens",
  "outputTokens",
  "speedTokPerSec",
  "speedMode",
  "reason",
  "fallbackCount",
];

function readTaskResultFile(resultPath) {
  try {
    if (!resultPath || !fs.existsSync(resultPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractTaskTelemetry(resultPath, logPath, logText) {
  const out = {};
  const data = readTaskResultFile(resultPath);
  if (data) {
    for (const key of STRUCTURED_RESULT_FIELDS) {
      if (data[key] !== undefined && data[key] !== null) out[key] = data[key];
    }
    if (typeof data.speedTokPerSec === "number" && data.speedTokPerSec > 0) {
      out.speed = `${data.speedTokPerSec} tok/s`;
    }
  }
  let text = typeof logText === "string" ? logText : null;
  if (text === null && logPath) {
    try {
      if (fs.existsSync(logPath)) text = fs.readFileSync(logPath, "utf8");
    } catch {}
  }
  if (!out.executedBy && text) {
    const re = /ExecutedBy=([^\s|]+)/g;
    let m;
    while ((m = re.exec(text))) out.executedBy = m[1];
  }
  if (!out.speed && text) {
    const parsed = parseSpeedFromText(text.length > 65536 ? text.slice(-65536) : text);
    if (parsed) out.speed = parsed;
  }
  if (!out.speed && logPath) {
    const fromLog = extractSpeedFromLog(logPath);
    if (fromLog) out.speed = fromLog;
  }
  return out;
}

function telemetryFields(t) {
  const fields = {};
  if (!t) return fields;
  for (const key of STRUCTURED_RESULT_FIELDS) {
    if (t[key] !== undefined) fields[key] = t[key];
  }
  if (t.speed) fields.speed = t.speed;
  return fields;
}

function abortReasonText(signal) {
  const r = signal && signal.reason;
  if (typeof r === "string" && r) return r;
  if (r && typeof r.message === "string" && r.message) return r.message;
  return "abort";
}

async function runTask(ctx) {
  const { manifest, task, st, routing, slot, state, baseDir, plan, opts, entry, runDir, signal } = ctx;
  const startMs = Date.now();
  const wtDir = st.worktree;
  const logPath = st.logPath;
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  let logFd = fs.openSync(logPath, "a");
  const writeLog = (chunk) => {
    try {
      if (!logFd) return;
      if (typeof chunk === "string") fs.writeSync(logFd, chunk);
      else fs.writeSync(logFd, String(chunk));
    } catch {}
  };
  const elapsed = () => Math.max(0, Math.round((Date.now() - startMs) / 1000));
  const resultPath = path.join(runDir || path.dirname(logPath), "results", `${task.id}.result.json`);
  try {
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    if (fs.existsSync(resultPath)) fs.rmSync(resultPath, { force: true });
  } catch {}
  let cancelledReason = null;
  let child = null;
  const cancelReasonNow = () => {
    if (!cancelledReason && signal && signal.aborted) {
      cancelledReason = abortReasonText(signal);
    }
    return cancelledReason;
  };
  const onAbort = () => {
    const reason = abortReasonText(signal);
    if (!cancelledReason) cancelledReason = reason;
    if (child) {
      try {
        killChildProcessTree(child);
      } catch {}
    }
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const cancelledResult = () => ({
    status: "cancelled",
    exitCode: null,
    error: `任务被取消 (${cancelledReason || "abort"})`,
    resultPath,
    durationSec: elapsed(),
  });
  if (cancelReasonNow()) {
    if (signal) signal.removeEventListener("abort", onAbort);
    return cancelledResult();
  }
  writeLog(
    `\n===== [agent-router] START task=${task.id} wave=${st.wave} slot=${slot} cli=${routing.assignedCli} time=${nowIso()} =====\n`
  );
  const vars = {
    slot,
    workDir: wtDir,
    baseDir,
    taskId: task.id,
    runId: state.runId,
  };
  const mergedEnv = renderEnvVars(process.env, { ...manifest.env, ...task.env }, vars);
  const ignorePaths = task.ignorePaths || [];
  try {
    const prep = prepareTaskWorktree({
      baseDir,
      baseCommit: state.baseCommit,
      worktreeRoot: manifest.worktreeRoot,
      runId: state.runId,
      task: { ...task, setupCmd: [...manifest.setupCmd, ...task.setupCmd] },
      plan,
      state,
      mergedEnv,
      writeLog,
    });
    if (!prep.ok) {
      writeLog(`[agent-router] prepare failed: ${prep.error}\n`);
      let changedFiles = [];
      if (prep.status === "setup_failed") {
        try {
          changedFiles = dispatch.collectGitChangedFiles(wtDir, ignorePaths) || [];
        } catch {}
      }
      return {
        status: prep.status || "failed",
        exitCode: prep.exitCode ?? 1,
        conflicts: prep.conflicts || [],
        changedFiles,
        error: prep.error,
        durationSec: elapsed(),
      };
    }
    writeLog(`[agent-router] worktree ready: ${wtDir} (branch ${prep.branch})\n`);
    if (cancelReasonNow()) {
      return cancelledResult();
    }

    const args = [
      DISPATCH_SCRIPT,
      "--lane",
      task.lane,
      "--spec",
      task.specPath,
      "--dir",
      wtDir,
      "--result-file",
      resultPath,
    ];
    if (opts.noCooldown) args.push("--no-cooldown");
    if (opts.noAutoTrust) args.push("--no-auto-trust");
    if (routing.cliFilter) {
      args.push("--cli", routing.cliFilter);
    } else if (Array.isArray(routing.cliPriority) && routing.cliPriority.length > 0) {
      args.push("--cli-priority", routing.cliPriority.join(","));
    }
    const profile = task.profile || manifest.profile;
    if (profile) args.push("--profile", profile);
    if (task.effort) args.push("--effort", task.effort);
    if (task.context) args.push("--context", task.context);
    if (task.turns) args.push("--turns", String(task.turns));
    for (const att of task.attach || []) {
      args.push("--attach", path.isAbsolute(att) ? att : path.resolve(baseDir, att));
    }
    if (task.writablePaths.length > 0) args.push("--writable-paths", task.writablePaths.join(","));
    if (ignorePaths.length > 0) args.push("--ignore-paths", ignorePaths.join(","));
    else args.push("--no-default-ignore");
    for (const cmd of task.postVerify) args.push("--post-verify", cmd);
    for (const pr of opts.presets || []) args.push("--preset", pr);
    if (opts.configPath) args.push("--config", opts.configPath);
    if (opts.skipHooks) args.push("--skip-hooks");

    writeLog(`[agent-router] dispatch args: ${args.map((a) => JSON.stringify(a)).join(" ")}\n`);

    child = spawn(process.execPath, args, {
      cwd: baseDir,
      env: mergedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    entry.child = child;
    if (cancelReasonNow()) onAbort();
    let tail = "";
    const consume = (chunk) => {
      const text = chunk.toString("utf8");
      writeLog(text);
      tail += text;
      if (tail.length > 8000) tail = tail.slice(-4000);
    };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    const exitInfo = await new Promise((resolve) => {
      let settled = false;
      child.on("error", (err) => {
        if (!settled) {
          settled = true;
          resolve({ code: null, signal: null, error: err });
        }
      });
      child.on("close", (code, childSignal) => {
        if (!settled) {
          settled = true;
          resolve({ code, signal: childSignal });
        }
      });
    });
    entry.child = null;
    child = null;
    writeLog(`\n===== [agent-router] END code=${exitInfo.code} signal=${exitInfo.signal || ""} time=${nowIso()} =====\n`);
    try {
      fs.closeSync(logFd);
    } catch {}
    logFd = null;
    if (cancelledReason) {
      if (signal) signal.removeEventListener("abort", onAbort);
      return cancelledResult();
    }
    const telemetry = extractTaskTelemetry(resultPath, logPath, tail);
    const tf = telemetryFields(telemetry);
    const executedBy = telemetry.executedBy || null;
    const speed = telemetry.speed || null;
    const durationSec =
      typeof telemetry.durationSec === "number" && telemetry.durationSec >= 0
        ? telemetry.durationSec
        : elapsed();
    const code = exitInfo.code;
    if (code === 0) {
      let snap = { snapshotCommit: null, changedFiles: [] };
      let snapError = null;
      try {
        snap = captureTaskSnapshot(wtDir, ignorePaths, task.id);
      } catch (err) {
        snapError = `snapshot 失败: ${err.message}`;
      }
      return {
        ...tf,
        status: "passed",
        exitCode: 0,
        executedBy,
        speed,
        resultPath,
        snapshotCommit: snap.snapshotCommit,
        changedFiles: snap.changedFiles,
        error: snapError,
        durationSec,
      };
    }
    let changedFiles = [];
    try {
      changedFiles = dispatch.collectGitChangedFiles(wtDir, ignorePaths) || [];
    } catch {}
    let violations = [];
    if (code === EXIT_SCOPE) {
      try {
        const text = fs.readFileSync(logPath, "utf8");
        const m = text.match(/\[Dispatch Scope Violation\][^:]*:\s*([^\r\n]+)/);
        if (m) {
          violations = m[1]
            .split("|")[0]
            .split(",")
            .map((s) => dispatch.normalizeRelPath(s))
            .filter(Boolean);
        }
      } catch {}
      return {
        ...tf,
        status: "scope_violation",
        exitCode: EXIT_SCOPE,
        executedBy,
        speed,
        resultPath,
        violations,
        changedFiles,
        durationSec,
      };
    }
    if (code === 24) {
      return {
        ...tf,
        status: "verify_failed",
        exitCode: 24,
        executedBy,
        speed,
        resultPath,
        changedFiles,
        error: extractFailureReason(logPath) || telemetry.reason || null,
        durationSec,
      };
    }
    return {
      ...tf,
      status: "failed",
      exitCode: code === null || code === undefined ? 1 : code,
      executedBy,
      speed,
      resultPath,
      changedFiles,
      error: exitInfo.error
        ? exitInfo.error.message
        : exitInfo.signal
          ? `worker 被信号终止: ${exitInfo.signal}`
          : extractFailureReason(logPath) || telemetry.reason || null,
      durationSec,
    };
  } catch (err) {
    return {
      status: "failed",
      exitCode: 1,
      error: (err && err.stack) || String(err),
      resultPath,
      durationSec: elapsed(),
    };
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    if (logFd) {
      try {
        fs.closeSync(logFd);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// 8. Scheduler
// ---------------------------------------------------------------------------

async function runScheduler(p) {
  const { manifest, plan, state, runDir, baseDir, cfg, opts, cooldownFile } = p;
  const taskMap = new Map(manifest.tasks.map((t) => [t.id, t]));
  const running = new Map();
  const inFlightByCli = {};
  const inFlightByKey = {};
  const freeSlots = [];
  for (let i = 1; i <= manifest.maxConcurrency; i++) freeSlots.push(i);
  let failFastTriggered = false;
  const controller = new AbortController();
  const COOLDOWN_CACHE_TTL_MS = 1000;
  let cooldownCache = null;
  let cooldownCacheAt = 0;
  const getCooldowns = () => {
    const now = Date.now();
    if (cooldownCache && now - cooldownCacheAt < COOLDOWN_CACHE_TTL_MS) {
      return cooldownCache;
    }
    let data = {};
    try {
      data = dispatch.loadCooldowns(cooldownFile) || {};
    } catch {
      data = {};
    }
    cooldownCache = data;
    cooldownCacheAt = now;
    return data;
  };
  const invalidateCooldownCache = () => {
    cooldownCache = null;
    cooldownCacheAt = 0;
  };
  const triggerFailFastAbort = (reason) => {
    if (controller.signal.aborted) return;
    controller.abort(reason || "failFast");
  };

  const sigHandler = () => {
    try {
      triggerFailFastAbort("SIGINT/SIGTERM");
    } catch {}
    for (const entry of running.values()) {
      if (entry.child) killChildProcessTree(entry.child);
    }
    for (const st of Object.values(state.tasks)) {
      if (st.status === "running") {
        st.status = "cancelled";
        st.error = "用户中断 (SIGINT/SIGTERM)";
        st.endedAt = nowIso();
      }
    }
    try {
      saveState(runDir, state);
    } catch {}
    console.log("\n[Batch] 收到中断信号，已终止活跃子进程并保存状态 (exit=130)。");
    process.exit(130);
  };
  process.on("SIGINT", sigHandler);
  process.on("SIGTERM", sigHandler);

  const skipPropagate = () => {
    let changed = false;
    for (const waveIds of plan.waves) {
      for (const id of waveIds) {
        const st = state.tasks[id];
        if (!st || st.status !== "pending") continue;
        const deps = st.dependsOn || [];
        const badDep = deps.find(
          (d) => state.tasks[d] && FAIL_TERMINAL.has(state.tasks[d].status)
        );
        if (badDep) {
          st.status = "skipped";
          st.error = `上游任务未通过: ${badDep} (${state.tasks[badDep].status})`;
          changed = true;
          console.log(
            `[Wave ${st.wave}][SKIPPED_BY_DEP] ${id} (依赖 ${badDep} 状态=${state.tasks[badDep].status})`
          );
        }
      }
    }
    if (changed) saveState(runDir, state);
  };

  try {
    while (true) {
      skipPropagate();
      const cooldowns = getCooldowns();
      if (!failFastTriggered) {
        let stopLaunch = false;
        for (const waveIds of plan.waves) {
          if (stopLaunch) break;
          for (const id of waveIds) {
            if (running.size >= manifest.maxConcurrency) {
              stopLaunch = true;
              break;
            }
            const st = state.tasks[id];
            if (!st || st.status !== "pending") continue;
            const deps = st.dependsOn || [];
            if (!deps.every((d) => state.tasks[d] && state.tasks[d].status === "passed")) continue;
            if (freeSlots.length === 0) {
              stopLaunch = true;
              break;
            }
            const task = taskMap.get(id);
            if (!task) continue;
            const routing = selectSpreadRouting(task, cfg, cooldowns, inFlightByCli, {
              maxPerCli: manifest.maxPerCli,
              cliDistribution: manifest.cliDistribution,
              profile: task.profile || manifest.profile,
              inFlightByKey,
            });
            if (!routing.ready) continue;
            const slot = freeSlots.shift();
            inFlightByCli[routing.assignedCli] = (inFlightByCli[routing.assignedCli] || 0) + 1;
            const assignedKey = routing.assignedKey || null;
            if (assignedKey) {
              inFlightByKey[assignedKey] = (inFlightByKey[assignedKey] || 0) + 1;
            }
            st.status = "running";
            st.slot = slot;
            st.assignedCli = routing.assignedCli;
            st.startedAt = nowIso();
            st.endedAt = null;
            st.exitCode = null;
            st.error = null;
            st.violations = [];
            st.conflicts = [];
            saveState(runDir, state);
            console.log(
              `[Wave ${st.wave}][START] ${id} -> ${routing.assignedCli}${routing.cliPriority ? ` (priority=${routing.cliPriority.join(">")})` : ""} (slot=${slot})`
            );
            const entry = { slot, cli: routing.assignedCli, child: null };
            const release = () => {
              inFlightByCli[routing.assignedCli] = Math.max(
                0,
                (inFlightByCli[routing.assignedCli] || 0) - 1
              );
              if (assignedKey) {
                inFlightByKey[assignedKey] = Math.max(0, (inFlightByKey[assignedKey] || 0) - 1);
              }
              if (!freeSlots.includes(slot)) {
                freeSlots.push(slot);
                freeSlots.sort((a, b) => a - b);
              }
              running.delete(id);
              invalidateCooldownCache();
            };
            const promise = runTask({
              manifest,
              task,
              st,
              routing,
              slot,
              cfg,
              opts,
              state,
              baseDir,
              plan,
              runDir,
              signal: controller.signal,
              entry,
            })
              .then((res) => {
                const prevTerminal =
                  st.status === "passed" || FAIL_TERMINAL.has(st.status);
                st.endedAt = nowIso();
                if (res.durationSec !== undefined) st.durationSec = res.durationSec;
                st.exitCode = res.exitCode === undefined ? null : res.exitCode;
                if (!prevTerminal) st.status = res.status;
                if (res.executedBy) st.executedBy = res.executedBy;
                if (res.speed) st.speed = res.speed;
                if (res.changedFiles) st.changedFiles = res.changedFiles;
                if (res.snapshotCommit !== undefined) st.snapshotCommit = res.snapshotCommit;
                if (res.violations) st.violations = res.violations;
                if (res.conflicts) st.conflicts = res.conflicts;
                if (res.resultPath) st.resultPath = res.resultPath;
                for (const key of [
                  "model",
                  "logicalModel",
                  "effort",
                  "context",
                  "inputTokens",
                  "outputTokens",
                  "speedTokPerSec",
                  "speedMode",
                  "reason",
                  "fallbackCount",
                ]) {
                  if (res[key] !== undefined) st[key] = res[key];
                }
                if (res.error) st.error = res.error;
                if (res.status !== "passed" && manifest.failFast) {
                  if (!failFastTriggered) {
                    failFastTriggered = true;
                    triggerFailFastAbort("failFast");
                    console.log(
                      `[Wave ${st.wave}][FAIL-FAST] ${id} 失败，立即中止全部在飞任务`
                    );
                  }
                }
                release();
                saveState(runDir, state);
                const tag = statusTag(res.status);
                if (tag === "DONE") {
                  console.log(
                    `[Wave ${st.wave}][DONE] ${id} (${st.durationSec}s${st.executedBy ? `, ${st.executedBy}` : ""}, files=${st.changedFiles.length}${st.speed ? `, Speed=${st.speed}` : ""})`
                  );
                } else if (tag === "SCOPE_VIOLATION") {
                  console.log(
                    `[Wave ${st.wave}][SCOPE_VIOLATION] ${id} exit=${res.exitCode} violations=${(st.violations || []).join(",") || "-"}`
                  );
                } else if (tag === "DEP_CONFLICT") {
                  console.log(
                    `[Wave ${st.wave}][DEP_CONFLICT] ${id} exit=${res.exitCode} conflicts=${(st.conflicts || []).join(",") || "-"}`
                  );
                } else {
                  console.log(
                    `[Wave ${st.wave}][FAIL] ${id} exit=${res.exitCode} (${res.status})${st.error ? ` | ${st.error}` : ""}`
                  );
                }
                return res;
              })
              .catch((err) => {
                st.status = "failed";
                st.error = (err && err.stack) || String(err);
                st.endedAt = nowIso();
                st.durationSec = 0;
                if (manifest.failFast) {
                  if (!failFastTriggered) {
                    failFastTriggered = true;
                    triggerFailFastAbort("failFast");
                  }
                }
                release();
                saveState(runDir, state);
                console.log(`[Wave ${st.wave}][FAIL] ${id} (${err && err.message})`);
                return { status: "failed", exitCode: 1 };
              });
            running.set(id, { promise, entry });
          }
        }
      }
      if (running.size === 0) {
        if (failFastTriggered) {
          let changed = false;
          for (const st of Object.values(state.tasks)) {
            if (st.status === "pending") {
              st.status = "cancelled";
              st.error = "failFast: 上游失败后停止调度";
              changed = true;
            }
          }
          if (changed) saveState(runDir, state);
        }
        break;
      }
      await Promise.race(Array.from(running.values(), (r) => r.promise));
    }
    skipPropagate();
    // Safety: pending tasks left with no active workers (e.g. no candidates) -> failed
    const leftover = Object.values(state.tasks).filter((t) => t.status === "pending");
    if (leftover.length > 0) {
      for (const st of leftover) {
        st.status = "failed";
        st.error = st.error || "无可调度的候选 CLI 或槽位";
      }
      saveState(runDir, state);
    }
  } finally {
    process.removeListener("SIGINT", sigHandler);
    process.removeListener("SIGTERM", sigHandler);
  }

  const all = Object.values(state.tasks);
  const allPassed = all.length > 0 && all.every((t) => t.status === "passed");
  let exitCode = 0;
  if (!allPassed) {
    if (all.some((t) => t.status === "scope_violation")) exitCode = EXIT_SCOPE;
    else if (all.some((t) => t.status === "dep_conflict")) exitCode = EXIT_DEP_CONFLICT;
    else exitCode = 1;
  }
  printSummary(state);
  console.log(`\n[Batch] 完成: runId=${state.runId} | exit=${exitCode}`);
  return exitCode;
}

// ---------------------------------------------------------------------------
// 9. Entry points
// ---------------------------------------------------------------------------

function resolveConfig(opts, ctx, baseDir) {
  if (ctx && ctx.cfg) return { cfg: ctx.cfg, loadedFrom: ctx.loadedFrom || [] };
  return dispatch.loadMergedConfig(baseDir, opts.configPath, { presetPath: opts.presets });
}

async function preheatTrust(manifest, cfg, opts, batchDir) {
  if (!cfg || cfg.autoTrust === false || opts.noAutoTrust) return;
  const involved = new Set();
  for (const task of manifest.tasks) {
    if (task.cli) involved.add(task.cli);
    try {
      const r = selectSpreadRouting(task, cfg, {}, {}, {
        maxPerCli: manifest.maxPerCli,
        cliDistribution: manifest.cliDistribution,
        profile: task.profile || manifest.profile,
      });
      if (r.assignedCli) involved.add(r.assignedCli);
      for (const c of r.availableClis || []) involved.add(c);
    } catch {}
  }
  for (const cli of involved) {
    try {
      trustManager.ensureAutoTrustForCli(cli, cfg, batchDir);
    } catch {}
  }
}

function initTaskState(manifest, plan, runId, runDir, task) {
  return {
    id: task.id,
    wave: plan.waveOf[task.id],
    lane: task.lane,
    spec: task.spec,
    specPath: task.specPath,
    dependsOn: task.dependsOn.slice(),
    writablePaths: task.writablePaths.slice(),
    ignorePaths: task.ignorePaths.slice(),
    status: "pending",
    exitCode: null,
    executedBy: null,
    speed: null,
    snapshotCommit: null,
    changedFiles: [],
    violations: [],
    conflicts: [],
    slot: null,
    assignedCli: null,
    worktree: path.join(manifest.worktreeRoot, runId, task.id),
    branch: `agent-router/${runId}/${task.id}`,
    logPath: path.join(runDir, `${task.id}.log`),
    resultPath: path.join(runDir, "results", `${task.id}.result.json`),
    startedAt: null,
    endedAt: null,
    durationSec: null,
    error: null,
  };
}

async function runBatch(opts = {}, ctx = {}) {
  const baseDir = path.resolve(ctx.workDir || opts.dir || process.cwd());
  const manifestPath = opts.batch || opts.manifestPath;
  let cfg;
  try {
    ({ cfg } = resolveConfig(opts, ctx, baseDir));
  } catch (err) {
    console.error(`[Batch] 配置加载失败: ${err.message}`);
    return 1;
  }
  let manifest;
  try {
    manifest = loadAndValidateManifest(manifestPath, cfg, { baseDir });
  } catch (err) {
    console.error(`[Batch] Manifest 校验失败: ${err.message}`);
    return 1;
  }
  let plan;
  try {
    plan = buildDagPlan(manifest.tasks);
  } catch (err) {
    if (err.code === "DAG_CYCLE") {
      console.error(`[Batch] DAG 预检失败: ${err.message}`);
      return EXIT_PRECHECK;
    }
    console.error(`[Batch] DAG 校验失败: ${err.message}`);
    return 1;
  }
  const conflicts = detectConcurrentScopeConflicts(manifest.tasks, plan);
  if (conflicts.length > 0) {
    console.error("[Batch] 同波次并发路径冲突预检失败:");
    for (const c of conflicts) {
      console.error(
        `  - ${c.taskA} (${c.patternA}) <-> ${c.taskB} (${c.patternB}) [无偏序关系，可能并发冲突]`
      );
    }
    return EXIT_PRECHECK;
  }

  if (opts.dryRun) {
    printDryRun(manifest, plan, cfg);
    return 0;
  }

  const cliIssues = preflightBatchClis(manifest, cfg, opts);
  if (cliIssues.length > 0) {
    console.error("[Batch] CLI 可用性预检失败（未创建任何 worktree）:");
    for (const issue of cliIssues) {
      console.error(`  - ${issue.taskId}: ${issue.reason}`);
    }
    return 1;
  }

  // Git repo & dirty check
  const inside = runGit(["rev-parse", "--is-inside-work-tree"], baseDir);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    console.error(`[Batch] 错误: ${baseDir} 不是合法的 git 仓库`);
    return 1;
  }
  const status = runGit(["status", "--porcelain"], baseDir);
  if (!status.ok) {
    console.error(`[Batch] 错误: git status 失败: ${status.stderr.trim()}`);
    return 1;
  }
  if (status.stdout.trim().length > 0 && !manifest.allowDirtyBase && !opts.allowDirtyBase) {
    console.error(
      "[Batch] 错误: 主工作区存在未提交改动，拒绝启动（防止未提交契约丢失）。请先提交/暂存清理，或显式传入 --allow-dirty-base / manifest.allowDirtyBase=true。"
    );
    console.error(status.stdout.trim().split(/\r?\n/).slice(0, 20).join("\n"));
    return 1;
  }
  const baseCommitRes = runGit(["rev-parse", "--verify", `${manifest.baseRef}^{commit}`], baseDir);
  if (!baseCommitRes.ok) {
    console.error(
      `[Batch] 错误: 无法解析 baseRef "${manifest.baseRef}": ${baseCommitRes.stderr.trim()}`
    );
    return 1;
  }
  const baseCommit = baseCommitRes.stdout.trim();
  const runsRoot = path.join(baseDir, ".specs", ".runs");
  fs.mkdirSync(runsRoot, { recursive: true });
  let runId = generateRunId(manifest.safeName);
  while (fs.existsSync(path.join(runsRoot, runId))) runId = generateRunId(manifest.safeName);
  const runDir = path.join(runsRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const batchDir = path.join(manifest.worktreeRoot, runId);
  fs.mkdirSync(batchDir, { recursive: true });
  await preheatTrust(manifest, cfg, opts, batchDir);

  const state = {
    runId,
    name: manifest.name,
    manifestPath: manifest.manifestPath,
    baseDir,
    worktreeRoot: manifest.worktreeRoot,
    baseRef: manifest.baseRef,
    baseCommit,
    maxConcurrency: manifest.maxConcurrency,
    maxPerCli: manifest.maxPerCli,
    cliDistribution: manifest.cliDistribution,
    profile: manifest.profile || null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    tasks: {},
  };
  for (const task of manifest.tasks) {
    state.tasks[task.id] = initTaskState(manifest, plan, runId, runDir, task);
  }
  saveState(runDir, state);
  console.log(
    `[Batch] 启动 runId=${runId} | name=${manifest.name} | baseCommit=${baseCommit.slice(0, 12)} | waves=${plan.waves.length} | maxConcurrency=${manifest.maxConcurrency} | maxPerCli=${manifest.maxPerCli} | distribution=${manifest.cliDistribution}`
  );
  const cooldownFile = opts.cooldownFile || path.join(os.tmpdir(), "multi-cli-agent-router-cooldown.json");
  return runScheduler({ manifest, plan, state, runDir, baseDir, cfg, opts, cooldownFile });
}

function loadStateByRunId(runId, baseDir) {
  if (!runId) return { error: "缺少 runId" };
  const runDir = path.join(baseDir, ".specs", ".runs", runId);
  const stateFile = path.join(runDir, "state.json");
  if (!fs.existsSync(stateFile)) {
    return { error: `未找到运行记录 ${runId}: ${stateFile}` };
  }
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return { state, runDir, stateFile };
  } catch (err) {
    return { error: `解析 state.json 失败: ${err.message}` };
  }
}

async function resumeBatch(runId, opts = {}, ctx = {}) {
  const baseDir = path.resolve(ctx.workDir || opts.dir || process.cwd());
  const loaded = loadStateByRunId(runId, baseDir);
  if (loaded.error) {
    console.error(`[Batch] ${loaded.error}`);
    return 1;
  }
  const { state, runDir } = loaded;
  let cfg;
  try {
    ({ cfg } = resolveConfig(opts, ctx, baseDir));
  } catch (err) {
    console.error(`[Batch] 配置加载失败: ${err.message}`);
    return 1;
  }
  let manifest;
  try {
    manifest = loadAndValidateManifest(state.manifestPath, cfg, { baseDir });
  } catch (err) {
    console.error(`[Batch] Manifest 校验失败: ${err.message}`);
    return 1;
  }
  let plan;
  try {
    plan = buildDagPlan(manifest.tasks);
  } catch (err) {
    if (err.code === "DAG_CYCLE") {
      console.error(`[Batch] DAG 预检失败: ${err.message}`);
      return EXIT_PRECHECK;
    }
    console.error(`[Batch] DAG 校验失败: ${err.message}`);
    return 1;
  }
  const conflicts = detectConcurrentScopeConflicts(manifest.tasks, plan);
  if (conflicts.length > 0) {
    console.error("[Batch] 同波次并发路径冲突预检失败:");
    for (const c of conflicts) {
      console.error(`  - ${c.taskA} (${c.patternA}) <-> ${c.taskB} (${c.patternB})`);
    }
    return EXIT_PRECHECK;
  }
  // Preserve passed tasks; cleanup & reset the rest
  let kept = 0;
  let reset = 0;
  for (const st of Object.values(state.tasks)) {
    if (st.status === "passed") {
      kept++;
      continue;
    }
    cleanupTaskWorktree(baseDir, st.worktree, st.branch);
    st.status = "pending";
    st.exitCode = null;
    st.executedBy = null;
    st.speed = null;
    st.snapshotCommit = null;
    st.changedFiles = [];
    st.violations = [];
    st.conflicts = [];
    st.slot = null;
    st.assignedCli = null;
    st.startedAt = null;
    st.endedAt = null;
    st.durationSec = null;
    st.error = null;
    st.worktreeRemoved = false;
    reset++;
  }
  // sync tasks from manifest
  for (const task of manifest.tasks) {
    if (!state.tasks[task.id]) {
      state.tasks[task.id] = initTaskState(
        { ...manifest, worktreeRoot: manifest.worktreeRoot },
        plan,
        state.runId,
        runDir,
        task
      );
    }
    const st = state.tasks[task.id];
    st.wave = plan.waveOf[task.id];
    st.dependsOn = task.dependsOn.slice();
    st.writablePaths = task.writablePaths.slice();
    st.ignorePaths = task.ignorePaths.slice();
    st.specPath = task.specPath;
    st.lane = task.lane;
  }
  state.baseDir = baseDir;
  state.worktreeRoot = manifest.worktreeRoot;
  state.maxConcurrency = manifest.maxConcurrency;
  state.maxPerCli = manifest.maxPerCli;
  state.cliDistribution = manifest.cliDistribution;
  state.profile = manifest.profile || null;
  saveState(runDir, state);
  const batchDir = path.join(manifest.worktreeRoot, state.runId);
  fs.mkdirSync(batchDir, { recursive: true });
  await preheatTrust(manifest, cfg, opts, batchDir);
  console.log(
    `[Batch] 断点续跑 runId=${runId} | 保留已通过=${kept} | 重置待执行=${reset} | baseCommit=${String(state.baseCommit).slice(0, 12)}`
  );
  const cooldownFile = opts.cooldownFile || path.join(os.tmpdir(), "multi-cli-agent-router-cooldown.json");
  return runScheduler({ manifest, plan, state, runDir, baseDir, cfg, opts, cooldownFile });
}

async function showBatchStatus(runId, opts = {}, ctx = {}) {
  const baseDir = path.resolve(ctx.workDir || opts.dir || process.cwd());
  const loaded = loadStateByRunId(runId, baseDir);
  if (loaded.error) {
    console.error(`[Batch] ${loaded.error}`);
    return 1;
  }
  const { state } = loaded;
  console.log(`=== Batch Status: ${state.runId} ===`);
  console.log(`Name: ${state.name}`);
  console.log(`Manifest: ${state.manifestPath}`);
  console.log(`BaseCommit: ${state.baseCommit}`);
  console.log(`State: ${loaded.stateFile}`);
  console.log(`CreatedAt: ${state.createdAt} | UpdatedAt: ${state.updatedAt}`);
  const tasks = Object.values(state.tasks).sort((a, b) => (a.wave || 0) - (b.wave || 0));
  const rows = tasks.map((t) => [
    t.id,
    t.wave,
    t.status,
    t.executedBy || "-",
    t.speed || extractSpeedFromLog(t.logPath) || "-",
    t.exitCode === null || t.exitCode === undefined ? "-" : t.exitCode,
    Array.isArray(t.changedFiles) ? t.changedFiles.length : 0,
    t.durationSec !== null && t.durationSec !== undefined ? `${t.durationSec}s` : "-",
    t.logPath || "-",
    t.worktree || "-",
  ]);
  console.log(
    formatTable(
      ["Task", "Wave", "Status", "ExecutedBy", "Speed", "Exit", "Files", "Duration", "Log", "Worktree"],
      rows
    )
  );
  const passed = tasks.filter((t) => t.status === "passed").length;
  console.log(`\n进度: ${passed}/${tasks.length} passed`);
  for (const t of tasks) {
    if (t.error) console.log(`  - ${t.id} error: ${t.error}`);
  }
  return 0;
}

async function checkBatchConflicts(runId, opts = {}, ctx = {}) {
  const baseDir = path.resolve(ctx.workDir || opts.dir || process.cwd());
  const loaded = loadStateByRunId(runId, baseDir);
  if (loaded.error) {
    console.error(`[Batch] ${loaded.error}`);
    return 1;
  }
  const { state } = loaded;
  const passed = Object.values(state.tasks)
    .filter((t) => t.status === "passed")
    .sort((a, b) => (a.wave || 0) - (b.wave || 0));

  const allTaskList = Object.values(state.tasks || {});
  let ancestorsMap = null;
  try {
    ancestorsMap = buildDagPlan(allTaskList).ancestors;
  } catch {}
  const areOrdered = (a, b) =>
    Boolean(
      ancestorsMap &&
        ((ancestorsMap.get(a) && ancestorsMap.get(a).has(b)) ||
          (ancestorsMap.get(b) && ancestorsMap.get(b).has(a)))
    );

  const fileOwners = new Map();
  for (const t of passed) {
    for (const f of t.changedFiles || []) {
      if (!fileOwners.has(f)) fileOwners.set(f, []);
      fileOwners.get(f).push(t.id);
    }
  }
  const overlaps = [];
  for (const [file, owners] of fileOwners.entries()) {
    if (owners.length <= 1) continue;
    let hasConcurrentPair = false;
    for (let i = 0; i < owners.length && !hasConcurrentPair; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        if (!areOrdered(owners[i], owners[j])) {
          hasConcurrentPair = true;
          break;
        }
      }
    }
    if (hasConcurrentPair) overlaps.push({ file, tasks: owners });
  }

  const mergeConflicts = [];
  const withSnap = passed.filter((t) => t.snapshotCommit);
  if (withSnap.length > 0) {
    const tmpDir = path.join(state.worktreeRoot, `${runId}__check_${Date.now()}`);
    fs.mkdirSync(path.dirname(tmpDir), { recursive: true });
    const add = runGit(["worktree", "add", "--detach", tmpDir, state.baseCommit], baseDir);
    if (!add.ok) {
      console.error(`[Batch] 创建临时校验 worktree 失败: ${add.stderr.trim()}`);
      return 1;
    }
    try {
      for (const t of withSnap) {
        const cp = runGit(["cherry-pick", "--no-commit", t.snapshotCommit], tmpDir);
        if (!cp.ok) {
          let files = [];
          const u = runGit(["diff", "--name-only", "--diff-filter=U", "-z"], tmpDir);
          if (u.ok && u.stdout) {
            files = u.stdout
              .split("\0")
              .map((p) => dispatch.normalizeRelPath(p))
              .filter(Boolean);
          }
          mergeConflicts.push({
            taskId: t.id,
            snapshotCommit: t.snapshotCommit,
            files,
            detail: (cp.stderr || cp.stdout || "").trim(),
          });
          const ab = runGit(["cherry-pick", "--abort"], tmpDir);
          if (!ab.ok) runGit(["cherry-pick", "--quit"], tmpDir);
          runGit(["reset", "--hard", state.baseCommit], tmpDir);
          runGit(["clean", "-fd"], tmpDir);
        }
      }
    } finally {
      const rem = runGit(["worktree", "remove", "--force", tmpDir], baseDir);
      if (!rem.ok && fs.existsSync(tmpDir)) rmDirRobust(tmpDir);
      runGit(["worktree", "prune"], baseDir);
    }
  }

  console.log(`=== Batch Conflict Check: ${runId} ===`);
  console.log(`已通过任务: ${passed.length} | 带快照: ${withSnap.length}`);
  if (overlaps.length === 0) {
    console.log("跨任务文件重叠: 无");
  } else {
    console.log("跨任务文件重叠:");
    for (const o of overlaps) console.log(`  - ${o.file}: ${o.tasks.join(", ")}`);
  }
  if (mergeConflicts.length === 0) {
    console.log("模拟合并冲突: 无");
  } else {
    console.log("模拟合并冲突:");
    for (const c of mergeConflicts) {
      console.log(
        `  - ${c.taskId} (${String(c.snapshotCommit).slice(0, 12)}): ${c.files.join(", ") || c.detail.split(/\r?\n/)[0]}`
      );
    }
  }
  if (overlaps.length > 0 || mergeConflicts.length > 0) {
    console.log("\n[Batch] 检测到潜在冲突 (exit=1)");
    return 1;
  }
  console.log("\n[Batch] 未检测到跨任务冲突 (exit=0)");
  return 0;
}

async function cleanupBatch(runId, opts = {}, ctx = {}) {
  const baseDir = path.resolve(ctx.workDir || opts.dir || process.cwd());
  const loaded = loadStateByRunId(runId, baseDir);
  if (loaded.error) {
    console.error(`[Batch] ${loaded.error}`);
    return 1;
  }
  const { state, runDir } = loaded;
  const force = Boolean(opts.force);
  let removedCount = 0;
  let protectedCount = 0;
  let noopCount = 0;
  const tasks = Object.values(state.tasks).sort((a, b) => (a.wave || 0) - (b.wave || 0));
  console.log(`=== Batch Cleanup: ${runId} (force=${force}) ===`);
  for (const st of tasks) {
    const wt = st.worktree || path.join(state.worktreeRoot, runId, st.id);
    const branch = st.branch || `agent-router/${runId}/${st.id}`;
    const wtExists = fs.existsSync(wt);
    let hasBranch = runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], baseDir).ok;
    if (!wtExists && !hasBranch) {
      noopCount++;
      console.log(`[Batch Cleanup][NOOP] ${st.id}: 无残留 worktree/分支`);
      continue;
    }
    if (wtExists && !force) {
      const status = runGit(["status", "--porcelain"], wt);
      if (status.ok && status.stdout.trim().length > 0) {
        protectedCount++;
        console.log(
          `[Batch Cleanup][PROTECTED] ${st.id}: 检测到未提交改动，跳过 worktree ${wt}（使用 --force 强制清理）`
        );
        continue;
      }
    }
    const res = cleanupTaskWorktree(baseDir, wt, branch);
    removedCount++;
    st.worktreeRemoved = true;
    console.log(
      `[Batch Cleanup][REMOVED] ${st.id}: worktree=${wt} (${res.removedWt ? "removed" : "absent"}), branch=${branch} (${res.removedBranch ? "deleted" : "absent"})`
    );
  }
  const batchDir = path.join(state.worktreeRoot, runId);
  try {
    if (fs.existsSync(batchDir) && fs.readdirSync(batchDir).length === 0) fs.rmdirSync(batchDir);
  } catch {}
  if (state.tasks) saveState(runDir, state);
  console.log(
    `\n[Batch] Cleanup 完成: removed=${removedCount} protected=${protectedCount} noop=${noopCount}`
  );
  return 0;
}

module.exports = {
  loadAndValidateManifest,
  buildDagPlan,
  patternsMayOverlap,
  detectConcurrentScopeConflicts,
  renderEnvVars,
  selectSpreadRouting,
  extractFailureReason,
  parseSpeedFromText,
  extractSpeedFromLog,
  extractTaskTelemetry,
  readTaskResultFile,
  preflightBatchClis,
  captureTaskSnapshot,
  prepareTaskWorktree,
  runBatch,
  resumeBatch,
  showBatchStatus,
  checkBatchConflicts,
  cleanupBatch,
};