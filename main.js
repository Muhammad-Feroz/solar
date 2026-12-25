import { Sems, LoginRefused, iso, md5, fingerprint, addDays, bills, runUnits, sum } from './sems.js';

const $ = id => document.getElementById(id);
const kwh = v => v == null ? '–' : v.toLocaleString(undefined, {maximumFractionDigits: 1}) + ' kWh';
const kw = v => v == null ? '–' : Math.abs(v).toFixed(2) + ' kW';
let sems, active, rangeCall = 0, meterCall = 0;

// Kept apart from the sign-in, so signing out does not lose the meter dates.
const meters = { limit: 200, readingDay: 28, alertLevels: [150, 180], names: [], shifts: [], savedAt: 0,
  ...JSON.parse(localStorage.getItem('meters')) };
meters.names = [...new Set([...meters.names, ...meters.shifts.map(s => s.meter)])];

const day = (y, m, d) => new Date(y, m, d);
function presets() {
  const now = new Date(), y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  const read = d > meters.readingDay ? m : m - 1, start = meters.readingDay + 1;  // month of the last reading
  return {
    'This bill': [day(y, read, start), now], 'Last bill': [day(y, read - 1, start), day(y, read, meters.readingDay)],
    'Today': [now, now], '7 days': [day(y, m, d - 6), now], 'This month': [day(y, m, 1), now],
  };
}
function pick(name) {
  const [a, b] = presets()[name];
  $('from').value = iso(a); $('to').value = iso(b);
  active = name; return loadRange();
}

async function loadRange() {
  for (const b of $('chips').children) b.setAttribute('aria-pressed', b.textContent === active);
  if (!$('from').value || !$('to').value) return;
  const call = ++rangeCall;
  $('totals').classList.add('busy');
  let t = {}, note = '';
  try {
    t = await sems.totals($('from').value, $('to').value);
    if (t.missing) note = `No data for ${t.missing} of ${t.days} days, so these totals may be too low.`;
  } catch (e) { if (e instanceof LoginRefused) return signOut(e.message); note = e.message; }
  if (call !== rangeCall) return;  // a newer choice is already loading
  $('totals').classList.remove('busy');
  $('rangeNote').textContent = note;
  for (const id of ['solar', 'home', 'imported', 'exported', 'charged', 'discharged']) $(id).textContent = kwh(t[id]);
  const known = t.imported != null && t.exported != null, net = known ? t.exported - t.imported : null;
  $('netLabel').textContent = !known ? 'Net grid' : net >= 0 ? 'Net export to grid' : 'Net import from grid';
  $('net').textContent = known ? kwh(Math.abs(net)) : '–';
  $('netInfo').textContent = t.days ? `${t.days} day${t.days > 1 ? 's' : ''}` +
    (t.home > 0 && known ? ` · ${Math.round(100 * Math.max(0, 1 - t.imported / t.home))}% of home use not from grid` : '') : '';
}

async function loadLive() {
  try {
    const d = await sems.live();
    $('liveError').textContent = '';
    $('name').textContent = d.name || 'Solar';
    $('updated').textContent = !d.updated ? '' : 'Updated ' +
      (d.updated.slice(0, 10) === iso(new Date()) ? '' : shortDate(d.updated.slice(0, 10)) + ' ') + d.updated.slice(11, 16);
    // Each value is positive when it flows into the house, except home itself.
    for (const id of ['solar', 'grid', 'battery', 'home']) {
      const on = Math.abs(d[id] || 0) >= 0.01;
      $('n-' + id).lastElementChild.textContent = kw(d[id]);
      $('n-' + id).firstElementChild.classList.toggle('on', on);
      $('p-' + id).setAttribute('class', on ? 'on' + (d[id] < 0 ? ' back' : '') : '');
    }
    if (d.soc != null) $('n-battery').children[1].textContent = `🔋 ${Math.round(d.soc)}%`;
    const state = (v, plus, minus) => v == null ? '' : v >= 0.01 ? `${plus} ${kw(v)}` : v <= -0.01 ? `${minus} ${kw(v)}` : '';
    $('say').textContent = [`Solar ${kw(d.solar)}, home using ${kw(d.home)}`, state(d.grid, 'importing', 'exporting'),
      state(d.battery, 'battery supplying', 'battery charging')].filter(Boolean).join(', ');
  } catch (e) { if (e instanceof LoginRefused) return signOut(e.message); $('liveError').textContent = e.message; $('updated').textContent = 'Not live'; }
}

const units = v => v == null ? '–' : v.toLocaleString(undefined, { maximumFractionDigits: 1 });
const shortDate = d => new Date(d + 'T12:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short',
  ...(d.slice(0, 4) !== iso(new Date()).slice(0, 4) && { year: 'numeric' }) });

const clock = time => new Date(`2000-01-01T${time}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const timeNow = () => new Date().toTimeString().slice(0, 5);

function saveMeters() {
  meters.savedAt = Date.now();
  localStorage.setItem('meters', JSON.stringify(meters));
  metersChanged();
  syncAlerts();
}
function metersChanged() {
  showMeters();
  if (active) pick(active);  // the bill shortcuts follow the reading day
}

const meterNames = () => [...meters.names].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

async function showMeters() {
  const today = iso(new Date()), list = bills(meters.shifts, meters.readingDay, today), call = ++meterCall;
  $('limit').value = meters.limit; $('readingDay').value = meters.readingDay;
  meters.alertLevels.forEach((n, i) => { $('level' + i).value = n; });
  $('openShift').textContent = list.length ? '⇄ Shift meter' : meters.names.length ? 'Start a meter' : 'Add first meter';
  $('openAdd').hidden = !meters.names.length;
  $('names').replaceChildren(...meterNames().map(name => {
    const used = meters.shifts.some(s => s.meter === name);
    return make('li', { className: 'row' }, make('span', {}, name), used ? make('small', {}, 'Has shifts')
      : removeButton(name, `Remove ${name}?`, () => { meters.names = meters.names.filter(n => n !== name); }));
  }));
  $('running').hidden = !list.length;
  drawBills(list, {}, {});
  if (!list.length) { $('meterNote').textContent = 'Choose the meter the load is on, and the date you put it there.'; return; }
  let note = '';
  try {
    const days = await sems.days(list.at(-1).from, today);
    // A finished day's split never changes, so it is kept and SEMS is not asked again.
    const known = JSON.parse(localStorage.getItem('shares')) ?? {};
    const shares = await sems.shares(meters.shifts, today, known);
    localStorage.setItem('shares', JSON.stringify(Object.fromEntries(
      Object.entries(shares).filter(([at]) => at.slice(0, 10) < addDays(today, -1)))));
    if (call !== meterCall) return;
    drawBills(list, days, shares);
    if (sum(days, list.at(-1).from, today).missing) note = 'Some days have no data, so units may be too low.';
  } catch (e) {
    if (e instanceof LoginRefused) return signOut(e.message);
    note = e.message;
  }
  if (call === meterCall) $('meterNote').textContent = note;
}

function make(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function removeButton(what, question, remove) {
  const button = make('button', { type: 'button', className: 'remove', textContent: '✕', onclick: () => {
    if (confirm(question)) { remove(); saveMeters(); }
  } });
  button.setAttribute('aria-label', `Remove ${what}`);
  return button;
}

function drawBills(list, days, shares) {
  const at = (date, time) => shortDate(date) + (time && time !== '00:00' && time !== '24:00' ? `, ${clock(time)}` : '');
  const dates = x => `${at(x.from, x.start)} – ${x.current && x.to === iso(new Date()) ? 'now' : at(x.to, x.end)}`;
  // A meter's units in a bill are the sum of all its runs in that bill.
  const used = (bill, meter) => {
    const parts = bill.runs.filter(r => r.meter === meter).map(r => runUnits(days, shares, r));
    return parts.includes(undefined) ? undefined : parts.reduce((a, b) => a + b, 0);
  };
  const warn = v => (v > meters.limit ? '⚠️ ' : '') + units(v);

  if (list.length) {
    const bill = list[0], run = bill.runs[0], total = sum(days, bill.from, bill.to);
    $('meterName').textContent = `${run.meter} is running now`;
    $('meterSince').textContent = `Load shifted ${at(run.shift.date, run.shift.time)}`;
    $('billGrid').textContent = units(total.imported); $('billHome').textContent = units(total.home);
    $('billSince').textContent = `All meters, this bill: ${dates(bill)}`;
    $('perMeter').replaceChildren(...meterNames().map(meter => {
      const v = used(bill, meter), left = meters.limit - v;
      const bar = make('progress', { max: meters.limit, value: Math.min(v ?? 0, meters.limit) });
      bar.setAttribute('aria-label', `${meter} units against the limit`);
      return make('li', {},
        make('div', { className: 'row' }, make('span', {}, (meter === run.meter ? '🟢 ' : '') + meter), make('b', {}, `${units(v)} units`)),
        bar, make('small', {}, v == null ? '' : left >= 0 ? `${units(left)} left of ${meters.limit}`
          : `⚠️ Over the ${meters.limit} limit by ${units(-left)}`));
    }));
  }

  $('history').replaceChildren(...list.map(bill => {
    const names = [...new Set(bill.runs.map(r => r.meter))].sort();
    const box = make('details', { className: 'card box', open: bill.current },
      make('summary', {}, bill.current ? `This bill: ${dates(bill)}` : dates(bill),
        make('small', {}, bill.current ? '' : ' · ' + names.map(n => `${n}: ${warn(used(bill, n))}`).join(', '))));
    const rows = bill.runs.map(run => make('li', { className: 'row' },
      make('button', { type: 'button', className: 'run row', onclick: () => {
        $('from').value = run.from; $('to').value = run.to; active = null; loadRange();
        $('totalsTitle').scrollIntoView({ behavior: 'smooth' });
      } }, make('span', {}, run.meter, make('small', {}, dates(run))), make('b', {}, `${units(runUnits(days, shares, run))} units`)),
      // A run carried over from the last bill is removed there, where its shift date is.
      ...(run.startsHere ? [removeButton(`${run.meter} from ${at(run.from, run.start)}`,
        `Remove the shift to ${run.meter} on ${at(run.from, run.start)}? Its units will count for the meter before it.`,
        () => { meters.shifts = meters.shifts.filter(s => s !== run.shift); })] : [])));
    box.append(make('ul', {}, ...rows));
    return box;
  }));
}

$('openShift').onclick = () => {
  const today = iso(new Date()), running = bills(meters.shifts, meters.readingDay, today)[0]?.runs[0].meter;
  const names = meterNames(), other = names.find(n => n !== running);
  $('shiftTitle').textContent = running ? 'Shift meter' : names.length ? 'Start a meter' : 'Add first meter';
  $('runningNow').textContent = running ? `🟢 Running now: ${running}` : 'Which meter is the load on, and since when?';
  $('meterBox').hidden = !names.length; $('newMeterBox').hidden = names.length > 0;
  $('meter').replaceChildren(...names.map(n => new Option(n === running ? `${n} (running now)` : n, n)));
  if (other) $('meter').value = other;
  $('newMeter').value = ''; $('shiftDate').value = $('shiftDate').max = today; $('shiftTime').value = timeNow();
  $('shiftDialog').showModal();
};
$('cancelShift').onclick = () => $('shiftDialog').close();
$('shift').onsubmit = e => {
  e.preventDefault();
  const meter = $('meter').value || $('newMeter').value.trim(), date = $('shiftDate').value, time = $('shiftTime').value;
  if (!meter) return $('newMeter').focus();
  if (date === iso(new Date()) && time > timeNow()) return alert('That time has not come yet.');
  // Shifts saved before times existed have none: saving the same one again gives it a time.
  const same = meters.shifts.find(s => s.date === date && !s.time && s.meter === meter);
  const clash = same ?? meters.shifts.find(s => s.date === date && (s.time ?? '00:00') === time);
  if (clash && !same && !confirm(`${clash.meter} already starts then. Replace it with ${meter}?`)) return;
  meters.shifts = [...meters.shifts.filter(s => s !== clash), { date, time, meter }];
  if (!meters.names.includes(meter)) meters.names.push(meter);
  $('shiftDialog').close(); saveMeters();
};
$('openAdd').onclick = $('openAdd2').onclick = () => {
  if (!meters.names.length) return $('openShift').onclick();
  $('addName').value = `Meter ${meters.names.length + 1}`;
  $('addDialog').showModal(); $('addName').select();
};
$('cancelAdd').onclick = () => $('addDialog').close();
$('add').onsubmit = e => {
  e.preventDefault();
  const name = $('addName').value.trim();
  if (!name) return;
  if (meters.names.some(n => n.toLowerCase() === name.toLowerCase())) return alert(`${name} is already in your list.`);
  meters.names.push(name);
  $('addDialog').close(); saveMeters();
};
$('readingDay').onchange = () => {
  const n = Math.round($('readingDay').value);
  if (n >= 1 && n <= 28) meters.readingDay = n;
  saveMeters();
};
$('limit').onchange = () => { if ($('limit').value >= 1) { meters.limit = +$('limit').value; saveMeters(); } };

meters.alertLevels.forEach((_, i) => {
  $('level' + i).onchange = () => { if ($('level' + i).value >= 1) meters.alertLevels[i] = +$('level' + i).value; saveMeters(); };
});

async function alerts(method, body) {
  let response;
  try {
    response = await fetch(localStorage.getItem('alertsUrl'), { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20000),
      headers: { authorization: await fingerprint(sems.account, sems.hash), 'content-type': 'application/json' } });
  } catch { throw Error('Could not reach the alert service'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(data.error ?? `The alert service returned HTTP ${response.status}`);
  return data;
}

/** The newest copy of the meter dates wins, so every device and the alert service agree. */
async function syncAlerts() {
  $('alertsUrl').value = localStorage.getItem('alertsUrl') ?? '';
  $('testEmail').hidden = true;
  if (!localStorage.getItem('alertsUrl')) { $('alertsStatus').textContent = 'Not set up yet, so no emails will be sent.'; return; }
  try {
    const { meters: remote, status } = await alerts('GET');
    if (remote && remote.savedAt > meters.savedAt) {
      Object.assign(meters, remote);
      localStorage.setItem('meters', JSON.stringify(meters));
      metersChanged();
    } else if (meters.savedAt !== remote?.savedAt && (meters.savedAt || meters.shifts.length)) await alerts('PUT', meters);
    $('testEmail').hidden = false;
    $('alertsStatus').textContent = !status ? '✅ Connected. The first check runs within 6 hours.'
      : status.error ? `⚠️ Last check failed: ${status.error}`
      : `✅ Last checked ${new Date(status.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}: ${status.meter} at ${units(status.used)} units`;
  } catch (e) { $('alertsStatus').textContent = `⚠️ ${e.message}`; }
}
$('alertsUrl').onchange = () => {
  const url = $('alertsUrl').value.trim();
  if (!url) localStorage.removeItem('alertsUrl');
  else if (/^https:\/\/[a-z0-9.-]+\.workers\.dev\/?$/i.test(url)) localStorage.setItem('alertsUrl', url);
  else { $('alertsStatus').textContent = '⚠️ The address should look like https://solar-alerts.name.workers.dev'; return; }
  syncAlerts();
};
$('testEmail').onclick = async () => {
  $('testEmail').disabled = true;
  try { await alerts('POST'); await syncAlerts(); $('alertsStatus').textContent += '. Test email sent; check your spam folder too.'; }
  catch (e) { $('alertsStatus').textContent = `⚠️ ${e.message}`; }
  $('testEmail').disabled = false;
};

function showPage() {
  const name = ['usage', 'settings'].find(p => location.hash === '#' + p) ?? 'home';
  for (const p of ['home', 'usage', 'settings']) $('page-' + p).hidden = p !== name;
  for (const a of document.querySelectorAll('nav a')) {
    if (a.hash === '#' + name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  scrollTo(0, 0);
}
addEventListener('hashchange', showPage);
showPage();

function start(saved) {
  sems = new Sems(saved.account, saved.hash);
  $('login').hidden = true; $('app').hidden = false;
  $('chips').replaceChildren(...Object.keys(presets()).map(name => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = name; b.onclick = () => pick(name);
    return b;
  }));
  showMeters();  // first: it downloads the widest range, which the totals below then reuse
  pick('This bill'); loadLive(); syncAlerts();
}
function signOut(message = '') {
  localStorage.removeItem('solar');  // also stops a refused password being retried, which could lock the account
  sems = null;
  $('app').hidden = true; $('login').hidden = false; $('loginError').textContent = message;
}
$('login').onsubmit = async e => {
  e.preventDefault();
  const button = $('login').querySelector('button');
  const saved = { account: $('account').value.trim(), hash: md5($('password').value) };
  button.disabled = true; $('loginError').textContent = '';
  try {
    await new Sems(saved.account, saved.hash).login();
    localStorage.setItem('solar', JSON.stringify(saved));
    $('password').value = '';
    start(saved);
  } catch (e) { $('loginError').textContent = e.message; }
  button.disabled = false;
};
$('signOut').onclick = () => signOut();
$('from').onchange = $('to').onchange = () => { active = null; loadRange(); };
const refresh = () => { if (sems && !document.hidden) loadLive(); };
// Reloads the data, not the page: with no signal a page reload would leave the Home Screen app on an error screen.
const refreshAll = () => Promise.all([showMeters(), active ? pick(active) : loadRange(), loadLive(), syncAlerts()]);
$('refresh').onclick = async () => {
  $('refresh').disabled = true;
  sems.cache = null;
  await refreshAll();
  $('refresh').disabled = false;
};
document.addEventListener('visibilitychange', () => {
  if (sems && !document.hidden) refreshAll();
});
setInterval(refresh, 60000);

const saved = JSON.parse(localStorage.getItem('solar'));
if (saved) start(saved); else signOut();
