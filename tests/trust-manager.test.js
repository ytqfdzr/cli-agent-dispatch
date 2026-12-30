"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tm = require("../tools/lib/trust-manager.js");
const screen = require("../tools/lib/screen.js");
const tui = require("../tools/tui.js");

function makeRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupDirs(prefix) {
  const root = makeRoot(prefix);
  const homeDir = path.join(root, "home");
  const workDir = path.join(root, "work");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  return { root, homeDir, workDir };
}

function findEntry(entries, id) {
  const entry = entries.find((item) => item.id === id);
  assert.ok(entry, `entry ${id} exists`);
  return entry;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

// ---------------------------------------------------------------------------
// path helpers
// ---------------------------------------------------------------------------

test("path helpers normalize styles and compare paths with slash boundary", () => {
  assert.equal(
    tm.normalizeTrustPath("  D:\\TRY\\multi-skill\\  ", "posix-upper-drive"),
    "D:/TRY/multi-skill"
  );
  assert.equal(
    tm.normalizeTrustPath("d:/TRY/multi-skill/", "posix"),
    "d:/TRY/multi-skill"
  );
  assert.ok(tm.pathsEqual("D:/TRY/multi-skill", "d:\\try\\multi-skill\\"));
  assert.equal(tm.isAncestorDir("D:/a", "D:/a"), false);
  assert.equal(tm.isAncestorDir("D:/a", "D:/ab"), false);
  assert.equal(tm.isAncestorDir("D:/a", "D:/a/b"), true);
  assert.equal(tm.isAncestorDir("d:\\a", "D:\\A\\child"), true);
});

// ---------------------------------------------------------------------------
// built-in drivers
// ---------------------------------------------------------------------------

test("buildTrustEntries lists 6 built-ins in fixed order with defaults unselected", () => {
  const { root, homeDir, workDir } = setupDirs("trust-builtins-");
  try {
    const entries = tm.buildTrustEntries({}, workDir, homeDir);
    const ids = entries.map((entry) => entry.id);
    assert.deepEqual(ids, [
      "codearts",
      "codebuddy",
      "qoder",
      "qoder-cn",
      "claude",
      "codex",
    ]);
    assert.equal(findEntry(entries, "codearts").label, "CodeArts");
    assert.equal(findEntry(entries, "qoder-cn").label, "Qoder (CN)");
    for (const entry of entries) {
      assert.equal(entry.supported, true);
      assert.equal(entry.unsupportedReason, null);
      assert.equal(entry.exists, false);
      assert.equal(entry.trusted, false);
      assert.equal(entry.exactTrusted, false);
      assert.equal(entry.inheritedFrom, null);
      assert.equal(entry.error, null);
      assert.ok(entry.configPath.startsWith(homeDir));
      assert.ok(entry.displayConfigPath.startsWith("~"));
      assert.ok(entry._driver);
    }
    assert.equal(
      findEntry(entries, "codearts").configPath,
      path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json")
    );
    assert.equal(
      findEntry(entries, "codebuddy").configPath,
      path.join(homeDir, ".codebuddy", "settings.json")
    );
    assert.equal(
      findEntry(entries, "qoder").configPath,
      path.join(homeDir, ".qoder", "settings.json")
    );
    assert.equal(
      findEntry(entries, "qoder-cn").configPath,
      path.join(homeDir, ".qoder-cn", "settings.json")
    );
    assert.equal(
      findEntry(entries, "claude").configPath,
      path.join(homeDir, ".claude.json")
    );
    assert.equal(
      findEntry(entries, "codex").configPath,
      path.join(homeDir, ".codex", "config.toml")
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("codearts creates and incrementally writes security.trustedFolders preserving folderTrust", () => {
  const { root, homeDir, workDir } = setupDirs("trust-codearts-");
  try {
    let entries = tm.buildTrustEntries({}, workDir, homeDir);
    let entry = findEntry(entries, "codearts");
    const applied = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(applied.status, "OK");
    assert.equal(applied.ok, true);
    const expectedNative = tm.normalizeTrustPath(workDir, "native");
    assert.deepEqual(readJson(entry.configPath), {
      security: { trustedFolders: [expectedNative] },
    });

    writeJson(entry.configPath, {
      security: {
        folderTrust: { enabled: true, level: "strict" },
        trustedFolders: ["C:/existing"],
      },
      extraField: "keep-me",
    });
    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "codearts");
    assert.equal(entry.exists, true);
    assert.equal(entry.trusted, false);
    const second = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(second.status, "OK");
    const data = readJson(entry.configPath);
    assert.equal(data.security.folderTrust.enabled, true);
    assert.equal(data.security.folderTrust.level, "strict");
    assert.equal(data.extraField, "keep-me");
    assert.ok(data.security.trustedFolders.includes("C:/existing"));
    assert.ok(data.security.trustedFolders.filter((x) => x === expectedNative).length === 1);

    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "codearts");
    assert.equal(entry.exactTrusted, true);
    assert.equal(entry.trusted, true);
    const before = fs.readFileSync(entry.configPath, "utf8");
    const skipped = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(skipped.status, "SKIP");
    assert.equal(skipped.message, "已信任（跳过）");
    assert.equal(fs.readFileSync(entry.configPath, "utf8"), before);

    const removed = tm.removeTrustForCli(entry, workDir, { homeDir });
    assert.equal(removed.status, "OK");
    const after = readJson(entry.configPath);
    assert.equal(after.security.folderTrust.enabled, true);
    assert.deepEqual(after.security.trustedFolders, ["C:/existing"]);
    assert.equal(after.extraField, "keep-me");

    const removedAgain = tm.removeTrustForCli(entry, workDir, { homeDir });
    assert.equal(removedAgain.status, "SKIP");
    assert.equal(removedAgain.message, "未在信任列表中（跳过）");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("codebuddy writes posix trustedDirectories and preserves existing settings", () => {
  const { root, homeDir, workDir } = setupDirs("trust-codebuddy-");
  try {
    const configPath = path.join(homeDir, ".codebuddy", "settings.json");
    writeJson(configPath, {
      enabledPlugins: { "my-plugin": true },
      model: "deepseek",
      untouched: { nested: 1 },
    });
    const entries = tm.buildTrustEntries({}, workDir, homeDir);
    const entry = findEntry(entries, "codebuddy");
    const res = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(res.status, "OK");
    const data = readJson(configPath);
    const posixPath = tm.normalizeTrustPath(workDir, "posix");
    assert.ok(posixPath.includes("/"));
    assert.equal(posixPath.includes("\\"), false);
    assert.deepEqual(data.trustedDirectories, [posixPath]);
    assert.deepEqual(data.enabledPlugins, { "my-plugin": true });
    assert.equal(data.model, "deepseek");
    assert.deepEqual(data.untouched, { nested: 1 });

    const entries2 = tm.buildTrustEntries({}, workDir, homeDir);
    const entry2 = findEntry(entries2, "codebuddy");
    assert.equal(entry2.exactTrusted, true);
    const skip = tm.applyTrustForCli(entry2, workDir, { homeDir });
    assert.equal(skip.status, "SKIP");
    assert.deepEqual(readJson(configPath).trustedDirectories, [posixPath]);

    const removed = tm.removeTrustForCli(entry2, workDir, { homeDir });
    assert.equal(removed.status, "OK");
    const after = readJson(configPath);
    assert.deepEqual(after.trustedDirectories, []);
    assert.equal(after.model, "deepseek");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("qoder and qoder-cn are independent drivers over separate config files", () => {
  const { root, homeDir, workDir } = setupDirs("trust-qoder-");
  try {
    let entries = tm.buildTrustEntries({}, workDir, homeDir);
    const qoder = findEntry(entries, "qoder");
    const qoderCn = findEntry(entries, "qoder-cn");
    assert.notEqual(qoder.configPath, qoderCn.configPath);

    const r1 = tm.applyTrustForCli(qoder, workDir, { homeDir });
    assert.equal(r1.status, "OK");
    const expectedNative = tm.normalizeTrustPath(workDir, "native");
    assert.deepEqual(readJson(qoder.configPath).permissions.trustDirectories, [expectedNative]);
    assert.equal(fs.existsSync(qoderCn.configPath), false);

    const qoderCnBefore = fs.readFileSync(qoder.configPath, "utf8");
    writeJson(qoderCn.configPath, {
      security: { mode: "safe" },
      model: "qwen",
      permissions: { allow: ["read"] },
    });
    entries = tm.buildTrustEntries({}, workDir, homeDir);
    const r2 = tm.applyTrustForCli(findEntry(entries, "qoder-cn"), workDir, { homeDir });
    assert.equal(r2.status, "OK");
    const cnData = readJson(qoderCn.configPath);
    assert.deepEqual(cnData.permissions.trustDirectories, [expectedNative]);
    assert.deepEqual(cnData.permissions.allow, ["read"]);
    assert.deepEqual(cnData.security, { mode: "safe" });
    assert.equal(cnData.model, "qwen");
    assert.equal(fs.readFileSync(qoder.configPath, "utf8"), qoderCnBefore);

    const rmQoder = tm.removeTrustForCli(findEntry(entries, "qoder"), workDir, { homeDir });
    assert.equal(rmQoder.status, "OK");
    assert.deepEqual(readJson(qoder.configPath).permissions.trustDirectories, []);
    assert.deepEqual(readJson(qoderCn.configPath).permissions.trustDirectories, [expectedNative]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("claude merges projects[formattedPath].hasTrustDialogAccepted without clobbering fields", () => {
  const { root, homeDir, workDir } = setupDirs("trust-claude-");
  try {
    const configPath = path.join(homeDir, ".claude.json");
    const formatted = tm.normalizeTrustPath(workDir, "posix-upper-drive");
    if (process.platform === "win32") {
      assert.match(formatted, /^[A-Z]:\//);
    } else {
      assert.ok(formatted.startsWith("/") && !formatted.endsWith("/"));
    }
    const variantKey =
      process.platform === "win32"
        ? formatted.replace(/^[A-Z]:/, (m) => m.toLowerCase())
        : `${formatted}/`;
    writeJson(configPath, {
      theme: "dark",
      projects: {
        [variantKey]: {
          allowedTools: ["Read", "Write"],
          mcpServers: { demo: { command: "node" } },
          hasTrustDialogAccepted: false,
        },
        "C:/unrelated": { other: true },
      },
    });
    let entries = tm.buildTrustEntries({}, workDir, homeDir);
    let entry = findEntry(entries, "claude");
    assert.equal(entry.exactTrusted, false);
    const res = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(res.status, "OK");
    let data = readJson(configPath);
    assert.equal(data.theme, "dark");
    const projectKeys = Object.keys(data.projects);
    assert.equal(projectKeys.length, 2);
    assert.ok(projectKeys.includes(variantKey));
    assert.equal(projectKeys.includes(formatted), false);
    assert.equal(data.projects[variantKey].hasTrustDialogAccepted, true);
    assert.deepEqual(data.projects[variantKey].allowedTools, ["Read", "Write"]);
    assert.deepEqual(data.projects[variantKey].mcpServers, { demo: { command: "node" } });

    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "claude");
    assert.equal(entry.exactTrusted, true);
    assert.equal(entry.trusted, true);
    const skip = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(skip.status, "SKIP");

    const freshDir = path.join(workDir, "fresh-sub");
    fs.mkdirSync(freshDir, { recursive: true });
    entries = tm.buildTrustEntries({}, freshDir, homeDir);
    const freshEntry = findEntry(entries, "claude");
    const freshRes = tm.applyTrustForCli(freshEntry, freshDir, { homeDir });
    assert.equal(freshRes.status, "OK");
    const freshExpected = tm.normalizeTrustPath(freshDir, "posix-upper-drive");
    data = readJson(configPath);
    assert.ok(data.projects[freshExpected]);
    assert.equal(data.projects[freshExpected].hasTrustDialogAccepted, true);

    entries = tm.buildTrustEntries({}, freshDir, homeDir);
    const freshEntry2 = findEntry(entries, "claude");
    const freshRemove = tm.removeTrustForCli(freshEntry2, freshDir, { homeDir });
    assert.equal(freshRemove.status, "OK");
    data = readJson(configPath);
    assert.equal(Object.prototype.hasOwnProperty.call(data.projects, freshExpected), false);

    entries = tm.buildTrustEntries({}, workDir, homeDir);
    const entry2 = findEntry(entries, "claude");
    const removed = tm.removeTrustForCli(entry2, workDir, { homeDir });
    assert.equal(removed.status, "OK");
    data = readJson(configPath);
    assert.equal(data.projects[variantKey].hasTrustDialogAccepted, false);
    assert.deepEqual(data.projects[variantKey].allowedTools, ["Read", "Write"]);
    assert.deepEqual(data.projects[variantKey].mcpServers, { demo: { command: "node" } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("codex losslessly edits TOML sections, supports in-place updates and single-quote escaping", () => {
  const { root, homeDir, workDir } = setupDirs("trust-codex-");
  try {
    const configPath = path.join(homeDir, ".codex", "config.toml");
    const targetNative = tm.normalizeTrustPath(workDir, "native");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      [
        "# top comment",
        'model = "gpt-5"',
        "",
        "[projects.'/already/here']",
        'trust_level = "trusted"',
        "",
        "# another comment",
        "[other.section]",
        "enabled = true",
        "",
      ].join("\n"),
      "utf8"
    );

    let entries = tm.buildTrustEntries({}, workDir, homeDir);
    let entry = findEntry(entries, "codex");
    assert.equal(entry.exists, true);
    assert.equal(entry.trusted, false);
    const res = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(res.status, "OK");
    let text = fs.readFileSync(configPath, "utf8");
    assert.ok(text.includes("# top comment"));
    assert.ok(text.includes("# another comment"));
    assert.ok(text.includes('model = "gpt-5"'));
    assert.ok(text.includes("[projects.'/already/here']"));
    assert.ok(text.includes("[other.section]"));
    assert.ok(text.includes("enabled = true"));
    assert.ok(text.includes(`[projects.'${targetNative}']`));
    assert.ok(text.includes('trust_level = "trusted"'));

    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "codex");
    assert.equal(entry.exactTrusted, true);
    assert.equal(entry.trusted, true);
    const beforeSkip = text;
    const skip = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(skip.status, "SKIP");
    assert.equal(fs.readFileSync(configPath, "utf8"), beforeSkip);

    const removed = tm.removeTrustForCli(entry, workDir, { homeDir });
    assert.equal(removed.status, "OK");
    text = fs.readFileSync(configPath, "utf8");
    assert.equal(text.includes(targetNative), false);
    assert.ok(text.includes("# top comment"));
    assert.ok(text.includes("[other.section]"));
    assert.ok(text.includes("[projects.'/already/here']"));

    // Existing section of same path: in-place trust_level replacement + keep other keys.
    fs.writeFileSync(
      configPath,
      [
        "# keep this",
        `[projects.'${targetNative}']`,
        'trust_level = "untrusted"',
        'approval = "never"',
        "",
      ].join("\n"),
      "utf8"
    );
    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "codex");
    const inPlace = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(inPlace.status, "OK");
    text = fs.readFileSync(configPath, "utf8");
    assert.ok(text.includes("# keep this"));
    assert.ok(text.includes('approval = "never"'));
    assert.ok(text.includes('trust_level = "trusted"'));
    assert.equal(text.includes('trust_level = "untrusted"'), false);
    assert.equal(text.split(targetNative).length - 1, 1);

    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "codex");
    const removedInPlace = tm.removeTrustForCli(entry, workDir, { homeDir });
    assert.equal(removedInPlace.status, "OK");
    text = fs.readFileSync(configPath, "utf8");
    assert.ok(text.includes('approval = "never"'));
    assert.ok(text.includes('trust_level = "untrusted"'));
    assert.ok(text.includes(`[projects.'${targetNative}']`));

    // Section without trust_level: insert after last effective key.
    fs.writeFileSync(
      configPath,
      [`[projects.'${targetNative}']`, 'approval = "on-request"', "", "[other]", "x = 1", ""].join("\n"),
      "utf8"
    );
    entries = tm.buildTrustEntries({}, workDir, homeDir);
    entry = findEntry(entries, "codex");
    const insertRes = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(insertRes.status, "OK");
    const lines = fs.readFileSync(configPath, "utf8").split("\n");
    const approvalIdx = lines.indexOf('approval = "on-request"');
    assert.ok(approvalIdx >= 0);
    assert.equal(lines[approvalIdx + 1], 'trust_level = "trusted"');
    assert.ok(lines.includes("[other]"));

    // Path containing a single quote uses double-quoted TOML key with escapes.
    const quoteDir = path.join(workDir, "proj'quote");
    fs.mkdirSync(quoteDir, { recursive: true });
    fs.writeFileSync(configPath, "# quote test\n", "utf8");
    entries = tm.buildTrustEntries({}, quoteDir, homeDir);
    entry = findEntry(entries, "codex");
    const quoteRes = tm.applyTrustForCli(entry, quoteDir, { homeDir });
    assert.equal(quoteRes.status, "OK");
    text = fs.readFileSync(configPath, "utf8");
    const quoteNative = tm.normalizeTrustPath(quoteDir, "native");
    const escaped = quoteNative.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    assert.ok(text.includes(`[projects."${escaped}"]`));
    assert.ok(text.includes("# quote test"));
    entries = tm.buildTrustEntries({}, quoteDir, homeDir);
    entry = findEntry(entries, "codex");
    assert.equal(entry.exactTrusted, true);
    const quoteRemove = tm.removeTrustForCli(entry, quoteDir, { homeDir });
    assert.equal(quoteRemove.status, "OK");
    assert.equal(fs.readFileSync(configPath, "utf8").includes("proj"), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("custom json-map driver writes map, removes exact key, and detects ancestor inheritance", () => {
  const { root, homeDir, workDir } = setupDirs("trust-json-map-");
  try {
    const cfg = {
      adapters: {
        mapcli: {
          bin: "mapcli",
          trust: {
            file: "~/.mapcli/trustedFolders.json",
            format: "json-map",
            pathStyle: "native",
            value: "TRUST_FOLDER",
          },
        },
      },
    };
    const configPath = path.join(homeDir, ".mapcli", "trustedFolders.json");
    let entries = tm.buildTrustEntries(cfg, workDir, homeDir);
    let entry = findEntry(entries, "mapcli");
    const res = tm.applyTrustForCli(entry, workDir, { homeDir });
    assert.equal(res.status, "OK");
    const nativePath = tm.normalizeTrustPath(workDir, "native");
    assert.deepEqual(readJson(configPath), { [nativePath]: "TRUST_FOLDER" });

    entries = tm.buildTrustEntries(cfg, workDir, homeDir);
    entry = findEntry(entries, "mapcli");
    assert.equal(entry.exactTrusted, true);
    assert.equal(entry.trusted, true);
    assert.equal(entry.inheritedFrom, null);
    const removed = tm.removeTrustForCli(entry, workDir, { homeDir });
    assert.equal(removed.status, "OK");
    assert.deepEqual(readJson(configPath), {});

    // Ancestor inheritance via TRUST_PARENT / TRUST_FOLDER.
    const parentDir = path.join(workDir, "parent");
    const childDir = path.join(parentDir, "child");
    const siblingDir = path.join(workDir, "parent-other");
    fs.mkdirSync(childDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    const parentNative = tm.normalizeTrustPath(parentDir, "native");
    writeJson(configPath, { [parentNative]: "TRUST_PARENT" });

    entries = tm.buildTrustEntries(cfg, childDir, homeDir);
    entry = findEntry(entries, "mapcli");
    assert.equal(entry.trusted, true);
    assert.equal(entry.exactTrusted, false);
    assert.equal(entry.inheritedFrom, parentNative);

    const skipRemove = tm.removeTrustForCli(entry, childDir, { homeDir });
    assert.equal(skipRemove.status, "SKIP");
    assert.equal(skipRemove.message, "未在信任列表中（跳过）");
    assert.ok(readJson(configPath)[parentNative] === "TRUST_PARENT");

    entries = tm.buildTrustEntries(cfg, siblingDir, homeDir);
    entry = findEntry(entries, "mapcli");
    assert.equal(entry.trusted, false);
    assert.equal(entry.exactTrusted, false);
    assert.equal(entry.inheritedFrom, null);

    entries = tm.buildTrustEntries(cfg, childDir, homeDir);
    entry = findEntry(entries, "mapcli");
    const childApply = tm.applyTrustForCli(entry, childDir, { homeDir });
    assert.equal(childApply.status, "OK");
    const map = readJson(configPath);
    assert.equal(map[parentNative], "TRUST_PARENT");
    assert.equal(map[tm.normalizeTrustPath(childDir, "native")], "TRUST_FOLDER");
    entries = tm.buildTrustEntries(cfg, childDir, homeDir);
    entry = findEntry(entries, "mapcli");
    assert.equal(entry.exactTrusted, true);
    assert.equal(entry.trusted, true);
    assert.equal(entry.inheritedFrom, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// idempotency / corrupt-file protection / batch isolation
// ---------------------------------------------------------------------------

test("duplicate apply is idempotent and corrupt JSON blocks writes without changing bytes", () => {
  const { root, homeDir, workDir } = setupDirs("trust-idempotent-");
  try {
    const entries = tm.buildTrustEntries({}, workDir, homeDir);
    const codebuddy = findEntry(entries, "codebuddy");
    assert.equal(tm.applyTrustForCli(codebuddy, workDir, { homeDir }).status, "OK");
    const afterFirst = fs.readFileSync(codebuddy.configPath, "utf8");
    const second = tm.applyTrustForCli(codebuddy, workDir, { homeDir });
    assert.equal(second.status, "SKIP");
    const data = readJson(codebuddy.configPath);
    assert.equal(data.trustedDirectories.length, 1);
    assert.equal(fs.readFileSync(codebuddy.configPath, "utf8"), afterFirst);

    // Corrupt JSON file must fail and stay byte-identical.
    const codeartsPath = path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json");
    fs.mkdirSync(path.dirname(codeartsPath), { recursive: true });
    const broken = '{ "security": { "trustedFolders": [ ';
    fs.writeFileSync(codeartsPath, broken, "utf8");
    const entries2 = tm.buildTrustEntries({}, workDir, homeDir);
    const codearts = findEntry(entries2, "codearts");
    assert.ok(codearts.error);
    const fail = tm.applyTrustForCli(codearts, workDir, { homeDir });
    assert.equal(fail.ok, false);
    assert.equal(fail.status, "FAIL");
    assert.equal(fail.id, "codearts");
    assert.equal(fail.configPath, codeartsPath);
    assert.ok(fail.message.length > 0);
    assert.equal(fs.readFileSync(codeartsPath, "utf8"), broken);
    const failRemove = tm.removeTrustForCli(codearts, workDir, { homeDir });
    assert.equal(failRemove.status, "FAIL");
    assert.equal(fs.readFileSync(codeartsPath, "utf8"), broken);

    // Non-object JSON root is also treated as corrupt.
    const claudePath = path.join(homeDir, ".claude.json");
    fs.writeFileSync(claudePath, "[1,2,3]", "utf8");
    const entries3 = tm.buildTrustEntries({}, workDir, homeDir);
    const claude = findEntry(entries3, "claude");
    assert.ok(claude.error);
    const rootFail = tm.applyTrustForCli(claude, workDir, { homeDir });
    assert.equal(rootFail.status, "FAIL");
    assert.equal(fs.readFileSync(claudePath, "utf8"), "[1,2,3]");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("applyTrustBatch isolates failed CLI and still writes the others in order", () => {
  const { root, homeDir, workDir } = setupDirs("trust-batch-");
  try {
    const codeartsPath = path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json");
    fs.mkdirSync(path.dirname(codeartsPath), { recursive: true });
    const broken = "{ not valid json";
    fs.writeFileSync(codeartsPath, broken, "utf8");

    const entries = tm.buildTrustEntries({}, workDir, homeDir);
    const results = tm.applyTrustBatch(
      entries,
      ["codearts", "codebuddy", "qoder"],
      workDir,
      { homeDir }
    );
    assert.deepEqual(
      results.map((r) => r.id),
      ["codearts", "codebuddy", "qoder"]
    );
    assert.equal(results[0].status, "FAIL");
    assert.equal(results[0].ok, false);
    assert.equal(results[1].status, "OK");
    assert.equal(results[2].status, "OK");
    assert.equal(fs.readFileSync(codeartsPath, "utf8"), broken);
    assert.ok(fs.existsSync(path.join(homeDir, ".codebuddy", "settings.json")));
    assert.ok(fs.existsSync(path.join(homeDir, ".qoder", "settings.json")));

    const skipAll = tm.applyTrustBatch(entries, ["codebuddy"], workDir, { homeDir });
    assert.equal(skipAll[0].status, "SKIP");
    assert.equal(skipAll[0].message, "已信任（跳过）");

    const removed = tm.removeTrustBatch(
      entries,
      ["codearts", "codebuddy", "qoder"],
      workDir,
      { homeDir }
    );
    assert.deepEqual(
      removed.map((r) => r.status),
      ["FAIL", "OK", "OK"]
    );
    assert.equal(fs.readFileSync(codeartsPath, "utf8"), broken);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// custom adapter.trust & unsupported CLI
// ---------------------------------------------------------------------------

test("custom adapter.trust entries read/write while adapters without trust are unsupported", () => {
  const { root, homeDir, workDir } = setupDirs("trust-custom-");
  try {
    const mergedCfg = {
      adapters: {
        opencode: { bin: "opencode", baseArgs: ["{prompt}"] },
        mycli: {
          bin: "mycli",
          label: "My CLI",
          trust: {
            file: "~/.mycli/trust.json",
            format: "json-array",
            keyPath: ["trusted"],
            pathStyle: "posix",
          },
        },
        badcli: {
          bin: "badcli",
          trust: { file: "~/.badcli/trust.json", format: "invalid-format" },
        },
        mapcli: {
          bin: "mapcli",
          trust: {
            file: "~/.mapcli/trust.json",
            format: "json-map",
            pathStyle: "native",
            value: "TRUST_FOLDER",
          },
        },
        boolcli: {
          bin: "boolcli",
          trust: {
            file: "~/.boolcli/settings.json",
            format: "json-nested-bool",
            keyPath: ["workspaces"],
            boolKey: "accepted",
            pathStyle: "posix-upper-drive",
          },
        },
      },
    };
    const entries = tm.buildTrustEntries(mergedCfg, workDir, homeDir);
    assert.deepEqual(entries.map((e) => e.id), [
      "codearts",
      "codebuddy",
      "qoder",
      "qoder-cn",
      "claude",
      "codex",
      "opencode",
      "mycli",
      "badcli",
      "mapcli",
      "boolcli",
    ]);

    const opencode = findEntry(entries, "opencode");
    assert.equal(opencode.supported, false);
    assert.equal(opencode.unsupportedReason, "未配置目录信任驱动");
    assert.equal(opencode.configPath, "");
    assert.equal(opencode.trusted, false);
    const opencodeApply = tm.applyTrustForCli(opencode, workDir, { homeDir });
    assert.equal(opencodeApply.ok, false);
    assert.equal(opencodeApply.status, "FAIL");

    const badcli = findEntry(entries, "badcli");
    assert.equal(badcli.supported, false);

    const mycli = findEntry(entries, "mycli");
    assert.equal(mycli.supported, true);
    assert.equal(mycli.label, "My CLI");
    assert.equal(mycli.configPath, path.join(homeDir, ".mycli", "trust.json"));
    assert.ok(mycli.displayConfigPath.startsWith("~"));
    assert.equal(tm.applyTrustForCli(mycli, workDir, { homeDir }).status, "OK");
    assert.deepEqual(readJson(mycli.configPath), {
      trusted: [tm.normalizeTrustPath(workDir, "posix")],
    });
    let rebuilt = tm.buildTrustEntries(mergedCfg, workDir, homeDir);
    assert.equal(findEntry(rebuilt, "mycli").exactTrusted, true);
    assert.equal(tm.removeTrustForCli(findEntry(rebuilt, "mycli"), workDir, { homeDir }).status, "OK");
    assert.deepEqual(readJson(mycli.configPath), { trusted: [] });

    const mapcli = findEntry(entries, "mapcli");
    assert.equal(tm.applyTrustForCli(mapcli, workDir, { homeDir }).status, "OK");
    assert.equal(
      readJson(mapcli.configPath)[tm.normalizeTrustPath(workDir, "native")],
      "TRUST_FOLDER"
    );

    const boolcli = findEntry(entries, "boolcli");
    assert.equal(tm.applyTrustForCli(boolcli, workDir, { homeDir }).status, "OK");
    const boolData = readJson(boolcli.configPath);
    const boolKey = tm.normalizeTrustPath(workDir, "posix-upper-drive");
    assert.equal(boolData.workspaces[boolKey].accepted, true);
    rebuilt = tm.buildTrustEntries(mergedCfg, workDir, homeDir);
    assert.equal(findEntry(rebuilt, "boolcli").exactTrusted, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T21 json-project-record + native-lower-win32 matches CommandCode Zod schema with exact matching", () => {
  const { root, homeDir, workDir } = setupDirs("trust-commandcode-");
  try {
    const configPath = path.join(homeDir, ".commandcode", "trusted-projects.json");
    const trust = {
      file: "~/.commandcode/trusted-projects.json",
      format: "json-project-record",
      keyPath: ["projects"],
      pathStyle: "native-lower-win32",
      version: 1,
      source: "flag",
    };
    const cfg = {
      adapters: {
        commandcode: { bin: "commandcode", label: "CommandCode CLI", trust },
        badversion: {
          bin: "badversion",
          trust: { ...trust, file: "~/.badversion/trusted-projects.json", version: "1" },
        },
        badsource: {
          bin: "badsource",
          trust: { ...trust, file: "~/.badsource/trusted-projects.json", source: "  " },
        },
      },
    };

    // Optional version/source are strictly validated.
    assert.equal(
      findEntry(tm.buildTrustEntries(cfg, workDir, homeDir), "badversion").supported,
      false
    );
    assert.equal(
      findEntry(tm.buildTrustEntries(cfg, workDir, homeDir), "badsource").supported,
      false
    );

    writeJson(configPath, { legacy: { keep: true }, otherTopLevel: "keep" });
    const parentDir = "C:\\Users\\Alice\\Workspace";
    const childDir = "C:\\Users\\Alice\\Workspace\\My-Project";
    const childKey = "c:\\users\\alice\\workspace\\my-project";
    let entries = tm.buildTrustEntries(cfg, childDir, homeDir);
    let entry = findEntry(entries, "commandcode");
    assert.equal(entry.supported, true);
    assert.equal(entry.configPath, configPath);
    assert.equal(entry.trusted, false);

    assert.equal(tm.applyTrustForCli(entry, childDir, { homeDir }).status, "OK");
    let data = readJson(configPath);
    assert.equal(data.version, 1);
    assert.deepEqual(data.legacy, { keep: true });
    assert.equal(data.otherTopLevel, "keep");
    assert.deepEqual(Object.keys(data.projects), [childKey]);
    assert.deepEqual(Object.keys(data.projects[childKey]).sort(), ["source", "trustedAt"]);
    assert.equal(data.projects[childKey].source, "flag");
    assert.ok(!Number.isNaN(Date.parse(data.projects[childKey].trustedAt)));

    // Exact match only; parent path is not treated as inherited trust.
    entry = findEntry(tm.buildTrustEntries(cfg, parentDir, homeDir), "commandcode");
    assert.equal(entry.trusted, false);
    assert.equal(entry.exactTrusted, false);
    assert.equal(entry.inheritedFrom, null);
    entry = findEntry(
      tm.buildTrustEntries(cfg, "C:\\USERS\\ALICE\\WORKSPACE\\MY-PROJECT", homeDir),
      "commandcode"
    );
    assert.equal(entry.trusted, true);
    assert.equal(entry.exactTrusted, true);

    // Remove only the target key while preserving version, legacy and sibling entries.
    const siblingDir = "C:\\Users\\Alice\\Other";
    const siblingEntry = findEntry(
      tm.buildTrustEntries(cfg, siblingDir, homeDir),
      "commandcode"
    );
    assert.equal(tm.applyTrustForCli(siblingEntry, siblingDir, { homeDir }).status, "OK");
    const removeEntry = findEntry(
      tm.buildTrustEntries(cfg, childDir, homeDir),
      "commandcode"
    );
    assert.equal(tm.removeTrustForCli(removeEntry, childDir, { homeDir }).status, "OK");
    data = readJson(configPath);
    assert.equal(data.version, 1);
    assert.deepEqual(data.legacy, { keep: true });
    assert.equal(data.otherTopLevel, "keep");
    assert.deepEqual(Object.keys(data.projects), ["c:\\users\\alice\\other"]);

    // ensureAutoTrustForCli works through the declarative driver.
    const auto = tm.ensureAutoTrustForCli("commandcode", cfg, workDir, { homeDir });
    assert.equal(auto.attempted, true);
    assert.equal(auto.blocked, false);
    assert.deepEqual(auto.applied, ["commandcode"]);
    const autoKey = tm.normalizeTrustPath(workDir, "native-lower-win32");
    data = readJson(configPath);
    assert.equal(data.projects[autoKey].source, "flag");
    assert.ok(!Number.isNaN(Date.parse(data.projects[autoKey].trustedAt)));
    assert.equal(
      findEntry(tm.buildTrustEntries(cfg, workDir, homeDir), "commandcode").exactTrusted,
      true
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// TUI Tab 4 state machine and rendering
// ---------------------------------------------------------------------------

function assertScreenFits(state, label) {
  for (const [cols, rows] of [
    [76, 16],
    [80, 24],
    [120, 30],
  ]) {
    const output = screen.renderScreen(state, cols, rows);
    const lines = output.split("\n");
    assert.ok(
      lines.length <= rows,
      `${label} @ ${cols}x${rows}: lines ${lines.length} > ${rows}`
    );
    for (const line of lines) {
      const width = screen.displayWidth(screen.stripAnsi(line));
      assert.ok(
        width <= cols,
        `${label} @ ${cols}x${rows}: width ${width} > ${cols}: ${line}`
      );
    }
  }
}

test("TUI Tab 4 defaults to nothing selected, supports a/space/u/e, Enter/x batch apply, and renders safely", () => {
  const { root, homeDir, workDir } = setupDirs("trust-tui-");
  try {
    fs.writeFileSync(
      path.join(homeDir, ".agent-router.json"),
      JSON.stringify({
        adapters: {
          opencode: { bin: "opencode", baseArgs: ["{prompt}"] },
        },
      }),
      "utf8"
    );
    const cooldownFile = path.join(root, "cooldown.json");
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile });

    assert.equal(state.trustTargetDir, tm.normalizeTrustPath(workDir, "native"));
    assert.equal(state.selTrust, 0);
    assert.deepEqual(state.trustSelected, {});
    assert.deepEqual(state.trustLastResults, []);
    assert.ok(Array.isArray(state.trustEntries));
    assert.equal(state.trustEntries.length, 7);

    tui.handleKeypress(state, "4", { name: "4" });
    assert.equal(state.activeTab, "trust");
    assert.equal(state.subView, null);
    // Strictly nothing selected by default.
    assert.deepEqual(state.trustSelected, {});
    const supportedEntries = state.trustEntries.filter((e) => e.supported);
    assert.equal(supportedEntries.length, 6);
    for (const entry of supportedEntries) {
      assert.equal(state.trustSelected[entry.id], undefined);
    }

    // Enter with no selection shows the guidance error.
    tui.handleKeypress(state, "\r", { name: "return" });
    assert.equal(state.errorMessage, "请先按 Space 选择 CLI 或按 a 一键全选");
    assert.equal(state.modal, null);

    // Space toggles a single supported item.
    tui.handleKeypress(state, " ", { name: "space" });
    assert.equal(state.trustSelected.codearts, true);
    assert.equal(Object.keys(state.trustSelected).length, 1);
    tui.handleKeypress(state, " ", { name: "space" });
    assert.equal(state.trustSelected.codearts, undefined);

    // Space on unsupported CLI reports error and does not select it.
    state.selTrust = state.trustEntries.findIndex((e) => e.id === "opencode");
    tui.handleKeypress(state, " ", { name: "space" });
    assert.equal(
      state.errorMessage,
      "opencode 未配置目录信任驱动，无法勾选"
    );
    assert.equal(state.trustSelected.opencode, undefined);

    // a selects all supported CLIs including ones with no config file yet.
    tui.handleKeypress(state, "a", { name: "a" });
    assert.equal(Object.keys(state.trustSelected).length, 6);
    for (const entry of supportedEntries) {
      assert.equal(state.trustSelected[entry.id], true);
      assert.equal(entry.exists, false);
    }
    assert.equal(state.trustSelected.opencode, undefined);
    assert.equal(state.statusMessage, "已全选 6 个支持的 CLI");
    // second a cancels all selections.
    tui.handleKeypress(state, "a", { name: "a" });
    assert.deepEqual(state.trustSelected, {});
    assert.equal(state.statusMessage, "已取消全部勾选");

    // u moves to parent directory.
    state.selTrust = 0;
    tui.handleKeypress(state, "u", { name: "u" });
    assert.equal(state.trustTargetDir, tm.normalizeTrustPath(root, "native"));
    assert.ok(state.statusMessage.includes("目标目录已更新为"));
    tui.handleKeypress(state, "u", { name: "u" });
    assert.equal(
      state.trustTargetDir,
      tm.normalizeTrustPath(os.tmpdir(), "native")
    );
    // restore a work dir under root for deterministic apply checks
    const targetDir = path.join(root, "target-dir");
    fs.mkdirSync(targetDir, { recursive: true });
    state.trustTargetDir = tm.normalizeTrustPath(targetDir, "native");

    // e edits target dir via form modal; empty value rejected.
    tui.handleKeypress(state, "e", { name: "e" });
    assert.ok(state.modal);
    assert.equal(state.modal.purpose, "trust-dir");
    assert.equal(state.modal.fields[0].key, "dir");
    assert.equal(state.modal.fields[0].value, state.trustTargetDir);
    state.modal.fields[0].value = "   ";
    tui.handleKeypress(state, "s", { name: "s", ctrl: true });
    assert.ok(state.modal);
    assert.equal(state.modal.message, "目标目录不能为空");
    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);

    const editedDir = path.join(root, "edited-dir");
    fs.mkdirSync(editedDir, { recursive: true });
    tui.handleKeypress(state, "e", { name: "e" });
    state.modal.fields[0].value = editedDir;
    tui.handleKeypress(state, "s", { name: "s", ctrl: true });
    assert.equal(state.modal, null);
    assert.equal(state.trustTargetDir, tm.normalizeTrustPath(editedDir, "native"));
    assert.ok(state.statusMessage.includes("目标目录已更新为"));
    assert.deepEqual(state.trustLastResults, []);

    // Render sizes include [4] and target dir info without overflow.
    for (const [cols, rows] of [
      [76, 16],
      [80, 24],
      [120, 30],
    ]) {
      const output = screen.renderScreen(state, cols, rows);
      assert.ok(output.includes("[4]"));
      assert.ok(output.includes("Folder Trust"));
      assert.ok(output.includes("目标目录:"));
      assertScreenFits(state, "tab4-initial");
    }

    // Enter opens confirm modal; y applies batch trust.
    tui.handleKeypress(state, "a", { name: "a" });
    tui.handleKeypress(state, "\r", { name: "return" });
    assert.ok(state.modal);
    assert.equal(state.modal.type, "confirm");
    assert.equal(state.modal.title, "确认批量添加目录信任");
    assert.ok(Array.isArray(state.modal.lines));
    assert.ok(state.modal.lines.some((line) => line.includes(state.trustTargetDir)));
    assert.ok(state.modal.lines.some((line) => line.includes("codearts")));
    assert.ok(state.modal.lines.some((line) => line.includes(".codebuddy")));

    tui.handleKeypress(state, "y", { name: "y" });
    assert.equal(state.modal, null);
    assert.equal(state.trustLastResults.length, 6);
    assert.ok(state.trustLastResults.every((r) => r.status === "OK"));
    assert.ok(state.statusMessage.includes("信任应用完成: 成功 6, 跳过 0, 失败 0"));
    assert.equal(state.errorMessage, "");
    assert.ok(fs.existsSync(path.join(homeDir, ".codebuddy", "settings.json")));
    assert.ok(fs.existsSync(path.join(homeDir, ".claude.json")));
    assert.ok(fs.existsSync(path.join(homeDir, ".codex", "config.toml")));
    for (const entry of state.trustEntries) {
      if (entry.supported) {
        assert.equal(entry.trusted, true);
        assert.equal(entry.exactTrusted, true);
      }
    }
    const appliedOut = screen.renderScreen(state, 120, 30);
    assert.ok(appliedOut.includes("[已信任]"));
    assert.ok(appliedOut.includes("最近执行:"));
    assertScreenFits(state, "tab4-applied");

    // x opens confirm modal; y removes trust.
    tui.handleKeypress(state, "x", { name: "x" });
    assert.ok(state.modal);
    assert.equal(state.modal.title, "确认移除目录信任");
    tui.handleKeypress(state, "y", { name: "y" });
    assert.equal(state.modal, null);
    assert.ok(state.statusMessage.includes("信任移除完成: 成功 6, 跳过 0, 失败 0"));
    assert.ok(state.trustLastResults.every((r) => r.status === "OK"));
    for (const entry of state.trustEntries) {
      if (entry.supported) {
        assert.equal(entry.exactTrusted, false);
        assert.equal(entry.trusted, false);
      }
    }
    assertScreenFits(state, "tab4-removed");

    // Removing again is an idempotent SKIP batch.
    tui.handleKeypress(state, "x", { name: "x" });
    tui.handleKeypress(state, "y", { name: "y" });
    assert.ok(state.statusMessage.includes("信任移除完成: 成功 0, 跳过 6, 失败 0"));
    assert.ok(state.trustLastResults.every((r) => r.status === "SKIP"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T11 auto trust guardrails / locking / qoder-cn resolution
// ---------------------------------------------------------------------------

test("T11 isUnsafeAutoTrustDir blocks root and homeDir but allows project and temp subdirs", () => {
  const { root, homeDir, workDir } = setupDirs("trust-unsafe-");
  try {
    assert.equal(tm.isUnsafeAutoTrustDir("", homeDir), true);
    assert.equal(tm.isUnsafeAutoTrustDir("   ", homeDir), true);
    assert.equal(tm.isUnsafeAutoTrustDir("/", homeDir), true);
    assert.equal(tm.isUnsafeAutoTrustDir("C:\\", homeDir), true);
    assert.equal(tm.isUnsafeAutoTrustDir("C:/", homeDir), true);
    assert.equal(tm.isUnsafeAutoTrustDir(homeDir, homeDir), true);
    assert.equal(tm.isUnsafeAutoTrustDir(path.join(homeDir, "subdir"), homeDir), false);
    assert.equal(tm.isUnsafeAutoTrustDir(workDir, homeDir), false);
    assert.equal(tm.isUnsafeAutoTrustDir(path.join(workDir, "sub", "deep"), homeDir), false);
    const tmpSub = path.join(os.tmpdir(), "agent-router-probe-test-sub");
    assert.equal(tm.isUnsafeAutoTrustDir(tmpSub, homeDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T11 resolveTrustIdsForCli resolves qoder/qoder-cn and codearts adapters", () => {
  const { root, homeDir } = setupDirs("trust-resolve-");
  try {
    assert.deepEqual(tm.resolveTrustIdsForCli("qoder", { bin: "qoder" }, homeDir), ["qoder"]);
    assert.deepEqual(
      tm.resolveTrustIdsForCli("qoder", undefined, homeDir),
      ["qoder"]
    );
    fs.mkdirSync(path.join(homeDir, ".qoder-cn"), { recursive: true });
    assert.deepEqual(
      tm.resolveTrustIdsForCli("qoder", { bin: "qoder" }, homeDir),
      ["qoder", "qoder-cn"]
    );
    assert.deepEqual(
      tm.resolveTrustIdsForCli("qoder", { bin: "qoder-cn" }, homeDir),
      ["qoder-cn"]
    );
    assert.deepEqual(
      tm.resolveTrustIdsForCli("qoder", { bin: "C:/bin/.qoder-cn/qoder.exe" }, homeDir),
      ["qoder-cn"]
    );
    assert.deepEqual(tm.resolveTrustIdsForCli("codearts", { bin: "codearts" }, homeDir), [
      "codearts",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T22 qodercn/qoder-cn trust resolution and auto trust only touch ~/.qoder-cn/settings.json", () => {
  const { root, homeDir, workDir } = setupDirs("trust-qodercn-");
  try {
    // Both aliases precisely map to the built-in qoder-cn driver, even when ~/.qoder exists.
    fs.mkdirSync(path.join(homeDir, ".qoder"), { recursive: true });
    assert.deepEqual(tm.resolveTrustIdsForCli("qodercn", { bin: "qodercn" }, homeDir), ["qoder-cn"]);
    assert.deepEqual(tm.resolveTrustIdsForCli("qoder-cn", { bin: "qoder-cn" }, homeDir), ["qoder-cn"]);
    assert.deepEqual(tm.resolveTrustIdsForCli("qoder-cn", undefined, homeDir), ["qoder-cn"]);

    // Keep existing qoder behavior intact for comparison.
    assert.deepEqual(tm.resolveTrustIdsForCli("qoder", { bin: "qoder" }, homeDir), ["qoder"]);

    const qoderConfig = path.join(homeDir, ".qoder", "settings.json");
    const qoderCnConfig = path.join(homeDir, ".qoder-cn", "settings.json");
    writeJson(qoderConfig, { permissions: { trustDirectories: ["/existing/only"] } });
    const qoderBefore = fs.readFileSync(qoderConfig, "utf8");

    const res = tm.ensureAutoTrustForCli(
      "qodercn",
      { adapters: { qodercn: { bin: "qodercn" } } },
      workDir,
      { homeDir }
    );
    assert.equal(res.blocked, false);
    assert.deepEqual(res.applied, ["qoder-cn"]);
    assert.equal(fs.existsSync(qoderCnConfig), true);
    assert.ok(
      readJson(qoderCnConfig).permissions.trustDirectories.includes(
        tm.normalizeTrustPath(workDir, "native")
      )
    );
    assert.equal(fs.readFileSync(qoderConfig, "utf8"), qoderBefore);
    assert.deepEqual(readJson(qoderConfig).permissions.trustDirectories, ["/existing/only"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T11 ensureAutoTrustForCli writes minimally, skips inherited, blocks unsafe, protects corrupt JSON and locks", () => {
  const { root, homeDir, workDir } = setupDirs("trust-auto-");
  try {
    // Minimal write: only target CLI config is touched.
    const cfg = { adapters: { codebuddy: { bin: "codebuddy" } } };
    const res = tm.ensureAutoTrustForCli("codebuddy", cfg, workDir, { homeDir });
    assert.equal(res.attempted, true);
    assert.equal(res.blocked, false);
    assert.equal(res.reason, null);
    assert.deepEqual(res.applied, ["codebuddy"]);
    assert.deepEqual(res.skipped, []);
    assert.equal(res.results[0].status, "OK");
    assert.ok(fs.existsSync(path.join(homeDir, ".codebuddy", "settings.json")));
    assert.equal(fs.existsSync(path.join(homeDir, ".codeartsdoer")), false);
    assert.equal(fs.existsSync(path.join(homeDir, ".qoder")), false);
    assert.equal(fs.existsSync(path.join(homeDir, ".claude.json")), false);

    // Already trusted -> skip without rewrite.
    const again = tm.ensureAutoTrustForCli("codebuddy", cfg, workDir, { homeDir });
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.skipped, ["codebuddy"]);
    assert.equal(again.results[0].message, "已信任（跳过）");

    // Parent inherited trust -> skip.
    const parentDir = path.join(workDir, "p");
    const childDir = path.join(parentDir, "c");
    fs.mkdirSync(childDir, { recursive: true });
    const qoderPath = path.join(homeDir, ".qoder", "settings.json");
    writeJson(qoderPath, {
      permissions: {
        trustDirectories: [tm.normalizeTrustPath(parentDir, "native")],
      },
    });
    const inherited = tm.ensureAutoTrustForCli("qoder", {}, childDir, { homeDir });
    assert.deepEqual(inherited.applied, []);
    assert.deepEqual(inherited.skipped, ["qoder"]);
    assert.equal(inherited.results[0].status, "SKIP");
    assert.equal(inherited.results[0].message, "已通过父目录继承信任（跳过）");
    assert.equal(
      readJson(qoderPath).permissions.trustDirectories.length,
      1,
      "inherited trust must not write child entry"
    );

    // Unsafe dirs blocked with no writes.
    const blockedHome = tm.ensureAutoTrustForCli("codebuddy", cfg, homeDir, { homeDir });
    assert.equal(blockedHome.blocked, true);
    assert.equal(blockedHome.attempted, false);
    assert.deepEqual(blockedHome.applied, []);
    assert.deepEqual(blockedHome.results, []);
    assert.equal(blockedHome.reason, "拒绝自动信任根目录或用户主目录");
    const blockedRoot = tm.ensureAutoTrustForCli("codebuddy", cfg, "/", { homeDir });
    assert.equal(blockedRoot.blocked, true);

    // Corrupt JSON: FAIL result, no throw, bytes untouched.
    const codeartsPath = path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json");
    fs.mkdirSync(path.dirname(codeartsPath), { recursive: true });
    const broken = '{ "security": { "trustedFolders": [';
    fs.writeFileSync(codeartsPath, broken, "utf8");
    const corrupt = tm.ensureAutoTrustForCli("codearts", {}, workDir, { homeDir });
    assert.equal(corrupt.blocked, false);
    assert.equal(corrupt.results[0].status, "FAIL");
    assert.equal(corrupt.results[0].ok, false);
    assert.ok(corrupt.results[0].message.length > 0);
    assert.deepEqual(corrupt.applied, []);
    assert.equal(fs.readFileSync(codeartsPath, "utf8"), broken);

    // Stale lock (>10s mtime) is cleaned up and write succeeds.
    const qoderDir = path.join(root, "qoder-lock-work");
    fs.mkdirSync(qoderDir, { recursive: true });
    const qoderConfig = path.join(homeDir, ".qoder", "settings.json");
    const staleLock = `${qoderConfig}.lock`;
    fs.mkdirSync(path.dirname(qoderConfig), { recursive: true });
    fs.writeFileSync(staleLock, JSON.stringify({ pid: 999999, ts: Date.now() - 60000 }), "utf8");
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(staleLock, oldTime, oldTime);
    const staleRes = tm.ensureAutoTrustForCli("qoder", { adapters: { qoder: { bin: "qoder" } } }, qoderDir, {
      homeDir,
    });
    assert.deepEqual(staleRes.applied, ["qoder"]);
    assert.equal(fs.existsSync(staleLock), false);
    assert.ok(
      readJson(qoderConfig).permissions.trustDirectories.includes(
        tm.normalizeTrustPath(qoderDir, "native")
      )
    );

    // Fresh lock held by another process: waits then succeeds after release.
    const { spawn } = require("node:child_process");
    const claudeConfig = path.join(homeDir, ".claude.json");
    const freshLock = `${claudeConfig}.lock`;
    fs.writeFileSync(freshLock, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
    const releaser = spawn(
      process.execPath,
      [
        "-e",
        `setTimeout(() => { try { require("node:fs").rmSync(${JSON.stringify(freshLock)}, { force: true }); } catch {} }, 200);`,
      ],
      { stdio: "ignore" }
    );
    const lockedRes = tm.ensureAutoTrustForCli("claude", { adapters: { claude: { bin: "claude" } } }, qoderDir, {
      homeDir,
    });
    assert.deepEqual(lockedRes.applied, ["claude"]);
    assert.equal(fs.existsSync(freshLock), false);
    assert.equal(readJson(claudeConfig).projects[tm.normalizeTrustPath(qoderDir, "posix-upper-drive")].hasTrustDialogAccepted, true);
    try {
      releaser.kill();
    } catch {}
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T11 tools/lib/trust-manager.js re-exports the exact same surface as skill trust-manager", () => {
  const skillTm = require("../skills/multi-cli-agent-router/scripts/trust-manager.js");
  const toolTm = require("../tools/lib/trust-manager.js");
  assert.deepEqual(Object.keys(toolTm).sort(), Object.keys(skillTm).sort());
  for (const key of Object.keys(skillTm)) {
    assert.equal(toolTm[key], skillTm[key], `export ${key} is identical reference`);
  }
  for (const fn of [
    "writeJsonAtomic",
    "isUnsafeAutoTrustDir",
    "resolveTrustIdsForCli",
    "ensureAutoTrustForCli",
  ]) {
    assert.equal(typeof skillTm[fn], "function", `missing export ${fn}`);
  }
});

test("TUI Tab 4 confirm warns when target directory does not exist on disk", () => {
  const { root, homeDir, workDir } = setupDirs("trust-tui-missing-");
  try {
    const cooldownFile = path.join(root, "cooldown.json");
    const state = tui.createInitialState({ workDir, homeDir, cooldownFile });
    tui.handleKeypress(state, "4", { name: "4" });
    state.trustTargetDir = tm.normalizeTrustPath(
      path.join(root, "no-such-dir"),
      "native"
    );
    tui.handleKeypress(state, "a", { name: "a" });
    tui.handleKeypress(state, "\r", { name: "return" });
    assert.ok(state.modal);
    assert.ok(state.modal.lines.some((line) => line.includes("该目录当前在磁盘上不存在")));
    assert.ok(state.modal.lines.some((line) => line.includes("注意:")));
    tui.handleKeypress(state, "", { name: "escape" });
    assert.equal(state.modal, null);

    // Passing --dir only changes config workDir; trustTargetDir still defaults to terminal launch dir (baseWorkDir).
    const otherConfigDir = path.join(root, "isolated-config-dir");
    const stateWithDir = tui.createInitialState({
      local: true,
      dir: otherConfigDir,
      workDir,
      homeDir,
      cooldownFile,
    });
    assert.equal(stateWithDir.workDir, path.resolve(workDir, otherConfigDir));
    assert.equal(
      stateWithDir.trustTargetDir,
      tm.normalizeTrustPath(workDir, "native")
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// T26: backup before mutate + PID-aware lock recovery
// ---------------------------------------------------------------------------

test("T26 existing config gets .bak backup before mutation while new config does not", () => {
  const { root, homeDir, workDir } = setupDirs("trust-backup-");
  try {
    // New file: no .bak should be produced.
    let entries = tm.buildTrustEntries({}, workDir, homeDir);
    const codearts = findEntry(entries, "codearts");
    assert.equal(tm.applyTrustForCli(codearts, workDir, { homeDir }).status, "OK");
    assert.equal(fs.existsSync(`${codearts.configPath}.bak`), false);

    // Existing non-empty file: .bak preserves bytes before mutation.
    const cbPath = path.join(homeDir, ".codebuddy", "settings.json");
    writeJson(cbPath, { model: "keep", trustedDirectories: [] });
    const beforeApply = fs.readFileSync(cbPath, "utf8");
    entries = tm.buildTrustEntries({}, workDir, homeDir);
    const codebuddy = findEntry(entries, "codebuddy");
    assert.equal(tm.applyTrustForCli(codebuddy, workDir, { homeDir }).status, "OK");
    assert.equal(fs.existsSync(`${cbPath}.bak`), true);
    assert.equal(fs.readFileSync(`${cbPath}.bak`, "utf8"), beforeApply);

    // removeTrustForCli also backs up content immediately before removal.
    const beforeRemove = fs.readFileSync(cbPath, "utf8");
    entries = tm.buildTrustEntries({}, workDir, homeDir);
    const codebuddy2 = findEntry(entries, "codebuddy");
    assert.equal(tm.removeTrustForCli(codebuddy2, workDir, { homeDir }).status, "OK");
    assert.equal(fs.readFileSync(`${cbPath}.bak`, "utf8"), beforeRemove);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T26 withFileLock reclaims dead PID lock but does not delete live PID lock", () => {
  const { root } = setupDirs("trust-lockpid-");
  try {
    const target = path.join(root, "lock-target.json");
    const lockPath = `${target}.lock`;

    // Dead PID lock is reclaimed even when mtime is fresh.
    const dead = require("node:child_process").spawnSync(process.execPath, ["-e", ""]);
    assert.ok(Number.isInteger(dead.pid) && dead.pid > 0);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, ts: Date.now() }), "utf8");
    const value = tm.withFileLock(target, () => "reclaimed");
    assert.equal(value, "reclaimed");
    assert.equal(fs.existsSync(lockPath), false);

    // Live PID lock (current process) must not be reclaimed; wait times out.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    assert.throws(() => tm.withFileLock(target, () => "should-not-run"), /超时/);
    assert.equal(fs.existsSync(lockPath), true);
    fs.rmSync(lockPath, { force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("T27 native-upper-drive normalizes drive letter and codearts strictDriveCase rewrites lowercase folder in place", () => {
  assert.equal(
    tm.normalizeTrustPath("d:\\school\\navigation", "native-upper-drive"),
    "D:\\school\\navigation"
  );
  assert.equal(
    tm.normalizeTrustPath("D:\\school\\navigation\\", "native-upper-drive"),
    "D:\\school\\navigation"
  );

  const { root, homeDir } = setupDirs("trust-codearts-drivecase-");
  try {
    const targetDir = "d:\\school\\navigation";
    const configPath = path.join(homeDir, ".codeartsdoer", "cli-data", "settings.json");
    writeJson(configPath, {
      security: { trustedFolders: [targetDir, "D:\\keep-me"] },
      extraField: "keep",
    });

    let entries = tm.buildTrustEntries({}, targetDir, homeDir);
    let entry = findEntry(entries, "codearts");
    assert.equal(entry.exists, true);
    assert.equal(entry.exactTrusted, false);
    assert.equal(entry.trusted, false);

    const applied = tm.applyTrustForCli(entry, targetDir, { homeDir });
    assert.equal(applied.status, "OK");
    const data = readJson(configPath);
    assert.deepEqual(data.security.trustedFolders, ["D:\\school\\navigation", "D:\\keep-me"]);
    assert.equal(data.extraField, "keep");

    entries = tm.buildTrustEntries({}, targetDir, homeDir);
    entry = findEntry(entries, "codearts");
    assert.equal(entry.exactTrusted, true);
    assert.equal(entry.trusted, true);
    const before = fs.readFileSync(configPath, "utf8");
    const skipped = tm.applyTrustForCli(entry, targetDir, { homeDir });
    assert.equal(skipped.status, "SKIP");
    assert.equal(fs.readFileSync(configPath, "utf8"), before);

    // Duplicate lowercase entries collapse into a single uppercase canonical entry.
    writeJson(configPath, {
      security: {
        trustedFolders: [targetDir, targetDir, "C:\\other"],
      },
    });
    entries = tm.buildTrustEntries({}, targetDir, homeDir);
    entry = findEntry(entries, "codearts");
    assert.equal(entry.exactTrusted, false);
    const deduped = tm.applyTrustForCli(entry, targetDir, { homeDir });
    assert.equal(deduped.status, "OK");
    const dedupedAfterApply = readJson(configPath);
    assert.deepEqual(dedupedAfterApply.security.trustedFolders, [
      "D:\\school\\navigation",
      "C:\\other",
    ]);
    entries = tm.buildTrustEntries({}, targetDir, homeDir);
    assert.equal(findEntry(entries, "codearts").exactTrusted, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
