import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { fileURLToPath } from 'node:url';
import { translateMySqlSql } from './d1-compat.mjs';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(cloudflareDir, '..');
const outputDir = path.resolve(cloudflareDir, process.env.TALLY_MIGRATION_DIR || '.migration');
const configPath = path.join(projectDir, 'config.json');
const caPath = path.join(projectDir, 'aiven-ca.pem');
const maxChunkBytes = 384 * 1024;

function sqlIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function sqlValue(value) {
  if (value === null || value === undefined) return 'NULL';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  if (value instanceof Date) value = value.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') value = JSON.stringify(value);
  const text = String(value);
  if (text.includes('\0')) return `CAST(X'${Buffer.from(text, 'utf8').toString('hex')}' AS TEXT)`;
  return `'${text.replace(/'/g, "''")}'`;
}

function writeChunk(chunksDir, tableFile, part, sql) {
  const suffix = String(part).padStart(3, '0');
  fs.writeFileSync(path.join(chunksDir, `${tableFile}.${suffix}.sql`), sql, 'utf8');
}

function dependencyOrder(tableNames, foreignKeys) {
  const known = new Set(tableNames);
  const parents = new Map(tableNames.map((name) => [name, new Set()]));
  for (const edge of foreignKeys) {
    if (known.has(edge.TABLE_NAME) && known.has(edge.REFERENCED_TABLE_NAME)) {
      parents.get(edge.TABLE_NAME).add(edge.REFERENCED_TABLE_NAME);
    }
  }
  const visited = new Set();
  const active = new Set();
  const output = [];
  const visit = (table) => {
    if (visited.has(table)) return;
    if (active.has(table)) throw new Error('Aiven tables contain a foreign-key cycle; export stopped before writing a partial migration.');
    active.add(table);
    for (const parent of parents.get(table) || []) visit(parent);
    active.delete(table);
    visited.add(table);
    output.push(table);
  };
  for (const table of tableNames) visit(table);
  return output;
}

async function main() {
  if (!fs.existsSync(configPath)) throw new Error('Local config.json is missing.');
  if (!fs.existsSync(caPath)) throw new Error('Aiven CA certificate is missing at the project root.');
  if (fs.existsSync(outputDir)) throw new Error('cloudflare/.migration already exists; move or archive it before exporting again.');

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const db = config.database || {};
  for (const key of ['server', 'port', 'schema', 'username', 'password']) {
    if (db[key] == null || String(db[key]).trim() === '') throw new Error(`Local database configuration is missing ${key}.`);
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const chunksDir = path.join(outputDir, 'data');
  fs.mkdirSync(chunksDir);
  const connection = await mysql.createConnection({
    host: db.server,
    port: Number(db.port),
    user: db.username,
    password: db.password,
    database: db.schema,
    ssl: { ca: fs.readFileSync(caPath, 'utf8'), rejectUnauthorized: true },
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: 15000,
  });

  try {
    await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
    const [tableRows] = await connection.query(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
    );
    const [foreignKeys] = await connection.query(
      'SELECT TABLE_NAME, REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL',
    );
    const orderedTables = dependencyOrder(tableRows.map((row) => row.TABLE_NAME), foreignKeys);
    const schemaStatements = [];
    const manifest = { sourceSchema: String(db.schema), tables: [], exportedAt: new Date().toISOString() };
    let totalBytes = 0;

    for (const tableName of orderedTables) {
      const [createRows] = await connection.query(mysql.format('SHOW CREATE TABLE ??', [tableName]));
      const createSql = createRows[0]?.['Create Table'];
      if (!createSql) throw new Error(`Could not read DDL for table ${tableName}.`);
      let translated = translateMySqlSql(createSql, db.schema);
      translated = translated.replace(/^\s*CREATE\s+TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS ');
      schemaStatements.push(translated.replace(/;?\s*$/, ';'));

      const physicalName = `${String(db.schema).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 48)}__${tableName}`;
      const [indexRows] = await connection.query(
        'SELECT INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND NON_UNIQUE = 1 ORDER BY INDEX_NAME, SEQ_IN_INDEX',
        [tableName],
      );
      const indexes = new Map();
      for (const row of indexRows) {
        if (!row.COLUMN_NAME) continue;
        if (!indexes.has(row.INDEX_NAME)) indexes.set(row.INDEX_NAME, []);
        indexes.get(row.INDEX_NAME).push(row.COLUMN_NAME);
      }
      for (const [indexName, columns] of indexes) {
        const indexKey = `${physicalName}__${indexName}`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 180);
        schemaStatements.push(`CREATE INDEX IF NOT EXISTS ${sqlIdentifier(indexKey)} ON ${sqlIdentifier(physicalName)} (${columns.map(sqlIdentifier).join(', ')});`);
      }

      const [rows] = await connection.query(mysql.format('SELECT * FROM ??', [tableName]));
      const columnNames = rows.length ? Object.keys(rows[0]) : (await connection.query(
        'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
        [tableName],
      ))[0].map((column) => column.COLUMN_NAME);
      const columnsSql = columnNames.map(sqlIdentifier).join(', ');
      let part = 1;
      let statements = '';
      let chunkBytes = 0;
      for (const row of rows) {
        const values = columnNames.map((column) => sqlValue(row[column])).join(', ');
        const insert = `INSERT OR REPLACE INTO ${sqlIdentifier(physicalName)} (${columnsSql}) VALUES (${values});\n`;
        const bytes = Buffer.byteLength(insert, 'utf8');
        if (chunkBytes && chunkBytes + bytes > maxChunkBytes) {
          writeChunk(chunksDir, physicalName, part++, statements);
          totalBytes += chunkBytes;
          statements = '';
          chunkBytes = 0;
        }
        statements += insert;
        chunkBytes += bytes;
      }
      if (statements) {
        writeChunk(chunksDir, physicalName, part, statements);
        totalBytes += chunkBytes;
      }
      manifest.tables.push({ name: tableName, physicalName, rows: rows.length, dataParts: rows.length ? part : 0 });
      console.log(`Prepared ${tableName}: ${rows.length} rows`);
    }

    fs.writeFileSync(path.join(outputDir, 'schema.sql'), `${schemaStatements.join('\n\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await connection.commit();
    console.log(`Export complete: ${manifest.tables.length} tables, ${manifest.tables.reduce((sum, table) => sum + table.rows, 0)} rows, ${totalBytes} SQL data bytes.`);
    console.log('Export files are under cloudflare/.migration and must not be committed.');
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(`Aiven export stopped: ${error?.message || 'unknown error'}`);
  process.exitCode = 1;
});
