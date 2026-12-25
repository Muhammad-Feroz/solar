// Cloudflare Worker: keeps the meter dates and, every 6 hours, emails when the running meter nears its limit.
// Secrets: SEMS_ACCOUNT, SEMS_PASSWORD, RESEND_KEY, ALERT_EMAIL. Setting: TIME_ZONE. Storage: STORE (KV).
import { Sems, LoginRefused, md5, fingerprint, bills, runUnits } from '../sems.js';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'GET, PUT, POST' };
const reply = (status, body) => Response.json(body, { status, headers: CORS });
const owner = env => fingerprint(env.SEMS_ACCOUNT, md5(env.SEMS_PASSWORD));
const whole = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;

function valid(m) {
  const name = s => typeof s === 'string' && s.length > 0 && s.length <= 30;
  return m && Array.isArray(m.shifts) && m.shifts.length <= 1000 && Array.isArray(m.names) && m.names.length <= 50
    && m.names.every(name) && m.shifts.every(s => name(s?.meter) && /^\d{4}-\d\d-\d\d$/.test(s.date)
      && (s.time === undefined || /^\d\d:\d\d$/.test(s.time)))
    && whole(m.readingDay, 1, 28) && Number.isFinite(m.limit) && Number.isFinite(m.savedAt)
    && Array.isArray(m.alertLevels) && m.alertLevels.length === 2 && m.alertLevels.every(n => Number.isFinite(n) && n >= 1);
}

async function email(env, subject, text) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Solar alerts <onboarding@resend.dev>', to: env.ALERT_EMAIL, subject, text }),
  });
  if (!response.ok) throw Error(`The email could not be sent (Resend HTTP ${response.status})`);
}

export async function check(env, now = new Date()) {
  const status = { at: now.toISOString() };
  const me = await owner(env);
  // A refused password is never tried again until it is changed: repeated tries could lock the account.
  if (await env.STORE.get('refused') === me) return;
  try {
    const meters = await env.STORE.get('meters', 'json');
    // Workers run in UTC; bills follow the calendar at home.
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: env.TIME_ZONE }).format(now);
    const bill = meters && bills(meters.shifts, meters.readingDay, today)[0];
    if (!bill) return;
    const { meter } = bill.runs[0];
    const sems = new Sems(env.SEMS_ACCOUNT, md5(env.SEMS_PASSWORD));
    const days = await sems.days(bill.from, today);
    const shares = await sems.shares(meters.shifts.filter(s => s.date >= bill.from), today);
    const used = bill.runs.filter(r => r.meter === meter)
      .reduce((total, r) => total + (runUnits(days, shares, r) ?? 0), 0);
    Object.assign(status, { meter, used });

    const [first, second] = [...meters.alertLevels].sort((a, b) => a - b);
    const level = used >= second ? second : used >= first ? first : 0;
    // The limits are part of the key, so changing them mid-bill starts the alerts afresh.
    const key = `${bill.from}|${meter}|${first}|${second}`, sent = await env.STORE.get('sent', 'json') ?? {}, before = sent[key] ?? 0;
    if (level > before) {
      const units = used.toFixed(1), left = meters.limit - used;
      await email(env, level === second ? `Shift now: ${meter} is at ${units} units` : `Get ready: ${meter} is at ${units} units`,
        `${meter} has used ${units} grid units in this bill (since ${bill.from}).\n`
        + (left >= 0 ? `${left.toFixed(1)} units are left before the ${meters.limit} limit.` : `It is over the ${meters.limit} limit by ${(-left).toFixed(1)} units.`)
        + `\n\nAfter you shift the load, open the app and tap Shift meter.`);
    }
    // Units only fall when the shift dates are corrected; storing the lower level lets the alert fire again.
    if (level !== before) {
      // Only this bill is kept, so the record never grows.
      const kept = Object.entries(sent).filter(([k]) => k.startsWith(bill.from));
      await env.STORE.put('sent', JSON.stringify({ ...Object.fromEntries(kept), [key]: level }));
    }
  } catch (e) {
    status.error = e.message;
    if (e instanceof LoginRefused) {
      await env.STORE.put('refused', me);
      await email(env, 'Solar alerts have stopped', `${e.message}\n\nUpdate the SEMS password in the alert service to start alerts again.`)
        .catch(() => {});
    }
  }
  await env.STORE.put('status', JSON.stringify(status));
}

export default {
  scheduled: (event, env) => check(env),
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.headers.get('authorization') !== await owner(env)) {
      return reply(401, { error: 'The alert service uses a different SEMS login' });
    }
    try {
      if (request.method === 'GET') {
        return reply(200, { meters: await env.STORE.get('meters', 'json'), status: await env.STORE.get('status', 'json') });
      }
      if (request.method === 'POST') {
        await email(env, 'Solar alerts are working', 'This is a test from your solar app.');
        await check(env);
        return reply(200, {});
      }
      const meters = request.method === 'PUT' && await request.json().catch(() => null);
      if (!valid(meters)) return reply(400, { error: 'Those meter details are not valid' });
      await env.STORE.put('meters', JSON.stringify(meters));
      return reply(200, {});
    } catch (e) { return reply(502, { error: e.message }); }
  },
};
