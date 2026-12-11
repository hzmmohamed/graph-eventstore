# Personal data and erasure

**Status:** design, 2026-12-11. Decided in outline by the owner (`docs/decisions/2026-12-review-round-1.md`
item 2: fields marked personal enter the hash as salted commitments, their values live in a sidecar encrypted per
subject, erasure destroys a key and changes no id). The id format it depends on is
[`../spec/event-id.md`](../spec/event-id.md) §4 and is frozen at 0.1; the implementation is milestone 0.4 (todos
PD02–PD04). Answers review findings B-03, B-04, C-10 and the erasure half of B-22.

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

- `subject` is `"self"` or a backlink name; the subject id is that event's id. One subject per field.
- A `seal()` lint lists string fields whose names suggest personal data (`name`, `phone`, `email`, `address`,
  free-text answers) and are not declared, against a checked-in allowlist (it joins the `Secret` guard, I10).
- A tag with a personal field cannot be a **horizon** whose body copies need (`dynamic-placement.md` §6): copies
  past a horizon hold ids only, which is what makes them safe.

## 4. Writing, reading, sending

| Step | What happens |
|---|---|
| Command handler | Writes plain values. The append step generates a salt per personal value, computes the commitment, writes the sidecar record encrypted under the subject's key (creating the key if the subject is new), and hashes the event with the commitment in place |
| Store | Holds the commitment in the payload column and the encrypted sidecar in a side table (Postgres, SQLite) or key range (key-value), written in the same transaction as the event |
| Read with the key | Decode replaces each commitment by the decrypted value, after checking `H(salt ‖ value)` equals it (a tampered sidecar is refused) |
| Read without the key | The field decodes as `Personal.Redacted`; after erasure as `Personal.Erased`. Folds that read personal fields must handle both (the type says so) |
| Sync | The event travels as stored (commitment). Sidecar records travel in their own section, still encrypted; a receiver gets the subject's key only if the receive gate allows it to read that field. This is how field visibility holds on sync (finding B-04): a field hidden from a reader is a personal field whose key that reader never receives |
| Requirements over personal values | Run where the key is (the hub). Uniqueness uses the blind index `HMAC(deploymentKey, NFC(value))`, kept in the hub's index, never in the preimage |

Field-level visibility in the authorization study (`authorization.md` §5.6, todo A13) builds on this: a policy
may restrict a field only if it is personal. A field-level read rule on a plain field is refused by the policy
lint, because a plain field travels in clear to anyone who can receive the event.

## 5. Keys

- **One key per subject**, 256-bit, for an AEAD cipher (XChaCha20-Poly1305 or AES-256-GCM, whichever
  `effect/crypto` offers on every host; checked by PD02 before choosing). Sidecar records carry a key id and a
  cipher id.
- **The key store** is a port (`SubjectKeys`) with drivers: a Postgres table in a separate schema (or database),
  a cloud KMS that wraps per-subject keys, memory for tests. It is never in the event store's backups (section 7).
- **Devices** receive the keys of subjects whose personal fields they may read, wrapped for the device key
  (I11), and keep them in secure storage. A device that captures a new subject offline creates the key, uses it,
  and sends it wrapped for the hub with the chain.

## 6. Erasure

`Personal.erase(subject)` is a command run on the hub:

1. Destroys the subject's key in the key store (and its wrapped copies the hub holds).
2. Appends `SubjectErased { subject }` (no personal content; backlinks the subject). It is a **negating event**:
   never pruned while anything tracing to the subject is held.
3. On that event every holder purges: stores delete the subject's sidecar records; devices drop the key and the
   records; fold caches and materialised tables drop the rows or columns derived from the subject's personal
   fields (a projection declares which columns are personal, and the runtime nulls them on `SubjectErased`);
   blob stores destroy the subject's sealed blobs (BL15, same key).
4. Reads afterwards return `Personal.Erased`. The ids, commitments and every lineage answer are unchanged.

A device offline at erasure time still holds the key until it syncs; the documentation states this window, and a
key can carry an expiry so an offline device stops decrypting after it.

## 7. Backups and archives

Event-store backups and archives hold commitments and ciphertext only. The key store has its own backup with a
retention shorter than the deployment's erasure deadline, so a restored event backup cannot be decrypted after
the deadline. Restoring the key store from a backup taken before an erasure re-applies the `SubjectErased` events
found in the event store before serving reads (`docs/architecture/operations.md` §1).

## 8. What this does not cover

- **Plain fields already published.** RouteLab's existing names and phone numbers are plain. Making them
  erasable is a history rewrite (`evolution.md` §5) that replaces each value by a commitment and re-hashes the
  descendants; old ids stay resolvable as aliases. RouteLab decides per tag (decision register DR-R3).
- **Free text that mentions a third person.** The subject is the field's declared subject; a respondent naming a
  neighbour in an answer is erased with the respondent, not with the neighbour.
- **Metadata.** `occurredAt`, the tag and the shape of the DAG remain. They are not personal content by
  themselves, but they can be revealing; the threat model (`threat-model.md` §4) lists it.

## 9. Laws (PD03)

- After `Personal.erase(s)`, no store, cache, projection, archive fixture or device in a generated deployment
  returns a plaintext personal value of `s`, and every id and every lineage answer is unchanged.
- Without the subject's key, a commitment is indistinguishable from random to a test that knows the candidate
  value (a dictionary of 10,000 names finds nothing).
- A sidecar record whose value does not match the commitment is refused on decode on every store.
