"use strict";

const fs = require("node:fs");

const {
  expandLaneCandidates,
  selectCandidates,
  resolveTuning,
  getCooldownExpiry,
  resolveAdapterModel,
  resolveOffloadPolicy,
} = require("../../skills/multi-cli-agent-router/scripts/dispatch.js");

const { getItemSource, getOrderedAdapterNames } = require("./config-store.js");

const {
  stripAnsi,
  displayWidth,
  truncateWidth,
  padRightWidth,
  alignWidth,
} = require("./text-width.js");

const { createPainter, THEME_OPTIONS } = require("./theme.js");

const {
  box,
  tabBar,
  table,
  tableNaturalWidth,
  keyHints,
  overlay,
  progress,
  spinnerFrame,
  hr,
} = require("./widgets.js");

const {
  LANG_OPTIONS,
  normalizeLang,
  createTranslator,
} = require("./i18n.js");

const COOLDOWN_WINDOW_MS = 15 * 60 * 1000;

function getTabs(t) {
  return [
    {
      id: "platforms",
      label: t("tab.platforms.label"),
      short: t("tab.platforms.short"),
    },
    {
      id: "models",
      label: t("tab.models.label"),
      short: t("tab.models.short"),
    },
    {
      id: "profiles",
      label: t("tab.profiles.label"),
      short: t("tab.profiles.short"),
    },
    {
      id: "trust",
      label: t("tab.trust.label"),
      short: t("tab.trust.short"),
    },
  ];
}

function getHelpEntries(p, t) {
  const lr = p && p.glyphsName === "unicode" ? "←/→" : "<-/->";
  return [
    {
      group: t("help.group.global"),
      items: [
        ["1/2/3/4", t("help.switchTab")],
        ["L", t("hint.lang")],
        ["T", t("hint.theme")],
        ["q", t("help.quit")],
        ["Ctrl+C", t("help.quit")],
      ],
    },
    {
      group: t("help.group.tab1"),
      items: [
        ["a", t("help.tab1.add")],
        ["e", t("help.edit")],
        ["t", t("help.probe")],
        ["Space", t("help.toggle")],
        ["d", t("help.delete")],
        ["m", t("help.mapping")],
        ["j/k", t("help.reorder")],
        ["p", t("help.pin")],
        ["R", t("help.restorePriority")],
      ],
    },
    {
      group: t("help.group.tab2"),
      items: [
        ["M", t("help.lanesCatalog")],
        [lr, t("help.focus")],
        ["a", t("help.add")],
        ["e", t("help.edit")],
        ["j/k", t("help.reorder")],
        ["p", t("help.pin")],
        ["Space", t("help.toggle")],
        ["d", t("help.remove")],
        ["R", t("help.restore")],
      ],
    },
    {
      group: t("help.group.tab3"),
      items: [
        ["Enter", t("help.setDefault")],
        ["a", t("help.new")],
        ["e", t("help.edit")],
        ["R", t("help.restore")],
        ["c", t("help.clearCooldown")],
        ["C", t("help.clearAll")],
        ["i", t("help.importPreset")],
        ["x", t("help.exportPreset")],
        ["o", t("help.offloadPolicy")],
      ],
    },
    {
      group: t("help.group.tab4"),
      items: [
        ["Space", t("help.check")],
        ["a", t("help.toggleAll")],
        ["e", t("help.changePath")],
        ["u", t("help.parentDir")],
        ["Enter", t("help.applyTrust")],
        ["x", t("help.untrust")],
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// data helpers (logic unchanged)
// ---------------------------------------------------------------------------

function getHelpRowCount() {
  const entries = getHelpEntries(null, () => "");
  let count = 0;
  for (const grp of entries) {
    count += 1;
    if (grp && Array.isArray(grp.items)) count += grp.items.length;
  }
  return count;
}

function sourceTag(state, section, key) {
  try {
    const src = getItemSource(state || {}, section, key);
    if (src === "project") return "[project]";
    if (src === "user") return "[user]";
    if (src === "preset") return "[preset]";
    if (src === "framework") return "[fw]";
  } catch {}
  return "[?]";
}

function paintSource(p, tag) {
  if (tag === "[project]") return p.paint("badgeProject", tag);
  if (tag === "[user]") return p.paint("badgeUser", tag);
  if (tag === "[preset]") return p.paint("badgePreset", tag);
  if (tag === "[fw]") return p.paint("badgeFw", tag);
  return p.paint("muted", tag);
}

const TIER_TOKENS = {
  free: "tierFree",
  low: "tierLow",
  mid: "tierMid",
  high: "tierHigh",
};

// Semantic tier colouring (free/low/mid/high); unknown values stay muted/plain.
function paintTier(p, tier) {
  const value = tier == null ? "" : String(tier);
  const token = TIER_TOKENS[value];
  if (!token) return value === "" ? value : p.paint("muted", value);
  if (p && typeof p.hasToken === "function" && !p.hasToken(token)) return value;
  return p.paint(token, value);
}

// Paint selected substrings inside a plain line while keeping the plain text intact.
function paintSegments(p, text, pairs) {
  let segs = [{ text: String(text == null ? "" : text), token: "muted" }];
  for (const pair of pairs) {
    const value = pair && pair.value ? String(pair.value) : "";
    if (!value) continue;
    const token = pair.token || "muted";
    const next = [];
    for (const seg of segs) {
      if (seg.token !== "muted") {
        next.push(seg);
        continue;
      }
      const idx = seg.text.indexOf(value);
      if (idx < 0) {
        next.push(seg);
        continue;
      }
      if (idx > 0) next.push({ text: seg.text.slice(0, idx), token: "muted" });
      next.push({ text: value, token });
      const rest = seg.text.slice(idx + value.length);
      if (rest) next.push({ text: rest, token: "muted" });
    }
    segs = next;
  }
  return segs.map((s) => (s.text ? p.paint(s.token, s.text) : "")).join("");
}

function explicitDescription(state, section, name) {
  const sources = [state && state.projectRaw, state && state.globalRaw];
  for (const raw of sources) {
    if (!raw || typeof raw !== "object") continue;
    const sectionObj = raw[section];
    if (!sectionObj || typeof sectionObj !== "object") continue;
    const entry = sectionObj[name];
    if (
      entry &&
      typeof entry === "object" &&
      typeof entry.description === "string" &&
      entry.description.trim() !== ""
    ) {
      return entry.description.trim();
    }
  }
  return null;
}

function shortLaneDesc(state, name, lane, t) {
  const custom = explicitDescription(state, "lanes", name);
  if (custom) return custom;
  const key = `lane.short.${name}`;
  const translated = t(key);
  if (translated !== key) return translated;
  const desc =
    lane && typeof lane.description === "string" ? lane.description.trim() : "";
  return desc || "-";
}

function shortProfileDesc(state, name, profile, t) {
  const custom = explicitDescription(state, "profiles", name);
  if (custom) return custom;
  const key = `profile.short.${name}`;
  const translated = t(key);
  if (translated !== key) return translated;
  const desc =
    profile && typeof profile.description === "string" ? profile.description.trim() : "";
  return desc || "-";
}

function getCliOrderForLane(laneCfg, cfg) {
  const adapters = (cfg && cfg.adapters) || {};
  const declared = Object.keys(adapters);
  const priority =
    laneCfg && Array.isArray(laneCfg.cliPriority) && laneCfg.cliPriority.length > 0
      ? laneCfg.cliPriority
      : Array.isArray(cfg && cfg.defaultCliPriority) &&
          cfg.defaultCliPriority.length > 0
        ? cfg.defaultCliPriority
        : declared;
  const order = [];
  for (const cli of priority) {
    if (Object.prototype.hasOwnProperty.call(adapters, cli) && !order.includes(cli)) {
      order.push(cli);
    }
  }
  for (const cli of declared) {
    if (!order.includes(cli)) order.push(cli);
  }
  return order;
}

function candidateLabel(item) {
  const logical = item.logicalModel || item.model || "";
  const resolved = item.resolvedModel || item.model || logical;
  if (logical && resolved && logical !== resolved) {
    return `${item.cli}:${logical}->${resolved}`;
  }
  return `${item.cli}:${resolved || logical}`;
}

function buildLanePreview(laneName, cfg, cooldowns) {
  const safeCfg = cfg || {};
  const cooldownsObj = cooldowns || {};
  const lanes = safeCfg.lanes || {};
  const laneCfg = lanes[laneName] || { candidates: [] };
  const profileName = safeCfg.defaultProfile || "quality";
  const profile =
    (safeCfg.profiles && safeCfg.profiles[profileName]) || {
      downgradeEffort: false,
      capContext: "",
      allowedTiers: [],
      poolPriority: [],
    };

  const expanded = expandLaneCandidates(laneCfg, safeCfg);
  const selected = selectCandidates(
    laneCfg,
    safeCfg,
    { profile: profileName },
    cooldownsObj
  );
  const queue = Array.isArray(selected.queue) ? selected.queue : [];
  const activeKeys = new Set(queue.map((c) => `${c.cli}:${c.logicalModel}:${c.model}`));

  const activeChain = queue.map((item) => {
    const tuning = resolveTuning(item, profile, {});
    return {
      cli: item.cli,
      logicalModel: item.logicalModel,
      resolvedModel: item.resolvedModel || item.model,
      model: item.model,
      label: candidateLabel(item),
      tier: item.tier || "",
      reasoningEffort: item.reasoningEffort || "",
      effort: tuning.effort,
      context: tuning.context,
      inCooldown: getCooldownExpiry(item, cooldownsObj) > 0,
    };
  });

  const disabledClis = new Set(Array.isArray(safeCfg.disabledClis) ? safeCfg.disabledClis : []);
  const disabledModels = new Set(
    Array.isArray(safeCfg.disabledModels) ? safeCfg.disabledModels : []
  );
  const allowedTiers =
    Array.isArray(profile.allowedTiers) && profile.allowedTiers.length > 0
      ? new Set(profile.allowedTiers)
      : null;

  const filteredItems = [];
  for (const item of expanded) {
    const key = `${item.cli}:${item.logicalModel}:${item.model}`;
    if (activeKeys.has(key)) continue;
    const label = candidateLabel(item);
    let reason = null;
    if (disabledClis.has(item.cli)) {
      reason = `DISABLED: cli (${item.cli})`;
    } else {
      const modelKeys = [item.logicalModel, item.model];
      if (item.logicalModel) modelKeys.push(`${item.cli}:${item.logicalModel}`);
      if (item.model) modelKeys.push(`${item.cli}:${item.model}`);
      const hit = modelKeys.find((k) => k && disabledModels.has(k));
      if (hit) {
        reason = `DISABLED: model (${hit})`;
      } else if (allowedTiers && !allowedTiers.has(item.tier || "mid")) {
        reason = `TIER (${item.tier || "mid"} not allowed)`;
      } else {
        const expiry = getCooldownExpiry(item, cooldownsObj);
        if (expiry > 0) {
          const mins = Math.max(1, Math.ceil((expiry - Date.now()) / 60000));
          reason = `COOLDOWN: ${mins}m`;
        }
      }
    }
    if (!reason) reason = "FILTERED";
    filteredItems.push({
      cli: item.cli,
      logicalModel: item.logicalModel,
      resolvedModel: item.resolvedModel || item.model,
      model: item.model,
      label,
      tier: item.tier || "",
      reason,
    });
  }

  return { activeChain, filteredItems };
}

// ---------------------------------------------------------------------------
// small formatting helpers
// ---------------------------------------------------------------------------

function clampIndex(idx, length) {
  if (!Number.isFinite(idx) || length <= 0) return 0;
  if (idx < 0) return 0;
  if (idx >= length) return length - 1;
  return Math.floor(idx);
}

function boolText(v, t) {
  return v ? t("common.yes") : t("common.no");
}

function formatValue(v) {
  if (v === undefined || v === null) return "";
  if (Array.isArray(v)) return v.join(",");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function formatRemaining(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function fitLine(line, cols) {
  return padRightWidth(String(line == null ? "" : line), cols);
}

function padLines(lines, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(i < lines.length && lines[i] != null ? lines[i] : "");
  }
  return out;
}

function align(p, str, width, how = "left") {
  return alignWidth(String(str == null ? "" : str), width, how, p.g.ellipsis);
}

function posOf(total, sel) {
  return total > 0 ? `${sel + 1}/${total}` : `0/${total}`;
}

function joinLeftRight(left, right, cols) {
  const lw = displayWidth(left);
  const rw = displayWidth(right);
  if (lw + rw + 1 <= cols) return left + " ".repeat(cols - lw - rw) + right;
  if (lw + 1 < cols) {
    const fitted = truncateWidth(right, cols - lw - 1);
    const fw = displayWidth(fitted);
    return left + " ".repeat(Math.max(1, cols - lw - fw)) + fitted;
  }
  return padRightWidth(left, cols);
}

function wrapSegments(segs, width, maxLines) {
  const lines = [];
  let cur = "";
  for (const seg of segs) {
    const cand = cur ? `${cur} ${seg}` : seg;
    if (cur && displayWidth(cand) > width) {
      lines.push(cur);
      cur = seg;
      if (lines.length >= maxLines) return lines.slice(0, maxLines);
    } else {
      cur = cand;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, maxLines);
}

function boxLines(p, opts) {
  const width = Math.max(0, Math.floor(Number(opts.width) || 0));
  const height = Math.max(0, Math.floor(Number(opts.height) || 0));
  if (height <= 0) return [];
  const raw = Array.isArray(opts.lines) ? opts.lines : [];
  if (width < 8 || height < 3) {
    const out = [];
    for (let i = 0; i < height; i++) {
      out.push(fitLine(raw[i] == null ? "" : String(raw[i]), width));
    }
    return out;
  }
  const built = box(p, {
    width,
    height,
    title: opts.title,
    footer: opts.footer,
    focused: Boolean(opts.focused),
    lines: raw,
  });
  const out = [];
  for (let i = 0; i < height; i++) {
    out.push(i < built.length ? built[i] : "");
  }
  return out;
}

function tableLines(p, opts) {
  const width = Math.max(0, Math.floor(Number(opts.width) || 0));
  const height = Math.max(0, Math.floor(Number(opts.height) || 0));
  if (width <= 0 || height <= 0) return [];
  const built = table(p, {
    width,
    height,
    columns: opts.columns,
    rows: opts.rows,
    sel: opts.sel,
    header: opts.header,
    scrollbar: opts.scrollbar,
    focused: opts.focused,
    autoWidth: opts.autoWidth === false ? false : true,
  });
  const out = [];
  for (let i = 0; i < height; i++) {
    out.push(i < built.length ? built[i] : "");
  }
  return out;
}

function statusCell(p, on) {
  const g = p.g;
  const text = `${on ? g.on : g.off} ${on ? "ON" : "OFF"}`;
  return p.paint(on ? "ok" : "err", text);
}

// ---------------------------------------------------------------------------
// header / footer
// ---------------------------------------------------------------------------

function headerAlerts(state) {
  const alerts = [];
  if (state.rawError) alerts.push("!RAW-JSON");
  if (state.shadowWarning) alerts.push("!SHADOW");
  if (state.presetError) alerts.push("!PRESET");
  return alerts;
}

function renderHeader(p, state, cfg, cols, rows, t) {
  const diamond = p.glyphsName === "ascii" ? "*" : "◆";
  const left = p.paint("title", ` ${diamond} Agent Router`);
  const mode = state.local ? t("header.local") : t("header.global");
  const langBadge = t.isEn ? t("header.langEn") : t("header.langZh");
  const profileName = cfg.defaultProfile || "quality";
  const info = `${mode} · profile=${profileName} · ${langBadge}`;
  const sep = p.paint("dim", " · ");
  const infoStyled =
    p.paint(state.local ? "badgeProject" : "badgePreset", mode) +
    sep +
    p.paint("muted", "profile=") +
    p.paint("info", profileName) +
    sep +
    p.paint("muted", langBadge);
  const alerts = headerAlerts(state);
  const alertText = alerts.join(" ");
  const alertStyled = alerts.map((a) => p.paint("err", a)).join(" ");
  const aw = alertText ? displayWidth(alertText) : 0;

  const lw = displayWidth(left);
  const availInfo = cols - lw - 1 - (aw ? aw + 1 : 0);
  let infoStr = "";
  if (availInfo > 0) {
    infoStr =
      displayWidth(info) > availInfo
        ? align(p, info, availInfo, "left")
        : infoStyled;
  }
  const right =
    infoStr + (aw ? (infoStr ? " " : "") + alertStyled : "");
  const line1 = joinLeftRight(left, right, cols);
  const tabs = getTabs(t);

  if (rows >= 12) {
    return [line1, tabBar(p, tabs, state.activeTab || "platforms", cols)];
  }

  const reserve = aw ? aw + 1 : 0;
  const barW = cols - reserve;
  if (barW <= 0) return [fitLine(alertStyled, cols)];
  const bar = tabBar(p, tabs, state.activeTab || "platforms", barW);
  return [aw ? `${bar} ${alertStyled}` : bar];
}

function statusArea(p, state, t) {
  const g = p.g;
  if (state.errorMessage) return p.paint("err", `${g.errIcon} ${state.errorMessage}`);
  if (state.statusMessage) return p.paint("ok", `${g.okIcon} ${state.statusMessage}`);
  if (state.rawError) {
    return p.paint("err", t("status.rawJsonError", { msg: state.rawError }));
  }
  if (state.shadowWarning) {
    return p.paint("warn", t("status.warn", { msg: state.shadowWarning }));
  }
  return "";
}

function footerHints(p, state, t) {
  const unicode = Boolean(p && p.glyphsName === "unicode");
  const lrSlash = unicode ? "←/→" : "<-/->";
  const lrSpace = unicode ? "← →" : "<- ->";
  const modal = state.modal;
  if (modal) {
    if (modal.type === "form") {
      return [
        ["Enter", t("hint.formEdit"), 5],
        [lrSpace, t("hint.formSwitchOption"), 4],
        ["Ctrl+S", t("hint.submit"), 3],
        ["Esc", t("hint.cancel"), 2],
      ];
    }
    if (modal.type === "select") {
      return [
        ["↑/↓", t("hint.select"), 100],
        ["Enter", t("hint.apply"), 100],
        ["Esc", t("hint.cancel"), 100],
      ];
    }
    if (modal.type === "probe") {
      const res = modal.result || null;
      if (modal.phase === "running" && !res) {
        return [["Esc", t("hint.abort"), 5]];
      }
      if (res && res.status === "PASS") {
        return [
          ["Enter", t("hint.save"), 5],
          ["Esc", t("hint.cancel"), 2],
        ];
      }
      if (res && res.status === "WARN") {
        return [
          ["r", t("hint.retest"), 5],
          ["y", t("hint.confirmSave"), 4],
          ["Esc", t("hint.cancel"), 2],
        ];
      }
      return [
        ["Esc/e", t("hint.backEdit"), 5],
        ["F", t("hint.disableStage"), 4],
      ];
    }
    if (modal.type === "confirm") {
      return [
        ["y/Enter", t("hint.execute"), 5],
        ["n/Esc", t("hint.cancel"), 5],
      ];
    }
    if (modal.type === "help") {
      return [
        ["↑/↓", t("hint.select"), 100],
        ["Esc/q", t("hint.close"), 100],
      ];
    }
    if (modal.type === "language") {
      return [
        ["↑/↓", t("hint.select"), 100],
        ["1/2", t("hint.quick"), 100],
        ["Enter", t("hint.apply"), 100],
        ["Esc", t("hint.cancel"), 100],
      ];
    }
    if (modal.type === "theme") {
      return [
        ["↑/↓", t("hint.select"), 100],
        ["1/2/3", t("hint.quick"), 100],
        ["Enter", t("hint.apply"), 100],
        ["Esc", t("hint.cancel"), 100],
      ];
    }
    return [["Esc", t("hint.close"), 5]];
  }

  if (state.subView === "mapping") {
    return [
      ["a", t("hint.mappingAdd"), 5],
      ["e", t("hint.mappingEdit"), 5],
      ["d", t("hint.mappingDelete"), 5],
      ["t", t("hint.probe"), 5],
      ["Esc", t("hint.back"), 3],
      ["↑/↓", t("hint.select"), 3],
      ["L", t("hint.lang"), 7],
      ["T", t("hint.theme"), 7],
      ["q", t("hint.quit"), 100],
    ];
  }

  const tab = state.activeTab || "platforms";
  if (tab === "platforms") {
    return [
      ["1/2/3/4", t("hint.switch"), 6],
      ["↑/↓", t("hint.select"), 5],
      ["j/k", t("hint.reorder"), 4],
      ["p", t("hint.pin"), 4],
      ["R", t("hint.restorePriority"), 3],
      ["a", t("hint.add"), 5],
      ["e", t("hint.edit"), 5],
      ["t", t("hint.probe"), 5],
      ["Space", t("hint.toggle"), 5],
      ["d", t("hint.delete"), 4],
      ["m", t("hint.mapping"), 4],
      ["L", t("hint.lang"), 7],
      ["T", t("hint.theme"), 7],
      ["?", t("hint.help"), 100],
      ["q", t("hint.quit"), 100],
    ];
  }
  if (tab === "models") {
    return [
      ["1/2/3/4", t("hint.switch"), 6],
      ["M", t("hint.laneCatalog"), 5],
      [lrSlash, t("hint.focus"), 5],
      ["a", t("hint.add"), 5],
      ["e", t("hint.edit"), 5],
      ["j/k", t("hint.reorder"), 4],
      ["p", t("hint.pin"), 4],
      ["Space", t("hint.toggle"), 4],
      ["d", t("hint.remove"), 3],
      ["R", t("hint.restore"), 3],
      ["L", t("hint.lang"), 7],
      ["T", t("hint.theme"), 7],
      ["?", t("hint.help"), 100],
      ["q", t("hint.quit"), 100],
    ];
  }
  if (tab === "trust") {
    return [
      ["1/2/3/4", t("hint.switch"), 6],
      ["↑/↓", t("hint.select"), 5],
      ["Space", t("hint.check"), 5],
      ["a", t("hint.toggleAll"), 5],
      ["e", t("hint.changeDir"), 5],
      ["u", t("hint.parentDir"), 4],
      ["Enter", t("hint.applyTrust"), 4],
      ["x", t("hint.untrust"), 4],
      ["L", t("hint.lang"), 7],
      ["T", t("hint.theme"), 7],
      ["?", t("hint.help"), 100],
      ["q", t("hint.quit"), 100],
    ];
  }
  return [
    ["1/2/3/4", t("hint.switch"), 6],
    [lrSlash, t("hint.focus"), 5],
    ["Enter", t("hint.setDefault"), 5],
    ["a", t("hint.new"), 5],
    ["e", t("hint.edit"), 5],
    ["R", t("hint.restore"), 4],
    ["c", t("hint.clearCooldown"), 4],
    ["C", t("hint.clearAll"), 4],
    ["i", t("hint.importPreset"), 3],
    ["x", t("hint.exportPreset"), 3],
    ["o", t("hint.offloadPolicy"), 4],
    ["L", t("hint.lang"), 7],
    ["?", t("hint.help"), 100],
    ["q", t("hint.quit"), 100],
  ];
}

function renderFooter(p, state, cols, t) {
  const status = statusArea(p, state, t);
  const maxStatus = Math.floor(cols * 0.45);
  const sw = status && maxStatus >= 4 ? Math.min(maxStatus, displayWidth(status)) : 0;
  const sep = sw > 0 ? 1 : 0;
  const hintsW = cols - sw - sep;
  const hintsStr = hintsW > 0 ? keyHints(p, footerHints(p, state, t), hintsW) : "";
  const statusStr = sw > 0 ? align(p, status, sw, "left") : "";
  let line;
  if (hintsW > 0 && sw > 0) line = `${hintsStr} ${statusStr}`;
  else if (hintsW > 0) line = hintsStr;
  else line = statusStr;
  return fitLine(line, cols);
}

// ---------------------------------------------------------------------------
// Tab1: Platforms & Maps
// ---------------------------------------------------------------------------

function renderMapping(p, state, cfg, cols, contentRows, names, sel, adapters, disabledClis, t) {
  const g = p.g;
  const inner = Math.max(1, cols - 4);
  const cli = names[sel] || "";

  if (!cli) {
    return boxLines(p, {
      width: cols,
      height: contentRows,
      title: t("mapping.title", { cli: "-", count: 0 }),
      footer: "0/0",
      lines: [align(p, t("mapping.empty"), inner, "center")],
      focused: true,
    });
  }

  const adapter = adapters[cli] || {};
  const adapterModels =
    adapter.models && typeof adapter.models === "object" ? adapter.models : {};
  const logicalSet = new Set(Object.keys(adapterModels));
  const lanes = cfg.lanes || {};
  for (const lane of Object.values(lanes)) {
    if (!lane || !Array.isArray(lane.candidates)) continue;
    const order = getCliOrderForLane(lane, cfg);
    if (!order.includes(cli)) continue;
    for (const raw of lane.candidates) {
      const logical = typeof raw === "string" ? raw : raw && raw.model;
      if (typeof logical !== "string" || !logical) continue;
      if (
        Object.prototype.hasOwnProperty.call(adapterModels, logical) ||
        (raw && typeof raw === "object" && raw.cli === cli)
      ) {
        logicalSet.add(logical);
      }
    }
  }
  const logicalNames = [...logicalSet];
  const mappingSel = clampIndex(state.selMapping, logicalNames.length);

  const columns = [
    { key: "status", title: t("mapping.col.status"), min: 6 },
    { key: "logical", title: "logical", min: 8, flex: 1 },
    { key: "resolved", title: `${g.arrow} resolved`, min: 10, flex: 2 },
    { key: "override", title: t("mapping.col.override"), min: 8 },
    { key: "mark", title: t("mapping.col.mark"), min: 15 },
  ];

  const rows = logicalNames.map((logical) => {
    const entry = Object.prototype.hasOwnProperty.call(adapterModels, logical)
      ? adapterModels[logical]
      : undefined;
    const resolved = resolveAdapterModel(logical, adapter, cfg.models || {});
    const resolvedId = resolved.resolvedModel || resolved.model || logical;
    let override = "";
    if (entry && typeof entry === "object") {
      const parts = [];
      if (entry.tier) parts.push(`tier=${entry.tier}`);
      if (entry.contextWindow) parts.push(`ctx=${entry.contextWindow}`);
      if (entry.reasoningEffort) parts.push(`effort=${entry.reasoningEffort}`);
      if (parts.length) override = `{${parts.join(" ")}}`;
    }
    const mark =
      entry === undefined ? "unmapped" : entry === null ? "default-deleted" : "mapped";
    const disabled =
      disabledClis.has(cli) ||
      (Array.isArray(cfg.disabledModels) &&
        (cfg.disabledModels.includes(logical) ||
          cfg.disabledModels.includes(`${cli}:${logical}`)));
    let markCell = mark;
    if (mark === "unmapped") markCell = p.paint("warn", mark);
    else if (mark === "default-deleted") markCell = p.paint("dim", mark);
    return {
      tone: disabled ? "dim" : undefined,
      cells: {
        status: statusCell(p, !disabled),
        logical,
        resolved: resolvedId,
        override,
        mark: markCell,
      },
    };
  });

  const body =
    logicalNames.length === 0
      ? [align(p, t("mapping.emptyMappings"), inner, "center")]
      : tableLines(p, {
          width: inner,
          height: Math.max(1, contentRows - 2),
          columns,
          rows,
          sel: mappingSel,
        });

  return boxLines(p, {
    width: cols,
    height: contentRows,
    title: t("mapping.title", { cli, count: logicalNames.length }),
    footer: posOf(logicalNames.length, mappingSel),
    lines: body,
    focused: true,
  });
}

function renderPlatforms(p, state, cfg, cols, contentRows, t) {
  const g = p.g;
  const adapters = cfg.adapters || {};
  const names = getOrderedAdapterNames(cfg);
  const disabledClis = new Set(Array.isArray(cfg.disabledClis) ? cfg.disabledClis : []);
  const probeCache = state.probeCache || {};
  const sel = clampIndex(state.selAdapter, names.length);
  const inner = Math.max(1, cols - 4);

  if (state.subView === "mapping") {
    return renderMapping(
      p,
      state,
      cfg,
      cols,
      contentRows,
      names,
      sel,
      adapters,
      disabledClis,
      t
    );
  }

  const columns = [
    { key: "priority", title: t("platforms.col.priority"), min: 3 },
    { key: "status", title: t("platforms.col.status"), min: 6 },
    { key: "cli", title: t("platforms.col.cli"), min: 6, flex: 2, max: 28 },
    { key: "bin", title: t("platforms.col.bin"), min: 6, flex: 2, max: 40 },
    { key: "attach", title: t("platforms.col.attach"), min: 6, max: 16 },
    { key: "models", title: t("platforms.col.models"), min: 6, align: "right" },
    { key: "source", title: t("platforms.col.source"), min: 9 },
    { key: "path", title: t("platforms.col.path"), min: 6, flex: 3, max: 60 },
  ];

  const rows = names.map((cli, idx) => {
    const adapter = adapters[cli] || {};
    const disabled = disabledClis.has(cli);
    const modelCount =
      adapter.models && typeof adapter.models === "object"
        ? Object.keys(adapter.models).length
        : 0;
    const cached = probeCache[cli] || {};
    return {
      tone: disabled ? "dim" : undefined,
      cells: {
        priority: p.paint("accent", `#${idx + 1}`),
        status: statusCell(p, !disabled),
        cli,
        bin: adapter.bin || cli,
        attach: adapter.attachFlag ? adapter.attachFlag : "none",
        models: String(modelCount),
        source: paintSource(p, sourceTag(state, "adapters", cli)),
        path: cached.resolvedPath ? cached.resolvedPath : "-",
      },
    };
  });

  let body;
  if (names.length === 0) {
    const msgs = [];
    const hasPreset =
      Array.isArray(state.activePresets) && state.activePresets.length > 0;
    if (!hasPreset) msgs.push(t("platforms.emptyPreset"));
    msgs.push(t("platforms.emptyAdapters"));
    body = msgs.map((m) => align(p, m, inner, "center"));
  } else {
    body = tableLines(p, {
      width: inner,
      height: Math.max(1, contentRows - 2),
      columns,
      rows,
      sel,
    });
  }

  const hasGlobalPriority =
    Array.isArray(cfg.cliPriority) && cfg.cliPriority.length > 0;
  const title = hasGlobalPriority
    ? t("platforms.titleWithPriority", {
        order: cfg.cliPriority.join(" > "),
        source: sourceTag(state, "cliPriority", undefined),
      })
    : t("platforms.titleDefaultPriority");

  return boxLines(p, {
    width: cols,
    height: contentRows,
    title,
    footer: posOf(names.length, sel),
    lines: body,
    focused: true,
  });
}

// ---------------------------------------------------------------------------
// Tab2: Models & Lanes
// ---------------------------------------------------------------------------

function buildCandidateRows(laneCfg, cfg) {
  const rawList = Array.isArray(laneCfg && laneCfg.candidates) ? laneCfg.candidates : [];
  const disabledModels = new Set(Array.isArray(cfg.disabledModels) ? cfg.disabledModels : []);
  const rows = [];
  for (const raw of rawList) {
    const logical = typeof raw === "string" ? raw : raw && raw.model;
    const expanded = expandLaneCandidates(
      { candidates: [raw], cliPriority: laneCfg && laneCfg.cliPriority },
      cfg
    );
    const first = expanded[0] || null;
    const overrides =
      raw && typeof raw === "object"
        ? ["tier", "reasoningEffort", "contextWindow"].filter((k) => raw[k] !== undefined)
        : [];
    const catalogEntry = (cfg.models && cfg.models[logical]) || {};
    let label;
    let tier;
    let effort;
    let context;
    if (first) {
      label = candidateLabel(first);
      if (expanded.length > 1) label += ` (+${expanded.length - 1})`;
      tier = raw && raw.tier !== undefined ? raw.tier : first.tier || catalogEntry.tier || "-";
      effort =
        raw && raw.reasoningEffort !== undefined
          ? raw.reasoningEffort
          : first.reasoningEffort || catalogEntry.reasoningEffort || "-";
      context =
        raw && raw.contextWindow !== undefined
          ? raw.contextWindow
          : first.contextWindow || catalogEntry.contextWindow || "-";
    } else {
      label = `${logical || "?"} (unmapped)`;
      tier = (raw && raw.tier) || catalogEntry.tier || "-";
      effort = (raw && raw.reasoningEffort) || catalogEntry.reasoningEffort || "-";
      context = (raw && raw.contextWindow) || catalogEntry.contextWindow || "-";
    }
    const disabled =
      disabledModels.has(logical) ||
      (first &&
        (disabledModels.has(first.resolvedModel) ||
          disabledModels.has(`${first.cli}:${logical}`) ||
          disabledModels.has(`${first.cli}:${first.resolvedModel}`)));
    rows.push({
      index: rows.length,
      logical,
      raw,
      disabled,
      label,
      tier,
      effort,
      context,
      hasOverrides: overrides.length > 0,
      text: `${label} t=${tier} e=${effort} c=${context}${overrides.length ? " *" : ""}`,
    });
  }
  return rows;
}

function renderCatalog(p, state, cfg, cols, contentRows, t) {
  const catalogNames = Object.keys(cfg.models || {});
  const selModel = clampIndex(state.selCatalog, catalogNames.length);
  const inner = Math.max(1, cols - 4);

  const columns = [
    { key: "name", title: t("models.catalog.col.name"), min: 10 },
    { key: "tier", title: t("models.catalog.col.tier"), min: 5 },
    { key: "effort", title: t("models.catalog.col.effort"), min: 6 },
    { key: "ctx", title: t("models.catalog.col.ctx"), min: 5 },
    { key: "source", title: t("models.catalog.col.source"), min: 9 },
    { key: "description", title: t("models.catalog.col.description"), min: 8, flex: 2, max: 80 },
  ];

  const rows = catalogNames.map((name) => {
    const m = (cfg.models && cfg.models[name]) || {};
    return {
      cells: {
        name,
        tier: paintTier(p, m.tier || "-"),
        effort: m.reasoningEffort || "-",
        ctx: m.contextWindow || "-",
        source: paintSource(p, sourceTag(state, "models", name)),
        description: m.description || "",
      },
    };
  });

  const body =
    catalogNames.length === 0
      ? [align(p, t("models.catalogEmpty"), inner, "center")]
      : tableLines(p, {
          width: inner,
          height: Math.max(1, contentRows - 2),
          columns,
          rows,
          sel: selModel,
        });

  return boxLines(p, {
    width: cols,
    height: contentRows,
    title: t("models.catalogTitle"),
    footer: posOf(catalogNames.length, selModel),
    lines: body,
    focused: true,
  });
}

function renderModels(p, state, cfg, cols, contentRows, t) {
  const g = p.g;
  if (state.laneMode === "catalog") {
    return renderCatalog(p, state, cfg, cols, contentRows, t);
  }

  const lanes = cfg.lanes || {};
  const laneNames = Object.keys(lanes);
  const selLane = clampIndex(state.selLane, laneNames.length);
  const laneCfg = lanes[laneNames[selLane]] || {};
  const candRows = buildCandidateRows(laneCfg, cfg);
  const selCand = clampIndex(state.selCandidate, candRows.length);
  const focus = state.laneFocus === "right" ? "right" : "left";

  let previewRows = Math.min(5, Math.max(2, Math.floor(contentRows / 3)));
  if (previewRows > contentRows) previewRows = contentRows;
  const mainRows = Math.max(0, contentRows - previewRows);

  const hasPreset = Array.isArray(state.activePresets) && state.activePresets.length > 0;
  const laneEmptyMsg = hasPreset
    ? t("models.laneEmptyWithPreset")
    : t("models.laneEmptyNoPreset");

  const laneColumns = [
    { key: "name", title: t("models.lane.col.name"), min: 8 },
    { key: "desc", title: t("models.lane.col.desc"), min: 8, flex: 2, max: 24 },
    { key: "count", title: t("models.lane.col.count"), min: 3, align: "right" },
    { key: "source", title: t("models.lane.col.source"), min: 9 },
  ];
  const laneTableRows = laneNames.map((name) => {
    const lane = lanes[name] || {};
    const count = Array.isArray(lane.candidates) ? lane.candidates.length : 0;
    return {
      cells: {
        name,
        desc: shortLaneDesc(state, name, lane, t),
        count: String(count),
        source: paintSource(p, sourceTag(state, "lanes", name)),
      },
    };
  });
  const laneBody = (w, h) => {
    const iw = Math.max(1, w - 4);
    if (laneNames.length === 0) return [align(p, laneEmptyMsg, iw, "center")];
    return tableLines(p, {
      width: iw,
      height: Math.max(1, h - 2),
      columns: laneColumns,
      rows: laneTableRows,
      sel: selLane,
      focused: focus === "left",
    });
  };

  const candColumns = [
    { key: "rank", title: "#", min: 3 },
    { key: "status", title: t("models.cand.col.status"), min: 6 },
    { key: "text", title: t("models.cand.col.text"), min: 12, flex: 1, max: 80 },
    { key: "tier", title: "tier", min: 5 },
    { key: "effort", title: "effort", min: 6 },
    { key: "ctx", title: "ctx", min: 5 },
    { key: "source", title: t("models.cand.col.source"), min: 9 },
  ];
  const candTableRows = candRows.map((row, i) => ({
    tone: row.disabled ? "dim" : undefined,
    cells: {
      rank: p.paint("accent", g.rank(i + 1)),
      status: statusCell(p, !row.disabled),
      text: row.hasOverrides ? `${row.label} *` : row.label,
      tier: paintTier(p, row.tier),
      effort: row.effort,
      ctx: row.context,
      source: paintSource(p, sourceTag(state, "models", row.logical)),
    },
  }));
  const candBody = (w, h) => {
    const iw = Math.max(1, w - 4);
    if (candRows.length === 0) {
      return [align(p, t("models.candEmpty"), iw, "center")];
    }
    const innerH = Math.max(1, h - 2);
    if (candRows.length > 0 && innerH >= 3) {
      const lines = tableLines(p, {
        width: iw,
        height: innerH - 1,
        columns: candColumns,
        rows: candTableRows,
        sel: selCand,
        focused: focus === "right",
      });
      lines.push(p.paint("muted", t("models.candOverrideNote")));
      return lines;
    }
    return tableLines(p, {
      width: iw,
      height: Math.max(1, innerH),
      columns: candColumns,
      rows: candTableRows,
      sel: selCand,
      focused: focus === "right",
    });
  };

  const laneTitle = t("models.lanesTitle", { count: laneNames.length });
  const candTitle = t("models.candidatesTitle", { count: candRows.length });

  const mainLines = [];
  if (mainRows > 0) {
    // Side-by-side only when both tables fit at (near) natural width; otherwise
    // stack them full-width so candidate labels are not truncated.
    const laneNeeded =
      tableNaturalWidth(laneColumns, laneTableRows) +
      4 + 1 + Math.max(0, laneColumns.length - 1) + 1;
    const candCapped = candColumns.map((c) =>
      c.key === "text" ? { ...c, max: 48 } : c
    );
    const candNeeded =
      tableNaturalWidth(candCapped, candTableRows) +
      4 + 1 + Math.max(0, candColumns.length - 1) + 1;
    if (cols >= 100 && laneNeeded + candNeeded <= cols) {
      const leftWidth = Math.max(30, Math.min(Math.floor(cols * 0.5), laneNeeded));
      const rightWidth = Math.max(1, cols - leftWidth);
      const left = boxLines(p, {
        width: leftWidth,
        height: mainRows,
        title: laneTitle,
        footer: posOf(laneNames.length, selLane),
        lines: laneBody(leftWidth, mainRows),
        focused: focus === "left",
      });
      const right = boxLines(p, {
        width: rightWidth,
        height: mainRows,
        title: candTitle,
        footer: posOf(candRows.length, selCand),
        lines: candBody(rightWidth, mainRows),
        focused: focus === "right",
      });
      for (let i = 0; i < mainRows; i++) {
        mainLines.push(`${left[i] || ""}${right[i] || ""}`);
      }
    } else {
      let laneH;
      let candH;
      if (mainRows >= 6) {
        const laneNeed = Math.max(1, laneNames.length) + 3;
        const candNeed = Math.max(1, candRows.length) + 4;
        const candMin = Math.min(candNeed, Math.max(4, Math.floor(mainRows / 2)));
        laneH = Math.max(3, Math.min(laneNeed, mainRows - candMin));
        candH = mainRows - laneH;
      } else {
        laneH = mainRows;
        candH = 0;
      }
      const lb = boxLines(p, {
        width: cols,
        height: laneH,
        title: laneTitle,
        footer: posOf(laneNames.length, selLane),
        lines: laneBody(cols, laneH),
        focused: focus === "left",
      });
      for (const l of lb) mainLines.push(l);
      if (candH > 0) {
        const cb = boxLines(p, {
          width: cols,
          height: candH,
          title: candTitle,
          footer: posOf(candRows.length, selCand),
          lines: candBody(cols, candH),
          focused: focus === "right",
        });
        for (const l of cb) mainLines.push(l);
      }
    }
  }

  const out = padLines(mainLines, mainRows);

  const laneName = laneNames[selLane] || "";
  const preview = buildLanePreview(laneName, cfg, state.cooldowns || {});
  out.push(hr(p, cols, t("models.preview")));
  const selectedLaneDesc = laneName
    ? shortLaneDesc(state, laneName, lanes[laneName] || {}, t)
    : "";
  const summaryText = t("models.summary", {
    lane: laneName,
    profile: cfg.defaultProfile || "quality",
    active: preview.activeChain.length,
    filtered: preview.filteredItems.length,
  });
  const summaryStyled = paintSegments(p, summaryText, [
    { value: laneName, token: "accent" },
    { value: cfg.defaultProfile || "quality", token: "info" },
  ]);
  out.push(
    selectedLaneDesc && selectedLaneDesc !== "-"
      ? `${summaryStyled}${p.paint("muted", ` · ${selectedLaneDesc}`)}`
      : summaryStyled
  );

  const avail = Math.max(0, previewRows - 2);
  if (avail > 0) {
    const groups = [];
    const groupByLogical = new Map();
    for (const item of preview.activeChain) {
      const logical = item.logicalModel || item.model || "";
      if (!groupByLogical.has(logical)) {
        const grp = { logical, items: [] };
        groupByLogical.set(logical, grp);
        groups.push(grp);
      }
      groupByLogical.get(logical).items.push(item);
    }
    const cooldownTag = p.paint("warn", `${g.cooldown} ${t("models.cooldown")}`);
    const specialLines = [];
    for (const grp of groups) {
      if (grp.items.length >= 2) {
        const chain = grp.items
          .map(
            (it, i) =>
              `${p.paint("accent", g.rank(i + 1))} ${it.cli}:${
                it.resolvedModel || it.model || ""
              }`
          )
          .join(` ${p.paint("muted", g.arrow)} `);
        let line = `${grp.logical} (+${grp.items.length - 1}): ${chain}`;
        if (grp.items.some((it) => it.inCooldown)) {
          line += ` ${cooldownTag}`;
        }
        specialLines.push(line);
      } else if (grp.items.length === 1 && grp.items[0].inCooldown === true) {
        const it = grp.items[0];
        specialLines.push(`${it.label} ${cooldownTag}`);
      }
    }
    for (const item of preview.filteredItems) {
      specialLines.push(
        `${p.paint("err", g.errIcon)} ${p.paint("dim", item.label)}  ${p.paint("err", item.reason)}`
      );
    }
    if (specialLines.length === 0) {
      specialLines.push(p.paint("muted", t("models.previewNoSpecial")));
    }
    for (let i = 0; i < Math.min(avail, specialLines.length); i++) {
      out.push(truncateWidth(specialLines[i], cols));
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Tab3: Profiles & Cooldown
// ---------------------------------------------------------------------------

function renderProfiles(p, state, cfg, cols, contentRows, t) {
  const g = p.g;
  const profiles = cfg.profiles || {};
  const profileNames = Object.keys(profiles);
  const defaultProfile = cfg.defaultProfile || "quality";
  const focus = state.profileFocus === "cooldowns" ? "cooldowns" : "profiles";
  const selProfile = clampIndex(state.selProfile, profileNames.length);
  const now = Date.now();
  const cooldownEntries = Object.entries(state.cooldowns || {})
    .filter(([, exp]) => Number(exp) > now)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  const selCooldown = clampIndex(state.selCooldown, cooldownEntries.length);

  const activePresets = Array.isArray(state.activePresets) ? state.activePresets : [];
  let presetLabel;
  if (activePresets.length > 0) {
    const presetName =
      (cfg.meta && cfg.meta.name) ||
      (state.presetCfg && state.presetCfg.meta && state.presetCfg.meta.name) ||
      "preset";
    presetLabel = `${presetName} (${activePresets.length})`;
  } else {
    presetLabel = t("profiles.noPreset");
  }

  const offloadPolicy = resolveOffloadPolicy(cfg);
  const activePresetLine = p.paint(
    "title",
    t("profiles.activePreset", { label: presetLabel })
  );
  const offloadBadge = p.paint(
    "muted",
    t("profiles.offloadBadge", {
      offload: offloadPolicy.lineThreshold,
      lines: offloadPolicy.scoutReadLinesThreshold,
      files: offloadPolicy.scoutReadFilesThreshold,
    })
  );
  const out = [];
  out.push(joinLeftRight(activePresetLine, offloadBadge, cols));
  if (state.presetError) {
    out.push(p.paint("err", t("profiles.presetError", { msg: state.presetError })));
  }

  const configLine = p.paint(
    "muted",
    t("profiles.config", {
      scope: state.local ? t("profiles.scope.local") : t("profiles.scope.global"),
      path: state.targetPath || t("common.unknown"),
    })
  );

  const avail = contentRows - out.length - 1;
  if (avail > 0) {
    let profH;
    let cdH;
    if (avail >= 6) {
      profH = Math.max(3, Math.min(avail - 3, Math.floor(avail * 0.55)));
      cdH = avail - profH;
    } else {
      profH = avail;
      cdH = 0;
    }
    const inner = Math.max(1, cols - 4);

    const profColumns = [
      { key: "star", title: g.star, min: 2 },
      { key: "name", title: t("profiles.col.name"), min: 10 },
      { key: "desc", title: t("profiles.col.desc"), min: 10, flex: 2, max: 60 },
      { key: "source", title: t("profiles.col.source"), min: 9 },
      { key: "pool", title: t("profiles.col.pool"), min: 8, flex: 1, max: 28 },
      { key: "tiers", title: t("profiles.col.tiers"), min: 7 },
      { key: "down", title: t("profiles.col.down"), min: 4 },
      { key: "cap", title: t("profiles.col.cap"), min: 5 },
    ];
    const profRows = profileNames.map((name) => {
      const pr = profiles[name] || {};
      return {
        cells: {
          star: name === defaultProfile ? p.paint("warn", g.star) : "",
          name,
          desc: shortProfileDesc(state, name, pr, t),
          source: paintSource(p, sourceTag(state, "profiles", name)),
          pool: formatValue(pr.poolPriority || []),
          tiers: formatValue(pr.allowedTiers || []),
          down: boolText(pr.downgradeEffort, t),
          cap: pr.capContext || "-",
        },
      };
    });
    const profBody =
      profileNames.length === 0
        ? [align(p, t("profiles.noProfiles"), inner, "center")]
        : tableLines(p, {
            width: inner,
            height: Math.max(1, profH - 2),
            columns: profColumns,
            rows: profRows,
            sel: selProfile,
            focused: focus === "profiles",
          });
    const profBox = boxLines(p, {
      width: cols,
      height: profH,
      title: t("profiles.profilesTitle", { count: profileNames.length }),
      footer: posOf(profileNames.length, selProfile),
      lines: profBody,
      focused: focus === "profiles",
    });
    for (const l of profBox) out.push(l);

    if (cdH > 0) {
      const cdColumns = [
        { key: "key", title: t("profiles.cd.col.key"), min: 10, flex: 1 },
        { key: "kind", title: t("profiles.cd.col.kind"), min: 8 },
        { key: "remaining", title: t("profiles.cd.col.remaining"), min: 9 },
        { key: "bar", title: t("profiles.cd.col.bar"), min: 10 },
      ];
      const cdRows = cooldownEntries.map(([key, exp]) => {
        const remainingMs = Number(exp) - now;
        return {
          cells: {
            key,
            kind: key.endsWith(":*")
              ? t("profiles.cd.kind.platform")
              : t("profiles.cd.kind.model"),
            remaining: formatRemaining(remainingMs),
            bar: progress(p, remainingMs / COOLDOWN_WINDOW_MS, 10),
          },
        };
      });
      const cdBody =
        cooldownEntries.length === 0
          ? [align(p, t("profiles.cd.empty"), inner, "center")]
          : tableLines(p, {
              width: inner,
              height: Math.max(1, cdH - 2),
              columns: cdColumns,
              rows: cdRows,
              sel: selCooldown,
              focused: focus === "cooldowns",
            });
      const cdBox = boxLines(p, {
        width: cols,
        height: cdH,
        title: t("profiles.cooldownsTitle", { count: cooldownEntries.length }),
        footer: posOf(cooldownEntries.length, selCooldown),
        lines: cdBody,
        focused: focus === "cooldowns",
      });
      for (const l of cdBox) out.push(l);
    }
  }

  out.push(configLine);
  return out;
}

// ---------------------------------------------------------------------------
// Tab4: Folder Trust
// ---------------------------------------------------------------------------

function renderTrust(p, state, cfg, cols, contentRows, t) {
  const g = p.g;
  const entries = Array.isArray(state.trustEntries) ? state.trustEntries : [];
  const dir = state.trustTargetDir || "";
  let dirExists = false;
  try {
    dirExists = Boolean(dir) && fs.existsSync(dir);
  } catch {}
  const selected = state.trustSelected || {};
  const supported = entries.filter((entry) => entry && entry.supported);
  const selectedCount = supported.filter((entry) => selected[entry.id]).length;

  const head =
    p.paint("title", t("trust.head", { dir })) +
    (dirExists ? "" : p.paint("err", t("trust.missing")));
  const right = p.paint(
    "muted",
    t("trust.selected", { count: selectedCount, total: supported.length })
  );
  const out = [joinLeftRight(head, right, cols)];

  const results = Array.isArray(state.trustLastResults) ? state.trustLastResults : [];
  const resultLines = [];
  if (results.length > 0) {
    const summary = results
      .map((r) => {
        const txt = `${r.id}=${r.status}`;
        return r.status === "FAIL" ? p.paint("err", txt) : txt;
      })
      .join(", ");
    resultLines.push(t("trust.recent", { summary }));
    const okCount = results.filter((r) => r.status === "OK").length;
    const skipCount = results.filter((r) => r.status === "SKIP").length;
    const failResults = results.filter((r) => r.status === "FAIL");
    let statsLine = t("trust.stats", {
      ok: okCount,
      skip: skipCount,
      fail: failResults.length,
    });
    if (failResults.length > 0) {
      const first = failResults[0];
      statsLine += t("trust.firstFail", {
        detail: p.paint("err", `${first.id}: ${first.message || ""}`),
      });
    }
    resultLines.push(statsLine);
  }

  const boxH = Math.max(0, contentRows - 1 - resultLines.length);
  if (boxH > 0) {
    const inner = Math.max(1, cols - 4);
    const columns = [
      { key: "check", title: " ", min: 3 },
      { key: "cli", title: t("trust.col.cli"), min: 8 },
      { key: "state", title: t("trust.col.state"), min: 14 },
      { key: "file", title: t("trust.col.file"), min: 12, flex: 2, max: 80 },
    ];
    const selTrust = clampIndex(state.selTrust, entries.length);
    const rows = entries.map((entry) => {
      const e = entry || {};
      const isSelected = Boolean(selected[e.id]);
      const checkbox = !e.supported ? g.na : isSelected ? g.check : g.uncheck;
      let stateText;
      let stateTok;
      if (e.error) {
        stateText = t("trust.tag.corrupt");
        stateTok = "err";
      } else if (!e.supported) {
        stateText = t("trust.tag.unsupported");
        stateTok = "dim";
      } else if (e.exactTrusted) {
        stateText = t("trust.tag.trusted");
        stateTok = "ok";
      } else if (e.trusted) {
        stateText = t("trust.tag.inherited");
        stateTok = "info";
      } else {
        stateText = t("trust.tag.untrusted");
        stateTok = "warn";
      }
      let fileNote;
      if (!e.supported) {
        const reason = e.unsupportedReason || "";
        if (t.isEn) {
          if (reason === "未配置目录信任驱动") {
            fileNote = t("trust.reason.noDriver");
          } else if (reason === "不支持" || !reason) {
            fileNote = t("trust.unsupported.default");
          } else {
            fileNote = reason;
          }
        } else {
          fileNote = reason || t("trust.unsupported.default");
        }
      } else {
        fileNote = `${e.displayConfigPath || e.configPath || ""}${e.exists ? "" : t("trust.note.new")}`;
        if (e.inheritedFrom) {
          fileNote += t("trust.note.inherited", { from: e.inheritedFrom });
        }
      }
      return {
        tone: !e.supported ? "dim" : undefined,
        cells: {
          check: checkbox,
          cli: String(e.id || ""),
          state: p.paint(stateTok, stateText),
          file: fileNote,
        },
      };
    });
    const body =
      entries.length === 0
        ? [align(p, t("trust.empty"), inner, "center")]
        : tableLines(p, {
            width: inner,
            height: Math.max(1, boxH - 2),
            columns,
            rows,
            sel: selTrust,
          });
    const built = boxLines(p, {
      width: cols,
      height: boxH,
      title: t("trust.title"),
      footer: posOf(entries.length, selTrust),
      lines: body,
      focused: true,
    });
    for (const l of built) out.push(l);
  }

  for (const l of resultLines) out.push(l);
  return out;
}

// ---------------------------------------------------------------------------
// modals
// ---------------------------------------------------------------------------

function modalWidth(cols) {
  if (cols < 24) return cols;
  return Math.min(cols - 4, 78);
}

function renderFormModal(p, modal, cols, contentRows, t) {
  const g = p.g;
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  const fields = Array.isArray(modal.fields) ? modal.fields : [];
  const focusIndex = clampIndex(modal.focusIndex, fields.length);
  const editing = Boolean(modal.editing);

  const labels = fields.map((f, i) =>
    String((f && (f.label || f.key)) || t("modal.form.field", { n: i + 1 }))
  );
  let labelW = labels.reduce((m, l) => Math.max(m, displayWidth(l)), 0);
  labelW = Math.min(18, labelW);

  const isEnum = (f) => {
    const t = (f && f.type) || "text";
    return t === "enum" || t === "bool";
  };

  const fieldLines = fields.map((field, i) => {
    const f = field || {};
    const focused = i === focusIndex;
    const cursor = focused ? g.cursor : " ";
    const label = align(p, labels[i], labelW, "right");
    let value;
    if (isEnum(f)) {
      const open = p.glyphsName === "ascii" ? "<" : "‹";
      const close = p.glyphsName === "ascii" ? ">" : "›";
      const rawKey = f.value === undefined || f.value === null ? "" : String(f.value);
      const displayVal =
        f.optionLabels && Object.prototype.hasOwnProperty.call(f.optionLabels, rawKey)
          ? f.optionLabels[rawKey]
          : formatValue(f.value);
      const body = `${open} ${displayVal} ${close}`;
      value = editing && focused ? p.bold(body) : body;
    } else {
      value = p.underline(formatValue(f.value));
      if (editing && focused) value += p.inverse(" ");
    }
    let line = `${cursor} ${label}  ${value}`;
    if (focused) line = p.paint("selected", line);
    return line;
  });
  if (modal.message) fieldLines.push(p.paint("err", String(modal.message)));

  const maxBody = Math.max(1, contentRows - 2);
  let start = 0;
  if (fieldLines.length > maxBody) {
    start = Math.min(
      Math.max(0, focusIndex - Math.floor(maxBody / 2)),
      fieldLines.length - maxBody
    );
  }
  const visible = fieldLines.slice(start, start + maxBody);

  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, visible.length + 2),
    title: modal.title || t("modal.form.title"),
    footer: fields.length ? `${focusIndex + 1}/${fields.length}` : "",
    lines: visible,
    focused: true,
  });
}

function renderProbeModal(p, modal, cols, contentRows, tick, t) {
  const g = p.g;
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  const title = t("modal.probe.title", {
    name: modal.adapterName || modal.adapter || t("modal.probe.adapterFallback"),
  });
  const body = [];
  const result = modal.result || null;

  if (modal.phase === "running" && !result) {
    const elapsed = Number.isFinite(modal.elapsedMs) ? Math.round(modal.elapsedMs) : 0;
    body.push(
      `${spinnerFrame(p, tick)} ${p.paint(
        "accent",
        t("modal.probe.running", { arrow: g.arrow })
      )}`
    );
    body.push(t("modal.probe.elapsed", { ms: elapsed }));
    body.push(
      t("modal.probe.model", {
        model: modal.probeModel || t("modal.probe.defaultModel"),
      })
    );
    body.push(p.paint("muted", t("modal.probe.abortHint")));
  } else {
    const status = (result && result.status) || modal.status || "FAIL";
    const stage = (result && result.stage) || modal.stage || "probe";
    const reason = (result && result.reason) || modal.reason || "";
    const duration =
      result && Number.isFinite(result.durationMs)
        ? result.durationMs
        : Number.isFinite(modal.durationMs)
          ? modal.durationMs
          : 0;
    const tok = status === "PASS" ? "ok" : status === "WARN" ? "warn" : "err";
    const bannerPlain = align(p, ` ${status} `, inner, "center");
    body.push(
      p.themeName === "mono"
        ? p.bold(p.inverse(bannerPlain))
        : p.bold(p.paint(tok, bannerPlain))
    );
    body.push(t("modal.probe.stage", { stage }));
    body.push(t("modal.probe.duration", { ms: duration }));
    if (result && result.resolvedModel) {
      body.push(t("modal.probe.resolvedModel", { model: result.resolvedModel }));
    }
    if (reason) body.push(p.paint("warn", t("modal.probe.reason", { reason })));
    const cmd = (result && result.commandPreview) || modal.commandPreview || "";
    if (cmd) body.push(p.paint("muted", t("modal.probe.command", { cmd })));

    const stdout = (result && result.stdoutSnippet) || modal.stdoutSnippet || "";
    const stderr = (result && result.stderrSnippet) || modal.stderrSnippet || "";
    if (stdout) {
      body.push(hr(p, inner, "stdout"));
      for (const l of String(stdout).split(/\r?\n/)) {
        if (l.trim()) body.push(l);
      }
    }
    if (stderr) {
      body.push(hr(p, inner, "stderr"));
      for (const l of String(stderr).split(/\r?\n/)) {
        if (l.trim()) body.push(p.paint("err", l));
      }
    }
    if (status === "PASS") {
      body.push(p.paint("muted", t("modal.probe.hint.pass")));
    } else if (status === "WARN") {
      body.push(p.paint("muted", t("modal.probe.hint.warn")));
    } else {
      body.push(p.paint("err", t("modal.probe.hint.fail")));
    }
  }

  const maxBody = Math.max(1, contentRows - 2);
  const visible = body.slice(0, maxBody);
  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, visible.length + 2),
    title,
    footer: "",
    lines: visible,
    focused: true,
  });
}

function renderConfirmModal(p, modal, cols, contentRows, t) {
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  let lines = [];
  if (Array.isArray(modal.lines)) lines = modal.lines.map((l) => String(l));
  else if (modal.message) lines = String(modal.message).split(/\r?\n/);
  lines.push(
    keyHints(
      p,
      [
        ["y/Enter", t("modal.confirm.apply"), 100],
        ["n/Esc", t("modal.confirm.cancel"), 100],
      ],
      inner
    )
  );
  const maxBody = Math.max(1, contentRows - 2);
  const visible = lines.slice(0, maxBody);
  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, visible.length + 2),
    title: modal.title || t("modal.confirm.title"),
    footer: "",
    lines: visible,
    focused: true,
  });
}

function renderHelpModal(p, modal, cols, contentRows, t) {
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  const columns = [
    { key: "k", title: t("modal.help.col.key"), min: 10 },
    { key: "d", title: t("modal.help.col.desc"), min: 10, flex: 1 },
  ];
  const rows = [];
  for (const grp of getHelpEntries(p, t)) {
    rows.push({ tone: "dim", cells: { k: grp.group, d: "" } });
    for (const [k, d] of grp.items) rows.push({ cells: { k, d } });
  }
  const maxBody = Math.max(1, contentRows - 2);
  const tableH = Math.min(maxBody, rows.length + 1);
  const sel = clampIndex(modal && modal.focusIndex, rows.length);
  const body = tableLines(p, {
    width: inner,
    height: tableH,
    columns,
    rows,
    sel,
  });
  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, body.length + 2),
    title: modal.title || t("modal.help.title"),
    footer: posOf(rows.length, sel),
    lines: body,
    focused: true,
  });
}

function renderGenericModal(p, modal, cols, contentRows, t) {
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  let lines = [];
  if (Array.isArray(modal.lines)) lines = modal.lines.map((l) => String(l));
  else if (modal.message) lines = String(modal.message).split(/\r?\n/);
  lines.push(p.paint("muted", t("modal.generic.close")));
  const maxBody = Math.max(1, contentRows - 2);
  const visible = lines.slice(0, maxBody);
  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, visible.length + 2),
    title: modal.title || t("modal.generic.title"),
    footer: "",
    lines: visible,
    focused: true,
  });
}

function renderLanguageModal(p, t, modal, state, cols, contentRows) {
  const g = p.g;
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  const options =
    Array.isArray(modal && modal.options) && modal.options.length > 0
      ? modal.options
      : LANG_OPTIONS;
  const focusIndex = clampIndex(modal && modal.focusIndex, options.length);
  const currentLang =
    normalizeLang((modal && modal.currentLang) || t.lang) || "zh";

  const lines = [];
  options.forEach((opt, i) => {
    const o = opt || {};
    const focused = i === focusIndex;
    const cursor = focused ? g.cursor : " ";
    const radio = String(o.id) === currentLang ? g.on : g.off;
    const isCurrent = String(o.id) === currentLang;
    const badge = isCurrent ? ` ${t("langModal.activeBadge")}` : "";
    let line = `${cursor} ${i + 1}. ${radio} ${o.label || o.id || ""}  ${
      o.sublabel || ""
    }${badge}`;
    if (focused) line = p.paint("selected", line);
    lines.push(line);
  });
  lines.push(hr(p, inner));
  lines.push(p.paint("muted", t("langModal.note")));
  const hints = [
    ["↑/↓", t("hint.select"), 100],
    ["1/2", t("hint.quick"), 100],
    ["Enter", t("hint.apply"), 100],
    ["Esc", t("hint.cancel"), 100],
  ];
  lines.push(keyHints(p, hints, inner));

  const maxBody = Math.max(1, contentRows - 2);
  const visible = lines.slice(0, maxBody);
  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, visible.length + 2),
    title: t("langModal.title"),
    footer: "",
    lines: visible,
    focused: true,
  });
}

function renderThemeModal(p, t, modal, state, cols, contentRows) {
  const g = p.g;
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  const options =
    Array.isArray(modal && modal.options) && modal.options.length > 0
      ? modal.options
      : THEME_OPTIONS;
  const focusIndex = clampIndex(modal && modal.focusIndex, options.length);
  const savedTheme = String(
    (modal && (modal.savedTheme || modal.currentTheme)) ||
      (state && state.ui && state.ui.theme) ||
      "mono"
  );

  const lines = [];
  options.forEach((opt, i) => {
    const o = opt || {};
    const id = String(o.id || "");
    const focused = i === focusIndex;
    const cursor = focused ? g.cursor : " ";
    const isCurrent = id === savedTheme;
    const radio = isCurrent ? g.on : g.off;
    const label = o.labelKey ? t(o.labelKey) : o.label || id;
    const desc = o.descKey ? t(o.descKey) : o.desc || "";
    const badge = isCurrent ? ` ${t("themeModal.activeBadge")}` : "";
    let line = `${cursor} ${i + 1}. ${radio} ${label}  ${desc}${badge}`;
    if (focused) line = p.paint("selected", line);
    lines.push(line);
  });
  lines.push(hr(p, inner));
  const noColor =
    modal && modal.noColor !== undefined
      ? Boolean(modal.noColor)
      : Boolean(process.env && process.env.NO_COLOR);
  lines.push(p.paint("muted", t("themeModal.note")));
  if (noColor) lines.push(p.paint("warn", t("themeModal.noColorNote")));
  const hints = [
    ["↑/↓", t("hint.select"), 100],
    ["1/2/3", t("hint.quick"), 100],
    ["Enter", t("hint.apply"), 100],
    ["Esc", t("hint.cancel"), 100],
  ];
  lines.push(keyHints(p, hints, inner));

  const maxBody = Math.max(1, contentRows - 2);
  const visible = lines.slice(0, maxBody);
  return boxLines(p, {
    width: w,
    height: Math.min(contentRows, visible.length + 2),
    title: t("themeModal.title"),
    footer: "",
    lines: visible,
    focused: true,
  });
}

function computeSelectVisibleRows(totalItems, contentRows, defaultRows, useHeader) {
  const safeDefault =
    Number.isInteger(defaultRows) && defaultRows > 0 ? defaultRows : 7;
  const maxBoxH = contentRows >= 5 ? contentRows - 2 : contentRows;
  const borderLines = maxBoxH >= 3 ? 2 : 0;
  const headerLines = useHeader ? 1 : 0;
  const maxListRows = Math.max(1, maxBoxH - borderLines - headerLines);
  const adaptiveRows = Math.max(safeDefault, Math.floor(maxListRows * 0.45));
  const itemCap = Math.max(1, totalItems);
  return Math.max(1, Math.min(itemCap, maxListRows, adaptiveRows));
}

function renderSelectModal(p, modal, cols, contentRows, t) {
  const w = modalWidth(cols);
  const inner = Math.max(1, w - 4);
  const items = Array.isArray(modal.items) ? modal.items : [];
  const sel = clampIndex(modal.focusIndex, items.length);
  const maxBoxH = contentRows >= 5 ? contentRows - 2 : contentRows;
  const hasBorders = maxBoxH >= 3 && w >= 8;
  const useHeader = maxBoxH >= 4 && w >= 8;
  const defaultRows =
    Number.isInteger(modal.defaultRows) && modal.defaultRows > 0
      ? modal.defaultRows
      : 7;
  const dataRows = computeSelectVisibleRows(
    items.length,
    contentRows,
    defaultRows,
    useHeader
  );
  const tableH = dataRows + (useHeader ? 1 : 0);
  const borderLines = hasBorders ? 2 : 0;
  const boxH = Math.max(1, Math.min(maxBoxH, tableH + borderLines));
  const tableW = hasBorders ? inner : w;

  const hasBin = items.some((it) => it && it.bin);
  const columns = hasBin
    ? [
        { key: "key", title: t("modal.select.col.preset"), min: 9, flex: 1 },
        { key: "label", title: t("modal.select.col.name"), min: 10, flex: 2 },
        { key: "bin", title: t("modal.select.col.command"), min: 8, flex: 1 },
      ]
    : [
        { key: "key", title: t("modal.select.col.preset"), min: 10, flex: 1 },
        { key: "label", title: t("modal.select.col.name"), min: 12, flex: 2 },
      ];

  const rows = items.map((item) => {
    const it = item || {};
    const key = String(it.key || "");
    const label = it.labelKey ? t(it.labelKey) : String(it.label || key);
    const bin = String(it.bin || "");
    return {
      cells: hasBin ? { key, label, bin } : { key, label },
    };
  });

  const body =
    items.length === 0
      ? [align(p, t("modal.select.empty"), tableW, "center")]
      : tableLines(p, {
          width: tableW,
          height: Math.max(1, boxH - borderLines),
          columns,
          rows,
          sel,
          header: useHeader,
        });

  return boxLines(p, {
    width: w,
    height: boxH,
    title: modal.title || t("modal.select.title"),
    footer: posOf(items.length, sel),
    lines: body,
    focused: true,
  });
}

function renderModal(p, modal, cols, contentRows, tick, t, state) {
  if (!modal) return [];
  if (modal.type === "form") {
    return renderFormModal(p, modal, cols, contentRows, t);
  }
  if (modal.type === "select") {
    return renderSelectModal(p, modal, cols, contentRows, t);
  }
  if (modal.type === "probe") {
    return renderProbeModal(p, modal, cols, contentRows, tick, t);
  }
  if (modal.type === "confirm") {
    return renderConfirmModal(p, modal, cols, contentRows, t);
  }
  if (modal.type === "help") {
    return renderHelpModal(p, modal, cols, contentRows, t);
  }
  if (modal.type === "language") {
    return renderLanguageModal(p, t, modal, state, cols, contentRows);
  }
  if (modal.type === "theme") {
    return renderThemeModal(p, t, modal, state, cols, contentRows);
  }
  return renderGenericModal(p, modal, cols, contentRows, t);
}

// ---------------------------------------------------------------------------
// assembly
// ---------------------------------------------------------------------------

function renderTab(p, state, cfg, cols, contentRows, t) {
  if (contentRows <= 0) return [];
  const tab = state.activeTab || "platforms";
  if (tab === "trust") return renderTrust(p, state, cfg, cols, contentRows, t);
  if (tab === "models") return renderModels(p, state, cfg, cols, contentRows, t);
  if (tab === "profiles") return renderProfiles(p, state, cfg, cols, contentRows, t);
  return renderPlatforms(p, state, cfg, cols, contentRows, t);
}

function renderScreen(state, cols = 80, rows = 24, opts = {}) {
  const o = opts || {};
  const safeCols = Math.max(1, Math.floor(Number(cols) || 80));
  const safeRows = Math.max(1, Math.floor(Number(rows) || 24));
  const p = createPainter(
    typeof o.theme === "string" && o.theme !== "" ? o.theme : "mono",
    typeof o.glyphs === "string" && o.glyphs !== "" ? o.glyphs : "ascii",
    { colorDepth: o.colorDepth }
  );
  const tick = Number.isFinite(Number(o.tick)) ? Number(o.tick) : 0;
  const safeState = state || {};
  const lang =
    normalizeLang(o.lang || (safeState && safeState.ui && safeState.ui.lang)) || "zh";
  const translator = createTranslator(lang);
  const t = translator.t;
  t.lang = translator.lang;
  t.isZh = translator.isZh;
  t.isEn = translator.isEn;
  const cfg = safeState.mergedCfg || safeState.cfg || {};

  const headerLines = renderHeader(p, safeState, cfg, safeCols, safeRows, t);
  const footerLine = renderFooter(p, safeState, safeCols, t);
  const contentRows = Math.max(0, safeRows - headerLines.length - 1);

  let contentLines = padLines(
    renderTab(p, safeState, cfg, safeCols, contentRows, t),
    contentRows
  );
  if (safeState.modal && contentRows > 0) {
    const boxOut = renderModal(
      p,
      safeState.modal,
      safeCols,
      contentRows,
      tick,
      t,
      safeState
    );
    contentLines = overlay(p, contentLines, boxOut, safeCols, contentRows);
  }
  contentLines = padLines(contentLines, contentRows);

  let lines = [...headerLines, ...contentLines, footerLine];
  lines = lines.slice(0, safeRows);
  while (lines.length < safeRows) lines.push("");
  lines = lines.map((line) => fitLine(line, safeCols));
  return lines.join("\n");
}

module.exports = {
  stripAnsi,
  displayWidth,
  truncateWidth,
  padRightWidth,
  buildLanePreview,
  getHelpRowCount,
  renderScreen,
};
