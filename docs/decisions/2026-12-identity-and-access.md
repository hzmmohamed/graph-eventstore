# Identity and access decisions

Decided by the owner on 2026-12-11, from the open questions of
`docs/architecture/authentication.md` (section 10) and
`docs/architecture/authorization.md`.

1. **Authorization happens at command time; events are facts.** A permission
   is checked when a command decides, wherever it runs (on the server, or on
   a phone against its local store). An event that reaches the hub by sync
   is a fact that already happened: sync authenticates who recorded it (the
   device key, the actor marked on its acts) and checks what the device may
   *receive*, but never re-authorizes stored events as if they were commands.
   When an act needs approval it cannot get offline, the device records a
   *request* event (for example `ScanRequested`, `VerificationRequested`),
   which needs no authorization because it only states that someone asked;
   a later command, authorized at its own time, accepts or rejects it.
   This replaces the "as of receipt or as of occurrence" question for sync
   (authorization's open question 6, authentication's question 6). The
   authorization study's sync-acceptance part of todo A06 and step 6 of the
   authentication example change accordingly.
2. **The library ships basic sign-in, limited to emailed codes and magic
   links** (todo I15), with a rate-limit port and an outside review before
   release. Passwords, passkeys and OAuth come from a provider.
3. **The Yielded Auth adapter is built now, pinned to one beta** (todo I14),
   as an optional package upgraded by hand, since Yielded promises no
   stored-data compatibility between betas yet.
4. **Actor backlinks are role-named and only on acts.** "This person did this"
   is a declared actor backlink on act events. Observations (location pings)
   carry none; their actor is reachable by path. "This device recorded these
   bytes" is a signature outside the content address. RouteLab decides per
   tag before more production data exists, because dropping a backlink
   changes that tag's ids.
