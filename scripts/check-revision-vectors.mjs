#!/usr/bin/env node
// Checks scripts/revision.mjs against vectors/revisions.json.
// The compat, manifests, bumps and ranges sections are checked by the Go
// implementation (flowdsl-go: go test ./pkg/compat).

import { readFileSync } from 'node:fs';
import {
  parseStrict, canonicalize, sum, documentHash, canonicalLock, revisionHash,
  interfaceDigest, snapshotResolver,
} from './revision.mjs';

const v = parseStrict(readFileSync(new URL('../vectors/revisions.json', import.meta.url), 'utf8'));
let failed = 0;
let passed = 0;
const ok = (cond, msg) => { if (cond) passed++; else { failed++; console.error('FAIL', msg); } };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

for (const c of v.canonical) {
  const text = canonicalize(parseStrict(c.input));
  ok(text === c.canonical, `canonical ${c.name}: ${text}`);
  ok(sum(text) === c.digest, `canonical ${c.name} digest`);
}
for (const c of v.invalidJSON) ok(throws(() => parseStrict(c.input)), `invalidJSON ${c.name} should fail`);

const byName = {};
for (const c of v.revisions) {
  byName[c.name] = c;
  const dh = documentHash(c.document);
  ok(dh === c.documentHash, `revision ${c.name} documentHash`);
  ok(canonicalize(canonicalLock(c.lock)) === c.canonicalLock, `revision ${c.name} canonicalLock`);
  ok(revisionHash(dh, c.lock) === c.revisionHash, `revision ${c.name} revisionHash`);
}
for (const c of v.revisions) if (c.sameAs) ok(c.revisionHash === byName[c.sameAs].revisionHash, `revision ${c.name} sameAs ${c.sameAs}`);
for (const c of v.invalidLocks) ok(throws(() => canonicalLock(c.lock)), `invalidLocks ${c.name} should fail`);

for (const c of v.interfaces) {
  ok(interfaceDigest(c.document, c.flow, snapshotResolver(c.snapshots)) === c.interface, `interface ${c.name}`);
}
for (const c of v.invalidInterfaces) ok(throws(() => interfaceDigest(c.document, c.flow)), `invalidInterfaces ${c.name} should fail`);

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
