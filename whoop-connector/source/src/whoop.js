// Whoop API v2 access and token handling.
const AUTH = 'https://api.prod.whoop.com/oauth/oauth2/auth';
const TOKEN = 'https://api.prod.whoop.com/oauth/oauth2/token';
const API = 'https://api.prod.whoop.com/developer';
const SCOPES = 'offline read:recovery read:cycles read:sleep read:workout read:profile read:body_measurement';
const LOCK_MS = 20000;
const RECONNECT =
  'Access to Whoop has expired or was revoked. In Claude, open the connector settings, disconnect the Whoop connector, then connect it again.';

export class WhoopError extends Error {
  constructor(publicMessage) {
    super(publicMessage);
    this.publicMessage = publicMessage;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function authorizeUrl(env, origin, state) {
  const u = new URL(AUTH);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: env.WHOOP_CLIENT_ID,
    redirect_uri: `${origin}/callback`,
    scope: SCOPES,
    state,
  });
  return u.href;
}

async function tokenRequest(env, params) {
  const res = await fetch(TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: env.WHOOP_CLIENT_ID, client_secret: env.WHOOP_CLIENT_SECRET }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    const err = new WhoopError(`Whoop refused the connection (code ${res.status}). Check the Client ID, the Client Secret and the Redirect URL.`);
    err.status = res.status;
    throw err;
  }
  const t = await res.json();
  return { access: t.access_token, refresh: t.refresh_token, expires: Date.now() + t.expires_in * 1000 };
}

export const exchangeCode = (env, origin, code) =>
  tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: `${origin}/callback` });

// The first Whoop account to connect becomes the owner; all others are refused.
export async function connectOwner(env, t) {
  const res = await fetch(`${API}/v2/user/profile/basic`, {
    headers: { Authorization: `Bearer ${t.access}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new WhoopError(`Whoop did not return the profile (code ${res.status}).`);
  const userId = String((await res.json()).user_id);
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS whoop (id INTEGER PRIMARY KEY CHECK (id = 1), user_id TEXT NOT NULL, access TEXT, refresh TEXT, expires INTEGER NOT NULL, lock_until INTEGER NOT NULL DEFAULT 0)',
  ).run();
  const r = await env.DB.prepare(
    `INSERT INTO whoop (id, user_id, access, refresh, expires, lock_until) VALUES (1, ?1, ?2, ?3, ?4, 0)
     ON CONFLICT (id) DO UPDATE SET access = ?2, refresh = ?3, expires = ?4, lock_until = 0 WHERE user_id = ?1`,
  ).bind(userId, t.access, t.refresh ?? null, t.expires).run();
  return r.meta.changes ? userId : null;
}

// Whoop invalidates the old token on every refresh: a database lock prevents two
// simultaneous refreshes, which would cut off access.
async function accessToken(env, rejected) {
  for (let i = 0; i < 50; i++) {
    const row = await env.DB.prepare('SELECT * FROM whoop WHERE id = 1').first();
    if (!row) throw new WhoopError(RECONNECT);
    const now = Date.now();
    if (row.access && row.access !== rejected && row.expires > now + 60000) return row.access;
    if (!row.refresh) throw new WhoopError(RECONNECT);
    const lock = await env.DB.prepare('UPDATE whoop SET lock_until = ?1 WHERE id = 1 AND lock_until < ?2 AND refresh = ?3')
      .bind(now + LOCK_MS, now, row.refresh).run();
    if (!lock.meta.changes) {
      await sleep(500);
      continue;
    }
    try {
      const t = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: row.refresh, scope: 'offline' });
      await env.DB.prepare('UPDATE whoop SET access = ?1, refresh = ?2, expires = ?3, lock_until = 0 WHERE id = 1 AND refresh = ?4')
        .bind(t.access, t.refresh ?? row.refresh, t.expires, row.refresh).run();
      return t.access;
    } catch (e) {
      const dead = e.status === 400 || e.status === 401;
      await env.DB.prepare(`UPDATE whoop SET lock_until = 0${dead ? ', access = NULL, refresh = NULL' : ''} WHERE id = 1 AND refresh = ?1`)
        .bind(row.refresh).run();
      throw new WhoopError(dead ? RECONNECT : 'Whoop is not responding right now. Try again in a few minutes.');
    }
  }
  throw new WhoopError('Whoop is not responding right now. Try again in a few minutes.');
}

export async function get(env, path, params = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  let token = await accessToken(env);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    if (res.ok) return res.json();
    await res.body?.cancel();
    if (res.status === 401 && attempt === 0) {
      token = await accessToken(env, token);
      continue;
    }
    if (res.status === 401) throw new WhoopError(RECONNECT);
    if (res.status === 429) throw new WhoopError('Whoop is limiting the number of requests. Try again in a minute.');
    throw new WhoopError(`Whoop returned an error (code ${res.status}).`);
  }
}

export async function list(env, path, start, end) {
  const out = [];
  let nextToken;
  do {
    const p = await get(env, path, { limit: 25, start: start.toISOString(), end: end?.toISOString(), nextToken });
    out.push(...(p.records || []));
    nextToken = p.next_token;
  } while (nextToken && out.length < 1000);
  return out;
}
