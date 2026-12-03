import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildPLReport, plMonths, totalPLReport } from './pl-report.mjs';
import { translateMySqlSql } from '../cloudflare/d1-compat.mjs';
import { plStockStatements, plFinancialStatements } from '../cloudflare/pl-stock-publish.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE demo__mst_group(name TEXT,parent TEXT,primary_group TEXT);
    CREATE TABLE demo__mst_ledger(name TEXT,parent TEXT);
    CREATE TABLE demo__trn_voucher(guid TEXT,date TEXT,voucher_type TEXT);
    CREATE TABLE demo__trn_accounting(guid TEXT,ledger TEXT,amount REAL);
    INSERT INTO demo__mst_group VALUES ('Income child','Direct Incomes','Direct Incomes'),('Other child','Indirect Incomes','Indirect Incomes'),('Workshop','Indirect Expenses','Indirect Expenses'),('Finance Cost','Indirect Expenses','Indirect Expenses');
    INSERT INTO demo__mst_ledger VALUES ('Vehicle','Sales Accounts'),('Buying','Purchase Accounts'),('Delivery income','Income child'),('Discount received','Other child'),('Freight','Direct Expenses'),('Rent','Workshop'),('Loan fee','Finance Cost'),('CGST','Duties & Taxes');
    INSERT INTO demo__trn_voucher VALUES ('sale','2026-01-10','Custom Sales'),('journal','2026-01-20','Journal'),('return','2026-01-22','Custom Credit'),('next','2026-02-10','New Purchase');
    INSERT INTO demo__trn_accounting VALUES ('sale','Vehicle',1000),('sale','CGST',180),('sale','Buying',-400),('journal','Delivery income',100),('journal','Discount received',40),('journal','Freight',-50),('journal','Rent',-100),('journal','Loan fee',-20),('return','Vehicle',-100),('next','Buying',-80);`);
  let reads = 0;
  const query = async (sql, params = []) => { reads++; return { data: db.prepare(translateMySqlSql(sql, 'demo')).all(...params) }; };
  return { db, query, reads: () => reads };
}
const stockRows = [
  { month: '2026-01', from: '2026-01-01', to: '2026-01-31', opening_stock: 200, closing_stock: 300 },
  { month: '2026-02', from: '2026-02-01', to: '2026-02-28', opening_stock: 300, closing_stock: 330 },
];
test('P&L includes nested income, custom vouchers, journals and signed returns; ledger totals reconcile', async () => {
  const f = fixture();
  try {
    const report = await buildPLReport({ query: f.query, from: '2026-01-01', to: '2026-02-28', stockRows, fallbackStock: () => { throw Error('Unexpected fallback'); } });
    const jan = report.data[0];
    assert.equal(jan.sales, 900); assert.equal(jan.direct_income, 100); assert.equal(jan.indirect_income, 40);
    assert.equal(jan.purchases, 400); assert.equal(jan.freight_charges, 50); assert.equal(jan.direct_expenses, 0); assert.equal(jan.gross_profit, 650);
    assert.equal(jan.indirect_expenses, 120); assert.equal(jan.interest, 20);
    assert.equal(jan.ebit, 590); assert.equal(jan.net_profit, 570);
    for (const [key, section] of Object.entries(report.sections)) {
      report.data.forEach((row, i) => assert.equal(section.rows.reduce((sum, ledger) => sum + ledger.amounts[i], 0), row[key]));
    }
    assert.equal(f.reads(), 2, 'one master read and one accounting aggregation');
    const total = totalPLReport(report);
    assert.equal(total.gross_profit, report.data.reduce((s, row) => s + row.gross_profit, 0));
    assert.equal(total.net_profit, report.data.reduce((s, row) => s + row.net_profit, 0));
  } finally { f.db.close(); }
});
test('month boundaries do not skip February when the selected start is January 31', () => {
  assert.deepEqual(plMonths('2026-01-31','2026-03-02').map(m => [m.start,m.end]), [['2026-01-31','2026-01-31'],['2026-02-01','2026-02-28'],['2026-03-01','2026-03-02']]);
});
test('P&L includes date-only and timestamped vouchers on the last day without taking the next day', async () => {
  const f = fixture();
  try {
    f.db.exec(`INSERT INTO demo__trn_voucher VALUES
      ('date-only','2026-01-31','Purchase'),
      ('with-time','2026-01-31T23:59:59.999Z','Purchase'),
      ('next-day','2026-02-01T00:00:00.000Z','Purchase');
      INSERT INTO demo__trn_accounting VALUES
      ('date-only','Rent',-50),('with-time','Rent',-710),('next-day','Rent',-2000);`);
    const report = await buildPLReport({ query: f.query, from: '2026-01-01', to: '2026-01-31', stockRows });
    assert.equal(report.data[0].indirect_expenses, 880);
    assert.deepEqual(report.sections.indirect_expenses.rows.find(row => row.ledger === 'Rent').amounts, [860]);
  } finally { f.db.close(); }
});
test('partial months use an identified fallback rather than claiming exact Tally monthly stock', async () => {
  const f = fixture();
  try {
    const report = await buildPLReport({ query: f.query, from: '2026-01-15', to: '2026-01-31', stockRows, fallbackStock: async () => ({ opening: 10, closing: 20, source: 'calculated' }) });
    assert.equal(report.data[0].opening_stock, 10); assert.equal(report.data[0].stock_source, 'calculated');
    assert.ok(report.warnings.some(warning => warning.includes('calculated stock')));
  } finally { f.db.close(); }
});
test('publishing monthly P&L stock preserves blanks and updates changes without duplicate months', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const payload = { company: 'Example', months: stockRows.map(row => ({ ...row })) };
    plStockStatements(payload,'demo','Example').forEach(sql => db.exec(sql));
    payload.months[1].closing_stock = null;
    plStockStatements(payload,'demo','Example').forEach(sql => db.exec(sql));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM demo__tally_pl_stock').get().n, 2);
    assert.equal(db.prepare("SELECT closing_stock value FROM demo__tally_pl_stock WHERE month='2026-02'").get().value, null);
    assert.throws(() => plStockStatements(payload,'demo','Other'), /another company/);
  } finally { db.close(); }
});

test('saved Tally P&L financial totals preserve the report totals used by Mindmap', () => {
  const f = fixture();
  try {
    const payload = { company: 'Example', months: stockRows.map(row => ({ ...row, sales: 1000, direct_income: 100, purchases: 400 })) };
    plFinancialStatements(payload, 'demo', 'Example').forEach(sql => f.db.exec(sql));
    const row = f.db.prepare("SELECT sales,direct_income,purchases FROM demo__tally_pl_financials WHERE month='2026-01'").get();
    assert.equal(row.sales, 1000); assert.equal(row.direct_income, 100); assert.equal(row.purchases, 400);
    assert.throws(() => plFinancialStatements(payload, 'demo', 'Other'), /another company/);
  } finally { f.db.close(); }
});

test('exact Tally totals override exported vouchers and reconcile through a separate row', async () => {
  const f = fixture();
  try {
    const financialRows = [
      {...stockRows[0], sales:1100, purchases:500, direct_income:125},
      {...stockRows[1], to:'2026-02-15', sales:700, purchases:550, direct_income:120}
    ];
    const report = await buildPLReport({
      query:f.query, from:'2026-01-01', to:'2026-02-28', stockRows, financialRows
    });
    assert.equal(report.data[0].financial_source, 'tally_pl_report');
    assert.equal(report.data[0].sales, 1100);
    assert.equal(report.data[0].purchases, 500);
    assert.equal(report.data[0].gross_profit, 775);
    assert.equal(report.data[1].financial_source, 'voucher_export_fallback');
    assert.equal(report.data[1].purchases, 80);
    assert.deepEqual(report.sections.sales.rows.at(-1).amounts, [200, 0]);
    assert.equal(totalPLReport(report).purchases, 580);
    assert.equal(totalPLReport(report).tally_financial_source, 'mixed');
  } finally { f.db.close(); }
});
