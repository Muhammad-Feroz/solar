import { Sems, LoginRefused, iso, md5 } from './sems.js';

const $ = id => document.getElementById(id);
const kwh = v => v == null ? '–' : v.toLocaleString(undefined, {maximumFractionDigits: 1}) + ' kWh';
const kw = v => v == null ? '–' : Math.abs(v).toFixed(2) + ' kW';
let sems, billingDay, active, rangeCall = 0;

const day = (y, m, d) => new Date(y, m, d);
function presets() {
  const now = new Date(), y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  const c = d >= billingDay ? m : m - 1;
  return {
    'This bill': [day(y, c, billingDay), now], 'Last bill': [day(y, c - 1, billingDay), day(y, c, billingDay - 1)],
    'Today': [now, now], '7 days': [day(y, m, d - 6), now], 'This month': [day(y, m, 1), now],
  };
}
function pick(name) {
  const [a, b] = presets()[name];
  $('from').value = iso(a); $('to').value = iso(b);
  active = name; loadRange();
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
    $('updated').textContent = d.updated ? 'Updated ' + d.updated.slice(5, 16).replace('T', ' ') : '';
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

function start(saved) {
  sems = new Sems(saved.account, saved.hash);
  billingDay = saved.billingDay;
  $('login').hidden = true; $('app').hidden = false;
  $('chips').replaceChildren(...Object.keys(presets()).map(name => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = name; b.onclick = () => pick(name);
    return b;
  }));
  pick('This bill'); loadLive();
}
function signOut(message = '') {
  localStorage.removeItem('solar');  // also stops a refused password being retried, which could lock the account
  sems = null;
  $('app').hidden = true; $('login').hidden = false; $('loginError').textContent = message;
}
$('login').onsubmit = async e => {
  e.preventDefault();
  const button = $('login').querySelector('button');
  const saved = { account: $('account').value.trim(), hash: md5($('password').value), billingDay: +$('billingDay').value };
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
document.addEventListener('visibilitychange', () => { if (sems && !document.hidden && active) pick(active); refresh(); });
setInterval(refresh, 60000);

const saved = JSON.parse(localStorage.getItem('solar'));
if (saved) start(saved); else signOut();
