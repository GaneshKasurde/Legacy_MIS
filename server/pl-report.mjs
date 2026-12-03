// Shared by the detailed report, monthly report and their ledger expansions.
const roots = new Map([
  ['Sales Accounts', 'sales'], ['Purchase Accounts', 'purchases'],
  ['Direct Incomes', 'direct_income'], ['Indirect Incomes', 'indirect_income'],
  ['Direct Expenses', 'direct_expenses'], ['Indirect Expenses', 'indirect_expenses'],
]);
// Freight is shown independently in the P&L so it can be reconciled with
// vehicle margins.  Keep this narrow: only charge ledgers posted under Direct
// Expenses are moved, so ordinary direct expenses are not reclassified.
const freightChargePattern = /\b(freight|carriage|transport(?:ation)?|loading|unloading)\b/i;
const round = n => Math.round((n + Number.EPSILON) * 1000) / 1000;
const fields = [...roots.values()];
const tallyFinancialFields = ['sales', 'purchases', 'direct_income'];

export function classifyPL(parent, groups) {
  const seen = new Set();
  let finance = false, depreciation = false, category = null;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    finance ||= /finance cost/i.test(parent);
    depreciation ||= /depreciation/i.test(parent);
    category ||= roots.get(parent);
    const group = groups.get(parent);
    category ||= roots.get(group?.primary_group);
    if (parent === 'Accessories Sales') category ||= 'sales';
    parent = group?.parent;
  }
  return { category, finance, depreciation };
}

export function plMonths(from, to) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)
    throw new Error('Choose a valid P&L date range.');
  const months = [];
  let date = new Date(from.slice(0, 7) + '-01T00:00:00Z');
  while (date.toISOString().slice(0, 7) <= to.slice(0, 7)) {
    const month = date.toISOString().slice(0, 7);
    const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    months.push({ month, start: month + '-01' < from ? from : month + '-01', end: end > to ? to : end });
    date.setUTCMonth(date.getUTCMonth() + 1);
    if (months.length > 1200) throw new Error('P&L date range is too large.');
  }
  return months;
}

export function exclusiveEndDate(date) {
  const day = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date)
    throw new Error('Choose a valid end date.');
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

export function finishPL(row) {
  row.operating_expenses = round(row.indirect_expenses - row.depreciation - row.interest);
  row.gross_profit = round(row.sales + row.direct_income - row.opening_stock - row.purchases - row.closing_stock - (row.freight_charges || 0) - row.direct_expenses);
  row.ebitda = round(row.gross_profit + row.indirect_income - row.operating_expenses);
  row.ebit = round(row.ebitda - row.depreciation);
  row.pbt = round(row.ebit - row.interest);
  row.net_profit = row.pbt;
  // These are estimates, not tax figures imported from Tally.
  row.tax = round(Math.max(0, row.pbt) * 0.25168);
  row.pat = round(row.pbt - row.tax);
  return row;
}

export async function buildPLReport({ query, from, to, stockRows = [], financialRows = [], fallbackStock }) {
  const months = plMonths(from, to);
  const groupResult = await query('SELECT name,parent,primary_group FROM mst_group');
  const groups = new Map(groupResult.data.map(row => [row.name, row]));
  // Read accounting once. Classify by ledger group rather than voucher name:
  // this includes custom voucher types, journals and signed returns/adjustments.
  // SQLite stores voucher timestamps as text. A date-only upper bound would drop the entire last day.
  const entries = await query("SELECT DATE_FORMAT(v.date,'%Y-%m') month,a.ledger,l.parent,ROUND(SUM(a.amount),3) amount,COUNT(*) entry_count FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid JOIN mst_ledger l ON l.name=a.ledger WHERE v.date>=? AND v.date<? GROUP BY 1,a.ledger,l.parent", [from, exclusiveEndDate(to)]);
  const reportFields = [...fields, 'freight_charges'];
  const data = months.map(() => Object.fromEntries([...reportFields, 'depreciation', 'interest'].map(key => [key, 0])));
  const sections = Object.fromEntries(reportFields.map(key => [key, new Map()]));
  const monthIndex = new Map(months.map((m, i) => [m.month, i]));
  const active = new Set();
  for (const entry of entries.data) {
    let { category, finance, depreciation } = classifyPL(entry.parent, groups);
    if (category === 'direct_expenses' && freightChargePattern.test(`${entry.parent || ''} ${entry.ledger || ''}`)) category = 'freight_charges';
    const i = monthIndex.get(entry.month);
    if (!category || i === undefined) continue;
    active.add(i);
    const amount = Number(entry.amount || 0) * (['purchases', 'freight_charges', 'direct_expenses', 'indirect_expenses'].includes(category) ? -1 : 1);
    data[i][category] += amount;
    if (category === 'indirect_expenses') {
      if (depreciation || /depreciation|\bdepr\b/i.test(entry.ledger)) data[i].depreciation += amount;
      else if (finance || /interest|interst|\bint\s/i.test(entry.ledger)) data[i].interest += amount;
    }
    const key = entry.parent + '\0' + entry.ledger;
    if (!sections[category].has(key)) sections[category].set(key, { ledger: entry.ledger, parent: entry.parent,
      is_finance: category === 'indirect_expenses' && !depreciation && (finance || /interest|interst|\bint\s/i.test(entry.ledger)), amounts: months.map(() => 0) });
    sections[category].get(key).amounts[i] += amount;
  }
  const stock = new Map(stockRows.map(row => [row.month, row]));
  const financials = new Map(financialRows.map(row => [row.month, row]));
  const differences = Object.fromEntries(tallyFinancialFields.map(key => [key, months.map(() => 0)]));
  const warnings = [];
  for (const [i, month] of months.entries()) {
    let row = stock.get(month.month);
    // A monthly report cannot supply an exact opening/closing for a partial month.
    const exact = row && row.from === month.start && row.to === month.end;
    let opening, closing, source;
    if (exact) {
      opening = Number(row.opening_stock ?? 0); closing = Number(row.closing_stock ?? 0); source = 'tally_pl';
    } else if (active.has(i)) {
      const fallback = await fallbackStock(month.start, month.end);
      opening = fallback.opening; closing = fallback.closing; source = fallback.source;
      warnings.push(`${month.month}: exact Tally P&L stock is unavailable; ${source === 'uploaded' ? 'uploaded stock' : 'calculated stock'} is shown.`);
    } else { opening = 0; closing = 0; source = 'unavailable'; }
    Object.assign(data[i], { opening_stock: opening, closing_stock: -closing, stock_source: source, has_activity: active.has(i) });
    reportFields.forEach(key => { data[i][key] = round(data[i][key]); });
    const financial = financials.get(month.month);
    const exactFinancial = financial?.from === month.start && financial.to === month.end &&
      tallyFinancialFields.every(key => financial[key] != null && Number.isFinite(Number(financial[key])));
    data[i].financial_source = exactFinancial ? 'tally_pl_report' : 'voucher_export_fallback';
    if (exactFinancial) {
      for (const key of tallyFinancialFields) {
        differences[key][i] = round(Number(financial[key]) - data[i][key]);
        data[i][key] = Number(financial[key]);
      }
    } else if (active.has(i)) {
      warnings.push(`${month.month}: exact Tally P&L financial totals are unavailable; totals use exported vouchers.`);
    }
    finishPL(data[i]);
  }
  const labels = months.map(m => new Date(m.month + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }) + '-' + m.month.slice(2, 4));
  const ledgerSections = Object.fromEntries(reportFields.map(key => [key, { labels, rows: [...sections[key].values()], totals: data.map(row => row[key]) }]));
  for (const key of tallyFinancialFields) {
    if (differences[key].some(value => value !== 0)) {
      ledgerSections[key].rows.push({ ledger: 'Difference to saved Tally P&L total', amounts: differences[key] });
    }
  }
  for (const key of ['opening_stock', 'closing_stock']) {
    ledgerSections[key] = { labels, rows: [{ ledger: 'Period stock total (item-level P&L valuation not exported)', amounts: data.map(row => row[key]) }], totals: data.map(row => row[key]) };
  }
  return { months: months.map(m => m.month + '-01'), labels, data, warnings, tax_is_estimate: true, sections: ledgerSections };
}

export function totalPLReport(report) {
  const rows = report.data.filter(row => row.has_activity || row.stock_source === 'tally_pl' || row.financial_source === 'tally_pl_report');
  const exact = rows.filter(row => row.financial_source === 'tally_pl_report').length;
  const total = Object.fromEntries([...fields, 'freight_charges', 'depreciation', 'interest'].map(key => [key, round(rows.reduce((sum, row) => sum + row[key], 0))]));
  total.opening_stock = rows[0]?.opening_stock || 0;
  total.closing_stock = rows.at(-1)?.closing_stock || 0;
  finishPL(total);
  total.tax = round(rows.reduce((sum, row) => sum + row.tax, 0));
  total.pat = round(total.pbt - total.tax);
  const tally_financial_source = exact === 0 ? 'voucher_export_fallback' : exact === rows.length ? 'tally_pl_report' : 'mixed';
  return { ...total, tally_financial_source, warnings: report.warnings, tax_is_estimate: true };
}
