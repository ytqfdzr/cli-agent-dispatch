"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  isPlainObject,
  sleepSync,
  writeTextAtomic,
  writeJsonAtomic,
} = require("./lib/utils.js");

const BUILTIN_IDS = new Set([
  "codearts",
  "codebuddy",
  "qoder",
  "qoder-cn",
  "claude",
  "codex",
]);
const SUPPORTED_FORMATS = ["json-array", "json-map", "json-nested-bool", "json-project-record"];
const PATH_STYLES = ["native", "posix", "posix-upper-drive", "native-lower-win32", "native-upper-drive"];

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function backupFileBeforeMutate(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    const bakPath = `${filePath}.bak`;
    fs.copyFileSync(filePath, bakPath);
    return bakPath;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

const LOCK_STALE_MS = 10000;
const LOCK_RETRY_MS = 30;
const LOCK_MAX_WAIT_MS = 2000;

function withFileLock(filePath, fn) {
  const lockPath = `${filePath}.lock`;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {}
  const startedAt = Date.now();
  let acquired = false;
  let lastError = null;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      acquired = true;
    } catch (err) {
      lastError = err;
      if (!err || err.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        let lockInfo = null;
        try {
          const raw = fs.readFileSync(lockPath, "utf8");
          const parsed = JSON.parse(raw);
          if (isPlainObject(parsed)) lockInfo = parsed;
        } catch {}
        const lockPid = lockInfo ? Number(lockInfo.pid) : NaN;
        if (Number.isInteger(lockPid) && lockPid > 0) {
          if (!isProcessAlive(lockPid)) {
            stale = true;
          } else {
            stale = false;
          }
        } else if (ageMs > LOCK_STALE_MS) {
          stale = true;
        }
      } catch (statErr) {
        if (statErr && statErr.code === "ENOENT") continue;
        stale = true;
      }
      if (stale) {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {}
        continue;
      }
      if (Date.now() - startedAt >= LOCK_MAX_WAIT_MS) {
        throw new Error(`获取文件锁超时: ${lockPath}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {}
  }
}

function withDriverLock(driver) {
  for (const method of ["apply", "remove"]) {
    const original = driver[method];
    if (typeof original !== "function") continue;
    driver[method] = function lockedCall(filePath, targetDir, ...rest) {
      return withFileLock(filePath, () => original.call(driver, filePath, targetDir, ...rest));
    };
  }
  return driver;
}

// ---------------------------------------------------------------------------
// path normalization / comparison
// ---------------------------------------------------------------------------

function stripExtendedPrefix(input) {
  let p = String(input == null ? "" : input).trim();
  if (/^\\\\\?\\UNC\\/i.test(p)) {
    p = "\\\\" + p.slice(8);
  } else {
    p = p.replace(/^\\\\\?\\/, "");
    p = p.replace(/^\/\/\?[\\/]/, "");
  }
  return p;
}

function normalizeTrustPath(dirPath, style = "native") {
  const cleaned = stripExtendedPrefix(dirPath);
  const pathApi = /^[A-Za-z]:[\\/]/.test(cleaned) ? path.win32 : path;
  let resolved = pathApi.resolve(cleaned);
  const root = pathApi.parse(resolved).root;
  while (resolved.length > root.length && /[\\/]$/.test(resolved)) {
    resolved = resolved.slice(0, -1);
  }
  if (style === "posix") {
    return resolved.replace(/\\/g, "/");
  }
  if (style === "posix-upper-drive") {
    let s = resolved.replace(/\\/g, "/");
    if (/^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
    return s;
  }
  if (style === "native-upper-drive") {
    if (/^[a-z]:[\\/]/.test(resolved)) return resolved[0].toUpperCase() + resolved.slice(1);
    return resolved;
  }
  if (style === "native-lower-win32") {
    return /^[A-Za-z]:[\\/]/.test(resolved) || process.platform === "win32"
      ? resolved.toLowerCase()
      : resolved;
  }
  return resolved;
}

function toComparePath(input) {
  let s = stripExtendedPrefix(input);
  s = s.replace(/\\+/g, "/").replace(/\/+/g, "/");
  if (/^[A-Za-z]:$/.test(s)) s += "/";
  if (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, "");
    if (s === "") s = "/";
  }
  return s;
}

function shouldFoldCase(a, b) {
  return (
    process.platform === "win32" ||
    (/^[A-Za-z]:\//.test(a) && /^[A-Za-z]:\//.test(b))
  );
}

function pathsEqual(a, b) {
  let sa = toComparePath(a);
  let sb = toComparePath(b);
  if (shouldFoldCase(sa, sb)) {
    sa = sa.toLowerCase();
    sb = sb.toLowerCase();
  }
  return sa === sb;
}

function isAncestorDir(parent, child) {
  let sp = toComparePath(parent);
  let sc = toComparePath(child);
  if (!sp || !sc) return false;
  if (shouldFoldCase(sp, sc)) {
    sp = sp.toLowerCase();
    sc = sc.toLowerCase();
  }
  if (sp === sc) return false;
  const prefix = sp.endsWith("/") ? sp : `${sp}/`;
  return sc.startsWith(prefix);
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

function readJsonObject(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: {}, error: null };
  }
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      return {
        exists: true,
        data: null,
        error: "配置文件根节点必须为 JSON 对象",
      };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return { exists: true, data: null, error: errorMessage(err) };
  }
}

function getByPath(obj, keyPath) {
  let cursor = obj;
  for (const key of keyPath) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, key)) {
      return undefined;
    }
    cursor = cursor[key];
  }
  return cursor;
}

function ensureByPath(obj, keyPath) {
  let cursor = obj;
  for (const key of keyPath) {
    if (!isPlainObject(cursor[key])) cursor[key] = {};
    cursor = cursor[key];
  }
  return cursor;
}

function emptyInspect() {
  return { trusted: false, exactTrusted: false, inheritedFrom: null, error: null };
}

// ---------------------------------------------------------------------------
// driver factories
// ---------------------------------------------------------------------------

function createJsonArrayDriver({ id, label, configPath, keyPath, pathStyle, strictDriveCase = false }) {
  const hasStrictDriveCaseMismatch = (item, targetDir) => {
    if (!strictDriveCase || typeof item !== "string") return false;
    if (!pathsEqual(item, targetDir)) return false;
    const formatted = normalizeTrustPath(targetDir, pathStyle);
    if (/^[A-Z]:/.test(formatted) && /^[a-z]:/.test(item)) return true;
    return false;
  };
  const driver = {
    id,
    label,
    format: "json-array",
    pathStyle,
    strictDriveCase,
    keyPath,
    configPath,
    inspect(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) {
        return { ...emptyInspect(), error: res.error };
      }
      if (!res.exists) return emptyInspect();
      const arr = getByPath(res.data, keyPath);
      if (!Array.isArray(arr)) return emptyInspect();
      let exact = false;
      let inheritedFrom = null;
      let inheritedLen = -1;
      const formattedTarget = normalizeTrustPath(targetDir, pathStyle);
      for (const item of arr) {
        if (typeof item !== "string") continue;
        if (pathsEqual(item, targetDir)) {
          if (strictDriveCase) {
            if (hasStrictDriveCaseMismatch(item, targetDir)) continue;
            if (/^[A-Z]:/.test(formattedTarget) && item[0] !== formattedTarget[0]) continue;
          }
          exact = true;
          continue;
        }
        if (isAncestorDir(item, targetDir)) {
          if (strictDriveCase && /^[A-Z]:/.test(formattedTarget) && item[0] !== formattedTarget[0]) {
            continue;
          }
          const len = toComparePath(item).length;
          if (len > inheritedLen) {
            inheritedLen = len;
            inheritedFrom = item;
          }
        }
      }
      return {
        trusted: exact || inheritedFrom !== null,
        exactTrusted: exact,
        inheritedFrom: exact ? null : inheritedFrom,
        error: null,
      };
    },
    apply(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      const data = res.exists && isPlainObject(res.data) ? res.data : {};
      const parentPath = keyPath.slice(0, -1);
      const leaf = keyPath[keyPath.length - 1];
      const parent = ensureByPath(data, parentPath);
      if (!Array.isArray(parent[leaf])) parent[leaf] = [];
      const formatted = normalizeTrustPath(targetDir, pathStyle);
      const arr = parent[leaf];
      const matchingIdx = [];
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        if (typeof item === "string" && pathsEqual(item, targetDir)) matchingIdx.push(i);
      }
      if (matchingIdx.length === 0) {
        arr.push(formatted);
      } else if (strictDriveCase) {
        const exactIdx = matchingIdx.find((i) => arr[i] === formatted);
        if (exactIdx === undefined) {
          arr[matchingIdx[0]] = formatted;
        }
        for (let k = matchingIdx.length - 1; k >= 0; k--) {
          const idx = matchingIdx[k];
          const keepIdx = exactIdx !== undefined ? exactIdx : matchingIdx[0];
          if (idx !== keepIdx) arr.splice(idx, 1);
        }
      }
      writeJsonAtomic(filePath, data);
    },
    remove(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      if (!res.exists) return;
      const arr = getByPath(res.data, keyPath);
      if (!Array.isArray(arr)) return;
      const next = arr.filter(
        (item) => !(typeof item === "string" && pathsEqual(item, targetDir))
      );
      if (next.length === arr.length) return;
      const parentPath = keyPath.slice(0, -1);
      const leaf = keyPath[keyPath.length - 1];
      const parent = ensureByPath(res.data, parentPath);
      parent[leaf] = next;
      writeJsonAtomic(filePath, res.data);
    },
  };
  return withDriverLock(driver);
}

function createJsonMapDriver({ id, label, configPath, keyPath, pathStyle, value }) {
  const mapValue = value || "TRUST_FOLDER";
  const trustedValues = new Set(["TRUST_FOLDER", "TRUST_PARENT", mapValue]);
  let keyPathArr = Array.isArray(keyPath) ? keyPath.slice() : [];

  function getMap(data) {
    if (keyPathArr.length === 0) return data;
    const val = getByPath(data, keyPathArr);
    return isPlainObject(val) ? val : null;
  }

  function ensureMap(data) {
    if (keyPathArr.length === 0) return data;
    return ensureByPath(data, keyPathArr);
  }

  const driver = {
    id,
    label,
    format: "json-map",
    pathStyle,
    keyPath: keyPathArr,
    configPath,
    inspect(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) {
        return { ...emptyInspect(), error: res.error };
      }
      if (!res.exists) return emptyInspect();
      const map = getMap(res.data);
      if (!map) return emptyInspect();
      let exactTrusted = false;
      let inheritedFrom = null;
      let inheritedLen = -1;
      for (const [key, val] of Object.entries(map)) {
        if (!trustedValues.has(val)) continue;
        if (pathsEqual(key, targetDir)) {
          exactTrusted = true;
          continue;
        }
        if (isAncestorDir(key, targetDir)) {
          const len = toComparePath(key).length;
          if (len > inheritedLen) {
            inheritedLen = len;
            inheritedFrom = key;
          }
        }
      }
      const trusted = exactTrusted || inheritedFrom !== null;
      return {
        trusted,
        exactTrusted,
        inheritedFrom: exactTrusted ? null : inheritedFrom,
        error: null,
      };
    },
    apply(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      const data = res.exists && isPlainObject(res.data) ? res.data : {};
      const map = ensureMap(data);
      let existingKey = null;
      for (const key of Object.keys(map)) {
        if (pathsEqual(key, targetDir)) {
          existingKey = key;
          break;
        }
      }
      const formatted = normalizeTrustPath(targetDir, pathStyle);
      map[existingKey || formatted] = mapValue;
      writeJsonAtomic(filePath, data);
    },
    remove(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      if (!res.exists) return;
      const map = getMap(res.data);
      if (!map) return;
      let changed = false;
      for (const key of Object.keys(map)) {
        if (pathsEqual(key, targetDir)) {
          delete map[key];
          changed = true;
        }
      }
      if (changed) writeJsonAtomic(filePath, res.data);
    },
  };
  return withDriverLock(driver);
}

function createJsonNestedBoolDriver({
  id,
  label,
  configPath,
  keyPath,
  pathStyle,
  boolKey,
}) {
  const nestedKeyPath =
    Array.isArray(keyPath) && keyPath.length >= 0 ? keyPath.slice() : ["projects"];
  const flagKey = boolKey || "hasTrustDialogAccepted";

  function getContainer(data) {
    if (nestedKeyPath.length === 0) return data;
    const val = getByPath(data, nestedKeyPath);
    return isPlainObject(val) ? val : null;
  }

  function ensureContainer(data) {
    if (nestedKeyPath.length === 0) return data;
    return ensureByPath(data, nestedKeyPath);
  }

  const driver = {
    id,
    label,
    format: "json-nested-bool",
    pathStyle,
    keyPath: nestedKeyPath,
    boolKey: flagKey,
    configPath,
    inspect(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) {
        return { ...emptyInspect(), error: res.error };
      }
      if (!res.exists) return emptyInspect();
      const container = getContainer(res.data);
      if (!container) return emptyInspect();
      let exact = false;
      for (const [key, val] of Object.entries(container)) {
        if (!pathsEqual(key, targetDir)) continue;
        if (isPlainObject(val) && val[flagKey] === true) {
          exact = true;
          break;
        }
      }
      return {
        trusted: exact,
        exactTrusted: exact,
        inheritedFrom: null,
        error: null,
      };
    },
    apply(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      const data = res.exists && isPlainObject(res.data) ? res.data : {};
      const container = ensureContainer(data);
      let existingKey = null;
      for (const key of Object.keys(container)) {
        if (pathsEqual(key, targetDir)) {
          existingKey = key;
          break;
        }
      }
      const formatted = normalizeTrustPath(targetDir, pathStyle);
      const targetKey = existingKey || formatted;
      if (!isPlainObject(container[targetKey])) container[targetKey] = {};
      container[targetKey][flagKey] = true;
      writeJsonAtomic(filePath, data);
    },
    remove(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      if (!res.exists) return;
      const container = getContainer(res.data);
      if (!container) return;
      let changed = false;
      for (const key of Object.keys(container)) {
        if (!pathsEqual(key, targetDir)) continue;
        const project = container[key];
        if (!isPlainObject(project)) continue;
        const keys = Object.keys(project);
        if (keys.length === 1 && Object.prototype.hasOwnProperty.call(project, flagKey)) {
          delete container[key];
          changed = true;
        } else if (Object.prototype.hasOwnProperty.call(project, flagKey) && project[flagKey] !== false) {
          project[flagKey] = false;
          changed = true;
        }
      }
      if (changed) writeJsonAtomic(filePath, res.data);
    },
  };
  return withDriverLock(driver);
}

function createJsonProjectRecordDriver({
  id,
  label,
  configPath,
  keyPath,
  pathStyle,
  version,
  source,
}) {
  const projectKeyPath =
    Array.isArray(keyPath) && keyPath.length > 0 ? keyPath.slice() : ["projects"];
  const trustSource = source || "flag";

  function getContainer(data) {
    if (projectKeyPath.length === 0) return data;
    const val = getByPath(data, projectKeyPath);
    return isPlainObject(val) ? val : null;
  }

  function ensureContainer(data) {
    if (projectKeyPath.length === 0) return data;
    return ensureByPath(data, projectKeyPath);
  }

  const driver = {
    id,
    label,
    format: "json-project-record",
    pathStyle,
    keyPath: projectKeyPath,
    configPath,
    inspect(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) {
        return { ...emptyInspect(), error: res.error };
      }
      if (!res.exists) return emptyInspect();
      const container = getContainer(res.data);
      if (!container) return emptyInspect();
      let exact = false;
      for (const [key, val] of Object.entries(container)) {
        if (!pathsEqual(key, targetDir)) continue;
        if (
          isPlainObject(val) &&
          typeof val.trustedAt === "string" &&
          val.trustedAt.length > 0
        ) {
          exact = true;
          break;
        }
      }
      return {
        trusted: exact,
        exactTrusted: exact,
        inheritedFrom: null,
        error: null,
      };
    },
    apply(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      const data = res.exists && isPlainObject(res.data) ? res.data : {};
      if (Number.isInteger(version) && data.version !== version) {
        data.version = version;
      }
      const container = ensureContainer(data);
      let existingKey = null;
      for (const key of Object.keys(container)) {
        if (pathsEqual(key, targetDir)) {
          existingKey = key;
          break;
        }
      }
      const formatted = normalizeTrustPath(targetDir, pathStyle);
      container[existingKey || formatted] = {
        trustedAt: new Date().toISOString(),
        source: trustSource,
      };
      writeJsonAtomic(filePath, data);
    },
    remove(filePath, targetDir) {
      const res = readJsonObject(filePath);
      if (res.error) throw new Error(res.error);
      if (!res.exists) return;
      const container = getContainer(res.data);
      if (!container) return;
      let changed = false;
      for (const key of Object.keys(container)) {
        if (!pathsEqual(key, targetDir)) continue;
        delete container[key];
        changed = true;
      }
      if (changed) writeJsonAtomic(filePath, res.data);
    },
  };
  return withDriverLock(driver);
}

// ---------------------------------------------------------------------------
// Codex TOML driver
// ---------------------------------------------------------------------------

function splitTextLines(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { eol, lines: text.split(/\r?\n/) };
}

function matchSectionHeader(line) {
  const m = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  return m[1].trim();
}

function parseTomlQuotedString(str) {
  const s = String(str == null ? "" : str).trim();
  if (s.length < 2) return null;
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1);
  }
  if (s.startsWith('"') && s.endsWith('"')) {
    let out = "";
    for (let i = 1; i < s.length - 1; i++) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < s.length - 1) {
        const next = s[i + 1];
        if (next === "\\" || next === '"') out += next;
        else if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else if (next === "r") out += "\r";
        else out += next;
        i++;
      } else {
        out += ch;
      }
    }
    return out;
  }
  return null;
}

function parseProjectSectionPath(inner) {
  if (!inner.startsWith("projects.")) return null;
  const rest = inner.slice("projects.".length).trim();
  return parseTomlQuotedString(rest);
}

function findProjectSections(lines) {
  const sections = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const inner = matchSectionHeader(lines[i]);
    if (inner !== null) {
      if (current) current.end = i;
      current = {
        headerLine: i,
        inner,
        keyPath: parseProjectSectionPath(inner),
        end: lines.length,
      };
      sections.push(current);
    }
  }
  return sections;
}

function parseTrustLevel(line) {
  const m = /^\s*trust_level\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
  if (!m) return null;
  return parseTomlQuotedString(m[1]);
}

function isKeyValueLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  if (matchSectionHeader(trimmed) !== null) return false;
  return /^[^=\s][^=]*=/.test(trimmed);
}

function formatCodexSectionHeader(targetPath) {
  if (targetPath.includes("'")) {
    const escaped = targetPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `[projects."${escaped}"]`;
  }
  return `[projects.'${targetPath}']`;
}

function createCodexDriver(configPath) {
  return withDriverLock({
    id: "codex",
    label: "Codex",
    format: "codex-toml",
    pathStyle: "native",
    configPath,
    inspect(filePath, targetDir) {
      if (!fs.existsSync(filePath)) return emptyInspect();
      let text;
      try {
        text = fs.readFileSync(filePath, "utf8");
      } catch (err) {
        return { ...emptyInspect(), error: errorMessage(err) };
      }
      const { lines } = splitTextLines(text);
      const sections = findProjectSections(lines);
      let exact = false;
      for (const section of sections) {
        if (!section.keyPath || !pathsEqual(section.keyPath, targetDir)) continue;
        for (let i = section.headerLine + 1; i < section.end; i++) {
          if (parseTrustLevel(lines[i]) === "trusted") {
            exact = true;
            break;
          }
        }
        if (exact) break;
      }
      return {
        trusted: exact,
        exactTrusted: exact,
        inheritedFrom: null,
        error: null,
      };
    },
    apply(filePath, targetDir) {
      const targetNative = normalizeTrustPath(targetDir, "native");
      const exists = fs.existsSync(filePath);
      const original = exists ? fs.readFileSync(filePath, "utf8") : "";
      const { eol, lines } = splitTextLines(original);
      const sections = findProjectSections(lines);
      const matching = sections.find(
        (section) => section.keyPath && pathsEqual(section.keyPath, targetNative)
      );
      if (matching) {
        let trustLineIdx = -1;
        for (let i = matching.headerLine + 1; i < matching.end; i++) {
          if (/^\s*trust_level\s*=/.test(lines[i])) {
            trustLineIdx = i;
            break;
          }
        }
        if (trustLineIdx >= 0) {
          const indent = (/^\s*/.exec(lines[trustLineIdx]) || [""])[0];
          lines[trustLineIdx] = `${indent}trust_level = "trusted"`;
        } else {
          let insertAt = matching.headerLine + 1;
          for (let i = matching.headerLine + 1; i < matching.end; i++) {
            if (isKeyValueLine(lines[i])) insertAt = i + 1;
          }
          lines.splice(insertAt, 0, 'trust_level = "trusted"');
        }
        writeTextAtomic(filePath, lines.join(eol));
        return;
      }
      let base = original;
      if (base.length > 0) {
        if (!base.endsWith("\n")) base += eol;
        if (!/\r?\n\r?\n$/.test(base)) base += eol;
      }
      const header = formatCodexSectionHeader(targetNative);
      const out = `${base}${header}${eol}trust_level = "trusted"${eol}`;
      writeTextAtomic(filePath, out);
    },
    remove(filePath, targetDir) {
      if (!fs.existsSync(filePath)) return;
      const targetNative = normalizeTrustPath(targetDir, "native");
      const original = fs.readFileSync(filePath, "utf8");
      const { eol, lines } = splitTextLines(original);
      const sections = findProjectSections(lines);
      const matching = sections.find(
        (section) => section.keyPath && pathsEqual(section.keyPath, targetNative)
      );
      if (!matching) return;
      const keyLines = [];
      for (let i = matching.headerLine + 1; i < matching.end; i++) {
        if (isKeyValueLine(lines[i])) keyLines.push(i);
      }
      const otherKeys = keyLines.filter(
        (idx) => !/^\s*trust_level\s*=/.test(lines[idx])
      );
      const trustLineIdx = keyLines.find((idx) => /^\s*trust_level\s*=/.test(lines[idx]));
      if (otherKeys.length === 0) {
        const endIdx = matching.end;
        lines.splice(matching.headerLine, endIdx - matching.headerLine);
        let out = lines.join(eol);
        if (original.endsWith("\n") && out.length > 0 && !out.endsWith(eol)) {
          out += eol;
        }
        writeTextAtomic(filePath, out);
        return;
      }
      if (trustLineIdx !== undefined) {
        const indent = (/^\s*/.exec(lines[trustLineIdx]) || [""])[0];
        lines[trustLineIdx] = `${indent}trust_level = "untrusted"`;
      } else {
        let insertAt = matching.headerLine + 1;
        for (let i = matching.headerLine + 1; i < matching.end; i++) {
          if (isKeyValueLine(lines[i])) insertAt = i + 1;
        }
        lines.splice(insertAt, 0, 'trust_level = "untrusted"');
      }
      writeTextAtomic(filePath, lines.join(eol));
    },
  });
}

// ---------------------------------------------------------------------------
// built-in drivers
// ---------------------------------------------------------------------------

function builtinConfigPath(...parts) {
  return (homeDir) => path.join(homeDir, ...parts);
}

const codeartsDriver = createJsonArrayDriver({
  id: "codearts",
  label: "CodeArts",
  configPath: builtinConfigPath(".codeartsdoer", "cli-data", "settings.json"),
  keyPath: ["security", "trustedFolders"],
  pathStyle: "native-upper-drive",
  strictDriveCase: true,
});

const codebuddyDriver = createJsonArrayDriver({
  id: "codebuddy",
  label: "CodeBuddy",
  configPath: builtinConfigPath(".codebuddy", "settings.json"),
  keyPath: ["trustedDirectories"],
  pathStyle: "posix",
});

const qoderDriver = createJsonArrayDriver({
  id: "qoder",
  label: "Qoder",
  configPath: builtinConfigPath(".qoder", "settings.json"),
  keyPath: ["permissions", "trustDirectories"],
  pathStyle: "native",
});

const qoderCnDriver = createJsonArrayDriver({
  id: "qoder-cn",
  label: "Qoder (CN)",
  configPath: builtinConfigPath(".qoder-cn", "settings.json"),
  keyPath: ["permissions", "trustDirectories"],
  pathStyle: "native",
});

const claudeDriver = createJsonNestedBoolDriver({
  id: "claude",
  label: "Claude",
  configPath: builtinConfigPath(".claude.json"),
  keyPath: ["projects"],
  pathStyle: "posix-upper-drive",
  boolKey: "hasTrustDialogAccepted",
});

const codexDriver = createCodexDriver(builtinConfigPath(".codex", "config.toml"));

const BUILTIN_TRUST_DRIVERS = [
  codeartsDriver,
  codebuddyDriver,
  qoderDriver,
  qoderCnDriver,
  claudeDriver,
  codexDriver,
];

// ---------------------------------------------------------------------------
// custom adapter.trust support
// ---------------------------------------------------------------------------

function expandCustomFile(file, homeDir) {
  const raw = String(file || "").trim();
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homeDir, raw.slice(2));
  }
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(homeDir, raw);
}

function isValidCustomTrust(trust) {
  if (!isPlainObject(trust)) return false;
  if (typeof trust.file !== "string" || trust.file.trim().length === 0) return false;
  if (!SUPPORTED_FORMATS.includes(trust.format)) return false;
  if (trust.keyPath !== undefined) {
    if (
      !Array.isArray(trust.keyPath) ||
      !trust.keyPath.every((k) => typeof k === "string" && k.length > 0)
    ) {
      return false;
    }
  }
  if (trust.pathStyle !== undefined && !PATH_STYLES.includes(trust.pathStyle)) {
    return false;
  }
  if (trust.strictDriveCase !== undefined && typeof trust.strictDriveCase !== "boolean") {
    return false;
  }
  if (trust.boolKey !== undefined && typeof trust.boolKey !== "string") return false;
  if (trust.value !== undefined && typeof trust.value !== "string") return false;
  if (trust.version !== undefined && !Number.isInteger(trust.version)) return false;
  if (
    trust.source !== undefined &&
    (typeof trust.source !== "string" || trust.source.trim().length === 0)
  ) {
    return false;
  }
  return true;
}

function createCustomDriver(cliId, adapter, homeDir) {
  const trust = adapter.trust || {};
  const filePath = expandCustomFile(trust.file, homeDir);
  const configPath = () => filePath;
  const pathStyle = PATH_STYLES.includes(trust.pathStyle) ? trust.pathStyle : "native";
  const label =
    typeof adapter.label === "string" && adapter.label.trim().length > 0
      ? adapter.label.trim()
      : cliId;

  if (trust.format === "json-array") {
    const keyPath =
      Array.isArray(trust.keyPath) && trust.keyPath.length > 0
        ? trust.keyPath.slice()
        : ["trustedDirectories"];
    return createJsonArrayDriver({
      id: cliId,
      label,
      configPath,
      keyPath,
      pathStyle,
      strictDriveCase: trust.strictDriveCase === true,
    });
  }
  if (trust.format === "json-map") {
    const keyPath = Array.isArray(trust.keyPath) ? trust.keyPath.slice() : [];
    return createJsonMapDriver({
      id: cliId,
      label,
      configPath,
      keyPath,
      pathStyle,
      value: trust.value || "TRUST_FOLDER",
    });
  }
  if (trust.format === "json-project-record") {
    const keyPath =
      Array.isArray(trust.keyPath) && trust.keyPath.length > 0
        ? trust.keyPath.slice()
        : ["projects"];
    return createJsonProjectRecordDriver({
      id: cliId,
      label,
      configPath,
      keyPath,
      pathStyle,
      version: trust.version,
      source: trust.source,
    });
  }
  const keyPath = Array.isArray(trust.keyPath) ? trust.keyPath.slice() : ["projects"];
  return createJsonNestedBoolDriver({
    id: cliId,
    label,
    configPath,
    keyPath,
    pathStyle,
    boolKey: trust.boolKey || "hasTrustDialogAccepted",
  });
}

// ---------------------------------------------------------------------------
// entries
// ---------------------------------------------------------------------------

function displayConfigPath(filePath, homeDir) {
  const normFile = String(filePath || "").replace(/\\/g, "/");
  const normHome = String(homeDir || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!normHome) return normFile;
  const fold = process.platform === "win32";
  const cmpFile = fold ? normFile.toLowerCase() : normFile;
  const cmpHome = fold ? normHome.toLowerCase() : normHome;
  if (cmpFile === cmpHome) return "~";
  if (cmpFile.startsWith(`${cmpHome}/`)) {
    return `~${normFile.slice(normHome.length)}`;
  }
  return normFile;
}

function buildEntry(driver, targetDir, homeDir) {
  const configPath = driver.configPath(homeDir);
  let exists = false;
  try {
    exists = fs.existsSync(configPath);
  } catch {}
  let info = emptyInspect();
  try {
    info = driver.inspect(configPath, targetDir) || emptyInspect();
  } catch (err) {
    info = { ...emptyInspect(), error: errorMessage(err) };
  }
  return {
    id: driver.id,
    label: driver.label,
    supported: true,
    unsupportedReason: null,
    configPath,
    displayConfigPath: displayConfigPath(configPath, homeDir),
    exists,
    trusted: Boolean(info.trusted),
    exactTrusted: Boolean(info.exactTrusted),
    inheritedFrom: info.inheritedFrom || null,
    error: info.error || null,
    _driver: driver,
  };
}

function buildUnsupportedEntry(cli, adapter, homeDir) {
  const label =
    isPlainObject(adapter) &&
    typeof adapter.label === "string" &&
    adapter.label.trim().length > 0
      ? adapter.label.trim()
      : cli;
  return {
    id: cli,
    label,
    supported: false,
    unsupportedReason: "未配置目录信任驱动",
    configPath: "",
    displayConfigPath: "",
    exists: false,
    trusted: false,
    exactTrusted: false,
    inheritedFrom: null,
    error: null,
    _driver: null,
  };
}

function buildTrustEntries(mergedCfg, targetDir, homeDir) {
  const home = homeDir || os.homedir();
  const entries = [];
  for (const driver of BUILTIN_TRUST_DRIVERS) {
    entries.push(buildEntry(driver, targetDir, home));
  }
  const adapters =
    mergedCfg && isPlainObject(mergedCfg.adapters) ? mergedCfg.adapters : {};
  for (const [cli, adapter] of Object.entries(adapters)) {
    if (BUILTIN_IDS.has(cli)) continue;
    if (isPlainObject(adapter) && isValidCustomTrust(adapter.trust)) {
      const driver = createCustomDriver(cli, adapter, home);
      entries.push(buildEntry(driver, targetDir, home));
    } else {
      entries.push(buildUnsupportedEntry(cli, adapter, home));
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// apply / remove
// ---------------------------------------------------------------------------

function inspectEntry(entry, targetDir) {
  if (!entry || !entry.supported || !entry._driver) {
    return {
      ...emptyInspect(),
      error: entry && entry.unsupportedReason ? entry.unsupportedReason : "未配置目录信任驱动",
    };
  }
  try {
    return entry._driver.inspect(entry.configPath, targetDir) || emptyInspect();
  } catch (err) {
    return { ...emptyInspect(), error: errorMessage(err) };
  }
}

function applyTrustForCli(entry, targetDir, options = {}) {
  const id = entry && entry.id;
  const configPath = (entry && entry.configPath) || "";
  if (!entry || !entry.supported || !entry._driver) {
    return {
      id,
      ok: false,
      status: "FAIL",
      configPath,
      message:
        (entry && entry.unsupportedReason) || "未配置目录信任驱动",
    };
  }
  const info = inspectEntry(entry, targetDir);
  if (info.error) {
    return { id, ok: false, status: "FAIL", configPath, message: info.error };
  }
  if (info.exactTrusted) {
    return {
      id,
      ok: true,
      status: "SKIP",
      configPath,
      message: "已信任（跳过）",
    };
  }
  try {
    backupFileBeforeMutate(configPath);
    entry._driver.apply(configPath, targetDir, { homeDir: options.homeDir });
    return {
      id,
      ok: true,
      status: "OK",
      configPath,
      message: "已添加目录信任",
    };
  } catch (err) {
    return {
      id,
      ok: false,
      status: "FAIL",
      configPath,
      message: errorMessage(err),
    };
  }
}

function removeTrustForCli(entry, targetDir, options = {}) {
  const id = entry && entry.id;
  const configPath = (entry && entry.configPath) || "";
  if (!entry || !entry.supported || !entry._driver) {
    return {
      id,
      ok: false,
      status: "FAIL",
      configPath,
      message:
        (entry && entry.unsupportedReason) || "未配置目录信任驱动",
    };
  }
  const info = inspectEntry(entry, targetDir);
  if (info.error) {
    return { id, ok: false, status: "FAIL", configPath, message: info.error };
  }
  if (!info.exactTrusted) {
    return {
      id,
      ok: true,
      status: "SKIP",
      configPath,
      message: "未在信任列表中（跳过）",
    };
  }
  try {
    backupFileBeforeMutate(configPath);
    entry._driver.remove(configPath, targetDir, { homeDir: options.homeDir });
    return {
      id,
      ok: true,
      status: "OK",
      configPath,
      message: "已移除目录信任",
    };
  } catch (err) {
    return {
      id,
      ok: false,
      status: "FAIL",
      configPath,
      message: errorMessage(err),
    };
  }
}

function runTrustBatch(mode, entries, selectedIds, targetDir, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const byId = new Map();
  for (const entry of list) {
    if (entry && entry.id) byId.set(entry.id, entry);
  }
  const ids = Array.isArray(selectedIds) ? selectedIds : [];
  const results = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) {
      results.push({
        id,
        ok: false,
        status: "FAIL",
        configPath: "",
        message: "未找到对应 CLI 条目",
      });
      continue;
    }
    let result;
    try {
      result =
        mode === "remove"
          ? removeTrustForCli(entry, targetDir, options)
          : applyTrustForCli(entry, targetDir, options);
    } catch (err) {
      result = {
        id,
        ok: false,
        status: "FAIL",
        configPath: entry.configPath || "",
        message: errorMessage(err),
      };
    }
    results.push(result);
  }
  return results;
}

function applyTrustBatch(entries, selectedIds, targetDir, options = {}) {
  return runTrustBatch("apply", entries, selectedIds, targetDir, options);
}

function removeTrustBatch(entries, selectedIds, targetDir, options = {}) {
  return runTrustBatch("remove", entries, selectedIds, targetDir, options);
}

// ---------------------------------------------------------------------------
// auto trust guardrails
// ---------------------------------------------------------------------------

function isUnsafeAutoTrustDir(dirPath, homeDir = os.homedir()) {
  const raw = String(dirPath == null ? "" : dirPath).trim();
  if (!raw) return true;
  let resolved;
  try {
    resolved = normalizeTrustPath(raw, "native");
  } catch {
    return true;
  }
  if (!resolved) return true;
  if (path.dirname(resolved) === resolved) return true;
  try {
    const root = path.parse(resolved).root;
    if (root && pathsEqual(resolved, root)) return true;
  } catch {}
  if (/^[A-Za-z]:[\\/]?$/.test(resolved)) return true;
  if (resolved === "/" || resolved === "\\") return true;
  if (homeDir) {
    let resolvedHome = String(homeDir);
    try {
      resolvedHome = normalizeTrustPath(homeDir, "native");
    } catch {}
    if (pathsEqual(resolved, resolvedHome)) return true;
  }
  return false;
}

function resolveTrustIdsForCli(cli, adapter, homeDir = os.homedir()) {
  if (cli === "qodercn" || cli === "qoder-cn") {
    return ["qoder-cn"];
  }
  if (cli === "qoder") {
    const bin = adapter && typeof adapter.bin === "string" ? adapter.bin : "";
    if (/qoder[-_]?cn/i.test(bin)) return ["qoder-cn"];
    const ids = ["qoder"];
    const home = homeDir || os.homedir();
    try {
      const cnDir = path.join(home, ".qoder-cn");
      if (fs.existsSync(cnDir) || fs.existsSync(path.join(cnDir, "settings.json"))) {
        ids.push("qoder-cn");
      }
    } catch {}
    return ids;
  }
  return [cli];
}

function ensureAutoTrustForCli(cli, mergedCfg, targetDir, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  if (isUnsafeAutoTrustDir(targetDir, homeDir)) {
    return {
      attempted: false,
      applied: [],
      skipped: [],
      blocked: true,
      reason: "拒绝自动信任根目录或用户主目录",
      results: [],
    };
  }
  const safeCfg = isPlainObject(mergedCfg) ? mergedCfg : {};
  const adapter =
    isPlainObject(safeCfg.adapters) && isPlainObject(safeCfg.adapters[cli])
      ? safeCfg.adapters[cli]
      : safeCfg.adapters
        ? safeCfg.adapters[cli]
        : undefined;
  const entries = buildTrustEntries(safeCfg, targetDir, homeDir);
  const targetIds = resolveTrustIdsForCli(cli, adapter, homeDir);
  const applied = [];
  const skipped = [];
  const results = [];

  for (const id of targetIds) {
    const entry = entries.find((item) => item.id === id);
    if (!entry) {
      results.push({
        id,
        ok: false,
        status: "FAIL",
        configPath: "",
        message: "未找到对应 CLI 条目",
      });
      continue;
    }
    if (!entry.supported) {
      results.push({
        id: entry.id,
        ok: true,
        status: "SKIP",
        configPath: entry.configPath || "",
        message: "未配置目录信任驱动",
      });
      skipped.push(entry.id);
      continue;
    }
    if (entry.error) {
      results.push({
        id: entry.id,
        ok: false,
        status: "FAIL",
        configPath: entry.configPath || "",
        message: entry.error,
      });
      continue;
    }
    if (entry.trusted) {
      results.push({
        id: entry.id,
        ok: true,
        status: "SKIP",
        configPath: entry.configPath || "",
        message: entry.inheritedFrom
          ? "已通过父目录继承信任（跳过）"
          : "已信任（跳过）",
      });
      skipped.push(entry.id);
      continue;
    }
    const res = applyTrustForCli(entry, targetDir, { homeDir });
    results.push(res);
    if (res.status === "OK") applied.push(entry.id);
    else if (res.status === "SKIP") skipped.push(entry.id);
  }

  return {
    attempted: true,
    applied,
    skipped,
    blocked: false,
    reason: null,
    results,
  };
}

module.exports = {
  BUILTIN_TRUST_DRIVERS,
  normalizeTrustPath,
  pathsEqual,
  isAncestorDir,
  buildTrustEntries,
  applyTrustForCli,
  removeTrustForCli,
  applyTrustBatch,
  removeTrustBatch,
  writeJsonAtomic,
  withFileLock,
  backupFileBeforeMutate,
  isProcessAlive,
  isUnsafeAutoTrustDir,
  resolveTrustIdsForCli,
  ensureAutoTrustForCli,
};
