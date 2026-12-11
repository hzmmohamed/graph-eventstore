# Personal data and erasure

**Status:** accepted by the owner on 2026-12-11 (DR-08), as amended in review round 2. Decided in outline by the owner (`docs/decisions/2026-12-review-round-1.md`
item 2: fields marked personal enter the hash as salted commitments, their values live in a sidecar encrypted per
subject, erasure destroys a key and changes no id). The id format it depends on is
[`../spec/event-id.md`](../spec/event-id.md) §4 and is frozen at 0.1; the implementation is milestone 0.4 (todos
PD02–PD04). Answers review findings B-03, B-04, C-10 and the erasure half of B-22; amended by review round 2
(R2A-04, R2A-08, R2A-33, R2B-02, R2B-04, R2B-05, R2B-06, R2B-11, R2B-15).

## 1. The problem

Event payloads hold names, phone numbers and free text. Two things make them impossible to erase today:

1. **Deletion is refused where it matters.** An event with descendants cannot be deleted (`EventDeletion.ts`,
   `HAS_DESCENDANTS`), and every account and person event has descendants.
2. **Deleting a body does not erase it.** The id is an unsalted SHA-256 of low-entropy content: a tag, a short
   JSON payload, a millisecond time recoverable from neighbouring events, and known backlinks. A dictionary of
   plausible names recovers an "erased" value from the id that every copy, backup and descendant keeps.

A later revision cannot fix tags already published, because a revision cannot rewrite stored bytes or ids. So the
form of a personal field has to be fixed before the id format is published.

## 2. The design in one paragraph

A field declared `Personal.field(schema, { subject })` is stored, sent and hashed as a **commitment**
(`{ "$personal": H(salt ‖ value) }`). Its value and salt live in a **sidecar** record keyed by `(event id, field
path)`, encrypted with a key that belongs to the field's **subject** (a person, an account, a respondent). The
key lives in a **key store**, separate from the event store. **Erasure** of a subject destroys its key and
appends a `SubjectErased` event; every store, cache, projection and device that held plaintext purges it on that
event. No id changes, no event is deleted, and every lineage query still works.

## 3. Declaring

```ts
.add("PersonHired", {
  payload: S.Struct({
    name: Personal.field(S.NonEmptyTrimmedString, { subject: "self" }),   // this event's own id is the subject
    region: S.String,                                                       // not personal
  }),
  backlinks: {},
})
.add("QuestionnaireAnswered", {
  payload: S.Struct({
    answers: Personal.field(Answers, { subject: "respondent" }),          // the subject is a backlink's target
  }),
  backlinks: { respondent: "RespondentEnrolled", form: "FormPublished" },
})
```

- `subject` is `"self"` or a backlink name; the subject id is that event's id. One subject per field, except in
  an array, where the subject is named per element (`{ subject: (element) => element.person }`) and the sidecar
  path carries the element's index (`spec/event-id.md` §4). `Personal.field` cannot be a record key, and personal
  fields do not nest.
- A `seal()` lint lists string fields whose names suggest personal data (`name`, `phone`, `email`, `address`,
  free-text answers) and are not declared, against a checked-in allowlist (it joins the `Secret` guard, I10).
- Personal fields are allowed on **horizon** tags (`dynamic-placement.md` §6): a stub carries at most the stored
  payload, which holds commitments, never a sidecar, and a known id carries no payload.
- A tag with a personal field declares a natural key over non-personal fields, or acknowledges that equal content
  from two command runs is two events (`identity: "content-per-run"`, `spec/event-id.md` §4.1).

## 4. Writing, reading, sending

| Step | What happens |
|---|---|
| Command handler | Writes plain values. The draft step derives a salt per personal value from the command's seed (`spec/event-id.md` §4.1, so a retry gives the same salt and the same id), computes the commitment and hashes the event with it. On the hub the sidecar is encrypted under the subject's key (created if the subject is new). On a device it is encrypted under a fresh data key wrapped to the hub's public key: a writer never needs the subject's key, so an enumerator can record an answer about a respondent whose earlier answers it may not read |
| Store | Holds the commitment in the payload column and the encrypted sidecar in a side table (Postgres, SQLite) or key range (key-value), written in the same transaction as the event |
| Read with the key | Decode replaces each commitment by the decrypted value, after checking `H(salt ‖ value)` equals it (a tampered sidecar is refused) |
| Read without the key | The field decodes as `Personal.Redacted`; after erasure as `Personal.Erased` |
| Sync, device to hub | The event travels as stored (commitment); its sidecars travel in the same submission. Admission checks that every commitment has its sidecar, that the sidecar opens, matches the commitment and names the field's declared subject (`SidecarMissing`, `SidecarMismatch`), then re-encrypts it under the subject's key. A device deletes a sidecar only after the hub has acknowledged the sidecar itself, not just the event |
| Sync, hub to device | Sidecars are sent only to receivers that also get the subject's key, which the receive gate allows only if the reader may read that field. This is how field visibility holds on sync (finding B-04): a field hidden from a reader is a personal field whose key and sidecar that reader never receives. Ciphertext is padded to 32-byte buckets, so lengths leak only coarsely |
| Requirements over personal values | Only `Requirement.unique(field, { scope })`, evaluated against the blind index `HMAC(deploymentKey, NFC(value))` on the hub; never in the preimage. A command that pins one cannot emit `device`-class tags, and the lint lists such commands in a device's registry, so two phones cannot both enrol the same email offline |

**Folds never see plaintext they could leak or disagree on** (finding R2B-05). A fold, filter or key receives a
personal value as an opaque `Personal<A>`, never as `A`. Requirements, `where` predicates, conflict keys, identity
keys, storage-class columns and indexes cannot read through it: a type error, backed by a `seal()` lint over the
schema's AST paths. A `Personal<A>` is unwrapped only by a read decoded for display (with the key) or into a
materialised output column, which is then personal by type. So a fold's answer is independent of who holds the
key and of erasure, on every store and device (`queries.md` §1), and the SQL compilers never compare a commitment
with a value.

Field-level visibility in the authorization study (`authorization.md` §5.6, todo A13) builds on this: a policy
may restrict a field only if it is personal. A field-level read rule on a plain field is refused by the policy
lint, because a plain field travels in clear to anyone who can receive the event.

## 5. Keys

- **One key per subject**, 256-bit, for an AEAD cipher (XChaCha20-Poly1305 or AES-256-GCM, whichever
  `effect/crypto` offers on every host; checked by PD02 before choosing, decision register DR-49). Sidecar records
  carry a key id and a cipher id.
- **One key model for personal fields and sealed blobs.** A writer encrypts under a fresh data key wrapped to the
  hub's public key; the hub re-encrypts under the subject's key on admission. Sealed blobs (`blob-storage.md`
  §6.5, BL15) use the same model, so erasing a subject reaches both.
- **The key store** is a port (`SubjectKeys`) with drivers: a Postgres database **separate from the event
  store's** (its own snapshots and point-in-time window), a cloud KMS that wraps per-subject keys, memory for
  tests. A key store in the event store's database is refused at `Model.make` in production profiles: one
  database would share one backup window and resurrect every key erased in it. The key store also holds the blind
  index and the erasure ledger (section 6).
- **Devices** receive the keys of subjects whose personal fields they may read, wrapped for the device key (I11),
  and keep them in secure storage. The hub records, per device, which subject keys it has wrapped for it. A device
  that captures a new subject offline never creates a subject key: it uses wrapped data keys as above, and the
  hub creates the subject's key when it admits the chain.

## 6. Erasure

`Personal.erase(subject)` is a command run on the hub:

1. Adds the subject to the **erasure ledger**: the append-only set of erased subject ids, kept in the key store
   and replicated to a third place (an object-store file under object lock, or the deployment's secret store).
2. Destroys the subject's key in the key store (and its wrapped copies the hub holds), and deletes the subject's
   blind-index rows.
3. Appends `SubjectErased { subject }` (no personal content; backlinks the subject). It is a **negating event**:
   never pruned while anything tracing to the subject is held.
4. Every holder purges: stores delete the subject's sidecar records; fold caches never held unwrapped values
   (section 4) and materialised columns that are personal by type are nulled; `Queries.watch` re-emits every
   subscription whose answer held a `Personal` of the subject; blob stores destroy the subject's sealed blobs
   (BL15, same key model).
5. **Every device the hub wrapped the key for** gets a purge instruction at its next sync, whatever its selection
   or read permissions (a `SubjectErased` event outside its cone would never reach it). The device drops the key
   and the sidecars and acknowledges; until then `syncProgress` shows it as "holds an erased subject's key".
6. Reads afterwards return `Personal.Erased`, including reads as of an earlier frontier (`upTo`): erasure is not
   relative to a position, so an `upTo` read decodes against the key store as it is now. The ids, commitments and
   every lineage answer are unchanged.

**Erasure cannot be undone by sync or restore.** Admission refuses, and does not store, any wrapped key or
sidecar for a subject in the ledger, and answers the device with the purge instruction (the event itself, a
commitment, is admitted). A restore of the event store, the key store or both replays the ledger before serving,
so a joint restore to before an erasure does not bring the key back. The blind index is rebuilt from sidecars and
keys, never from the log, so it is in the key store's backup scope.

**The window that remains**, stated in the documentation: an unmodified device offline at erasure time holds the
key until its next sync, then purges. A modified device keeps whatever it decrypted. A key may carry an expiry,
but devices enforce it with their own clocks, so it binds honest devices only. Personal blobs are served with
`Cache-Control: no-store` (or short-lived URLs, never `immutable`), so no browser cache keeps one for a year.

## 7. Backups and archives

Event-store backups and archives hold commitments and ciphertext only. The key store is a separate database with
its own backup, whose retention is shorter than the deployment's erasure deadline, so a restored event backup
cannot be decrypted after the deadline. Restoring either store replays the erasure ledger (section 6), which
lives outside both, before serving reads (`docs/architecture/operations.md` §1).

## 8. What this does not cover

- **Plain fields already published.** RouteLab's existing names and phone numbers are plain. Making them
  erasable is a history rewrite (`evolution.md` §5) that replaces each value by a commitment and re-hashes the
  descendants; old ids stay resolvable as aliases. RouteLab decides per tag (decision register DR-R3) at its
  migration milestone.
- **Free text that mentions a third person.** The subject is the field's declared subject; a respondent naming a
  neighbour in an answer is erased with the respondent, not with the neighbour.
- **Metadata.** `occurredAt`, the tag and the shape of the DAG remain. They are not personal content by
  themselves, but they can be revealing; the threat model (`threat-model.md` §4) lists it.

## 9. Laws (PD03)

- After `Personal.erase(s)`, no store, cache, projection, archive fixture or device in a generated deployment
  returns a plaintext personal value of `s`, and every id and every lineage answer is unchanged.
- Without the subject's key, a commitment is indistinguishable from random to a test that knows the candidate
  value (a dictionary of 10,000 names finds nothing).
- A sidecar record whose value does not match the commitment is refused on decode on every store, and refused at
  admission (`SidecarMismatch`); a commitment without its sidecar is refused at admission (`SidecarMissing`).
- Generated cases: a late sync of an erased subject from a device that still holds its key; a joint restore of the
  event store and the key store to before an erasure; neither brings back a plaintext value.
- No blind-index row of an erased subject remains, and no device that has synced since the erasure still holds
  its key.
- A fold's answer is the same with and without the subject's key, and before and after erasure.
