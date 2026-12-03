import express from 'express';
import { buildARAP } from './arap-report.mjs';
import { buildPLReport, totalPLReport, classifyPL, exclusiveEndDate } from './pl-report.mjs';
import path from 'path';
import http from 'http';
import { spawn, spawnSync, execSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'module';
import mysql from 'mysql2/promise';
import { D1BridgePool } from './d1-bridge-pool.mjs';
import { D1DirectPool } from './d1-direct-pool.mjs';
import { companyWorkspace } from './company-workspace.mjs';
import { debtorCustomerRows } from './sundry-debtors.mjs';
import createInsightsModule from './insights.mjs';
import { hashSecret, verifySecret, sha256, newToken, generateOtp, isCloudMode, clientIp, parseDevice, deviceFingerprint, sendOtpEmail, sendNewDeviceEmail, testGmailConnection } from './auth.mjs';
import { kindeConfigured, startKindeFlow, completeKindeFlow, kindeLogoutUrl, publicSiteUrl } from './kinde.mjs';

const serverModuleUrl = import.meta.url || 'file:///bundle/server/index.mjs';
const __dirname = globalThis.__TALLY_WORKER_ENV ? '/bundle/server' : path.dirname(fileURLToPath(serverModuleUrl));
const require = createRequire(serverModuleUrl);
const fs = require('fs');

const localCompany = !globalThis.__TALLY_WORKER_ENV && !isCloudMode() && process.env.TALLY_LOCAL_COMPANY
    ? companyWorkspace(path.resolve(__dirname,'..'), process.env.TALLY_LOCAL_COMPANY) : null;
const localDatabaseFile = path.join(localCompany?.directory || path.resolve(__dirname,'..','.local'), 'tally.sqlite');
async function verifyLocalCompany(tally = {}) {
    const { verifyTallyCompany } = await import(pathToFileURL(path.resolve(__dirname,'..','cloudflare','provision-company.mjs')).href);
    const plan = localCompany?.plan || { tallyName:'LEGACY AUTOMOTIVE', tallyHost:tally.server || 'localhost', tallyPort:Number(tally.port) || 9000 };
    const guid = await verifyTallyCompany(plan, fetch, { scoped:true });
    if (localCompany && guid !== localCompany.tallyGuid) throw new Error(`Tally has a different company ID for ${localCompany.plan.tallyName}. Open the registered company and retry.`);
    return guid;
}
let localStoragePromise;
async function localStorage() {
    if (globalThis.__TALLY_WORKER_ENV || isCloudMode()) throw new Error('Local SQLite is available on the Tally computer only.');
    if (!localStoragePromise) localStoragePromise = import(pathToFileURL(path.join(__dirname,'local-database.mjs')).href).then(module => {
        module.initializeLocalDatabase(localDatabaseFile);
        return module;
    }).catch(error => { localStoragePromise = null; throw error; });
    return localStoragePromise;
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '100mb' }));
app.use((req, res, next) => { try { const h = req.headers.cookie; req.cookies = {}; if (h) for (const pair of h.split(';')) { const i = pair.indexOf('='); if (i > 0) req.cookies[pair.slice(0, i).trim()] = decodeURIComponent(pair.slice(i + 1).trim()); } } catch {} next(); });
app.use((req, res, next) => { if (req.path.endsWith('.html') || req.path === '/' || req.path === '') { res.set('Cache-Control', 'no-cache, no-store, must-revalidate'); } next(); });
app.use((req, res, next) => { const origin = req.headers.origin; if (!origin || origin === 'null') { res.setHeader('Access-Control-Allow-Origin', '*'); } else if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) { res.setHeader('Access-Control-Allow-Origin', origin); } else if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); } res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); if (req.method === 'OPTIONS') return res.sendStatus(200); next(); });
if (!globalThis.__TALLY_WORKER_ENV) app.use(express.static(path.join(__dirname, 'public')));
const reImageDir = path.join(__dirname, '..', 'Final_Images');
app.use('/images', requireAuth);
app.use('/bg', requireAuth);
if (globalThis.__TALLY_WORKER_ENV) {
    const serveAsset = async (req, res) => {
        try {
            const assetUrl = new URL(req.originalUrl, 'https://assets.internal');
            const asset = await globalThis.__TALLY_WORKER_ENV.ASSETS.fetch(new Request(assetUrl));
            const contentType = asset.headers.get('content-type') || '';
            if (!asset.ok || contentType.includes('text/html')) return res.sendStatus(404);
            res.status(asset.status).set('Content-Type', contentType).send(Buffer.from(await asset.arrayBuffer()));
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    };
    app.use('/images', serveAsset);
    app.use('/bg', serveAsset);
} else {
    app.use('/images', express.static(reImageDir));
    app.use('/bg', express.static(path.join(__dirname, '..', 'Backgrond Image')));
}

// ── Auth: allowlisted email + OTP login (cloud mode only) ──────────
const AUTH_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS app_users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    name VARCHAR(128) DEFAULT '',
    role VARCHAR(20) NOT NULL DEFAULT 'client',
    is_active TINYINT(1) DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS app_otps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    otp_hash VARCHAR(255) NOT NULL,
    expires_at DATETIME NOT NULL,
    attempts INT DEFAULT 0,
    used TINYINT(1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    KEY idx_otp_user (user_id, used),
    CONSTRAINT fk_otp_user FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS app_sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id INT NOT NULL,
    device_label VARCHAR(255) DEFAULT '',
    device_fp VARCHAR(64) DEFAULT '',
    ip VARCHAR(64) DEFAULT '',
    created_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    last_seen_at DATETIME DEFAULT NULL,
    KEY idx_sess_user (user_id),
    CONSTRAINT fk_sess_user FOREIGN KEY (user_id) REFERENCES app_users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS app_login_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    device_label VARCHAR(255) DEFAULT '',
    ip VARCHAR(64) DEFAULT '',
    success TINYINT(1) DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    KEY idx_log_user (user_id, created_at)
);
CREATE TABLE IF NOT EXISTS app_guard_log (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    kind VARCHAR(20) DEFAULT 'screenshot',
    page VARCHAR(128) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    KEY idx_guard_user (user_id, created_at)
)`;

async function ensureAuthTables(p) {
    try {
        for (const stmt of AUTH_TABLES_SQL.split(';')) {
            const s = stmt.trim();
            if (s) await p.query(s);
        }
        try {
            const [cols] = await p.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_users' AND COLUMN_NAME = 'role'`);
            if (!cols.length) {
                await p.query(`ALTER TABLE app_users ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'client'`);
            }
        } catch (e) { console.error('Auth role migration error:', e.message); }
        try {
            await p.query(`CREATE TABLE IF NOT EXISTS mindmap_nodes (
                id INT AUTO_INCREMENT PRIMARY KEY,
                parent_key VARCHAR(255) NOT NULL DEFAULT '',
                node_key VARCHAR(255) NOT NULL,
                label VARCHAR(255) NOT NULL,
                node_type VARCHAR(20) NOT NULL DEFAULT 'user',
                note TEXT NULL,
                position INT DEFAULT 0,
                created_by VARCHAR(255) DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_mm_key (node_key(191))
            )`);
        } catch (e) { console.error('Mindmap table error:', e.message); }
        try {
            await p.query(`CREATE TABLE IF NOT EXISTS mindmap_nodes (
                id INT AUTO_INCREMENT PRIMARY KEY,
                parent_key VARCHAR(255) NOT NULL DEFAULT '',
                node_key VARCHAR(255) NOT NULL,
                label VARCHAR(255) NOT NULL,
                node_type VARCHAR(20) NOT NULL DEFAULT 'user',
                note TEXT NULL,
                metric VARCHAR(20) NOT NULL DEFAULT 'auto',
                position INT DEFAULT 0,
                created_by VARCHAR(255) DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_mm_key (node_key(191))
            )`);
        } catch (e) { console.error('Mindmap table error:', e.message); }
        try {
            const [mmCols] = await p.query(`SELECT COUNT(*) c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mindmap_nodes' AND COLUMN_NAME = 'metric'`);
            if (!(mmCols[0] && mmCols[0].c)) {
                await p.query(`ALTER TABLE mindmap_nodes ADD COLUMN metric VARCHAR(20) NOT NULL DEFAULT 'auto'`);
            }
        } catch (e) { console.error('Mindmap metric migration error:', e.message); }
    } catch (e) { console.error('Auth table error:', e.message); }
}

const SESSION_DAYS = 7;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 3;
const rateMap = new Map();

function rateLimit(key, windowMs, max) {
    const now = Date.now();
    const rec = rateMap.get(key) || { wins: [], count: 0 };
    rec.wins = rec.wins.filter(w => now - w < windowMs);
    if (rec.wins.length >= max) return false;
    rec.wins.push(now);
    rateMap.set(key, rec);
    return true;
}
if (!globalThis.__TALLY_WORKER_ENV) setInterval(() => {
    const now = Date.now();
    for (const [k, v] of rateMap) {
        v.wins = v.wins.filter(w => now - w < 3600000);
        if (!v.wins.length) rateMap.delete(k);
    }
}, 600000).unref();

function authCookieOptions() {
    return {
        httpOnly: true,
        secure: process.env.DEPLOY_MODE === 'cloud',
        sameSite: 'lax',
        maxAge: SESSION_DAYS * 24 * 3600 * 1000,
        path: '/'
    };
}

function allowlistFromFile() {
    try {
        const parsed = globalThis.__TALLY_ALLOWLIST || JSON.parse(fs.readFileSync(path.join(__dirname, 'allowlist.json'), 'utf8'));
        if (!Array.isArray(parsed.users)) return [];
        return parsed.users.filter(u => u && u.email).map((u, i) => ({
            id: -(i + 1),
            email: String(u.email).toLowerCase().trim(),
            name: String(u.name || u.email),
            role: String(u.role || 'client'),
            is_active: true
        }));
    } catch (e) {
        console.error('allowlist.json read error:', e.message);
        return null;
    }
}

async function findUserByEmail(email) {
    const lookup = String(email || '').toLowerCase().trim();
    let p = await getPool();
    if (p) {
        const [rows] = await p.query('SELECT id, email, name, role, is_active FROM app_users WHERE email = ?', [lookup]);
        if (rows[0]) return rows[0];
        const fileUsers = allowlistFromFile();
        if (fileUsers) {
            const match = fileUsers.find(u => u.email === lookup);
            if (match) {
                try {
                    await p.query(
                        'INSERT INTO app_users (email, name, role, is_active) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE name = VALUES(name), role = VALUES(role), is_active = 1',
                        [match.email, match.name, match.role]);
                    const [created] = await p.query('SELECT id, email, name, role, is_active FROM app_users WHERE email = ?', [lookup]);
                    if (created[0]) return created[0];
                } catch (e) {
                    console.error('auto-provision user error:', e.message);
                }
                return { id: match.id, email: match.email, name: match.name, role: match.role, is_active: 1 };
            }
        }
        return null;
    }
    const fileUsers = allowlistFromFile();
    if (fileUsers) {
        const match = fileUsers.find(u => u.email === lookup);
        if (match) return { id: match.id, email: match.email, name: match.name, role: match.role, is_active: 1 };
    }
    return null;
}

async function findSession(token) {
    if (!token || token.length < 16) return null;
    let p = await getPool();
    if (!p) return null;
    const th = sha256(token);
    const [rows] = await p.query(
        `SELECT s.token_hash, s.user_id, s.device_label, s.ip, s.expires_at, u.email, u.name, u.role, u.is_active
         FROM app_sessions s LEFT JOIN app_users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > NOW()`,
        [th]);
    if (!rows.length) return null;
    const r = rows[0];
    if (r.email) {
        if (r.is_active === 0) return null;
        return r;
    }
    if (r.user_id < 0) {
        const fileUsers = allowlistFromFile();
        const match = fileUsers ? fileUsers.find(u => u.id === r.user_id) : null;
        if (!match) return null;
        return { token_hash: r.token_hash, user_id: r.user_id, device_label: r.device_label, ip: r.ip, expires_at: r.expires_at, email: match.email, name: match.name, role: match.role };
    }
    return null;
}

async function requireAuth(req, res, next) {
    if (!isCloudMode() && !globalThis.__TALLY_WORKER_ENV) return next();
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access_v2') {
        const email = String(req.headers['x-tally-access-email'] || '').toLowerCase().trim();
        const role = String(req.headers['x-tally-access-role'] || '');
        if (!email || !['admin', 'owner', 'viewer'].includes(role)) return res.status(403).json({ error: 'Access denied.' });
        req.auth = { email, name: email, role };
        return next();
    }
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') {
        const email = String(req.headers['x-tally-access-email'] || '').toLowerCase().trim();
        const user = email ? await findUserByEmail(email) : null;
        if (!user || !user.is_active) return res.status(403).json({ error: 'This email is not approved for the dashboard.' });
        req.auth = { userId: user.id, email: user.email, name: user.name, role: user.role || 'client' };
        return next();
    }
    const full = req.baseUrl + req.path;
    if (full.startsWith('/api/login/') || full === '/api/auth/status' || full === '/api/logout' || full === '/api/deploy-mode') return next();
    const token = (req.cookies && req.cookies.auth) || req.headers['x-auth-token'] || '';
    if (!token) {
        if (full.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
        return res.sendStatus(401);
    }
    const sess = await findSession(token);
    if (!sess) {
        if (full.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
        return res.sendStatus(401);
    }
    req.auth = { userId: sess.user_id, email: sess.email, name: sess.name, role: sess.role || 'client', deviceLabel: sess.device_label, token };
    try {
        let p = await getPool();
        if (p) await p.query('UPDATE app_sessions SET last_seen_at = NOW() WHERE token_hash = ?', [sess.token_hash]);
    } catch {}
    next();
}

function requireSuperAdmin(req, res, next) {
    if (!isCloudMode() && !globalThis.__TALLY_WORKER_ENV) return next();
    if (!req.auth || !['admin', 'superadmin', 'owner'].includes(req.auth.role)) return res.status(403).json({ error: 'Forbidden' });
    next();
}

app.use('/api/access', async (req,res,next) => {
    if (globalThis.__TALLY_WORKER_ENV || isCloudMode()) return next();
    try {
        if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return res.status(403).json({error:'Manage local access from this computer only.'});
        const localUrl = new URL('http://' + req.get('host'));
        if (!['localhost','127.0.0.1','[::1]'].includes(localUrl.hostname)) return res.status(403).json({error:'Open the local dashboard using localhost.'});
        if (req.get('origin') && new URL(req.get('origin')).origin !== localUrl.origin) return res.status(403).json({error:'Cross-origin request denied.'});
        const module = await import('./local-access.mjs');
        const response = await module.localAccessRequest(req, path.resolve(__dirname,'..'), localCompany);
        res.status(response.status).type('application/json').send(await response.text());
    } catch(error) { res.status(500).json({error:error.message}); }
});

app.get('/api/access/users', requireSuperAdmin, (req, res) => {
    const users = allowlistFromFile();
    if (!users) return res.status(500).json({ error: 'Approved user list is unavailable.' });
    res.json({ users: users.map(({ email, name, role }) => ({ email, name, role })) });
});

app.post('/api/login/request', async (req, res) => {
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') return res.sendStatus(404);
    try {
        const email = String((req.body || {}).email || '').toLowerCase().trim();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
        const ip = clientIp(req);
        if (!rateLimit('req:' + ip, 30 * 1000, 1)) return res.status(429).json({ error: 'Too many requests. Wait 30 seconds.' });
        if (!rateLimit('req:' + email, 15 * 60 * 1000, 5)) return res.status(429).json({ error: 'Too many codes requested for this email. Try again later.' });

        const user = await findUserByEmail(email);
        if (!user || !user.is_active) {
            try { let p = await getPool(); if (p) await p.query('INSERT INTO app_login_log (user_id, device_label, ip, success) VALUES (?, ?, ?, 0)', [0, 'unknown', ip]); } catch {}
            return res.json({ ok: true, message: 'If that email is registered, a login code has been sent.' });
        }

        const otp = generateOtp();
        let p = await getPool();
        if (!p) return res.status(500).json({ error: 'Database unavailable.' });
        await p.query('UPDATE app_otps SET used = 1 WHERE user_id = ? AND used = 0', [user.id]);
        await p.query('INSERT INTO app_otps (user_id, otp_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ' + Math.round(OTP_TTL_MS / 1000) + ' SECOND))',
            [user.id, hashSecret(otp)]);

        const sent = await sendOtpEmail(user.email, user.name, otp);
        console.log('[OTP] ' + user.email + ' → send=' + (sent.sent ? 'OK' : ('FAIL ' + (sent.error || sent.status || '?'))));
        if (!sent.sent) {
            console.log('[OTP] ' + user.email + ' → ' + otp + ' (email not sent: ' + (sent.error || sent.status) + ')');
        }
        res.json({ ok: true, message: 'If that email is registered, a login code has been sent.' });
    } catch (e) {
        console.error('Login request error:', e.message);
        res.status(500).json({ error: 'Something went wrong. Try again.' });
    }
});

app.post('/api/login/verify', async (req, res) => {
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') return res.sendStatus(404);
    try {
        const email = String((req.body || {}).email || '').toLowerCase().trim();
        const otp = String((req.body || {}).otp || '').trim();
        const device = (req.body || {}).device || {};
        const ip = clientIp(req);
        if (!rateLimit('verify:' + ip, 60 * 1000, 10)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
        if (!otp || otp.length !== 6) return res.status(400).json({ error: 'Enter the 6-digit code.' });

        const user = await findUserByEmail(email);
        if (!user || !user.is_active) return res.status(401).json({ error: 'Invalid code or email.' });

        let p = await getPool();
        if (!p) return res.status(500).json({ error: 'Database unavailable.' });
        const [rows] = await p.query(
            'SELECT id, otp_hash, expires_at, attempts, used FROM app_otps WHERE user_id = ? AND used = 0 AND expires_at > NOW() ORDER BY id DESC LIMIT 1',
            [user.id]);
        const rec = rows[0];

        if (!rec) return res.status(401).json({ error: 'No active code. Request a new one.' });
        if (rec.used) return res.status(401).json({ error: 'Code already used. Request a new one.' });
        if (rec.attempts >= OTP_MAX_ATTEMPTS) {
            await p.query('UPDATE app_otps SET used = 1 WHERE id = ?', [rec.id]);
            return res.status(401).json({ error: 'Too many wrong attempts. Request a new code.' });
        }

        if (!verifySecret(otp, rec.otp_hash)) {
            await p.query('UPDATE app_otps SET attempts = attempts + 1 WHERE id = ?', [rec.id]);
            try { await p.query('INSERT INTO app_login_log (user_id, device_label, ip, success) VALUES (?, ?, ?, 0)', [user.id, 'otp-fail', ip]); } catch {}
            return res.status(401).json({ error: 'Wrong code. Try again.' });
        }

        await p.query('UPDATE app_otps SET used = 1 WHERE id = ?', [rec.id]);
        const { label, ua } = parseDevice(req, device);
        const fp = deviceFingerprint(device);

        const [prior] = await p.query('SELECT COUNT(*) c FROM app_sessions WHERE user_id = ?', [user.id]);
        const [sameDevice] = await p.query('SELECT COUNT(*) c FROM app_sessions WHERE user_id = ? AND device_fp = ?', [user.id, fp]);
        const isNewDevice = prior[0].c > 0 && sameDevice[0].c === 0;

        const token = newToken();
        await p.query(
            'INSERT INTO app_sessions (token_hash, user_id, device_label, device_fp, ip, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ' + SESSION_DAYS + ' DAY), NOW())',
            [sha256(token), user.id, label, fp, ip]);
        await p.query('INSERT INTO app_login_log (user_id, device_label, ip, success) VALUES (?, ?, ?, 1)', [user.id, label, ip]);

        if (isNewDevice) {
            sendNewDeviceEmail(user.email, user.name, label, ip).catch(() => {});
        }

        res.cookie('auth', token, authCookieOptions());
        res.json({ ok: true, user: { email: user.email, name: user.name, role: user.role || 'client' }, newDevice: isNewDevice });
    } catch (e) {
        console.error('Login verify error:', e.message);
        res.status(500).json({ error: 'Something went wrong. Try again.' });
    }
});

app.post('/api/logout', async (req, res) => {
    try {
        const token = (req.cookies && req.cookies.auth) || '';
        if (token) {
            let p = await getPool();
            if (p) await p.query('DELETE FROM app_sessions WHERE token_hash = ?', [sha256(token)]);
        }
        res.clearCookie('auth', { path: '/' });
        res.json({ ok: true });
    } catch { res.json({ ok: true }); }
});

app.get('/api/auth/status', async (req, res) => {
    if (!isCloudMode() && !globalThis.__TALLY_WORKER_ENV) return res.json({ cloud: false, authenticated: false });
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access_v2') {
        const email = String(req.headers['x-tally-access-email'] || '').toLowerCase().trim();
        const role = String(req.headers['x-tally-access-role'] || '');
        return res.json({ cloud: true, authenticated: !!email, user: email ? { email, name: email, role } : null, provider: 'Cloudflare Access' });
    }
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') {
        const email = String(req.headers['x-tally-access-email'] || '').toLowerCase().trim();
        const user = email ? await findUserByEmail(email) : null;
        return res.json({ cloud: true, authenticated: !!(user && user.is_active), user: user && user.is_active ? { email: user.email, name: user.name, role: user.role || 'client' } : null, provider: 'Cloudflare Access' });
    }
    const token = (req.cookies && req.cookies.auth) || '';
    const sess = await findSession(token);
    res.json({ cloud: true, authenticated: !!sess, user: sess ? { email: sess.email, name: sess.name, role: sess.role || 'client' } : null });
});

app.get('/api/kinde-debug', (req, res) => {
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') return res.sendStatus(404);
    res.json({
        domain: process.env.KINDE_DOMAIN || 'MISSING',
        clientId: process.env.KINDE_CLIENT_ID ? process.env.KINDE_CLIENT_ID.slice(0, 8) + '...' : 'MISSING',
        hasSecret: !!process.env.KINDE_CLIENT_SECRET,
        redirectUrl: process.env.KINDE_REDIRECT_URL || 'NOT SET',
        siteUrl: process.env.SITE_URL || 'NOT SET',
        renderUrl: process.env.RENDER_EXTERNAL_URL || 'NOT SET',
        deployMode: process.env.DEPLOY_MODE || 'NOT SET'
    });
});

// ── Kinde sign-in (cloud mode) ─────────────────────────────────
app.use('/auth/kinde', (_req, res, next) => {
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') return res.sendStatus(404);
    next();
});
function decodeDeviceParam(raw) {
    if (!raw) return null;
    try {
        let b64 = String(raw).replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    } catch { return null; }
}

app.get('/auth/kinde/login', async (req, res) => {
    if (!isCloudMode()) return res.redirect('/');
    if (!kindeConfigured()) {
        console.error('[Kinde] not configured (KINDE_DOMAIN=' + (process.env.KINDE_DOMAIN ? 'set' : 'MISSING') + ', KINDE_CLIENT_ID=' + (process.env.KINDE_CLIENT_ID ? 'set' : 'MISSING') + ', KINDE_CLIENT_SECRET=' + (process.env.KINDE_CLIENT_SECRET ? 'set' : 'MISSING') + ')');
        return res.redirect('/?error=kinde_not_configured');
    }
    try {
        const flow = startKindeFlow(decodeDeviceParam(req.query.dev));
        const url = await flow.buildUrl();
        res.redirect(url.toString());
    } catch (e) {
        console.error('Kinde login error:', e.message);
        res.redirect('/?error=kinde_login_failed');
    }
});

app.get('/auth/kinde/callback', async (req, res) => {
    if (!isCloudMode()) return res.redirect('/');
    try {
        console.log('[Kinde] callback query:', JSON.stringify({ state: !!req.query.state, code: !!req.query.code, error: req.query.error, error_description: req.query.error_description }));
        const { email, name, device } = await completeKindeFlow(req);
        const user = await findUserByEmail(email);
        if (!user || !user.is_active) {
            try { let p = await getPool(); if (p) await p.query('INSERT INTO app_login_log (user_id, device_label, ip, success) VALUES (?, ?, ?, 0)', [0, 'kinde-not-allowlisted', clientIp(req)]); } catch {}
            console.log('[Kinde] blocked sign-in for unregistered email: ' + email);
            return res.redirect('/?error=not_allowlisted');
        }

        const ip = clientIp(req);
        const { label } = parseDevice(req, device || {});
        const fp = deviceFingerprint(device || {});

        let p = await getPool();
        if (!p) return res.redirect('/?error=signin_failed');
        const [prior] = await p.query('SELECT COUNT(*) c FROM app_sessions WHERE user_id = ?', [user.id]);
        const [sameDevice] = await p.query('SELECT COUNT(*) c FROM app_sessions WHERE user_id = ? AND device_fp = ?', [user.id, fp]);
        const isNewDevice = prior[0].c > 0 && sameDevice[0].c === 0;

        const token = newToken();
        await p.query(
            'INSERT INTO app_sessions (token_hash, user_id, device_label, device_fp, ip, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ' + SESSION_DAYS + ' DAY), NOW())',
            [sha256(token), user.id, label, fp, ip]);
        await p.query('INSERT INTO app_login_log (user_id, device_label, ip, success) VALUES (?, ?, ?, 1)', [user.id, label, ip]);

        if (isNewDevice) {
            sendNewDeviceEmail(user.email, user.name, label, ip).catch(() => {});
        }

        res.cookie('auth', token, authCookieOptions());
        console.log('[Kinde] sign-in OK: ' + user.email + ' (role=' + (user.role || 'client') + ')');
        res.redirect('/');
    } catch (e) {
        console.error('Kinde callback error:', e.message, e.body || '', e.status || '');
        res.redirect('/?error=signin_failed&detail=' + encodeURIComponent(String(e.message || '') + ' ' + String(e.body || '')));
    }
});

app.get('/auth/kinde/logout', async (req, res) => {
    if (!isCloudMode()) return res.redirect('/');
    try {
        const token = (req.cookies && req.cookies.auth) || '';
        if (token) {
            let p = await getPool();
            if (p) await p.query('DELETE FROM app_sessions WHERE token_hash = ?', [sha256(token)]);
        }
        res.clearCookie('auth', { path: '/' });
        const host = req.get('host');
        const postLogout = publicSiteUrl() || (host ? 'https://' + host : 'https://localhost');
        const url = await kindeLogoutUrl(postLogout);
        res.redirect(url.toString());
    } catch (e) {
        console.error('Kinde logout error:', e.message);
        res.clearCookie('auth', { path: '/' });
        res.redirect('/');
    }
});

app.use('/api', requireAuth);

app.post('/api/ai-insights', async (req, res) => {
    const ai = globalThis.__TALLY_WORKER_ENV?.AI;
    if (!ai) return res.status(503).json({ error: 'Cloudflare Workers AI is unavailable.' });
    const prompt = String(req.body?.prompt || '').slice(0, 5000);
    if (!prompt || prompt.length < 20) return res.status(400).json({ error: 'A data summary is required.' });
    try {
        const result = await ai.run('@cf/meta/llama-3.1-8b-instruct-fp8-fast', {
            messages: [
                { role: 'system', content: 'You are a concise analyst for an Indian automotive dealership. All monetary amounts are INR, never USD. Opening and closing stock amounts are money, not unit counts. Use only supplied data. Do not claim a trend, increase, decrease, margin, or cause unless the data supports it. Never invent figures.' },
                { role: 'user', content: prompt },
            ],
            max_tokens: 700,
        });
        res.json({ text: String(result?.response || '') });
    } catch (error) {
        console.error('Workers AI error:', error.message);
        res.status(502).json({ error: 'Cloudflare AI could not generate insights.' });
    }
});

if (globalThis.__TALLY_WORKER_ENV) {
    const localTallyRoutes = ['/api/debug-tally', '/api/test-tally', '/api/scan', '/api/scan-stream', '/api/scan-all'];
    app.use(localTallyRoutes, (_req, res) => res.status(501).json({
        error: 'Tally scanning requires a connector running on the Tally computer. Cloudflare cannot reach a private Tally installation directly.'
    }));
}

app.get('/api/me', (req, res) => {
    res.json({ email: req.auth ? req.auth.email : null, name: req.auth ? req.auth.name : null, role: req.auth ? req.auth.role : null });
});

app.get('/api/security/sessions', requireSuperAdmin, async (req, res) => {
    try {
        let p = await getPool();
        if (!p) return res.json({ sessions: [] });
        const [rows] = await p.query(
            `SELECT s.token_hash, s.device_label, s.ip, s.created_at, s.expires_at, s.last_seen_at, u.email, u.name
             FROM app_sessions s JOIN app_users u ON u.id = s.user_id
             ORDER BY s.last_seen_at DESC`,
            []);
        res.json({ sessions: rows.map(r => ({ token: r.token_hash, device: r.device_label, ip: r.ip, created: r.created_at, expires: r.expires_at, lastSeen: r.last_seen_at, email: r.email, name: r.name })) });
    } catch (e) {
        res.json({ sessions: [] });
    }
});

app.get('/api/security/logins', requireSuperAdmin, async (req, res) => {
    try {
        let p = await getPool();
        if (!p) return res.json({ logins: [], count: 0 });
        const [rows] = await p.query(
            `SELECT l.id, l.device_label, l.ip, l.success, l.created_at, u.email
             FROM app_login_log l LEFT JOIN app_users u ON u.id = l.user_id
             ORDER BY l.created_at DESC LIMIT 50`);
        const [[{ c }]] = await p.query('SELECT COUNT(*) c FROM app_login_log WHERE success = 1');
        res.json({ logins: rows, count: c });
    } catch (e) {
        res.json({ logins: [], count: 0 });
    }
});

app.post('/api/logout-all', requireSuperAdmin, async (req, res) => {
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') return res.status(409).json({ error: 'Sessions are managed by Cloudflare Access.' });
    try {
        let p = await getPool();
        if (p) await p.query('DELETE FROM app_sessions WHERE user_id != ?', [req.auth.userId]);
        res.json({ ok: true });
    } catch { res.json({ ok: true }); }
});

app.post('/api/security/revoke', requireSuperAdmin, async (req, res) => {
    if (globalThis.__TALLY_WORKER_ENV?.AUTH_MODE === 'access') return res.status(409).json({ error: 'Sessions are managed by Cloudflare Access.' });
    try {
        const token = String((req.body || {}).token || '');
        let p = await getPool();
        if (p && token) await p.query('DELETE FROM app_sessions WHERE token_hash = ?', [token]);
        res.json({ ok: true });
    } catch { res.json({ ok: true }); }
});

// ── Screenshot / print attempt logging (anti-screenshot deterrent audit) ──
const GUARD_LIMIT = 5;
const GUARD_WINDOW_H = 24;
app.post('/api/security/guard-event', async (req, res) => {
    try {
        // owner / superadmin is exempt from the screenshot deterrent
        if (req.auth && (req.auth.role === 'superadmin' || req.auth.email === 'ganeshkasurde26@gmail.com')) {
            return res.json({ ok: true, attempts: 0, locked: false });
        }
        const kind = ['screenshot', 'print', 'blur'].includes(String((req.body || {}).kind)) ? String((req.body || {}).kind) : 'screenshot';
        const page = String((req.body || {}).page || '').slice(0, 128);
        let p = await getPool();
        if (!p) return res.json({ ok: true, attempts: 0, locked: false });
        await p.query('INSERT INTO app_guard_log (user_id, kind, page) VALUES (?, ?, ?)', [req.auth.userId, kind, page]);
        const [[{ c }]] = await p.query(
            `SELECT COUNT(*) c FROM app_guard_log
             WHERE user_id = ? AND kind IN ('screenshot','print') AND created_at > DATE_SUB(NOW(), INTERVAL ? HOUR)`,
            [req.auth.userId, GUARD_WINDOW_H]);
        const locked = c >= GUARD_LIMIT;
        if (locked) {
            try { await p.query('DELETE FROM app_sessions WHERE user_id = ?', [req.auth.userId]); } catch {}
        }
        res.json({ ok: true, attempts: c, locked });
    } catch { res.json({ ok: true, attempts: 0, locked: false }); }
});

app.get('/api/security/guard-events', requireSuperAdmin, async (req, res) => {
    try {
        let p = await getPool();
        if (!p) return res.json({ events: [] });
        const [rows] = await p.query(
            `SELECT g.id, g.kind, g.page, g.created_at, u.email, u.name
             FROM app_guard_log g JOIN app_users u ON u.id = g.user_id
             ORDER BY g.created_at DESC LIMIT 100`);
        res.json({ events: rows });
    } catch (e) {
        res.json({ events: [] });
    }
});

// ── Composite hero vehicle image with background ──────────────
const bgImagePath = path.join(__dirname, '..', 'Backgrond Image', 'Background image.png');
const compositeCache = new Map();

app.get('/api/vehicle-image/hero', async (req, res) => {
    try {
        let file = req.query.file;
        if (!file) return res.status(400).json({ error: 'file query param required' });
        let safeFile = path.basename(file);

        if (globalThis.__TALLY_WORKER_ENV) {
            const assetUrl = new URL('/images/' + encodeURIComponent(safeFile), 'https://assets.internal');
            const asset = await globalThis.__TALLY_WORKER_ENV.ASSETS.fetch(new Request(assetUrl));
            if (!asset.ok || (asset.headers.get('content-type') || '').includes('text/html')) return res.sendStatus(404);
            return res.status(asset.status).set('Content-Type', asset.headers.get('content-type') || 'image/png')
                .send(Buffer.from(await asset.arrayBuffer()));
        }

        // Check cache
        if (compositeCache.has(safeFile)) {
            return res.type('png').send(compositeCache.get(safeFile));
        }

        let vehiclePath = path.join(reImageDir, safeFile);
        if (!fs.existsSync(vehiclePath)) {
            return res.status(404).json({ error: 'Vehicle image not found' });
        }

        // Load background + vehicle, composite
        let vehicleBuf = fs.readFileSync(vehiclePath);
        const sharp = require(['sh', 'arp'].join(''));
        let vMeta = await sharp(vehicleBuf).metadata();
        let w = vMeta.width, h = vMeta.height;

        let result;
        if (fs.existsSync(bgImagePath)) {
            let bgBuf = fs.readFileSync(bgImagePath);
            result = await sharp(bgBuf)
                .resize(w, h, { fit: 'cover' })
                .composite([{ input: vehicleBuf, gravity: 'center' }])
                .png()
                .toBuffer();
        } else {
            result = vehicleBuf; // no background, serve raw
        }

        compositeCache.set(safeFile, result);
        res.type('png').send(result);
    } catch (err) {
        console.error('Composite error:', err.message);
        let vehiclePath = path.join(reImageDir, path.basename(req.query.file || ''));
        if (fs.existsSync(vehiclePath)) {
            res.sendFile(vehiclePath);
        } else {
            res.status(500).json({ error: err.message });
        }
    }
});

function findConfig() {
    if (localCompany) {
        const file = path.join(localCompany.directory,'local-config.json');
        const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')).tally : {};
        const { tallyName, tallyHost, tallyPort } = localCompany.plan;
        return { database:{ technology:'json', schema:'legacy_automotive' }, tally:{ ...saved,
            definition:'tally-export-config.yaml', server:tallyHost, port:tallyPort, company:tallyName, frequency:0, sync:'full', batchsize:5000 } };
    }
    let dirs = [__dirname, path.join(__dirname, '..'), process.cwd()];
    for (let d of dirs) {
        let f = path.join(d, 'config.json');
        if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    }
    return null;
}

function readConfig() {
    let cfg = findConfig() || { database: {}, tally: {} };
    let hasEnv = process.env.DB_HOST || process.env.DB_PORT || process.env.DB_SCHEMA || process.env.DB_USER || process.env.DB_PASSWORD || process.env.DB_TECHNOLOGY;
    if (hasEnv) {
        cfg.database = cfg.database || {};
        if (process.env.DB_HOST) cfg.database.server = process.env.DB_HOST;
        if (process.env.DB_PORT) cfg.database.port = parseInt(process.env.DB_PORT, 10) || cfg.database.port;
        if (process.env.DB_SCHEMA) cfg.database.schema = process.env.DB_SCHEMA;
        if (process.env.DB_USER) cfg.database.username = process.env.DB_USER;
        if (process.env.DB_PASSWORD) cfg.database.password = process.env.DB_PASSWORD;
        cfg.database.technology = process.env.DB_TECHNOLOGY || cfg.database.technology || 'mysql';
        if (process.env.DB_SSL === '0') cfg.database.ssl = false;
        else if (process.env.DB_SSL === '1' || /aivencloud\.com/i.test(String(process.env.DB_HOST || ''))) {
            cfg.database.ssl = cfg.database.ssl || true;
        }
    }
    if (cfg.database && cfg.database.server) {
        let norm = String(cfg.database.server).trim().replace(/^mysq1/i, 'mysql');
        if (norm !== cfg.database.server) {
            cfg.database.server = norm;
            cfg.database._hostCorrected = true;
        }
    }
    return cfg;
}

function localCloudSiteUrl() {
    if (localCompany) return localCompany.plan.siteUrl;
    // The local dashboard is a read-only view of the Worker deployment target.
    // Read the same Wrangler file used by the Publish flow so it cannot show a
    // stale hard-coded workers.dev address after a custom domain is adopted.
    try {
        const file = path.join(__dirname, '..', 'cloudflare', 'wrangler.access-v2.jsonc');
        const match = fs.readFileSync(file, 'utf8').match(/"SITE_URL"\s*:\s*"([^"]+)"/);
        if (match?.[1]) return match[1];
    } catch {}
    return 'https://legacy-automotive-access-v2.analysis-lodha-global.workers.dev';
}

function databaseSslOptions(databaseConfig) {
    if (!databaseConfig.ssl) return undefined;
    let ca = process.env.DB_SSL_CA || (typeof databaseConfig.ssl === 'object' ? databaseConfig.ssl.ca : '');
    if (typeof ca === 'string' && ca && !ca.includes('-----BEGIN CERTIFICATE-----')) {
        const candidates = [path.resolve(ca), path.resolve(__dirname, '..', ca)];
        const caFile = candidates.find(candidate => fs.existsSync(candidate));
        if (!caFile) throw new Error('Database CA certificate not found: ' + ca);
        ca = fs.readFileSync(caFile, 'utf8');
    }
    return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

function writeConfig(cfg) {
    if (localCompany) {
        const { fromdate, todate } = cfg.tally || {};
        fs.writeFileSync(path.join(localCompany.directory,'local-config.json'), JSON.stringify({ tally:{ fromdate, todate } }));
        return;
    }
    let dirs = [__dirname, path.join(__dirname, '..'), process.cwd()];
    for (let d of dirs) {
        let f = path.join(d, 'config.json');
        if (fs.existsSync(f)) return void fs.writeFileSync(f, JSON.stringify(cfg, null, 2), 'utf8');
    }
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

const VIEW_SQL = `CREATE OR REPLACE VIEW vw_invoice_summary AS
WITH inv AS (
  SELECT v.guid,
    CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') THEN v.voucher_number
      WHEN v.voucher_type LIKE 'Journal%' OR v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN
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

// Cloudflare Worker variables are provided on the Worker env binding, not
// necessarily on process.env. Prefer the binding when deciding the database
// driver so cloud reports always use D1 rather than a stale local connector.
function usesD1() {
    return !!globalThis.__TALLY_WORKER_ENV?.TALLY_DB ||
        String(globalThis.__TALLY_WORKER_ENV?.DB_TECHNOLOGY || process.env.DB_TECHNOLOGY || '').toLowerCase() === 'd1';
}

function createDatabasePool(options = {}) {
    if (!globalThis.__TALLY_WORKER_ENV && !isCloudMode()) throw new Error('Local mode uses SQLite. Cloud database connections are disabled.');
    if (usesD1()) {
        if (globalThis.__TALLY_WORKER_ENV?.TALLY_DB) {
            return new D1DirectPool({ schema: options.database || dbSchema || process.env.DB_SCHEMA });
        }
        return new D1BridgePool({ schema: options.database || dbSchema || process.env.DB_SCHEMA });
    }
    return mysql.createPool(options);
}

async function getPool() {
    if (!globalThis.__TALLY_WORKER_ENV && !isCloudMode()) {
        if (!pool) {
            const storage = await localStorage();
            const { LocalReportPool } = await import(pathToFileURL(path.join(__dirname,'local-report-pool.mjs')).href);
            pool = new LocalReportPool(localDatabaseFile, storage.LOCAL_SCHEMA, { readOnly:false });
            dbSchema = storage.LOCAL_SCHEMA;
            await pool.query(VIEW_SQL);
        }
        return pool;
    }
    if (pool) {
        try { await pool.query('SELECT 1'); return pool; } catch (e) {
            if (e.message && e.message.includes('closed')) { try { await pool.end(); } catch {} pool = null; }
            else return pool;
        }
    }
    try {
        let cfg = readConfig().database;
        if (dbSchema) cfg.schema = dbSchema;
        else if (cfg.schema) dbSchema = cfg.schema;
        pool = createDatabasePool({
            host: cfg.server, port: cfg.port, database: cfg.schema,
            user: cfg.username, password: cfg.password,
            ssl: databaseSslOptions(cfg),
            waitForConnections: true, connectionLimit: 5, connectTimeout: 5000
        });
        await pool.query('SELECT 1');
        try { await pool.query(VIEW_SQL); } catch (e) { console.error('View error:', e.message); }
        try {
            await pool.query(`CREATE TABLE IF NOT EXISTS budget_master (
                id INT AUTO_INCREMENT PRIMARY KEY,
                financial_year VARCHAR(20) NOT NULL,
                group_name VARCHAR(255) NOT NULL,
                ledger_name VARCHAR(255) NOT NULL,
                annual_budget DECIMAL(17,2) DEFAULT 0,
                growth_percentage DECIMAL(5,2) DEFAULT 0,
                distribution_mode VARCHAR(20) DEFAULT 'equal',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_budget (financial_year, ledger_name(191))
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS budget_monthly (
                id INT AUTO_INCREMENT PRIMARY KEY,
                budget_id INT NOT NULL,
                month INT NOT NULL,
                budget_amount DECIMAL(17,2) DEFAULT 0,
                FOREIGN KEY (budget_id) REFERENCES budget_master(id) ON DELETE CASCADE,
                UNIQUE KEY uq_monthly (budget_id, month)
            )`);
        } catch (e) { console.error('Budget table error:', e.message); }
        await ensureAuthTables(pool);
    } catch {
        pool = null;
        try {
            let cfg = readConfig().database;
            let tmp = createDatabasePool({ host: cfg.server, port: cfg.port, database: cfg.schema, user: cfg.username, password: cfg.password, ssl: databaseSslOptions(cfg), connectionLimit: 2, connectTimeout: 5000 });
            let [candidates] = await tmp.query("SELECT TABLE_SCHEMA s FROM information_schema.TABLES WHERE TABLE_NAME = 'trn_voucher' AND TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')");
            let best = { s: '', cnt: 0 };
            for (let c of candidates) {
                try { let [r] = await tmp.query('SELECT COUNT(*) c FROM `' + c.s + '`.`trn_voucher`'); if (r[0].c > best.cnt) { best = { s: c.s, cnt: r[0].c }; } } catch {}
            }
            await tmp.end();
            if (best.s) {
                dbSchema = best.s;
                cfg.schema = dbSchema;
        pool = createDatabasePool({
            host: cfg.server, port: cfg.port, database: cfg.schema,
            user: cfg.username, password: cfg.password,
            ssl: databaseSslOptions(cfg),
            waitForConnections: true, connectionLimit: 5, connectTimeout: 5000
        });
                await pool.query('SELECT 1');
                try { await pool.query(VIEW_SQL); } catch (e) { console.error('View error:', e.message); }
                try {
                    await pool.query(`CREATE TABLE IF NOT EXISTS budget_master (
                        id INT AUTO_INCREMENT PRIMARY KEY,
                        financial_year VARCHAR(20) NOT NULL,
                        group_name VARCHAR(255) NOT NULL,
                        ledger_name VARCHAR(255) NOT NULL,
                        annual_budget DECIMAL(17,2) DEFAULT 0,
                        growth_percentage DECIMAL(5,2) DEFAULT 0,
                        distribution_mode VARCHAR(20) DEFAULT 'equal',
                        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        UNIQUE KEY uq_budget (financial_year, ledger_name(191))
                    )`);
                    await pool.query(`CREATE TABLE IF NOT EXISTS budget_monthly (
                        id INT AUTO_INCREMENT PRIMARY KEY,
                        budget_id INT NOT NULL,
                        month INT NOT NULL,
                        budget_amount DECIMAL(17,2) DEFAULT 0,
                        FOREIGN KEY (budget_id) REFERENCES budget_master(id) ON DELETE CASCADE,
                        UNIQUE KEY uq_monthly (budget_id, month)
                    )`);
                } catch (e) { console.error('Budget table error:', e.message); }
                await ensureAuthTables(pool);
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
        pool = createDatabasePool({
            host: cfg.server, port: cfg.port, database: cfg.schema,
            user: cfg.username, password: cfg.password,
            ssl: databaseSslOptions(cfg),
            waitForConnections: true, connectionLimit: 5, connectTimeout: 5000
        });
        await pool.query('SELECT 1');
        try { await pool.query(VIEW_SQL); } catch (e) { console.error('View error:', e.message); }
        try {
            await pool.query(`CREATE TABLE IF NOT EXISTS budget_master (
                id INT AUTO_INCREMENT PRIMARY KEY,
                financial_year VARCHAR(20) NOT NULL,
                group_name VARCHAR(255) NOT NULL,
                ledger_name VARCHAR(255) NOT NULL,
                annual_budget DECIMAL(17,2) DEFAULT 0,
                growth_percentage DECIMAL(5,2) DEFAULT 0,
                distribution_mode VARCHAR(20) DEFAULT 'equal',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_budget (financial_year, ledger_name(191))
            )`);
            await pool.query(`CREATE TABLE IF NOT EXISTS budget_monthly (
                id INT AUTO_INCREMENT PRIMARY KEY,
                budget_id INT NOT NULL,
                month INT NOT NULL,
                budget_amount DECIMAL(17,2) DEFAULT 0,
                FOREIGN KEY (budget_id) REFERENCES budget_master(id) ON DELETE CASCADE,
                UNIQUE KEY uq_monthly (budget_id, month)
            )`);
        } catch (e) { console.error('Budget table error:', e.message); }
        await ensureAuthTables(pool);
        return true;
    } catch (e) { pool = null; return false; }
}

async function query(sql, params) {
    let p = await getPool();
    if (!p) {
        if (usesD1() || (!globalThis.__TALLY_WORKER_ENV && !isCloudMode())) throw new Error('Database connection is unavailable');
        return { data: [] };
    }
    try { let [rows] = params ? await p.query(sql, params) : await p.query(sql); return { data: Array.isArray(rows) ? rows : [] }; }
    catch (error) {
        if (usesD1() || (!globalThis.__TALLY_WORKER_ENV && !isCloudMode())) throw error;
        return { data: [] };
    }
}

async function getTallyPLStockRows(from, to) {
    const firstMonth = (from || '0000-00').slice(0, 7);
    const lastMonth = (to || '9999-99').slice(0, 7);
    let rows;
    try {
        const result = await query('SELECT month, from_date "from", to_date "to", opening_stock, closing_stock FROM tally_pl_stock WHERE month >= ? AND month <= ? ORDER BY month', [firstMonth,lastMonth]);
        rows = result.data;
    } catch (error) {
        if (/no such table[^\n]*tally_pl_stock/i.test(error.message)) return [];
        throw error;
    }
    return rows.filter(row => row.month >= firstMonth && row.month <= lastMonth).sort((a, b) => a.month.localeCompare(b.month));
}

async function getTallyPLFinancialRows(from, to) {
    const firstMonth = (from || '0000-00').slice(0, 7);
    const lastMonth = (to || '9999-99').slice(0, 7);
    try {
        const result = await query('SELECT month, from_date "from", to_date "to", sales, direct_income, purchases FROM tally_pl_financials WHERE month >= ? AND month <= ? ORDER BY month', [firstMonth,lastMonth]);
        return result.data.filter(row => row.month >= firstMonth && row.month <= lastMonth).sort((a, b) => a.month.localeCompare(b.month));
    } catch (error) {
        if (/no such table[^\n]*tally_pl_financials/i.test(error.message)) return [];
        throw error;
    }
}
async function getTallyPLStock(from, to) {
    const selected = await getTallyPLStockRows(from, to) || [];
    if (!selected.length) return null;
    return {
        opening: selected[0].opening_stock == null ? null : Number(selected[0].opening_stock),
        closing: selected[selected.length - 1].closing_stock == null ? null : Number(selected[selected.length - 1].closing_stock),
        from: selected[0].from,
        to: selected[selected.length - 1].to,
    };
}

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

function normInv(s) { return (s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

function parseExcelDate(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'number' || (typeof v === 'string' && /^\d{4,}$/.test(v.trim()))) {
        let num = typeof v === 'number' ? v : parseFloat(v);
        if (num > 1000) {
            let s = num > 59 ? num - 1 : num;
            let d = new Date(1899, 11, 30);
            d.setDate(d.getDate() + Math.floor(s));
            return String(d.getDate()).padStart(2,'0') + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + d.getFullYear();
        }
    }
    if (v instanceof Date && !isNaN(v)) {
        return String(v.getDate()).padStart(2,'0') + '-' + String(v.getMonth()+1).padStart(2,'0') + '-' + v.getFullYear();
    }
    return String(v).trim();
}

function quote(s) {
  if (s === null || s === undefined) return 'NULL';
  if (typeof s === 'object' && typeof s.getFullYear === 'function') s = s.getFullYear() + '-' + String(s.getMonth()+1).padStart(2,'0') + '-' + String(s.getDate()).padStart(2,'0');
  return "'" + String(s).replace(/'/g, "''") + "'";
}

const insights = createInsightsModule(query, quote);

async function computeStockWA(periodFrom, toDate, op, groupFilter) {
  let p = await getPool(); if (!p) return { total: 0, items: [] };
  let endCond = op === 'os' ? '<' : '<=';
  let grpClause = '';
  if (groupFilter === 'Vehicles') grpClause = " AND (sg.parent = 'Vehicles' OR sg.name = 'Vehicles')";
  else if (groupFilter === 'Accessories') grpClause = " AND (sg.parent = 'Accessories' OR sg.name = 'Accessories')";
  let [txns] = await p.query(`
    SELECT i.item, v.date, v.voucher_type, i.quantity, i.rate, i.amount
    FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid
    JOIN mst_stock_item s ON i.item=s.name
    LEFT JOIN mst_stock_group sg ON s.parent = sg.name
    WHERE v.date>=? AND v.date${endCond}?
      AND (sg.parent IN ('Accessories','Vehicles') OR sg.name IN ('Accessories','Vehicles') OR COALESCE(s.parent,'')='')
      ${grpClause}
    ORDER BY i.item, v.date, v.guid
  `, [periodFrom, toDate]);
  let grouped = {};
  for (let t of txns) { if (!grouped[t.item]) grouped[t.item] = []; grouped[t.item].push(t); }
  let total = 0, items = [];
  for (let [name, list] of Object.entries(grouped)) {
    let netQty = 0, lastRate = 0;
    for (let t of list) netQty += +t.quantity;
    if (netQty === 0) continue;
    let rQty = 0, rVal = 0;
    for (let t of list) {
      let q = +t.quantity, a = +t.amount;
      if (q > 0) {
        if (t.voucher_type === 'Credit Note') {
          if (rQty > 0) {
            let waRate = rVal / rQty;
            rQty += q; rVal += q * waRate;
          } else if (rQty < 0) {
            let fill = Math.min(q, -rQty);
            rQty += fill; q -= fill;
            if (q > 0) rQty += q;
          } else { rQty += q; }
        } else {
          lastRate = Math.abs(a) / q;
          if (rQty < 0) {
            let fill = Math.min(q, -rQty);
            rQty += fill; q -= fill;
            if (q > 0) { let rate = Math.abs(a) / (+t.quantity); rQty += q; rVal += q * rate; }
          } else { rQty += q; rVal += Math.abs(a); }
        }
      } else if (q < 0) {
        if (rQty > 0) { let rate = rVal / rQty; let consume = Math.min(Math.abs(q), rQty); rQty -= consume; rVal -= consume * rate; q += consume; }
        if (q < 0) rQty += q;
      }
    }
    let value = rQty > 0 ? rVal : (rQty < 0 && lastRate > 0 ? rQty * lastRate : 0);
    items.push({ item: name, value: Math.round(value * 100) / 100, qty: netQty });
    total += value;
  }
  return { total: Math.round(total * 100) / 100, items };
}

function qlike(s) { return "'%" + s.replace(/'/g, "''") + "%'"; }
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

function extractChassisEngine(narration) {
    let r = { chassis: [], engines: [] };
    if (!narration) return r;
    r.chassis = [...narration.matchAll(/ME3[A-Z0-9]{14}/g)].map(m => m[0]).filter((v, i, a) => a.indexOf(v) === i);
    let rest = narration.replace(/ME3[A-Z0-9]{14}/g, '');
    let engCandidates = [...rest.matchAll(/(?:ENG(?:INE)?\s*(?:NO[.:]?\s*)?)([A-Z0-9]{6,})/gi)].map(m => m[1].trim());
    let standalone = [...rest.matchAll(/\b([A-Z0-9]{4}[A-Z]{3}\d{7})\b/g)].map(m => m[1]);
    r.engines = [...new Set([...engCandidates, ...standalone])].filter(v => v.length >= 6);
    return r;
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

app.get('/api/debug-db', async (req, res) => {
    try {
        let p = await getPool();
        if (!p) return res.json({ error: 'No pool' });
        let r1 = await p.query("SELECT COUNT(*) as c FROM trn_accounting");
        let r2 = await p.query("SELECT COUNT(*) as c FROM trn_inventory");
        let r3 = await p.query("SELECT COUNT(*) as c FROM trn_bill");
        let r4 = await p.query("SELECT guid, COUNT(*) FROM trn_accounting GROUP BY guid LIMIT 5");
        let r5 = await p.query("SELECT * FROM vw_invoice_summary ORDER BY date DESC LIMIT 20");
        res.json({
            accounting_total: r1[0][0].c,
            inventory_total: r2[0][0].c,
            bills_total: r3[0][0].c,
            sample_accounting_guids: r4[0],
            sample_invoices: r5[0]
        });
    } catch (e) { res.json({ error: e.message }); }
});

app.post('/api/test-tally', async (req, res) => {
    let { host = 'localhost', port = 9000 } = req.body || {};
    if (localCompany) {
        host = localCompany.plan.tallyHost;
        port = localCompany.plan.tallyPort;
    }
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
        if (!localCompany) writeConfig(cfg);
        const workspaceCompany = localCompany?.plan.tallyName || 'LEGACY AUTOMOTIVE';
        const matchingCompany = companies.some(company => company.name.trim().toUpperCase() === workspaceCompany.trim().toUpperCase());
        let scanIssue = !matchingCompany ? `Open ${workspaceCompany} in Tally, then test the connection again.` : '';
        if (!scanIssue) {
            try { await verifyLocalCompany({server:host,port}); }
            catch (error) { scanIssue = error.message; }
        }
        res.json({ success: true, companies, workspaceCompany, scanIssue });
    } catch (e) {
        res.json({ success: false, error: 'Unable to connect to Tally at ' + host + ':' + port + '. Ensure Tally Prime is running and XML port is enabled.' });
    }
});

let localScanRunning = false;
async function performLocalScan(body, progress, signal) {
    if (globalThis.__TALLY_WORKER_ENV || isCloudMode()) throw new Error('Start Scan on the Tally computer.');
    if (localScanRunning || localCloudSync.state === 'running') throw new Error('Wait for the current scan or publish to finish.');
    localScanRunning = true;
    try {
        const config = readConfig();
        config.tally ||= {};
        const expectedCompany = localCompany?.plan.tallyName || 'LEGACY AUTOMOTIVE';
        if (String(body.companyName || config.tally.company || '').trim().toUpperCase() !== expectedCompany.trim().toUpperCase()) {
            throw new Error(`This local workspace is for ${expectedCompany}. Open the matching company workspace before scanning.`);
        }
        config.tally.company = expectedCompany;
        if (localCompany) { config.tally.server = localCompany.plan.tallyHost; config.tally.port = localCompany.plan.tallyPort; }
        if (body.fromDate) config.tally.fromdate = body.fromDate;
        if (body.toDate) config.tally.todate = body.toDate;
        writeConfig(config);
        const { scanToLocalDatabase } = await import(pathToFileURL(path.join(__dirname,'local-scan.mjs')).href);
        const result = await scanToLocalDatabase({ projectDir:path.resolve(__dirname,'..'),file:localDatabaseFile,config,progress,signal,
            workspaceDir:localCompany ? path.join(localCompany.directory,'scan') : undefined,
            verifyCompany:() => verifyLocalCompany(config.tally) });
        if (pool) { await pool.end(); pool = null; }
        return result;
    } finally { localScanRunning = false; }
}
app.post('/api/scan', localSyncRequest, async (req,res) => {
    try { const log=[]; const scan = await performLocalScan(req.body || {},line => log.push(line));res.json({success:true,log,database:'Local SQLite',scan}); }
    catch(error) { res.status(400).json({success:false,error:error.message}); }
});
app.post('/api/scan-stream', localSyncRequest, async (req,res) => {
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'});
    const abort = new AbortController();
    res.on('close',()=>{ if(!res.writableEnded) abort.abort(); });
    const send = (event,value) => { if(!res.destroyed)res.write('event: '+event+'\ndata: '+JSON.stringify(value)+'\n\n'); };
    let percent=2;
    const heartbeat=setInterval(()=>{if(!res.destroyed)res.write(':heartbeat\n\n');},5000);
    try {
        const scan = await performLocalScan(req.body || {},message => {percent=Math.min(98,percent+1);send('progress',{percent,message});},abort.signal);
        send('progress',{percent:100,message:'Scan saved to local SQLite. Review locally, then publish manually.'});
        send('complete',{success:true,database:'Local SQLite',scan});
    } catch(error) {send('complete',{success:false,error:error.message});}
    finally {clearInterval(heartbeat);res.end();}
});
app.post('/api/scan-all', localSyncRequest, async (req,res) => {
    if (req.body?.companies?.length !== 1) return res.status(400).json({success:false,error:'Local SQLite holds the selected company. Select one company for Scan.'});
    try {const scan=await performLocalScan({...req.body,companyName:req.body.companies[0]},()=>{});res.json({success:true,results:[{company:scan.company,database:'Local SQLite'}]});}
    catch(error){res.status(400).json({success:false,error:error.message});}
});

app.get('/api/databases', async (req, res) => {
    if (!globalThis.__TALLY_WORKER_ENV && !isCloudMode()) { const storage=await localStorage();const status=storage.localDatabaseStatus(localDatabaseFile);return res.json({databases:[{name:'Local SQLite',count:status.vouchers || 0}],active:'Local SQLite'}); }
    if (globalThis.__TALLY_WORKER_ENV) return res.json({ databases: [{ name: dbSchema || process.env.DB_SCHEMA, count: null }], active: dbSchema || process.env.DB_SCHEMA });
    let cfg = readConfig().database;
    let tmp;
    try {
        tmp = createDatabasePool({ host: cfg.server, port: cfg.port, database: cfg.schema, user: cfg.username, password: cfg.password, ssl: databaseSslOptions(cfg), connectionLimit: 2, connectTimeout: 5000 });
        await tmp.query('SELECT 1');
    } catch { return res.json({ databases: [], active: dbSchema || '' }); }
    try {
        let [candidates] = await tmp.query("SELECT TABLE_SCHEMA s FROM information_schema.TABLES WHERE TABLE_NAME = 'trn_voucher' AND TABLE_SCHEMA NOT IN ('mysql','information_schema','performance_schema','sys')");
        let result = [];
        for (let c of candidates) {
            try { let [r] = await tmp.query('SELECT COUNT(*) c FROM \`' + c.s + '\`.\`trn_voucher\`'); result.push({ name: c.s, count: r[0].c }); } catch {}
        }
        await tmp.end();
        res.json({ databases: result.sort((a, b) => b.count - a.count), active: dbSchema || '' });
    } catch (e) { await tmp.end().catch(()=>{}); res.json({ databases: [], active: dbSchema || '' }); }
});

app.post('/api/select-database', async (req, res) => {
    if (!globalThis.__TALLY_WORKER_ENV && !isCloudMode()) return res.json({success:true,database:'Local SQLite'});
    if (globalThis.__TALLY_WORKER_ENV) return res.status(400).json({ error: 'The Cloudflare D1 database is selected in the deployment configuration.' });
    let name = req.body.database;
    if (!name) return res.status(400).json({ error: 'database name required' });
    let ok = await setActiveDatabase(name);
    if (ok) res.json({ success: true, database: dbSchema });
    else res.status(500).json({ error: 'Failed to connect to ' + name });
});

app.get('/api/deploy-mode', (req, res) => {
    let cfg = readConfig();
    const worker = globalThis.__TALLY_WORKER_ENV;
    res.json({ cloud: (process.env.DEPLOY_MODE === 'cloud' || !!worker), authProvider: ['access','access_v2'].includes(worker?.AUTH_MODE) ? 'Cloudflare Access' : 'Kinde', accessVersion: worker?.AUTH_MODE === 'access_v2' ? 2 : 1, siteUrl: worker ? '' : localCloudSiteUrl(), workspaceName: worker?.REPORT_COMPANY_NAME || localCompany?.plan.name, companyWorkspace: !!localCompany, tallyHost:localCompany?.plan.tallyHost, tallyPort:localCompany?.plan.tallyPort, hostCorrected: !!(cfg.database && cfg.database._hostCorrected) });
});

// Publish the database populated by the existing Scan flow from this computer.
const localCloudSync = { state: 'idle', startedAt: null, finishedAt: null, output: '', progress: null };
function localSyncRequest(req, res, next) {
    if (globalThis.__TALLY_WORKER_ENV || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress))
        return res.status(403).json({ error: 'Start this upload from the Tally computer.' });
    const origin = req.get('origin');
    if (origin && !['localhost', '127.0.0.1'].includes(new URL(origin).hostname))
        return res.status(403).json({ error: 'Open the local dashboard to start the upload.' });
    next();
}
// Image creation is deliberately local: neither the key nor source photos are sent to D1.
const vehicleImageDir = path.resolve(__dirname, '..', '.local', 'vehicle-images');
const vehicleKeyFile = path.resolve(__dirname, '..', '.local', 'image-api-key.sealed');
const geminiVehicleKeyFile = path.resolve(__dirname, '..', '.local', 'gemini-image-api-key.sealed');
const vehicleKeyMaster = path.resolve(__dirname, '..', '.local', 'image-key-master.bin');
const vehicleManifestFile = path.join(reImageDir, 'approved-vehicle-images.json');
function vehicleProvider(value) {
    if (value === 'cloudflare') return 'cloudflare';
    if (value === 'gemini') return 'gemini';
    if (value === 'openai' || value === undefined || value === null || value === '') return 'openai';
    throw new Error('Select OpenAI or Gemini as the image provider.');
}
function vehicleProviderKeyFile(provider) { return provider === 'cloudflare' ? path.join(path.dirname(vehicleKeyFile), 'cloudflare-image-api-key.sealed') : provider === 'gemini' ? geminiVehicleKeyFile : vehicleKeyFile; }
const cloudImageConfigFile = path.join(path.dirname(vehicleKeyFile), 'cloudflare-image-config.json');
function cloudImageConfig() { return fs.existsSync(cloudImageConfigFile) ? JSON.parse(fs.readFileSync(cloudImageConfigFile, 'utf8')) : {}; }
function cloudImageHeaders(key) { const config = cloudImageConfig(); return config.authType === 'global' ? { 'X-Auth-Key': key, 'X-Auth-Email': config.email } : { Authorization: 'Bearer ' + key }; }
function vehicleProviderKey(provider) {
    const envKey = provider === 'cloudflare' ? process.env.CLOUDFLARE_IMAGE_API_TOKEN : provider === 'gemini' ? process.env.GEMINI_API_KEY : process.env.OPENAI_API_KEY;
    const keyFile = vehicleProviderKeyFile(provider);
    return envKey || (fs.existsSync(keyFile) ? imageKey('decrypt', fs.readFileSync(keyFile, 'utf8')) : '');
}
function imageKey(action, value = '') {
    const crypto = require('crypto');
    if (action === 'encrypt') {
        const localDir = path.dirname(vehicleKeyFile);
        fs.mkdirSync(localDir, { recursive: true });
        if (process.platform === 'win32') {
            const identity = spawnSync('whoami.exe', ['/user'], { encoding: 'utf8', windowsHide: true });
            const sid = identity.stdout.match(/S-1-5-[\d-]+/i)?.[0];
            if (!sid) throw new Error('Could not identify the Windows user for key protection.');
            const acl = spawnSync('icacls.exe', [localDir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { encoding: 'utf8', windowsHide: true });
            if (acl.status !== 0) throw new Error('Could not restrict access to the local image key folder.');
        }
        if (!fs.existsSync(vehicleKeyMaster)) fs.writeFileSync(vehicleKeyMaster, crypto.randomBytes(32), { mode: 0o600 });
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', fs.readFileSync(vehicleKeyMaster), iv);
        const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    }
    const bytes = Buffer.from(value, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', fs.readFileSync(vehicleKeyMaster), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}
function imageRecord(name) {
    if (!name || name.length > 180 || /[<>]/.test(name)) throw new Error('Enter a valid Tally vehicle name.');
    const id = sha256(name.trim()).slice(0, 24);
    fs.mkdirSync(vehicleImageDir, { recursive: true });
    const file = path.join(vehicleImageDir, id + '.json');
    return { id, file, data: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { name: name.trim() } };
}
function savedVehicleImageNames() {
    const stored = !fs.existsSync(vehicleImageDir) ? [] : fs.readdirSync(vehicleImageDir).filter(name => name.endsWith('.json')).flatMap(file => {
        try { const name = JSON.parse(fs.readFileSync(path.join(vehicleImageDir, file), 'utf8')).name; return typeof name === 'string' ? [name] : []; }
        catch { return []; }
    });
    let mappings = {};
    try { mappings = JSON.parse(fs.readFileSync(path.join(__dirname,'bike-name-mapping.json'),'utf8')).mappings || {}; } catch {}
    return [...new Set([...stored,...Object.keys(mappings).filter(name => mappings[name]?.images?.studio)])];
}
function resolveSavedVehicleImageName(input) {
    const normalized = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const query = normalized(input);
    const names = savedVehicleImageNames();
    const exact = names.find(name => normalized(name) === query);
    if (exact) return exact;
    if (query.length < 12) return input;
    const matches = names.filter(name => normalized(name).startsWith(query));
    return matches.length === 1 ? matches[0] : input;
}
function imagePublicRecord(data) {
    const drafts = {};
    for (const provider of ['openai','gemini','cloudflare']) if (data.drafts?.[provider] || (provider === 'openai' && data.draft)) drafts[provider] = '/api/vehicle-images/file?name=' + encodeURIComponent(data.name) + '&kind=draft&provider=' + provider;
    return { name: data.name, reference: data.reference ? '/api/vehicle-images/file?name=' + encodeURIComponent(data.name) + '&kind=reference' : '', drafts, draftModels: data.draftModels || {}, approved: data.approved || null };
}
app.get('/api/vehicle-images/status', localSyncRequest, (req, res) => {
    try { const provider = vehicleProvider(req.query.provider); res.json({ provider, keySaved: !!(fs.existsSync(vehicleProviderKeyFile(provider)) || (provider === 'cloudflare' ? process.env.CLOUDFLARE_IMAGE_API_TOKEN : provider === 'gemini' ? process.env.GEMINI_API_KEY : process.env.OPENAI_API_KEY)), ...(provider === 'cloudflare' ? { config: cloudImageConfig() } : {}) }); }
    catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/vehicle-images/key', localSyncRequest, (req, res) => {
    try {
        const provider = vehicleProvider(req.body.provider);
        const key = String(req.body.key || '').trim();
        if (provider === 'cloudflare') {
            if (!/^[a-f0-9]{32}$/i.test(String(req.body.accountId || ''))) return res.status(400).json({ error: 'Enter the 32-character Cloudflare account ID.' });
            if (req.body.authType === 'global' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(req.body.email || ''))) return res.status(400).json({ error: 'Enter the Cloudflare account email for a Global API key.' });
            if (!/^[\x21-\x7E]{16,512}$/.test(key)) return res.status(400).json({ error: 'Enter a Cloudflare API token or key.' });
            fs.mkdirSync(path.dirname(vehicleKeyFile), { recursive: true });
            fs.writeFileSync(vehicleProviderKeyFile(provider), imageKey('encrypt', key), { mode: 0o600 });
            fs.writeFileSync(cloudImageConfigFile, JSON.stringify({accountId:req.body.accountId, authType:req.body.authType === 'global' ? 'global' : 'token', email:req.body.authType === 'global' ? req.body.email : ''}));
            return res.json({provider,keySaved:true});
        }
        if (provider === 'openai' ? !/^sk-[A-Za-z0-9_-]{12,}$/.test(key) : !/^[\x21-\x7E]{16,512}$/.test(key)) return res.status(400).json({ error: provider === 'gemini' ? 'Gemini key must be 16–512 characters without spaces. Google will verify it with Test connection.' : 'Enter a valid OpenAI API key.' });
        fs.mkdirSync(path.dirname(vehicleKeyFile), { recursive: true });
        fs.writeFileSync(vehicleProviderKeyFile(provider), imageKey('encrypt', key), { mode: 0o600 });
        res.json({ provider, keySaved: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/vehicle-images/test', localSyncRequest, async (req, res) => {
    try {
        const provider = vehicleProvider(req.body.provider);
        const key = vehicleProviderKey(provider);
        if (!key) return res.status(409).json({ error: 'Save an image API key first.' });
        const response = provider === 'cloudflare'
            ? await fetch('https://api.cloudflare.com/client/v4/accounts/' + cloudImageConfig().accountId + '/ai/models/search', {headers:cloudImageHeaders(key),signal:AbortSignal.timeout(15000)})
            : provider === 'gemini'
            ? await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15000) })
            : await fetch('https://api.openai.com/v1/models', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(15000) });
        if (!response.ok) return res.status(502).json({ error: response.status === 401 ? 'The API key was rejected. Check the key and save it again.' : `Image provider returned HTTP ${response.status}.` });
        res.json({ provider, connected: true });
    } catch (e) { res.status(502).json({ error: 'Could not reach the image provider: ' + e.message }); }
});
app.get('/api/vehicle-images/item', localSyncRequest, async (req, res) => {
    try {
        const item = imageRecord(resolveSavedVehicleImageName(String(req.query.name || '')));
        if (!item.data.reference) {
            let mappings = {};
            try { mappings = JSON.parse(fs.readFileSync(path.join(__dirname,'bike-name-mapping.json'),'utf8')).mappings || {}; } catch {}
            const src = mappings[item.data.name]?.images?.studio;
            if (src?.startsWith('/images/')) {
                const file = path.join(reImageDir,path.basename(decodeURIComponent(src.slice(8))));
                if (fs.existsSync(file)) {
                    const sharp = require('sharp');
                    await sharp(file).rotate().webp({quality:90}).toFile(path.join(vehicleImageDir,item.id+'-reference.webp'));
                    item.data.reference = true;
                    fs.writeFileSync(item.file,JSON.stringify(item.data));
                }
            }
        }
        res.set('Cache-Control','no-store').json(imagePublicRecord(item.data));
    }
    catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/vehicle-images/catalogue', localSyncRequest, (req, res) => res.json({ names: savedVehicleImageNames() }));
app.get('/api/vehicle-images/file', localSyncRequest, (req, res) => {
    try {
        const { data, id } = imageRecord(String(req.query.name || ''));
        const kind = req.query.kind === 'draft' ? 'draft' : 'reference';
        const provider = vehicleProvider(req.query.provider);
        if (kind === 'reference' ? !data.reference : !(data.drafts?.[provider] || (provider === 'openai' && data.draft))) return res.sendStatus(404);
        const file = kind === 'reference' ? `${id}-reference.webp` : (data.drafts?.[provider] ? `${id}-draft-${provider}.webp` : `${id}-draft.webp`);
        const imagePath = path.join(vehicleImageDir, file);
        if (!fs.existsSync(imagePath)) return res.sendStatus(404);
        res.set('Cache-Control', 'no-store').type('image/webp').send(fs.readFileSync(imagePath));
    } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/vehicle-images/reference', localSyncRequest, async (req, res) => {
    try {
        const item = imageRecord(String(req.body.name || ''));
        const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.image || ''));
        if (!match) return res.status(400).json({ error: 'Choose a PNG, JPEG, or WebP reference photo.' });
        const bytes = Buffer.from(match[2], 'base64');
        if (bytes.length > 8 * 1024 * 1024) return res.status(413).json({ error: 'Reference photo must be under 8 MB.' });
        const sharp = require('sharp');
        const meta = await sharp(bytes).metadata();
        if (!['png','jpeg','webp'].includes(meta.format) || meta.width < 300 || meta.height < 200) throw new Error('Use a clear vehicle photo at least 300 × 200 pixels.');
        await sharp(bytes).rotate().resize(1600, 1200, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 90 }).toFile(path.join(vehicleImageDir, item.id + '-reference.webp'));
        item.data.reference = true;
        item.data.draft = false;
        item.data.drafts = {};
        fs.writeFileSync(item.file, JSON.stringify(item.data));
        res.json(imagePublicRecord(item.data));
    } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/vehicle-images/generate', localSyncRequest, async (req, res) => {
    try {
        const provider = vehicleProvider(req.body.provider);
        const model = provider === 'gemini' && ['gemini-nano-banana-2.1','gemini-3-pro-image','gemini-3.1-flash-lite-image'].includes(req.body.model)
            ? req.body.model : 'gemini-nano-banana-2.1';
        const item = imageRecord(String(req.body.name || ''));
        if (!item.data.reference) return res.status(409).json({ error: 'Add the exact reference photo first.' });
        const key = vehicleProviderKey(provider);
        if (!key) return res.status(409).json({ error: 'Save an image API key first.' });
        const source = fs.readFileSync(path.join(vehicleImageDir, item.id + '-reference.webp'));
        if (provider === 'cloudflare') {
            const cfModel = ['@cf/black-forest-labs/flux-2-klein-9b','@cf/black-forest-labs/flux-2-dev'].includes(req.body.model) ? req.body.model : '@cf/black-forest-labs/flux-2-klein-9b';
            const sharp = require('sharp');
            const reference = await sharp(source).resize(511,511,{fit:'inside',withoutEnlargement:true}).png().toBuffer();
            const form = new FormData();
            form.append('prompt', `Create a studio image of the exact motorcycle in reference image 0 for ${item.data.name}. Preserve its colour, shape, parts, logos and labels. Show the entire motorcycle on one ground line. Do not invent details.`);
            form.append('input_image_0', new Blob([reference], {type:'image/png'}), 'reference.png');
            form.append('width','1024'); form.append('height','768');
            const response = await fetch('https://api.cloudflare.com/client/v4/accounts/' + cloudImageConfig().accountId + '/ai/run/' + cfModel, {method:'POST',headers:cloudImageHeaders(key),body:form,signal:AbortSignal.timeout(240000)});
            const result = await response.json();
            if (!response.ok || !result.result?.image) throw new Error(result.errors?.[0]?.message || 'Cloudflare did not return an image. Check Workers AI permission and quota.');
            await sharp(Buffer.from(result.result.image,'base64')).webp({quality:90}).toFile(path.join(vehicleImageDir,item.id+'-draft-cloudflare.webp'));
            item.data.drafts = {...item.data.drafts,cloudflare:true}; item.data.draftModels = {...item.data.draftModels,cloudflare:cfModel};
            fs.writeFileSync(item.file,JSON.stringify(item.data));
            return res.json(imagePublicRecord(item.data));
        }
        const prompt = `Create a premium studio cutout of the EXACT motorcycle shown in the reference photo for Tally item "${item.data.name}". Preserve the exact model, body shape, fuel tank, seat, wheels, exhaust, colour, trim, logos and all readable labels. Show the entire motorcycle side-on, wheels touching one ground line. Remove only the background. Do not invent branding, alter parts, or add text. If a detail is uncertain, retain the reference detail.`;
        const response = provider === 'gemini'
            ? await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
                method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model, input: [{ type: 'text', text: prompt }, { type: 'image', mime_type: 'image/webp', data: source.toString('base64') }], response_format: { type: 'image', aspect_ratio: '3:2', image_size: model === 'gemini-3.1-flash-lite-image' ? '1K' : '2K' } })
            })
            : await fetch('https://api.openai.com/v1/images/edits', {
                method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'gpt-image-2.5-sunburst', images: [{ image_url: 'data:image/webp;base64,' + source.toString('base64') }], output_format: 'webp', background: 'transparent', size: '1536x1024', prompt })
            });
        const result = await response.json();
        const imageBase64 = provider === 'gemini'
            ? (result.output_image?.data || result.steps?.filter(step => step.type === 'model_output').flatMap(step => step.content || []).find(block => block.type === 'image')?.data)
            : result.data?.[0]?.b64_json;
        if (!response.ok || !imageBase64) {
            const message = result.error?.message || 'Image service did not return an image.';
            if (provider === 'gemini' && /free tier|limit:\s*0/i.test(message))
                return res.status(409).json({ error: 'Gemini key connected, but Google gives this project no free-tier image quota. Enable Gemini API billing in Google AI Studio, or use the approved original photo. No draft was created.', requiresBilling: true });
            throw new Error(message);
        }
        const sharp = require('sharp');
        await sharp(Buffer.from(imageBase64, 'base64')).webp({ quality: 90 }).toFile(path.join(vehicleImageDir, item.id + '-draft-' + provider + '.webp'));
        item.data.drafts = { ...(item.data.drafts || {}), [provider]: true };
        item.data.draftModels = { ...(item.data.draftModels || {}), [provider]: provider === 'gemini' ? model : 'gpt-image-2.5-sunburst' };
        fs.writeFileSync(item.file, JSON.stringify(item.data));
        res.json(imagePublicRecord(item.data));
    } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/vehicle-images/approve', localSyncRequest, async (req, res) => {
    try {
        const provider = vehicleProvider(req.body.provider);
        const item = imageRecord(String(req.body.name || ''));
        const kind = req.body.kind === 'draft' ? 'draft' : 'reference';
        if (kind === 'reference' ? !item.data.reference : !(item.data.drafts?.[provider] || (provider === 'openai' && item.data.draft))) return res.status(409).json({ error: 'Create this image before approving it.' });
        const file = 'approved-' + item.id + '.webp';
        const sourceFile = kind === 'reference' ? `${item.id}-reference.webp` : (item.data.drafts?.[provider] ? `${item.id}-draft-${provider}.webp` : `${item.id}-draft.webp`);
        const sharp = require('sharp');
        const stats = await sharp(path.join(vehicleImageDir,sourceFile)).stats();
        const transparent = stats.channels.length === 4 && stats.channels[3].min < 255;
        if (kind === 'draft' && !transparent) return res.status(409).json({error:'This draft has a solid background and cannot be used in the Sales hero. Use the transparent catalogue original or upload a transparent PNG/WebP cutout. The draft remains available for review.'});
        fs.copyFileSync(path.join(vehicleImageDir, sourceFile), path.join(reImageDir, file));
        const manifest = fs.existsSync(vehicleManifestFile) ? JSON.parse(fs.readFileSync(vehicleManifestFile, 'utf8')) : {};
        manifest[item.data.name] = { src: '/images/' + file, kind, transparent, provider: kind === 'draft' ? provider : null, model: kind === 'draft' ? item.data.draftModels?.[provider] : null };
        fs.writeFileSync(vehicleManifestFile, JSON.stringify(manifest, null, 2));
        item.data.approved = manifest[item.data.name];
        fs.writeFileSync(item.file, JSON.stringify(item.data));
        res.json(imagePublicRecord(item.data));
    } catch (e) { res.status(500).json({ error: e.message }); }
});
const vehicleImagePublish = { state: 'idle', output: '' };
function acquireWorkerAssetLock() {
    const file = path.resolve(__dirname, '..', '.local', 'worker-assets.lock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lock = fs.openSync(file, 'wx');
    return () => { fs.closeSync(lock); fs.unlinkSync(file); };
}
app.get('/api/vehicle-images/publish', localSyncRequest, (req, res) => res.json(vehicleImagePublish));
app.post('/api/vehicle-images/publish', localSyncRequest, (req, res) => {
    if (localCompany) return res.status(409).json({error:'Image deployment is not available in this company workspace.'});
    if (vehicleImagePublish.state === 'running') return res.status(409).json({ error: 'Image deployment is already running.' });
    if (!fs.existsSync(vehicleManifestFile)) return res.status(409).json({ error: 'Approve at least one vehicle image before publishing.' });
    const cloudDir = path.resolve(__dirname, '..', 'cloudflare');
    const wrangler = path.join(cloudDir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    if (!fs.existsSync(wrangler)) return res.status(500).json({ error: 'Cloudflare deployment tools are missing on this computer.' });
    let releaseAssets;
    try { releaseAssets = acquireWorkerAssetLock(); }
    catch (error) { return res.status(error.code === 'EEXIST' ? 409 : 500).json({ error: error.code === 'EEXIST' ? 'A Worker asset build is already running.' : error.message }); }
    vehicleImagePublish.state = 'running';
    vehicleImagePublish.output = 'Preparing approved image assets…\n';
    const run = (script, args) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, ...args], { cwd: cloudDir, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const add = data => { vehicleImagePublish.output = (vehicleImagePublish.output + data.toString()).slice(-5000); };
        child.stdout.on('data', add); child.stderr.on('data', add);
        child.on('error', reject);
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`${path.basename(script)} exited with code ${code}.`)));
    });
    (async () => {
        try {
            await run(path.join(cloudDir, 'build-assets.mjs'), []);
            vehicleImagePublish.output += '\nDeploying approved images to the Legacy Automotive site…\n';
            await run(wrangler, ['deploy', '--config', 'wrangler.access-v2.jsonc']);
            vehicleImagePublish.state = 'complete';
        } catch (e) { vehicleImagePublish.state = 'failed'; vehicleImagePublish.output += '\n' + e.message; }
        finally { releaseAssets(); }
    })();
    res.status(202).json(vehicleImagePublish);
});
// Deploys interface assets and Worker logic only. It deliberately does not run
// the D1 sync script, so financial data stays untouched.
const localUiDeploy = { state: 'idle', startedAt: null, finishedAt: null, output: '' };
app.get('/api/local-ui-deploy', localSyncRequest, (req,res) => res.json({ ...localUiDeploy, siteUrl:localCloudSiteUrl() }));
app.post('/api/local-ui-deploy', localSyncRequest, (req,res) => {
    if (isCloudMode()) return res.status(403).json({error:'Open the company dashboard on the Tally computer to deploy.'});
    if (localUiDeploy.state === 'running') return res.status(409).json({error:'Interface deployment is already running.'});
    if (localCloudSync.state === 'running') return res.status(409).json({error:'Wait for the data publish to finish before deploying the interface.'});
    const cloudDir=path.resolve(__dirname,'..','cloudflare');
    const wrangler=path.join(cloudDir,'node_modules','wrangler','bin','wrangler.js');
    const buildAssets=path.join(cloudDir,'build-assets.mjs');
    const siteUrl=localCloudSiteUrl();
    if (req.body?.siteUrl && req.body.siteUrl !== siteUrl) return res.status(409).json({error:'The hosted site address changed. Refresh Settings before deploying.'});
    let config;
    try {
        config=localCompany ? companyWorkspace(path.resolve(__dirname,'..'),localCompany.plan.slug).wranglerPath : path.join(cloudDir,'wrangler.access-v2.jsonc');
        if (!fs.existsSync(config)) throw new Error('The company Wrangler configuration is missing.');
    } catch(error) { return res.status(409).json({error:error.message}); }
    if (!fs.existsSync(wrangler) || !fs.existsSync(buildAssets)) return res.status(500).json({error:'Cloudflare deployment tools are missing on this computer.'});
    let releaseAssets;
    try { releaseAssets=acquireWorkerAssetLock(); }
    catch(error) { return res.status(error.code === 'EEXIST' ? 409 : 500).json({error:error.code === 'EEXIST' ? 'A Worker asset build is already running.' : error.message}); }
    Object.assign(localUiDeploy,{state:'running',startedAt:new Date().toISOString(),finishedAt:null,output:'Preparing the locally tested interface assets…\n'});
    const run=(script,args)=>new Promise((resolve,reject)=>{
        const child=spawn(process.execPath,[script,...args],{cwd:cloudDir,env:process.env,windowsHide:true,stdio:['ignore','pipe','pipe']});
        let output='';
        const append=chunk=>{
            const clean=String(chunk).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g,'');
            output=(output+clean).slice(-10000);
            localUiDeploy.output=(localUiDeploy.output+clean).slice(-10000);
        };
        child.stdout.on('data',append);child.stderr.on('data',append);child.on('error',reject);
        child.on('close',code=>code===0?resolve(output):reject(new Error(
            /not authenticated|no access to the specified service|authentication error|not authorized/i.test(output)
                ? 'Wrangler needs Cloudflare Workers write access for this site. Sign in with an authorized account, then retry.'
                : path.basename(script)+' exited with code '+code+'.')));
    });
    (async()=>{
        try {
            await run(buildAssets,[]);
            localUiDeploy.output+=`\nUploading an interface version for ${siteUrl}…\n`;
            const upload=await run(wrangler,['versions','upload','--config',config,'--keep-vars','--message','Deploy interface from local dashboard']);
            const version=upload.match(/Worker Version ID:\s*([0-9a-f-]{36})\b/i)?.[1];
            if (!version) throw new Error('Cloudflare did not return the uploaded Worker version ID.');
            await run(wrangler,['versions','deploy',`${version}@100%`,'--config',config,'--yes','--message','Deploy interface from local dashboard']);
            localUiDeploy.state='complete';
            localUiDeploy.output+='\nInterface deployment complete. Refresh the hosted site to see the update.\n';
        } catch(error) { localUiDeploy.state='failed';localUiDeploy.output+='\n'+error.message+'\n'; }
        finally { releaseAssets(); localUiDeploy.finishedAt=new Date().toISOString(); }
    })();
    res.status(202).json({state:localUiDeploy.state});
});
app.get('/api/local-cloud-sync', localSyncRequest, async (req,res) => {
    try { const storage=await localStorage(); const local=storage.localDatabaseStatus(localDatabaseFile);res.json({...localCloudSync,hasScan:local.ready,local,scanning:localScanRunning}); }
    catch(error){res.status(500).json({error:error.message});}
});
app.post('/api/local-cloud-sync', localSyncRequest, async (req,res) => {
    if (localScanRunning || localCloudSync.state === 'running') return res.status(409).json({error:'Wait for the current scan or publish to finish.'});
    const projectDir=path.resolve(__dirname,'..');
    const publisher=path.join(projectDir,'cloudflare','sync-tally-to-d1.mjs');
    const storage=await localStorage();
    if (!storage.localDatabaseStatus(localDatabaseFile).ready) return res.status(409).json({error:'Run Scan to save data to local SQLite first.'});
    // Publishing is intentionally a strict replacement. The frozen SQLite
    // export has already been validated locally; do not silently merge it
    // into an older cloud period.
    const replaceApprovedSnapshot=req.body?.replaceApprovedSnapshot===true;
    if (!replaceApprovedSnapshot) return res.status(400).json({error:'Confirm replacement of the cloud reporting snapshot before publishing.'});
    // Export the reviewed database, rather than the mutable csv workspace.
    const destination=path.join(localCompany?.directory || path.join(projectDir,'.local'),'publish',String(Date.now()));
    let snapshot;
    try { snapshot=storage.exportLocalPublish({file:localDatabaseFile,destination,expectedCompany:localCompany?.plan.tallyName || 'LEGACY AUTOMOTIVE',expectedGuid:localCompany?.tallyGuid}); }
    catch(error){return res.status(error.code === 'publish_company_mismatch' ? 409 : 500).json({error:error.message});}
    Object.assign(localCloudSync,{state:'running',startedAt:new Date().toISOString(),finishedAt:null,output:'Publishing the reviewed local SQLite snapshot…\n',progress:null});
    const env={...process.env,TALLY_D1_DATABASE:'legacy-automotive-access-v2',TALLY_WRANGLER_CONFIG:'wrangler.access-v2.jsonc',TALLY_MIGRATION_DIR:'.migration/refresh-20261030-final',TALLY_SYNC_STATE_DIR:'.migration/access-v2-sync',TALLY_SOURCE_JSON_DIR:destination,TALLY_PL_STOCK_FILE:path.join(destination,'tally-pl-stock.json')};
    if (localCompany) Object.assign(env,{TALLY_D1_DATABASE:localCompany.plan.database,TALLY_WRANGLER_CONFIG:localCompany.wranglerPath,TALLY_SYNC_STATE_DIR:path.join(localCompany.directory,'publish-state')});
    const append=chunk=>{
        const clean=String(chunk).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g,'');
        localCloudSync.output=(localCloudSync.output+clean).slice(-12000);
        let match; const progress=/SYNC_PROGRESS\s+(\d+)\/(\d+)\s+([^\r\n]+)/g;
        while((match=progress.exec(clean))) localCloudSync.progress={completed:Number(match[1]),total:Number(match[2]),current:match[3].trim()};
        const batchProgress=/SYNC_BATCH(?:_DONE)?\s+(\d+)\/(\d+)\s+([^\r\n]+)/g;
        while((match=batchProgress.exec(clean))) localCloudSync.progress={completed:Number(match[1]),total:Number(match[2]),current:match[3].trim()};
    };
    (async()=>{
        try {
            await new Promise((resolve,reject)=>{
                const args=[publisher,'--apply','--bootstrap-new-db','--use-existing-export','--replace-approved-snapshot'];
                const child=spawn(process.execPath,args,{cwd:projectDir,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
                child.stdout.on('data',append);child.stderr.on('data',append);child.on('error',reject);child.on('close',code=>code===0?resolve():reject(new Error('Cloud publish stopped (exit '+code+'). Your local database is retained.')));
            });
            storage.markLocalPublished(localDatabaseFile,snapshot.revision);
            localCloudSync.state='complete';
        } catch(error){localCloudSync.state='failed';append('\n'+error.message+'\n');}
        finally{localCloudSync.finishedAt=new Date().toISOString();}
    })();
    res.status(202).json({state:localCloudSync.state});
});

app.get('/api/status', async (req, res) => {
    // `query()` intentionally converts SQL failures into empty result sets for
    // dashboard views. Check the pool here first so health checks do not report
    // a false success when the database is unreachable.
    let p = await getPool();
    if (!p) return res.status(503).json({ error: 'Database is unavailable' });
    try { await p.query('SELECT 1'); }
    catch { return res.status(503).json({ error: 'Database is unavailable' }); }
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
    res.json({ database: !globalThis.__TALLY_WORKER_ENV && !isCloudMode() ? 'Local SQLite' : dbSchema || '?', lastSync, voucherCount, accountingCount, inventoryCount, gstRows });
});

app.get('/api/dashboard', async (req, res) => {
    try {
        let { from, to, group } = req.query;
        const cardsOnly = req.query.cardsOnly === '1';
        let grpClause = '';
        if (group === 'Vehicles') grpClause = " AND (sg.parent = 'Vehicles' OR sg.name = 'Vehicles')";
        else if (group === 'Accessories') grpClause = " AND (sg.parent = 'Accessories' OR sg.name = 'Accessories')";
        let baseQ = "SELECT ROUND(COALESCE(-SUM(COALESCE(i.opening_value,0)), 0), 2) opening_stock FROM mst_stock_item i LEFT JOIN mst_stock_group sg ON i.parent = sg.name WHERE (sg.parent IN ('Accessories','Vehicles') OR sg.name IN ('Accessories','Vehicles') OR COALESCE(i.parent,'') = '')" + grpClause;
        // Cheap queries first: base opening + config (needed by the W-A closures)
        let [r, cfgFrom] = cardsOnly ? [{ data: [] }, { data: [] }] : await Promise.all([
            query(baseQ),
            query("SELECT value FROM config WHERE name = 'Period From'")
        ]);
        let baseOpening = +(r.data[0]?.opening_stock || 0);
        let periodFrom = cfgFrom.data[0]?.value || '2025-04-01';
        let opening_stock = baseOpening, closing_stock = baseOpening;
        let financials;
        // Everything else is independent: run in parallel (stock W-A uses the pool directly)
        let jobs = [];
        if (!cardsOnly && from && to) {
            if (from !== periodFrom) jobs.push(computeStockWA(periodFrom, from, 'os', group).then(v => { opening_stock = baseOpening + v.total; }));
            jobs.push(computeStockWA(periodFrom, to, 'cs', group).then(v => { closing_stock = baseOpening + v.total; }));
        }
        jobs.push(getPLReport(from, to).then(report => { financials = totalPLReport(report); }));
        // Check uploaded stock data
        let uploadedOpen = null, uploadedClose = null;
        if (!cardsOnly && from) {
            let monthStart = from.slice(0, 7) + '-01';
            let monthEnd = to.slice(0, 7) + '-01';
            jobs.push(query("SELECT opening_value FROM uploaded_stock WHERE month_date = " + quote(monthStart)).then(upRes => {
                if (upRes.data?.[0]) uploadedOpen = +upRes.data[0].opening_value;
            }));
            jobs.push(query("SELECT closing_value FROM uploaded_stock WHERE month_date = " + quote(monthEnd)).then(upRes => {
                if (upRes.data?.[0]) uploadedClose = +upRes.data[0].closing_value;
            }));
        }
        await Promise.all(jobs);
        const tallyPLStock = await getTallyPLStock(from, to);
        // Use saved Tally stock movements for both selected months and All Months.
        // Keep these separate from spreadsheet stock overrides used by the other cards.
        const movementOpening = opening_stock;
        let movementClosing = closing_stock;
        if (!cardsOnly && !from && !to) {
            const lastDate = await query("SELECT MAX(v.date) last_date FROM trn_voucher v");
            let ld = lastDate.data[0]?.last_date;
            if (ld && typeof ld === 'object' && typeof ld.getFullYear === 'function') ld = ld.getFullYear() + '-' + String(ld.getMonth()+1).padStart(2,'0') + '-' + String(ld.getDate()).padStart(2,'0');
            if (ld) {
                const csVal = await computeStockWA(periodFrom, ld, 'cs', group);
                movementClosing = baseOpening + csVal.total;
            }
        }
        if (uploadedOpen !== null) opening_stock = uploadedOpen;
        if (uploadedClose !== null) closing_stock = uploadedClose;
        // For "All Period", use first-up loaded opening and last-up loaded closing if available
        if (!cardsOnly && !from && !to) {
            let allUp = await query("SELECT MIN(month_date) first_month, MAX(month_date) last_month FROM uploaded_stock");
            if (allUp.data && allUp.data[0] && allUp.data[0].first_month) {
                let firstUp = await query("SELECT opening_value FROM uploaded_stock WHERE month_date = " + quote(allUp.data[0].first_month));
                let lastUp = await query("SELECT closing_value FROM uploaded_stock WHERE month_date = " + quote(allUp.data[0].last_month));
                if (firstUp.data && firstUp.data[0]) opening_stock = +firstUp.data[0].opening_value;
                if (lastUp.data && lastUp.data[0]) closing_stock = +lastUp.data[0].closing_value;
            } else {
                closing_stock = movementClosing;
            }
        }
        const grossProfit = group || !tallyPLStock ? null : financials.gross_profit;
        const snapshotRows = await query("SELECT name,value FROM config WHERE name IN ('Period From','Period To','Snapshot Revision','Snapshot Vouchers','Snapshot Rows')");
        const snapshotValues = Object.fromEntries(snapshotRows.data.map(row => [row.name, row.value]));
        const snapshot = {
            periodFrom: snapshotValues['Period From'] || null,
            periodTo: snapshotValues['Period To'] || null,
            revision: snapshotValues['Snapshot Revision'] || null,
            vouchers: Number(snapshotValues['Snapshot Vouchers'] || 0) || null,
            rows: Number(snapshotValues['Snapshot Rows'] || 0) || null,
        };
        res.json({ opening_stock, sales: financials.sales, purchases: financials.purchases, closing_stock,
            direct_income: financials.direct_income, direct_expenses: financials.direct_expenses, gross_profit: grossProfit,
            indirect_income: financials.indirect_income, tally_financial_source: financials.tally_financial_source,
            uploaded_opening: uploadedOpen, uploaded_closing: uploadedClose,
            tally_opening_stock: tallyPLStock?.opening ?? null,
            tally_closing_stock: tallyPLStock?.closing ?? null,
            tally_stock_source: tallyPLStock ? 'pl_report' : 'unavailable',
            tally_period_from: tallyPLStock?.from ?? null, tally_period_to: tallyPLStock?.to ?? null, snapshot });
    } catch (e) { res.json({ error: e.message }); }
});

app.get('/api/dashboard/details', async (req, res) => {
    try {
        let { card, from, to, group } = req.query;
        if (!card || !from || !to) return res.json({ rows: [], total: 0 });
        let cfgFrom = await query("SELECT value FROM config WHERE name = 'Period From'");
        let periodFrom = cfgFrom.data[0]?.value || '2025-07-01';
        let q = quote, pf = periodFrom, f = from, t = to;
        let rows = [];

        if (card === 'sales') {
            let r = await query("SELECT v.date, COALESCE(l.parent,'') group_name, a.ledger particulars, COALESCE(v.voucher_number,'') vch_no, a.amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' AND l.parent IN (SELECT name FROM mst_group WHERE primary_group='Sales Accounts' UNION SELECT 'Accessories Sales') AND v.date>=" + q(f) + " AND v.date<=" + q(t) + " ORDER BY v.date, v.voucher_number");
            rows = r.data;
        } else if (card === 'purchases') {
            let r = await query("SELECT v.date, COALESCE(l.parent,'') group_name, a.ledger particulars, COALESCE(v.voucher_number,'') vch_no, -a.amount amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' AND v.date>=" + q(f) + " AND v.date<=" + q(t) + " ORDER BY v.date, v.voucher_number");
            rows = r.data;
        } else if (card === 'opening_stock' || card === 'closing_stock') {
            let res = await computeStockWA(pf, card === 'opening_stock' ? f : t, card === 'opening_stock' ? 'os' : 'cs', group);
            let grpRes = await query("SELECT name, parent FROM mst_stock_group");
            let grpMap = {}; grpRes.data.forEach(g => grpMap[g.name] = g.parent || '');
            let itemRes = await query("SELECT name, parent FROM mst_stock_item WHERE parent IN (SELECT name FROM mst_stock_group WHERE parent IN ('Accessories','Vehicles') OR name IN ('Accessories','Vehicles')) OR COALESCE(parent,'') = ''");
            let itemMap = {}; itemRes.data.forEach(s => itemMap[s.name] = s.parent || '');
            rows = res.items.map(x => {
              let parent = itemMap[x.item] || '';
              let main = parent && parent !== 'Accessories' && parent !== 'Vehicles' ? (grpMap[parent] || '') : parent;
              return { date: '', group_name: parent, particulars: x.item, vch_no: '', main, amount: x.value };
            });
            rows.sort((a,b) => (a.group_name||'').localeCompare(b.group_name||'') || b.amount - a.amount);
        } else if (card === 'gross_profit') {
            let stock = await getTallyPLStock(f, t);
            if (!stock) return res.json({ error: 'Tally Prime P&L stock is unavailable for this period', rows: [], total: 0 });
            const totals = totalPLReport(await getPLReport(f, t));
            rows = [
                { date: '', group_name: '', particulars: 'Sales', vch_no: '', amount: totals.sales },
                { date: '', group_name: '', particulars: 'Direct Income', vch_no: '', amount: totals.direct_income },
                { date: '', group_name: '', particulars: 'Closing Stock', vch_no: '', amount: -totals.closing_stock },
                { date: '', group_name: '', particulars: 'Less: Opening Stock', vch_no: '', amount: -totals.opening_stock },
                { date: '', group_name: '', particulars: 'Less: Purchases', vch_no: '', amount: -totals.purchases },
                { date: '', group_name: '', particulars: 'Less: Direct Expenses', vch_no: '', amount: -totals.direct_expenses },
                { date: '', group_name: '', particulars: 'Less: Freight Charges', vch_no: '', amount: -totals.freight_charges }
            ];
        }

        if (card === 'sales' || card === 'purchases') {
            const totals = totalPLReport(await getPLReport(f, t));
            const voucherTotal = rows.reduce((sum, row) => sum + Number(row.amount), 0);
            const difference = Math.round((totals[card] - voucherTotal) * 1000) / 1000;
            if (Math.abs(difference) >= 0.005) {
                rows.push({date:'', group_name:'Reconciliation', particulars:'Difference to P&L total', vch_no:'', amount:difference});
            }
        }
        let total = rows.reduce((s, r) => s + (+r.amount || 0), 0);
        res.json({ rows, total: Math.round(total * 100) / 100 });
    } catch (e) { res.json({ error: e.message, rows: [], total: 0 }); }
});

app.get('/api/expenses', async (req, res) => {
    try {
        let { from, to, group, category } = req.query;
        let q = quote;
        let rentGrps = ["'Shop 11'","'Shop 12'","'Shop 13'","'Workshop Rent'","'Rent Expense'"];
        let rentGrpStr = rentGrps.join(',');
        let baseWhere = "l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') OR l.parent IN (SELECT name FROM mst_group WHERE primary_group='Indirect Expenses')";
        let filterWhere = '';
        if (category === 'Purchase') filterWhere = " AND l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts')";
        else if (category === 'Indirect Expenses') filterWhere = " AND l.parent IN (SELECT name FROM mst_group WHERE primary_group='Indirect Expenses')";
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let dateWhere = '';
        if (from || to) {
            let now = new Date();
            let mm = String(now.getMonth() + 1).padStart(2,'0');
            let dd = String(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()).padStart(2,'0');
            let defTo = now.getFullYear() + '-' + mm + '-' + dd;
            dateWhere = "v.date>=" + q(from || '2025-07-01') + " AND v.date<=" + q(to || defTo);
        }
        if (group) {
            let grpWhere;
            if (group === 'Rent Expenses') {
                grpWhere = 'l.parent IN (' + rentGrpStr + ')';
            } else {
                grpWhere = "l.parent='" + group.replace(/'/g,"\\'") + "'";
            }
            let ss = "SELECT a.ledger particulars, l.parent sub_group, " +
                "(SELECT COUNT(*) FROM mst_ledger WHERE parent = a.ledger) as child_count, " +
                "ROUND(-SUM(a.amount),2) amount " +
                "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " +
                "WHERE " + grpWhere + " AND " + exclude + (dateWhere ? " AND " + dateWhere : "") +
                " GROUP BY a.ledger, l.parent ORDER BY amount DESC";
            let r = await query(ss);
            let rows = r.data.map(row => ({
                particulars: row.particulars, sub_group: row.sub_group, has_children: +row.child_count > 0, amount: +row.amount
            }));
            let total = rows.reduce((s, r) => s + r.amount, 0);
            return res.json({ rows, total_purchases: 0, total_indirect: total, total_expenses: total });
        }
        let grpMap = "CASE WHEN l.parent IN (" + rentGrpStr + ") THEN 'Rent Expenses' WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') THEN 'Purchase Accounts' ELSE l.parent END";
        let s = "SELECT " + grpMap + " particulars, " +
            "MAX(" + grpMap + ") 'group', " +
            "MAX(CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') THEN 'Purchase' ELSE 'Indirect Expenses' END) category, " +
            "ROUND(-SUM(a.amount),2) amount " +
            "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE (" + baseWhere + ")" + filterWhere + " AND " + exclude + (dateWhere ? " AND " + dateWhere : "") +
            " GROUP BY 1 ORDER BY amount DESC";
        let r = await query(s);
        let rows = r.data.map(row => {
            let sub = [];
            if (row.particulars === 'Rent Expenses') sub = ['Shop 11','Shop 12','Shop 13','Workshop Rent','Rent Expense'];
            return { particulars: row.particulars, group: row.group, category: row.category, amount: +row.amount, sub_groups: sub };
        });
        let totalPurchases = rows.filter(r => r.category === 'Purchase').reduce((s, r) => s + r.amount, 0);
        let totalIndirect = rows.filter(r => r.category === 'Indirect Expenses').reduce((s, r) => s + r.amount, 0);
        res.json({ rows, total_purchases: totalPurchases, total_indirect: totalIndirect, total_expenses: totalPurchases + totalIndirect });
    } catch (e) { res.json({ error: e.message, rows: [], total_purchases: 0, total_indirect: 0, total_expenses: 0 }); }
});

app.get('/api/expenses-dashboard', async (req, res) => {
    try {
        let { from, to, category } = req.query;
        let q = quote;
        let rentGrps = ["'Shop 11'","'Shop 12'","'Shop 13'","'Workshop Rent'","'Rent Expense'"];
        let rentGrpStr = rentGrps.join(',');
        let baseWhere = "l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') OR l.parent IN (SELECT name FROM mst_group WHERE primary_group='Indirect Expenses')";
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let now = new Date();
        let mm = String(now.getMonth() + 1).padStart(2,'0');
        let dd = String(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()).padStart(2,'0');
        let defTo = now.getFullYear() + '-' + mm + '-' + dd;
        let dFrom = from || '2025-07-01';
        let dTo = to || defTo;
        let dateWhere = "v.date>=" + q(dFrom) + " AND v.date<=" + q(dTo);

        // Previous period: same duration before current period start
        let pStart = new Date(dFrom);
        let pEnd = new Date(dTo);
        let duration = pEnd - pStart;
        let prevEnd = new Date(pStart);
        prevEnd.setDate(prevEnd.getDate() - 1);
        let prevStart = new Date(prevEnd);
        prevStart.setDate(prevStart.getDate() - Math.ceil(duration / (1000*60*60*24)));
        let pFrom = prevStart.getFullYear() + '-' + String(prevStart.getMonth()+1).padStart(2,'0') + '-' + String(prevStart.getDate()).padStart(2,'0');
        let pTo = prevEnd.getFullYear() + '-' + String(prevEnd.getMonth()+1).padStart(2,'0') + '-' + String(prevEnd.getDate()).padStart(2,'0');
        let prevDateWhere = "v.date>=" + q(pFrom) + " AND v.date<=" + q(pTo);

        let grpMap = "CASE WHEN l.parent IN (" + rentGrpStr + ") THEN 'Rent Expenses' WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') THEN 'Purchase Accounts' ELSE l.parent END";
        let catExpr = "CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') THEN 'Purchase' ELSE 'Indirect Expenses' END";

        // Current period groups
        let sCur = "SELECT " + grpMap + " 'group', " + catExpr + " category, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (" + baseWhere + ") AND " + exclude + " AND " + dateWhere + " GROUP BY 1,2 ORDER BY amount DESC";
        let rCur = await query(sCur);
        let curRows = rCur.data.map(r => ({ group: r.group, category: r.category, amount: +r.amount }));
        let curPurchases = curRows.filter(r => r.category === 'Purchase').reduce((s,r) => s + r.amount, 0);
        let curIndirect = curRows.filter(r => r.category === 'Indirect Expenses').reduce((s,r) => s + r.amount, 0);
        let curTotal = curPurchases + curIndirect;

        // Previous period groups
        let sPrev = "SELECT " + grpMap + " 'group', " + catExpr + " category, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (" + baseWhere + ") AND " + exclude + " AND " + prevDateWhere + " GROUP BY 1,2 ORDER BY amount DESC";
        let rPrev = await query(sPrev);
        let prevRows = rPrev.data.map(r => ({ group: r.group, category: r.category, amount: +r.amount }));
        let prevPurchases = prevRows.filter(r => r.category === 'Purchase').reduce((s,r) => s + r.amount, 0);
        let prevIndirect = prevRows.filter(r => r.category === 'Indirect Expenses').reduce((s,r) => s + r.amount, 0);
        let prevTotal = prevPurchases + prevIndirect;

        // Monthly trend (current period only)
        let sMonthly = "SELECT DATE_FORMAT(v.date,'%Y-%m') month, " + grpMap + " 'group', " + catExpr + " category, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (" + baseWhere + ") AND " + exclude + " AND " + dateWhere + " GROUP BY 1,2,3 ORDER BY month";
        let rMonthly = await query(sMonthly);
        let monthlyMap = {};
        rMonthly.data.forEach(r => {
            if (!monthlyMap[r.month]) monthlyMap[r.month] = { month: r.month, purchase: 0, indirect: 0, total: 0 };
            let amt = +r.amount;
            if (r.category === 'Purchase') monthlyMap[r.month].purchase += amt;
            else monthlyMap[r.month].indirect += amt;
            monthlyMap[r.month].total += amt;
        });
        let monthlyTrend = Object.values(monthlyMap).sort((a,b) => a.month.localeCompare(b.month));

        // Previous period monthly trend for sparklines
        let sPrevMonthly = "SELECT DATE_FORMAT(v.date,'%Y-%m') month, " + grpMap + " 'group', " + catExpr + " category, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (" + baseWhere + ") AND " + exclude + " AND " + prevDateWhere + " GROUP BY 1,2,3 ORDER BY month";
        let rPrevMonthly = await query(sPrevMonthly);
        let prevMonthlyMap = {};
        rPrevMonthly.data.forEach(r => {
            if (!prevMonthlyMap[r.month]) prevMonthlyMap[r.month] = { purchase: 0, indirect: 0, total: 0 };
            let amt = +r.amount;
            if (r.category === 'Purchase') prevMonthlyMap[r.month].purchase += amt;
            else prevMonthlyMap[r.month].indirect += amt;
            prevMonthlyMap[r.month].total += amt;
        });
        let prevMonthlyTrend = Object.values(prevMonthlyMap).sort((a,b) => a.month.localeCompare(b.month));

        // Indirect groups detail
        let indirectGroups = curRows.filter(r => r.category === 'Indirect Expenses').sort((a,b) => b.amount - a.amount);

        // Previous period indirect groups for variance
        let prevIndirectGroups = {};
        prevRows.filter(r => r.category === 'Indirect Expenses').forEach(r => { prevIndirectGroups[r.group] = r.amount; });

        res.json({
            current: { purchases: curPurchases, indirect: curIndirect, total: curTotal, groups: curRows, indirectGroups },
            previous: { purchases: prevPurchases, indirect: prevIndirect, total: prevTotal, indirectGroups: prevRows.filter(r => r.category === 'Indirect Expenses') },
            monthlyTrend,
            prevMonthlyTrend,
            period: { from: dFrom, to: dTo, prevFrom: pFrom, prevTo: pTo }
        });
    } catch (e) { res.json({ error: e.message }); }
});

app.get('/api/months', async (req, res) => {
    try {
        let cfg = await query("SELECT value FROM config WHERE name = 'Period From'");
        let start = cfg.data[0]?.value || '2025-04-01';
        let parts = start.split('-');
        let sy = +parts[0], sm = +parts[1];
        let now = new Date();
        let ey = now.getFullYear(), em = now.getMonth() + 1;
        let months = [];
        while (sy < ey || (sy === ey && sm <= em)) {
            months.push(sy + '-' + String(sm).padStart(2, '0'));
            sm++; if (sm > 12) { sm = 1; sy++; }
        }
        res.json({ months });
    } catch (e) { res.json({ months: [] }); }
});

app.get('/api/config', async (req, res) => {
    try {
        let key = req.query.key;
        if (!key) return res.json({ value: null });
        let r = await query("SELECT value FROM config WHERE name = " + quote(key));
        res.json({ value: r.data.length > 0 ? r.data[0].value : null });
    } catch (e) { res.json({ value: null }); }
});

app.get('/api/dashboard/top-items', async (req, res) => {
    try {
        const p = await getPool(); if (!p) return res.status(503).json({error:'No database'});
        const [types] = await p.query('SELECT name,parent FROM mst_vouchertype');
        const [groups] = await p.query('SELECT name,parent FROM mst_stock_group');
        const descendants = (rows,root) => { const names=new Set([root]); let changed=true; while(changed){changed=false;for(const row of rows)if(names.has(row.parent)&&!names.has(row.name)){names.add(row.name);changed=true;}}return [...names]; };
        const list = names => names.map(quote).join(',');
        const sales=list(descendants(types,'Sales')), returns=list(descendants(types,'Credit Note'));
        const cfg=await query("SELECT value FROM config WHERE name='Period From'");
        const from=req.query.from||cfg.data[0]?.value||'2025-04-01',to=req.query.to||new Date().toISOString().slice(0,10);
        const result={vehicles:[],accessories:[],ranked_by:'net_sales_value',returns_deducted:true};
        for(const category of ['Vehicles','Accessories']){
            const [rows]=await p.query("SELECT i.item name, ROUND(SUM(CASE WHEN v.voucher_type IN ("+sales+") THEN ABS(i.quantity) WHEN v.voucher_type IN ("+returns+") THEN -ABS(i.quantity) ELSE 0 END),2) sales_qty, ROUND(SUM(CASE WHEN v.voucher_type IN ("+sales+") THEN ABS(i.amount) WHEN v.voucher_type IN ("+returns+") THEN -ABS(i.amount) ELSE 0 END),2) sales_val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE v.date >= ? AND v.date <= ? AND v.voucher_type IN ("+sales+","+returns+") AND EXISTS (SELECT 1 FROM mst_stock_item s WHERE s.name=i.item AND s.parent IN ("+list(descendants(groups,category))+")) GROUP BY i.item HAVING sales_val>0 ORDER BY sales_val DESC,sales_qty DESC,i.item ASC LIMIT 5",[from,to]);
            result[category.toLowerCase()]=rows.map(r=>({name:r.name,sales_qty:+r.sales_qty,sales_val:+r.sales_val,gp:null}));
        }
        res.json(result);
    }catch(error){res.status(500).json({error:error.message});}
});

// ── Dashboard: Per-Vehicle Month-wise Opening/Closing Stock ──
app.get('/api/dashboard/vehicle-stock', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-04-01';
        let t = to || new Date().toISOString().slice(0, 10);

        let cfgRes = await query("SELECT value FROM config WHERE name = 'Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-04-01';

        let baseRes = await query(
            "SELECT s.name AS item, ROUND(COALESCE(-s.opening_value,0),2) AS base_val, ROUND(COALESCE(-s.opening_balance,0),4) AS base_qty " +
            "FROM mst_stock_item s LEFT JOIN mst_stock_group sg ON s.parent=sg.name " +
            "WHERE (sg.parent IN ('Vehicles') OR sg.name IN ('Vehicles'))"
        );
        let baseMap = {};
        for (let r of baseRes.data) baseMap[r.item] = { val: +r.base_val || 0, qty: +r.base_qty || 0 };

        let txRes = await query(
            "SELECT i.item, DATE_FORMAT(v.date,'%Y-%m-%d') AS txdate, v.voucher_type, i.quantity, i.amount " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON i.item=s.name " +
            "LEFT JOIN mst_stock_group sg ON s.parent=sg.name " +
            "WHERE v.date>=? AND v.date<=? AND (sg.parent IN ('Vehicles') OR sg.name IN ('Vehicles')) " +
            "ORDER BY i.item, v.date, v.guid", [periodFrom, t]
        );

        let itemTxns = {};
        for (let tx of txRes.data) { if (!itemTxns[tx.item]) itemTxns[tx.item] = []; itemTxns[tx.item].push(tx); }

        let months = [];
        let sy = +pf.split('-')[0], sm = +pf.split('-')[1];
        let ey = +t.split('-')[0], em = +t.split('-')[1];
        let mNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (sy < ey || (sy === ey && sm <= em)) {
            let last = new Date(sy, sm, 0).getDate();
            let key = sy + '-' + String(sm).padStart(2,'0');
            months.push({ key, to: key + '-' + String(last).padStart(2,'0'), label: mNames[sm-1] + ' ' + sy });
            sm++; if (sm > 12) { sm = 1; sy++; }
        }

        let vehicles = [];
        for (let [name, tlist] of Object.entries(itemTxns)) {
            let base = baseMap[name] || { val: 0, qty: 0 };
            let rQty = base.qty, rVal = base.val;
            let stockAtEnd = {};
            let mIdx = 0;
            for (let tx of tlist) {
                let txDate = tx.txdate;
                while (mIdx < months.length && txDate > months[mIdx].to) {
                    stockAtEnd[months[mIdx].key] = { qty: Math.round(rQty * 100) / 100, val: Math.round(rVal * 100) / 100 };
                    mIdx++;
                }
                if (mIdx >= months.length) break;
                let q = +tx.quantity, a = +tx.amount;
                if (q > 0) {
                    if (tx.voucher_type === 'Credit Note') {
                        if (rQty > 0) { let waRate = rVal / rQty; rQty += q; rVal += q * waRate; }
                        else if (rQty < 0) { let fill = Math.min(q, -rQty); rQty += fill; q -= fill; if (q > 0) rQty += q; }
                        else { rQty += q; }
                    } else {
                        if (rQty < 0) { let fill = Math.min(q, -rQty); rQty += fill; q -= fill; if (q > 0) { let rate = Math.abs(a) / (+tx.quantity); rQty += q; rVal += q * rate; } }
                        else { rQty += q; rVal += Math.abs(a); }
                    }
                } else if (q < 0) {
                    if (rQty > 0) { let rate = rVal / rQty; let consume = Math.min(Math.abs(q), rQty); rQty -= consume; rVal -= consume * rate; q += consume; }
                    if (q < 0) rQty += q;
                }
            }
            while (mIdx < months.length) {
                stockAtEnd[months[mIdx].key] = { qty: Math.round(rQty * 100) / 100, val: Math.round(rVal * 100) / 100 };
                mIdx++;
            }
            let hasData = tlist.length > 0 || base.val !== 0;
            if (!hasData) continue;
            let mdata = months.map(m => {
                let c = stockAtEnd[m.key] || { qty: 0, val: 0 };
                return { close_qty: c.qty, close_val: c.val };
            });
            vehicles.push({ name, data: mdata });
        }
        vehicles.sort((a, b) => {
            let av = a.data.length ? a.data[a.data.length - 1].close_val : 0;
            let bv = b.data.length ? b.data[b.data.length - 1].close_val : 0;
            return Math.abs(bv) - Math.abs(av);
        });
        res.json({ months, vehicles });
    } catch (err) { console.error('Vehicle stock error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/invoices', async (req, res) => {
    try {
        let { type, search, month, from, to, page = 1, limit = 50 } = req.query;
        let where = [];
        if (type) where.push('voucher_type = ' + quote(type));
        if (search) where.push('(ledger LIKE ' + qlike(search) + ' OR invoice LIKE ' + qlike(search) + ')');
        if (month) {
            let months = month.split(',').filter(Boolean);
            if (months.length) where.push("DATE_FORMAT(date, '%b') IN (" + months.map(m => quote(m.trim())).join(',') + ")");
        }
        if (from) where.push('date >= ' + quote(from));
        if (to) where.push('date < ' + quote(exclusiveEndDate(to)));
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let off = (parseInt(page) - 1) * parseInt(limit);
        let r = await query('SELECT * FROM vw_invoice_summary ' + w + ' ORDER BY date DESC LIMIT ' + parseInt(limit) + ' OFFSET ' + off);
        let c = await query('SELECT COUNT(*) cnt FROM vw_invoice_summary ' + w);
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/types', async (req, res) => {
    let r = await query('SELECT DISTINCT voucher_type vt FROM vw_invoice_summary ORDER BY vt');
    res.json(r.data.map(x => x.vt));
});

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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/vouchers', async (req, res) => {
    try {
        let { type, search, page=1, limit=40, from, to } = req.query;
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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/voucher-types', async (req, res) => {
    let r = await query('SELECT DISTINCT voucher_type vt FROM trn_voucher ORDER BY vt');
    res.json(r.data.map(x => x.vt));
});

const voucherDetailHandler = async (req, res) => {
    try {
        let guid = req.query.guid;
        if (!guid) return res.json({ accounting: [], inventory: [] });
        let v = await query("SELECT guid, date, voucher_type, voucher_number, reference_number, reference_date, narration, party_name, place_of_supply FROM trn_voucher WHERE guid = " + quote(guid));
        let a = await query("SELECT ledger, amount, cgst_amount, sgst_amount, igst_amount FROM trn_accounting WHERE guid = " + quote(guid) + " ORDER BY ABS(amount) DESC");
        let i = await query("SELECT i.item, i.quantity, i.rate, i.amount, i.tracking_number, i.godown, i.cgst_amount, i.sgst_amount, i.igst_amount, s.gst_hsn_code, s.gst_rate, s.uom FROM trn_inventory i LEFT JOIN mst_stock_item s ON s.name = i.item WHERE i.guid = " + quote(guid) + " ORDER BY i.item");
        let b = await query("SELECT ledger, name, amount, billtype FROM trn_bill WHERE guid = " + quote(guid));
        let party = null;
        let vh = (v.data || [])[0] || null;
        if (vh && vh.party_name) {
            let pr = await query("SELECT name, mailing_address, mailing_state, mailing_country, mailing_pincode, gstn, email, mobile FROM mst_ledger WHERE name = " + quote(vh.party_name) + " LIMIT 1");
            party = (pr.data || [])[0] || null;
        }
        res.json({ voucher: vh, accounting: a.data, inventory: i.data, bills: b.data, party });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
};
app.get('/api/voucher-detail', voucherDetailHandler);
// P&L uses its own protected route so other existing voucher screens keep their current access rules.
app.get('/api/pl-voucher-detail', voucherDetailHandler);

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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/bills', async (req, res) => {
    try {
        let { party, status, page=1, limit=40 } = req.query;
        let where = [];
        if (party) where.push('v.party_name = ' + quote(party));
        if (status === 'open') where.push('b.billtype IN (\'New\',\'AgstRef\')');
        if (status === 'closed') where.push('b.billtype = \'Advance\'');
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let off = (parseInt(page)-1) * parseInt(limit);
        let r = await query('SELECT b.*, v.date voucher_date, v.voucher_type, v.voucher_number, v.party_name FROM trn_bill b JOIN trn_voucher v ON b.guid = v.guid ' + w + ' ORDER BY v.date DESC LIMIT ' + parseInt(limit) + ' OFFSET ' + off);
        let c = await query('SELECT COUNT(*) cnt FROM trn_bill b JOIN trn_voucher v ON b.guid = v.guid ' + w);
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/parties', async (req, res) => {
    let r = await query("SELECT DISTINCT party_name FROM trn_voucher WHERE party_name IS NOT NULL AND party_name != '' ORDER BY party_name");
    res.json(r.data.map(x => x.party_name));
});

app.get('/api/party-transactions', async (req, res) => {
    try {
        let { party, page=1, limit=40 } = req.query;
        if (!party) return res.json({ data: [], total: 0 });
        let off = (parseInt(page)-1) * parseInt(limit);
        let r = await query("SELECT v.*, a.ledger, a.amount, a.cgst_amount, a.sgst_amount, a.igst_amount FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE v.party_name = " + quote(party) + " ORDER BY v.date DESC, v.guid LIMIT " + parseInt(limit) + " OFFSET " + off);
        let c = await query("SELECT COUNT(DISTINCT v.guid) cnt FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE v.party_name = " + quote(party));
        let s = await query("SELECT ROUND(SUM(IF(a.amount>0,a.amount,0)),2) total_debit, ROUND(SUM(IF(a.amount<0,ABS(a.amount),0)),2) total_credit FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE v.party_name = " + quote(party));
        res.json({ data: r.data, total: c.data[0]?.cnt || 0, page: +page, limit: +limit, summary: s.data[0] || {} });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/receivables', async (req, res) => {
    try {
        let r = await query("SELECT v.party_name, ROUND(SUM(IF(a.amount>0,a.amount,0)),2) total_dr, ROUND(SUM(IF(a.amount<0,ABS(a.amount),0)),2) total_cr, ROUND(SUM(a.amount),2) balance, MAX(v.date) last_transaction, COUNT(DISTINCT v.guid) voucher_count FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid JOIN mst_ledger l ON a.ledger = l.name JOIN mst_group g ON l.parent = g.name WHERE g.name IN ('Sundry Debtors','Sundry Creditors','Sundry Debtors (Control)','Sundry Creditors (Control)') AND v.party_name IS NOT NULL AND v.party_name != '' GROUP BY v.party_name ORDER BY ABS(balance) DESC");
        res.json({ data: r.data });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/expense-ledger-trend', async (req, res) => {
    try {
        let { ledger, group, from, to } = req.query;
        if (!ledger && !group) return res.json([]);
        let where = [];
        if (ledger) where.push('a.ledger = ' + quote(ledger));
        if (group) {
            if (group === 'Rent Expenses') {
                let rentGrps = ["'Shop 11'","'Shop 12'","'Shop 13'","'Workshop Rent'","'Rent Expense'"];
                where.push('l.parent IN (' + rentGrps.join(',') + ')');
            } else {
                where.push('l.parent = ' + quote(group));
            }
        }
        if (from) where.push('v.date >= ' + quote(from));
        if (to) where.push('v.date < ' + quote(exclusiveEndDate(to)));
        let w = where.length ? 'WHERE ' + where.join(' AND ') : '';
        let r = await query("SELECT DATE_FORMAT(v.date, '%Y-%m') month, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " + w + " GROUP BY month ORDER BY month");
        res.json(r.data);
    } catch (err) { console.error('Expense trend error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/expense-ledger-vouchers', async (req, res) => {
    try {
        let { ledger, from, to } = req.query;
        if (!ledger) return res.json([]);
        let w = 'WHERE a.ledger = ' + quote(ledger) + ' AND a.amount < 0';
        if (from) w += ' AND v.date >= ' + quote(from);
        if (to) w += ' AND v.date < ' + quote(exclusiveEndDate(to));
        let sql = "SELECT v.date, v.voucher_type, v.voucher_number voucher_no, ROUND(ABS(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid " + w + " ORDER BY v.date DESC";
        let r = await query(sql);
        res.json(r.data);
    } catch (err) { console.error('Ledger vouchers error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/monthly-trend', async (req, res) => {
    try {
        let { from, to } = req.query;
        if (req.query.basis === 'pl') {
            const report = await getPLReport(from, to);
            return res.json({ data: report.data.map((row, i) => ({
                month: report.months[i].slice(0,7), sales: row.sales, purchases: row.purchases,
                gross_profit: row.stock_source === 'tally_pl' ? row.gross_profit : null,
                financial_source: row.financial_source
            })) });
        }
        let whereClause = '';
        if (from && to) whereClause = " WHERE v.date >= " + quote(from) + " AND v.date <= " + quote(to);
        let r = await query(
          "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
          "SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') THEN 1 ELSE 0 END) sales_records, SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN 1 ELSE 0 END) purchase_records, " +
          "SUM(CASE WHEN l.parent='Direct Incomes' THEN a.amount ELSE 0 END) direct_income, SUM(CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Direct Expenses') THEN -a.amount ELSE 0 END) direct_expenses, " +
          "ROUND(SUM(CASE WHEN (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount > 0 OR v.voucher_type = 'Credit Note' AND a.amount < 0) AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' AND l.parent IN (SELECT name FROM mst_group WHERE primary_group='Sales Accounts' UNION SELECT 'Accessories Sales') THEN a.amount ELSE 0 END), 2) sales, " +
          "ROUND(SUM(CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' THEN -a.amount ELSE 0 END), 2) purchases " +
          "FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid LEFT JOIN mst_ledger l ON a.ledger = l.name " +
          whereClause + " GROUP BY month ORDER BY month");
        const stockRows = await getTallyPLStockRows(from,to) || [];
        const stock=new Map(stockRows.map(x=>[x.month,x]));
        const data=r.data.filter(x=>+x.sales!==0||+x.purchases!==0).map(x=>{const st=stock.get(x.month);return {...x,gross_profit:st?Math.round((+x.sales+(+x.direct_income||0)+(+st.closing_stock||0)-(+st.opening_stock||0)-(+x.purchases||0)-(+x.direct_expenses||0))*100)/100:null};});
        res.json({data});
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/daily-trend', async (req, res) => {
    try {
        let { from, to } = req.query;
        if (!from || !to) return res.json({ data: [] });
        let whereClause = " WHERE v.date >= " + quote(from) + " AND v.date <= " + quote(to);
        let r = await query(
          "SELECT DATE_FORMAT(v.date, '%Y-%m-%d') day, " +
          "ROUND(SUM(CASE WHEN (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount > 0 OR v.voucher_type = 'Credit Note' AND a.amount < 0) AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' AND l.parent IN (SELECT name FROM mst_group WHERE primary_group='Sales Accounts' UNION SELECT 'Accessories Sales') THEN a.amount ELSE 0 END), 2) sales, " +
          "ROUND(SUM(CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' THEN -a.amount ELSE 0 END), 2) purchases " +
          "FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid LEFT JOIN mst_ledger l ON a.ledger = l.name " +
          whereClause + " GROUP BY day ORDER BY day");
        res.json({ data: r.data });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/gst-itc', async (req, res) => {
    try {
        let r = await query("SELECT DATE_FORMAT(v.date, '%Y-%m') month, ROUND(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') THEN COALESCE(a.cgst_amount,0)+COALESCE(a.sgst_amount,0)+COALESCE(a.igst_amount,0) ELSE 0 END),2) output_gst, ROUND(SUM(CASE WHEN (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') OR v.voucher_type='Journal') THEN COALESCE(a.cgst_amount,0)+COALESCE(a.sgst_amount,0)+COALESCE(a.igst_amount,0) ELSE 0 END),2) input_itc FROM trn_voucher v JOIN trn_accounting a ON v.guid = a.guid WHERE COALESCE(a.cgst_amount,0)+COALESCE(a.sgst_amount,0)+COALESCE(a.igst_amount,0) > 0 GROUP BY month ORDER BY month");
        res.json({ data: r.data });
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/audit-holes', async (req, res) => {
    try {
        let results = [];

        let add = (check, status, msg, count, rows) => results.push({ check, status, msg, count, rows });

        // 1. Missing voucher numbers
        let missingVN = await query("SELECT v.guid, v.date, v.voucher_type, v.voucher_number FROM trn_voucher v WHERE (v.voucher_number IS NULL OR v.voucher_number = '') ORDER BY v.date");
        if (missingVN.data.length) add('Missing Voucher Numbers', 'warn', 'Vouchers without a voucher number', missingVN.data.length, missingVN.data.slice(0, 100));

        // 2. Duplicate voucher numbers (same number, same type)
        let dupVN = await query("SELECT v.voucher_number, v.voucher_type, COUNT(*) cnt, MIN(v.date) first_date, MAX(v.date) last_date FROM trn_voucher v WHERE v.voucher_number IS NOT NULL AND v.voucher_number != '' GROUP BY v.voucher_number, v.voucher_type HAVING cnt > 1 ORDER BY cnt DESC LIMIT 100");
        if (dupVN.data.length) add('Duplicate Voucher Numbers', 'warn', 'Voucher numbers used more than once', dupVN.data.length, dupVN.data);

        // 3. Zero amount vouchers
        let zeroAmt = await query("SELECT v.guid, v.date, v.voucher_type, v.voucher_number, ROUND(SUM(a.amount),2) total FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid GROUP BY v.guid, v.date, v.voucher_type, v.voucher_number HAVING total = 0 ORDER BY v.date LIMIT 100");
        if (zeroAmt.data.length) add('Zero Amount Vouchers', 'info', 'Vouchers with total amount zero', zeroAmt.data.length, zeroAmt.data);

        // 4. Future dated vouchers
        let future = await query("SELECT v.guid, v.date, v.voucher_type, v.voucher_number FROM trn_voucher v WHERE v.date > CURDATE() ORDER BY v.date DESC LIMIT 100");
        if (future.data.length) add('Future Dated Vouchers', 'warn', 'Vouchers with future dates', future.data.length, future.data);

        // 5. Very old vouchers (before 2020)
        let old = await query("SELECT v.guid, v.date, v.voucher_type, v.voucher_number FROM trn_voucher v WHERE v.date < '2020-01-01' ORDER BY v.date LIMIT 100");
        if (old.data.length) add('Old Dated Vouchers', 'info', 'Vouchers dated before 2020', old.data.length, old.data);

        // 6. Orphan accounting entries (ledger not in mst_ledger)
        let orphanAcct = await query("SELECT DISTINCT a.ledger FROM trn_accounting a LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.name IS NULL LIMIT 100");
        if (orphanAcct.data.length) add('Orphan Accounting Ledgers', 'error', 'Ledgers used in transactions but not found in master', orphanAcct.data.length, orphanAcct.data);

        // 7. Orphan inventory items (stock item not in mst_stock_item)
        let orphanInv = await query("SELECT DISTINCT i.item FROM trn_inventory i LEFT JOIN mst_stock_item s ON i.item=s.name WHERE s.name IS NULL LIMIT 100");
        if (orphanInv.data.length) add('Orphan Inventory Items', 'error', 'Items used in inventory transactions but not found in stock master', orphanInv.data.length, orphanInv.data);

        // 8. Negative quantity in sales vouchers
        let negQty = await query("SELECT i.guid, v.date, v.voucher_type, v.voucher_number, i.item, i.quantity FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND i.quantity < 0 ORDER BY v.date LIMIT 100");
        if (negQty.data.length) add('Negative Sales Quantities', 'warn', 'Sales vouchers with negative item quantities', negQty.data.length, negQty.data);

        // 9. Ledgers without parent group
        let noParent = await query("SELECT name, parent FROM mst_ledger WHERE parent IS NULL OR parent = '' LIMIT 100");
        if (noParent.data.length) add('Uncategorized Ledgers', 'info', 'Ledgers without a parent group', noParent.data.length, noParent.data);

        // 10. Vouchers with unusually large amounts (over 10M)
        let huge = await query("SELECT v.guid, v.date, v.voucher_type, v.voucher_number, ROUND(SUM(ABS(a.amount)),2) total FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid GROUP BY v.guid, v.date, v.voucher_type, v.voucher_number HAVING total > 10000000 ORDER BY total DESC LIMIT 50");
        if (huge.data.length) add('Large Value Vouchers', 'info', 'Vouchers exceeding ₹10,000,000', huge.data.length, huge.data);

        res.json({ checks: results, total: results.length, errors: results.filter(r => r.status === 'error').length, warnings: results.filter(r => r.status === 'warn').length, infos: results.filter(r => r.status === 'info').length });
    } catch (err) { console.error('Audit error:', err.stack); res.status(500).json({ error: err.message }); }
});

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
        console.log('Masters mapping (type '+gstType+'):', JSON.stringify(m));

        let typeFilter = '';
        if (tallyTypes && tallyTypes.length) {
            typeFilter = " AND voucher_type IN (" + tallyTypes.map(t => quote(t)) + ")";
        } else {
            typeFilter = " AND voucher_type NOT IN ('Payment','Receipt')";
        }
        let tallyRows = await query("SELECT * FROM vw_invoice_summary WHERE 1=1" + typeFilter + " ORDER BY date DESC");
        let tally = tallyRows.data || [];
        console.log('Masters tally rows:', tally.length);

        let tallyByInv = {};
        tally.forEach(t => {
            let k = normInv(t.invoice);
            if (k) { tallyByInv[k] = tallyByInv[k] || []; tallyByInv[k].push(t); }
        });

        let n = (v) => { let x = parseFloat(String(v).replace(/[^0-9.\-]/g,'')); return isNaN(x) ? 0 : x; };
        let col = (r, idx) => (idx >= 0 && idx < r.length) ? r[idx] : '';

        // Parse raw rows into objects, then aggregate by (invoice + GSTIN)
        // to handle multi-rate invoices that appear as separate GST rows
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
        if (parsed.length > 0) {
            console.log('Masters groups count:', Object.keys(groups).length, 'parsed rows:', parsed.length, 'skipped:', skipped);
            let highCount = Object.entries(groups).filter(([k,v]) => v.count > 1).slice(0,5);
            if (highCount.length) console.log('Masters multi-row groups:', JSON.stringify(highCount));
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
                if (g.inv.includes('INV26') || g.inv.includes('26-27')) console.log('Masters UNMATCHED portal invKey:', invKey, '| tallyKeys sample:', JSON.stringify(Object.keys(tallyByInv).slice(0,15)));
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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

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
        console.log('IMS mapping:', JSON.stringify(m));

        let typeFilter = '';
        if (tallyTypes && tallyTypes.length) {
            typeFilter = " AND voucher_type IN (" + tallyTypes.map(t => quote(t)) + ")";
        } else {
            typeFilter = " AND voucher_type NOT IN ('Payment','Receipt')";
        }
        let tallyRows = await query("SELECT * FROM vw_invoice_summary WHERE 1=1" + typeFilter + " ORDER BY date DESC");
        let tally = tallyRows.data || [];
        console.log('Tally rows fetched:', tally.length);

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
        if (parsed.length > 0) {
            let sampleKeys = Object.keys(groups).slice(0,3);
            console.log('IMS parsed sample:', JSON.stringify({ inv: parsed[0].inv, gstin: parsed[0].gstin, party: parsed[0].party, val: parsed[0].val }));
            console.log('IMS group keys sample:', sampleKeys);
            console.log('IMS tallyByInv has 26-27/75:', !!tallyByInv['26-27/75']);
            if (tallyByInv['26-27/75']) console.log('IMS tally 26-27/75 entries:', tallyByInv['26-27/75'].length);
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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.post('/api/einv-validation', async (req, res) => {
    try {
        let { rows, tallyTypes, headers } = req.body || {};
        if (!rows || !rows.length) return res.status(400).json({ error: 'Missing rows' });

        const EINV_HEADERS = { inv:['Invoice Number','Invoice No','Document Number','Invoice','Document No'], date:['Invoice Date','Document Date','Date'], party:['Receiver Name','Receiver name','Trade/Legal name','Supplier Name','Seller Name','Party Name'], gstin:['GSTIN/UIN of Recipient','GSTIN','GSTIN of Recipient','Supplier GSTIN','Seller GSTIN','GSTIN of Supplier'], val:['Invoice value','Invoice Value','Invoice Amount','Total Invoice Value','Total Amount'], tax:['Taxable Value','Taxable value','Taxable Amount'], igst:['Integrated Tax','Integrated Tax(₹)','IGST'], cgst:['Central Tax','Central Tax(₹)','CGST'], sgst:['State/UT Tax','State/UT Tax(₹)','SGST','State Tax'] };

        const EINV_FALLBACK = { inv:2, date:3, party:1, gstin:0, val:4, tax:11, igst:12, cgst:13, sgst:14 };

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
                m[key] = idx >= 0 ? idx : EINV_FALLBACK[key];
            }
            return m;
        }

        let m = buildMap(EINV_HEADERS);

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
    } catch (err) { console.error('Masters validation error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/items', async (req, res) => {
    try {
        let { search, group, page = 1, limit = 100 } = req.query;
        let pf = req.query.periodFrom || '2025-07-01';
        let to = req.query.to || new Date().toISOString().slice(0, 10);
        let conditions = ["(s.parent IN (SELECT name FROM mst_stock_group WHERE parent IN ('Accessories','Vehicles') OR name IN ('Accessories','Vehicles')) OR COALESCE(s.parent,'')='')"];
        if (search) conditions.push("s.name LIKE '%" + search.replace(/'/g, "''") + "%'");
        if (group !== undefined && group !== null && group !== '') {
            if (group === '(blank)') conditions.push("(COALESCE(s.parent,'')='' OR (SELECT COALESCE(parent,'') FROM mst_stock_group WHERE name=s.parent)='')");
            else conditions.push("(s.parent=" + quote(group) + " OR (SELECT parent FROM mst_stock_group WHERE name=s.parent)=" + quote(group) + ")");
        }
        let where = conditions.join(' AND ');
        let off = (parseInt(page) - 1) * parseInt(limit);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [rows] = await p.query("SELECT s.name, s.parent, s.part_number, s.uom, s.gst_hsn_code, s.gst_rate, COALESCE((SELECT parent FROM mst_stock_group WHERE name=s.parent), CASE WHEN s.parent IN ('Accessories','Vehicles') THEN s.parent ELSE '' END) AS main FROM mst_stock_item s WHERE " + where + " ORDER BY s.name LIMIT ? OFFSET ?", [parseInt(limit), off]);
        let [cntRows] = await p.query("SELECT COUNT(*) cnt FROM mst_stock_item s WHERE " + where);
        let names = rows.map(r => r.name);
        let txns = [];
        for (let index = 0; index < names.length; index += 80) {
            const batch = names.slice(index, index + 80);
            let ph = batch.map(() => '?').join(',');
            const [batchRows] = await p.query("SELECT i.item, SUM(i.quantity) stock_qty, COALESCE(-SUM(CASE WHEN i.amount<0 THEN i.amount ELSE 0 END),0) purch_val, COALESCE(SUM(CASE WHEN i.amount<0 THEN i.quantity ELSE 0 END),0) purch_qty FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=? GROUP BY i.item", [...batch, pf, to]);
            txns.push(...batchRows);
        }
        let txnMap = {};
        txns.forEach(t => { txnMap[t.item] = t; });
        let items = rows.map(row => {
            let t = txnMap[row.name] || {};
            let sq = +t.stock_qty || 0, pv = +t.purch_val || 0, pq = +t.purch_qty || 0;
            let avgRate = pq > 0 ? pv / pq : 0;
            return { name: row.name, parent: row.parent || '', main: row.main || '', part_number: row.part_number || '', uom: row.uom || '', hsn: row.gst_hsn_code || '', gst_rate: +row.gst_rate || 0, stock_qty: sq, stock_val: sq > 0 ? Math.round(avgRate * sq * 100) / 100 : 0 };
        });
        res.json({ data: items, total: cntRows[0]?.cnt || 0, page: +page, limit: +limit });
    } catch (err) { console.error('Items error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/items/detail', async (req, res) => {
    try {
        let { name, from, to } = req.query;
        if (!name) return res.json({ error: 'Item name required' });
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [itemRows] = await p.query("SELECT s.*, COALESCE((SELECT parent FROM mst_stock_group WHERE name=s.parent), CASE WHEN s.parent IN ('Accessories','Vehicles') THEN s.parent ELSE '' END) AS main FROM mst_stock_item s WHERE s.name=?", [name]);
        if (!itemRows.length) return res.json({ error: 'Item not found' });
        let item = itemRows[0];
        let [txnRows] = await p.query("SELECT v.date, v.voucher_type, v.voucher_number, v.party_name, i.quantity, i.rate, i.amount FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE i.item=? AND v.date>=? AND v.date<=? ORDER BY v.date, v.guid", [name, pf, t]);
        let running = [], rQty = 0, rVal = 0, netQty = 0;
        for (let txn of txnRows) {
            let q = +txn.quantity, a = +txn.amount;
            netQty += q;
            if (q > 0) {
                if (rQty < 0) { let fill = Math.min(q, -rQty); rQty += fill; q -= fill; if (q > 0) { let rate = Math.abs(a) / (+txn.quantity); rQty += q; rVal += q * rate; } }
                else { rQty += q; rVal += Math.abs(a); }
            } else if (q < 0) {
                if (rQty > 0) { let rate = rVal / rQty; let consume = Math.min(Math.abs(q), rQty); rQty -= consume; rVal -= consume * rate; q += consume; }
                if (q < 0) { rQty += q; }
            }
            running.push({ running_qty: rQty, running_val: Math.round(rVal * 100) / 100, running_rate: rQty > 0 ? Math.round((rVal / rQty) * 100) / 100 : 0 });
        }
        if (rQty < 0) rVal = 0;
        let transactions = txnRows.map((t, i) => ({ ...t, ...running[i] }));
        res.json({ item: { name: item.name, parent: item.parent || '', main: item.main || '', part_number: item.part_number || '', uom: item.uom || '', hsn: item.gst_hsn_code || '', gst_rate: +item.gst_rate || 0, costing_method: item.costing_method || '' }, transactions, valuation: netQty > 0 && rQty > 0 ? { qty: rQty, value: Math.round(rVal * 100) / 100 } : { qty: 0, value: 0 } });
    } catch (err) { console.error('Item detail error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/items/summary', async (req, res) => {
    try {
        let { search, group, main, page = 1, limit = 100 } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name = 'Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-04-01';
        let pf = req.query.from || req.query.periodFrom || periodFrom;
        let to = req.query.to || new Date().toISOString().slice(0, 10);
        let conditions, salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        if (main === 'Spares Sales') {
            conditions = ["(s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Spear Part') OR s.parent='Spear Part')"];
            } else if (main === 'Welcome Kit Sales') {
            conditions = ["s.name IN (SELECT DISTINCT i.item FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND EXISTS (SELECT 1 FROM trn_accounting a WHERE a.guid=v.guid AND a.ledger='Welcome Kit Sales'))"];
            salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        } else if (main === 'Accessories') {
            conditions = ["(s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Accessories') OR s.parent='Accessories')"];
            salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        } else if (main === 'Accessories & Welcome Kit') {
            conditions = ["(s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Accessories') OR s.parent='Accessories')"];
        } else {
            conditions = ["(s.parent IN (SELECT name FROM mst_stock_group WHERE parent IN ('Accessories','Vehicles','Spares Sales','Welcome Kit Sales') OR name IN ('Accessories','Vehicles','Spares Sales','Welcome Kit Sales')) OR COALESCE(s.parent,'')='')"];
        }
        if (search) conditions.push("s.name LIKE '%" + search.replace(/'/g, "''") + "%'");
        if (group !== undefined && group !== null && group !== '') {
            if (group === '(blank)') conditions.push("(COALESCE(s.parent,'')='' OR (SELECT COALESCE(parent,'') FROM mst_stock_group WHERE name=s.parent)='')");
            else conditions.push("(s.parent=" + quote(group) + " OR (SELECT parent FROM mst_stock_group WHERE name=s.parent)=" + quote(group) + ")");
        }
        if (main === 'Vehicles') conditions.push("(s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR s.parent='Vehicles')");
        let where = conditions.join(' AND ');
        let off = (parseInt(page) - 1) * parseInt(limit);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [rows] = await p.query("SELECT s.name, s.parent FROM mst_stock_item s WHERE " + where + " ORDER BY s.name LIMIT ? OFFSET ?", [parseInt(limit), off]);
        let [cntRows] = await p.query("SELECT COUNT(*) cnt FROM mst_stock_item s WHERE " + where);
        let names = rows.map(r => r.name);
        if (main === 'Welcome Kit Sales' && names.length) {
            let nameSet = new Set(names);
            let [extra] = await p.query(
                "SELECT DISTINCT i.item FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
                "WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') OR v.voucher_type='Credit Note') AND v.date>=? AND v.date<=? " +
                "AND v.guid IN (SELECT a.guid FROM trn_accounting a JOIN mst_ledger l ON l.name=a.ledger WHERE l.name='Welcome Kit Sales') " +
                "AND i.item NOT IN (" + names.map(() => '?').join(',') + ")",
                [pf, to, ...names]);
            extra.forEach(r => { if (!nameSet.has(r.item)) { nameSet.add(r.item); names.push(r.item); rows.push({ name: r.item, parent: '' }); } });
        }
        if (main === 'Accessories & Welcome Kit' && names.length) {
            let nameSet = new Set(names);
            let [extra] = await p.query(
                "SELECT DISTINCT i.item FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
                "JOIN mst_stock_item si ON si.name=i.item " +
                "WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') " +
                "AND EXISTS (SELECT 1 FROM trn_accounting a WHERE a.guid=v.guid AND a.ledger IN ('Accessories Sales','Welcome Kit Sales')) " +
                "AND i.item NOT IN (" + names.map(() => '?').join(',') + ") " +
                "AND NOT (si.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR si.parent='Vehicles')",
                [...names]);
            extra.forEach(r => { if (!nameSet.has(r.item)) { nameSet.add(r.item); names.push(r.item); rows.push({ name: r.item, parent: '' }); } });
        }
        let txnMap = {};
        if (names.length) {
            let ph = names.map(() => '?').join(',');
            if (main === 'Accessories') {
                let [summaries] = await p.query(
                    "WITH voucher_acc AS (" +
                    "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as acc_amt" +
                    "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                    "  WHERE l.name='Accessories Sales' AND (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') OR v.voucher_type='Credit Note') AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    "), voucher_inv_acc AS (" +
                    "  SELECT v.guid, SUM(ABS(i.amount)) as acc_inv" +
                    "  FROM trn_voucher v JOIN trn_inventory i ON i.guid=v.guid" +
                    "  JOIN mst_stock_item si ON si.name=i.item" +
                    "  WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') OR v.voucher_type='Credit Note')" +
                    "  AND (si.parent IN (SELECT name FROM mst_stock_group WHERE parent='Accessories') OR si.parent='Accessories')" +
                    "  AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    ") SELECT i.item," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.quantity) ELSE 0 END),0) AS purch_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount) ELSE 0 END),0) AS purch_val," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND va.guid IS NOT NULL THEN ABS(i.quantity) ELSE 0 END),0) AS sales_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND va.guid IS NOT NULL THEN ABS(i.amount)*va.acc_amt/NULLIF(vi.acc_inv,0) ELSE 0 END),0) AS sales_val," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' AND va.guid IS NOT NULL THEN ABS(i.quantity) ELSE 0 END),0) AS cn_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' AND va.guid IS NOT NULL THEN ABS(i.amount)*va.acc_amt/NULLIF(vi.acc_inv,0) ELSE 0 END),0) AS cn_val" +
                    " FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid" +
                    " LEFT JOIN voucher_acc va ON va.guid=v.guid" +
                    " LEFT JOIN voucher_inv_acc vi ON vi.guid=v.guid" +
                    " WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=? GROUP BY i.item",
                    [pf, to, pf, to, ...names, pf, to]);
                summaries.forEach(s => { txnMap[s.item] = s; });
            } else if (main === 'Welcome Kit Sales') {
                let [summaries] = await p.query(
                    "WITH voucher_acc AS (" +
                    "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as acc_amt" +
                    "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                    "  WHERE l.name='Welcome Kit Sales' AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name IN ('Sales','Credit Note')) AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    "), voucher_inv_acc AS (" +
                    "  SELECT v.guid, SUM(ABS(i.amount)) as acc_inv" +
                    "  FROM trn_voucher v JOIN voucher_acc va ON va.guid=v.guid JOIN trn_inventory i ON i.guid=v.guid" +
                    "  WHERE v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    ") SELECT i.item," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.quantity) ELSE 0 END),0) AS purch_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount) ELSE 0 END),0) AS purch_val," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND va.guid IS NOT NULL THEN ABS(i.quantity) ELSE 0 END),0) AS sales_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND va.guid IS NOT NULL THEN ABS(i.amount)*va.acc_amt/NULLIF(vi.acc_inv,0) ELSE 0 END),0) AS sales_val," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' AND va.guid IS NOT NULL THEN ABS(i.quantity) ELSE 0 END),0) AS cn_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' AND va.guid IS NOT NULL THEN ABS(i.amount)*va.acc_amt/NULLIF(vi.acc_inv,0) ELSE 0 END),0) AS cn_val" +
                    " FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid" +
                    " LEFT JOIN voucher_acc va ON va.guid=v.guid" +
                    " LEFT JOIN voucher_inv_acc vi ON vi.guid=v.guid" +
                    " WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=? GROUP BY i.item",
                    [pf, to, pf, to, ...names, pf, to]);
                summaries.forEach(s => { txnMap[s.item] = s; });
            } else if (main === 'Accessories & Welcome Kit') {
                let [summaries] = await p.query(
                    "WITH voucher_acc AS (" +
                    "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as acc_amt" +
                    "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                    "  WHERE l.name IN ('Accessories Sales','Welcome Kit Sales') AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name IN ('Sales','Credit Note')) AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    "), voucher_inv_acc AS (" +
                    "  SELECT v.guid, SUM(ABS(i.amount)) as acc_inv" +
                    "  FROM trn_voucher v JOIN voucher_acc va ON va.guid=v.guid JOIN trn_inventory i ON i.guid=v.guid" +
                    "  WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    "), purch_ledger AS (" +
                    "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as purch_amt" +
                    "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                    "  WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') AND l.name IN ('Accessories Purchase','Welcome Kit Purchases') AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    "), purch_inv AS (" +
                    "  SELECT v.guid, SUM(ABS(i.amount)) as inv_total" +
                    "  FROM trn_voucher v JOIN purch_ledger pl ON pl.guid=v.guid JOIN trn_inventory i ON i.guid=v.guid" +
                    "  WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=?" +
                    "  GROUP BY v.guid" +
                    ") SELECT i.item," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.quantity) ELSE 0 END),0) AS purch_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount)*pl.purch_amt/NULLIF(pi.inv_total,0) ELSE 0 END),0) AS purch_val," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND va.guid IS NOT NULL THEN ABS(i.quantity) ELSE 0 END),0) AS sales_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND va.guid IS NOT NULL THEN ABS(i.amount)*va.acc_amt/NULLIF(vi.acc_inv,0) ELSE 0 END),0) AS sales_val," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' AND va.guid IS NOT NULL THEN ABS(i.quantity) ELSE 0 END),0) AS cn_qty," +
                    " COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' AND va.guid IS NOT NULL THEN ABS(i.amount)*va.acc_amt/NULLIF(vi.acc_inv,0) ELSE 0 END),0) AS cn_val" +
                    " FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid" +
                    " LEFT JOIN voucher_acc va ON va.guid=v.guid" +
                    " LEFT JOIN voucher_inv_acc vi ON vi.guid=v.guid" +
                    " LEFT JOIN purch_ledger pl ON pl.guid=v.guid AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase')" +
                    " LEFT JOIN purch_inv pi ON pi.guid=v.guid AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase')" +
                    " WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=? GROUP BY i.item",
                    [pf, to, ...names, pf, to, pf, to, ...names, pf, to, ...names, pf, to]);
                summaries.forEach(s => { txnMap[s.item] = s; });
            } else {
                let [summaries] = await p.query(
                    "SELECT i.item, " +
                    "COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.quantity) ELSE 0 END),0) AS purch_qty, " +
                    "COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount) ELSE 0 END),0) AS purch_val, " +
                    "COALESCE(SUM(CASE WHEN v.voucher_type IN (" + salesTypes + ") THEN ABS(i.quantity) ELSE 0 END),0) AS sales_qty, " +
                    "COALESCE(SUM(CASE WHEN v.voucher_type IN (" + salesTypes + ") THEN ABS(i.amount) ELSE 0 END),0) AS sales_val, " +
                    "COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' THEN ABS(i.quantity) ELSE 0 END),0) AS cn_qty, " +
                    "COALESCE(SUM(CASE WHEN v.voucher_type='Credit Note' THEN ABS(i.amount) ELSE 0 END),0) AS cn_val " +
                    "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
                    "WHERE i.item IN (" + ph + ") AND v.date>=? AND v.date<=? GROUP BY i.item",
                    [...names, pf, to]);
                summaries.forEach(s => { txnMap[s.item] = s; });
            }
        }
        // Allocate actual Tally freight / carriage / transport charges to the
        // chassis sold in this period.  This replaces the old fixed ₹710 UI
        // adjustment and lets the collapsed item row reconcile with batches.
        let vehicleFreight = {};
        let vehiclePurchaseMatchMissing = new Set();
        let vehicleUnmatchedPurchaseCount = {};
        let vehicleMatched = {};
        if (main === 'Vehicles' && names.length) {
            let phFreight = names.map(() => '?').join(',');
            let [unmatchedSales] = await p.query(
                "SELECT sold.item, COUNT(*) AS unmatched_count FROM (SELECT DISTINCT sb.item,sb.name FROM trn_batch sb JOIN trn_voucher sv ON sv.guid=sb.guid " +
                "WHERE sb.item IN (" + phFreight + ") AND sb.name NOT IN ('Primary Batch','') " +
                "AND sv.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND sv.date>=? AND sv.date<=?) sold " +
                "LEFT JOIN (SELECT DISTINCT pb.item,pb.name FROM trn_batch pb JOIN trn_voucher pv ON pv.guid=pb.guid " +
                "WHERE pv.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase')) purchased " +
                "ON purchased.item=sold.item AND purchased.name=sold.name WHERE purchased.name IS NULL GROUP BY sold.item", [...names, pf, to]);
            unmatchedSales.forEach(row => {
                vehiclePurchaseMatchMissing.add(row.item);
                vehicleUnmatchedPurchaseCount[row.item] = +row.unmatched_count || 0;
            });
            // Use the same chassis matches as the expanded table for vehicle
            // purchase, freight and GP.  Unmatched sales remain visible but
            // never inflate those three values.
            let [matchedRows] = await p.query(
                "SELECT purchased.item, COUNT(DISTINCT purchased.name) AS purch_qty, " +
                "ROUND(SUM(purchased.purchase_amount),2) AS purch_val, ROUND(SUM(sold.sales_amount),2) AS sales_val " +
                "FROM (SELECT pb.item,pb.name,SUM(ABS(pb.amount)) AS purchase_amount FROM trn_batch pb JOIN trn_voucher pv ON pv.guid=pb.guid " +
                "WHERE pb.item IN (" + phFreight + ") AND pb.name NOT IN ('Primary Batch','') " +
                "AND pv.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') GROUP BY pb.item,pb.name) purchased " +
                "JOIN (SELECT sb.item,sb.name,SUM(ABS(sb.amount)) AS sales_amount FROM trn_batch sb JOIN trn_voucher sv ON sv.guid=sb.guid " +
                "WHERE sb.item IN (" + phFreight + ") AND sb.name NOT IN ('Primary Batch','') " +
                "AND sv.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND sv.date>=? AND sv.date<=? GROUP BY sb.item,sb.name) sold " +
                "ON sold.item=purchased.item AND sold.name=purchased.name GROUP BY purchased.item",
                [...names, ...names, pf, to]);
            matchedRows.forEach(row => { vehicleMatched[row.item] = row; });
            let [freightRows] = await p.query(
                "SELECT pb.item, ROUND(SUM(ABS(a.amount) * ABS(pb.amount) / NULLIF(tot.batch_total,0)),2) freight_amount " +
                "FROM trn_batch pb JOIN trn_voucher pv ON pv.guid=pb.guid " +
                "JOIN (SELECT DISTINCT sb.item,sb.name FROM trn_batch sb JOIN trn_voucher sv ON sv.guid=sb.guid " +
                "WHERE sb.item IN (" + phFreight + ") AND sb.name NOT IN ('Primary Batch','') " +
                "AND sv.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND sv.date>=? AND sv.date<=?) sold " +
                "ON sold.item=pb.item AND sold.name=pb.name " +
                "JOIN (SELECT guid,SUM(ABS(amount)) batch_total FROM trn_batch GROUP BY guid) tot ON tot.guid=pb.guid " +
                "JOIN trn_accounting a ON a.guid=pv.guid JOIN mst_ledger l ON l.name=a.ledger " +
                "WHERE pv.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') " +
                "AND (LOWER(l.name) LIKE '%freight%' OR LOWER(l.name) LIKE '%carriage%' OR LOWER(l.name) LIKE '%transport%' OR LOWER(l.name) LIKE '%loading%' OR LOWER(l.name) LIKE '%unloading%' " +
                "OR LOWER(l.parent) LIKE '%freight%' OR LOWER(l.parent) LIKE '%carriage%' OR LOWER(l.parent) LIKE '%transport%' OR LOWER(l.parent) LIKE '%loading%' OR LOWER(l.parent) LIKE '%unloading%') " +
                "GROUP BY pb.item", [...names, pf, to]);
            freightRows.forEach(row => { vehicleFreight[row.item] = +row.freight_amount || 0; });
        }
        let tallyMap = {};
        let hasPeriod = !!(req.query.from || req.query.periodFrom);
        if (names.length) {
            try {
                let ph3 = names.map(() => '?').join(',');
                let [tallyRows] = await p.query(
                    "SELECT name, opening_balance, opening_value, closing_balance, closing_value FROM mst_stock_item WHERE name IN (" + ph3 + ")",
                    names);
                tallyRows.forEach(r => { tallyMap[r.name] = r; });
            } catch (e) { console.error('Tally closing error:', e.message); }
        }
        let computedStock = {};
        // The start-of-period valuation is required for Tally-style item GP:
        // opening stock + purchases − closing stock = cost of goods sold.
        // Without it, a sale from opening stock was incorrectly reported as ₹0 GP.
        let computedOpening = {};
        if (names.length) {
            let useFifo = (main === 'Vehicles');
            if (useFifo) {
                let ph4 = names.map(() => '?').join(',');
                let [batchSums] = await p.query(
                    "SELECT b.item, b.name as batch, SUM(b.quantity) as net_qty, SUM(b.amount) as net_amt " +
                    "FROM trn_batch b JOIN trn_voucher v ON v.guid=b.guid " +
                    "WHERE b.item IN (" + ph4 + ") AND b.name NOT IN ('Primary Batch','') AND v.date<=? " +
                    "GROUP BY b.item, b.name HAVING SUM(b.quantity) > 0",
                    [...names, to]);
                let byItem = {};
                for (let b of batchSums) {
                    if (!byItem[b.item]) byItem[b.item] = { qty: 0, val: 0 };
                    byItem[b.item].qty += +b.net_qty;
                    byItem[b.item].val += Math.abs(+b.net_amt);
                }
                for (let nm of names) {
                    let s = byItem[nm] || { qty: 0, val: 0 };
                    computedStock[nm] = { qty: Math.round(s.qty * 100) / 100, val: Math.round(s.val * 100) / 100 };
                }
                let [openingBatches] = await p.query(
                    "SELECT b.item, b.name as batch, SUM(b.quantity) as net_qty, SUM(b.amount) as net_amt " +
                    "FROM trn_batch b JOIN trn_voucher v ON v.guid=b.guid " +
                    "WHERE b.item IN (" + ph4 + ") AND b.name NOT IN ('Primary Batch','') AND v.date<? " +
                    "GROUP BY b.item, b.name HAVING SUM(b.quantity) > 0",
                    [...names, pf]);
                let openingByItem = {};
                for (let b of openingBatches) {
                    if (!openingByItem[b.item]) openingByItem[b.item] = { qty: 0, val: 0 };
                    openingByItem[b.item].qty += +b.net_qty;
                    openingByItem[b.item].val += Math.abs(+b.net_amt);
                }
                for (let nm of names) {
                    let s = openingByItem[nm] || { qty: 0, val: 0 };
                    if (!s.qty && !s.val && tallyMap[nm]) {
                        s = { qty: -(+tallyMap[nm].opening_balance || 0), val: -(+tallyMap[nm].opening_value || 0) };
                    }
                    computedOpening[nm] = { qty: Math.round(s.qty * 100) / 100, val: Math.round(s.val * 100) / 100 };
                }
            } else {
                let cfgRes = await query("SELECT value FROM config WHERE name = 'Period From'");
                let periodFromCfg = cfgRes.data[0]?.value || '2025-04-01';
                let ph4 = names.map(() => '?').join(',');
                let [allTxns] = await p.query(
                    "SELECT i.item, v.date, v.voucher_type, i.quantity, i.amount " +
                    "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
                    "WHERE i.item IN (" + ph4 + ") AND v.date>=? AND v.date<=? ORDER BY i.item, v.date, v.guid",
                    [...names, periodFromCfg, to]);
                let txByItem = {};
                for (let tx of allTxns) { if (!txByItem[tx.item]) txByItem[tx.item] = []; txByItem[tx.item].push(tx); }
                for (let nm of names) {
                    let tly = tallyMap[nm];
                    let openQty = -(+tly?.opening_balance || 0);
                    let openVal = -(+tly?.opening_value || 0);
                    let txns = txByItem[nm] || [];
                    let rQty = openQty, rVal = openVal;
                    let openingCaptured = false;
                    for (let tx of txns) {
                        if (!openingCaptured && String(tx.date).slice(0, 10) >= pf) {
                            computedOpening[nm] = { qty: Math.round(rQty * 100) / 100, val: rQty > 0 ? Math.round(rVal * 100) / 100 : 0 };
                            openingCaptured = true;
                        }
                        let q = +tx.quantity, a = +tx.amount;
                        if (q > 0) {
                            if (tx.voucher_type === 'Credit Note') {
                                if (rQty > 0) { let waRate = rVal / rQty; rQty += q; rVal += q * waRate; }
                                else if (rQty < 0) { let fill = Math.min(q, -rQty); rQty += fill; q -= fill; if (q > 0) rQty += q; }
                                else { rQty += q; }
                            } else {
                                if (rQty < 0) { let fill = Math.min(q, -rQty); rQty += fill; q -= fill; if (q > 0) { let rate = Math.abs(a) / (+tx.quantity); rQty += q; rVal += q * rate; } }
                                else { rQty += q; rVal += Math.abs(a); }
                            }
                        } else if (q < 0) {
                            if (rQty > 0) { let rate = rVal / rQty; let consume = Math.min(Math.abs(q), rQty); rQty -= consume; rVal -= consume * rate; q += consume; }
                            if (q < 0) rQty += q;
                        }
                    }
                    if (!openingCaptured) computedOpening[nm] = { qty: Math.round(rQty * 100) / 100, val: rQty > 0 ? Math.round(rVal * 100) / 100 : 0 };
                    computedStock[nm] = { qty: Math.round(rQty * 100) / 100, val: rQty > 0 ? Math.round(rVal * 100) / 100 : 0 };
                }
            }
        }
        let items = rows.map(row => {
            let t = txnMap[row.name] || {};
            let pq = +t.purch_qty || 0, pv = +t.purch_val || 0;
            let sq = +t.sales_qty || 0, sv = +t.sales_val || 0;
            let cq = +t.cn_qty || 0, cv = +t.cn_val || 0;
            let openingVal = Number(computedOpening[row.name]?.val || 0);
            let balQty, balVal;
            if (computedStock[row.name] !== undefined) {
                balQty = computedStock[row.name].qty;
                balVal = computedStock[row.name].val;
            } else {
                let tly = tallyMap[row.name];
                if (tly && ((+tly.closing_balance || 0) !== 0 || (+tly.closing_value || 0) !== 0)) {
                    balQty = +tly.closing_balance || 0;
                    balVal = +tly.closing_value || 0;
                } else {
                    balQty = pq - sq + cq;
                    let avgRate = pq > 0 ? pv / pq : 0;
                    balVal = balQty > 0 ? Math.round(avgRate * balQty * 100) / 100 : 0;
                }
            }
            // ensure closing stock is non-negative for display (upper table)
            if (balQty < 0) balQty = 0;
            if (balVal < 0) balVal = 0;
            let purchaseMatchMissing = vehiclePurchaseMatchMissing.has(row.name);
            let unmatchedPurchaseCount = vehicleUnmatchedPurchaseCount[row.name] || 0;
            let matched = vehicleMatched[row.name];
            let freightCharges = vehicleFreight[row.name] || 0;
            let cogs = openingVal + pv - balVal;
            let gp = sv - cogs - freightCharges;
            // A vehicle purchased in the period with no sale is inventory, not
            // cost of goods sold. Prefer the Tally stock-master balance; if it
            // is not available, retain the purchase as closing stock. This
            // prevents a purchase-only vehicle from creating a false loss.
            let purchaseOnlyVehicle = main === 'Vehicles' && pq > 0 && sq === 0 && cq === 0;
            if (purchaseOnlyVehicle) {
                let tallyClosingQty = Math.abs(Number(tallyMap[row.name]?.closing_balance) || 0);
                let tallyClosingVal = Math.abs(Number(tallyMap[row.name]?.closing_value) || 0);
                balQty = tallyClosingQty || pq;
                balVal = tallyClosingVal || (pv + freightCharges);
                gp = 0;
            }
            // The collapsed vehicle row must reconcile with its expanded
            // chassis lines. If a sale has no purchase match it contributes
            // zero purchase, zero charges and zero GP to this calculation.
            if (main === 'Vehicles' && sq > 0) {
                pq = +matched?.purch_qty || 0;
                pv = +matched?.purch_val || 0;
                freightCharges = vehicleFreight[row.name] || 0;
                cogs = pv;
                gp = (+matched?.sales_val || 0) - cogs - freightCharges;
                openingVal = 0;
            }
            // A margin percentage would mix matched GP with unmatched sales,
            // so do not present one as reliable until every sold chassis has a
            // purchase match.
            let gpPct = (main === 'Vehicles' && unmatchedPurchaseCount) ? null : (sv > 0 ? (gp / sv * 100) : null);
            let openingPurchase = pq === 0 && sq > 0 ? openingVal : 0;
            let purchaseBase = pv || openingPurchase;
            return { name: row.name, parent: row.parent || '', purch_qty: Math.round(pq * 100) / 100, purch_val: Math.round(pv * 100) / 100, opening_purchase_val: Math.round(openingPurchase * 100) / 100, purchase_label: purchaseMatchMissing ? 'Matched purchase only' : (openingPurchase ? 'Opening Purchase' : 'Purchase'), purchase_cost: Math.round((purchaseBase + freightCharges) * 100) / 100, freight_charges: Math.round(freightCharges * 100) / 100, sales_qty: Math.round(sq * 100) / 100, sales_val: Math.round(sv * 100) / 100, cn_qty: Math.round(cq * 100) / 100, cn_val: Math.round(cv * 100) / 100, gp: Math.round(gp * 100) / 100, gp_pct: gpPct == null ? null : Math.round(gpPct * 100) / 100, purchase_match_unavailable: purchaseMatchMissing, unmatched_purchase_count: unmatchedPurchaseCount, balance_qty: balQty, balance_val: balVal, from_opening: false };
        }).filter(item => {
            if (hasPeriod && item.balance_qty > 0) return true;
            let hasTxn = item.purch_qty !== 0 || item.sales_qty !== 0 || item.cn_qty !== 0 || item.purch_val !== 0 || item.sales_val !== 0 || item.cn_val !== 0;
            if (!hasTxn) return false;
            if ((main === 'Accessories' || main === 'Welcome Kit Sales') && item.sales_val === 0 && item.cn_val === 0 && item.sales_qty === 0 && item.cn_qty === 0) return false;
            return true;
        });
        res.json({ data: items, total: items.length, page: +page, limit: +limit });
    } catch (err) { console.error('Item summary error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/items/chassis', async (req, res) => {
    try {
        let { name, from, to } = req.query;
        if (!name) return res.json({ error: 'Item name required' });
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [soldBatches] = await p.query(
            "SELECT DISTINCT b.name FROM trn_batch b JOIN trn_voucher v ON v.guid=b.guid " +
            "WHERE b.item=? AND b.name NOT IN ('Primary Batch','') AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND v.date>=? AND v.date<=?",
            [name, pf, t]);
        let batchNames = soldBatches.map(r => r.name);
        let batchRows = [];
        if (batchNames.length) {
            let placeholders = batchNames.map(() => '?').join(',');
            [batchRows] = await p.query(
                "SELECT b.name, b.quantity, b.amount, v.guid, v.date, v.voucher_type, v.voucher_number, v.party_name, v.narration " +
                "FROM trn_batch b JOIN trn_voucher v ON v.guid=b.guid " +
                "WHERE b.item=? AND b.name IN (" + placeholders + ") ORDER BY v.date, v.guid",
                [name, ...batchNames]);
        }
        let [voucherTypes] = await p.query("SELECT name,parent FROM mst_vouchertype WHERE parent IN ('Sales','Purchase') OR name IN ('Sales','Purchase')");
        const purchaseTypes = new Set(voucherTypes.filter(type => type.parent === 'Purchase' || type.name === 'Purchase').map(type => type.name));
        const salesTypesForChassis = new Set(voucherTypes.filter(type => type.parent === 'Sales' || type.name === 'Sales').map(type => type.name));
        let purchases = [], sales = [], batches = [], batchMap = {};
        for (let row of batchRows) {
            let parsed = extractChassisEngine(row.narration || '');
            let engine = parsed.engines.length ? parsed.engines[0] : '';
            let amt = Math.abs(parseFloat(row.amount) || 0);
            if (purchaseTypes.has(row.voucher_type)) {
                purchases.push({ date: row.date, vch_no: row.voucher_number, party: row.party_name, batch_no: row.name, engine, amount: amt });
                if (!batchMap[row.name]) batchMap[row.name] = { chassis: row.name, purchase_date: row.date, purchase_vch: row.voucher_number, purchase_guid: row.guid, purchase_amount: amt, freight_charges: 0, sales_date: null, sales_vch: null, sales_party: null, sales_amount: null, gp: null };
                else { batchMap[row.name].purchase_amount = amt; batchMap[row.name].purchase_guid = row.guid; }
            } else if (salesTypesForChassis.has(row.voucher_type)) {
                sales.push({ date: row.date, vch_no: row.voucher_number, party: row.party_name, chassis: row.name, engine, amount: amt });
                if (batchMap[row.name]) {
                    let b = batchMap[row.name];
                    b.sales_date = row.date;
                    b.sales_vch = row.voucher_number;
                    b.sales_party = row.party_name;
                    b.sales_amount = amt;
                    b.gp = amt - b.purchase_amount;
                } else {
                    batchMap[row.name] = { chassis: row.name, purchase_date: null, purchase_vch: null, purchase_guid: null, purchase_amount: null, freight_charges: 0, sales_date: row.date, sales_vch: row.voucher_number, sales_party: row.party_name, sales_amount: amt, gp: null };
                }
            }
        }
        let batchesWithoutPurchase = Object.values(batchMap).filter(b => b.purchase_date === null);
        if (batchesWithoutPurchase.length) {
            let chassisList = batchesWithoutPurchase.map(b => b.chassis);
            let placeholders = chassisList.map(() => '?').join(',');
            let [invPurchases] = await p.query(
                "SELECT b.name AS batch_no, v.guid, v.date, v.voucher_number, v.party_name, b.amount " +
                "FROM trn_batch b JOIN trn_voucher v ON v.guid=b.guid " +
                "WHERE b.item=? AND b.name IN (" + placeholders + ") AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') ORDER BY v.date, v.guid",
                [name, ...chassisList]);
            for (let ip of invPurchases) {
                let amt = Math.abs(parseFloat(ip.amount) || 0);
                purchases.push({ date: ip.date, vch_no: ip.voucher_number, party: ip.party_name, batch_no: ip.batch_no, engine: '', amount: amt });
                if (batchMap[ip.batch_no]) {
                    let b = batchMap[ip.batch_no];
                    b.purchase_date = ip.date;
                    b.purchase_vch = ip.voucher_number;
                    b.purchase_amount = amt;
                    b.purchase_guid = ip.guid;
                    if (b.sales_amount) b.gp = b.sales_amount - amt;
                }
            }
        }
        // Freight is read from the actual purchase voucher and allocated by
        // each batch's purchase value.  No fixed per-vehicle charge is used.
        let purchaseGuids = [...new Set(Object.values(batchMap).map(b => b.purchase_guid).filter(Boolean))];
        if (purchaseGuids.length) {
            let placeholders = purchaseGuids.map(() => '?').join(',');
            let [chargeRows] = await p.query(
                "SELECT a.guid, ABS(SUM(a.amount)) freight_amount FROM trn_accounting a JOIN mst_ledger l ON l.name=a.ledger " +
                "WHERE a.guid IN (" + placeholders + ") AND (LOWER(l.name) LIKE '%freight%' OR LOWER(l.name) LIKE '%carriage%' OR LOWER(l.name) LIKE '%transport%' OR LOWER(l.name) LIKE '%loading%' OR LOWER(l.name) LIKE '%unloading%' " +
                "OR LOWER(l.parent) LIKE '%freight%' OR LOWER(l.parent) LIKE '%carriage%' OR LOWER(l.parent) LIKE '%transport%' OR LOWER(l.parent) LIKE '%loading%' OR LOWER(l.parent) LIKE '%unloading%') GROUP BY a.guid", purchaseGuids);
            let [totals] = await p.query("SELECT guid,SUM(ABS(amount)) batch_total FROM trn_batch WHERE guid IN (" + placeholders + ") GROUP BY guid", purchaseGuids);
            let charges = new Map(chargeRows.map(row => [row.guid, +row.freight_amount || 0]));
            let totalsByGuid = new Map(totals.map(row => [row.guid, +row.batch_total || 0]));
            for (let batch of Object.values(batchMap)) {
                let total = totalsByGuid.get(batch.purchase_guid) || 0;
                batch.freight_charges = total > 0 ? Math.round(((charges.get(batch.purchase_guid) || 0) * (batch.purchase_amount || 0) / total) * 100) / 100 : 0;
                if (batch.sales_amount != null && batch.purchase_amount != null) batch.gp = Math.round((batch.sales_amount - batch.purchase_amount - batch.freight_charges) * 100) / 100;
            }
        }
        batches = Object.values(batchMap).sort((a, b) => {
            let da = a.purchase_date || a.sales_date || '';
            let db = b.purchase_date || b.sales_date || '';
            return da < db ? -1 : da > db ? 1 : 0;
        });
        let totalBatches = batches.length;
        let salesTotal = batches.filter(b => b.sales_amount != null).length;
        let matchedSales = batches.filter(b => b.sales_amount != null && b.gp !== null).length;
        let unmatchedPurchase = batches.filter(b => b.sales_amount != null && b.purchase_amount == null).length;
        let inStock = batches.filter(b => b.gp === null && b.purchase_date);
        res.json({ name, purchases, sales, batches, batch_summary: { total_batches: totalBatches, sales_total: salesTotal, matched_sales: matchedSales, unmatched_purchase: unmatchedPurchase, in_stock: inStock.length } });
    } catch (err) { console.error('Chassis error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/items/party-detail', async (req, res) => {
    try {
        let { name, from, to, main } = req.query;
        if (!name) return res.json({ error: 'Item name required' });
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let cte, accLedger;
        if (main === 'Welcome Kit Sales') {
            accLedger = 'Welcome Kit Sales';
            cte =
                "WITH voucher_acc AS (" +
                "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as acc_amt" +
                "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                "  WHERE l.name='Welcome Kit Sales' AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name IN ('Sales','Credit Note')) AND v.date>=? AND v.date<=?" +
                "  GROUP BY v.guid" +
                "), voucher_inv_acc AS (" +
                "  SELECT v.guid, SUM(ABS(i.amount)) as acc_inv" +
                "  FROM trn_voucher v JOIN voucher_acc va ON va.guid=v.guid JOIN trn_inventory i ON i.guid=v.guid" +
                "  WHERE v.date>=? AND v.date<=?" +
                "  GROUP BY v.guid" +
                ") SELECT v.date, v.voucher_type, v.voucher_number, v.party_name," +
                " ABS(i.quantity) AS qty," +
                " CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount)" +
                " ELSE ABS(i.amount)*COALESCE(va.acc_amt,0)/NULLIF(vi.acc_inv,0) END AS amount" +
                " FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid" +
                " LEFT JOIN voucher_acc va ON va.guid=v.guid" +
                " LEFT JOIN voucher_inv_acc vi ON vi.guid=v.guid" +
                " WHERE i.item=? AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent IN ('Sales','Purchase') OR name IN ('Sales','Purchase','Credit Note'))" +
                " AND v.date>=? AND v.date<=? ORDER BY v.date, v.guid";
        } else if (main === 'Accessories & Welcome Kit') {
            accLedger = 'Accessories Sales,Welcome Kit Sales';
            cte =
                "WITH voucher_acc AS (" +
                "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as acc_amt" +
                "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                "  WHERE l.name IN ('Accessories Sales','Welcome Kit Sales') AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name IN ('Sales','Credit Note')) AND v.date>=? AND v.date<=?" +
                "  GROUP BY v.guid" +
                "), voucher_inv_acc AS (" +
                "  SELECT v.guid, SUM(ABS(i.amount)) as acc_inv" +
                "  FROM trn_voucher v JOIN voucher_acc va ON va.guid=v.guid JOIN trn_inventory i ON i.guid=v.guid" +
                "  WHERE v.date>=? AND v.date<=?" +
                "  GROUP BY v.guid" +
                ") SELECT v.date, v.voucher_type, v.voucher_number, v.party_name," +
                " ABS(i.quantity) AS qty," +
                " CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount)" +
                " ELSE ABS(i.amount)*COALESCE(va.acc_amt,0)/NULLIF(vi.acc_inv,0) END AS amount" +
                " FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid" +
                " LEFT JOIN voucher_acc va ON va.guid=v.guid" +
                " LEFT JOIN voucher_inv_acc vi ON vi.guid=v.guid" +
                " WHERE i.item=? AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent IN ('Sales','Purchase') OR name IN ('Sales','Purchase','Credit Note'))" +
                " AND v.date>=? AND v.date<=? ORDER BY v.date, v.guid";
        } else {
            accLedger = 'Accessories Sales';
            cte =
                "WITH voucher_acc AS (" +
                "  SELECT v.guid, COALESCE(SUM(ABS(a.amount)),0) as acc_amt" +
                "  FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid JOIN mst_ledger l ON l.name=a.ledger" +
                "  WHERE l.name='Accessories Sales' AND (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') OR v.voucher_type='Credit Note') AND v.date>=? AND v.date<=?" +
                "  GROUP BY v.guid" +
                "), voucher_inv_acc AS (" +
                "  SELECT v.guid, SUM(ABS(i.amount)) as acc_inv" +
                "  FROM trn_voucher v JOIN trn_inventory i ON i.guid=v.guid" +
                "  JOIN mst_stock_item si ON si.name=i.item" +
                "  WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') OR v.voucher_type='Credit Note')" +
                "  AND (si.parent IN (SELECT name FROM mst_stock_group WHERE parent='Accessories') OR si.parent='Accessories')" +
                "  AND v.date>=? AND v.date<=?" +
                "  GROUP BY v.guid" +
                ") SELECT v.date, v.voucher_type, v.voucher_number, v.party_name," +
                " ABS(i.quantity) AS qty," +
                " CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Purchase' OR name='Purchase') THEN ABS(i.amount)" +
                " ELSE ABS(i.amount)*COALESCE(va.acc_amt,0)/NULLIF(vi.acc_inv,0) END AS amount" +
                " FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid" +
                " LEFT JOIN voucher_acc va ON va.guid=v.guid" +
                " LEFT JOIN voucher_inv_acc vi ON vi.guid=v.guid" +
                " WHERE i.item=? AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent IN ('Sales','Purchase') OR name IN ('Sales','Purchase','Credit Note'))" +
                " AND v.date>=? AND v.date<=? ORDER BY v.date, v.guid";
        }
        let [txns] = await p.query(cte, [pf, t, pf, t, name, pf, t]);
        res.json({ name, transactions: txns });
    } catch (err) { console.error('Party detail error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/spares/vouchers', async (req, res) => {
    try {
        let { from, to, page = 1, limit = 100 } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let off = (parseInt(page) - 1) * parseInt(limit);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [rows] = await p.query(
            "SELECT v.guid, v.date, v.party_name, v.voucher_number, " +
            "ROUND(ABS(SUM(CASE WHEN a.amount < 0 THEN a.amount ELSE 0 END)),2) total_amount " +
            "FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid " +
            "WHERE v.voucher_type='Sales Service' AND v.date>=? AND v.date<=? " +
            "GROUP BY v.guid ORDER BY v.date, v.guid LIMIT ? OFFSET ?",
            [pf, t, parseInt(limit), off]);
        let [cntRow] = await p.query(
            "SELECT COUNT(DISTINCT v.guid) cnt FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid " +
            "WHERE v.voucher_type='Sales Service' AND v.date>=? AND v.date<=?", [pf, t]);
        let total = cntRow[0]?.cnt || 0;
        let grandTotal = rows.reduce((s, r) => s + parseFloat(r.total_amount || 0), 0);
        res.json({ data: rows.map(r => ({ ...r, total_amount: parseFloat(r.total_amount), date: r.date })), total, grand_total: Math.round(grandTotal * 100) / 100, page: +page, limit: +limit });
    } catch (err) { console.error('Spares vouchers error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ── Spares Sales Party-wise Summary ─────────────────
app.get('/api/spares/party-summary', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [rows] = await p.query(
            "SELECT l.name AS party_name, v.party_name AS sub_party, " +
            "ROUND(SUM(a.amount),2) AS total_amount " +
            "FROM trn_voucher v JOIN trn_accounting a ON a.guid=v.guid " +
            "LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE v.voucher_type='Sales Service' " +
            "AND l.parent='Spares Sales' AND a.amount>0 " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY l.name, v.party_name ORDER BY l.name, v.party_name", [pf, t]);
        let grandTotal = rows.reduce((s, r) => s + parseFloat(r.total_amount || 0), 0);
        res.json({ data: rows.map(r => ({ ...r, total_amount: parseFloat(r.total_amount) })), grand_total: Math.round(grandTotal * 100) / 100 });
    } catch (err) { console.error('Party summary error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/income-statement', async (req, res) => {
    try {
        let { from, to, group, trend } = req.query;
        let q = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let dateWhere = '';
        if (from || to) {
            let now = new Date();
            let mm = String(now.getMonth() + 1).padStart(2,'0');
            let dd = String(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()).padStart(2,'0');
            let defTo = now.getFullYear() + '-' + mm + '-' + dd;
            dateWhere = "v.date>=" + q(from || '2025-07-01') + " AND v.date<=" + q(to || defTo);
        }
        let incomeParents = "'Sales Accounts','Accessories Sales','Spares Sales','Direct Incomes','Indirect Incomes'";
        if (group) {
            let grpWhere;
            if (group === 'Motorcycle Sales') {
                grpWhere = "l.parent='Sales Accounts' AND a.ledger='Motorcycle Sales'";
            } else if (group === 'Accessories Sales') {
                grpWhere = "(l.parent='Sales Accounts' AND a.ledger='Accessories Sales') OR l.parent='Accessories Sales'";
            } else if (group === 'Welcome Kit Sales') {
                grpWhere = "l.parent='Sales Accounts' AND a.ledger='Welcome Kit Sales'";
            } else if (group === 'Spares Sales') {
                grpWhere = "l.parent='Spares Sales'";
            } else if (group === 'Other Income') {
                grpWhere = "l.parent IN ('Direct Incomes','Indirect Incomes')";
            } else {
                grpWhere = "l.parent='" + group.replace(/'/g,"\\'") + "'";
            }
            if (trend) {
                let ts = "SELECT DATE_FORMAT(v.date,'%Y-%m') month, ROUND(SUM(a.amount),2) amount " +
                    "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " +
                    "WHERE " + grpWhere + " AND " + exclude + (dateWhere ? " AND " + dateWhere : "") +
                    " GROUP BY month ORDER BY month";
                let tr = await query(ts);
                return res.json(tr.data.map(row => ({ month: row.month, amount: +row.amount })));
            }
            let ss = "SELECT a.ledger particulars, l.parent sub_group, ROUND(SUM(a.amount),2) amount " +
                "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " +
                "WHERE " + grpWhere + " AND " + exclude + (dateWhere ? " AND " + dateWhere : "") +
                " GROUP BY a.ledger, l.parent HAVING amount != 0 ORDER BY amount DESC";
            let r = await query(ss);
            let rows = r.data.map(row => ({
                particulars: row.particulars, sub_group: row.sub_group, amount: +row.amount
            }));
            let total = rows.reduce((s, r) => s + r.amount, 0);
            return res.json({ rows, total_income: total });
        }
        let grpMap = "CASE WHEN l.parent IN ('Direct Incomes','Indirect Incomes') THEN 'Other Income' " +
            "WHEN l.parent='Sales Accounts' AND a.ledger='Motorcycle Sales' THEN 'Motorcycle Sales' " +
            "WHEN (l.parent='Sales Accounts' AND a.ledger='Accessories Sales') OR l.parent='Accessories Sales' THEN 'Accessories Sales' " +
            "WHEN l.parent='Sales Accounts' AND a.ledger='Welcome Kit Sales' THEN 'Welcome Kit Sales' " +
            "WHEN l.parent='Spares Sales' THEN 'Spares Sales' " +
            "ELSE l.parent END";
        let s = "SELECT " + grpMap + " particulars, " +
            "ROUND(SUM(a.amount),2) amount " +
            "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE l.parent IN (" + incomeParents + ") AND " + exclude + (dateWhere ? " AND " + dateWhere : "") +
            " GROUP BY 1 HAVING amount != 0 ORDER BY amount DESC";
        let r = await query(s);
        let rows = r.data.map(row => ({ particulars: row.particulars, amount: +row.amount }));
        let totalIncome = rows.reduce((s, r) => s + r.amount, 0);
        res.json({ rows, total_income: totalIncome });
    } catch (e) { res.json({ error: e.message, rows: [], total_income: 0 }); }
});

async function getPLReport(from, to) {
    const [dates, stockRows, financialRows] = await Promise.all([
        query("SELECT MIN(DATE_FORMAT(date,'%Y-%m-%d')) first_date,MAX(DATE_FORMAT(date,'%Y-%m-%d')) last_date FROM trn_voucher"),
        getTallyPLStockRows(from, to),
        getTallyPLFinancialRows(from, to)
    ]);
    const lastStock = stockRows.at(-1)?.to || '';
    const lastData = [dates.data[0]?.last_date, lastStock, financialRows.at(-1)?.to].filter(Boolean).map(d => String(d).slice(0,10)).sort().at(-1);
    const firstData = [dates.data[0]?.first_date, stockRows[0]?.from, financialRows[0]?.from]
        .filter(Boolean).map(date => String(date).slice(0,7) + '-01').sort()[0];
    const f = from || firstData;
    const t = to && (!lastData || to < lastData) ? to : lastData;
    if (!f || !t || f > t) return { months: [], labels: [], data: [], sections: {}, warnings: ['No saved data for this period.'] };
    let fallbackBase;
    return buildPLReport({ query, from: f, to: t, stockRows, financialRows,
        fallbackStock: async (start, end) => {
            const uploaded = await query('SELECT opening_value,closing_value FROM uploaded_stock WHERE month_date=?', [start.slice(0,7) + '-01']);
            const up = uploaded.data[0];
            if (up && up.opening_value != null && up.closing_value != null && start.endsWith('-01') && end === new Date(Date.UTC(+end.slice(0,4), +end.slice(5,7), 0)).toISOString().slice(0,10))
                return { opening: +up.opening_value, closing: +up.closing_value, source: 'uploaded' };
            if (!fallbackBase) {
                const config = await query("SELECT value FROM config WHERE name='Period From'");
                const base = await query("SELECT COALESCE(-SUM(COALESCE(opening_value,0)),0) value FROM mst_stock_item WHERE parent IN (SELECT name FROM mst_stock_group WHERE parent IN ('Accessories','Vehicles') OR name IN ('Accessories','Vehicles')) OR COALESCE(parent,'')=''");
                fallbackBase = { from: config.data[0]?.value || firstData, value: +base.data[0]?.value || 0 };
            }
            const opening = await computeStockWA(fallbackBase.from, start, 'os');
            const closing = await computeStockWA(fallbackBase.from, end, 'cs');
            return { opening: Math.round((fallbackBase.value + opening.total)*1000)/1000, closing: Math.round((fallbackBase.value + closing.total)*1000)/1000, source: 'calculated' };
        }
    });
}
app.get('/api/pl-detailed', async (req, res) => {
    try { res.json(totalPLReport(await getPLReport(req.query.from, req.query.to))); }
    catch (error) { res.status(500).json({ error: error.message }); }
});
app.get('/api/pl-monthwise', async (req, res) => {
    try { res.json(await getPLReport(req.query.from, req.query.to)); }
    catch (error) { res.status(500).json({ error: error.message }); }
});
// The Mindmap and P&L share the same saved totals and reconciliation.
app.get('/api/mindmap/summary', async (req, res) => {
    try { res.json(totalPLReport(await getPLReport(req.query.from, req.query.to))); }
    catch (error) { res.status(500).json({ error: error.message }); }
});

// === P&L Group Details API (slide-over voucher list) ===
app.get('/api/pl-group-details', async (req, res) => {
    try {
        const { group, from, to } = req.query;
        const selectedMonths = String(req.query.months || '').split(',').filter(m => /^\d{4}-\d{2}$/.test(m));
        const categories = { 'Sales Account':'sales', 'Purchase Account':'purchases', 'Direct Income':'direct_income', 'Indirect Income':'indirect_income', 'Charges':'freight_charges', 'Direct Expenses':'direct_expenses', 'Indirect Expenses':'indirect_expenses' };
        if (group === 'Opening Stock' || group === 'Closing Stock') {
            const report = await getPLReport(from, to);
            if (selectedMonths.length) report.data = report.data.filter((row,i) => selectedMonths.includes(report.months[i].slice(0,7)));
            const total = totalPLReport(report);
            const closing = group === 'Closing Stock';
            const value = closing ? -total.closing_stock : total.opening_stock;
            const index = closing ? report.months.length - 1 : 0;
            return res.json({ group, note:'Saved period stock total. Item-level P&L valuation was not exported from Tally.', rows: report.months.length ? [{ guid:'', date:closing ? (to || '') : report.months[index], vch_no:'', vch_type:'Stock total', party:'', ledger:group, debit:closing ? 0 : value, credit:closing ? value : 0 }] : [] });
        }
        const category = categories[group];
        if (!category) return res.json({ group, rows: [] });
        const masters = await query('SELECT name,parent,primary_group FROM mst_group');
        const groups = new Map(masters.data.map(row => [row.name, row]));
        const parents = [...new Set([...groups.keys(), 'Sales Accounts','Accessories Sales','Purchase Accounts','Direct Incomes','Indirect Incomes','Direct Expenses','Indirect Expenses'])].filter(parent => classifyPL(parent, groups).category === (category === 'freight_charges' ? 'direct_expenses' : category));
        const income = ['sales','direct_income','indirect_income'].includes(category);
        const monthWhere = selectedMonths.length ? " AND DATE_FORMAT(v.date,'%Y-%m') IN (" + selectedMonths.map(() => '?').join(',') + ')' : '';
        const chargeMatch = "(LOWER(l.name) LIKE '%freight%' OR LOWER(l.name) LIKE '%carriage%' OR LOWER(l.name) LIKE '%transport%' OR LOWER(l.name) LIKE '%loading%' OR LOWER(l.name) LIKE '%unloading%' OR LOWER(l.parent) LIKE '%freight%' OR LOWER(l.parent) LIKE '%carriage%' OR LOWER(l.parent) LIKE '%transport%' OR LOWER(l.parent) LIKE '%loading%' OR LOWER(l.parent) LIKE '%unloading%')";
        const chargeWhere = category === 'freight_charges' ? ' AND ' + chargeMatch : category === 'direct_expenses' ? ' AND NOT ' + chargeMatch : '';
        const where = 'l.parent IN (' + parents.map(() => '?').join(',') + ')' + chargeWhere + (from ? ' AND v.date>=?' : '') + (to ? ' AND v.date<?' : '') + monthWhere;
        const params = [...parents, ...(from ? [from] : []), ...(to ? [exclusiveEndDate(to)] : []), ...selectedMonths];
        const result = await query("SELECT v.guid,v.date,COALESCE(v.voucher_number,'') vch_no,v.voucher_type,v.party_name,a.ledger,a.amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid JOIN mst_ledger l ON a.ledger=l.name WHERE " + where + ' ORDER BY v.date,v.voucher_number', params);
        const rows = result.data.map(row => ({ guid:row.guid,date:row.date,vch_no:row.vch_no,vch_type:row.voucher_type,party:row.party_name || '',ledger:row.ledger,debit:income ? 0 : -Number(row.amount),credit:income ? Number(row.amount) : 0 }));
        let note;
        if (['sales','purchases','direct_income'].includes(category)) {
            const report = await getPLReport(from, to);
            const total = report.data.reduce((sum, row, i) => !selectedMonths.length || selectedMonths.includes(report.months[i].slice(0,7)) ? sum + row[category] : sum, 0);
            const voucherTotal = rows.reduce((sum,row) => sum + (income ? row.credit : row.debit), 0);
            const difference = Math.round((total - voucherTotal) * 1000) / 1000;
            if (Math.abs(difference) >= 0.005) {
                rows.push({guid:'', date:'', vch_no:'', vch_type:'Reconciliation', party:'', ledger:'Difference to P&L total', debit:income ? 0 : difference, credit:income ? difference : 0});
                note = 'The reconciliation row shows the difference between exported vouchers and the P&L total.';
            }
        }
        res.json({ group, rows, note });
    } catch (error) { res.status(500).json({ error:error.message, rows:[] }); }
});

// === AR/AP (Accounts Receivable / Payable) API ===
const AR_GROUPS = 'Sundry Debtors,Sundry Creditors,Booking Debtors,Billing Debtors,Dealer Debtors,WORKSHOP DEBTORS,Workshop Creditors,Royal Enfield Creditors';
const AR_DEBTOR = "'Sundry Debtors','Booking Debtors','Billing Debtors','Dealer Debtors','WORKSHOP DEBTORS','Billing Debtors'";
const AP_CREDITOR = "'Sundry Creditors','Workshop Creditors','Royal Enfield Creditors','RE GMA/Spares Creditors'";
const AR_IS_REC = "m.parent IN (" + AR_DEBTOR + ") OR m.parent LIKE '% Debtors'";

app.get('/api/arap',async(req,res)=>{
 try{const d=await buildARAP(query,req.query);const side=(req.query.side||'AR').toUpperCase();const rows=d.parties.filter(p=>p.side===side&&Math.abs(p.balance)>.005&&(!req.query.search||p.name.toLowerCase().includes(String(req.query.search).toLowerCase()))).map(p=>({ledger:p.name,group:p.group,is_receivable:side==='AR',balance:p.balance,outstanding:p.outstanding,advance:p.advance,aging:null}));res.json({side,rows,total:rows.reduce((s,p)=>s+p.balance,0),receivable:rows.reduce((s,p)=>s+p.outstanding,0),count:rows.length,warning:d.warning});}catch(e){res.status(400).json({error:e.message});}
});
app.get('/api/arap/party',async(req,res)=>{
 try{const d=await buildARAP(query,req.query);const p=d.parties.find(p=>p.name===req.query.ledger);if(!p)return res.status(404).json({error:'Party not found'});res.json({ledger:p.name,side:p.side,lines:p.lines,balance:p.balance,outstanding:p.outstanding,aging:null,warning:d.warning});}catch(e){res.status(400).json({error:e.message});}
});

// === AR/AP Overview (full dashboard) ===
function arapAgeBuckets(rows) {
    let b = { notDue: 0, b30: 0, b60: 0, b90: 0, b180: 0, over180: 0 };
    rows.forEach(x => {
        b.notDue += x.age_nd; b.b30 += x.age_b30; b.b60 += x.age_b60; b.b90 += x.age_b90;
        b.b180 += x.age_b180; b.over180 += x.age_180;
    });
    return b;
}
function arapExpected(rows, isPayable) {
    // heuristic split of ageing into cash-flow windows
    let e7 = 0, e15 = 0, e30 = 0, e60 = 0;
    rows.forEach(x => {
        e7 += x.age_nd;
        e7 += x.age_b30 * 0.20;
        e15 += x.age_b30 * 0.30;
        e30 += x.age_b30 * 0.50;
        e30 += x.age_b60 * 0.30;
        e60 += x.age_b60 * 0.40;
        e60 += x.age_b90 * 0.40;
        e60 += x.age_b180 * 0.30;
        e60 += x.age_180 * 0.10;
    });
    if (isPayable) { e7 = -e7; e15 = -e15; e30 = -e30; e60 = -e60; }
    return { e7: +e7.toFixed(2), e15: +e15.toFixed(2), e30: +e30.toFixed(2), e60: +e60.toFixed(2) };
}
function fifoAge(partyLines, todayMs, side) {
    // AR (debtors): invoices owed recorded negative, receipts positive -> outstanding = -sum (when net<0)
    // AP (creditors): purchases recorded positive, payments negative -> outstanding = sum (when net>0)
    let isAR = side === 'AR';
    let inv = partyLines.filter(l => isAR ? l.amount < 0 : l.amount > 0)
        .sort((a, b) => new Date(a.date) - new Date(b.date))
        .map(l => ({ date: l.date, amt: Math.abs(l.amount) }));
    let paySum = partyLines.filter(l => isAR ? l.amount > 0 : l.amount < 0).reduce((s, l) => s + Math.abs(l.amount), 0);
    for (let o of inv) {
        let take = Math.min(o.amt, paySum);
        o.amt -= take; paySum -= take;
        if (paySum <= 0.005) break;
    }
    let buckets = { notDue: 0, b30: 0, b60: 0, b90: 0, b180: 0, over180: 0 };
    let oldestDays = 0;
    inv.forEach(o => {
        if (o.amt <= 0.005) return;
        let days = Math.max(0, Math.round((todayMs - new Date(o.date).getTime()) / 86400000));
        if (days > oldestDays) oldestDays = days;
        if (days <= 0) buckets.notDue += o.amt;
        else if (days <= 30) buckets.b30 += o.amt;
        else if (days <= 60) buckets.b60 += o.amt;
        else if (days <= 90) buckets.b90 += o.amt;
        else if (days <= 180) buckets.b180 += o.amt;
        else buckets.over180 += o.amt;
    });
    return { buckets, oldestDays };
}
app.get('/api/sundry-debtors', async (req, res) => {
    try {
        const pool = await getPool();
        if (!pool) return res.status(503).json({error:'No saved Tally database is available.'});
        const [[settings], [groups], [balances]] = await Promise.all([
            pool.query("SELECT name,value FROM config WHERE name IN ('Company Name','Period From','Period To')"),
            pool.query('SELECT name,parent FROM mst_group'),
            pool.query(`SELECT parent, COUNT(*) AS ledgers, COUNT(closing_balance) AS known,
                SUM(CASE WHEN closing_balance < 0 THEN ROUND(-closing_balance * 100) ELSE 0 END) AS debit_paise,
                SUM(CASE WHEN closing_balance > 0 THEN ROUND(closing_balance * 100) ELSE 0 END) AS credit_paise
                FROM mst_ledger GROUP BY parent`),
        ]);
        const config = Object.fromEntries(settings.map(row => [row.name,row.value]));
        const normalize = value => String(value || '').trim().toLowerCase();
        const month = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
        const numberedMonth = new RegExp('^\\d{1,4}\\s*' + month + '(?:\\s+de(?:btors|betors|betros))?$','i');
        const namedMonth = new RegExp('^' + month + '\\s+de(?:btors|betors|betros)$','i');
        const monthlyGroups = new Map(groups.filter(group => normalize(group.parent) === 'sundry debtors' &&
            (numberedMonth.test(normalize(group.name)) || namedMonth.test(normalize(group.name))))
            .map(group => [normalize(group.name),{group:group.name,debit:0,credit:0,ledgers:0,unknown:0}]));
        const parents = new Map(groups.map(group => [normalize(group.name),normalize(group.parent)]));
        const monthlyAncestor = parent => {
            let name = normalize(parent);
            const visited = new Set();
            while (name && !monthlyGroups.has(name) && !visited.has(name)) {
                visited.add(name);
                name = parents.get(name);
            }
            return name;
        };
        if (typeof req.query.group === 'string') {
            const key = normalize(req.query.group);
            const selected = monthlyGroups.get(key);
            if (!selected) return res.status(404).json({error:'Select a monthly Sundry Debtors group.'});
            const members = [...parents.keys()].filter(name => monthlyAncestor(name) === key);
            const placeholders = members.map(() => '?').join(',');
            const eligible = `LOWER(TRIM(l.parent)) IN (${placeholders})`;
            const validCutoff = /^\d{4}-\d{2}-\d{2}$/.test(config['Period To'] || '');
            const cutoff = validCutoff ? 'WHERE v.date < ?' : '';
            const [[ledgers], [entries]] = await Promise.all([
                pool.query(`SELECT l.name AS customer,l.closing_balance AS closing,l.opening_balance AS opening FROM mst_ledger l
                    WHERE ${eligible} ORDER BY l.name`,members),
                pool.query(`SELECT customer_voucher.customer, v.guid AS voucher, customer_voucher.paise, v.voucher_type,v.voucher_number,v.date AS voucher_date,
                    vt.parent AS voucher_parent, counterpart.ledger AS counterpart
                    FROM (SELECT l.name AS customer, a.guid, SUM(ROUND(a.amount * 100)) AS paise FROM mst_ledger l
                    JOIN trn_accounting a ON a.ledger = l.name WHERE ${eligible} GROUP BY l.name,a.guid) customer_voucher
                    JOIN trn_voucher v ON v.guid=customer_voucher.guid
                    LEFT JOIN mst_vouchertype vt ON vt.name=v.voucher_type
                    LEFT JOIN trn_accounting counterpart ON counterpart.guid=v.guid AND counterpart.ledger<>customer_voucher.customer
                    ${cutoff}`,validCutoff ? [...members,exclusiveEndDate(config['Period To'])] : members),
            ]);
            return res.json({group:selected.group,to:config['Period To'] || null,customers:debtorCustomerRows(ledgers,entries)});
        }
        for (const row of balances) {
            const group = monthlyGroups.get(monthlyAncestor(row.parent));
            if (!group) continue;
            group.ledgers += Number(row.ledgers);
            group.unknown += Number(row.ledgers) - Number(row.known);
            group.debit += Number(row.debit_paise);
            group.credit += Number(row.credit_paise);
        }
        const rows = [...monthlyGroups.values()].filter(row => row.debit || row.credit || row.unknown)
            .sort((a,b) => a.group.localeCompare(b.group,'en',{numeric:true}))
            .map(row => ({group:row.group,ledgers:row.ledgers,debit:row.unknown ? null : row.debit / 100,
                credit:row.unknown ? null : row.credit / 100,net:row.unknown ? null : (row.debit - row.credit) / 100}));
        res.json({company:config['Company Name'] || null,from:config['Period From'] || null,to:config['Period To'] || null,rows});
    } catch (error) {
        console.error('Sundry debtors report:',error.message);
        res.status(500).json({error:'Could not load saved debtor balances.'});
    }
});

app.get('/api/arap/overview', async (req,res)=>{
 try {
  const {parties,...report}=await buildARAP(query,req.query);
  if(req.query.view==='ledger' && report.bill_source)
   report.billParties=parties.map(({name,side,invoices})=>({name,side,invoices}));
  res.json(report);
 }
 catch(error){res.status(400).json({error:error.message});}
});
app.get('/api/arap/customer',async(req,res)=>{
 try {
  if(!req.query.ledger)return res.status(400).json({error:'Ledger required'});
  const report=await buildARAP(query,req.query);
  const party=report.parties.find(p=>p.name===req.query.ledger&&p.side===(req.query.side||'AR').toUpperCase());
  if(!party)return res.status(404).json({error:'Party not found'});
  res.json({customer:party.name,side:party.side,meta:{...party.meta,group:party.group,state:party.state},as_of:report.as_of,warning:report.warning,bill_source:!!report.bill_source,aging_available:report.aging_available,totalOutstanding:party.outstanding,advance:party.advance,signed_balance:party.balance,totalBilled:null,totalReceipts:null,overdue:party.overdue,oldestDays:party.oldest_days,lastPaymentDate:null,invoices:party.invoices||[],transactions:party.lines});
 }catch(error){res.status(400).json({error:error.message});}
});

app.get('/api/direct-income-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent='Direct Incomes' AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Other Income Month-wise API ===
app.get('/api/other-income-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN ('Direct Incomes','Indirect Incomes') AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Direct Expenses Month-wise API ===
app.get('/api/direct-expenses-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let r = await query("SELECT a.ledger, l.parent, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN (SELECT name FROM mst_group WHERE primary_group='Direct Expenses') AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, l.parent, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        let parentMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) { ledgerMap[row.ledger] = {}; parentMap[row.ledger] = row.parent; }
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, parent: parentMap[ledger], amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Indirect Expenses Month-wise API ===
app.get('/api/indirect-expenses-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let indParents = "SELECT name FROM mst_group WHERE primary_group='Indirect Expenses'";
        let r = await query("SELECT a.ledger, l.parent, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN (" + indParents + ") AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<" + qq(exclusiveEndDate(t)) + " GROUP BY a.ledger, l.parent, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        let parentMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) {
                ledgerMap[row.ledger] = {};
                parentMap[row.ledger] = row.parent || 'Other Charges';
            }
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, parent: parentMap[ledger], amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Indirect Income Month-wise API ===
app.get('/api/indirect-income-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent='Indirect Incomes' AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Depreciation Month-wise API ===
app.get('/api/depreciation-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let indParents = "SELECT name FROM mst_group WHERE primary_group='Indirect Expenses'";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN (" + indParents + ") AND (a.ledger LIKE '%Depreciation%' OR a.ledger LIKE '%Depr%' OR a.ledger LIKE '%depreciation%') AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Finance Cost Month-wise API ===
app.get('/api/finance-cost-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let indParents = "SELECT name FROM mst_group WHERE primary_group='Indirect Expenses'";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (l.parent='Finance Cost' OR l.parent IN (" + indParents + ")) AND (a.ledger LIKE '%Interest%' OR a.ledger LIKE '%interest%' OR a.ledger LIKE '%Interst%' OR a.ledger LIKE '%interst%' OR a.ledger LIKE '%Int %') AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Sales Month-wise API ===
app.get('/api/sales-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN (SELECT name FROM mst_group WHERE primary_group='Sales Accounts' UNION SELECT 'Accessories Sales') AND (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Purchases Month-wise API ===
app.get('/api/purchases-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let r = await query("SELECT a.ledger, DATE_FORMAT(v.date,'%Y-%m') month, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') AND " + exclude + " AND v.date>=" + qq(f) + " AND v.date<=" + qq(t) + " GROUP BY a.ledger, month ORDER BY a.ledger, month");
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.ledger]) ledgerMap[row.ledger] = {};
            ledgerMap[row.ledger][row.month] = +row.amount;
        }
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(m => ledgerMap[ledger][m] || 0);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Opening Stock Month-wise API ===
app.get('/api/opening-stock-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let baseOpen = await query("SELECT ROUND(COALESCE(-SUM(COALESCE(opening_value,0)),0),2) os FROM mst_stock_item WHERE parent IN (SELECT name FROM mst_stock_group WHERE parent IN ('Accessories','Vehicles') OR name IN ('Accessories','Vehicles')) OR COALESCE(parent,'')=''");
        let baseOpening = +(baseOpen.data[0]?.os || 0);
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let r = await query("SELECT sg.name group_name, ROUND(SUM(COALESCE(i.opening_value,0)),2) val FROM mst_stock_item i LEFT JOIN mst_stock_group sg ON i.parent = sg.name WHERE sg.parent IN ('Accessories','Vehicles') OR sg.name IN ('Accessories','Vehicles') OR COALESCE(i.parent,'')='' GROUP BY sg.name ORDER BY sg.name");
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.group_name || 'General']) ledgerMap[row.group_name || 'General'] = 0;
            ledgerMap[row.group_name || 'General'] += +row.val;
        }
        for (let k in ledgerMap) ledgerMap[k] = -ledgerMap[k];
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(() => ledgerMap[ledger]);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Closing Stock Month-wise API ===
app.get('/api/closing-stock-monthwise', async (req, res) => {
    try {
        let { from, to } = req.query;
        let cfgRes = await query("SELECT value FROM config WHERE name='Period From'");
        let periodFrom = cfgRes.data[0]?.value || '2025-06-01';
        let baseOpen = await query("SELECT ROUND(COALESCE(-SUM(COALESCE(opening_value,0)),0),2) os FROM mst_stock_item WHERE parent IN (SELECT name FROM mst_stock_group WHERE parent IN ('Accessories','Vehicles') OR name IN ('Accessories','Vehicles')) OR COALESCE(parent,'')=''");
        let baseOpening = +(baseOpen.data[0]?.os || 0);
        let now = new Date();
        let defTo = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(new Date(now.getFullYear(), now.getMonth()+1, 0).getDate()).padStart(2,'0');
        let f = from || periodFrom;
        let t = to || defTo;
        let qq = quote;
        let months = [], labels = [];
        let cur = new Date(f);
        let end = new Date(t);
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[+m-1] + "-" + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }
        let csStart = periodFrom;
        let r = await query("SELECT sg.name group_name, ROUND(SUM(COALESCE(i.opening_value,0)),2) val FROM mst_stock_item i LEFT JOIN mst_stock_group sg ON i.parent = sg.name WHERE sg.parent IN ('Accessories','Vehicles') OR sg.name IN ('Accessories','Vehicles') OR COALESCE(i.parent,'')='' GROUP BY sg.name ORDER BY sg.name");
        let ledgerMap = {};
        for (let row of r.data) {
            if (!ledgerMap[row.group_name || 'General']) ledgerMap[row.group_name || 'General'] = 0;
            ledgerMap[row.group_name || 'General'] += +row.val;
        }
        for (let k in ledgerMap) ledgerMap[k] = -(baseOpening + ledgerMap[k]);
        let rows = Object.keys(ledgerMap).sort().map(ledger => {
            let amounts = months.map(() => ledgerMap[ledger]);
            return { ledger, amounts };
        });
        let totals = months.map((_, i) => rows.reduce((s, row) => s + row.amounts[i], 0));
        res.json({ labels, rows, totals });
    } catch (e) { res.json({ error: e.message, labels: [], rows: [], totals: [] }); }
});

// === Stock Upload API (month-level) ===
app.post('/api/stock/upload', async (req, res) => {
    try {
        let { rows } = req.body;
        if (!rows || !rows.length) return res.status(400).json({ error: 'No data rows' });
        let p = await getPool();
        if (!p) return res.status(500).json({ error: 'No database' });
        await p.query(`CREATE TABLE IF NOT EXISTS uploaded_stock (
            id INT AUTO_INCREMENT PRIMARY KEY,
            month_date DATE NOT NULL UNIQUE,
            opening_value DECIMAL(17,2),
            closing_value DECIMAL(17,2),
            uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);
        await p.query("DELETE FROM uploaded_stock");
        for (let r of rows) {
            let md = r.month, ov = r.opening_value || 0, cv = r.closing_value || 0;
            if (md)
                await p.query("INSERT INTO uploaded_stock (month_date, opening_value, closing_value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE opening_value=VALUES(opening_value), closing_value=VALUES(closing_value)",
                    [md, ov, cv]);
        }
        res.json({ success: true, count: rows.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/stock/uploaded', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ rows: [] });
        let [r] = await p.query("SELECT month_date, opening_value, closing_value FROM uploaded_stock ORDER BY month_date");
        let totalOpen = r.reduce((s, x) => s + (+x.opening_value || 0), 0);
        let totalClose = r.reduce((s, x) => s + (+x.closing_value || 0), 0);
        res.json({ rows: r, total_opening: totalOpen, total_closing: totalClose });
    } catch (e) { res.json({ error: e.message, rows: [] }); }
});

app.delete('/api/stock/uploaded', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        await p.query("DROP TABLE IF EXISTS uploaded_stock");
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// === Booking Upload API ===
app.post('/api/bookings/upload', async (req, res) => {
    try {
        let { rows, headers, filename } = req.body;
        if (!rows || !rows.length) return res.status(400).json({ error: 'No data rows' });
        let p = await getPool();
        if (!p) return res.status(500).json({ error: 'No database' });
        await p.query(`CREATE TABLE IF NOT EXISTS uploaded_bookings (
            id INT AUTO_INCREMENT PRIMARY KEY,
            row_index INT NOT NULL,
            headers_json JSON,
            row_data JSON,
            filename VARCHAR(255),
            uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_booking_row (row_index)
        )`);
        await p.query("DELETE FROM uploaded_bookings");
        let hdrJson = JSON.stringify(headers || []);
        for (let i = 0; i < rows.length; i++) {
            await p.query(
                "INSERT INTO uploaded_bookings (row_index, headers_json, row_data, filename) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE row_data=VALUES(row_data), filename=VALUES(filename)",
                [i, hdrJson, JSON.stringify(rows[i]), filename || '']
            );
        }
        res.json({ success: true, count: rows.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/bookings/uploaded', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ rows: [], headers: [], filename: '', total: 0 });
        let tables = await p.query("SHOW TABLES LIKE 'uploaded_bookings'");
        if (!tables[0].length) return res.json({ rows: [], headers: [], filename: '', total: 0 });
        let [r] = await p.query("SELECT row_index, row_data, filename FROM uploaded_bookings ORDER BY row_index LIMIT 500");
        let [cnt] = await p.query("SELECT COUNT(*) total FROM uploaded_bookings");
        let hdrKeys = r.length > 0 ? Object.keys(typeof r[0].row_data === 'string' ? JSON.parse(r[0].row_data) : r[0].row_data) : [];
        let parsed = r.map(row => typeof row.row_data === 'string' ? JSON.parse(row.row_data) : row.row_data);
        res.json({ rows: parsed, total: cnt[0]?.total || 0, headers: hdrKeys, filename: r[0]?.filename || '' });
    } catch (e) { res.json({ error: e.message, rows: [] }); }
});

app.delete('/api/bookings/uploaded', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        await p.query("DROP TABLE IF EXISTS uploaded_bookings");
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bike Catalogue ──────────────────────────────────────────

const imagePrefixToModel = {
    'bullet_350': 'Bullet 350',
    'classic_650': 'Classic 650',
    'classic_350': 'Classic 350',
    'continental_gt_650': 'Continental GT 650',
    'goan_classic_350': 'Goan Classic 350',
    'guerrilla_450': 'Guerrilla 450',
    'himalayan_440': 'Himalayan',
    'himalayan': 'Himalayan',
    'hunter_350': 'Hunter 350',
    'interceptor_bear_650': 'Interceptor Bear 650',
    'interceptor_650': 'Interceptor 650',
    'meteor_350': 'Meteor 350',
    'scram_440': 'Scram 440',
    'royal_enfield_scram_440': 'Scram 440',
    'shotgun_650': 'Shotgun 650',
    'super_meteor_650': 'Super Meteor 650',
};

const sortedPrefixes = Object.keys(imagePrefixToModel).sort((a, b) => b.length - a.length);
const sortedDisplayNames = [...new Set(Object.values(imagePrefixToModel))].sort((a, b) => b.length - a.length);

function scanCatalogue() {
    let models = [];
    let modelIndex = {};

    if (globalThis.__TALLY_IMAGE_FILES || fs.existsSync(reImageDir)) {
        let files = globalThis.__TALLY_IMAGE_FILES
            ? globalThis.__TALLY_IMAGE_FILES.map(name => ({ name, isFile: () => true }))
            : fs.readdirSync(reImageDir, { withFileTypes: true });
        for (let f of files) {
            if (!f.isFile()) continue;
            if (!/\.(png|jpg|jpeg|webp|avif)$/i.test(f.name)) continue;

            let baseName = path.parse(f.name).name;
            let cleanName = baseName.replace(/-removebg-preview$/i, '');
            let modelName = null;
            let variantName = null;

            // Normalize: lowercase + treat underscores/spaces uniformly, so both
            // "bullet_350_x", "Bullet 350 X" and "himalayan Kaza Brown" all map.
            let norm = cleanName.toLowerCase().replace(/[_\s]+/g, '_');

            // Try underscore prefix matching (e.g. bullet_350_battalion_black)
            for (let prefix of sortedPrefixes) {
                if (norm === prefix || norm.startsWith(prefix + '_')) {
                    modelName = imagePrefixToModel[prefix];
                    let rest = norm.slice(prefix.length).replace(/^_+/, '');
                    variantName = rest.split('_').filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
                    break;
                }
            }

            // Try space-format matching (e.g. "Interceptor 650 Barcelona")
            if (!modelName) {
                let spaceName = norm.replace(/_/g, ' ');
                for (let display of sortedDisplayNames) {
                    let dn = display.toLowerCase();
                    if (spaceName === dn || spaceName.startsWith(dn + ' ')) {
                        modelName = display;
                        variantName = spaceName.slice(display.length).trim().replace(/\b\w/g, c => c.toUpperCase());
                        break;
                    }
                }
            }

            if (!modelName || !variantName) continue;

            if (!(modelName in modelIndex)) {
                modelIndex[modelName] = { name: modelName, variants: [], gallery: [] };
                models.push(modelIndex[modelName]);
            }
            let existing = modelIndex[modelName].variants.find(v => v.name === variantName);
            if (existing) {
                // Duplicate display name: keep the processed (-removebg-preview)
                // image, otherwise the first occurrence wins (deterministic order).
                let isProcessed = /-removebg-preview$/i.test(path.parse(f.name).name);
                let existingProcessed = /-removebg-preview\.[a-z0-9]+$/i.test(existing.studio);
                if (isProcessed && !existingProcessed) {
                    existing.studio = '/images/' + encodeURIComponent(f.name);
                    existing.swatch = null;
                }
                continue;
            }
            modelIndex[modelName].variants.push({
                name: variantName,
                studio: '/images/' + encodeURIComponent(f.name),
                swatch: null
            });
        }
    }

    return models;
}

app.get('/api/bike-catalogue', (req, res) => {
    try {
        let catalogue = scanCatalogue();
        res.json({ models: catalogue });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Sales Vehicles ──────────────────────────────────────────
app.get('/api/sales/vehicles', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let q = quote;
        let salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        let [rows] = await p.query(
            "SELECT i.item, s.parent AS model_group, " +
            "COALESCE(SUM(CASE WHEN v.voucher_type IN (" + salesTypes + ") THEN ABS(i.quantity) ELSE 0 END),0) AS sales_qty, " +
            "COALESCE(SUM(CASE WHEN v.voucher_type IN (" + salesTypes + ") THEN ABS(i.amount) ELSE 0 END),0) AS sales_val " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON s.name=i.item " +
            "WHERE v.date>=" + q(pf) + " AND v.date<=" + q(t) + " " +
            "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR s.parent='Vehicles') " +
            "GROUP BY i.item, s.parent HAVING sales_val > 0 ORDER BY sales_val DESC");
        let vehicles = rows.map(r => ({
            name: r.item,
            group: r.model_group || 'Unknown',
            sales_qty: Math.round((+r.sales_qty || 0) * 100) / 100,
            sales_val: Math.round((+r.sales_val || 0) * 100) / 100
        }));
        let totalQty = vehicles.reduce((s, v) => s + v.sales_qty, 0);
        let totalVal = vehicles.reduce((s, v) => s + v.sales_val, 0);
        let mostSold = vehicles.length ? vehicles.reduce((a, b) => a.sales_qty > b.sales_qty ? a : b) : null;
        res.json({
            totals: { total_qty: Math.round(totalQty * 100) / 100, total_value: Math.round(totalVal * 100) / 100, most_sold: mostSold },
            vehicles
        });
    } catch (err) { console.error('Sales vehicles error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ── Vehicle Monthly Trend ────────────────────────────────────
app.get('/api/sales/vehicle-trend', async (req, res) => {
    try {
        let { name, from, to } = req.query;
        if (!name) return res.json({ labels: [], amounts: [], qtys: [] });
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ labels: [], amounts: [], qtys: [] });
        let salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        let [rows] = await p.query(
            "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
            "COALESCE(SUM(ABS(i.quantity)),0) qty, COALESCE(SUM(ABS(i.amount)),0) amt " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "WHERE i.item=? AND v.voucher_type IN (" + salesTypes + ") " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY DATE_FORMAT(v.date, '%Y-%m') ORDER BY month", [name, pf, t]);
        let labels = rows.map(r => r.month);
        let amounts = rows.map(r => Math.round((+r.amt || 0) * 100) / 100);
        let qtys = rows.map(r => Math.round((+r.qty || 0) * 100) / 100);
        res.json({ labels, amounts, qtys });
    } catch (err) { console.error('Vehicle trend error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ── Vehicle Model Monthly Trend ──────────────────────────────
app.get('/api/sales/vehicle-model-trend', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ labels: [], months: [], series: [], total_qty: 0 });
        let salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        let returnTypes = "SELECT name FROM mst_vouchertype WHERE parent='Credit Note' OR name='Credit Note'";
        let [rows] = await p.query(
            "SELECT strftime('%Y-%m', v.date) month, s.parent model, " +
            "ROUND(SUM(CASE WHEN v.voucher_type IN (" + salesTypes + ") THEN ABS(i.quantity) " +
            "WHEN v.voucher_type IN (" + returnTypes + ") THEN -ABS(i.quantity) ELSE 0 END),2) qty " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON s.name=i.item " +
            "WHERE v.date>=? AND v.date<=? AND v.voucher_type IN (" + salesTypes + "," + returnTypes + ") " +
            "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR s.parent='Vehicles') " +
            "GROUP BY strftime('%Y-%m', v.date), s.parent ORDER BY month, model", [pf, t]);

        let months = [];
        let cursor = new Date(pf + 'T00:00:00');
        let end = new Date(t + 'T00:00:00');
        cursor.setDate(1);
        while (cursor <= end) {
            months.push(cursor.getFullYear() + '-' + String(cursor.getMonth() + 1).padStart(2, '0'));
            cursor.setMonth(cursor.getMonth() + 1);
        }
        let byModel = new Map();
        for (let row of rows) {
            let name = row.model || 'Other vehicles';
            if (!byModel.has(name)) byModel.set(name, new Map());
            byModel.get(name).set(row.month, +row.qty || 0);
        }
        let leaders = [...byModel.entries()].map(([name, values]) => ({
            name,
            values,
            total: [...values.values()].reduce((sum, value) => sum + value, 0)
        })).filter(model => model.total > 0).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, 3);
        let labels = months.map(month => {
            let [year, mon] = month.split('-');
            return new Date(+year, +mon - 1, 1).toLocaleString('en-IN', { month: 'short', year: '2-digit' });
        });
        let totalQty = leaders.reduce((sum, model) => sum + model.total, 0);
        res.json({
            labels,
            months,
            total_qty: Math.round(totalQty * 100) / 100,
            series: leaders.map(model => ({
                name: model.name,
                total_qty: Math.round(model.total * 100) / 100,
                values: months.map(month => Math.round((model.values.get(month) || 0) * 100) / 100)
            }))
        });
    } catch (err) { console.error('Vehicle model trend error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get('/api/sales/vehicle-transactions', async (req, res) => {
    try {
        let { name, from, to } = req.query;
        if (!name || String(name).length > 200) return res.status(400).json({ error: 'Valid vehicle name required' });
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ transactions: [] });
        let salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
        let [rows] = await p.query(
            "SELECT v.date, v.voucher_type, v.voucher_number, v.party_name, i.quantity, i.amount " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "WHERE i.item=? AND v.voucher_type IN (" + salesTypes + ") AND v.date>=? AND v.date<=? " +
            "ORDER BY v.date DESC, v.guid DESC LIMIT 100", [name, pf, t]);
        res.json({ transactions: rows, limit: 100 });
    } catch (err) { console.error('Vehicle transactions error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.get(['/api/reporting-periods', '/api/sales/periods'], async (req, res) => {
    try {
        const pool = await getPool();
        if (!pool) return res.status(503).json({error:'The reporting database is unavailable.'});
        const [rows] = await pool.query("SELECT name, value FROM config WHERE name IN ('Period From', 'Period To')");
        const settings = Object.fromEntries(rows.map(row => [row.name, row.value]));
        const asDate = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10);
        let from = asDate(settings['Period From']);
        let to = asDate(settings['Period To']);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
            const [[range]] = await pool.query('SELECT MIN(date) AS first_date, MAX(date) AS last_date FROM trn_voucher');
            from = asDate(range?.first_date);
            to = asDate(range?.last_date);
        }
        if (!from || !to) return res.json({from:null,to:null,latestSalesMonth:null,latestVoucherMonth:null});
        const end = exclusiveEndDate(to);
        const [[voucher]] = await pool.query('SELECT MAX(date) AS latest_date FROM trn_voucher WHERE date >= ? AND date < ?', [from, end]);
        const [[latest]] = await pool.query(`SELECT v.date FROM trn_voucher v
            WHERE v.date >= ? AND v.date < ? AND (
                v.voucher_type IN ('Sales', 'Credit Note') OR v.voucher_type IN (
                    SELECT name FROM mst_vouchertype WHERE parent IN ('Sales', 'Credit Note')
                )
            ) ORDER BY v.date DESC LIMIT 1`, [from, end]);
        res.json({from,to,latestSalesMonth:asDate(latest?.date).slice(0, 7) || null,
            latestVoucherMonth:asDate(voucher?.latest_date).slice(0, 7) || null});
    } catch (error) { res.status(500).json({error:error.message}); }
});

// ── Overall Sales Totals ────────────────────────────────────
app.get('/api/sales/overall', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        let [vrows] = await p.query(
            "SELECT COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') THEN ABS(i.amount) WHEN v.voucher_type='Credit Note' THEN -ABS(i.amount) ELSE 0 END),0) val " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON s.name=i.item " +
            "WHERE v.date>=? AND v.date<=? " +
            "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR s.parent='Vehicles')", [pf, t]);
        let vehiclesTotal = Math.round((+vrows[0]?.val || 0) * 100) / 100;

        let [arows] = await p.query(
            "SELECT COALESCE(SUM(CASE WHEN v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') THEN ABS(i.amount) WHEN v.voucher_type='Credit Note' THEN -ABS(i.amount) ELSE 0 END),0) val " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON s.name=i.item " +
            "WHERE v.date>=? AND v.date<=? " +
            "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Accessories') OR s.parent='Accessories')", [pf, t]);
        let accessoriesTotal = Math.round((+arows[0]?.val || 0) * 100) / 100;

        let [srows] = await p.query(
            "SELECT COALESCE(SUM(ABS(a.amount)),0) val " +
            "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid " +
            "LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE v.date>=? AND v.date<=? " +
            "AND l.parent='Spares Sales' AND a.amount>0 " +
            "AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales')", [pf, t]);
        let sparesTotal = Math.round((+srows[0]?.val || 0) * 100) / 100;

        let [wrows] = await p.query(
            "SELECT COALESCE(SUM(ABS(i.amount)),0) val " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "WHERE v.date>=? AND v.date<=? " +
            "AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') " +
            "AND EXISTS (SELECT 1 FROM trn_accounting a WHERE a.guid=v.guid AND a.ledger='Welcome Kit Sales')", [pf, t]);
        let welcomeKitTotal = Math.round((+wrows[0]?.val || 0) * 100) / 100;

        res.json({ vehicles_total: vehiclesTotal, accessories_total: accessoriesTotal, spares_total: sparesTotal, welcome_kit_total: welcomeKitTotal });
    } catch (err) { console.error('Overall sales error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ── Sales Analytics (top customer, executive, branch, state) ──
app.get('/api/sales/analytics', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ customer: null, executive: null, branch: null, state: null });
        let salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";

        // Top Customer
        let [custRows] = await p.query(
            "SELECT v.party_name, ROUND(SUM(ABS(a.amount)),2) total " +
            "FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid " +
            "WHERE v.voucher_type IN (" + salesTypes + ") AND a.amount>0 AND v.party_name IS NOT NULL AND v.party_name!='' " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY v.party_name ORDER BY total DESC LIMIT 1", [pf, t]);

        // Top Executive (via cost centre allocations on sales vouchers)
        let [execRows] = await p.query(
            "SELECT tc.costcentre, ROUND(SUM(ABS(tc.amount)),2) total " +
            "FROM trn_cost_centre tc JOIN trn_voucher v ON v.guid=tc.guid " +
            "WHERE v.voucher_type IN (" + salesTypes + ") AND tc.amount>0 " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY tc.costcentre ORDER BY total DESC LIMIT 1", [pf, t]);

        // Top Branch (via godown)
        let [branchRows] = await p.query(
            "SELECT i.godown, ROUND(SUM(ABS(i.amount)),2) total " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "WHERE v.voucher_type IN (" + salesTypes + ") AND i.godown IS NOT NULL AND i.godown!='' " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY i.godown ORDER BY total DESC LIMIT 1", [pf, t]);

        // Top State (via place_of_supply)
        let [stateRows] = await p.query(
            "SELECT v.place_of_supply, ROUND(SUM(ABS(a.amount)),2) total " +
            "FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid " +
            "WHERE v.voucher_type IN (" + salesTypes + ") AND a.amount>0 AND v.place_of_supply IS NOT NULL AND v.place_of_supply!='' " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY v.place_of_supply ORDER BY total DESC LIMIT 1", [pf, t]);

        let total = 0;
        let [totalRows] = await p.query(
            "SELECT ROUND(SUM(ABS(a.amount)),2) total " +
            "FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid " +
            "WHERE v.voucher_type IN (" + salesTypes + ") AND a.amount>0 " +
            "AND v.date>=? AND v.date<=?", [pf, t]);
        if (totalRows.length) total = +totalRows[0].total || 0;

        let customer = custRows.length ? { name: custRows[0].party_name, value: +custRows[0].total, pct: total > 0 ? Math.round((+custRows[0].total / total) * 100) : 0 } : null;
        let executive = execRows.length ? { name: execRows[0].costcentre, value: +execRows[0].total, pct: total > 0 ? Math.round((+execRows[0].total / total) * 100) : 0 } : null;
        let branch = branchRows.length ? { name: branchRows[0].godown, value: +branchRows[0].total, pct: total > 0 ? Math.round((+branchRows[0].total / total) * 100) : 0 } : null;
        let state = stateRows.length ? { name: stateRows[0].place_of_supply, value: +stateRows[0].total, pct: total > 0 ? Math.round((+stateRows[0].total / total) * 100) : 0 } : null;

        res.json({ customer, executive, branch, state });
    } catch (err) { console.error('Sales analytics error:', err.stack); res.status(500).json({ customer: null, executive: null, branch: null, state: null }); }
});

// ── Overall Sales Trends (monthly) ──────────────────────────
app.get('/api/sales/overall-trend', async (req, res) => {
    try {
        let { from, to } = req.query;
        let pf = from || '2025-07-01';
        let t = to || new Date().toISOString().slice(0, 10);
        let p = await getPool(); if (!p) return res.json({ labels: [], vehicles: [], accessories: [], spares: [], profit: [] });

        // Generate month labels
        let months = [], labels = [];
        let cur = new Date(pf.slice(0, 7) + '-01T00:00:00');
        let end = new Date(t + 'T00:00:00');
        let mons = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        while (cur <= end) {
            let y = cur.getFullYear();
            let m = cur.getMonth() + 1;
            months.push(y + '-' + String(m).padStart(2,'0'));
            labels.push(mons[m-1] + '-' + String(y).slice(2));
            cur.setMonth(cur.getMonth() + 1);
        }

        // Vehicle monthly
        let [vrows] = await p.query(
            "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
            "COALESCE(SUM(ABS(i.amount)),0) amt " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON s.name=i.item " +
            "WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') " +
            "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR s.parent='Vehicles') " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY DATE_FORMAT(v.date, '%Y-%m') ORDER BY month", [pf, t]);

        // Accessory monthly
        let [arows] = await p.query(
            "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
            "COALESCE(SUM(ABS(i.amount)),0) amt " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "JOIN mst_stock_item s ON s.name=i.item " +
            "WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') " +
            "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Accessories') OR s.parent='Accessories') " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY DATE_FORMAT(v.date, '%Y-%m') ORDER BY month", [pf, t]);

        // Spares monthly
        let [srows] = await p.query(
            "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
            "COALESCE(SUM(ABS(a.amount)),0) amt " +
            "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid " +
            "LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE l.parent='Spares Sales' AND a.amount>0 " +
            "AND v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY DATE_FORMAT(v.date, '%Y-%m') ORDER BY month", [pf, t]);

        // Welcome Kit monthly across all Sales voucher types.
        let [wrows] = await p.query(
            "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
            "COALESCE(SUM(ABS(i.amount)),0) amt " +
            "FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
            "WHERE v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') " +
            "AND EXISTS (SELECT 1 FROM trn_accounting a WHERE a.guid=v.guid AND a.ledger='Welcome Kit Sales') " +
            "AND v.date>=? AND v.date<=? " +
            "GROUP BY DATE_FORMAT(v.date, '%Y-%m') ORDER BY month", [pf, t]);

        // Purchases + Sales monthly for profit ratio
        let [prrows] = await p.query(
            "SELECT DATE_FORMAT(v.date, '%Y-%m') month, " +
            "ROUND(COALESCE(SUM(CASE WHEN (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' THEN a.amount ELSE 0 END),0),2) sales, " +
            "ROUND(COALESCE(SUM(CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') AND a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' THEN -a.amount ELSE 0 END),0),2) purchases " +
            "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid " +
            "LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE v.date>=? AND v.date<=? " +
            "GROUP BY DATE_FORMAT(v.date, '%Y-%m') ORDER BY month", [pf, t]);

        let vMap = {}; vrows.forEach(r => { vMap[r.month] = +r.amt; });
        let aMap = {}; arows.forEach(r => { aMap[r.month] = +r.amt; });
        let sMap = {}; srows.forEach(r => { sMap[r.month] = +r.amt; });
        let wMap = {}; wrows.forEach(r => { wMap[r.month] = +r.amt; });
        let prMap = {}; prrows.forEach(r => { prMap[r.month] = { s: +r.sales, p: +r.purchases }; });

        let vehicles = [], accessories = [], spares = [], welcome_kit = [], profit = [], profit_available = [];
        for (let m of months) {
            vehicles.push(Math.round((vMap[m] || 0) * 100) / 100);
            accessories.push(Math.round((aMap[m] || 0) * 100) / 100);
            spares.push(Math.round((sMap[m] || 0) * 100) / 100);
            welcome_kit.push(Math.round((wMap[m] || 0) * 100) / 100);
            let sd = prMap[m] || { s: 0, p: 0 };
            let gp = sd.s - sd.p;
            profit_available.push(sd.s > 0);
            profit.push(sd.s > 0 ? Math.round((gp / sd.s) * 10000) / 100 : 0);
        }

        res.json({ labels, vehicles, accessories, spares, welcome_kit, profit, profit_available });
    } catch (err) { console.error('Overall trend error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ── Sales YOY + MOM Trend ────────────────────────────────
app.get('/api/sales/yoy-mom', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ months: [], years: {}, mom: {} });
        let { from, to } = req.query;
        let dateClause = '';
        if (from && to) dateClause = " AND v.date >= " + quote(from) + " AND v.date <= " + quote(to);

        let [rows] = await p.query(`
            SELECT CAST(strftime('%Y', v.date) AS INTEGER) yr, CAST(strftime('%m', v.date) AS INTEGER) mo,
                   ROUND(SUM(CASE WHEN a.ledger = 'Motorcycle Sales' THEN a.amount ELSE 0 END),2) vehicles
            FROM trn_voucher v
            JOIN trn_accounting a ON a.guid=v.guid
            WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') OR v.voucher_type='Credit Note') ${dateClause}
            GROUP BY yr, mo ORDER BY yr, mo
        `);

        let monNames = ['Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec','Jan','Feb','Mar'];
        let years = {};
        let allMonths = [];
        for (let r of rows) {
            let y = r.yr, m = r.mo;
            let total = +r.vehicles || 0;
            if (!years[y]) years[y] = {};
            years[y][m] = total;
            let label = monNames[m-1];
            if (!allMonths.includes(label)) allMonths.push(label);
        }

        let sortedYears = Object.keys(years).sort();

        let series = [];
        for (let r of rows) {
            series.push({ yr: r.yr, mo: r.mo, total: +r.vehicles || 0 });
        }
        series.sort((a, b) => a.yr === b.yr ? a.mo - b.mo : a.yr - b.yr);

        let mom = {};
        let latestYear = sortedYears.length ? +sortedYears[sortedYears.length - 1] : null;
        let prev = null;
        for (let s of series) {
            if (s.yr === latestYear) {
                mom[s.mo] = (s.total > 0 && prev !== null && prev > 0) ? Math.round(((s.total - prev) / prev) * 10000) / 100 : null;
            }
            if (s.total > 0) prev = s.total;
        }

        res.json({ months: allMonths, years, mom, sortedYears });
    } catch (err) { console.error('YOY MOM error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ── Bike Name Mapping ───────────────────────────────────────
const mappingFile = path.join(__dirname, 'bike-name-mapping.json');

function normalizeName(n) {
    return n.toLowerCase().replace(/[-\s]+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();
}

// Map DB model name fragments to catalogue model names
const modelAliases = {
    'super meteor': 'Super Meteor 650',
    'interceptor bear': 'Interceptor Bear 650',
    'interceptor': 'Interceptor 650',
    'intercept': 'Interceptor 650',
    'himalayan': 'Himalayan',
    'himmalayan': 'Himalayan',
    'inteceptor': 'Interceptor 650',
    'continental gt': 'Continental GT 650',
    'continental': 'Continental GT 650',
    'goan classic': 'Goan Classic 350',
    'goanc classic': 'Goan Classic 350',
    'goan': 'Goan Classic 350',
    'goanc': 'Goan Classic 350',
    'bear': 'Interceptor Bear 650',
    'meteor': 'Meteor 350',
    'hunter': 'Hunter 350',
    'bullet': 'Bullet 350',
    'classic': null,
    'gt': null,
    'scram': 'Scram 440',
    'guerrilla': 'Guerrilla 450',
    'shotgun': null,
};

function expandAbbr(s) {
    const m = { 'gldn': 'golden', 'shdw': 'shadow' };
    return s.split(/\s+/).map(w => m[w] || w).join(' ');
}

function editDist(a, b) {
    let m = a.length, n = b.length;
    let d = Array.from({ length: m + 1 }, (_, i) => [i]);
    for (let j = 1; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            d[i][j] = a[i - 1] === b[j - 1] ? d[i - 1][j - 1] : Math.min(d[i - 1][j], d[i][j - 1], d[i - 1][j - 1]) + 1;
        }
    }
    return d[m][n];
}

function autoMatchVehicles(vehicleNames, catalogue) {
    let mappings = {};
    let unmatched = [];

    for (let name of vehicleNames) {
        let norm = normalizeName(name);
        let matched = false;

        let aliasModel = null;
        for (let [alias, modelName] of Object.entries(modelAliases)) {
            if (modelName && norm.includes(alias)) {
                aliasModel = modelName;
                break;
            }
        }

        let sortedModels = [...catalogue].sort((a, b) => b.name.length - a.name.length);
        for (let model of sortedModels) {
            let normModel = normalizeName(model.name);
            if (!norm.includes(normModel) && model.name !== aliasModel) continue;

            if (model.variants.length === 0) {
                mappings[name] = { model: model.name, variant: null, images: model.gallery, match_type: 'auto' };
                matched = true;
                break;
            }

            let colorPart = norm.replace(normModel, '').trim();
            if (!colorPart) { matched = true; break; }

            // Generate colorPart alternatives: spelling fixes + abbreviation expansion
            let cps = [colorPart];
            cps.push(colorPart.replace(/\bgr\b/, 'grey').replace(/\bgr$/, 'grey'));
            cps.push(colorPart.replace(/\bgray\b/, 'grey').replace(/\bgray$/, 'grey'));
            let exp = expandAbbr(colorPart);
            if (exp !== colorPart) cps.push(exp);

            let matchFound = false;
            for (let cp of [...new Set(cps)]) {
                let nv; // variant normalized name
                // 1) Exact
                let exact = model.variants.find(v => normalizeName(v.name) === cp);
                if (exact) { mappings[name] = { model: model.name, variant: exact.name, images: exact, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 2) Contains (one inside the other)
                let contains = model.variants.find(v => { nv = normalizeName(v.name); return nv.includes(cp) || cp.includes(nv); });
                if (contains) { mappings[name] = { model: model.name, variant: contains.name, images: contains, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 3) Variant name as substring of full norm (bypasses leftover prefix words)
                let normSub = model.variants.find(v => { nv = normalizeName(v.name); return norm.includes(nv); });
                if (normSub) { mappings[name] = { model: model.name, variant: normSub.name, images: normSub, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 4) Space-removed (handles "sunsetstrip" vs "sunset strip")
                let spaceNorm = norm.replace(/\s+/g, '');
                let spaceMatch = model.variants.find(v => { nv = normalizeName(v.name); return spaceNorm.includes(nv.replace(/\s+/g, '')); });
                if (spaceMatch) { mappings[name] = { model: model.name, variant: spaceMatch.name, images: spaceMatch, match_type: 'auto' }; matched = true; matchFound = true; break; }

                // 5) Char-length-weighted word overlap > 45%
                let cWords = cp.split(/\s+/).filter(Boolean);
                if (cWords.length >= 2) {
                    let best = null, bestScore = 0;
                    for (let v of model.variants) {
                        let vWords = normalizeName(v.name).split(/\s+/).filter(Boolean);
                        let common = cWords.filter(w => vWords.includes(w));
                        if (common.length === 0) continue;
                        let allWords = [...new Set([...cWords, ...vWords])];
                        let commonLen = common.reduce((s, w) => s + w.length, 0);
                        let unionLen = allWords.reduce((s, w) => s + w.length, 0);
                        let score = commonLen / unionLen;
                        if (score > bestScore && score > 0.45) { bestScore = score; best = v; }
                    }
                    if (best) { mappings[name] = { model: model.name, variant: best.name, images: best, match_type: 'auto' }; matched = true; matchFound = true; break; }
                }

                // 6) Levenshtein edit-distance for misspelled single words (e.g. "sliptream"→"slipstream", "barcelo"→"barcelona")
                let bestChar = null, bestCharScore = 0;
                for (let v of model.variants) {
                    let vWords = normalizeName(v.name).split(/\s+/).filter(Boolean);
                    for (let cw of cWords) {
                        if (cw.length < 5) continue;
                        for (let vw of vWords) {
                            if (vw.length < 5 || cw === vw) continue;
                            let score = 1 - editDist(cw, vw) / Math.max(cw.length, vw.length);
                            if (score > bestCharScore && score >= 0.7) { bestCharScore = score; bestChar = v; }
                        }
                    }
                }
                if (bestChar) { mappings[name] = { model: model.name, variant: bestChar.name, images: bestChar, match_type: 'auto' }; matched = true; matchFound = true; break; }
            }
            if (matchFound) break;

            unmatched.push({ name, hint_model: model.name });
            matched = true;
            break;
        }

        if (!matched) {
            unmatched.push({ name, hint_model: null });
        }
    }

    return { mappings, unmatched };
}

async function loadMappings() {
    if (globalThis.__TALLY_WORKER_ENV) {
        const db = globalThis.__TALLY_WORKER_ENV.TALLY_DB;
        await db.prepare('CREATE TABLE IF NOT EXISTS "legacy_automotive__app_settings" (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
        const row = await db.prepare('SELECT value FROM "legacy_automotive__app_settings" WHERE key = ?').bind('vehicle_mappings').first();
        return row ? JSON.parse(row.value) : structuredClone(globalThis.__TALLY_DEFAULT_MAPPINGS || { mappings: {}, unmatched: [] });
    }
    if (fs.existsSync(mappingFile)) {
        return JSON.parse(fs.readFileSync(mappingFile, 'utf8'));
    }
    return { mappings: {}, unmatched: [] };
}

async function saveMappings(data) {
    if (globalThis.__TALLY_WORKER_ENV) {
        await globalThis.__TALLY_WORKER_ENV.TALLY_DB.prepare('INSERT INTO "legacy_automotive__app_settings" (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .bind('vehicle_mappings', JSON.stringify(data)).run();
        return;
    }
    fs.writeFileSync(mappingFile, JSON.stringify(data, null, 2), 'utf8');
}

app.get('/api/sales/vehicle-mappings', async (req, res) => {
    try {
        let data = await loadMappings();

        // If first run or force, auto-match
        if (!data._auto_matched) {
            let catalogue = scanCatalogue();
            let p = await getPool(); if (!p) return res.json({ mappings: {}, unmatched: [] });
            let q = quote;
            let salesTypes = "SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales'";
            let [rows] = await p.query(
                "SELECT DISTINCT i.item FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid " +
                "JOIN mst_stock_item s ON s.name=i.item " +
                "WHERE v.voucher_type IN (" + salesTypes + ") " +
                "AND (s.parent IN (SELECT name FROM mst_stock_group WHERE parent='Vehicles') OR s.parent='Vehicles') " +
                "AND i.item IS NOT NULL AND i.item != ''");
            let names = rows.map(r => r.item);
            let result = autoMatchVehicles(names, catalogue);

            // Merge auto matches with any existing manual matches
            data = { mappings: result.mappings, unmatched: result.unmatched, _auto_matched: true };
            await saveMappings(data);
        }

        res.json({ mappings: data.mappings, unmatched: data.unmatched });
    } catch (err) { console.error('Vehicle mappings error:', err.stack); res.status(500).json({ error: err.message }); }
});

app.post('/api/sales/update-mapping', async (req, res) => {
    try {
        let { name, model, variant } = req.body;
        if (!name) return res.status(400).json({ error: 'Vehicle name required' });

        let data = await loadMappings();

        // Find the image info from catalogue
        let catalogue = scanCatalogue();
        let modelObj = catalogue.find(m => m.name === model);
        let images = null;
        if (modelObj) {
            if (variant) {
                let v = modelObj.variants.find(v => v.name === variant);
                if (v) images = v;
            }
            if (!images) images = { gallery: modelObj.gallery };
        }

        data.mappings[name] = { model, variant, images, match_type: 'manual' };
        data.unmatched = data.unmatched.filter(u => u.name !== name);
        await saveMappings(data);

        res.json({ success: true, mappings: data.mappings, unmatched: data.unmatched });
    } catch (err) { console.error('Update mapping error:', err.stack); res.status(500).json({ error: err.message }); }
});

// ═══ BUDGET API ═══════════════════════════════════════════════

const BUDGET_GROUPS = {
    'Sales Accounts': 10,
    'Direct Incomes': 10,
    'Purchase Accounts': 8,
    'Direct Expenses': 8,
    'Indirect Expenses': 8,
    'Indirect Incomes': 8
};

function getFinancialYear(dateStr) {
    if (!dateStr) return '2025-2026';
    let s = String(dateStr).trim();
    let m = s.match(/^(\d{4})-(\d{2})-/);
    if (!m) return '2025-2026';
    let y = +m[1], mo = +m[2];
    if (mo >= 4) return y + '-' + (y + 1);
    return (y - 1) + '-' + y;
}

function getFYStartEnd(fy) {
    let parts = fy.split('-');
    let sy = +parts[0], ey = +parts[1];
    return { start: sy + '-04-01', end: ey + '-03-31' };
}

function getPrevFY(fy) {
    let parts = fy.split('-');
    return (parts[0] - 1) + '-' + (parts[1] - 1);
}

app.get('/api/budget/financial-years', async (req, res) => {
    try {
        let cfg = await query("SELECT value FROM config WHERE name = 'Period From'");
        let start = cfg.data[0]?.value || '2025-04-01';
        let fy = getFinancialYear(start);
        let years = [fy];
        let prev = getPrevFY(fy);
        years.unshift(prev);
        res.json({ years, current: fy });
    } catch (e) { res.json({ years: ['2025-2026'], current: '2025-2026' }); }
});

app.get('/api/budget/groups', async (req, res) => {
    try {
        let fy = req.query.financial_year || '2025-2026';
        let prevFY = getPrevFY(fy);
        let { start: prevStart, end: prevEnd } = getFYStartEnd(prevFY);
        let p = await getPool(); if (!p) return res.json({ groups: [] });
        let q = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";
        let groups = [];
        for (let [groupName, growth] of Object.entries(BUDGET_GROUPS)) {
            let grpWhere = "l.parent = " + q(groupName);
            let isExpense = groupName === 'Direct Expenses' || groupName === 'Indirect Expenses';
            let amtField = isExpense ? 'ROUND(-SUM(a.amount), 2)' : 'ROUND(SUM(CASE WHEN a.amount > 0 THEN a.amount ELSE 0 END), 2)';
            let sql = "SELECT a.ledger as ledger_name, " + amtField + " as prev_actual FROM trn_accounting a " +
                "JOIN trn_voucher v ON v.guid = a.guid " +
                "LEFT JOIN mst_ledger l ON a.ledger = l.name " +
                "WHERE " + grpWhere + " AND " + exclude + " AND v.date >= " + q(prevStart) + " AND v.date <= " + q(prevEnd) + " " +
                "GROUP BY a.ledger ORDER BY prev_actual DESC";
            try {
                let r = await query(sql);
                let ledgers = r.data.map(row => ({
                    ledger_name: row.ledger_name,
                    prev_actual: +row.prev_actual || 0,
                    growth_pct: growth,
                    suggested_budget: Math.round((+row.prev_actual || 0) * (1 + growth / 100) * 100) / 100
                }));
                groups.push({ group_name: groupName, growth_pct: growth, ledgers, total_prev_actual: ledgers.reduce((s, l) => s + l.prev_actual, 0) });
            } catch (e) { groups.push({ group_name: groupName, growth_pct: growth, ledgers: [], total_prev_actual: 0 }); }
        }
        res.json({ groups, financial_year: fy, prev_financial_year: prevFY });
    } catch (e) { res.json({ error: e.message, groups: [] }); }
});

app.post('/api/budget/generate', async (req, res) => {
    try {
        let fy = req.body.financial_year || '2025-2026';
        let distribution = req.body.distribution_mode || 'equal';
        let prevFY = getPrevFY(fy);
        let { start: prevStart, end: prevEnd } = getFYStartEnd(prevFY);
        let p = await getPool(); if (!p) return res.status(500).json({ error: 'No database' });
        let q = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";

        // Delete existing budget for this financial year
        await p.query("DELETE bm FROM budget_monthly bm JOIN budget_master b ON b.id = bm.budget_id WHERE b.financial_year = ?", [fy]);
        await p.query("DELETE FROM budget_master WHERE financial_year = ?", [fy]);

        let inserted = 0;
        for (let [groupName, growth] of Object.entries(BUDGET_GROUPS)) {
            let isExpense = groupName === 'Direct Expenses' || groupName === 'Indirect Expenses';
            let amtField = isExpense ? 'ROUND(-SUM(a.amount), 2)' : 'ROUND(SUM(CASE WHEN a.amount > 0 THEN a.amount ELSE 0 END), 2)';
            let grpWhere = "l.parent = " + q(groupName);
            let sql = "SELECT a.ledger as ledger_name, " + amtField + " as prev_actual FROM trn_accounting a " +
                "JOIN trn_voucher v ON v.guid = a.guid " +
                "LEFT JOIN mst_ledger l ON a.ledger = l.name " +
                "WHERE " + grpWhere + " AND " + exclude + " AND v.date >= " + q(prevStart) + " AND v.date <= " + q(prevEnd) + " " +
                "GROUP BY a.ledger HAVING prev_actual > 1 ORDER BY prev_actual DESC";
            let r = await query(sql);
            for (let row of r.data) {
                let prevActual = +row.prev_actual || 0;
                let annualBudget = Math.round(prevActual * (1 + growth / 100) * 100) / 100;
                if (annualBudget <= 0) continue;
                // If no prev actual, use monthly average * 12 then apply growth
                if (prevActual === 0) {
                    let avgSql = "SELECT " + amtField + " as monthly_avg, COUNT(DISTINCT DATE_FORMAT(v.date, '%Y-%m')) as month_count " +
                        "FROM trn_accounting a JOIN trn_voucher v ON v.guid = a.guid LEFT JOIN mst_ledger l ON a.ledger = l.name " +
                        "WHERE " + grpWhere + " AND " + exclude + " AND v.date >= " + q(prevStart) + " AND v.date <= " + q(prevEnd) + " " +
                        "GROUP BY a.ledger";
                    let avgR = await query(avgSql);
                    let avgVal = avgR.data[0]?.monthly_avg ? Math.abs(+avgR.data[0]?.monthly_avg || 0) : 0;
                    let months = avgR.data[0]?.month_count || 12;
                    annualBudget = Math.round((avgVal / Math.max(months, 1)) * 12 * (1 + growth / 100) * 100) / 100;
                }
                if (annualBudget <= 0) continue;
                let [ins] = await p.query(
                    "INSERT INTO budget_master (financial_year, group_name, ledger_name, annual_budget, growth_percentage, distribution_mode) VALUES (?,?,?,?,?,?)",
                    [fy, groupName, row.ledger_name, annualBudget, growth, distribution]);
                let budgetId = ins.insertId;
                // Distribute monthly
                let monthlyAmt = Math.round((annualBudget / 12) * 100) / 100;
                for (let m = 1; m <= 12; m++) {
                    let amt = m === 12 ? annualBudget - monthlyAmt * 11 : monthlyAmt;
                    await p.query("INSERT INTO budget_monthly (budget_id, month, budget_amount) VALUES (?,?,?)", [budgetId, m, Math.round(amt * 100) / 100]);
                }
                inserted++;
            }
        }
        res.json({ success: true, count: inserted, financial_year: fy });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/insights/:page', async (req, res) => {
    try {
        let { page } = req.params;
        let from = req.query.from || '2025-04-01';
        let to = req.query.to || new Date().toISOString().slice(0, 10);
        let result = await insights.getInsights(page, from, to);
        res.json({ insights: result });
    } catch (e) { res.json({ insights: [], error: e.message }); }
});

const budgetMonthLabels = ['Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec','Jan','Feb','Mar'];
function budgetDateScope(params) {
    const fy = params.financial_year || '2025-2026';
    const {start,end} = getFYStartEnd(fy);
    const date = /^\d{4}-\d{2}-\d{2}$/;
    const from = date.test(params.from || '') && params.from >= start && params.from <= end ? params.from : start;
    const to = date.test(params.to || '') && params.to >= from && params.to <= end ? params.to : end;
    const index = value => (Number(value.slice(5,7)) + 8) % 12;
    return {fy,from,to,first:index(from),last:index(to),filtered:from !== start || to !== end};
}

async function getBudgetReport(params) {
        const {fy,from:fyStart,to:fyEnd,first,last,filtered} = budgetDateScope(params);
        const endExclusive = exclusiveEndDate(fyEnd);
        let p = await getPool(); if (!p) return { groups: [], kpis: {} };
        let q = quote;
        let exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' ";

        let [masters] = await p.query("SELECT b.*, COALESCE((SELECT SUM(bm.budget_amount) FROM budget_monthly bm WHERE bm.budget_id = b.id AND bm.month BETWEEN ? AND ?), 0) as monthly_total FROM budget_master b WHERE b.financial_year = ? ORDER BY b.group_name, b.ledger_name", [first + 1,last + 1,fy]);

        // Get actuals for current FY
        let actualsMap = {};
        for (let [groupName] of Object.entries(BUDGET_GROUPS)) {
            let isExpense = groupName === 'Direct Expenses' || groupName === 'Indirect Expenses';
            let amtField = isExpense ? 'ROUND(-SUM(a.amount), 2)' : 'ROUND(SUM(CASE WHEN a.amount > 0 THEN a.amount ELSE 0 END), 2)';
            let sql = "SELECT a.ledger as ledger_name, " + amtField + " as actual FROM trn_accounting a " +
                "JOIN trn_voucher v ON v.guid = a.guid " +
                "LEFT JOIN mst_ledger l ON a.ledger = l.name " +
                "WHERE l.parent = " + q(groupName) + " AND " + exclude + " AND v.date >= " + q(fyStart) + " AND v.date < " + q(endExclusive) + " " +
                "GROUP BY a.ledger";
            try {
                let r = await query(sql);
                for (let row of r.data) {
                    actualsMap[row.ledger_name] = +row.actual || 0;
                }
            } catch (e) {}
        }

        let groups = {};
        let grandTotalBudget = 0, grandTotalActual = 0;
        for (let m of masters) {
            if (!groups[m.group_name]) groups[m.group_name] = { group_name: m.group_name, ledgers: [], total_budget: 0, total_actual: 0 };
            let actual = actualsMap[m.ledger_name] || 0;
            let budget = +m.annual_budget || 0;
            let monthlyTotal = +m.monthly_total || 0;
            let effectiveBudget = filtered ? monthlyTotal : Math.max(budget, monthlyTotal);
            let variance = effectiveBudget - actual;
            let variancePct = effectiveBudget > 0 ? Math.round((variance / effectiveBudget) * 10000) / 100 : 0;
            let utilization = effectiveBudget > 0 ? Math.round((actual / effectiveBudget) * 10000) / 100 : 0;
            groups[m.group_name].ledgers.push({
                id: m.id,
                ledger_name: m.ledger_name,
                budget: effectiveBudget,
                annual_budget: budget,
                actual: Math.round(actual * 100) / 100,
                variance: Math.round(variance * 100) / 100,
                variance_pct: variancePct,
                utilization: utilization,
                remaining: Math.round((effectiveBudget - actual) * 100) / 100,
                growth_pct: +m.growth_percentage || 0,
                distribution_mode: m.distribution_mode || 'equal'
            });
            groups[m.group_name].total_budget += effectiveBudget;
            groups[m.group_name].total_actual += actual;
            grandTotalBudget += effectiveBudget;
            grandTotalActual += actual;
        }

        // Get monthly budget vs actual for chart
        let monthlyBudget = new Array(12).fill(0);
        let monthlyActual = new Array(12).fill(0);
        let [allMonthly] = await p.query(
            "SELECT bm.month, SUM(bm.budget_amount) as total FROM budget_monthly bm JOIN budget_master b ON b.id = bm.budget_id WHERE b.financial_year = ? GROUP BY bm.month ORDER BY bm.month", [fy]);
        for (let row of allMonthly) {
            monthlyBudget[+row.month - 1] = +row.total || 0;
        }
        // Compute monthly actuals (single grouped query instead of 72 individual queries)
        let groupList = Object.keys(BUDGET_GROUPS).map(g => q(g)).join(',');
        try {
            let monthlySql = "SELECT " +
                "MONTH(v.date) as m, " +
                "SUM(CASE WHEN l.parent IN ('Direct Expenses','Indirect Expenses') THEN -a.amount WHEN a.amount > 0 THEN a.amount ELSE 0 END) as val " +
                "FROM trn_accounting a JOIN trn_voucher v ON v.guid = a.guid LEFT JOIN mst_ledger l ON a.ledger = l.name " +
                "WHERE l.parent IN (" + groupList + ") AND " + exclude + " AND v.date >= " + q(fyStart) + " AND v.date < " + q(endExclusive) + " " +
                "GROUP BY MONTH(v.date)";
            let monthlyR = await query(monthlySql);
            for (let row of monthlyR.data) {
                let rawM = +row.m;
                // Map calendar month to FY month (Apr=1, May=2, ..., Mar=12)
                let fyM = rawM >= 4 ? rawM - 3 : rawM + 9;
                if (fyM >= 1 && fyM <= 12) monthlyActual[fyM - 1] = Math.round((+row.val || 0) * 100) / 100;
            }
        } catch (e) { console.error('Monthly actuals query error:', e.message); }

        let completedMonths = monthlyActual.filter(a => a !== 0).length || 1;
        let projectedYearEnd = Math.round((grandTotalActual / completedMonths) * 12 * 100) / 100;
        let totalVariance = grandTotalBudget - grandTotalActual;
        let totalUtilization = grandTotalBudget > 0 ? Math.round((grandTotalActual / grandTotalBudget) * 10000) / 100 : 0;
        let remainingBudget = Math.round((grandTotalBudget - grandTotalActual) * 100) / 100;

        // Insights
        let insights = [];
        for (let g of Object.values(groups)) {
            for (let l of g.ledgers) {
                if (l.utilization > 100) insights.push({ type: 'over', ledger: l.ledger_name, group: g.group_name, pct: l.utilization, actual: l.actual, budget: l.budget });
                else if (l.utilization > 90) insights.push({ type: 'near', ledger: l.ledger_name, group: g.group_name, pct: l.utilization, actual: l.actual, budget: l.budget });
            }
        }

        let groupsArr = Object.values(groups).map(g => {
            g.total_budget = Math.round(g.total_budget * 100) / 100;
            g.total_actual = Math.round(g.total_actual * 100) / 100;
            g.total_variance = Math.round((g.total_budget - g.total_actual) * 100) / 100;
            g.total_variance_pct = g.total_budget > 0 ? Math.round(((g.total_budget - g.total_actual) / g.total_budget) * 10000) / 100 : 0;
            g.total_utilization = g.total_budget > 0 ? Math.round((g.total_actual / g.total_budget) * 10000) / 100 : 0;
            return g;
        });

        return {
            groups: groupsArr,
            kpis: {
                total_budget: Math.round(grandTotalBudget * 100) / 100,
                total_actual: Math.round(grandTotalActual * 100) / 100,
                total_variance: Math.round(totalVariance * 100) / 100,
                total_variance_pct: grandTotalBudget > 0 ? Math.round((totalVariance / grandTotalBudget) * 10000) / 100 : 0,
                total_utilization: totalUtilization,
                remaining_budget: remainingBudget,
                projected_year_end: projectedYearEnd
            },
            monthly: { labels:budgetMonthLabels.slice(first,last+1), budget:monthlyBudget.slice(first,last+1), actual:monthlyActual.slice(first,last+1) },
            insights: insights.slice(0, 10),
            financial_year: fy
        };
}

app.get('/api/budget/data', async (req, res) => {
    try { res.json(await getBudgetReport(req.query)); }
    catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/budget/save', async (req, res) => {
    try {
        let { financial_year, ledgers } = req.body;
        if (!financial_year || !ledgers) return res.status(400).json({ error: 'Missing financial_year or ledgers' });
        let p = await getPool(); if (!p) return res.status(500).json({ error: 'No database' });
        for (let l of ledgers) {
            if (l.id) {
                await p.query("UPDATE budget_master SET annual_budget = ?, growth_percentage = ? WHERE id = ? AND financial_year = ?",
                    [l.annual_budget || 0, l.growth_pct || 0, l.id, financial_year]);
                // Update monthly
                if (l.monthly) {
                    for (let m = 1; m <= 12; m++) {
                        if (l.monthly[m - 1] !== undefined) {
                            await p.query("INSERT INTO budget_monthly (budget_id, month, budget_amount) VALUES (?,?,?) ON DUPLICATE KEY UPDATE budget_amount = VALUES(budget_amount)",
                                [l.id, m, Math.round((l.monthly[m - 1] || 0) * 100) / 100]);
                        }
                    }
                } else {
                    // Distribute equally
                    let annual = l.annual_budget || 0;
                    let monthlyAmt = Math.round((annual / 12) * 100) / 100;
                    for (let m = 1; m <= 12; m++) {
                        let amt = m === 12 ? annual - monthlyAmt * 11 : monthlyAmt;
                        await p.query("INSERT INTO budget_monthly (budget_id, month, budget_amount) VALUES (?,?,?) ON DUPLICATE KEY UPDATE budget_amount = VALUES(budget_amount)",
                            [l.id, m, Math.round(amt * 100) / 100]);
                    }
                }
            }
        }
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/budget/distribution', async (req, res) => {
    try {
        let { financial_year, mode } = req.body;
        if (!financial_year || !mode) return res.status(400).json({ error: 'Missing params' });
        let p = await getPool(); if (!p) return res.status(500).json({ error: 'No database' });
        let [masters] = await p.query("SELECT id, annual_budget FROM budget_master WHERE financial_year = ?", [financial_year]);
        for (let m of masters) {
            await p.query("UPDATE budget_master SET distribution_mode = ? WHERE id = ?", [mode, m.id]);
            let annual = +m.annual_budget || 0;
            if (mode === 'seasonal') {
                // Use previous year monthly percentages from Sales Accounts
                // Simple: distribute based on actual monthly pattern
                let monthlyAmt = Math.round((annual / 12) * 100) / 100;
                for (let mo = 1; mo <= 12; mo++) {
                    let amt = mo === 12 ? annual - monthlyAmt * 11 : monthlyAmt;
                    await p.query("INSERT INTO budget_monthly (budget_id, month, budget_amount) VALUES (?,?,?) ON DUPLICATE KEY UPDATE budget_amount = VALUES(budget_amount)",
                        [m.id, mo, Math.round(amt * 100) / 100]);
                }
            } else {
                let monthlyAmt = Math.round((annual / 12) * 100) / 100;
                for (let mo = 1; mo <= 12; mo++) {
                    let amt = mo === 12 ? annual - monthlyAmt * 11 : monthlyAmt;
                    await p.query("INSERT INTO budget_monthly (budget_id, month, budget_amount) VALUES (?,?,?) ON DUPLICATE KEY UPDATE budget_amount = VALUES(budget_amount)",
                        [m.id, mo, Math.round(amt * 100) / 100]);
                }
            }
        }
        res.json({ success: true, count: masters.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/budget/reset', async (req, res) => {
    try {
        let fy = req.body.financial_year;
        if (!fy) return res.status(400).json({ error: 'financial_year required' });
        let p = await getPool(); if (!p) return res.status(500).json({ error: 'No database' });
        await p.query("DELETE bm FROM budget_monthly bm JOIN budget_master b ON b.id = bm.budget_id WHERE b.financial_year = ?", [fy]);
        await p.query("DELETE FROM budget_master WHERE financial_year = ?", [fy]);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/budget/import', async (req, res) => {
    try {
        let { financial_year, rows } = req.body;
        if (!financial_year || !rows || !rows.length) return res.status(400).json({ error: 'Missing data' });
        let p = await getPool(); if (!p) return res.status(500).json({ error: 'No database' });
        let imported = 0;
        for (let row of rows) {
            let groupName = row.group, ledgerName = row.ledger;
            if (!groupName || !ledgerName) continue;
            let annual = 0;
            for (let m = 1; m <= 12; m++) {
                annual += +(row['m' + m] || 0);
            }
            if (annual <= 0) continue;
            await p.query("DELETE FROM budget_master WHERE financial_year = ? AND ledger_name = ?", [financial_year, ledgerName]);
            let [ins] = await p.query(
                "INSERT INTO budget_master (financial_year, group_name, ledger_name, annual_budget, growth_percentage, distribution_mode) VALUES (?,?,?,?,0,'equal')",
                [financial_year, groupName, ledgerName, annual]);
            let monthlyAmt = Math.round((annual / 12) * 100) / 100;
            for (let m = 1; m <= 12; m++) {
                let amt = m === 12 ? annual - monthlyAmt * 11 : monthlyAmt;
                await p.query("INSERT INTO budget_monthly (budget_id, month, budget_amount) VALUES (?,?,?)", [ins.insertId, m, Math.round(amt * 100) / 100]);
            }
            imported++;
        }
        res.json({ success: true, count: imported });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/budget/export/excel', async (req, res) => {
    try {
        const {fy,from,to,first,last,filtered} = budgetDateScope(req.query);
        let p = await getPool(); if (!p) return res.status(500).json({ error: 'No database' });
        let [masters] = await p.query("SELECT b.*, (SELECT SUM(bm.budget_amount) FROM budget_monthly bm WHERE bm.budget_id = b.id) as monthly_total FROM budget_master b WHERE b.financial_year = ? ORDER BY b.group_name, b.ledger_name", [fy]);
        let [monthly] = await p.query("SELECT bm.*, b.group_name, b.ledger_name FROM budget_monthly bm JOIN budget_master b ON b.id = bm.budget_id WHERE b.financial_year = ? ORDER BY b.group_name, b.ledger_name, bm.month", [fy]);
        let monthlyMap = {};
        for (let row of monthly) {
            let key = row.ledger_name;
            if (!monthlyMap[key]) monthlyMap[key] = {};
            monthlyMap[key][row.month] = +row.budget_amount || 0;
        }
        const company = globalThis.__TALLY_WORKER_ENV?.REPORT_COMPANY_NAME || localCompany?.plan.name || 'Legacy Automotive';
        let csvRows = [[company], ['Period: ' + (filtered ? from + ' to ' + to : fy)], [],
            ['Financial Year', 'Group', 'Ledger', ...budgetMonthLabels.slice(first,last+1), filtered ? 'Period Budget' : 'Annual Budget']];
        for (let m of masters) {
            let row = [fy, m.group_name, m.ledger_name];
            let total = 0;
            for (let i = first; i <= last; i++) {
                let amt = (monthlyMap[m.ledger_name] || {})[i + 1] || 0;
                row.push(amt);
                total += amt;
            }
            row.push(total);
            csvRows.push(row);
        }
        let csv = csvRows.map(row => row.map(v => typeof v === 'string' && (v.includes(',') || v.includes('"')) ? '"' + v.replace(/"/g, '""') + '"' : v).join(',')).join('\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="budget_' + fy + '.csv"');
        res.send('\uFEFF' + csv);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/budget/export/pdf', async (req, res) => {
    try {
        const {fy,from,to,filtered} = budgetDateScope(req.query);
        const data = await getBudgetReport(req.query);
        let html = '<html><head><meta charset="utf-8"><style>body{font-family:sans-serif;padding:40px}h1{font-size:24px;color:#1e293b}h2{font-size:18px;color:#334155;margin-top:24px}table{width:100%;border-collapse:collapse;margin-top:12px}th{background:#f1f5f9;padding:8px 12px;text-align:left;font-size:12px;text-transform:uppercase;border-bottom:2px solid #e2e8f0}td{padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:13px}.r{text-align:right}.green{color:#16a34a}.red{color:#dc2626}.yellow{color:#d97706}.kpi-grid{display:flex;gap:16px;margin-bottom:24px}.kpi-card{border:1px solid #e2e8f0;border-radius:8px;padding:16px;flex:1}.kpi-label{font-size:11px;color:#64748b;text-transform:uppercase}.kpi-value{font-size:22px;font-weight:700;margin-top:4px}</style></head><body>';
        html += '<h1>Budget vs Actual - ' + (filtered ? from + ' to ' + to : fy) + '</h1>';
        let k = data.kpis || {};
        html += '<div class="kpi-grid">';
        html += '<div class="kpi-card"><div class="kpi-label">Total Budget</div><div class="kpi-value">₹' + (k.total_budget || 0).toLocaleString('en-IN') + '</div></div>';
        html += '<div class="kpi-card"><div class="kpi-label">Actual</div><div class="kpi-value">₹' + (k.total_actual || 0).toLocaleString('en-IN') + '</div></div>';
        html += '<div class="kpi-card"><div class="kpi-label">Variance</div><div class="kpi-value">₹' + (k.total_variance || 0).toLocaleString('en-IN') + '</div></div>';
        html += '<div class="kpi-card"><div class="kpi-label">Utilization</div><div class="kpi-value">' + (k.total_utilization || 0) + '%</div></div>';
        html += '</div>';
        for (let g of (data.groups || [])) {
            html += '<h2>' + g.group_name + '</h2>';
            html += '<table><thead><tr><th>Ledger</th><th class="r">Budget</th><th class="r">Actual</th><th class="r">Variance</th><th class="r">Util%</th><th>Status</th></tr></thead><tbody>';
            for (let l of g.ledgers) {
                let cls = l.utilization > 100 ? 'red' : l.utilization > 80 ? 'yellow' : 'green';
                html += '<tr><td>' + l.ledger_name + '</td><td class="r">₹' + l.budget.toLocaleString('en-IN') + '</td><td class="r">₹' + l.actual.toLocaleString('en-IN') + '</td><td class="r">' + (l.variance >= 0 ? '' : '-') + '₹' + Math.abs(l.variance).toLocaleString('en-IN') + '</td><td class="r ' + cls + '">' + l.utilization + '%</td><td class="' + cls + '">' + (l.utilization > 100 ? 'Over Budget' : l.utilization > 80 ? 'Warning' : 'On Track') + '</td></tr>';
            }
            html += '</tbody></table>';
        }
        html += '</body></html>';
        res.setHeader('Content-Type', 'text/html');
        res.send(html);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════════════════════════
// WORKSHOP PAGE API
// ══════════════════════════════════════════════════════════════

async function ensureWorkshopTable() {
    await query(`CREATE TABLE IF NOT EXISTS workshop_data (
        id                      INT AUTO_INCREMENT PRIMARY KEY,
        dealer                  VARCHAR(255),
        invoice_date            DATE,
        invoice_number          VARCHAR(100),
        order_number            VARCHAR(100),
        channel                 VARCHAR(100),
        cust_vend_account       VARCHAR(100),
        customer_name           VARCHAR(255),
        customer_gstin          VARCHAR(50),
        my_gstin                VARCHAR(50),
        customer_pan            VARCHAR(50),
        dealer_pan              VARCHAR(50),
        discount_pct            DECIMAL(5,2),
        state                   VARCHAR(100),
        place_of_supply         VARCHAR(100),
        item_type               VARCHAR(10),
        item_group              VARCHAR(100),
        part_category           VARCHAR(100),
        material_code           VARCHAR(100),
        item_name               VARCHAR(255),
        hsn_code                VARCHAR(50),
        service_code            VARCHAR(100),
        quantity                DECIMAL(10,2),
        uom                     VARCHAR(50),
        item_rate               DECIMAL(17,2),
        discount_amount         DECIMAL(17,2),
        total_invoice_value     DECIMAL(17,2),
        taxable_value           DECIMAL(17,2),
        tax_rate                DECIMAL(5,2),
        address                 TEXT,
        state_addr              VARCHAR(100),
        district                VARCHAR(100),
        job_date                DATE,
        job_id                  VARCHAR(100),
        cgst_amount             DECIMAL(17,2),
        tax_rate_cgst           DECIMAL(5,2),
        sgst_amount             DECIMAL(17,2),
        tax_rate_sgst           DECIMAL(5,2),
        tax_rate_cess           DECIMAL(5,2),
        igst_amount             DECIMAL(17,2),
        tax_rate_igst           DECIMAL(5,2),
        cess_amount             DECIMAL(17,2),
        is_bill_of_supply       VARCHAR(10),
        reverse_charge          VARCHAR(10),
        tax_direction           VARCHAR(50),
        chassis_number          VARCHAR(100),
        engine_number           VARCHAR(100),
        state_cess_tax_rate     DECIMAL(5,2),
        state_cess_amount       DECIMAL(17,2),
        bill_type               VARCHAR(50),
        bill_to_name            VARCHAR(255),
        bill_to_address         TEXT,
        subscription_model      VARCHAR(100),
        subscription_partner_gstin VARCHAR(50),
        b2b_category_type       VARCHAR(100),
        tour_rental_flag        VARCHAR(50),
        sales_person            VARCHAR(100),
        location                VARCHAR(100),
        insurance_company       VARCHAR(255),
        insurance_invoice_no    VARCHAR(100),
        reg_no                  VARCHAR(100),
        uploaded_at             TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
}

const WS_COLS = ['dealer','invoice_date','invoice_number','order_number','channel','cust_vend_account','customer_name','customer_gstin','my_gstin','customer_pan','dealer_pan','discount_pct','state','place_of_supply','item_type','item_group','part_category','material_code','item_name','hsn_code','service_code','quantity','uom','item_rate','discount_amount','total_invoice_value','taxable_value','tax_rate','address','state_addr','district','job_date','job_id','cgst_amount','tax_rate_cgst','sgst_amount','tax_rate_sgst','tax_rate_cess','igst_amount','tax_rate_igst','cess_amount','is_bill_of_supply','reverse_charge','tax_direction','chassis_number','engine_number','state_cess_tax_rate','state_cess_amount','bill_type','bill_to_name','bill_to_address','subscription_model','subscription_partner_gstin','b2b_category_type','tour_rental_flag','sales_person','location','insurance_company','insurance_invoice_no','reg_no'];
const WS_NUM_COLS = new Set(['discount_pct','quantity','item_rate','discount_amount','total_invoice_value','taxable_value','tax_rate','cgst_amount','tax_rate_cgst','sgst_amount','tax_rate_sgst','tax_rate_cess','igst_amount','tax_rate_igst','cess_amount','state_cess_tax_rate','state_cess_amount']);

app.post('/api/workshop/upload', async (req, res) => {
    try {
        let { rows } = req.body;
        if (!rows || !rows.length) return res.status(400).json({ error: 'No data to upload' });
        await query('DROP TABLE IF EXISTS workshop_data');
        await ensureWorkshopTable();
        let cols = WS_COLS.join(',');
        let placeholders = WS_COLS.map(() => '?').join(',');
        let insertQ = `INSERT INTO workshop_data (${cols}) VALUES (${placeholders})`;
        let count = 0, errors = 0;
        for (let r of rows) {
            let vals = WS_COLS.map(c => {
                let v = r[c];
                if (v === undefined || v === null || v === '') return WS_NUM_COLS.has(c) ? 0 : (c === 'invoice_date' || c === 'job_date' ? null : '');
                if (WS_NUM_COLS.has(c)) return +v || 0;
                return v;
            });
            let result = await query(insertQ, vals);
            if (result.error) { errors++; if (count === 0) console.error('Workshop INSERT error:', result.error); }
            else count++;
        }
        if (errors > 0) console.error(`Workshop upload: ${count} ok, ${errors} errors`);
        res.json({ success: count > 0, count, errors });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

async function ensureWorkshopCommissionIncomeTable() {
    await query(`CREATE TABLE IF NOT EXISTS workshop_commission_income (
        id INT AUTO_INCREMENT PRIMARY KEY,
        claim_date DATE NOT NULL,
        line_amount DECIMAL(17,2) NOT NULL,
        claim_number VARCHAR(100),
        provisional_claim_number VARCHAR(100),
        workflow_status VARCHAR(100),
        material_code VARCHAR(100),
        item_description VARCHAR(255),
        raw_row TEXT,
        uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`);
}

function workshopCommissionDate(value) {
    const text = String(value ?? '').trim();
    const dmy = text.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
    if (dmy) {
        const date = new Date(Date.UTC(+dmy[3], +dmy[2] - 1, +dmy[1]));
        if (date.getUTCFullYear() === +dmy[3] && date.getUTCMonth() === +dmy[2] - 1 && date.getUTCDate() === +dmy[1])
            return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    }
    // Excel often supplies a native date cell using its display pattern (for
    // example 4/1/26) even when the source sheet is intended as dd-mm-yyyy.
    // Treat slash-form dates as Excel month/day/year and normalize to ISO.
    const excel = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (excel) {
        const year = excel[3].length === 2 ? 2000 + +excel[3] : +excel[3];
        const date = new Date(Date.UTC(year, +excel[1] - 1, +excel[2]));
        if (date.getUTCFullYear() === year && date.getUTCMonth() === +excel[1] - 1 && date.getUTCDate() === +excel[2])
            return `${year}-${excel[1].padStart(2, '0')}-${excel[2].padStart(2, '0')}`;
    }
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) {
        const date = new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
        if (date.getUTCFullYear() === +iso[1] && date.getUTCMonth() === +iso[2] - 1 && date.getUTCDate() === +iso[3]) return text;
    }
    return null;
}

function workshopCommissionAmount(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const text = String(value ?? '').trim().replace(/[₹,\s]/g, '');
    if (!text) return null;
    const normalized = /^\(.*\)$/.test(text) ? '-' + text.slice(1, -1) : text;
    const amount = Number(normalized);
    return Number.isFinite(amount) ? amount : null;
}

// Commission claims are a separate source from Tally. The client sends the
// selected fields after validating the original dd-mm-yyyy Claim date format.
app.post('/api/workshop/commission-income/upload', async (req, res) => {
    try {
        const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
        if (!rows.length) return res.status(400).json({ error: 'No commission claim rows to upload.' });
        const prepared = rows.map((row, index) => ({
            claim_date: workshopCommissionDate(row.claim_date),
            line_amount: workshopCommissionAmount(row.line_amount),
            claim_number: String(row.claim_number || '').trim(),
            provisional_claim_number: String(row.provisional_claim_number || '').trim(),
            workflow_status: String(row.workflow_status || '').trim(),
            material_code: String(row.material_code || '').trim(),
            item_description: String(row.item_description || '').trim(),
            raw_row: row.raw_row ? JSON.stringify(row.raw_row) : null,
            index: index + 2,
        }));
        const invalid = prepared.filter(row => !row.claim_date || row.line_amount == null);
        if (invalid.length) return res.status(400).json({ error: `${invalid.length} row(s) need a valid Claim date (dd-mm-yyyy) and Line amount. No data was replaced.`, invalidRows: invalid.slice(0, 20).map(row => row.index) });
        await ensureWorkshopCommissionIncomeTable();
        await query('DELETE FROM workshop_commission_income');
        let count = 0;
        for (const row of prepared) {
            const result = await query(`INSERT INTO workshop_commission_income (claim_date,line_amount,claim_number,provisional_claim_number,workflow_status,material_code,item_description,raw_row) VALUES (?,?,?,?,?,?,?,?)`, [
                row.claim_date, row.line_amount, row.claim_number, row.provisional_claim_number, row.workflow_status, row.material_code, row.item_description, row.raw_row,
            ]);
            if (result.error) throw new Error(result.error);
            count++;
        }
        res.json({ success: true, count, months: [...new Set(prepared.map(row => row.claim_date.slice(0, 7)))].sort() });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/workshop/commission-income/uploaded', async (req, res) => {
    try {
        const result = await query(`SELECT COUNT(*) count, ROUND(COALESCE(SUM(line_amount),0),2) total, MIN(claim_date) first_date, MAX(claim_date) last_date FROM workshop_commission_income`);
        const row = result.data?.[0] || {};
        res.json({ count: +row.count || 0, total: +row.total || 0, first_date: row.first_date || null, last_date: row.last_date || null });
    } catch (_) { res.json({ count: 0, total: 0, first_date: null, last_date: null }); }
});

app.delete('/api/workshop/commission-income/uploaded', async (req, res) => {
    try {
        await query('DROP TABLE IF EXISTS workshop_commission_income');
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

function wsDateFilter(query, from, to, months, dateCol) {
    if (months) {
        let mList = months.split(',').map(m => quote(m.trim())).join(',');
        return query + ` AND strftime('%Y-%m',${dateCol}) IN (${mList})`;
    } else if (from && to) {
        return query + ` AND ${dateCol} >= ${quote(from)} AND ${dateCol} <= ${quote(to)}`;
    }
    return query;
}

app.get('/api/workshop/summary', async (req, res) => {
    try {
        let { from, to, months } = req.query;
        let dw = wsDateFilter('', from, to, months, 'invoice_date');
        let r = await query(`SELECT COUNT(DISTINCT invoice_number) total_invoices, SUM(taxable_value) total_value, SUM(cgst_amount+sgst_amount+igst_amount+cess_amount) total_tax, SUM(CASE WHEN item_type='S' THEN total_invoice_value ELSE 0 END) svc_revenue, SUM(CASE WHEN item_type='G' OR item_type!='S' THEN total_invoice_value ELSE 0 END) parts_revenue, COUNT(DISTINCT job_id) total_jobs, COUNT(DISTINCT CASE WHEN reg_no IS NULL OR reg_no = '' THEN invoice_number END) missing_reg_no FROM workshop_data WHERE 1=1` + dw);
        let row = r.data[0] || {};
        res.json({
            total_invoices: +row.total_invoices || 0,
            total_value: +row.total_value || 0,
            total_tax: +row.total_tax || 0,
            svc_revenue: +row.svc_revenue || 0,
            parts_revenue: +row.parts_revenue || 0,
            total_jobs: +row.total_jobs || 0,
            missing_reg_no: +row.missing_reg_no || 0
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});


app.get('/api/workshop/top-customers', async (req, res) => {
    try {
        let { from, to, months } = req.query;
        let dw = wsDateFilter('', from, to, months, 'invoice_date');
        let r = await query(`SELECT customer_name, GROUP_CONCAT(DISTINCT reg_no SEPARATOR ', ') reg_no, SUM(taxable_value) revenue, COUNT(DISTINCT invoice_number) invoices FROM workshop_data WHERE customer_name != ''` + dw + ` GROUP BY customer_name ORDER BY revenue DESC`);
        res.json({ data: r.data });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/workshop/sales-trend', async (req, res) => {
    try {
        let { from, to, months } = req.query;
        let dw = wsDateFilter('', from, to, months, 'invoice_date');
        let r = await query(`SELECT strftime('%Y-%m', invoice_date) month, SUM(taxable_value) revenue, COUNT(DISTINCT invoice_number) invoices FROM workshop_data WHERE 1=1` + dw + ` GROUP BY month ORDER BY month`);
        res.json({ data: r.data });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/workshop/top-items', async (req, res) => {
    try {
        let { from, to, months } = req.query;
        let dw = wsDateFilter('', from, to, months, 'invoice_date');
        let r = await query(`SELECT item_name, part_category, SUM(quantity) qty, SUM(taxable_value) revenue FROM workshop_data WHERE item_name != ''` + dw + ` GROUP BY item_name, part_category ORDER BY revenue DESC`);
        res.json({ data: r.data });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/workshop/insurance', async (req, res) => {
    try {
        let { from, to } = req.query;
        let dw = '';
        if (from && to) dw = ` AND invoice_date >= ${quote(from)} AND invoice_date <= ${quote(to)}`;
        let r = await query(`SELECT insurance_company, SUM(taxable_value) revenue, COUNT(*) count FROM workshop_data WHERE insurance_company != ''` + dw + ` GROUP BY insurance_company ORDER BY revenue DESC`);
        res.json({ data: r.data });
    } catch (e) { res.status(500).json({ error: e.message }); }
});


app.get('/api/workshop/parts-by-category', async (req, res) => {
    try {
        let { from, to, months } = req.query;
        let dw = wsDateFilter('', from, to, months, 'invoice_date');
        let r = await query(`SELECT part_category, SUM(taxable_value) revenue, SUM(quantity) qty FROM workshop_data WHERE part_category != ''` + dw + ` GROUP BY part_category ORDER BY revenue DESC`);
        res.json({ data: r.data });
    } catch (e) { res.status(500).json({ error: e.message }); }
});


app.get('/api/workshop/jobs-per-day', async (req, res) => {
    try {
        let { from, to } = req.query;
        let dw = '';
        if (from && to) dw = ` AND invoice_date >= ${quote(from)} AND invoice_date <= ${quote(to)}`;
        let r = await query(`SELECT DATE(job_date) day, COUNT(DISTINCT job_id) jobs, COUNT(DISTINCT invoice_number) invoices FROM workshop_data WHERE job_date IS NOT NULL` + dw + ` GROUP BY day ORDER BY day`);
        res.json({ data: r.data });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/workshop/monthly-summary', async (req, res) => {
    try {
        let { from, to, months } = req.query;
        const dd = wsDateFilter('', from, to, months, 'v.date');
        const sd = wsDateFilter('', from, to, months, 'month_date');
        const cw = wsDateFilter('', from, to, months, 'claim_date');
        const ledger = "REPLACE(LOWER(TRIM(a.ledger)), ' ', '')";
        const labour = "('laboursales','laboursales@5%','laboursales5%')";
        const spares = "('sparessales','sparessales@5%','sparessales5%')";
        let [salesR, purchaseR, salaryR, rentR, wkExpR, elecR, commTallyR, commUploadR, stockR] = await Promise.all([
            query(`SELECT strftime('%Y-%m',v.date) month,
                ROUND(SUM(CASE WHEN ${ledger} IN ${labour} THEN a.amount ELSE 0 END),2) labour_sales,
                ROUND(SUM(CASE WHEN ${ledger} IN ${spares} THEN a.amount ELSE 0 END),2) spares_sales,
                ROUND(SUM(CASE WHEN ${ledger} = 'workshopsales' THEN a.amount ELSE 0 END),2) workshop_sales
                FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid
                WHERE (${ledger} IN ${labour} OR ${ledger} IN ${spares} OR ${ledger} = 'workshopsales')${dd} GROUP BY month`),
            // The workshop statement reports the standard Spare Parts Purchases
            // ledger only.  The separate 5% ledger is excluded by policy.
            query(`SELECT strftime('%Y-%m',v.date) month, ROUND(SUM(CASE WHEN l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts') AND l.name='Spare Parts Purchases' THEN -a.amount ELSE 0 END),2) spare1 FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE 1=1${dd} GROUP BY month`),
            query(`SELECT strftime('%Y-%m',v.date) month, ROUND(-SUM(a.amount),2) val FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.name='Workshop Salary Expense'${dd} GROUP BY month`),
            query(`SELECT strftime('%Y-%m',v.date) month, ROUND(-SUM(a.amount),2) val FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent='Workshop Rent' AND l.name NOT LIKE '%CGST%' AND l.name NOT LIKE '%SGST%' AND l.name NOT LIKE '%IGST%'${dd} GROUP BY month`),
            query(`SELECT strftime('%Y-%m',v.date) month, ROUND(-SUM(a.amount),2) val FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent='Workshop Expense' AND l.name NOT LIKE '%CGST%' AND l.name NOT LIKE '%SGST%' AND l.name NOT LIKE '%IGST%'${dd} GROUP BY month`),
            query(`SELECT strftime('%Y-%m',v.date) month, ROUND(-SUM(a.amount),2) val FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.name='Workshop Electricity Expenses' AND l.name NOT LIKE '%CGST%' AND l.name NOT LIKE '%SGST%' AND l.name NOT LIKE '%IGST%'${dd} GROUP BY month`),
            query(`SELECT strftime('%Y-%m',v.date) month, ROUND(SUM(a.amount),2) val FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid JOIN mst_ledger l ON a.ledger=l.name WHERE lower(trim(l.name)) IN ('commission income workshop','workshop commission income')${dd} GROUP BY month`),
            query(`SELECT strftime('%Y-%m',claim_date) month, ROUND(SUM(line_amount),2) val FROM workshop_commission_income WHERE 1=1${cw} GROUP BY month`).catch(error => {
                if (/no such table|doesn't exist|not found/i.test(error.message || '')) return { data: [] };
                throw error;
            }),
            query(`SELECT strftime('%Y-%m',month_date) month, ROUND(opening_value,2) opening, ROUND(closing_value,2) closing FROM workshop_stock WHERE 1=1${sd} ORDER BY month_date`)
        ]);
        let monthSet = new Set();
        [salesR, purchaseR, salaryR, rentR, wkExpR, elecR, commTallyR, commUploadR, stockR].forEach(r => (r.data || []).forEach(d => monthSet.add(d.month)));
        let data = [...monthSet].sort().map(m => {
            let s = (salesR.data || []).find(r => r.month === m);
            let p = (purchaseR.data || []).find(r => r.month === m);
            let sal = (salaryR.data || []).find(r => r.month === m);
            let rent = (rentR.data || []).find(r => r.month === m);
            let we = (wkExpR.data || []).find(r => r.month === m);
            let st = (stockR.data || []).find(r => r.month === m);
            let elec = (elecR.data || []).find(r => r.month === m);
            let commTally = (commTallyR.data || []).find(r => r.month === m);
            let commUpload = (commUploadR.data || []).find(r => r.month === m);
            // A Tally scan is the source of truth. Uploaded claim-sheet values
            // only support historical months where the ledger is not yet present.
            const commission = Number(commTally?.val ?? commUpload?.val ?? 0);
            const labourSales = Number(s?.labour_sales ?? 0);
            const sparesSales = Number(s?.spares_sales ?? 0);
            const workshopSales = Number(s?.workshop_sales ?? 0);
            return {
                month: m, opening_stock: st?.opening == null ? null : Number(st.opening),
                closing_stock: st?.closing == null ? null : Number(st.closing),
                sales: Math.round((labourSales + sparesSales + workshopSales + commission) * 100) / 100,
                labour_sales: labourSales, spares_sales: sparesSales, workshop_sales: workshopSales,
                spare1: +p?.spare1 || 0, salary: +sal?.val || 0, rent: +rent?.val || 0,
                workshop: +we?.val || 0, electricity: +elec?.val || 0, commission
            };
        }).filter(row => Object.entries(row).some(([key, value]) => key !== 'month' && Math.abs(Number(value) || 0) > 0.004));
        const commissionSource = (commTallyR.data || []).length ? 'tally' : ((commUploadR.data || []).length ? 'uploaded-fallback' : 'unavailable');
        res.json({ data, commission_source: commissionSource });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/workshop/data', async (req, res) => {
    try {
        await query('DROP TABLE IF EXISTS workshop_data');
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// === Workshop Stock API (separate from Dashboard stock) ===
app.post('/api/workshop/stock/upload', async (req, res) => {
    try {
        let { rows } = req.body;
        if (!rows || !rows.length) return res.status(400).json({ error: 'No data rows' });
        let p = await getPool();
        if (!p) return res.status(500).json({ error: 'No database' });
        await p.query(`CREATE TABLE IF NOT EXISTS workshop_stock (
            id INT AUTO_INCREMENT PRIMARY KEY,
            month_date DATE NOT NULL UNIQUE,
            opening_value DECIMAL(17,2),
            closing_value DECIMAL(17,2),
            uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`);
        await p.query("DELETE FROM workshop_stock");
        for (let r of rows) {
            let md = r.month, ov = r.opening_value ?? null, cv = r.closing_value ?? null;
            if (md) await p.query("INSERT INTO workshop_stock (month_date, opening_value, closing_value) VALUES (?,?,?) ON DUPLICATE KEY UPDATE opening_value=VALUES(opening_value), closing_value=VALUES(closing_value)", [md, ov, cv]);
        }
        res.json({ success: true, count: rows.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/workshop/stock/uploaded', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ rows: [] });
        let [r] = await p.query("SELECT month_date, opening_value, closing_value FROM workshop_stock ORDER BY month_date");
        let totalOpen = r.reduce((s, x) => s + (+x.opening_value || 0), 0);
        let totalClose = r.reduce((s, x) => s + (+x.closing_value || 0), 0);
        res.json({ rows: r, total_opening: totalOpen, total_closing: totalClose });
    } catch (e) { res.json({ error: e.message, rows: [] }); }
});

app.delete('/api/workshop/stock/uploaded', async (req, res) => {
    try {
        let p = await getPool(); if (!p) return res.json({ error: 'No database' });
        await p.query("DROP TABLE IF EXISTS workshop_stock");
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/booking-analysis', async (req, res) => {
    try {
        const p = await getPool();
        if (!p) return res.json({ error: 'No database' });
        const [rows] = await p.query('SELECT id, row_index, headers_json, row_data, filename, uploaded_at FROM uploaded_bookings ORDER BY id');
        if (!rows || rows.length === 0) return res.json({ error: 'No booking data found' });

        const parseJSON = (v) => { if (!v) return {}; try { return typeof v === 'string' ? JSON.parse(v) : (typeof v === 'object' ? v : {}); } catch { return {}; } };
        const parsed = rows.map(r => ({ _id: r.id, _filename: r.filename, ...parseJSON(r.row_data) }));
        const headers = parsed.length > 0 ? Object.keys(parsed[0]).filter(k => !k.startsWith('_')) : [];
        const lastRow = parseJSON(rows[rows.length - 1].headers_json);
        const colNames = (Array.isArray(lastRow) ? lastRow : headers).filter(k => !k.startsWith('_'));

        function excelSerialToDate(serial) {
            if (typeof serial !== 'number' || serial < 1) return null;
            let d = new Date((serial - 25569) * 86400000);
            return isNaN(d.getTime()) ? null : d;
        }
        function parseBookingDate(v) {
            if (v === null || v === undefined) return null;
            if (typeof v === 'number') return excelSerialToDate(v);
            let s = String(v).trim();
            if (!s || s === '0' || s.includes('1900')) return null;
            let d = new Date(s);
            return isNaN(d.getTime()) ? null : d;
        }
        function normStatus(v) {
            if (!v) return '';
            return String(v).trim().toLowerCase();
        }
        function normPhone(v) {
            if (!v) return '';
            let s = String(v).replace(/[\s\-()]/g, '').replace(/^0+/, '');
            if (s.length > 10 && s.startsWith('91')) s = s.slice(2);
            return s.toLowerCase();
        }
        function normEmail(v) {
            if (!v) return '';
            return String(v).trim().toLowerCase();
        }
        function formatDate(d) { if (!d) return null; return d.toISOString().slice(0, 10); }
        function median(arr) {
            if (arr.length === 0) return 0;
            const s = [...arr].sort((a, b) => a - b);
            const m = Math.floor(s.length / 2);
            return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
        }
        function percentile(arr, p) {
            if (arr.length === 0) return 0;
            const s = [...arr].sort((a, b) => a - b);
            const idx = (p / 100) * (s.length - 1);
            const lo = Math.floor(idx), hi = Math.ceil(idx);
            return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (idx - lo);
        }

        // Apply Overview filters (Period + Model) if provided
        if (req.query.model || req.query.from || req.query.to) {
            let filtered = [...parsed];
            if (req.query.model) {
                let m = String(req.query.model).trim().toLowerCase();
                if (m) filtered = filtered.filter(r => String(r['Model Name']||'').trim().toLowerCase() === m);
            }
            let fromD = null, toD = null;
            if (req.query.from) {
                fromD = parseBookingDate(req.query.from);
                if (!fromD && String(req.query.from).match(/^\d{4}-\d{2}/)) { let p=String(req.query.from).split('-'); fromD=new Date(+p[0],+p[1]-1,1); }
            }
            if (req.query.to) {
                toD = parseBookingDate(req.query.to);
                if (!toD && String(req.query.to).match(/^\d{4}-\d{2}/)) { let p=String(req.query.to).split('-'); toD=new Date(+p[0],+p[1]-1,1); if(toD) toD=new Date(toD.getFullYear(), toD.getMonth()+1,0); }
                else if (toD) { toD = new Date(toD.getFullYear(), toD.getMonth(), toD.getDate(), 23,59,59); }
            }
            if (fromD) filtered = filtered.filter(r=>{ let d=parseBookingDate(r.BookingDate); return d && d >= fromD; });
            if (toD) filtered = filtered.filter(r=>{ let d=parseBookingDate(r.BookingDate); return d && d <= toD; });
            // use filtered for all subsequent analysis
            parsed.length = 0; parsed.push(...filtered);
        }
        // Date range
        let allDates = [];
        const dateFields = ['BookingDate', 'BookingStatusDate', 'EnquiryDate', 'DeliveryDate', 'invoicedDate', 'CancellationDate'];
        parsed.forEach(r => { dateFields.forEach(f => { const d = parseBookingDate(r[f]); if (d) allDates.push(d); }); });
        allDates.sort((a, b) => a - b);
        const meta = {
            filename: rows[0].filename || '',
            totalRows: rows.length,
            totalColumns: colNames.length,
            headers: colNames,
            dateRange: { min: allDates.length ? formatDate(allDates[0]) : null, max: allDates.length ? formatDate(allDates[allDates.length - 1]) : null }
        };

        // Column types & missing
        const columnTypes = {};
        const emptyColumns = [];
        const missingCounts = {};
        colNames.forEach(col => {
            let nums = 0, dates = 0, texts = 0, ids = 0, empty = 0;
            const vals = parsed.map(r => r[col]);
            vals.forEach(v => {
                if (v === null || v === undefined || String(v).trim() === '') { empty++; return; }
                if (/booking.*number|enquiry.*number|invoice|postal|sap|ins/i.test(col)) { ids++; return; }
                const s = String(v).trim();
                if (!isNaN(Number(s)) && s !== '') nums++;
                else if (parseBookingDate(v)) dates++;
                else texts++;
            });
            const nonEmpty = parsed.length - empty;
            const pct = Math.round((empty / parsed.length) * 100);
            missingCounts[col] = { empty, pct, nonEmpty };
            if (nonEmpty === 0) { emptyColumns.push(col); columnTypes[col] = 'text'; }
            else if (dates > nums && dates > texts) columnTypes[col] = 'date';
            else if (nums > dates && nums > texts) columnTypes[col] = 'number';
            else if (ids > nums && ids > texts) columnTypes[col] = 'id';
            else columnTypes[col] = 'text';
        });

        const highMissingFields = Object.entries(missingCounts)
            .filter(([, v]) => v.pct > 50)
            .map(([k, v]) => ({ field: k, pct: v.pct, empty: v.empty }))
            .sort((a, b) => b.pct - a.pct);

        // Quality issues
        const issues = [];
        highMissingFields.forEach(f => {
            issues.push({ field: f.field, type: 'missing_data', message: `${f.pct}% empty`, severity: f.pct > 80 ? 'high' : 'medium', count: f.empty, pct: f.pct });
        });
        // Date placeholders
        let placeholderDates = 0;
        parsed.forEach(r => { dateFields.forEach(f => { if (r[f] && String(r[f]).includes('1900')) placeholderDates++; }); });
        if (placeholderDates > 0) issues.push({ field: 'date_fields', type: 'placeholder', message: '1900-01-01 placeholder dates found', severity: 'low', count: placeholderDates, pct: Math.round((placeholderDates / parsed.length) * 100) });

        // Duplicates
        const phoneMap = {}, emailMap = {}, customerMap = {}, bookingMap = {};
        parsed.forEach(r => {
            const phone = normPhone(r.PhoneNo);
            const email = normEmail(r.Bookingmail) || normEmail(r.Enquirymail);
            const cust = String(r.CustomerName || '').trim().toLowerCase();
            const bk = String(r['Booking Number'] || '').trim();
            if (phone) phoneMap[phone] = (phoneMap[phone] || 0) + 1;
            if (email) emailMap[email] = (emailMap[email] || 0) + 1;
            if (cust) customerMap[cust] = (customerMap[cust] || 0) + 1;
            if (bk) bookingMap[bk] = (bookingMap[bk] || 0) + 1;
        });
        const countRepeats = (m) => Object.values(m).filter(v => v > 1).reduce((s, v) => s + v - 1, 0);
        const duplicates = {
            byBooking: countRepeats(bookingMap), byPhone: countRepeats(phoneMap),
            byEmail: countRepeats(emailMap), byCustomer: countRepeats(customerMap)
        };

        const qualityScore = Math.max(0, Math.min(100, 100 - highMissingFields.length * 3 - (placeholderDates > 0 ? 5 : 0) - Math.round(duplicates.byBooking / parsed.length * 10)));

        // Status analysis
        const statusCounts = {};
        parsed.forEach(r => { const s = normStatus(r.Status); if (s) statusCounts[s] = (statusCounts[s] || 0) + 1; });
        const statuses = Object.entries(statusCounts).map(([k, v]) => ({ status: k, count: v, pct: Math.round((v / parsed.length) * 100) })).sort((a, b) => b.count - a.count);
        const funnel = { booking: parsed.length, invoiced: statusCounts['invoiced'] || 0, delivered: statusCounts['delivered'] || 0 };
        const cancelledCount = statusCounts['cancelled'] || 0;
        const deliveredCount = statusCounts['delivered'] || 0;
        const openStatuses = ['open', 'open-inactive', 'open-onorder', 'open-postponed', ''];
        const openCount = Object.entries(statusCounts).filter(([k]) => openStatuses.includes(k)).reduce((s, [, v]) => s + v, 0);
        const invoicedCount = statusCounts['invoiced'] || 0;
        const pendingCount = parsed.length - deliveredCount - cancelledCount;
        function parseAmt(v){ if(v==null||v==='') return 0; let s=String(v).replace(/[,₹\s]/g,'').trim(); let n=parseFloat(s); return isNaN(n)?0:n; }
        let totalBookingAmount=0, billedAmount=0, pendingAmount=0;
        parsed.forEach(r=>{ let amt=parseAmt(r.SaleAmount); totalBookingAmount+=amt; let s=normStatus(r.Status); if(s==='invoiced') billedAmount+=amt; else if(s!=='cancelled' && s!=='delivered') pendingAmount+=amt; });
        const conversionRate = parsed.length ? Math.round((deliveredCount / parsed.length)*100) : 0;

        // Booking to delivery days
        let deliveryDays = [];
        parsed.forEach(r => {
            if (normStatus(r.Status) !== 'delivered') return;
            const bd = parseBookingDate(r.BookingDate);
            const dd = parseBookingDate(r.DeliveryDate);
            if (bd && dd && dd > bd) deliveryDays.push(Math.round((dd - bd) / 86400000));
        });
        const avgDeliveryDays = deliveryDays.length ? Math.round(deliveryDays.reduce((s, v) => s + v, 0) / deliveryDays.length) : 0;
        const medDeliveryDays = deliveryDays.length ? Math.round(median(deliveryDays)) : 0;
        const stuck180plus = deliveryDays.filter(d => d >= 180).length;

        // Monthly trend
        const monthMap = {};
        parsed.forEach(r => {
            const d = parseBookingDate(r.BookingDate);
            if (!d) return;
            const key = d.toISOString().slice(0, 7);
            if (!monthMap[key]) monthMap[key] = { count: 0, delivered: 0, cancelled: 0, billed: 0, bookingAmount: 0, billedAmount: 0 };
            monthMap[key].count++;
            const s = normStatus(r.Status);
            if (s === 'delivered') monthMap[key].delivered++;
            if (s === 'cancelled') monthMap[key].cancelled++;
            if (s === 'invoiced') monthMap[key].billed++;
            let amt=parseAmt(r.SaleAmount);
            monthMap[key].bookingAmount+=amt;
            if (s === 'invoiced') monthMap[key].billedAmount+=amt;
        });
        const today = new Date();
        const currentMonth = today.toISOString().slice(0, 7);
        let prevCount = 0;
        const months = Object.entries(monthMap).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => {
            const isPartial = k === currentMonth;
            const momGrowth = prevCount > 0 ? Math.round(((v.count - prevCount) / prevCount) * 100) : 0;
            prevCount = v.count;
            return { month: k, label: k, count: v.count, delivered: v.delivered, cancelled: v.cancelled, billed: v.billed, bookingAmount: v.bookingAmount, billedAmount: v.billedAmount, momGrowth, isPartial };
        });
        const highestMonth = months.reduce((a, b) => a.count > b.count ? a : b, { month: '', count: 0 });
        const lowestMonth = months.reduce((a, b) => a.count < b.count ? a : b, { month: '', count: Infinity });
        // 3-month moving average
        const movingAvg = months.map((m, i) => {
            if (i < 2) return null;
            return { month: m.month, avg: Math.round((months[i].count + months[i - 1].count + months[i - 2].count) / 3) };
        }).filter(Boolean);
        const recent3 = months.slice(-3).map(m => m.count);
        const earlier3 = months.slice(-6, -3).map(m => m.count);
        const recentAvg = recent3.length ? recent3.reduce((s, v) => s + v, 0) / recent3.length : 0;
        const earlierAvg = earlier3.length ? earlier3.reduce((s, v) => s + v, 0) / earlier3.length : recentAvg;
        const trendDirection = recentAvg > earlierAvg * 1.1 ? 'up' : recentAvg < earlierAvg * 0.9 ? 'down' : 'stable';
        // Daily trend: use last month with data (not necessarily current calendar month) so it always shows activity
        const lastDataMonth = months.length ? months[months.length-1].month : currentMonth;
        const dailyMap = {};
        parsed.forEach(r=>{ const d=parseBookingDate(r.BookingDate); if(!d) return; const ym=d.toISOString().slice(0,7); if(ym!==lastDataMonth) return; const key=d.toISOString().slice(0,10); dailyMap[key]=(dailyMap[key]||0)+1; });
        const [y,m]=lastDataMonth.split('-').map(Number);
        const daysInMonth = new Date(y, m, 0).getDate();
        const dailyTrend = [];
        for(let dd=1; dd<=daysInMonth; dd++){ const key=lastDataMonth+'-'+String(dd).padStart(2,'0'); dailyTrend.push({date:key, label:String(dd), count: dailyMap[key]||0}); }

        // Model analysis
        const familyMap = {}, modelMap = {};
        parsed.forEach(r => {
            const fam = String(r.Family || '').trim();
            const mod = String(r['Model Name'] || '').trim();
            if (fam) {
                if (!familyMap[fam]) familyMap[fam] = { bookings: 0, delivered: 0, cancelled: 0, pending: 0 };
                familyMap[fam].bookings++;
                const s = normStatus(r.Status);
                if (s === 'delivered') familyMap[fam].delivered++;
                else if (s === 'cancelled') familyMap[fam].cancelled++;
                else familyMap[fam].pending++;
            }
            if (mod) {
                if (!modelMap[mod]) modelMap[mod] = { family: fam, bookings: 0, delivered: 0, cancelled: 0, pending: 0, days: [] };
                modelMap[mod].bookings++;
                const s = normStatus(r.Status);
                if (s === 'delivered') { modelMap[mod].delivered++; const bd = parseBookingDate(r.BookingDate); const dd = parseBookingDate(r.DeliveryDate); if (bd && dd && dd > bd) modelMap[mod].days.push(Math.round((dd - bd) / 86400000)); }
                else if (s === 'cancelled') modelMap[mod].cancelled++;
                else modelMap[mod].pending++;
            }
        });
        const byFamily = Object.entries(familyMap).map(([k, v]) => ({
            family: k, ...v,
            deliveryRate: v.bookings ? Math.round((v.delivered / v.bookings) * 100) : 0,
            cancelRate: v.bookings ? Math.round((v.cancelled / v.bookings) * 100) : 0
        })).sort((a, b) => b.bookings - a.bookings);
        const topModels = Object.entries(modelMap).map(([k, v]) => ({
            model: k, family: v.family, bookings: v.bookings, delivered: v.delivered, cancelled: v.cancelled, pending: v.pending,
            deliveryRate: v.bookings ? Math.round((v.delivered / v.bookings) * 100) : 0,
            cancelRate: v.bookings ? Math.round((v.cancelled / v.bookings) * 100) : 0,
            avgDeliveryDays: v.days.length ? Math.round(v.days.reduce((s, d) => s + d, 0) / v.days.length) : 0
        })).sort((a, b) => b.bookings - a.bookings);

        // Customer analysis
        const custMap = {};
        parsed.forEach(r => {
            const name = String(r.CustomerName || '').trim();
            const phone = normPhone(r.PhoneNo);
            const email = normEmail(r.Bookingmail) || normEmail(r.Enquirymail);
            if (!name && !phone) return;
            const key = phone || email || name.toLowerCase();
            if (!custMap[key]) custMap[key] = { name: name || 'Unknown', phone: r.PhoneNo || '', models: new Set() };
            custMap[key].models.add(String(r['Model Name'] || '').trim());
            if (name && custMap[key].name === 'Unknown') custMap[key].name = name;
        });
        const customerDedup = {};
        parsed.forEach(r => {
            const phone = normPhone(r.PhoneNo);
            const email = normEmail(r.Bookingmail);
            const key = phone || email || String(r.CustomerName || '').trim().toLowerCase();
            if (!key) return;
            customerDedup[key] = (customerDedup[key] || 0) + 1;
        });
        const uniqueCustomers = Object.keys(custMap).length;
        const repeatCustomers = Object.values(customerDedup).filter(v => v > 1).length;
        const repeatRate = uniqueCustomers ? Math.round((repeatCustomers / uniqueCustomers) * 100) : 0;
        const topCustomers = Object.values(custMap).sort((a, b) => b.models.size - a.models.size || 0).slice(0, 20)
            .map(c => ({ name: c.name, phone: c.phone || '', bookings: (customerDedup[normPhone(c.phone) || String(c.name).toLowerCase()] || 1), models: Array.from(c.models).filter(Boolean).slice(0, 5) }));
        const customerAmountMap = {};
        parsed.forEach(r=>{ let amt=parseAmt(r.SaleAmount); let key = normPhone(r.PhoneNo) || normEmail(r.Bookingmail) || String(r.CustomerName||'').trim().toLowerCase(); if(!key) return; if(!customerAmountMap[key]) customerAmountMap[key]={name:String(r.CustomerName||'').trim()||'Unknown', phone:r.PhoneNo||'', amount:0, count:0}; customerAmountMap[key].amount+=amt; customerAmountMap[key].count++; });
        const topCustomersByAmount = Object.values(customerAmountMap).sort((a,b)=>b.amount-a.amount).slice(0,10).map(c=>({name:c.name, phone:c.phone, totalAmount:c.amount, bookings:c.count}));

        // Enquiry analysis
        const sourceMap = {};
        parsed.forEach(r => {
            const src = String(r.PrimaryEnquirySource || '').trim() || 'Unknown';
            if (!sourceMap[src]) sourceMap[src] = { bookings: 0, delivered: 0, cancelled: 0, pending: 0 };
            sourceMap[src].bookings++;
            const s = normStatus(r.Status);
            if (s === 'delivered') sourceMap[src].delivered++;
            else if (s === 'cancelled') sourceMap[src].cancelled++;
            else sourceMap[src].pending++;
        });
        const unknownCount = sourceMap['Unknown'] ? sourceMap['Unknown'].bookings : 0;
        const sources = Object.entries(sourceMap).map(([k, v]) => ({
            source: k, ...v, pct: Math.round((v.bookings / parsed.length) * 100)
        })).sort((a, b) => b.bookings - a.bookings);

        // Monthly summary: last month & current month, per-model status breakdown
        const monthNow = new Date();
        const currentYM = monthNow.getFullYear() + '-' + String(monthNow.getMonth() + 1).padStart(2, '0');
        const lastDate = new Date(monthNow.getFullYear(), monthNow.getMonth(), 0);
        const lastYM = lastDate.getFullYear() + '-' + String(lastDate.getMonth() + 1).padStart(2, '0');
        const allMonthKeys = new Set();
        parsed.forEach(r => { const bd = parseBookingDate(r.BookingDate); if (bd) allMonthKeys.add(bd.toISOString().slice(0, 7)); });
        const sortedMonths = [...allMonthKeys].sort();
        function buildMonthSummary(ym) {
            const models = {};
            let totalDelivered = 0, totalCancelled = 0, totalPending = 0, totalBookings = 0;
            parsed.forEach(r => {
                const bd = parseBookingDate(r.BookingDate);
                if (!bd) return;
                const mk = bd.toISOString().slice(0, 7);
                if (mk !== ym) return;
                const model = String(r['Model Name'] || '').trim() || 'Unknown';
                const s = normStatus(r.Status);
                if (!models[model]) models[model] = { model, delivered: 0, cancelled: 0, pending: 0, total: 0, bookings: [] };
                models[model].total++;
                totalBookings++;
                if (s === 'delivered') { models[model].delivered++; totalDelivered++; }
                else if (s === 'cancelled') { models[model].cancelled++; totalCancelled++; }
                else { models[model].pending++; totalPending++; }
                models[model].bookings.push({
                    customer: String(r.CustomerName || '').trim(),
                    phone: String(r.PhoneNo || '').trim(),
                    status: String(r.Status || '').trim() || 'Open',
                    bookingNumber: String(r['Booking Number'] || '').trim(),
                    bookingDate: bd.toISOString().slice(0, 10),
                    enquirySource: String(r.PrimaryEnquirySource || '').trim(),
                    enquiryType: String(r.TypeOfEnquiry || '').trim(),
                    testRide: String(r.TestRideTaken || '').trim(),
                    financer: String(r.FinancerName || r.BookingFinancer || '').trim(),
                    dealer: String(r.DealerName || r.Dealer || '').trim(),
                    family: String(r.Family || '').trim(),
                    city: String(r.City || '').trim()
                });
            });
            return {
                month: ym, totalBookings, totalDelivered, totalCancelled, totalPending,
                models: Object.values(models).sort((a, b) => b.total - a.total)
            };
        }
        const allMonths = sortedMonths.map(m => buildMonthSummary(m));
        const monthSummary = {
            lastMonth: buildMonthSummary(lastYM),
            currentMonth: buildMonthSummary(currentYM),
            allMonths,
            monthList: sortedMonths
        };

        // Booking Ageing Analysis
        const analysisDate = allDates.length ? allDates[allDates.length - 1] : new Date();
        const ageingBuckets = [
            { label: '0-30 Days', min: 0, max: 30, risk: 'normal', color: '#16A34A' },
            { label: '31-60 Days', min: 31, max: 60, risk: 'monitor', color: '#16A34A' },
            { label: '61-90 Days', min: 61, max: 90, risk: 'attention', color: '#EAB308' },
            { label: '91-120 Days', min: 91, max: 120, risk: 'high', color: '#F97316' },
            { label: '121-180 Days', min: 121, max: 180, risk: 'critical', color: '#DC2626' },
            { label: '180+ Days', min: 181, max: Infinity, risk: 'extreme', color: '#DC2626' }
        ];
        const activeStatuses = new Set(['open', 'open-inactive', 'open-onorder', 'open-postponed', 'invoiced']);
        const detectedStatuses = new Set();
        const ageingRows = [];
        parsed.forEach(r => {
            const bd = parseBookingDate(r.BookingDate);
            if (!bd) return;
            const ageDays = Math.floor((analysisDate - bd) / 86400000);
            if (ageDays < 0) return;
            const st = normStatus(r.Status);
            detectedStatuses.add(st);
            const isActive = activeStatuses.has(st) || (!st || (st !== 'delivered' && st !== 'cancelled'));
            const bucket = ageingBuckets.find(b => ageDays >= b.min && ageDays <= b.max) || ageingBuckets[5];
            ageingRows.push({
                bookingNumber: String(r['Booking Number'] || '').trim(),
                customer: String(r.CustomerName || '').trim(),
                model: String(r['Model Name'] || '').trim(),
                family: String(r.Family || '').trim(),
                subFamily: String(r['Sub Family'] || '').trim(),
                bookingDate: bd.toISOString().slice(0, 10),
                ageDays,
                status: st || 'open',
                rawStatus: String(r.Status || '').trim(),
                tentativeDelivery: String(r.TentativeDelDays || '').trim(),
                deliveryDate: String(r.DeliveryDate || '').trim(),
                salesperson: String(r.DealerName || r.Dealer || '').trim(),
                enquirySource: String(r.PrimaryEnquirySource || '').trim(),
                enquiryType: String(r.TypeOfEnquiry || '').trim(),
                testRide: String(r.TestRideTaken || '').trim(),
                financer: String(r.FinancerName || r.BookingFinancer || '').trim(),
                state: String(r.State || '').trim(),
                city: String(r.City || '').trim(),
                bucket: bucket.label,
                isActive
            });
        });
        const ageingBucketData = ageingBuckets.map(b => {
            const rows = ageingRows.filter(r => r.bucket === b.label);
            const active = rows.filter(r => r.isActive);
            const delivered = rows.filter(r => r.status === 'delivered');
            const cancelled = rows.filter(r => r.status === 'cancelled');
            return {
                label: b.label, risk: b.risk, color: b.color,
                total: rows.length, active: active.length, delivered: delivered.length, cancelled: cancelled.length,
                pctTotal: ageingRows.length ? Math.round((rows.length / ageingRows.length) * 1000) / 10 : 0,
                pctActive: 0
            };
        });
        const totalActiveAgeing = ageingRows.filter(r => r.isActive).length;
        ageingBucketData.forEach(b => { b.pctActive = totalActiveAgeing ? Math.round((b.active / totalActiveAgeing) * 1000) / 10 : 0; });
        const activeAges = ageingRows.filter(r => r.isActive).map(r => r.ageDays).sort((a, b) => a - b);
        const avgActiveAge = activeAges.length ? Math.round(activeAges.reduce((s, v) => s + v, 0) / activeAges.length) : 0;
        const medianActiveAge = activeAges.length ? (activeAges.length % 2 ? activeAges[Math.floor(activeAges.length / 2)] : Math.round((activeAges[activeAges.length / 2 - 1] + activeAges[activeAges.length / 2]) / 2)) : 0;
        const oldestActive = activeAges.length ? activeAges[activeAges.length - 1] : 0;
        const extremeActive = totalActiveAgeing ? ageingRows.filter(r => r.isActive && r.ageDays > 180).length : 0;
        const highRiskActive = totalActiveAgeing ? ageingRows.filter(r => r.isActive && r.ageDays > 90).length : 0;
        const ageingKpis = {
            totalActive: totalActiveAgeing, extremeActive, highRiskActive,
            avgActiveAge, medianActiveAge, oldestActive,
            totalBookings: ageingRows.length
        };
        const filterOptions = {
            families: [...new Set(ageingRows.map(r => r.family).filter(Boolean))].sort(),
            models: [...new Set(ageingRows.map(r => r.model).filter(Boolean))].sort(),
            subFamilies: [...new Set(ageingRows.map(r => r.subFamily).filter(Boolean))].sort(),
            statuses: [...detectedStatuses].sort(),
            enquirySources: [...new Set(ageingRows.map(r => r.enquirySource).filter(Boolean))].sort(),
            enquiryTypes: [...new Set(ageingRows.map(r => r.enquiryType).filter(Boolean))].sort(),
            testRides: [...new Set(ageingRows.map(r => r.testRide).filter(Boolean))].sort(),
            financers: [...new Set(ageingRows.map(r => r.financer).filter(Boolean))].sort(),
            salespersons: [...new Set(ageingRows.map(r => r.salesperson).filter(Boolean))].sort(),
            locations: [...new Set(ageingRows.map(r => [r.state, r.city].filter(Boolean).join(', ')).filter(Boolean))].sort()
        };
        const ageingInsights = [];
        if (extremeActive > 0) ageingInsights.push({ type: 'critical', icon: '\uD83D\uDD34', title: 'Critical: 180+ Day Bookings', message: extremeActive + ' active booking' + (extremeActive > 1 ? 's are' : ' is') + ' older than 180 days and require immediate follow-up.' });
        if (highRiskActive > totalActiveAgeing * 0.3 && totalActiveAgeing > 0) ageingInsights.push({ type: 'high', icon: '\uD83D\uDFE0', title: 'Operational Risk', message: Math.round(highRiskActive / totalActiveAgeing * 100) + '% of active bookings (' + highRiskActive + ') are older than 90 days.' });
        if (avgActiveAge > 90) ageingInsights.push({ type: 'warning', icon: '\u26A0\uFE0F', title: 'High Average Age', message: 'Average active booking age is ' + avgActiveAge + ' days, indicating delayed conversions.' });
        if (totalActiveAgeing > 0) ageingInsights.push({ type: 'info', icon: '\uD83D\uDCCC', title: 'Recommended Action', message: 'Prioritize the ' + extremeActive + ' oldest bookings and assign an owner with expected resolution date.' });
        const ageing = {
            analysisDate: analysisDate.toISOString().slice(0, 10),
            buckets: ageingBucketData, kpis: ageingKpis,
            filterOptions, insights: ageingInsights,
            drillDown: ageingRows
        };

        // Unique counts
        const uniqueModels = new Set(parsed.map(r => String(r['Model Name'] || '').trim()).filter(Boolean)).size;
        const uniqueFamilies = new Set(parsed.map(r => String(r.Family || '').trim()).filter(Boolean)).size;
        const uniqueSources = new Set(parsed.map(r => String(r.PrimaryEnquirySource || '').trim()).filter(Boolean)).size;
        const uniqueFinancers = new Set(parsed.map(r => String(r.FinancerName || '').trim()).filter(Boolean)).size;

        res.json({
            meta,
            quality: { score: qualityScore, issues, emptyColumns, highMissingFields: highMissingFields.map(f => f.field), duplicates, columnTypes },
            categoryMap: {
                'Booking Info': ['Booking Number', 'BookingDate', 'BookingStatusDate'],
                'Customer Info': ['CustomerName', 'PhoneNo', 'Bookingmail', 'Enquirymail', 'CurrentTwoWheeler', 'CurrentFourWheeler', 'OwnershipStatus'],
                'Product Info': ['Model Name', 'ModelCode', 'Family', 'Sub Family'],
                'Enquiry Info': ['EnquiryNumber', 'EnquiryNumber2', 'Enquirymodels', 'EnquiryDate', 'TypeOfEnquiry', 'PrimaryEnquirySource', 'TestRideTaken'],
                'Sales Info': ['SaleAmount', 'InvoiceNumber', 'InvoiceType', 'invoicedDate', 'DeliveryDate'],
                'Finance Info': ['FinancerName', 'BookingFinancer'],
                'Delivery Info': ['TentativeDelDays', 'DeliveryDate'],
                'Cancellation Info': ['CancellationDate', 'CancellationReason'],
                'Status': ['Status'],
                'Location': ['State', 'City', 'PostalID'],
                'Dealer': ['Dealer', 'DealerName', 'SapParentCode', 'INSNumber']
            },
            overview: {
                totalBookings: parsed.length, totalBookingAmount, billedAmount, pendingAmount, conversionRate, customers: uniqueCustomers,
                delivered: deliveredCount, cancelled: cancelledCount, invoiced: invoicedCount,
                open: openCount, pending: pendingCount,
                deliveryRate: parsed.length ? Math.round((deliveredCount / parsed.length) * 100) : 0,
                cancellationRate: parsed.length ? Math.round((cancelledCount / parsed.length) * 100) : 0,
                avgBookingToDeliveryDays: avgDeliveryDays, medianBookingToDeliveryDays: medDeliveryDays, stuck180plus,
                uniqueCustomers, repeatCustomers, totalModels: uniqueModels, totalEnquirySources: uniqueSources, totalFinancers: uniqueFinancers
            },
            statusAnalysis: { statuses, funnel },
            monthlyTrend: { months, highestMonth: { month: highestMonth.month, count: highestMonth.count }, lowestMonth: { month: lowestMonth.month, count: lowestMonth.count }, movingAvg, trendDirection },
            modelAnalysis: { byFamily, topModels, totalFamilies: uniqueFamilies, totalModels: uniqueModels },
            customerAnalysis: { totalCustomers: uniqueCustomers, uniqueByPhone: Object.keys(phoneMap).length, uniqueByEmail: Object.keys(emailMap).length, repeatByPhone: countRepeats(phoneMap), topCustomers, topCustomersByAmount, repeatRate },
            bookingVsBilling: { months },
            pendingAgeing: ageingBucketData,
            dailyTrend,
            enquiryAnalysis: { sources, totalSources: uniqueSources, unknownCount },
            monthSummary,
            ageing
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Booking Monthwise Pipeline API (new preview) ─────────────────
app.get('/api/booking-monthwise', async (req, res) => {
    try {
        const p = await getPool();
        if (!p) return res.json({ error: 'No database' });
        const [rows] = await p.query('SELECT id, row_index, headers_json, row_data, filename, uploaded_at FROM uploaded_bookings ORDER BY id');
        if (!rows || rows.length === 0) return res.json({ error: 'No booking data found' });
        const parseJSON = (v) => { if (!v) return {}; try { return typeof v === 'string' ? JSON.parse(v) : (typeof v === 'object' ? v : {}); } catch { return {}; } };
        const parsed = rows.map(r => ({ _id: r.id, _filename: r.filename, ...parseJSON(r.row_data) }));
        function excelSerialToDate(serial) { if (typeof serial !== 'number' || serial < 1) return null; let d = new Date((serial - 25569) * 86400000); return isNaN(d.getTime()) ? null : d; }
        function parseBookingDate(v) { if (v === null || v === undefined) return null; if (typeof v === 'number') return excelSerialToDate(v); let s = String(v).trim(); if (!s || s === '0' || s.includes('1900')) return null; let d = new Date(s); return isNaN(d.getTime()) ? null : d; }
        function normStatus(v) { if (!v) return ''; return String(v).trim().toLowerCase(); }
        function fmtYM(d) { return d.toISOString().slice(0,7); }
        function ymToDate(ym) { let [y,m]=ym.split('-').map(Number); return new Date(y, m-1, 1); }
        function monthEndDate(ym){ let [y,m]=ym.split('-').map(Number); return new Date(y, m, 0); }
        function addMonths(ym, delta){ let [y,m]=ym.split('-').map(Number); let d=new Date(y, m-1+delta, 1); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0'); }
        const openSet = new Set(['open','open-inactive','open-onorder','open-postponed','']);
        const isOpenStatus = (s)=> openSet.has(s);
        // collect all booking months for selector
        const allBookingMonthsSet = new Set();
        parsed.forEach(r=>{ let bd=parseBookingDate(r.BookingDate); if(bd) allBookingMonthsSet.add(fmtYM(bd)); });
        const allBookingMonths = [...allBookingMonthsSet].sort();
        const bookingMonth = /^\d{4}-(0[1-9]|1[0-2])$/;
        const latestDataMonth = allBookingMonths.at(-1) || new Date().toISOString().slice(0,7);
        const selectedMonth = bookingMonth.test(req.query.month || '') ? String(req.query.month) : latestDataMonth;
        const rangeStart = req.query.preset === 'latest' ? selectedMonth :
            bookingMonth.test(req.query.from || '') && req.query.from <= selectedMonth ? String(req.query.from) : '';
        const cohort = rangeStart ? parsed.filter(row => {
            const booked = parseBookingDate(row.BookingDate);
            const month = booked ? fmtYM(booked) : '';
            return month >= rangeStart && month <= selectedMonth;
        }) : parsed;
        // helpers to compute pipeline for a given month (snapshot as-of-now, matching screenshot: pool = pending from before + new)
        function computePipeline(ym){
            const me = monthEndDate(ym);
            let newBookings=0, brought=0, delivered=0, billed=0, cancelled=0;
            // new = BookingDate in month
            parsed.forEach(r=>{
                const booked = parseBookingDate(r.BookingDate);
                if (booked && fmtYM(booked)===ym) newBookings++;
            });
            // brought = open bookings booked before month (still pending now)
            parsed.forEach(r=>{
                const booked = parseBookingDate(r.BookingDate);
                if (!booked || fmtYM(booked) >= ym) return;
                const s = normStatus(r.Status);
                if (isOpenStatus(s) || s==='') brought++;
            });
            const pool = brought + newBookings;
            let poolDelivered=0, poolBilled=0, poolCancelled=0, poolCarried=0;
            parsed.forEach(r=>{
                const booked = parseBookingDate(r.BookingDate);
                if (!booked || booked > me) return;
                const bym = fmtYM(booked);
                const s = normStatus(r.Status);
                let inPool=false;
                if (bym===ym) inPool=true;
                else if (bym < ym && (isOpenStatus(s) || s==='')) {
                    // pending from before and still open → was pending at start, so in pool
                    // check if still pending at month end? open bookings remain, so yes
                    inPool=true;
                } else if (bym < ym && s==='invoiced') {
                    // invoiced from before: is it considered part of pool? Screenshot separates invoiced (billed) from carried. Brought 139 is open only, not including invoiced. So invoiced from before should NOT be in brought. Therefore invoiced from before is not in pool.
                    inPool=false;
                } else if (bym < ym && (s==='delivered' || s==='cancelled')) {
                    // delivered/cancelled from before were not pending at start, so not in pool
                    inPool=false;
                }
                if (!inPool) return;
                if (s==='delivered') poolDelivered++;
                else if (s==='invoiced') poolBilled++;
                else if (s==='cancelled') poolCancelled++;
                else poolCarried++;
            });
            // New bookings split for reference (should match pool totals when brought has no delivered/billed/cancelled)
            const pct = (v)=> pool ? Math.round((v/pool)*100) : 0;
            return { month: ym, pendingBroughtForward: brought, newBookings, pool, delivered: poolDelivered, billed: poolBilled, cancelled: poolCancelled, carriedForward: poolCarried, pctDelivered: pct(poolDelivered), pctBilled: pct(poolBilled), pctCancelled: pct(poolCancelled), pctCarried: pct(poolCarried) };
        }
        const pipeline = computePipeline(selectedMonth);
        const trend = [];
        const trendStart = rangeStart || addMonths(selectedMonth, -10);
        if (trendStart < addMonths(selectedMonth, -120)) return res.status(400).json({error:'Choose a booking period of 10 years or less.'});
        for (let ym = trendStart; ym <= selectedMonth; ym = addMonths(ym, 1)) {
            let pl=computePipeline(ym);
            trend.push({ month: ym, label: ym.slice(2), pool: pl.pool, delivered: pl.delivered, billed: pl.billed, cancelled: pl.cancelled, backlog: pl.carriedForward, newBookings: pl.newBookings, brought: pl.pendingBroughtForward });
            if (ym === selectedMonth) break;
        }
        // Pending backlog — how old is it? (open only, as of selected month end)
        const selMonthEnd = monthEndDate(selectedMonth);
        const selMonthEndMs = selMonthEnd.getTime();
        const bucketsDef = [
            { label:'0-30 Days', min:0, max:30, risk:'normal', color:'#16A34A' },
            { label:'31-60 Days', min:31, max:60, risk:'monitor', color:'#16A34A' },
            { label:'61-90 Days', min:61, max:90, risk:'attention', color:'#EAB308' },
            { label:'91-120 Days', min:91, max:120, risk:'high', color:'#F97316' },
            { label:'121-180 Days', min:121, max:180, risk:'critical', color:'#DC2626' },
            { label:'180+ Days', min:181, max:Infinity, risk:'extreme', color:'#DC2626' }
        ];
        let openRows = [];
        parsed.forEach(r=>{
            const s=normStatus(r.Status);
            if (!isOpenStatus(s) && s!=='') return;
            const bd=parseBookingDate(r.BookingDate);
            if (!bd || bd > selMonthEnd) return;
            // ensure still pending at month end (not delivered/cancelled before month end) — open statuses are pending by definition
            const age=Math.floor((selMonthEndMs - bd.getTime())/86400000);
            if (age<0) return;
            const bkt=bucketsDef.find(b=> age>=b.min && age<=b.max) || bucketsDef[5];
            openRows.push({ bookingNumber: String(r['Booking Number']||'').trim(), customer: String(r.CustomerName||'').trim(), phone: String(r.PhoneNo||'').trim(), model: String(r['Model Name']||'').trim(), family: String(r.Family||'').trim(), bookingDate: bd.toISOString().slice(0,10), ageDays: age, status: s||'open', rawStatus: String(r.Status||'').trim(), bucket: bkt.label });
        });
        const totalOpen = openRows.length;
        const buckets = bucketsDef.map(b=>{
            const cnt=openRows.filter(r=>r.bucket===b.label).length;
            return { label:b.label, risk:b.risk, color:b.color, count:cnt, pct: totalOpen ? Math.round(cnt/totalOpen*1000)/10 : 0 };
        });
        const extreme = openRows.filter(r=>r.ageDays>180).length;
        const pctExtreme = totalOpen ? Math.round(extreme/totalOpen*100) : 0;
        // Range-based performance uses bookings created in the selected months.
        const familyMap={};
        cohort.forEach(r=>{
            const fam=String(r.Family||'').trim(); if(!fam) return;
            if(!familyMap[fam]) familyMap[fam]={ bookings:0, delivered:0, pending:0, cancelled:0, days:[] };
            familyMap[fam].bookings++;
            const s=normStatus(r.Status);
            if(s==='delivered'){ familyMap[fam].delivered++; let bd=parseBookingDate(r.BookingDate), dd=parseBookingDate(r.DeliveryDate); if(bd&&dd&&dd>bd) familyMap[fam].days.push(Math.round((dd-bd)/86400000)); }
            else if(s==='cancelled') familyMap[fam].cancelled++;
            else familyMap[fam].pending++;
        });
        const slowestModels = Object.entries(familyMap).map(([fam,v])=>({
            family:fam, bookings:v.bookings, delivered:v.delivered, pending:v.pending, cancelled:v.cancelled,
            avgDays: v.days.length ? Math.round(v.days.reduce((a,b)=>a+b,0)/v.days.length) : 0,
            medianDays: v.days.length ? (()=>{ const s=[...v.days].sort((a,b)=>a-b); const m=Math.floor(s.length/2); return s.length%2? s[m] : Math.round((s[m-1]+s[m])/2); })() : 0
        })).sort((a,b)=> b.bookings - a.bookings);
        // Which lead source actually converts
        const srcMap={};
        cohort.forEach(r=>{
            const src=String(r.PrimaryEnquirySource||'').trim() || 'Unknown';
            if(!srcMap[src]) srcMap[src]={ bookings:0, delivered:0, cancelled:0, pending:0 };
            srcMap[src].bookings++;
            const s=normStatus(r.Status);
            if(s==='delivered') srcMap[src].delivered++;
            else if(s==='cancelled') srcMap[src].cancelled++;
            else srcMap[src].pending++;
        });
        const leadSource = Object.entries(srcMap).map(([k,v])=>({
            source:k, bookings:v.bookings, delivered:v.delivered, cancelled:v.cancelled, pending:v.pending,
            pct: cohort.length ? Math.round(v.bookings/cohort.length*100) : 0,
            conversion: v.bookings ? Math.round(v.delivered/v.bookings*100) : 0
        })).sort((a,b)=> b.bookings - a.bookings);
        // Booked vs delivered vs cancelled by module (Family) — for 100% stacked
        const byModule = slowestModels.map(m=>({
            module:m.family, bookings:m.bookings,
            pctDelivered: m.bookings ? Math.round(m.delivered/m.bookings*100) : 0,
            pctCancelled: m.bookings ? Math.round(m.cancelled/m.bookings*100) : 0,
            pctPending: m.bookings ? 100 - Math.round(m.delivered/m.bookings*100) - Math.round(m.cancelled/m.bookings*100) : 0,
            delivered:m.delivered, cancelled:m.cancelled, pending:m.pending
        }));
        // Call list — pending bookings oldest first (open only, sorted by BookingDate asc)
        const callList = openRows.slice().sort((a,b)=> a.bookingDate.localeCompare(b.bookingDate) || a.ageDays - b.ageDays).map(r=>({
            bookingNumber: r.bookingNumber, customer: r.customer, phone: r.phone, model: r.model, family: r.family, bookingDate: r.bookingDate, ageDays: r.ageDays, status: r.rawStatus || r.status, bucket: r.bucket
        }));
        // Enrich meta
        res.json({
            meta: { selectedMonth, monthsAvailable:allBookingMonths, latestDataMonth, totalRows:cohort.length, filename: rows[0].filename||'' },
            pipeline, trend, pendingBacklog: { totalOpen, buckets, extreme, pctExtreme, analysisDate: selMonthEnd.toISOString().slice(0,10) },
            slowestModels, leadSource, byModule, callList
        });
    } catch(e){ res.status(500).json({ error: e.message }); }
});

// ── Mindmap builder API ──────────────────────────────
function mmCurrentUser(req) {
    return req.auth ? String(req.auth.email || '') : '';
}

function nodeFromRow(r) {
    return { id: r.id, parentKey: r.parent_key, key: r.node_key, label: r.label, type: r.node_type, note: r.note, metric: r.metric || 'auto', position: r.position };
}

function doomedToArr(set) { const out = []; set.forEach(v => out.push(v)); return out; }

// Fixed P&L hierarchy for the mindmap builder (read-only dashboard).
// Right side: Sales, Direct Income, Indirect Income.
// Left side: Purchase, Indirect Expenses. Bottom: Income Statement.
const MM_SEED = [
    { k: 'legacy-automotive', label: 'Legacy Automotive', parent: '', type: 'root', pos: 0 },
    { k: 'sales', label: 'Sales', parent: 'legacy-automotive', type: 'seed', pos: 1 },
    { k: 'direct-income', label: 'Direct Income', parent: 'legacy-automotive', type: 'seed', pos: 2 },
    { k: 'indirect-income', label: 'Indirect Income', parent: 'legacy-automotive', type: 'seed', pos: 3 },
    { k: 'purchase', label: 'Purchase', parent: 'legacy-automotive', type: 'seed', pos: 4 },
    { k: 'indirect-expenses', label: 'Indirect Expenses', parent: 'legacy-automotive', type: 'seed', pos: 5 },
    { k: 'income-statement', label: 'Income Statement', parent: 'legacy-automotive', type: 'seed', pos: 6 }
];
const MM_SEED_VERSION = 'v3';

async function seedMindmapIfNeeded(p) {
    // Fixed read-only map: on version mismatch, replace the whole structure.
    const [[v]] = await p.query(`SELECT value FROM config WHERE name = 'mm_seed_version'`);
    const [[root]] = await p.query(`SELECT node_key FROM mindmap_nodes WHERE node_key = 'legacy-automotive' LIMIT 1`);
    if (v && v.value === MM_SEED_VERSION && root) return;
    await p.query(`DELETE FROM mindmap_nodes`);
    for (const s of MM_SEED) {
        await p.query(
            `INSERT INTO mindmap_nodes (parent_key, node_key, label, node_type, position, created_by)
             VALUES (?, ?, ?, ?, ?, '')`,
            [s.parent, s.k, s.label, s.type, s.pos]);
    }
    await p.query(`INSERT INTO config (name, value) VALUES ('mm_seed_version', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)`, [MM_SEED_VERSION]);
}

app.get('/api/mindmap', async (req, res) => {
    let p = await getPool();
    if (!p) return res.json({ error: 'No database', nodes: [] });
    try {
        await seedMindmapIfNeeded(p);
        const [rows] = await p.query('SELECT * FROM mindmap_nodes ORDER BY position ASC, id ASC');
        res.json({ nodes: rows.map(nodeFromRow) });
    } catch (e) { res.status(500).json({ error: e.message, nodes: [] }); }
});

app.post('/api/mindmap/node', async (req, res) => {
    let p = await getPool();
    if (!p) return res.status(500).json({ error: 'No database' });
    const label = String(req.body.label || '').trim();
    if (!label) return res.status(400).json({ error: 'Label required' });
    const parentKey = String(req.body.parentKey || '');
    const type = String(req.body.type || 'user');
    const note = req.body.note != null ? String(req.body.note) : '';
    const key = 'u_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
    try {
        // position: append after last sibling
        const [mx] = await p.query('SELECT COALESCE(MAX(position),0)+1 AS np FROM mindmap_nodes WHERE parent_key = ?', [parentKey]);
        const pos = req.body.position != null ? req.body.position : mx[0].np;
        const [r] = await p.query(
            'INSERT INTO mindmap_nodes (parent_key, node_key, label, node_type, note, position, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [parentKey, key, label, type, note, pos, mmCurrentUser(req)]);
        res.json({ ok: true, node: { id: r.insertId, parentKey, key, label, type, note, position: pos } });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/mindmap/node', async (req, res) => {
    let p = await getPool();
    if (!p) return res.status(500).json({ error: 'No database' });
    const nodeKey = String(req.body.key || '');
    if (!nodeKey) return res.status(400).json({ error: 'key required' });
    try {
        if (typeof req.body.note === 'string') {
            await p.query('UPDATE mindmap_nodes SET note = ? WHERE node_key = ?', [req.body.note, nodeKey]);
            if (typeof req.body.metric === 'string') {
                const m = ['auto','pct-parent','delta','hide'].includes(req.body.metric) ? req.body.metric : 'auto';
                await p.query('UPDATE mindmap_nodes SET metric = ? WHERE node_key = ?', [m, nodeKey]);
            }
            return res.json({ ok: true });
        }
        if (typeof req.body.metric === 'string') {
            const m = ['auto','pct-parent','delta','hide'].includes(req.body.metric) ? req.body.metric : 'auto';
            await p.query('UPDATE mindmap_nodes SET metric = ? WHERE node_key = ?', [m, nodeKey]);
            return res.json({ ok: true });
        }
        if (typeof req.body.label === 'string' && String(req.body.label).trim()) {
            await p.query('UPDATE mindmap_nodes SET label = ? WHERE node_key = ?', [String(req.body.label).trim(), nodeKey]);
            return res.json({ ok: true });
        }
        return res.status(400).json({ error: 'Nothing to update' });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Mindmap: live amounts + drilldown tables for the fixed P&L map ──
// Computes the 6 category cards (Sales, Direct Income, Indirect Income,
// Purchase, Indirect Expenses, Income Statement) over the loaded period,
// plus the row-level tables each popup shows when a card is clicked.
app.get('/api/mindmap/amounts', async (req, res) => {
    let p = await getPool();
    if (!p) return res.json({ error: 'No database', amounts: {}, tables: {} });
    try {
        const q = quote;
        let pf = req.query.from || null;
        let to = req.query.to || null;

        const [[lastD]] = await p.query("SELECT MAX(v.date) d FROM trn_voucher v");
        if (!pf) {
            const [cfgRes] = await p.query("SELECT value FROM config WHERE name = 'Period From'");
            pf = (cfgRes[0] && cfgRes[0].value) || '2025-04-01';
        }
        if (!to) {
            to = new Date().toISOString().slice(0, 10);
            if (lastD && lastD.d) { const d = lastD.d instanceof Date ? lastD.d : new Date(lastD.d); if (!isNaN(d)) to = d.toISOString().slice(0, 10); }
        }

        const dateClause = ' AND v.date>=' + q(pf) + ' AND v.date<=' + q(to);
        const exB4 = 'a.ledger NOT LIKE \'%CGST%\' AND a.ledger NOT LIKE \'%SGST%\' AND a.ledger NOT LIKE \'%IGST%\' AND ';
        const excl = exB4.replace(/ AND $/, '');
        const rnd = x => Math.round((Number(x) || 0) * 100) / 100;
        const tot = async (sql) => { const r = await query(sql); return +(r.data[0]?.val || 0); };
        const ledgerRows = async (parent, sign) => query(
            "SELECT a.ledger particulars, ROUND(" + sign + "SUM(a.amount),2) amount " +
            "FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name " +
            "WHERE l.parent=" + q(parent) + " AND " + excl + " AND v.date>=" + q(pf) + " AND v.date<=" + q(to) +
            " GROUP BY a.ledger HAVING amount != 0 ORDER BY amount DESC");

        // ── card totals ──
        const salesTot = await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND " + excl + " AND l.parent IN (SELECT name FROM mst_group WHERE primary_group='Sales Accounts' UNION SELECT 'Accessories Sales')" + dateClause);
        const directTot = await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE " + exB4 + "l.parent='Direct Incomes'" + dateClause);
        const indirectIncTot = await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE " + exB4 + "l.parent='Indirect Incomes'" + dateClause);
        const purchTot = await tot("SELECT ROUND(-SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE " + exB4 + "l.parent IN (SELECT name FROM mst_group WHERE primary_group='Purchase Accounts')" + dateClause);

        const baseOpen = async (grp) => {
            let gc = '';
            if (grp === 'Vehicles') gc = " AND (sg.parent='Vehicles' OR sg.name='Vehicles')";
            else if (grp === 'Accessories') gc = " AND (sg.parent='Accessories' OR sg.name='Accessories')";
            const r = await query("SELECT ROUND(COALESCE(-SUM(COALESCE(i.opening_value,0)),0),2) os FROM mst_stock_item i LEFT JOIN mst_stock_group sg ON i.parent=sg.name WHERE (sg.parent IN ('Accessories','Vehicles') OR sg.name IN ('Accessories','Vehicles') OR COALESCE(i.parent,'')='')" + gc);
            return +(r.data[0]?.os || 0);
        };
        const openTot = await baseOpen('');
        const closeTot = rnd(openTot + (await computeStockWA(pf, to, 'cs', '')).total);
        const openVal = rnd(openTot + (await computeStockWA(pf, pf, 'os', '')).total);
        const gpTot = rnd(salesTot + directTot + closeTot - openVal - purchTot);
        const isNet = rnd(gpTot - indirectIncTot - await tot("SELECT ROUND(-SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE " + exB4 + "(l.parent='Indirect Expenses' OR l.parent IN ('Other Expenses','Office Expense','Rent Expense','Showroom Expenses','Workshop Expense','Electricity Expenses','Bank Charges','Finance Cost','Professional Fees','Salary A/c','Transport Charges','Shop 11','Shop 12','Shop 13','Workshop Rent'))" + dateClause));

        // ── drilldown tables ──
        // Sales rows: Vehicle / Accessories / Welcome Kit (+ spares for completeness)
        const sRows = [
            { label: 'Total Sales - Vehicle', amount: rnd(await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND " + excl + " AND l.parent='Sales Accounts' AND a.ledger='Motorcycle Sales'" + dateClause)) },
            { label: 'Total Sales - Accessories', amount: rnd(await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND " + excl + " AND ((l.parent='Sales Accounts' AND a.ledger='Accessories Sales') OR l.parent='Accessories Sales')" + dateClause)) },
            { label: 'Welcome Kit Sales', amount: rnd(await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND " + excl + " AND l.parent='Sales Accounts' AND a.ledger='Welcome Kit Sales'" + dateClause)) },
            { label: 'Spares Sales (Workshop)', amount: rnd(await tot("SELECT ROUND(SUM(a.amount),2) val FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type IN (SELECT name FROM mst_vouchertype WHERE parent='Sales' OR name='Sales') AND a.amount>0 OR v.voucher_type='Credit Note' AND a.amount<0) AND " + excl + " AND l.parent='Spares Sales'" + dateClause)) }
        ];
        const salesRowsTotal = rnd(sRows.reduce((s, r) => s + r.amount, 0));

        // Purchase rows (ledgers under Purchase Accounts, spares merged)
        const purR = await ledgerRows('Purchase Accounts', '-');
        const purchLedgerMap = {
            'Motorcycle Purchases': 'Vehicle Purchase',
            'Accessories Purchase': 'Accessories Purchase',
            'Welcome Kit Purchases': 'Welcome Kit Purchase',
            'Spare Parts Purchases': 'Spare Parts Purchase',
            'Spare Parts Purchases 5%': 'Spare Parts Purchase'
        };
        const purchRows = [];
        (purR.data || []).forEach(r => {
            const label = purchLedgerMap[r.particulars] || r.particulars;
            const existing = purchRows.find(x => x.label === label);
            if (existing) existing.amount = rnd((Number(existing.amount) || 0) + (Number(r.amount) || 0));
            else purchRows.push({ label, amount: rnd(r.amount) });
        });

        // Indirect expenses rows (grouped exactly like /api/expenses)
        const rentGrps = "'Shop 11','Shop 12','Shop 13','Workshop Rent','Rent Expense'";
        const indBase = "l.parent IN (SELECT name FROM mst_group WHERE primary_group='Indirect Expenses')";
        const indGrpMap = "CASE WHEN l.parent IN (" + rentGrps + ") THEN 'Rent Expenses' ELSE l.parent END";
        const ieR = await query("SELECT " + indGrpMap + " particulars, ROUND(-SUM(a.amount),2) amount FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE " + indBase + " AND " + excl + " AND v.date>=" + q(pf) + " AND v.date<=" + q(to) + " GROUP BY 1 ORDER BY amount DESC");
        const indRows = (ieR.data || []).map(r2 => ({ label: r2.particulars, amount: rnd(r2.amount) }));
        const totalIndirect = rnd(indRows.reduce((s, r) => s + r.amount, 0));

        const totals = {
            sales: rnd(salesTot),
            'direct-income': rnd(directTot),
            'indirect-income': rnd(indirectIncTot),
            purchase: rnd(purchTot),
            'indirect-expenses': totalIndirect,
            'income-statement': isNet
        };
        const tables = {
            sales: { rows: sRows, total: rnd(sRows.reduce((s, r) => s + r.amount, 0)) },
            'direct-income': { rows: (await ledgerRows('Direct Incomes', '')).data.map(r => ({ label: r.particulars, amount: rnd(r.amount) })), total: rnd(directTot) },
            'indirect-income': { rows: (await ledgerRows('Indirect Incomes', '')).data.map(r => ({ label: r.particulars, amount: rnd(r.amount) })), total: rnd(indirectIncTot) },
            purchase: { rows: purchRows, total: rnd(purchTot) },
            'indirect-expenses': { rows: indRows, total: totalIndirect },
            'income-statement': {
                rows: [
                    { label: 'Total Sales', amount: rnd(salesTot) },
                    { label: 'Direct Income', amount: rnd(directTot) },
                    { label: 'Indirect Income', amount: rnd(indirectIncTot) },
                    { label: 'Total Income', amount: rnd(salesTot + directTot + indirectIncTot) },
                    { label: 'Less: Purchases', amount: rnd(purchTot) },
                    { label: 'Less: Indirect Expenses', amount: totalIndirect },
                    { label: 'Net Profit', amount: isNet, strong: true }
                ],
                total: isNet
            }
        };
        res.json({ amounts: totals, tables });
    } catch (e) { res.status(500).json({ error: e.message, amounts: {}, tables: {} }); }
});

// Reorder siblings and/or change the parent of a node.
// Body: { parentKey, keys:[...] }  -> reorder that parent's children
//   or: { key, parentKey, position, siblingKeys:[...] } -> move one node
app.put('/api/mindmap/reorder', async (req, res) => {
    let p = await getPool();
    if (!p) return res.status(500).json({ error: 'No database' });
    try {
        if (Array.isArray(req.body.keys) && req.body.parentKey != null) {
            const parentKey = String(req.body.parentKey);
            for (let i = 0; i < req.body.keys.length; i++) {
                await p.query('UPDATE mindmap_nodes SET parent_key = ?, position = ? WHERE node_key = ?', [parentKey, i + 1, String(req.body.keys[i])]);
            }
            return res.json({ ok: true });
        }
        if (req.body.key && req.body.parentKey != null && typeof req.body.position === 'number') {
            const key = String(req.body.key);
            const parentKey = String(req.body.parentKey);
            await p.query('UPDATE mindmap_nodes SET parent_key = ?, position = ? WHERE node_key = ?', [parentKey, req.body.position, key]);
            return res.json({ ok: true });
        }
        return res.status(400).json({ error: 'Malformed reorder payload' });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/mindmap/node/:id', async (req, res) => {
    let p = await getPool();
    if (!p) return res.status(500).json({ error: 'No database' });
    const id = req.params.id;
    try {
        // delete node + all descendants
        const [[target]] = await p.query('SELECT node_key, node_type FROM mindmap_nodes WHERE id = ?', [id]);
        if (!target) return res.status(404).json({ error: 'Node not found' });
        if (target.node_type === 'root') return res.status(400).json({ error: 'Cannot delete the root node' });
        const [all] = await p.query('SELECT node_key, parent_key FROM mindmap_nodes');
        const children = {};
        for (const r of all) (children[r.parent_key] = children[r.parent_key] || []).push(r.node_key);
        const doomed = new Set([target.node_key]);
        const stack = [target.node_key];
        while (stack.length) {
            const nk = stack.pop();
            for (const c of (children[nk] || [])) { if (!doomed.has(c)) { doomed.add(c); stack.push(c); } }
        }
        if (doomed.size) {
            const placeholders = doomed.size ? doomedToArr(doomed).map(() => '?').join(',') : '?';
            await p.query('DELETE FROM mindmap_nodes WHERE node_key IN (' + placeholders + ')', doomedToArr(doomed));
        }
        res.json({ ok: true, removed: doomed.size });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// SPA fallback — all unmatched routes serve indexHTML
app.get('/{*path}', (req, res) => { res.set('Cache-Control', 'no-cache, no-store, must-revalidate'); res.sendFile(path.join(__dirname, 'public', 'index.html')); });

if (!globalThis.__TALLY_WORKER_ENV) process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason);
});

if (!globalThis.__TALLY_WORKER_ENV) app.listen(Number(process.env.PORT) || 3001, localCompany ? '127.0.0.1' : undefined, async () => {
    const url = 'http://' + (localCompany ? '127.0.0.1' : 'localhost') + ':' + (Number(process.env.PORT) || 3001);
    console.log('Dashboard: ' + url);
    if (isCloudMode()) {
        const t = await testGmailConnection();
        console.log('[Gmail] connection test → ' + (t.ok ? 'OK' : 'FAIL: ' + t.error));
    }
    try {
        if (process.platform === 'win32') {
            execSync('cmd /c start "" "' + url + '"', { timeout: 5000, windowsHide: true });
        }
    } catch (e) { /* browser open failed, ignore */ }
});

export { app };
