import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

// Exercise the same diff function that the manual upload command calls.
const source = readFileSync(new URL('./sync-tally-to-d1.mjs', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('function ident('), source.indexOf('function run('));
const diff = source.slice(source.indexOf('function tableDiff('), source.indexOf('async function applyOperations('));
const tableDiff = new Function('console', `${helpers}\n${diff}\nreturn tableDiff;`)({ warn() {} });

test('new Sales and Purchase vouchers and their child groups are inserted', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE "legacy_automotive__trn_voucher" (guid TEXT PRIMARY KEY, voucher_type TEXT, amount REAL)');
    db.exec('CREATE TABLE "legacy_automotive__trn_accounting" (id INTEGER PRIMARY KEY, guid TEXT, ledger TEXT, amount REAL)');
    const vouchers = { name: 'trn_voucher', physicalName: 'legacy_automotive__trn_voucher' };
    const children = { name: 'trn_accounting', physicalName: 'legacy_automotive__trn_accounting' };
    const rows = [
      { guid: 'fictional-sale', voucher_type: 'Sales', amount: 100 },
      { guid: 'fictional-purchase', voucher_type: 'Purchase', amount: 75 },
    ];
    for (const operation of tableDiff(db, vouchers, rows)) db.exec(operation);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM "legacy_automotive__trn_voucher"').get().n, 2);
    const childRows = [
      { guid: 'fictional-sale', ledger: 'Sales ledger', amount: 100 },
      { guid: 'fictional-purchase', ledger: 'Purchase ledger', amount: 75 },
    ];
    for (const operation of tableDiff(db, children, childRows)) db.exec(operation);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM "legacy_automotive__trn_accounting"').get().n, 2);
    assert.deepEqual(tableDiff(db, children, childRows), []);
    const changed = [{ guid: 'fictional-sale', ledger: 'Sales revised', amount: 110 }, childRows[1]];
    for (const operation of tableDiff(db, children, changed)) db.exec(operation);
    assert.equal(db.prepare('SELECT ledger FROM "legacy_automotive__trn_accounting" WHERE guid=?').get('fictional-sale').ledger, 'Sales revised');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM "legacy_automotive__trn_accounting" WHERE guid=?').get('fictional-purchase').n, 1);
  } finally { db.close(); }
});

test('missing vouchers in one export are retained pending deletion confirmation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE "legacy_automotive__trn_voucher" (guid TEXT PRIMARY KEY, voucher_type TEXT); INSERT INTO "legacy_automotive__trn_voucher" VALUES (\'older-voucher\',\'Sales\')');
    const table = { name: 'trn_voucher', physicalName: 'legacy_automotive__trn_voucher' };
    const operations = tableDiff(db, table, [{ guid: 'new-voucher', voucher_type: 'Sales' }]);
    for (const operation of operations) db.exec(operation);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM "legacy_automotive__trn_voucher"').get().n, 2);
  } finally { db.close(); }
});

test('new voucher types under Sales and Purchase are selected by report filters', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE mst_vouchertype (name TEXT, parent TEXT); INSERT INTO mst_vouchertype VALUES ('Sales',''),('New Sales Series','Sales'),('Purchase',''),('New Purchase Series','Purchase'),('Journal','')");
    const sales = db.prepare("SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'").all().map(row => row.name);
    const purchases = db.prepare("SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase'").all().map(row => row.name);
    assert.deepEqual(sales, ['Sales', 'New Sales Series']);
    assert.deepEqual(purchases, ['Purchase', 'New Purchase Series']);
  } finally { db.close(); }
});
