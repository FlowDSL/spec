---
title: Revisions and Compatibility
description: How to pin a FlowDSL document by hash together with the node versions, sub-flows and external schemas it was tested with, and how to tell whether a new revision is compatible with an old one.
weight: 425
---

A **revision** is a FlowDSL document plus the exact dependencies it was tested with. Tools that store, install or run flows pin revisions by hash, so everyone can agree on what "version 1.4.2 of this flow" means and whether 1.4.3 can replace it.

This page defines:

- the **canonical form** and the **document hash**;
- the **lock** (resolved node manifests, sub-flows, external schema snapshots);
- the **revision hash**, which covers both;
- the **interface digest** of a flow, which a parent flow pins for a sub-flow;
- the **compatibility rules** that classify a change as `patch`, `minor` or `breaking`, and the **consent list** of things a person must agree to before an upgrade.

**Status:** draft companion to FlowDSL 1.0. Documents stay valid without it. Nothing here adds a field to `flowdsl.schema.json`; the lock lives next to the document, not inside it.

**Implementations:** Go, [`flowdsl-go/pkg/revision`](https://github.com/flowdsl/flowdsl-go/tree/main/pkg/revision) and [`pkg/compat`](https://github.com/flowdsl/flowdsl-go/tree/main/pkg/compat). JavaScript reference for the hashes: [`scripts/revision.mjs`](https://github.com/flowdsl/spec/blob/main/scripts/revision.mjs). Both pass the shared [test vectors](#test-vectors).

---

## 1. Canonical form

Hashes are computed over the **JSON Canonicalization Scheme** ([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)), written JCS below: object keys sorted by UTF-16 code units, no whitespace, numbers in ECMAScript `Number.prototype.toString` form, strings escaped only where JSON requires it.

Before canonicalizing, a document is parsed **strictly**:

- A duplicate key in any object is an error.
- The text must be valid UTF-8.
- Every number must be a finite IEEE 754 double. (JCS works on doubles: integers above 2<sup>53</sup> lose precision, so don't put them in documents.)
- A YAML document is first converted to JSON. A YAML feature JSON cannot hold is an error: merge keys (`<<`), anchors that change meaning, timestamps, binary, non-string keys. Parse YAML with a JSON-compatible schema (`js-yaml`'s `JSON_SCHEMA`, for example) so that `on`, `yes` or `2026-12-06` stay strings.

Formatting, key order and number spelling (`1.0`, `1`, `1e0`) never change a hash. Array order and every value do.

## 2. Document hash

```
documentHash = sha256( JCS(document) )
```

The document must be a JSON object. The hash covers everything in it, including `x-` extensions, titles and layout (`x-ui`): two documents with different text for a person are different documents. Whether such a change matters is the job of the [compatibility rules](#6-compatibility), not the hash.

## 3. The lock

The lock records what the document's ranges and references resolved to when the revision was built and tested.

```json
{
  "runtime": { "range": ">=0.2.0" },
  "nodes": [
    {
      "id": "flowdsl/mail-label",
      "range": "^0.1.0",
      "version": "0.1.3",
      "manifestDigest": "sha256:…",
      "minRuntimeVersion": "0.2.0",
      "source": "github.com/flowdsl/integrations@v0.1.3",
      "scopes": { "microsoft-365": ["Mail.ReadWrite"] }
    }
  ],
  "subflows": [
    { "name": "draft_reply", "package": "my-reply-drafts", "revision": "sha256:…", "interface": "sha256:…" }
  ],
  "schemas": [
    { "name": "openapi:crm", "type": "openapi", "url": "https://crm.example.com/openapi.json", "digest": "sha256:…" }
  ]
}
```

| Field | Meaning |
|---|---|
| `runtime.range` | The runtime version range the document declares. Optional. |
| `nodes[]` | One entry per node manifest the document uses. `id` is the manifest id; `range` the declared range; `version` the exact version it resolved to; `manifestDigest` is `sha256(JCS(manifest))`; `minRuntimeVersion` is copied from the manifest if set; `source` names where it came from; `scopes` maps a provider to the permission scopes the node needs there (manifest extension `x-scopes`, [§6.6](#66-node-manifests)). |
| `subflows[]` | One entry per sub-flow the document calls, by the logical `name` its invoke node uses. `revision` is the child's revision hash, `interface` its [interface digest](#5-flow-interface). |
| `schemas[]` | One entry per consumed OpenAPI or AsyncAPI document named in `externalDocs`. `name` is `openapi` or `asyncapi` for the single form, `openapi:<name>` or `asyncapi:<name>` for the named form. `digest` is `sha256(JCS(snapshot))`. References in the document resolve against the **snapshot**, never the live URL. |

How a document declares its node ranges and sub-flows is up to the profile using it for now (for example `x-marketplace.requires` and `x-marketplace.subflows`). A future FlowDSL version may add a field for it.

Schemas a flow **exposes** (an OpenAPI generated for its HTTP entrypoint, an AsyncAPI for events it publishes) are projections of the document, not dependencies. They are not in the lock: otherwise a change in the generator would change every revision hash.

### Canonical lock

Before hashing, the lock is put in canonical form:

1. `nodes` sorted by `id`, `subflows` by `name`, `schemas` by `name`, each by UTF-16 code units. An id or name that appears twice is an error.
2. Each provider's `scopes` list sorted and de-duplicated. Empty lists and an empty `scopes` object are omitted.
3. Optional fields (`runtime`, `minRuntimeVersion`, `scopes`, `url`) are omitted when empty. Unknown fields are dropped.
4. `nodes`, `subflows` and `schemas` are always present, as `[]` when empty.
5. Every digest is checked ([§7](#7-digests)). `nodes[].id`, `range`, `version` and `source` are required; `subflows[].name` and `package` are required; `schemas[].type` is `openapi` or `asyncapi`.

## 4. Revision hash

```
revisionHash = sha256( JCS({
  "flowdslRevision": 1,
  "document": documentHash,
  "lock": canonicalLock
}) )
```

`flowdslRevision` is the recipe version. It changes only if this recipe changes.

The lock is inside the hash on purpose. Two revisions with the same document but a different node version behave differently, and an installation pins behaviour. Rebuilding a flow against a newer node therefore produces a new revision, which should be published as a new version.

Fixtures, test evidence and publish records are **not** in the hash. They describe a revision; they don't change it.

A runtime that converts documents to its own internal form may keep its own hash of that form, but should label it with the revision hash (for example an `x-revision-hash` label) and report the revision hash in run records.

## 5. Flow interface

A parent flow that calls a child flow depends only on the child's **interface**: what the child accepts and what it ends with. Pinning the interface lets the child change internally without breaking the parent.

The interface of flow `F` in a document is:

- `entrypoints`: for each entry of `flows.F.entrypoints`, in order, the payload schema of its `message`.
- `outputs`: for each **sink node** of `F` (a node no edge of `F` starts from), keyed by node id, the payload schemas of its `outputs` ports in order. A sink with no output ports ends with the packet it received, so its `inputs` ports are used instead. A port with no `message` is `{}`.

Payload schemas are fully expanded:

- A `MessageRef` with `$ref` resolves to its target; with `schema`, to that schema.
- A reference to `#/components/events/X` resolves to the event's `payload` (itself a `MessageRef`). An event without a payload is `{}`.
- Every `$ref` inside a schema is replaced by its target, recursively. A reference cycle is an error: an interface must be finite.
- An external reference (`openapi:crm#/components/schemas/Lead`) resolves inside the matching schema **snapshot**; its own local references resolve inside that snapshot.

```
interface = sha256( JCS({
  "flowdslInterface": 1,
  "entrypoints": [ … ],
  "outputs": { "<node id>": [ … ] }
}) )
```

## 6. Compatibility

Compatibility is **computed** from two revisions, never declared by the publisher. An author can forget that a new node needs permission to send email; the computation can't.

The result is a **report**: a class, a list of classified changes with JSON Pointer paths, and a **consent list**.

### 6.1 Classes

| Class | Meaning | Who notices |
|---|---|---|
| `patch` | Copy, layout or delivery tuning | Nobody |
| `minor` | Behaviour changes, no contract breaks | Shown in change notes |
| `breaking` | A contract breaks, or the person must agree or answer | The person, before upgrading |

`none` means the two revisions are equivalent. A report's class is the highest class of its changes.

**Anything without a specific rule is at least `minor`.** An unknown change is never applied as a silent patch.

### 6.2 Direction

Whether a schema change breaks someone depends on who depends on it:

| Direction | Examples | May get | Breaking if |
|---|---|---|---|
| **accepted** | entrypoint messages; a child's entrypoint as seen by its parent; a consumed API message | looser | it gets **stricter** |
| **produced** | a sub-flow's outputs; events a `publish` node emits | stricter | it gets **looser** |
| **internal** | packets between nodes of the same revision | anything | never (`minor`): runs in flight finish on the revision they started on |
| unused | a named packet nobody references | anything | never (`patch`) |

A named packet, event or schema takes the direction of every place that references it, in either revision, transitively through `$ref`. Used both ways, any change that narrows or widens it is breaking.

A flow's sink outputs are **produced** only when the flow is used as a sub-flow (the caller says so). Otherwise they are internal. `publish` nodes are always produced.

Stricter and looser, by keyword:

| Change | Stricter | Looser |
|---|---|---|
| Property removed | ✓ (breaking either way: someone used it) | ✓ |
| Required property added | ✓ | |
| Optional property added | `minor` in every direction | |
| Property made required / no longer required | ✓ / | / ✓ |
| `additionalProperties` closed / opened | ✓ / | / ✓ |
| `type`: a type removed / added (`integer` counts as part of `number`) | ✓ / | / ✓ |
| `enum`: a value removed / added | ✓ / | / ✓ |
| A lower bound (`minLength`, `minimum`, `minItems`…) raised or added / lowered or removed | ✓ / | / ✓ |
| An upper bound (`maxLength`, `maximum`, `maxItems`…) lowered or added / raised or removed | ✓ / | / ✓ |
| `pattern`, `format`, `multipleOf` added / removed / changed | ✓ / / ✓ | / ✓ / ✓ |
| `title`, `description`, `examples`, `default`, `x-*` | `patch` | |
| Anything else (`oneOf`, `anyOf`, `allOf`, `not`, `const`, `$ref`, tuple `items`…) changed | ✓ | ✓ |

### 6.3 Document rules

| Change | Class |
|---|---|
| A packet change that breaks its direction ([§6.2](#62-direction)) | `breaking` |
| A flow added or removed; an entrypoint added, removed, or its message changed against the accepted direction | `breaking` |
| A node removed, or its `operationId` changed (state and parked runs refer to nodes) | `breaking` |
| A sub-flow's set of sink nodes changed (only when its outputs are produced) | `breaking` |
| A port added or removed on a node whose packets are accepted or produced | `breaking` |
| A node added; its `kind`, `runtime` or `idempotency` changed; a port added or removed on an internal node | `minor` |
| An edge added or removed, or its `when` changed | `minor` |
| An entrypoint `filter` changed; `servers`; the `flowdsl` version | `minor` |
| An internal packet changed; an optional property added anywhere | `minor` |
| `delivery` or `protocol` on an edge; `execution` on a node; flow `defaults` | `patch` |
| `title`, `summary`, `description`, `tags`, `x-ui`, `info` contact and license | `patch` |
| `info.version` | not a change (it is checked separately, [§6.7](#67-version-bumps)) |
| Anything else, including unknown `x-` fields | `minor` |

### 6.4 Lock rules

| Change | Class |
|---|---|
| A node manifest moves by a patch / minor / major version ([§6.7](#67-version-bumps), caret rule) | the same class: `patch` / `minor` / `breaking` |
| A node manifest moves to a lower version | at least `minor` |
| A manifest digest changes without a version change | `breaking` |
| A provider scope no node needed before | `breaking` + consent `newScopes` |
| A sub-flow moves to a revision with the same interface | `minor` |
| A sub-flow's interface changes | compared by [§6.2](#62-direction): the child's entrypoints are accepted, its outputs produced. Without both interfaces at hand, `breaking` |
| A schema snapshot changes | each message that references it is compared by its direction. Without both snapshots at hand, `breaking`. A change only in parts nobody references is `patch` |
| A node, sub-flow or snapshot added to or removed from the lock | `minor` (its effect shows in the document rules) |
| `runtime.range` changed | `minor` |

### 6.5 Inputs and the consent list

Inputs are values a person supplies once and keeps: a node manifest's `settingsSchema`, or a profile's setup questions written as a JSON Schema. A kept answer must stay valid, so inputs follow their own rules:

| Change | Class |
|---|---|
| A new required input with no default | `breaking` + consent `newRequiredInputs` |
| A default removed from a required input | `breaking` + consent `newRequiredInputs` |
| An input made required, with no default | `breaking` + consent `newRequiredInputs` |
| An input's schema made stricter (a type narrowed, an `enum` value removed, a bound tightened…), with no migration for the kept answer | `breaking` + consent `newRequiredInputs` |
| A new optional input, or one with a default; a default changed; an input removed | `minor` |
| `title`, `description` | `patch` |

The **consent list** is separate from the class. An upgrade with any item in it always asks the person, whatever its class and whatever the installation's update policy.

| Item | Shown to the person as |
|---|---|
| `newScopes[]` (`provider`, `scope`, `node`) | "Also needs to: send email as you" |
| `newConnections[]` | "Connect your calendar" |
| `newRequiredInputs[]` (`id`, `ask`) | the new questions only. `ask` is the input's `title`, else its `description`, else its id |
| `items[]` (`kind`, `detail`) | profile-defined: an approval step removed, data kept longer, a different billing unit… |

An upgrade may be applied without asking only when its class is within what the installation allows **and** the consent list is empty.

Profiles add rules for their own fields (setup questions, approvals, billing units) on top of these, and claim the paths they handle so the generic rules don't also report them.

### 6.6 Node manifests

The same rules classify two versions of a [node manifest](/docs/reference/node-manifest):

| Change | Class |
|---|---|
| `id` changed; a port removed | `breaking` |
| An input port's `schema` | accepted direction |
| An output port's `schema` | produced direction |
| A port added | `minor` |
| `settingsSchema` | input rules ([§6.5](#65-inputs-and-the-consent-list)) |
| A scope added to `x-scopes` | `breaking` + consent `newScopes`; a scope dropped is `minor` |
| `minRuntimeVersion` raised / lowered or removed | `minor` / `patch` |
| `name`, `description`, `summary`, `icon`, `color`, `tags`, `docsUrl`, `repoUrl`, `author`, `license` | `patch` |
| `version`, `published`, `publishedAt` | not a change |
| Anything else (`runtime`, `kind`, `language`, `dependencies`…) | `minor` |

`x-scopes` lists the permission scopes the node needs, per provider, so tools can tell what an upgrade newly needs without running the node's code:

```json
{ "x-scopes": { "microsoft-365": ["Mail.ReadWrite"], "google": ["https://www.googleapis.com/auth/gmail.modify"] } }
```

### 6.7 Version bumps

Versions of revision-pinned documents (`info.version`) and of manifests are strict [Semantic Versioning 2.0.0](https://semver.org). One version maps to one revision forever.

The bump a class needs follows the caret rule used by version ranges (`^`):

| From | `patch` needs | `minor` needs | `breaking` needs |
|---|---|---|---|
| `1.y.z` and up | `1.y.(z+1)` | `1.(y+1).0` | `2.0.0` |
| `0.y.z` | `0.y.(z+1)` | `0.y.(z+1)` | `0.(y+1).0` |
| `0.0.z` | `0.0.(z+1)` | `0.0.(z+1)` | `0.0.(z+1)` (`^0.0.z` matches one version only) |

The new version must be higher than the old one. A larger bump than needed is allowed. A tool that publishes revisions refuses a declared bump smaller than the computed class needs.

Ranges: `1.2.3` or `=1.2.3`, `>`, `>=`, `<`, `<=`, `^1.2.3`, `~1.2.3`, `1.x`, `1.2.x`, `*`, space-separated (all must hold), `||` (any set holds). A pre-release version satisfies a range only when a comparator in the same set names a pre-release of the same `major.minor.patch`.

## 7. Digests

A digest is written `sha256:` followed by 64 lowercase hex characters. The first 12 hex characters are a **display form** only: it never resolves to a revision.

## Test vectors

[`vectors/revisions.json`](https://github.com/flowdsl/spec/blob/main/vectors/revisions.json) holds canonical-form, document-hash, revision-hash, interface and compatibility cases with their expected results. An implementation of this page should pass all of them:

```bash
node scripts/check-revision-vectors.mjs
```
