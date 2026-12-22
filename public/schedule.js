// Weekly schedule screen (office): drivers across, days down. Uses the page's
// own helpers (api, toast, escapeHtml, goTab, loadAll). Every cell is a load on
// Dispatch, or an outside hauler's run; the strip on top is what is still owed.
let wk = null, wkWeek = null, wkSeq = 0, wkKnown = null, wkDrag = null;
const wkE = s => escapeHtml(s == null ? '' : s);
const wkOrder = id => wk.orders.find(o => o.id === id);
const wkDay = (s, o) => new Date(s + 'T12:00:00').toLocaleDateString('en-US', o);
const wkAdd = (s, n) => new Date(Date.parse(s + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const wkPlace = o => [o.siteName, o.address, o.city].filter(Boolean).join(', ');

async function renderSchedule() {
  const box = document.getElementById('schedule-content'); if (!box) return;
  if (!wk) box.innerHTML = '<div style="padding:24px;color:var(--txt2)">Loading the week…</div>';
  const seq = ++wkSeq, d = await api('GET', '/api/schedule' + (wkWeek ? '?week=' + wkWeek : ''));
  if (seq !== wkSeq) return;
  if (!d.ok) { box.innerHTML = `<div style="padding:24px;color:var(--R)">${wkE(d.error || 'Could not load the schedule')}</div>`; return; }
  wk = d; wkPaint();
}
function wkGo(n) { wkWeek = n === 0 ? null : wkAdd(wk.from, 7 * n); renderSchedule(); }

function wkPaint() {
  const box = document.getElementById('schedule-content'); if (!box) return;
  const left = box.querySelector('.wk-scroll') ? box.querySelector('.wk-scroll').scrollLeft : 0;
  const cols = [...wk.drivers.map(x => ({ id: x.id, name: x.name }))];
  for (const e of wk.entries) if (e.driverId && !cols.some(c => c.id === e.driverId)) cols.push({ id: e.driverId, name: e.driverName || e.driverId });
  if (wk.entries.some(e => !e.driverId)) cols.push({ id: '', name: 'No driver yet' });
  cols.push({ id: '@out', name: 'Outside haulers' });
  const owed = wk.orders.filter(o => o.owed > 0 && o.unplaced > 0);
  const target = wk.today >= wk.from && wk.today <= wk.to ? wk.today : wk.from > wk.today ? wk.from : wk.today;
  const cell = (date, c) => {
    const past = date < wk.today;
    const items = c.id === '@out' ? wk.runs.filter(r => r.date === date).map(wkRunCard) : wk.entries.filter(e => e.date === date && (e.driverId || '') === c.id).map(wkCard);
    return `<td data-date="${date}" data-driver="${wkE(c.id)}" class="${past ? 'past' : ''}" ${past || c.id === '@out' ? '' : 'ondragover="event.preventDefault();this.classList.add(\'over\')" ondragleave="this.classList.remove(\'over\')" ondrop="wkDrop(event,this)"'}>${items.join('')}${past ? '' : `<button type="button" class="wk-add" onclick="wkJob({date:'${date}',driver:this.closest('td').dataset.driver})" aria-label="Add a job for ${wkE(c.name)} on ${wkDay(date, { weekday: 'long' })}">+ job</button>`}</td>`;
  };
  box.innerHTML = `
    <div class="wk-bar">
      <div class="wk-nav"><button type="button" onclick="wkGo(-1)" aria-label="Previous week">‹</button><b>${wkDay(wk.from, { month: 'short', day: 'numeric' })} – ${wkDay(wk.days[wk.days.length - 1].date, { month: 'short', day: 'numeric', year: 'numeric' })}</b><button type="button" onclick="wkGo(1)" aria-label="Next week">›</button>${wk.today >= wk.from && wk.today <= wk.to ? '' : '<button type="button" class="wide" onclick="wkGo(0)">This week</button>'}</div>
      <span style="flex:1"></span>
      <button type="button" class="btn ghost" onclick="wkImport()">Import Excel</button>
      <button type="button" class="btn primary" onclick="wkJob({})">+ Add job</button>
    </div>
    ${owed.length ? `<div class="wk-owed"><div class="wk-owed-head"><b>Still owed, not on a day yet · ${owed.reduce((n, o) => n + o.unplaced, 0)} loads on ${owed.length} job${owed.length === 1 ? '' : 's'}</b>
        ${owed.some(o => o.hasCrew) ? `<button type="button" class="btn ghost" onclick="wkCarry('${target}')">Put them on ${target === wk.today ? 'today' : wkDay(target, { weekday: 'long' })} with the same drivers</button>` : ''}</div>
      <div class="wk-chips">${owed.map(o => `<button type="button" class="wk-chip" onclick="wkOpen('${o.id}')"><b>${o.unplaced}</b> ${wkE(o.material)} · ${wkE(o.customer)}${o.jobCode ? ' ' + wkE(o.jobCode) : ''}<small>${o.delivered} of ${o.ordered} delivered</small></button>`).join('')}</div></div>` : ''}
    <div class="wk-scroll"><table class="wk"><thead><tr><th class="wk-corner"></th>${cols.map(c => `<th>${wkE(c.name)}</th>`).join('')}</tr></thead>
      <tbody>${wk.days.map(d => `<tr class="${d.date === wk.today ? 'now' : ''}"><th scope="row"><div class="wk-dow">${wkDay(d.date, { weekday: 'short' })}</div><div class="wk-dnum">${wkDay(d.date, { month: 'numeric', day: 'numeric' })}</div>
        <input class="wk-no" value="${wkE(d.number)}" placeholder="Office #" aria-label="Office number for ${wkDay(d.date, { weekday: 'long' })}" onchange="wkNumber('${d.date}',this)"></th>${cols.map(c => cell(d.date, c)).join('')}</tr>`).join('')}</tbody></table></div>
    ${wk.entries.length || wk.runs.length || wk.orders.length ? '' : '<div class="wk-empty">Nothing on this week yet. Add a job, or import a week from Excel.</div>'}`;
  box.querySelector('.wk-scroll').scrollLeft = left;
}
const WK_STATE = { unassigned: 'no driver', assigned: '', 'in-progress': 'hauling', 'awaiting-approval': 'submitted', rejected: 'sent back', 'ready-to-bill': 'approved', completed: 'billed' };
function wkCard(e) {
  const o = e.orderId && wkOrder(e.orderId), state = e.archived ? 'billed' : WK_STATE[e.bucket] || '';
  const others = o ? [...wk.entries.filter(x => x.orderId === e.orderId && x.date === e.date && x.loadId !== e.loadId).map(x => (x.driverName || '').split(' ')[0]), ...wk.runs.filter(r => r.orderId === e.orderId && r.date === e.date).map(r => r.haulerName)].filter(Boolean) : [];
  return `<div class="wk-card ${e.bucket}${e.archived ? ' archived' : ''}" tabindex="0" role="button" ${e.movable ? `draggable="true" ondragstart="wkDrag='${e.loadId}';event.dataTransfer.setData('text/plain','${e.loadId}')"` : ''} onclick="wkCell('${e.loadId}')" onkeydown="if(event.key==='Enter')wkCell('${e.loadId}')">
    <div class="wk-top"><b>${wkE(e.customer)}</b>${state ? `<i>${state}</i>` : ''}</div>
    <div class="wk-code">${wkE(o ? o.jobCode || o.siteName : 'PO ' + e.poNumber)}</div>
    <div class="wk-load">${e.delivered ? `${e.delivered}/${e.loads}` : e.loads} ${wkE(e.material)}</div>
    ${o ? `<div class="wk-sub">${wkE([o.jobCode ? o.siteName : '', o.city].filter(Boolean).join(', '))}${o.lots ? ' · Lots ' + wkE(o.lots) : ''}</div>
      <div class="wk-sub">Job: ${o.delivered} of ${o.ordered} done${o.closed ? ' · closed' : o.owed ? `, ${o.owed} owed` : ''}${others.length ? ' · with ' + wkE(others.join(', ')) : ''}</div>` : ''}
    <div class="wk-sub">${wkE(e.truckNum || 'no truck set')}</div>
    ${(e.conflicts || []).length ? `<div class="wk-warn">⚠ ${wkE(e.conflicts[0])}</div>` : ''}</div>`;
}
function wkRunCard(r) {
  const o = wkOrder(r.orderId) || {};
  return `<div class="wk-card out" tabindex="0" role="button" onclick="wkRun('${r.id}')" onkeydown="if(event.key==='Enter')wkRun('${r.id}')"><div class="wk-top"><b>${wkE(r.haulerName)}</b><i>${r.delivered == null ? '' : 'recorded'}</i></div>
    <div class="wk-code">${wkE(o.customer)} ${wkE(o.jobCode || '')}</div><div class="wk-load">${r.delivered == null ? r.planned : `${r.delivered} delivered ·`} ${wkE(o.material)}</div><div class="wk-sub">${wkE(o.city || '')}${o.lots ? ' · Lots ' + wkE(o.lots) : ''}</div></div>`;
}

// One place to send a change: a truck conflict asks; anything stale repaints.
async function wkSend(m, url, body) {
  let r = await api(m, url, body);
  if (r.status === 409 && r.code === 'assignment_conflict' && await wkAsk(`${r.error} Put it there anyway?`, 'Put it there')) r = await api(m, url, { ...body, force: true });
  if (!r.ok) { if (r.code !== 'assignment_conflict') toast(r.error || 'Not saved', 'error'); if (/^(stale_|not_movable)/.test(r.code || '') || r.status === 404) { wkClose(); renderSchedule(); } return null; }
  (r.warnings || []).slice(0, 2).forEach(w => toast(w));
  await Promise.all([renderSchedule(), loadAll()]); return r;
}
function wkAsk(text, yes) {
  return new Promise(done => {
    const m = wkModal('Check this', `<p style="font-size:14px;line-height:1.5">${wkE(text)}</p>`, '<button type="button" class="btn ghost" data-a="0">Cancel</button><button type="button" class="btn primary" data-a="1">' + wkE(yes) + '</button>', 420);
    m.style.zIndex = 270; m.querySelectorAll('[data-a]').forEach(b => { b.onclick = () => { m.remove(); done(b.dataset.a === '1'); }; }); m.querySelector('.modal-close').onclick = () => { m.remove(); done(false); };
  });
}
function wkModal(title, body, foot, width) {
  const m = document.createElement('div'); m.className = 'modal-bg wk-modal'; m.style.zIndex = 250;
  m.innerHTML = `<div class="modal" role="dialog" aria-label="${wkE(title)}" style="max-width:${width || 620}px"><div class="modal-head"><h2>${wkE(title)}</h2><button type="button" class="modal-close" aria-label="Close">×</button></div><div class="modal-body">${body}</div><div class="modal-foot">${foot}</div></div>`;
  m.querySelector('.modal-close').onclick = () => m.remove(); m.addEventListener('keydown', e => { if (e.key === 'Escape') m.remove(); }); document.body.appendChild(m); return m;
}
const wkClose = () => document.querySelectorAll('.wk-modal').forEach(m => m.remove());

async function wkDrop(ev, td) {
  ev.preventDefault(); td.classList.remove('over'); const e = wk.entries.find(x => x.loadId === wkDrag); wkDrag = null; if (!e) return;
  const date = td.dataset.date, driverId = td.dataset.driver || null; if (e.date === date && (e.driverId || null) === driverId) return;
  const usual = (wk.drivers.find(x => x.id === driverId) || {}).defaultTruckId, t = wk.trucks.find(x => x.id === usual && !x.held && !x.unavailable);
  await wkSend('PUT', '/api/schedule/entries/' + e.loadId, { date, driverId, ...(driverId !== e.driverId ? { truckUnitId: t ? t.id : null } : {}), was: { date: e.date, driverId: e.driverId } });
}
async function wkNumber(date, el) { const r = await api('PUT', '/api/schedule/days/' + date, { number: el.value }); if (!r.ok) return toast(r.error || 'Not saved', 'error'); toast(el.value.trim() ? `Office number ${el.value.trim()} saved for the day` : 'Office number cleared', 'success'); renderSchedule(); }
async function wkCarry(date, orderId) {
  const r = await wkSend('POST', '/api/schedule/carry', { date, orderId }); if (!r) return;
  toast(r.carried.length ? `${r.carried.length} job${r.carried.length === 1 ? '' : 's'} put on ${wkDay(date, { weekday: 'long' })}` : 'Nothing was moved', r.carried.length ? 'success' : '');
  if (r.skipped.length) toast(`${r.skipped.length} job${r.skipped.length === 1 ? ' has' : 's have'} no driver yet — place ${r.skipped.length === 1 ? 'it' : 'them'} yourself`);
}

// ── The job form: add a job, or change one ───────────────────────────────────
const wkF = (id, label, val, extra) => `<div class="field"><label for="wk-${id}">${label}</label><input id="wk-${id}" value="${wkE(val)}" ${extra || ''}></div>`;
const wkSel = (id, label, list, val, blank) => `<div class="field"><label for="wk-${id}">${label}</label><select id="wk-${id}">${blank ? `<option value="">${blank}</option>` : ''}${list.map(([v, t]) => `<option value="${wkE(v)}" ${v === val ? 'selected' : ''}>${wkE(t)}</option>`).join('')}</select></div>`;
const wkV = id => { const e = document.getElementById('wk-' + id); return e ? e.value.trim() : ''; };
function wkCrew(date, picked, taken) {
  return `<div class="wk-crew">${wk.drivers.map(x => { const t = wk.trucks.find(k => k.id === x.defaultTruckId && !k.held && !k.unavailable), on = picked.includes(x.id), has = taken.includes(x.id);
    return `<div class="wk-crew-row"><label><input type="checkbox" class="wk-drv" value="${wkE(x.id)}" ${on && !has ? 'checked' : ''} ${has ? 'disabled' : ''}> ${wkE(x.name)}${has ? ' <small>already on it</small>' : x.off && date === wk.today ? ' <small>off today</small>' : ''}</label>
      <select class="wk-trk" data-d="${wkE(x.id)}" aria-label="Truck for ${wkE(x.name)}"><option value="">no truck yet</option>${wk.trucks.map(k => `<option value="${wkE(k.id)}" ${t && t.id === k.id ? 'selected' : ''} ${k.held || k.unavailable ? 'disabled' : ''}>${wkE(k.truckNum)}${k.held ? ' — held' : k.unavailable ? ' — in shop' : ''}</option>`).join('')}</select>
      <input class="wk-shr" data-d="${wkE(x.id)}" type="number" min="1" inputmode="numeric" placeholder="share" aria-label="Loads for ${wkE(x.name)}, blank to split evenly"></div>`; }).join('')}
    <div class="wk-crew-row"><label for="wk-hauler">Outside hauler</label><input id="wk-hauler" list="wk-haulers" placeholder="name, if one is helping"><input id="wk-hauler-n" type="number" min="1" inputmode="numeric" placeholder="share" aria-label="Loads for the outside hauler"></div>
    <datalist id="wk-haulers">${wk.haulers.map(h => `<option value="${wkE(h.name)}">`).join('')}</datalist></div><div class="wk-help">Leave the shares blank to split evenly. A driver can haul past his share while the job still owes loads.</div>`;
}
function wkCrewRead(m) {
  const ids = [...m.querySelectorAll('.wk-drv:checked')].map(x => x.value), pick = (c, d) => m.querySelector(`${c}[data-d="${CSS.escape(d)}"]`).value, h = wkV('hauler');
  return { driverIds: ids, trucks: Object.fromEntries(ids.map(i => [i, pick('.wk-trk', i)])), share: Object.fromEntries(ids.map(i => [i, pick('.wk-shr', i)])), haulers: h ? [{ name: h, planned: wkV('hauler-n') }] : [] };
}
const wkDays = sel => wkSel('date', 'Day', [['', 'Not yet — keep it under Still owed'], ...Array.from({ length: 14 }, (_, i) => wkAdd(wk.today, i)).concat(sel && sel > wkAdd(wk.today, 13) ? wk.days.map(d => d.date) : []).map(x => [x, wkDay(x, { weekday: 'long', month: 'short', day: 'numeric' })])], sel);
async function wkJob(at) {
  if (!wkKnown) { const k = await api('GET', '/api/schedule/known'); wkKnown = k.ok ? k : { jobs: [], customers: [] }; }
  const date = at.date || (wk.from > wk.today ? wk.from : wk.today), out = at.driver === '@out', j = at.keep || {};
  const m = wkModal('Add job', `
    <div class="field-row">${wkF('jobCode', 'Job code', j.jobCode, 'list="wk-codes" autocomplete="off" placeholder="type a code used before to fill the rest"')}${wkF('customer', 'Customer', j.customer, 'list="wk-custs" autocomplete="off"')}</div>
    <datalist id="wk-codes">${wkKnown.jobs.filter(x => x.jobCode).map(x => `<option value="${wkE(x.jobCode)}">${wkE(x.customer)}${x.siteName ? ' — ' + wkE(x.siteName) : ''}</option>`).join('')}</datalist><datalist id="wk-custs">${wkKnown.customers.map(c => `<option value="${wkE(c)}">`).join('')}</datalist>
    <div class="wk-row3">${wkF('loads', 'Loads', '', 'type="number" min="1" inputmode="numeric"')}${wkSel('material', 'Material', wk.materials.map(x => [x, x]), j.material || 'Fill Sand')}${wkSel('yardId', 'Pickup yard', wk.yards.map(y => [y.id, y.name]), j.yardId || 'vbt')}</div>
    ${wkJobFields(j)}
    ${wkDays(date)}
    <div class="field"><label>Who hauls it</label>${wkCrew(date, out ? [] : [at.driver || ''], [])}</div>`,
    `<button type="button" class="btn ghost" id="wk-again">Save and add another</button><button type="button" class="btn primary" id="wk-save">Save job</button>`);
  const code = document.getElementById('wk-jobCode'), fill = () => { const k = wkKnown.jobs.find(x => x.jobCode && x.jobCode.toLowerCase() === code.value.trim().toLowerCase()); if (!k) return; for (const f of ['customer', 'siteName', 'address', 'city', 'lots', 'superName', 'superPhone', 'material', 'yardId']) { const el = document.getElementById('wk-' + f); if (el && k[f] && (!el.value || el.tagName === 'SELECT')) el.value = k[f]; } };
  code.onchange = fill; code.oninput = fill;
  const save = async again => {
    const body = { ...wkJobRead(), jobCode: wkV('jobCode'), customer: wkV('customer'), address: wkV('address'), city: wkV('city'), date: wkV('date'), ...wkCrewRead(m) };
    if (!body.date && (body.driverIds.length || body.haulers.length)) return toast('Pick the day for these drivers, or untick them', 'error');
    if (!body.date) delete body.date;
    const r = await wkSend('POST', '/api/schedule/orders', body); if (!r) return;
    wkKnown = null; m.remove(); toast('Job saved', 'success'); if (again) wkJob({ date: body.date, driver: at.driver });
  };
  document.getElementById('wk-save').onclick = () => save(false); document.getElementById('wk-again').onclick = () => save(true);
  m.querySelector('.modal-body').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); save(false); } });
  if (out) document.getElementById('wk-hauler').focus(); else code.focus();
}
const wkJobFields = (j, edit) => `${edit ? '' : `<div class="wk-row3">${wkF('siteName', 'Site name', j.siteName)}${wkF('address', 'Address or cross streets', j.address)}${wkF('city', 'City', j.city)}</div>`}
  <div class="wk-row3">${wkF('lots', 'Lots', j.lots)}${wkF('superName', 'Superintendent', j.superName)}${wkF('superPhone', 'His phone', j.superPhone, 'type="tel"')}</div>
  <div class="field-row">${wkF('tons', 'Total tons, if ordered by the ton', j.tons || '', 'type="number" min="0" step="0.1" inputmode="decimal"')}${wkF('note', 'Note for the driver', j.note)}</div>`;
const wkJobRead = () => Object.fromEntries(['siteName', 'lots', 'superName', 'superPhone', 'material', 'yardId', 'loads', 'tons', 'note'].filter(k => document.getElementById('wk-' + k)).map(k => [k, wkV(k)]));

function wkOpen(id) {
  const o = wkOrder(id); if (!o) return; const live = !o.closed;
  const date = wk.from > wk.today ? wk.from : wk.today;
  const m = wkModal(`${o.customer}${o.jobCode ? ' · ' + o.jobCode : ''}`, `
    <div class="wk-sum"><span><b>${o.ordered}</b> ordered</span><span><b>${o.delivered}</b> delivered</span><span class="${o.owed ? 'hot' : ''}"><b>${o.owed}</b> owed</span><span><b>${o.placed}</b> on a day</span></div>
    <div class="wk-help">${wkE(wkPlace(o))} · PO ${wkE(o.poNumber)}${o.before ? ` · ${o.before} delivered before the app` : ''}${o.byHaulers ? ` · <b>${o.byHaulers} by outside haulers: not in Ready to Bill, bill those by hand</b>` : ''}</div>
    ${o.closed ? `<div class="wk-warn">Closed by ${wkE(o.closed.by)}: ${wkE(o.closed.reason)}</div>` : ''}
    ${live ? `<div class="wk-row3">${wkF('loads', 'Loads ordered', o.loads, 'type="number" min="1" inputmode="numeric"')}${wkSel('material', 'Material', wk.materials.map(x => [x, x]), o.material)}${wkSel('yardId', 'Pickup yard', wk.yards.some(y => y.id === o.yardId) ? wk.yards.map(y => [y.id, y.name]) : [[o.yardId, o.yardName], ...wk.yards.map(y => [y.id, y.name])], o.yardId)}</div>${wkF('siteName', 'Site name', o.siteName)}${wkJobFields(o, true)}
      ${o.owed ? `<details class="wk-put" ${o.unplaced ? 'open' : ''}><summary>Put it on a day</summary>${wkDays(date)}${wkCrew(date, [], [])}<button type="button" class="btn ghost" id="wk-place">Put on this day</button></details>` : ''}` : ''}`,
    live ? `<button type="button" class="btn ghost" id="wk-end">${o.owed ? 'Rest not needed' : 'Close job'}</button><span style="flex:1"></span><button type="button" class="btn primary" id="wk-save">Save changes</button>` : '<button type="button" class="btn primary" id="wk-reopen">Reopen job</button>');
  const on = (i, f) => { const b = document.getElementById('wk-' + i); if (b) b.onclick = f; };
  on('save', async () => { if (await wkSend('PUT', '/api/schedule/orders/' + id, { ...wkJobRead(), rev: o.rev })) { m.remove(); toast('Saved', 'success'); } });
  on('place', async () => { const r = await wkSend('POST', `/api/schedule/orders/${id}/place`, { date: wkV('date'), ...wkCrewRead(m) }); if (r) { m.remove(); if (r.placed) toast('On the schedule', 'success'); } });
  on('reopen', async () => { if (await wkSend('POST', `/api/schedule/orders/${id}/close`, { reopen: true, rev: o.rev })) m.remove(); });
  on('end', () => {
    const c = wkModal('Close this job', `<p style="font-size:14px;line-height:1.5">${o.owed ? `${o.owed} loads will no longer be owed, and drivers who have not started lose it.` : 'It stays on record.'} You can reopen it.</p>${wkF('why', 'Reason', '')}`, '<button type="button" class="btn primary" id="wk-doclose">Close job</button>', 420); c.style.zIndex = 260; document.getElementById('wk-why').focus();
    document.getElementById('wk-doclose').onclick = async () => { if (await wkSend('POST', `/api/schedule/orders/${id}/close`, { reason: wkV('why'), rev: o.rev })) wkClose(); };
  });
}
function wkCell(loadId) {
  const e = wk.entries.find(x => x.loadId === loadId); if (!e) return; const o = e.orderId && wkOrder(e.orderId);
  if (!e.movable) { if (e.archived) return goTab('history'); return openLoadDetail(loadId); }
  const m = wkModal(`${e.customer} · ${wkDay(e.date, { weekday: 'long' })}`, `
    <div class="wk-help">${wkE(o ? wkPlace(o) : 'PO ' + e.poNumber)}${o && o.superName ? ` · ${wkE(o.superName)} ${wkE(o.superPhone)}` : ''}</div>
    <div class="field-row">${wkSel('driver', 'Driver', wk.drivers.map(x => [x.id, x.name]), e.driverId, 'No driver yet')}${wkSel('truck', 'Truck', wk.trucks.filter(t => t.id === e.truckUnitId || (!t.held && !t.unavailable)).map(t => [t.id, t.truckNum]), e.truckUnitId, 'No truck yet')}</div>
    <div class="field-row">${wkDays(e.date).replace(/<option value="">.*?<\/option>/, '')}${wkF('n', o ? 'His share of the loads' : 'Loads', e.loads, 'type="number" min="1" inputmode="numeric"')}</div>`,
    `${o ? '<button type="button" class="btn ghost" id="wk-off">Take off the schedule</button><button type="button" class="btn ghost" id="wk-job">Open the job</button>' : '<button type="button" class="btn ghost" id="wk-det">Load details</button>'}<span style="flex:1"></span><button type="button" class="btn primary" id="wk-save">Save</button>`, 520);
  const on = (i, f) => { const b = document.getElementById('wk-' + i); if (b) b.onclick = f; };
  on('job', () => { m.remove(); wkOpen(o.id); }); on('det', () => { m.remove(); openLoadDetail(loadId); });
  on('off', async () => { if (await wkSend('DELETE', '/api/schedule/entries/' + loadId)) { m.remove(); toast('Taken off — its loads are still owed'); } });
  document.getElementById('wk-driver').onchange = ev => { const x = wk.drivers.find(k => k.id === ev.target.value), t = document.getElementById('wk-truck'); t.value = x && [...t.options].some(k => k.value === x.defaultTruckId) ? x.defaultTruckId : ''; };
  on('save', async () => {
    const b = { was: { date: e.date, driverId: e.driverId } };
    if (wkV('driver') !== (e.driverId || '')) b.driverId = wkV('driver') || null;
    if (wkV('truck') !== (e.truckUnitId || '') || b.driverId !== undefined) b.truckUnitId = wkV('truck') || null;
    if (wkV('date') !== e.date) b.date = wkV('date'); if (wkV('n') !== String(e.loads)) b.loads = wkV('n');
    if (Object.keys(b).length === 1) return m.remove();
    if (await wkSend('PUT', '/api/schedule/entries/' + loadId, b)) m.remove();
  });
}
function wkRun(id) {
  const r = wk.runs.find(x => x.id === id); if (!r) return; const o = wkOrder(r.orderId) || {};
  const m = wkModal(`${r.haulerName} · ${wkDay(r.date, { weekday: 'long' })}`, `<div class="wk-help">${wkE(o.customer)} ${wkE(o.jobCode || '')} · ${wkE(o.material)} · ${o.owed} owed</div>
    <div class="field-row">${wkF('planned', 'Loads planned', r.planned, 'type="number" min="1" inputmode="numeric"')}${wkF('delivered', 'Loads delivered', r.delivered == null ? '' : r.delivered, 'type="number" min="0" inputmode="numeric" placeholder="fill in when they are done"')}</div>
    <div class="wk-help">${r.recordedBy ? `Recorded by ${wkE(r.recordedBy)}, ${new Date(r.recordedAt).toLocaleString()}. ` : ''}Outside haulers have no phone in the app, so you record their count. These loads count on the job but do not reach Ready to Bill.</div>`,
    `<button type="button" class="btn ghost" id="wk-off">Take off</button><button type="button" class="btn ghost" id="wk-job">Open the job</button><span style="flex:1"></span><button type="button" class="btn primary" id="wk-save">Save</button>`, 480);
  document.getElementById('wk-job').onclick = () => { m.remove(); wkOpen(r.orderId); };
  document.getElementById('wk-off').onclick = async () => { if (await wkSend('DELETE', '/api/schedule/runs/' + id)) m.remove(); };
  document.getElementById('wk-save').onclick = async () => { const b = { delivered: wkV('delivered') }; if (wkV('planned') !== String(r.planned)) b.planned = wkV('planned'); if (await wkSend('PUT', '/api/schedule/runs/' + id, b)) m.remove(); };
}

// ── Import a week from Excel: read, check, then save ─────────────────────────
let wkImp = null;
function wkImport() {
  const m = wkModal('Import a week from Excel', `<div class="wk-help">Choose the dispatch workbook. You check every job before anything is saved.</div><input type="file" id="wk-file" accept=".xlsx" aria-label="Excel file" style="margin:12px 0"><div id="wk-imp"></div>`, '<button type="button" class="btn primary" id="wk-commit" disabled>Save to the schedule</button>', 1180);
  let data = null; const read = async sheet => {
    const box = document.getElementById('wk-imp'); box.innerHTML = '<div class="wk-help">Reading…</div>';
    const r = await api('POST', '/api/schedule/import/preview', { file: data, sheet }); if (!r.ok) { box.innerHTML = `<div class="wk-warn">${wkE(r.error)}</div>`; return; }
    wkImp = r; wkImpPaint(read);
  };
  document.getElementById('wk-file').onchange = ev => { const f = ev.target.files[0]; if (!f) return; const fr = new FileReader(); fr.onload = () => { data = fr.result; read(); }; fr.readAsDataURL(f); };
  document.getElementById('wk-commit').onclick = async () => {
    const jobs = [...m.querySelectorAll('tr[data-i]')].filter(t => t.querySelector('.ip-on').checked).map(t => { const j = { ...wkImp.jobs[Number(t.dataset.i)] }; t.querySelectorAll('[data-k]').forEach(i => { j[i.dataset.k] = ['loads', 'delivered'].includes(i.dataset.k) ? Number(i.value) : i.value; }); j.note = (j.notes || []).join('; '); return j; });
    const miss = jobs.find(j => !j.yardId); if (miss) return toast(`Pick a pickup yard for ${miss.customer} ${miss.jobCode}`, 'error');
    const b = document.getElementById('wk-commit'); b.disabled = true;
    const r = await api('POST', '/api/schedule/import/commit', { jobs, dayNumbers: wkImp.dayNumbers, sheet: wkImp.sheet }); b.disabled = false;
    if (!r.ok) return toast(r.error || 'Nothing was saved', 'error');
    m.remove(); wkKnown = null; await Promise.all([renderSchedule(), loadAll()]);
    toast(`${r.orders} job${r.orders === 1 ? '' : 's'} saved${r.already ? `, ${r.already} already here` : ''}`, 'success'); (r.warnings || []).slice(0, 2).forEach(w => toast(w));
  };
}
function wkImpPaint(read) {
  const r = wkImp, box = document.getElementById('wk-imp'), past = r.dates.length && r.dates[r.dates.length - 1] < r.today;
  const inp = (k, v, w, t) => `<input data-k="${k}" value="${wkE(v)}" ${t ? `type="number" min="0"` : ''} style="width:${w}px" aria-label="${k}">`;
  const days = j => { const by = {}; j.entries.forEach(e => { (by[e.date] = by[e.date] || []).push(e.driverId ? (wk.drivers.find(x => x.id === e.driverId) || {}).name || e.driverId : e.haulerName + ' (outside)'); }); return Object.entries(by).map(([d, n]) => `<div class="${d < r.today ? 'old' : ''}">${wkDay(d, { weekday: 'short', month: 'numeric', day: 'numeric' })}: ${wkE(n.join(', '))}</div>`).join(''); };
  box.innerHTML = `<div class="wk-help" style="margin-bottom:8px">${r.sheets.length > 1 ? `Sheet <select id="wk-sheet">${r.sheets.map(s => `<option ${s === r.sheet ? 'selected' : ''}>${wkE(s)}</option>`).join('')}</select> · ` : ''}<b>${r.jobs.length} jobs</b> read from ${r.blocks} entries.
      ${past ? '<b>This week is in the past</b>, so no driver gets a load from it. Jobs that still owe loads land under Still owed.' : 'Days already gone only set the delivered count. Today and later go on the schedule.'}</div>
    <div class="wk-scroll" style="max-height:52vh"><table class="wk-imp"><thead><tr><th><input type="checkbox" id="ip-all" checked aria-label="All jobs"></th><th>Customer</th><th>Job code</th><th>Loads</th><th>Done</th><th>Material</th><th>Yard</th><th>Days</th><th>Site</th><th>Address</th><th>City</th><th>Lots</th><th>Superintendent</th><th>Phone</th></tr></thead><tbody>
    ${r.jobs.map((j, i) => `<tr data-i="${i}" class="${j.already ? 'have' : ''}"><td><input type="checkbox" class="ip-on" ${j.owed > 0 && !j.already ? 'checked' : ''} aria-label="Import ${wkE(j.customer)} ${wkE(j.jobCode)}"></td><td>${inp('customer', j.customer, 130)}</td><td>${inp('jobCode', j.jobCode, 88)}</td><td>${inp('loads', j.loads, 48, 1)}${j.tons ? `<small>${j.tons} tons</small>` : ''}</td><td>${inp('delivered', j.delivered, 48, 1)}</td>
      <td><select data-k="material" aria-label="material">${wk.materials.map(x => `<option ${x === j.material ? 'selected' : ''}>${wkE(x)}</option>`).join('')}</select></td>
      <td><select data-k="yardId" aria-label="yard" class="${j.yardId ? '' : 'need'}"><option value="">${j.yardText ? 'pick: ' + wkE(j.yardText) : 'pick a yard'}</option>${wk.yards.map(y => `<option value="${wkE(y.id)}" ${y.id === j.yardId ? 'selected' : ''}>${wkE(y.name)}</option>`).join('')}</select></td><td class="days">${days(j)}</td><td>${inp('siteName', j.siteName, 110)}</td><td>${inp('address', j.address, 150)}</td><td>${inp('city', j.city, 84)}</td><td>${inp('lots', j.lots, 90)}</td><td>${inp('superName', j.superName, 100)}</td><td>${inp('superPhone', j.superPhone, 104)}</td></tr>
      ${j.already || j.warnings.length || j.notes.length ? `<tr class="note"><td></td><td colspan="13">${j.already ? '<b>Already on the schedule from an earlier import.</b> ' : ''}${j.warnings.map(w => `⚠ ${wkE(w)}`).join(' · ')}${j.notes.length ? ` <span>Note: ${wkE(j.notes.join('; '))}</span>` : ''}</td></tr>` : ''}`).join('')}</tbody></table></div>
    ${r.skipped.length ? `<div class="wk-warn" style="margin-top:8px">Not read as a job (no load count): ${r.skipped.map(s => wkE(`${wkDay(s.date, { weekday: 'short' })} ${s.driver}: ${s.text}`)).join(' · ')}</div>` : ''}
    <div class="wk-help" style="margin-top:8px">Jobs with nothing left to deliver are unticked. A yard that is missing from the list is added on Vendors first.</div>`;
  const sh = document.getElementById('wk-sheet'); if (sh) sh.onchange = () => read(sh.value);
  document.getElementById('ip-all').onchange = e => box.querySelectorAll('tr:not(.have) .ip-on').forEach(x => { x.checked = e.target.checked; });
  document.getElementById('wk-commit').disabled = !r.jobs.length;
}
