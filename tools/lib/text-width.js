"use strict";

const ANSI_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const COMBINING_RE = /[\p{Mn}\p{Me}\p{Cf}]/u;

function stripAnsi(str) {
  return String(str == null ? "" : str).replace(ANSI_RE, "");
}

function isZeroWidth(cp, ch) {
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff) return true;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true;
  try {
    return COMBINING_RE.test(ch);
  } catch {
    return false;
  }
}

function isWide(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2329 && cp <= 0x232a) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  );
}

function charWidth(ch) {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (isZeroWidth(cp, ch)) return 0;
  return isWide(cp) ? 2 : 1;
}

function displayWidth(str) {
  const plain = stripAnsi(str);
  let width = 0;
  for (const ch of plain) width += charWidth(ch);
  return width;
}

function truncateWidth(str, maxWidth) {
  const raw = String(str == null ? "" : str);
  const limit = Math.max(0, Math.floor(Number(maxWidth) || 0));
  if (limit <= 0) return "";
  let out = "";
  let width = 0;
  let usedAnsi = false;
  let stopped = false;
  ANSI_RE.lastIndex = 0;
  let lastIndex = 0;
  const pushSegment = (segment) => {
    if (stopped) return;
    for (const ch of segment) {
      const w = charWidth(ch);
      if (width + w > limit) {
        stopped = true;
        return;
      }
      out += ch;
      width += w;
    }
  };
  for (const match of raw.matchAll(ANSI_RE)) {
    const idx = match.index;
    pushSegment(raw.slice(lastIndex, idx));
    if (stopped) break;
    out += match[0];
    usedAnsi = true;
    lastIndex = idx + match[0].length;
  }
  if (!stopped) pushSegment(raw.slice(lastIndex));
  if (stopped && usedAnsi) out += "\x1b[0m";
  return out;
}

function padRightWidth(str, width) {
  const target = Math.max(0, Math.floor(Number(width) || 0));
  if (target <= 0) return "";
  const fitted = truncateWidth(str, target);
  const w = displayWidth(fitted);
  if (w >= target) return fitted;
  return fitted + " ".repeat(target - w);
}

function sliceWidth(plainStr, start, end) {
  const s = stripAnsi(String(plainStr == null ? "" : plainStr));
  const a = Math.max(0, Math.floor(Number(start) || 0));
  const b = Math.max(a, Math.floor(Number(end) || 0));
  const target = b - a;
  if (target <= 0) return "";
  let out = "";
  let col = 0;
  for (const ch of s) {
    const w = charWidth(ch);
    if (w === 0) continue;
    const startCol = col;
    const endCol = col + w;
    col = endCol;
    if (endCol <= a) continue;
    if (startCol >= b) break;
    if (startCol >= a && endCol <= b) {
      out += ch;
    } else {
      // A wide character crosses a boundary: fill its overlapping columns with spaces.
      const from = Math.max(startCol, a);
      const to = Math.min(endCol, b);
      out += " ".repeat(to - from);
    }
  }
  const current = displayWidth(out);
  if (current < target) out += " ".repeat(target - current);
  return out;
}

function ellipsize(str, width, glyph = "…") {
  const raw = String(str == null ? "" : str);
  const target = Math.floor(Number(width) || 0);
  if (target <= 0) return "";
  if (displayWidth(raw) <= target) return raw;
  const g = String(glyph == null ? "" : glyph);
  const gw = displayWidth(g);
  if (target <= gw) return truncateWidth(g, target);
  const head = truncateWidth(raw, target - gw);
  return head + g;
}

function alignWidth(str, width, align = "left", glyph = "…") {
  const target = Math.floor(Number(width) || 0);
  if (target <= 0) return "";
  const fitted = ellipsize(str, target, glyph);
  const w = displayWidth(fitted);
  const pad = target - w;
  if (pad <= 0) return fitted;
  if (align === "right") return " ".repeat(pad) + fitted;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    return " ".repeat(left) + fitted + " ".repeat(pad - left);
  }
  return fitted + " ".repeat(pad);
}

module.exports = {
  ANSI_RE,
  stripAnsi,
  charWidth,
  displayWidth,
  truncateWidth,
  padRightWidth,
  sliceWidth,
  ellipsize,
  alignWidth,
};
