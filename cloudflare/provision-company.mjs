import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeEmail } from './access-rules.mjs';
import { COMPANY_GUID, COMPANY_SCHEMA, companyIdentitySchema, companyNameKey } from './company-identity.mjs';

const cloudDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.dirname(cloudDir);
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const accountIdPattern = /^[a-f0-9]{32}$/i;
const reservedSlugs = new Set(['legacy', 'legacy-automotive', 'legacy-automotive-access-v2', 'reports', 'www']);

function requiredText(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\x00-\x1f]/.test(value)) throw new Error(`Enter a valid ${label}.`);
  return value.trim();
}

export function planCompanySite(input, zone = 'peepal360.in') {
  const slug = requiredText(input.slug, 'company slug');
  if (!slugPattern.test(slug) || slug.length > 48 || reservedSlugs.has(slug)) throw new Error('Use a new company slug such as vogue-motocorp. Existing Legacy and platform names are reserved.');
  if (!hostPattern.test(zone) || !zone.includes('.')) throw new Error('Enter the Cloudflare zone name, without https or a path.');
  const name = requiredText(input.name, 'company display name');
  const tallyName = requiredText(input.tallyCompany, 'Tally company name');
  if (companyNameKey(tallyName) === 'LEGACY AUTOMOTIVE') throw new Error('Legacy Automotive already has a site. This command creates new company sites.');
  const ownerEmail = normalizeEmail(input.ownerEmail);
  if (!ownerEmail) throw new Error('Enter a valid owner email.');
  const tallyHost = input.tallyHost || 'localhost';
  const tallyPort = input.tallyPort ?? 9000;
  if (typeof tallyHost !== 'string' || !hostPattern.test(tallyHost) || !Number.isInteger(tallyPort) || tallyPort < 1 || tallyPort > 65535) throw new Error('Enter the Tally hostname and port.');
  const host = `${slug}.${zone.toLowerCase()}`;
  const resourceName = `peepal360-${slug}`;
  return { slug, name, tallyName, ownerEmail, tallyHost, tallyPort, zone:zone.toLowerCase(), host, siteUrl:`https://${host}`, worker:resourceName, database:resourceName };
}

function decodeXml(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    if (entity.startsWith('#')) return String.fromCodePoint(entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2),16) : Number(entity.slice(1)));
    return { amp:'&',lt:'<',gt:'>',quot:'"',apos:"'" }[entity.toLowerCase()];
  }).trim();
}

export async function verifyTallyCompany(plan, request = fetch, { scoped = false } = {}) {
  const escapedName = plan.tallyName.replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[character]);
  // Syncs select the company per XML request; provisioning remains exclusive.
  let body = '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>ReportingCompanyIdentity</ID></HEADER><BODY><DESC><TDL><TDLMESSAGE><COLLECTION NAME="ReportingCompanyIdentity"><TYPE>Company</TYPE><FETCH>Name,Guid</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>';
  if (scoped) body = body
    .replace('<DESC>', '<DESC><STATICVARIABLES><SVCURRENTCOMPANY>'+escapedName+'</SVCURRENTCOMPANY></STATICVARIABLES>')
    .replace('</COLLECTION>', '<FILTER>ReportingCompanyScope</FILTER></COLLECTION><SYSTEM TYPE="Formulae" NAME="ReportingCompanyScope">$Name = ##SVCurrentCompany</SYSTEM>');
  let response;
  try {
    response = await request(`http://${plan.tallyHost}:${plan.tallyPort}/`, {
      method:'POST', headers:{'Content-Type':'text/xml; charset=utf-16'}, body:Buffer.from(body, 'utf16le'), signal:AbortSignal.timeout(12000), redirect:'error',
    });
  } catch { throw new Error('Cannot reach Tally. Open the company on the configured Tally connection and retry.'); }
  if (!response.ok) throw new Error(`Tally company check failed (${response.status}).`);
  const data = Buffer.from(await response.arrayBuffer());
  const utf16le = (data[0] === 0xff && data[1] === 0xfe) || data[1] === 0;
  const xml = data.toString(utf16le ? 'utf16le' : 'utf8');
  // Tally also sends a COMPANY counter in DESC/CMPINFO. The company records are in DATA/COLLECTION.
  const payload = xml.match(/<DATA\b[^>]*>\s*<COLLECTION\b[^>]*>([\s\S]*?)<\/COLLECTION>\s*<\/DATA>/i)?.[1];
  if (payload === undefined) throw new Error('Tally did not return the company identity collection. Check the Tally connection and retry.');
  const companies = [...payload.matchAll(/<COMPANY(?:\s+([^>]*))?>([\s\S]*?)<\/COMPANY>/gi)];
  if (scoped && companies.length !== 1) throw new Error(`Tally could not uniquely select ${plan.tallyName}. Open the registered company in Tally and retry. Found ${companies.length} matching companies.`);
  if (companies.length !== 1) throw new Error(`Load only ${plan.tallyName} in Tally, then retry. Found ${companies.length} loaded companies.`);
  const [, attributes, fields] = companies[0];
  const name = decodeXml(fields.match(/<NAME(?:\s[^>]*)?>([^<]+)<\/NAME>/i)?.[1] || attributes?.match(/\bNAME="([^"]+)"/i)?.[1] || '');
  const guid = decodeXml(fields.match(/<GUID(?:\s[^>]*)?>([^<]+)<\/GUID>/i)?.[1] || '').toLowerCase();
  if (companyNameKey(name) !== companyNameKey(plan.tallyName) || !COMPANY_GUID.test(guid)) {
    throw new Error(`Expected ${plan.tallyName} in Tally, but received ${name || 'an unidentified company'}. The setup requires a matching company and verified GUID.`);
  }
  return guid;
}

function cloudflareClient(token) {
  return async (method, endpoint, body, missingAllowed = false) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4${endpoint}`, {
      method, headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json' },
      body:body === undefined ? undefined : JSON.stringify(body), redirect:'error', signal:AbortSignal.timeout(40000),
    });
    if (response.status === 404 && missingAllowed) return null;
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.success !== true) {
      const codes = (payload.errors || []).map(error => error.code).filter(Number.isInteger);
      throw new Error(`Cloudflare ${method} ${endpoint.split('?')[0]} failed (HTTP ${response.status}${codes.length ? `, codes ${codes.join(', ')}` : ''}).`);
    }
    return payload.result;
  };
}

export function companyWorkerConfig(plan, registration, account) {
  return {
    name:plan.worker, account_id:account.id, main:path.join(cloudDir,'worker.mjs'), compatibility_date:'2026-10-28',
    compatibility_flags:['nodejs_compat'], workers_dev:false, preview_urls:false,
    ai:{ binding:'AI' },
    assets:{ directory:path.join(cloudDir,'assets'), binding:'ASSETS', run_worker_first:true, not_found_handling:'single-page-application' },
    vars:{
      DEPLOY_MODE:'cloud', DB_TECHNOLOGY:'d1', DB_SCHEMA:COMPANY_SCHEMA, AUTH_MODE:'access_v2', SITE_URL:plan.siteUrl,
      REPORT_COMPANY_SLUG:plan.slug, REPORT_COMPANY_NAME:plan.name, REPORT_TALLY_COMPANY:plan.tallyName, REPORT_TALLY_GUID:registration.tallyGuid,
      OWNER_EMAIL:plan.ownerEmail, TEAM_DOMAIN:account.teamDomain, POLICY_AUD:registration.audience,
      CF_ACCOUNT_ID:account.id, CF_ACCESS_APP_ID:registration.appId, CF_ACCESS_POLICY_ID:registration.policyId,
    },
    d1_databases:[{binding:'TALLY_DB',database_name:plan.database,database_id:registration.databaseId}],
  };
}

export async function provisionCompany({ plan, account, api, registration, save, writeConfig, deployWorker, setPolicySecret, schema }) {
  const base = `/accounts/${account.id}`;
  const domain = encodeURIComponent(plan.host);
  const workerSettings = `${base}/workers/scripts/${plan.worker}/settings`;
  const accessApps = `${base}/access/apps`;
  async function checkpoint(values) {
    Object.assign(registration, values);
    await save(registration);
  }
  const [zone, domains, dns, databases, apps, existingWorker, idps] = await Promise.all([
    api('GET', `/zones/${account.zoneId}`),
    api('GET', `${base}/workers/domains?hostname=${domain}`),
    api('GET', `/zones/${account.zoneId}/dns_records?name.exact=${domain}`),
    api('GET', `${base}/d1/database?name=${plan.database}`),
    api('GET', `${accessApps}?domain=${domain}&exact=true`),
    api('GET', workerSettings, undefined, true),
    api('GET', `${base}/access/identity_providers`),
  ]);
  if (zone?.account?.id !== account.id || zone.name !== plan.zone || zone.status !== 'active') throw new Error('The configured Cloudflare zone is not active in this account.');
  const otpProviders = idps.filter(provider => provider.type === 'onetimepin' && provider.id);
  if (otpProviders.length !== 1) throw new Error('Configure one Email One-time PIN identity provider in Cloudflare Zero Trust first.');
  const route = domains.find(row => row.hostname === plan.host);
  if (route && (route.service !== plan.worker || route.zone_id !== account.zoneId || !registration.workerDeployed || route.enabled === false || route.previews_enabled === true)) throw new Error('The subdomain already belongs to a different or unverified Worker route.');
  if (!route && dns.some(record => record.name === plan.host)) throw new Error('The subdomain already has a DNS record. Choose a different company slug.');
  const database = databases.find(row => row.name === plan.database);
  if ((database?.uuid || null) !== (registration.databaseId || null)) throw new Error('The D1 database name conflicts with a database outside this registration.');
  const app = apps.find(row => row.domain === plan.host || row.destinations?.some(destination => destination.uri === plan.host));
  if ((app?.id || null) !== (registration.appId || null)) throw new Error('The subdomain already has an Access application outside this registration.');
  const workerOwned = registration.databaseId && existingWorker?.bindings?.some(binding => binding.name === 'TALLY_DB' && binding.id === registration.databaseId) &&
    existingWorker.bindings.some(binding => binding.name === 'REPORT_TALLY_GUID' && binding.text === registration.tallyGuid);
  if (existingWorker && !workerOwned) throw new Error('A Worker with this name already exists outside this registration.');

  if (!database) {
    const created = await api('POST', `${base}/d1/database`, { name:plan.database });
    if (!COMPANY_GUID.test(created?.uuid || '')) throw new Error('Cloudflare did not return a D1 database ID.');
    await checkpoint({ databaseId:created.uuid });
  }
  const query = `${base}/d1/database/${registration.databaseId}/query`;
  if (!registration.databaseInitialized) {
    await api('POST', query, { sql:`${schema}\n${companyIdentitySchema};` });
    await api('POST', query, {
      sql:'INSERT OR IGNORE INTO reporting_company_identity(id,slug,tally_guid,tally_name) VALUES (1,?,?,?)', params:[plan.slug,registration.tallyGuid,plan.tallyName],
    });
  }
  const settings = await api('POST', query, { sql:'SELECT slug,tally_guid,tally_name FROM reporting_company_identity WHERE id=1' });
  const row = settings[0]?.results?.[0];
  if (row?.slug !== plan.slug || row.tally_guid !== registration.tallyGuid || companyNameKey(row.tally_name) !== companyNameKey(plan.tallyName)) throw new Error('The target D1 company identity could not be verified.');
  if (!registration.databaseInitialized) await checkpoint({ databaseInitialized:true });
  if (!app) {
    const created = await api('POST', accessApps, {
      name:`${plan.name} Reporting`, type:'self_hosted', domain:plan.host, session_duration:'24h',
      allowed_idps:[otpProviders[0].id], auto_redirect_to_identity:true,
    });
    if (!COMPANY_GUID.test(created?.id || '') || !/^[a-f0-9]{64}$/i.test(created?.aud || '')) throw new Error('Cloudflare did not return the Access application ID and audience.');
    await checkpoint({ appId:created.id, audience:created.aud });
  } else if (app.aud !== registration.audience) throw new Error('The Access application audience has changed.');

  const policyPath = `${accessApps}/${registration.appId}/policies`;
  const policies = await api('GET', policyPath);
  if (!registration.policyId) {
    if (policies.length) throw new Error('The Access application has an unrecognized policy. Review it before retrying.');
    const policy = await api('POST', policyPath, { name:'Company members', decision:'allow', precedence:1, include:[{email:{email:plan.ownerEmail}}] });
    if (!COMPANY_GUID.test(policy?.id || '')) throw new Error('Cloudflare did not return the company policy ID.');
    await checkpoint({ policyId:policy.id });
  } else if (!policies.some(policy => policy.id === registration.policyId && policy.decision === 'allow' && policy.include?.some(rule => rule.email?.email === plan.ownerEmail))) {
    throw new Error('The company owner is missing from its Access policy.');
  }

  const config = await writeConfig(companyWorkerConfig(plan, registration, account));
  if (!registration.workerDeployed || !existingWorker) {
    if (!existingWorker) await deployWorker(config);
    await checkpoint({ workerDeployed:true, policySecretInstalled:existingWorker ? !!registration.policySecretInstalled : false });
  }
  if (!registration.policySecretInstalled) {
    await setPolicySecret(config);
    await checkpoint({ policySecretInstalled:true });
  }
  if (!route) {
    const created = await api('PUT', `${base}/workers/domains`, { hostname:plan.host,service:plan.worker,zone_id:account.zoneId });
    if (created?.hostname !== plan.host || created.service !== plan.worker || created.zone_id !== account.zoneId || created.enabled === false || created.previews_enabled === true) throw new Error('Cloudflare did not confirm the company hostname.');
    await checkpoint({ hostnameAttached:true });
  } else if (!registration.hostnameAttached) await checkpoint({ hostnameAttached:true });
  return registration;
}

function runNode(args, { env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd:cloudDir, env:env || process.env, windowsHide:true, stdio:[input ? 'pipe' : 'ignore','inherit','inherit'] });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`Company setup command failed (exit ${code}).`)));
    if (input) { child.stdin.on('error', reject); child.stdin.end(input); }
  });
}

async function main() {
  const [source, flag, ...extra] = process.argv.slice(2);
  if (!source || (flag && flag !== '--apply') || extra.length) throw new Error('Usage: node cloudflare/provision-company.mjs <company.json> [--apply]');
  const plan = planCompanySite(JSON.parse((await fs.readFile(source,'utf8')).replace(/^\uFEFF/,'')), process.env.CLOUDFLARE_ZONE_NAME);
  if (flag !== '--apply') { console.log(JSON.stringify({ mode:'plan', ...plan }, null, 2)); return; }
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  const policyToken = process.env.CF_ACCESS_POLICY_TOKEN;
  const id = process.env.CLOUDFLARE_ACCOUNT_ID;
  const zoneId = process.env.CLOUDFLARE_ZONE_ID;
  const teamDomain = process.env.CF_ACCESS_TEAM_DOMAIN?.replace(/\/$/,'');
  if (!apiToken || !policyToken || !accountIdPattern.test(id || '') || !accountIdPattern.test(zoneId || '') || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/i.test(teamDomain || '')) {
    throw new Error('Set the Cloudflare account ID, zone ID, Access team domain, provisioning token and separate Access policy token.');
  }
  if (apiToken === policyToken) throw new Error('Use a separate, restricted Access policy token for the company Worker.');
  if (/@example\.(?:com|net|org)$/i.test(plan.ownerEmail)) throw new Error('Replace the example owner email before creating a live company site.');
  const account = { id, zoneId, teamDomain };
  const tallyGuid = await verifyTallyCompany(plan);
  const directory = path.join(projectDir,'.local','companies',plan.slug);
  await fs.mkdir(directory,{recursive:true});
  // All companies build from the same generated Worker asset directory.
  const lockFile = path.join(path.dirname(directory),'provision.lock');
  const lock = await fs.open(lockFile,'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error(`Company setup is already running or has an interrupted lock at ${lockFile}.`);
    throw error;
  });
  try {
    await lock.writeFile(String(process.pid));
    const recordFile = path.join(directory,'registration.json');
    const save = async record => {
      const pending = `${recordFile}.tmp`;
      await fs.writeFile(pending,JSON.stringify(record,null,2));
      await fs.rename(pending,recordFile);
    };
    const input = { plan, account, tallyGuid };
    let registration = await fs.readFile(recordFile,'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (registration && JSON.stringify({plan:registration.plan,account:registration.account,tallyGuid:registration.tallyGuid}) !== JSON.stringify(input)) throw new Error('The existing company registration has different inputs. Use the same profile to resume this setup.');
    if (!registration) { registration = input; await save(registration); }
    const schema = await fs.readFile(path.join(projectDir,'server','local-schema.sql'),'utf8');
    const configPath = path.join(directory,'wrangler.json');
    const wrangler = path.join(cloudDir,'node_modules','wrangler','bin','wrangler.js');
    await fs.access(wrangler);
    await provisionCompany({
      plan, account, api:cloudflareClient(apiToken), registration, save, schema,
      writeConfig:async config => { await fs.writeFile(configPath,JSON.stringify(config,null,2)); return configPath; },
      deployWorker:async config => {
        await runNode([path.join(cloudDir,'build-assets.mjs')]);
        await runNode([wrangler,'deploy','--config',config]);
      },
      setPolicySecret:config => runNode([wrangler,'secret','put','CF_ACCESS_API_TOKEN','--config',config],{input:policyToken+'\n'}),
    });
    console.log(`Company site configured at ${plan.siteUrl}. The site will show a waiting state until its first verified snapshot is published.`);
    console.log(`Company registration saved at ${recordFile}`);
  } finally {
    await lock.close();
    await fs.unlink(lockFile);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
