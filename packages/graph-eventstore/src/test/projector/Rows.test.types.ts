/**
 * Typed intents from generated rows (projector runtime plan P0.8): a wrong
 * table or column, a key that is not the key, a delta on a column that is not
 * numeric, and a group the table does not have do not compile.
 */
import { DateTime } from "effect"

import { Projector } from "../../projector/Builder.js"
import type { Stamp } from "../../projector/Intent.js"

/** As `generate-rows.ts` writes it. */
interface ToyRows {
	readonly things: {
		readonly row: {
			readonly id: string
			readonly name: string
			readonly size: number
			readonly label: string | null
			readonly created_at: DateTime.Utc
		}
		readonly key: "id"
		readonly numeric: "size"
		readonly groups: "name" | "label"
	}
}

const I = Projector.intents<ToyRows>()
const at: Stamp = { at: DateTime.makeUnsafe(0), event: "e" }

export const ok = [
	I.upsert("things", { id: "a" }, { name: "x" }, at, {
		group: "name",
		insert: { created_at: at.at },
	}),
	I.insert("things", { id: "a" }, { name: "x", size: 1, label: null, created_at: at.at }, at),
	I.delta("things", { id: "a" }, { size: 2 }, "e"),
	I.del("things", { id: "a" }, at),
]

// @ts-expect-error a table the projector does not declare
export const wrongTable = I.del("nothings", { id: "a" }, at)

// @ts-expect-error a column the table does not have
export const wrongColumn = I.upsert("things", { id: "a" }, { nam: "x" }, at, { group: "name" })

// @ts-expect-error a column of the wrong type
export const wrongType = I.upsert("things", { id: "a" }, { size: "big" }, at, { group: "name" })

// @ts-expect-error the key is (id), not (name)
export const wrongKey = I.del("things", { name: "x" }, at)

// @ts-expect-error a delta on a column that is not numeric
export const notNumeric = I.delta("things", { id: "a" }, { name: 1 }, "e")

// @ts-expect-error a group the table does not have
export const wrongGroup = I.upsert("things", { id: "a" }, { name: "x" }, at, { group: "nope" })
