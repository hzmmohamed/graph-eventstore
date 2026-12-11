import type { Brand } from "effect"

/** An event id branded with its tag. The ancestor walk is `withAncestors` (`Ancestors.ts`). */
export type EventIdBrand<T extends string = string> = Brand.Brand<T> & string

/**
 * Distributes EventIdBrand over a union so that EventIdBrand<"A"> is assignable
 * to a slot that accepts "A" | "B" — without requiring EventIdBrand<"A" | "B">.
 */
export type DistributedEventIdBrand<T extends string> = T extends string ? EventIdBrand<T> : never
