import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { planCompanySite, verifyTallyCompany, provisionCompany } from './provision-company.mjs';
import { companyIdentitySchema, companySiteState } from './company-identity.mjs';
import fs from 'node:fs/promises';

const input = { slug:'vogue-motocorp', name:'Vogue Motocorp LLP', tallyCompany:'VOGUE MOTOCORP LLP', ownerEmail:'vogue@example.com' };
const plan = planCompanySite(input);
const account = { id:'a'.repeat(32),zoneId:'b'.repeat(32),teamDomain:'https://company-test.cloudflareaccess.com' };
const tallyGuid = '11000000-0000-4000-8000-000000000001';
const databaseId = '22000000-0000-4000-8000-000000000002';
const appId = '33000000-0000-4000-8000-000000000003';
const policyId = '44000000-0000-4000-8000-000000000004';
const audience = 'c'.repeat(64);

test('the company profile derives a separate hostname and reserves the existing Legacy site', () => {
  assert.equal(plan.siteUrl, 'https://vogue-motocorp.peepal360.in');
  assert.equal(plan.database, 'peepal360-vogue-motocorp');
  assert.throws(() => planCompanySite({ ...input, slug:'legacy-automotive' }), /reserved/);
  assert.throws(() => planCompanySite({ ...input, tallyCompany:' Legacy Automotive ' }), /already has a site/);
  assert.throws(() => planCompanySite({ ...input, slug:'../vogue' }), /slug/);
});

test('Tally verification reads the GUID from the loaded company and rejects the wrong or multiple companies', async () => {
  const tag = name => `<COMPANY NAME="${name}"><GUID>${tallyGuid}</GUID></COMPANY>`;
  const reply = (...names) => async (url, options) => {
    assert.equal(url, 'http://localhost:9000/');
    assert.match(options.body.toString('utf16le'), /<TALLYREQUEST>Export<\/TALLYREQUEST>/);
    return new Response(Buffer.from(
      `<ENVELOPE><BODY><DESC><CMPINFO><COMPANY>0</COMPANY></CMPINFO></DESC><DATA><COLLECTION>${names.map(tag).join('')}</COLLECTION></DATA></BODY></ENVELOPE>`,
      'utf16le',
    ));
  };
  assert.equal(await verifyTallyCompany(plan,reply(input.tallyCompany)), tallyGuid);
  await assert.rejects(verifyTallyCompany(plan,reply('LEGACY AUTOMOTIVE')), /received LEGACY AUTOMOTIVE/);
  await assert.rejects(verifyTallyCompany(plan,reply(input.tallyCompany,'LEGACY AUTOMOTIVE')), /Found 2/);
  await assert.rejects(verifyTallyCompany(plan,reply()), /Found 0/);
});

test('scan identity selects the workspace explicitly and refuses incorrect or ambiguous responses', async () => {
  const tag = name => `<COMPANY NAME="${name}"><GUID>${tallyGuid}</GUID></COMPANY>`;
  const reply = (...names) => async (url, options) => {
    const xml = options.body.toString('utf16le');
    assert.match(xml, /<SVCURRENTCOMPANY>VOGUE MOTOCORP LLP<\/SVCURRENTCOMPANY>/);
    assert.match(xml, /\$Name = ##SVCurrentCompany/);
    return new Response(Buffer.from(`<ENVELOPE><BODY><DATA><COLLECTION>${names.map(tag).join('')}</COLLECTION></DATA></BODY></ENVELOPE>`, 'utf16le'));
  };
  const scoped = { scoped:true };
  assert.equal(await verifyTallyCompany(plan,reply(input.tallyCompany),scoped), tallyGuid);
  await assert.rejects(verifyTallyCompany(plan,reply('LEGACY AUTOMOTIVE'),scoped), /Expected VOGUE/);
  await assert.rejects(verifyTallyCompany(plan,reply(input.tallyCompany,'LEGACY AUTOMOTIVE'),scoped), /uniquely select/);
  await assert.rejects(verifyTallyCompany(plan,reply(),scoped), /uniquely select/);
});

function cloudFixture() {
  const remote = {};
  const events = [];
  const registration = { tallyGuid };
  const base = `/accounts/${account.id}`;
  let workerConfig;
  const api = async (method, endpoint, body) => {
    const route = endpoint.split('?')[0];
    if (method === 'GET') {
      if (route === `/zones/${account.zoneId}`) return { account:{id:account.id}, name:plan.zone, status:'active' };
      if (route.endsWith('/dns_records')) return remote.dns ? [remote.dns] : [];
      if (route.endsWith('/workers/domains')) return remote.route ? [remote.route] : [];
      if (route.endsWith('/d1/database')) return remote.database ? [remote.database] : [];
      if (route.endsWith('/access/apps')) return remote.app ? [remote.app] : [];
      if (route.endsWith('/settings')) return remote.worker || null;
      if (route.endsWith('/identity_providers')) return [{ id:'email-provider',type:'onetimepin' }];
      if (route.endsWith('/policies')) return remote.policy ? [remote.policy] : [];
    }
    if (method === 'POST' && route.endsWith('/query') && body.sql.startsWith('SELECT')) {
      return [{success:true,results:remote.identity ? [remote.identity] : []}];
    }
    events.push([method,route,body]);
    if (method === 'POST' && route === `${base}/d1/database`) return remote.database = { name:body.name, uuid:databaseId };
    if (method === 'POST' && route.endsWith('/query')) {
      assert.match(route,new RegExp(databaseId));
      if (body.params) {
        const [slug,guid,tally_name] = body.params;
        remote.identity ||= {slug,tally_guid:guid,tally_name};
      }
      return [{success:true}];
    }
    if (method === 'POST' && route === `${base}/access/apps`) return remote.app = { ...body, id:appId, aud:audience };
    if (method === 'POST' && route.endsWith('/policies')) return remote.policy = { ...body, id:policyId };
    if (method === 'PUT' && route.endsWith('/workers/domains')) return remote.route = { ...body, enabled:true,previews_enabled:false };
    throw new Error(`Unhandled ${method} ${route}`);
  };
  const options = {
    plan, account, api, registration, schema:'CREATE TABLE IF NOT EXISTS sample(id INTEGER);', save:async () => {},
    writeConfig:async config => { workerConfig=config; return 'company-config'; },
    deployWorker:async () => {
      events.push(['deploy']);
      remote.worker = { bindings:[{name:'TALLY_DB',id:workerConfig.d1_databases[0].database_id},{name:'REPORT_TALLY_GUID',text:workerConfig.vars.REPORT_TALLY_GUID}] };
    },
    setPolicySecret:async () => { events.push(['secret']); },
  };
  return { remote, events, options, getConfig:() => workerConfig };
}

test('a new company gets its own binding and owner-only OTP policy before the hostname is attached', async () => {
  const f=cloudFixture();
  const result=await provisionCompany(f.options);
  assert.equal(result.hostnameAttached,true);
  assert.deepEqual(f.remote.policy.include,[{email:{email:input.ownerEmail}}]);
  assert.deepEqual(f.remote.app.allowed_idps,['email-provider']);
  const config=f.getConfig();
  assert.equal(config.vars.POLICY_AUD,audience);
  assert.equal(config.vars.CF_ACCESS_POLICY_ID,policyId);
  assert.equal(config.d1_databases[0].database_id,databaseId);
  assert.equal(config.workers_dev,false);
  assert.equal(config.preview_urls,false);
  assert.equal(config.routes,undefined);
  assert.deepEqual(f.events.slice(-3).map(event=>event[0]),['deploy','secret','PUT']);
  const before=f.events.length;
  await provisionCompany(f.options);
  assert.equal(f.events.length,before);
});

test('a setup interrupted after deployment resumes without recreating resources or exposing an unprotected site', async () => {
  const f=cloudFixture();
  const install=f.options.setPolicySecret;
  f.options.setPolicySecret=async () => { throw new Error('Secret upload failed'); };
  await assert.rejects(provisionCompany(f.options),/Secret upload failed/);
  assert.equal(f.remote.route,undefined);
  f.options.setPolicySecret=install;
  await provisionCompany(f.options);
  assert.equal(f.remote.route.hostname,plan.host);
  assert.equal(f.events.filter(event=>event[0]==='deploy').length,1);
  assert.equal(f.events.filter(event=>event[0]==='POST' && event[1].endsWith('/d1/database')).length,1);
});

test('a pre-existing DNS name, database or Access application stops before any writes', async () => {
  for (const [key, value, match] of [
    ['dns',{name:plan.host},/DNS record/], ['database',{name:plan.database,uuid:databaseId},/D1 database name conflicts/],
    ['app',{domain:plan.host,id:appId},/already has an Access application/],
  ]) {
    const f=cloudFixture();
    f.remote[key]=value;
    await assert.rejects(provisionCompany(f.options),match);
    assert.equal(f.events.length,0);
  }
});

test('retry checks for a changed database identity before proceeding', async () => {
  const f=cloudFixture();
  await provisionCompany(f.options);
  f.remote.identity.slug='legacy-automotive';
  const before=f.events.length;
  await assert.rejects(provisionCompany(f.options),/D1 company identity/);
  assert.equal(f.events.length,before);
});

test('an empty company database is labeled as awaiting data and a snapshot from another company is rejected', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await fs.readFile(new URL('../server/local-schema.sql',import.meta.url),'utf8'));
    db.exec(companyIdentitySchema);
    db.prepare('INSERT INTO reporting_company_identity(id,slug,tally_guid,tally_name) VALUES (1,?,?,?)').run(plan.slug,tallyGuid,plan.tallyName);
    const binding = { prepare:sql => ({ first:async()=>db.prepare(sql).get(), all:async()=>({results:db.prepare(sql).all()}) }) };
    const worker = { TALLY_DB:binding,REPORT_COMPANY_SLUG:plan.slug,REPORT_TALLY_GUID:tallyGuid,REPORT_TALLY_COMPANY:plan.tallyName };
    assert.equal(await companySiteState(worker),'awaiting_snapshot');
    assert.equal(await companySiteState({...worker,REPORT_COMPANY_SLUG:'legacy-automotive'}),'mismatch');
    const put=db.prepare('INSERT OR REPLACE INTO legacy_automotive__config(name,value) VALUES (?,?)');
    put.run('Snapshot Revision','reviewed-1');
    put.run('Company Name','LEGACY AUTOMOTIVE');
    put.run('Tally Company GUID',tallyGuid);
    assert.equal(await companySiteState(worker),'mismatch');
    put.run('Company Name',plan.tallyName);
    assert.equal(await companySiteState(worker),'ready');
  } finally { db.close(); }
});
