import { executeD1Query } from '../cloudflare/d1-compat.mjs';

function encodeValue(value) {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return { __d1Type: 'blob', value: Buffer.from(value).toString('base64') };
    }
    if (typeof value === 'bigint') return { __d1Type: 'bigint', value: value.toString() };
    if (value instanceof Date) return value.toISOString();
    return value === undefined ? null : value;
}

function sqlLiteral(value) {
    if (value == null) return 'NULL';
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'number' || typeof value === 'bigint') {
        if (!Number.isFinite(Number(value))) throw new Error('Invalid SQL number');
        return String(value);
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
    const text = value instanceof Date ? value.toISOString() : String(value);
    return `'${text.replace(/'/g, "''")}'`;
}

function inlineBoundParameters(sql, params) {
    let index = 0;
    let quote = '';
    let output = '';
    for (let i = 0; i < sql.length; i++) {
        const char = sql[i];
        if (quote) {
            output += char;
            if (char === quote) {
                if (sql[i + 1] === quote) output += sql[++i];
                else quote = '';
            }
        } else if (char === "'" || char === '"' || char === '`') {
            quote = char;
            output += char;
        } else if (char === '?') {
            if (index >= params.length) throw new Error('SQL parameter count mismatch');
            output += sqlLiteral(params[index++]);
        } else output += char;
    }
    if (index !== params.length) throw new Error('SQL parameter count mismatch');
    return output;
}

export class D1DirectPool {
    constructor(options = {}) {
        this.schema = String(options.schema || process.env.DB_SCHEMA || '').trim();
    }

    async query(sql, params = []) {
        const database = globalThis.__TALLY_WORKER_ENV?.TALLY_DB;
        if (!database) throw new Error('Cloudflare D1 binding is unavailable');
        const values = Array.isArray(params) ? params : [];
        const statement = values.length > 90 ? inlineBoundParameters(String(sql), values) : String(sql);
        const request = new Request('https://internal.invalid/d1', {
            method: 'POST',
            headers: { authorization: 'Bearer in-process', 'content-type': 'application/json' },
            body: JSON.stringify({
                sql: statement,
                params: values.length > 90 ? [] : values.map(encodeValue),
                schema: this.schema,
            }),
        });
        const response = await executeD1Query(request, { TALLY_DB: database, D1_BRIDGE_TOKEN: 'in-process' });
        const result = await response.json();
        if (!response.ok || result.ok !== true) throw new Error(result.error || 'D1 query failed');
        if (result.kind === 'rows') return [result.rows || [], []];
        return [{
            affectedRows: Number(result.meta?.changes || 0),
            insertId: Number(result.meta?.last_row_id || 0),
            warningStatus: 0,
        }, []];
    }

    async end() {}
}
