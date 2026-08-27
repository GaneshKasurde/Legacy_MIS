import { discovery, buildAuthorizationUrl, authorizationCodeGrant, buildEndSessionUrl, calculatePKCECodeChallenge, randomPKCECodeVerifier, randomState } from 'openid-client';

let _config = null;
const flowStore = new Map();
const FLOW_TTL_MS = 10 * 60 * 1000;

export function kindeConfigured() {
    return !!(process.env.KINDE_DOMAIN && process.env.KINDE_CLIENT_ID && process.env.KINDE_CLIENT_SECRET);
}

export function publicSiteUrl() {
    if (process.env.SITE_URL) return process.env.SITE_URL;
    if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL;
    if (process.env.SITE_HOST) return 'https://' + process.env.SITE_HOST;
    return null;
}

function callbackUri() {
    if (process.env.KINDE_REDIRECT_URL) return process.env.KINDE_REDIRECT_URL;
    const site = publicSiteUrl();
    if (site) return site.replace(/\/+$/, '') + '/auth/kinde/callback';
    return 'http://localhost:' + (process.env.PORT || 3001) + '/auth/kinde/callback';
}

async function getConfig() {
    if (_config) return _config;
    _config = await discovery(
        new URL(process.env.KINDE_DOMAIN),
        process.env.KINDE_CLIENT_ID,
        {
            client_secret: process.env.KINDE_CLIENT_SECRET,
            redirect_uris: [callbackUri()],
            token_endpoint_auth_method: 'client_secret_post',
            response_types: ['code']
        });
    return _config;
}

export function startKindeFlow(device) {
    const configPromise = getConfig();
    const state = randomState();
    const codeVerifier = randomPKCECodeVerifier();
    flowStore.set(state, { codeVerifier, device: device || null, created: Date.now() });
    const redirUri = callbackUri();
    console.log('[Kinde] redirect_uri:', redirUri);
    return {
        async buildUrl() {
            const config = await configPromise;
            return buildAuthorizationUrl(config, {
                scope: 'openid profile email',
                state,
                code_challenge: await calculatePKCECodeChallenge(codeVerifier),
                code_challenge_method: 'S256',
                redirect_uri: redirUri
            });
        },
        state
    };
}

function pruneFlows() {
    const now = Date.now();
    for (const [k, v] of flowStore) {
        if (now - v.created > FLOW_TTL_MS) flowStore.delete(k);
    }
}

export async function completeKindeFlow(req) {
    pruneFlows();
    const config = await getConfig();
    const state = String(req.query.state || '');
    const flow = flowStore.get(state);
    if (!flow) {
        throw new Error('Kinde state not found or expired — please sign in again.');
    }
    flowStore.delete(state);
    const proto = req.get('x-forwarded-proto') || req.protocol;
    const currentUrl = new URL(proto + '://' + req.get('host') + req.originalUrl);
    const redirUri = callbackUri();
    console.log('[Kinde] token exchange - redirect_uri:', redirUri, 'state:', state.slice(0, 8) + '...', 'code:', !!req.query.code);
    try {
        const tokenSet = await authorizationCodeGrant(config, currentUrl, {
            expectedState: state,
            pkceCodeVerifier: flow.codeVerifier,
            redirect_uri: redirUri
        });
        const claims = tokenSet.claims();
        const email = String(claims.email || '').toLowerCase().trim();
        const name = String(claims.name || claims.given_name || claims.preferred_username || '');
        console.log('[Kinde] token exchange OK, email:', email);
        return { email, name, device: flow.device || null };
    } catch (e) {
        console.error('[Kinde] authorizationCodeGrant error:', e.message);
        if (e.body) console.error('[Kinde] error body:', JSON.stringify(e.body));
        if (e.response) console.error('[Kinde] error status:', e.response.status);
        throw e;
    }
}

export async function kindeLogoutUrl(postLogoutRedirectUri) {
    const config = await getConfig();
    return buildEndSessionUrl(config, { post_logout_redirect_uri: postLogoutRedirectUri }).toString();
}
