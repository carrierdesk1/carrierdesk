// Bulk carrier search from YOUR Supabase 'census' table (imported from the FMCSA Company Census File).
// Needs in Vercel: SUPABASE_URL, SUPABASE_SERVICE_KEY (secret key), SUPABASE_ANON_KEY (for login).
// GET /api/bulk?mode=mc&from=500000&to=505000
// GET /api/bulk?mode=date&from=2026-11-05&to=2026-11-10
// GET /api/bulk?mode=granted&from=2026-12-02&to=2026-12-09
// Optional: min, max (power units), equip=Big Equipment|Power Only|Box Truck|Multi Trucks,
//           cargo=General Freight|Household Goods, match=any|all, auth=active|inactive, offset
// Debug:    /api/bulk?debug=1   /api/bulk?debug=granted   /api/bulk?debug=live
const DATASET = 'az4n-8mr2';
const CENSUS = 'https://data.transportation.gov/resource/' + DATASET + '.json';
const META = 'https://data.transportation.gov/api/views/' + DATASET + '.json';
const PAGE = 1000;
const FREE_ROWS = 25;
const FREE_FETCHES = parseInt(process.env.FREE_FETCHES || '3', 10); // free trial: number of carrier fetches

const CARGO = {
  'General Freight': 'genfreight',
  'Household Goods': 'house',
  'Metal Sheets/Coils': 'metalsheet',
  'Motor Vehicles': 'motoveh',
  'Drive/Tow Away': 'drivetow',
  'Logs/Poles/Lumber': 'logpole',
  'Building Materials': 'bldgmat',
  'Machinery/Large Objects': 'machlrg',
  'Refrigerated Food': 'coldfood',
  'Beverages': 'beverage',
  'Paper Products': 'paperprod',
  'Construction': 'construct',
  'Intermodal': 'intermodal',
  'Oilfield Equipment': 'oilfield'
};

let keyCache = null;

// Optional: a free Socrata app token (set SOCRATA_APP_TOKEN in Vercel) avoids throttling.
let tokenBad = false; // set when Socrata rejects the token, then we continue without it
const cleanToken = () => String(process.env.SOCRATA_APP_TOKEN || '').replace(/["'\s]/g, '');
const tokenHeaders = () => {
  const t = cleanToken();
  return t && !tokenBad ? { 'X-App-Token': t } : {};
};

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const qsOf = (params) => Object.keys(params)
  .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
  .join('&');

// At most 2 Socrata requests at the same time per function instance (keeps us under the rate limit)
let gateActive = 0;
const gateQ = [];
function gate(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      gateActive++;
      fn().then(resolve, reject).finally(() => {
        gateActive--;
        const nx = gateQ.shift();
        if (nx) nx();
      });
    };
    if (gateActive < 2) run(); else gateQ.push(run);
  });
}

// After a 429 every request in this instance waits (shared cool-down)
let coolUntil = 0;
async function socrata(url, ms, tries, label) {
  const max = tries || 4;
  const deadline = Date.now() + 22000; // give up fast: the page retries and shows progress itself
  let r;
  for (let i = 0; i < max; i++) {
    const cool = coolUntil - Date.now();
    if (cool > 0) await wait(Math.min(cool, 6000));
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(Math.max(3000, Math.min(ms || 20000, deadline - Date.now()))), headers: tokenHeaders() });
    } catch (e) {
      // Socrata is slow on the first try (cold cache): the retry is usually much faster
      if (i < max - 1 && Date.now() < deadline) { await wait(300); continue; }
      throw new Error('Census server is slow right now (timeout). Please press Fetch again.');
    }
    if (r.status === 403 && !tokenBad && cleanToken()) { tokenBad = true; i--; continue; } // bad token: retry without it
    if (r.status !== 429 && r.status < 500) break;
    let pause = 600 * (i + 1) + Math.random() * 400;
    if (r.status === 429) {
      // exponential back-off: ~2s, 4s, 8s, 8s ... (or whatever Socrata asks for in Retry-After)
      const ra = Number(r.headers.get('retry-after'));
      pause = Math.min(ra > 0 ? ra * 1000 : 1500 * Math.pow(2, i) + Math.random() * 500, 6000);
      coolUntil = Date.now() + pause;
    }
    if (i < max - 1) {
      if (Date.now() + pause > deadline) break;
      await wait(pause);
    }
  }
  if (!r.ok) {
    if (r.status === 429) {
      throw new Error('Census server is busy (429 too many requests). Please wait about 30 seconds and press Fetch again.' + (cleanToken() ? '' : ' Tip: add SOCRATA_APP_TOKEN in Vercel to avoid this.'));
    }
    const t = await r.text().catch(() => '');
    throw new Error((label || 'Census') + ' API status ' + r.status + (t ? ': ' + t.slice(0, 200) : ''));
  }
  return r.json();
}

// Cache: the same query is answered from memory for 10 min (page load, retries and alerts no longer hit Socrata again).
const qCache = {};      // url -> { t, data }
const qInflight = {};   // url -> promise (identical requests at the same time share ONE call)
const Q_TTL = 10 * 60 * 1000;
function cached(url, ms, tries, label, ttl) {
  const hit = qCache[url];
  if (hit && Date.now() - hit.t < (ttl || Q_TTL)) return Promise.resolve(hit.data);
  if (qInflight[url]) return qInflight[url];
  const p = gate(() => socrata(url, ms, tries, label)).then((data) => {
    if (Object.keys(qCache).length > 300) { for (const k in qCache) delete qCache[k]; }
    qCache[url] = { t: Date.now(), data: data };
    return data;
  }).finally(() => { delete qInflight[url]; });
  qInflight[url] = p;
  return p;
}
const soda = (params, ms, tries, ttl) => cached(CENSUS + '?' + qsOf(params), ms, tries, 'Census', ttl);

const yes = (v) => v != null && String(v).trim() !== '' && !/^(n|no|false|0)$/i.test(String(v).trim());
const num = (v) => Number(String(v == null ? 0 : v).replace(/[^0-9.]/g, '')) || 0;
const day = (v) => (v ? String(v).slice(0, 10) : '');
const fmtPhone = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(v || '');
};
const nextDay = (iso) => new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);

// ---- Login check via Supabase ----
// Returns the user, true (login not configured yet, so open), or null (a 401 was already sent).
const apCache = {};
async function requireUser(req, res) {
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anon = process.env.SUPABASE_ANON_KEY || '';
  if (!base || !anon) return true;
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) { res.status(401).json({ error: 'Please log in first.' }); return null; }
  try {
    const r = await fetch(base + '/auth/v1/user', {
      headers: { apikey: anon, Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(6000)
    });
    if (!r.ok) { res.status(401).json({ error: 'Session expired. Please log in again.' }); return null; }
    const u = await r.json();
    // Plan: team members and paid (not expired) users are Pro; everyone else is on the Free plan.
    let hit = apCache[u.id];
    if (!hit || Date.now() - hit.t > 60000) {
      let pro = true;
      try {
        const pr = await fetch(base + '/rest/v1/profiles?id=eq.' + encodeURIComponent(u.id) + '&select=approved,plan,plan_expires', {
          headers: { apikey: anon, Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6000)
        });
        if (pr.ok) {
          const rows = await pr.json();
          if (rows.length) { const pf = rows[0]; pro = pf.approved === true || (pf.plan === 'paid' && !!pf.plan_expires && Date.parse(pf.plan_expires) > Date.now()); }
        }
      } catch (e) { /* profiles not set up: allow */ }
      hit = apCache[u.id] = { pro: pro, t: Date.now() };
    }
    u._pro = hit.pro;
    return u;
  } catch (e) {
    res.status(502).json({ error: 'Login check failed: ' + (e.message || e) });
    return null;
  }
}

// ---- Authority status (Active / Inactive) from FMCSA "Motus Carrier - All With History" ----
const MOTUS = 'https://data.transportation.gov/resource/inys-ebih.json';
const MOTUS_META = 'https://data.transportation.gov/api/views/inys-ebih.json';
let motusKeyCache = null;
const authCache = {}; // dot -> { t, rows }

const sodaAt = (base, params, ms, tries) => cached(base + '?' + qsOf(params), ms, tries || 3, 'Motus');

async function getMotusKeys() {
  if (motusKeyCache && motusKeyCache.length) return motusKeyCache;
  try {
    const r = await fetch(MOTUS_META, { signal: AbortSignal.timeout(5000), headers: tokenHeaders() });
    if (r.ok) {
      const m = await r.json();
      const k = (m.columns || []).map((c) => c.fieldName).filter((n) => n && n.charAt(0) !== ':');
      if (k.length) motusKeyCache = k;
    }
  } catch (e) { /* ignore */ }
  return motusKeyCache || [];
}

// ---- Insurance (FMCSA "Insur - Active/Pending Insurance") ----
const INS = 'https://data.transportation.gov/resource/chgs-tx6x.json';
const INS_META = 'https://data.transportation.gov/api/views/chgs-tx6x.json';
let insKeyCache = null;
async function getInsKeys() {
  if (insKeyCache && insKeyCache.length) return insKeyCache;
  try {
    const r = await fetch(INS_META, { signal: AbortSignal.timeout(5000), headers: tokenHeaders() });
    if (r.ok) {
      const m = await r.json();
      const k = (m.columns || []).map((c) => c.fieldName).filter((n) => n && n.charAt(0) !== ':');
      if (k.length) insKeyCache = k;
    }
  } catch (e) { /* ignore */ }
  return insKeyCache || [];
}

const stripZeros = (v) => String(v == null ? '' : v).replace(/\D/g, '').replace(/^0+/, '');

// Returns { dot: {s:'On File'|'None'|'Unknown', amt:<thousands of $>} } or null when the data could not be used.
async function loadInsurance(pairs, warnings) {
  const keys = await getInsKeys();
  const dockCol = keys.find((k) => /^docket(_number)?$/i.test(k)) || keys.find((k) => /docket/i.test(k)) || '';
  const dotCol = keys.find((k) => /^(usdot|us_dot|dot)(_number)?$/i.test(k)) || '';
  const typeCol = keys.find((k) => /ins.*type|type.*desc|ins_class|mod_col/i.test(k)) || '';
  const amtCol = keys.find((k) => /max_cov/i.test(k)) || '';
  const useDock = !!dockCol;
  const col = useDock ? dockCol : dotCol;
  if (!col) { warnings.push('Insurance columns not found, insurance not shown. Open /api/bulk?debug=1.'); return null; }
  const vals = [];
  pairs.forEach((p) => {
    if (useDock) { if (p.mc) { vals.push("'MC" + p.mc + "'"); vals.push("'" + p.mc + "'"); } }
    else { const d = stripZeros(p.dot); if (d) { vals.push("'" + d + "'"); vals.push("'" + d.padStart(8, '0') + "'"); } }
  });
  if (!vals.length) return null;
  const select = [col, typeCol, amtCol].filter(Boolean).join(',');
  let rows;
  try {
    rows = await sodaAt(INS, { $select: select, $where: col + ' in (' + vals.join(',') + ')', $limit: 20000 }, 8000);
  } catch (e) { warnings.push('Insurance lookup failed (' + (e.message || e) + ').'); return null; }
  if (!rows.length) { warnings.push('Insurance data returned nothing for these carriers, so insurance is shown as Unknown. Open /api/bulk?debug=1.'); return null; }
  const m = {};
  rows.forEach((r) => { const k = stripZeros(r[col]); if (k) (m[k] = m[k] || []).push(r); });
  const isBipd = (r) => /bipd|primary|liab/i.test(String(r[typeCol] || ''));
  const useType = !!typeCol && rows.some(isBipd);
  const out = {};
  pairs.forEach((p) => {
    const key = useDock ? stripZeros(p.mc) : stripZeros(p.dot);
    if (!key) { out[p.dot] = { s: 'Unknown', amt: 0 }; return; }
    let list = m[key] || [];
    if (useType) list = list.filter(isBipd);
    const amt = list.reduce((mx, r) => Math.max(mx, amtCol ? num(r[amtCol]) : 0), 0);
    out[p.dot] = { s: list.length ? 'On File' : 'None', amt: amt };
  });
  return out;
}

async function loadAuthority(dots, warnings) {
  const out = { ok: false, map: {}, statusCol: '', typeCol: '' };
  if (!dots.length) return out;
  const keys = await getMotusKeys();
  const dotCol = ['usdot_number', 'dot_number'].find((k) => keys.indexOf(k) !== -1);
  out.statusCol = keys.indexOf('op_auth_status') !== -1 ? 'op_auth_status' : (keys.find((k) => /auth.*stat/i.test(k)) || '');
  out.typeCol = keys.indexOf('op_auth_type') !== -1 ? 'op_auth_type' : (keys.find((k) => /auth.*type/i.test(k)) || '');
  if (!dotCol || !out.statusCol) {
    warnings.push('Authority columns not found in Motus Carrier dataset, so authority is not shown. Open /api/bulk?debug=1.');
    return out;
  }
  const select = [dotCol, 'docket_number', out.typeCol, out.statusCol].filter((k) => k && keys.indexOf(k) !== -1).join(',');
  const uniq = Array.from(new Set(dots.map(stripZeros).filter(Boolean)));
  const now = Date.now();
  const need = [];
  uniq.forEach((d) => {
    const hit = authCache[d];
    if (hit && now - hit.t < 10 * 60 * 1000) out.map[d] = hit.rows;
    else need.push(d);
  });
  const groups = [];
  for (let i = 0; i < need.length; i += 120) groups.push(need.slice(i, i + 120));
  try {
    const results = await Promise.all(groups.map((g) => {
      const vals = [];
      g.forEach((d) => { vals.push("'" + d + "'"); vals.push("'" + d.padStart(8, '0') + "'"); });
      return sodaAt(MOTUS, { $select: select, $where: dotCol + ' in (' + vals.join(',') + ')', $limit: 5000 }, 8000);
    }));
    const fresh = {};
    results.forEach((rows) => rows.forEach((r) => {
      const k = stripZeros(r[dotCol]);
      if (!k) return;
      (fresh[k] = fresh[k] || []).push(r);
    }));
    Object.keys(fresh).forEach((k) => {
      out.map[k] = fresh[k];
      if (Object.keys(authCache).length > 5000) { for (const x in authCache) delete authCache[x]; }
      authCache[k] = { t: now, rows: fresh[k] };
    });
    out.ok = Object.keys(out.map).length > 0;
    if (!out.ok) warnings.push('No authority rows found in Motus Carrier dataset for these carriers, authority not shown.');
  } catch (e) {
    warnings.push('Authority lookup failed (' + (e.message || e) + '), authority not shown.');
  }
  return out;
}

function statusOf(list, mcDigits, statusCol, typeCol) {
  let rows = list;
  if (mcDigits) {
    // Only this MC's own row counts. Never fall back to the carrier's other dockets,
    // otherwise a Pending MC looks Active because of an older active authority on the same DOT.
    rows = list.filter((r) => stripZeros(r.docket_number) === mcDigits);
    if (!rows.length) return 'Unknown';
  }
  if (typeCol) {
    const carr = rows.filter((r) => !/broker|forwarder/i.test(String(r[typeCol] || '')));
    if (carr.length) rows = carr;
  }
  let a = false, p = false, i = false;
  rows.forEach((r) => {
    const s = String(r[statusCol] || '');
    if (/inactive|revok|cancel|terminat|dismiss|withdraw|expire/i.test(s)) i = true;
    else if (/active|grant/i.test(s)) a = true;
    else if (/pend/i.test(s)) p = true;
  });
  return a ? 'Active' : p ? 'Pending' : i ? 'Inactive' : 'Unknown';
}


// ================= Census data now comes from YOUR Supabase "census" table =================
const SB_URL = () => String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = () => String(process.env.SUPABASE_SERVICE_KEY || '').replace(/["'\s]/g, '');
const EQUIP_OK = ['Big Equipment', 'Power Only', 'Box Truck', 'Multi Trucks', 'Unknown'];
const SELECT = 'dot_number,legal_name,dba_name,phone,cell_phone,email,officer,power_units,drivers,tractors,trucks,trailers,equipment,cargo,city,state,add_date,mc_n,safety,crashes';

async function sb(path, opts) {
  const key = SB_KEY();
  if (!SB_URL() || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY are not set in Vercel.');
  const o = opts || {};
  let r;
  for (let i = 0; i < 3; i++) {
    try {
      r = await fetch(SB_URL() + '/rest/v1/' + path, {
        method: o.method || 'GET',
        body: o.body,
        headers: Object.assign({ apikey: key, Authorization: 'Bearer ' + key }, o.headers || {}),
        signal: AbortSignal.timeout(o.ms || 25000)
      });
    } catch (e) {
      if (i < 2) { await wait(400); continue; }
      throw new Error('Database is slow right now (timeout). Please press Fetch again.');
    }
    if (r.status < 500) break;
    await wait(500 * (i + 1));
  }
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('Census database error ' + r.status + (t ? ': ' + t.slice(0, 200) : ''));
  }
  return r;
}

// Free-trial counter (profiles.free_fetches). Fails open if the column is missing.
async function freeUsed(uid) {
  try {
    const r = await sb('profiles?id=eq.' + encodeURIComponent(uid) + '&select=free_fetches');
    const rows = await r.json();
    return rows && rows[0] ? (parseInt(rows[0].free_fetches, 10) || 0) : 0;
  } catch (e) { return 0; }
}
async function freeBump(uid, n) {
  try {
    const key = SB_KEY();
    await fetch(SB_URL() + '/rest/v1/profiles?id=eq.' + encodeURIComponent(uid), {
      method: 'PATCH',
      headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ free_fetches: n }),
      signal: AbortSignal.timeout(8000)
    });
  } catch (e) { /* ignore */ }
}

// Builds the filter part of the query (everything except paging)
// ================= Geo helpers: radius search + lane matching =================
let GEO = null;
try { GEO = require('./_geo.js'); } catch (e) { GEO = null; }
const stCenters = {};
function stateCenter(st) {
  if (stCenters[st]) return stCenters[st];
  let a = 0, b = 0, n = 0;
  Object.keys(GEO.cities).forEach((k) => { if (k.slice(-2) === st) { a += GEO.cities[k][0]; b += GEO.cities[k][1]; n++; } });
  return (stCenters[st] = n ? [a / n, b / n] : null);
}
// "75201" | "Dallas, TX" | "TX"  ->  { p:[lat,lng], label, st }
function geoPoint(txt) {
  if (!GEO) return null;
  const t = String(txt || '').trim();
  if (!t) return null;
  const z = t.match(/\b(\d{5})\b/);
  if (z && GEO.zips[z[1]]) return { p: GEO.zips[z[1]], label: z[1] };
  const m = t.toUpperCase().match(/^(.*?)[ ,]+([A-Z]{2})$/);
  if (m) {
    const city = m[1].replace(/[^A-Z0-9 .'\-]/g, '').replace(/\s+/g, ' ').trim();
    if (GEO.cities[city + '|' + m[2]]) return { p: GEO.cities[city + '|' + m[2]], label: city + ', ' + m[2], st: m[2], city: city };
    const alt = city.replace(/^SAINT /, 'ST ').replace(/^ST\. /, 'ST ').replace(/^ST /, 'SAINT ');
    if (GEO.cities[alt + '|' + m[2]]) return { p: GEO.cities[alt + '|' + m[2]], label: alt + ', ' + m[2], st: m[2], city: alt };
  }
  if (/^[A-Za-z]{2}$/.test(t) && stateCenter(t.toUpperCase())) return { p: stateCenter(t.toUpperCase()), label: t.toUpperCase(), st: t.toUpperCase(), wide: true };
  return null;
}
function miles(a, b) {
  const r = Math.PI / 180, dl = (b[0] - a[0]) * r, dn = (b[1] - a[1]) * r;
  const x = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dn / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.sqrt(x));
}
function citiesNear(p, mi, max) {
  const out = [];
  Object.keys(GEO.cities).forEach((k) => {
    const d = miles(p, GEO.cities[k]);
    if (d <= mi) out.push({ city: k.slice(0, -3), st: k.slice(-2), d: d });
  });
  out.sort((a, b) => a.d - b.d);
  return out.slice(0, max || 350);
}
// PostgREST filter text:  or(and(state.eq.TX,city.in.("A","B")),and(...))
function radiusClause(q) {
  const mi = Math.max(5, Math.min(300, parseInt(q.radius, 10) || 0));
  if (!q.center || !parseInt(q.radius, 10)) return '';
  const g = geoPoint(q.center);
  if (!g) return 'or(state.eq.ZZ)';
  const by = {};
  citiesNear(g.p, mi, 350).forEach((c) => { (by[c.st] = by[c.st] || []).push('"' + c.city.replace(/["\\]/g, '') + '"'); });
  const parts = Object.keys(by).map((st) => 'and(state.eq.' + st + ',city.in.(' + by[st].join(',') + '))');
  return parts.length ? 'or(' + parts.join(',') + ')' : 'or(state.eq.ZZ)';
}

function censusFilter(q, mode, f, t, from, to) {
  const p = [];
  if (mode === 'mc') {
    p.push('mc_n=gte.' + f, 'mc_n=lte.' + t);
  } else if (mode === 'granted' || mode === 'lane') {
    /* dates come from the authority history, not from add_date */
  } else {
    p.push('add_date=gte.' + from, 'add_date=lt.' + nextDay(to));
    // New carriers have no MC in the census file yet (it is resolved from the authority data below), so only older ranges require mc_n
    if (to < new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10)) p.push('mc_n=not.is.null');
  }
  const stList = String(q.state || '').toUpperCase().split(/[^A-Z]+/).filter((x) => x.length === 2);
  p.push('state=in.(' + only48(stList).join(',') + ')');
  const cityQ = String(q.city || '').toUpperCase().replace(/[^A-Z0-9 .\-]/g, '').trim();
  if (cityQ) p.push('city=ilike.' + encodeURIComponent('*' + cityQ + '*'));
  if (q.hasemail === '1') p.push('email=not.is.null');
  const ors = [];
  if (q.hasphone === '1') ors.push('or(phone.not.is.null,cell_phone.not.is.null)');
  const rc = radiusClause(q);
  if (rc) ors.push(rc);
  if (ors.length === 1) p.push('or=' + encodeURIComponent(ors[0].slice(2)));
  else if (ors.length > 1) p.push('and=' + encodeURIComponent('(' + ors.join(',') + ')'));
  const minU = parseInt(q.min, 10) || 0, maxU = parseInt(q.max, 10) || 0;
  if (minU) p.push('power_units=gte.' + minU);
  if (maxU) p.push('power_units=lte.' + maxU);
  const eq = String(q.equip || '').split('|').filter((x) => EQUIP_OK.indexOf(x) !== -1);
  if (eq.length) p.push('equipment=in.(' + eq.map((x) => encodeURIComponent('"' + x + '"')).join(',') + ')');
  const cg = String(q.cargo || '').split('|').filter((x) => CARGO[x]);
  if (cg.length) {
    const arr = '{' + cg.map((x) => '"' + x + '"').join(',') + '}';
    p.push('cargo=' + (q.match === 'all' ? 'cs.' : 'ov.') + encodeURIComponent(arr));
  }
  return p.join('&');
}

const rowOut = (c) => ({
  dot: String(c.dot_number),
  mc: c.mc_n ? 'MC' + c.mc_n : '',
  name: c.legal_name || c.dba_name || '',
  dba: c.dba_name || '',
  phone: fmtPhone(c.phone),
  cellPhone: fmtPhone(c.cell_phone),
  email: (c.email || '').toLowerCase(),
  officer: c.officer || '',
  powerUnits: c.power_units || 0,
  drivers: c.drivers || 0,
  tractors: c.tractors || 0,
  straightTrucks: c.trucks || 0,
  trailers: c.trailers || 0,
  equipment: c.equipment || 'Unknown',
  cargo: c.cargo || [],
  city: c.city || '',
  state: c.state || '',
  addDate: day(c.add_date),
  safety: c.safety || '',
  crashes: c.crashes == null ? '' : c.crashes
});

// Only the 48 contiguous US states (no Alaska, Hawaii, DC, territories, Canada or Mexico)
const L48 = ['AL','AR','AZ','CA','CO','CT','DE','FL','GA','IA','ID','IL','IN','KS','KY','LA','MA','MD','ME','MI','MN','MO','MS','MT','NC','ND','NE','NH','NJ','NM','NV','NY','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VA','VT','WA','WI','WV','WY'];
function only48(list) { const k = (list || []).filter((x) => L48.indexOf(x) > -1); return list && list.length ? (k.length ? k : ['ZZ']) : L48; }

// ---- Live top-up: carriers added to FMCSA AFTER the newest date in your Supabase census table ----
let liveKeysCache = null;

// ---- Live FMCSA census rows -> same shape as your saved table, incl. truck type (equipment) and cargo ----
function liveMapper(keys) {
  const col = (re) => (keys.find((x) => re.test(x.k)) || {}).k || '';
  const m = {
    dot: col(/^dot_number$/), name: col(/^legal_name$/), dba: col(/^dba_name$/), ph: col(/^(phone|telephone)$/), cell: col(/^cell_phone$/),
    em: col(/^email_address$/), off: col(/^company_officer_1$/), pu: col(/^(power_units|nbr_power_unit)$/), dr: col(/^(total_drivers|driver_total)$/),
    city: col(/^phy_city$/), st: col(/^phy_state$/), add: col(/^add_date$/),
    trk: col(/^(truck_units|owntruck|straight_trucks?)$/), trc: col(/^(tractor_units|owntract|tractors?)$/), trl: col(/^(trailer_units|owntrail|trailers?)$/)
  };
  const cg = [];
  Object.keys(CARGO).forEach((label) => { const k = col(new RegExp('^crgo_' + CARGO[label] + '$', 'i')); if (k) cg.push([label, k]); });
  const yes = (v) => { const s = String(v == null ? '' : v).trim().toUpperCase(); return !!s && s !== 'N' && s !== '0' && s !== 'NO' && s !== 'FALSE'; };
  // Truck type from the unit counts (estimated): tractors+trucks = Multi Trucks; tractors with trailers = Big Equipment; tractors only = Power Only; straight trucks = Box Truck
  function equip(tractors, trucks, trailers, units) {
    if (!tractors && !trucks && !units) return 'Unknown';
    if (!m.trc && !m.trk) return 'Unknown';
    if (tractors > 0 && trucks > 0) return 'Multi Trucks';
    if (tractors > 0) return !m.trl || trailers > 0 ? 'Big Equipment' : 'Power Only';
    if (trucks > 0) return trucks >= 2 ? 'Multi Trucks' : 'Box Truck';
    return 'Unknown';
  }
  return {
    cols: m,
    row(c) {
      const dot = stripZeros(c[m.dot]);
      const pu = num(c[m.pu]);
      let trucks = m.trk ? num(c[m.trk]) : 0;
      let tractors = m.trc ? num(c[m.trc]) : 0;
      if (!m.trc && m.trk && pu > trucks) tractors = pu - trucks;   // census only gives power units + trucks: the rest are tractors
      else if (!m.trk && m.trc && pu > tractors) trucks = pu - tractors;   // census only gives power units + tractors: the rest are straight trucks
      const trailers = m.trl ? num(c[m.trl]) : 0;
      return {
        dot: dot, mc: '', name: c[m.name] || c[m.dba] || '', dba: c[m.dba] || '', phone: fmtPhone(c[m.ph]), cellPhone: fmtPhone(c[m.cell]),
        email: String(c[m.em] || '').toLowerCase(), officer: c[m.off] || '', powerUnits: pu, drivers: num(c[m.dr]),
        tractors: tractors, straightTrucks: trucks, trailers: trailers, equipment: equip(tractors, trucks, trailers, pu),
        cargo: cg.filter((x) => yes(c[x[1]])).map((x) => x[0]), city: c[m.city] || '', state: c[m.st] || '',
        addDate: m.add ? day(c[m.add]) : '', safety: '', crashes: '', live: true
      };
    },
    // equipment / cargo filters for live rows (a row whose type is Unknown is kept)
    pass(row, q) {
      const eq = String(q.equip || '').split('|').filter((x) => EQUIP_OK.indexOf(x) !== -1);
      if (eq.length && row.equipment !== 'Unknown' && eq.indexOf(row.equipment) === -1) return false;
      const want = String(q.cargo || '').split('|').filter((x) => CARGO[x]);
      if (want.length && cg.length) {
        const has = want.filter((x) => row.cargo.indexOf(x) !== -1).length;
        if (q.match === 'all' ? has < want.length : has === 0) return false;
      }
      return true;
    }
  };
}

async function liveKeys() {
  // never keep an empty list in the cache (a failed/throttled request would break every later request)
  if (liveKeysCache && liveKeysCache.length) return liveKeysCache;
  const r = await fetch(META, { signal: AbortSignal.timeout(6000), headers: tokenHeaders() });
  const j = await r.json();
  const k = (j.columns || []).map((c) => ({ k: c.fieldName, t: c.dataTypeName })).filter((c) => c.k && c.k.charAt(0) !== ':');
  if (k.length) liveKeysCache = k;
  return k;
}
async function liveTopUp(q, from, to, have, warnings) {
  const hasEqCg = !!(String(q.equip || '') || String(q.cargo || ''));
  const r0 = await sb('census?select=add_date&add_date=not.is.null&order=add_date.desc&limit=1');
  const a0 = await r0.json();
  const latest = a0 && a0[0] ? day(a0[0].add_date) : '';
  if (latest && latest >= to) return [];
  const start = latest && latest >= from ? nextDay(latest) : from;
  if (start > to) return [];
  const keys = await liveKeys();
  const col = (re) => (keys.find((x) => re.test(x.k)) || {}).k || '';
  const cAdd = keys.find((x) => x.k === 'add_date');
  if (!cAdd) return [];
  const cDot = col(/^dot_number$/), cName = col(/^legal_name$/), cDba = col(/^dba_name$/), cPh = col(/^(phone|telephone)$/), cCell = col(/^cell_phone$/),
    cEm = col(/^email_address$/), cOff = col(/^company_officer_1$/), cPu = col(/^(power_units|nbr_power_unit)$/), cDr = col(/^(total_drivers|driver_total)$/),
    cCity = col(/^phy_city$/), cSt = col(/^phy_state$/), cDock = col(/^docket1$/), cPre = col(/^docket1prefix$/);
  if (!cDot) return [];
  const fmt = (iso) => (cAdd.t === 'text' ? iso.replace(/-/g, '') : iso + 'T00:00:00');
  let where = 'add_date >= \'' + fmt(start) + '\' AND add_date < \'' + fmt(nextDay(to)) + '\'';
  const stList = String(q.state || '').toUpperCase().split(/[^A-Z]+/).filter((x) => x.length === 2);
  if (cSt) where += ' AND ' + cSt + ' in (' + only48(stList).map((x) => "'" + x + "'").join(',') + ')';
  // Page through every newer carrier (a 3-week gap is thousands of rows; the old single page of 2000 cut off the newest days)
  const list = [];
  const t0 = Date.now();
  for (let pg = 0; pg < 12; pg++) {
    const part = await soda({ $where: where, $order: 'add_date ASC, ' + cDot + ' ASC', $limit: 1000, $offset: pg * 1000 }, 20000, 2);
    (part || []).forEach((x) => list.push(x));
    if (!part || part.length < 1000) break;
    if (Date.now() - t0 > 40000) { warnings.push('Live FMCSA top-up stopped early (too many new carriers). Use a shorter date range.'); break; }
  }
  const seen = {}; (have || []).forEach((x) => { seen[String(x.dot_number)] = 1; });
  const cityQ = String(q.city || '').toUpperCase().trim();
  const minU = parseInt(q.min, 10) || 0, maxU = parseInt(q.max, 10) || 0;
  const mp = liveMapper(keys);
  const out = [];
  (list || []).forEach((c) => {
    const dot = String(c[cDot] || ''); if (!dot || seen[dot]) return;
    if (cPre && c[cPre] && String(c[cPre]).toUpperCase() !== 'MC') return;
    const row = mp.row(c);
    row.dot = dot; row.mc = ''; row._d1 = cDock && c[cDock] ? stripZeros(c[cDock]) : '';
    if (cityQ && String(row.city).toUpperCase().indexOf(cityQ) === -1) return;
    if (q.hasemail === '1' && !row.email) return;
    if (q.hasphone === '1' && !row.phone && !row.cellPhone) return;
    if (minU && row.powerUnits < minU) return;
    if (maxU && row.powerUnits > maxU) return;
    if (!mp.pass(row, q)) return;
    out.push(row);
  });
  if (out.length) warnings.push('Includes ' + out.length + ' newer carrier(s) loaded live from FMCSA (your saved census table is updated only up to ' + (latest || 'an earlier date') + ').');
  return out;
}

// Save live FMCSA carriers into the Supabase census table, so they are not asked from FMCSA again.
// add_date is left empty on purpose: the date search uses the newest add_date to know where the live top-up must start.
async function saveToCensus(rows, mcByDot, warnings) {
  const list = [], seen = {};
  rows.forEach((x) => {
    const g = mcByDot[x.dot];
    if (!g || !x.dot || seen[x.dot]) return;
    seen[x.dot] = 1;
    const digits = (v) => String(v || '').replace(/\D/g, '') || null;
    list.push({
      dot_number: Number(x.dot), legal_name: x.name || null, dba_name: x.dba || null, phone: digits(x.phone), cell_phone: digits(x.cellPhone),
      email: x.email || null, officer: x.officer || null, power_units: x.powerUnits, drivers: x.drivers, tractors: x.tractors,
      trucks: x.straightTrucks, trailers: x.trailers, equipment: x.equipment, cargo: x.cargo, city: x.city || null, state: x.state || null,
      mc_n: Number(digits(g.mc)) || null
    });
  });
  const key = SB_KEY();
  for (let i = 0; i < list.length; i += 200) {
    try {
      const r = await fetch(SB_URL() + '/rest/v1/census', {
        method: 'POST',
        headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
        body: JSON.stringify(list.slice(i, i + 200)),
        signal: AbortSignal.timeout(8000)
      });
      if (!r.ok) {
        const t = await r.text().catch(() => '');
        warnings.push('New carriers could not be saved to the database (' + r.status + ' ' + t.slice(0, 160) + ').');
        return;
      }
    } catch (e) {
      warnings.push('New carriers could not be saved to the database (timeout).');
      return;
    }
  }
}

// ---- Carriers whose MC authority was GRANTED in a date range (even if they were added to the census weeks ago) ----
// Source: FMCSA "Motus AuthHist - All With History" (yu5v-wbh6).
// Columns (confirmed with /api/bulk?debug=granted): docket_number, usdot_number, op_auth_type, op_auth_status, reason, status_change_date (text, YYYYMMDD)
const AH = 'https://data.transportation.gov/resource/yu5v-wbh6.json';
const AH_META = 'https://data.transportation.gov/api/views/yu5v-wbh6.json';
const AH_FALLBACK = [
  { k: 'docket_number', t: 'text' }, { k: 'usdot_number', t: 'text' },
  { k: 'op_auth_type', t: 'text' }, { k: 'op_auth_status', t: 'text' },
  { k: 'reason', t: 'text' }, { k: 'status_change_date', t: 'text' }
];
let ahKeysCache = null;
async function ahKeys() {
  // never cache an empty list; if the metadata request fails, use the known columns
  if (ahKeysCache && ahKeysCache.length) return ahKeysCache;
  try {
    const r = await fetch(AH_META, { signal: AbortSignal.timeout(6000), headers: tokenHeaders() });
    if (r.ok) {
      const j = await r.json();
      const k = (j.columns || []).map((c) => ({ k: c.fieldName, t: c.dataTypeName })).filter((c) => c.k && c.k.charAt(0) !== ':');
      if (k.length) { ahKeysCache = k; return k; }
    }
  } catch (e) { /* use fallback */ }
  return AH_FALLBACK;
}
function ahCols(keys) {
  const one = (re) => (keys.find((x) => re.test(x.k)) || {});
  const date = keys.find((x) => /status.*change.*date/i.test(x.k)) || keys.find((x) => /orig.*served.*date/i.test(x.k)) || keys.find((x) => /orig.*date/i.test(x.k)) || keys.find((x) => /grant.*date/i.test(x.k)) || {};
  return {
    dot: one(/^(usdot|us_dot|dot)(_number)?$/i).k || '',
    dock: one(/^docket(_number)?$/i).k || '',
    date: date.k || '', dateType: date.t || '',
    type: (keys.find((x) => /(auth|license).*type|^type/i.test(x.k)) || {}).k || '',
    reason: (keys.find((x) => /^reason$/i.test(x.k)) || {}).k || '',
    fin: (keys.find((x) => /^op_auth_status$/i.test(x.k)) || keys.find((x) => /status/i.test(x.k) && !/date/i.test(x.k)) || keys.find((x) => /final/i.test(x.k) && !/date/i.test(x.k)) || {}).k || ''
  };
}
async function grantedFetch(q, from, to, warnings) {
  const keys = await ahKeys();
  const c = ahCols(keys);
  if (!c.dot || !c.dock || !c.date) throw new Error('Authority history columns not found. Open /api/bulk?debug=granted and send me the result.');
  const fmt = (iso) => (c.dateType === 'text' ? iso.replace(/-/g, '') : iso + 'T00:00:00');
  const where = c.date + " >= '" + fmt(from) + "' AND " + c.date + " < '" + fmt(nextDay(to)) + "'";
  const select = [c.dot, c.dock, c.date, c.type, c.fin, c.reason].filter(Boolean).join(',');
  // Only MC dockets, newest first, up to 3 pages of 5000 (a 7-day range is far below that)
  // FMCSA marks every authority with a status + reason: 'Active | Granted' = newly granted, 'Active | Reinstated' = old carrier coming back
  const gWhere = (c.fin && c.reason) ? where + ' AND upper(' + c.fin + ") = 'ACTIVE' AND upper(" + c.reason + ") = 'GRANTED'" : where;
  const mcWhere = gWhere + ' AND ' + c.dock + " like 'MC%'";
  const list = [];
  let useMc = true, capped = false;
  for (let pg = 0; pg < 3; pg++) {
    let part;
    try {
      part = await sodaAt(AH, { $select: select, $where: useMc ? mcWhere : gWhere, $order: c.date + ' DESC', $limit: 5000, $offset: pg * 5000 }, 20000, 2);
    } catch (e) {
      if (useMc && pg === 0) { useMc = false; part = await sodaAt(AH, { $select: select, $where: gWhere, $order: c.date + ' DESC', $limit: 5000, $offset: 0 }, 20000, 2); }
      else throw e;
    }
    (part || []).forEach((x) => list.push(x));
    if (!part || part.length < 5000) break;
    if (pg === 2) capped = true;
  }
  if (capped) warnings.push('Date range is very large, only the newest ' + list.length + ' authority records were checked. Use a shorter range (7 days) to see everything.');
  const mc = {};
  let reinN = 0;
  const statusFilter = !!c.fin; // only authorities that became ACTIVE in the range
  (list || []).forEach((r) => {
    if (!/^MC/i.test(String(r[c.dock] || ''))) return;
    if (c.type && /broker|forwarder/i.test(String(r[c.type] || ''))) return;
    if (c.reason && !/^granted$/i.test(String(r[c.reason] || '').trim())) { reinN++; return; }
    if (c.fin && !/^active$/i.test(String(r[c.fin] || '').trim())) return;
    if (c.fin && statusFilter) {
      const sv = String(r[c.fin] || '');
      if (/inactive|revok|cancel|terminat|dismiss|withdraw|expire|pend/i.test(sv) || !/active|grant/i.test(sv)) return; // keep only rows where the authority became ACTIVE
    }
    const d = stripZeros(r[c.dot]); if (!d) return;
    if (!mc[d]) mc[d] = { mc: String(r[c.dock]).toUpperCase().replace(/\s+/g, ''), date: day(r[c.date]) };
  });
  // Optional: &mcwin=100000 keeps only 7-digit MCs close to the newest 7-digit MC. Off by default: since Motus (May 2026) new MC numbers are random 8-digit numbers.
  const win = parseInt(q.mcwin, 10) || 0;
  if (win) {
    const n7 = (d) => { const s = String(mc[d].mc).replace(/\D/g, ''); return s.length <= 7 ? parseInt(s, 10) || 0 : 0; };
    const nums = Object.keys(mc).map(n7).filter((n) => n > 0).sort((a, b) => a - b);
    if (nums.length) {
      const minMc = nums[Math.min(nums.length - 1, Math.floor(nums.length * 0.98))] - win;
      let oldN = 0;
      Object.keys(mc).forEach((d) => { const n = n7(d); if (n && n < minMc) { delete mc[d]; oldN++; } });
      if (oldN) warnings.push(oldN + ' purani 7-digit MC hata di gayi.');
    }
  }
  let dots = Object.keys(mc).slice(0, 3000);

// Drop reinstated carriers: their authority was already Active BEFORE the selected range
if (dots.length && c.fin) {
  const old = {};
  const grp = [];
  for (let i = 0; i < dots.length; i += 150) grp.push(dots.slice(i, i + 150));
  try {
    const res2 = await Promise.all(grp.map((g) => {
      const vals = [];
      g.forEach((d) => { vals.push("'" + d + "'"); vals.push("'" + d.padStart(8, '0') + "'"); });
      const w = c.dot + ' in (' + vals.join(',') + ') AND ' + c.date + " < '" + fmt(from) + "' AND upper(" + c.fin + ") like 'ACTIVE%'" + (c.type ? ' AND ' + c.type + " not like '%BROKER%'" : '');
      return sodaAt(AH, { $select: c.dot, $where: w, $group: c.dot, $limit: 5000 }, 20000, 2);
    }));
    res2.forEach((rows) => rows.forEach((r) => { old[stripZeros(r[c.dot])] = 1; }));
    const before = dots.length;
    dots = dots.filter((d) => !old[d]);
    if (before !== dots.length) warnings.push((before - dots.length) + ' reinstated carrier(s) (old MC, previously Active) removed.');
  } catch (e) { warnings.push('Reinstated check failed: ' + (e.message || e)); }
}
if (!dots.length) { warnings.push('No MC authority was granted in this date range.'); return { raw: [], live: [], mc: {} }; }
  const filter = censusFilter(q, 'granted', '', '', from, to);
  const chunks = [];
  for (let i = 0; i < dots.length; i += 150) chunks.push(dots.slice(i, i + 150));
  const parts = await Promise.all(chunks.map(async (g) => {
    const r = await sb('census?select=' + SELECT + '&dot_number=in.(' + g.join(',') + ')&' + filter + '&limit=1000', { ms: 28000 });
    return r.json();
  }));
  const raw = [].concat.apply([], parts);
  const have = {}; raw.forEach((x) => { have[stripZeros(x.dot_number)] = 1; });
  // carriers not in your saved table yet: load them live from the FMCSA census
  const live = [];
  let miss = dots.filter((d) => !have[d]);
  // already saved but hidden by your filters: do not ask FMCSA for them again
  try {
    const saved = {};
    for (let i = 0; i < miss.length; i += 150) {
      const r = await sb('census?select=dot_number&dot_number=in.(' + miss.slice(i, i + 150).join(',') + ')&limit=1000', { ms: 8000 });
      (await r.json()).forEach((x) => { saved[stripZeros(x.dot_number)] = 1; });
    }
    miss = miss.filter((d) => !saved[d]);
  } catch (e) { /* if this check fails, just load them live */ }
  if (miss.length) {
    try {
      const lk = await liveKeys();
      const col = (re) => (lk.find((x) => re.test(x.k)) || {}).k || '';
      const cDot = col(/^dot_number$/), cName = col(/^legal_name$/), cDba = col(/^dba_name$/), cPh = col(/^(phone|telephone)$/), cCell = col(/^cell_phone$/),
        cEm = col(/^email_address$/), cOff = col(/^company_officer_1$/), cPu = col(/^(power_units|nbr_power_unit)$/), cDr = col(/^(total_drivers|driver_total)$/),
        cCity = col(/^phy_city$/), cSt = col(/^phy_state$/), cAddD = col(/^add_date$/);
      if (cDot) {
        const stList = String(q.state || '').toUpperCase().split(/[^A-Z]+/).filter((x) => x.length === 2);
        const allowed = only48(stList);
        const cityQ = String(q.city || '').toUpperCase().trim();
        const minU = parseInt(q.min, 10) || 0, maxU = parseInt(q.max, 10) || 0;
        // Small batches, 2 at a time. One slow batch no longer throws away all the others; failed batches are tried once more.
        let todo = [];
        for (let i = 0; i < miss.length; i += 60) todo.push(miss.slice(i, i + 60));
        const lp = [];
        const t0 = Date.now();
        for (let round = 0; round < 2 && todo.length; round++) {
          const failed = [];
          for (let i = 0; i < todo.length; i += 2) {
            if (Date.now() - t0 > 30000) { failed.push.apply(failed, todo.slice(i)); break; }
            const pair = todo.slice(i, i + 2);
            await Promise.all(pair.map(async (g) => {
              const vals = []; g.forEach((d) => { vals.push("'" + d + "'"); vals.push("'" + d.padStart(8, '0') + "'"); });
              try {
                lp.push(await soda({ $where: cDot + ' in (' + vals.join(',') + ')', $limit: 1000 }, 20000, 2));
              } catch (e) { failed.push(g); }
            }));
          }
          todo = failed;
        }
        const left = todo.reduce((n, g) => n + g.length, 0);
        if (left) warnings.push(left + ' newer carrier(s) could not be loaded yet (FMCSA server is slow). The rest are shown. Press Fetch again to get the remaining ones.');
        const mp = liveMapper(lk);
        const fetched = [].concat.apply([], lp);
        await saveToCensus(fetched.map((r) => mp.row(r)), mc, warnings);
        fetched.forEach((r) => {
          const dot = stripZeros(r[cDot]); if (!dot) return;
          const row = mp.row(r);
          if (cSt && allowed.indexOf(String(row.state).toUpperCase()) === -1) return;
          if (cityQ && String(row.city).toUpperCase().indexOf(cityQ) === -1) return;
          if (q.hasemail === '1' && !row.email) return;
          if (q.hasphone === '1' && !row.phone && !row.cellPhone) return;
          if (minU && row.powerUnits < minU) return;
          if (maxU && row.powerUnits > maxU) return;
          if (!mp.pass(row, q)) return;
          live.push(row);
        });
      }
    } catch (e) { warnings.push('Live FMCSA lookup for newer carriers failed: ' + (e.message || e)); }
  }
  return { raw: raw, live: live, mc: mc };
}

// ================= Daily auto-sync: newly GRANTED MC authorities -> Supabase =================
const isoDaysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function getState() {
  try {
    const r = await sb('sync_state?key=eq.granted&select=value,updated_at', { ms: 6000 });
    const a = await r.json();
    return a && a[0] ? Object.assign({ at: a[0].updated_at }, a[0].value) : null;
  } catch (e) { return null; }
}

async function sbUpsert(path, body) {
  await sb(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(body), ms: 8000
  });
}

async function runSync() {
  const t0 = Date.now();
  const left = () => 45000 - (Date.now() - t0);
  const state = await getState();
  const to = isoDaysAgo(0);
  // first run: last 30 days. Later runs: re-check the last 7 days too, because FMCSA posts some records late
  const back = isoDaysAgo(7);
  const from = state && state.to ? (state.to < back ? state.to : back) : isoDaysAgo(parseInt(process.env.SYNC_BACKFILL_DAYS, 10) || 30);
  const c = ahCols(await ahKeys());
  if (!c.dot || !c.dock || !c.date || !c.fin || !c.reason) throw new Error('Authority history columns not found');
  const fmt = (iso) => (c.dateType === 'text' ? iso.replace(/-/g, '') : iso + 'T00:00:00');
  const where = c.date + " >= '" + fmt(from) + "' AND " + c.date + " < '" + fmt(nextDay(to)) + "' AND upper(" + c.fin + ") = 'ACTIVE' AND upper(" + c.reason + ") = 'GRANTED' AND " + c.dock + " like 'MC%'";
  const select = [c.dot, c.dock, c.date, c.type].filter(Boolean).join(',');
  const mc = {};
  let newest = '';
  for (let pg = 0; ; pg++) {
    const part = await sodaAt(AH, { $select: select, $where: where, $order: c.date + ' DESC, ' + c.dock, $limit: 5000, $offset: pg * 5000 }, 20000, 2);
    part.forEach((r) => {
      if (c.type && /broker|forwarder/i.test(String(r[c.type] || ''))) return;
      const d = stripZeros(r[c.dot]);
      if (!newest || String(r[c.date]) > newest) newest = String(r[c.date]);
      if (d && !mc[d]) mc[d] = { mc: String(r[c.dock]), date: day(String(r[c.date]).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3')) };
    });
    if (part.length < 5000) break;
  }

  // skip the ones already saved, so an unfinished run continues where it stopped
  const all = Object.keys(mc);
  const saved = {};
  for (let i = 0; i < all.length; i += 150) {
    const r = await sb('census?select=dot_number&granted_date=not.is.null&dot_number=in.(' + all.slice(i, i + 150).join(',') + ')', { ms: 8000 });
    (await r.json()).forEach((x) => { saved[stripZeros(x.dot_number)] = 1; });
  }
  const todo = all.filter((d) => !saved[d]);
  const lk = await liveKeys();
  const mp = liveMapper(lk);
  if (!mp.cols.dot) throw new Error('FMCSA census columns not found');
  const quoted = (g) => g.map((d) => "'" + d + "','" + d.padStart(8, '0') + "'").join(',');
  const digits = (v) => String(v || '').replace(/\D/g, '') || null;
  let done = 0, added = 0;
  for (let i = 0; i < todo.length && left() > 8000; i += 60) {
    let g = todo.slice(i, i + 60);
    // drop reinstated carriers (authority was already Active before this window)
    const old = await sodaAt(AH, { $select: c.dot, $where: c.dot + ' in (' + quoted(g) + ') AND ' + c.date + " < '" + fmt(from) + "' AND upper(" + c.fin + ") like 'ACTIVE%'" + (c.type ? ' AND upper(' + c.type + ") not like '%BROKER%'" : ''), $group: c.dot, $limit: 5000 }, 15000, 2);
    const isOld = {}; old.forEach((r) => { isOld[stripZeros(r[c.dot])] = 1; });
    const fresh = g.filter((d) => !isOld[d]);
    if (fresh.length) {
      const found = await soda({ $where: mp.cols.dot + ' in (' + quoted(fresh) + ')', $limit: 1000 }, 15000, 2);
      // save only carriers whose own MC is Active right now (Pending / Inactive are skipped)
      const wn = [];
      const au = await loadAuthority(fresh, wn);
      if (wn.some((m) => /failed/i.test(m))) throw new Error(wn.join(' '));
      const seen = {}, list = [];
      found.forEach((raw) => {
        const x = mp.row(raw);
        if (!mc[x.dot] || seen[x.dot]) return;
        const l = au.ok ? (au.map[x.dot] || []) : [];
        if (statusOf(l, stripZeros(mc[x.dot].mc), au.statusCol, au.typeCol) !== 'Active') return;
        seen[x.dot] = 1;
        // add_date is not sent on purpose: the date search uses it to know where its live top-up starts
        list.push({
          dot_number: Number(x.dot), legal_name: x.name || null, dba_name: x.dba || null, phone: digits(x.phone), cell_phone: digits(x.cellPhone),
          email: x.email || null, officer: x.officer || null, power_units: x.powerUnits, drivers: x.drivers, tractors: x.tractors,
          trucks: x.straightTrucks, trailers: x.trailers, equipment: x.equipment, cargo: x.cargo, city: x.city || null, state: x.state || null,
          mc_n: Number(digits(mc[x.dot].mc)) || null, granted_date: mc[x.dot].date,
          auth_status: 'Active', auth_checked: to
        });
      });
      if (list.length) await sbUpsert('census?on_conflict=dot_number', list);
      added += list.length;
    }
    done += g.length;
  }
  const complete = done >= todo.length;
  if (complete) {
    const first = state && state.from && state.from < from ? state.from : from;
    await sbUpsert('sync_state?on_conflict=key', [{ key: 'granted', value: { from: first, to: to }, updated_at: new Date().toISOString() }]);
  }
  let recheck = null;
  try { if (left() > 9000) recheck = await refreshStatuses(left, to); } catch (e) { recheck = { error: String(e.message || e) }; }
  let fleet = null;
  try { if (left() > 9000) fleet = await snapshotFleet(left, to); } catch (e) { fleet = { error: String(e.message || e) }; }
  return { ok: true, complete: complete, fleet: fleet, window: { from: from, to: to }, found: all.length, saved: added, remaining: todo.length - done, newestFmcsaDate: newest, recheck: recheck };
}

// Re-check the status of recently saved carriers (a granted MC can go Inactive / revoked later)
async function refreshStatuses(left, today) {
  let checked = 0, changed = 0;
  const r = await sb('census?select=dot_number,mc_n&granted_date=gte.' + isoDaysAgo(30) + '&or=(auth_checked.is.null,auth_checked.lt.' + today + ')&order=auth_checked.asc.nullsfirst&limit=1500', { ms: 10000 });
  const rows = await r.json();
  for (let i = 0; i < rows.length && left() > 7000; i += 120) {
    const g = rows.slice(i, i + 120);
    const wn = [];
    const au = await loadAuthority(g.map((x) => String(x.dot_number)), wn);
    if (wn.some((m) => /failed/i.test(m))) break;
    const by = {};
    g.forEach((x) => {
      const l = au.ok ? (au.map[stripZeros(x.dot_number)] || []) : [];
      const st = statusOf(l, String(x.mc_n || ''), au.statusCol, au.typeCol);
      (by[st] = by[st] || []).push(x.dot_number);
    });
    for (const st of Object.keys(by)) {
      await sb('census?dot_number=in.(' + by[st].join(',') + ')', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ auth_status: st, auth_checked: today }), ms: 8000
      });
      if (st !== 'Active') changed += by[st].length;
    }
    checked += g.length;
  }
  return { checked: checked, notActive: changed };
}

// Daily fleet-size snapshots for carriers people looked at (feeds the Fleet growth tracker)
async function snapshotFleet(left, today) {
  const r = await sb('fleet_history?select=dot_number,snap_date&order=snap_date.desc&limit=4000', { ms: 10000 });
  const rows = await r.json();
  const last = {};
  rows.forEach((x) => { if (!last[x.dot_number]) last[x.dot_number] = x.snap_date; });
  const dots = Object.keys(last).filter((d) => last[d] <= isoDaysAgo(7) && last[d] >= isoDaysAgo(150)).slice(0, 240);
  const lk = await liveKeys();
  const mp = liveMapper(lk);
  const q = (g) => g.map((d) => "'" + d + "','" + d.padStart(8, '0') + "'").join(',');
  let n = 0;
  for (let i = 0; i < dots.length && left() > 6000; i += 60) {
    const g = dots.slice(i, i + 60);
    const found = await soda({ $where: mp.cols.dot + ' in (' + q(g) + ')', $limit: 1000 }, 15000, 2);
    const list = found.map((raw) => mp.row(raw)).filter((x) => x.dot).map((x) => ({ dot_number: Number(x.dot), snap_date: today, power_units: x.powerUnits || 0, drivers: x.drivers || 0 }));
    if (list.length) { await sbUpsert('fleet_history?on_conflict=dot_number,snap_date', list); n += list.length; }
  }
  return { snapshots: n, watching: dots.length };
}

// ---- Truck check: VINs from roadside inspections, decoded by NHTSA vPIC ----
const INSP = 'https://data.transportation.gov/resource/fx4q-ay7w.json';
const UNITS = 'https://data.transportation.gov/resource/wt8s-2hbx.json';
const VPIC = 'https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/';
// 'box' | 'van' | 'tractor' | '' (trailer or cannot tell)
function vehicleKind(r) {
  const body = String(r.BodyClass || ''), m = String(r.GVWR || '').match(/Class (\d)/), cls = m ? Number(m[1]) : 0;
  if (/trailer/i.test(body) || /trailer/i.test(r.VehicleType || '') || /bus/i.test(body)) return '';
  if (/tractor/i.test(body)) return 'tractor';
  if (/step van/i.test(body)) return 'box';
  if (/cargo van|minivan|^van\b|pickup|sport utility|sedan|wagon|hatchback/i.test(body)) return 'van';
  if (cls >= 3) return 'box';
  return '';   // small chassis-cab / cutaway or unknown: do not guess
}
// trailer type from the VIN, '' when the manufacturer did not put it in the VIN
function trailerKind(r) {
  if (!/trailer/i.test((r.BodyClass || '') + ' ' + (r.VehicleType || ''))) return '';
  const t = String(r.TrailerBodyType || '').trim();
  if (!t || /not applicable|other|unknown/i.test(t)) return '';
  if (/reefer|refrig/i.test(t)) return 'Reefer';
  if (/flat|platform|drop|low ?(boy|bed)|step ?deck/i.test(t)) return 'Flatbed / Step deck';
  if (/van|enclosed|box/i.test(t)) return 'Dry van';
  return t;   // tank, dump, car hauler, livestock...
}
async function truckCheck(dots) {
  const out = {};
  dots.forEach((d) => { out[d] = { v: 'unknown', info: '', trailers: [] }; });
  const quoted = (l) => l.map((x) => "'" + x + "'").join(',');
  const insp = await cached(INSP + '?' + qsOf({ $select: 'dot_number,inspection_id,insp_date', $where: 'dot_number in (' + quoted(dots) + ')', $order: 'insp_date DESC', $limit: 5000 }), 9000, 2, 'Inspection');
  const owner = {}, count = {};
  insp.forEach((r) => {
    const d = stripZeros(r.dot_number);
    count[d] = (count[d] || 0) + 1;
    if (out[d] && count[d] <= 5) owner[r.inspection_id] = d;   // the 5 newest inspections are enough
  });
  const ids = Object.keys(owner);
  if (!ids.length) return out;
  const units = await cached(UNITS + '?' + qsOf({ $select: 'inspection_id,insp_unit_vehicle_id_number', $where: 'inspection_id in (' + quoted(ids) + ')', $limit: 2000 }), 9000, 2, 'Inspection unit');
  const vinDots = {};
  units.forEach((u) => {
    const vin = String(u.insp_unit_vehicle_id_number || '').toUpperCase(), d = owner[u.inspection_id];
    if (d && /^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) (vinDots[vin] = vinDots[vin] || {})[d] = 1;
  });
  const vins = Object.keys(vinDots), found = {};
  for (let i = 0; i < vins.length; i += 50) {   // vPIC takes up to 50 VINs per request
    const r = await fetch(VPIC, { method: 'POST', body: new URLSearchParams({ format: 'json', data: vins.slice(i, i + 50).join(';') }), signal: AbortSignal.timeout(9000) });
    if (!r.ok) throw new Error('VIN decoder status ' + r.status);
    ((await r.json()).Results || []).forEach((x) => {
      const kind = vehicleKind(x), vin = String(x.VIN || '').toUpperCase(), tr = trailerKind(x);
      if (tr && vinDots[vin]) Object.keys(vinDots[vin]).forEach((d) => { if (out[d].trailers.indexOf(tr) === -1) out[d].trailers.push(tr); });
      if (!kind || !vinDots[vin]) return;
      Object.keys(vinDots[vin]).forEach((d) => { (found[d] = found[d] || []).push({ kind: kind, info: [x.ModelYear, x.Make, x.Model].filter(Boolean).join(' ') }); });
    });
  }
  Object.keys(found).forEach((d) => {
    const list = found[d], box = list.find((x) => x.kind === 'box'), van = list.find((x) => x.kind === 'van');
    if (box) Object.assign(out[d], { v: 'box', info: box.info });
    else if (van && !list.some((x) => x.kind === 'tractor')) Object.assign(out[d], { v: 'van', info: van.info });
  });
  return out;
}

// Is this date range already in the database? (the last sync must be less than 48 hours old)
const covered = (s, from, to) => !!(s && s.from && from >= s.from && (to <= s.to || Date.now() - Date.parse(s.at) < 48 * 3600000));

module.exports = async (req, res) => {
  try {
    // Called every day by Vercel Cron (it sends CRON_SECRET automatically)
    if (req.query.mode === 'sync') {
      const secret = String(process.env.CRON_SECRET || '').trim();
      if (!secret || req.headers.authorization !== 'Bearer ' + secret) return res.status(401).json({ error: 'Not allowed' });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(await runSync());
    }

    if (req.query.mode === 'ping') {
      const st = Date.now();
      try {
        const r = await sb('census?select=dot_number&limit=1');
        return res.status(200).json({ ok: true, ms: Date.now() - st, sample: await r.json() });
      } catch (e) { return res.status(200).json({ ok: false, error: e.message }); }
    }

    // Authority status (still from FMCSA Motus data, small requests, loaded in the background by the page)
    if (req.query.mode === 'auth') {
      const who0 = await requireUser(req, res);
      if (who0 === null) return;
      const pairs = String(req.query.pairs || '').split(',').filter(Boolean).slice(0, 300).map((p) => {
        const a = p.split(':');
        return { dot: a[0], mc: (a[1] || '').replace(/\D/g, '') };
      });
      const warn0 = [];
      const au0 = await loadAuthority(pairs.map((p) => p.dot), warn0);
      const out0 = {};
      pairs.forEach((p) => {
        const list = au0.ok ? (au0.map[stripZeros(p.dot)] || []) : [];
        let status = 'Unknown', mc = '';
        if (list.length) {
          status = statusOf(list, stripZeros(p.mc), au0.statusCol, au0.typeCol);
          if (!p.mc) {
            const d = list.find((x) => /^MC/i.test(String(x.docket_number || '')));
            if (d) mc = String(d.docket_number).toUpperCase();
          }
        }
        out0[p.dot] = { status: status, mc: mc };
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ auth: out0, warnings: warn0 });
    }

    if (req.query.mode === 'ins') {
      const who1 = await requireUser(req, res);
      if (who1 === null) return;
      const pairs1 = String(req.query.pairs || '').split(',').filter(Boolean).slice(0, 200).map((p) => {
        const a = p.split(':');
        return { dot: a[0], mc: (a[1] || '').replace(/\D/g, '') };
      });
      if (!(who1 === true || who1._pro)) {
        const o1 = {};
        pairs1.forEach((p) => { o1[p.dot] = { s: 'Unknown', amt: 0 }; });
        return res.status(200).json({ ins: o1, warnings: ['Insurance check is a Pro feature.'] });
      }
      const warn1 = [];
      const ins1 = await loadInsurance(pairs1, warn1);
      const out1 = {};
      pairs1.forEach((p) => { out1[p.dot] = (ins1 && ins1[p.dot]) || { s: 'Unknown', amt: 0 }; });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ins: out1, warnings: warn1 });
    }

    // Newest add_date in your census table
    if (req.query.mode === 'latest') {
      const who3 = await requireUser(req, res);
      if (who3 === null) return;
      const r = await sb('census?select=add_date&add_date=not.is.null&order=add_date.desc&limit=1');
      const rows = await r.json();
      const lv = rows && rows[0] ? rows[0].add_date : '';
      res.setHeader('Cache-Control', lv ? 'private, max-age=3600' : 'no-store');
      return res.status(200).json({ latest: day(lv) });
    }

    if (req.query.debug === 'granted') {
      const keys = await ahKeys();
      const c = ahCols(keys);
      let sample = null;
      try { sample = await sodaAt(AH, { $limit: 3 }, 20000, 2); } catch (e) { sample = String(e.message || e); }
      let stats = null;
      try {
        const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? req.query.to : new Date().toISOString().slice(0, 10);
        const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? req.query.from : new Date(Date.parse(to + 'T00:00:00Z') - 7 * 86400000).toISOString().slice(0, 10);
        const fmt = (iso) => (c.dateType === 'text' ? iso.replace(/-/g, '') : iso + 'T00:00:00');
        const list = await sodaAt(AH, { $select: [c.dot, c.dock, c.date, c.type, c.fin, c.reason].filter(Boolean).join(','), $where: c.date + " >= '" + fmt(from) + "' AND " + c.date + " < '" + fmt(nextDay(to)) + "' AND " + c.dock + " like 'MC%'", $limit: 5000 }, 25000, 2);
        const byStatusReason = {}, hist = {}; let eight = 0;
        (list || []).forEach((r) => {
          const k = [r[c.fin], r[c.reason]].join(' | '); byStatusReason[k] = (byStatusReason[k] || 0) + 1;
          const n = parseInt(String(r[c.dock]).replace(/\D/g, ''), 10) || 0;
          if (String(n).length > 7) { eight++; return; }
          const bk = Math.floor(n / 25000) * 25000; hist[bk] = (hist[bk] || 0) + 1;
        });
        stats = { from: from, to: to, rows: (list || []).length, eightDigitTemporary: eight, byStatusAndReason: byStatusReason, mcNumberHistogram25k: hist };
      } catch (e) { stats = String(e.message || e); }
      return res.status(200).json({ columns: keys, picked: c, sample: sample, stats: stats });
    }

    if (req.query.debug === 'live') {
      const keys = await liveKeys();
      const cAdd = keys.find((x) => x.k === 'add_date');
      const rows = await soda({ $order: 'add_date DESC', $limit: 3 }, 20000, 2, 60000);
      const r0 = await sb('census?select=add_date&add_date=not.is.null&order=add_date.desc&limit=1');
      const a0 = await r0.json();
      return res.status(200).json({ liveColumns: keys.map((x) => x.k), supabaseLatest: a0 && a0[0] ? a0[0].add_date : null, fmcsaAddDateType: cAdd ? cAdd.t : null, fmcsaNewest: (rows || []).map((x) => ({ dot: x.dot_number, add_date: x.add_date })) });
    }

    if (req.query.debug) {
      const r = await sb('census?select=' + SELECT + '&limit=1');
      return res.status(200).json({ source: 'supabase census table', sample: (await r.json())[0] || null });
    }

    const who = await requireUser(req, res);
    if (who === null) return;
    if (req.query.mode === 'truck') {
      const dots = String(req.query.dots || '').split(',').map(stripZeros).filter(Boolean).slice(0, 25);
      if (!dots.length) return res.status(400).json({ error: 'missing dots' });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ trucks: await truckCheck(dots) });
    }
    const isPro = who === true || !!who._pro;


    // ---- Load match: every Active carrier in the PICKUP STATE, nearest first (deadhead), paged ----
    if (req.query.mode === 'lane') {
      if (!GEO) return res.status(500).json({ error: 'Location data (api/_geo.js) is missing. Upload it with the other api files.' });
      const og = geoPoint(req.query.origin), dg = geoPoint(req.query.dest);
      if (!og) return res.status(400).json({ error: 'Enter the pickup place as City, ST (for example Houston, TX) or a ZIP code.' });
      let st = og.st;
      if (!st) {   // a ZIP code: use the state of the nearest city
        let best = 1e9;
        Object.keys(GEO.cities).forEach((k) => { const d = miles(og.p, GEO.cities[k]); if (d < best) { best = d; st = k.slice(-2); } });
      }
      const eqW = String(req.query.equip || '').split('|').filter((x) => EQUIP_OK.indexOf(x) !== -1);
      const cgW = String(req.query.cargo || '').split('|').filter((x) => CARGO[x]);
      const stCities = Object.keys(GEO.cities).filter((k) => k.slice(-2) === st).map((k) => ({ city: k.slice(0, -3), d: miles(og.p, GEO.cities[k]) })).sort((a, b) => a.d - b.d);
      const dh = parseInt(req.query.dh, 10) || 0;   // maximum deadhead miles (0 = no limit)
      if (dh) stCities.splice(0, stCities.length, ...stCities.filter((x) => x.d <= dh));
      const base = censusFilter({ state: st, equip: eqW.join('|'), cargo: cgW.join('|'), match: req.query.match, min: req.query.min, max: req.query.max, hasphone: '1', hasemail: req.query.hasemail }, 'lane', '', '', '', '') + '&mc_n=not.is.null';   // only carriers that have an MC number
      // A few carriers from EVERY distance band, so 10 / 50 / 90 mile carriers show together with the 0 mile ones
      const EDGES = [0.5, 10, 25, 50, 75, 100, 150, 200, 250, 300, 500, Infinity];
      const groups = [];
      EDGES.forEach((hi, i) => {
        const lo = i ? EDGES[i - 1] : -1;
        const band = stCities.filter((x) => x.d > lo && x.d <= hi);
        for (let k = 0; k < band.length; k += 150) groups.push(band.slice(k, k + 150));
      });
      let page = Math.max(0, parseInt(req.query.page, 10) || 0);
      const warnings = [];
      const found = [], t0 = Date.now();
      const PER = Math.max(40, Math.floor(600 / (groups.length || 1)));
      let dropped = 0, more = false;
      for (let round = 0; round < 1; round++, page++) {   // one batch per request; the page asks for the next one
      more = false;
      const parts = await Promise.all(groups.map(async (g) => {
        const cl = g.map((x) => '"' + x.city.replace(/["\\]/g, '') + '"').join(',');
        const r = await sb('census?select=' + SELECT + '&' + base + '&city=in.(' + encodeURIComponent(cl) + ')&order=mc_n.asc.nullslast,dot_number.asc&limit=' + PER + '&offset=' + page * PER, { ms: 22000 });
        return r.json();
      }));
      if (parts.some((x) => !Array.isArray(x))) return res.status(502).json({ error: 'Census search failed. Try again.' });
      parts.forEach((x) => { if (x.length >= PER) more = true; });
      const raw = [].concat.apply([], parts);
        let list = raw.map((c) => {
          const cp = c.city && c.state ? GEO.cities[String(c.city).toUpperCase() + '|' + c.state] : null;
          const why = [];
          if (eqW.length && eqW.indexOf(c.equipment) !== -1) why.push('Equipment: ' + c.equipment);
          const hit = cgW.filter((x) => (c.cargo || []).indexOf(x) !== -1);
          if (hit.length) why.push('Cargo: ' + hit.slice(0, 2).join(', ') + (hit.length > 2 ? ' +' + (hit.length - 2) : ''));
          return { c: c, d: cp ? miles(og.p, cp) : 9999, why: why };
        });
        if (list.length) {
          const au = await loadAuthority(list.map((x) => String(x.c.dot_number)), warnings);
          // never show unchecked carriers as Active: stop, the user can press Load more to retry
          if (!au.ok && warnings.some((w) => /failed|not found in Motus Carrier dataset, so/i.test(w))) return res.status(502).json({ error: 'FMCSA authority check is busy right now. Press Load more to continue.' });
          if (au.ok) {
            list = list.filter((x) => {
              const sx = statusOf(au.map[stripZeros(x.c.dot_number)] || [], x.c.mc_n ? String(x.c.mc_n) : '', au.statusCol, au.typeCol);
              if (sx === 'Active') { x.auth = sx; return true; }
              dropped++; return false;
            });
          } else { dropped += list.length; list = []; }
        }
      found.push.apply(found, list);
      if (!more) { page++; break; }
      }
      const acc = found;
      const next = more ? { page: page, off: 0 } : null;
      acc.sort((a, b) => a.d - b.d);
      const rows = acc.map((x) => Object.assign(rowOut(x.c), { miles: x.d >= 9999 ? null : Math.round(x.d), reasons: x.why, authority: x.auth || 'Unknown' }));
      const avail = {};
      String(req.query.av || '').split('|').slice(0, 60).forEach((w) => { const g = geoPoint(w); avail[w] = g && !g.wide ? Math.round(miles(og.p, g.p)) : null; });
      const free = !isPro;
      return res.status(200).json({ rows: free ? rows.slice(0, 5) : rows, next: free ? null : next, free: free, state: st, origin: { label: og.label }, dest: dg ? dg.label : '', avail: avail, dropped: dropped, cities: stCities.length, warnings: warnings });
    }

    const mode = String(req.query.mode || 'mc');
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const warnings = [];
    let f = '', t = '', order = 'mc_n.asc,dot_number.asc';

    if (mode === 'mc') {
      f = from.replace(/\D/g, '');
      t = to.replace(/\D/g, '');
      if (!f || !t) return res.status(400).json({ error: 'Enter both From and To MC numbers' });
      if (Number(t) < Number(f)) return res.status(400).json({ error: 'To must be bigger than From' });
    } else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return res.status(400).json({ error: 'Use YYYY-MM-DD dates' });
      }
      order = 'add_date.asc,dot_number.asc';
    }

    // Free trial: only FREE_FETCHES carrier fetches, then the page shows the upgrade popup
    let freeN = null;
    if (!isPro && offset === 0) {
      freeN = await freeUsed(who.id);
      if (freeN >= FREE_FETCHES) {
        return res.status(402).json({ error: 'Your free trial is over (' + FREE_FETCHES + ' searches used). Please upgrade to the Paid plan to continue.', upgrade: true, freeUsed: freeN, freeLimit: FREE_FETCHES });
      }
    }

    let raw, total = null, liveRows = [], gMc = null;
    const fast = mode === 'granted' && covered(await getState(), from, to);
    if (fast) {
      // already synced: answer straight from Supabase
      const filter = censusFilter(req.query, 'granted', '', '', from, to);
      const r = await sb('census?select=' + SELECT + ',granted_date&granted_date=gte.' + from + '&granted_date=lte.' + to + '&auth_status=eq.Active&' + filter + '&order=granted_date.desc,dot_number.asc&limit=' + PAGE + '&offset=' + offset, { headers: offset === 0 ? { Prefer: 'count=exact' } : {}, ms: 28000 });
      raw = await r.json();
      if (offset === 0) {
        const n = parseInt(String(r.headers.get('content-range') || '').split('/')[1], 10);
        total = isFinite(n) ? n : null;
      }
      gMc = {};
      raw.forEach((x) => { gMc[stripZeros(x.dot_number)] = { mc: x.mc_n ? 'MC' + x.mc_n : '', date: day(x.granted_date) }; });
    } else if (mode === 'granted') {
      let g = { raw: [], live: [], mc: {} };
      if (offset === 0) {
        try { g = await grantedFetch(req.query, from, to, warnings); } catch (e) { warnings.push('Authority-granted lookup failed: ' + (e.message || e)); }
      }
      raw = g.raw; liveRows = g.live; gMc = g.mc;
      total = offset === 0 ? raw.length + liveRows.length : null;
    } else {
      const filter = censusFilter(req.query, mode, f, t, from, to);
      const url = 'census?select=' + SELECT + '&' + filter + '&order=' + order + '&limit=' + PAGE + '&offset=' + offset;
      const headers = offset === 0 ? { Prefer: 'count=exact' } : {};
      const r = await sb(url, { headers: headers, ms: 28000 });
      raw = await r.json();
      if (offset === 0) {
        const cr = String(r.headers.get('content-range') || '');
        const n = parseInt(cr.split('/')[1], 10);
        total = isFinite(n) ? n : null;
      }
      if (mode === 'date' && offset === 0) {
        try { liveRows = await liveTopUp(req.query, from, to, raw, warnings); } catch (e) { warnings.push('Live FMCSA top-up failed: ' + (e.message || e)); }
        if (total != null) total += liveRows.length;
      }
    }
    let rows = raw.map(rowOut).concat(liveRows);
    if (gMc) rows.forEach((x) => { const g = gMc[stripZeros(x.dot)]; if (g) { if (!x.mc) x.mc = g.mc; x.granted = g.date; x.authority = 'Active'; } });
    if (mode === 'date') {
      const needMc = rows.filter((x) => !x.mc);
      if (needMc.length) {
        const au1 = await loadAuthority(needMc.map((x) => x.dot), warnings);
        if (au1.ok) {
          needMc.forEach((x) => {
            const l = au1.map[stripZeros(x.dot)] || [];
            const d = l.find((r) => /^MC/i.test(String(r.docket_number || '')));
            if (d) x.mc = String(d.docket_number).toUpperCase();
            else if (x._d1) x.mc = 'MC' + x._d1;
          });
          rows = rows.filter((x) => x.mc);
          total = null;
        } else {
          rows.forEach((x) => { if (!x.mc && x._d1) x.mc = 'MC' + x._d1; });
          warnings.push('MC numbers of new carriers could not be loaded right now, so carriers without MC are shown. Press Fetch again in a minute.');
        }
      }
    }
    rows.forEach((x) => { delete x._d1; });
    const drop = { units: 0, equip: 0, cargo: 0, auth: 0 };
    let outRows = rows;

    // Authority filter (optional): only when the user picked Active / Inactive
    const authWanted = String(req.query.auth || '').toLowerCase();
    if (authWanted || fast || req.query.noauth !== '1') {
      const au = await loadAuthority(rows.map((x) => x.dot), warnings);
      rows.forEach((x) => {
        const list = au.ok ? (au.map[stripZeros(x.dot)] || []) : [];
        x.authority = list.length ? statusOf(list, stripZeros(x.mc), au.statusCol, au.typeCol) : 'Unknown';
      });
      if (fast) {
        // saved rows are only shown if the MC is still Active in FMCSA right now
        if (au.ok) { outRows = rows.filter((x) => x.authority === 'Active'); drop.auth = rows.length - outRows.length; if (drop.auth) total = null; }
        else { rows.forEach((x) => { x.authority = 'Active'; }); warnings.push('Live authority check was not available, showing the last daily-verified status.'); }
      } else if (authWanted) {
        if (au.ok) { outRows = rows.filter((x) => x.authority.toLowerCase() === authWanted); drop.auth = rows.length - outRows.length; }
        else if (rows.length) warnings.push('Authority filter ignored because authority data could not be loaded.');
      }
    }

    if (freeN !== null) { freeN++; await freeBump(who.id, freeN); }

    let nextOff = mode === 'granted' && !fast ? null : (raw.length === PAGE ? offset + PAGE : null);
    if (!isPro) {
      outRows = offset > 0 ? [] : outRows.slice(0, FREE_ROWS);
      nextOff = null;
      warnings.push('Free plan: only the first ' + FREE_ROWS + ' carriers are shown. Upgrade to see all.');
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      rows: outRows,
      scanned: raw.length,
      total: isPro ? total : null,
      plain: true,
      pageSize: PAGE,
      dropped: drop,
      nextOffset: nextOff,
      freeUsed: freeN,
      freeLimit: isPro ? null : FREE_FETCHES,
      warnings: warnings
    });
  } catch (e) {
    return res.status(502).json({ error: e.message || 'Bulk request failed' });
  }
};
