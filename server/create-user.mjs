import mysql from 'mysql2/promise';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function findConfig() {
    let dirs = [__dirname, path.join(__dirname, '..'), process.cwd()];
    for (let d of dirs) {
        let f = path.join(d, 'config.json');
        if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    }
    return { database: {}, tally: {} };
}

function readConfig() {
    let cfg = findConfig();
    cfg.database = cfg.database || {};
    if (process.env.DB_HOST) cfg.database.server = process.env.DB_HOST;
    if (process.env.DB_PORT) cfg.database.port = parseInt(process.env.DB_PORT, 10) || cfg.database.port;
    if (process.env.DB_SCHEMA) cfg.database.schema = process.env.DB_SCHEMA;
    if (process.env.DB_USER) cfg.database.username = process.env.DB_USER;
    if (process.env.DB_PASSWORD) cfg.database.password = process.env.DB_PASSWORD;
    if (process.env.DB_SSL === '1' || /aivencloud\.com/i.test(String(process.env.DB_HOST || ''))) cfg.database.ssl = true;
    return cfg;
}

const AUTH_SQL = `
CREATE TABLE IF NOT EXISTS app_users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    name VARCHAR(128) DEFAULT '',
    role VARCHAR(20) NOT NULL DEFAULT 'client',
    is_active TINYINT(1) DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
)`;

async function main() {
    const args = process.argv.slice(2);
    const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
    const action = args.includes('--remove') ? 'remove' : (args.includes('--add') ? 'add' : 'list');
    const email = get('email', '');
    const name = get('name', '');
    const role = (get('role', 'client') || '').toLowerCase();
    const list = args.includes('--list');

    let cfg = readConfig().database;
    if (!cfg.server || !cfg.username || !cfg.password) {
        console.error('Missing DB config. Set DB_HOST/DB_PORT/DB_SCHEMA/DB_USER/DB_PASSWORD env vars or config.json.');
        process.exit(1);
    }
    let ssl = cfg.ssl ? { rejectUnauthorized: false } : undefined;
    const pool = mysql.createPool({
        host: cfg.server, port: cfg.port || 3306, database: cfg.schema,
        user: cfg.username, password: cfg.password, ssl,
        connectionLimit: 2, connectTimeout: 10000
    });
    try {
        await pool.query(AUTH_SQL);
        try {
            const [cols] = await pool.query(
                `SELECT COLUMN_NAME FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_users' AND COLUMN_NAME = 'role'`);
            if (!cols.length) await pool.query(`ALTER TABLE app_users ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'client'`);
        } catch {}
        if (list) {
            const [rows] = await pool.query('SELECT id, email, name, role, is_active, created_at FROM app_users ORDER BY id');
            console.table(rows.map(r => ({ id: r.id, email: r.email, name: r.name, role: r.role, active: r.is_active ? 'yes' : 'no' })));
            console.log(`Total: ${rows.length} allowlisted email(s)`);
            return;
        }
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
            console.error('Usage: node server/create-user.mjs --add --email user@example.com --name "Name" [--role superadmin|client]  |  --list  |  --remove --email user@example.com');
            process.exit(1);
        }
        const lower = email.toLowerCase();
        if (action === 'remove') {
            const [r] = await pool.query('DELETE FROM app_users WHERE email = ?', [lower]);
            console.log(r.affectedRows ? `Removed ${lower}` : `No user found with email ${lower}`);
        } else {
            const validRole = ['superadmin', 'client'].includes(role) ? role : 'client';
            const [r] = await pool.query(
                'INSERT INTO app_users (email, name, role, is_active) VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE name = VALUES(name), role = VALUES(role), is_active = 1',
                [lower, name, validRole]);
            console.log(r.insertId ? `Added ${lower} to the login allowlist (role: ${validRole}).` : `${lower} already allowlisted (name/role updated).`);
        }
    } catch (e) {
        console.error('Error:', e.message);
        process.exit(1);
    } finally {
        await pool.end();
    }
}

main();
