/**
 * The `ddl` tagged template (projector runtime plan P0.1; findings F§4.1).
 *
 * A declaration is a literal: interpolation is a type error
 * (`...values: never[]`), so the statement the parser, the lint and the
 * declaration hash see is the one in the source. The text is taken raw, so a
 * backslash in an `E'…'` literal reaches Postgres as written.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Brand } from "effect"

export type DdlText = string & Brand.Brand<"DdlText">

export const DdlText = Brand.nominal<DdlText>()

export const ddl = (strings: TemplateStringsArray, ...values: never[]): DdlText =>
	DdlText(String.raw({ raw: strings.raw }, ...values))
