import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEmail, cleanPermissions, canExport, directExportRoute } from './access-rules.mjs';
import { migrateAccess, getUser, getPermissions, getVoucherAccess, authorizeVoucherDetails, claimAccessSession, handleAccessApi } from './access-service.mjs';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  return {
    exec: async (sql) => sqlite.exec(sql),
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return { bind(...values) { return {
        all: async () => ({ results: statement.all(...values) }),
        first: async () => statement.get(...values) || null,
        run: async () => statement.run(...values),
      }; } };
    },
    close: () => sqlite.close(),
  };
}
const owner = 'insights@lodhaglobal.com';
const identity = (email, iat = 1) => ({ email, iat, exp: Math.floor(Date.now() / 1000) + 3600 });
function request(path, method = 'GET', body, origin = 'https://access.example.test') {
  return new Request(`https://access.example.test${path}`, { method, headers: { origin, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
}
async function deviceCount(db, email) {
  return Number((await db.prepare('SELECT COUNT(*) n FROM "legacy_automotive__app_access_device_sessions" WHERE email=?').bind(email).first())?.n || 0);
}

test('email and permission validation rejects invalid values', () => {
  assert.equal(normalizeEmail(' Viewer@Example.com '), 'viewer@example.com');
  assert.equal(normalizeEmail('not-an-email'), '');
  assert.throws(() => cleanPermissions({ enabled: true, formats: ['pdf'], pages: [] }));
  assert.throws(() => cleanPermissions({ enabled: true, formats: ['exe'], pages: ['dashboard'] }));
  assert.equal(canExport({ enabled: false, formats: ['pdf'], pages: ['dashboard'] }, 'pdf', 'dashboard'), false);
});

test('owner is protected; new viewer has no export permission; audit survives removal and re-add', async () => {
  const db = database();
  const env = { TALLY_DB: db, OWNER_EMAIL: owner };
  try {
    await migrateAccess(db, owner);
    let res = await handleAccessApi(request('/api/access/users', 'POST', { email: 'Viewer@Example.com' }), env, identity(owner));
    assert.equal(res.status, 201);
    assert.match((await res.json()).policy.warning, /manual update/);
    assert.equal((await getPermissions(db, 'viewer@example.com', owner)).enabled, false);
    res = await handleAccessApi(request('/api/access/export-authorize', 'POST', { format: 'pdf', page: 'dashboard' }), env, identity('viewer@example.com'));
    assert.equal(res.status, 403);
    res = await handleAccessApi(request('/api/access/users/viewer@example.com/permissions', 'PUT', { enabled: true, formats: ['excel'], pages: ['sales'] }), env, identity(owner));
    assert.equal(res.status, 200);
    res = await handleAccessApi(request('/api/access/export-authorize', 'POST', { format: 'excel', page: 'dashboard' }), env, identity('viewer@example.com'));
    assert.equal(res.status, 403);
    res = await handleAccessApi(request('/api/access/export-authorize', 'POST', { format: 'excel', page: 'sales' }), env, identity('viewer@example.com'));
    assert.equal(res.status, 200);
    res = await handleAccessApi(request('/api/access/users/'+owner+'/revoke', 'POST', {}), env, identity(owner));
    assert.equal(res.status, 403);
    res = await handleAccessApi(request('/api/access/users/viewer@example.com', 'DELETE'), env, identity(owner));
    assert.equal(res.status, 200);
    res = await handleAccessApi(request('/api/access/users', 'POST', { email: 'viewer@example.com' }), env, identity(owner));
    assert.equal(res.status, 201);
    assert.equal((await getPermissions(db, 'viewer@example.com', owner)).enabled, false);
    res = await handleAccessApi(request('/api/access/audit?email=viewer@example.com'), env, identity(owner));
    assert.ok((await res.json()).total >= 4);
  } finally { db.close(); }
});

test('cross-origin writes and viewer administration are denied', async () => {
  const db = database(); const env = { TALLY_DB: db, OWNER_EMAIL: owner };
  try {
    await migrateAccess(db, owner);
    const cross = await handleAccessApi(request('/api/access/users', 'POST', { email: 'a@example.com' }, 'https://evil.example'), env, identity(owner));
    assert.equal(cross.status, 403);
    const add = await handleAccessApi(request('/api/access/users', 'POST', { email: 'a@example.com' }), env, identity(owner));
    assert.equal(add.status, 201);
    const denied = await handleAccessApi(request('/api/access/users'), env, identity('a@example.com'));
    assert.equal(denied.status, 403);
    assert.equal((await getUser(db, 'a@example.com', owner)).role, 'viewer');
  } finally { db.close(); }
});

test('admins can manage users; demotion removes admin access immediately and primary admin stays protected', async () => {
  const db=database(); const env={TALLY_DB:db,OWNER_EMAIL:owner,LOCAL_ACCESS:true};
  try {
    await migrateAccess(db,owner);
    assert.equal((await getUser(db,owner,owner)).role,'admin');
    assert.equal((await getUser(db,owner,owner)).protected,true);
    await handleAccessApi(request('/api/access/users','POST',{email:'admin2@example.com'}),env,identity(owner));
    let response=await handleAccessApi(request('/api/access/users/admin2@example.com/role','PUT',{role:'admin'}),env,identity(owner));
    assert.equal(response.status,200);
    assert.equal((await getUser(db,'admin2@example.com',owner)).role,'admin');
    response=await handleAccessApi(request('/api/access/users','POST',{email:'viewer2@example.com'}),env,identity('admin2@example.com'));
    assert.equal(response.status,201);
    response=await handleAccessApi(request('/api/access/users/admin2@example.com/role','PUT',{role:'viewer'}),env,identity('admin2@example.com'));
    assert.equal(response.status,403);
    response=await handleAccessApi(request('/api/access/users/'+owner+'/role','PUT',{role:'viewer'}),env,identity('admin2@example.com'));
    assert.equal(response.status,403);
    response=await handleAccessApi(request('/api/access/users/admin2@example.com/role','PUT',{role:'viewer'}),env,identity(owner));
    assert.equal(response.status,200);
    response=await handleAccessApi(request('/api/access/users'),env,identity('admin2@example.com'));
    assert.equal(response.status,403);
  } finally {db.close();}
});

test('cloud add returns saved user before background policy synchronization finishes', async () => {
  const db=database();const pending=[];const env={TALLY_DB:db,OWNER_EMAIL:owner};
  try {
    await migrateAccess(db,owner);
    const response=await handleAccessApi(request('/api/access/users','POST',{email:'quick@example.com'}),env,identity(owner),{waitUntil:job=>pending.push(job)});
    assert.equal(response.status,201);
    const result=await response.json();assert.equal(result.user.email,'quick@example.com');assert.equal(result.policy.pending,true);
    assert.equal((await getUser(db,'quick@example.com',owner)).role,'viewer');
    await Promise.all(pending);
  } finally {db.close();}
});

test('atomic first session claim blocks a second browser', async () => {
  const db = database();
  try {
    await migrateAccess(db, owner);
    const req1 = request('/');
    const req2 = request('/');
    const [one, two] = await Promise.all([
      claimAccessSession(req1, db, identity(owner), owner),
      claimAccessSession(req2, db, identity(owner), owner),
    ]);
    assert.equal([one, two].filter(result => !!result.cookie).length, 1);
    assert.equal([one, two].filter(result => result.error?.status === 409).length, 1);
  } finally { db.close(); }
});

test('admins can set a device limit and revoke one device without ending the other sessions', async () => {
  const db = database(); const env = { TALLY_DB: db, OWNER_EMAIL: owner, LOCAL_ACCESS: true };
  try {
    await migrateAccess(db, owner);
    await handleAccessApi(request('/api/access/users', 'POST', { email: 'devices@example.com' }), env, identity(owner));
    let response = await handleAccessApi(request('/api/access/users/devices@example.com/devices', 'PUT', { deviceLimit: 2 }), env, identity(owner));
    assert.equal(response.status, 200);
    const one = await claimAccessSession(request('/'), db, identity('devices@example.com'), owner);
    const two = await claimAccessSession(request('/'), db, identity('devices@example.com'), owner);
    assert.ok(one.cookie); assert.ok(two.cookie);
    assert.equal((await claimAccessSession(request('/'), db, identity('devices@example.com'), owner)).error.status, 409);
    response = await handleAccessApi(request('/api/access/users/devices@example.com/devices'), env, identity(owner));
    const devices = await response.json();
    assert.equal(devices.deviceLimit, 2); assert.equal(devices.devices.length, 2);
    response = await handleAccessApi(request('/api/access/sessions/device/' + encodeURIComponent(devices.devices[0].token_hash), 'DELETE'), env, identity(owner));
    assert.equal(response.status, 200);
    assert.ok((await claimAccessSession(request('/'), db, identity('devices@example.com'), owner)).cookie);
  } finally { db.close(); }
});

test('a stale application cookie is replaced after Cloudflare Access authentication', async () => {
  const db = database();
  try {
    await migrateAccess(db, owner);
    const staleRequest = new Request('https://access.example.test/', {
      headers: { cookie: 'tally_access_session=stale-session-cookie' },
    });
    const result = await claimAccessSession(staleRequest, db, identity(owner), owner);
    assert.ok(result.cookie);
    assert.notEqual(result.cookie.split(';')[0], 'tally_access_session=stale-session-cookie');
    assert.equal(result.error, undefined);
  } finally { db.close(); }
});

test('static Access-protected files never create a device session', async () => {
  const db = database();
  try {
    await migrateAccess(db, owner);
    const result = await claimAccessSession(request('/assets/app.js'), db, identity(owner), owner, { trackDevice: false });
    assert.equal(result.user.email, owner);
    assert.equal(result.cookie, undefined);
    assert.equal(await deviceCount(db, owner), 0);
  } finally { db.close(); }
});

test('a signed-in user can recover their own full device allowance', async () => {
  const db = database(); const env = { TALLY_DB: db, OWNER_EMAIL: owner, LOCAL_ACCESS: true };
  try {
    await migrateAccess(db, owner);
    const first = await claimAccessSession(request('/'), db, identity(owner), owner);
    assert.ok(first.cookie);
    assert.equal(await deviceCount(db, owner), 1);
    const recovery = await handleAccessApi(request('/api/access/device-recovery', 'POST', {}), env, identity(owner));
    assert.equal(recovery.status, 200);
    assert.equal((await recovery.json()).removed, 1);
    assert.equal(await deviceCount(db, owner), 0);
  } finally { db.close(); }
});

test('revocation and re-addition never revive an old session', async () => {
  const db = database(); const env = { TALLY_DB: db, OWNER_EMAIL: owner };
  try {
    await migrateAccess(db, owner);
    await handleAccessApi(request('/api/access/users', 'POST', { email: 'viewer@example.com' }), env, identity(owner));
    const issued = Math.floor(Date.now() / 1000) - 5;
    const firstClaim = await claimAccessSession(request('/'), db, identity('viewer@example.com', issued), owner);
    assert.ok(firstClaim.cookie);
    await handleAccessApi(request('/api/access/users/viewer@example.com', 'DELETE'), env, identity(owner));
    await handleAccessApi(request('/api/access/users', 'POST', { email: 'viewer@example.com' }), env, identity(owner));
    const oldRequest = new Request('https://access.example.test/', { headers: { cookie: firstClaim.cookie.split(';')[0] } });
    assert.equal((await claimAccessSession(oldRequest, db, identity('viewer@example.com', issued), owner)).error.status, 403);
    assert.equal((await claimAccessSession(oldRequest, db, identity('viewer@example.com'), owner)).error.status, 403);
    assert.equal((await getPermissions(db, 'viewer@example.com', owner)).enabled, false);
  } finally { db.close(); }
});

test('policy failure does not undo database revocation', async () => {
  const db = database(); const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  const env = { TALLY_DB: db, OWNER_EMAIL: owner, CF_ACCOUNT_ID: 'fictional-account', CF_ACCESS_APP_ID: 'fictional-app', CF_ACCESS_POLICY_ID: 'fictional-policy', CF_ACCESS_API_TOKEN: 'fictional-token' };
  try {
    await migrateAccess(db, owner);
    await handleAccessApi(request('/api/access/users', 'POST', { email: 'viewer@example.com' }), env, identity(owner));
    const response = await handleAccessApi(request('/api/access/users/viewer@example.com/revoke', 'POST', {}), env, identity(owner));
    const result = await response.json();
    assert.equal(result.policy.ok, false);
    assert.match(result.policy.warning, /Database authorization still blocks/);
    assert.equal((await getUser(db, 'viewer@example.com', owner)).is_active, false);
    assert.equal((await claimAccessSession(request('/'), db, identity('viewer@example.com'), owner)).error.status, 403);
    const audit = await handleAccessApi(request('/api/access/audit?email=viewer@example.com'), env, identity(owner));
    assert.ok((await audit.json()).rows.some(row => row.action === 'user_revoked'));
  } finally { globalThis.fetch = oldFetch; db.close(); }
});

test('permission changes take effect on the next authorization', async () => {
  const db = database(); const env = { TALLY_DB: db, OWNER_EMAIL: owner };
  try {
    await migrateAccess(db, owner);
    await handleAccessApi(request('/api/access/users', 'POST', { email: 'viewer@example.com' }), env, identity(owner));
    const exportRequest = () => request('/api/access/export-authorize', 'POST', { format: 'pdf', page: 'sales' });
    assert.equal((await handleAccessApi(exportRequest(), env, identity('viewer@example.com'))).status, 403);
    await handleAccessApi(request('/api/access/users/viewer@example.com/permissions', 'PUT', { enabled: true, formats: ['pdf'], pages: ['sales'] }), env, identity(owner));
    assert.equal((await handleAccessApi(exportRequest(), env, identity('viewer@example.com'))).status, 200);
    await handleAccessApi(request('/api/access/users/viewer@example.com/permissions', 'PUT', { enabled: false, formats: ['pdf'], pages: ['sales'] }), env, identity(owner));
    assert.equal((await handleAccessApi(exportRequest(), env, identity('viewer@example.com'))).status, 403);
  } finally { db.close(); }
});

test('P&L voucher detail access is limited to admins and explicitly approved viewers', async () => {
  const db = database(); const env = { TALLY_DB: db, OWNER_EMAIL: owner };
  try {
    await migrateAccess(db, owner);
    await handleAccessApi(request('/api/access/users', 'POST', { email: 'viewer@example.com' }), env, identity(owner));
    assert.equal((await getVoucherAccess(db, owner, owner)).enabled, true);
    assert.equal(await authorizeVoucherDetails(db, 'viewer@example.com', owner), false);
    let response = await handleAccessApi(request('/api/access/users/viewer@example.com/vouchers', 'PUT', { enabled: true }), env, identity(owner));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).voucherAccess.enabled, true);
    assert.equal(await authorizeVoucherDetails(db, 'viewer@example.com', owner), true);
    response = await handleAccessApi(request('/api/access/users/viewer@example.com/vouchers', 'PUT', { enabled: false }), env, identity(owner));
    assert.equal(response.status, 200);
    assert.equal(await authorizeVoucherDetails(db, 'viewer@example.com', owner), false);
  } finally { db.close(); }
});

test('direct download routes map to their actual report and reject alternate formats', () => {
  const route = directExportRoute('/api/budget/export/pdf', 'GET', new URLSearchParams());
  assert.deepEqual(route, { format: 'pdf', page: 'budget' });
  assert.equal(directExportRoute('/api/export', 'GET', new URLSearchParams('format=json')), false);
  assert.equal(directExportRoute('/api/budget/export/excel', 'POST', new URLSearchParams()), false);
  assert.equal(canExport({ enabled: true, formats: ['pdf'], pages: ['sales'] }, route.format, route.page), false);
});
