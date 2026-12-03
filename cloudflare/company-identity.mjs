export const COMPANY_SCHEMA = 'legacy_automotive';
export const COMPANY_GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const companyNameKey = value => String(value ?? '').trim().toUpperCase();

export const companyIdentitySchema = `CREATE TABLE IF NOT EXISTS reporting_company_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1), slug TEXT NOT NULL, tally_guid TEXT NOT NULL, tally_name TEXT NOT NULL
)`;

export async function companySiteState(env) {
  const db = env.TALLY_DB;
  const identity = await db.prepare('SELECT slug,tally_guid,tally_name FROM reporting_company_identity WHERE id=1').first();
  if (!identity || identity.slug !== env.REPORT_COMPANY_SLUG || identity.tally_guid !== env.REPORT_TALLY_GUID ||
      companyNameKey(identity.tally_name) !== companyNameKey(env.REPORT_TALLY_COMPANY)) return 'mismatch';
  const { results } = await db.prepare(`SELECT name,value FROM ${COMPANY_SCHEMA}__config WHERE name IN ('Company Name','Snapshot Revision','Tally Company GUID')`).all();
  const snapshot = Object.fromEntries(results.map(row => [row.name, row.value]));
  if (!snapshot['Snapshot Revision']) return 'awaiting_snapshot';
  return companyNameKey(snapshot['Company Name']) === companyNameKey(identity.tally_name) &&
    snapshot['Tally Company GUID'] === identity.tally_guid ? 'ready' : 'mismatch';
}
