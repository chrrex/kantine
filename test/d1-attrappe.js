// Nachgebaute D1-Datenbank für Tests (node:sqlite). Wie echte D1 liefern alle Methoden Promises.
import { DatabaseSync } from 'node:sqlite';

const liest = (sql) => /^\s*(SELECT|WITH|PRAGMA)/i.test(sql) || /\bRETURNING\b/i.test(sql);

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) {
    if (args.some((a) => a === undefined)) throw new Error('D1_TYPE_ERROR: undefined kann nicht gebunden werden');
    return new Stmt(this.db, this.sql, args);
  }
  _exec() {
    const st = this.db.prepare(this.sql);
    if (liest(this.sql)) { const rows = st.all(...this.args).map((r) => ({ ...r })); return { results: rows, meta: { changes: 0 } }; }
    const r = st.run(...this.args);
    return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async first(col) { const r = this._exec().results[0] ?? null; return col && r ? r[col] : r; }
  async all() { return this._exec(); }
  async run() { return this._exec(); }
}

export function d1() {
  const db = new DatabaseSync(':memory:');
  let abfragen = 0;
  return {
    _db: db,
    get abfragen() { return abfragen; },
    reset() { abfragen = 0; },
    prepare(sql) { abfragen++; return new Stmt(db, sql); },
    async batch(stmts) {
      db.exec('BEGIN');
      try { const out = stmts.map((s) => s._exec()); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
