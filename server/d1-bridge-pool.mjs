function encodeValue(value) {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        return { __d1Type: 'blob', value: Buffer.from(value).toString('base64') };
    }
    if (typeof value === 'bigint') return { __d1Type: 'bigint', value: value.toString() };
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(encodeValue);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeValue(item)]));
    }
    return value === undefined ? null : value;
}

function decodeValue(value) {
    if (value && value.__d1Type === 'blob') return Buffer.from(value.value, 'base64');
    if (value && value.__d1Type === 'bigint') return value.value;
    if (Array.isArray(value)) return value.map(decodeValue);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeValue(item)]));
    }
    return value;
}

export class D1BridgePool {
    constructor(options = {}) {
        this.schema = String(options.schema || process.env.DB_SCHEMA || '').trim();
    }

    async query(sql, params = []) {
        const endpoint = process.env.D1_PROXY_URL;
        const token = process.env.D1_BRIDGE_TOKEN;
        if (!endpoint || !token) throw new Error('D1 bridge is not configured');

        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
                sql: String(sql),
                params: encodeValue(Array.isArray(params) ? params : []),
                schema: this.schema,
            }),
            signal: AbortSignal.timeout(120000),
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.ok !== true) {
            throw new Error(result.error || `D1 bridge returned HTTP ${response.status}`);
        }

        if (result.kind === 'rows') return [decodeValue(result.rows || []), []];
        return [{
            affectedRows: Number(result.meta?.changes || 0),
            insertId: Number(result.meta?.last_row_id || 0),
            warningStatus: 0,
        }, []];
    }

    async end() {}
}
