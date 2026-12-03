const IDENT = '(?:`([^`]+)`|"([^"]+)"|([A-Za-z_][A-Za-z0-9_$]*))';

function cleanSchema(schema) {
  const value = String(schema || 'default').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 48);
  return value || 'default';
}

function physicalTable(schema, table) {
  const name = String(table || '').replace(/^[`"[]|[`"\]]$/g, '');
  const tenant = cleanSchema(schema);
  return name.toLowerCase().startsWith(`${tenant}__`) ? name : `${tenant}__${name}`;
}

function maskLiterals(sql) {
  const literals = [];
  const masked = sql.replace(/'(?:''|\\.|[^'])*'|--[^\r\n]*|\/\*[\s\S]*?\*\//g, (literal) => {
    const marker = `__D1_LITERAL_${literals.length}__`;
    literals.push(literal);
    return marker;
  });
  return { masked, literals };
}

function restoreLiterals(sql, literals) {
  return sql.replace(/__D1_LITERAL_(\d+)__/g, (_, index) => literals[Number(index)] || '');
}

function prefixTableReferences(sql, schema) {
  const { masked, literals } = maskLiterals(sql);
  const commonTables = new Set();
  for (const match of masked.matchAll(/(?:\bWITH|,)\s+([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/gi)) {
    commonTables.add(match[1].toLowerCase());
  }
  const pattern = new RegExp(`\\b(FROM|JOIN|INTO|TABLE|REFERENCES|VIEW)\\s+(?:(IF\\s+(?:NOT\\s+)?EXISTS)\\s+)?(${IDENT})(?:\\s*\\.\\s*(${IDENT}))?`, 'gi');
  const prefixed = masked.replace(pattern, (full, keyword, modifier, first, firstDouble, firstPlain, second, secondDouble, secondPlain) => {
    const firstName = first || firstDouble || firstPlain;
    const secondName = second || secondDouble || secondPlain;
    const tableName = secondName || firstName;
    if (!tableName || tableName.toLowerCase() === 'sqlite_master' || commonTables.has(tableName.toLowerCase())) return full;
    return `${keyword} ${modifier ? `${modifier} ` : ''}\"${physicalTable(schema, tableName).replace(/\"/g, '\"\"')}\"`;
  });

  // UPDATE is table context only when followed by SET (not the UPSERT clause).
  const withUpdate = prefixed.replace(new RegExp(`\\bUPDATE\\s+(${IDENT})\\s+SET\\b`, 'gi'), (_full, token, quoted, doubleQuoted, plain) => {
    const tableName = token || quoted || doubleQuoted || plain;
    return `UPDATE \"${physicalTable(schema, tableName).replace(/\"/g, '\"\"')}\" SET`;
  });
  return restoreLiterals(withUpdate, literals);
}

function replaceDateFormat(sql) {
  return sql.replace(/DATE_FORMAT\s*\(\s*([^,()]+?)\s*,\s*'([^']+)'\s*\)/gi, (_full, expression, format) => {
    if (format === '%b') {
      const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const arms = months.map((month, i) => `WHEN '${String(i + 1).padStart(2, '0')}' THEN '${month}'`).join(' ');
      return `(CASE strftime('%m', ${expression.trim()}) ${arms} ELSE '' END)`;
    }
    const sqliteFormat = format
      .replace(/%i/g, '%M')
      .replace(/%s/g, '%S')
      .replace(/%h/gi, '%I')
      .replace(/%r/g, '%H:%M:%S')
      .replace(/%T/g, '%H:%M:%S');
    return `strftime('${sqliteFormat}', ${expression.trim()})`;
  });
}

function convertDdl(sql) {
  let out = sql;
  out = out.replace(/\bCREATE\s+OR\s+REPLACE\s+VIEW\b/gi, 'CREATE VIEW IF NOT EXISTS');
  out = out.replace(/\bAUTO_INCREMENT\s*=\s*\d+/gi, '');
  out = out.replace(/(^|\n)(\s*(?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)(?:TINYINT|SMALLINT|MEDIUMINT|BIGINT|INT|INTEGER)(?:\s*\(\s*\d+\s*\))?(?:\s+UNSIGNED)?\s+NOT\s+NULL\s+AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, '$1$2INTEGER PRIMARY KEY AUTOINCREMENT');
  out = out.replace(/(^|\n)(\s*(?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)(?:TINYINT|SMALLINT|MEDIUMINT|BIGINT|INT|INTEGER)(?:\s*\(\s*\d+\s*\))?(?:\s+UNSIGNED)?\s+NOT\s+NULL\s+AUTO_INCREMENT\b/gi, '$1$2INTEGER');
  // MySQL permits prefix indexes such as column_name(191); SQLite indexes the full column.
  out = out.replace(/((?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))\s*\(\s*\d+\s*\)/g, '$1');
  out = out.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\s+INT(?:EGER)?\s+AUTO_INCREMENT\s+PRIMARY\s+KEY\b/gi, '$1 INTEGER PRIMARY KEY AUTOINCREMENT');
  out = out.replace(/\bUNIQUE\s+(?:KEY|INDEX)\s+[`"A-Za-z0-9_]+\s*\(([^)]*)\)/gi, (_m, cols) => `UNIQUE (${cols.replace(/((?:`[^`]+`|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*))\s*\(\s*\d+\s*\)/g, '$1')})`);
  out = out.replace(/,\s*(?:KEY|INDEX)\s+[`"A-Za-z0-9_]+\s*\([^)]*\)/gi, '');
  out = out.replace(/\b(?:KEY|INDEX)\s+[`"A-Za-z0-9_]+\s*\([^)]*\)\s*,?/gi, '');
  out = out.replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\s*\(\s*\d+\s*\))?/gi, '');
  out = out.replace(/\bCURRENT_TIMESTAMP\s*\(\s*\d+\s*\)/gi, 'CURRENT_TIMESTAMP');
  out = out.replace(/\b(?:N?VAR)?CHAR\s*\(\s*\d+\s*\)/gi, 'TEXT');
  out = out.replace(/\b(?:TINY|SMALL|MEDIUM|BIG)?INT(?:EGER)?\s*\(\s*\d+\s*\)/gi, 'INTEGER');
  out = out.replace(/\b(?:TINYINT|SMALLINT|MEDIUMINT|BIGINT|INT|INTEGER)\b/gi, 'INTEGER');
  out = out.replace(/\bDECIMAL\s*\(\s*\d+\s*,\s*\d+\s*\)/gi, 'NUMERIC');
  out = out.replace(/\b(?:DOUBLE(?:\s+PRECISION)?|FLOAT|REAL)\b/gi, 'REAL');
  out = out.replace(/\b(?:LONGTEXT|MEDIUMTEXT|TINYTEXT|TEXT|JSON)\b/gi, 'TEXT');
  out = out.replace(/\bUNSIGNED\b/gi, '');
  out = out.replace(/\s+ENGINE\s*=\s*[A-Za-z0-9_]+/gi, '');
  out = out.replace(/\s+COLLATE\s*=\s*[A-Za-z0-9_]+/gi, '');
  out = out.replace(/\s+CHARACTER\s+SET\s+[A-Za-z0-9_]+/gi, '');
  out = out.replace(/\s+DEFAULT\s+CHARSET\s*=\s*[A-Za-z0-9_]+/gi, '');
  return out;
}

function literalValue(sql, field) {
  const match = sql.match(new RegExp(`\\b${field}\\s*=\\s*'((?:''|[^'])*)'`, 'i'));
  return match ? match[1].replace(/''/g, "'") : '';
}

export function translateMySqlSql(sql, schema) {
  let statement = convertDdl(String(sql || '').trim());
  statement = statement.replace(/\bTRUNCATE\s+TABLE\s+/gi, 'DELETE FROM ');
  statement = replaceDateFormat(statement);
  statement = statement.replace(/\bDATEDIFF\s*\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)/gi,
    (_m, left, right) => `CAST(julianday(date(${left.trim()})) - julianday(date(${right.trim()})) AS INTEGER)`);
  statement = statement.replace(/\bDATE_ADD\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+(\?|\d+)\s+(SECOND|MINUTE|HOUR|DAY|MONTH|YEAR)\s*\)/gi,
    (_m, expression, amount, unit) => amount === '?' ? `datetime(${expression.trim()}, '+' || ? || ' ${unit.toLowerCase()}')` : `datetime(${expression.trim()}, '+${amount} ${unit.toLowerCase()}')`);
  statement = statement.replace(/\bDATE_SUB\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+(\?|\d+)\s+(SECOND|MINUTE|HOUR|DAY|MONTH|YEAR)\s*\)/gi,
    (_m, expression, amount, unit) => amount === '?' ? `datetime(${expression.trim()}, '-' || ? || ' ${unit.toLowerCase()}')` : `datetime(${expression.trim()}, '-${amount} ${unit.toLowerCase()}')`);
  statement = statement.replace(/\bNOW\s*\(\s*\)/gi, 'CURRENT_TIMESTAMP');
  statement = statement.replace(/\bCURDATE\s*\(\s*\)/gi, "date('now')");
  statement = statement.replace(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/gi, 'ON CONFLICT DO UPDATE SET');
  statement = statement.replace(/\bVALUES\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/gi, 'excluded.$1');
  statement = statement.replace(/GROUP_CONCAT\s*\(\s*DISTINCT\s+([A-Za-z0-9_.]+)\s+SEPARATOR\s+'([^']*)'\s*\)/gi,
    (_m, expression, separator) => `REPLACE(GROUP_CONCAT(DISTINCT ${expression}), ',', '${separator.replace(/'/g, "''")}')`);
  return prefixTableReferences(statement, schema);
}

export async function executeD1Query(request, env) {
  const expectedToken = env.D1_BRIDGE_TOKEN;
  const receivedToken = request.headers.get('authorization') || '';
  if (!expectedToken || receivedToken !== `Bearer ${expectedToken}`) {
    return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
  }
  if (!env.TALLY_DB) return Response.json({ ok: false, error: 'D1 binding is unavailable' }, { status: 503 });

  try {
    const body = await request.json();
    const sql = String(body.sql || '').trim();
    const schema = cleanSchema(body.schema);
    if (!sql || sql.length > 200000) return Response.json({ ok: false, error: 'Invalid SQL request' }, { status: 400 });

    if (/^CREATE\s+DATABASE\b/i.test(sql)) {
      return Response.json({ ok: true, kind: 'result', meta: { changes: 0, last_row_id: 0 } });
    }

    const infoTable = /information_schema\.TABLES/i.test(sql);
    if (infoTable) {
      const tableName = literalValue(sql, 'TABLE_NAME');
      if (!tableName) {
        const prefix = `${schema}__`;
        const result = await env.TALLY_DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND lower(name) LIKE ? ORDER BY name")
          .bind(`${prefix}%`).all();
        const rows = (result.results || []).map(({ name }) => ({ TABLE_NAME: name.slice(prefix.length) }));
        return Response.json({ ok: true, kind: 'rows', rows });
      }
      const suffix = `__${tableName.toLowerCase()}`;
      const result = await env.TALLY_DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND lower(name) LIKE ? ORDER BY name")
        .bind(`%${suffix}`).all();
      const rows = (result.results || []).map(({ name }) => ({ s: name.slice(0, -suffix.length) }));
      return Response.json({ ok: true, kind: 'rows', rows });
    }

    const infoColumns = /information_schema\.COLUMNS/i.test(sql);
    if (infoColumns) {
      const tableName = literalValue(sql, 'TABLE_NAME');
      const columnName = literalValue(sql, 'COLUMN_NAME');
      if (!tableName || !columnName) return Response.json({ ok: true, kind: 'rows', rows: [] });
      const result = await env.TALLY_DB.prepare('SELECT name AS COLUMN_NAME FROM pragma_table_info(?) WHERE name = ?')
        .bind(physicalTable(schema, tableName), columnName).all();
      const rows = result.results || [];
      if (/SELECT\s+COUNT\s*\(/i.test(sql)) return Response.json({ ok: true, kind: 'rows', rows: [{ c: rows.length }] });
      return Response.json({ ok: true, kind: 'rows', rows });
    }

    const showTables = sql.match(/^SHOW\s+TABLES\s+LIKE\s+'((?:''|[^'])*)'\s*;?$/i);
    if (showTables) {
      const table = physicalTable(schema, showTables[1].replace(/''/g, "'"));
      const result = await env.TALLY_DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
        .bind(table).all();
      const rows = (result.results || []).map(({ name }) => ({ table: name }));
      return Response.json({ ok: true, kind: 'rows', rows });
    }

    const statement = translateMySqlSql(sql, schema);

    const params = Array.isArray(body.params) ? body.params.map((value) => {
      if (value && value.__d1Type === 'blob') {
        const bytes = Uint8Array.from(atob(value.value), char => char.charCodeAt(0));
        return bytes;
      }
      if (value && value.__d1Type === 'bigint') return Number(value.value);
      return value;
    }) : [];
    const prepared = env.TALLY_DB.prepare(statement);
    const result = params.length ? await prepared.bind(...params).all() : await prepared.all();
    const rows = (result.results || []).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => {
      if (value instanceof ArrayBuffer) return [key, { __d1Type: 'blob', value: btoa(String.fromCharCode(...new Uint8Array(value))) }];
      if (value instanceof Uint8Array) return [key, { __d1Type: 'blob', value: btoa(String.fromCharCode(...value)) }];
      return [key, value];
    })));
    const kind = /^\s*(?:SELECT|WITH|PRAGMA|EXPLAIN)/i.test(statement) ? 'rows' : 'result';
    return Response.json({ ok: true, kind, rows, meta: result.meta || { changes: 0, last_row_id: 0 } });
  } catch (error) {
    return Response.json({ ok: false, error: String(error?.message || 'D1 query failed').slice(0, 1000) }, { status: 400 });
  }
}
