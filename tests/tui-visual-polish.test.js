"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { stripAnsi, displayWidth } = require("../tools/lib/text-width.js");
const { table } = require("../tools/lib/widgets.js");
const {
  THEMES,
  createPainter,
  resolveUiOptions,
} = require("../tools/lib/theme.js");
const { renderScreen } = require("../tools/lib/screen.js");
const { createInitialState } = require("../tools/tui.js");

const MONO_COLOR_RE = /\x1b\[[0-9;]*(3[0-7]|38|4[0-7]|48|9[0-7])[;m]/;
const PRESET_PATH = path.resolve(__dirname, "../presets/default.preset.json");

const COLUMNS = [
  { key: "id", title: "ID", min: 2 },
  { key: "name", title: "Name", min: 4, flex: 1 },
  { key: "desc", title: "Desc", min: 6, flex: 2 },
];
const ROWS = [
  { cells: { id: "1", name: "alpha", desc: "short" } },
  { cells: { id: "22", name: "beta", desc: "a much longer description text" } },
];

function assertExactWidth(lines, width, label) {
  assert.equal(lines.length > 0, true, `${label}: empty output`);
  for (const line of lines) {
    assert.equal(
      displayWidth(stripAnsi(line)),
      width,
      `${label}: line width mismatch`
    );
  }
}

test("table autoWidth fits content, shrinks flex columns first and handles CJK", () => {
  const p = createPainter("mono", "ascii");

  // 1) Enough space: short column == content width, long column not truncated.
  const wide = table(p, {
    columns: COLUMNS,
    rows: ROWS,
    width: 80,
    height: 4,
    sel: 0,
    autoWidth: true,
  });
  assertExactWidth(wide, 80, "wide");
  const widePlain = wide.map((l) => stripAnsi(l));
  assert.ok(widePlain[2].includes("a much longer description text"));
  // id column natural width == max("ID", "1", "22") == 2 -> "1 " + separator
  assert.equal(widePlain[1].slice(1, 4), "1  ");
  assert.equal(widePlain[0].slice(0, 4), " ID ");
  assert.equal(widePlain[0].includes(p.g.ellipsis), false);

  // 2) Not enough space: flex columns shrink first, non-flex stay intact.
  const narrow = table(p, {
    columns: COLUMNS,
    rows: ROWS,
    width: 30,
    height: 4,
    sel: 0,
    autoWidth: true,
  });
  assertExactWidth(narrow, 30, "narrow");
  const narrowPlain = narrow.map((l) => stripAnsi(l));
  assert.ok(narrowPlain[1].includes("alpha"), "flex shrink must not eat non-flex");
  assert.ok(narrowPlain[2].includes("beta"));
  assert.ok(narrowPlain[2].includes(p.g.ellipsis), "desc column must be truncated");
  assert.equal(narrowPlain[1].slice(1, 4), "1  ");

  // 3) CJK content width is computed with displayWidth (double width).
  const cjk = table(p, {
    columns: [
      { key: "k", title: "键", min: 2 },
      { key: "v", title: "值", min: 4, flex: 1 },
    ],
    rows: [{ cells: { k: "中文", v: "中文字符宽度测试" } }],
    width: 40,
    height: 3,
    sel: 0,
    autoWidth: true,
  });
  assertExactWidth(cjk, 40, "cjk");
  assert.ok(stripAnsi(cjk[1]).includes("中文字符宽度测试"));

  // 4) Optional `max` caps the natural width.
  const capped = table(p, {
    columns: [
      { key: "a", title: "A", min: 2, max: 6 },
      { key: "b", title: "B", min: 4, flex: 1 },
    ],
    rows: [{ cells: { a: "1234567890", b: "x" } }],
    width: 40,
    height: 3,
    sel: 0,
    autoWidth: true,
  });
  assertExactWidth(capped, 40, "capped");
  assert.ok(stripAnsi(capped[1]).includes(p.g.ellipsis));
});

test("table without autoWidth keeps the legacy min + flex column boundaries", () => {
  const p = createPainter("mono", "ascii");
  const legacy = table(p, {
    columns: COLUMNS,
    rows: ROWS,
    width: 40,
    height: 4,
    sel: 0,
  });
  const legacyExplicit = table(p, {
    columns: COLUMNS,
    rows: ROWS,
    width: 40,
    height: 4,
    sel: 0,
    autoWidth: false,
  });
  assert.deepEqual(legacy, legacyExplicit);
  assertExactWidth(legacy, 40, "legacy");

  // Legacy widths: mins [2,4,6] + extra 25 split by flex [0,1,2] => [2,13,22].
  assert.equal(
    stripAnsi(legacy[0]),
    " " + "ID".padEnd(2) + " " + "Name".padEnd(13) + " " + "Desc".padEnd(22)
  );
  assert.ok(stripAnsi(legacy[2]).includes(p.g.ellipsis));
});

test("resolveUiOptions auto-selects dark on 256-color terminals", () => {
  assert.equal(
    resolveUiOptions({}, { env: {}, stdout: { getColorDepth: () => 8 }, platform: "win32" }).theme,
    "dark"
  );
  assert.equal(
    resolveUiOptions({}, { env: {}, stdout: { getColorDepth: () => 24 }, platform: "win32" }).theme,
    "dark"
  );
  assert.equal(
    resolveUiOptions({}, { env: {}, stdout: { getColorDepth: () => 4 }, platform: "win32" }).theme,
    "mono"
  );
  assert.equal(
    resolveUiOptions(
      {},
      { env: { NO_COLOR: "1" }, stdout: { getColorDepth: () => 24 }, platform: "win32" }
    ).theme,
    "mono"
  );
  assert.equal(
    resolveUiOptions(
      { theme: "mono" },
      { env: {}, stdout: { getColorDepth: () => 24 }, platform: "win32" }
    ).theme,
    "mono"
  );
  assert.equal(
    resolveUiOptions(
      { theme: "light" },
      { env: {}, stdout: { getColorDepth: () => 24 }, platform: "win32" }
    ).theme,
    "light"
  );
  assert.equal(
    resolveUiOptions(
      {},
      { env: { ROUTER_TUI_THEME: "light" }, stdout: { getColorDepth: () => 4 }, platform: "win32" }
    ).theme,
    "light"
  );
});

test("createPainter('mono') emits no color SGR for any token", () => {
  const mono = createPainter("mono", "unicode");
  const tokens = Object.keys(THEMES.mono);
  assert.ok(tokens.includes("tabActive"));
  for (const token of tokens) {
    const out = mono.paint(token, "text");
    assert.equal(
      MONO_COLOR_RE.test(out),
      false,
      `mono token ${token} must not emit color SGR`
    );
    assert.equal(stripAnsi(out), "text");
  }
  for (const token of ["tabActive", "selected", "ok", "err", "warn", "key"]) {
    assert.equal(MONO_COLOR_RE.test(mono.paint(token, "x")), false, token);
  }
});

function buildIsolatedState() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-polish-work-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-polish-home-"));
  const state = createInitialState({
    workDir,
    homeDir,
    cooldownFile: path.join(workDir, "cooldown.json"),
    presets: [PRESET_PATH],
  });
  return { state, workDir, homeDir };
}

test("renderScreen stays within geometry across tabs, sizes, themes and glyphs", () => {
  const { state, workDir, homeDir } = buildIsolatedState();
  try {
    const base = JSON.parse(JSON.stringify({ ...state, modal: null }));
    const views = [
      { name: "platforms", state: { ...base, activeTab: "platforms", subView: null } },
      { name: "models-lanes", state: { ...base, activeTab: "models", laneMode: "lanes" } },
      { name: "models-catalog", state: { ...base, activeTab: "models", laneMode: "catalog" } },
      { name: "profiles", state: { ...base, activeTab: "profiles" } },
      { name: "trust", state: { ...base, activeTab: "trust" } },
    ];
    const sizes = [
      [60, 20],
      [80, 24],
      [100, 30],
      [140, 40],
    ];
    for (const theme of ["mono", "dark", "light"]) {
      for (const glyphs of ["ascii", "unicode"]) {
        for (const [cols, rows] of sizes) {
          for (const view of views) {
            const label = `${view.name} ${theme}/${glyphs} @ ${cols}x${rows}`;
            const out = renderScreen(view.state, cols, rows, { theme, glyphs });
            const lines = out.split("\n");
            assert.equal(lines.length, rows, `${label}: line count`);
            for (let i = 0; i < lines.length; i++) {
              const w = displayWidth(stripAnsi(lines[i]));
              assert.ok(w <= cols, `${label}: line ${i} width ${w} > ${cols}`);
            }
          }
        }
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("100x30 default preset keeps lane names and attach flags untruncated", () => {
  const { state, workDir, homeDir } = buildIsolatedState();
  try {
    const base = JSON.parse(JSON.stringify({ ...state, modal: null }));
    const lanes = stripAnsi(
      renderScreen({ ...base, activeTab: "models", laneMode: "lanes" }, 100, 30, {
        theme: "mono",
        glyphs: "ascii",
      })
    );
    assert.ok(lanes.includes("flash-video"), "flash-video must not be truncated");
    assert.ok(lanes.includes("multimodal"), "multimodal must not be truncated");

    const platforms = stripAnsi(
      renderScreen({ ...base, activeTab: "platforms", subView: null }, 100, 30, {
        theme: "mono",
        glyphs: "ascii",
      })
    );
    assert.ok(platforms.includes("--attachment"), "--attachment must not be truncated");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T17: Nord color system, focus/semantic layering and runtime theme switcher
// ---------------------------------------------------------------------------

const tui = require("../tools/tui.js");
const { THEME_OPTIONS, THEMES_TRUECOLOR } = require("../tools/lib/theme.js");

const CJK_RE = /[\u4e00-\u9fff]/;

function makeThemeState(extra = {}) {
  return {
    activeTab: "models",
    local: false,
    laneMode: "lanes",
    laneFocus: "left",
    selLane: 0,
    selCandidate: 0,
    selCatalog: 0,
    selProfile: 0,
    selCooldown: 0,
    targetPath: "/tmp/router.config.json",
    activePresets: [],
    cooldowns: {},
    trustEntries: [],
    trustSelected: {},
    trustLastResults: [],
    modal: null,
    mergedCfg: {
      defaultProfile: "quality",
      defaultCliPriority: ["codebuddy", "qoder"],
      adapters: {
        codebuddy: { bin: "codebuddy", models: { "m-free": "real-free-a" } },
        qoder: { bin: "qoder", models: { "m-free": "real-free-b" } },
      },
      models: {
        "m-free": {
          tier: "free",
          reasoningEffort: "low",
          contextWindow: "200k",
          description: "free model",
        },
        "m-high": {
          tier: "high",
          reasoningEffort: "high",
          contextWindow: "400k",
          description: "high model",
        },
      },
      lanes: { main: { description: "main lane", candidates: ["m-free", "m-high"] } },
      profiles: {
        quality: {
          description: "quality profile",
          poolPriority: ["codebuddy", "qoder"],
          allowedTiers: ["free", "high"],
          downgradeEffort: false,
          capContext: "400k",
        },
      },
    },
    ...extra,
  };
}

test("T17: TrueColor upgrades, 256-color falls back and mono stays color-free", () => {
  const tc = createPainter("dark", "unicode", { colorDepth: 24 });
  assert.equal(tc.colorMode, "truecolor");
  const tcOut = tc.paint("selected", "x") + tc.paint("accent", "y");
  assert.ok(tcOut.includes("38;2;"), "truecolor fg expected");
  assert.ok(tcOut.includes("48;2;"), "truecolor bg expected");

  const c256 = createPainter("dark", "unicode", { colorDepth: 8 });
  assert.equal(c256.colorMode, "256");
  const out256 = c256.paint("selected", "x") + c256.paint("accent", "y");
  assert.ok(out256.includes("38;5;"));
  assert.ok(out256.includes("48;5;"));
  assert.equal(out256.includes("38;2;"), false);

  assert.equal(
    THEMES_TRUECOLOR.dark.selected[0],
    "\x1b[48;2;53;75;102;38;2;236;239;244m"
  );

  const mono = createPainter("mono", "unicode", { colorDepth: 24 });
  assert.equal(mono.colorMode, "mono");
  const monoTokens = Object.keys(THEMES.mono);
  assert.equal(monoTokens.length, 23);
  for (const token of monoTokens) {
    assert.equal(MONO_COLOR_RE.test(mono.paint(token, "x")), false, token);
    assert.equal(stripAnsi(mono.paint(token, "x")), "x");
  }
});

test("T17: focused and unfocused selected rows use different tokens", () => {
  const columns = [
    { key: "a", title: "A", min: 4, flex: 1 },
    { key: "b", title: "B", min: 4 },
  ];
  const rows = [
    { cells: { a: "row-0", b: "x" } },
    { cells: { a: "row-1", b: "y" } },
  ];
  for (const themeName of ["dark", "light"]) {
    const p = createPainter(themeName, "unicode");
    const focused = table(p, {
      columns,
      rows,
      sel: 0,
      width: 20,
      height: 3,
      focused: true,
    });
    const unfocused = table(p, {
      columns,
      rows,
      sel: 0,
      width: 20,
      height: 3,
      focused: false,
    });
    assertExactWidth(focused, 20, `${themeName} focused`);
    assertExactWidth(unfocused, 20, `${themeName} unfocused`);
    assert.ok(focused[1].includes(THEMES[themeName].selected[0]));
    assert.ok(unfocused[1].includes(THEMES[themeName].selectedInactive[0]));
    assert.notEqual(focused[1], unfocused[1]);
    assert.ok(stripAnsi(focused[1]).startsWith(p.g.cursor));
    assert.ok(stripAnsi(unfocused[1]).startsWith(p.g.cursor));
  }
});

test("T17: semantic colors for tier, default-profile star, preview and header", () => {
  const dark = THEMES.dark;
  const catalog = renderScreen(
    makeThemeState({ activeTab: "models", laneMode: "catalog" }),
    100,
    30,
    { theme: "dark", glyphs: "unicode", colorDepth: 8 }
  );
  assert.ok(catalog.includes(dark.tierFree[0]), "catalog free tier colored");
  assert.ok(catalog.includes(dark.tierHigh[0]), "catalog high tier colored");
  const catalogPlain = stripAnsi(catalog);
  assert.ok(catalogPlain.includes("free"));
  assert.ok(catalogPlain.includes("high"));

  const lanes = renderScreen(makeThemeState(), 100, 30, {
    theme: "dark",
    glyphs: "unicode",
    colorDepth: 8,
  });
  const lanesPlain = stripAnsi(lanes);
  assert.ok(lanes.includes(dark.tierFree[0]), "candidate tier colored");
  assert.ok(lanes.includes(dark.accent[0]), "preview lane value colored");
  assert.ok(lanes.includes(dark.info[0]), "preview profile value colored");
  assert.ok(lanes.includes(dark.badgePreset[0]), "header mode badge colored");
  assert.ok(lanesPlain.includes("profile=quality"));
  const arrowLine = lanes.split("\n").find((l) => stripAnsi(l).includes("→"));
  if (arrowLine) {
    assert.ok(arrowLine.includes(dark.muted[0]), "preview arrow weakened");
  }

  const profiles = renderScreen(makeThemeState({ activeTab: "profiles" }), 100, 30, {
    theme: "dark",
    glyphs: "unicode",
    colorDepth: 8,
  });
  assert.ok(profiles.includes(dark.warn[0]), "default profile star colored");
  assert.ok(stripAnsi(profiles).includes("★"));
});

test("T17: T opens theme modal with live preview, Esc restores, Enter persists", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-theme-work-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-theme-home-"));
  const cooldownFile = path.join(workDir, "cooldown.json");
  const rawPath = path.join(homeDir, ".agent-router.json");
  try {
    fs.writeFileSync(rawPath, JSON.stringify({ tui: { lang: "zh" } }), "utf8");
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    const original = state.ui.theme;

    tui.handleKeypress(state, "T", { name: "t", shift: true });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "theme");
    assert.equal(state.modal.options.length, 3);
    assert.equal(state.modal.savedTheme, original);

    tui.handleKeypress(state, "", { name: "down" });
    const preview = state.ui.theme;
    assert.notEqual(preview, original, "down must live-preview another theme");

    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);
    assert.equal(state.ui.theme, original, "Esc restores the original theme");
    assert.equal(JSON.parse(fs.readFileSync(rawPath, "utf8")).tui.theme, undefined);

    tui.handleKeypress(state, "T", { name: "t", shift: true });
    tui.handleKeypress(state, "", { name: "down" });
    tui.handleKeypress(state, "\r", { name: "return" });
    assert.equal(state.modal, null);
    const applied = state.ui.theme;
    const raw = JSON.parse(fs.readFileSync(rawPath, "utf8"));
    assert.equal(raw.tui.theme, applied);
    assert.equal(raw.tui.lang, "zh", "existing tui.lang must be preserved");

    const restored = tui.createInitialState({ workDir, homeDir, cooldownFile, env: {} });
    assert.equal(restored.ui.theme, applied);

    tui.handleKeypress(state, "1", { name: "1" });
    state.modal = null;
    tui.handleKeypress(state, "t", { name: "t" });
    assert.ok(!state.modal || state.modal.type !== "theme");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T17: en mode theme modal and status message contain no CJK", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-theme-en-work-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "tui-theme-en-home-"));
  const cooldownFile = path.join(workDir, "cooldown.json");
  try {
    const state = tui.createInitialState({
      workDir,
      homeDir,
      cooldownFile,
      lang: "en",
      env: {},
    });
    tui.handleKeypress(state, "T", { name: "t", shift: true });
    assert.equal(state.modal.type, "theme");
    const out = stripAnsi(renderScreen(state, 100, 30, { ...state.ui, colorDepth: 8 }));
    assert.equal(out.match(CJK_RE), null);
    assert.ok(out.includes("Color Theme"));
    assert.ok(out.includes("Nord Dark"));

    tui.handleKeypress(state, "1", { name: "1" });
    assert.equal(state.modal, null);
    assert.equal(CJK_RE.test(state.statusMessage), false, state.statusMessage);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("T17: theme modal geometry is exact across sizes, themes and color depths", () => {
  for (const [cols, rows] of [
    [60, 20],
    [80, 24],
    [100, 30],
  ]) {
    for (const theme of ["mono", "dark", "light"]) {
      for (const colorDepth of [8, 24]) {
        const state = makeThemeState({
          modal: {
            type: "theme",
            focusIndex: 1,
            savedTheme: "dark",
            options: THEME_OPTIONS,
          },
        });
        const label = `theme-modal ${theme}/${colorDepth} @ ${cols}x${rows}`;
        const out = renderScreen(state, cols, rows, {
          theme,
          glyphs: "unicode",
          colorDepth,
        });
        const lines = out.split("\n");
        assert.equal(lines.length, rows, `${label}: line count`);
        for (let i = 0; i < lines.length; i++) {
          assert.equal(
            displayWidth(stripAnsi(lines[i])),
            cols,
            `${label}: line ${i} width`
          );
        }
      }
    }
  }
});