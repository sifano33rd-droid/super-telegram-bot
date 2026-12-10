/** Minimal D1 stand-in backed by node:sqlite so unit tests run the real SQL schema. */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

class Stmt {
	constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
	bind(...params: unknown[]) {
		return new Stmt(this.db, this.sql, params);
	}
	async run() {
		const r = this.db.prepare(this.sql).run(...(this.params as never[]));
		return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
	}
	async first<T>() {
		return (this.db.prepare(this.sql).get(...(this.params as never[])) ?? null) as T | null;
	}
	async all<T>() {
		return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[], success: true };
	}
	execNow() {
		return this.db.prepare(this.sql).run(...(this.params as never[]));
	}
}

export function makeFakeD1() {
	const db = new DatabaseSync(":memory:");
	const dir = new URL("../migrations/", import.meta.url);
	for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")).sort()) {
		db.exec(readFileSync(new URL(f, dir), "utf8"));
	}
	return {
		prepare: (sql: string) => new Stmt(db, sql),
		batch: async (stmts: Stmt[]) => stmts.map((s) => s.execNow()),
		raw: db,
	};
}
