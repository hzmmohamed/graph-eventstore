---
title: Demo
description: A day at a shipping company's depot, run in your browser on graph-eventstore's memory store.
layout: page
sidebar: false
aside: false
outline: false
editLink: false
---

<ClientOnly>
  <GraphDemo />
</ClientOnly>

<div class="demo-further">

Why the model has no aggregates: [event sourcing from first principles](/first-principles). What the last step's
merge means: [synchronisation and coordination](/sync).

</div>

<style>
.demo-further { max-width: 1200px; margin: 1.5rem auto 2rem; padding: 0 24px; font-size: 0.875rem; color: var(--vp-c-text-2); }
.demo-further a { color: var(--vp-c-brand-1); }
</style>
