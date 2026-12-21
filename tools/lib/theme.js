"use strict";

function unicodeRank(n) {
  return n <= 10 ? "①②③④⑤⑥⑦⑧⑨⑩"[n - 1] : "#" + n;
}

function asciiRank(n) {
  return "#" + n;
}

const GLYPHS = {
  unicode: {
    tl: "╭",
    tr: "╮",
    bl: "╰",
    br: "╯",
    h: "─",
    v: "│",
    teeL: "├",
    teeR: "┤",
    cursor: "▸",
    on: "●",
    off: "○",
    check: "☑",
    uncheck: "☐",
    na: "⊘",
    scrollThumb: "█",
    scrollTrack: "░",
    arrow: "→",
    star: "★",
    ellipsis: "…",
    barFull: "█",
    barEmpty: "░",
    okIcon: "✓",
    warnIcon: "!",
    errIcon: "✗",
    cooldown: "◷",
    spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
    rank: unicodeRank,
  },
  ascii: {
    tl: "+",
    tr: "+",
    bl: "+",
    br: "+",
    h: "-",
    v: "|",
    teeL: "+",
    teeR: "+",
    cursor: ">",
    on: "*",
    off: "o",
    check: "[x]",
    uncheck: "[ ]",
    na: "[-]",
    scrollThumb: "#",
    scrollTrack: ":",
    arrow: "->",
    star: "*",
    ellipsis: "~",
    barFull: "#",
    barEmpty: ".",
    okIcon: "+",
    warnIcon: "!",
    errIcon: "x",
    cooldown: "~",
    spinner: ["-", "\\", "|", "/"],
    rank: asciiRank,
  },
};

function sgr(open, close) {
  return ["\x1b[" + open + "m", "\x1b[" + close + "m"];
}

const THEMES = {
  mono: {
    title: sgr("1", "22"),
    accent: sgr("1", "22"),
    muted: sgr("2", "22"),
    dim: sgr("2", "22"),
    ok: ["", ""],
    warn: sgr("1", "22"),
    err: sgr("1", "22"),
    info: ["", ""],
    key: sgr("7", "27"),
    selected: sgr("7", "27"),
    border: sgr("2", "22"),
    borderFocus: sgr("1", "22"),
    badgeProject: ["", ""],
    badgeUser: ["", ""],
    badgePreset: ["", ""],
    badgeFw: ["", ""],
  },
  dark: {
    title: sgr("1;36", "22;39"),
    accent: sgr("36", "39"),
    muted: sgr("90", "39"),
    dim: sgr("90", "39"),
    ok: sgr("32", "39"),
    warn: sgr("33", "39"),
    err: sgr("31", "39"),
    info: sgr("34", "39"),
    key: sgr("7", "27"),
    selected: sgr("7", "27"),
    border: sgr("90", "39"),
    borderFocus: sgr("1;36", "22;39"),
    badgeProject: sgr("35", "39"),
    badgeUser: sgr("32", "39"),
    badgePreset: sgr("36", "39"),
    badgeFw: sgr("90", "39"),
  },
  light: {
    title: sgr("1;34", "22;39"),
    accent: sgr("34", "39"),
    muted: sgr("2", "22"),
    dim: sgr("2", "22"),
    ok: sgr("32", "39"),
    warn: sgr("33", "39"),
    err: sgr("31", "39"),
    info: sgr("34", "39"),
    key: sgr("7", "27"),
    selected: sgr("7", "27"),
    border: sgr("2", "22"),
    borderFocus: sgr("1;34", "22;39"),
    badgeProject: sgr("35", "39"),
    badgeUser: sgr("32", "39"),
    badgePreset: sgr("34", "39"),
    badgeFw: sgr("2", "22"),
  },
};

const THEME_NAMES = ["mono", "dark", "light"];

function detectCapabilities({
  env = process.env,
  stdout = process.stdout,
  platform = process.platform,
} = {}) {
  const e = env || {};
  let colorDepth = 1;
  if (e.NO_COLOR !== undefined && e.NO_COLOR !== null && String(e.NO_COLOR) !== "") {
    colorDepth = 1;
  } else {
    try {
      const depth =
        stdout && typeof stdout.getColorDepth === "function"
          ? stdout.getColorDepth()
          : undefined;
      colorDepth = Number.isFinite(depth) ? depth : 1;
    } catch {
      colorDepth = 1;
    }
  }

  const term = String(e.TERM || "");
  const termProgram = String(e.TERM_PROGRAM || "");
  const locale = String(e.LC_ALL || e.LC_CTYPE || e.LANG || "");
  const unicode = Boolean(
    (e.WT_SESSION !== undefined && e.WT_SESSION !== null && String(e.WT_SESSION) !== "") ||
      ["vscode", "iTerm.app", "WezTerm", "Apple_Terminal"].includes(termProgram) ||
      /kitty|alacritty|xterm-256color|tmux-256color|screen-256color/.test(term) ||
      (platform !== "win32" && /UTF-?8/i.test(locale))
  );

  return { colorDepth, unicode };
}

function resolveUiOptions(
  { theme, glyphs } = {},
  { env = process.env, stdout, platform } = {}
) {
  const e = env || {};
  const isNoColor = e.NO_COLOR !== undefined && e.NO_COLOR !== null && String(e.NO_COLOR) !== "";

  let themeName = "mono";
  const explicitTheme = typeof theme === "string" && theme !== "" ? theme : null;
  const envTheme =
    typeof e.ROUTER_TUI_THEME === "string" && e.ROUTER_TUI_THEME !== ""
      ? e.ROUTER_TUI_THEME
      : null;
  const rawTheme = explicitTheme !== null ? explicitTheme : envTheme;
  if (rawTheme && THEME_NAMES.includes(rawTheme)) themeName = rawTheme;
  if (isNoColor) themeName = "mono";

  let glyphsName = null;
  const explicitGlyphs = glyphs === "ascii" || glyphs === "unicode" ? glyphs : null;
  const envGlyphs =
    e.ROUTER_TUI_GLYPHS === "ascii" || e.ROUTER_TUI_GLYPHS === "unicode"
      ? e.ROUTER_TUI_GLYPHS
      : null;
  if (explicitGlyphs) glyphsName = explicitGlyphs;
  else if (envGlyphs) glyphsName = envGlyphs;
  else {
    const caps = detectCapabilities({ env: e, stdout, platform });
    glyphsName = caps.unicode ? "unicode" : "ascii";
  }

  return { theme: themeName, glyphs: glyphsName };
}

function createPainter(themeName = "mono", glyphsName = "ascii") {
  const tName = THEME_NAMES.includes(themeName) ? themeName : "mono";
  const gName = glyphsName === "unicode" || glyphsName === "ascii" ? glyphsName : "ascii";
  const palette = THEMES[tName];
  const g = GLYPHS[gName];

  const wrap = (open, text) => {
    const s = text == null ? "" : String(text);
    if (!open) return s;
    return open + s.split("\x1b[0m").join("\x1b[0m" + open) + "\x1b[0m";
  };

  const painter = {
    themeName: tName,
    glyphsName: gName,
    g,
    paint(token, text) {
      const pair = palette[token];
      if (!pair) return text == null ? "" : String(text);
      return wrap(pair[0], text);
    },
    bold(text) {
      return wrap("\x1b[1m", text);
    },
    dim(text) {
      return wrap("\x1b[2m", text);
    },
    inverse(text) {
      return wrap("\x1b[7m", text);
    },
    underline(text) {
      return wrap("\x1b[4m", text);
    },
  };
  return painter;
}

module.exports = {
  GLYPHS,
  THEMES,
  THEME_NAMES,
  detectCapabilities,
  resolveUiOptions,
  createPainter,
};
