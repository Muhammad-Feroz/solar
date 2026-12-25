// Read-only client for the unofficial API behind semsplus.goodwe.com. Talks to GoodWe directly.
const LOGIN_URL = 'https://semsplus.goodwe.com/web/sems/sems-user/api/v1/auth/cross-login';
const ITEMS = {
  proSystemTotalStats: 'solar', proConsumStats: 'home', proPurchaseStats: 'imported',
  proGridStats: 'exported', proCharStats: 'charged', proDischarStats: 'discharged',
};
const DAY = 864e5;
const OK = ['0', '00000'], EXPIRED = ['100002', 'C0602'];

export class LoginRefused extends Error {}

export const iso = d =>
  [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');

const number = v => v == null || v === '' || isNaN(v) ? null : Number(v);

// SEMS wants an MD5 password hash, which browsers do not provide.
export function md5(text) {
  const bytes = [...new TextEncoder().encode(text)], bits = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 8; i++) bytes.push(Math.floor(bits / 2 ** (8 * i)) & 255);
  const shifts = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
  const sum = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let at = 0; at < bytes.length; at += 64) {
    let [a, b, c, d] = sum;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const f = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][round];
      const j = at + 4 * ([i, 5 * i + 1, 3 * i + 5, 7 * i][round] % 16);
      const word = bytes[j] | bytes[j + 1] << 8 | bytes[j + 2] << 16 | bytes[j + 3] << 24;
      const x = (a + f + Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) + word) | 0;
      const s = shifts[round][i % 4];
      [a, d, c, b] = [d, c, b, (b + (x << s | x >>> (32 - s))) | 0];
    }
    [a, b, c, d].forEach((v, i) => { sum[i] = (sum[i] + v) | 0; });
  }
  return sum.map(v => [0, 8, 16, 24].map(s => (v >>> s & 255).toString(16).padStart(2, '0')).join('')).join('');
}

async function sha256(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function signature(uid, token) {
  const ms = Date.now();
  return btoa(`${await sha256(`${ms}@${uid}@${token}`)}@${ms}`);
}

/** Proves to the alert service that this is the same SEMS login, without sending the login itself. */
export const fingerprint = (account, hash) => sha256(`solar-alerts:${account.toLowerCase()}:${hash}`);

async function send(method, url, token, sign, body) {
  let response;
  try {
    response = await fetch(url, {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json', token: JSON.stringify(token), 'X-Signature': sign },
    });
    if (response.status === 401 || response.status === 403) return { code: EXPIRED[0] };
    if (response.ok) return await response.json();
  } catch { throw Error('Could not reach SEMS. Check your connection.'); }
  if (response.status === 429) throw Error('SEMS is limiting requests. Wait a minute, then tap ↻.');
  throw Error(`SEMS returned HTTP ${response.status}`);
}

export class Sems {
  // `hash` is md5(password).
  constructor(account, hash) { Object.assign(this, { account, hash }); }

  async login() {
    const reply = await send('POST', LOGIN_URL,
      { uid: '', timestamp: 0, token: '', client: 'semsPlusWeb', version: '', language: 'en' },
      await signature('', ''),
      { account: this.account, pwd: btoa(this.hash), agreement: 1, isChinese: false, isLocal: false });
    const code = String(reply.code);
    if (code === 'C0602') throw Error('SEMS is busy, try again shortly');
    if (!OK.includes(code) || !reply.data?.token) throw new LoginRefused(`SEMS refused the login. Check your email and password (code ${code}).`);
    return { ...reply.data, api: reply.api || reply.data.api || 'https://eu-gateway.semsportal.com/web/sems' };
  }

  // Simultaneous callers share one login.
  connect() { return this.session ??= this.login().catch(e => { this.session = null; throw e; }); }

  async call(method, path, body) {
    for (let attempt = 1; ; attempt++) {
      const pending = this.connect(), s = await pending;
      const reply = await send(method, s.api + path, s, await signature(s.uid ?? '', s.token), body);
      const code = String(reply.code);
      if (OK.includes(code)) return reply.data ?? {};
      if (!EXPIRED.includes(code) || attempt === 2) {
        throw Error(`SEMS error ${code}: ${reply.msg || reply.description || 'no details'}`);
      }
      if (this.session === pending) this.session = null;
    }
  }

  // shortcut: uses the account's first station, add a picker if there is ever a second
  station() {
    return this.found ??= this.call('POST', '/sems-plant/api/portal/stations/page', { current: 1, size: 50 })
      .then(d => d.dataList?.[0] ?? Promise.reject(Error('This SEMS account has no stations')))
      .catch(e => { this.found = null; throw e; });
  }

  async live() {
    const { id, name } = await this.station();
    const d = await this.call('GET', '/sems-plant/api/stations/flow?' + new URLSearchParams({ stationId: id }));
    const grid = number(d.pGrid), home = number(d.pConsum);
    return {
      name, solar: number(d.pSystem ?? d.pAc), battery: number(d.pBat), soc: number(d.soc),
      grid: grid && -grid,  // ours: + importing; SEMS: + exporting
      home: home && Math.abs(home), updated: d.refreshTime ?? d.time,
    };
  }

  /** {day: {field: kWh}} from one YYYY-MM-DD to another, both included. */
  days(from, to) {
    // SEMS refuses too many requests (HTTP 429), so ranges inside a recent download reuse it.
    const c = this.cache;
    if (c && from >= c.from && to <= c.to && Date.now() - c.at < 5 * 60000) return c.days;
    const fresh = this.cache = { from, to, at: Date.now(), days: this.fetchDays(from, to) };
    fresh.days.catch(() => { if (this.cache === fresh) this.cache = null; });
    return fresh.days;
  }

  async fetchDays(from, to) {
    const { id } = await this.station();
    // One request per year: SEMS answers ranges that cross New Year with zeros.
    const years = [];
    for (let y = +from.slice(0, 4); y <= +to.slice(0, 4); y++) years.push(y);
    const replies = await Promise.all(years.map(y => this.call('POST', '/sems-plant/api/stations/statistics', {
      stationId: id, isReport: false, items: Object.keys(ITEMS), dimension: 'day',
      startTime: (from > `${y}-01-01` ? from : `${y}-01-01`) + ' 00:00:00',
      endTime: (to < `${y}-12-31` ? to : `${y}-12-31`) + ' 23:59:59',
    })));
    const days = {};
    for (const { item, statisticsList } of replies.flatMap(r => r.dataList ?? [])) {
      const field = ITEMS[item];
      for (const { date, val } of field ? statisticsList ?? [] : []) {
        if (number(val) !== null) (days[date] ??= {})[field] = number(val);
      }
    }
    return days;
  }

  /** The part (0 to 1) of a day's grid import that was used before `time`, from minute-by-minute power. */
  async importShare(date, time) {
    const { id } = await this.station();
    const data = await this.call('POST', '/sems-plant/api/v1/hems/power/statisticsAndPreV2', {
      stationId: id, items: ['pGrid'], timeScale: 1, timeZone: 0,
      startTime: `${date} 00:00:00`, endTime: `${date} 23:59:59`,
    });
    let before = 0, all = 0;
    for (const { tp, power } of data.dataList?.find(s => s.item === 'pGrid')?.powerData ?? []) {
      const kw = Math.max(0, -number(power));  // SEMS: negative while importing
      all += kw;
      if (tp.slice(11, 16) < time) before += kw;
    }
    return all ? before / all : 0;
  }

  /** {'date time': share} for every shift made during a day; `known` holds shares already worked out. */
  async shares(shifts, today, known = {}) {
    const out = {};
    for (const { date, time } of shifts) {
      if (time && date <= today) out[`${date} ${time}`] = known[`${date} ${time}`] ?? await this.importShare(date, time);
    }
    return out;
  }

  async totals(from, to, today = iso(new Date())) {
    if (to > today) to = today;
    if (from > to) throw Error('The start date must be on or before the end date, and not in the future');
    return sum(await this.days(from, to), from, to);
  }
}

/** Totals of `days` between two dates, both included, and how many days lack data. */
export function sum(days, from, to) {
  const count = Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  const total = { days: count, missing: count };
  for (const [date, values] of Object.entries(days)) {
    if (date < from || date > to) continue;
    for (const [field, kwh] of Object.entries(values)) total[field] = (total[field] ?? 0) + kwh;
    if (['solar', 'home', 'imported', 'exported'].every(f => f in values)) total.missing--;
  }
  return total;
}

export const addDays = (date, n) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10);

const startOf = shift => `${shift.date} ${shift.time ?? '00:00'}`;

/**
 * Bills, newest first, each with the meter runs inside it. Meters are read every month on `readingDay`,
 * and the next bill starts the day after; a run lasts until the next shift, and a reading splits it.
 * `start` and `end` are the times on the run's first and last day.
 */
export function bills(shifts, readingDay, today) {
  const sorted = shifts.filter(s => s.date <= today).sort((a, b) => startOf(a) < startOf(b) ? -1 : 1);
  if (!sorted.length) return [];
  const ends = [], [year, month] = sorted[0].date.split('-').map(Number);
  for (let n = month - 1; ; n++) {
    const end = new Date(Date.UTC(year, n, readingDay)).toISOString().slice(0, 10);
    if (end >= today) break;
    if (end >= sorted[0].date) ends.push(end);
  }
  return [...ends, today].map((to, i) => {
    const from = i ? addDays(ends[i - 1], 1) : sorted[0].date;
    const runs = sorted.map((shift, n) => {
      const next = sorted[n + 1], startsHere = shift.date >= from;
      const run = { meter: shift.meter, shift, startsHere, current: !next,
        from: startsHere ? shift.date : from, start: startsHere && shift.time || '00:00', to, end: '24:00' };
      if (next && next.date <= to) Object.assign(run, next.time ? { to: next.date, end: next.time } : { to: addDays(next.date, -1) });
      return run;
    }).filter(r => r.from <= r.to);
    return { from, to, current: i === ends.length, runs: runs.reverse() };
  }).reverse();
}

/** Grid units of one run, with its first and last day split at the shift times. */
export function runUnits(days, shares, run) {
  const { imported } = sum(days, run.from, run.to);
  if (imported === undefined) return undefined;
  const day = date => days[date]?.imported ?? 0, before = (date, time) => day(date) * (shares[`${date} ${time}`] ?? 0);
  return imported - before(run.from, run.start) - (run.end === '24:00' ? 0 : day(run.to) - before(run.to, run.end));
}
