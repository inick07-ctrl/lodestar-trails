// Geocode proxy tests: auth/CSRF, input limits, ZIP/state/city shaping, cache, User-Agent.
// Expects the dev server with NOMINATIM_URL pointed at tests/nominatim-mock.mjs. Passwords are random and never printed.
import crypto from 'node:crypto';
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';

const BASE = (process.env.URL || 'http://localhost:8788/').replace(/\/$/, '');
const MOCK = (process.env.NOMINATIM_URL || 'http://127.0.0.1:8799').replace(/\/$/, '');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) { const m = line.match(/^([A-Z0-9_]+)="?(.*?)"?$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2]; }
const { neon } = await import('@neondatabase/serverless');
const qsql = neon(process.env.DATABASE_URL);

let fails = 0; const ok = (c, m) => { console.log(c ? '✓' : '✗', m); if (!c) fails++; };
const hits = async () => { const r = await fetch(MOCK + '/_hits'); return r.json(); };
const reset = () => fetch(MOCK + '/_reset', { method: 'POST' });

async function req(path, body, { cookie, headers = {} } = {}) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lodestar': '1', Origin: BASE, ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body) });
  let data = {}; const text = await r.text(); try { data = JSON.parse(text); } catch { }
  return { status: r.status, data, text, setCookie: r.headers.get('set-cookie') };
}
async function signup() {
  const email = `lodestar-e2e-geocode-${Date.now()}@example.com`, password = crypto.randomBytes(9).toString('base64url') + 'a1';
  const r = await req('/api/auth/signup', { email, password, name: 'Search Tester' });
  if (r.status !== 200 && r.status !== 201) throw new Error(`signup failed: ${r.status} ${r.data.error || ''}`);
  return { email, password, cookie: r.setCookie.match(/ls_session=[^;]+/)[0] };
}

let user;
try {
  await fetch(MOCK + '/_hits');
  user = await signup();
  const G = (q) => req('/api/geocode', { q }, { cookie: user.cookie });

  ok((await req('/api/geocode', { q: 'Moab' })).status === 401, 'not signed in → 401');
  ok((await req('/api/geocode', { q: 'Moab' }, { cookie: user.cookie, headers: { 'X-Lodestar': '' } })).status === 400, 'missing CSRF header → 400');
  ok((await req('/api/geocode', { q: 'Moab' }, { cookie: user.cookie, headers: { Origin: 'https://evil.example' } })).status === 403, 'cross-site Origin → 403');
  const g = await fetch(BASE + '/api/geocode', { headers: { Cookie: user.cookie } });
  ok(g.status === 405, 'GET → 405');

  ok((await G('')).status === 400, 'empty query → 400');
  ok((await G('x')).status === 400, 'single letter → 400');
  ok((await G('n'.repeat(101))).status === 400, 'query over 100 characters → 400');

  await reset();
  const zip = await G('84532');
  ok(zip.status === 200 && zip.data.places[0]?.kind === 'zip', 'ZIP 84532 is classified as a ZIP');
  ok(zip.data.places[0]?.zoom >= 13 && /Utah|Moab/.test(zip.data.places[0]?.sub || ''), 'ZIP result is local zoom and shows the place');
  ok((await hits()).some(h => h.url.includes('postalcode=84532')), 'ZIP uses Nominatim structured postalcode lookup');

  const stt = await G('Utah');
  ok(stt.status === 200 && stt.data.places[0]?.kind === 'state', '“Utah” is classified as a state');
  ok(stt.data.places[0]?.zoom <= 7.5 && stt.data.places[0]?.bbox, 'state result has a wide zoom and a bounding box');

  await reset();
  const abbr = await G('UT');
  ok(abbr.status === 200 && abbr.data.places[0]?.kind === 'state' && abbr.data.cached === true, '“UT” expands to Utah and hits the cache');
  ok((await hits()).length === 0, 'abbreviation did not make a second upstream call');

  await reset();
  const city = await G('Moab');
  ok(city.status === 200 && city.data.places[0]?.kind === 'city' && city.data.places[0]?.name === 'Moab', '“Moab” returns the city');
  ok(city.data.places.some(p => p.kind === 'trail' || /Pathway/.test(p.name)), 'park/trail-style hits can appear alongside the city');
  const mid = (await hits()).length;
  const city2 = await G('moab');
  ok(city2.status === 200 && city2.data.cached === true && (await hits()).length === mid, 'repeat query is served from cache (no extra Nominatim call)');
  ok((await hits()).every(h => /Lodestar/i.test(h.ua) && /lodestar-trails/.test(h.ua)), 'upstream User-Agent identifies Lodestar');

  const park = await G('Arches National Park');
  ok(park.status === 200 && park.data.places[0]?.kind === 'park', 'a national park is classified as a park');

  await reset();
  const ll = await G('38.5733, -109.5498');
  ok(ll.status === 200 && ll.data.places[0]?.kind === 'address' && ll.data.places[0]?.center[0] === -109.5498, 'lat,lon coordinates are accepted without calling Nominatim');
  ok((await hits()).length === 0, 'coordinate lookup does not hit Nominatim');

  ok(!city.text.includes('@') && !('address' in (city.data.places[0] || {})), 'response is a trimmed place list (no raw address dump)');
} catch (e) { console.log('✗ test crashed:', e.message); fails++; }
finally {
  if (user) await req('/api/auth/delete', { password: user.password }, { cookie: user.cookie }).catch(() => {});
  const leftover = await qsql`SELECT count(*)::int AS n FROM users WHERE email LIKE 'lodestar-e2e-geocode-%'`;
  console.log('cleanup: test users left', leftover[0].n);
}
console.log(fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
