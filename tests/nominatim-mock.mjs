// Local Nominatim stand-in for tests and screenshots. Records hits (including User-Agent).
import http from 'node:http';
const PORT = +(process.env.MOCK_PORT || 8799);
const hits = [];
const city = (name, lat, lon, state, box) => ({ place_id: Math.abs(name.length * 17 + Math.round(lat * 10)), name, display_name: `${name}, ${state}, United States`, lat: String(lat), lon: String(lon), class: 'place', type: 'city', addresstype: 'city', boundingbox: box, address: { city: name, state, country: 'United States' } });
function results(u) {
  const q = (u.searchParams.get('q') || '').toLowerCase();
  const zip = u.searchParams.get('postalcode') || '';
  const out = [];
  if (q.includes('moab')) out.push(city('Moab', 38.5733, -109.5498, 'Utah', ['38.52', '38.62', '-109.60', '-109.48']), { place_id: 88, name: 'Moab Canyon Pathway', display_name: 'Moab Canyon Pathway, Moab, Utah, United States', lat: '38.62', lon: '-109.59', class: 'highway', type: 'cycleway', addresstype: 'road', boundingbox: ['38.61', '38.64', '-109.61', '-109.57'], address: { road: 'Moab Canyon Pathway', city: 'Moab', state: 'Utah', country: 'United States' } });
  if (zip === '84532' || q === '84532') out.push({ place_id: 84532, name: '84532', display_name: '84532, Moab, Utah, United States', lat: '38.575', lon: '-109.55', class: 'place', type: 'postcode', addresstype: 'postcode', boundingbox: ['38.54', '38.61', '-109.62', '-109.48'], address: { postcode: '84532', city: 'Moab', state: 'Utah', country: 'United States' } });
  if (zip === '10001' || q === '10001') out.push({ place_id: 10001, name: '10001', display_name: '10001, New York, New York, United States', lat: '40.7506', lon: '-73.9971', class: 'place', type: 'postcode', addresstype: 'postcode', boundingbox: ['40.745', '40.756', '-74.006', '-73.987'], address: { postcode: '10001', city: 'New York', state: 'New York', country: 'United States' } });
  if (q === 'utah' || q === 'ut') out.push({ place_id: 49, name: 'Utah', display_name: 'Utah, United States', lat: '39.32', lon: '-111.09', class: 'boundary', type: 'administrative', addresstype: 'state', boundingbox: ['36.997', '42.002', '-114.054', '-109.041'], address: { state: 'Utah', country: 'United States' } });
  if (q.includes('arches')) out.push({ place_id: 7, name: 'Arches National Park', display_name: 'Arches National Park, Grand County, Utah, United States', lat: '38.733', lon: '-109.592', class: 'boundary', type: 'national_park', addresstype: 'park', boundingbox: ['38.61', '38.87', '-109.77', '-109.41'], address: { park: 'Arches National Park', county: 'Grand County', state: 'Utah', country: 'United States' } });
  return out;
}
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://nominatim.test');
  if (u.pathname === '/_hits') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(hits)); }
  if (u.pathname === '/_reset') { hits.length = 0; res.end('ok'); return; }
  hits.push({ ua: req.headers['user-agent'] || '', url: req.url || '', at: Date.now() });
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(results(u)));
}).listen(PORT, '127.0.0.1', () => console.log('nominatim mock on', PORT));
