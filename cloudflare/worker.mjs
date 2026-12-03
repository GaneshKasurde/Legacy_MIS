import { env as workerEnv } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import http from 'node:http';
import imageFiles from './image-files.json' with { type: 'json' };
import initialMappings from '../server/bike-name-mapping.json' with { type: 'json' };
import initialAllowlist from '../server/allowlist.json' with { type: 'json' };
import { executeD1Query } from './d1-compat.mjs';
import { accessSignInResponse, verifiedAccessEmail } from './access-identity.mjs';
import { migrateAccess, claimAccessSession, handleAccessApi, authorizeExport, authorizeVoucherDetails, audit } from './access-service.mjs';
import { directExportRoute, normalizeEmail } from './access-rules.mjs';
import { companySiteState } from './company-identity.mjs';

let accessMigrationPromise;
function deviceLimitPage() {
  // Keep this independent of the application bundle: a user sees it precisely
  // when the bundle cannot be opened because another device owns the limit.
  return new Response(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Device sign-in limit</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7fb;color:#17233b;font:16px system-ui,-apple-system,Segoe UI,sans-serif}.card{box-sizing:border-box;width:min(92vw,460px);margin:24px;padding:28px;border:1px solid #d8e1ef;border-radius:18px;background:#fff;box-shadow:0 16px 45px #18345b18}h1{font-size:22px;margin:0 0 10px}p{color:#52637c;line-height:1.55}button{width:100%;margin-top:12px;padding:13px 16px;border:0;border-radius:9px;background:#14213a;color:#fff;font-weight:700;font-size:15px}small{display:block;margin-top:14px;color:#71809a;line-height:1.45}</style><main class="card"><h1>Device sign-in limit reached</h1><p>Your account is currently signed in on another device. Continue below to sign out your previous app session, then this phone will open the dashboard.</p><button id="continue">Sign out previous device and continue</button><small>This signs out only this application's sessions. Your Cloudflare Access account remains protected.</small></main><script>document.getElementById('continue').onclick=async()=>{const b=document.getElementById('continue');b.disabled=true;b.textContent='Signing out previous device…';try{const r=await fetch('/api/access/device-recovery',{method:'POST'});if(!r.ok)throw Error();location.reload()}catch{b.disabled=false;b.textContent='Could not continue — try again'}}</script></html>`, { status: 409, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' } });
}

globalThis.__TALLY_WORKER_ENV = workerEnv;
globalThis.__TALLY_IMAGE_FILES = imageFiles;
globalThis.__TALLY_DEFAULT_MAPPINGS = initialMappings;
globalThis.__TALLY_ALLOWLIST = initialAllowlist;

const { app } = await import('../server/index.mjs');
const expressHandler = httpServerHandler(http.createServer(app));

export default {
  async fetch(request, env, ctx) {
    globalThis.__TALLY_WORKER_ENV = env;
    const url = new URL(request.url);
    const path = url.pathname;
    const companySite = !!env.REPORT_COMPANY_SLUG;
    if (companySite && (env.AUTH_MODE !== 'access_v2' || url.origin !== env.SITE_URL || path === '/__internal/d1')) {
      return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (path === '/__internal/d1') return executeD1Query(request, env);
    if (env.AUTH_MODE === 'access_v2') {
      let identity;
      try { identity = await verifiedAccessEmail(request, env); }
      catch (error) { console.error('Access verification failed:', error.message); }
      if (!identity) return accessSignInResponse(request, env);
      let dataState = 'ready';
      if (companySite) {
        try {
          if (!normalizeEmail(env.OWNER_EMAIL)) throw new Error('Company owner is not configured.');
          dataState = await companySiteState(env);
          if (dataState === 'mismatch') throw new Error('Reporting database does not match its company.');
        } catch (error) {
          console.error('Company database check failed:', error.message);
          return Response.json({ error: 'The company reporting snapshot is unavailable.' }, { status: 503, headers: { 'Cache-Control': 'private, no-store' } });
        }
      }
      if (!accessMigrationPromise) accessMigrationPromise = migrateAccess(env.TALLY_DB, env.OWNER_EMAIL).catch(error => { accessMigrationPromise = null; throw error; });
      try { await accessMigrationPromise; }
      catch (error) { console.error('Access setup failed:', error.message); return new Response('Access service unavailable', { status: 503 }); }
      // Only a dashboard navigation or an API call represents use of the
      // application. Static assets are protected by Access but must not each
      // become a new "device" while the browser is still saving its cookie.
      const acceptsHtml = /\btext\/html\b/i.test(request.headers.get('Accept') || '');
      const trackDevice = path !== '/api/access/device-recovery' && (acceptsHtml || /^\/(?:api|auth)(?:\/|$)/.test(path));
      let claim;
      try { claim = await claimAccessSession(request, env.TALLY_DB, identity, env.OWNER_EMAIL, { trackDevice }); }
      catch (error) { console.error('Session check failed:', error.message); return new Response('Access service unavailable', { status: 503 }); }
      if (claim.error) {
        if (claim.error.status === 409 && acceptsHtml) return deviceLimitPage();
        return claim.error;
      }
      const origin = request.headers.get('Origin');
      if (!['GET','HEAD','OPTIONS'].includes(request.method) && origin !== new URL(request.url).origin) {
        return Response.json({ error: 'Cross-origin request denied.' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
      }
      const settingsApi = /^\/api\/(?:budget(?:\/|$)|gallery(?:\/|$)|databases(?:\/|$)|config(?:\/|$)|users(?:\/|$)|security(?:\/|$)|local-cloud-sync(?:\/|$)|vehicle-images(?:\/|$))/;
      if (claim.user.role !== 'admin' && settingsApi.test(path) && path !== '/api/security/guard-event') return Response.json({error:'Admin access required for Settings.'},{status:403});
      const viewerReadPosts = new Set(['/api/ai-insights', '/api/masters-validation', '/api/ims-validation', '/api/einv-validation']);
      if (claim.user.role !== 'admin' && !['GET','HEAD','OPTIONS'].includes(request.method)
          && !path.startsWith('/api/access/')
          && !(request.method === 'POST' && (viewerReadPosts.has(path) || path === '/api/security/guard-event'))) {
        return Response.json({ error: 'Admin access required.' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
      }
      let response;
      if (path.startsWith('/api/access/')) {
        try { response = await handleAccessApi(request, env, identity, ctx); }
        catch (error) { console.error('Access API failed:', error.message); response = Response.json({ error: 'Access service unavailable.' }, { status: 503 }); }
      } else if (dataState === 'awaiting_snapshot') {
        response = acceptsHtml ? new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reports awaiting first publish</title><main><h1>Reports awaiting first publish</h1><p>Ask your Tally operator to publish the first verified snapshot for this company.</p><a href="/cdn-cgi/access/logout">Sign out</a></main></html>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }) : Response.json({ error: 'The company has no published reporting snapshot yet.' }, { status: 503 });
      } else if (/^\/(?:api(?:\/|$)|auth(?:\/|$)|images(?:\/|$)|bg(?:\/|$))/.test(path)) {
        if (path === '/api/security/guard-event' && request.method === 'POST') {
          const event = await request.clone().json().catch(() => ({}));
          const kind = ['screenshot','print','blur'].includes(event.kind) ? event.kind : 'unknown';
          await audit(env.TALLY_DB, identity.email, 'shortcut_reported', '', kind, 'browser_reported');
          response = Response.json({ ok: true, attempts: 0, locked: false });
        } else {
        const exportRoute = directExportRoute(path, request.method, new URL(request.url).searchParams);
        if (exportRoute !== null) {
          const permitted = (path !== '/api/export' || claim.user.role === 'admin') && exportRoute
            && await authorizeExport(env.TALLY_DB, identity.email, exportRoute.format, exportRoute.page, env.OWNER_EMAIL);
          if (!permitted) return Response.json({ error: 'Export is not permitted.' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
        }
        const voucherDetailRoute = request.method === 'GET' && (path === '/api/pl-group-details' || path === '/api/pl-voucher-detail');
        if (voucherDetailRoute && !await authorizeVoucherDetails(env.TALLY_DB, identity.email, env.OWNER_EMAIL)) {
          return Response.json({ error: 'Voucher details are not permitted for this account.' }, { status: 403, headers: { 'Cache-Control': 'private, no-store' } });
        }
        const headers = new Headers(request.headers);
        headers.delete('x-tally-access-email');
        headers.delete('x-tally-access-role');
        headers.set('x-tally-access-email', identity.email);
        headers.set('x-tally-access-role', claim.user.role);
        const syncRequest = /^\/api\/scan(?:-stream|-all)?$/.test(path) && request.method === 'POST';
        if (syncRequest) await audit(env.TALLY_DB, identity.email, 'sync_requested');
        response = await expressHandler.fetch(new Request(request, { headers }), env, ctx);
        if (syncRequest) {
          await audit(env.TALLY_DB, identity.email, 'sync_response_status', '', String(response.status));
        }
        }
      } else response = await env.ASSETS.fetch(request);
      const output = new Response(response.body, response);
      output.headers.set('Cache-Control', 'private, no-store');
      if (claim.cookie) output.headers.append('Set-Cookie', claim.cookie);
      return output;
    }
    if (env.AUTH_MODE === 'access') {
      let identity;
      try { identity = await verifiedAccessEmail(request, env); }
      catch (error) { console.error('Access verification failed:', error.message); }
      if (!identity) return accessSignInResponse(request, env);
      const headers = new Headers(request.headers);
      headers.delete('x-tally-access-email');
      headers.set('x-tally-access-email', identity.email);
      request = new Request(request, { headers });
    }
    if (/^\/(?:api(?:\/|$)|auth(?:\/|$)|images(?:\/|$)|bg(?:\/|$))/.test(path)) {
      return expressHandler.fetch(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};
