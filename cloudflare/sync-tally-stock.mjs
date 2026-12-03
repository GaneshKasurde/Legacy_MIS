import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const config = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')).tally;
const tallyDate = value => {
  const [year, month, day] = value.split('-');
  return `${Number(day)}-${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(month)-1]}-${year}`;
};
const from = tallyDate(config.fromdate);
const todayInIndia = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(part => [part.type, part.value]));
const periodTo = process.argv[2] || `${todayInIndia.year}-${todayInIndia.month}-${todayInIndia.day}`;
if (!/^\d{4}-\d{2}-\d{2}$/.test(periodTo)) throw new Error('Expected an end date in YYYY-MM-DD form');
const to = tallyDate(periodTo);
const company = config.company.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const xml = `<?xml version="1.0" encoding="utf-8"?><ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>StockValues</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>XML (Data Interchange)</SVEXPORTFORMAT><SVFROMDATE>${from}</SVFROMDATE><SVTODATE>${to}</SVTODATE><SVCURRENTCOMPANY>${company}</SVCURRENTCOMPANY></STATICVARIABLES><TDL><TDLMESSAGE><REPORT NAME="StockValues"><FORMS>StockForm</FORMS></REPORT><FORM NAME="StockForm"><PARTS>StockPart</PARTS><XMLTAG>DATA</XMLTAG></FORM><PART NAME="StockPart"><LINES>StockLine</LINES><REPEAT>StockLine : StockItems</REPEAT><SCROLLED>Vertical</SCROLLED></PART><LINE NAME="StockLine"><FIELDS>ItemName,ItemParent,ItemOpening,ItemClosing</FIELDS></LINE><FIELD NAME="ItemName"><SET>$Name</SET><XMLTAG>ITEM</XMLTAG></FIELD><FIELD NAME="ItemParent"><SET>$Parent</SET><XMLTAG>PARENT</XMLTAG></FIELD><FIELD NAME="ItemOpening"><SET>$$StringFindAndReplace:(if $$IsDebit:$OpeningValue then -$$NumValue:$OpeningValue else $$NumValue:$OpeningValue):"(-)":"-"</SET><XMLTAG>OPENING</XMLTAG></FIELD><FIELD NAME="ItemClosing"><SET>$$StringFindAndReplace:(if $$IsDebit:$ClosingValue then -$$NumValue:$ClosingValue else $$NumValue:$ClosingValue):"(-)":"-"</SET><XMLTAG>CLOSING</XMLTAG></FIELD><COLLECTION NAME="StockItems"><TYPE>StockItem</TYPE><FETCH>Name,Parent,OpeningValue,ClosingValue</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
const response = await fetch(`http://${config.server}:${config.port}`, {
  method: 'POST', headers: { 'Content-Type': 'text/xml;charset=utf-8' }, body: xml,
  signal: AbortSignal.timeout(30000),
});
const body = await response.text();
if (!response.ok) throw new Error(`Tally HTTP ${response.status}`);
const decode = value => value.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
const parseRows = text => [...text.matchAll(/<ITEM>([\s\S]*?)<\/ITEM>\s*<PARENT>([\s\S]*?)<\/PARENT>\s*<OPENING>([\s\S]*?)<\/OPENING>\s*<CLOSING>([\s\S]*?)<\/CLOSING>/g)]
  .map(match => ({ name: decode(match[1]), parent: decode(match[2]), opening: Number(match[3]), closing: Number(match[4]) }));
const rows = parseRows(body);
const companyProbe = '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Function</TYPE><ID>$$CurrentCompany</ID></HEADER></ENVELOPE>';
const probeResponse = await fetch(`http://${config.server}:${config.port}`, { method: 'POST', headers: { 'Content-Type': 'text/xml;charset=utf-8' }, body: companyProbe, signal: AbortSignal.timeout(10000) });
const probeBody = await probeResponse.text();
const currentCompany = decode(probeBody.match(/<RESULT[^>]*>(.*?)<\/RESULT>/)?.[1] || '');
if (currentCompany !== config.company) throw new Error(`Open the configured company in Tally: ${config.company}`);
const groupResponse = await fetch(`http://${config.server}:${config.port}`, { method: 'POST', headers: { 'Content-Type': 'text/xml;charset=utf-8' }, body: xml.replace('<TYPE>StockItem</TYPE>', '<TYPE>StockGroup</TYPE>'), signal: AbortSignal.timeout(30000) });
const groupBody = await groupResponse.text();
const groups = parseRows(groupBody);
if (rows.length === 0 || groups.length === 0 || rows.some(row => !row.name || !Number.isFinite(row.opening) || !Number.isFinite(row.closing))) {
  throw new Error('Tally returned incomplete stock data; D1 was not changed');
}
const parents = new Map(groups.map(group => [group.name, group.parent]));
const belongsTo = (parent, scope) => {
  const seen = new Set();
  while (parent && !seen.has(parent)) {
    if (parent === scope) return true;
    seen.add(parent);
    parent = parents.get(parent);
  }
  return false;
};
const cents = value => Math.round((value + Number.EPSILON) * 100) / 100;
const scopes = ['All', 'Vehicles', 'Accessories'].map(scope => {
  const items = scope === 'All' ? rows : rows.filter(row => belongsTo(row.parent, scope));
  return { scope, item_count: items.length, opening_items: items.filter(row => row.opening !== 0).length,
    opening_value: cents(-items.reduce((sum, row) => sum + row.opening, 0)),
    closing_value: cents(-items.reduce((sum, row) => sum + row.closing, 0)) };
});
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
const table = 'legacy_automotive__tally_stock_snapshot';
const output = [
  `CREATE TABLE IF NOT EXISTS "${table}" (scope TEXT PRIMARY KEY, company TEXT NOT NULL, period_from TEXT NOT NULL, period_to TEXT NOT NULL, opening_value REAL NOT NULL, closing_value REAL NOT NULL, item_count INTEGER NOT NULL, opening_items INTEGER NOT NULL, synced_at TEXT NOT NULL);`,
  ...scopes.map(row => `INSERT INTO "${table}" (scope,company,period_from,period_to,opening_value,closing_value,item_count,opening_items,synced_at) VALUES (${quote(row.scope)},${quote(config.company)},${quote(config.fromdate)},${quote(periodTo)},${row.opening_value},${row.closing_value},${row.item_count},${row.opening_items},${quote(new Date().toISOString())}) ON CONFLICT(scope) DO UPDATE SET company=excluded.company,period_from=excluded.period_from,period_to=excluded.period_to,opening_value=excluded.opening_value,closing_value=excluded.closing_value,item_count=excluded.item_count,opening_items=excluded.opening_items,synced_at=excluded.synced_at;`),
].join('\n');
const sqlPath = fileURLToPath(new URL('./.migration/tally-stock-snapshot.sql', import.meta.url));
fs.mkdirSync(path.dirname(sqlPath), { recursive: true });
fs.writeFileSync(sqlPath, output);
console.log({ company: currentCompany, periodFrom: config.fromdate, periodTo, scopes, sqlFile: sqlPath });
