import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const exportDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.TALLY_MIGRATION_DIR || '.migration');
const manifest = JSON.parse(fs.readFileSync(path.join(exportDir, 'manifest.json'), 'utf8'));
const db = new DatabaseSync(':memory:');
try {
  db.exec(fs.readFileSync(path.join(exportDir, 'schema.sql'), 'utf8'));
  for (const table of manifest.tables) {
    for (let part = 1; part <= table.dataParts; part++) {
      const file = path.join(exportDir, 'data', `${table.physicalName}.${String(part).padStart(3, '0')}.sql`);
      db.exec(fs.readFileSync(file, 'utf8'));
    }
    const actual = db.prepare(`SELECT COUNT(*) AS n FROM "${table.physicalName.replaceAll('"', '""')}"`).get().n;
    if (actual !== table.rows) throw new Error(`${table.name}: expected ${table.rows} rows, found ${actual}`);
  }
  console.log(`Validated ${manifest.tables.length} tables and ${manifest.tables.reduce((sum, table) => sum + table.rows, 0)} rows in local SQLite.`);
} finally {
  db.close();
}
