# Event id format, version 1

**Status:** normative draft, 2026-12-11, amended by review round 2 (findings R2A-04, R2A-05, R2A-07, R2A-13,
R2B-03, R2B-08, R2B-15, R2B-16) before ID01 generates the vectors (decision register DR-04, DR-05; owner decision
`docs/decisions/2026-12-review-round-1.md` item 2). Frozen when release 0.1 is published. After that, a change
that alters any id is a new format version, never an edit to this one.

**Why it is written down.** Ids are stored forever, computed on phones, hubs and objects, and recomputed by every
receiver. Today they are defined by what `packages/graph-eventstore/src/EventHash.ts` does
(`canonicalStringify`, `hashEvent`), pinned by golden tests. A second implementation, or a change in how Effect's
`Schema` encodes a value, could fork ids silently. This document is the definition; the code and its test vectors
follow it.

## 1. The id

```
id = "b" ‖ base32lower_nopad( 0x12 ‖ 0x20 ‖ SHA-256( UTF-8( canonical(preimage) ) ) )
```

- `"b"` is the multibase prefix for RFC 4648 base32, lowercase, no padding.
- `0x12 0x20` is the multihash header for SHA2-256 with a 32-byte digest.
- The result is 56 characters (`"b"` and ⌈34 · 8 / 5⌉ = 55 base32 characters). Version 1 has no version marker inside the id; the version is a property of the
  registry and the store (section 7).

## 2. The preimage

A JSON object with exactly four members:

| Member | Value |
|---|---|
| `tag` | the event's tag, a string |
| `payload` | the payload **encoded by the writer's registry at the revision it writes** (recorded as `rev`, below), then normalised by section 3; personal fields replaced by commitments (section 4); an occurrence nonce for `occurrence` tags (section 5). Receivers hash the stored encoding as sent and never re-encode (section 6) |
| `occurredAt` | milliseconds since the Unix epoch, an integer, truncated (not rounded) from the clock's value |
| `backlinks` | an object from backlink name to the parent's id; optional backlinks that are absent are omitted, not `null`; a union backlink holds the one id it points at |

Nothing else enters the preimage: not the actor's signature, not the receipt time, not the store position, not
the domain label, not the payload revision.

**The stored form records the revision.** Every stored and sent event carries `rev`, the index of the payload
revision its writer encoded with, outside the preimage like `persistedAt`. Decoders select the revision by `rev`,
never by which shape decodes (a revision that only changes meaning, minutes to seconds under the same field name,
is otherwise invisible). A reader whose registry is older than `rev` keeps the event encoded and undecoded
(`NEWER_REVISION`, `evolution.md` §2 rule 2). Rows written before `rev` existed are read by shape, as today.

**The reserved members are schema members.** `$nonce` (section 5) and the `$personal` commitments (section 4) are
declared members of the payload schema the registry builds, not added beside it, so a decode followed by an encode
keeps them and keeps the id. Payload decoding refuses excess properties (`onExcessProperty: "error"`): a reader
never silently drops a field it does not know.

## 3. Canonical form

The canonical form is **JSON Canonicalization Scheme, RFC 8785 (JCS)**, applied to the preimage after these
rules:

1. **Members whose value is `undefined` are omitted.** `null` is kept: it survives a JSON round trip, so it is
   content. Arrays keep their order; an `undefined` element is `null`.
2. **Object members are sorted by UTF-16 code units** (JCS's rule; the same as JavaScript's default `sort`).
3. **Numbers** are written as ECMAScript's `Number::toString` (JCS's rule). Non-finite numbers are refused at
   encode time. A schema that needs exact decimals or large integers encodes them as strings.
4. **Strings are NFC-normalised** in the payload encode step, before hashing, for every string the schema
   produces, including object keys that come from data. A field that must keep its exact code points declares
   `Canonical.raw` and is hashed as given.
5. **Refused strings.** A string containing U+0000, or a lone surrogate, fails to encode with
   `PayloadNotCanonical`. Postgres `jsonb` refuses both, so accepting them elsewhere would leave a chain that
   can never reach the hub.
6. **Dates and times inside payloads** are whatever the schema encodes them to (an ISO string for
   `S.DateTimeUtc`); the canonical form does not interpret them. Because that makes ids depend on a schema
   library's encoding, the library wraps the schemas it recommends for payloads (dates and times, `BigDecimal`,
   the `Geo` types) and the test vectors pin each one's encoded form (section 8): an Effect upgrade that changes
   an encoding fails the vectors instead of forking ids.

**Equivalence with today.** For every payload that contains no NFD string, no U+0000 and no lone surrogate, rules
1–3 produce exactly the bytes `canonicalStringify` produces today, so existing ids are unchanged. Stored events
keep their stored encoded payload and are re-hashed from it, never re-encoded, so an old event with an NFD string
keeps its id; NFC applies to new appends. Before a store with existing data adopts version 1, an audit counts the
events that would differ (for RouteLab, todo RL02 in its migration milestone).

## 4. Personal fields: salted commitments

A payload field declared `Personal.field(schema, { subject })` (the design is in
`docs/architecture/personal-data.md`) does not enter the preimage as its value. It enters as a commitment:

```
commitment = { "$personal": "b" ‖ base32lower_nopad( SHA-256( salt ‖ UTF-8( canonical(value) ) ) ) }
```

- `salt` is 16 bytes, **derived** as section 4.1 says, unique per (event, field path), and secret. It lives only
  in the encrypted sidecar, next to the value. Receivers verify `H(salt ‖ value)` whatever produced the salt, so
  the derivation is the writer's obligation, not part of what a receiver checks.
- `canonical(value)` is section 3 applied to the field's encoded value.
- The stored payload holds the commitment in place of the value, so the stored payload, the wire payload and the
  preimage agree byte for byte. Readers that hold the subject's key replace the commitment with the value on
  decode; readers that do not see `Personal.Redacted`, and after erasure `Personal.Erased`.

Consequences, which are the point:

- **Erasure changes no id.** Destroying the subject's key makes the value and the salt unreadable; the commitment
  stays and still verifies the id.
- **No dictionary attack.** Without the salt, a commitment reveals nothing about a low-entropy value such as a
  name. An unsalted hash would.
- **Ids of stubs and known ids carry no personal content.** A copy that keeps only ids past a horizon keeps
  nothing that names a person.
- **Equality without plaintext.** Uniqueness requirements over a personal field ("one account per email address")
  use a keyed blind index, `HMAC(deploymentKey, NFC(value))`, kept in the hub's index and never in the preimage.

**Several subjects in one field.** A personal field inside an array names its subject per element
(`Personal.field(schema, { subject: (element) => element.person })`); its commitment and sidecar path carry the
element's index. The registry refuses `Personal.field` as a record key (commitments replace values, not keys)
and a personal field nested inside another. An optional personal field that is absent has no commitment, so a
receiver learns that it is absent: presence is not hidden, and the documentation says so.

### 4.1 Where salts and nonces come from

Salts (section 4) and occurrence nonces (section 5) are derived, not drawn fresh, so that a retry, a duplicate
delivery or a second replica produces the same bytes and therefore the same ids:

```
seed  = 32 bytes, chosen once per command invocation (see below)
salt  = HMAC-SHA256(seed, "ges/salt/v1"  ‖ tag ‖ 0x00 ‖ fieldPath ‖ 0x00 ‖ indexInChain)[0..16]
nonce = HMAC-SHA256(seed, "ges/nonce/v1" ‖ tag ‖ 0x00 ‖ indexInChain)[0..16]
```

`indexInChain` is the event's position in the drafted chain, as a decimal string; `fieldPath` includes array
indexes. The seed is:

| Writer | Seed |
|---|---|
| A command run through a surface | 32 random bytes the client generates and sends as the request's idempotency key; a client retry after a timeout resends it, so a write that committed before the timeout is not appended twice |
| A command run in process | 32 random bytes generated when the run starts, kept across the library's conflict retries (`retryOnConflict`) |
| A command on a device | as in process, persisted with the draft until the hub acknowledges it |
| A reaction | `HMAC-SHA256(reactionKey, triggeringEventId ‖ reactionName)`, so every delivery and replica agrees |
| A history rewrite | `HMAC-SHA256(rewriteKey, oldEventId)`; devices that apply the alias map receive `rewriteKey` with it, or receive the rewritten events |

The seed is as secret as the salts it yields: it is never stored with the event, never logged, and sent only
over an authenticated channel. A modified writer can choose any seed; that only lets it choose its own salts,
which it could already do.

**Content identity and personal fields.** Two independent writers that record the same content with different
seeds produce different salts, so two events. For a tag with a personal field, content identity therefore holds
per command run, not across writers. `Registry.define` requires such a tag either to declare a natural key over
non-personal fields (`oneFactPer: [...]`, section 5), or to acknowledge per-run identity
(`oneFactPer: "content-per-run"`).

The commitment form is reserved in version 1 from the first publication, even though `Personal.field` itself
ships in milestone 0.4 (todo PD02). Tags published before then with plain personal fields stay un-erasable
except by a history rewrite (`docs/architecture/evolution.md` §5); the 0.1 documentation says so.

## 5. Identity modes

Content addressing makes two recordings of identical content one event. That is right for a fact whose identity
is its content (a package registered with a given code by a given act), and wrong for an occurrence (two counters
each counting one microbus in the same millisecond). Every tag declares its mode in one slot, the same in this
spec, `target-api.md` §1 and DR-05:

```ts
identity: "content" | "content-per-run" | "occurrence" | { key: ReadonlyArray<string> }
```

In `Registry.define` the slot is named `oneFactPer` and is required on every tag (DR-66): `oneFactPer: ["ref"]` is
`{ key: ["ref"] }`, and the other three modes keep their names.

| Mode | Preimage | Default for |
|---|---|---|
| `content` | as above | tags with an actor backlink and no personal field (decision 4 puts an actor backlink on every act) |
| `content-per-run` | as above; the derived salts make equal content from two runs two events (section 4.1) | the acknowledgement a tag with a personal field and no natural key must give |
| `occurrence` | the payload gains `"$nonce": <16 bytes, base32>`, derived as section 4.1 says and kept in the stored payload | required, by the type of `Registry.define`'s `oneFactPer` (DR-66), for tags with neither an actor backlink nor a declared natural key |
| `{ key: [...] }` | as `content`; the named non-personal fields (and backlinks) are what make two recordings one fact | tags whose identity is a natural key, such as a time bucket (`{ key: ["bucket"] }`) |

An `occurrence` tag recorded twice is two events; a retry of the same chain derives the same nonce, so idempotent
append still holds for retries.

**Derived events.** An event emitted by a reaction takes its nonce and salts from the reaction's seed (section
4.1), so every delivery and every replica running the reaction appends the same ids. Time-bucket events appended
by a `Schedule` port declare `identity: { key: ["bucket"] }`, so every replica's port appends one event per
bucket. `queries.md` §8 relies on both.

## 6. What a receiver does

A receiver never trusts a sent id. It decodes the stored-form payload as given (no re-encoding), rebuilds the
preimage from the event's tag, payload, `occurredAt` and its backlinks' ids, hashes it and compares. A mismatch
refuses the event. Ancestor closures are derived by the receiver, except that a copy accepts closures and stubs
from an authenticated server source (contract rule 1′; a stub that carries its stored payload is re-hashed too).

A matching hash does not prove the writer followed section 3. For events newer than the store's id-format
activation (its layout record, section 7), a receiver (hub admission and every store's replicated insert) also
checks the canonical-form rules: strings NFC, no U+0000, no lone surrogate, `occurredAt` integral, every
`$personal` member a well-formed commitment, `rev` known or newer. A failure refuses the event with
`PayloadNotCanonical`, before any storage error can occur.

## 7. Versions

- The **id format version** is a property of a registry (`Registry.idFormat`, default `1`) and is stamped in each
  store's layout record (`docs/architecture/evolution.md` §4). A store refuses to open a registry with another
  version.
- The sync handshake carries it; peers with different versions refuse to exchange events
  (`IdFormatMismatch`).
- Today's ids are **version 0**. Version 0 and version 1 agree on every event without NFD strings, U+0000, lone
  surrogates, personal fields or occurrence nonces. A store with existing data is read as version 1 after an
  audit confirms it has none of the first three (RouteLab's at its migration milestone, todo RL02).

## 8. Test vectors

`packages/graph-eventstore/test-vectors/event-id-v1.json` (todo ID01) lists, for each case, the preimage, its
canonical bytes in hex and the id: every scalar kind; key ordering with non-ASCII keys; `null` against an absent
member; numbers at the edges of `Number::toString` (`1e21`, `1e-7`, `-0`); an NFD input and its NFC form;
optional and union backlinks; a personal field with a salt derived from a fixed test seed; a personal array
element with its index in the path; an absent optional personal field; an `occurrence` tag whose nonce is derived
from a fixed seed, round-tripped through decode and encode with the id unchanged; a reaction's derived seed; two
revisions of one tag, showing `rev` outside the preimage; the encoded form of each recommended schema (dates and
times, `BigDecimal`, `Geo`); and the refused inputs (U+0000, a lone surrogate, `NaN`, an NFD string arriving at a
receiver). Every store's test suite and any second implementation must reproduce them, and the suite also runs
under Hermes (`operations.md` §5).

**Clarifications made when generating the vectors (ID01).** Each keeps version 0 and version 1 equal where
section 7 says they agree:

- Section 1 said an id is 59 characters; the formula gives 56, the length of every id today.
- `fieldPath` (section 4.1) is a JSON Pointer (RFC 6901) into the encoded payload, such as `/riders/1/name`;
  `indexInChain` is a decimal string without leading zeros; every string is hashed as UTF-8.
- The `$nonce` value (section 5) is the 16 nonce bytes in multibase `b` (base32 lowercase, no padding), as
  commitments are written.
- A reaction's seed concatenates the triggering id and the reaction name with no separator, as written (ids have a
  fixed length).
- Two object keys that become equal under NFC are refused with `PayloadNotCanonical`.
- The recommended schemas' encoded form is what Effect's JSON codec (`Schema.toCodecJson`) produces. `Geo.Point`
  has no schema in the library yet; its vector pins a GeoJSON Point (RFC 7946), `{ "type": "Point",
  "coordinates": [lon, lat] }`, which the library's wrapper must produce.
- A content with U+0000 has no version 1 id (the canonical form refuses it), so its refusal is a writer vector; the
  receiver vectors are NFD strings and keys whose sent id matches their content.
