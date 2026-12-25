"use strict";

const {
  stripAnsi,
  displayWidth,
  sliceWidth,
  ellipsize,
  alignWidth,
} = require("./text-width.js");

function toInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.floor(n);
}

function glyphOf(p, key, fallback) {
  const g = p && p.g;
  const v = g ? g[key] : undefined;
  return v == null ? fallback : v;
}

function padTo(str, width) {
  const w = displayWidth(str);
  if (w >= width) return str;
  return str + " ".repeat(width - w);
}

function normalizeLine(line, width, glyph) {
  const w = displayWidth(stripAnsi(line));
  if (w === width) return line;
  if (w < width) return line + " ".repeat(width - w);
  return alignWidth(line, width, "left", glyph);
}

function box(p, options = {}) {
  const opts = options || {};
  const width = toInt(opts.width);
  if (width < 4) return [];

  const heightSpecified = opts.height !== undefined && opts.height !== null;
  let height = 0;
  if (heightSpecified) {
    if (!Number.isFinite(Number(opts.height))) return [];
    height = toInt(opts.height);
    if (height <= 0) return [];
  }

  const g = p.g;
  const glyph = glyphOf(p, "ellipsis", "…");
  const borderTok = opts.focused ? "borderFocus" : "border";
  const h = g.h;
  const v = g.v;

  let top;
  const title = opts.title == null ? "" : String(opts.title);
  const maxTitle = width - 5;
  if (title && maxTitle > 0) {
    const t = ellipsize(title, maxTitle, glyph);
    const tw = displayWidth(t);
    const rem = Math.max(0, width - 5 - tw);
    top =
      p.paint(borderTok, g.tl + h + " ") +
      p.paint("title", t) +
      p.paint(borderTok, " " + h.repeat(rem) + g.tr);
  } else {
    top = p.paint(borderTok, g.tl + h.repeat(width - 2) + g.tr);
  }

  if (heightSpecified && height === 1) return [top];

  const rawLines = Array.isArray(opts.lines) ? opts.lines : [];
  const bodyCount = heightSpecified ? Math.max(0, height - 2) : rawLines.length;
  const body = [];
  for (let i = 0; i < bodyCount; i++) {
    const raw = i < rawLines.length ? rawLines[i] : "";
    const content = alignWidth(raw == null ? "" : String(raw), width - 4, "left", glyph);
    body.push(p.paint(borderTok, v) + " " + content + " " + p.paint(borderTok, v));
  }

  let bottom;
  const footer = opts.footer == null ? "" : String(opts.footer);
  if (footer && width - 4 > 0) {
    const f = ellipsize(footer, width - 4, glyph);
    const fw = displayWidth(f);
    const hLeft = Math.max(0, width - 4 - fw);
    bottom = p.paint(
      borderTok,
      g.bl + h.repeat(hLeft) + " " + f + " " + g.br
    );
  } else {
    bottom = p.paint(borderTok, g.bl + h.repeat(width - 2) + g.br);
  }

  return [top, ...body, bottom];
}

function columnMin(c) {
  const m = c && c.min !== undefined ? toInt(c.min) : 3;
  return Math.max(0, m);
}

function columnFlex(c) {
  const f = c ? Number(c.flex) : 0;
  return Number.isFinite(f) && f > 0 ? f : 0;
}

function columnMax(c) {
  if (!c || c.max === undefined || c.max === null) return null;
  const m = Number(c.max);
  if (!Number.isFinite(m)) return null;
  return Math.max(0, Math.floor(m));
}

function cellText(row, key) {
  const cellsObj = row && row.cells && typeof row.cells === "object" ? row.cells : {};
  const raw = cellsObj[key];
  return raw == null ? "" : String(raw);
}

// Natural (content-driven) width of every column: title + ALL rows (not only the
// visible ones, so widths stay stable while scrolling), capped by `max` and
// floored by `min`.
function columnNaturals(columns, rows) {
  const cols = Array.isArray(columns) ? columns : [];
  const rowList = Array.isArray(rows) ? rows : [];
  return cols.map((c) => {
    const title = c && c.title != null ? String(c.title) : "";
    let w = displayWidth(stripAnsi(title));
    for (const row of rowList) {
      const cw = displayWidth(stripAnsi(cellText(row, c ? c.key : undefined)));
      if (cw > w) w = cw;
    }
    const max = columnMax(c);
    if (max !== null) w = Math.min(w, max);
    return Math.max(w, columnMin(c));
  });
}

function tableNaturalWidth(columns, rows) {
  return columnNaturals(columns, rows).reduce((a, b) => a + b, 0);
}

function distributeExtra(widths, extra, flexes, ncols) {
  if (extra <= 0) return;
  const flexSum = flexes.reduce((a, b) => a + b, 0);
  if (flexSum > 0) {
    let used = 0;
    for (let i = 0; i < ncols; i++) {
      if (flexes[i] > 0) {
        const share = Math.floor((extra * flexes[i]) / flexSum);
        widths[i] += share;
        used += share;
      }
    }
    let rem = extra - used;
    let i = 0;
    let guard = 0;
    while (rem > 0 && guard < extra + ncols + 10) {
      if (flexes[i % ncols] > 0) {
        widths[i % ncols] += 1;
        rem -= 1;
      }
      i += 1;
      guard += 1;
    }
  } else {
    widths[ncols - 1] += extra;
  }
}

function tabBar(p, tabs, activeId, width) {
  const target = toInt(width);
  if (target <= 0) return "";
  const list = Array.isArray(tabs) ? tabs : [];
  const glyph = glyphOf(p, "ellipsis", "…");
  const activeToken =
    p && typeof p.hasToken === "function" && p.hasToken("tabActive")
      ? "tabActive"
      : "selected";

  const build = (useShort) =>
    list
      .map((t) => {
        let raw;
        if (useShort) {
          raw = t && t.short != null && t.short !== "" ? t.short : t && t.label;
        } else {
          raw = t && t.label;
        }
        const label = String(raw == null ? "" : raw);
        const core = ` ${label} `;
        return t && t.id === activeId
          ? p.paint(activeToken, core)
          : p.paint("muted", core);
      })
      .join(" ");

  let out = build(false);
  if (displayWidth(out) > target) out = build(true);
  if (displayWidth(out) > target) out = ellipsize(out, target, glyph);
  return padTo(out, target);
}

function table(p, options = {}) {
  const opts = options || {};
  const width = toInt(opts.width);
  const height = toInt(opts.height);
  if (
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(Number(opts.width)) ||
    !Number.isFinite(Number(opts.height))
  ) {
    return [];
  }

  const columns = Array.isArray(opts.columns) ? opts.columns : [];
  const rows = Array.isArray(opts.rows) ? opts.rows : [];
  const g = p.g;
  const glyph = glyphOf(p, "ellipsis", "…");
  const ncols = columns.length;
  if (ncols === 0) {
    return Array.from({ length: height }, () => " ".repeat(width));
  }

  const useHeader = opts.header !== false;
  const headerLines = useHeader ? 1 : 0;
  const dataView = Math.max(0, height - headerLines);
  const totalRows = rows.length;
  const useSb = opts.scrollbar !== false && dataView > 0 && totalRows > dataView;

  const cursorGlyph = glyphOf(p, "cursor", ">");
  const prefixW = Math.max(1, displayWidth(cursorGlyph));
  const sepCount = Math.max(0, ncols - 1);
  const sbReserve = useSb ? 1 : 0;
  const avail = Math.max(0, width - prefixW - sepCount - sbReserve);

  const mins = columns.map((c) => columnMin(c));
  const sumMins = mins.reduce((a, b) => a + b, 0);
  const flexes = columns.map((c) => columnFlex(c));
  const autoWidth = opts.autoWidth === true;
  let widths;
  if (autoWidth) {
    const naturals = columnNaturals(columns, rows);
    const sumNat = naturals.reduce((a, b) => a + b, 0);
    if (sumNat <= avail) {
      widths = naturals.slice();
      distributeExtra(widths, avail - sumNat, flexes, ncols);
    } else if (sumMins <= avail) {
      widths = naturals.slice();
      let over = sumNat - avail;
      const flexIdx = [];
      const restIdx = [];
      for (let i = 0; i < ncols; i++) {
        if (flexes[i] > 0) flexIdx.push(i);
        else restIdx.push(i);
      }
      const shrink = (idxs) => {
        while (over > 0) {
          let best = -1;
          let bestSlack = 0;
          let bestFlex = -1;
          for (const i of idxs) {
            const slack = widths[i] - mins[i];
            if (slack <= 0) continue;
            if (slack > bestSlack || (slack === bestSlack && flexes[i] > bestFlex)) {
              best = i;
              bestSlack = slack;
              bestFlex = flexes[i];
            }
          }
          if (best < 0) break;
          widths[best] -= 1;
          over -= 1;
        }
      };
      shrink(flexIdx);
      shrink(restIdx);
    } else if (sumMins > 0) {
      widths = mins.map((m) => Math.floor((m * avail) / sumMins));
      let rem = avail - widths.reduce((a, b) => a + b, 0);
      let i = ncols - 1;
      while (rem > 0) {
        widths[((i % ncols) + ncols) % ncols] += 1;
        rem -= 1;
        i -= 1;
      }
    } else {
      widths = mins.map(() => 0);
    }
  } else if (sumMins <= avail) {
    widths = mins.slice();
    distributeExtra(widths, avail - sumMins, flexes, ncols);
  } else if (sumMins > 0) {
    widths = mins.map((m) => Math.floor((m * avail) / sumMins));
    let rem = avail - widths.reduce((a, b) => a + b, 0);
    let i = ncols - 1;
    while (rem > 0) {
      widths[((i % ncols) + ncols) % ncols] += 1;
      rem -= 1;
      i -= 1;
    }
  } else {
    widths = mins.map(() => 0);
  }

  const colAlign = columns.map((c) => {
    const a = c && c.align;
    return a === "right" || a === "center" ? a : "left";
  });

  const selNum = Number(opts.sel);
  const sel = Number.isFinite(selNum) ? Math.floor(selNum) : -1;
  const view = dataView;
  const maxStart = Math.max(0, totalRows - view);
  let start = 0;
  if (view > 0) {
    start = Math.min(Math.max(0, sel - Math.floor(view / 2)), maxStart);
  }

  const sbLines = useSb ? scrollbar(p, totalRows, start, view, view) : null;
  const out = [];

  if (useHeader) {
    const cells = columns.map((c, i) => {
      const raw = c && c.title != null ? c.title : "";
      return alignWidth(String(raw), widths[i], colAlign[i], glyph);
    });
    const plain =
      " ".repeat(prefixW) + cells.join(" ") + (useSb ? " " : "");
    const hasTableHeader =
      p && typeof p.hasToken === "function" && p.hasToken("tableHeader");
    const styled = hasTableHeader
      ? p.paint("tableHeader", plain)
      : p.underline(p.paint("muted", plain));
    out.push(normalizeLine(styled, width, glyph));
  }

  const toneTokens = { dim: "dim", err: "err", warn: "warn", ok: "ok" };
  for (let r = 0; r < view; r++) {
    const idx = start + r;
    if (idx < 0 || idx >= totalRows) {
      out.push(" ".repeat(width));
      continue;
    }
    const row = rows[idx] || {};
    const cellsObj =
      row.cells && typeof row.cells === "object" ? row.cells : {};
    const isSel = idx === sel;
    const rowFocused = opts.focused !== false;
    const cellTexts = columns.map((c, i) => {
      const raw = c ? cellsObj[c.key] : undefined;
      return alignWidth(
        raw == null ? "" : String(raw),
        widths[i],
        colAlign[i],
        glyph
      );
    });
    const prefix = isSel ? cursorGlyph : " ".repeat(prefixW);
    const mainPlain = prefix + cellTexts.join(" ");
    let mainStyled;
    if (isSel) {
      // Selected row always wins over row.tone (e.g. dim on disabled rows) so the
      // selection bar stays readable; unfocused panes use a softer token.
      let selToken = "selected";
      if (!rowFocused) {
        selToken =
          p && typeof p.hasToken === "function" && p.hasToken("selectedInactive")
            ? "selectedInactive"
            : "muted";
      }
      mainStyled = p.paint(selToken, mainPlain);
    } else if (row.tone && toneTokens[row.tone]) {
      mainStyled = p.paint(toneTokens[row.tone], mainPlain);
    } else {
      mainStyled = mainPlain;
    }
    let line = mainStyled;
    if (useSb) line += (sbLines && sbLines[r]) || " ";
    out.push(normalizeLine(line, width, glyph));
  }

  return out;
}

function keyHints(p, items, width) {
  const target = toInt(width);
  if (target <= 0) return "";
  const list = (Array.isArray(items) ? items : []).map((it, index) => {
    const arr = Array.isArray(it) ? it : [];
    const key = arr[0] == null ? "" : String(arr[0]);
    const label = arr[1] == null ? "" : String(arr[1]);
    const pn = Number(arr[2]);
    const priority = arr.length > 2 && Number.isFinite(pn) ? pn : 0;
    return {
      index,
      priority,
      text:
        p.paint("key", " " + key + " ") +
        " " +
        p.paint("muted", label),
    };
  });
  const join = (ls) => ls.map((x) => x.text).join("  ");
  while (list.length > 0 && displayWidth(join(list)) > target) {
    let dropIdx = 0;
    for (let i = 1; i < list.length; i++) {
      const cur = list[i];
      const best = list[dropIdx];
      if (
        cur.priority < best.priority ||
        (cur.priority === best.priority && cur.index > best.index)
      ) {
        dropIdx = i;
      }
    }
    list.splice(dropIdx, 1);
  }
  return padTo(join(list), target);
}

function badge(p, text, tone) {
  return p.paint(tone, text == null ? "" : String(text));
}

function scrollbar(p, total, start, view, height) {
  const hgt = toInt(height);
  if (hgt <= 0) return [];
  const totalNum = Number(total);
  const viewNum = Number(view);
  const startNum = Number(start);
  const t = Number.isFinite(totalNum) ? Math.max(0, totalNum) : 0;
  const vw = Number.isFinite(viewNum) ? Math.max(0, viewNum) : 0;
  const st = Number.isFinite(startNum) ? startNum : 0;
  if (t <= vw) return Array.from({ length: hgt }, () => " ");

  const thumbLen = Math.min(
    hgt,
    Math.max(1, Math.round((hgt * vw) / t))
  );
  const denom = t - vw;
  const ratio = denom > 0 ? Math.min(1, Math.max(0, st / denom)) : 0;
  const maxStart = hgt - thumbLen;
  const thumbStart = Math.round(ratio * maxStart);
  const thumbGlyph = glyphOf(p, "scrollThumb", "#");
  const trackGlyph = glyphOf(p, "scrollTrack", ":");
  const out = [];
  for (let i = 0; i < hgt; i++) {
    if (i >= thumbStart && i < thumbStart + thumbLen) {
      out.push(p.paint("accent", thumbGlyph));
    } else {
      out.push(p.paint("muted", trackGlyph));
    }
  }
  return out;
}

function overlay(p, baseLines, boxLines, cols, rows) {
  const c = toInt(cols);
  const r = toInt(rows);
  if (c <= 0 || r <= 0) return [];
  const base = Array.isArray(baseLines) ? baseLines : [];
  const boxIn = Array.isArray(boxLines) ? boxLines : [];
  const glyph = glyphOf(p, "ellipsis", "…");

  const bgPlain = [];
  for (let i = 0; i < r; i++) {
    const raw = i < base.length ? base[i] : "";
    bgPlain.push(sliceWidth(stripAnsi(raw == null ? "" : raw), 0, c));
  }

  let boxW = 0;
  for (const l of boxIn) {
    boxW = Math.max(boxW, displayWidth(stripAnsi(l == null ? "" : l)));
  }
  let boxH = Math.min(boxIn.length, r);
  if (boxW > c) boxW = c;

  if (boxIn.length === 0 || boxW <= 0) {
    return bgPlain.map((bg) => p.dim(bg));
  }

  const fittedBox = [];
  for (let i = 0; i < boxH; i++) {
    const line = boxIn[i] == null ? "" : String(boxIn[i]);
    fittedBox.push(alignWidth(line, boxW, "left", glyph));
  }

  const x = Math.max(0, Math.floor((c - boxW) / 2));
  const y = Math.max(0, Math.floor((r - boxH) / 2));
  const out = [];
  for (let i = 0; i < r; i++) {
    const bg = bgPlain[i];
    if (i >= y && i < y + boxH) {
      const boxLine = fittedBox[i - y];
      const left = sliceWidth(bg, 0, x);
      const right = sliceWidth(bg, x + boxW, c);
      out.push(p.dim(left) + boxLine + p.dim(right));
    } else {
      out.push(p.dim(bg));
    }
  }
  return out;
}

function progress(p, ratio, width) {
  const w = toInt(width);
  if (w <= 0) return "";
  let r = Number(ratio);
  if (!Number.isFinite(r)) r = 0;
  r = Math.min(1, Math.max(0, r));
  const filled = Math.min(w, Math.max(0, Math.round(r * w)));
  const fullGlyph = glyphOf(p, "barFull", "#");
  const emptyGlyph = glyphOf(p, "barEmpty", ".");
  return (
    p.paint("accent", fullGlyph.repeat(filled)) +
    p.paint("muted", emptyGlyph.repeat(w - filled))
  );
}

function spinnerFrame(p, tick) {
  const frames =
    p && p.g && Array.isArray(p.g.spinner) ? p.g.spinner : [];
  const n = frames.length;
  if (n === 0) return "";
  let t = Number(tick);
  if (!Number.isFinite(t)) t = 0;
  t = Math.trunc(t);
  const idx = ((t % n) + n) % n;
  return frames[idx];
}

function hr(p, width, label = "") {
  const w = toInt(width);
  if (w <= 0) return "";
  const g = p.g;
  const h = g.h;
  const glyph = glyphOf(p, "ellipsis", "…");
  const txt = label == null ? "" : String(label);
  let plain;
  if (txt && w > 4) {
    const t = ellipsize(txt, w - 4, glyph);
    const tw = displayWidth(t);
    const rem = Math.max(0, w - 4 - tw);
    plain = h + h + " " + t + " " + h.repeat(rem);
  } else {
    plain = h.repeat(w);
  }
  const styled = p.paint("border", plain);
  return normalizeLine(styled, w, glyph);
}

module.exports = {
  box,
  tabBar,
  table,
  tableNaturalWidth,
  keyHints,
  badge,
  scrollbar,
  overlay,
  progress,
  spinnerFrame,
  hr,
};
