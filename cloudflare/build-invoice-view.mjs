import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { translateMySqlSql } from './d1-compat.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = fs.readFileSync(path.join(projectRoot, 'server', 'index.mjs'), 'utf8');
const match = serverSource.match(/const VIEW_SQL = `([\s\S]*?)`;/);
if (!match) throw new Error('Invoice view definition was not found');

const outputPath = path.join(projectRoot, 'cloudflare', '.migration', 'invoice-view.sql');
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
const sql = translateMySqlSql(match[1], 'legacy_automotive');
fs.writeFileSync(outputPath, `${sql};\n`, 'utf8');
console.log('Prepared D1 invoice view SQL.');
