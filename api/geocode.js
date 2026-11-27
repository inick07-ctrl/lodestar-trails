// Place search proxy: Nominatim, never called from the browser.
// Signed-in only, same CSRF/origin checks as the rest of the API. Results are cached
// and outbound calls are paced at ~1/s to respect Nominatim's usage policy.
import { ensureSchema, sql, send, fail, readJson, checkWrite, currentUser, rateLimit } from '../lib/server.js';

export const LIMITS = { q: 100, min: 2, results: 8 };
const TTL_MS = 14 * 864e5;
const GAP_MS = Number(process.env.NOMINATIM_GAP_MS ?? 1100);
const BASE = (process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org').replace(/\/$/, '');
const UA = 'Lodestar/1.0 (https://lodestar-trails.vercel.app; off-grid trail maps; nominatim-proxy)';

const US = {
  al: 'Alabama', ak: 'Alaska', az: 'Arizona', ar: 'Arkansas', ca: 'California', co: 'Colorado', ct: 'Connecticut',
  de: 'Delaware', dc: 'District of Columbia', fl: 'Florida', ga: 'Georgia', hi: 'Hawaii', id: 'Idaho', il: 'Illinois',
  in: 'Indiana', ia: 'Iowa', ks: 'Kansas', ky: 'Kentucky', la: 'Louisiana', me: 'Maine', md: 'Maryland', ma: 'Massachusetts',
  mi: 'Michigan', mn: 'Minnesota', ms: 'Mississippi', mo: 'Missouri', mt: 'Montana', ne: 'Nebraska', nv: 'Nevada',
  nh: 'New Hampshire', nj: 'New Jersey', nm: 'New Mexico', ny: 'New York', nc: 'North Carolina', nd: 'North Dakota',
  oh: 'Ohio', ok: 'Oklahoma', or: 'Oregon', pa: 'Pennsylvania', ri: 'Rhode Island', sc: 'South Carolina',
  sd: 'South Dakota', tn: 'Tennessee', tx: 'Texas', ut: 'Utah', vt: 'Vermont', va: 'Virginia', wa: 'Washington',
  wv: 'West Virginia', wi: 'Wisconsin', wy: 'Wyoming',
};
const CA = { ab: 'Alberta', bc: 'British Columbia', mb: 'Manitoba', nb: 'New Brunswick', nl: 'Newfoundland and Labrador', ns: 'Nova Scotia', nt: 'Northwest Territories', nu: 'Nunavut', on: 'Ontario', pe: 'Prince Edward Island', qc: 'Quebec', sk: 'Saskatchewan', yt: 'Yukon' };

const cleanQ = v => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.q);

function expand(q) {
  const low = q.toLowerCase();
  if (/^[a-z]{2}$/.test(low) && US[low]) return US[low];
  if (/^[a-z]{2}$/.test(low) && CA[low]) return CA[low];
  const m = low.match(/^([a-z]{2})\s*,\s*(.+)$/) || low.match(/^(.+?)\s*,\s*([a-z]{2})$/);
  if (m) {
    const a = m[1], b = m[2];
    if (US[a]) return `${b}, ${US[a]}`;
    if (US[b]) return `${a}, ${US[b]}`;
    if (CA[a]) return `${b}, ${CA[a]}`;
    if (CA[b]) return `${a}, ${CA[b]}`;
  }
  return q;
}
const cacheKey = q => expand(q).toLowerCase().replace(/[^\p{L}\p{N},#.\- ]+/gu, ' ').replace(/\s+/g, ' ').trim();

function parseCoords(q) {
  const s = q.trim();
  let m = s.match(/^(-?\d{1,3}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (m) {
    let a = +m[1], b = +m[2];
    let lat, lon;
    if (Math.abs(a) <= 90 && Math.abs(b) <= 180) { lat = a; lon = b; }
    else if (Math.abs(b) <= 90 && Math.abs(a) <= 180) { lat = b; lon = a; }
    else return null;
    return { lat, lon };
  }
  m = s.match(/^(\d{1,2}(?:\.\d+)?)\s*([NS])\s*,?\s*(\d{1,3}(?:\.\d+)?)\s*([EW])$/i);
  if (!m) return null;
  const lat = +m[1] * (m[2].toUpperCase() === 'S' ? -1 : 1), lon = +m[3] * (m[4].toUpperCase() === 'W' ? -1 : 1);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

const ZOOM = { country: 5, state: 6.2, county: 9, city: 12, zip: 13.2, park: 12.4, trail: 14, address: 16, place: 13 };
function classify(p) {
  const type = String(p.type || '').toLowerCase(), cls = String(p.class || '').toLowerCase(), at = String(p.addresstype || '').toLowerCase();
  const addr = p.address || {}, name = String(p.name || p.display_name || '');
  if (at === 'country' || type === 'country') return 'country';
  if (at === 'state' || type === 'state' || type === 'administrative' && addr.state && !addr.city && !addr.town && !addr.village && !addr.county) return 'state';
  if (type === 'administrative' && at === 'state') return 'state';
  if (at === 'postcode' || type === 'postcode' || cls === 'place' && type === 'postcode' || /^\d{5}(?:-\d{4})?$/.test(name.trim())) return 'zip';
  if (['city', 'town', 'village', 'hamlet', 'municipality', 'suburb', 'neighbourhood', 'borough', 'township'].includes(type) || ['city', 'town', 'village', 'hamlet'].includes(at)) return 'city';
  if (type === 'county' || at === 'county') return 'county';
  if (['park', 'nature_reserve', 'protected_area', 'national_park', 'forest', 'recreation_area', 'state_park', 'wood'].includes(type) || (cls === 'leisure' && type === 'park') || (cls === 'boundary' && /park|protect|forest/.test(type))) return 'park';
  if (cls === 'building' || at === 'house' || type === 'house' || type === 'residential' || addr.house_number) return 'address';
  if (cls === 'highway' && ['path', 'footway', 'cycleway', 'bridleway', 'track', 'path'].includes(type)) return 'trail';
  if (cls === 'highway' || at === 'road' || type === 'residential') return 'address';
  return 'place';
}
function bboxOf(p) {
  const b = p.boundingbox; if (!Array.isArray(b) || b.length < 4) return null;
  const s = +b[0], n = +b[1], w = +b[2], e = +b[3];
  if (![s, n, w, e].every(Number.isFinite)) return null;
  return [w, s, e, n];
}
function subOf(p, kind, name) {
  const a = p.address || {};
  const bits = kind === 'state' || kind === 'country' ? [a.country]
    : kind === 'zip' ? [a.city || a.town || a.village || a.county, a.state, a.country]
    : kind === 'address' ? [a.road, a.city || a.town || a.village, a.state, a.postcode]
    : [a.city || a.town || a.village, a.county, a.state, a.country];
  const out = bits.filter(Boolean).map(String);
  const uniq = [...new Set(out.filter(x => x.toLowerCase() !== String(name || '').toLowerCase()))];
  if (uniq.length) return uniq.slice(0, 4).join(', ');
  const dn = String(p.display_name || '');
  return dn.split(',').map(s => s.trim()).filter(s => s && s.toLowerCase() !== String(name || '').toLowerCase()).slice(0, 3).join(', ');
}
function shape(p, i) {
  const lon = +p.lon, lat = +p.lat;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  const kind = classify(p);
  const name = String(p.name || (p.display_name || '').split(',')[0] || 'Place').slice(0, 80);
  const bbox = bboxOf(p);
  return {
    id: String(p.place_id || `${p.osm_type || 'p'}-${p.osm_id || i}`),
    name, sub: subOf(p, kind, name), kind,
    center: [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6],
    bbox, zoom: ZOOM[kind] || 13,
  };
}

let gate = Promise.resolve();
function paced(fn) {
  const run = gate.then(async () => {
    if (GAP_MS > 0) {
      // Best-effort global 1 req/s across serverless instances via Postgres, plus in-process spacing.
      for (let i = 0; i < 8; i++) {
        const r = await rateLimit('nominatim:out', 1, Math.max(GAP_MS, 1000));
        if (r.ok) break;
        await new Promise(res => setTimeout(res, Math.min(2000, (r.retryAfter || 1) * 1000)));
      }
    }
    return fn();
  });
  gate = run.then(() => {}, () => {});
  return run;
}

async function nominatim(q) {
  const zip = q.match(/^(\d{5})(?:-\d{4})?$/);
  const u = new URL(BASE + '/search');
  u.searchParams.set('format', 'jsonv2');
  u.searchParams.set('addressdetails', '1');
  u.searchParams.set('limit', String(LIMITS.results));
  u.searchParams.set('countrycodes', 'us,ca');
  if (zip) { u.searchParams.set('postalcode', zip[1]); u.searchParams.set('country', 'us'); }
  else u.searchParams.set('q', expand(q));
  const r = await paced(() => fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json', 'Accept-Language': 'en' }, signal: AbortSignal.timeout(8000) }));
  if (r.status === 429) { const e = new Error('busy'); e.status = 429; throw e; }
  if (!r.ok) { const e = new Error('upstream'); e.status = 502; throw e; }
  const js = await r.json();
  return Array.isArray(js) ? js.map(shape).filter(Boolean) : [];
}

export default async function handler(req, res) {
  try {
    await ensureSchema();
    if (!checkWrite(req, res)) return;
    const u = await currentUser(req);
    if (!u) return fail(res, 401, 'Not signed in');
    const body = await readJson(req, 8_000);
    if (!body) return fail(res, 413, 'Request too large.');
    const raw = cleanQ(body.q);
    if (!raw) return fail(res, 400, 'Type a place, address, ZIP code or trail name.');
    if (raw.length < LIMITS.min && !/^\d{5}/.test(raw)) return fail(res, 400, 'Type at least two characters.');
    if (String(body.q ?? '').length > LIMITS.q) return fail(res, 400, `Search is too long (max ${LIMITS.q} characters).`);

    const coords = parseCoords(raw);
    if (coords) {
      const name = `${coords.lat.toFixed(5)}, ${coords.lon.toFixed(5)}`;
      return send(res, 200, { places: [{ id: 'll:' + name, name, sub: 'Coordinates', kind: 'address', center: [coords.lon, coords.lat], bbox: null, zoom: 14 }] });
    }

    if (await (async () => { const r = await rateLimit(`geocode:user:${u.id}`, 40, 60e3); if (!r.ok) { fail(res, 429, 'You\'re searching a lot — wait a few seconds and try again.', { retryAfter: r.retryAfter }); return true; } return false; })()) return;

    const key = cacheKey(raw);
    if (!key) return fail(res, 400, 'Type a place, address, ZIP code or trail name.');
    const now = Date.now();
    const hit = await sql`SELECT results, fetched FROM geocode_cache WHERE q = ${key}`;
    if (hit[0] && now - Number(hit[0].fetched) < TTL_MS) return send(res, 200, { places: hit[0].results, cached: true });

    let places;
    try { places = await nominatim(raw); }
    catch (e) {
      if (hit[0]) return send(res, 200, { places: hit[0].results, cached: true, stale: true });
      if (e.status === 429) return fail(res, 429, 'Search is busy. Try again in a moment.', { retryAfter: 2 });
      return fail(res, 502, 'Couldn\'t look that up right now. Try again in a moment.');
    }
    await sql`INSERT INTO geocode_cache (q, results, fetched) VALUES (${key}, ${JSON.stringify(places)}::jsonb, ${now})
      ON CONFLICT (q) DO UPDATE SET results = EXCLUDED.results, fetched = EXCLUDED.fetched`;
    if (Math.random() < 0.05) sql`DELETE FROM geocode_cache WHERE fetched < ${now - TTL_MS * 2}`.catch(() => {});
    return send(res, 200, { places, cached: false });
  } catch (e) {
    console.error('geocode error', e?.message);
    return fail(res, 500, 'Something went wrong. Please try again.');
  }
}
