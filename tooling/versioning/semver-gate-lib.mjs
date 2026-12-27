// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// Semver gate over the public surface reports (NFR-18). Pure functions; no process access.
import { headerVersion } from './api-report-lib.mjs';

/** Parses `x.y.z[-pre]`; returns undefined for anything else. */
function parse(version) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/.exec(version ?? '');
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] } : undefined;
}

/** The version a report carries (SDK header comment or the config schema's version key). */
export function versionOf(report, kind) {
  const v = headerVersion(report);
  if (v === undefined) throw new Error(`${kind} report carries no version`);
  return v;
}

const VERSION_LINES = [
  /^\/\/ @mandate\/(?:connector-sdk|extension-kit) \S+ public API report/,
  /^export declare const (?:CONNECTOR_SDK|EXTENSION_KIT)_VERSION = ".*";?$/,
  /^\s*"x-mandate-(schema|sdk)-version":/,
];

/**
 * JSON Schema keywords whose addition to an existing schema object narrows what it accepts.
 * Values added inside an existing `enum` array widen it and are not matched here.
 */
const CONSTRAINT_KEYWORDS = new Set([
  'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern', 'format',
  'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties', 'const', 'not', 'enum',
  'additionalProperties', 'required', 'type', 'allOf', 'anyOf', 'oneOf', '$ref', 'items', 'prefixItems',
  'propertyNames', 'patternProperties', 'dependentRequired',
]);
const JSON_KEY = /^"((?:[^"\\]|\\.)*)":/;
/** An optional member of a .d.ts type body: `name?: T`, `readonly name?: T`, `name?(…)`, `'a-b'?: T`. */
const OPTIONAL_MEMBER = /^(?:readonly\s+)?(?:[\w$]+|'[^']*'|"[^"]*")\?\s*[:(<]/;
const DECL = /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(interface|type|class)\s/;

const SEP = '\u0000';

/**
 * Lines of a report keyed by their context: the path of enclosing opener lines. A line ending
 * with `{` or `[` opens a frame, a line starting with `}` or `]` closes one (`} | {` closes and
 * reopens: the next variant of the same declaration, as does a root line `| {` or `& {` right
 * after a declaration closed). Closing lines belong to the frame they
 * close. Repeated identical openers under one parent (array elements, overloads) are numbered.
 * Each entry records its frame path and the frame kind (`interface`, `literal`, `class`, `other`).
 */
function surface(text) {
  const root = { label: '', path: '', kind: 'root', children: new Map() };
  const stack = [root];
  const entries = [];
  const frames = new Set(['']);
  const push = (label, kind) => {
    const parent = stack[stack.length - 1];
    const n = parent.children.get(label) ?? 0;
    parent.children.set(label, n + 1);
    const path = `${parent.path}${SEP}${label}#${n}`;
    const frame = { label, path, kind, children: new Map(), base: label, variant: 0 };
    stack.push(frame);
    frames.add(path);
    return frame;
  };
  const variantOf = (closed) => {
    const parent = stack[stack.length - 1];
    const variant = closed.variant + 1;
    const label = `${closed.base} |${variant}`;
    const path = `${parent.path}${SEP}${label}`;
    stack.push({ label, path, kind: closed.kind, children: new Map(), base: closed.base, variant });
    frames.add(path);
  };
  // The last declaration closed at the root: a following root line `| {` or `& {` continues it.
  let lastClosed;
  for (const raw of text.split('\n')) {
    if (VERSION_LINES.some((re) => re.test(raw))) continue;
    const line = raw.trim().replace(/,$/, '');
    if (line === '') continue;
    const closes = (line.startsWith('}') || line.startsWith(']')) && stack.length > 1;
    const opens = line.endsWith('{') || line.endsWith('[');
    const top = stack[stack.length - 1];
    if (stack.length === 1 && lastClosed && /^[|&]/.test(line) && opens) {
      entries.push({ key: `${lastClosed.path}${SEP}${line}`, line, frame: lastClosed, parent: top });
      variantOf(lastClosed);
      lastClosed = undefined;
      continue;
    }
    entries.push({ key: `${top.path}${SEP}${line}`, line, frame: top, parent: stack[stack.length - 2] });
    if (stack.length === 1) lastClosed = undefined;
    if (closes) {
      const closed = stack.pop();
      if (opens) variantOf(closed);
      else if (stack.length === 1) lastClosed = closed;
    } else if (opens) {
      const parentKind = top.kind;
      let kind = 'other';
      if (parentKind === 'root') {
        const m = DECL.exec(line);
        kind = m ? (m[1] === 'type' ? 'literal' : m[1]) : 'other';
      } else if (parentKind === 'interface' || parentKind === 'literal') {
        kind = 'literal';
      }
      push(line, kind);
    }
  }
  return { entries, frames };
}

function counts(entries) {
  const m = new Map();
  for (const e of entries) m.set(e.key, (m.get(e.key) ?? 0) + 1);
  return m;
}

/** Why an added entry narrows the surface, or undefined when it is a pure addition. */
function narrowing(entry, oldFrames) {
  const { line, frame, parent } = entry;
  const existed = (f) => f !== undefined && oldFrames.has(f.path);
  // A JSON key listed in an existing schema's `required` array.
  if (frame.label.startsWith('"required": [') && existed(parent)) return `newly required ${line}`;
  // Every element of an existing `allOf` must hold, so a new element narrows.
  if (frame.label.startsWith('"allOf": [') && existed(frame)) return `allOf element added ${line}`;
  const key = JSON_KEY.exec(line);
  if (key && CONSTRAINT_KEYWORDS.has(key[1]) && existed(frame)) return `constraint added ${line}`;
  // A member consumers must now provide, inside an existing interface or type-literal body.
  if ((frame.kind === 'interface' || frame.kind === 'literal') && existed(frame) && !OPTIONAL_MEMBER.test(line)) {
    // Closers, and the opener of a further union or intersection variant (judged like `} | {`).
    if (line.startsWith('}') || line.startsWith(']') || (/^[|&]/.test(line) && line.endsWith('{'))) return undefined;
    return `required member added ${line}`;
  }
  return undefined;
}

const STRING_LITERAL = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`;
const TUPLE_ELEMENT = new RegExp(`, ${STRING_LITERAL}$`);
const READONLY_TUPLE_HEAD = new RegExp(`\\breadonly \\[(?:${STRING_LITERAL}(?:, ${STRING_LITERAL})*)?$`);
const UNION_MEMBER = new RegExp(` \\| ${STRING_LITERAL}$`);

/**
 * True when `newLine` is `oldLine` with string literals appended to one one-line literal list: elements
 * after the last element of a `[ ... ]` tuple (`, "c"` before the `]`) or members after the last member of
 * a `|` union (` | 'c'` before the `;`). The tuple must be a `readonly` one (a plain tuple has a fixed
 * length) and a JSON line (one that starts with a key) never qualifies. Any other difference is false (NFR-18).
 */
export function isAppendedLiteralList(oldLine, newLine) {
  if (JSON_KEY.test(newLine.trim())) return false;
  for (const [close, element] of [[']', TUPLE_ELEMENT], [';', UNION_MEMBER]]) {
    for (let at = newLine.indexOf(close); at !== -1; at = newLine.indexOf(close, at + 1)) {
      let head = newLine.slice(0, at);
      const tail = newLine.slice(at);
      for (let m = element.exec(head); m; m = element.exec(head)) {
        head = head.slice(0, m.index);
        if (close === ']' && !READONLY_TUPLE_HEAD.test(head)) break;
        if (head + tail === oldLine) return true;
      }
    }
  }
  return false;
}

const REQUIRED_OPENER = '"required": [';
const REQUIRED_ELEMENT = new RegExp(`^${STRING_LITERAL}$`);

/**
 * True when a removed entry loosens a JSON schema: a key (or the closer) of a `required` array, or the
 * `"required": [` opener of an array that disappears, while the object that held the array still exists
 * in the new report (NFR-18, ADR 0068). A `.d.ts` line never matches: only the JSON `required` frame does.
 */
function isLoosenedRequired(entry, newFrames) {
  const { line, frame, parent } = entry;
  if (line === REQUIRED_OPENER) return newFrames.has(frame.path);
  if (!frame.label.startsWith(REQUIRED_OPENER)) return false;
  if (!(REQUIRED_ELEMENT.test(line) || line === ']')) return false;
  return parent !== undefined && newFrames.has(parent.path);
}

/**
 * Keywords below which nothing is read as widened. Under `not`, `if` and `oneOf` a wider schema
 * accepts less, or may. A definition is used wherever it is referred to, which may be such a
 * place. The rest hold data, not a schema: an `anyOf` there is a value.
 */
const NARROWS_WHEN_WIDENED = new Set(['not', 'if', 'oneOf', '$defs', 'definitions', 'enum', 'const', 'default', 'examples']);

/**
 * A JSON schema that becomes the first of several `anyOf` alternatives (NFR-18, ADR 0092): the node
 * was `S` and is now `{ "anyOf": [S', …more] }`, with `anyOf` its only key. What `S` accepted is
 * still accepted when `S'` is no narrower, so the new report is read with `S'` in the node's place and
 * `S'` is compared with `S` by the rules for any other line; each such node counts as one added line.
 * Both texts are then written the same way, so that only the schema differs. Any other text, and any
 * other shape, comes back as it was given.
 */
function firstAlternatives(oldText, newText) {
  let before;
  let after;
  try {
    before = JSON.parse(oldText);
    after = JSON.parse(newText);
  } catch {
    return { oldText, newText, widened: [] };
  }
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const widened = [];
  const walk = (o, n, path) => {
    if (Array.isArray(o) && Array.isArray(n)) return n.map((value, i) => (i < o.length ? walk(o[i], value, `${path}/${i}`) : value));
    if (!isObject(o) || !isObject(n)) return n;
    const keys = Object.keys(n);
    if (keys.length === 1 && keys[0] === 'anyOf' && !Object.hasOwn(o, 'anyOf') && Array.isArray(n.anyOf) && n.anyOf.length > 1 && isObject(n.anyOf[0])) {
      widened.push(path);
      return walk(o, n.anyOf[0], path);
    }
    const out = {};
    for (const key of keys) out[key] = Object.hasOwn(o, key) && !NARROWS_WHEN_WIDENED.has(key) ? walk(o[key], n[key], `${path}/${key}`) : n[key];
    return out;
  };
  const read = walk(before, after, '');
  if (widened.length === 0) return { oldText, newText, widened };
  const write = (value) => `${JSON.stringify(value, null, 2)}\n`;
  return { oldText: write(before), newText: write(read), widened };
}

/** Splits the change into removed entries and added entries, each added one with its narrowing reason. */
function compare(givenOld, givenNew) {
  const { oldText, newText, widened } = firstAlternatives(givenOld, givenNew);
  const a = surface(oldText);
  const b = surface(newText);
  const ca = counts(a.entries);
  const cb = counts(b.entries);
  const removedEntries = [];
  for (const e of a.entries) {
    const left = cb.get(e.key) ?? 0;
    if (left > 0) cb.set(e.key, left - 1);
    else removedEntries.push(e);
  }
  const addedEntries = [];
  for (const e of b.entries) {
    const left = ca.get(e.key) ?? 0;
    if (left > 0) ca.set(e.key, left - 1);
    else addedEntries.push(e);
  }
  // The closing `};` of a root type declaration that was already a union of type literals (the frame
  // is a second or later variant) and became `} | {` in the same frame: a variant appended to the union.
  // A single literal that becomes a union is breaking (code reading its members stops compiling), and
  // so is a nested `};`. Every other line of the union is compared as usual, so a changed or removed
  // member or variant still counts (NFR-18).
  for (let i = removedEntries.length - 1; i >= 0; i -= 1) {
    const r = removedEntries[i];
    if (r.line !== '};' || r.frame.kind !== 'literal' || r.frame.path.split(SEP).length !== 2) continue;
    if (r.frame.variant === 0) continue;
    const at = addedEntries.findIndex((e) => e.line === '} | {' && e.frame.path === r.frame.path);
    if (at === -1) continue;
    addedEntries.splice(at, 1, { ...addedEntries[at], appended: true });
    removedEntries.splice(i, 1);
  }
  // A removed line and an added line of the same context that differ only by appended literals pair up
  // as one additive change (NFR-18).
  const removed = [];
  for (const r of removedEntries) {
    if (isLoosenedRequired(r, b.frames)) {
      addedEntries.push({ ...r, appended: true });
      continue;
    }
    const i = addedEntries.findIndex((e) => e.frame.path === r.frame.path && isAppendedLiteralList(r.line, e.line));
    if (i === -1) removed.push(r.line);
    else addedEntries.splice(i, 1, { ...addedEntries[i], appended: true });
  }
  // A key removed from a JSON `required` array loosens the schema (NFR-18, ADR 0068). Only the lines of
  // the `required` frame qualify (its elements, its closer, and its opener when the whole array goes) and
  // only while the object that held it is still in the new report; the lines of a removed property or
  // object stay removed lines. Each forgiven line counts as an added (additive) change.
  const added = widened.map((path) => `alternatives added at ${path}`);
  const narrowed = [];
  for (const e of addedEntries) {
    added.push(e.line);
    if (e.appended) continue;
    const why = narrowing(e, a.frames);
    if (why) narrowed.push(why);
  }
  return { removed, added, narrowed };
}

function compareVersions(o, n) {
  for (const k of ['major', 'minor', 'patch']) if (o[k] !== n[k]) return o[k] < n[k] ? -1 : 1;
  if (o.pre === n.pre) return 0;
  if (o.pre === undefined) return 1;
  if (n.pre === undefined) return -1;
  const x = o.pre.split('.');
  const y = n.pre.split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    if (x[i] === y[i]) continue;
    const nx = /^\d+$/.test(x[i]);
    const ny = /^\d+$/.test(y[i]);
    if (nx && ny) return Number(x[i]) < Number(y[i]) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Judges a report change against the version bump (NFR-18). Breaking: any removed or changed
 * line (lines are compared within their context), or an added line that narrows the surface
 * (a newly required key or member, an added schema constraint). Additive: other added lines, and a
 * schema that becomes the first of several `anyOf` alternatives (ADR 0092).
 * Deliberately conservative; it backs up review and does not replace it.
 */
export function judge(oldText, newText, oldVersion, newVersion) {
  const { removed, added, narrowed } = compare(oldText, newText);
  const kind = removed.length > 0 || narrowed.length > 0 ? 'breaking' : added.length > 0 ? 'additive' : 'none';
  const o = parse(oldVersion);
  const n = parse(newVersion);
  if (!o || !n) return { ok: false, kind, message: `invalid version (${oldVersion} -> ${newVersion})` };
  if (kind === 'none') {
    return compareVersions(o, n) > 0
      ? { ok: false, kind, message: `version goes down (${oldVersion} -> ${newVersion})` }
      : { ok: true, kind, message: 'no change to the public surface' };
  }
  const major = n.major > o.major;
  const minor = major || (n.major === o.major && n.minor > o.minor);
  const first = removed.length > 0 ? `removed or changed: ${removed[0]}` : narrowed[0] ?? added[0];
  if (kind === 'breaking') {
    return major
      ? { ok: true, kind, message: `breaking change, major bump ${oldVersion} -> ${newVersion}` }
      : { ok: false, kind, message: `breaking change needs a major bump (${oldVersion} -> ${newVersion}); first: ${first}` };
  }
  return minor
    ? { ok: true, kind, message: `additive change, bump ${oldVersion} -> ${newVersion}` }
    : { ok: false, kind, message: `additive change needs a minor bump (${oldVersion} -> ${newVersion}); first: ${first}` };
}
