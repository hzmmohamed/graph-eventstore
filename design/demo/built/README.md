# The demo as built

Headless Chromium (`--incognito`) on `vitepress preview`, 2026-12-12, against the mockups' frames
(`../demo.html`, 1A / 2A–2D / 3A / 5 yes):

| Shot | Mockup frame |
|---|---|
| `1440-step5-graph.png` | 1A step 5 at 1440, 2A Graph |
| `1440-step6-refused.png` | 1A step 6, the refusal with the event the requirement read ringed |
| `1440-step8-verify.png` | 1C counterexample, as 1A's last step |
| `390-step5-dag.png`, `390-step5-queries.png` | 1A phone, 5 yes phone |

Differences from the drawings, on purpose:
- "Open cases by region" is **Open cases at Cairo East** (`CasesByDepot`): a case reaches its depot through
  scan → shift → courier → depot; a region string can't be filtered from an ancestor's payload.
- Step 8's rule is **one open case per scan**: a requirement's parameters come from the command's input, and
  `OpenCase` names a scan. Verify's two-branch search finds the smallest history directly (one command per desk),
  so there are no shrink steps to show; the report is one click away.
- No **Skip to free play**: the playground (1B) was not picked. Each step links to a reference page instead.
- The HTTP tab prints the commit token as `<position N>`: the real header is an opaque string.
