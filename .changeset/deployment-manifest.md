---
"graph-eventstore": minor
---

`Deployment` namespace (new, L02): `Deployment.manifest(model, { store })` describes what a model needs deployed as pure data of the `Deployment.Manifest` schema: the registry fingerprint, the store's table, DDL hash, layout version and sync table (pass `postgresStoreSchema(options)` as `store`), and one fingerprint per query (`Deployment.queryFingerprint`: a stable hash of its name, its parameters schema and the shape of its sources, probed with generated parameters). `Deployment.diff(a, b)` lists what a deploy from `a` to `b` would change. Wake classes, schedules and projector fields come in 0.3.
