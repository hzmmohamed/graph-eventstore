// Which shapes of "bind a requirement to a command's input" infer? (tsgo and tsc 5.9)
import { Schema as S } from "effect"
type Fields = S.Struct.Fields
interface Req<P, E extends string> {
	readonly error: E
	readonly forFn: <In>(params: (input: In) => P) => Bound<In, E>
	readonly for: (params: P) => Bound<unknown, E>
}
interface Bound<In, E extends string> { readonly error: E; readonly params: (input: In) => unknown }
declare const Unassigned: Req<{ readonly pkg: string }, "PackageAlreadyAssigned">
declare const Open: Req<{ readonly scan: number }, "CaseAlreadyOpen">

// X: a generic call holding the lambda. Does NOT infer `In` (the lambda's input is `unknown`).
declare const makeX: <In extends Fields, const E extends string = never>(d: {
	input: In
	requires?: ReadonlyArray<Bound<S.Struct<In>["Type"], E>>
}) => E
// @ts-expect-error input is unknown
makeX({ input: { package: S.String }, requires: [Unassigned.forFn((input) => ({ pkg: input.package }))] })

// A: pairs. The lambda sits in the literal, so it is typed by the property.
declare const makeA: <In extends Fields, const Rs extends ReadonlyArray<Req<any, string>>>(d: {
	input: In
	requires?: { readonly [I in keyof Rs]: readonly [Rs[I], (input: S.Struct<In>["Type"]) => Rs[I] extends Req<infer P, string> ? P : never] }
}) => Rs[number]["error"]
export const a = makeA({ input: { package: S.String, n: S.Number }, requires: [[Unassigned, (input) => ({ pkg: input.package })], [Open, ({ n }) => ({ scan: n })]] })
export const aErr: "PackageAlreadyAssigned" | "CaseAlreadyOpen" = a

// B: a function of the input returning requirements bound to parameter values.
declare const makeB: <In extends Fields, const E extends string = never>(d: {
	input: In
	requires?: (input: S.Struct<In>["Type"]) => ReadonlyArray<Bound<unknown, E>>
}) => E
export const b = makeB({ input: { package: S.String, n: S.Number }, requires: (input) => [Unassigned.for({ pkg: input.package }), Open.for({ scan: input.n })] })
export const bErr: "PackageAlreadyAssigned" | "CaseAlreadyOpen" = b
// @ts-expect-error a parameter of the wrong type
makeB({ input: { package: S.Number }, requires: (input) => [Unassigned.for({ pkg: input.package })] })
// @ts-expect-error not an input field
makeB({ input: { package: S.String }, requires: (input) => [Unassigned.for({ pkg: input.pakage })] })
const never_: never = makeB({ input: { package: S.String } })
export { never_ }
