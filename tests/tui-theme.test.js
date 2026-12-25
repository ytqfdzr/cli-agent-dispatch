"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const tw = require("../tools/lib/text-width.js");
const theme = require("../tools/lib/theme.js");
const widgets = require("../tools/lib/widgets.js");

const {
  stripAnsi,
  charWidth,
  displayWidth,
  truncateWidth,
  padRightWidth,
  sliceWidth,
  ellipsize,
  alignWidth,
} = tw;
const {
  GLYPHS,
  THEMES,
  THEME_NAMES,
  detectCapabilities,
  resolveUiOptions,
  createPainter,
} = theme;
const {
  box,
  tabBar,
  table,
  keyHints,
  badge,
  scrollbar,
  overlay,
  progress,
  spinnerFrame,
  hr,
} = widgets;

const TOKENS = [
  "title",
  "accent",
  "muted",
  "dim",
  "ok",
  "warn",
  "err",
  "info",
  "key",
  "selected",
  "border",
  "borderFocus",
  "badgeProject",
  "badgeUser",
  "badgePreset",
  "badgeFw",
];
const GLYPH_KEYS = [
  "tl",
  "tr",
  "bl",
  "br",
  "h",
  "v",
  "teeL",
  "teeR",
  "cursor",
  "on",
  "off",
  "check",
  "uncheck",
  "na",
  "scrollThumb",
  "scrollTrack",
  "arrow",
  "star",
  "ellipsis",
  "barFull",
  "barEmpty",
  "okIcon",
  "warnIcon",
  "errIcon",
  "cooldown",
  "spinner",
  "rank",
];
const COLOR_RE = /\x1b\[(3\d|4\d|9\d|10\d)(;|m)/;
const PAINTERS = [];
for (const themeName of THEME_NAMES) {
  for (const glyphsName of ["unicode", "ascii"]) {
    PAINTERS.push({ themeName, glyphsName, p: createPainter(themeName, glyphsName) });
  }
}

test("text-width exports the migrated and new helpers", () => {
  assert.deepEqual(Object.keys(tw).sort(), [
    "ANSI_RE",
    "alignWidth",
    "charWidth",
    "displayWidth",
    "ellipsize",
    "padRightWidth",
    "sliceWidth",
    "stripAnsi",
    "truncateWidth",
  ]);
  assert.equal(charWidth("a"), 1);
  assert.equal(charWidth("中"), 2);
  assert.equal(charWidth("⏳"), 1);
  assert.equal(displayWidth("a中"), 3);
  assert.equal(stripAnsi("\x1b[31m中\x1b[0m"), "中");
  assert.equal(truncateWidth("中文ABC", 5), "中文A");
  assert.equal(padRightWidth("中文", 6), "中文  ");
});

test("sliceWidth slices plain text by display columns and pads crossing wide chars", () => {
  assert.equal(sliceWidth("中文字符", 0, 4), "中文");
  assert.equal(displayWidth(sliceWidth("中文字符", 0, 4)), 4);
  assert.equal(sliceWidth("中文abc", 1, 5), " 文a");
  assert.equal(displayWidth(sliceWidth("中文abc", 1, 5)), 4);
  assert.equal(sliceWidth("中文", 1, 3), "  ");
  assert.equal(displayWidth(sliceWidth("中文", 1, 3)), 2);
  assert.equal(sliceWidth("abc", 5, 10), "     ");
  assert.equal(displayWidth(sliceWidth("abc", 5, 10)), 5);
  assert.equal(sliceWidth("abc", 2, 2), "");
  assert.equal(sliceWidth("abc", 3, 1), "");
});

test("ellipsize and alignWidth handle CJK wide chars, ANSI and alignment", () => {
  assert.equal(ellipsize("abc", 5), "abc");
  assert.equal(ellipsize("abcdef", 4), "abc…");
  assert.equal(ellipsize("abcdef", 4, "~"), "abc~");
  assert.equal(ellipsize("中文字符", 5), "中文…");
  assert.equal(displayWidth(ellipsize("中文字符", 5)), 5);
  const ansi = ellipsize("\x1b[31mabcdef\x1b[0m", 4);
  assert.ok(ansi.endsWith("\x1b[0m…"));
  assert.equal(displayWidth(stripAnsi(ansi)), 4);

  assert.equal(alignWidth("ab", 5), "ab   ");
  assert.equal(alignWidth("ab", 5, "right"), "   ab");
  assert.equal(alignWidth("ab", 5, "center"), " ab  ");
  assert.equal(alignWidth("中文字符", 5), "中文…");
  assert.equal(displayWidth(alignWidth("中文字符", 5)), 5);
  assert.equal(alignWidth("abcdef", 4, "right", "~"), "abc~");
  assert.equal(displayWidth(alignWidth("中文字符", 8, "right")), 8);
});

test("GLYPHS and THEMES are complete and mono contains no color codes", () => {
  for (const glyphName of ["unicode", "ascii"]) {
    const g = GLYPHS[glyphName];
    for (const key of GLYPH_KEYS) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(g, key),
        `${glyphName}.${key} should exist`
      );
    }
    assert.ok(Array.isArray(g.spinner));
    assert.ok(g.spinner.length >= 4);
    assert.equal(typeof g.rank, "function");
  }
  assert.equal(GLYPHS.unicode.rank(1), "①");
  assert.equal(GLYPHS.unicode.rank(10), "⑩");
  assert.equal(GLYPHS.unicode.rank(11), "#11");
  assert.equal(GLYPHS.ascii.rank(3), "#3");
  assert.equal(displayWidth(GLYPHS.unicode.cooldown), 1);

  assert.deepEqual(THEME_NAMES, ["mono", "dark", "light"]);
  for (const name of THEME_NAMES) {
    const t = THEMES[name];
    for (const token of TOKENS) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(t, token),
        `${name}.${token} should exist`
      );
      assert.ok(Array.isArray(t[token]));
      assert.equal(t[token].length, 2);
      assert.equal(typeof t[token][0], "string");
      assert.equal(typeof t[token][1], "string");
    }
  }
  for (const token of TOKENS) {
    assert.equal(COLOR_RE.test(THEMES.mono[token][0]), false);
    assert.equal(COLOR_RE.test(THEMES.mono[token][1]), false);
  }
  assert.deepEqual(THEMES.mono.ok, ["", ""]);
  assert.deepEqual(THEMES.mono.badgeProject, ["", ""]);
  // T17: Nord palette replaced the legacy 16-color codes; assert a valid color
  // SGR is present (leading attributes such as bold may precede it) and that the
  // light title keeps its bold attribute.
  const ANY_COLOR_RE = /\x1b\[[0-9;]*(3\d|4\d|9\d|10\d)[;m]/;
  assert.ok(COLOR_RE.test(THEMES.dark.accent[0]));
  assert.ok(COLOR_RE.test(THEMES.light.accent[0]));
  assert.ok(ANY_COLOR_RE.test(THEMES.light.title[0]));
  assert.ok(THEMES.light.title[0].includes("1;"));
});

test("detectCapabilities respects NO_COLOR, getColorDepth failures and unicode signals", () => {
  assert.deepEqual(
    detectCapabilities({
      env: { NO_COLOR: "1", WT_SESSION: "x" },
      stdout: { getColorDepth: () => 24 },
      platform: "win32",
    }),
    { colorDepth: 1, unicode: true }
  );
  assert.deepEqual(
    detectCapabilities({
      env: {},
      stdout: { getColorDepth: () => 8 },
      platform: "win32",
    }),
    { colorDepth: 8, unicode: false }
  );
  assert.deepEqual(
    detectCapabilities({
      env: {},
      stdout: {
        getColorDepth() {
          throw new Error("boom");
        },
      },
      platform: "win32",
    }),
    { colorDepth: 1, unicode: false }
  );
  assert.deepEqual(
    detectCapabilities({ env: {}, stdout: {}, platform: "win32" }),
    { colorDepth: 1, unicode: false }
  );
  for (const termProgram of ["vscode", "iTerm.app", "WezTerm", "Apple_Terminal"]) {
    assert.equal(
      detectCapabilities({
        env: { TERM_PROGRAM: termProgram },
        stdout: { getColorDepth: () => 4 },
        platform: "win32",
      }).unicode,
      true
    );
  }
  assert.equal(
    detectCapabilities({
      env: { TERM: "xterm-256color" },
      stdout: { getColorDepth: () => 4 },
      platform: "win32",
    }).unicode,
    true
  );
  assert.equal(
    detectCapabilities({
      env: { LANG: "zh_CN.UTF-8" },
      stdout: { getColorDepth: () => 4 },
      platform: "linux",
    }).unicode,
    true
  );
  assert.equal(
    detectCapabilities({
      env: { LC_ALL: "en_US.utf8" },
      stdout: { getColorDepth: () => 4 },
      platform: "darwin",
    }).unicode,
    true
  );
  assert.equal(
    detectCapabilities({
      env: { LANG: "zh_CN.UTF-8" },
      stdout: { getColorDepth: () => 4 },
      platform: "win32",
    }).unicode,
    false
  );
});

test("resolveUiOptions applies precedence, NO_COLOR override and invalid fallbacks", () => {
  assert.deepEqual(
    resolveUiOptions(
      { theme: "dark", glyphs: "ascii" },
      {
        env: { ROUTER_TUI_THEME: "light", ROUTER_TUI_GLYPHS: "unicode" },
        stdout: { getColorDepth: () => 4 },
        platform: "linux",
      }
    ),
    { theme: "dark", glyphs: "ascii" }
  );
  assert.deepEqual(
    resolveUiOptions(
      {},
      {
        env: { ROUTER_TUI_THEME: "light", ROUTER_TUI_GLYPHS: "unicode" },
        stdout: { getColorDepth: () => 4 },
        platform: "win32",
      }
    ),
    { theme: "light", glyphs: "unicode" }
  );
  assert.deepEqual(
    resolveUiOptions(
      { theme: "bogus" },
      { env: {}, stdout: { getColorDepth: () => 4 }, platform: "win32" }
    ),
    { theme: "mono", glyphs: "ascii" }
  );
  assert.deepEqual(
    resolveUiOptions(
      { theme: "dark" },
      { env: { NO_COLOR: "1" }, stdout: { getColorDepth: () => 4 }, platform: "win32" }
    ),
    { theme: "mono", glyphs: "ascii" }
  );
  assert.deepEqual(
    resolveUiOptions(
      { theme: "dark" },
      {
        env: { ROUTER_TUI_THEME: "nope", NO_COLOR: "" },
        stdout: { getColorDepth: () => 4 },
        platform: "win32",
      }
    ),
    { theme: "dark", glyphs: "ascii" }
  );
  assert.deepEqual(
    resolveUiOptions(
      {},
      {
        env: { WT_SESSION: "abc", ROUTER_TUI_GLYPHS: "bad" },
        stdout: { getColorDepth: () => 4 },
        platform: "win32",
      }
    ),
    { theme: "mono", glyphs: "unicode" }
  );
  assert.deepEqual(
    resolveUiOptions(
      {},
      { env: {}, stdout: { getColorDepth: () => 4 }, platform: "win32" }
    ),
    { theme: "mono", glyphs: "ascii" }
  );
});

test("createPainter reopens outer style after nested resets and keeps mono color-free", () => {
  const p = createPainter("dark", "unicode");
  assert.equal(p.themeName, "dark");
  assert.equal(p.glyphsName, "unicode");
  assert.equal(p.g, GLYPHS.unicode);
  const inner = p.paint("ok", "x");
  assert.equal(inner, `${THEMES.dark.ok[0]}x\x1b[0m`);
  const outer = p.paint("title", "A" + inner + "B");
  assert.equal(
    outer,
    `${THEMES.dark.title[0]}A${THEMES.dark.ok[0]}x\x1b[0m${THEMES.dark.title[0]}B\x1b[0m`
  );
  assert.equal(stripAnsi(outer), "AxB");
  assert.equal(p.paint("unknown-token", "keep"), "keep");

  const mono = createPainter();
  assert.equal(mono.themeName, "mono");
  assert.equal(mono.glyphsName, "ascii");
  for (const token of TOKENS) {
    const out = mono.paint(token, "text");
    assert.equal(COLOR_RE.test(out), false, `mono token ${token} must not color`);
    assert.equal(stripAnsi(out), "text");
  }
  assert.ok(mono.bold("b").includes("\x1b[1m"));
  assert.ok(mono.dim("d").includes("\x1b[2m"));
  assert.ok(mono.inverse("i").includes("\x1b[7m"));
  assert.ok(mono.underline("u").includes("\x1b[4m"));
  for (const fn of ["bold", "dim", "inverse", "underline"]) {
    assert.ok(mono[fn]("x").endsWith("\x1b[0m"));
  }
  assert.equal(createPainter("nope", "nope").themeName, "mono");
  assert.equal(createPainter("nope", "nope").glyphsName, "ascii");
});

test("box renders exact width/height across all themes and glyphs", () => {
  for (const { p } of PAINTERS) {
    const lines = box(p, {
      title: "Demo 中文",
      lines: ["hello", "世界"],
      width: 30,
      focused: true,
      footer: "1/2",
    });
    assert.equal(lines.length, 4);
    for (const line of lines) {
      assert.equal(displayWidth(stripAnsi(line)), 30);
    }
    assert.ok(stripAnsi(lines[0]).includes("Demo 中文"));
    assert.ok(stripAnsi(lines[3]).includes("1/2"));
    assert.ok(stripAnsi(lines[3]).endsWith(p.g.br));

    const small = box(p, { title: "A very long title 中文", lines: [], width: 12 });
    assert.equal(small.length, 2);
    for (const line of small) {
      assert.equal(displayWidth(stripAnsi(line)), 12);
    }
    assert.ok(stripAnsi(small[0]).includes(p.g.ellipsis));

    const fixed = box(p, {
      lines: ["a", "b", "c", "d"],
      width: 20,
      height: 5,
      footer: "x",
    });
    assert.equal(fixed.length, 5);
    for (const line of fixed) assert.equal(displayWidth(stripAnsi(line)), 20);
    assert.ok(stripAnsi(fixed[1]).includes("a"));
    assert.ok(stripAnsi(fixed[4]).includes("x"));
    assert.equal(stripAnsi(fixed[4]).includes("d"), false);

    const fixed2 = box(p, { lines: ["a", "b", "c"], width: 20, height: 2 });
    assert.equal(fixed2.length, 2);

    const one = box(p, { width: 10, height: 1 });
    assert.equal(one.length, 1);
    assert.equal(displayWidth(stripAnsi(one[0])), 10);

    assert.deepEqual(box(p, { width: 3, lines: ["a"] }), []);
    assert.deepEqual(box(p, { width: 0, lines: ["a"] }), []);
    assert.deepEqual(box(p, { width: 10, height: 0 }), []);
    assert.deepEqual(box(p, { width: 10, height: -2 }), []);
  }
});

test("tabBar uses labels, falls back to short and pads to exact width", () => {
  const tabs = [
    { id: "platforms", label: "Platforms & Maps", short: "Platforms" },
    { id: "models", label: "Models & Lanes", short: "Models" },
    { id: "profiles", label: "Profiles & Cooldown", short: "Profiles" },
  ];
  for (const { p } of PAINTERS) {
    const wide = tabBar(p, tabs, "models", 80);
    assert.equal(displayWidth(stripAnsi(wide)), 80);
    assert.ok(stripAnsi(wide).includes("Models & Lanes"));

    const narrow = tabBar(p, tabs, "models", 30);
    assert.equal(displayWidth(stripAnsi(narrow)), 30);
    assert.ok(stripAnsi(narrow).includes("Models"));

    const tiny = tabBar(p, tabs, "models", 6);
    assert.equal(displayWidth(stripAnsi(tiny)), 6);
    assert.equal(tabBar(p, tabs, "models", 0), "");
  }
});

test("table renders header, scrolling, selection, tone and scrollbar with exact dimensions", () => {
  const columns = [
    { key: "name", title: "Name", min: 4, flex: 1 },
    { key: "status", title: "状态", min: 6 },
    { key: "n", title: "#", min: 3, align: "right" },
  ];
  const rows = Array.from({ length: 12 }, (_, i) => ({
    cells: { name: `row-${i}-中文`, status: i % 2 ? "ok" : "bad", n: String(i) },
    tone: i === 4 ? "err" : i === 6 ? "warn" : undefined,
  }));
  for (const { themeName, glyphsName, p } of PAINTERS) {
    const lines = table(p, {
      columns,
      rows,
      sel: 7,
      width: 40,
      height: 10,
      header: true,
      scrollbar: true,
    });
    assert.equal(lines.length, 10);
    for (const line of lines) {
      assert.equal(displayWidth(stripAnsi(line)), 40);
    }
    const header = stripAnsi(lines[0]);
    assert.ok(header.includes("Name"));
    assert.ok(header.includes("状态"));
    const headerOpen = THEMES[themeName].tableHeader[0];
    assert.ok(lines[0].includes(headerOpen));
    assert.match(headerOpen, /\x1b\[(?:[0-9;]*;)?4(?:;|m)/);
    const errOpen = THEMES[themeName].err[0];
    if (errOpen) assert.ok(lines[2].includes(errOpen));

    const plain = lines.map((l) => stripAnsi(l));
    const cursorLines = plain.filter((l) => l.startsWith(p.g.cursor));
    assert.equal(cursorLines.length, 1);
    assert.ok(cursorLines[0].includes("row-7-中文"));

    // start=0 when selection is at top
    const topLines = table(p, {
      columns,
      rows,
      sel: 0,
      width: 40,
      height: 6,
    });
    assert.equal(topLines.length, 6);
    for (const line of topLines) assert.equal(displayWidth(stripAnsi(line)), 40);
    assert.ok(stripAnsi(topLines[1]).startsWith(p.g.cursor));
    assert.ok(stripAnsi(topLines[1]).includes("row-0-中文"));

    // start clamped to tail when selection is at bottom
    const tailLines = table(p, {
      columns,
      rows,
      sel: 11,
      width: 40,
      height: 6,
    });
    assert.ok(stripAnsi(tailLines[5]).startsWith(p.g.cursor));
    assert.ok(stripAnsi(tailLines[5]).includes("row-11-中文"));

    const noHeader = table(p, {
      columns,
      rows,
      sel: 2,
      width: 34,
      height: 4,
      header: false,
      scrollbar: false,
    });
    assert.equal(noHeader.length, 4);
    for (const line of noHeader) assert.equal(displayWidth(stripAnsi(line)), 34);

    const sparse = table(p, {
      columns,
      rows: rows.slice(0, 2),
      width: 30,
      height: 8,
      header: true,
    });
    assert.equal(sparse.length, 8);
    for (const line of sparse) assert.equal(displayWidth(stripAnsi(line)), 30);
    for (let i = 3; i < 8; i++) assert.equal(stripAnsi(sparse[i]).trim(), "");

    assert.deepEqual(table(p, { columns, rows, width: 0, height: 5 }), []);
    assert.deepEqual(table(p, { columns, rows, width: 30, height: 0 }), []);
  }
});

test("keyHints drops low-priority and later items until it fits", () => {
  const items = [
    ["a", "A", 1],
    ["b", "B", 0],
    ["c", "C", 0],
  ];
  for (const { p } of PAINTERS) {
    const full = keyHints(p, items, 30);
    assert.equal(displayWidth(stripAnsi(full)), 30);
    assert.ok(stripAnsi(full).includes("A"));
    assert.ok(stripAnsi(full).includes("B"));
    assert.ok(stripAnsi(full).includes("C"));

    const two = keyHints(p, items, 15);
    assert.equal(displayWidth(stripAnsi(two)), 15);
    assert.ok(stripAnsi(two).includes("A"));
    assert.ok(stripAnsi(two).includes("B"));
    assert.equal(stripAnsi(two).includes("C"), false);

    const one = keyHints(p, items, 8);
    assert.equal(displayWidth(stripAnsi(one)), 8);
    assert.ok(stripAnsi(one).includes("A"));
    assert.equal(stripAnsi(one).includes("B"), false);
    assert.equal(stripAnsi(one).includes("C"), false);

    assert.equal(keyHints(p, items, 3), "   ");
    assert.equal(keyHints(p, items, 0), "");
  }
});

test("badge preserves text verbatim and applies the tone token", () => {
  const p = createPainter("dark", "unicode");
  assert.equal(badge(p, "Proj", "badgeProject"), `${THEMES.dark.badgeProject[0]}Proj\x1b[0m`);
  assert.equal(stripAnsi(badge(p, "MiXeD", "badgeUser")), "MiXeD");
  const mono = createPainter("mono", "unicode");
  assert.equal(badge(mono, "Raw Text", "badgeFw"), "Raw Text");
});

test("scrollbar positions the thumb for top, middle, tail and short content", () => {
  for (const { p } of PAINTERS) {
    const short = scrollbar(p, 5, 0, 5, 4);
    assert.equal(short.length, 4);
    assert.deepEqual(short.map((s) => stripAnsi(s)), [" ", " ", " ", " "]);
    for (const s of short) assert.equal(displayWidth(stripAnsi(s)), 1);

    const top = scrollbar(p, 10, 0, 4, 4);
    assert.equal(top.length, 4);
    assert.deepEqual(top.map((s) => stripAnsi(s)), [
      p.g.scrollThumb,
      p.g.scrollThumb,
      p.g.scrollTrack,
      p.g.scrollTrack,
    ]);

    const mid = scrollbar(p, 10, 3, 4, 4);
    assert.deepEqual(mid.map((s) => stripAnsi(s)), [
      p.g.scrollTrack,
      p.g.scrollThumb,
      p.g.scrollThumb,
      p.g.scrollTrack,
    ]);

    const tail = scrollbar(p, 10, 6, 4, 4);
    assert.deepEqual(tail.map((s) => stripAnsi(s)), [
      p.g.scrollTrack,
      p.g.scrollTrack,
      p.g.scrollThumb,
      p.g.scrollThumb,
    ]);

    const zero = scrollbar(p, 10, 0, 4, 0);
    assert.deepEqual(zero, []);
  }
});

test("overlay centers a box over dimmed background with exact cols/rows", () => {
  const base = [
    "0123456789abcdefghijklmnopqrst",
    "abcdefghijklmnopqrstuvwxyz0123",
    "234567890123456789012345678901",
    "row three",
    "row four",
    "row five",
    "row six",
    "row seven",
  ];
  for (const { p } of PAINTERS) {
    const modal = box(p, { title: "Dlg", lines: ["body 中文"], width: 16 });
    const out = overlay(p, base, modal, 30, 8);
    assert.equal(out.length, 8);
    for (const line of out) {
      assert.equal(displayWidth(stripAnsi(line)), 30);
    }
    // box width 16 -> x=7, box height 4 -> y=2
    const stacked = stripAnsi(out[2]);
    assert.ok(stacked.includes("2345678"));
    assert.ok(stacked.includes("Dlg"));
    const bodyLine = stripAnsi(out[3]);
    assert.ok(bodyLine.includes("body 中文"));
    assert.ok(out[0].includes("\x1b[2m"));

    const clipped = overlay(p, base, box(p, { lines: base, width: 40 }), 10, 3);
    assert.equal(clipped.length, 3);
    for (const line of clipped) {
      assert.equal(displayWidth(stripAnsi(line)), 10);
    }

    const shortBase = overlay(p, ["only one"], ["xx"], 12, 4);
    assert.equal(shortBase.length, 4);
    for (const line of shortBase) {
      assert.equal(displayWidth(stripAnsi(line)), 12);
    }

    assert.deepEqual(overlay(p, base, modal, 0, 8), []);
    assert.deepEqual(overlay(p, base, modal, 30, 0), []);
  }
});

test("progress, spinnerFrame and hr honor their contracts", () => {
  for (const { p } of PAINTERS) {
    assert.equal(displayWidth(stripAnsi(progress(p, 0.5, 10))), 10);
    assert.equal(
      stripAnsi(progress(p, 0.5, 10)),
      p.g.barFull.repeat(5) + p.g.barEmpty.repeat(5)
    );
    assert.equal(stripAnsi(progress(p, -1, 6)), p.g.barEmpty.repeat(6));
    assert.equal(stripAnsi(progress(p, 2, 6)), p.g.barFull.repeat(6));
    assert.equal(stripAnsi(progress(p, Number.NaN, 4)), p.g.barEmpty.repeat(4));
    assert.equal(progress(p, 0.5, 0), "");

    const n = p.g.spinner.length;
    assert.equal(spinnerFrame(p, 0), p.g.spinner[0]);
    assert.equal(spinnerFrame(p, n + 1), p.g.spinner[1]);
    assert.equal(spinnerFrame(p, -1), p.g.spinner[n - 1]);
    assert.equal(spinnerFrame(p, Number.NaN), p.g.spinner[0]);

    const plainHr = hr(p, 20);
    assert.equal(displayWidth(stripAnsi(plainHr)), 20);
    assert.equal(stripAnsi(plainHr), p.g.h.repeat(20));
    const labeled = hr(p, 20, "Title");
    assert.equal(displayWidth(stripAnsi(labeled)), 20);
    const plainLabeled = stripAnsi(labeled);
    assert.ok(plainLabeled.includes("Title"));
    assert.equal(
      plainLabeled,
      p.g.h + p.g.h + " Title " + p.g.h.repeat(20 - 4 - 5)
    );
    const longHr = hr(p, 10, "A very long label");
    assert.equal(displayWidth(stripAnsi(longHr)), 10);
    assert.ok(stripAnsi(longHr).includes(p.g.ellipsis));
    assert.equal(hr(p, 0, "x"), "");
  }
});

test("ascii glyphs keep box/table/overlay output within ASCII plus business text", () => {
  const p = createPainter("dark", "ascii");
  const boxed = box(p, {
    title: "Demo",
    lines: ["hello", "plain ascii row that is too long for the box"],
    width: 20,
    footer: "1/2",
  });
  for (const line of boxed) {
    assert.match(stripAnsi(line), /^[\x00-\x7F]*$/);
    assert.equal(displayWidth(stripAnsi(line)), 20);
  }

  const tbl = table(p, {
    columns: [
      { key: "a", title: "Key", min: 4, flex: 1 },
      { key: "b", title: "Val", min: 4, flex: 1 },
    ],
    rows: Array.from({ length: 8 }, (_, i) => ({
      cells: { a: `key-${i}`, b: `value-${i}-long-text` },
    })),
    sel: 3,
    width: 24,
    height: 5,
  });
  for (const line of tbl) {
    assert.match(stripAnsi(line), /^[\x00-\x7F]*$/);
    assert.equal(displayWidth(stripAnsi(line)), 24);
  }

  const ov = overlay(p, ["background row one", "background row two"], boxed, 24, 5);
  for (const line of ov) {
    assert.match(stripAnsi(line), /^[\x00-\x7F]*$/);
    assert.equal(displayWidth(stripAnsi(line)), 24);
  }
});
