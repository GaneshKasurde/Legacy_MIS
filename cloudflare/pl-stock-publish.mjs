export function plStockStatements(payload, schema, expectedCompany) {
  if (payload.company !== expectedCompany) throw new Error('Tally P&L stock belongs to another company. Run Scan for the selected company.');
  if (!Array.isArray(payload.months) || !payload.months.length) throw new Error('Tally P&L stock has no monthly reports.');
  const ident = value => '"' + String(value).replaceAll('"', '""') + '"';
  const literal = value => value == null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replaceAll("'", "''") + "'";
  const table = ident(schema + '__tally_pl_stock');
  const statements = [`CREATE TABLE IF NOT EXISTS ${table} (month TEXT PRIMARY KEY,from_date TEXT NOT NULL,to_date TEXT NOT NULL,opening_stock REAL,closing_stock REAL);`];
  const seen = new Set();
  for (const row of payload.months) {
    if (!/^\d{4}-\d{2}$/.test(row.month) || !/^\d{4}-\d{2}-\d{2}$/.test(row.from) || !/^\d{4}-\d{2}-\d{2}$/.test(row.to) || row.from > row.to || !row.from.startsWith(row.month) || !row.to.startsWith(row.month) || seen.has(row.month))
      throw new Error('Invalid or duplicate Tally P&L stock month.');
    seen.add(row.month);
    for (const key of ['opening_stock', 'closing_stock']) {
      if (row[key] != null && (typeof row[key] !== 'number' || !Number.isFinite(row[key]))) throw new Error('Invalid Tally P&L stock amount.');
    }
    statements.push(`INSERT INTO ${table} (month,from_date,to_date,opening_stock,closing_stock) VALUES (${[row.month, row.from, row.to, row.opening_stock, row.closing_stock].map(literal).join(',')}) ON CONFLICT(month) DO UPDATE SET from_date=excluded.from_date,to_date=excluded.to_date,opening_stock=excluded.opening_stock,closing_stock=excluded.closing_stock WHERE from_date IS NOT excluded.from_date OR to_date IS NOT excluded.to_date OR opening_stock IS NOT excluded.opening_stock OR closing_stock IS NOT excluded.closing_stock;`);
  }
  return statements;
}

// Tally's own P&L report is authoritative for the headline income values.
// Keep it in a separate table so existing D1/local stock tables do not need a
// destructive schema migration before a new snapshot can be published.
export function plFinancialStatements(payload, schema, expectedCompany) {
  if (payload.company !== expectedCompany) throw new Error('Tally P&L summary belongs to another company. Run Scan for the selected company.');
  if (!Array.isArray(payload.months) || !payload.months.length) throw new Error('Tally P&L summary has no monthly reports.');
  const ident = value => '"' + String(value).replaceAll('"', '""') + '"';
  const literal = value => value == null ? 'NULL' : typeof value === 'number' ? String(value) : "'" + String(value).replaceAll("'", "''") + "'";
  const table = ident(schema + '__tally_pl_financials');
  const statements = [`CREATE TABLE IF NOT EXISTS ${table} (month TEXT PRIMARY KEY,from_date TEXT NOT NULL,to_date TEXT NOT NULL,sales REAL,direct_income REAL,purchases REAL);`];
  const seen = new Set();
  for (const row of payload.months) {
    if (!/^\d{4}-\d{2}$/.test(row.month) || !/^\d{4}-\d{2}-\d{2}$/.test(row.from) || !/^\d{4}-\d{2}-\d{2}$/.test(row.to) || row.from > row.to || !row.from.startsWith(row.month) || !row.to.startsWith(row.month) || seen.has(row.month))
      throw new Error('Invalid or duplicate Tally P&L summary month.');
    seen.add(row.month);
    for (const key of ['sales', 'direct_income', 'purchases']) {
      if (row[key] != null && (typeof row[key] !== 'number' || !Number.isFinite(row[key]))) throw new Error('Invalid Tally P&L summary amount.');
    }
    statements.push(`INSERT INTO ${table} (month,from_date,to_date,sales,direct_income,purchases) VALUES (${[row.month,row.from,row.to,row.sales,row.direct_income,row.purchases].map(literal).join(',')}) ON CONFLICT(month) DO UPDATE SET from_date=excluded.from_date,to_date=excluded.to_date,sales=excluded.sales,direct_income=excluded.direct_income,purchases=excluded.purchases WHERE from_date IS NOT excluded.from_date OR to_date IS NOT excluded.to_date OR sales IS NOT excluded.sales OR direct_income IS NOT excluded.direct_income OR purchases IS NOT excluded.purchases;`);
  }
  return statements;
}
