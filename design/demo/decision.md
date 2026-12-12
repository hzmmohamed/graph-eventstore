# Demo: decisions

Picked by the owner on 2026-12-12, round 1 of `design/demo/demo.html`.

1. **1A Story.** Eight guided steps through the shipping company's day, one cause and its effect per step, ending with Verify (a rule, a generated history that breaks it, shrinking to the minimal case).
   Rejected: 1B Playground (no thread through the argument), 1C Verify showcase alone (skips the DAG and queries), 1D Three doors (three demos' cost, no focal point).
2. **Several DAG views with a switcher, Graph (2A) by default.** The owner asked for multiple views. The demo shows the same events as 2A Graph (default), 2B Lineage lanes, 2C Nested by entity and 2D Table, switchable with tabs over the DAG panel, the choice remembered per visitor. All views read the same in-memory store, so a step's effect shows in whichever view is open. On a phone the switcher stays; Graph and Table are the two shown first. The lanes and nested views carry a one-line caption that they are views over one graph, not streams per aggregate.
3. **3A A docs page.** A full-width VitePress page in `docs-site/`, keeping the docs' nav and search, with steps linking to reference pages. One build, one GitHub Pages deploy for docs and demo.
4. **Grow `examples/company`: yes.** Add assignments, shifts and cases so the DAG is deeper than one level (a scan with two parents, a case pointing at a scan).
5. **HTTP and MCP tabs: yes.** Each command card has TypeScript / HTTP / MCP tabs showing the generated request, with no server running.

Open questions:
- Confirm that the Verify package runs in a browser without Node before step 8 is built; if it doesn't, the build fixes that (or the step runs the precomputed shrink with a clear note).

Tokens: `design/_kit/kit.css` mirrors VitePress's default theme; no `NEW` tokens.
