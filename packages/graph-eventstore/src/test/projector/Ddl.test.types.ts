/**
 * `ddl` takes no interpolation: the declaration is a literal the parser, the
 * lint and the hash can see (projector runtime plan P0.1).
 */
import { ddl } from "../../projector/Ddl.js"
import type { DdlText } from "../../projector/Ddl.js"

const table = "demand_periods"

export const literal: DdlText = ddl`CREATE TABLE demand_periods (id TEXT PRIMARY KEY)`

// @ts-expect-error interpolating into a declaration is a type error
export const interpolated = ddl`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`

// @ts-expect-error a plain string is not a DdlText
export const plain: DdlText = "CREATE TABLE demand_periods (id TEXT PRIMARY KEY)"
