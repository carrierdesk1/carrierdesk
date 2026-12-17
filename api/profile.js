// GET /api/profile?dot=123&city=X&state=MS  (login required)
const H = 'https://data.transportation.gov';
const env = (k) => String(process.env[k] || '').trim();
const SB = () => env('SUPABASE_URL').replace(/\/+$/, '');

async function get(url, headers) {
  const r = await fetch(url, { headers: headers || {}, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('status ' + r.status);
  return r.json();
}
async function rows(id, dot, mc) {
  const h = env('SOCRATA_APP_TOKEN') ? { 'X-App-Token': env('SOCRATA_APP_TOKEN') } : {};
  const meta = await get(H + '/api/views/' + id + '.json', h);
  const keys = meta.columns.map((c) => c.fieldName);
  const col = keys.find((k) => /^(usdot|us_dot|dot)(_?number)?$/i.test(k));
  let where;
  if (col) where = col + " in ('" + dot + "','" + dot.padStart(8, '0') + "')";
  else {
    // Fallback: datasets without a DOT column are searched by MC (docket) number
    const dock = keys.find((k) => /docket/i.test(k));
    if (!dock) throw new Error('DOT/MC column not found');
    if (!mc) return [];
    where = dock + " in ('MC" + mc + "','" + mc + "','MC" + mc.padStart(6, '0') + "')";
  }
  return get(H + '/resource/' + id + '.json?$limit=50&$where=' + encodeURIComponent(where), h);
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const anon = env('SUPABASE_ANON_KEY');
    try {
      await get(SB() + '/auth/v1/user', { apikey: anon, Authorization: String(req.headers.authorization || '') });
    } catch (e) { return res.status(401).json({ error: 'Please log in.' }); }

    const dot = String(req.query.dot || '').replace(/\D/g, '');
    if (!dot) return res.status(400).json({ error: 'DOT missing' });
    const mc = String(req.query.mc || '').replace(/\D/g, '');
    const errors = [];
    const safe = (name, p) => p.catch((e) => { errors.push(name + ': ' + e.message); return null; });
    const key = env('SUPABASE_SERVICE_KEY');
    const city = String(req.query.city || '').trim(), state = String(req.query.state || '').trim();
    const near = city && state
      ? get(SB() + '/rest/v1/census?select=dot_number,legal_name,city,state&limit=4&dot_number=neq.' + dot +
          '&city=ilike.' + encodeURIComponent(city) + '&state=eq.' + encodeURIComponent(state), { apikey: key, Authorization: 'Bearer ' + key })
      : Promise.resolve([]);
    const [history, insurance, insHistory, boc3, related, census] = await Promise.all([
      safe('Authority history', rows('yu5v-wbh6', dot, mc)),
      safe('Insurance', rows('c5y8-a4uz', dot, mc)),
      safe('Insurance history', rows('3uet-3z4i', dot, mc)),
      safe('BOC-3', rows('6snj-ed7q', dot, mc)),
      safe('Related', near),
      safe('Census', get(H + '/resource/az4n-8mr2.json?dot_number=' + dot, env('SOCRATA_APP_TOKEN') ? { 'X-App-Token': env('SOCRATA_APP_TOKEN') } : {}).then((r) => r[0] || null))
    ]);
    res.status(200).json({ history, insurance, insHistory, boc3, related, census, errors });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
};
