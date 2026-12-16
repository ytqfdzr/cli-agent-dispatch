#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SKILL_DIR = path.resolve(__dirname, "..");

const DEFAULT_QUOTA_RE =
  /(429|rate[_ -]?limit|quota|insufficient|balance|credit|exceeded|unauthorized|401|403|forbidden|not available in your plan|unsupported model|model not found|subscription|package|service unavailable|502|503|ECONNRESET|ETIMEDOUT)/i;

const TIER_RANK = { free: 0, low: 1, mid: 2, high: 3 };
const EFFORT_DOWNGRADE = { max: "xhigh", xhigh: "high", high: "medium", medium: "low", low: "low" };

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function deepMerge(base, override) {
  if (!isPlainObject(base)) return override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v === null) {
      delete out[k];
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function loadMergedConfig(workDir, customConfigPath) {
  const layers = [
    path.join(SKILL_DIR, "assets", "config.default.json"),
    path.join(os.homedir(), ".agent-router.json"),
    path.join(workDir, ".specs", "router.config.json"),
    customConfigPath && path.resolve(customConfigPath),
  ].filter(Boolean);

  let merged = {};
  const loadedFrom = [];
  for (const file of layers) {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      merged = deepMerge(merged, parsed);
      loadedFrom.push(file);
    }
  }
  if (loadedFrom.length === 0) {
    throw new Error("未找到任何配置文件，请确认 assets/config.default.json 存在。");
  }
  return { cfg: merged, loadedFrom };
}

function parseArgs(argv) {
  const args = { attachments: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--lane") args.lane = argv[++i];
    else if (k === "--spec") args.spec = argv[++i];
    else if (k === "--dir") args.dir = argv[++i];
    else if (k === "--cli") args.cliFilter = argv[++i];
    else if (k === "--profile") args.profile = argv[++i];
    else if (k === "--effort") args.effortOverride = argv[++i];
    else if (k === "--context") args.contextOverride = argv[++i];
    else if (k === "--turns") args.turnsOverride = Number(argv[++i]);
    else if (k === "--attach") args.attachments.push(argv[++i]);
    else if (k === "--config") args.configPath = argv[++i];
    else if (k === "--no-cooldown") args.noCooldown = true;
    else if (k === "--skip-hooks") args.skipHooks = true;
    else if (k === "--dry-run") args.dryRun = true;
    else if (k === "--list-lanes") args.listLanes = true;
    else if (k === "--doctor") args.doctor = true;
  }
  return args;
}

function selectCandidates(laneCfg, cfg, opts, cooldowns) {
  const profileName = opts.profile || cfg.defaultProfile || "quality";
  const profile = (cfg.profiles && cfg.profiles[profileName]) || {};
  const disabledClis = new Set(cfg.disabledClis || []);
  const disabledModels = new Set(cfg.disabledModels || []);
  const adapters = cfg.adapters || {};

  let list = [...(laneCfg.candidates || [])].filter((c) => {
    const adapter = adapters[c.cli];
    if (!adapter) return false;
    if (disabledClis.has(c.cli)) return false;
    if (disabledModels.has(`${c.cli}:${c.model}`) || disabledModels.has(c.model)) return false;
    if (opts.cliFilter && c.cli !== opts.cliFilter) return false;
    if (opts.attachments && opts.attachments.length > 0 && !adapter.attachFlag) return false;
    return true;
  });

  if (Array.isArray(profile.allowedTiers) && profile.allowedTiers.length > 0) {
    const allowed = new Set(profile.allowedTiers);
    const filtered = list.filter((c) => allowed.has(c.tier || "mid"));
    if (filtered.length > 0) list = filtered;
  }

  const poolPriority = Array.isArray(profile.poolPriority) ? profile.poolPriority : [];
  const indexed = list.map((item, idx) => ({ item, idx }));
  indexed.sort((a, b) => {
    if (poolPriority.length > 0) {
      const pa = poolPriority.indexOf(a.item.cli);
      const pb = poolPriority.indexOf(b.item.cli);
      const ra = pa === -1 ? 999 : pa;
      const rb = pb === -1 ? 999 : pb;
      if (ra !== rb) return ra - rb;
    }
    if (profile.allowedTiers && profile.allowedTiers.length > 0) {
      const ta = TIER_RANK[a.item.tier] ?? 2;
      const tb = TIER_RANK[b.item.tier] ?? 2;
      if (ta !== tb) return ta - tb;
    }
    return a.idx - b.idx;
  });

  const ordered = indexed.map((x) => x.item);
  const active = ordered.filter((c) => !(cooldowns && cooldowns[`${c.cli}:${c.model}`]));
  return { queue: active.length > 0 ? active : ordered, profileName, profile };
}

function resolveTuning(candidate, profile, opts) {
  const isFree = candidate.tier === "free";
  let effort = opts.effortOverride || candidate.reasoningEffort || "high";
  let context = opts.contextOverride || candidate.contextWindow || "200k";

  if (profile.downgradeEffort && !isFree && !opts.effortOverride && EFFORT_DOWNGRADE[effort]) {
    effort = EFFORT_DOWNGRADE[effort];
  }
  if (profile.capContext && !isFree && !opts.contextOverride) {
    context = profile.capContext;
  }
  return { effort, context };
}

function buildPrompt(specPath, maxTurns, candidate) {
  const modelTag = candidate ? `${candidate.cli}:${candidate.model}` : "<cli>:<model>";
  return [
    `严格按照任务书 ${specPath} 执行开发与验收。`,
    `铁律: 1. 严禁修改只读参考文件与越界文件; 2. 严禁执行 git commit 或 git push;`,
    `3. 累计编译或测试失败达 3 次立即停手输出堆栈; 4. 距离 maxTurns (${maxTurns}) 仅剩 5 轮未通过时，立刻停止修复并将进度写入对应 handoff.md（含使用模型型号 ${modelTag}）;`,
    `5. 完成后必须运行 SPEC 中的验收命令，在最终报告中明确注明使用的模型型号 (${modelTag})，并原样贴出完整终端输出与退出码，回复保持精简。`,
  ].join("\n");
}

function buildAdapterCommand(candidate, adapter, vars, opts, profile) {
  const { effort, context } = resolveTuning(candidate, profile, opts);
  const interpolate = (str) =>
    String(str)
      .replaceAll("{prompt}", vars.prompt)
      .replaceAll("{model}", candidate.model)
      .replaceAll("{workDir}", vars.workDir)
      .replaceAll("{maxTurns}", String(vars.maxTurns));

  const args = (adapter.baseArgs || []).map(interpolate);
  if (effort && adapter.effortFlag) args.push(adapter.effortFlag, effort);
  if (context && adapter.contextFlag) args.push(adapter.contextFlag, context);
  if (adapter.attachFlag && opts.attachments && opts.attachments.length > 0) {
    for (const f of opts.attachments) {
      args.push(adapter.attachFlag, path.resolve(f));
    }
  }
  if (adapter.positionalPrompt) {
    args.push(vars.prompt);
  }
  return { cmd: adapter.bin || candidate.cli, args, effort, context };
}

function loadCooldowns(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const now = Date.now();
    return Object.fromEntries(Object.entries(data).filter(([, exp]) => exp > now));
  } catch {
    return {};
  }
}

function saveCooldown(filePath, key, ms) {
  try {
    const data = loadCooldowns(filePath);
    data[key] = Date.now() + ms;
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  } catch {}
}

function appendMetric(filePath, rec) {
  try {
    fs.appendFileSync(filePath, JSON.stringify(rec) + "\n", "utf8");
  } catch {}
}

function getGitDirtySnapshot(cwd) {
  const res = spawnSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

function runHooks(commands, cwd, stage) {
  const list = Array.isArray(commands) ? commands : commands ? [commands] : [];
  for (const cmdStr of list) {
    console.error(`[Hook:${stage}] 运行 -> ${cmdStr}`);
    const res = spawnSync(cmdStr, { cwd, stdio: "inherit", shell: true });
    if (res.status !== 0) {
      console.error(`[Hook:${stage}] 校验失败 (exit=${res.status ?? 1})`);
      return false;
    }
  }
  return true;
}

function checkBinExists(bin) {
  const checker = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(checker, [bin], { encoding: "utf8", shell: process.platform === "win32" });
  return res.status === 0 ? res.stdout.trim().split(/\r?\n/)[0] : null;
}

function printLanes(cfg, loadedFrom) {
  console.log(`Loaded Config Layers:\n  - ${loadedFrom.join("\n  - ")}\n`);
  console.log("Available Profiles:");
  for (const [name, p] of Object.entries(cfg.profiles || {})) {
    console.log(`  - ${name}: ${p.description || ""}`);
  }
  console.log("\nAvailable Lanes:");
  for (const [name, lane] of Object.entries(cfg.lanes || {})) {
    const models = (lane.candidates || [])
      .map((c) => `${c.cli}:${c.model}[${c.tier || "mid"}]`)
      .join(" -> ");
    console.log(`  - ${name} (maxTurns=${lane.maxTurns || 25}): ${lane.description || ""}`);
    console.log(`    chain: ${models}`);
  }
}

function runDoctor(cfg, loadedFrom) {
  console.log("=== Agent Router Doctor ===");
  console.log("Config Layers:");
  loadedFrom.forEach((f) => console.log(`  [OK] ${f}`));
  console.log("\nCLI Adapters:");
  const disabled = new Set(cfg.disabledClis || []);
  for (const [name, adapter] of Object.entries(cfg.adapters || {})) {
    if (disabled.has(name)) {
      console.log(`  [DISABLED] ${name}`);
      continue;
    }
    const found = checkBinExists(adapter.bin || name);
    const attach = adapter.attachFlag ? `attach=${adapter.attachFlag}` : "no-attach";
    console.log(
      found
        ? `  [OK]      ${name} (${found}, ${attach})`
        : `  [MISSING] ${name} (未在 PATH 中找到 "${adapter.bin || name}"，可在 ~/.agent-router.json 加入 disabledClis)`
    );
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const workDir = path.resolve(opts.dir || process.cwd());
  const { cfg, loadedFrom } = loadMergedConfig(workDir, opts.configPath);

  if (opts.doctor) {
    runDoctor(cfg, loadedFrom);
    process.exit(0);
  }
  if (opts.listLanes) {
    printLanes(cfg, loadedFrom);
    process.exit(0);
  }

  const lanes = cfg.lanes || {};
  if (!opts.lane || !lanes[opts.lane] || !opts.spec) {
    console.error(
      "用法: node scripts/dispatch.js --lane <泳道> --spec <SPEC路径> [--dir <目录>] [--profile <策略>] [--effort low|medium|high|xhigh] [--context 200k|400k|1m] [--cli <适配器>] [--attach <文件>] [--dry-run] [--list-lanes] [--doctor]\n" +
        `可用泳道: ${Object.keys(lanes).join(", ")}`
    );
    process.exit(1);
  }

  const specPath = path.resolve(opts.spec);
  if (!fs.existsSync(specPath)) {
    console.error(`错误: 找不到 SPEC 文件 -> ${specPath}`);
    process.exit(1);
  }

  const laneCfg = lanes[opts.lane];
  const maxTurns = opts.turnsOverride || laneCfg.maxTurns || 25;
  const cooldownMs = (cfg.cooldownMinutes || 15) * 60 * 1000;
  const cooldownFile = path.join(os.tmpdir(), "multi-cli-agent-router-cooldown.json");
  const metricsFile = path.join(os.homedir(), ".agent-router-metrics.jsonl");
  const cooldowns = opts.noCooldown ? {} : loadCooldowns(cooldownFile);

  const { queue, profileName, profile } = selectCandidates(laneCfg, cfg, opts, cooldowns);
  if (queue.length === 0) {
    console.error("错误: 当前筛选条件下无可用候选模型（检查 disabledClis 或 --attach 支持情况）。");
    process.exit(1);
  }

  console.error(`[Dispatch] Profile=${profileName} | Lane=${opts.lane} | Layers=${loadedFrom.length}`);

  if (opts.dryRun) {
    console.log(`[Dry-Run] 泳道=${opts.lane} | 策略=${profileName} | 回退链 (${queue.length} 级):`);
    queue.forEach((c, idx) => {
      const adapter = cfg.adapters[c.cli];
      const prompt = buildPrompt(specPath, maxTurns, c);
      const { cmd, args, effort, context } = buildAdapterCommand(
        c,
        adapter,
        { prompt, workDir, maxTurns },
        opts,
        profile
      );
      console.log(
        `  #${idx + 1} [${c.cli}:${c.model} | tier=${c.tier || "mid"} | effort=${effort} | ctx=${context}]: ${cmd} ${args.map((a) => JSON.stringify(a)).join(" ")}`
      );
    });
    process.exit(0);
  }

  if (!opts.skipHooks && cfg.hooks && cfg.hooks.preDispatch) {
    if (!runHooks(cfg.hooks.preDispatch, workDir, "preDispatch")) {
      process.exit(23);
    }
  }

  const primaryModel = `${queue[0].cli}:${queue[0].model}`;

  for (let i = 0; i < queue.length; i++) {
    const candidate = queue[i];
    const adapter = cfg.adapters[candidate.cli];
    const key = `${candidate.cli}:${candidate.model}`;
    const prompt = buildPrompt(specPath, maxTurns, candidate);
    const { cmd, args, effort, context } = buildAdapterCommand(
      candidate,
      adapter,
      { prompt, workDir, maxTurns },
      opts,
      profile
    );
    const startMs = Date.now();

    console.error(
      `\n[Dispatch #${i + 1}/${queue.length}] CLI=${candidate.cli} | Model=${candidate.model} | Tier=${candidate.tier || "mid"} | Effort=${effort} | Context=${context} | CWD=${workDir}`
    );

    const beforeDirty = getGitDirtySnapshot(workDir);
    const res = spawnSync(cmd, args, {
      cwd: workDir,
      encoding: "utf8",
      shell: process.platform === "win32",
    });
    const durationSec = Math.round((Date.now() - startMs) / 1000);

    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);

    if (res.status === 0) {
      let verifyOk = true;
      if (!opts.skipHooks && cfg.hooks && cfg.hooks.postVerify) {
        verifyOk = runHooks(cfg.hooks.postVerify, workDir, "postVerify");
      }
      appendMetric(metricsFile, {
        ts: new Date().toISOString(),
        lane: opts.lane,
        profile: profileName,
        primary: primaryModel,
        executedBy: key,
        effort,
        context,
        fallbackCount: i,
        durationSec,
        status: verifyOk ? 0 : 24,
        verifyFailed: !verifyOk,
      });
      if (!verifyOk) {
        console.error(`\n[Dispatch Summary] VERIFY_FAILED (exit=24) | ExecutedBy=${key} | Model=${candidate.model}`);
        process.exit(24);
      }
      console.error(
        `\n[Dispatch Summary] SUCCESS | ExecutedBy=${key} | Model=${candidate.model} | Effort=${effort} | Context=${context} | Duration=${durationSec}s`
      );
      process.exit(0);
    }

    const combined = `${res.error?.message || ""}\n${res.stdout || ""}\n${res.stderr || ""}`;
    const customRe = adapter.quotaErrorRegex ? new RegExp(adapter.quotaErrorRegex, "i") : null;
    const afterDirty = getGitDirtySnapshot(workDir);
    const noFilesModified = beforeDirty !== null && beforeDirty === afterDirty;
    const isQuotaOrEnvFail =
      Boolean(res.error) ||
      DEFAULT_QUOTA_RE.test(combined) ||
      (customRe && customRe.test(combined)) ||
      noFilesModified;

    if (isQuotaOrEnvFail && i < queue.length - 1) {
      console.error(`[Dispatch Fallback] ${key} 触发额度/套餐/启动故障，记录冷却并切换下一候选...`);
      saveCooldown(cooldownFile, key, cooldownMs);
      continue;
    }

    appendMetric(metricsFile, {
      ts: new Date().toISOString(),
      lane: opts.lane,
      profile: profileName,
      primary: primaryModel,
      executedBy: key,
      effort,
      context,
      fallbackCount: i,
      durationSec,
      status: res.status ?? 1,
      dirtyChanged: !noFilesModified,
    });
    console.error(
      `\n[Dispatch Summary] FAILED (exit=${res.status ?? 1}) | ExecutedBy=${key} | Model=${candidate.model} | DirtyChanged=${!noFilesModified}`
    );
    process.exit(res.status ?? 1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  deepMerge,
  loadMergedConfig,
  selectCandidates,
  resolveTuning,
  buildPrompt,
  buildAdapterCommand,
  parseArgs,
  runHooks,
};
