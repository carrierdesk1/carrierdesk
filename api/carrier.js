const BASE = 'https://mobile.fmcsa.dot.gov/qc/services';
// FMCSA Company Census File (free, no key): data.transportation.gov dataset az4n-8mr2
const CENSUS = 'https://data.transportation.gov/resource/az4n-8mr2.json';

async function get(path, key, ms) {
  const sep = path.includes('?') ? '&' : '?';
  let r;
  try {
    r = await fetch(BASE + path + sep + 'webKey=' + encodeURIComponent(key), { signal: AbortSignal.timeout(ms || 4500) });
  } catch (e) {
    const te = new Error('FMCSA server is slow right now (timeout). Please press Search again.');
    te.status = 504;
    throw te;
  }
  if (r.status === 404) return null;
  if (!r.ok) {
    const e = new Error('FMCSA returned status ' + r.status);
    e.status = r.status;
    throw e;
  }
  return r.json();
}

// ---- Socrata helpers (app token + retries + 429 handling) ----
const MOTUS = 'https://data.transportation.gov/resource/inys-ebih.json';
const MOTUS_META = 'https://data.transportation.gov/api/views/inys-ebih.json';
const INS = 'https://data.transportation.gov/resource/chgs-tx6x.json';
const INS_META = 'https://data.transportation.gov/api/views/chgs-tx6x.json';
const cleanToken = () => String(process.env.SOCRATA_APP_TOKEN || '').replace(/["'\s]/g, '');
let tokenBad = false;
const UA = { 'User-Agent': 'CarrierDesk/1.0 (carrier lookup tool)', Accept: 'application/json' };
const tokenHeaders = () => {
  const t = cleanToken();
  return Object.assign({}, UA, t && !tokenBad ? { 'X-App-Token': t } : {});
};
const stripZeros = (v) => String(v == null ? '' : v).replace(/\D/g, '').replace(/^0+/, '');
const metaCache = {};

// Simple in-memory cache (works while the Vercel function instance stays warm)
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();
const cacheGet = (k) => {
  const h = cache.get(k);
  if (h && Date.now() - h.t < CACHE_MS) return h.v;
  if (h) cache.delete(k);
  return null;
};
const cacheSet = (k, v) => {
  if (cache.size > 300) cache.clear();
  cache.set(k, { t: Date.now(), v });
};

const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

// until = absolute timestamp (ms) after which we stop retrying (Vercel Hobby limit is 10s)
async function sodaAt(base, params, ms, tries, until) {
  const qs = Object.keys(params)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
    .join('&');
  const max = tries || 3;
  let r;
  for (let i = 0; i < max; i++) {
    const left = until ? until - Date.now() : 99999;
    if (i > 0 && left < 1500) break;
    const timeout = Math.min(ms || 8000, Math.max(left, 1500));
    try {
      r = await fetch(base + '?' + qs, { signal: AbortSignal.timeout(timeout), headers: tokenHeaders() });
    } catch (e) {
      if (i < max - 1) continue; // first try is often slow (cold cache): retry
      throw new Error('Census server is slow right now. Please press Search again.');
    }
    if (r.status === 403 && !tokenBad && cleanToken()) { tokenBad = true; i--; continue; }
    if (r.status !== 429 && r.status < 500) break;
    if (i === max - 1) break;
    let pause = 400 * (i + 1);
    if (r.status === 429) {
      const ra = Number(r.headers.get('retry-after'));
      pause = ra > 0 ? ra * 1000 : 900 * (i + 1);
    }
    const left2 = until ? until - Date.now() - 1500 : 2000;
    pause = Math.min(pause, 2000, left2);
    if (pause <= 0) break;
    await wait(pause);
  }
  if (!r) throw new Error('Census server is slow right now. Please press Search again.');
  if (!r.ok) {
    const e = new Error(
      r.status === 429
        ? 'Census rate limit (429). Please search again in a little while (adding SOCRATA_APP_TOKEN is recommended).'
        : 'Census API status ' + r.status
    );
    e.status = r.status;
    throw e;
  }
  return r.json();
}

// Backup: your own saved 'census' table in Supabase (no FMCSA rate limit). Returns a Census-shaped row, or null.
async function savedRow(type, digits) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  const n = Number(digits);
  if (!url || !key || !n) return null;
  try {
    const sel = 'dot_number,legal_name,dba_name,phone,cell_phone,email,officer,power_units,drivers,city,state,add_date,mc_n,cargo';
    const r = await fetch(url.replace(/\/+$/, '') + '/rest/v1/census?select=' + sel + '&' + (type === 'mc' ? 'mc_n' : 'dot_number') + '=eq.' + n + '&limit=1',
      { headers: { apikey: key, Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const x = (await r.json())[0];
    if (!x) return null;
    return {
      dot_number: String(x.dot_number), legal_name: x.legal_name, dba_name: x.dba_name, phone: x.phone, cell_phone: x.cell_phone,
      email_address: x.email, company_officer_1: x.officer, power_units: x.power_units, total_drivers: x.drivers,
      phy_city: x.city, phy_state: x.state, add_date: x.add_date, docket1: x.mc_n ? String(x.mc_n) : '', docket1prefix: 'MC',
      savedCargo: Array.isArray(x.cargo) ? x.cargo : []
    };
  } catch (e) {
    return null;
  }
}

// Census row for one DOT number (used for the contact details on QCMobile results). Optional.
async function census(dot) {
  try {
    const rows = await sodaAt(CENSUS, { $limit: 1, dot_number: String(dot) }, 7000, 3, Date.now() + 7500);
    if (Array.isArray(rows) && rows.length) return { row: rows[0], err: '' };
    return { row: null, err: 'No FMCSA census record for DOT ' + dot };
  } catch (e) {
    return { row: null, err: e.message || 'Census lookup failed' };
  }
}

async function metaKeys(url) {
  if (metaCache[url] && metaCache[url].length) return metaCache[url];
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000), headers: tokenHeaders() });
    if (r.ok) {
      const m = await r.json();
      const k = (m.columns || []).map((c) => c.fieldName).filter((n) => n && n.charAt(0) !== ':');
      if (k.length) metaCache[url] = k;
    }
  } catch (e) { /* ignore */ }
  return metaCache[url] || [];
}

// Census row by MC number. Columns are tried ONE BY ONE (docket1 first) to save requests.
// Returns null if not found, THROWS if Census is down/slow/rate-limited.
async function censusByMc(digits, until) {
  const n = String(Number(digits));
  const vals = [n, n.padStart(6, '0'), n.padStart(7, '0'), n.padStart(8, '0')].map((v) => "'" + v + "'").join(',');
  let lastErr = null;
  for (const col of ['docket1', 'docket2', 'docket3']) {
    try {
      const rows = await sodaAt(CENSUS, { $limit: 1, $where: col + ' in (' + vals + ')' }, 8000, 3, until);
      if (rows && rows.length) return rows[0];
    } catch (e) {
      lastErr = e;
      if (e.status === 429) break; // other columns will be limited too
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

// Authority status (Common / Contract / Broker) from the Motus dataset. Optional.
async function authorityFor(dot, until) {
  try {
    const keys = await metaKeys(MOTUS_META);
    const dotCol = ['usdot_number', 'dot_number'].find((k) => keys.indexOf(k) !== -1);
    const statusCol = keys.indexOf('op_auth_status') !== -1 ? 'op_auth_status' : keys.find((k) => /auth.*stat/i.test(k));
    const typeCol = keys.indexOf('op_auth_type') !== -1 ? 'op_auth_type' : keys.find((k) => /auth.*type/i.test(k));
    if (!dotCol || !statusCol) return null;
    const d = stripZeros(dot);
    const vals = "'" + d + "','" + d.padStart(8, '0') + "'";
    const amtCols = ['bipd_file', 'min_cov_amount'].filter((k) => keys.indexOf(k) !== -1);
    const rows = await sodaAt(MOTUS, { $select: [dotCol, typeCol, statusCol].concat(amtCols).filter(Boolean).join(','), $where: dotCol + ' in (' + vals + ')', $limit: 50 }, 5000, 1, until);
    if (!rows.length) return null;
    const stat = (re) => {
      const list = rows.filter((r) => !typeCol || re.test(String(r[typeCol] || '')));
      if (!list.length) return 'None';
      return list.some((r) => !/inactive|revok|cancel|terminat|dismiss|withdraw|expire/i.test(String(r[statusCol] || ''))) ? 'Active' : 'Inactive';
    };
    const thousands = (col) => rows.reduce((mx, r) => { const n = parseFloat(r[col]); return Number.isFinite(n) ? Math.max(mx, Math.round(n / 1000)) : mx; }, 0);
    return { common: stat(/common|motor carrier/i), contract: stat(/contract/i), broker: stat(/broker|forwarder/i), bipdOnFile: thousands('bipd_file'), minCov: thousands('min_cov_amount') };
  } catch (e) {
    return null;
  }
}

// BI&PD insurance on file (thousands of dollars) from the Active/Pending Insurance dataset. Optional.
async function insuranceFor(mcList, until) {
  try {
    const mc = stripZeros((mcList && mcList[0]) || '');
    if (!mc) return null;
    const keys = await metaKeys(INS_META);
    const dockCol = keys.find((k) => /^docket(_number)?$/i.test(k)) || keys.find((k) => /docket/i.test(k));
    const typeCol = keys.find((k) => /ins.*type|type.*desc|ins_class|mod_col/i.test(k)) || '';
    const amtCol = keys.find((k) => /max_cov/i.test(k)) || '';
    const insurerCol = keys.find((k) => /name_company|insurer|company_name/i.test(k)) || '';
    const effCol = keys.find((k) => /^effective_date$|eff.*date/i.test(k)) || '';
    const canCol = keys.find((k) => /(cancl|cancel)/i.test(k) && /date/i.test(k)) || '';
    if (!dockCol) return null;
    const vals = "'MC" + mc + "','" + mc + "'";
    const rows = await sodaAt(INS, { $select: [dockCol, typeCol, amtCol, insurerCol, effCol, canCol].filter(Boolean).join(','), $where: dockCol + ' in (' + vals + ')', $limit: 200 }, 5000, 1, until);
    if (!rows.length) return { bipdOnFile: 0 };
    const isBipd = (r) => /bipd|primary|liab/i.test(String(r[typeCol] || ''));
    const list = typeCol && rows.some(isBipd) ? rows.filter(isBipd) : rows;
    const amt = list.reduce((mx, r) => Math.max(mx, amtCol ? kNum(r[amtCol]) : 0), 0);
    const top = list.slice().sort((a, b) => (amtCol ? kNum(b[amtCol]) - kNum(a[amtCol]) : 0))[0] || {};
    return {
      bipdOnFile: amt,
      insurer: insurerCol ? String(top[insurerCol] || '') : '',
      effective: effCol && top[effCol] ? day(top[effCol]) : '',
      cancel: canCol && top[canCol] ? day(top[canCol]) : ''
    };
  } catch (e) {
    return null;
  }
}

const AUTH = { A: 'Active', I: 'Inactive', N: 'None' };
const authText = (v) => AUTH[v] || (v ? String(v) : 'Unknown');
const kNum = (v) => Number(String(v == null ? 0 : v).replace(/[^0-9.]/g, '')) || 0;
const day = (v) => {
  const t = String(v || '').trim();
  if (/^\d{8}$/.test(t)) return t.slice(0, 4) + '-' + t.slice(4, 6) + '-' + t.slice(6, 8);
  return t.slice(0, 10);
};
const fmtPhone = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length === 10 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : String(v || '');
};

const CARGO_LBL = { crgo_genfreight: 'General Freight', crgo_household: 'Household Goods', crgo_metalsheet: 'Metal Sheets/Coils', crgo_motoveh: 'Motor Vehicles', crgo_drivetow: 'Drive/Tow Away', crgo_logpole: 'Logs/Poles/Lumber', crgo_bldgmat: 'Building Materials', crgo_mobilehome: 'Mobile Homes', crgo_machlrg: 'Machinery/Large Objects', crgo_produce: 'Fresh Produce', crgo_liqgas: 'Liquids/Gases', crgo_intermodal: 'Intermodal', crgo_passengers: 'Passengers', crgo_oilfield: 'Oilfield Equipment', crgo_livestock: 'Livestock', crgo_grainfeed: 'Grain/Feed', crgo_coalcoke: 'Coal/Coke', crgo_meat: 'Meat', crgo_garbage: 'Garbage/Refuse', crgo_usmail: 'US Mail', crgo_chem: 'Chemicals', crgo_drybulk: 'Commodities Dry Bulk', crgo_coldfood: 'Refrigerated Food', crgo_beverages: 'Beverages', crgo_paperprod: 'Paper Products', crgo_utility: 'Utilities', crgo_farmsupp: 'Farm Supplies', crgo_construct: 'Construction', crgo_waterwell: 'Water Well', crgo_cargoothr: 'Other' };
const cargoList = (cs) =>
  Object.keys(cs || {})
    .filter((k) => /^crgo_/.test(k) && k !== 'crgo_cargoothr_desc' && String(cs[k]).trim())
    .map((k) => CARGO_LBL[k] || k.replace(/^crgo_/, ''));
const mailingOf = (cs) => {
  if (!cs) return '';
  const ks = Object.keys(cs).filter((k) => /(^|_)mail(ing)?(_|$)/i.test(k) && cs[k]);
  const pick = (re) => { const k = ks.find((x) => re.test(x)); return k ? String(cs[k]).trim() : ''; };
  return [pick(/street|addr/i), pick(/city/i), pick(/state/i), pick(/zip|postal/i)].filter(Boolean).join(', ');
};

const fleetOf = (cs) => {
  if (!cs || !cs.dot_number) return null;
  const n = (k) => parseInt(cs[k], 10) || 0;
  return {
    cdl: n('total_cdl'),
    owned: { tractors: n('owntract'), trailers: n('owntrail'), trucks: n('owntruck') },
    leased: { tractors: n('trmtract') + n('trptract'), trailers: n('trmtrail') + n('trptrail'), trucks: n('trmtruck') + n('trptruck') }
  };
};

const OPER = { A: 'Interstate', B: 'Intrastate (Hazmat)', C: 'Intrastate (Non-Hazmat)' };

function shape(c, mcList, cs, note) {
  const bipd = kNum(c.bipdInsuranceOnFile);
  const cargo = kNum(c.cargoInsuranceOnFile);
  const bond = kNum(c.bondInsuranceOnFile);
  cs = cs || {};
  return {
    dot: c.dotNumber,
    mc: mcList || [],
    name: c.dbaName || c.legalName,
    legalName: c.legalName,
    dba: c.dbaName || '',
    // allowedToOperate is the real "authorized" flag: "Y" or "N"
    authorized: c.allowedToOperate === 'Y',
    statusCode: c.statusCode,
    common: authText(c.commonAuthorityStatus),
    contract: authText(c.contractAuthorityStatus),
    broker: authText(c.brokerAuthorityStatus),
    insurance: {
      bipdOnFile: bipd, // in thousands of dollars
      bipdRequired: kNum(c.bipdRequiredAmount),
      cargoOnFile: cargo,
      bondOnFile: bond
    },
    drivers: kNum(c.totalDrivers),
    powerUnits: kNum(c.totalPowerUnits),
    operation: (c.carrierOperation && c.carrierOperation.carrierOperationDesc) || '',
    operationClass: cs.classdef || '',
    businessOrg: cs.business_org_desc || cs.business_org || '',
    mileage: cs.mcs150_mileage || '',
    safetyRating: c.safetyRating || '',
    crashTotal: kNum(c.crashTotal),
    vehicleInsp: c.vehicleInsp == null ? null : kNum(c.vehicleInsp),
    vehicleOosInsp: c.vehicleOosInsp == null ? null : kNum(c.vehicleOosInsp),
    vehicleOosRate: c.vehicleOosRate == null ? null : parseFloat(c.vehicleOosRate),
    driverInsp: c.driverInsp == null ? null : kNum(c.driverInsp),
    driverOosInsp: c.driverOosInsp == null ? null : kNum(c.driverOosInsp),
    driverOosRate: c.driverOosRate == null ? null : parseFloat(c.driverOosRate),
    fatalCrash: c.fatalCrash == null ? null : kNum(c.fatalCrash),
    injCrash: c.injCrash == null ? null : kNum(c.injCrash),
    towCrash: c.towawayCrash == null ? null : kNum(c.towawayCrash),
    cargo: cargoList(cs),
    mailing: mailingOf(cs),
    fleet: fleetOf(cs),
    censusNote: cs.dot_number ? '' : note || '',
    address: [c.phyStreet, c.phyCity, c.phyState, c.phyZipcode].filter(Boolean).join(', '),
    oos: !!c.oosDate,
    oosDate: c.oosDate || '',
    // From the Census file (may be empty if FMCSA has none on file)
    email: (cs.email_address || '').toLowerCase(),
    phone: fmtPhone(cs.phone || cs.telephone),
    cellPhone: fmtPhone(cs.cell_phone),
    officer1: cs.company_officer_1 || '',
    officer2: cs.company_officer_2 || '',
    mcs150Date: day(cs.mcs150_date),
    censusAddDate: day(cs.add_date),
    censusFound: !!cs.dot_number
  };
}

// Build the same result shape from a Census row alone (new carriers not yet in QCMobile)
function shapeFromCensus(cs) {
  const mcs = [1, 2, 3]
    .filter((n) => cs['docket' + n])
    .map((n) => (cs['docket' + n + 'prefix'] || 'MC') + cs['docket' + n]);
  const cargo = cargoList(cs);
  const active = String(cs.status_code || '').toUpperCase() === 'A';
  return {
    dot: cs.dot_number,
    mc: mcs,
    name: cs.dba_name || cs.legal_name,
    legalName: cs.legal_name,
    dba: cs.dba_name || '',
    authorized: active,
    statusCode: cs.status_code,
    common: active ? 'Active' : 'Unknown',
    contract: 'Unknown',
    broker: 'Unknown',
    insurance: { bipdOnFile: 0, bipdRequired: 0, cargoOnFile: 0, bondOnFile: 0 },
    drivers: kNum(cs.total_drivers),
    powerUnits: kNum(cs.power_units),
    operation: OPER[String(cs.carrier_operation || '').toUpperCase()] || cs.carrier_operation || '',
    operationClass: cs.classdef || '',
    businessOrg: cs.business_org_desc || cs.business_org || '',
    mileage: cs.mcs150_mileage || '',
    cargo: cargo,
    mailing: mailingOf(cs),
    fleet: fleetOf(cs),
    safetyRating: '',
    crashTotal: 0,
    address: [cs.phy_street, cs.phy_city, cs.phy_state, cs.phy_zip].filter(Boolean).join(', '),
    oos: false,
    oosDate: '',
    email: (cs.email_address || '').toLowerCase(),
    phone: fmtPhone(cs.phone || cs.telephone),
    cellPhone: fmtPhone(cs.cell_phone),
    officer1: cs.company_officer_1 || '',
    officer2: cs.company_officer_2 || '',
    mcs150Date: day(cs.mcs150_date),
    censusAddDate: day(cs.add_date),
    censusFound: true,
    fromCensusOnly: true
  };
}

// Search by phone / email / officer name in YOUR Supabase census table
const CONTACT_TYPES = ['phone', 'email', 'officer'];
async function contactSearch(type, q) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_KEY are not set in Vercel.');
  const clean = (v) => String(v).replace(/[^A-Za-z0-9@._'\- ]/g, ' ').replace(/\s+/g, ' ').trim();
  let filter;
  if (type === 'phone') {
    let d = q.replace(/\D/g, '');
    if (d.length === 11 && d[0] === '1') d = d.slice(1);
    if (d.length !== 10) { const e = new Error('Enter the full 10-digit phone number.'); e.status = 400; throw e; }
    filter = 'or=(phone.eq.' + d + ',cell_phone.eq.' + d + ')';
  } else if (type === 'email') {
    const m = clean(q).toLowerCase().replace(/ /g, '');
    if (m.length < 3) { const e = new Error('Enter at least 3 characters of the email.'); e.status = 400; throw e; }
    filter = 'email=ilike.' + encodeURIComponent(m.indexOf('@') !== -1 ? m : '*' + m + '*');
  } else {
    const m = clean(q);
    if (m.length < 3) { const e = new Error('Enter at least 3 characters of the officer name.'); e.status = 400; throw e; }
    filter = 'officer=ilike.' + encodeURIComponent('*' + m.replace(/ /g, '*') + '*');
  }
  const sel = 'dot_number,legal_name,dba_name,phone,cell_phone,email,officer,power_units,drivers,city,state,add_date,mc_n,cargo';
  const r = await fetch(url.replace(/\/+$/, '') + '/rest/v1/census?select=' + sel + '&' + filter + '&limit=10',
    { headers: { apikey: key, Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('Database search failed (' + r.status + '). Run the new indexes from supabase-search-indexes.sql.');
  return (await r.json()).map((x) => ({
    dot_number: String(x.dot_number), legal_name: x.legal_name, dba_name: x.dba_name, phone: x.phone, cell_phone: x.cell_phone,
    email_address: x.email, company_officer_1: x.officer, power_units: x.power_units, total_drivers: x.drivers,
    phy_city: x.city, phy_state: x.state, add_date: x.add_date, docket1: x.mc_n ? String(x.mc_n) : '', docket1prefix: 'MC',
    savedCargo: Array.isArray(x.cargo) ? x.cargo : []
  }));
}

// Fleet growth tracker: remember today's fleet size for this carrier and return its history
async function withFleet(payload) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key || !payload || !Array.isArray(payload.results)) return payload;
  const H = { apikey: key, Authorization: 'Bearer ' + key };
  const base = url.replace(/\/+$/, '') + '/rest/v1/fleet_history';
  const today = new Date().toISOString().slice(0, 10);
  await Promise.all(payload.results.slice(0, 10).map(async (c) => {
    const dot = parseInt(c.dot, 10);
    if (!dot) return;
    try {
      if (c.powerUnits != null) {
        await fetch(base + '?on_conflict=dot_number,snap_date', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }, H),
          body: JSON.stringify([{ dot_number: dot, snap_date: today, power_units: c.powerUnits || 0, drivers: c.drivers || 0 }]), signal: AbortSignal.timeout(2500) });
      }
      const r = await fetch(base + '?select=snap_date,power_units,drivers&dot_number=eq.' + dot + '&order=snap_date.asc&limit=400', { headers: H, signal: AbortSignal.timeout(2500) });
      if (r.ok) c.fleetHistory = (await r.json()).map((x) => ({ d: x.snap_date, pu: x.power_units, dr: x.drivers }));
    } catch (e) { /* history is optional */ }
  }));
  return payload;
}

module.exports = async (req, res) => {
  const key = process.env.FMCSA_WEBKEY;
  if (!key) return res.status(500).json({ error: 'FMCSA_WEBKEY is not set' });

  // Diagnostic: /api/carrier?debug=1  (token value is never shown)
  if (req.query.probe) {
    const dot = stripZeros(req.query.probe), mc = stripZeros(req.query.mc || '');
    const out = {};
    try {
      const cr = await sodaAt(CENSUS, { $limit: 1, dot_number: dot }, 8000, 2, Date.now() + 9000);
      const row = cr[0] || {};
      out.census = { found: !!cr.length, status_code: row.status_code, add_date: row.add_date, mailKeys: Object.keys(row).filter((k) => /mail/i.test(k) && !/^e_?mail/i.test(k)).reduce((o, k) => { o[k] = row[k]; return o; }, {}), allKeys: Object.keys(row) };
    } catch (e) { out.census = { error: e.message }; }
    try {
      const keys = await metaKeys(MOTUS_META);
      const dotCol = ['usdot_number', 'dot_number'].find((k) => keys.indexOf(k) !== -1);
      out.motusColumns = keys;
      out.motusRows = dotCol ? await sodaAt(MOTUS, { $where: dotCol + " in ('" + dot + "','" + dot.padStart(8, '0') + "')", $limit: 10 }, 6000, 1, Date.now() + 7000) : 'no dot column';
    } catch (e) { out.motusRows = { error: e.message }; }
    try {
      const keys = await metaKeys(INS_META);
      const dockCol = keys.find((k) => /^docket(_number)?$/i.test(k)) || keys.find((k) => /docket/i.test(k));
      out.insColumns = keys;
      out.insRows = mc && dockCol ? await sodaAt(INS, { $where: dockCol + " in ('MC" + mc + "','" + mc + "')", $limit: 10 }, 6000, 1, Date.now() + 7000) : 'give &mc=NUMBER';
    } catch (e) { out.insRows = { error: e.message }; }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(out);
  }
  if (String(req.query.debug || '') === '1') {
    const t = cleanToken();
    const probe = async (url, headers) => {
      try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
        const body = (await r.text()).slice(0, 120);
        return { status: r.status, retryAfter: r.headers.get('retry-after'), body: body };
      } catch (e) {
        return { error: String(e && e.message) };
      }
    };
    const U1 = CENSUS + '?$limit=1&$select=dot_number';
    const withTok = t ? await probe(U1, Object.assign({}, UA, { 'X-App-Token': t })) : 'no token set';
    const noTok = await probe(U1, UA);
    const noUA = await probe(U1, {});
    const other = await probe(INS + '?$limit=1', UA); // different dataset: tells if the whole site is limiting us
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      tokenSet: !!t,
      tokenLength: t.length,
      tokenMarkedBadInThisInstance: tokenBad,
      region: process.env.VERCEL_REGION || '',
      withToken: withTok,
      withoutToken: noTok,
      withoutUserAgent: noUA,
      otherDataset: other
    });
  }

  const type = String(req.query.type || 'mc');
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'missing query' });

  if (CONTACT_TYPES.indexOf(type) !== -1) {
    try {
      const until0 = Date.now() + 8500;
      const rows = await contactSearch(type, q);
      const out = await Promise.all(rows.map(async (cs, idx) => {
        const shaped = shapeFromCensus(cs);
        if (cs.savedCargo && cs.savedCargo.length) shaped.cargo = cs.savedCargo;
        const au = idx < 5 ? await authorityFor(cs.dot_number, until0) : null;
        const anyActive = au && (au.common === 'Active' || au.contract === 'Active' || au.broker === 'Active');
        const anyInactive = au && (au.common === 'Inactive' || au.contract === 'Inactive' || au.broker === 'Inactive');
        if (au && (anyActive || anyInactive)) {
          shaped.common = au.common; shaped.contract = au.contract; shaped.broker = au.broker; shaped.authorized = !!anyActive;
          if (au.bipdOnFile > 0) shaped.insurance.bipdOnFile = au.bipdOnFile;
          if (au.minCov > 0) shaped.insurance.bipdRequired = au.minCov;
        } else {
          shaped.common = 'Not verified'; shaped.authUnverified = true; shaped.authorized = false;
        }
        return shaped;
      }));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(await withFleet({ results: out }));
    } catch (e) {
      return res.status(e.status || 502).json({ error: e.message || 'Search failed' });
    }
  }

  // Vercel Hobby = 10s max; stop retrying around 8.5s
  const until = Date.now() + 8500;

  try {
    const ck = type + '|' + q.toLowerCase();
    const hit = String(req.query.fresh || '') === '1' ? null : cacheGet(ck);
    if (hit) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(await withFleet(hit));
    }

    let data = null;
    let qcDown = null; // set when QCMobile itself failed (504 / timeout)
    const digits = q.replace(/\D/g, '');
    if ((type === 'dot' || type === 'mc') && !digits) {
      return res.status(400).json({ error: (type === 'dot' ? 'DOT' : 'MC') + ' must be a number' });
    }
    try {
      if (type === 'dot') data = await get('/carriers/' + digits, key);
      else if (type === 'mc') data = await get('/carriers/docket-number/' + digits, key);
      else data = await get('/carriers/name/' + encodeURIComponent(q), key);
    } catch (e) {
      if (type !== 'dot' && type !== 'mc') throw e; // name search has no Census fallback
      qcDown = e; // MC/DOT: continue with the Census file below
      data = null;
    }

    // QCMobile has nothing (new carrier) -> fall back to the Census file
    if (!data || !data.content || (Array.isArray(data.content) && !data.content.length)) {
      let cs = null, censusErr = null;
      const socUntil = until - 2000; // keep time for the saved-table backup
      try {
        if (type === 'mc') cs = await censusByMc(digits, socUntil);
        else if (type === 'dot') cs = await sodaAt(CENSUS, { $limit: 1, dot_number: digits }, 6000, 3, socUntil).then((r) => r[0] || null);
      } catch (e) { censusErr = e; }
      if (!cs && (type === 'mc' || type === 'dot')) cs = await savedRow(type, digits);
      if (!cs && censusErr) throw censusErr;
      if (cs) {
        const shaped = shapeFromCensus(cs);
        if (cs.savedCargo) shaped.cargo = cs.savedCargo;
        const [au, ins] = await Promise.all([authorityFor(cs.dot_number, until), insuranceFor(shaped.mc, until)]);
        const anyActive = au && (au.common === 'Active' || au.contract === 'Active' || au.broker === 'Active');
        const anyInactive = au && (au.common === 'Inactive' || au.contract === 'Inactive' || au.broker === 'Inactive');
        if (au && (anyActive || anyInactive)) {
          shaped.common = au.common;
          shaped.contract = au.contract;
          shaped.broker = au.broker;
          shaped.authorized = anyActive;
        } else {
          // no authority record found yet (very new carrier): say "not verified", not "not authorized"
          shaped.common = 'Not verified';
          shaped.authUnverified = true;
          shaped.authorized = false;
        }
        if (au && au.bipdOnFile > 0) shaped.insurance.bipdOnFile = au.bipdOnFile;
        if (au && au.minCov > 0) shaped.insurance.bipdRequired = au.minCov;
        if (ins && ins.bipdOnFile > 0 && !(shaped.insurance.bipdOnFile > 0)) shaped.insurance.bipdOnFile = ins.bipdOnFile;
        if (ins && (ins.insurer || ins.effective || ins.cancel)) shaped.insDetail = { insurer: ins.insurer, effective: ins.effective, cancel: ins.cancel };
        const payload = { results: [shaped] };
        if (!cs.savedCargo) cacheSet(ck, payload); // backup data is partial: fetch fresh next time
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json(await withFleet(payload));
      }
      // QCMobile was down AND Census has no row: do not say "not found", say the server is busy
      if (qcDown) throw qcDown;
    }

    const content = data && data.content;
    const list = !content ? [] : Array.isArray(content) ? content : [content];
    const carriers = list
      .map((x) => (x && x.carrier) || x)
      .filter((c) => c && c.dotNumber)
      .slice(0, 10);

    const out = await Promise.all(
      carriers.map(async (c, idx) => {
        const mcPromise = (async () => {
          try {
            const d = await get('/carriers/' + c.dotNumber + '/docket-numbers', key);
            const arr = d && d.content ? (Array.isArray(d.content) ? d.content : [d.content]) : [];
            return arr
              .map((x) => x.docket || x)
              .filter((x) => x && x.docketNumber)
              .map((x) => (x.prefix || 'MC') + x.docketNumber);
          } catch (e) {
            return []; /* MC list is optional */
          }
        })();
        // contact data only for the first 4 results (avoids Census rate limits); search by DOT for the rest
        const crP = idx < 4 ? census(c.dotNumber) : Promise.resolve({ row: null, err: 'Contact data loads for the first results only. Press Retry or search by DOT.' });
        const mcs = await mcPromise;
        const insP = idx < 4 ? insuranceFor(mcs, until) : Promise.resolve(null);
        const [cr, insx] = await Promise.all([crP, insP]);
        const sh = shape(c, mcs, cr.row, cr.err);
        if (insx && (insx.insurer || insx.effective || insx.cancel)) sh.insDetail = { insurer: insx.insurer, effective: insx.effective, cancel: insx.cancel };
        return sh;
      })
    );

    const payload = { results: out };
    if (out.length && out.every((x) => x.censusFound)) cacheSet(ck, payload);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(await withFleet(payload));
  } catch (e) {
    return res.status(502).json({ error: e.message || 'FMCSA request failed' });
  }
};
