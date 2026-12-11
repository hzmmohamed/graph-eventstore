# Blob storage: events that carry a photo, a document or any file

**Date:** 2026-12-11. **Status:** research and a design proposal for the owner, revised after review round 1.
Documents only; no code was changed. Names are illustrative, in the style of [`target-api.md`](target-api.md).
Nothing here compiles today. Milestone: later, on evidence (`../decisions/2026-12-review-round-1.md` item 3). Todo
ids are `BL01`–`BL16` (was `B01`–`B16`, which collided with bug ids) and owner questions `BQ1`–`BQ6`; the plan
([`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md)) governs ids, order and
dependencies. Retention uses the storage classes' words (`retain`, `device: { retain }`).

**Read for this.**

- This repository: `target-api.md`, `storage-classes.md`, `dynamic-placement.md`, `authorization.md`,
  `authentication.md`, `personal-data.md`, `threat-model.md`, `../decisions/2026-12-identity-and-access.md`,
  `../decisions/2026-12-contract-rules.md`, the design history under
  `packages/graph-eventstore/docs/`, and `packages/graph-eventstore/src/EventHash.ts`.
- RouteLab (private, read only): `packages/events/src/events.ts`, `apps/gql-api/src/objects.ts`,
  `packages/schematic`, and the plans named in section 2.
- Alchemy at its latest release, **2.0.0-beta.88** (`npm view alchemy`: `latest`, modified 2026-12-03; tag
  `v2.0.0-beta.88`). Files read from the tag one at a time: `packages/git/src/BlobStore.ts`, `BlobStoreR2.ts`,
  `BlobStoreS3.ts`, `packages/domain/src/Vault.ts`, `packages/domain/src/Cloudflare/Providers.ts`,
  `D1KeyStore.ts`, and the directory listings of `packages/cloudflare/src/R2`, `packages/aws/src/S3`,
  `packages/domain/src`. Read from the copy vendored in RouteLab (beta.84, commit `bb8eaa23`; the same files
  exist at the tag, contents not compared line by line): `packages/cloudflare/src/R2/ReadWriteBucket.ts`,
  `ReadWriteBucketBinding.ts`, `ReadBucket.ts`, `PresignGetObject.ts`, and the option types of
  `R2/Bucket.ts` and `aws/src/S3/Bucket.ts`.
- External pages, fetched once each on 2026-12-11; section 9 lists them and says what each did and did not
  confirm. A fact marked **(unverified)** is from memory.

---

## 1. Summary

1. **The idea is old; nothing was built.** The library's history names a "blob sidecar" as a "genuine missing
   feature" (2026-08-06) and lists it as an open design item a day later. No design followed. RouteLab meanwhile
   built three pieces of it by hand, outside the event store: a presigned upload module, a content-addressed
   store for schematic content cited from an event by hash, and an evidence schema with a `fileRef` string that
   no store stands behind. Section 2.
2. **A blob is referenced by the hash of its own bytes; the payload holds the reference, never the bytes.** The
   reference is `{ hash, size, type }` (plus an optional name and an optional preview reference). It is ordinary
   payload, so the event's id covers it, and the event stays a few hundred bytes whatever the file weighs.
   There is no "inline small blobs in the payload" mode: small blobs are an optimisation of *storage* (a table
   next to the events) and of *transport* (riding in the sync frame), not a second identity rule. Section 3.
3. **A blob is a field type with a storage policy, not a storage class.** A storage class lays out one tag
   inside one transactional store (rule K2 of `storage-classes.md`). A blob is per field, is not an event, and
   may live in another backend. It gets its own port, `BlobStore`, a sibling of the archive tier's
   `SegmentArchive`, and both can sit on the same bucket. It borrows the classes' vocabulary for retention and
   device policy. Section 4.5.
4. **The API in one line each.** Declare: `Blob.field({ types, maxBytes })`, optional with `S.optional`. Write:
   `Blobs.put(source)` returns a reference; the command takes it like any other input. The typed client accepts
   a `File` where the schema says blob and uploads first. Read: `ref.bytes`, `ref.stream`, `ref.url()` are lazy
   effects, cached and checked against the hash; a query may declare which blobs to prefetch. Folds never read
   bytes. Section 4.
5. **Three rules.** *The origin holds:* a command runs only where the bytes it references are held. *Events
   never wait for bytes:* everywhere else a store may hold the event and only know the blob; reading bytes it
   lacks fetches them or fails with a typed `BlobUnavailable`. *The event is the permission:* a blob is read
   through an event that references it, with that event's read permission; a hash alone grants nothing.
   Sections 6 to 8.
6. **Backends.** Memory (the reference), a `bytea` table in the event store's own Postgres (the zero-setup
   default, atomic with the append, capped at 16 MB a blob), SQLite, a directory, the phone's file system, and
   S3 or R2. Two combinators cover mixed setups: `BlobStore.tiered` (small in the database, large in a bucket;
   the size in the reference routes a read without a lookup) and `BlobStore.layered` (a local cache in front of
   a remote). Section 5.
7. **Alchemy.** A bucket resource is passed as a value to a layer factory, exactly as Alchemy's own git package
   does it (`Git.BlobStoreR2(MyBucket)`): `BlobStore.r2(Proofs)` or `BlobStore.s3(Proofs)`. No environment
   variables. Section 10.
8. **Order.** The decision note, the field type and the port with the memory and Postgres drivers come first and
   are small. Hub endpoints and sync are the large part. Sealed (crypto-shredded) blobs wait for the
   personal-data decision. Sixteen todos, section 11.

---

## 2. Prior work

### 2.1 In the library's design history

| Where | What it says | Status |
|---|---|---|
| `packages/graph-eventstore/docs/history/2026-08-06-ditto-comparison-and-hardening-roadmap.md:94-96` | Tier 1, item 6: "**Blob sidecar** (Ditto's attachments) — questionnaire photos/audio as content-addressed blobs referenced by hash from payloads, lazily fetched, independently evictable. Genuine missing feature." | **Proposed.** One sentence; the whole of the earlier design |
| `…/history/2026-08-07-sync-design-index.md:197` | "blob sidecar" in the list of open design items, next to eviction and key rotation | **Open**, never picked up |
| `…/history/2026-08-06-identity-authz-pii-seams.md:77-181` (§2) and `:557-579` (the five laws) | Crypto-shredding under content addressing: commitments in the hash, values and salts in a "shreddable sidecar", keys never in payloads, wrapped-key records that sync like witnesses, erasure by destroying keys | **Designed, deferred.** `authentication.md` §3.3 keeps it as "a separate, later" piece. It is the model for sealed blobs (section 6.5) |
| `…/history/2026-10-28-tiered-event-storage.md:76-85`, `:246`, `:299` | A `SegmentArchive` port (`put`, `get`, `list`) over S3 or R2 for sealed windows of events; "Alchemy binds it in the deployment (bucket + read/write binding), the store receives it as a Layer"; a point-in-time restore must not outlive the segments it references | **Designed** (todo SC09, "on evidence"). The same bucket and the same binding pattern serve blobs; the restore rule applies to them too |
| `docs/architecture/cloudflare.md:162`, todo C14 | R2 for archive and export segments | Planned; no blobs |
| `…/history/2026-07-05-schema-graph-design-revision/2026-07-08-event-naming-philosophy-design.md:27` | The verb `EvidenceAttached`: "Supporting material linked (URLs, photos, documents)" | A naming rule; says nothing about bytes |
| `…/history/2026-10-11-read-model-portability.md:187-190`, `…/2026-10-28-read-side-without-postgres-and-plan-algebra.md:140-148` | Object storage for pings and for the log itself | About events, not attachments. Not prior work for this |

Nothing was rejected. `2026-08-17-entity-identity-regimes.md`, `2026-10-28-alchemy-domain-serverless-mechanics.md`,
`2026-09-14-replication-streams-over-rpc-design.md` and `concepts/architecture-roadmap-2026-10.md` do not mention
blobs or attachments (the word "attachment" in the Alchemy note is a WebSocket's). The library's source has no
binary field anywhere (a search for blob, bytea, attachment and Uint8Array payloads in `src/`).

### 2.2 In RouteLab

| Where | What exists | What it teaches |
|---|---|---|
| `packages/events/src/events.ts:285`, `:293`, `:300` | `SimpleEvidenceSchema` and `EvidencePieceSchema` have a variant `{ type: "file", fileRef: <non-empty string> }`: "Reference to an uploaded file" | **Declared, not built.** A bare string with no hash, size or type, and (from a search for `fileRef`) no store behind it. This is the field `Blob.field` replaces |
| `packages/events/src/events.ts:2324-2336`; `packages/schematic/src/content.ts:5`, `:41`; `packages/tiles/src/diagrams.ts:387` | `SchematicMapVersionPublished` was revised to carry `contentHash` instead of the content, "because a city map's content is hundreds of kB and the shared projector feed reads every payload". The content lives content-addressed in gql-api's `schematic_layouts` tables | **The pattern, built by hand, for one tag.** It is the strongest evidence for rule 2 of the summary: bytes in a payload hurt every reader of the feed. It also shows the gap: "their blobs need a one-off backfill into the store" (the event and its content had no shared lifecycle) |
| `apps/gql-api/src/objects.ts:11-64` | An `ObjectStore` port: `put`, `get(key, maxBytes)`, `remove`, `presignPut(key, contentType, expiresInSeconds)`; S3 in AWS (through `@distilled.cloud/aws/s3`), a local directory in development. Errors `ObjectStoreError`, `ObjectMissing`, `ObjectTooLarge`. Used for schematic layouts too large for a Lambda request and for profile pictures | A working two-driver port, keyed by name, not by content. Its comment states the limit a presigned PUT has: "Its size can't be bounded by the URL: `get` bounds it" |
| `docs/plans/2026-11-07-transport-demand-survey-modules.md:339-346` | Video recordings: S3 multipart with presigned part URLs (64 MB parts, resumable), then a command `RegisterRecording` that "appends the event with key and SHA-256"; a private bucket, incomplete uploads aborted after a day, raw video deleted after the project's retention period "(it is personal data: faces, number plates)"; about 1 GB per video-hour (`:314`) | **Designed, step B, not built.** Upload before append, the hash in the event, retention as personal data: this document's rules, for one tag |
| `docs/plans/2026-12-01-review-inbox-design.md:342`, `:353` | Census responses in review: "Photos, 30 on one response: a strip of 5 + '+N'; lazy thumbnails; a lightbox" | The read side wants **previews first and lazy originals**, and bounds the count |
| `docs/plans/2026-10-13-public-voices-exploration.md:211`, `:404-406` | A public report's photo: "stored as an evidence file attached by the team, never shown publicly"; "any photo [is] PII-class sidecar data … with a stated retention … and erasure on request" | Photos are personal data by default; retention and erasure are requirements, not extras |
| `docs/plans/2026-11-25-exports-and-gtfs-design.md:23`, `:139` | Export files: private keys in a bucket read through a CloudFront signed cookie; downloads redirect to a 10-minute presigned GET | Two ways to hand bytes to a browser already run in production (section 8.2) |
| `docs/plans/2026-06-25-xlsform-engine-analysis.md:172`, `:349` | XLSForm's `photo` type is normalised to `image`; external form files were set aside because supporting them "would mean inventing a file attachment system" | Questionnaires are where the need was first felt |

**In short.** Proposed once (a sentence), listed as open, never designed. The surrounding pieces were designed
separately: the shredding sidecar, the archive port, the Alchemy binding. RouteLab solved three instances by hand,
each with a different key scheme and none with a lifecycle tied to its event. Nothing was decided or rejected by
the owner about blobs themselves.

---

## 3. Identity and content addressing

### 3.1 The rule

**A blob's identity is the SHA-256 of its bytes, in the same multihash and base32 form as an event id**
(`packages/graph-eventstore/src/EventHash.ts:170-177`). The payload holds a reference; the event's id is the hash
of tag, payload, `occurredAt` and backlinks (`EventHash.ts:143-177`), so it covers the reference and, through
it, the bytes. I confirm the brief's position, with five consequences.

- **The event stays small.** Every feed reader, fold and sync frame handles the reference, not the file. RouteLab
  paid for the opposite once (section 2.2, schematic content).
- **Storage classes are untouched.** The reference is plain canonical payload, so the round-trip law of
  `storage-classes.md` §4.3 holds with no new case.
- **Integrity is checkable by anyone holding the bytes**, with no trust in the store or the transport.
- **Writes are idempotent and deduplicated.** Putting the same bytes twice is one object.
- **Replicas need not carry bytes.** A copy that holds the event knows the blob's hash, size and type, which is
  all it needs to fetch or to refuse (section 7).

Same algorithm as event ids, on purpose: one hashing dependency (`@noble/hashes`, already a dependency, and it
hashes incrementally), and S3 can check a SHA-256 the client supplies before it stores the object (section 9).
A chunk tree (BLAKE3, IPFS's UnixFS) would give verified ranged reads, and is not worth a second identity scheme
here; section 6.5 uses chunking only inside sealed blobs.

### 3.2 What the reference holds

```ts
// Blob.Ref, as stored in a payload (canonical JSON, so part of the event's id)
{
  hash: "bafk…",            // multihash sha2-256 of the stored bytes, base32
  size: 2_184_301,          // bytes
  type: "image/jpeg",       // media type as declared at capture and checked against the field
  name?: "invoice-0042.pdf",          // only where the field asks for it (below)
  preview?: { hash, size, type },     // a second, small blob made at capture (section 4.6)
}
```

- **`size` and `type` are in the reference**, not only in the store's metadata. They are part of the fact ("the
  courier attached a 2 MB JPEG"), they let a device decide whether to fetch without asking anyone, they route a
  read in a mixed store (section 5.3), and they bound a read before the first byte arrives.
- **The blob's key is the hash of the bytes only.** Type and name are properties of the reference: the same bytes
  attached twice under two names are one object.
- **`name` is off by default.** A file name is often personal data ("Ahmed passport.pdf") and it would sit in an
  immutable payload. A field opts in with `name: true`; the case document needs it, the delivery photo does not.
- **No bytes in payloads, at any size.** A threshold ("inline under 4 kB") would give two identity rules and two
  read paths for the same field. If a domain truly wants a few bytes in the payload (a signature stroke, a
  BlurHash string), that is an ordinary schema field and not a blob. "Small" is handled where it belongs:

| Concern | Small blobs | Large blobs |
|---|---|---|
| Identity | reference | reference |
| Storage | a table next to the events (same transaction, same backup) | a bucket or a directory |
| Sync | ride in the frame with the event, up to a frame budget (64 kB proposed) | separate, resumable, by link policy |

### 3.3 Integrity, deduplication and what the hash must not become

- **On write**, the store hashes the stream as it stores it and refuses a mismatch with the claimed hash
  (`BlobCorrupt`). A bucket driver passes the SHA-256 to the bucket so the bucket refuses it too (single-part
  uploads; for multipart uploads S3's full-object checksums do not cover SHA-256 **(unverified)**, so the hub
  hashes the object once on completion, inside the bucket's region).
- **On read**, bytes are hashed as they stream; a mismatch fails the read with `BlobCorrupt` and evicts the cached
  copy. Bytes fetched from a remote are checked before they are kept. A ranged read cannot be checked on its own;
  it is allowed only from a store that verified the whole object when it stored it.
- **Deduplication is per deployment, silent, and never an oracle.** "Do you already have this hash?" answered
  truthfully to anyone would reveal that a given file exists (the known weakness of cross-user deduplication).
  So the question is answered "yes" only for a blob the asker staged themselves or may already read; otherwise
  the upload proceeds and the store drops the duplicate afterwards.
- **A hash is not a capability.** Knowing a hash never lets anyone read the bytes (section 8).
- **Low-entropy documents.** The hash of a form with few possible contents can be guessed by trying them. For
  fields declared personal, the hash is over the ciphertext (section 6.5), which removes the problem.

---

## 4. The field type and the API

### 4.1 Declaring a blob field

`Blob.field(options)` is a schema: its type is `Blob.Ref`, its encoded form is the JSON of 3.2. It carries its
options as an annotation, so the registry can list, per tag, the payload paths that hold blobs
(`Blob.fieldsOf(registry, "DeliveryProven")`), which is what the command pipeline, sync, garbage collection and
the generated surfaces read. Optional and repeated blobs are ordinary schema: `S.optional(Blob.field(…))`,
`S.Array(Blob.field(…))`.

```ts
// shipping.ts — the courier's proof of delivery
import { Blob, Domain } from "graph-eventstore"

export const DeliveryPhoto = Blob.field({
  types: ["image/jpeg", "image/webp"],       // "image/*" also allowed
  maxBytes: Blob.MB(8),
  preview: { maxEdge: 320 },                 // the capturing side also records a small second blob
  upload: { preview: "with-event", original: "unmetered" },   // sync policy (section 7)
  retain: { hot: "1 year", then: "cold" },   // server retention, in the storage classes' vocabulary
  device: { retain: "until-held-upstream" }, // the phone may drop the original once the hub holds it
})

export const shipping = Domain.make("Shipping", { /* … */ })
  .add("DeliveryProven", {
    payload: S.Struct({ photo: DeliveryPhoto, receivedBy: S.optional(S.String) }),
    backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
  })
```

```ts
// cases.ts — a PDF attached to a case
export const CaseDocument = Blob.field({ types: ["application/pdf"], maxBytes: Blob.MB(25), name: true })

  .add("CaseDocumentAttached", {
    payload: S.Struct({ document: CaseDocument, about: S.String }),
    backlinks: { case: "CaseOpened" },
  })
```

```ts
// surveys.ts — a questionnaire answer with an optional photo of a person's home
export const AnswerPhoto = Blob.field({
  types: ["image/*"], maxBytes: Blob.MB(8), preview: { maxEdge: 320 },
  sealed: { subject: "response" },           // encrypted under a key held for the response (section 6.5)
  retain: { hot: "12 months", then: "delete" },
})

  .add("AnswerRecorded", {
    payload: S.Struct({ question: S.String, value: S.String, photo: S.optional(AnswerPhoto) }),
    backlinks: { response: "ResponseStarted" },
  })
```

A deployment may override what is truly local (retention, the upload policy, where bytes go) without touching the
registry, as storage classes do (`storage-classes.md` §4.4). `types` and `maxBytes` are part of the contract and
are not overridable: both ends of a sync connection must agree on them.

### 4.2 Writing: `Blobs.put`, then the command

The command's input uses the same field schema, so the handler always sees a `Blob.Ref`, never bytes.

```ts
export const ProveDelivery = Command.make("ProveDelivery", {
  input: S.Struct({ assignment: Id("PackageAssigned"), shift: Id("ShiftStarted"), photo: DeliveryPhoto }),
  requires: { held: DeviceStillHeld.with(({ shift }, path) => ({ issue: path(shift).deviceIssue })) },
  emits: ["DeliveryProven"],
  handle: ({ assignment, shift, photo }, chain) =>
    chain.addWithRef("proof", { tag: "DeliveryProven", payload: { photo }, backlinks: { assignment, shift } }),
})
```

**On the phone (or any process with a local blob store).** No network is involved.

```ts
const program = Effect.gen(function* () {
  // Adopts the camera's file without loading it into memory, hashes it as it copies,
  // makes the preview the field asks for, and stores both locally.
  const photo = yield* Blobs.put(Blob.file(capture.uri), { as: DeliveryPhoto, type: "image/jpeg" })
  //    ^ Blob.Ref — fails with BlobTooLarge | BlobTypeNotAllowed before anything is appended
  const { ids } = yield* Commands.run(ProveDelivery, { assignment, shift, photo })
})
```

`Blob.Source` is one of: bytes, a `Stream<Uint8Array>`, a path or URI (`Blob.file`), or a web `File`.

**From a browser, through the generated client.** The client accepts a `File` wherever the schema says blob. It
hashes the file, asks the hub for an upload ticket, uploads (directly to the bucket when the store can presign,
through the hub otherwise), and then runs the command with the reference.

```ts
yield* client.run(AttachCaseDocument, { case: caseId, document: file, about: "Carrier's damage report" })
// or in two steps, to show progress or to upload before the form is submitted:
const upload = client.blobs.upload(file, { for: AttachCaseDocument, field: "document" })   // Stream<Progress>, then Blob.Ref
```

**In the same request.** For small files `Api.http` also generates a `multipart/form-data` form of the command
(one request, the file as a part), because a plain HTML form or a `curl` call should work. The handler is
unchanged: the surface stores the part, then runs the command with the reference. The limit is the surface's
request size, which is small on some hosts (a few megabytes on AWS Lambda **(unverified)**), so the generated
client never uses this path above 1 MB.

**What the command pipeline checks**, before the handler runs and at no cost to a command without blob fields:

| Check | Failure |
|---|---|
| Every reference in the input is **held here** (stored or staged in this store) | `BlobMissing { hash, field }` |
| Its size is within the field's `maxBytes` and equals the stored size | `BlobTooLarge { field, size, maxBytes }` |
| Its type matches the field's `types`; for the common image types and PDF the first bytes are checked against the declared type | `BlobTypeNotAllowed { field, type, allowed }` |
| A field declared `sealed` received a sealed reference | `BlobNotSealed { field }` |

This is the first of the three rules: **the origin holds.** The store where the command decides has the bytes, so
"this photo was attached" is true when it is recorded. On append, in the same transaction, the store writes one
row per reference into a small **reference index** (`hash`, `event`, `path`), which is what garbage collection,
erasure and the read permission use.

### 4.3 Reading: lazy by default

A reference decoded from a payload is data plus three lazy members. They are effects that need the `Blobs`
service, so a reference stays a plain, comparable value and can cross any boundary.

```ts
const proof = yield* Queries.run(DeliveryProof, { assignment })

const bytes  = yield* proof.photo.bytes                       // Effect<Uint8Array, BlobReadError, Blobs>
const stream = proof.photo.stream                             // Stream<Uint8Array, BlobReadError, Blobs>
const link   = yield* proof.photo.preview.url({ expires: "10 minutes" })   // a URL a browser can GET
const meta   = yield* Blobs.status(proof.photo)               // "held" | "awaited" | "cold" | "erased" | "unknown"
```

`Blobs.bytes(ref)`, `Blobs.stream(ref)` and `Blobs.url(ref, options)` are the same operations as functions, for
code that prefers them.

```ts
type BlobReadError =
  | BlobUnavailable   // not held here, and no upstream could supply it now: { hash, reason: "offline" | "awaited" | "cold", retryAfter? }
  | BlobErased        // erased or shredded: final, never retried
  | BlobCorrupt       // the bytes do not hash to the reference
  | BlobStoreError    // the driver failed
```

`BlobUnavailable` is the blob-side sibling of `BeyondHorizon` (`dynamic-placement.md` §6) and
`ColdRangeUnavailable` (`storage-classes.md` §4.2): a typed "not here", never a silently empty answer.

**Folds never read bytes.** A fold is pure and order-independent; it sees references and may use their `size` and
`type`. Bytes are read after the fold, at the edge. This keeps `Verify.orderIndependent` meaningful and keeps
blob availability out of every answer's correctness.

### 4.4 Eager loading: a query declares what it will need

Eager loading is a prefetch into the cache, not a different return type: after it, `ref.bytes` resolves without
input or output. A query declares it once; the same declaration tells a device which blobs to keep for that
query (section 7.3), in the same way a query's sources define its replication set (`target-api.md` §3).

```ts
export const CaseFile = Query.make("CaseFile", {
  params: S.Struct({ case: Id("CaseOpened") }),
  sources: ({ case: c }) => Filter.tag("CaseDocumentAttached", "CaseResolved").tracesTo(c),
  fold: CaseFiles.fold,
  blobs: Blob.prefetch((file) => file.documents.map((d) => d.document), { upTo: Blob.MB(1) }),
})

export const ResponseForReview = Query.make("ResponseForReview", {
  /* … */
  blobs: Blob.prefetch((r) => r.answers.flatMap((a) => Option.toArray(a.photo)), { part: "preview" }),
})

// Per run, the caller may ask for more or less:
yield* Queries.run(CaseFile, { case: c })                          // prefetches as declared
yield* Queries.run(CaseFile, { case: c }, { blobs: "none" })       // references only
yield* Queries.run(ResponseForReview, { response }, { blobs: "urls" })
//   over a generated surface: the answer plus a map hash → short-lived URL, so the page makes no second call
```

Prefetch failures do not fail the query: the answer arrives, and the reference reports its status when read.

### 4.5 Caching

| Layer | What | Why it is safe |
|---|---|---|
| Requests | Reads of the same hash issued together are one read (`effect/Request`, `RequestResolver`) | the key is the content |
| Process | An in-memory cache bounded **by bytes** (`effect/Cache`), default 64 MB, skipped for blobs over 4 MB | immutable content |
| Device or node | The local `BlobStore` in front of the remote one (`BlobStore.layered`); eviction by the field's `device.retain` | verified on arrival |
| HTTP | Bytes served by the hub: `ETag` = the hash, `Cache-Control: private, immutable, max-age=31536000` for plain blobs; sealed (personal) blobs `no-store`, or short-lived URLs never `immutable`, so erasure reaches browser caches (`personal-data.md` §6) | a URL that names an event and a field always yields the same bytes |
| Signed URLs | Minted per request and short-lived, so a browser cannot cache across them; cached for their lifetime in the client. Section 8.2 gives the two ways to get stable URLs | |

A cache never needs invalidation, because a hash never changes meaning. The one exception is erasure, which
purges every layer it can reach and is why signed URLs stay short.

### 4.6 Previews

A reviewer wants thirty thumbnails before any original (section 2.2), and a phone on mobile data should send the
small picture now and the large one later. So a field may ask for a **preview**: the capturing side makes a
bounded image (320 px on the long edge, a few tens of kilobytes), stores it as a blob of its own, and records its
reference inside the field's value. It is recorded, not recomputed, so it does not have to be reproducible across
devices. `Blobs.put` makes it through an `ImageResizer` port (a browser canvas, `expo-image-manipulator` on the
phone **(unverified API)**, `sharp` on a server); with no resizer bound and `preview` required, the put fails.
Server-made variants in other sizes are derived data, as projections are, and are out of scope here.

### 4.7 Blob, storage class, or both?

| | Storage class | Blob field |
|---|---|---|
| Unit | a tag | a payload field |
| What moves | the event's own row | bytes that are not an event |
| Where | the append commits inside one transactional store (K2); sealed windows may move to an archive later | any `BlobStore`, possibly another backend, from the first byte |
| Changes answers? | never | never (the reference is the answer) |
| Declared | on the tag, deployment may override | on the field, deployment may override |
| Shares | retention words (`hot`, `then`), device policy, the archive bucket and its binding |

**A field type with a policy, served by its own port.** Making blobs a storage class would break K2 (a class's
append commits inside one transactional store) for the one case that most needs another backend at append time.
The archive tier is not a counterexample: it moves sealed windows after the append, with the same read
contract. What the two share is real and worth keeping in one vocabulary: retention tiers, device retention, and
the object bucket that the archive tier also writes to.

---

## 5. Backends and environments

### 5.1 The port

```ts
export interface BlobStore {
  readonly describe: string
  /** Stores the stream under its hash; hashes while writing and refuses a mismatch. Idempotent. */
  readonly put: (hash: BlobHash, body: Stream<Uint8Array, BlobStoreError>, meta: { size: number; type: string })
    => Effect<void, BlobCorrupt | BlobStoreError>
  readonly get: (hash: BlobHash, range?: { offset: number; length: number })
    => Effect<Option<BlobBody>, BlobStoreError>            // size plus a one-shot stream
  readonly head: (hash: BlobHash) => Effect<Option<{ size: number }>, BlobStoreError>
  readonly delete: (hashes: ReadonlyArray<BlobHash>) => Effect<void, BlobStoreError>
  /** Every stored hash. Garbage collection and audits only, never on a serving path. */
  readonly list: Stream<{ hash: BlobHash; size: number }, BlobStoreError>
}

// Capabilities a store may also provide, as with Sequenced and Prunable (contract rule 2):
interface Presign   { getUrl(hash, { expires, type, disposition }); putTicket(hash, { size, type, expires }) }
interface Resumable { begin(hash, meta); offset(uploadId); append(uploadId, offset, bytes); complete(uploadId) }
interface Tiers     { transition(hash, tier: "hot" | "cold"); restore(hash) }
```

`Blobs` (section 4) is the service applications use; it adds field checks, previews, caching, verification and
sealing on top of one `BlobStore`. The shape is close to Alchemy's own `Git.BlobStore` (`get` with a range, `put`,
`head`, multipart, `delete`, `list` "GC only, never on a serving path"; `packages/git/src/BlobStore.ts` at
`v2.0.0-beta.88`), which is some evidence that the surface is the right size. A shared conformance suite,
`runBlobStoreConformance(layer)`, runs against every driver, the memory driver being the reference.

### 5.2 Drivers

| Driver | Where bytes go | Atomic with the append | Streams | Bound, and what happens beyond it | Capabilities |
|---|---|---|---|---|---|
| **Memory** | a map | yes | yes | process memory | none. The reference |
| **Postgres** (`Postgres.blobs()`) | a table `blobs(hash, size, type, bytes bytea)` in the event store's database | **yes**: one transaction | no: a `bytea` value is read and written whole | **16 MB a blob** by default; the driver refuses more with `BlobTooLarge` and the profile should tier (5.3). Postgres itself allows up to 1 GB a value and stores large values out of line (section 9) | none |
| **Postgres, chunked** (later) | rows `(hash, seq, chunk)` of 256 kB | yes | yes, and ranged reads | hundreds of MB; database size and backup time become the limit | `Resumable` |
| **SQLite** (`Sqlite.blobs()`) | a `BLOB` column, same shape | yes | no | 16 MB; on Durable Objects a row is limited to about 2 MB **(unverified)**, so that host uses chunk rows or R2 | none |
| **Directory** (`BlobStore.directory(path)`) | `<root>/<first 2 chars>/<hash>`: written to a temporary file, synced, renamed | no | yes | the disk | `Resumable` |
| **Phone** (`ExpoBlobs.layer`) | files under the app's document directory; adopts a camera file by moving it | no | yes | the device's free space; `device.retain` evicts | `Resumable` (upload tasks) |
| **Bucket** (`BlobStore.s3(…)`, also R2, MinIO, any S3 API) | objects `blobs/<hash>`, uploads in progress under `uploads/` | no | yes | 5 GB in one request, multipart above 64 MB **(S3's limits, unverified)** | `Presign`, `Resumable` (multipart), `Tiers` |
| **R2 binding** (`BlobStore.r2(bucket)`, on Workers) | the same layout through the Worker's bucket binding | no | yes | as R2 | `Resumable`; `Presign` with a separate token binding (section 10) |

Rejected: **Postgres large objects** (`lo_*`). They stream, but they sit outside the table model: they need their
own clean-up, are awkward with logical replication and some managed services **(unverified)**, and the chunked
table gives the same streaming with ordinary rows. Rejected as a default: **bytes in the events table** as a
column, because every reader of the feed would pay for them.

### 5.3 Mixed setups

```ts
// Small in the database (atomic, in the same backup), large in a bucket.
const blobs = BlobStore.tiered({ upTo: Blob.kB(256), use: Postgres.blobs(), otherwise: BlobStore.s3(bucket) })

// A local cache in front of a remote store: the phone, a single node reading from a hub, a regional unit.
const onDevice = BlobStore.layered({ local: ExpoBlobs.layer, remote: Sync.blobs(hub), retain: "by-field-policy" })
```

`tiered` needs no lookup to route a read, because the size is in the reference. The threshold can change at any
time: reads try the tier the size names first and the other second, and a mover (the same idea as the storage
classes' mover, todo SC06) shifts objects in the background.

### 5.4 How a profile picks

```ts
// Profile 1: one Postgres. Zero setup: photos work with nothing but the database.
const onPostgres = Deploy.postgres({ model: Company, store: server, blobs: Postgres.blobs() })
//   …and when documents or video arrive:
const onPostgres2 = Deploy.postgres({ model: Company, store: server,
  blobs: BlobStore.tiered({ upTo: Blob.kB(256), use: Postgres.blobs(), otherwise: BlobStore.s3(S3.client({ bucket })) }) })

// Profile 2: one SQLite file on one machine.
const onOneNode = Deploy.singleNode({ model: Company, store: singleNode, blobs: BlobStore.directory("./blobs") })

// The phone.
const phone = Layer.mergeAll(Kv.layer({ registry, storage: MmkvStorage }), ExpoBlobs.layer({ directory: "blobs" }))

// Profile 3: through Alchemy, the bucket is a resource (section 10).
```

A model with at least one blob field and a profile with no `blobs` fails when the layers are built, naming the
fields; it does not fail at the first upload.

### 5.5 What Effect already provides, and what is missing

Checked against `effect` 4.2.1 as installed in this repository (`node_modules/.pnpm/effect@4.2.1`).

| Need | In Effect | Note |
|---|---|---|
| Files and paths | `effect/FileSystem`, `effect/Path` | the directory driver needs nothing else |
| HTTP client and server, multipart parsing, ETags, media types | `effect/http/*` (`HttpClient`, `HttpRouter`, `Multipart`, `Etag`, `Mime`) | the hub's endpoints and the same-request upload |
| Hashing | `effect/crypto/Digest` (SHA-256 and others, a Web Crypto layer) | Web Crypto digests a whole buffer; **incremental hashing of a stream is not confirmed there**, so the library keeps `@noble/hashes` for streams |
| Encryption and key wrapping | `effect/crypto/Aead`, `KeyWrap`, `Kdf` | the building blocks of sealed blobs (6.5) |
| Caching and batching | `effect/Cache`, `effect/Request`, `effect/persistence/PersistedCache`, `KeyValueStore` | section 4.5 |
| SQL | `@effect/sql-pg`, the SQLite clients | the table drivers |
| **S3 or R2 client** | **none in Effect itself** | RouteLab uses `@distilled.cloud/aws/s3` (Effect-native: get, put, presign, multipart); Alchemy ships S3 and R2 bindings (section 10). The bucket driver is written against a ten-member interface with an adapter for each |
| **Resumable upload protocol** | none | a small server and client in the library (section 7.2) |
| **File access on React Native** | none | `expo-file-system`: `File`, `file.createUploadTask(url)`, pausable `DownloadTask` (section 9) |
| **Image resizing** | none | the `ImageResizer` port (4.6) |

---

## 6. Atomicity and lifecycle

### 6.1 States of a blob in one store

```
            Blobs.put / upload completes            an event referencing it is appended
 (nothing) ───────────────────────────▶  STAGED  ───────────────────────────────────────▶  REFERENCED
     ▲          verified against hash       │  no reference after the staging period          │
     │                                      ▼                                                  │ every referencing event
     │                                   deleted                                               │ deleted, expired or erased
     │                                                                                         ▼
 AWAITED  ◀── an event arrived by sync before its bytes (section 7)                     UNREFERENCED ──▶ deleted
     │                                                                                   (after the grace period)
     └── bytes arrive and verify ──▶ REFERENCED
```

- **Bytes first, then the event.** An upload in progress lives outside the content-addressed space (a bucket's
  `uploads/` prefix, a temporary file). When it completes and its hash is checked, it becomes *staged*: stored
  under its hash, recorded with who staged it and when, referenced by nothing.
- **The append promotes.** The reference index row is written in the append's transaction. With the Postgres or
  SQLite driver the bytes are in that same database, so blob and event are atomic. With a bucket, the order
  (bytes durable, then the event) gives the same guarantee one way round: an event never references bytes that
  its origin did not hold.
- **Orphans are staged blobs nobody referenced**: the command failed, the user closed the form. They are deleted
  after the staging period (24 hours proposed). A bucket lifecycle rule on `uploads/` removes abandoned uploads
  and unfinished multipart uploads after a day, as a backstop that needs no code.

### 6.2 Garbage collection

Events are immutable, so a reference disappears only when its event does: deletion (`EventDeletion.ts`),
retention, or erasure. Collection is therefore simple and conservative:

1. *Mark*: a hash with no row in the reference index and no staging row younger than the staging period.
2. *Wait*: a grace period at least as long as the database's point-in-time recovery window (7 days proposed).
3. *Sweep*: delete; then, rarely, reconcile the store's `list` against the index to catch leaks.

The grace period is the tiered-storage note's restore rule applied to blobs: a database restored to an earlier
time must still find every blob it references (`2026-10-28-tiered-event-storage.md:299`). `Blobs.audit` walks the
index and heads each blob, reporting references whose bytes are gone; it is the check to run after a restore.

### 6.3 Retention and archival

The field's `retain` uses the storage classes' words (`storage-classes.md` §4.3):

| Policy | Server | Reading afterwards |
|---|---|---|
| `{ hot: "1 year", then: "cold" }` | the bucket moves the object to a colder storage class (the `Tiers` capability; a bucket lifecycle rule where the driver can express it) | `BlobUnavailable { reason: "cold", retryAfter }` if the tier needs a restore; otherwise only slower |
| `{ hot: "12 months", then: "delete" }` | bytes deleted; the event and its reference remain | `BlobErased` |
| `device: { retain: "until-held-upstream" \| "14 days" \| "pinned" }` | n/a | on the phone: evicted, re-fetched on demand |

The clock of `hot` is the referencing event's `occurredAt`; a blob referenced by several events is kept by the
longest policy among them. A device's clock starts only when the hub has acknowledged holding the bytes: a phone
never evicts the only copy.

### 6.4 Backups

- The database and the bucket are two systems with two backup clocks. The grace period (6.2) makes "restore the
  database to any point inside the window" safe without restoring the bucket.
- For loss of the bucket itself: bucket versioning or replication, chosen by the deployment. The library's part
  is `Blobs.audit`, which turns silent loss into a list.
- With the table drivers there is one backup. That is the main reason the zero-setup default is the database.

### 6.5 Erasure and crypto-shredding

Photos of people, homes, documents and number plates are personal data (section 2.2). Three levels, in order of
cost:

1. **Delete the bytes.** `Blobs.erase(ref | subject)` deletes from the store, purges the caches it can reach and
   records the hash as erased, so later reads fail with `BlobErased` and a re-upload of the same bytes is
   refused. The event keeps the hash, size and type. This level cannot reach backups, signed URLs already handed
   out (hence short expiry), or devices that are offline. The list of copies is the one `personal-data.md` §6 uses:
   every holder purges on `SubjectErased`.
2. **Sealed blobs.** A field declared `sealed: { subject }` is encrypted before it is stored, under a key held
   for the subject. **The hash in the reference is the hash of the ciphertext**, so the event's id, sync,
   deduplication and verification all work on bytes nobody can read without the key, and identical files under
   two subjects are two objects (which is the desired isolation, and removes the guessable-hash problem of 3.3).
   Erasure is destroying the key: every copy, in every bucket, backup and device, becomes noise at once. This is
   the seams note's design (`2026-08-06-identity-authz-pii-seams.md` §2 and laws 2 and 3: keys never in events,
   wrapped keys in a sidecar) applied to the largest personal data the system will hold. **It uses the same
   per-subject key and key store as personal payload fields** (`personal-data.md` §5), so one erasure reaches
   fields and files together. It matches what
   Alchemy's domain package now ships for fields (`Domain.Sealed`, "Deleting the subject's key makes every copy
   unreadable", with key stores on D1, DynamoDB and SQL and key wrapping by KMS; `packages/domain/src/Vault.ts`
   and the `Cloudflare/` and `AWS/` directories at `v2.0.0-beta.88`).
   Costs: the bucket cannot serve a sealed blob to a browser directly, so reads go through the hub, which
   decrypts for an authorised reader (or the client receives a wrapped key, later); ranged reads need a chunked
   authenticated format (64 kB segments); and a phone capturing offline needs a key it can use offline (a
   per-blob key wrapped to the hub's public key, the seams note's `{k}→hub-pub`). That is the one key model for
   personal fields too (`personal-data.md` §5): the writer's data key is wrapped to the hub, which re-encrypts
   under the subject's key on admission, so erasing the subject reaches the blob.
3. **Events that should disappear too** are event deletion, outside this document.

Secrets never go into payloads (`authentication.md` §3.2), and the same holds here: no key, signed URL or upload
ticket is ever a payload field. The `Secret` guard of todo I10 should refuse them.

---

## 7. Sync

### 7.1 Events never wait for bytes

A courier proves a delivery in a basement with one bar of signal. The fact (a few hundred bytes) should reach the
hub now; the 3 MB photo can wait for Wi-Fi. So the second rule: **a store may hold an event and only know its
blob.** This is the same move as the horizon rule for ancestors (`dynamic-placement.md` §6.2: present, a known
stub, or a known id) applied to bytes: *held*, or *known*.

- The hub accepts the event. Synced events are facts and are not re-authorised
  (`docs/decisions/2026-12-identity-and-access.md`, decision 1). For each reference it does not hold it records
  the blob as **awaited**, with the device that recorded the event as the expected source.
- Readers see the truth: `Blobs.status(ref)` is `"awaited"`, `ref.bytes` fails with
  `BlobUnavailable { reason: "awaited" }`, and the dashboard can show "photo not uploaded yet" with the preview
  if it arrived.
- A phone lost before its upload leaves the blob awaited for ever. That is a true state of the world. Whether to
  record it (`DeliveryProofLost`) is the domain's choice; the hub offers the list of blobs awaited for longer
  than a threshold as a health signal, in the spirit of the "work older than N hours uploads" promise of the
  replication-streams design (`2026-09-14-replication-streams-over-rpc-design.md:304`).

The per-field `upload` policy picks the order:

| Policy | Meaning | For |
|---|---|---|
| `"with-event"` | bytes go in the same push as the event when they fit the frame budget (64 kB); otherwise right after it, on any link | previews, signatures, small documents |
| `"any-link"` | queued after the event, uploaded on any connection | ordinary photos where data is cheap |
| `"unmetered"` | queued until the device reports an unmetered link, or the user forces it | originals, video |
| `"before-event"` | the event is not pushed until its bytes are held upstream | a domain where an event without its file is worse than a late event (a signed contract) |

### 7.2 Uploading: one resumable baseline, one acceleration

As with wire formats (rule K6 of `storage-classes.md`: the generic encoding always works, a faster one is
negotiated), blobs have:

- **The baseline: a resumable upload to the hub over HTTP**, in the shape of the tus protocol (ask for the
  offset, send from that offset; section 9): `POST /blobs/uploads` with hash, size and type returns an upload;
  `HEAD` returns the offset; `PATCH` appends. It works on every backend, including a `bytea` table and a single
  node with no bucket, and it is a plain URL that an operating system's background uploader can be given
  (`file.createUploadTask(url)` on Expo), so an upload can finish with the app in the background on iOS
  **(the background option was not confirmed verbatim in the fetched page)**.
- **The acceleration: an upload ticket** when the store can presign: the device sends bytes straight to the
  bucket (one PUT with the SHA-256 for the bucket to check, or multipart parts of 8 MB, resumed by listing the
  parts), then tells the hub, which verifies and stages the blob. The hub is never in the byte path.

Either way the hub answers first whether it already holds the hash for this device (3.3), accepts bytes only for
a hash this device staged or that is awaited from it, and enforces the field's `maxBytes` (a presigned PUT cannot
bound the size by itself, as RouteLab's `objects.ts:57-58` notes; the hub checks on completion and deletes an
oversized object).

### 7.3 Downloading: devices fetch what they need

- **Lazy on device by default.** A phone that syncs a cone of events receives references. `ref.bytes` looks in
  the local store, then asks the hub (authorised as in section 8), verifies, and keeps the bytes according to
  `device.retain`. Offline, it fails with `BlobUnavailable { reason: "offline" }`.
- **Declared needs.** A device's selection may ask for blobs up front, by the same declarations queries use:

  ```ts
  const device = Sync.device({
    hub: Sync.http("https://events.example.com/rpc"),
    select: ({ courier }) => Selection.cone(courier).upTo(Horizons.of(registry)),
    blobs: Selection.blobs({ previews: "eager", originals: "on-demand", budget: Blob.MB(200) }),
  })
  ```

  The budget is an upper bound on what sync may store unasked; beyond it the oldest unpinned blobs go first.
- **Downloads resume** (ranged GETs; Expo's `DownloadTask` pauses and resumes) and are verified whole before
  they count as held.

### 7.4 Replication and placement between servers

- **Copies reference; they do not carry.** A replica unit, a read copy or a moved authority holds events and
  therefore references. Units of one deployment share one `BlobStore` (one bucket), so handover and rebalancing
  (`dynamic-placement.md` §3.3, §8) move no bytes and the placement map does not track blobs.
- **Across deployments or regions** a unit's store is `BlobStore.layered({ local, remote })`: it fetches through
  from the origin on first read. The reference's size lets a placer cost a copy before making it.
- **The feed protocol** (todo P08) gains two things: an optional blob section in a frame (small blobs riding
  with their events) and a `blobs held` acknowledgement, so the sender knows which hashes the receiver now holds
  and devices may start their eviction clock.
- **The reference index replicates with the events** (it is derived from payloads, so each store rebuilds it on
  append) and is the per-store answer to "which events keep this blob alive here".

---

## 8. Authorization

### 8.1 The event is the permission

**An actor may read a blob if and only if they may read some event that references it, at that field.** There is
no separate blob permission to declare, forget or let drift. In terms of `authorization.md`:

- The check is the event's tag read permission (a read by id, §5.6, answered as not found when refused) plus
  field-level visibility for that payload path (its catalogue item AC26, todo A13), which exists only for
  personal fields (`authorization.md` §5.6). A reviewer who may read an answer but not its photo field, a sealed
  blob field of the respondent (BL15), cannot read the photo.
- **The hub never serves a bare hash.** The address of a blob is `(event id, field path)`:
  `GET /blobs/<eventId>/<path>`. The hub checks the permission on the event, takes the hash from the payload,
  and only then serves or redirects. So a hash copied from one tenant's payload is useless to another tenant,
  and the reference index is never an access path.
- **Writes are authorised at command time** (decision 1 of the identity record): staging bytes grants nothing; the
  command that references them is what is checked. **A reference must carry proof of possession** (finding B-05):
  knowing a hash is not enough, since a command's permission is about the act, not about the bytes. A blob
  reference is accepted in a command only if the actor **staged that hash** (the stager is recorded in the
  staging record and copied into the reference index) or **can read an existing event that references it**, at
  that moment; in a synced event at admission, only if this device staged it, because admission evaluates no
  read permission (`threat-model.md` §3). Otherwise it fails as `BlobMissing`, exactly as an
  unheld hash, so the check is no existence oracle. Issuing an upload ticket is bound to the actor, the command,
  the field, the hash, the size and the type, and is rate-limited and counted against a quota (the rate-limit
  port of todo I15 serves here too), because staging is the one thing an authenticated actor can do without a
  command.
- **Sync, receive side** (todo A06): a device receives a blob only through an event its selection may receive.
  **Send side:** bytes are accepted only for hashes staged by, or awaited from, that authenticated device
  (todo I12); an event referencing a hash the device neither staged nor may read is refused at admission.
- **Sealed fields** make "may not read" and "holds no key" the same branch, as `authorization.md` §5.6 says of
  personal payload fields.

### 8.2 Handing bytes to a browser

| Strategy | How | Cacheable by the browser | Revocable | Use |
|---|---|---|---|---|
| **Through the hub** | `GET /blobs/<event>/<path>` streams the bytes after the check | yes: stable URL, `ETag` = hash, `private, immutable` | at once (next request is checked) | small blobs, sealed blobs, the table drivers, hosts with cheap egress |
| **Signed URL** | the same endpoint answers `302` to a presigned GET on the bucket (default expiry 5 minutes) | only for the URL's lifetime | **no**: a signed URL is a bearer capability until it expires; Supabase's documentation says the same of its own ("You can't revoke individual signed URLs", section 9) | large blobs; the hub stays out of the byte path |
| **Signed cookie on a CDN** | the CDN in front of the bucket checks a cookie scoped to a path prefix | yes: stable URLs | when the cookie expires | a tenant-wide gallery. RouteLab already does this for tiles and exports (section 2.2). Needs keys laid out by tenant, so it is a deployment option, not a default |

`ref.url({ expires })` returns whatever the deployment's strategy produces. Rules for signed URLs: short expiry
(R2 allows 1 second to 7 days; section 9), never stored in an event or a projection, never logged, and the
response's content type and disposition are fixed by the signer (both S3 and R2 presigning allow it; Alchemy's
`PresignGetObjectRequest` has `contentType` and `contentDisposition`), so an uploaded HTML file cannot be served
as a page from the bucket's origin. Uploaded files are always served with `Content-Disposition: attachment` or
from an origin that holds no session.

### 8.3 Share links

"Send this PDF to the customer" is a capability for someone with no account. It should be an event-backed link
like RouteLab's export links (`ExportLinkIssued` holds the SHA-256 of a random token,
`docs/plans/2026-11-25-exports-and-gtfs-design.md:300`): a command issues it, a later command revokes it, and the
hub resolves token → event → blob on each request. It is a domain pattern built on 8.1 and needs nothing new from
the blob layer.

---

## 9. Prior art

Pages fetched on 2026-12-11 are marked **verified** with what they confirmed; the rest is from memory.

| System | What it does | What this design takes or avoids | Source |
|---|---|---|---|
| **Ditto attachments** | A document holds an attachment token; "An attachment syncs only when a document references its token"; "Small Peers do not fetch attachment data automatically"; unreferenced attachments on small peers are garbage-collected on a 10-minute cadence; the server fetches every blob | The original inspiration (section 2.1). Taken: lazy fetch on small peers, eager on the hub, collection by reference. Different: our token is the content hash inside an immutable event, so "unreferenced" is exact | **verified**: <https://docs.ditto.live/sdk/latest/crud/working-with-attachments> |
| **Git LFS** | A pointer file replaces the content: `version`, `oid sha256:<hex>`, `size`; pointers must be under 1024 bytes | The reference is the same triple minus version, plus a media type. Evidence that hash plus size is the minimal useful pointer | **verified**: <https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md> |
| **IPFS and content-addressed stores** | Content identifiers are multihashes; files are chunked into a Merkle tree, so ranges verify independently | Taken: the multihash form (already used for event ids). Avoided: the chunk tree and a second identifier scheme | **unverified** (memory): <https://docs.ipfs.tech/concepts/content-addressing/> |
| **Datomic** | Has `:db.type/bytes`, described as a "Value type for small binary data" and **deprecated** "because it maps directly to Java byte arrays, which do not have value semantics"; not usable in Datomic Cloud | An immutable fact store that tried bytes as values and backed away. Supports "no bytes in payloads" | **verified**: <https://docs.datomic.com/schema/schema-reference.html> |
| **XTDB** | No attachment type; documents are stored in an object store; large binaries are kept outside and referenced | Same conclusion as Datomic | **unverified** (memory): <https://docs.xtdb.com/> |
| **Automerge** | The values page lists JSON primitives and dates; the fetched pages give no guidance on large binaries. Common advice is to keep files outside the document and store a reference | A CRDT history that keeps every change is the worst place for megabytes; the same holds for an event log | **not confirmed** by <https://automerge.org/docs/reference/documents/values/>; the advice is from memory |
| **Jazz** | Binary data as a `FileStream` co-value (chunks, a media type, load progress) and an image type with several resolutions and a placeholder | Taken: the preview recorded next to the original (4.6). Different: we do not model bytes as a stream of events | **unverified**: both documentation URLs tried returned 404 |
| **Convex file storage** | Three steps: a mutation generates an upload URL, the client POSTs the file, a second mutation saves the returned storage id; the URL "expires in 1 hour"; file size is not limited but the POST has a 2-minute timeout | The upload-ticket flow of 4.2 and 7.2. Different: their id is assigned by the store; ours is the hash, known before the upload, which is what makes offline capture and deduplication work | **verified**: <https://docs.convex.dev/file-storage/upload-files> |
| **Rails Active Storage** | A `blobs` table (key, checksum, size, content type) and an `attachments` join table; direct uploads; variants; unattached blobs found with `ActiveStorage::Blob.unattached` and purged, with a warning that the query "can be slow"; redirects that expire after 5 minutes | The staged state and its purge (6.1), the reference index as the join table, short-lived redirects (8.2). The slow-query warning is why our index is written on append instead of computed | **partly verified** (the direct-upload order and the MD5 checksum were not confirmed verbatim): <https://guides.rubyonrails.org/active_storage_overview.html> |
| **Supabase Storage** | Resumable uploads "implement the TUS protocol", 6 MB chunks, upload URLs valid up to 24 hours; signed URLs are time-limited and "You can't revoke individual signed URLs"; object metadata lives in Postgres under row-level security | tus as the baseline shape (7.2); the non-revocability of signed URLs (8.2). Different: their access rules are written on the objects table; ours are inherited from the referencing event | **verified** except row-level security (not on the fetched page): <https://supabase.com/docs/guides/storage/uploads/resumable-uploads>, <https://supabase.com/docs/guides/storage/serving/downloads> |
| **tus** | "A `HEAD` request is used to determine the offset at which the upload should be continued"; `PATCH` resumes from it | The baseline upload | **verified**: <https://tus.io/protocols/resumable-upload> |
| **Firebase Storage** | Uploads pause, resume and cancel; access by Security Rules for Cloud Storage | A separate rule language for files is exactly what 8.1 avoids | **verified**: <https://firebase.google.com/docs/storage/web/upload-files> |
| **UploadThing** | A file route declares types and sizes: `f({ image: { maxFileSize: "2MB", maxFileCount: 4 } })`, then `onUploadComplete` "persist[s] it to your database" | The declaration style of `Blob.field({ types, maxBytes })`. Different: our "on complete" is the command | **verified**: <https://docs.uploadthing.com/file-routes> |
| **Amazon S3** | For a single-part upload S3 "independently calculates a checksum value … and validates it with the provided value before storing the object"; SHA-256 is supported | The bucket refuses corrupt uploads itself (3.3). The header name and the multipart behaviour for SHA-256 were not on the fetched page | **verified** as quoted: <https://docs.aws.amazon.com/AmazonS3/latest/userguide/checking-object-integrity.html> |
| **Cloudflare R2** | Presigned URLs for GET, HEAD, PUT and DELETE (not POST), expiry "from 1 second to 7 days", and they "cannot be used with custom domains" | Bounds for 8.2; with R2 a stable, cacheable URL has to come through a Worker or the hub | **verified**: <https://developers.cloudflare.com/r2/api/s3/presigned-urls/> |
| **PostgreSQL** | TOAST limits "the logical size of any value of a TOAST-able data type to 1 GB"; values wider than about 2 kB are compressed or moved out of line | Why a `bytea` table is sound for images (the owner's first idea) and why the driver still caps far below the limit: a value is read whole | **verified**: <https://www.postgresql.org/docs/current/storage-toast.html> |
| **Expo FileSystem** | `file.upload(url)`, `file.createUploadTask(url)`, and `DownloadTask` with `pauseAsync`, `resumeAsync` and a savable state | The phone driver and the reason the baseline upload is a plain URL | **verified** (background sessions only from the page's summary): <https://docs.expo.dev/versions/latest/sdk/filesystem/> |
| **Alchemy** | `Git.BlobStore` with R2 and S3 layers taking a bucket resource; sealed fields with per-subject keys | Section 10 and 6.5 | **verified** from the tag `v2.0.0-beta.88` |
| **Effect ecosystem** | No blob or object-store abstraction in `effect` 4.2.1; `@distilled.cloud/aws` is an Effect-native AWS client (used by RouteLab); community `effect-aws` exists **(unverified for Effect 4)** | Section 5.5 | local `node_modules`; RouteLab's `apps/gql-api/src/objects.ts:5-6` |

---

## 10. Alchemy integration

### 10.1 How Alchemy hands a resource to code

At `v2.0.0-beta.88`, a resource is declared as a value and passed, as a value, to whatever needs it. A *binding
service* turns the resource into a client inside the running Worker or function, and a layer picks the
implementation. Alchemy's own git package is the closest example, because it has a blob store:

```ts
// packages/git/src/BlobStoreR2.ts @ v2.0.0-beta.88
export const BlobStoreR2 = (
  bucket: Parameters<typeof Cloudflare.R2.ReadWriteBucket>[0],
): Layer.Layer<BlobStore, never, Cloudflare.R2.ReadWriteBucket> =>
  Layer.effect(BlobStore, Effect.gen(function* () {
    const client = yield* Cloudflare.R2.ReadWriteBucket(bucket)
    return makeBlobStoreR2(client)
  }))
```

- `Cloudflare.R2.ReadWriteBucket` is a `Binding.Service` whose call takes the `Bucket` resource and yields a
  client (`get` with ranges, `head`, `put`, `list`, multipart; `packages/cloudflare/src/R2/ReadWriteBucket.ts`,
  `ReadBucket.ts`). The Worker provides one of three implementations: `ReadWriteBucketBinding` (the Worker's
  native binding), `ReadWriteBucketHttp`, or `ReadWriteBucketLocal` under `alchemy dev`.
- On AWS the same shape is per operation: `yield* GetObject(bucket)`, `PutObject(bucket)`, and so on
  (`packages/git/src/BlobStoreS3.ts:95-107`), each a `Binding.Service` (`"AWS.S3.GetObject"`), and "the Worker
  gets a least-privilege IAM identity minted for it" (the file's header comment).
- Presigning is its own binding: `yield* Cloudflare.R2.PresignGetObject(bucket)` returns a function from
  `{ key, expiresIn, contentType, contentDisposition }` to a URL; "Presigning is a pure SigV4 computation … no
  request is made"; when deployed the binding "mints a scoped account API token"; under `alchemy dev` the URLs
  point at a local endpoint and "the same code runs unchanged" (`packages/cloudflare/src/R2/PresignGetObject.ts`).
  `PresignPutObject` exists for both clouds (directory listings at the tag).
- Both bucket resources take lifecycle and CORS rules as properties (`lifecycleRules`, `cors` on
  `AWS.S3.Bucket`; `lifecycleRules` and CORS rules on `Cloudflare.R2.Bucket`; read at beta.84).
- The domain package wires its own stores the same way: `DomainCloudflare.D1KeyStore(KeysDatabase)` is a layer
  factory taking a `Cloudflare.D1.Database` resource, provided next to `Cloudflare.D1.QueryDatabaseBinding`
  (`packages/domain/src/Cloudflare/D1KeyStore.ts`), and a stack adds `DomainCloudflare.providers()` beside
  `Cloudflare.providers()` (`Cloudflare/Providers.ts`).

There are no environment variables and no glue in any of this: the resource value carries its identity, the
binding service resolves it, and the deploy step derives the Worker's bindings and permissions from which
binding services the code yielded.

### 10.2 The blob store through Alchemy

The library's Alchemy package (`graph-eventstore-alchemy`, the package of todos L01–L17) adds two layer
factories and one helper, modelled on the code above:

```ts
// alchemy.run.ts
import * as Cloudflare from "@alchemy.run/cloudflare"
import { GraphEventStore, ObjectHost, BlobStore } from "graph-eventstore-alchemy"

// The bucket is a resource. The helper supplies what the blob layer needs from it:
// expiry of `uploads/` after a day, and CORS for direct browser uploads from the app's origins.
export const Proofs = Cloudflare.R2.Bucket("Proofs", BlobStore.bucketProps({ origins: ["https://app.example.com"] }))

export default Alchemy.app("company", function* () {
  const events = yield* GraphEventStore("company", {
    model: Company,
    host: ObjectHost.cloudflare(),
    blobs: BlobStore.r2(Proofs),            // Layer<BlobStore, never, R2.ReadWriteBucket | R2.PresignGetObject | R2.PresignPutObject>
    placement,
    api: CompanyApi,                        // also routes /blobs/… to the blob endpoints
  })
  return { url: events.url }
})
```

- `GraphEventStore` provides the binding implementations on its Worker (`Cloudflare.R2.ReadWriteBucketBinding`,
  `PresignGetObjectToken`, `PresignPutObjectToken`), so the application names the bucket once and nothing else.
- **Every unit shares the bucket.** Durable Objects hold events; none holds bytes beyond what
  `BlobStore.tiered` keeps for tiny blobs in the unit's SQLite. Handover moves no bytes (7.4).
- **On AWS** the same line is `blobs: BlobStore.s3(Proofs)` with `Proofs = AWS.S3.Bucket("Proofs", …)`; the
  function's role receives exactly the object permissions the yielded bindings imply.
- **Mixed clouds** work as Alchemy's git package shows (S3 for bytes, compute on Cloudflare), at the cost its
  comment names: every read crosses the internet.
- **`alchemy dev`** gives a local bucket and local presigned URLs, so uploads from a browser work on a laptop
  with no cloud account.
- **Sealed blobs** would take their keys from Alchemy's `KeyStore` and `KeyWrap` layers (D1, DynamoDB, SQL; KMS)
  instead of the library building a key store of its own. Whether to depend on `@alchemy.run/domain` for that or
  only mirror its port is a question for todo BL15.
- **The archive tier** (todo SC09) can take the same bucket with another prefix: `SegmentArchive.r2(Proofs)`.

Outside Alchemy, the same port is bound by hand: `BlobStore.s3(S3.client({ bucket, region }))` reads its
configuration the way the store layers do (`Config`), which is the "environment variables" path the Alchemy
profile removes.

---

## 11. Recommendation and todos

### 11.1 Recommendation

1. **Decide the three rules** (the origin holds; events never wait for bytes; the event is the permission) and
   the reference's shape, in a decision note. Everything else follows from them, and RouteLab's pending designs
   (recordings, questionnaire photos, evidence files) can be written against them at once.
2. **Build the small core first**: the field type, the port, the memory and Postgres drivers, the command check
   and the reference index. With these a server-side application has working attachments on one Postgres, which
   is the owner's first idea made exact.
3. **Then the hub endpoints and the bucket driver**, which unlock browsers and documents.
4. **Then sync**, the largest piece, alongside the device feed work it depends on.
5. **Keep sealed blobs boxed** until the personal-data seam is decided; in the meantime declare `retain … then:
   "delete"` on personal photo fields so that at least retention is real.

Questions for the owner:

| # | Question | This document assumes |
|---|---|---|
| BQ1 | May a field keep the original file name in the payload? | only with `name: true` |
| BQ2 | Is "events never wait for bytes" the default, with `"before-event"` as the exception? | yes |
| BQ3 | Is the preview recorded in the payload by the capturing device, or derived on the server? | recorded |
| BQ4 | Default way to hand bytes to a browser: through the hub, or a signed URL? | through the hub under 1 MB and for sealed blobs; signed URL above |
| BQ5 | Sealed blobs: build on Alchemy's key store, or a port of our own? | open (BL15) |
| BQ6 | The bounds: 16 MB for the table driver, 64 kB in a sync frame, 24 hours staged, 7 days' grace | as stated |

### 11.2 Todos

The bodies below are the detail; ids, milestones, dependencies and sizes are governed by
[`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md), which wins where they differ (its
"For every todo" block applies). Numbered `BL…`. Short names as there: PG, SQ, KV, Mem.

| Todo | After | Can run with | Size |
|---|---|---|---|
| BL01 decision note | T01 | anything | S |
| BL02 `Blob.Ref` and `Blob.field` | BL01, T11 | wave 2 | M |
| BL03 `BlobStore` port, memory driver, conformance, `Blobs` service | BL02 | BL04 | M |
| BL04 table drivers (Postgres, SQLite) | BL03 | BL05 | M |
| BL05 command check and the reference index | BL03, T32, T35 | BL04 | M |
| BL06 directory driver, `tiered`, `layered` | BL03 | BL04, BL05 | M |
| BL07 bucket driver (S3 API) | BL03 | BL06 | M |
| BL08 hub blob endpoints and the generated client | BL05, BL07, surfaces U01–U03, A05 | BL09 design | L |
| BL09 sync: awaited blobs, frames, device uploader | BL05, BL08, P08, P17, T31, I12 | BL10 | L |
| BL10 phone driver (Expo) | BL03 | BL09 | M |
| BL11 garbage collection and audit | BL05 | BL07 | M |
| BL12 query prefetch and device blob selection | BL03, T26, T27 | BL08 | M |
| BL13 previews and the `ImageResizer` port | BL03 | anything | S |
| BL14 Alchemy layers (merged into L11) | BL07, L04, L11 | | — |
| BL15 sealed blobs and erasure | BL01, I10, PD02 (the subject keys) | after PD02 | L |
| BL16 retention tiers | BL07, BL11 | on evidence | M |

#### BL01. Decision note: blob rules

- **Goal:** the owner's answers to BQ1 to BQ6 and the three rules, written so later todos can cite them.
- **Files:** new `docs/decisions/2026-12-blob-rules.md`. No code.
- **In scope:** the reference's shape; "no bytes in payloads"; the three rules with one example each; the bounds.
- **Out of scope:** sealing (BL15).
- **Depends on:** T01. **Blocks:** every B todo.
- **Done when:** the file states each rule in one paragraph with an example and says who decided it and when.
- **Size:** S. **Risk:** low.

#### BL02. `Blob.Ref` and `Blob.field`

- **Goal:** a payload and a command input can declare a blob field; the registry can list blob paths per tag.
- **Files:** new `packages/graph-eventstore/src/Blob.ts` (`Ref`, `field`, `fieldsOf`, `kB`/`MB`, the error
  classes `BlobMissing`, `BlobTooLarge`, `BlobTypeNotAllowed`, `BlobUnavailable`, `BlobErased`, `BlobCorrupt`,
  `BlobStoreError`); `EventRegistry.ts` (collect blob paths when a tag is added; a sealed registry exposes them);
  `src/test/Blob.test.ts`, a `Blob.test.types.ts`.
- **In scope:** the schema with its annotation; optional, array and nested-struct fields; the canonical encoding
  of a reference and a test that an event's id changes with the hash and not with anything outside the payload;
  media-type patterns (`image/*`); hash form shared with `EventHash.ts`.
- **Out of scope:** any store, the lazy members (BL03), previews (BL13), sealing (BL15).
- **Depends on:** BL01; T11 if the registry's add path is being reshaped (coordinate with SC04, which adds the
  `storage` slot in the same place).
- **Done when:** `Blob.fieldsOf` returns the paths for the three example tags of section 4.1; type tests show a
  handler receives `Blob.Ref`; the existing suite passes.
- **Size:** M. **Risk:** low.

#### BL03. The `BlobStore` port, the memory driver, the conformance suite and the `Blobs` service

- **Goal:** bytes can be put and read by reference in one process, verified, cached and batched.
- **Files:** new `src/BlobStore.ts` (the port and capability tags), `src/Blobs.ts` (`put`, `bytes`, `stream`,
  `head`, `status`; the reference's lazy members), `src/store-memory/MemoryBlobs.ts`,
  `src/test/blobStoreContract.ts` (`runBlobStoreConformance`), tests.
- **In scope:** hashing while writing; refusing a mismatch; verification on read with eviction; the request
  resolver and the byte-bounded cache; `Blob.Source` for bytes, streams and web `File`; field checks at `put`
  when `as:` is given (size, type, first-bytes check for JPEG, PNG, WebP and PDF).
- **Out of scope:** `url` (BL08), remote fetch (BL06), prefetch (BL12).
- **Depends on:** BL02.
- **Done when:** the conformance suite passes on the memory driver, including a corrupted-bytes case and a
  concurrent double put; two reads of one hash issued together reach the store once.
- **Size:** M. **Risk:** low.

#### BL04. Table drivers: Postgres and SQLite

- **Goal:** attachments work with nothing but the event store's database, atomically with the append.
- **Files:** PG and SQ (table creation beside the events table; the driver in `src/store-postgres/Blobs.ts` and
  `src/store-sqlite/Blobs.ts`, or in the files T42 and T44 create); the store tests.
- **In scope:** `blobs(hash, size, type, bytes, staged_by, staged_at)`; the 16 MB cap as an option; `put` and
  the event append in one transaction when both are issued in one; conformance.
- **Out of scope:** chunk rows and ranged reads (a follow-up when a use needs them); Durable Objects.
- **Depends on:** BL03. Rebase with T42/T44 if they have moved the files.
- **Done when:** conformance passes on both; a test shows that a failed append leaves the blob staged and a
  rolled-back transaction leaves nothing; a 17 MB put fails with `BlobTooLarge`.
- **Size:** M. **Risk:** low.

#### BL05. The command check and the reference index

- **Goal:** a command cannot reference bytes its store does not hold, and every store knows which events
  reference which blobs.
- **Files:** `CommandBuilder.ts` / the command pipeline (the check before the handler); the four stores (a
  reference index written on append, removed on deletion: PG and SQ tables, KV keys, Mem map); `GESC` (a member
  to read the index); contract tests.
- **In scope:** `BlobMissing`, size and type against the field; **proof of possession**: the reference is accepted
  only if the actor staged the hash or can read an existing event that references it, and the stager is recorded
  in the index (finding B-05); the index written in the append's transaction
  from the registry's blob paths, for local appends and for replicated inserts (where an unheld blob becomes
  *awaited* instead of failing); `EventDeletion.ts` removes rows.
- **Out of scope:** sync of bytes (BL09); garbage collection (BL11).
- **Depends on:** BL03, T32, T35 (the pipeline's final shape). Keep the four stores in step, as the "For every
  todo" block requires.
- **Done when:** on every store, a command with an unknown reference fails with `BlobMissing` and appends
  nothing; a command by an actor of another tenant that names an existing hash it never staged and cannot read
  fails the same way; after an append the index has one row per reference; after a replicated insert of an event whose blob
  is not held, `Blobs.status` is `"awaited"`.
- **Size:** M. **Risk:** medium (it touches the append path of four stores).

#### BL06. The directory driver and the two combinators

- **Goal:** the single-node profile has a blob store; mixed and cached setups compose.
- **Files:** new `src/blob/Directory.ts` (over `effect/FileSystem` and `Path`), `Tiered.ts`, `Layered.ts`; tests.
- **In scope:** temporary file, sync, rename; fan-out directories; `tiered` routing by the reference's size with
  a fallback read of the other tier; `layered` read-through with verification and a retain policy.
- **Out of scope:** the mover between tiers (a follow-up); remote fetch over the network (BL09 supplies the
  remote).
- **Depends on:** BL03.
- **Done when:** conformance passes on the directory driver and on `tiered(memory, directory)`; a `layered` read
  of a blob only the remote holds stores it locally and a second read does not touch the remote.
- **Size:** M. **Risk:** low.

#### BL07. The bucket driver

- **Goal:** large blobs live in S3, R2 or any S3-compatible store, with presigning and multipart upload.
- **Files:** new package `packages/graph-eventstore-s3/` (or `src/blob/Bucket.ts` until T44): an `ObjectBucket`
  interface (get, put, head, delete, list, copy, presign get and put, multipart) and an adapter for
  `@distilled.cloud/aws/s3`; the driver; tests against a local S3 emulator already used for development.
- **In scope:** keys `blobs/<hash>` and `uploads/<id>`; the SHA-256 supplied on single-part puts; hashing on
  multipart completion; the `Presign` and `Resumable` capabilities; a documented lifecycle rule for `uploads/`.
- **Out of scope:** the hub's endpoints (BL08); storage tiers (BL16); Alchemy bindings (L11, which absorbed BL14).
- **Depends on:** BL03.
- **Done when:** conformance passes against the emulator; an object uploaded with wrong bytes through a
  presigned PUT is refused or removed on completion; an abandoned multipart upload is aborted by the driver's
  maintenance call.
- **Size:** M. **Risk:** medium (multipart and checksum behaviour differ between S3 and R2; test both).

#### BL08. Hub blob endpoints and the generated client

- **Goal:** a browser or a phone can upload and read blobs through the generated surfaces, authorised by the
  referencing event.
- **Files:** the surfaces package (`Api.http` routes `/blobs/uploads` and `/blobs/<event>/<path>`; the
  multipart form of a command; `Api.client` accepting `File` for blob fields; `client.blobs.upload`); the
  authorisation stage (a read check by event and field); tests.
- **In scope:** the resumable baseline (create, offset, append, complete); upload tickets when the store can
  presign; staging records with actor and time; quota and rate limit hooks; the three delivery strategies of
  8.2 with correct cache headers and forced content type and disposition; `ref.url`.
- **Out of scope:** device sync (BL09); share links (a domain pattern).
- **Depends on:** BL05, BL07, the surfaces todos U01 to U03, A05; A13 for field-level visibility (until then the
  tag's read permission alone).
- **Done when:** an end-to-end test uploads a file from the typed client and runs a command with it; an
  interrupted upload resumes from its offset; a reader without permission on the event gets not found for the
  blob; a hash from another tenant's event cannot be fetched by any route.
- **Size:** L. **Risk:** medium.

#### BL09. Sync: awaited blobs, frames and the device uploader

- **Goal:** a phone captures offline, the event reaches the hub first, bytes follow by the field's policy, and
  nothing is evicted before it is held upstream.
- **Files:** `SyncServer.ts` and the sync client (or their successors after P08 and P17): the blob section of a
  frame, the `blobs held` acknowledgement, the awaited list; a device upload queue with link policy and retry;
  `Sync.blobs(hub)` as the remote of a `layered` store; tests in `DistributedSync.test.ts` style.
- **In scope:** the four upload policies; the batch budget; acceptance of bytes only for hashes staged by or
  awaited from the authenticated device; admission refuses an event whose blob reference fails the possession
  check; lazy download with verification; the health list of long-awaited
  blobs.
- **Out of scope:** peer-to-peer blob exchange; previews (BL13) beyond treating them as small blobs.
- **Depends on:** BL05, BL08, P08 (feed protocol), P17 (devices on it), T31 (key-value atomicity), I12 (device
  authentication).
- **Done when:** a simulated device appends an event with a 3 MB blob offline, reconnects on a "metered" link
  and the hub shows the event with the blob awaited; on "unmetered" the blob arrives, verifies, and the device
  may evict it; a second device reading the event fetches the blob on demand.
- **Size:** L. **Risk:** high (new protocol surface; the data-loss-shaped case is a device lost before upload).

#### BL10. The phone driver

- **Goal:** the blob store on React Native: files on disk, camera files adopted without copying into memory,
  uploads that survive the app going to the background.
- **Files:** a new package `packages/graph-eventstore-expo/` (or RouteLab's `apps/observer` first, moved
  later): `ExpoBlobs.ts` over `expo-file-system`; streaming hash of a file; `Blob.file(uri)`; an uploader over
  `createUploadTask`.
- **In scope:** conformance on a device or simulator run; free-space check before a put; `device.retain` eviction.
- **Out of scope:** image resizing (BL13).
- **Depends on:** BL03. Verify the current `expo-file-system` API before starting; the background session option
  was not confirmed in this study.
- **Done when:** conformance passes; hashing a 10 MB file keeps the JavaScript heap flat; an upload started
  before backgrounding completes.
- **Size:** M. **Risk:** medium (platform behaviour; hashing speed on low-end Android).

#### BL11. Garbage collection and audit

- **Goal:** staged blobs nobody referenced and blobs whose events are gone are removed, safely with respect to
  backups; missing bytes are reported.
- **Files:** new `src/blob/Collector.ts`, `Audit.ts`; a `maintain` hook the profiles schedule; tests.
- **In scope:** the staging period and the grace period as options; mark, wait, sweep; reconciliation of `list`
  against the index; `Blobs.audit` reporting references without bytes and bytes without references.
- **Out of scope:** erasure (BL15).
- **Depends on:** BL05.
- **Done when:** with a test clock, an unreferenced staged blob disappears after the staging period plus grace
  and a referenced one never does; deleting an event and advancing the clock removes its blob only if no other
  event references it; the audit finds a blob deleted behind the store's back.
- **Size:** M. **Risk:** medium (a wrong sweep destroys data: default to dry run and log first).

#### BL12. Query prefetch and device blob selection

- **Goal:** a query declares the blobs its answer needs; runs prefetch them; devices keep them.
- **Files:** the query module (`blobs:` on `Query.make`, the run options `"none"` and `"urls"`), `Blob.prefetch`,
  `Selection.blobs`; tests.
- **In scope:** prefetch into the cache without failing the query; the URL map on generated surfaces; the
  device budget and its eviction order.
- **Out of scope:** materialised projections storing URLs (never; they store references).
- **Depends on:** BL03, T26, T27; BL08 for `"urls"`.
- **Done when:** after `Queries.run` with prefetch, reading the declared references performs no store call; a
  device with a 1 MB budget keeps the newest previews and drops the oldest.
- **Size:** M. **Risk:** low.

#### BL13. Previews and the `ImageResizer` port

- **Goal:** a field can ask for a recorded preview, made where the blob is captured.
- **Files:** `Blob.ts` (the `preview` option and the reference's `preview` member), new `src/blob/ImageResizer.ts`
  (the port; a browser canvas implementation); adapters for the phone and for a server in their packages.
- **In scope:** a bounded edge and byte size; failing the put when a required preview cannot be made.
- **Out of scope:** server-side variants; video posters.
- **Depends on:** BL03.
- **Done when:** a put with `preview` yields a reference whose preview is under the bound and reads back as an
  image of the declared type.
- **Size:** S. **Risk:** low.

#### BL14. Alchemy layers (merged into L11)

Review round 1 (finding A-17): L11 owns the bucket bindings (`BlobStore.r2`, `BlobStore.s3`, presigning,
lifecycle from `retain`) and depends on BL07 and L04. What remains here, the `blobs` option of `GraphEventStore`,
is part of L11. The text below is kept as L11's checklist.

- **Goal:** a deployment declared with Alchemy hands a bucket resource to the blob store with no configuration.
- **Files:** `packages/graph-eventstore-alchemy/Blobs.ts` (`BlobStore.r2(bucket)`, `BlobStore.s3(bucket)`,
  `BlobStore.bucketProps`), the `blobs` option of `GraphEventStore`; `examples/cloudflare/alchemy.run.ts`.
- **In scope:** an adapter from `ReadWriteBucketClient` and from the S3 operation bindings to `ObjectBucket`,
  modelled on `packages/git/src/BlobStoreR2.ts` and `BlobStoreS3.ts`; the presign bindings; lifecycle and CORS
  properties; `alchemy dev`.
- **Out of scope:** key stores for sealing (BL15).
- **Depends on:** BL07, L04 (was C17 to C19, now withdrawn or split). Pin the Alchemy beta as the Yielded adapter does (identity decision 3):
  these binding names changed between betas before.
- **Done when:** the example deploys under `alchemy dev`, a browser uploads through a presigned URL to the local
  bucket, and the command that references the file succeeds.
- **Size:** S. **Risk:** medium (a beta dependency).

#### BL15. Sealed blobs and erasure

- **Goal:** personal files can be erased everywhere by destroying a key, and plain blobs can be erased from every
  copy the deployment knows.
- **Files:** first `docs/architecture/sealed-blobs.md` (key granularity, the offline capture key, the chunked
  format, who decrypts); then `src/blob/Sealed.ts`, a `BlobCipher` port over `effect/crypto`, `Blobs.erase`, the
  erased-hash record.
- **In scope:** the hash over ciphertext; `BlobErased`; purge of caches; refusing re-upload of an erased hash.
- **Out of scope:** shredding of ordinary payload fields (the seams note's wider design).
- **Depends on:** BL01, the `Secret` guard I10, and PD02 (the subject keys and key store; the owner decided
  erasure by key destruction, `../decisions/2026-12-review-round-1.md` item 2). The key granularity is the
  subject's, as for personal fields.
- **Done when (note):** the owner has chosen between Alchemy's key store and a port of our own (BQ5).
  **Done when (code):** after `Blobs.erase(subject)`, no store, cache or backup fixture can produce the plain
  bytes, and every read fails with `BlobErased`.
- **Size:** L. **Risk:** high.

#### BL16. Retention tiers

- **Goal:** `retain: { hot, then }` on a field is enforced.
- **Files:** the bucket driver's `Tiers` capability; the collector (BL11) for `then: "delete"`; the read path's
  `BlobUnavailable { reason: "cold" }`.
- **In scope:** the longest-policy rule for shared blobs; a restore request.
- **Out of scope:** cost reporting.
- **Depends on:** BL07, BL11. **Start on evidence** that a deployment's blob volume warrants it; `then: "delete"`
  alone is small and can be done with BL11.
- **Done when:** with a test clock a blob past its hot period is transitioned or deleted according to its
  policy, and a read reports the right error.
- **Size:** M. **Risk:** low.

---

## 12. What was not verified

- S3's limits and its SHA-256 behaviour on multipart uploads; AWS Lambda's request size; the Durable Objects row
  limit; `expo-image-manipulator`'s API; background upload sessions on Expo; whether `effect/crypto/Digest`
  hashes incrementally; managed-Postgres restrictions on large objects. Each is marked where it is used.
- Jazz's file streams (both documentation URLs returned 404) and Automerge's guidance on binaries.
- Rails' direct-upload order and checksum were read only through a summary of the page.
- Alchemy's R2 and Presign files were read in full from the vendored beta.84 copy; at `v2.0.0-beta.88` only
  their presence was confirmed, plus the files listed at the top. Todo BL14 should re-read them at the pinned
  version.
- RouteLab: that no store stands behind `fileRef` rests on a text search, not on reading every caller.
