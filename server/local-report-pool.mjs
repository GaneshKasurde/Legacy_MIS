import { DatabaseSync } from 'node:sqlite';
import { translateMySqlSql } from '../cloudflare/d1-compat.mjs';

// SQLite-only report/settings connection. Never contacts MySQL or D1.
export class LocalReportPool {
    constructor(file, schema, { readOnly = true } = {}) {
        this.db = new DatabaseSync(file, { readOnly });
        this.db.exec('PRAGMA busy_timeout=5000;');
        this.schema = schema;
    }

    async query(sql, params = []) {
        const show = sql.match(/^SHOW\s+TABLES\s+LIKE\s+'([^']+)'/i);
        if (show) return [this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").all(this.schema + '__' + show[1]), []];
        if (/information_schema\.COLUMNS/i.test(sql)) {
            const table = sql.match(/TABLE_NAME\s*=\s*'([^']+)'/i)?.[1];
            const column = sql.match(/COLUMN_NAME\s*=\s*'([^']+)'/i)?.[1];
            const columns = table ? this.db.prepare('SELECT name AS COLUMN_NAME FROM pragma_table_info(?)').all(this.schema + '__' + table).filter(row => !column || row.COLUMN_NAME === column) : [];
            return [/SELECT\s+COUNT/i.test(sql) ? [{ c: columns.length }] : columns, []];
        }
        const statement = translateMySqlSql(sql, this.schema);
        const prepared = this.db.prepare(statement);
        const values = params.map(value => value === undefined ? null : value);
        if (prepared.columns().length) return [prepared.all(...values), []];
        const result = prepared.run(...values);
        return [{ affectedRows: Number(result.changes), insertId: Number(result.lastInsertRowid) }, []];
    }

    async end() { this.db.close(); }
}
