// Personal MCP connector: reads its owner's Whoop data for Claude.
// Read-only. Settings expected in Cloudflare:
//   KV  OAUTH_KV            sessions between Claude and this connector
//   D1  DB                  Whoop token
//   Secrets WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET
import {
  OAuthProvider,
  AuthorizationError,
  authorizationErrorRedirect,
} from '@cloudflare/workers-oauth-provider';
import { exchangeCode, connectOwner, authorizeUrl } from './whoop.js';
import { handleMcp } from './mcp.js';

const CLAUDE_CALLBACKS = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
]);
const DAY = 86400;

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title, body, { status = 200, headers = new Headers() } = {}) {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:17px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;color:#1c1c1a;background:#faf9f6}h1{font-size:1.5rem}button{font:inherit;padding:.6rem 1.1rem;border-radius:.5rem;border:1px solid #1c1c1a;background:#fff;cursor:pointer;margin-right:.5rem}button.ok{background:#1c1c1a;color:#fff}code{word-break:break-all}</style>
<h1>${esc(title)}</h1>${body}</html>`,
    { status, headers },
  );
}

const redirect = (to, headers = new Headers()) => {
  headers.set('Location', to);
  return new Response(null, { status: 302, headers });
};

function missingSettings(env) {
  return ['OAUTH_KV', 'DB', 'WHOOP_CLIENT_ID', 'WHOOP_CLIENT_SECRET'].filter((k) => !env[k]);
}

function home(origin, env) {
  const missing = missingSettings(env);
  const state = missing.length
    ? `<p><strong>Missing settings:</strong> ${missing.map((m) => `<code>${m}</code>`).join(', ')}</p>`
    : '<p>All settings are in place.</p>';
  return page(
    'Whoop connector',
    `${state}<p>Redirect URL to register with Whoop:<br><code>${esc(origin)}/callback</code></p><p>Address to give Claude:<br><code>${esc(origin)}/mcp</code></p>`,
  );
}

async function authorizePage(req, oauth) {
  const request = await oauth.parseAuthRequest(req);
  const d = await oauth.describeConsent(request);
  const consent = await oauth.beginConsent(request);
  return page(
    'Allow access to your Whoop data?',
    `<p>The app calling itself <strong>${esc(d.clientName)}</strong> will be able to read your recovery, sleep, strain, workouts and body measurements. It cannot change anything.</p>
<p>Access will be sent to <strong>${esc(d.redirectHost)}</strong>. Continue only if you just started connecting from Claude.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(consent.handle)}"><button class="ok" name="decision" value="approve">Continue to Whoop</button><button name="decision" value="deny">Decline</button></form>`,
    { headers: consent.headers },
  );
}

async function authorizeSubmit(req, env, oauth, origin) {
  const form = await req.formData();
  const handle = String(form.get('handle') || '');
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(req, handle);
    return redirect(denied.redirectTo, denied.headers);
  }
  const approved = await oauth.approveConsent(req, handle);
  const up = await oauth.beginUpstream(approved.request, { headers: approved.headers });
  // Whoop asks for an 8-character state, so it gets a short alias of the real one.
  const alias = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => (b % 32).toString(32)).join('');
  await env.OAUTH_KV.put(`whoop-state:${alias}`, up.state, { expirationTtl: 600 });
  return redirect(authorizeUrl(env, origin, alias), up.headers);
}

async function callback(req, env, oauth, origin) {
  const url = new URL(req.url);
  const key = `whoop-state:${url.searchParams.get('state') || ''}`;
  const state = await env.OAUTH_KV.get(key);
  if (!state) return page('Connection expired', '<p>Start connecting again from Claude.</p>', { status: 400 });
  await env.OAUTH_KV.delete(key);
  const full = new URL(url);
  full.searchParams.set('state', state);
  // Also checks that the callback arrives in the browser that started the connection.
  const { request, headers } = await oauth.finishUpstream(new Request(full, req));
  const code = url.searchParams.get('code');
  if (url.searchParams.get('error') || !code) {
    return redirect(authorizationErrorRedirect(request, 'access_denied'), headers);
  }
  const tokens = await exchangeCode(env, origin, code);
  const userId = await connectOwner(env, tokens);
  if (!userId) {
    return page('Account not allowed', '<p>This connector is already linked to another Whoop account.</p>', { status: 403, headers });
  }
  const { redirectTo } = await oauth.completeAuthorization({
    request,
    userId,
    metadata: {},
    scope: request.scope,
    props: { userId },
  });
  return redirect(redirectTo, headers);
}

const site = {
  async fetch(req, env) {
    const { pathname, origin } = new URL(req.url);
    const oauth = env.OAUTH_PROVIDER;
    try {
      if (pathname === '/' && req.method === 'GET') return home(origin, env);
      if (pathname === '/authorize' && req.method === 'GET') return await authorizePage(req, oauth);
      if (pathname === '/authorize' && req.method === 'POST') return await authorizeSubmit(req, env, oauth, origin);
      if (pathname === '/callback' && req.method === 'GET') return await callback(req, env, oauth, origin);
      return new Response('Not found', { status: 404 });
    } catch (e) {
      if (e instanceof AuthorizationError) {
        if (e.redirectTo) return redirect(e.redirectTo);
        return page('Could not connect', `<p>${esc(e.description)}</p><p>Start connecting again from Claude.</p>`, { status: 400 });
      }
      console.error(e?.message);
      return page('Could not connect', `<p>${esc(e?.publicMessage || 'Unexpected error.')}</p>`, { status: 502 });
    }
  },
};

const providers = new Map();
function providerFor(origin) {
  if (!providers.has(origin)) {
    providers.set(
      origin,
      new OAuthProvider({
        apiRoute: '/mcp',
        apiHandler: { fetch: (req, env) => handleMcp(req, env) },
        defaultHandler: site,
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/oauth/token',
        clientRegistrationEndpoint: '/oauth/register',
        clientRegistrationTTL: undefined,
        refreshTokenTTL: 90 * DAY,
        refreshTokenIdleTTL: 90 * DAY,
        scopesSupported: ['whoop:read', 'offline_access'],
        requiredScopes: ['whoop:read'],
        resourceMetadata: {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          resource_name: 'Personal Whoop',
        },
        // Only Claude can register as a client.
        clientRegistrationCallback: ({ clientMetadata }) => {
          const uris = clientMetadata.redirect_uris;
          if (!Array.isArray(uris) || !uris.length || !uris.every((u) => CLAUDE_CALLBACKS.has(u))) {
            return { code: 'invalid_redirect_uri', description: 'Client not allowed' };
          }
        },
      }),
    );
  }
  return providers.get(origin);
}

export default {
  fetch(req, env, ctx) {
    const { origin, pathname } = new URL(req.url);
    if (missingSettings(env).length) {
      return pathname === '/' ? home(origin, env) : new Response('Missing settings: open the home page.', { status: 503 });
    }
    return providerFor(origin).fetch(req, env, ctx);
  },
};
