// GET /api/profile?dot=123&mc=456&city=X&state=MS&phone=..&cell=..&email=..&officer=..   (login required)
// Full carrier profile: FMCSA history + insurance + BOC-3 + crashes + linked carriers + automatic risk signals.
const H = 'https://data.transportation.gov';
const env = (k) => String(process.env[k] || '').trim();
const SB = () => env('SUPABASE_URL').replace(/\/+$/, '');
const UA = { 'User-Agent': 'CarrierDesk/1.0 (carrier profile)', Accept: 'application/json' };
const tokenH = () => (env('SOCRATA_APP_TOKEN') ? { 'X-App-Token': env('SOCRATA_APP_TOKEN').replace(/["'\s]/g, '') } : {});
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const stripZeros = (v) => String(v == null ? '' : v).replace(/\D/g, '').replace(/^0+/, '');

// ---------- small helpers ----------
async function get(url, headers, ms) {
  let last;
  for (let i = 0; i < 2; i++) {
    let r;
    try {
      r = await fetch(url, { headers: Object.assign({}, UA, headers || {}), signal: AbortSignal.timeout(ms || 6500) });
    } catch (e) { throw new Error('timeout'); }              // no retry on timeout: Vercel Hobby only allows 10s
    if (r.ok) return r.json();
    last = new Error('status ' + r.status);
    last.status = r.status;
    if (r.status !== 429 && r.status < 500) throw last;      // real error (400/401/403/404): do not retry
    if (i === 0) await wait(500);
  }
  throw last;
}

// Column names of a dataset (cached while the function instance stays warm)
const metaC = {};
async function keysOf(id) {
  if (metaC[id] && metaC[id].length) return metaC[id];
  const m = await get(H + '/api/views/' + id + '.json', tokenH(), 5000);
  const k = (m.columns || []).map((c) => c.fieldName).filter((n) => n && n.charAt(0) !== ':');
  if (k.length) metaC[id] = k;
  return k;
}
const pk = (row, re) => (row ? Object.keys(row).find((k) => re.test(k)) || '' : '');
function pd(v) {   // date parser: 20260131, 2026-01-31, 01/31/2026
  const s = String(v == null ? '' : v).trim();
  if (!s || /^0+$/.test(s)) return null;
  let m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return new Date(Date.UTC(+m[3], +m[1] - 1, +m[2]));
  return null;
}
const monthsAgo = (d) => (d ? Math.floor((Date.now() - d.getTime()) / 2629800000) : null);
const num = (v) => Number(String(v == null ? 0 : v).replace(/[^0-9.]/g, '')) || 0;

// One FMCSA dataset, filtered by DOT number (or by MC docket when the dataset has no DOT column)
async function rows(id, dot, mc, o) {
  o = o || {};
  const keys = await keysOf(id);
  const col = keys.find((k) => /^(usdot|us_dot|dot)(_?number)?$/i.test(k));
  const ord = o.orderRe ? keys.find((k) => o.orderRe.test(k)) : '';
  const url = (w) => H + '/resource/' + id + '.json?$limit=' + (o.limit || 100) + '&$where=' + encodeURIComponent(w) + (ord ? '&$order=' + encodeURIComponent(ord + ' DESC') : '');
  if (col) {
    try { return await get(url(col + " in ('" + dot + "','" + dot.padStart(8, '0') + "')"), tokenH()); }
    catch (e) { if (e.status === 400) return get(url(col + ' in (' + Number(dot) + ')'), tokenH()); throw e; }   // numeric column
  }
  const dock = keys.find((k) => /docket/i.test(k));
  if (!dock) throw new Error('DOT/MC column not found');
  if (!mc) return [];
  return get(url(dock + " in ('MC" + mc + "','" + mc + "','MC" + mc.padStart(6, '0') + "')"), tokenH());
}

// ---------- crashes (FMCSA Crash File aayw-vxb3) ----------
async function crashes(dot) {
  const list = await rows('aayw-vxb3', dot, '', { limit: 300, orderRe: /^report_date$/i });
  const k = list[0] || {};
  const c = { d: pk(k, /^report_date$/i), st: pk(k, /^report_state$/i), city: pk(k, /^(city|location)$/i), f: pk(k, /^fatalit/i), i: pk(k, /^injur/i), t: pk(k, /^tow/i) };
  const all = list.map((r) => ({
    date: String(r[c.d] || '').slice(0, 10).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3'),
    _d: pd(r[c.d]), state: r[c.st] || '', city: r[c.city] || '',
    fatalities: num(r[c.f]), injuries: num(r[c.i]), tow: /^(y|1|true)/i.test(String(r[c.t] || '')) || num(r[c.t]) > 0
  }));
  const recent = all.filter((x) => x._d && monthsAgo(x._d) < 24);
  const stats = {
    total: all.length, last24: recent.length,
    fatal: recent.reduce((n, x) => n + x.fatalities, 0), injury: recent.reduce((n, x) => n + x.injuries, 0), tow: recent.filter((x) => x.tow).length
  };
  return { stats, list: all.slice(0, 15).map((x) => ({ date: x.date, state: x.state, city: x.city, fatalities: x.fatalities, injuries: x.injuries, tow: x.tow })) };
}

// ---------- linked carriers (same phone / email / officer, found in YOUR Supabase census table) ----------
const likeEsc = (s) => String(s).replace(/[\\%_*]/g, (m) => '\\' + m);
function idsFrom(src) {   // src: {phone, cell, email, officer}
  const ph = [src.phone, src.cell].map((x) => String(x || '').replace(/\D/g, '').slice(-10)).filter((x) => x.length === 10 && !/^(\d)\1+$/.test(x));
  const em = String(src.email || '').trim().toLowerCase();
  const of = String(src.officer || '').trim();
  return { phones: Array.from(new Set(ph)), email: /^[^@\s]+@[^@\s]+$/.test(em) ? em : '', officer: of.length > 5 ? of : '' };
}
async function authStatus(dots) {
  if (!dots.length) return {};
  const keys = await keysOf('inys-ebih');
  const dotCol = ['usdot_number', 'dot_number'].find((k) => keys.indexOf(k) !== -1);
  const stCol = keys.indexOf('op_auth_status') !== -1 ? 'op_auth_status' : keys.find((k) => /auth.*stat/i.test(k));
  const tyCol = keys.indexOf('op_auth_type') !== -1 ? 'op_auth_type' : keys.find((k) => /auth.*type/i.test(k));
  if (!dotCol || !stCol) return {};
  const vals = [];
  dots.forEach((d) => { vals.push("'" + d + "'"); vals.push("'" + d.padStart(8, '0') + "'"); });
  const sel = [dotCol, stCol, tyCol].filter(Boolean).join(',');
  const rs = await get(H + '/resource/inys-ebih.json?$select=' + sel + '&$limit=1000&$where=' + encodeURIComponent(dotCol + ' in (' + vals.join(',') + ')'), tokenH(), 4000);
  const by = {};
  rs.forEach((r) => {
    if (tyCol && /broker|forwarder/i.test(String(r[tyCol] || ''))) return;
    const d = stripZeros(r[dotCol]);
    const bad = /inactive|revok|cancel|terminat|dismiss|withdraw|expire/i.test(String(r[stCol] || ''));
    by[d] = by[d] === 'Active' ? 'Active' : bad ? 'Inactive' : 'Active';
  });
  return by;
}
async function related(dot, ids, city, state) {
  const key = env('SUPABASE_SERVICE_KEY');
  if (!SB() || !key) return [];
  const hd = { apikey: key, Authorization: 'Bearer ' + key };
  const base = (n) => SB() + '/rest/v1/census?select=dot_number,legal_name,city,state,mc_n,power_units,add_date&limit=' + n + '&dot_number=neq.' + dot;
  const jobs = [];
  if (ids.phones.length) jobs.push(['Same phone', 'strong', base(12) + '&or=' + encodeURIComponent('(' + ids.phones.map((p) => 'phone.eq.' + p + ',cell_phone.eq.' + p).join(',') + ')')]);
  if (ids.email) jobs.push(['Same email', 'strong', base(12) + '&email=ilike.' + encodeURIComponent(likeEsc(ids.email))]);
  if (ids.officer) jobs.push(['Same officer name', 'weak', base(8) + '&officer=ilike.' + encodeURIComponent(likeEsc(ids.officer))]);
  if (city && state) jobs.push(['Same city', 'city', base(4) + '&city=ilike.' + encodeURIComponent(likeEsc(city)) + '&state=eq.' + encodeURIComponent(state)]);
  const res = await Promise.all(jobs.map((j) => get(j[2], hd, 4500).then((r) => [j, r]).catch(() => [j, []])));
  const map = {};
  res.forEach((x) => (x[1] || []).forEach((r) => {
    const k = String(r.dot_number);
    const o = map[k] || (map[k] = { dot: k, name: r.legal_name || '', city: r.city || '', state: r.state || '', mc: r.mc_n ? 'MC' + r.mc_n : '', units: r.power_units || 0, added: String(r.add_date || '').slice(0, 10), reasons: [], strength: 'city' });
    o.reasons.push(x[0][0]);
    if (x[0][1] === 'strong') o.strength = 'strong';
    else if (x[0][1] === 'weak' && o.strength !== 'strong') o.strength = 'weak';
  }));
  const out = Object.keys(map).map((k) => map[k]);
  out.sort((a, b) => b.reasons.length - a.reasons.length);
  // Is the linked carrier still active? (a revoked carrier with the same phone/email = possible chameleon)
  const linked = out.filter((o) => o.strength !== 'city').slice(0, 25).map((o) => stripZeros(o.dot));
  try {
    const st = await authStatus(linked);
    out.forEach((o) => { if (o.strength !== 'city') o.auth = st[stripZeros(o.dot)] || 'Unknown'; });
  } catch (e) { /* status is optional */ }
  return out.slice(0, 20);
}

// ---------- automatic risk signals from the data above ----------
function analyze(d) {
  const sig = [], st = {};
  const add = (level, text) => sig.push({ level, text });

  const h = d.history;
  if (Array.isArray(h) && h.length) {
    const s = pk(h[0], /^op_auth_status$|auth.*stat/i), rs = pk(h[0], /^reason$/i), ty = pk(h[0], /auth.*type/i), dt = pk(h[0], /status.*change.*date|date/i);
    const car = h.filter((r) => !ty || !/broker|forwarder/i.test(String(r[ty] || '')));
    const txt = (r) => String(r[s] || '') + ' ' + String(r[rs] || '');
    const revoked = car.filter((r) => /revok/i.test(txt(r))).length;
    const susp = car.filter((r) => /suspen/i.test(txt(r))).length;
    const reinst = car.filter((r) => /reinstat/i.test(txt(r))).length;
    const grants = car.filter((r) => /grant/i.test(String(r[rs] || '')) && !/inactive/i.test(String(r[s] || ''))).map((r) => pd(r[dt])).filter(Boolean).sort((a, b) => a - b);
    if (grants.length) { st.authoritySince = grants[0].toISOString().slice(0, 10); st.authorityMonths = monthsAgo(grants[0]); }
    st.revoked = revoked; st.reinstated = reinst;
    if (st.authorityMonths != null) {
      if (st.authorityMonths < 6) add('bad', 'Very new authority (' + st.authorityMonths + ' month' + (st.authorityMonths === 1 ? '' : 's') + ' old)');
      else if (st.authorityMonths < 12) add('warn', 'Authority is under 1 year old');
    }
    if (revoked) add(revoked > 1 ? 'bad' : 'warn', 'Authority was revoked ' + revoked + ' time' + (revoked > 1 ? 's' : '') + ' in the past');
    if (susp) add('warn', 'Authority suspension in history');
    if (reinst) add('warn', 'Authority was reinstated ' + reinst + ' time' + (reinst > 1 ? 's' : ''));
  }

  const ins = d.insurance;
  if (Array.isArray(ins)) {
    if (!ins.length) add('bad', 'No active insurance on file');
    else {
      const a = pk(ins[0], /max_cov/i), c = pk(ins[0], /cancl.*date|cancel.*date/i);
      let amt = a ? ins.reduce((m, r) => Math.max(m, num(r[a])), 0) : 0;
      if (amt >= 100000) amt = amt / 1000;               // some files hold dollars, some thousands
      if (a && amt > 0 && amt < 750) add('warn', 'Liability coverage on file is below $750,000');
      const pend = c ? ins.map((r) => pd(r[c])).filter(Boolean)[0] : null;
      if (pend) add('bad', 'Insurance cancellation date filed (' + pend.toISOString().slice(0, 10) + ')');
    }
  }

  const ih = d.insHistory;
  if (Array.isArray(ih) && ih.length) {
    const t = pk(ih[0], /ins.*type|ins_class|type.*desc/i), eff = pk(ih[0], /^effective_date$|eff.*date/i), can = pk(ih[0], /cancl.*(eff|date)|cancel/i), co = pk(ih[0], /name_company|insurer|company/i);
    let list = ih;
    if (t && ih.some((r) => /bipd|primary|liab/i.test(String(r[t] || '')))) list = ih.filter((r) => /bipd|primary|liab/i.test(String(r[t] || '')));
    const recent = list.filter((r) => { const e = pd(r[eff]); return e && monthsAgo(e) < 24; });
    const names = new Set(recent.map((r) => String(r[co] || '').trim().toUpperCase()).filter(Boolean));
    const cancels = list.filter((r) => { const x = pd(r[can]); return x && monthsAgo(x) < 24; }).length;
    st.insurers24 = names.size; st.cancels24 = cancels;
    if (cancels >= 3) add('bad', cancels + ' insurance cancellations in the last 2 years');
    else if (cancels === 2) add('warn', '2 insurance cancellations in the last 2 years');
    if (names.size >= 3) add('warn', 'Changed insurance company ' + (names.size - 1) + ' times in 2 years');
  }

  if (Array.isArray(d.boc3) && !d.boc3.length) add('warn', 'No BOC-3 process agent on file');

  if (d.crashes && d.crashes.stats) {
    const c = d.crashes.stats;
    if (c.fatal > 0) add('bad', c.fatal + ' fatality(ies) in crashes in the last 2 years');
    if (c.last24 >= 3) add('warn', c.last24 + ' crashes in the last 2 years');
    else if (c.last24 > 0 && !c.fatal) add('warn', c.last24 + ' crash' + (c.last24 > 1 ? 'es' : '') + ' in the last 2 years');
  }

  const rel = Array.isArray(d.related) ? d.related.filter((r) => r.strength === 'strong' || r.strength === 'weak') : [];
  if (rel.length) {
    const strong = rel.filter((r) => r.strength === 'strong');
    const dead = strong.filter((r) => r.auth === 'Inactive');
    st.linked = strong.length; st.linkedInactive = dead.length;
    if (dead.length) add('bad', dead.length + ' linked carrier(s) with the same phone/email have INACTIVE authority (possible chameleon carrier)');
    if (strong.length) add(strong.length >= 3 ? 'bad' : 'warn', strong.length + ' other carrier(s) share the same phone or email');
    else add('warn', 'Another carrier has the same officer name (can be a coincidence)');
  }
  return { signals: sig, stats: st };
}

// ---------- handler ----------
const cache = new Map();
const CACHE_MS = 10 * 60 * 1000;

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const anon = env('SUPABASE_ANON_KEY');
    try {
      await get(SB() + '/auth/v1/user', { apikey: anon, Authorization: String(req.headers.authorization || '') }, 5000);
    } catch (e) { return res.status(401).json({ error: 'Please log in.' }); }

    const dot = String(req.query.dot || '').replace(/\D/g, '');
    if (!dot) return res.status(400).json({ error: 'DOT missing' });
    const mc = String(req.query.mc || '').replace(/\D/g, '');

    const hit = cache.get(dot);
    if (hit && Date.now() - hit.t < CACHE_MS && String(req.query.fresh || '') !== '1') return res.status(200).json(hit.v);

    const errors = [];
    const safe = (name, p) => p.catch((e) => { errors.push(name + ': ' + e.message); return null; });
    const city = String(req.query.city || '').trim(), state = String(req.query.state || '').trim();

    const censusP = safe('Census', get(H + '/resource/az4n-8mr2.json?dot_number=' + dot, tokenH()).then((r) => r[0] || null));
    const relP = safe('Related', (async () => {
      let ids = idsFrom({ phone: req.query.phone, cell: req.query.cell, email: req.query.email, officer: req.query.officer });
      if (!ids.phones.length && !ids.email && !ids.officer) {     // the page sent no contact data: use the census row
        const c = await censusP;
        if (c) ids = idsFrom({ phone: c.phone || c.telephone, cell: c.cell_phone, email: c.email_address, officer: c.company_officer_1 });
      }
      return related(dot, ids, city, state);
    })());

    const [history, insurance, insHistory, boc3, crash, rel, census] = await Promise.all([
      safe('Authority history', rows('yu5v-wbh6', dot, mc, { limit: 200 })),
      safe('Insurance', rows('c5y8-a4uz', dot, mc)),
      safe('Insurance history', rows('3uet-3z4i', dot, mc, { limit: 200 })),
      safe('BOC-3', rows('6snj-ed7q', dot, mc)),
      safe('Crashes', crashes(dot)),
      relP,
      censusP
    ]);
    const a = analyze({ history, insurance, insHistory, boc3, crashes: crash, related: rel });
    const out = { history, insurance, insHistory, boc3, crashes: crash, related: rel, census, signals: a.signals, stats: a.stats, errors };
    if (!errors.length) {
      if (cache.size > 200) cache.clear();
      cache.set(dot, { t: Date.now(), v: out });
    }
    res.status(200).json(out);
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
};
