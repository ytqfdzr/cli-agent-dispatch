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

// ---------------------------------------------------------------------------
// Nord palette: 256-color version (THEMES) + 24-bit TrueColor version
// (THEMES_TRUECOLOR). `mono` stays strictly color-free.
// ---------------------------------------------------------------------------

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
    selectedInactive: sgr("2;7", "22;27"),
    tabActive: sgr("1;7", "22;27"),
    tableHeader: sgr("4", "24"),
    border: sgr("2", "22"),
    borderFocus: sgr("1", "22"),
    badgeProject: ["", ""],
    badgeUser: ["", ""],
    badgePreset: ["", ""],
    badgeFw: ["", ""],
    tierFree: ["", ""],
    tierLow: ["", ""],
    tierMid: ["", ""],
    tierHigh: ["", ""],
  },
  dark: {
    title: sgr("1;38;5;110", "22;39"),
    accent: sgr("38;5;110", "39"),
    muted: sgr("38;5;103", "39"),
    dim: sgr("38;5;243", "39"),
    ok: sgr("38;5;108", "39"),
    warn: sgr("38;5;222", "39"),
    err: sgr("38;5;167", "39"),
    info: sgr("38;5;109", "39"),
    key: sgr("48;5;238;38;5;254", "49;39"),
    selected: sgr("48;5;24;38;5;255", "49;39"),
    selectedInactive: sgr("48;5;238;38;5;253", "49;39"),
    tabActive: sgr("1;48;5;67;38;5;255", "22;49;39"),
    tableHeader: sgr("1;4;38;5;146", "22;24;39"),
    border: sgr("38;5;240", "39"),
    borderFocus: sgr("1;38;5;110", "22;39"),
    badgeProject: sgr("38;5;139", "39"),
    badgeUser: sgr("38;5;108", "39"),
    badgePreset: sgr("38;5;110", "39"),
    badgeFw: sgr("38;5;103", "39"),
    tierFree: sgr("38;5;108", "39"),
    tierLow: sgr("38;5;109", "39"),
    tierMid: sgr("38;5;222", "39"),
    tierHigh: sgr("38;5;139", "39"),
  },
  light: {
    title: sgr("1;38;5;61", "22;39"),
    accent: sgr("38;5;67", "39"),
    muted: sgr("38;5;243", "39"),
    dim: sgr("38;5;246", "39"),
    ok: sgr("38;5;65", "39"),
    warn: sgr("38;5;130", "39"),
    err: sgr("38;5;131", "39"),
    info: sgr("38;5;66", "39"),
    key: sgr("48;5;253;38;5;236", "49;39"),
    selected: sgr("48;5;153;38;5;235", "49;39"),
    selectedInactive: sgr("48;5;254;38;5;238", "49;39"),
    tabActive: sgr("1;48;5;67;38;5;255", "22;49;39"),
    tableHeader: sgr("1;4;38;5;238", "22;24;39"),
    border: sgr("38;5;249", "39"),
    borderFocus: sgr("1;38;5;61", "22;39"),
    badgeProject: sgr("38;5;96", "39"),
    badgeUser: sgr("38;5;65", "39"),
    badgePreset: sgr("38;5;67", "39"),
    badgeFw: sgr("38;5;243", "39"),
    tierFree: sgr("38;5;65", "39"),
    tierLow: sgr("38;5;66", "39"),
    tierMid: sgr("38;5;130", "39"),
    tierHigh: sgr("38;5;96", "39"),
  },
};

const THEMES_TRUECOLOR = {
  dark: {
    title: sgr("1;38;2;136;192;208", "22;39"),
    accent: sgr("38;2;136;192;208", "39"),
    muted: sgr("38;2;123;136;161", "39"),
    dim: sgr("38;2;108;122;150", "39"),
    ok: sgr("38;2;163;190;140", "39"),
    warn: sgr("38;2;235;203;139", "39"),
    err: sgr("38;2;214;118;127", "39"),
    info: sgr("38;2;143;188;187", "39"),
    key: sgr("48;2;59;66;82;38;2;229;233;240", "49;39"),
    selected: sgr("48;2;53;75;102;38;2;236;239;244", "49;39"),
    selectedInactive: sgr("48;2;59;66;82;38;2;216;222;233", "49;39"),
    tabActive: sgr("1;48;2;94;129;172;38;2;236;239;244", "22;49;39"),
    tableHeader: sgr("1;4;38;2;168;183;204", "22;24;39"),
    border: sgr("38;2;76;86;106", "39"),
    borderFocus: sgr("1;38;2;136;192;208", "22;39"),
    badgeProject: sgr("38;2;180;142;173", "39"),
    badgeUser: sgr("38;2;163;190;140", "39"),
    badgePreset: sgr("38;2;129;161;193", "39"),
    badgeFw: sgr("38;2;123;136;161", "39"),
    tierFree: sgr("38;2;163;190;140", "39"),
    tierLow: sgr("38;2;143;188;187", "39"),
    tierMid: sgr("38;2;235;203;139", "39"),
    tierHigh: sgr("38;2;180;142;173", "39"),
  },
  light: {
    title: sgr("1;38;2;59;94;140", "22;39"),
    accent: sgr("38;2;76;111;156", "39"),
    muted: sgr("38;2;107;119;141", "39"),
    dim: sgr("38;2;136;147;168", "39"),
    ok: sgr("38;2;79;122;66", "39"),
    warn: sgr("38;2;154;106;30", "39"),
    err: sgr("38;2;176;65;78", "39"),
    info: sgr("38;2;61;122;128", "39"),
    key: sgr("48;2;216;222;233;38;2;46;52;64", "49;39"),
    selected: sgr("48;2;199;218;236;38;2;36;41;51", "49;39"),
    selectedInactive: sgr("48;2;225;230;239;38;2;59;66;82", "49;39"),
    tabActive: sgr("1;48;2;76;111;156;38;2;236;239;244", "22;49;39"),
    tableHeader: sgr("1;4;38;2;59;66;82", "22;24;39"),
    border: sgr("38;2;184;194;209", "39"),
    borderFocus: sgr("1;38;2;59;94;140", "22;39"),
    badgeProject: sgr("38;2;125;82;118", "39"),
    badgeUser: sgr("38;2;79;122;66", "39"),
    badgePreset: sgr("38;2;76;111;156", "39"),
    badgeFw: sgr("38;2;107;119;141", "39"),
    tierFree: sgr("38;2;79;122;66", "39"),
    tierLow: sgr("38;2;61;122;128", "39"),
    tierMid: sgr("38;2;154;106;30", "39"),
    tierHigh: sgr("38;2;125;82;118", "39"),
  },
};

const THEME_NAMES = ["mono", "dark", "light"];

// Display order for the runtime theme switcher modal.
const THEME_OPTIONS = [
  { id: "dark", labelKey: "themeModal.opt.dark.label", descKey: "themeModal.opt.dark.desc" },
  { id: "light", labelKey: "themeModal.opt.light.label", descKey: "themeModal.opt.light.desc" },
  { id: "mono", labelKey: "themeModal.opt.mono.label", descKey: "themeModal.opt.mono.desc" },
];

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
  { theme, glyphs, configTheme } = {},
  { env = process.env, stdout, platform } = {}
) {
  const e = env || {};
  const isNoColor = e.NO_COLOR !== undefined && e.NO_COLOR !== null && String(e.NO_COLOR) !== "";

  let capsCache = null;
  const getCaps = () => {
    if (!capsCache) capsCache = detectCapabilities({ env: e, stdout, platform });
    return capsCache;
  };

  let themeName = "mono";
  const explicitTheme = typeof theme === "string" && theme !== "" ? theme : null;
  const envTheme =
    typeof e.ROUTER_TUI_THEME === "string" && e.ROUTER_TUI_THEME !== ""
      ? e.ROUTER_TUI_THEME
      : null;
  const cfgTheme =
    typeof configTheme === "string" && configTheme !== "" ? configTheme : null;
  if (explicitTheme !== null) {
    // An explicit (even invalid) --theme never auto-detects: keep legacy fallback.
    if (THEME_NAMES.includes(explicitTheme)) themeName = explicitTheme;
  } else if (envTheme !== null && THEME_NAMES.includes(envTheme)) {
    themeName = envTheme;
  } else if (cfgTheme !== null && THEME_NAMES.includes(cfgTheme)) {
    themeName = cfgTheme;
  } else if (!isNoColor) {
    // No explicit theme, no valid env/config theme: auto-enable colors when
    // the terminal supports at least 256 colors.
    const caps = getCaps();
    if (Number.isFinite(caps.colorDepth) && caps.colorDepth >= 8) themeName = "dark";
  }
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
    const caps = getCaps();
    glyphsName = caps.unicode ? "unicode" : "ascii";
  }

  return { theme: themeName, glyphs: glyphsName };
}

function createPainter(themeName = "mono", glyphsName = "ascii", opts = {}) {
  const o = opts || {};
  const tName = THEME_NAMES.includes(themeName) ? themeName : "mono";
  const gName = glyphsName === "unicode" || glyphsName === "ascii" ? glyphsName : "ascii";
  const depth = Number(o.colorDepth);
  const useTrueColor =
    tName !== "mono" && Number.isFinite(depth) && depth >= 24 && Boolean(THEMES_TRUECOLOR[tName]);
  const palette = useTrueColor ? THEMES_TRUECOLOR[tName] : THEMES[tName];
  const colorMode = tName === "mono" ? "mono" : useTrueColor ? "truecolor" : "256";
  const g = GLYPHS[gName];

  const wrap = (open, text) => {
    const s = text == null ? "" : String(text);
    if (!open) return s;
    return open + s.split("\x1b[0m").join("\x1b[0m" + open) + "\x1b[0m";
  };

  const painter = {
    themeName: tName,
    glyphsName: gName,
    colorMode,
    g,
    hasToken(token) {
      return Object.prototype.hasOwnProperty.call(palette, token);
    },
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
  THEMES_TRUECOLOR,
  THEME_NAMES,
  THEME_OPTIONS,
  detectCapabilities,
  resolveUiOptions,
  createPainter,
};
