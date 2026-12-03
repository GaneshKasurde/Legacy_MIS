import { writeFileSync, existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CREDS_FILE = path.join(__dirname, 'kinde-m2m.json');

function loadCreds() {
    if (!existsSync(CREDS_FILE)) return null;
    return JSON.parse(readFileSync(CREDS_FILE, 'utf8'));
}

function saveCreds(creds) {
    writeFileSync(CREDS_FILE, JSON.stringify(creds, null, 2));
}

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };

async function getManagementToken(creds) {
    const domain = String(creds.domain || '').replace(/\/+$/, '');
    const body = new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        audience: domain + '/api',
        grant_type: 'client_credentials'
    });
    const r = await fetch(domain + '/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
    });
    const j = await r.json();
    if (!r.ok) throw new Error('Token error ' + r.status + ': ' + JSON.stringify(j));
    return j.access_token;
}

async function api(domain, token, path, method, body) {
    const r = await fetch(String(domain).replace(/\/+$/, '') + path, {
        method,
        headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined
    });
    let j = null;
    const text = await r.text();
    try { j = JSON.parse(text); } catch {}
    if (!r.ok) throw new Error('API ' + r.status + ' ' + path + ': ' + text.slice(0, 500));
    return j;
}

async function main() {
    let creds = loadCreds();
    if (creds && args.includes('--reconfig')) creds = null;

    if (!creds) {
        // Reuse from env if present
        const envDomain = process.env.KINDE_DOMAIN;
        const envId = process.env.M2M_CLIENT_ID;
        const envSecret = process.env.M2M_CLIENT_SECRET;
        if (envDomain && envId && envSecret) {
            creds = { domain: envDomain, clientId: envId, clientSecret: envSecret };
            saveCreds(creds);
        } else {
            console.log('No M2M credentials found. Run: node server/kinde-add-users.mjs --configure');
            return;
        }
    }

    const action = args.includes('--configure') ? 'configure'
        : args.includes('--create') ? 'create'
        : args.includes('--check') ? 'check' : 'help';

    if (action === 'configure') {
        const domain = get('domain');
        const clientId = get('clientId');
        const clientSecret = get('clientSecret');
        if (!domain || !clientId || !clientSecret) {
            console.error('Usage: node server/kinde-add-users.mjs --configure --domain https://legacy.kinde.com --clientId <M2M_ID> --clientSecret <M2M_SECRET>');
            return;
        }
        saveCreds({ domain, clientId, clientSecret });
        console.log('Saved M2M credentials to ' + CREDS_FILE);
        return;
    }

    if (action === 'help') {
        console.log('Usage:');
        console.log('  node server/kinde-add-users.mjs --configure --domain <DOMAIN> --clientId <ID> --clientSecret <SECRET>');
        console.log('  node server/kinde-add-users.mjs --check --email a@b.com');
        console.log('  node server/kinde-add-users.mjs --create --email a@b.com --name "A B"');
        return;
    }

    const domain = creds.domain;
    const token = await getManagementToken(creds);
    const email = (get('email') || '').toLowerCase();
    const name = get('name', '');

    if (action === 'check') {
        if (!email) { console.error('--email required'); return; }
        const users = await api(domain, token, '/api/v1/users?email=' + encodeURIComponent(email), 'GET', null);
        const list = (users && users.users) || [];
        if (!list.length) {
            console.log('NOT FOUND in Kinde: ' + email);
        } else {
            console.log('FOUND in Kinde: ' + email);
            console.log(JSON.stringify(list.map(u => ({ id: u.id, email: u.email, first: u.first_name, last: u.last_name })), null, 2));
        }
        return;
    }

    if (action === 'create') {
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { console.error('Valid --email required'); return; }
        // Check existing first
        const existing = await api(domain, token, '/api/v1/users?email=' + encodeURIComponent(email), 'GET', null);
        const list = (existing && existing.users) || [];
        if (list.length) {
            console.log('Already exists in Kinde: ' + email + ' (id=' + list[0].id + ')');
            return;
        }
        const [given, ...rest] = name.split(' ');
        const profile = { email };
        if (name) { profile.given_name = given; profile.family_name = rest.join(' '); }
        const created = await api(domain, token, '/api/v1/user', 'POST', {
            profile,
            identities: [{ type: 'email', details: { email } }]
        });
        console.log('CREATED in Kinde: ' + email + ' (id=' + (created.id || created.user?.id || '?') + ')');
        return;
    }
}

main().catch(e => { console.error('Error:', e.message); process.exit(1); });
