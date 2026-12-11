/**
 * The company's database, as Alchemy resources. In 0.1 the origin is Neon (DEP01, PR97); until that lands the
 * deployed origin is a placeholder, and `alchemy dev` connects to the `dev` origin: compose.yaml's Postgres 16 at
 * the repository root. Nothing here is an environment variable: the Worker reaches the database through the
 * Hyperdrive binding Alchemy writes.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Redacted } from "effect"

/** compose.yaml's Postgres 16. */
const local = {
	scheme: "postgres",
	host: "localhost",
	port: 5416,
	database: "ges",
	user: "postgres",
	password: Redacted.make("password"),
} as const

export const CompanyDb = Cloudflare.Hyperdrive.Connection("CompanyDb", {
	origin: local,
	dev: { ...local, sslmode: "disable" },
})
