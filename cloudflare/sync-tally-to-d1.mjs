import fs from 'node:fs';
import { plStockStatements, plFinancialStatements } from './pl-stock-publish.mjs';
import { assertCompanySnapshot, companyWorkspace } from '../server/company-workspace.mjs';
import { COMPANY_SCHEMA, companyNameKey } from './company-identity.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const cloudflareDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(cloudflareDir, '..');
const exportDir = path.resolve(cloudflareDir, process.env.TALLY_MIGRATION_DIR || '.migration/refresh-20261030-final');
const stateDir = path.resolve(cloudflareDir, process.env.TALLY_SYNC_STATE_DIR || process.env.TALLY_MIGRATION_DIR || '.migration/refresh-20261030-final');
const databaseName = process.env.TALLY_D1_DATABASE || 'tally-database-refresh-20261030';
const wranglerConfig = process.env.TALLY_WRANGLER_CONFIG || 'wrangler.jsonc';
const statePath = path.join(stateDir, 'tally-sync-state.sqlite');
const csvDir = process.env.TALLY_SOURCE_JSON_DIR
  ? path.resolve(projectDir, process.env.TALLY_SOURCE_JSON_DIR)
  : path.join(projectDir, 'csv');
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const watch = args.has('--watch');
const useExistingExport = args.has('--use-existing-export');
const bootstrapNewDb = args.has('--bootstrap-new-db');
// Legacy mode trims only later data. The strict replacement mode is used by the
// local-first Publish button: its reviewed local SQLite snapshot becomes the
// complete source of truth for cloud reporting.
const matchApprovedSnapshot = args.has('--match-approved-snapshot');
const replaceApprovedSnapshot = args.has('--replace-approved-snapshot');
const registeredWorkspace = bootstrapNewDb && databaseName !== 'legacy-automotive-access-v2'
  ? companyWorkspace(projectDir, databaseName.replace(/^peepal360-/, '')) : null;
if (registeredWorkspace && (databaseName !== registeredWorkspace.plan.database || wranglerConfig !== registeredWorkspace.wranglerPath ||
    stateDir !== path.join(registeredWorkspace.directory, 'publish-state') || !useExistingExport || !replaceApprovedSnapshot || watch)) {
  throw new Error('Publish a reviewed snapshot from the registered company workspace.');
}
const schema = fs.readFileSync(registeredWorkspace ? path.join(projectDir, 'server', 'local-schema.sql') : path.join(exportDir, 'schema.sql'), 'utf8');
function registeredManifest() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schema);
    const prefix = `${COMPANY_SCHEMA}__`;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .filter(row => row.name.startsWith(prefix))
      .map(row => ({name:row.name.slice(prefix.length),physicalName:row.name}));
    return {sourceSchema:COMPANY_SCHEMA,tables};
  } finally { db.close(); }
}
const manifest = registeredWorkspace ? registeredManifest() : JSON.parse(fs.readFileSync(path.join(exportDir, 'manifest.json'), 'utf8'));
const tallyTables = manifest.tables.filter((table) => /^(mst_|trn_)/.test(table.name));
// Operational uploads are not part of a Tally scan, but the hosted reporting
// screens depend on them. Keep them in the same approved snapshot boundary.
const reportingTableNames = ['uploaded_bookings', 'workshop_data', 'workshop_stock', 'workshop_commission_income'];
const reportingTables = reportingTableNames.map((name) => ({ name, physicalName: `${manifest.sourceSchema}__${name}` }));

function ident(value) { return `"${String(value).replaceAll('"', '""')}"`; }
function literal(value) {
  if (value == null) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  return `'${String(value).replaceAll("'", "''")}'`;
}
function normalized(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT00:00:00(?:\.000)?Z$/.test(value)) return value.slice(0, 10);
  return value;
}
function comparable(row, columns) {
  return JSON.stringify(columns.map((column) => {
    const value = normalized(row[column]);
    if (column === 'currency' && value === '?') return '₹';
    if (value != null && typeof value === 'string' && typeof row[column] === 'number') return Number(value);
    return value;
  }));
}
function insertSql(table, row, columns) {
  return `INSERT OR REPLACE INTO ${ident(table)} (${columns.map(ident).join(',')}) VALUES (${columns.map((column) => literal(normalized(row[column]))).join(',')});`;
}
function run(command, commandArgs, cwd = projectDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let stdout = '';
    child.stdout.on('data', (chunk) => { const text = chunk.toString(); stdout += text; output += text; });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output, stdout }));
  });
}
function isRetriableCloudflareFailure(output) {
  return /\bfetch failed\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network(?:\s+error|\s+request)?|unable to connect/i.test(output || '');
}
function indiaToday() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
async function exportTally() {
  const config = JSON.parse(fs.readFileSync(path.join(projectDir, 'config.json'), 'utf8'));
  const from = config.tally?.fromdate;
  if (!/^\d{4}-\d\d-\d\d$/.test(from || '')) throw new Error('Set a fixed tally.fromdate in config.json before direct sync.');
  if (fs.existsSync(csvDir)) fs.rmSync(csvDir, { recursive: true, force: true });
  const result = await run(process.execPath, [path.join(projectDir, 'dist/index.mjs'), '--database-technology', 'json', '--tally-fromdate', from, '--tally-todate', indiaToday()]);
  if (result.code !== 0 || !fs.existsSync(path.join(csvDir, 'trn_voucher.json'))) throw new Error(`Tally export failed: ${result.output.slice(-800)}`);
  const meta = { 'Company Name': config.tally.company, 'Period To': indiaToday() };
  console.log(`Tally export complete for ${meta['Company Name']} through ${meta['Period To']}.`);
  return meta;
}
function openBaseline(file) {
  const creating = !fs.existsSync(file);
  const db = new DatabaseSync(file);
  if (creating) {
    db.exec(schema);
    if (!bootstrapNewDb) {
      for (const table of manifest.tables) {
        for (let part = 1; part <= table.dataParts; part++) {
          const name = `${table.physicalName}.${String(part).padStart(3, '0')}.sql`;
          db.exec(fs.readFileSync(path.join(exportDir, 'data', name), 'utf8'));
        }
      }
    }
    console.log(bootstrapNewDb ? 'Empty comparison copy prepared for the new D1 database.' : 'Local comparison copy prepared from the verified migration snapshot.');
  }
  return db;
}
function tableDiff(db, table, sourceRows) {
  const physical = ident(table.physicalName);
  const columns = sourceRows[0] ? Object.keys(sourceRows[0]) : db.prepare(`PRAGMA table_info(${physical})`).all().map((row) => row.name).filter((name) => name !== 'id');
  const current = db.prepare(`SELECT * FROM ${physical}`).all();
  const operations = [];
  if (columns.includes('guid')) {
    const hasId = db.prepare(`PRAGMA table_info(${physical})`).all().some((column) => column.name === 'id' && column.pk);
    if (!hasId) {
      const old = new Map(current.map((row) => [String(row.guid), row]));
      const seen = new Set();
      for (const row of sourceRows) {
        const key = String(row.guid || '');
        if (!key || seen.has(key)) throw new Error(`${table.name}: missing or repeated GUID in Tally export`);
        seen.add(key);
        if (comparable(row, columns) !== comparable(old.get(key) || {}, columns)) operations.push(insertSql(table.physicalName, row, columns));
      }
      const missing = [...old.keys()].filter((key) => !seen.has(key)).length;
      if (missing) console.warn(`${table.name}: ${missing} older rows are absent from this export; keeping them until a deletion is confirmed.`);
    } else {
      const groups = (rows) => {
        const map = new Map();
        for (const row of rows) {
          const key = String(row.guid || '');
          if (!key) throw new Error(`${table.name}: child row has no voucher GUID`);
          if (!map.has(key)) map.set(key, []);
          map.get(key).push(row);
        }
        return map;
      };
      const old = groups(current), fresh = groups(sourceRows);
      for (const key of fresh.keys()) {
        const before = (old.get(key) || []).map((row) => comparable(row, columns)).sort();
        const after = (fresh.get(key) || []).map((row) => comparable(row, columns)).sort();
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        operations.push(`DELETE FROM ${physical} WHERE guid=${literal(key)};\n${(fresh.get(key) || []).map((row) => insertSql(table.physicalName, row, columns)).join('\n')}`);
      }
    }
  } else {
    const before = current.map((row) => comparable(row, columns)).sort();
    const after = sourceRows.map((row) => comparable(row, columns)).sort();
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      if (sourceRows.length > 1000) throw new Error(`${table.name}: large unkeyed table requires a safe row key before syncing`);
      operations.push(`DELETE FROM ${physical};\n${sourceRows.map((row) => insertSql(table.physicalName, row, columns)).join('\n')}`);
    }
  }
  return operations;
}
function snapshotTable(db, table, sourceRows) {
  const physical = ident(table.physicalName);
  const columns = sourceRows[0]
    ? Object.keys(sourceRows[0])
    : db.prepare(`PRAGMA table_info(${physical})`).all().map((row) => row.name).filter((name) => name !== 'id');
  if (table.name === 'trn_voucher' && !sourceRows.length)
    throw new Error('Tally returned no vouchers; refusing to replace D1 data.');
  const hasId = db.prepare(`PRAGMA table_info(${physical})`).all().some((column) => column.name === 'id' && column.pk);
  // Voucher header tables use GUID as their key. Child transaction rows share
  // the parent voucher GUID and are keyed by their own integer id.
  if (columns.includes('guid') && !hasId) {
    const seen = new Set();
    for (const row of sourceRows) {
      const guid = String(row.guid || '');
      if (!guid || seen.has(guid)) throw new Error(`${table.name}: missing or repeated GUID in reviewed snapshot.`);
      seen.add(guid);
    }
  }
  return {
    table,
    delete: `DELETE FROM ${physical};`,
    inserts: sourceRows.map((row) => insertSql(table.physicalName, row, columns)),
  };
}
function reportingSchema() {
  return [`CREATE TABLE IF NOT EXISTS ${ident(`${manifest.sourceSchema}__workshop_commission_income`)} (
    id INTEGER PRIMARY KEY,
    claim_date TEXT NOT NULL,
    line_amount NUMERIC NOT NULL,
    claim_number TEXT,
    provisional_claim_number TEXT,
    workflow_status TEXT,
    material_code TEXT,
    item_description TEXT,
    raw_row TEXT,
    uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP
  );`];
}
function reportingRows(name) {
  const file = path.join(csvDir, `${name}.json`);
  if (!fs.existsSync(file)) return [];
  const rows = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) throw new Error(`${name}: invalid approved reporting data.`);
  return rows;
}
function approvedSnapshotTrim(db, { periodFrom, periodTo, sourceVoucherGuids }) {
  if (!/^\d{4}-\d\d-\d\d$/.test(periodFrom || '') || !/^\d{4}-\d\d-\d\d$/.test(periodTo || '') || periodFrom > periodTo)
    throw new Error('Approved snapshot is missing a valid reporting date range.');
  const voucher = tallyTables.find((table) => table.name === 'trn_voucher');
  if (!voucher) throw new Error('Approved snapshot trim requires the voucher table.');
  const voucherTable = ident(voucher.physicalName);
  const approvedGuids = sourceVoucherGuids || new Set();
  const staleGuids = db.prepare(`SELECT guid FROM ${voucherTable} WHERE (date >= ? AND date <= ?) OR date > ?`).all(periodFrom, periodTo, periodTo)
    .map((row) => String(row.guid || '')).filter((guid) => guid && !approvedGuids.has(guid));
  const operations = [];
  const chunkSize = 200;
  for (const table of tallyTables) {
    const physical = ident(table.physicalName);
    const columns = db.prepare(`PRAGMA table_info(${physical})`).all().map((column) => column.name);
    if (columns.includes('guid') && staleGuids.length) {
      for (let index = 0; index < staleGuids.length; index += chunkSize) {
        const guids = staleGuids.slice(index, index + chunkSize).map(literal).join(',');
        operations.push(`DELETE FROM ${physical} WHERE guid IN (${guids});`);
      }
    } else if (table.name === 'trn_closingstock_ledger' && columns.includes('stock_date')) {
      operations.push(`DELETE FROM ${physical} WHERE stock_date > ${literal(periodTo)};`);
    }
  }
  // Saved monthly P&L snapshots are separate reporting tables. They do not
  // share voucher GUIDs, so they must be trimmed explicitly when an approved
  // scan ends earlier than a previously published snapshot.
  const month = periodTo.slice(0, 7);
  let staleReportMonths = 0;
  for (const suffix of ['tally_pl_stock', 'tally_pl_financials']) {
    const table = `${manifest.sourceSchema}__${suffix}`;
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!exists) continue;
    const count = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${ident(table)} WHERE month > ?`).get(month)?.count || 0);
    if (count) {
      staleReportMonths += count;
      operations.push(`DELETE FROM ${ident(table)} WHERE month > ${literal(month)};`);
    }
  }
  return { operations, voucherCount: staleGuids.length, staleReportMonths };
}
async function applyOperations(db, operations) {
  if (!operations.length) return;
  const wrangler = path.join(cloudflareDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  // A D1 import file can be far larger than this; keeping each upload at 1 MB
  // gives much less Wrangler/API overhead than the former 256 KB batches while
  // leaving generous headroom below D1's request timeout for large snapshots.
  const maxBatchBytes = 1024 * 1024;
  let plannedBatches = 0;
  let plannedBytes = 0;
  for (const operation of operations) {
    const bytes = Buffer.byteLength(`${operation}\n`);
    if (plannedBytes && plannedBytes + bytes > maxBatchBytes) {
      plannedBatches++;
      plannedBytes = 0;
    }
    plannedBytes += bytes;
  }
  if (plannedBytes) plannedBatches++;
  // More than one approved publish can be started close together (for example,
  // a retry after an interrupted import). A shared filename lets one process
  // remove the SQL file while another Wrangler process is still opening it.
  const batchFile = path.join(stateDir, `tally-sync-batch-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sql`);
  let batch = '';
  let batchBytes = 0;
  let batchNumber = 0;
  const flush = async () => {
    if (!batch) return;
    batchNumber++;
    console.log(`SYNC_BATCH ${batchNumber}/${plannedBatches} importing D1 batch`);
    let result;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // D1 deduplicates uploads by their contents. When an import registration
      // fails after upload, retrying identical SQL can reuse that invalid
      // upload. A harmless unique SQL comment forces a fresh upload.
      fs.writeFileSync(batchFile, `-- approved snapshot import ${Date.now()} attempt ${attempt}\n${batch}`, 'utf8');
      try {
        result = await run(process.execPath, [wrangler, 'd1', 'execute', databaseName, '--remote', '--yes', '--file', batchFile, '--config', wranglerConfig], cloudflareDir);
      } catch (error) {
        result = { code: 1, output: error?.message || String(error) };
      }
      if (result.code === 0) break;
      // Wrangler can occasionally upload a D1 SQL file but fail before its
      // remote import job is registered. The batch is idempotent (replace or
      // delete-and-reinsert statements), so retrying is safe.
      const canRetry = /InternalError|File could not be uploaded|Not currently importing anything|Input file .* missing or invalid/i.test(result.output)
        || isRetriableCloudflareFailure(result.output);
      if (!canRetry || attempt === 3) break;
      const delay = 3000 * attempt;
      console.warn(`Cloudflare connection/import did not complete; retrying this safe batch (${attempt}/3) in ${delay / 1000}s.`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (result.code !== 0) throw new Error(`Cloudflare D1 update stopped; local progress is saved. ${result.output.slice(-700)}`);
    // The comparison copy records only confirmed remote batches. Keep all
    // statements in one local transaction: without it, SQLite commits every
    // individual INSERT and makes a large publish appear stalled even though
    // D1 has already completed the import.
    try {
      db.exec(`BEGIN IMMEDIATE;\n${batch}\nCOMMIT;`);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw error;
    }
    console.log(`SYNC_BATCH_DONE ${batchNumber}/${plannedBatches} imported D1 batch`);
    batch = '';
    batchBytes = 0;
  };
  try {
    for (const operation of operations) {
      const statement = `${operation}\n`;
      const statementBytes = Buffer.byteLength(statement);
      // Fewer Wrangler launches for a full publish; each SQL statement still
      // stays below D1's independent 100 KB statement limit.
      if (batchBytes && batchBytes + statementBytes > maxBatchBytes) await flush();
      batch += statement;
      batchBytes += statementBytes;
    }
    await flush();
  } finally { if (fs.existsSync(batchFile)) fs.rmSync(batchFile); }
}
async function verifyRemoteCompany() {
  const wrangler = path.join(cloudflareDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const result = await run(process.execPath, [wrangler, 'd1', 'execute', databaseName, '--remote', '--json',
    '--command', 'SELECT slug, tally_name, tally_guid FROM reporting_company_identity WHERE id=1', '--config', wranglerConfig], cloudflareDir);
  if (result.code !== 0) throw new Error(`Could not verify the registered company in D1. ${result.output.slice(-500)}`);
  let identity;
  try { identity = JSON.parse(result.stdout)?.[0]?.results?.[0]; } catch {}
  if (identity?.slug !== registeredWorkspace.plan.slug || identity?.tally_guid !== registeredWorkspace.tallyGuid ||
      companyNameKey(identity?.tally_name) !== companyNameKey(registeredWorkspace.plan.tallyName)) {
    throw new Error('The cloud database belongs to a different company or has no verified identity. Publish stopped before writing.');
  }
}

async function syncOnce() {
  if (bootstrapNewDb && !registeredWorkspace && wranglerConfig !== 'wrangler.access-v2.jsonc') throw new Error('Bootstrap mode requires the new Worker configuration.');
  if (apply) {
    const wrangler = path.join(cloudflareDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    const identity = await run(process.execPath, [wrangler, 'whoami'], cloudflareDir);
    if (identity.code !== 0 || /not authenticated|please run [`']?wrangler login/i.test(identity.output))
      throw new Error('Cloudflare sign-in on this computer has expired. Run Wrangler login, then publish again.');
  }
  if (apply) {
    if (bootstrapNewDb) {
      fs.mkdirSync(stateDir, { recursive: true });
    } else {
      const progress = JSON.parse(fs.readFileSync(path.join(exportDir, 'import-progress.json'), 'utf8'));
      if (!progress.finishedAt) throw new Error('The staged D1 migration is unfinished; direct sync will start after verification.');
      const verificationPath = path.join(exportDir, 'd1-verified.json');
      if (!fs.existsSync(verificationPath)) throw new Error('D1 row counts have not been verified yet; direct sync is paused.');
      const verification = JSON.parse(fs.readFileSync(verificationPath, 'utf8'));
      if (verification.databaseName !== databaseName || verification.totalRows !== manifest.tables.reduce((sum, table) => sum + table.rows, 0)) {
        throw new Error('The D1 verification marker does not match this database and export.');
      }
    }
  }
  const meta = useExistingExport
    ? (fs.existsSync(path.join(csvDir, 'publish-meta.json'))
      ? JSON.parse(fs.readFileSync(path.join(csvDir, 'publish-meta.json'), 'utf8'))
      : { 'Company Name': JSON.parse(fs.readFileSync(path.join(projectDir, 'config.json'), 'utf8')).tally.company, 'Period To': indiaToday() })
    : await exportTally();
  if (registeredWorkspace) assertCompanySnapshot(meta, registeredWorkspace);
  if (apply && databaseName === 'legacy-automotive-access-v2' && String(meta['Company Name'] || '').trim().toUpperCase() !== 'LEGACY AUTOMOTIVE') {
    throw new Error('The Legacy Automotive cloud database requires a Legacy Automotive snapshot.');
  }
  const plStockFile = process.env.TALLY_PL_STOCK_FILE || path.join(stateDir, 'tally-pl-stock.json');
  const stockPayload = fs.existsSync(plStockFile) ? JSON.parse(fs.readFileSync(plStockFile, 'utf8').replace(/^\uFEFF/, '')) : null;
  if (replaceApprovedSnapshot && (!/^\d{4}-\d\d-\d\d$/.test(meta['Period From'] || '') || !/^\d{4}-\d\d-\d\d$/.test(meta['Period To'] || '') || meta['Period From'] > meta['Period To']))
    throw new Error('The reviewed local snapshot is missing a valid selected period. Run Scan again before publishing.');
  if (meta.scan_started_at && (!stockPayload || Date.parse(stockPayload.captured_at) < Date.parse(meta.scan_started_at) || !Number.isFinite(Date.parse(stockPayload.captured_at))))
    throw new Error('The latest Scan P&L stock capture is not ready. Wait for capture to finish or run Scan again if it failed.');
  const savedPLStatements = stockPayload ? plStockStatements(stockPayload, manifest.sourceSchema, meta['Company Name']) : null;
  const savedPLFinancialStatements = stockPayload ? plFinancialStatements(stockPayload, manifest.sourceSchema, meta['Company Name']) : null;
  const state = openBaseline(apply ? statePath : ':memory:');
  try {
    // Older verified D1 exports predate the commission table. Add it to both
    // the local comparison copy and the remote batch before it is populated.
    state.exec(reportingSchema().join('\n'));
    let total = 0;
    let sourceVoucherGuids = new Set();
    const reviewedTables = [];
    for (const [tableIndex, table] of tallyTables.entries()) {
      const file = path.join(csvDir, `${table.name}.json`);
      if (!fs.existsSync(file)) throw new Error(`Tally export is missing ${table.name}`);
      const sourceRows = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(sourceRows)) throw new Error(`${table.name}: invalid Tally JSON`);
      if (table.name === 'trn_voucher' && !sourceRows.length) throw new Error('Tally returned no vouchers; refusing to delete D1 data.');
      if (table.name === 'trn_voucher') sourceVoucherGuids = new Set(sourceRows.map((row) => String(row.guid || '')).filter(Boolean));
      if (replaceApprovedSnapshot) {
        reviewedTables.push(snapshotTable(state, table, sourceRows));
        continue;
      }
      const operations = tableDiff(state, table, sourceRows);
      if (operations.length) console.log(`${table.name}: ${operations.length} changed records or voucher groups`);
      total += operations.length;
      if (apply) await applyOperations(state, operations);
      if (apply) console.log(`SYNC_PROGRESS ${tableIndex + 1}/${tallyTables.length} ${table.name}`);
    }
    if (replaceApprovedSnapshot) {
      const transactions = reviewedTables.filter(({ table }) => table.name.startsWith('trn_'));
      const masters = reviewedTables.filter(({ table }) => table.name.startsWith('mst_'));
      // Delete dependents before masters, then restore masters before their
      // transactions. This keeps a strict replacement valid even when D1
      // foreign-key enforcement is enabled.
      const operations = [
        ...reportingSchema(),
        ...transactions.map(({ delete: statement }) => statement),
        ...masters.map(({ delete: statement }) => statement),
        ...masters.flatMap(({ inserts }) => inserts),
        ...transactions.flatMap(({ inserts }) => inserts),
      ];
      const reviewedReporting = reportingTables.map((table) => snapshotTable(state, table, reportingRows(table.name)));
      // Replace uploaded reporting tables as a unit. This removes obsolete
      // rows too, so the cloud mirrors the approved local review exactly.
      operations.push(...reviewedReporting.map(({ delete: statement }) => statement));
      operations.push(...reviewedReporting.flatMap(({ inserts }) => inserts));
      console.log(`Approved snapshot: replacing the cloud Tally tables with the reviewed ${meta['Period From']} to ${meta['Period To']} local snapshot.`);
      total += operations.length;
      if (apply) {
        if (registeredWorkspace) {
          await verifyRemoteCompany();
          await applyOperations(state, [`DELETE FROM ${ident(`${manifest.sourceSchema}__config`)} WHERE name='Snapshot Revision';`]);
        }
        await applyOperations(state, operations);
      }
      if (apply) for (const [tableIndex, table] of tallyTables.entries()) console.log(`SYNC_PROGRESS ${tableIndex + 1}/${tallyTables.length} ${table.name}`);
    } else if (matchApprovedSnapshot) {
      const trim = approvedSnapshotTrim(state, { periodFrom: meta['Period From'], periodTo: meta['Period To'], sourceVoucherGuids });
      if (trim.voucherCount || trim.staleReportMonths) {
        console.log(`Approved snapshot: removing ${trim.voucherCount} absent voucher groups and ${trim.staleReportMonths} monthly P&L snapshots outside the approved range from the cloud copy.`);
        total += trim.voucherCount + trim.staleReportMonths;
        if (apply) await applyOperations(state, trim.operations);
      } else console.log(`Approved snapshot already matches the reporting end date ${meta['Period To']}.`);
    }
    if (apply) {
      const snapshotTable = ident(`${manifest.sourceSchema}__tally_stock_snapshot`);
      const createSnapshotTable = `CREATE TABLE IF NOT EXISTS ${snapshotTable} (scope TEXT PRIMARY KEY, company TEXT NOT NULL, period_from TEXT NOT NULL, period_to TEXT NOT NULL, opening_value REAL NOT NULL, closing_value REAL NOT NULL, item_count INTEGER NOT NULL, opening_items INTEGER NOT NULL, synced_at TEXT NOT NULL);`;
      if (savedPLStatements) {
        if (replaceApprovedSnapshot) {
          const stockTable = ident(`${manifest.sourceSchema}__tally_pl_stock`);
          const financialTable = ident(`${manifest.sourceSchema}__tally_pl_financials`);
          // The P&L monthly reports have no voucher GUID, so clear them before
          // loading the exact same selected-period snapshot as local SQLite.
          await applyOperations(state, [savedPLStatements[0], savedPLFinancialStatements[0], createSnapshotTable,
            `DELETE FROM ${stockTable};`, `DELETE FROM ${financialTable};`, `DELETE FROM ${snapshotTable};`]);
          await applyOperations(state, savedPLStatements.slice(1));
          await applyOperations(state, savedPLFinancialStatements.slice(1));
        } else {
          await applyOperations(state, savedPLStatements);
          await applyOperations(state, savedPLFinancialStatements);
        }
        console.log('Published saved Tally P&L monthly stock reports.');
      } else console.warn('No saved Tally P&L stock reports; report will identify calculated stock.');
      const configTable = ident(`${manifest.sourceSchema}__config`);
      const itemTable = ident(`${manifest.sourceSchema}__mst_stock_item`);
      const groupTable = ident(`${manifest.sourceSchema}__mst_stock_group`);
      const config = JSON.parse(fs.readFileSync(path.join(projectDir, 'config.json'), 'utf8'));
      const stockSnapshots = [
        createSnapshotTable,
        ...['All', 'Vehicles', 'Accessories'].map((scope) => {
          const filter = scope === 'All' ? '1=1' : `(sg.name=${literal(scope)} OR sg.parent=${literal(scope)})`;
          return `INSERT INTO ${snapshotTable} (scope,company,period_from,period_to,opening_value,closing_value,item_count,opening_items,synced_at) SELECT ${literal(scope)},${literal(meta['Company Name'])},${literal(meta['Period From'] || config.tally.fromdate)},${literal(meta['Period To'])},ROUND(COALESCE(-SUM(i.opening_value),0),2),ROUND(COALESCE(-SUM(i.closing_value),0),2),COUNT(*),COALESCE(SUM(CASE WHEN COALESCE(i.opening_value,0)<>0 THEN 1 ELSE 0 END),0),${literal(new Date().toISOString())} FROM ${itemTable} i LEFT JOIN ${groupTable} sg ON sg.name=i.parent WHERE ${filter} ON CONFLICT(scope) DO UPDATE SET company=excluded.company,period_from=excluded.period_from,period_to=excluded.period_to,opening_value=excluded.opening_value,closing_value=excluded.closing_value,item_count=excluded.item_count,opening_items=excluded.opening_items,synced_at=excluded.synced_at;`;
        }),
      ];
      const reportingConfigReset = replaceApprovedSnapshot ? [
        `DELETE FROM ${configTable} WHERE name IN ('Period From','Period To','Last Sync','Update Timestamp') OR name LIKE 'Snapshot %' OR name LIKE 'Tally ARAP %';`,
      ] : [];
      await applyOperations(state, [
        ...reportingConfigReset,
        `INSERT OR REPLACE INTO ${configTable} (name,value) VALUES ('Period From',${literal(meta['Period From'] || config.tally.fromdate)});`,
        `INSERT OR REPLACE INTO ${configTable} (name,value) VALUES ('Period To',${literal(meta['Period To'])});`,
        `INSERT OR REPLACE INTO ${configTable} (name,value) VALUES ('Last Sync',${literal(new Date().toISOString())});`,
        `INSERT OR REPLACE INTO ${configTable} (name,value) VALUES ('Update Timestamp',${literal(new Date().toISOString())});`,
        ...Object.entries(meta).filter(([key])=>key.startsWith('Tally ARAP ')).sort(([a],[b])=>a.endsWith('Header')?1:b.endsWith('Header')?-1:a.localeCompare(b)).map(([key,value])=>`INSERT OR REPLACE INTO ${configTable} (name,value) VALUES (${literal(key)},${literal(value)});`),
        ...Object.entries(meta).filter(([key]) => registeredWorkspace
          ? key === 'Company Name' || key === 'Tally Company GUID' || (key.startsWith('Snapshot ') && key !== 'Snapshot Revision')
          : key.startsWith('Snapshot ')).map(([key,value])=>`INSERT OR REPLACE INTO ${configTable} (name,value) VALUES (${literal(key)},${literal(value)});`),
        ...stockSnapshots,
      ]);
      if (registeredWorkspace) await applyOperations(state, [`INSERT OR REPLACE INTO ${configTable} (name,value) VALUES ('Snapshot Revision',${literal(meta['Snapshot Revision'])});`]);
    }
    console.log(`${apply ? 'D1 sync' : 'Dry run'} complete: ${total} changed records or voucher groups.`);
  } finally { state.close(); }
}

do {
  let delay = 15 * 60 * 1000;
  try { await syncOnce(); }
  catch (error) {
    console.error(error?.message || error);
    if (!watch) process.exitCode = 1;
    if (/daily.*limit|quota|free plan/i.test(String(error?.message || error))) {
      const now = Date.now();
      const reset = new Date(now);
      reset.setUTCHours(24, 10, 0, 0);
      delay = reset.getTime() - now;
      console.log(`Cloudflare daily limit reached; retrying after the UTC reset at ${reset.toISOString()}.`);
    }
  }
  if (!watch) break;
  await new Promise((resolve) => setTimeout(resolve, delay));
} while (true);
