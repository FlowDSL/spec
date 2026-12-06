#!/usr/bin/env node
// Reference implementation of the FlowDSL revision recipe
// (docs/reference/revisions.md): strict JSON parse, RFC 8785 canonical form,
// document hash, canonical lock, revision hash and flow interface digest.
//
// No dependencies beyond Node's standard library. YAML input needs js-yaml
// (already a dev dependency of this repo) and is parsed with JSON_SCHEMA.
//
//   node scripts/revision.mjs hash doc.flowdsl.(json|yaml) [lock.json]
//   node scripts/revision.mjs interface doc.flowdsl.(json|yaml) flowId
//
// The compatibility classifier is implemented in Go (flowdsl-go/pkg/compat).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------- strict JSON parse ----------

/** Parse JSON text, rejecting duplicate keys, lone surrogate escapes,
 *  non-finite numbers and trailing data. */
export function parseStrict(text) {
  let i = 0;
  const err = (m) => { throw new Error(`revision: ${m} at offset ${i}`); };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++; const obj = {}; const seen = new Set(); ws();
      if (text[i] === '}') { i++; return obj; }
      for (;;) {
        ws(); if (text[i] !== '"') err('expected a string key');
        const k = string();
        if (seen.has(k)) err(`duplicate key ${JSON.stringify(k)}`);
        seen.add(k); ws();
        if (text[i] !== ':') err('expected ":"');
        i++;
        Object.defineProperty(obj, k, { value: value(), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return obj; }
        err('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++; const arr = []; ws();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value()); ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        err('expected "," or "]"');
      }
    }
    if (c === '"') return string();
    for (const [lit, v] of [['true', true], ['false', false], ['null', null]]) {
      if (text.startsWith(lit, i)) { i += lit.length; return v; }
    }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) err('unexpected character');
    i += m[0].length;
    const n = Number(m[0]);
    if (!Number.isFinite(n)) err(`number ${m[0]} is not a finite double`);
    return n;
  };
  const string = () => {
    const start = i; i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') i++;
      else if (text.charCodeAt(i) < 0x20) err('control character in string');
      i++;
    }
    if (i >= text.length) err('unterminated string');
    i++;
    const s = JSON.parse(text.slice(start, i));
    checkWellFormed(s, () => err('lone surrogate in string'));
    return s;
  };
  const v = value(); ws();
  if (i !== text.length) err('trailing data after the document');
  return v;
}

function checkWellFormed(s, fail) {
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(k + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) fail();
      k++;
    } else if (c >= 0xdc00 && c <= 0xdfff) fail();
  }
}

// ---------- RFC 8785 ----------

/** RFC 8785 canonical JSON text of a plain value. */
export function canonicalize(v) {
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('revision: number is not finite');
    return JSON.stringify(v); // ECMAScript Number-to-String, -0 -> "0"
  }
  if (typeof v === 'string') {
    checkWellFormed(v, () => { throw new Error('revision: lone surrogate in string'); });
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return '[' + v.map(canonicalize).join(',') + ']';
  if (typeof v === 'object') {
    // Default sort compares UTF-16 code units, as RFC 8785 §3.2.3 requires.
    return '{' + Object.keys(v).sort().map((k) => canonicalize(k) + ':' + canonicalize(v[k])).join(',') + '}';
  }
  throw new Error(`revision: unsupported value of type ${typeof v}`);
}

export const sum = (text) => 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');
export const sumValue = (v) => sum(canonicalize(v));

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const checkDigest = (d, what) => { if (typeof d !== 'string' || !DIGEST.test(d)) throw new Error(`revision: ${what}: bad digest ${JSON.stringify(d)}`); };

export function documentHash(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('revision: a FlowDSL document must be a JSON object');
  return sumValue(doc);
}

// ---------- lock ----------

const byKey = (k) => (a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0);
const noDup = (list, k, what) => list.forEach((e, i) => { if (i && list[i - 1][k] === e[k]) throw new Error(`revision: lock ${what} ${e[k]} appears twice`); });

/** The canonical lock value (spec §3). */
export function canonicalLock(lock = {}) {
  const out = {};
  if (lock.runtime) {
    if (!lock.runtime.range) throw new Error('revision: lock runtime: empty range');
    out.runtime = { range: lock.runtime.range };
  }
  const nodes = [...(lock.nodes || [])].sort(byKey('id'));
  noDup(nodes, 'id', 'node');
  out.nodes = nodes.map((n) => {
    if (!n.id || !n.range || !n.version || !n.source) throw new Error(`revision: lock node ${n.id}: id, range, version and source are required`);
    checkDigest(n.manifestDigest, `lock node ${n.id}`);
    const v = { id: n.id, range: n.range, version: n.version, manifestDigest: n.manifestDigest, source: n.source };
    if (n.minRuntimeVersion) v.minRuntimeVersion = n.minRuntimeVersion;
    const scopes = {};
    for (const [prov, list] of Object.entries(n.scopes || {})) {
      const set = [...new Set((list || []).filter(Boolean))].sort();
      if (set.length) scopes[prov] = set;
    }
    if (Object.keys(scopes).length) v.scopes = scopes;
    return v;
  });
  const subs = [...(lock.subflows || [])].sort(byKey('name'));
  noDup(subs, 'name', 'subflow');
  out.subflows = subs.map((s) => {
    if (!s.name || !s.package) throw new Error(`revision: lock subflow ${s.name}: name and package are required`);
    checkDigest(s.revision, `lock subflow ${s.name} revision`);
    checkDigest(s.interface, `lock subflow ${s.name} interface`);
    return { name: s.name, package: s.package, revision: s.revision, interface: s.interface };
  });
  const schemas = [...(lock.schemas || [])].sort(byKey('name'));
  noDup(schemas, 'name', 'schema');
  out.schemas = schemas.map((s) => {
    if (!s.name) throw new Error('revision: lock schema: name is required');
    if (s.type !== 'openapi' && s.type !== 'asyncapi') throw new Error(`revision: lock schema ${s.name}: type must be openapi or asyncapi`);
    checkDigest(s.digest, `lock schema ${s.name}`);
    const v = { name: s.name, type: s.type, digest: s.digest };
    if (s.url) v.url = s.url;
    return v;
  });
  return out;
}

export function revisionHash(docHash, lock) {
  checkDigest(docHash, 'document hash');
  return sumValue({ flowdslRevision: 1, document: docHash, lock: canonicalLock(lock) });
}

// ---------- interface ----------

const isLocal = (ref) => ref === '#' || ref.startsWith('#/');

function pointer(doc, ref) {
  let cur = doc;
  if (ref === '#') return cur;
  for (const raw of ref.slice(2).split('/')) {
    const tok = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (cur === null || typeof cur !== 'object' || !(tok in cur)) throw new Error(`revision: ${ref}: ${tok} not found`);
    cur = cur[tok];
  }
  return cur;
}

/** Resolver over one document; external(ref) resolves non-local refs. */
export function resolver(doc, external) {
  const expandRef = (ref, stack) => {
    if (stack.has(ref)) throw new Error(`revision: $ref cycle at ${ref}`);
    stack.add(ref);
    try {
      if (!isLocal(ref)) {
        if (!external) throw new Error(`revision: external $ref needs a resolver: ${ref}`);
        return expand(external(ref), stack);
      }
      const target = pointer(doc, ref);
      if (/^#\/components\/events\/[^/]+$/.test(ref)) {
        if (!('payload' in target)) return {};
        return message(target.payload, stack);
      }
      return expand(target, stack);
    } finally {
      stack.delete(ref);
    }
  };
  const expand = (v, stack) => {
    if (Array.isArray(v)) return v.map((e) => expand(e, stack));
    if (v && typeof v === 'object') {
      if (typeof v.$ref === 'string') return expandRef(v.$ref, stack);
      return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, expand(e, stack)]));
    }
    return v;
  };
  const message = (m, stack) => {
    if (!m || typeof m !== 'object') throw new Error('revision: message reference must be an object');
    if (typeof m.$ref === 'string') return expandRef(m.$ref, stack);
    if ('schema' in m) return expand(m.schema, stack);
    throw new Error('revision: message reference has neither $ref nor schema');
  };
  const deref = (v) => {
    const seen = new Set();
    while (v && typeof v === 'object' && typeof v.$ref === 'string') {
      if (seen.has(v.$ref)) throw new Error(`revision: $ref cycle at ${v.$ref}`);
      seen.add(v.$ref);
      v = isLocal(v.$ref) ? pointer(doc, v.$ref) : external(v.$ref);
    }
    return v;
  };
  return { message: (m) => message(m, new Set()), expand: (v) => expand(v, new Set()), deref };
}

export function sinkNodes(flow) {
  const hasOut = new Set((flow.edges || []).map((e) => e.from));
  return Object.keys(flow.nodes || {}).filter((id) => !hasOut.has(id)).sort();
}

/** The interface value of flow flowId (spec §5). */
export function flowInterface(doc, flowId, external) {
  const flow = doc.flows?.[flowId];
  if (!flow) throw new Error(`revision: flow ${flowId} not found`);
  const r = resolver(doc, external);
  const entrypoints = (flow.entrypoints || []).map((ep) => r.message(ep.message));
  const outputs = {};
  for (const id of sinkNodes(flow)) {
    const node = r.deref(flow.nodes[id]) || {};
    let ports = node.outputs || [];
    if (!ports.length) ports = node.inputs || [];
    outputs[id] = ports.map((p) => ('message' in p ? r.message(p.message) : {}));
  }
  return { flowdslInterface: 1, entrypoints, outputs };
}

export const interfaceDigest = (doc, flowId, external) => sumValue(flowInterface(doc, flowId, external));

/** Resolve "name#/pointer" inside snapshots[name], expanding local refs there. */
export function snapshotResolver(snapshots = {}) {
  return (ref) => {
    const at = ref.indexOf('#');
    const name = at < 0 ? ref : ref.slice(0, at);
    const ptr = at < 0 ? '#' : ref.slice(at);
    const snap = snapshots[name];
    if (!snap) throw new Error(`revision: no snapshot ${name} for ${ref}`);
    return resolver(snap).expand(pointer(snap, ptr));
  };
}

// ---------- CLI ----------

async function load(path) {
  const text = readFileSync(path, 'utf8');
  if (/\.ya?ml$/i.test(path)) {
    const yaml = (await import('js-yaml')).default;
    // JSON_SCHEMA keeps dates and yes/no as strings; json:false rejects duplicate keys.
    const doc = yaml.load(text, { schema: yaml.JSON_SCHEMA, json: false });
    const noMerge = (x) => {
      if (Array.isArray(x)) x.forEach(noMerge);
      else if (x && typeof x === 'object') {
        if ('<<' in x) throw new Error('revision: YAML merge keys (<<) are not allowed');
        Object.values(x).forEach(noMerge);
      }
    };
    noMerge(doc);
    return parseStrict(JSON.stringify(doc));
  }
  return parseStrict(text);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, file, arg] = process.argv.slice(2);
  try {
    if (cmd === 'hash' && file) {
      const doc = await load(file);
      const lock = arg ? JSON.parse(readFileSync(arg, 'utf8')) : {};
      const dh = documentHash(doc);
      console.log(JSON.stringify({ documentHash: dh, revisionHash: revisionHash(dh, lock) }, null, 2));
    } else if (cmd === 'interface' && file && arg) {
      const doc = await load(file);
      console.log(JSON.stringify({ interface: interfaceDigest(doc, arg) }, null, 2));
    } else {
      console.error('usage: revision.mjs hash <doc> [lock.json] | interface <doc> <flowId>');
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
