const express = require('express');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { execSync, spawn } = require('child_process');
const mysql = require('mysql2/promise');

const app = express();
app.use(express.json({ limit: '100mb' }));

let baseDir = __dirname;
if (process.pkg) baseDir = path.dirname(process.execPath);

function getDistDir() {
    if (process.resourcesPath) return path.join(process.resourcesPath, 'app', 'dist');
    if (process.pkg) return path.join(baseDir, 'dist');
    return path.join(__dirname, '..', 'dist');
}

function getSpawnEnv() {
    let env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    if (process.resourcesPath) {
        env.NODE_PATH = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules');
    }
    return env;
}

function findConfig() {
    let dirs = [baseDir, path.join(__dirname, '..'), process.cwd(), path.join(__dirname, '..', '..')];
    for (let d of dirs) {
        let f = path.join(d, 'config.json');
        if (fs.existsSync(f)) return f;
    }
    return path.join(baseDir, 'config.json');
}

function readConfig() {
    try {
        let cfg = JSON.parse(fs.readFileSync(findConfig(), 'utf8'));
        if (cfg.database && cfg.database.server) cfg.database.server = String(cfg.database.server).trim().replace(/^mysq1/i, 'mysql');
        return cfg;
    }
    catch { return { database: {}, tally: {} }; }
}

function detectMonth(dateStr) {
    if (!dateStr) return null;
    if (dateStr instanceof Date && !isNaN(dateStr)) {
        return dateStr.getFullYear() + '-' + String(dateStr.getMonth() + 1).padStart(2, '0');
    }
    let s = String(dateStr).trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[1] + '-' + m[2];
    m = s.match(/^(\d{2})[\/-](\d{2})[\/-](\d{4})$/);
    if (m) return m[3] + '-' + m[2];
    m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m) return m[1] + '-' + m[2];
    return null;
}

function normInv(s) { return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+/, ''); }

function parseExcelDate(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'number' && v > 1000) {
        let s = v > 59 ? v - 1 : v;
        let d = new Date(1899, 11, 30);
        d.setDate(d.getDate() + Math.floor(s));
        return String(d.getDate()).padStart(2,'0') + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + d.getFullYear();
    }
    if (typeof v === 'string' && /^\d{5,}$/.test(v.trim())) {
        let num = parseInt(v.trim(), 10);
        let s = num > 59 ? num - 1 : num;
        let d = new Date(1899, 11, 30);
        d.setDate(d.getDate() + Math.floor(s));
        return String(d.getDate()).padStart(2,'0') + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + d.getFullYear();
    }
    if (v instanceof Date && !isNaN(v)) {
        return String(v.getDate()).padStart(2,'0') + '-' + String(v.getMonth()+1).padStart(2,'0') + '-' + v.getFullYear();
    }
    return String(v).trim();
}

function writeConfig(cfg) {
    fs.writeFileSync(findConfig(), JSON.stringify(cfg, null, 2), 'utf8');
}

const VIEW_SQL = `CREATE OR REPLACE VIEW vw_invoice_summary AS
WITH inv AS (
  SELECT v.guid,
    CASE WHEN v.voucher_type = 'Sales' THEN v.voucher_number
      WHEN v.voucher_type LIKE 'Journal%' OR v.voucher_type LIKE 'Purchase%' THEN
        CASE WHEN v.reference_number IS NOT NULL AND v.reference_number != ''
          THEN v.reference_number ELSE v.voucher_number END
      ELSE v.voucher_number END AS invoice,
    v.date, v.voucher_type, v.party_name,
    SUM(CASE WHEN a.amount > 0 THEN a.amount ELSE 0 END) AS invoice_total,
    SUM(CASE WHEN l2.gst_duty_head LIKE '%CGST%' OR ((l2.gst_duty_head IS NULL OR l2.gst_duty_head = '') AND a.ledger LIKE '%CGST%' AND (l2.parent LIKE '%CGST%' OR (l2.parent = 'RCM' AND a.amount > 0))) THEN ABS(a.amount) ELSE 0 END) AS cgst,
    SUM(CASE WHEN l2.gst_duty_head LIKE '%SGST%' OR ((l2.gst_duty_head IS NULL OR l2.gst_duty_head = '') AND a.ledger LIKE '%SGST%' AND (l2.parent LIKE '%SGST%' OR (l2.parent = 'RCM' AND a.amount > 0))) THEN ABS(a.amount) ELSE 0 END) AS sgst,
    SUM(CASE WHEN l2.gst_duty_head LIKE '%IGST%' OR ((l2.gst_duty_head IS NULL OR l2.gst_duty_head = '') AND a.ledger LIKE '%IGST%' AND (l2.parent LIKE '%IGST%' OR (l2.parent = 'RCM' AND a.amount > 0))) THEN ABS(a.amount) ELSE 0 END) AS igst,
    SUM(CASE WHEN a.ledger LIKE '%Discount%'
      OR a.ledger LIKE '%TDS%'
      OR a.ledger LIKE '%TCS%'
      OR a.ledger LIKE '%Rebate%'
      OR a.ledger LIKE '%Allowance%'
      OR a.ledger LIKE '%Commission%'
      OR a.ledger LIKE '%Cashback%'
      OR l2.parent LIKE '%Discount%'
      OR l2.parent LIKE '%TDS%'
      OR l2.parent LIKE '%TCS%'
    THEN ABS(a.amount) ELSE 0 END) AS discount,
    SUM(CASE WHEN a.amount != 0
      AND NOT (l2.gst_duty_head LIKE '%CGST%' OR ((l2.gst_duty_head IS NULL OR l2.gst_duty_head = '') AND a.ledger LIKE '%CGST%' AND (l2.parent LIKE '%CGST%' OR l2.parent = 'RCM')))
      AND NOT (l2.gst_duty_head LIKE '%SGST%' OR ((l2.gst_duty_head IS NULL OR l2.gst_duty_head = '') AND a.ledger LIKE '%SGST%' AND (l2.parent LIKE '%SGST%' OR l2.parent = 'RCM')))
      AND NOT (l2.gst_duty_head LIKE '%IGST%' OR ((l2.gst_duty_head IS NULL OR l2.gst_duty_head = '') AND a.ledger LIKE '%IGST%' AND (l2.parent LIKE '%IGST%' OR l2.parent = 'RCM')))
      AND a.ledger NOT LIKE '%Discount%'
      AND a.ledger NOT LIKE '%TDS%'
      AND a.ledger NOT LIKE '%TCS%'
      AND a.ledger NOT LIKE '%Rebate%'
      AND a.ledger NOT LIKE '%Allowance%'
      AND a.ledger NOT LIKE '%Commission%'
      AND a.ledger NOT LIKE '%Cashback%'
      AND l2.parent IS NOT NULL
      AND l2.parent NOT LIKE '%Purchase%'
      AND l2.parent NOT LIKE '%Sales%'
      AND l2.parent NOT LIKE '%Creditor%'
      AND l2.parent NOT LIKE '%Debtor%'
      AND l2.parent NOT LIKE '%Duties%'
      AND l2.parent NOT LIKE '%Tax%'
      AND l2.parent NOT LIKE '%Discount%'
      AND l2.parent NOT LIKE '%Rebate%'
      AND l2.parent NOT LIKE '%Allowance%'
      AND l2.parent NOT IN ('Sales Accounts')
    THEN ABS(a.amount) ELSE 0 END) AS other_charges
  FROM trn_voucher v
  JOIN trn_accounting a ON v.guid = a.guid
  LEFT JOIN mst_ledger l2 ON a.ledger = l2.name
  GROUP BY v.guid, v.voucher_number, v.reference_number, v.date, v.voucher_type, v.party_name
)
SELECT i.guid, i.invoice, i.date, i.voucher_type, i.party_name AS ledger,
  COALESCE(l.gstn, '') AS gstin_number,
  ROUND(i.invoice_total, 2) AS amount,
  ROUND(i.invoice_total - i.cgst - i.sgst - i.igst - CASE WHEN i.cgst + i.sgst + i.igst > 0 AND i.voucher_type NOT LIKE 'Journal%' THEN i.other_charges ELSE 0 END, 2) AS taxable_amount,
  ROUND(i.cgst, 2) AS cgst, ROUND(i.sgst, 2) AS sgst, ROUND(i.igst, 2) AS igst,
  CASE WHEN (i.invoice_total - i.cgst - i.sgst - i.igst - CASE WHEN i.cgst + i.sgst + i.igst > 0 AND i.voucher_type NOT LIKE 'Journal%' THEN i.other_charges ELSE 0 END) > 0
    THEN ROUND(i.cgst / NULLIF(i.invoice_total - i.cgst - i.sgst - i.igst - CASE WHEN i.cgst + i.sgst + i.igst > 0 AND i.voucher_type NOT LIKE 'Journal%' THEN i.other_charges ELSE 0 END, 0) * 100, 2) ELSE 0 END AS cgst_rate,
  CASE WHEN (i.invoice_total - i.cgst - i.sgst - i.igst - CASE WHEN i.cgst + i.sgst + i.igst > 0 AND i.voucher_type NOT LIKE 'Journal%' THEN i.other_charges ELSE 0 END) > 0
    THEN ROUND(i.sgst / NULLIF(i.invoice_total - i.cgst - i.sgst - i.igst - CASE WHEN i.cgst + i.sgst + i.igst > 0 AND i.voucher_type NOT LIKE 'Journal%' THEN i.other_charges ELSE 0 END, 0) * 100, 2) ELSE 0 END AS sgst_rate,
  ROUND(i.discount + i.other_charges, 2) AS discount,
  ROUND(i.invoice_total, 2) AS total
FROM inv i
LEFT JOIN mst_ledger l ON i.party_name = l.name`;

let pool;
let dbSchema;
async function getPool() {
    if (pool) return pool;
    try {
        let cfg = readConfig().database;
        if (dbSchema) cfg.schema = dbSchema;
        pool = mysql.createPool({
            host: cfg.server, port: cfg.port, database: cfg.schema,
            user: cfg.username, password: cfg.password,
            waitForConnections: true, connectionLimit: 5, connectTimeout: 5000
        });
        await pool.query('SELECT 1');
        try { await pool.query(VIEW_SQL); } catch (e) { console.error('View error:', e.message); }
    } catch {
        pool = null;
        try {
            let cfg = readConfig().database;
            let tmp = mysql.createPool({ host: cfg.server, port: cfg.port, user: cfg.username, password: cfg.password, connectionLimit: 2, connectTimeout: 5000 });
            let [candidates] = await tmp.query("SELECT TABLE_SCHEMA s FROM information_schema.TABLES WHERE TABLE_NAME = 'trn_voucher' AND TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')");
            let best = { s: '', cnt: 0 };
            for (let c of candidates) {
                try { let [r] = await tmp.query('SELECT COUNT(*) c FROM `' + c.s + '`.`trn_voucher`'); if (r[0].c > best.cnt) { best = { s: c.s, cnt: r[0].c }; } } catch {}
            }
            await tmp.end();
            if (best.s) {
                dbSchema = best.s;
                cfg.schema = dbSchema;
                pool = mysql.createPool({
                    host: cfg.server, port: cfg.port, database: cfg.schema,
                    user: cfg.username, password: cfg.password,
                    waitForConnections: true, connectionLimit: 5, connectTimeout: 5000
                });
                await pool.query('SELECT 1');
                try { await pool.query(VIEW_SQL); } catch (e) { console.error('View error:', e.message); }
            }
        } catch { pool = null; }
    }
    return pool;
}

async function setActiveDatabase(schemaName) {
    if (pool) { try { await pool.end(); } catch {} pool = null; }
    dbSchema = schemaName;
    let cfg = readConfig().database;
    cfg.schema = schemaName;
    try {
        pool = mysql.createPool({
            host: cfg.server, port: cfg.port, database: cfg.schema,
            user: cfg.username, password: cfg.password,
            waitForConnections: true, connectionLimit: 5, connectTimeout: 5000
        });
        await pool.query('SELECT 1');
        try { await pool.query(VIEW_SQL); } catch (e) { console.error('View error:', e.message); }
        return true;
    } catch (e) { pool = null; return false; }
}

async function query(sql) {
    let p = await getPool();
    if (!p) return { data: [] };
    try { let [rows] = await p.query(sql); return { data: Array.isArray(rows) ? rows : [] }; }
    catch { return { data: [] }; }
}

// ===== Tally XML connection test =====
function postTallyXML(host, port, xml) {
    return new Promise((resolve, reject) => {
        let req = http.request({
            hostname: host, port, path: '', method: 'POST',
            headers: { 'Content-Length': Buffer.byteLength(xml, 'utf16le'), 'Content-Type': 'text/xml;charset=utf-16' },
            timeout: 8000
        }, (res) => {
            let data = '';
            res.setEncoding('utf16le').on('data', c => data += c.toString()).on('end', () => resolve(data));
        });
        req.on('error', e => reject(e));
        req.on('timeout', () => { req.destroy(); reject(new Error('Connection timed out')); });
        req.write(xml, 'utf16le');
        req.end();
    });
}

app.get('/api/debug-tally', async (req, res) => {
    let cfg = readConfig();
    let host = (req.query.host || cfg.tally?.server || 'localhost');
    let port = parseInt(req.query.port || cfg.tally?.port || 9000);
    let xml = '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>TallyDatabaseLoaderColl</ID></HEADER><BODY><DESC><TDL><TDLMESSAGE><COLLECTION NAME="TallyDatabaseLoaderColl"><TYPE>Company</TYPE><FETCH>Name,BooksFrom,AltMstId,AltVchId</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>';
    try {
        let response = await postTallyXML(host, port, xml);
        res.set('Content-Type', 'text/plain');
        if (response && response.length > 0) {
            res.send(response.substring(0, 10000));
        } else {
            res.send('Tally returned empty response (length: ' + (response ? response.length : 0) + ')');
        }
    } catch (e) {
        res.send('Error connecting to Tally at ' + host + ':' + port + ': ' + e.message);
    }
});

app.post('/api/test-tally', async (req, res) => {
    let { host = 'localhost', port = 9000 } = req.body || {};
    let xml = '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>TallyDatabaseLoaderColl</ID></HEADER><BODY><DESC><TDL><TDLMESSAGE><COLLECTION NAME="TallyDatabaseLoaderColl"><TYPE>Company</TYPE><FETCH>Name,BooksFrom,AltMstId,AltVchId</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>';
    try {
        let response = await postTallyXML(host, parseInt(port) || 9000, xml);
        let companies = [];
        if (response && response.length > 50) {
            let blockPattern = /<COMPANY[^>]*>([\s\S]*?)<\/COMPANY>/gi;
            let dm;
            while ((dm = blockPattern.exec(response)) !== null) {
                let block = dm[1];
                let nm = block.match(/<(?:NAME|name)>([^<]+)<\/(?:NAME|name)>/);
                if (nm) {
                    let name = nm[1].trim();
                    if (name && !companies.some(c => c.name === name) && name.length < 200) {
                        let bf = block.match(/<BOOKSFROM>([^<]+)<\/BOOKSFROM>/i);
                        let booksFrom = bf ? bf[1].trim() : '';
                        if (/^\d{8}$/.test(booksFrom)) booksFrom = booksFrom.substring(0,4) + '-' + booksFrom.substring(4,6) + '-' + booksFrom.substring(6,8);
                        companies.push({ name, booksFrom });
                    }
                }
            }
            if (companies.length === 0) {
                let patterns = [
                    /<(?:DISPLAYNAME|displayname)>([^<]+)<\/(?:DISPLAYNAME|displayname)>/gi,
                    /<NAME\s[^>]*>([^<]+)<\/NAME>/gi,
                    /<NAME>([^<]+)<\/NAME>/gi,
                    /<COMPANY\s+NAME="([^"]+)"/gi
                ];
                for (let nameRe of patterns) {
                    let m;
                    while ((m = nameRe.exec(response)) !== null) {
                        let name = m[1].trim();
                        if (name && !companies.some(c => c.name === name) && name.length < 200) companies.push({ name, booksFrom: '' });
                    }
                    nameRe.lastIndex = 0;
                }
            }
        } else {
            return res.json({ success: false, response_length: response ? response.length : 0, raw_preview: response ? response.substring(0, 1500) : '', error: 'Tally returned an empty or invalid response. Ensure a company is open in Tally.' });
        }
        if (!companies.length) return res.json({ success: false, companies: [], raw_preview: response.substring(0, 1500), error: 'Could not find any companies in Tally response.' });
        let cfg = readConfig();
        cfg.tally = cfg.tally || {};
        cfg.tally.server = host;
        cfg.tally.port = parseInt(port) || 9000;
        writeConfig(cfg);
        res.json({ success: true, companies });
    } catch (e) {
        res.json({ success: false, error: 'Unable to connect to Tally at ' + host + ':' + port + '. Ensure Tally Prime is running and XML port is enabled.' });
    }
});

// ===== Scan / Sync =====
app.post('/api/scan', async (req, res) => {
    let logLines = [];
    try {
        let { companyName, fromDate, toDate } = req.body || {};
        if (companyName) {
            let dbName = companyName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').substring(0, 64);
            if (!dbName) dbName = 'tally_workspace';
            let cfg = readConfig();
            let tmp = mysql.createPool({ host: cfg.database.server, port: cfg.database.port || 3306, user: cfg.database.username, password: cfg.database.password, connectionLimit: 2, connectTimeout: 5000 });
            await tmp.query('CREATE DATABASE IF NOT EXISTS `' + dbName + '`');
            await tmp.end();
            cfg.database.schema = dbName;
            cfg.tally = cfg.tally || {};
            cfg.tally.company = companyName;
            if (fromDate) cfg.tally.fromdate = fromDate;
            if (toDate) cfg.tally.todate = toDate;
            writeConfig(cfg);
            dbSchema = dbName;
            if (pool) { try { await pool.end(); } catch {} pool = null; }
        }
        let distDir = getDistDir();
        let sn = 'sync' + '.cjs';
        let args = [];
        let cp = spawn(process.execPath, [path.join(distDir, sn), ...args], { cwd: path.dirname(distDir), env: getSpawnEnv() });
        cp.stdout.on('data', d => { let s = d.toString().trim(); if (s) logLines.push(s); });
        cp.stderr.on('data', d => { let s = d.toString().trim(); if (s) logLines.push('[ERR] ' + s); });
        await new Promise((resolve, reject) => { cp.on('close', code => code === 0 ? resolve() : reject('Sync exited with code ' + code + '. Log:\n' + logLines.join('\n'))); });
        // Force pool reconnection to discover the newly created/updated database
        if (pool) { try { await pool.end(); } catch {} pool = null; }
        if (!companyName) dbSchema = null;
        let p = await getPool();
        if (p) await p.query("INSERT INTO config (name, value) VALUES ('Last Sync', NOW()) ON DUPLICATE KEY UPDATE value = NOW()");
        res.json({ success: true, log: logLines, database: dbSchema });
    } catch (err) { res.json({ success: false, error: String(err), log: logLines }); }
});

app.post('/api/scan-all', async (req, res) => {
    try {
        let { companies, fromDate, toDate } = req.body || {};
        if (!companies || !companies.length) return res.json({ success: false, error: 'No companies provided' });
        let distDir = getDistDir();
        let sn = 'sync' + '.cjs';
        let results = [];
        for (let companyName of companies) {
            let dbName = companyName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').substring(0, 64);
            if (!dbName) dbName = 'tally_workspace';
            let cfg = readConfig();
            let tmp = mysql.createPool({ host: cfg.database.server, port: cfg.database.port || 3306, user: cfg.database.username, password: cfg.database.password, connectionLimit: 2, connectTimeout: 5000 });
            await tmp.query('CREATE DATABASE IF NOT EXISTS `' + dbName + '`');
            await tmp.end();
            cfg.database.schema = dbName;
            cfg.tally = cfg.tally || {};
            cfg.tally.company = companyName;
            if (fromDate) cfg.tally.fromdate = fromDate;
            if (toDate) cfg.tally.todate = toDate;
            writeConfig(cfg);
            dbSchema = dbName;
            if (pool) { try { await pool.end(); } catch {} pool = null; }
            let cp = spawn(process.execPath, [path.join(distDir, sn), '--tally-company', companyName], { cwd: path.dirname(distDir), env: getSpawnEnv() });
            let logLines = [];
            cp.stdout.on('data', d => { let s = d.toString().trim(); if (s) logLines.push(s); });
            cp.stderr.on('data', d => { let s = d.toString().trim(); if (s) logLines.push('[ERR] ' + s); });
            try {
                await new Promise((resolve, reject) => { cp.on('close', code => code === 0 ? resolve() : reject('Sync exited with code ' + code)); });
                results.push({ company: companyName, database: dbName, log: logLines });
            } catch (e) {
                results.push({ company: companyName, database: dbName, log: logLines, error: String(e) });
            }
        }
        if (pool) { try { await pool.end(); } catch {} pool = null; }
        if (results.length) dbSchema = results[results.length - 1].database;
        let p = await getPool();
        if (p) await p.query("INSERT INTO config (name, value) VALUES ('Last Sync', NOW()) ON DUPLICATE KEY UPDATE value = NOW()");
        res.json({ success: true, results, database: dbSchema });
    } catch (err) { res.json({ success: false, error: String(err) }); }
});

// ===== Database endpoints =====
app.get('/api/databases', async (req, res) => {
    let cfg = readConfig().database;
    let tmp;
    try {
        tmp = mysql.createPool({ host: cfg.server, port: cfg.port, user: cfg.username, password: cfg.password, connectionLimit: 2, connectTimeout: 5000 });
        await tmp.query('SELECT 1');
    } catch { return res.json({ databases: [], active: dbSchema || '' }); }
    try {
        let [candidates] = await tmp.query("SELECT TABLE_SCHEMA s FROM information_schema.TABLES WHERE TABLE_NAME = 'trn_voucher' AND TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')");
        let result = [];
        for (let c of candidates) {
            try { let [r] = await tmp.query('SELECT COUNT(*) c FROM `' + c.s + '`.`trn_voucher`'); result.push({ name: c.s, count: r[0].c }); } catch {}
        }
        await tmp.end();
        res.json({ databases: result.sort((a, b) => b.count - a.count), active: dbSchema || '' });
    } catch (e) { await tmp.end().catch(()=>{}); res.json({ databases: [], active: dbSchema || '' }); }
});

app.post('/api/select-database', async (req, res) => {
    let name = req.body.database;
    if (!name) return res.status(400).json({ error: 'database name required' });
    let ok = await setActiveDatabase(name);
    if (ok) res.json({ success: true, database: dbSchema });
    else res.status(500).json({ error: 'Failed to connect to ' + name });
});

app.get('/api/status', async (req, res) => {
    let r = await query('SELECT COUNT(*) cnt FROM trn_voucher');
    let voucherCount = r.data[0]?.cnt || 0;
    r = await query('SELECT COUNT(*) cnt FROM trn_accounting');
    let accountingCount = r.data[0]?.cnt || 0;
    r = await query('SELECT COUNT(*) cnt FROM trn_inventory');
    let inventoryCount = r.data[0]?.cnt || 0;
    r = await query("SELECT value FROM config WHERE name = 'Last Sync'");
    let lastSync = r.data[0]?.value || 'Never';
    r = await query('SELECT COUNT(*) cnt FROM trn_accounting WHERE cgst_amount > 0');
    let gstRows = r.data[0]?.cnt || 0;
    res.json({ database: dbSchema || '?', lastSync, voucherCount, accountingCount, inventoryCount, gstRows });
});

app.get('/api/invoices', async (req, res) => {
    try {
        let { type, search, month, page = 1, limit = 50 } = req.query;
        let where = [];
        if (type) where.push(`voucher_type = '${type.replace(/'/g, "''")}'`);
        if (search) where.push(`(ledger LIKE '%${search.replace(/'/g, "''")}%' OR invoice LIKE '%${search.replace(/'/g, "''")}%')`);
        if (month) {
            let months = month.split(',').filter(Boolean);
            if (months.length) where.push(`DATE_FORMAT(date, '%b') IN (${months.map(m => "'" + m.trim().replace(/'/g, "''") + "'").join(',')})`);
        }
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let off = (parseInt(page) - 1) * parseInt(limit);
        let r = await query(`SELECT * FROM vw_invoice_summary ${w} ORDER BY date DESC LIMIT ${parseInt(limit)} OFFSET ${off}`);
        let c = await query(`SELECT COUNT(*) cnt FROM vw_invoice_summary ${w}`);
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/types', async (req, res) => {
    let r = await query('SELECT DISTINCT voucher_type vt FROM vw_invoice_summary ORDER BY vt');
    res.json(r.data.map(x => x.vt));
});

// ===== Export =====
app.get('/api/export', async (req, res) => {
    let fmt = req.query.format || 'csv';
    try {
        let r = await query('SELECT * FROM vw_invoice_summary ORDER BY date DESC');
        if (fmt === 'json') {
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Content-Disposition', 'attachment; filename="tally_export.json"');
            res.send(JSON.stringify(r.data, null, 2));
        } else {
            if (!r.data.length) { res.setHeader('Content-Type', 'text/csv'); res.send('No data'); return; }
            let cols = Object.keys(r.data[0]);
            let csv = cols.join(',') + '\n' + r.data.map(row => cols.map(c => {
                let v = row[c] ?? '';
                return typeof v === 'string' && (v.includes(',') || v.includes('"')) ? '"' + v.replace(/"/g, '""') + '"' : v;
            }).join(',')).join('\n');
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', 'attachment; filename="tally_export.csv"');
            res.send(csv);
        }
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ===== Comprehensive data endpoints =====
function quote(s) { return "'" + (s+'').replace(/'/g, "''") + "'"; }
function qlike(s) { return "'%" + (s+'').replace(/'/g, "''") + "%'"; }
function daysDiff(a, b) {
    if (!a || !b) return 9999;
    let toDate = v => {
        if (v instanceof Date) return v;
        let m = typeof v === 'string' ? v.match(/^(\d{2})-(\d{2})-(\d{4})$/) : null;
        return m ? new Date(+m[3], +m[2]-1, +m[1]) : new Date(v);
    };
    let da = toDate(a), db = toDate(b);
    return Math.round(Math.abs(da - db) / 86400000);
}
function normInvRelaxed(s) {
    return normInv(s).replace(/(^|\D)0+(\d+)/g, '$1$2');
}
function toISODate(d) {
    if (!d) return '';
    if (d instanceof Date) return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
    let s = String(d).trim();
    let m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (m) return m[3] + '-' + m[2] + '-' + m[1];
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return s.substring(0, 10);
    return s;
}

function partyMatch(excelParty, tallyLedger) {
    let norm = (s) => s.toLowerCase()
        .replace(/^m\/?s\.?\s*/i, '')
        .replace(/\(.*?\)/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\band\b/g, '')
        .replace(/\b(pvt|private)\b/g, 'pvt')
        .replace(/\b(ltd|limited)\b/g, 'ltd')
        .replace(/\b(inc|incorporated)\b/g, 'inc')
        .replace(/\b(corp|corporation)\b/g, 'corp')
        .replace(/\b(co|company)\b/g, 'co')
        .replace(/\s+/g, ' ')
        .trim();
    let a = norm(excelParty || '');
    let b = norm(tallyLedger || '');
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.includes(b) || b.includes(a)) return true;
    let wa = a.split(/\s+/).filter(w => w.length > 1);
    let wb = b.split(/\s+/).filter(w => w.length > 1);
    if (!wa.length || !wb.length) return false;
    let common = wa.filter(w => wb.includes(w)).length;
    return common / Math.max(wa.length, wb.length) >= 0.5;
}

app.get('/api/vouchers', async (req, res) => {
    try {
        let { type, search, page=1, limit=50, from, to } = req.query;
        let where = [];
        if (type) where.push('voucher_type = ' + quote(type));
        if (search) where.push('(voucher_number LIKE ' + qlike(search) + ' OR party_name LIKE ' + qlike(search) + ' OR narration LIKE ' + qlike(search) + ')');
        if (from) where.push('date >= ' + quote(from));
        if (to) where.push('date <= ' + quote(to));
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let off = (parseInt(page)-1) * parseInt(limit);
        let r = await query('SELECT v.*, (SELECT SUM(IF(a2.amount>0,a2.amount,0)) FROM trn_accounting a2 WHERE a2.guid=v.guid) debit_total, (SELECT SUM(IF(a2.amount<0,ABS(a2.amount),0)) FROM trn_accounting a2 WHERE a2.guid=v.guid) credit_total FROM trn_voucher v ' + w + ' ORDER BY v.date DESC, v.guid LIMIT ' + parseInt(limit) + ' OFFSET ' + off);
        let c = await query('SELECT COUNT(*) cnt FROM trn_voucher v ' + w);
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/voucher-types', async (req, res) => {
    let r = await query('SELECT DISTINCT voucher_type vt FROM trn_voucher ORDER BY vt');
    res.json(r.data.map(x => x.vt));
});

app.get('/api/voucher-detail', async (req, res) => {
    try {
        let guid = req.query.guid;
        if (!guid) return res.json({ accounting: [], inventory: [] });
        let a = await query("SELECT ledger, amount, cgst_amount, sgst_amount, igst_amount FROM trn_accounting WHERE guid = " + quote(guid) + " ORDER BY ABS(amount) DESC");
        let i = await query("SELECT item, quantity, rate, amount, cgst_amount, sgst_amount, igst_amount FROM trn_inventory WHERE guid = " + quote(guid) + " ORDER BY item");
        let b = await query("SELECT ledger, name, amount, billtype FROM trn_bill WHERE guid = " + quote(guid));
        res.json({ accounting: a.data, inventory: i.data, bills: b.data });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/ledgers', async (req, res) => {
    try {
        let { search, group } = req.query;
        let where = [];
        if (search) where.push('(l.name LIKE ' + qlike(search) + ' OR l.parent LIKE ' + qlike(search) + ')');
        if (group) where.push('l.parent = ' + quote(group));
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let r = await query('SELECT l.*, IFNULL(g.sort_position,99) sort_pos FROM mst_ledger l LEFT JOIN mst_group g ON l.parent = g.name ' + w + ' ORDER BY sort_pos, l.parent, l.name');
        let r2 = await query('SELECT DISTINCT parent FROM mst_ledger WHERE parent IS NOT NULL AND parent != \'\' ORDER BY parent');
        res.json({ data: r.data, groups: r2.data.map(x => x.parent) });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/gst-summary', async (req, res) => {
    try {
        let { from, to } = req.query;
        let where = ['(a.cgst_amount > 0 OR a.sgst_amount > 0 OR a.igst_amount > 0)'];
        if (from) where.push('v.date >= ' + quote(from));
        if (to) where.push('v.date <= ' + quote(to));
        let w = 'WHERE ' + where.join(' AND ');
        let r = await query('SELECT v.voucher_type, COUNT(DISTINCT v.guid) voucher_count, ROUND(SUM(a.cgst_amount),2) total_cgst, ROUND(SUM(a.sgst_amount),2) total_sgst, ROUND(SUM(a.igst_amount),2) total_igst, ROUND(SUM(IF(a.amount>0,a.amount,0)),2) taxable_value FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid ' + w + ' GROUP BY v.voucher_type ORDER BY total_cgst DESC');
        let r2 = await query('SELECT ROUND(SUM(a.cgst_amount),2) total_cgst, ROUND(SUM(a.sgst_amount),2) total_sgst, ROUND(SUM(a.igst_amount),2) total_igst, ROUND(SUM(IF(a.amount>0,a.amount,0)),2) total_taxable, COUNT(DISTINCT v.guid) total_vouchers FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid ' + w);
        res.json({ data: r.data, totals: r2.data[0] || {} });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/bills', async (req, res) => {
    try {
        let { party, status, page=1, limit=50 } = req.query;
        let where = [];
        if (party) where.push('v.party_name = ' + quote(party));
        if (status === 'open') where.push('b.billtype IN (\'New\',\'AgstRef\')');
        if (status === 'closed') where.push('b.billtype = \'Advance\'');
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let off = (parseInt(page)-1) * parseInt(limit);
        let r = await query('SELECT b.*, v.date voucher_date, v.voucher_type, v.voucher_number, v.party_name FROM trn_bill b JOIN trn_voucher v ON b.guid = v.guid ' + w + ' ORDER BY v.date DESC LIMIT ' + parseInt(limit) + ' OFFSET ' + off);
        let c = await query('SELECT COUNT(*) cnt FROM trn_bill b JOIN trn_voucher v ON b.guid = v.guid ' + w);
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/parties', async (req, res) => {
    let r = await query("SELECT DISTINCT party_name FROM trn_voucher WHERE party_name IS NOT NULL AND party_name != '' ORDER BY party_name");
    res.json(r.data.map(x => x.party_name));
});

app.get('/api/party-transactions', async (req, res) => {
    try {
        let { party, page=1, limit=50 } = req.query;
        if (!party) return res.json({ data: [], total: 0 });
        let off = (parseInt(page)-1) * parseInt(limit);
        let r = await query("SELECT v.*, a.ledger, a.amount, a.cgst_amount, a.sgst_amount, a.igst_amount FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE v.party_name = " + quote(party) + " ORDER BY v.date DESC, v.guid LIMIT " + parseInt(limit) + " OFFSET " + off);
        let c = await query("SELECT COUNT(DISTINCT v.guid) cnt FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE v.party_name = " + quote(party));
        let s = await query("SELECT ROUND(SUM(IF(a.amount>0,a.amount,0)),2) total_debit, ROUND(SUM(IF(a.amount<0,ABS(a.amount),0)),2) total_credit FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE v.party_name = " + quote(party));
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit, summary: s.data[0] || {} });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/expenses', async (req, res) => {
    try {
        let { from, to, group } = req.query;
        let where = ['a.amount < 0'];
        if (from) where.push('v.date >= ' + quote(from));
        if (to) where.push('v.date <= ' + quote(to));
        if (group) where.push('l.parent = ' + quote(group));
        let w = 'WHERE ' + where.join(' AND ');
        let r = await query('SELECT a.ledger, l.parent group_name, ROUND(SUM(ABS(a.amount)),2) total_amount, COUNT(DISTINCT v.guid) transaction_count FROM trn_accounting a JOIN trn_voucher v ON a.guid = v.guid JOIN mst_ledger l ON a.ledger = l.name ' + w + ' GROUP BY a.ledger, l.parent ORDER BY total_amount DESC LIMIT 200');
        let r2 = await query('SELECT ROUND(SUM(ABS(a.amount)),2) total_expenses, COUNT(DISTINCT v.guid) total_transactions FROM trn_accounting a JOIN trn_voucher v ON a.guid = v.guid JOIN mst_ledger l ON a.ledger = l.name ' + w);
        res.json({ data: r.data, totals: r2.data[0] || {} });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/receivables', async (req, res) => {
    try {
        let r = await query("SELECT v.party_name, ROUND(SUM(IF(a.amount>0,a.amount,0)),2) total_dr, ROUND(SUM(IF(a.amount<0,ABS(a.amount),0)),2) total_cr, ROUND(SUM(a.amount),2) balance, MAX(v.date) last_transaction, COUNT(DISTINCT v.guid) voucher_count FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid JOIN mst_ledger l ON a.ledger = l.name JOIN mst_group g ON l.parent = g.name WHERE g.name IN ('Sundry Debtors','Sundry Creditors','Sundry Debtors (Control)','Sundry Creditors (Control)') AND v.party_name IS NOT NULL AND v.party_name != '' GROUP BY v.party_name ORDER BY ABS(balance) DESC");
        res.json({ data: r.data });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/monthly-trend', async (req, res) => {
    try {
        let r = await query("SELECT DATE_FORMAT(v.date, '%Y-%m') month, ROUND(SUM(CASE WHEN v.voucher_type = 'Sales' THEN a.amount ELSE 0 END),2) sales, ROUND(SUM(CASE WHEN v.voucher_type IN ('Purchase','Journal') THEN ABS(a.amount) ELSE 0 END),2) purchases, ROUND(SUM(CASE WHEN v.voucher_type NOT IN ('Sales','Purchase','Journal') THEN ABS(a.amount) ELSE 0 END),2) other, COUNT(DISTINCT v.guid) invoices FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE a.amount > 0 GROUP BY month ORDER BY month");
        res.json({ data: r.data });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/gst-itc', async (req, res) => {
    try {
        let r = await query("SELECT DATE_FORMAT(v.date, '%Y-%m') month, ROUND(SUM(CASE WHEN v.voucher_type = 'Sales' THEN COALESCE(a.cgst_amount,0)+COALESCE(a.sgst_amount,0)+COALESCE(a.igst_amount,0) ELSE 0 END),2) output_gst, ROUND(SUM(CASE WHEN v.voucher_type IN ('Purchase','Journal') THEN COALESCE(a.cgst_amount,0)+COALESCE(a.sgst_amount,0)+COALESCE(a.igst_amount,0) ELSE 0 END),2) input_itc FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE COALESCE(a.cgst_amount,0)+COALESCE(a.sgst_amount,0)+COALESCE(a.igst_amount,0) > 0 GROUP BY month ORDER BY month");
        res.json({ data: r.data });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ===== Masters Validation =====
app.post('/api/masters-validation', async (req, res) => {
    try {
        let { gstType, rows, tallyTypes, headers } = req.body || {};
        if (!gstType || !rows || !rows.length) return res.status(400).json({ error: 'Missing gstType or rows' });

        const COL_HEADERS = {
            1: { inv:['Invoice No','Invoice Number','Invoice'], date:['Date','Invoice Date','Invoice date','Document Date'], party:['Receiver Name','Party Name','Customer','Supplier Name'], gstin:['GSTIN','GSTIN of Supplier','GSTIN of Recipient'], val:['Invoice Value','Invoice Amount','Total'], tax:['Taxable Value','Taxable Amount'], igst:['IGST','Integrated Tax','Integrated Tax(₹)'], cgst:['CGST','Central Tax','Central Tax(₹)'], sgst:['SGST','State/UT Tax','State Tax','State/UT Tax(₹)'] },
            2: { inv:['Invoice No','Invoice Number','Invoice'], date:['Date','Invoice Date','Invoice date','Document Date'], party:['Supplier Name','Receiver Name','Party Name'], gstin:['GSTIN','GSTIN of Supplier'], val:['Invoice Value','Invoice Amount','Total'], tax:['Taxable Value','Taxable Amount'], igst:['IGST','Integrated Tax'], cgst:['CGST','Central Tax'], sgst:['SGST','State Tax'] },
            3: { inv:['Invoice No','Invoice Number','Invoice'], date:['Date','Invoice Date','Invoice date','Document Date'], party:['Trade/Legal name','Supplier Name','Party Name'], gstin:['GSTIN of supplier','GSTIN'], val:['Invoice Value','Invoice Amount','Total'], tax:['Taxable Value','Taxable Amount'], igst:['IGST','Integrated Tax'], cgst:['CGST','Central Tax'], sgst:['SGST','State Tax'] },
            4: { inv:['Invoice number','Invoice No','Invoice'], date:['Date','Invoice Date','Invoice date','Document Date'], party:['Trade/Legal name','Supplier Name'], gstin:['GSTIN of supplier','GSTIN'], val:['Invoice Value(₹)','Invoice Value','Invoice Amount','Total'], tax:['Taxable Value (₹)','Taxable Value','Taxable Amount'], igst:['Integrated Tax(₹)','Integrated Tax','IGST'], cgst:['Central Tax(₹)','Central Tax','CGST'], sgst:['State/UT Tax(₹)','State Tax','SGST'] }
        };

        function guessIdx(tmpl, row) {
            if (headers && headers.length) {
                let norm = headers.map(h => h.replace(/[^a-z0-9]/gi,'').toLowerCase());
                let words = norm.map(h => h.split(/(\d+|[a-z]+)/g).filter(Boolean));
                for (let alias of tmpl) {
                    let a = alias.replace(/[^a-z0-9]/gi,'').toLowerCase();
                    for (let i = 0; i < norm.length; i++) {
                        if (norm[i] === a) return i;
                    }
                }
                for (let alias of tmpl) {
                    let a = alias.replace(/[^a-z0-9]/gi,'').toLowerCase();
                    for (let i = 0; i < words.length; i++) {
                        if (words[i].some(w => w === a)) return i;
                    }
                }
            }
            return -1;
        }

        const FALLBACK = {
            1: { inv:5, date:7, party:1, gstin:2, val:8, tax:13, igst:15, cgst:16, sgst:17 },
            2: { inv:5, date:6, party:1, gstin:2, val:8, tax:9, igst:11, cgst:12, sgst:13 },
            3: { inv:6, date:7, party:1, gstin:2, val:8, tax:9, igst:11, cgst:12, sgst:13 },
            4: { inv:2, date:3, party:1, gstin:0, val:5, tax:8, igst:9, cgst:10, sgst:11 }
        };

        function buildMap(tmpl) {
            let m = {};
            for (let key of ['inv','date','party','gstin','val','tax','igst','cgst','sgst']) {
                let idx = guessIdx(tmpl[key], headers);
                m[key] = idx >= 0 ? idx : FALLBACK[gstType][key];
            }
            return m;
        }

        let tmpl = COL_HEADERS[gstType];
        if (!tmpl) return res.status(400).json({ error: 'Invalid gstType' });
        let m = buildMap(tmpl);

        let typeFilter = '';
        if (tallyTypes && tallyTypes.length) {
            typeFilter = " AND voucher_type IN (" + tallyTypes.map(t => quote(t)) + ")";
        } else {
            typeFilter = " AND voucher_type NOT IN ('Payment','Receipt')";
        }
        let tallyRows = await query("SELECT * FROM vw_invoice_summary WHERE 1=1" + typeFilter + " ORDER BY date DESC");
        let tally = tallyRows.data || [];

        let tallyByInv = {};
        tally.forEach(t => {
            let k = normInv(t.invoice);
            if (k) { tallyByInv[k] = tallyByInv[k] || []; tallyByInv[k].push(t); }
        });

        let n = (v) => { let x = parseFloat(String(v).replace(/[^0-9.\-]/g,'')); return isNaN(x) ? 0 : x; };
        let col = (r, idx) => (idx >= 0 && idx < r.length) ? r[idx] : '';

        let parsed = [], skipped = 0;
        for (let r of rows) {
            if (!Array.isArray(r) || !r.length) { skipped++; continue; }
            let inv = (col(r, m.inv) || '').toString().trim();
            if (!inv) { skipped++; continue; }
            parsed.push({
                inv,
                date: parseExcelDate(col(r, m.date)),
                party: (col(r, m.party) || '').toString().trim(),
                gstin: (col(r, m.gstin) || '').toString().trim(),
                val: n(col(r, m.val)),
                tax: n(col(r, m.tax)),
                cgst: n(col(r, m.cgst)),
                sgst: n(col(r, m.sgst)),
                igst: n(col(r, m.igst))
            });
        }

        let monthCounts = {};
        for (let p of parsed) {
            let m = detectMonth(p.date);
            if (m) monthCounts[m] = (monthCounts[m] || 0) + 1;
        }
        let detectedMonth = null, maxCount = 0;
        for (let m in monthCounts) {
            if (monthCounts[m] > maxCount) { maxCount = monthCounts[m]; detectedMonth = m; }
        }

        let groups = {};
        for (let p of parsed) {
            let key = normInv(p.inv) + '|' + (p.gstin || '').toLowerCase();
            if (!groups[key]) groups[key] = { ...p, tax:0, cgst:0, sgst:0, igst:0, count:0 };
            let g = groups[key];
            g.tax += p.tax;
            g.cgst += p.cgst;
            g.sgst += p.sgst;
            g.igst += p.igst;
            g.count++;
        }

        let matchedTallyKeys = new Set();
        let result = [];
        for (let key in groups) {
            let g = groups[key];
            let gstTotalGst = g.cgst + g.sgst + g.igst;
            let gstTotalAmt = g.tax + gstTotalGst;

            let match = null;
            let invKey = normInv(g.inv);
            if (tallyByInv[invKey] && tallyByInv[invKey].length) {
                let byParty = tallyByInv[invKey].filter(t => partyMatch(g.party, t.ledger));
                if (byParty.length === 1) {
                    match = byParty[0];
                } else if (byParty.length > 1) {
                    let sameGstin = byParty.filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                    if (sameGstin.length === 1) match = sameGstin[0];
                    else if (sameGstin.length > 1) match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0];
                    else match = byParty.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0];
                } else {
                    let sameGstin = tallyByInv[invKey].filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                    if (sameGstin.length) match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0];
                }
            }
            if (!match && tallyByInv) {
                for (let k in tallyByInv) {
                    if (k === invKey || normInvRelaxed(invKey) !== normInvRelaxed(k)) continue;
                    let byParty = tallyByInv[k].filter(t => partyMatch(g.party, t.ledger));
                    if (byParty.length === 1) { match = byParty[0]; break; }
                    else if (byParty.length > 1) {
                        let sameGstin = byParty.filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                        if (sameGstin.length === 1) { match = sameGstin[0]; break; }
                        else if (sameGstin.length > 1) { match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0]; break; }
                        else { match = byParty.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0]; break; }
                    } else {
                        let sameGstin = tallyByInv[k].filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                        if (sameGstin.length) { match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0]; break; }
                    }
                }
            }
            if (match) {
                matchedTallyKeys.add(normInv(match.invoice) + '|' + (match.gstin_number||'').toLowerCase().trim());
                let tTax = n(match.taxable_amount);
                let tCgst = n(match.cgst);
                let tSgst = n(match.sgst);
                let tIgst = n(match.igst);
                let tTotalGst = tCgst + tSgst + tIgst;
                let tTotal = n(match.total);
                let tDisc = n(match.discount || 0);

                let diff = tTotal - gstTotalAmt;
                let gstDiff = tTotalGst - gstTotalGst;
                let maxAmt = Math.max(tTotal, gstTotalAmt, 1);
                let score = Math.max(0, Math.round(100 - (Math.abs(diff) / maxAmt * 100)));

                let status = 'Mismatch';
                if (Math.abs(diff) < 1 && Math.abs(gstDiff) < 1) status = 'Matched';
                else if (Math.abs(diff) < 10) status = 'Minor Diff';
                else if (tDisc > 0 && Math.abs(Math.abs(diff) - tDisc) < 1) status = 'Matched';

                result.push({
                    invoice: match.invoice || '', date: toISODate(match.date), portalDate: toISODate(g.date), vendor: match.ledger || '',
                    gstin: match.gstin_number || '', type: match.voucher_type || '',
                    taxableAmt: tTax, tallyCgst: tCgst, tallySgst: tSgst, tallyIgst: tIgst,
                    totalGst: tTotalGst, discount: n(match.discount || 0), totalAmt: tTotal,
                    gstAmt: g.tax, gstCgst: g.cgst, gstSgst: g.sgst, gstIgst: g.igst, gstTotalAmt,
                    diff: Math.round(diff * 100) / 100, gstDiff: Math.round(gstDiff * 100) / 100,
                    status, score, _aggCount: g.count
                });
            } else {
                if (g.inv.includes('INV26') || g.inv.includes('26-27')) console.log('Masters UNMATCHED portal invKey:', invKey, '| tallyKeys sample:', JSON.stringify(Object.keys(tallyByInv).slice(0,15)));
                result.push({
                    invoice: g.inv, date: toISODate(g.date), portalDate: toISODate(g.date), vendor: g.party, gstin: g.gstin, type: '',
                    taxableAmt: 0, tallyCgst: 0, tallySgst: 0, tallyIgst: 0,
                    totalGst: 0, discount: 0, totalAmt: 0,
                    gstAmt: g.tax, gstCgst: g.cgst, gstSgst: g.sgst, gstIgst: g.igst, gstTotalAmt,
                    diff: -gstTotalAmt, gstDiff: -gstTotalGst,
                    status: 'Not In Tally', score: 0, _aggCount: g.count
                });
            }
        }
        for (let t of tally) {
            let key = normInv(t.invoice) + '|' + (t.gstin_number||'').toLowerCase().trim();
            if (!matchedTallyKeys.has(key)) {
                if (detectedMonth) {
                    let tMonth = detectMonth(t.date);
                    if (tMonth !== detectedMonth) continue;
                }
                let tTax = n(t.taxable_amount), tCgst = n(t.cgst), tSgst = n(t.sgst), tIgst = n(t.igst);
                if (tCgst <= 0 && tSgst <= 0 && tIgst <= 0) continue;
                let tTotalGst = tCgst + tSgst + tIgst, tTotal = n(t.total);
                result.push({
                    invoice: t.invoice||'', date: toISODate(t.date), portalDate: '', vendor: t.ledger||'',
                    gstin: t.gstin_number||'', type: t.voucher_type||'',
                    taxableAmt: tTax, tallyCgst: tCgst, tallySgst: tSgst, tallyIgst: tIgst,
                    totalGst: tTotalGst, discount: n(t.discount || 0), totalAmt: tTotal,
                    gstAmt: 0, gstCgst: 0, gstSgst: 0, gstIgst: 0, gstTotalAmt: 0,
                    diff: -tTotal, gstDiff: -tTotalGst,
                    status: 'Not on Portal', score: 0, _aggCount: 1
                });
            }
        }
        res.json({ data: result, total: result.length, _skipped: skipped, _mapping: m, _detectedMonth: detectedMonth });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ===== IMS Validation =====
app.post('/api/ims-validation', async (req, res) => {
    try {
        let { rows, tallyTypes, headers } = req.body || {};
        if (!rows || !rows.length) return res.status(400).json({ error: 'Missing rows' });

        const IMS_HEADERS = { inv:['Invoice number','Invoice No','Invoice'], date:['Date','Invoice Date','Invoice date','Document Date'], party:['Trade/Legal name','Supplier Name'], gstin:['GSTIN of supplier','GSTIN'], val:['Invoice Value(₹)','Invoice Value','Invoice Amount','Total'], tax:['Taxable Value (₹)','Taxable Value','Taxable Amount'], igst:['Integrated Tax(₹)','Integrated Tax','IGST'], cgst:['Central Tax(₹)','Central Tax','CGST'], sgst:['State/UT Tax(₹)','State Tax','SGST'] };
        const IMS_FALLBACK = { inv:2, date:3, party:1, gstin:0, val:5, tax:8, igst:9, cgst:10, sgst:11 };

        function guessIdx(tmpl, row) {
            if (headers && headers.length) {
                let norm = headers.map(h => h.replace(/[^a-z0-9]/gi,'').toLowerCase());
                let words = norm.map(h => h.split(/(\d+|[a-z]+)/g).filter(Boolean));
                for (let alias of tmpl) {
                    let a = alias.replace(/[^a-z0-9]/gi,'').toLowerCase();
                    for (let i = 0; i < norm.length; i++) {
                        if (norm[i] === a) return i;
                    }
                }
                for (let alias of tmpl) {
                    let a = alias.replace(/[^a-z0-9]/gi,'').toLowerCase();
                    for (let i = 0; i < words.length; i++) {
                        if (words[i].some(w => w === a)) return i;
                    }
                }
            }
            return -1;
        }

        function buildMap(tmpl) {
            let m = {};
            for (let key of ['inv','date','party','gstin','val','tax','igst','cgst','sgst']) {
                let idx = guessIdx(tmpl[key], headers);
                m[key] = idx >= 0 ? idx : IMS_FALLBACK[key];
            }
            return m;
        }

        let m = buildMap(IMS_HEADERS);

        let typeFilter = '';
        if (tallyTypes && tallyTypes.length) {
            typeFilter = " AND voucher_type IN (" + tallyTypes.map(t => quote(t)) + ")";
        } else {
            typeFilter = " AND voucher_type NOT IN ('Payment','Receipt')";
        }
        let tallyRows = await query("SELECT * FROM vw_invoice_summary WHERE 1=1" + typeFilter + " ORDER BY date DESC");
        let tally = tallyRows.data || [];

        let tallyByInv = {};
        tally.forEach(t => {
            let k = normInv(t.invoice);
            if (k) { tallyByInv[k] = tallyByInv[k] || []; tallyByInv[k].push(t); }
        });

        let n = (v) => { let x = parseFloat(String(v).replace(/[^0-9.\-]/g,'')); return isNaN(x) ? 0 : x; };
        let col = (r, idx) => (idx >= 0 && idx < r.length) ? r[idx] : '';

        let parsed = [], skipped = 0;
        for (let r of rows) {
            if (!Array.isArray(r) || !r.length) { skipped++; continue; }
            let inv = (col(r, m.inv) || '').toString().trim();
            if (!inv) { skipped++; continue; }
            parsed.push({
                inv,
                date: parseExcelDate(col(r, m.date)),
                party: (col(r, m.party) || '').toString().trim(),
                gstin: (col(r, m.gstin) || '').toString().trim(),
                val: n(col(r, m.val)),
                tax: n(col(r, m.tax)),
                cgst: n(col(r, m.cgst)),
                sgst: n(col(r, m.sgst)),
                igst: n(col(r, m.igst))
            });
        }

        let monthCounts = {};
        for (let p of parsed) {
            let m = detectMonth(p.date);
            if (m) monthCounts[m] = (monthCounts[m] || 0) + 1;
        }
        let detectedMonth = null, maxCount = 0;
        for (let m in monthCounts) {
            if (monthCounts[m] > maxCount) { maxCount = monthCounts[m]; detectedMonth = m; }
        }

        let groups = {};
        for (let p of parsed) {
            let key = normInv(p.inv) + '|' + (p.gstin || '').toLowerCase();
            if (!groups[key]) groups[key] = { ...p, tax:0, cgst:0, sgst:0, igst:0, count:0 };
            let g = groups[key];
            g.tax += p.tax;
            g.cgst += p.cgst;
            g.sgst += p.sgst;
            g.igst += p.igst;
            g.count++;
        }

        let matchedTallyKeys = new Set();
        let result = [];
        for (let key in groups) {
            let g = groups[key];
            let gstTotalGst = g.cgst + g.sgst + g.igst;
            let gstTotalAmt = g.tax + gstTotalGst;

            let match = null;
            let invKey = normInv(g.inv);
            if (tallyByInv[invKey] && tallyByInv[invKey].length) {
                let byParty = tallyByInv[invKey].filter(t => partyMatch(g.party, t.ledger));
                if (byParty.length === 1) {
                    match = byParty[0];
                } else if (byParty.length > 1) {
                    let sameGstin = byParty.filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                    if (sameGstin.length === 1) match = sameGstin[0];
                    else if (sameGstin.length > 1) match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0];
                    else match = byParty.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0];
                } else {
                    let sameGstin = tallyByInv[invKey].filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                    if (sameGstin.length) match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0];
                }
            }
            if (!match && tallyByInv) {
                for (let k in tallyByInv) {
                    if (k === invKey || normInvRelaxed(invKey) !== normInvRelaxed(k)) continue;
                    let byParty = tallyByInv[k].filter(t => partyMatch(g.party, t.ledger));
                    if (byParty.length === 1) { match = byParty[0]; break; }
                    else if (byParty.length > 1) {
                        let sameGstin = byParty.filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                        if (sameGstin.length === 1) { match = sameGstin[0]; break; }
                        else if (sameGstin.length > 1) { match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0]; break; }
                        else { match = byParty.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0]; break; }
                    } else {
                        let sameGstin = tallyByInv[k].filter(t => (g.gstin||'').toLowerCase() === (t.gstin_number||'').toLowerCase());
                        if (sameGstin.length) { match = sameGstin.sort((a,b) => { let aV = Math.abs(n(a.total) - gstTotalAmt); let bV = Math.abs(n(b.total) - gstTotalAmt); return aV !== bV ? aV - bV : daysDiff(g.date,a.date) - daysDiff(g.date,b.date); })[0]; break; }
                    }
                }
            }
            if (match) {
                matchedTallyKeys.add(normInv(match.invoice) + '|' + (match.gstin_number||'').toLowerCase().trim());
                let tTax = n(match.taxable_amount);
                let tCgst = n(match.cgst);
                let tSgst = n(match.sgst);
                let tIgst = n(match.igst);
                let tTotalGst = tCgst + tSgst + tIgst;
                let tTotal = n(match.total);
                let tDisc = n(match.discount || 0);

                let diff = tTotal - gstTotalAmt;
                let gstDiff = tTotalGst - gstTotalGst;
                let maxAmt = Math.max(tTotal, gstTotalAmt, 1);
                let score = Math.max(0, Math.round(100 - (Math.abs(diff) / maxAmt * 100)));

                let status = 'Mismatch';
                if (Math.abs(diff) < 1 && Math.abs(gstDiff) < 1) status = 'Matched';
                else if (Math.abs(diff) < 10) status = 'Minor Diff';
                else if (tDisc > 0 && Math.abs(Math.abs(diff) - tDisc) < 1) status = 'Matched';

                let remark = (status === 'Matched') ? 'Accepted' : 'Pending';
                result.push({
                    invoice: match.invoice || '', date: toISODate(match.date), portalDate: toISODate(g.date), vendor: match.ledger || '',
                    gstin: match.gstin_number || '', type: match.voucher_type || '',
                    taxableAmt: tTax, tallyCgst: tCgst, tallySgst: tSgst, tallyIgst: tIgst,
                    totalGst: tTotalGst, discount: n(match.discount || 0), totalAmt: tTotal,
                    gstAmt: g.tax, gstCgst: g.cgst, gstSgst: g.sgst, gstIgst: g.igst, gstTotalAmt,
                    diff: Math.round(diff * 100) / 100, gstDiff: Math.round(gstDiff * 100) / 100,
                    status, score, remark, _aggCount: g.count
                });
            } else {
                result.push({
                    invoice: g.inv, date: toISODate(g.date), portalDate: toISODate(g.date), vendor: g.party, gstin: g.gstin, type: '',
                    taxableAmt: 0, tallyCgst: 0, tallySgst: 0, tallyIgst: 0,
                    totalGst: 0, discount: 0, totalAmt: 0,
                    gstAmt: g.tax, gstCgst: g.cgst, gstSgst: g.sgst, gstIgst: g.igst, gstTotalAmt,
                    diff: -gstTotalAmt, gstDiff: -gstTotalGst,
                    status: 'Not In Tally', score: 0, remark: 'Pending', _aggCount: g.count
                });
            }
        }
        for (let t of tally) {
            let key = normInv(t.invoice) + '|' + (t.gstin_number||'').toLowerCase().trim();
            if (!matchedTallyKeys.has(key)) {
                if (detectedMonth) {
                    let tMonth = detectMonth(t.date);
                    if (tMonth !== detectedMonth) continue;
                }
                let tTax = n(t.taxable_amount), tCgst = n(t.cgst), tSgst = n(t.sgst), tIgst = n(t.igst);
                if (tCgst <= 0 && tSgst <= 0 && tIgst <= 0) continue;
                let tTotalGst = tCgst + tSgst + tIgst, tTotal = n(t.total);
                result.push({
                    invoice: t.invoice||'', date: toISODate(t.date), portalDate: '', vendor: t.ledger||'',
                    gstin: t.gstin_number||'', type: t.voucher_type||'',
                    taxableAmt: tTax, tallyCgst: tCgst, tallySgst: tSgst, tallyIgst: tIgst,
                    totalGst: tTotalGst, discount: n(t.discount || 0), totalAmt: tTotal,
                    gstAmt: 0, gstCgst: 0, gstSgst: 0, gstIgst: 0, gstTotalAmt: 0,
                    diff: -tTotal, gstDiff: -tTotalGst,
                    status: 'Not on Portal', score: 0, remark: 'Pending', _aggCount: 1
                });
            }
        }
        res.json({ data: result, total: result.length, _skipped: skipped, _mapping: m, _detectedMonth: detectedMonth });
    } catch (err) { console.error('Validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ===== Inline HTML (bundled for pkg) =====
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => res.type('html').send(INDEX_HTML));
app.get('/{*path}', (req, res) => res.type('html').send(INDEX_HTML));

module.exports = app;

if (require.main === module) {
    app.listen(4000, () => {
        console.log('Dashboard: http://localhost:4000');
        let cmd = process.platform == 'win32' ? 'start' : process.platform == 'darwin' ? 'open' : 'xdg-open';
        try { execSync(`${cmd} http://localhost:3001`); } catch {}
    });
}
