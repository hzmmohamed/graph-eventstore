# Type-cost benchmark results

<!-- results:begin -->
Machine: 12th Gen Intel(R) Core(TM) i7-12700H, 20 cores, 31 GB. `tsgo` Version 7.0.0-dev.20260707.2. Median of 1 single-threaded run. Floor (a file importing only the library and `effect`): 0.35 s check, 433k instantiations, 193 MB.

### Probes

| Style | Form | Expected errors raised, nothing else |
|---|---|---|
| chained | one | yes |
| chained | modules | yes |
| literal | one | yes |
| literal | modules | yes |
| classes | one | yes |
| classes | modules | yes |

### Styles and forms

Check time in seconds; instantiations in thousands; memory in MB. *Whole* is every command file plus one filter on the merged registry; *domain* is the last domain's command file and what it imports; *events* is the registry alone (for modules, with the merge).

| Style | Form | Events | Whole (s) | Whole inst. | Whole MB | Domain (s) | Domain inst. | Domain MB | Events (s) | Events inst. |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| chained | one | 100 | 0.95 | 1,570k | 237 | 0.66 | 866k | 225 | 0.53 | 567k |
| chained | modules | 100 | 0.84 | 1,315k | 240 | 0.63 | 915k | 227 | 0.48 | 649k |
| literal | one | 100 | 0.71 | 773k | 241 | 0.56 | 672k | 230 | 0.40 | 557k |
| literal | modules | 100 | 0.56 | 742k | 236 | 0.48 | 633k | 221 | 0.40 | 561k |
| classes | one | 100 | 0.72 | 1,061k | 241 | 0.57 | 915k | 229 | 0.41 | 567k |
| classes | modules | 100 | 0.56 | 843k | 242 | 0.47 | 667k | 226 | 0.42 | 569k |
| chained | one | 300 | 4.38 | 8,867k | 346 | 1.60 | 2,194k | 307 | 1.03 | 1,198k |
| chained | modules | 300 | 2.01 | 5,425k | 318 | 1.02 | 2,146k | 272 | 0.80 | 1,361k |
| literal | one | 300 | 2.33 | 1,611k | 320 | 0.95 | 1,019k | 281 | 0.57 | 763k |
| literal | modules | 300 | 1.39 | 1,284k | 301 | 0.79 | 868k | 251 | 0.65 | 776k |
| classes | one | 300 | 2.29 | 4,038k | 320 | 1.27 | 3,037k | 280 | 0.60 | 796k |
| classes | modules | 300 | 1.21 | 1,790k | 323 | 0.71 | 934k | 265 | 0.55 | 803k |

The merge step alone (modules): events with the merge against every module without it.

| Style | Events | Modules only (s) | With merge (s) | Merge (s) | Merge inst. |
|---|---:|---:|---:|---:|---:|
| chained | 100 | 0.48 | 0.48 | -0.00 | 5k |
| literal | 100 | 0.41 | 0.40 | -0.01 | 0k |
| classes | 100 | 0.40 | 0.42 | 0.03 | 0k |
| chained | 300 | 0.79 | 0.80 | 0.01 | 15k |
| literal | 300 | 0.59 | 0.65 | 0.05 | 1k |
| classes | 300 | 0.56 | 0.55 | -0.01 | 1k |

### Features and API shapes (300 events, last domain)

One use per command of the last domain, in a file typed like its commands. *Cost* is what the command file adds over its events (check time and instantiations); the budget is under 2× the baseline per command file: the command file with the feature costs under twice the command file without it (ratio below 2.00×, judged on instantiations, which do not vary between runs).

| Style | Form | Feature | Uses | Check (s) | Inst. | Cost ratio, time | Cost ratio, inst. | Within budget |
|---|---|---|---:|---:|---:|---:|---:|---|
| chained | one | leaf5 | 26 | 1.91 | 4,758k | 1.53× | 3.57× | **no** |
| chained | one | relation | 16 | 1.52 | 2,297k | 0.85× | 1.10× | yes |
| chained | one | pathref | 7 | 1.51 | 2,266k | 0.84× | 1.07× | yes |
| chained | one | ghosts | 26 | 1.51 | 2,256k | 0.84× | 1.06× | yes |
| chained | one | foldkit | 26 | 1.90 | 4,524k | 1.51× | 3.34× | **no** |
| chained | one | curried | 26 | 1.91 | 4,583k | 1.53× | 3.40× | **no** |
| chained | one | kit | 26 | 2.09 | 4,460k | 1.85× | 3.28× | **no** |
| chained | one | free | 26 | 1.99 | 4,199k | 1.66× | 3.01× | **no** |
| chained | modules | leaf5 | 26 | 1.42 | 4,442k | 2.54× | 3.87× | **no** |
| chained | modules | relation | 16 | 1.02 | 2,194k | 1.00× | 1.06× | yes |
| chained | modules | pathref | 7 | 1.01 | 2,165k | 0.94× | 1.02× | yes |
| chained | modules | ghosts | 26 | 0.97 | 2,156k | 0.78× | 1.01× | yes |
| chained | modules | foldkit | 26 | 1.39 | 4,229k | 2.46× | 3.60× | **no** |
| chained | modules | curried | 26 | 1.42 | 4,283k | 2.55× | 3.67× | **no** |
| chained | modules | kit | 26 | 1.32 | 4,170k | 2.17× | 3.53× | **no** |
| chained | modules | free | 26 | 1.27 | 3,933k | 1.97× | 3.23× | **no** |
| literal | one | leaf5 | 26 | 0.91 | 1,065k | 0.89× | 1.18× | yes |
| literal | one | relation | 16 | 0.87 | 1,022k | 0.79× | 1.01× | yes |
| literal | one | pathref | 7 | 0.87 | 1,021k | 0.80× | 1.01× | yes |
| literal | one | ghosts | 26 | 0.88 | 1,022k | 0.82× | 1.01× | yes |
| literal | one | foldkit | 26 | 0.96 | 1,065k | 1.03× | 1.18× | yes |
| literal | one | curried | 26 | 0.93 | 1,064k | 0.94× | 1.18× | yes |
| literal | one | kit | 26 | 0.98 | 1,063k | 1.08× | 1.17× | yes |
| literal | one | free | 26 | 0.96 | 1,062k | 1.02× | 1.17× | yes |
| literal | modules | leaf5 | 26 | 0.70 | 965k | 0.48× | 2.04× | **no** |
| literal | modules | relation | 16 | 0.64 | 872k | 0.11× | 1.04× | yes |
| literal | modules | pathref | 7 | 0.66 | 871k | 0.22× | 1.03× | yes |
| literal | modules | ghosts | 26 | 0.65 | 872k | 0.14× | 1.04× | yes |
| literal | modules | foldkit | 26 | 0.72 | 960k | 0.57× | 1.98× | yes |
| literal | modules | curried | 26 | 0.73 | 961k | 0.65× | 1.99× | yes |
| literal | modules | kit | 26 | 0.75 | 957k | 0.76× | 1.95× | yes |
| literal | modules | free | 26 | 0.79 | 951k | 0.98× | 1.89× | yes |
| classes | one | leaf5 | 26 | 1.18 | 3,166k | 0.86× | 1.06× | yes |
| classes | one | relation | 16 | 1.14 | 3,098k | 0.81× | 1.03× | yes |
| classes | one | pathref | 7 | 1.15 | 3,113k | 0.81× | 1.03× | yes |
| classes | one | ghosts | 26 | 1.14 | 3,158k | 0.79× | 1.05× | yes |
| classes | one | foldkit | 26 | 1.20 | 3,197k | 0.89× | 1.07× | yes |
| classes | one | curried | 26 | 1.19 | 3,151k | 0.87× | 1.05× | yes |
| classes | one | kit | 26 | 1.21 | 3,196k | 0.90× | 1.07× | yes |
| classes | one | free | 26 | 1.19 | 3,223k | 0.87× | 1.08× | yes |
| classes | modules | leaf5 | 26 | 0.69 | 990k | 0.86× | 1.42× | yes |
| classes | modules | relation | 16 | 0.63 | 944k | 0.44× | 1.07× | yes |
| classes | modules | pathref | 7 | 0.64 | 945k | 0.50× | 1.08× | yes |
| classes | modules | ghosts | 26 | 0.64 | 951k | 0.54× | 1.13× | yes |
| classes | modules | foldkit | 26 | 0.67 | 993k | 0.72× | 1.45× | yes |
| classes | modules | curried | 26 | 0.67 | 982k | 0.71× | 1.36× | yes |
| classes | modules | kit | 26 | 0.68 | 992k | 0.81× | 1.44× | yes |
| classes | modules | free | 26 | 0.69 | 994k | 0.83× | 1.46× | yes |

Baselines (the command file alone): chained/one 1.60 s, 2,194k; chained/modules 1.02 s, 2,146k; literal/one 0.95 s, 1,019k; literal/modules 0.79 s, 868k; classes/one 1.27 s, 3,037k; classes/modules 0.71 s, 934k.

### Revisions, cycles, the parametrised module

| What | Style | Form | Whole (s) | Whole inst. | Against the 300-event baseline |
|---|---|---|---:|---:|---|
| norev | chained | one | 4.55 | 8,640k | 1.04× time, 0.97× inst. |
| norev | chained | modules | 1.86 | 5,305k | 0.93× time, 0.98× inst. |
| norev | literal | one | 2.10 | 1,631k | 0.90× time, 1.01× inst. |
| norev | literal | modules | 1.24 | 1,276k | 0.89× time, 0.99× inst. |
| norev | classes | one | 1.96 | 4,028k | 0.86× time, 1.00× inst. |
| norev | classes | modules | 1.04 | 1,779k | 0.86× time, 0.99× inst. |
| seam | chained | one | 3.94 | 9,079k | 0.90× time, 1.02× inst. |
| seam | chained | modules | 1.92 | 5,469k | 0.95× time, 1.01× inst. |
| seam | literal | one | 1.98 | 1,624k | 0.85× time, 1.01× inst. |
| seam | literal | modules | 1.15 | 1,291k | 0.83× time, 1.01× inst. |
| seam | classes | one | 1.97 | 4,159k | 0.86× time, 1.03× inst. |
| seam | classes | modules | 1.06 | 1,805k | 0.87× time, 1.01× inst. |
| param | chained | modules | 1.94 | 5,452k | 0.96× time, 1.01× inst.; **errors**: bench/types/out/chained-modules-300-param/comments.ts(8,98): error TS2322: Type 'readonly [K, ...K[]]' is not assignable to type '(OptionalBacklink<Visible<{}, Cast<OrEmpty<U2I<Cast<Pick<OwnOf<M>, K>, Record<string, { tag: string; payload: SchemaNoContext; currentPayload?: Struct<Fields> \| undefined; ... 4 more ...; deprecation?: DeprecationInfo<...> \| undefined; }>>>>, Record<...>>>> \| readonly Visible<...>[] \| Visible<...>) & (string \| reado...'.; `comments.ts` alone 0.69 s, **errors** |

### Declaration emit (300 events)

| Style | Form | File | Emit (s) | `.d.ts` size (KB) |
|---|---|---|---:|---:|
| chained | one | registry | 0.07 | 279 |
| chained | modules | one module | 0.24 | 497 |
| chained | modules | merged | 0.31 | 397 |
| literal | one | registry | 0.04 | 165 |
| literal | modules | one module | 0.17 | 293 |
| literal | modules | merged | 0.23 | 223 |
| classes | one | registry | 0.06 | 1 |
| classes | modules | one module | 0.08 | 2 |
| classes | modules | merged | 0.08 | 2 |
<!-- results:end -->
