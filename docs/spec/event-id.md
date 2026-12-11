# Event id format, version 1

**Status:** normative draft, 2026-12-11 (decision register DR-04, DR-05; owner decision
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
- The result is 59 characters. Version 1 has no version marker inside the id; the version is a property of the
  registry and the store (section 7).

## 2. The preimage

A JSON object with exactly four members:

| Member | Value |
|---|---|
| `tag` | the event's tag, a string |
| `payload` | the payload **encoded** through the tag's declared schema at its latest revision, then normalised by section 3; personal fields replaced by commitments (section 4); an occurrence nonce added for `occurrence` tags (section 5) |
| `occurredAt` | milliseconds since the Unix epoch, an integer, truncated (not rounded) from the clock's value |
| `backlinks` | an object from backlink name to the parent's id; optional backlinks that are absent are omitted, not `null`; a union backlink holds the one id it points at |

Nothing else enters the preimage: not the actor's signature, not the receipt time, not the store position, not
the domain label.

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
   `S.DateTimeUtc`); the canonical form does not interpret them.

**Equivalence with today.** For every payload that contains no NFD string, no U+0000 and no lone surrogate, rules
1–3 produce exactly the bytes `canonicalStringify` produces today, so existing ids are unchanged. Stored events
keep their stored encoded payload and are re-hashed from it, never re-encoded, so an old event with an NFD string
keeps its id; NFC applies to new appends. The production audit (todo RL02) counts the events that would differ.

## 4. Personal fields: salted commitments

A payload field declared `Personal.field(schema, { subject })` (the design is in
`docs/architecture/personal-data.md`) does not enter the preimage as its value. It enters as a commitment:

```
commitment = { "$personal": "b" ‖ base32lower_nopad( SHA-256( salt ‖ UTF-8( canonical(value) ) ) ) }
```

- `salt` is 16 bytes from a cryptographic random source, generated once when the event is created, and never
  reused. It lives only in the encrypted sidecar, next to the value.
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

The commitment form is reserved in version 1 from the first publication, even though `Personal.field` itself
ships in milestone 0.4 (todo PD02). Tags published before then with plain personal fields stay un-erasable
except by a history rewrite (`docs/architecture/evolution.md` §5); the 0.1 documentation says so.

## 5. Identity modes

Content addressing makes two recordings of identical content one event. That is right for a fact whose identity
is its content (a person hired with a given name by a given act), and wrong for an occurrence (two counters each
counting one microbus in the same millisecond). Every tag declares its mode:

| Mode | Preimage | Default for |
|---|---|---|
| `content` | as above | tags with an actor backlink (decision 4 puts one on every act) |
| `occurrence` | the payload gains `"$nonce": <16 random bytes, base32>`, generated where the event is created and kept in the stored payload | required, by a `seal()` lint, for tags with neither an actor backlink nor a declared natural key (`identity: { key: [...] }`) |

An `occurrence` tag recorded twice is two events; a retry of the same chain carries the same nonce (it is part of
the drafted event), so idempotent append still holds for retries.

## 6. What a receiver does

A receiver never trusts a sent id. It decodes the stored-form payload as given (no re-encoding), rebuilds the
preimage from the event's tag, payload, `occurredAt` and its backlinks' ids, hashes it and compares. A mismatch
refuses the event. Ancestor closures are derived by the receiver, except that a copy accepts closures and stubs
from an authenticated server source (contract rule 1′).

## 7. Versions

- The **id format version** is a property of a registry (`Registry.idFormat`, default `1`) and is stamped in each
  store's layout record (`docs/architecture/evolution.md` §4). A store refuses to open a registry with another
  version.
- The sync handshake carries it; peers with different versions refuse to exchange events
  (`IdFormatMismatch`).
- Today's ids are **version 0**. Version 0 and version 1 agree on every event without NFD strings, U+0000, lone
  surrogates, personal fields or occurrence nonces; RouteLab's data is read as version 1 after the audit (RL02)
  confirms it has none of the first three.

## 8. Test vectors

`packages/graph-eventstore/test-vectors/event-id-v1.json` (todo ID01) lists, for each case, the preimage, its
canonical bytes in hex and the id: every scalar kind; key ordering with non-ASCII keys; `null` against an absent
member; numbers at the edges of `Number::toString` (`1e21`, `1e-7`, `-0`); an NFD input and its NFC form;
optional and union backlinks; a personal field with a fixed test salt; an `occurrence` tag with a fixed nonce;
and the refused inputs (U+0000, a lone surrogate, `NaN`). Every store's test suite and any second implementation
must reproduce them.
