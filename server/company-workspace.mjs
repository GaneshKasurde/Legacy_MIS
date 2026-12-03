import fs from 'node:fs';
import path from 'node:path';
import { COMPANY_GUID, COMPANY_SCHEMA, companyNameKey } from '../cloudflare/company-identity.mjs';

export function companyWorkspace(projectDir, slug) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug === 'legacy-automotive') throw new Error('Select a registered company workspace.');
  const directory = path.join(projectDir,'.local','companies',slug);
  const registration = JSON.parse(fs.readFileSync(path.join(directory,'registration.json'),'utf8'));
  const { plan, account, tallyGuid, databaseId, databaseInitialized, hostnameAttached } = registration;
  const wranglerPath = path.join(directory,'wrangler.json');
  const config = JSON.parse(fs.readFileSync(wranglerPath,'utf8'));
  const binding = config.d1_databases?.find(db => db.binding === 'TALLY_DB');
  const resourceName = `peepal360-${slug}`;
  if (!databaseInitialized || !hostnameAttached || plan?.slug !== slug || plan.host !== `${slug}.${plan.zone}` ||
      plan.siteUrl !== `https://${plan.host}` || plan.database !== resourceName || config.name !== resourceName ||
      !COMPANY_GUID.test(databaseId || '') || !COMPANY_GUID.test(tallyGuid || '') || !/^[\da-f]{32}$/i.test(account?.id || '') ||
      config.account_id !== account.id || binding?.database_id !== databaseId || binding.database_name !== resourceName ||
      config.vars?.DB_SCHEMA !== COMPANY_SCHEMA || config.vars?.SITE_URL !== plan.siteUrl ||
      config.vars?.REPORT_COMPANY_SLUG !== slug || config.vars?.REPORT_TALLY_COMPANY !== plan.tallyName ||
      config.vars?.REPORT_TALLY_GUID !== tallyGuid) {
    throw new Error(`The Cloudflare registration for ${slug} does not match its company or database.`);
  }
  return { directory, wranglerPath, plan, tallyGuid, databaseId };
}

export function assertCompanySnapshot(meta, workspace) {
  if (companyNameKey(meta?.['Company Name']) !== companyNameKey(workspace.plan.tallyName) ||
      meta?.['Tally Company GUID'] !== workspace.tallyGuid || !meta?.['Snapshot Revision']) {
    throw new Error(`Run a fresh scan for ${workspace.plan.tallyName} before publishing to ${workspace.plan.host}.`);
  }
}
