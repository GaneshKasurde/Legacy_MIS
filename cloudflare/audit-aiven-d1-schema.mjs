import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { translateMySqlSql } from './d1-compat.mjs';

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(fs.readFileSync(path.join(projectDir, 'config.json'), 'utf8'));
const database = config.database || {};
const ca = fs.readFileSync(path.join(projectDir, 'aiven-ca.pem'), 'utf8');
const connection = await mysql.createConnection({
  host: database.server,
  port: Number(database.port),
  user: database.username,
  password: database.password,
  database: database.schema,
  ssl: { ca, rejectUnauthorized: true },
  connectTimeout: 15000,
});
const sqlite = new DatabaseSync(':memory:');

try {
  const [tables] = await connection.query(
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME",
  );
  const unsupported = [
    ['AUTO_INCREMENT', /\bAUTO_INCREMENT\b/i],
    ['ENGINE option', /\bENGINE\s*=/i],
    ['COLLATE option', /\bCOLLATE\s*=/i],
    ['MySQL KEY constraint', /^\s*(?:UNIQUE\s+)?KEY\s+/im],
    ['VARCHAR type', /\bVARCHAR\s*\(/i],
    ['timestamp precision', /\bCURRENT_TIMESTAMP\s*\(/i],
    ['DATE_ADD/SUB', /\bDATE_(?:ADD|SUB)\s*\(/i],
  ];
  const issues = [];
  for (const { TABLE_NAME: tableName } of tables) {
    const [rows] = await connection.query(mysql.format('SHOW CREATE TABLE ??', [tableName]));
    const translated = translateMySqlSql(rows[0]['Create Table'], database.schema);
    const leftovers = unsupported.filter(([, expression]) => expression.test(translated)).map(([name]) => name);
    const prefix = `${String(database.schema).toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 48)}__`;
    if (!translated.includes(`"${prefix}${tableName}"`)) leftovers.push('tenant table name not prefixed');
    try { sqlite.exec(translated); } catch (error) { leftovers.push(`SQLite DDL: ${String(error.message).slice(0, 160)}`); }
    if (leftovers.length) issues.push({ table: tableName, leftovers, lines: translated.split(/\r?\n/).filter((line) => /AUTO_INCREMENT/i.test(line)).slice(0, 2) });
  }
  console.log(JSON.stringify({ tables: tables.length, schemaTranslationIssues: issues }));
} finally {
  sqlite.close();
  await connection.end();
}
