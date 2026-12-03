import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { plStockStatements, plFinancialStatements } from '../cloudflare/pl-stock-publish.mjs';

export const LOCAL_SCHEMA = 'legacy_automotive';
const ident = name => '"' + String(name).replaceAll('"', '""') + '"';
const tableName = name => `${LOCAL_SCHEMA}__${name}`;
const jsonFile = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const stateTable = 'local_scan_state';
// These are local operational uploads rather than Tally export tables. They
// must travel with an approved snapshot so that the hosted Workshop and
// Booking pages show the same reviewed data as this computer.
const cloudReportingTables = ['uploaded_bookings', 'workshop_data', 'workshop_stock', 'workshop_commission_income'];

function validDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')); }

// This guards the local-to-cloud boundary. The broad Tally recovery export is
// allowed to exist only in the temporary CSV workspace; a reviewed SQLite
// snapshot (and anything exported from it) must be exactly its selected range.
function assertSelectedSnapshot({ sourceDir, meta, stockPayload, periodFrom, periodTo }) {
  if (!validDate(periodFrom) || !validDate(periodTo) || periodFrom > periodTo)
    throw new Error('The selected scan period is invalid. Choose a valid start and end date.');
  if (meta?.['Period From'] !== periodFrom || meta?.['Period To'] !== periodTo)
    throw new Error('The saved scan period does not match the selected dates. Run Scan again.');
  const vouchers = jsonFile(path.join(sourceDir, 'trn_voucher.json'));
  if (!Array.isArray(vouchers) || !vouchers.length) throw new Error('The saved scan has no vouchers for the selected period.');
  for (const voucher of vouchers) {
    const date = String(voucher.date || '').slice(0, 10);
    if (!validDate(date) || date < periodFrom || date > periodTo)
      throw new Error('The saved scan includes a voucher outside the selected period. The previous local snapshot was retained.');
  }
  if (stockPayload) {
    if (stockPayload.period_from !== periodFrom || stockPayload.period_to !== periodTo)
      throw new Error('The saved Tally P&L report does not match the selected period. Run Scan again.');
    for (const month of stockPayload.months || []) {
      if (!validDate(month.from) || !validDate(month.to) || month.from < periodFrom || month.to > periodTo)
        throw new Error('The saved Tally P&L report includes data outside the selected period. Run Scan again.');
    }
  }
}

export function initializeLocalDatabase(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    db.exec(fs.readFileSync(new URL('./local-schema.sql', import.meta.url), 'utf8'));
    db.exec(`CREATE TABLE IF NOT EXISTS ${stateTable} (key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
    db.exec(`CREATE INDEX IF NOT EXISTS local_voucher_date ON ${ident(tableName('trn_voucher'))}(date);
      CREATE INDEX IF NOT EXISTS local_accounting_guid ON ${ident(tableName('trn_accounting'))}(guid);
      CREATE INDEX IF NOT EXISTS local_inventory_guid ON ${ident(tableName('trn_inventory'))}(guid);
      CREATE INDEX IF NOT EXISTS local_ledger_name ON ${ident(tableName('mst_ledger'))}(name);`);
  } finally { db.close(); }
}

export function localDatabaseStatus(file) {
  if (!fs.existsSync(file)) return { ready: false, file, storage: 'Local SQLite', cloudReads: false };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare(`SELECT value FROM ${stateTable} WHERE key='scan'`).get();
    return { ready: !!row, file, storage: 'Local SQLite', cloudReads: false, ...(row ? JSON.parse(row.value) : {}) };
  } finally { db.close(); }
}

export function importLocalScan({ file, sourceDir, meta, stockPayload, periodFrom, requireFreshStock = false }) {
  initializeLocalDatabase(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
    assertSelectedSnapshot({ sourceDir, meta, stockPayload, periodFrom, periodTo: meta?.['Period To'] });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE ? OR name LIKE ?) ORDER BY name")
      .all(tableName('mst_') + '%', tableName('trn_') + '%');
    const counts = {};
    // Full local replacement is transactional. A failed export/import leaves
    // the last reviewed scan intact; the separate D1 publish baseline is untouched.
    for (const { name: physical } of tables) {
      const name = physical.slice(LOCAL_SCHEMA.length + 2);
      const source = path.join(sourceDir, name + '.json');
      if (!fs.existsSync(source)) throw new Error(`Scan export is missing ${name}.`);
      const rows = jsonFile(source);
      if (!Array.isArray(rows) || (name === 'trn_voucher' && !rows.length)) throw new Error(`Scan export has no valid ${name} data.`);
      const available = new Set(db.prepare(`PRAGMA table_info(${ident(physical)})`).all().map(column => column.name));
      db.exec(`DELETE FROM ${ident(physical)};`);
      if (rows.length) {
        const columns = Object.keys(rows[0]);
        if (!columns.length || columns.some(column => !available.has(column))) throw new Error(`${name}: scan schema does not match the local database.`);
        const insert = db.prepare(`INSERT INTO ${ident(physical)} (${columns.map(ident).join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
        for (const row of rows) insert.run(...columns.map(column => {
          const value = row[column];
          if (value === true) return 1;
          if (value === false) return 0;
          return value ?? null;
        }));
      }
      counts[name] = rows.length;
    }
    if (!meta?.['Company Name']) throw new Error('The saved Scan company is missing.');
    if (requireFreshStock && (!stockPayload || !Number.isFinite(Date.parse(stockPayload.captured_at)) || Date.parse(stockPayload.captured_at) < Date.parse(meta.scan_started_at)))
      throw new Error('Fresh Tally P&L stock capture is not ready.');
    if (stockPayload) {
      const statements = plStockStatements(stockPayload, LOCAL_SCHEMA, meta['Company Name']);
      const financialStatements = plFinancialStatements(stockPayload, LOCAL_SCHEMA, meta['Company Name']);
      db.exec(statements[0]); db.exec(financialStatements[0]);
      db.exec(`DELETE FROM ${ident(tableName('tally_pl_stock'))};`);
      db.exec(`DELETE FROM ${ident(tableName('tally_pl_financials'))};`);
      statements.slice(1).forEach(sql => db.exec(sql));
      financialStatements.slice(1).forEach(sql => db.exec(sql));
    } else {
      db.exec(`CREATE TABLE IF NOT EXISTS ${ident(tableName('tally_pl_stock'))} (month TEXT PRIMARY KEY,from_date TEXT NOT NULL,to_date TEXT NOT NULL,opening_stock REAL,closing_stock REAL); DELETE FROM ${ident(tableName('tally_pl_stock'))}; CREATE TABLE IF NOT EXISTS ${ident(tableName('tally_pl_financials'))} (month TEXT PRIMARY KEY,from_date TEXT NOT NULL,to_date TEXT NOT NULL,sales REAL,direct_income REAL,purchases REAL); DELETE FROM ${ident(tableName('tally_pl_financials'))};`);
    }
    const saveConfig = db.prepare(`INSERT OR REPLACE INTO ${ident(tableName('config'))} (name,value) VALUES (?,?)`);
    if (meta?.['Tally ARAP Capture Status'] === 'unavailable') {
      db.prepare(`DELETE FROM ${ident(tableName('config'))} WHERE name='Tally ARAP Header' OR name LIKE 'Tally ARAP Chunk %'`).run();
    }
    const savedAt = new Date().toISOString();
    for (const [name,value] of Object.entries({
      ...meta,
      'Period From': periodFrom || '2025-04-01',
      'Last Sync': savedAt,
      'Update Timestamp': savedAt,
      'Snapshot Revision': savedAt,
      'Snapshot Vouchers': counts.trn_voucher,
      'Snapshot Rows': Object.values(counts).reduce((a,b) => a+b,0),
    }))
      saveConfig.run(name, String(value));
    const summary = { company: meta['Company Name'], periodFrom, periodTo: meta['Period To'], savedAt,
      revision: savedAt, vouchers: counts.trn_voucher, rows: Object.values(counts).reduce((a,b) => a+b,0),
      tables: counts, stockCapturedAt: stockPayload?.captured_at || null, lastPublishedAt: null };
    const save = db.prepare(`INSERT OR REPLACE INTO ${stateTable} (key,value) VALUES (?,?)`);
    save.run('scan', JSON.stringify(summary));
    save.run('publish-meta', JSON.stringify(meta));
    save.run('stock-payload', JSON.stringify(stockPayload || null));
    db.exec('COMMIT;');
    return summary;
  } catch (error) { try { db.exec('ROLLBACK;'); } catch {} throw error; }
  finally { db.close(); }
}

// Freeze exactly the local database being reviewed. Publishing does not read
// Tally or D1 to build its source, and never uses a mutable export directory.
export function exportLocalPublish({ file, destination, expectedCompany, expectedGuid }) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN;');
    const state = db.prepare(`SELECT value FROM ${stateTable} WHERE key='scan'`).get();
    if (!state) throw new Error('Run Scan successfully before publishing.');
    const scan = JSON.parse(state.value);
    if (expectedCompany && String(scan.company || '').trim().toUpperCase() !== expectedCompany.trim().toUpperCase()) {
      const error = new Error(`This publish button targets ${expectedCompany}. The reviewed snapshot belongs to ${scan.company || 'an unknown company'}.`);
      error.code = 'publish_company_mismatch';
      throw error;
    }
    if (expectedGuid) {
      const savedMeta = JSON.parse(db.prepare(`SELECT value FROM ${stateTable} WHERE key='publish-meta'`).get()?.value || '{}');
      if (savedMeta['Tally Company GUID'] !== expectedGuid || savedMeta['Company Name'] !== scan.company) {
        const error = new Error(`The reviewed scan has no verified Tally identity for ${expectedCompany}. Run Scan again.`);
        error.code = 'publish_company_mismatch';
        throw error;
      }
    }
    if (!validDate(scan.periodFrom) || !validDate(scan.periodTo) || scan.periodFrom > scan.periodTo)
      throw new Error('This local scan has an invalid period. Run Scan again before publishing.');
    fs.mkdirSync(destination, { recursive: true });
    for (const name of Object.keys(scan.tables)) {
      if (!/^(mst_|trn_)[a-z0-9_]+$/i.test(name)) throw new Error('Invalid local scan table.');
      const columns = db.prepare(`PRAGMA table_info(${ident(tableName(name))})`).all().map(column => column.name).filter(name => name !== 'id');
      const rows = db.prepare(`SELECT ${columns.map(ident).join(',')} FROM ${ident(tableName(name))}`).all();
      if (name === 'trn_voucher') {
        if (!rows.length) throw new Error('This local scan has no vouchers to publish.');
        for (const row of rows) {
          const date = String(row.date || '').slice(0, 10);
          if (!validDate(date) || date < scan.periodFrom || date > scan.periodTo)
            throw new Error('The reviewed local snapshot contains a voucher outside its selected period. Run Scan again before publishing.');
        }
      }
      fs.writeFileSync(path.join(destination, name + '.json'), JSON.stringify(rows));
    }
    for (const name of cloudReportingTables) {
      const physical = tableName(name);
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(physical);
      if (!exists) { fs.writeFileSync(path.join(destination, name + '.json'), '[]'); continue; }
      const columns = db.prepare(`PRAGMA table_info(${ident(physical)})`).all().map(column => column.name).filter(column => column !== 'id');
      const rows = db.prepare(`SELECT ${columns.map(ident).join(',')} FROM ${ident(physical)}`).all();
      fs.writeFileSync(path.join(destination, name + '.json'), JSON.stringify(rows));
    }
    for (const [key, filename] of [['publish-meta','publish-meta.json'],['stock-payload','tally-pl-stock.json']]) {
      const value = db.prepare(`SELECT value FROM ${stateTable} WHERE key=?`).get(key)?.value;
      if (value && value !== 'null') fs.writeFileSync(path.join(destination, filename), key === 'publish-meta'
        ? JSON.stringify({ ...JSON.parse(value), 'Period From': scan.periodFrom, 'Period To': scan.periodTo,
          'Snapshot Revision': scan.revision, 'Snapshot Vouchers': scan.vouchers, 'Snapshot Rows': scan.rows }) : value);
    }
    db.exec('COMMIT;');
    return scan;
  } finally { db.close(); }
}

export function markLocalPublished(file, revision) {
  const db = new DatabaseSync(file);
  try {
    const scan = JSON.parse(db.prepare(`SELECT value FROM ${stateTable} WHERE key='scan'`).get().value);
    if (scan.revision !== revision) return;
    scan.lastPublishedAt = new Date().toISOString();
    db.prepare(`UPDATE ${stateTable} SET value=? WHERE key='scan'`).run(JSON.stringify(scan));
  } finally { db.close(); }
}
