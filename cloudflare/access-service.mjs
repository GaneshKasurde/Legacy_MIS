import { OWNER_EMAIL, REPORT_PAGES, EXPORT_FORMATS, normalizeEmail, cleanPermissions, canExport, sameOrigin } from './access-rules.mjs';

const prefix = 'legacy_automotive__';
const T = (name) => `"${prefix}${name}"`;
const emptyPermissions = () => ({ enabled: false, formats: [], pages: [] });
const emptyVoucherAccess = () => ({ enabled: false });
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const now = () => new Date().toISOString();

async function all(db, sql, ...values) { return (await db.prepare(sql).bind(...values).all()).results || []; }
async function first(db, sql, ...values) { return db.prepare(sql).bind(...values).first(); }
async function run(db, sql, ...values) { return db.prepare(sql).bind(...values).run(); }

export async function migrateAccess(db, ownerEmail = OWNER_EMAIL) {
  const owner = normalizeEmail(ownerEmail);
  if (!owner) throw new Error('Owner email is not configured.');
  await db.exec(`CREATE TABLE IF NOT EXISTS ${T('app_users')} (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'viewer', is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS ${T('app_export_permissions')} (email TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, formats_json TEXT NOT NULL DEFAULT '[]', pages_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS ${T('app_voucher_permissions')} (email TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS ${T('app_access_sessions')} (email TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, browser TEXT NOT NULL DEFAULT '', os TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', signed_in_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ${T('app_device_limits')} (email TEXT PRIMARY KEY, device_limit INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS ${T('app_access_device_sessions')} (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, browser TEXT NOT NULL DEFAULT '', os TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', signed_in_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS "idx_access_device_sessions_email" ON ${T('app_access_device_sessions')} (email,expires_at);
CREATE TABLE IF NOT EXISTS ${T('app_access_audit')} (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor_email TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, target_email TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'server', detail TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS "idx_access_audit_at" ON ${T('app_access_audit')} (at DESC);
CREATE TABLE IF NOT EXISTS ${T('app_access_session_barrier')} (email TEXT PRIMARY KEY, issued_after INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ${T('app_access_policy_lock')} (key TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TEXT NOT NULL);`);
  await run(db, `INSERT OR IGNORE INTO ${T('app_users')} (email,name,role,is_active) VALUES (?,?,?,1)`, owner, 'Admin', 'admin');
  await run(db, `UPDATE ${T('app_users')} SET role='admin',is_active=1 WHERE email=? AND (role<>'admin' OR is_active<>1)`, owner);
  await run(db, `INSERT OR IGNORE INTO ${T('app_export_permissions')} (email,enabled,formats_json,pages_json) VALUES (?,1,?,?)`, owner, JSON.stringify(EXPORT_FORMATS), JSON.stringify(REPORT_PAGES));
  await run(db, `INSERT OR IGNORE INTO ${T('app_voucher_permissions')} (email,enabled) VALUES (?,1)`, owner);
  // Preserve the one-device behaviour for existing users while allowing a
  // per-user limit to be changed later from Settings.
  await run(db, `INSERT OR IGNORE INTO ${T('app_device_limits')} (email,device_limit) SELECT email,1 FROM ${T('app_users')}`);
  await run(db, `INSERT OR IGNORE INTO ${T('app_access_device_sessions')} (token_hash,email,browser,os,ip,country,signed_in_at,last_seen_at,expires_at) SELECT token_hash,email,browser,os,ip,country,signed_in_at,last_seen_at,expires_at FROM ${T('app_access_sessions')}`);
  // Existing client accounts could export Excel before this access system.
  // Preserve that capability; accounts added later receive an explicit disabled row.
  const existing = await all(db, `SELECT email FROM ${T('app_users')} WHERE email<>?`, owner);
  for (const row of existing) {
    await run(db, `INSERT OR IGNORE INTO ${T('app_export_permissions')} (email,enabled,formats_json,pages_json) VALUES (?,1,?,?)`, row.email, JSON.stringify(['excel']), JSON.stringify(REPORT_PAGES));
  }
}

async function getDeviceLimit(db, email) {
  const row = await first(db, `SELECT device_limit FROM ${T('app_device_limits')} WHERE email=?`, email);
  return Math.max(1, Math.min(5, Number(row?.device_limit) || 1));
}

export async function audit(db, actor, action, target = '', detail = '', source = 'server') {
  await run(db, `INSERT INTO ${T('app_access_audit')} (at,actor_email,action,target_email,source,detail) VALUES (?,?,?,?,?,?)`, now(), actor || '', action, target || '', source, detail || '');
}

export async function getUser(db, email, ownerEmail = OWNER_EMAIL) {
  const address = normalizeEmail(email);
  if (!address) return null;
  const row = await first(db, `SELECT email,name,role,is_active FROM ${T('app_users')} WHERE email=?`, address);
  if (!row) return null;
  return { ...row, role: address === ownerEmail || ['admin','owner','superadmin'].includes(row.role) ? 'admin' : 'viewer', protected: address === ownerEmail, is_active: !!row.is_active };
}

export async function getPermissions(db, email, ownerEmail = OWNER_EMAIL) {
  if (email === ownerEmail) return { enabled: true, formats: [...EXPORT_FORMATS], pages: [...REPORT_PAGES] };
  const row = await first(db, `SELECT enabled,formats_json,pages_json FROM ${T('app_export_permissions')} WHERE email=?`, email);
  if (!row) return emptyPermissions();
  try { return cleanPermissions({ enabled: !!row.enabled, formats: JSON.parse(row.formats_json), pages: JSON.parse(row.pages_json) }); }
  catch { return emptyPermissions(); }
}

export async function getVoucherAccess(db, email, ownerEmail = OWNER_EMAIL) {
  const address = normalizeEmail(email);
  if (!address) return emptyVoucherAccess();
  const user = await getUser(db, address, ownerEmail);
  if (!user?.is_active) return emptyVoucherAccess();
  if (user.role === 'admin' || address === ownerEmail) return { enabled: true };
  const row = await first(db, `SELECT enabled FROM ${T('app_voucher_permissions')} WHERE email=?`, address);
  return { enabled: !!row?.enabled };
}

export async function authorizeVoucherDetails(db, email, ownerEmail = OWNER_EMAIL) {
  return (await getVoucherAccess(db, email, ownerEmail)).enabled;
}

export async function authorizeExport(db, email, format, page, ownerEmail = OWNER_EMAIL) {
  const allowed = canExport(await getPermissions(db, email, ownerEmail), format, page);
  await audit(db, email, allowed ? 'export_authorized' : 'export_denied', page, format);
  return allowed;
}

export async function listUsers(db, ownerEmail = OWNER_EMAIL) {
  const rows = await all(db, `SELECT email,name,role,is_active FROM ${T('app_users')} ORDER BY email`);
  return Promise.all(rows.map(async (row) => ({
    email: row.email, name: row.name || '', role: row.email === ownerEmail || ['admin','owner','superadmin'].includes(row.role) ? 'admin' : 'viewer', protected: row.email === ownerEmail,
    status: row.is_active ? 'active' : 'revoked', permissions: await getPermissions(db, row.email, ownerEmail), voucherAccess: await getVoucherAccess(db, row.email, ownerEmail),
    deviceLimit: await getDeviceLimit(db, row.email), activeDevices: Number((await first(db, `SELECT COUNT(*) n FROM ${T('app_access_device_sessions')} WHERE email=? AND expires_at>?`, row.email, now()))?.n || 0),
  })));
}

async function hashSession(token) {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
}

function cookieValue(request, key) {
  const match = request.headers.get('cookie')?.match(new RegExp(`(?:^|;\\s*)${key}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : '';
}

// Static files (JavaScript, CSS, images, etc.) are authenticated by
// Cloudflare Access too, but they are not a person signing in on another
// device.  The Worker passes `trackDevice: false` for those requests so a
// page load cannot accidentally fill the user's device allowance before the
// browser has received the application session cookie.
export async function claimAccessSession(request, db, identity, ownerEmail = OWNER_EMAIL, { trackDevice = true } = {}) {
  const email = normalizeEmail(identity.email);
  const user = await getUser(db, email, ownerEmail);
  if (!user?.is_active) {
    await audit(db, email, 'access_denied', email);
    return { error: json({ error: 'This account is not approved.' }, 403) };
  }
  const barrier = await first(db, `SELECT issued_after FROM ${T('app_access_session_barrier')} WHERE email=?`, email);
  if (barrier && Number(identity.iat || 0) <= Number(barrier.issued_after)) {
    return { error: json({ error: 'This session was revoked. Sign out of Cloudflare Access and sign in again.' }, 403) };
  }
  if (!trackDevice) return { user };
  const existingCookie = cookieValue(request, 'tally_access_session');
  const tokenHash = existingCookie ? await hashSession(existingCookie) : '';
  const expiry = new Date(Math.min(Number(identity.exp || 0) * 1000, Date.now() + 7 * 86400000)).toISOString();
  await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE expires_at<=?`, now());
  let current = tokenHash ? await first(db, `SELECT token_hash,last_seen_at,expires_at FROM ${T('app_access_device_sessions')} WHERE email=? AND token_hash=?`, email, tokenHash) : null;
  if (current) {
    if (Date.now() - Date.parse(current.last_seen_at) > 60000) {
      await run(db, `UPDATE ${T('app_access_device_sessions')} SET last_seen_at=?,expires_at=? WHERE email=? AND token_hash=?`, now(), expiry, email, tokenHash);
    }
    return { user };
  }
  // There is no live D1 session for this otherwise-valid Cloudflare Access
  // identity. Do not reject a stale application cookie: replace it below.
  const token = crypto.randomUUID() + crypto.randomUUID();
  const hash = await hashSession(token);
  const ua = request.headers.get('user-agent') || '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Unknown browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
  const limit = await getDeviceLimit(db, email);
  await run(db, `INSERT INTO ${T('app_access_device_sessions')} (token_hash,email,browser,os,ip,country,signed_in_at,last_seen_at,expires_at) SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM ${T('app_access_device_sessions')} WHERE email=? AND expires_at>?)<?`, hash, email, browser, os, request.headers.get('cf-connecting-ip') || '', request.headers.get('cf-ipcountry') || '', now(), now(), expiry, email, now(), limit);
  const claim = await first(db, `SELECT token_hash FROM ${T('app_access_device_sessions')} WHERE token_hash=?`, hash);
  if (claim?.token_hash !== hash) {
    await audit(db, email, 'additional_session_blocked', email);
    const activeDevices = Number((await first(db, `SELECT COUNT(*) n FROM ${T('app_access_device_sessions')} WHERE email=? AND expires_at>?`, email, now()))?.n || 0);
    return { error: json({
      error: `Device limit reached (${limit}). Sign out of an existing device or contact an admin.`,
      code: 'device_limit_reached',
      deviceLimit: limit,
      activeDevices,
    }, 409) };
  }
  await audit(db, email, 'session_created', email);
  return { user, cookie: `tally_access_session=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800` };
}

async function syncPolicy(db, env, actor) {
  if (env.LOCAL_ACCESS) return {ok:true,localOnly:true};
  const account = env.CF_ACCOUNT_ID, app = env.CF_ACCESS_APP_ID, policy = env.CF_ACCESS_POLICY_ID;
  const token = env.CF_ACCESS_API_TOKEN;
  if (!account || !app || !policy || !token) {
    await audit(db, actor, 'policy_update_unavailable');
    return { ok: false, warning: 'Cloudflare policy credentials are not configured. Application access is enforced, but the Cloudflare sign-in list needs a manual update.' };
  }
  const holder = crypto.randomUUID();
  const lockUntil = new Date(Date.now() + 120000).toISOString();
  let acquired = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    await run(db, `DELETE FROM ${T('app_access_policy_lock')} WHERE key='policy' AND expires_at<?`, now());
    await run(db, `INSERT OR IGNORE INTO ${T('app_access_policy_lock')} (key,holder,expires_at) VALUES ('policy',?,?)`, holder, lockUntil);
    const lock = await first(db, `SELECT holder FROM ${T('app_access_policy_lock')} WHERE key='policy'`);
    if (lock?.holder === holder) { acquired = true; break; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (!acquired) return { ok: false, warning: 'Another access change is in progress. Retry the policy update shortly.' };
  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/access/apps/${encodeURIComponent(app)}/policies/${encodeURIComponent(policy)}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const read = await fetch(url, { headers });
    if (!read.ok) throw new Error(`Cloudflare policy read failed (${read.status}).`);
    const current = (await read.json()).result;
    if (!current || !Array.isArray(current.include)) throw new Error('Cloudflare policy response was invalid.');
    const active = await all(db, `SELECT email FROM ${T('app_users')} WHERE is_active=1 ORDER BY email`);
    const include = active.map(row => ({ email: { email: row.email } }));
    const body = { name: current.name, decision: current.decision || 'allow', include, exclude: current.exclude || [], require: current.require || [], precedence: current.precedence };
    const write = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
    if (!write.ok || !(await write.json()).success) throw new Error(`Cloudflare policy update failed (${write.status}).`);
    await audit(db, actor, 'policy_update_success', '', `${include.length} approved emails`);
    return { ok: true };
  } catch (error) {
    await audit(db, actor, 'policy_update_failed', '', error.message);
    return { ok: false, warning: `${error.message} Database authorization still blocks revoked users. Retry the policy update.` };
  } finally {
    await run(db, `DELETE FROM ${T('app_access_policy_lock')} WHERE key='policy' AND holder=?`, holder);
  }
}

export async function handleAccessApi(request, env, identity, context) {
  const updatePolicy=async()=>{
    if(context?.waitUntil && !env.LOCAL_ACCESS){context.waitUntil(syncPolicy(env.TALLY_DB,env,identity.email));return {ok:false,pending:true,warning:'User saved. Cloudflare sign-in policy update is processing; wait a moment before requesting an OTP.'};}
    return syncPolicy(env.TALLY_DB,env,identity.email);
  };
  const db = env.TALLY_DB;
  const owner = normalizeEmail(env.OWNER_EMAIL || OWNER_EMAIL);
  const url = new URL(request.url);
  const path = url.pathname;
  const actor = identity?.email || '';
  const user = actor ? await getUser(db, actor, owner) : null;
  if (!user?.is_active) return json({ error: 'Access denied.' }, 403);
  if (request.method !== 'GET' && !sameOrigin(request, url.origin)) return json({ error: 'Cross-origin request denied.' }, 403);
  if (path === '/api/access/me' && request.method === 'GET') return json({ user, permissions: await getPermissions(db, actor, owner), voucherAccess: await getVoucherAccess(db, actor, owner) });
  // This route deliberately works before an app-device claim is available.
  // A user who has reached the limit must be able to remove their older app
  // sessions from the new, Cloudflare-verified browser and try again.
  if (path === '/api/access/device-recovery' && request.method === 'POST') {
    const removed = Number((await first(db, `SELECT COUNT(*) n FROM ${T('app_access_device_sessions')} WHERE email=? AND expires_at>?`, actor, now()))?.n || 0);
    await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE email=?`, actor);
    await audit(db, actor, 'self_device_recovery', actor, `${removed} session${removed === 1 ? '' : 's'} removed`);
    return json({ ok: true, removed });
  }
  if (path === '/api/access/signout' && request.method === 'POST') {
    await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE email=?`, actor);
    await audit(db, actor, 'session_signout', actor);
    const response = json({ ok: true });
    response.headers.append('Set-Cookie', 'tally_access_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
    return response;
  }
  if (path === '/api/access/export-authorize' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
    const allowed = await authorizeExport(db, actor, body?.format, body?.page, owner);
    return allowed ? json({ allowed: true, note: 'Authorization does not prove a download succeeded.' }) : json({ allowed: false, error: 'Export is not permitted for this report and format.' }, 403);
  }
  if (user.role !== 'admin') return json({ error: 'Admin access required.' }, 403);
  if (path === '/api/access/users' && request.method === 'GET') return json({ users: await listUsers(db, owner), localOnly: !!env.LOCAL_ACCESS });
  if (path === '/api/access/audit' && request.method === 'GET') {
    const email = url.searchParams.get('email') ? normalizeEmail(url.searchParams.get('email')) : '';
    if (url.searchParams.get('email') && !email) return json({ error: 'Invalid email filter.' }, 400);
    const page = Math.max(1, Math.min(100000, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1));
    const limit = 30;
    const where = email ? 'WHERE actor_email=? OR target_email=?' : '';
    const values = email ? [email, email] : [];
    const count = await first(db, `SELECT COUNT(*) n FROM ${T('app_access_audit')} ${where}`, ...values);
    const rows = await all(db, `SELECT id,at,actor_email,action,target_email,source,detail FROM ${T('app_access_audit')} ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...values, limit, (page - 1) * limit);
    return json({ rows, total: count?.n || 0, page, limit });
  }
  if (path === '/api/access/sessions' && request.method === 'GET') {
    const rows = await all(db, `SELECT token_hash,email,browser,os,ip,country,signed_in_at,last_seen_at,expires_at FROM ${T('app_access_device_sessions')} ORDER BY last_seen_at DESC`);
    return json({ sessions: rows.map(row => ({ ...row, status: row.expires_at > now() ? 'active' : 'expired' })) });
  }
  const sessionMatch = path.match(/^\/api\/access\/sessions\/([^/]+)$/);
  if (sessionMatch && request.method === 'DELETE') {
    const target = normalizeEmail(decodeURIComponent(sessionMatch[1]));
    if (!target || target === owner) return json({ error: 'The primary admin session is protected.' }, 403);
    await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE email=?`, target);
    await run(db, `INSERT INTO ${T('app_access_session_barrier')} (email,issued_after) VALUES (?,?) ON CONFLICT(email) DO UPDATE SET issued_after=excluded.issued_after`, target, Math.floor(Date.now() / 1000));
    await audit(db, actor, 'session_revoked', target);
    return json({ ok: true });
  }
  if (path === '/api/access/policy/retry' && request.method === 'POST') return json(await syncPolicy(db, env, actor));
  let body = {};
  if (request.method !== 'GET' && request.method !== 'DELETE') {
    try { body = await request.json(); } catch { return json({ error: 'Invalid JSON.' }, 400); }
  }
  const deviceMatch = path.match(/^\/api\/access\/users\/([^/]+)\/devices$/);
  if (deviceMatch) {
    const target = normalizeEmail(decodeURIComponent(deviceMatch[1]));
    if (!target) return json({ error: 'Invalid email.' }, 400);
    if (target === owner) return json({ error: 'The primary admin device limit is protected.' }, 403);
    const targetUser = await getUser(db, target, owner);
    if (!targetUser) return json({ error: 'User not found.' }, 404);
    if (request.method === 'GET') {
      const devices = await all(db, `SELECT token_hash,browser,os,ip,country,signed_in_at,last_seen_at,expires_at FROM ${T('app_access_device_sessions')} WHERE email=? AND expires_at>? ORDER BY last_seen_at DESC`, target, now());
      return json({ deviceLimit: await getDeviceLimit(db, target), devices });
    }
    if (request.method === 'PUT') {
      const limit = Number.parseInt(body.deviceLimit, 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 5) return json({ error: 'Choose a device limit from 1 to 5.' }, 400);
      await run(db, `INSERT INTO ${T('app_device_limits')} (email,device_limit,updated_at) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET device_limit=excluded.device_limit,updated_at=excluded.updated_at`, target, limit, now());
      await audit(db, actor, 'device_limit_changed', target, String(limit));
      return json({ ok: true, deviceLimit: limit });
    }
  }
  const deviceSessionMatch = path.match(/^\/api\/access\/sessions\/device\/([^/]+)$/);
  if (deviceSessionMatch && request.method === 'DELETE') {
    const hash = decodeURIComponent(deviceSessionMatch[1]);
    const session = await first(db, `SELECT email FROM ${T('app_access_device_sessions')} WHERE token_hash=?`, hash);
    if (!session) return json({ error: 'Device session not found.' }, 404);
    if (session.email === owner) return json({ error: 'The primary admin device is protected.' }, 403);
    await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE token_hash=?`, hash);
    await audit(db, actor, 'device_signed_out', session.email);
    return json({ ok: true });
  }
  const match = path.match(/^\/api\/access\/users\/([^/]+)(?:\/(permissions|vouchers|revoke|restore|role))?$/);
  if (path === '/api/access/users' && request.method === 'POST') {
    const email = normalizeEmail(body.email);
    if (!email || email === owner) return json({ error: 'Enter a valid viewer email.' }, 400);
    const existing = await getUser(db, email, owner);
    if (existing) return json({ error: 'This email is already listed.' }, 409);
    await run(db, `INSERT INTO ${T('app_users')} (email,name,role,is_active) VALUES (?,?, 'viewer',1)`, email, String(body.name || '').slice(0, 128));
    await run(db, `INSERT OR REPLACE INTO ${T('app_export_permissions')} (email,enabled,formats_json,pages_json) VALUES (?,0,'[]','[]')`, email);
    await run(db, `INSERT OR REPLACE INTO ${T('app_voucher_permissions')} (email,enabled) VALUES (?,0)`, email);
    await audit(db, actor, 'user_added', email);
    return json({ user: await getUser(db, email, owner), policy: await updatePolicy() }, 201);
  }
  if (!match) return json({ error: 'Not found.' }, 404);
  const target = normalizeEmail(decodeURIComponent(match[1]));
  if (!target) return json({ error: 'Invalid email.' }, 400);
  if (target === actor && (match[2] === 'role' || match[2] === 'revoke' || request.method === 'DELETE')) return json({error:'You cannot remove your own admin access.'},403);
  if (target === owner) return json({ error: 'The primary admin is protected.' }, 403);
  const targetUser = await getUser(db, target, owner);
  if (!targetUser) return json({ error: 'User not found.' }, 404);
  if (match[2] === 'role' && request.method === 'PUT') {
    if (!['admin','viewer'].includes(body.role)) return json({error:'Choose Admin or Viewer.'},400);
    if (target === actor) return json({error:'You cannot change your own admin role.'},403);
    if (!targetUser.is_active && body.role==='admin') return json({error:'Restore this user before promoting them.'},409);
    await run(db, `UPDATE ${T('app_users')} SET role=? WHERE email=?`,body.role,target);
    await audit(db,actor,'role_changed',target,body.role);
    return json({user:await getUser(db,target,owner)});
  }
  if (match[2] === 'permissions' && request.method === 'PUT') {
    let permissions;
    try { permissions = cleanPermissions(body); } catch (e) { return json({ error: e.message }, 400); }
    await run(db, `INSERT INTO ${T('app_export_permissions')} (email,enabled,formats_json,pages_json,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET enabled=excluded.enabled,formats_json=excluded.formats_json,pages_json=excluded.pages_json,updated_at=excluded.updated_at`, target, permissions.enabled ? 1 : 0, JSON.stringify(permissions.formats), JSON.stringify(permissions.pages), now());
    await audit(db, actor, 'export_permissions_changed', target);
    return json({ permissions });
  }
  if (match[2] === 'vouchers' && request.method === 'PUT') {
    if (typeof body.enabled !== 'boolean') return json({ error: 'Choose whether voucher details are allowed.' }, 400);
    await run(db, `INSERT INTO ${T('app_voucher_permissions')} (email,enabled,updated_at) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at`, target, body.enabled ? 1 : 0, now());
    await audit(db, actor, 'voucher_access_changed', target, body.enabled ? 'enabled' : 'disabled');
    return json({ voucherAccess: await getVoucherAccess(db, target, owner) });
  }
  if (match[2] === 'revoke' && request.method === 'POST') {
    await run(db, `UPDATE ${T('app_users')} SET is_active=0 WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_access_sessions')} WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE email=?`, target);
    await run(db, `INSERT INTO ${T('app_access_session_barrier')} (email,issued_after) VALUES (?,?) ON CONFLICT(email) DO UPDATE SET issued_after=excluded.issued_after`, target, Math.floor(Date.now() / 1000));
    await audit(db, actor, 'user_revoked', target);
    return json({ ok: true, policy: await updatePolicy() });
  }
  if (match[2] === 'restore' && request.method === 'POST') {
    await run(db, `UPDATE ${T('app_users')} SET is_active=1 WHERE email=?`, target);
    await audit(db, actor, 'user_restored', target);
    return json({ ok: true, policy: await updatePolicy() });
  }
  if (!match[2] && request.method === 'DELETE') {
    await run(db, `UPDATE ${T('app_users')} SET is_active=0 WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_access_sessions')} WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_access_device_sessions')} WHERE email=?`, target);
    await run(db, `INSERT INTO ${T('app_access_session_barrier')} (email,issued_after) VALUES (?,?) ON CONFLICT(email) DO UPDATE SET issued_after=excluded.issued_after`, target, Math.floor(Date.now() / 1000));
    await run(db, `DELETE FROM ${T('app_export_permissions')} WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_voucher_permissions')} WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_device_limits')} WHERE email=?`, target);
    await run(db, `DELETE FROM ${T('app_users')} WHERE email=?`, target);
    await audit(db, actor, 'user_removed', target);
    return json({ ok: true, policy: await updatePolicy() });
  }
  return json({ error: 'Not found.' }, 404);
}
