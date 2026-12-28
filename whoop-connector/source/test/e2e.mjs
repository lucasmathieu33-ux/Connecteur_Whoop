import { Miniflare, Response as MfResponse } from 'miniflare';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const O = 'https://whoop.test.workers.dev', CB = 'https://claude.ai/api/mcp/auth_callback';
let userId = 42, valid = 'a0', refresh = 'r0', n = 0, refreshes = 0, reuse = 0, down = false, dead = false, calls = [];
const now = Date.now(), H = 3600e3, iso = (t) => new Date(t).toISOString();
const J = (b, status = 200) => new MfResponse(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const nights = [...Array(30)].map((_, i) => ({ i, start: now - i * 24 * H - 10 * H, end: now - i * 24 * H - 2 * H }));
async function whoop(req) {
  const u = new URL(req.url); calls.push(u.pathname + u.search);
  if (u.pathname === '/oauth/oauth2/token') {
    const p = new URLSearchParams(await req.text());
    assert.equal(p.get('client_secret'), 'sec');
    if (p.get('grant_type') === 'refresh_token') {
      if (down) return J({}, 503);
      if (dead || p.get('refresh_token') !== refresh) { reuse++; return J({ error: 'invalid_grant' }, 400); }
      refreshes++; await new Promise((r) => setTimeout(r, 200));
    }
    n++; valid = 'a' + n; refresh = 'r' + n;
    return J({ access_token: valid, refresh_token: refresh, expires_in: 3600 });
  }
  if (req.headers.get('authorization') !== 'Bearer ' + valid) return J({}, 401);
  const page = (rows) => { const s = +(u.searchParams.get('nextToken') || 0), L = +u.searchParams.get('limit'); assert.ok(L <= 25); const r = rows.filter((x) => Date.parse(x.start || x.created_at) >= Date.parse(u.searchParams.get('start'))); return J({ records: r.slice(s, s + L), next_token: s + L < r.length ? String(s + L) : null }); };
  const tz = '+01:00';
  switch (u.pathname.replace('/developer', '')) {
    case '/v2/user/profile/basic': return J({ user_id: userId });
    case '/v2/user/measurement/body': return J({ height_meter: 1.75, weight_kilogram: 70, max_heart_rate: 190 });
    case '/v2/cycle': return page(nights.map((x) => ({ id: x.i, start: iso(x.start), end: x.i ? iso(x.start + 24 * H) : null, timezone_offset: tz, score_state: 'SCORED', score: { strain: 10.04, kilojoule: 4184 } })));
    case '/v2/recovery': return page(nights.map((x) => ({ cycle_id: x.i, sleep_id: 's' + x.i, created_at: iso(x.end), score_state: x.i === 3 ? 'PENDING_SCORE' : 'SCORED', ...(x.i === 3 ? {} : { score: { recovery_score: 70, hrv_rmssd_milli: 60.26, resting_heart_rate: 60 } }) })));
    case '/v2/activity/sleep': return page(nights.map((x) => ({ id: 's' + x.i, cycle_id: x.i, start: iso(x.start), end: iso(x.end), timezone_offset: tz, nap: false, score_state: 'SCORED', score: { stage_summary: { total_in_bed_time_milli: 8 * H, total_awake_time_milli: H, total_light_sleep_time_milli: 4 * H, total_slow_wave_sleep_time_milli: 1.5 * H, total_rem_sleep_time_milli: 1.5 * H, sleep_cycle_count: 4, disturbance_count: 9 }, sleep_needed: { baseline_milli: 7.5 * H, need_from_sleep_debt_milli: H, need_from_recent_strain_milli: 0, need_from_recent_nap_milli: 0 }, sleep_performance_percentage: 82 } })));
    case '/v2/activity/workout': return page([{ start: iso(now - 30 * H), end: iso(now - 29 * H), timezone_offset: tz, sport_name: 'running', score_state: 'SCORED', score: { strain: 12.3, average_heart_rate: 140, max_heart_rate: 165, kilojoule: 3000, distance_meter: 10050, zone_durations: { zone_zero_milli: 0, zone_one_milli: 6e5, zone_two_milli: 12e5, zone_three_milli: 18e5, zone_four_milli: 0, zone_five_milli: 0 } } }]);
  }
  return J({}, 404);
}
const mf = new Miniflare({ modules: true, script: readFileSync(process.argv[2], 'utf8'), compatibilityDate: '2025-06-01', kvNamespaces: ['OAUTH_KV'], d1Databases: ['DB'], bindings: { WHOOP_CLIENT_ID: 'cid', WHOOP_CLIENT_SECRET: 'sec' }, outboundService: whoop });
const f = (u, i = {}) => mf.dispatchFetch(u.toString().startsWith('http') ? u : O + u, { redirect: 'manual', ...i });
const ok = (s) => console.log('ok -', s);

let r = await f('/mcp', { method: 'POST', body: '{}' });
assert.equal(r.status, 401); assert.match(r.headers.get('www-authenticate'), /resource_metadata=/); ok('401 without a token');
const prm = await (await f(/resource_metadata="([^"]+)"/.exec(r.headers.get('www-authenticate'))[1])).json();
assert.equal(prm.resource, O + '/mcp');
const as = await (await f('/.well-known/oauth-authorization-server')).json();
assert.deepEqual(as.code_challenge_methods_supported, ['S256']); ok('OAuth discovery');
const reg = (uri) => f(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [uri], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
assert.equal((await reg('https://evil.example/cb')).status, 400); ok('other client refused');
const c = await reg(CB); assert.equal(c.status, 201); const { client_id } = await c.json();

async function login({ cookies = true } = {}) {
  const ver = crypto.randomBytes(40).toString('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CB, state: 'claudestate', code_challenge: crypto.createHash('sha256').update(ver).digest('base64url'), code_challenge_method: 'S256', scope: 'whoop:read offline_access', resource: O + '/mcp' });
  let r = await f('/authorize?' + q); assert.equal(r.status, 200);
  const jar = (r) => r.headers.getSetCookie().map((x) => x.split(';')[0]).filter((x) => !x.endsWith('=')).join('; ');
  const handle = /name="handle" value="([^"]+)"/.exec(await r.text())[1];
  r = await f('/authorize', { method: 'POST', headers: { cookie: jar(r), 'content-type': 'application/x-www-form-urlencoded', origin: O }, body: new URLSearchParams({ handle, decision: 'approve' }).toString() });
  assert.equal(r.status, 302); const w = new URL(r.headers.get('location'));
  assert.equal(w.searchParams.get('state').length, 8); assert.equal(w.searchParams.get('redirect_uri'), O + '/callback');
  r = await f('/callback?code=xyz&state=' + w.searchParams.get('state'), { headers: cookies ? { cookie: jar(r) } : {} });
  if (r.status !== 302) return { status: r.status };
  const back = new URL(r.headers.get('location')); assert.equal(back.searchParams.get('state'), 'claudestate');
  r = await f(as.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: CB, client_id, code_verifier: ver, resource: O + '/mcp' }).toString() });
  return { status: r.status, ...(await r.json()) };
}
assert.equal((await login({ cookies: false })).status, 400); ok('Whoop callback refused outside the original browser');
const t = await login(); assert.equal(t.status, 200); assert.ok(t.refresh_token); ok('full connection');
userId = 7; assert.equal((await login()).status, 403); userId = 42; ok('other Whoop account refused');
// the other account rotated the simulated tokens: connect again
const t2 = await login(); assert.equal(t2.status, 200);

const client = new Client({ name: 't', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(O + '/mcp'), { fetch: (u, i) => f(u, { ...i, headers: Object.fromEntries(new Headers(i.headers)) }), requestInit: { headers: { authorization: 'Bearer ' + t2.access_token } } }));
assert.equal((await client.listTools()).tools.length, 4); ok('official MCP client');
const call = async (name, a = {}) => { const x = await client.callTool({ name, arguments: a }); return x.isError ? x.content[0].text : JSON.parse(x.content[0].text); };
const res = await call('whoop_summary', { days: 28 });
assert.equal(res.days.length, 28); assert.equal(res.days[0].in_progress, true); assert.equal(res.days[3].recovery_pct, null);
assert.equal(res.days[0].date, iso(nights[0].end + H).slice(0, 10)); assert.equal(res.days[1].sleep_h, 7); assert.equal(res.days[1].sleep_needed_h, 8.5); assert.equal(res.averages.hrv_ms, 60.3); ok('summary across 2 pages'); console.log(res.days[1]);
console.log((await call('whoop_workouts')).workouts[0]); console.log((await call('whoop_sleep', { days: 2 })).nights[0]); console.log(await call('whoop_measurements'));
assert.match(await call('whoop_summary', { days: 500 }), /from 1 to 90/);
const db = await mf.getD1Database('DB');
await db.exec('UPDATE whoop SET expires = 0'); refreshes = 0; reuse = 0;
await Promise.all([call('whoop_summary'), call('whoop_sleep'), call('whoop_workouts')]);
assert.equal(refreshes, 1); assert.equal(reuse, 0); ok('single refresh for 5 parallel reads');
valid = 'revoked'; assert.equal((await call('whoop_measurements')).weight_kg, 70); ok('unexpected 401: refreshed');
down = true; await db.exec('UPDATE whoop SET expires = 0'); assert.match(await call('whoop_measurements'), /not responding/); down = false; assert.equal((await call('whoop_measurements')).weight_kg, 70); ok('Whoop outage: access kept');
dead = true; await db.exec('UPDATE whoop SET expires = 0'); assert.match(await call('whoop_measurements'), /connect it again/); dead = false; ok('access revoked: clear message');
await mf.dispose();
const mf2 = new Miniflare({ modules: true, script: readFileSync(process.argv[2], 'utf8'), compatibilityDate: '2025-06-01' });
assert.match(await (await mf2.dispatchFetch(O + '/')).text(), /Missing settings/); ok('home page without settings'); await mf2.dispose();
