import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const exportDir = path.resolve(cloudflareDir, process.env.TALLY_MIGRATION_DIR || '.migration');
const wranglerPath = path.join(cloudflareDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const databaseName = process.env.TALLY_D1_DATABASE || 'tally-database';

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function runWrangler(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wranglerPath, ...args, '--config', 'wrangler.jsonc'], {
      cwd: cloudflareDir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function readJsonOutput(stdout) {
  const first = stdout.indexOf('[');
  const last = stdout.lastIndexOf(']');
  if (first < 0 || last < first) return null;
  try { return JSON.parse(stdout.slice(first, last + 1)); } catch { return null; }
}

async function main() {
  const manifestPath = path.join(exportDir, 'manifest.json');
  if (!fs.existsSync(wranglerPath) || !fs.existsSync(manifestPath)) {
    throw new Error('Wrangler or the local migration manifest is missing.');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const countQuery = `SELECT ${manifest.tables.map((table) =>
    `(SELECT COUNT(*) FROM ${quoteIdentifier(table.physicalName)}) AS ${quoteIdentifier(table.name)}`,
  ).join(', ')}`;
  const result = await runWrangler([
    'd1', 'execute', databaseName, '--remote', '--json', '--command', countQuery,
  ]);
  if (result.code !== 0) throw new Error(`Could not read D1 table counts (Wrangler exit ${result.code}). ${(result.stderr || result.stdout).trim().slice(-1200)}`);
  const parsed = readJsonOutput(result.stdout);
  const row = parsed?.find((entry) => Array.isArray(entry?.results))?.results?.[0];
  if (!row || Object.keys(row).length !== manifest.tables.length) throw new Error('D1 did not return a complete table-count report.');

  const actual = new Map(Object.entries(row).map(([name, count]) => [name, Number(count)]));
  const mismatches = manifest.tables.filter((table) => actual.get(table.name) !== Number(table.rows));
  if (mismatches.length) {
    for (const table of mismatches) {
      console.error(`${table.name}: source ${table.rows}, D1 ${actual.get(table.name) ?? 'missing'}`);
    }
    throw new Error(`${mismatches.length} table row counts differ.`);
  }
  const totalRows = manifest.tables.reduce((sum, table) => sum + Number(table.rows), 0);
  fs.writeFileSync(path.join(exportDir, 'd1-verified.json'), JSON.stringify({
    databaseName,
    totalRows,
    tableCount: manifest.tables.length,
    verifiedAt: new Date().toISOString(),
  }, null, 2), 'utf8');
  console.log(`D1 verification passed: ${manifest.tables.length} tables and ${totalRows} rows match the Aiven export manifest.`);
}

main().catch((error) => {
  console.error(`D1 verification failed: ${error?.message || 'unknown error'}`);
  process.exitCode = 1;
});
