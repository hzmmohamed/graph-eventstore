// The docs' theme: VitePress's default, plus the in-browser demo (`demo.md`). The demo is an async component, so
// its code (Effect, the library, the memory store) loads only on the page that renders it.
import DefaultTheme from "vitepress/theme"
import { defineAsyncComponent } from "vue"
import type { Theme } from "vitepress"

import "./diagram.css"

export default {
	extends: DefaultTheme,
	enhanceApp({ app }) {
		app.component(
			"GraphDemo",
			defineAsyncComponent(() => import("./demo/Demo.vue"))
		)
	},
} satisfies Theme
