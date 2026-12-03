import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../server/public/index.html', import.meta.url), 'utf8');
const start = html.indexOf('async function authorizeBrowserExport(');
const end = html.indexOf('async function authorizeAllPages(', start);
assert.ok(start > 0 && end > start);
const source = html.slice(start, end);

test('browser export permission check fails closed while offline', async () => {
  const messages = [];
  const check = new Function('AUTH', 'accessRequest', 'alert', `${source}; return authorizeBrowserExport;`)(
    { accessV2: true }, async () => { throw new Error('Connection unavailable'); }, message => messages.push(message),
  );
  assert.equal(await check('pdf', 'sales'), false);
  assert.match(messages[0], /Connection unavailable/);
});

test('browser export permission check sends both format and actual report', async () => {
  const calls = [];
  const check = new Function('AUTH', 'accessRequest', 'alert', `${source}; return authorizeBrowserExport;`)(
    { accessV2: true }, async (path, method, body) => { calls.push({ path, method, body }); return { allowed: false }; }, () => {},
  );
  assert.equal(await check('excel', 'budget'), false);
  assert.deepEqual(calls, [{ path: '/api/access/export-authorize', method: 'POST', body: { format: 'excel', page: 'budget' } }]);
});
