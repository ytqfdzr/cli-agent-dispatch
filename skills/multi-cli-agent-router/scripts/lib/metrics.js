"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const trustManager = require("../trust-manager.js");

const DEFAULT_METRICS_FILE = path.join(os.homedir(), ".agent-router-metrics.jsonl");
const DURATION_UNIT_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

function appendMetric(filePath, rec) {
  if (!filePath) return false;
  const target = path.resolve(filePath);
  const record = { schemaVersion: 1, ...(rec && typeof rec === "object" ? rec : {}) };
  if (record.schemaVersion === undefined || record.schemaVersion === null) {
    record.schemaVersion = 1;
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch {}
  try {
    trustManager.withFileLock(target, () => {
      fs.appendFileSync(target, `${JSON.stringify(record)}\n`, "utf8");
    });
    return true;
  } catch {
    return false;
  }
}

function parseSinceDuration(str) {
  if (typeof str !== "string") return null;
  const text = str.trim().toLowerCase();
  if (!text) return null;
  if (!/^(?:\d+(?:\.\d+)?[smhdw])+$/.test(text)) return null;
  let total = 0;
  const re = /(\d+(?:\.\d+)?)([smhdw])/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    total += Number(match[1]) * DURATION_UNIT_MS[match[2]];
  }
  return Number.isFinite(total) ? total : null;
}

function resolveRecordTimestamp(rec) {
  if (!rec || typeof rec !== "object") return null;
  const raw = rec.ts !== undefined ? rec.ts : rec.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readMetrics(filePath, opts = {}) {
  const options = opts && typeof opts === "object" ? opts : {};
  const target = filePath ? path.resolve(filePath) : DEFAULT_METRICS_FILE;
  let sinceMs = null;
  if (options.since !== undefined && options.since !== null && options.since !== "") {
    if (typeof options.since === "number" && Number.isFinite(options.since)) {
      sinceMs = options.since;
    } else {
      sinceMs = parseSinceDuration(options.since);
      if (sinceMs === null) {
        throw new Error(`无效的 --since 时长: ${options.since}`);
      }
    }
  }
  let text = "";
  try {
    if (!fs.existsSync(target)) return [];
    text = fs.readFileSync(target, "utf8");
  } catch {
    return [];
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cutoff = sinceMs === null ? null : now - sinceMs;
  const records = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    if (cutoff !== null) {
      const ts = resolveRecordTimestamp(parsed);
      if (ts === null || ts < cutoff) continue;
    }
    records.push(parsed);
  }
  return records;
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function roundTo(value, digits) {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
}

function createBucket() {
  return {
    total: 0,
    success: 0,
    failed: 0,
    successRate: 0,
    fallbackTotal: 0,
    avgDurationSec: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalEstOutputTokens: 0,
    avgSpeedTokPerSec: 0,
    avgStreamSpeedTokPerSec: 0,
    avgTtftSec: 0,
    speedEstimatedOnly: false,
    _durationSum: 0,
    _speedSum: 0,
    _speedCount: 0,
    _measuredSpeedCount: 0,
    _streamSpeedSum: 0,
    _streamSpeedCount: 0,
    _ttftSum: 0,
    _ttftCount: 0,
  };
}

function addToBucket(bucket, rec) {
  bucket.total += 1;
  if (rec.status === 0) bucket.success += 1;
  else bucket.failed += 1;
  const fallback = Math.floor(toNumber(rec.fallbackCount));
  if (fallback > 0) bucket.fallbackTotal += fallback;
  const duration = toNumber(rec.durationSec);
  if (duration > 0) bucket._durationSum += duration;
  const inTok = Math.max(0, toNumber(rec.inputTokens));
  const outTok = Math.max(0, toNumber(rec.outputTokens));
  const estOutTok = Math.max(0, toNumber(rec.estOutputTokens));
  bucket.totalInputTokens += inTok;
  bucket.totalOutputTokens += outTok;
  if (outTok === 0 && estOutTok > 0) {
    bucket.totalEstOutputTokens += estOutTok;
  }
  const rawSpeed =
    rec.tokensPerSec !== undefined ? rec.tokensPerSec : rec.speedTokPerSec;
  const speed = toNumber(rawSpeed);
  if (speed > 0) {
    bucket._speedSum += speed;
    bucket._speedCount += 1;
    const isMeasured =
      rec.speedMode === "measured" ||
      (rec.speedMode === undefined &&
        outTok > 0 &&
        !(typeof rec.speedLabel === "string" && rec.speedLabel.startsWith("~")));
    if (isMeasured) bucket._measuredSpeedCount += 1;
  }
  const streamSpeed = toNumber(rec.streamTokensPerSec);
  if (streamSpeed > 0) {
    bucket._streamSpeedSum += streamSpeed;
    bucket._streamSpeedCount += 1;
  }
  const ttft = toNumber(rec.ttftSec);
  if (ttft > 0) {
    bucket._ttftSum += ttft;
    bucket._ttftCount += 1;
  }
}

function finalizeBucket(bucket) {
  const out = {
    total: bucket.total,
    success: bucket.success,
    failed: bucket.failed,
    successRate: bucket.total > 0 ? roundTo(bucket.success / bucket.total, 4) : 0,
    fallbackTotal: bucket.fallbackTotal,
    avgDurationSec: bucket.total > 0 ? roundTo(bucket._durationSum / bucket.total, 2) : 0,
    totalInputTokens: bucket.totalInputTokens,
    totalOutputTokens: bucket.totalOutputTokens,
    totalEstOutputTokens: bucket.totalEstOutputTokens,
    avgSpeedTokPerSec:
      bucket._speedCount > 0 ? roundTo(bucket._speedSum / bucket._speedCount, 2) : 0,
    avgStreamSpeedTokPerSec:
      bucket._streamSpeedCount > 0
        ? roundTo(bucket._streamSpeedSum / bucket._streamSpeedCount, 2)
        : 0,
    avgTtftSec:
      bucket._ttftCount > 0 ? roundTo(bucket._ttftSum / bucket._ttftCount, 2) : 0,
    speedEstimatedOnly: bucket._speedCount > 0 && bucket._measuredSpeedCount === 0,
  };
  return out;
}

function deriveDimensions(rec) {
  let cli = typeof rec.cli === "string" && rec.cli ? rec.cli : "";
  let model =
    typeof rec.model === "string" && rec.model
      ? rec.model
      : typeof rec.logicalModel === "string" && rec.logicalModel
        ? rec.logicalModel
        : "";
  const source =
    typeof rec.executedBy === "string" && rec.executedBy
      ? rec.executedBy
      : typeof rec.primary === "string" && rec.primary
        ? rec.primary
        : "";
  if (source) {
    const idx = source.indexOf(":");
    if (idx > 0) {
      if (!cli) cli = source.slice(0, idx);
      if (!model) model = source.slice(idx + 1);
    } else if (!cli) {
      cli = source;
    }
  }
  const lane = typeof rec.lane === "string" && rec.lane ? rec.lane : "unknown";
  return { cli: cli || "unknown", model: model || "unknown", lane };
}

function aggregateMetrics(records) {
  const list = Array.isArray(records)
    ? records.filter((r) => r && typeof r === "object" && !Array.isArray(r))
    : [];
  const root = createBucket();
  const byCliMap = new Map();
  const byModelMap = new Map();
  const byLaneMap = new Map();
  const addToMap = (map, key, rec) => {
    const k = key === undefined || key === null || key === "" ? "unknown" : String(key);
    if (!map.has(k)) map.set(k, createBucket());
    addToBucket(map.get(k), rec);
  };
  for (const rec of list) {
    addToBucket(root, rec);
    const dims = deriveDimensions(rec);
    addToMap(byCliMap, dims.cli, rec);
    addToMap(byModelMap, dims.model, rec);
    addToMap(byLaneMap, dims.lane, rec);
  }
  const finalizeMap = (map) => {
    const out = {};
    for (const [key, bucket] of map.entries()) {
      out[key] = finalizeBucket(bucket);
    }
    return out;
  };
  const summary = finalizeBucket(root);
  summary.byCli = finalizeMap(byCliMap);
  summary.byModel = finalizeMap(byModelMap);
  summary.byLane = finalizeMap(byLaneMap);
  return summary;
}

function formatMetricsReport(summary) {
  const s = summary && typeof summary === "object" ? summary : {};
  const pct = (v) => `${(toNumber(v) * 100).toFixed(1)}%`;
  const fmtTokens = (b) => {
    const inTok = b.totalInputTokens || 0;
    const outTok = b.totalOutputTokens || 0;
    const estOut = b.totalEstOutputTokens || 0;
    if (outTok > 0 && estOut > 0) return `${inTok}/${outTok}(+~${estOut})`;
    if (outTok === 0 && estOut > 0) return `${inTok}/~${estOut}`;
    return `${inTok}/${outTok}`;
  };
  const fmtSpeed = (b) => {
    const v = toNumber(b.avgSpeedTokPerSec);
    if (v <= 0) return "0.0 token/s";
    return `${b.speedEstimatedOnly ? "~" : ""}${v.toFixed(1)} token/s`;
  };
  const lines = [];
  lines.push("=== Agent Router Metrics ===");
  lines.push(
    `Total: ${s.total || 0} | Success: ${s.success || 0} | Failed: ${s.failed || 0} | SuccessRate: ${pct(s.successRate)}`
  );
  lines.push(
    `FallbackTotal: ${s.fallbackTotal || 0} | AvgDurationSec: ${toNumber(s.avgDurationSec).toFixed(2)}s`
  );
  const estPart = s.totalEstOutputTokens > 0 ? ` (+~${s.totalEstOutputTokens} est)` : "";
  const streamPart =
    s.avgStreamSpeedTokPerSec > 0
      ? ` | AvgStreamSpeed: ~${toNumber(s.avgStreamSpeedTokPerSec).toFixed(1)} token/s`
      : "";
  lines.push(
    `TotalInputTokens: ${s.totalInputTokens || 0} | TotalOutputTokens: ${s.totalOutputTokens || 0}${estPart} | AvgSpeedTokPerSec: ${fmtSpeed(s)}${streamPart}`
  );
  const addSection = (title, map) => {
    lines.push("");
    lines.push(`${title}:`);
    const entries = Object.entries(map && typeof map === "object" ? map : {});
    if (entries.length === 0) {
      lines.push("  (none)");
      return;
    }
    for (const [key, b] of entries) {
      const bStream =
        b.avgStreamSpeedTokPerSec > 0
          ? ` stream=~${toNumber(b.avgStreamSpeedTokPerSec).toFixed(1)} token/s`
          : "";
      lines.push(
        `  - ${key}: total=${b.total || 0} success=${b.success || 0} failed=${b.failed || 0} rate=${pct(b.successRate)} avgDur=${toNumber(b.avgDurationSec).toFixed(2)}s tokens=${fmtTokens(b)} speed=${fmtSpeed(b)}${bStream}`
      );
    }
  };
  addSection("By CLI", s.byCli);
  addSection("By Model", s.byModel);
  addSection("By Lane", s.byLane);
  return lines.join("\n");
}

module.exports = {
  DEFAULT_METRICS_FILE,
  appendMetric,
  parseSinceDuration,
  readMetrics,
  aggregateMetrics,
  formatMetricsReport,
};
