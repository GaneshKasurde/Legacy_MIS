import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const exportDir = path.resolve(cloudflareDir, process.env.TALLY_MIGRATION_DIR || '.migration');
const chunksDir = path.join(exportDir, 'data');
const progressPath = path.join(exportDir, 'import-progress.json');
const wranglerPath = path.join(cloudflareDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const databaseName = process.env.TALLY_D1_DATABASE || 'tally-database';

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

function parseJsonOutput(stdout) {
  const first = stdout.indexOf('{');
  const last = stdout.lastIndexOf('}');
  if (first < 0 || last < first) return null;
  try { return JSON.parse(stdout.slice(first, last + 1)); } catch { return null; }
}

function findValue(object, key) {
  if (!object || typeof object !== 'object') return undefined;
  if (Object.hasOwn(object, key)) return object[key];
  for (const value of Object.values(object)) {
    const found = findValue(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function main() {
  if (!fs.existsSync(wranglerPath)) throw new Error('Cloudflare tooling is not installed.');
  const manifestPath = path.join(exportDir, 'manifest.json');
  const schemaPath = path.join(exportDir, 'schema.sql');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(schemaPath)) throw new Error('Aiven export files are missing.');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const hadProgress = fs.existsSync(progressPath);
  const progress = hadProgress ? JSON.parse(fs.readFileSync(progressPath, 'utf8')) : { schemaApplied: false, completed: [] };
  if (!Array.isArray(progress.completed)) progress.completed = [];

  const identity = await runWrangler(['whoami']);
  if (identity.code !== 0) throw new Error('Cloudflare authentication is not ready. Run npm run login --prefix cloudflare first.');

  const dataParts = [];
  for (const table of manifest.tables) {
    for (let part = 1; part <= table.dataParts; part++) {
      const fileName = `${table.physicalName}.${String(part).padStart(3, '0')}.sql`;
      const filePath = path.join(chunksDir, fileName);
      if (!fs.existsSync(filePath)) throw new Error(`Export chunk is missing: ${fileName}`);
      dataParts.push({ fileName, filePath });
    }
  }

  if (!hadProgress) {
    const emptyCheck = await runWrangler([
      'd1', 'execute', databaseName, '--remote', '--json',
      '--command', "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
    ]);
    if (emptyCheck.code !== 0) throw new Error('Could not check the target D1 database.');
    const result = parseJsonOutput(emptyCheck.stdout);
    const tableCount = Number(findValue(result, 'n'));
    if (!Number.isFinite(tableCount)) throw new Error('D1 did not return a usable empty-database check.');
    if (tableCount !== 0) throw new Error('The target D1 database already contains tables; refusing to overwrite it.');
    fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), 'utf8');
  }

  if (!progress.schemaApplied) {
    console.log('Applying the converted table schema to the empty D1 database...');
    // Save resume state first. Schema creation is IF NOT EXISTS so a retry is safe.
    fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), 'utf8');
    const result = await runWrangler(['d1', 'execute', databaseName, '--remote', '--yes', '--file', schemaPath]);
    if (result.code !== 0) throw new Error('D1 schema import failed. Inspect the Wrangler error, then retry; schema creation uses IF NOT EXISTS.');
    progress.schemaApplied = true;
    fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), 'utf8');
  }

  for (const { fileName, filePath } of dataParts) {
    if (progress.completed.includes(fileName)) continue;
    console.log(`Importing ${fileName}`);
    const result = await runWrangler(['d1', 'execute', databaseName, '--remote', '--yes', '--file', filePath]);
    if (result.code !== 0) throw new Error(`D1 import stopped at ${fileName}; completed chunks are recorded so the import can resume. ${(result.stderr || result.stdout).trim().slice(-700)}`);
    progress.completed.push(fileName);
    fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), 'utf8');
  }

  progress.finishedAt = new Date().toISOString();
  fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), 'utf8');
  console.log(`D1 import finished: ${manifest.tables.length} tables and ${manifest.tables.reduce((sum, table) => sum + table.rows, 0)} source rows.`);
}

main().catch((error) => {
  console.error(`D1 import stopped: ${error?.message || 'unknown error'}`);
  process.exitCode = 1;
});
