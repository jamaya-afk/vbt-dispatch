// ── WEEKLY SCHEDULE ──────────────────────────────────────────────────────────
// The office's week: drivers across, days down. It is NOT a second schedule.
// What sits in a cell is a load — the same record Dispatch, the phones,
// approval and billing use — read by its deliveryDate, driver and truck.
//
// What this adds above the load is the ORDER: "15 loads of fill sand for BCI
// at Church and Fowler", owed as one number however many drivers haul it.
//   delivered = completed trips of its loads (live or archived, not voided)
//             + loads an outside hauler did (recorded by the office)
//             + loads delivered before the order was in the app (from the sheet)
//   owed      = ordered − delivered
// A driver's count on an order is his SHARE, not a limit: while the order owes
// loads he can haul another, and what he does not haul goes back to the order.
//
// The customer's job code is the PO number (one PO per job code, any number of
// orders under it). The office's own daily number (3083, 3084 …) covers a whole
// day and many customers, so it belongs to the day and is stamped on its loads.
const { parseSchedule } = require('./schedule-import');
const crypto = require('crypto');

module.exports = function schedule(app, d) {
  const { reqMgr } = d;
  const S = () => d.store();
  const orders = () => S().jobOrders;
  const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s + 'T12:00:00Z'));
  const addDays = (s, n) => new Date(Date.parse(s + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const mondayOf = s => addDays(s, -((new Date(s + 'T12:00:00Z').getUTCDay() + 6) % 7));
  const txt = (v, n = 160) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  const who = req => req.session.user.displayName || req.session.user.username;
  class Refuse extends Error { constructor(status, error, extra) { super(error); this.refuse = { status, body: { error, ...(extra || {}) } }; } }
  // Every write here is one unit: a refusal after the first change puts the
  // store back to what is saved. (Writes run one at a time, so one flag does.)
  let dirty = false; const mark = () => { dirty = true; };
  const route = fn => async (req, res) => {
    dirty = false;
    try { const out = await fn(req); await d.save(); res.json({ success: true, ...(out || {}) }); }
    catch (e) {
      if (!e.refuse) throw e;
      if (dirty) d.rollback();
      res.status(e.refuse.status).json(e.refuse.body);
    }
  };

  // ── The arithmetic ─────────────────────────────────────────────────────────
  const loadsOf = (orderId, all) => (all || d.allLoads()).filter(l => l.orderId === orderId && !l.voided);
  const openTrip = l => (l.trips || []).some(t => t && t.timestamps && t.timestamps.start && !t.timestamps.completed);
  const submitted = l => l.approvalStatus === 'submitted' || l.approvalStatus === 'approved';
  const loadRemainder = l => submitted(l) ? 0 : Math.max(0, (Number(l.loadsAssigned) || 0) - d.completedTripCount(l));
  function orderTotals(o, all) {
    const mine = loadsOf(o.id, all), today = d.today();
    const byDrivers = mine.reduce((n, l) => n + d.completedTripCount(l), 0);
    const byHaulers = (o.haulerRuns || []).reduce((n, r) => n + (Number(r.delivered) || 0), 0);
    const delivered = byDrivers + byHaulers + (Number(o.deliveredBefore) || 0);
    const owed = o.closed ? 0 : Math.max(0, (Number(o.loads) || 0) - delivered);
    // Placed = shares still to haul, today or later. A share left on a past
    // day is not a plan any more: those loads read as owed and not placed.
    const placed = mine.filter(l => l.deliveryDate >= today || openTrip(l)).reduce((n, l) => n + loadRemainder(l), 0)
      + (o.haulerRuns || []).filter(r => r.date >= today && r.delivered == null).reduce((n, r) => n + (Number(r.planned) || 0), 0);
    return { ordered: Number(o.loads) || 0, delivered, byDrivers, byHaulers, before: Number(o.deliveredBefore) || 0, owed, placed, unplaced: Math.max(0, owed - placed), underWay: mine.filter(openTrip).length };
  }
  const orderById = id => orders().find(o => o.id === id) || null;
  // Loads a driver may still start on the order: owed, less trips already out.
  const available = o => { const t = orderTotals(o); return Math.max(0, t.owed - t.underWay); };

  // ── Used by the driver's trip steps (server.js) ────────────────────────────
  // Asked before a NEW trip is created on a load of an order.
  function beforeStart(l, user) {
    const o = l.orderId && orderById(l.orderId); if (!o) return null;
    if (available(o) <= 0) return { status: 409, body: { error: `This job has all its loads (${orderTotals(o).ordered} ordered). Nothing more to haul on it — submit what you delivered, or call dispatch.`, code: 'job_complete' } };
    if ((Number(l.loadsDelivered) || 0) >= (Number(l.loadsAssigned) || 0)) {
      l.loadsAssigned = (Number(l.loadsDelivered) || 0) + 1; l.allTripsDone = false;
      d.log(user, 'extended-share', l.id, { orderId: o.id, loadsAssigned: l.loadsAssigned });
    }
    return null;
  }
  // The driver is done on this load: the part of his share he did not haul
  // goes back to the order. It is not an incomplete delivery.
  function onSubmit(l, user) {
    if (!l.orderId || !orderById(l.orderId)) return;
    const back = (Number(l.loadsAssigned) || 0) - (Number(l.loadsDelivered) || 0);
    if (back > 0) { l.loadsAssigned = l.loadsDelivered; d.log(user, 'returned-share', l.id, { orderId: l.orderId, returned: back }); }
    l.isPartial = false; l.allTripsDone = true;
  }
  function forDriver(l) {
    const o = l.orderId && orderById(l.orderId); if (!o) return null;
    const t = orderTotals(o), done = d.completedTripCount(l);
    return { orderId: o.id, siteName: o.siteName || '', lots: o.lots || '', superName: o.superName || '', superPhone: o.superPhone || '', note: o.note || '', ordered: t.ordered, delivered: t.delivered, owed: t.owed, share: Number(l.loadsAssigned) || 0,
      myTotal: Math.max(1, done + (openTrip(l) ? 1 : 0) + available(o)) };
  }
  function fingerprint() {
    return crypto.createHash('sha1').update(JSON.stringify([orders().map(o => [o.id, o.rev, o.closed ? 1 : 0, o.haulerRuns]), S().scheduleDays, (S().haulers || []).length])).digest('hex').slice(0, 10);
  }

  // ── Reading a week ─────────────────────────────────────────────────────────
  function orderPublic(o, all) {
    const po = d.findPo(o.poId) || {};
    const yard = (S().vendors || []).find(v => v.id === o.yardId);
    const days = [...new Set([...loadsOf(o.id, all).map(l => l.deliveryDate), ...(o.haulerRuns || []).map(r => r.date)])].sort();
    return { id: o.id, rev: o.rev, poId: o.poId, poNumber: po.poNumber || '', customer: po.customer || '', jobCode: po.jobCode || '', address: po.address || '', city: po.city || '', siteName: o.siteName || '', lots: o.lots || '',
      superName: o.superName || '', superPhone: o.superPhone || '', material: o.material, loads: o.loads, tons: o.tons || null, yardId: o.yardId, yardName: yard ? yard.name : '', note: o.note || '', orderedOn: o.orderedOn, closed: o.closed || null, ...orderTotals(o, all), lastDay: days[days.length - 1] || '', hasCrew: (o.crew || []).length > 0 || loadsOf(o.id, all).some(l => l.truckId) };
  }
  app.get('/api/schedule', reqMgr, (req, res) => {
    const today = d.today();
    const from = mondayOf(isDay(req.query.week) ? req.query.week : today), to = addDays(from, 6);
    const all = d.allLoads(), inWeek = x => x >= from && x <= to;
    const rows = d.calendarRows(from, to);
    const entries = Object.entries(rows).flatMap(([date, rs]) => rs.map(r => {
      const l = all.find(x => x.id === r.id) || {};
      return { loadId: r.id, date, orderId: l.orderId || null, driverId: l.truckId || null, driverName: r.driverName || '', truckUnitId: l.truckUnitId || null, truckNum: r.truckNum || '', poNumber: r.poNumber, customer: r.customer, material: r.material,
        loads: Number(l.loadsAssigned) || 0, delivered: Number(r.loadsDelivered) || 0, bucket: r.bucket, archived: !!r.archived, movable: !r.archived && d.isOperational(l), conflicts: r.conflicts || [], auto: !!l.shareAuto };
    }));
    const shown = new Set(entries.map(e => e.orderId).filter(Boolean));
    const list = orders().map(o => orderPublic(o, all)).filter(o => shown.has(o.id) || o.owed > 0 || (orderById(o.id).haulerRuns || []).some(r => inWeek(r.date)));
    const runs = orders().flatMap(o => (o.haulerRuns || []).filter(r => inWeek(r.date)).map(r => ({ ...r, orderId: o.id })));
    const days = Array.from({ length: 7 }, (_, i) => addDays(from, i)).filter((x, i) => i < 6 || entries.some(e => e.date === x) || runs.some(r => r.date === x))
      .map(date => ({ date, number: (S().scheduleDays[date] || {}).number || '' }));
    res.json({ ok: true, from, to, today, days, entries, runs, orders: list,
      drivers: (S().drivers || []).filter(x => x.active !== false).map(x => ({ id: x.id, name: x.name || x.id, off: x.status === 'off', defaultTruckId: x.defaultTruckId || null })),
      trucks: (S().trucks || []).filter(t => t.active !== false).map(t => ({ id: t.id, truckNum: t.truckNum, held: !!d.truckHold(t.id), unavailable: t.status === 'maintenance' || t.status === 'out-of-service' })),
      yards: (S().vendors || []).filter(v => v.active !== false).map(v => ({ id: v.id, name: v.name })),
      haulers: (S().haulers || []).filter(h => h.active !== false), materials: d.materials });
  });
  // What has been typed before, so a job is typed once: code → the rest.
  app.get('/api/schedule/known', reqMgr, (req, res) => {
    const seen = new Map();
    for (const o of [...orders()].reverse()) { const p = orderPublic(o, []); const k = (p.customer + '|' + (p.jobCode || p.address)).toLowerCase(); if (!seen.has(k)) seen.set(k, { customer: p.customer, jobCode: p.jobCode, siteName: p.siteName, address: p.address, city: p.city, lots: p.lots, superName: p.superName, superPhone: p.superPhone, material: p.material, yardId: p.yardId }); }
    for (const p of [...S().pos].reverse()) { const k = (p.customer + '|' + (p.jobCode || p.address)).toLowerCase(); if (!seen.has(k) && (p.jobCode || p.address)) seen.set(k, { customer: p.customer, jobCode: p.jobCode || '', siteName: p.job && p.job !== p.customer ? p.job : '', address: p.address, city: p.city, lots: '', superName: '', superPhone: '', material: ((p.materials || [])[0] || {}).material || '', yardId: p.plannedVendorId || 'vbt' }); }
    res.json({ ok: true, jobs: [...seen.values()].slice(0, 400), customers: (S().customers || []).filter(c => c.active !== false).map(c => c.name).sort() });
  });

  // ── Orders ─────────────────────────────────────────────────────────────────
  function readOrder(b, old) {
    const o = {};
    const get = (k, n) => b[k] === undefined && old ? old[k] || '' : txt(b[k], n);
    for (const [k, n] of [['siteName', 80], ['lots', 200], ['superName', 60], ['superPhone', 40], ['note', 500]]) o[k] = get(k, n);
    const loads = b.loads === undefined && old ? old.loads : Number(b.loads);
    if (!Number.isInteger(loads) || loads < 1 || loads > 500) throw new Refuse(400, 'Loads must be a whole number, 1 or more');
    o.loads = loads;
    o.material = b.material === undefined && old ? old.material : String(b.material || '');
    if (!d.materials.includes(o.material)) throw new Refuse(400, 'Pick the material');
    const tons = b.tons === undefined && old ? old.tons : (b.tons === '' || b.tons == null ? null : Number(b.tons));
    if (tons != null && !(tons > 0 && tons <= loads * 40)) throw new Refuse(400, 'Tons must be more than 0 and fit in that many loads');
    o.tons = tons || null;
    o.yardId = b.yardId === undefined && old ? old.yardId : String(b.yardId || '');
    const y = (S().vendors || []).find(v => v.id === o.yardId);
    if (!y) throw new Refuse(400, 'Pick the pickup yard');
    if (y.active === false && (!old || old.yardId !== o.yardId)) throw new Refuse(400, `${y.name} is inactive — pick an active yard`);
    return o;
  }
  // The PO an order belongs to: the live PO carrying the job code, or a new one.
  function poForJob(b, firstDay, user, notes) {
    const customer = d.canonicalCustomer(b.customer); if (!customer) throw new Refuse(400, 'Customer is required');
    const code = txt(b.jobCode, 40), address = txt(b.address), city = txt(b.city, 60);
    if (!code && !address && !city) throw new Refuse(400, 'Give a job code or an address');
    const same = p => d.customerKey(p.customer) === d.customerKey(customer);
    const siteOf = (a, c) => d.jobsiteKey(String(a || '').replace(/&/g, ' and ').replace(/\s+/g, ' '), c);
    const site = siteOf(address, city), blank = !address && !city;
    const taken = code ? d.findPoByNumber(code) : null;
    if (taken && !same(taken)) throw new Refuse(409, `Job code ${code} is already ${taken.customer}'s. Check the customer or the code.`, { code: 'code_taken' });
    // A job is its code AND its address: the office uses one code at two sites.
    const mine = S().pos.filter(p => same(p) && (code ? (String(p.jobCode || '').toLowerCase() === code.toLowerCase() || p === taken) : (p.fromSchedule && !p.jobCode)));
    const hit = mine.find(p => siteOf(p.address, p.city) === site) || (code && (blank || mine.some(p => !p.address && !p.city)) ? mine[0] : null);
    if (hit) return hit;
    if (mine.length && notes) notes.push(`${code} is also on file at ${[mine[0].address, mine[0].city].filter(Boolean).join(', ')}. This address was added as its own PO.`);
    let number = code;
    for (let i = 2; number && d.findPoByNumber(number); i++) number = `${code} (${i})`;   // also when the first one is in the archive
    mark();
    return d.createPo({ poNumber: number, customer, job: txt(b.siteName, 80) || customer, jobCode: code, address, city, deliveryDate: firstDay, plannedVendorId: b.yardId, fromSchedule: true }, user);
  }
  function createOrder(b, req, extra, notes) {
    const fields = readOrder(b);
    const orderedOn = isDay(b.orderedOn) ? b.orderedOn : d.today();
    const before = Number(b.deliveredBefore) || 0;
    if (!Number.isInteger(before) || before < 0 || before > fields.loads) throw new Refuse(400, 'Loads already delivered must be between 0 and the loads ordered');
    const po = poForJob(b, isDay(b.firstDay) ? b.firstDay : orderedOn, req.session.user, notes);
    const o = { id: d.genId('JO', id => !!orderById(id)), rev: 1, poId: po.id, ...fields, orderedOn, deliveredBefore: before, haulerRuns: [], closed: null, createdAt: new Date().toISOString(), createdBy: who(req), ...(extra || {}) };
    mark(); orders().push(o);
    d.log(req.session.user, 'created-order', o.id, { poNumber: po.poNumber, customer: po.customer, material: o.material, loads: o.loads, ...(before ? { deliveredBefore: before } : {}) });
    return o;
  }
  const touch = o => { o.rev = (o.rev || 1) + 1; };
  const need = (req) => { const o = orderById(req.params.id); if (!o) throw new Refuse(404, 'Order not found'); return o; };
  const fresh = (o, rev) => { if (rev !== undefined && Number(rev) !== o.rev) throw new Refuse(409, 'Someone changed this job while it was open. It now shows the current record — check it and save again.', { code: 'stale_order' }); };

  app.post('/api/schedule/orders', reqMgr, route(async req => {
    const b = req.body || {};
    const placing = (b.driverIds || []).length || (b.haulers || []).length;
    const notes = [], o = createOrder({ ...b, firstDay: b.date }, req, null, notes);
    const placed = placing ? place(o, b, req) : { placed: 0, warnings: [] };
    return { order: orderPublic(o), ...placed, warnings: [...notes, ...placed.warnings] };
  }));
  app.put('/api/schedule/orders/:id', reqMgr, route(async req => {
    const o = need(req), b = req.body || {}; fresh(o, b.rev);
    const next = readOrder(b, o), t = orderTotals(o);
    if (next.loads < t.delivered) throw new Refuse(400, `${t.delivered} loads are already delivered — the order cannot be fewer. To stop here, close the order.`);
    if (next.material !== o.material && loadsOf(o.id).some(l => !d.isOperational(l))) throw new Refuse(409, 'Loads of this material are already hauled or under way. Add a new order for a different material.');
    if (b.deliveredBefore !== undefined) {
      const n = Number(b.deliveredBefore); if (!Number.isInteger(n) || n < 0) throw new Refuse(400, 'Loads already delivered must be a whole number');
      if (n !== (o.deliveredBefore || 0)) { if (!txt(b.reason)) throw new Refuse(400, 'Say why the delivered-before count changes'); next.deliveredBefore = n; }
    }
    const changes = {}; for (const k of Object.keys(next)) if (String(next[k] ?? '') !== String(o[k] ?? '')) changes[k] = { from: o[k] ?? '', to: next[k] ?? '' };
    if (!Object.keys(changes).length) return { order: orderPublic(o) };
    Object.assign(o, next); touch(o);
    // Work not begun follows the order; anything hauled keeps its facts.
    if (changes.material || changes.yardId || changes.tons || changes.loads) for (const l of loadsOf(o.id).filter(d.isOperational)) d.repriceLoad(l, { material: o.material, yardId: o.yardId, tonsPerLoad: o.tons ? o.tons / o.loads : null });
    if (changes.loads || changes.deliveredBefore) for (const day of new Set(loadsOf(o.id).filter(l => l.shareAuto && d.isOperational(l) && l.deliveryDate >= d.today()).map(l => l.deliveryDate))) rebalance(o, day);
    d.log(req.session.user, 'updated-order', o.id, { changes, ...(txt(b.reason) ? { reason: txt(b.reason) } : {}) });
    return { order: orderPublic(o) };
  }));
  app.post('/api/schedule/orders/:id/close', reqMgr, route(async req => {
    const o = need(req), b = req.body || {}; fresh(o, b.rev);
    if (b.reopen) { if (!o.closed) throw new Refuse(409, 'This order is open'); d.log(req.session.user, 'reopened-order', o.id, { was: o.closed }); o.closed = null; touch(o); return { order: orderPublic(o) }; }
    if (o.closed) throw new Refuse(409, 'This order is already closed');
    const reason = txt(b.reason, 300); if (reason.length < 3) throw new Refuse(400, 'Say why the rest is not needed');
    const t = orderTotals(o);
    if (t.underWay) throw new Refuse(409, 'A driver has a trip under way on this order. Close it when he is done.');
    const dropped = dropUnstarted(o, () => true);
    o.closed = { at: new Date().toISOString(), by: who(req), reason, notNeeded: t.owed }; touch(o);
    d.log(req.session.user, 'closed-order', o.id, { reason, delivered: t.delivered, ordered: t.ordered, notNeeded: t.owed, sharesRemoved: dropped });
    return { order: orderPublic(o), removed: dropped };
  }));

  // ── Placing work on a day ──────────────────────────────────────────────────
  function dropUnstarted(o, pred) {
    const gone = loadsOf(o.id, S().loads).filter(l => d.isOperational(l) && pred(l)).map(l => l.id);
    if (gone.length) { S().loads = S().loads.filter(l => !gone.includes(l.id)); d.refreshPo(o.poId); }
    return gone.length;
  }
  // Shares nobody typed are split evenly over the day's drivers and haulers,
  // from what the order still owes and no other day has taken.
  function rebalance(o, date) {
    const auto = loadsOf(o.id, S().loads).filter(l => l.deliveryDate === date && l.shareAuto && d.isOperational(l));
    const runs = (o.haulerRuns || []).filter(r => r.date === date && r.auto && r.delivered == null);
    const n = auto.length + runs.length; if (!n) return;
    auto.forEach(l => { l.loadsAssigned = 0; }); runs.forEach(r => { r.planned = 0; });
    const free = orderTotals(o).unplaced;
    [...auto, ...runs].forEach((x, i) => { const v = Math.max(1, Math.floor(free / n) + (i < free % n ? 1 : 0)); if (x.loadsAssigned !== undefined) x.loadsAssigned = v; else x.planned = v; });
    d.refreshPo(o.poId);
  }
  function checkTruck(id, driverId, date, loadId, force, warnings) {
    if (!id) return null;
    const t = (S().trucks || []).find(x => x.id === id); if (!t) throw new Refuse(400, 'Unknown truck');
    if (t.active === false || t.status === 'maintenance' || t.status === 'out-of-service') throw new Refuse(400, `${t.truckNum} is ${t.active === false ? 'deactivated' : 'in the shop'}`);
    const hold = d.truckHold(id); if (hold) throw new Refuse(409, d.holdMessage(hold), { code: 'vehicle_held' });
    const c = d.conflicts({ id: loadId || 'the new load', poId: '', deliveryDate: date, truckId: null, truckUnitId: null, trailerId: null, driverName: '', trips: [], approvalStatus: 'pending', voided: false }, { driverId: driverId || undefined, truckUnitId: id }, { skipDriverBusy: true }).filter(x => x.type === 'truck-busy' && x.loadId !== loadId);
    if (c.length && !force) throw new Refuse(409, c.map(x => x.message).join(' '), { code: 'assignment_conflict', conflicts: c });
    if (c.length) warnings.push(...c.map(x => x.message));
    return t;
  }
  function checkDriver(id, date) {
    const dr = (S().drivers || []).find(x => x.id === id && x.active !== false); if (!dr) throw new Refuse(400, 'Unknown or inactive driver');
    if (dr.status === 'off' && date === d.today()) throw new Refuse(400, `${dr.name || dr.id} is marked off today`);
    return dr;
  }
  function moveLoad(l, date, req, reason) {
    if (l.deliveryDate === date) return;
    mark();
    if (!l.originalScheduledDate) l.originalScheduledDate = l.deliveryDate;
    (l.moveHistory = l.moveHistory || []).push({ from: l.deliveryDate, to: date, reason, movedBy: req.session.user.username, movedAt: new Date().toISOString(), scope: 'schedule' });
    l.deliveryDate = date; stampNumber(l);
  }
  const stampNumber = l => { l.officeNumber = (S().scheduleDays[l.deliveryDate] || {}).number || ''; };
  // b: { date, driverIds:[…], trucks:{driverId:truckId}, share:{driverId:n}, haulers:[{haulerId|name, planned}], force }
  function place(o, b, req, opt = {}) {
    const date = b.date, warnings = [];
    if (!isDay(date)) throw new Refuse(400, 'Pick the day');
    if (date < d.today()) throw new Refuse(400, 'That day has passed — put the work on today or later');
    if (o.closed) throw new Refuse(409, 'This order is closed. Reopen it first.');
    if (orderTotals(o).owed <= 0) throw new Refuse(409, 'This order owes nothing — all its loads are delivered. Raise the loads ordered, or add a new order.', { code: 'nothing_owed' });
    const po = S().pos.find(p => p.id === o.poId); if (!po) throw new Refuse(409, 'The PO of this order is in the archive. Unarchive it, or add the job again.');
    let added = 0;
    for (const id of [...new Set((b.driverIds || []).map(String))]) {
      checkDriver(id, date);
      const mine = loadsOf(o.id, S().loads).filter(l => l.truckId === id);
      if (mine.some(l => l.deliveryDate === date && !submitted(l))) { if (!opt.quiet) warnings.push(`${id} already has this job that day`); continue; }
      const typed = b.share && b.share[id] !== undefined && b.share[id] !== '' ? Number(b.share[id]) : null;
      if (typed !== null && !(Number.isInteger(typed) && typed >= 1)) throw new Refuse(400, 'A driver\'s loads must be a whole number, 1 or more');
      let truckId = (b.trucks || {})[id] || null;
      const old = mine.find(l => l.deliveryDate < d.today() && d.isOperational(l));   // his unstarted share from an earlier day comes along
      if (opt.dropTruck) { try { checkTruck(truckId, id, date, old && old.id, false, warnings); } catch (e) { if (!e.refuse) throw e; warnings.push(`${id}: no truck set — ${e.message}`); truckId = null; } }
      else checkTruck(truckId, id, date, old && old.id, b.force === true, warnings);
      let l = old;
      if (l) { moveLoad(l, date, req, 'carried forward on the weekly schedule'); l.truckUnitId = truckId || l.truckUnitId; }
      else {
        l = d.makeLoad({ ...po, deliveryDate: date }, { truckId: id, truckUnitId: truckId, material: o.material, loadsAssigned: typed || 1, vendorId: o.yardId });
        l.orderId = o.id; if (o.tons) l.tonsPerLoad = Math.round(o.tons / o.loads * 100) / 100;
        mark(); stampNumber(l); S().loads.push(l);
      }
      l.shareAuto = typed === null; if (typed) l.loadsAssigned = typed;
      added++;
    }
    for (const h of (b.haulers || [])) {
      const name = txt(h.name || ((S().haulers || []).find(x => x.id === h.haulerId) || {}).name, 60); if (!name) throw new Refuse(400, 'Name the outside hauler');
      let rec = S().haulers.find(x => x.name.toLowerCase() === name.toLowerCase());
      mark(); if (!rec) { rec = { id: d.genId('HL', id => S().haulers.some(x => x.id === id)), name, active: true }; S().haulers.push(rec); }
      if (o.haulerRuns.some(r => r.date === date && r.haulerId === rec.id)) { warnings.push(`${rec.name} already has this job that day`); continue; }
      const n = h.planned === undefined || h.planned === '' || h.planned === null ? null : Number(h.planned);
      if (n !== null && !(Number.isInteger(n) && n >= 1)) throw new Refuse(400, 'Outside hauler loads must be a whole number, 1 or more');
      o.haulerRuns.push({ id: d.genId('HR'), date, haulerId: rec.id, haulerName: rec.name, planned: n || 1, auto: n === null, delivered: null });
      added++;
    }
    if (!added && !warnings.length) throw new Refuse(400, 'Pick at least one driver or outside hauler');
    touch(o); rebalance(o, date); d.refreshPo(o.poId);
    if (added) d.log(req.session.user, 'scheduled-order', o.id, { date, drivers: b.driverIds || [], haulers: (b.haulers || []).map(h => h.name || h.haulerId), ...(warnings.length ? { warnings } : {}) });
    return { placed: added, warnings };
  }
  app.post('/api/schedule/orders/:id/place', reqMgr, route(async req => { const o = need(req); const r = place(o, req.body || {}, req); return { ...r, order: orderPublic(o) }; }));

  // Move, reassign, re-truck or re-share one cell. `was` is what the screen
  // showed; if the record no longer reads that way the change is refused.
  const loadFor = req => { const l = S().loads.find(x => x.id === req.params.loadId); if (!l) throw new Refuse(404, 'That load is gone — someone removed it'); if (!d.isOperational(l)) throw new Refuse(409, 'That load is already started or finished. Use Dispatch to change it.', { code: 'not_movable' }); return l; };
  app.put('/api/schedule/entries/:loadId', reqMgr, route(async req => {
    const l = loadFor(req), b = req.body || {}, warnings = [];
    const was = b.was || {};
    if ((was.driverId !== undefined && (was.driverId || null) !== (l.truckId || null)) || (was.date !== undefined && was.date !== l.deliveryDate)) throw new Refuse(409, 'Someone moved this load while the screen was open. It now shows the current schedule.', { code: 'stale_entry' });
    const from = { date: l.deliveryDate, driver: l.truckId, truck: l.truckUnitId, loads: l.loadsAssigned };
    const date = b.date === undefined ? l.deliveryDate : b.date, driverId = b.driverId === undefined ? l.truckId : (b.driverId || null);
    if (!isDay(date)) throw new Refuse(400, 'Pick the day');
    if (date !== l.deliveryDate && date < d.today()) throw new Refuse(400, 'That day has passed');
    const o = l.orderId && orderById(l.orderId);
    if (driverId !== l.truckId && driverId) checkDriver(driverId, date);
    if (o && driverId && (driverId !== l.truckId || date !== l.deliveryDate) && loadsOf(o.id, S().loads).some(x => x.id !== l.id && x.truckId === driverId && x.deliveryDate === date && !submitted(x))) throw new Refuse(409, 'That driver already has this job that day', { code: 'already_there' });
    // A different driver does not inherit the truck of the one before him.
    const truckId = b.truckUnitId !== undefined ? (b.truckUnitId || null) : (driverId !== l.truckId ? null : l.truckUnitId);
    if (truckId && (truckId !== l.truckUnitId || date !== l.deliveryDate || driverId !== l.truckId)) checkTruck(truckId, driverId, date, l.id, b.force === true, warnings);
    if (b.loads !== undefined) {
      const n = Number(b.loads); if (!Number.isInteger(n) || n < 1) throw new Refuse(400, 'Loads must be a whole number, 1 or more');
      if (n !== l.loadsAssigned) { l.loadsAssigned = n; l.shareAuto = false; }
    }
    const oldDate = l.deliveryDate;
    moveLoad(l, date, req, 'moved on the weekly schedule');
    if (driverId !== l.truckId) { l.truckId = driverId; l.driverName = driverId ? ((S().drivers || []).find(x => x.id === driverId) || {}).name || driverId : ''; l.status = driverId ? 'active' : 'unassigned'; }
    l.truckUnitId = truckId;
    if (o) { touch(o); rebalance(o, date); if (oldDate !== date && oldDate >= d.today()) rebalance(o, oldDate); }
    d.refreshPo(l.poId);
    d.log(req.session.user, 'changed-schedule', l.id, { from, to: { date, driver: driverId, truck: truckId, loads: l.loadsAssigned }, ...(warnings.length ? { conflictsOverridden: warnings } : {}) });
    return { warnings };
  }));
  app.delete('/api/schedule/entries/:loadId', reqMgr, route(async req => {
    const l = loadFor(req), o = l.orderId && orderById(l.orderId);
    if (!o) throw new Refuse(409, 'This load was not placed from the schedule. Remove it from Dispatch or its PO.');
    mark(); S().loads = S().loads.filter(x => x.id !== l.id);
    touch(o); if (l.deliveryDate >= d.today()) rebalance(o, l.deliveryDate); d.refreshPo(o.poId);
    d.log(req.session.user, 'removed-from-schedule', l.id, { orderId: o.id, date: l.deliveryDate, driver: l.driverName });
    return { order: orderPublic(o) };
  }));

  // ── Outside haulers: no phone, so the office records what they delivered ───
  const runFor = req => { for (const o of orders()) { const r = (o.haulerRuns || []).find(x => x.id === req.params.runId); if (r) return { o, r }; } throw new Refuse(404, 'That entry is gone'); };
  app.put('/api/schedule/runs/:runId', reqMgr, route(async req => {
    const { o, r } = runFor(req), b = req.body || {}, from = { ...r };
    if (b.planned !== undefined) { const n = Number(b.planned); if (!Number.isInteger(n) || n < 1) throw new Refuse(400, 'Loads must be a whole number, 1 or more'); if (n !== r.planned) { r.planned = n; r.auto = false; } }
    if (b.date !== undefined && b.date !== r.date) { if (!isDay(b.date)) throw new Refuse(400, 'Pick the day'); if (r.delivered != null) throw new Refuse(409, 'Its loads are already recorded as delivered on that day'); r.date = b.date; }
    if (b.delivered !== undefined) {
      const n = b.delivered === '' || b.delivered === null ? null : Number(b.delivered);
      if (n !== null && (!Number.isInteger(n) || n < 0)) throw new Refuse(400, 'Delivered must be a whole number');
      if (n && r.date > d.today()) throw new Refuse(400, 'That day has not come yet');
      if (n) { const t = orderTotals(o); const rest = t.ordered - (t.delivered - (Number(r.delivered) || 0)); if (n > rest) throw new Refuse(400, `Only ${rest} of the ${t.ordered} loads are left for ${r.haulerName}`); }
      r.delivered = n; r.recordedBy = n === null ? '' : who(req); r.recordedAt = n === null ? '' : new Date().toISOString();
    }
    touch(o); d.log(req.session.user, 'recorded-outside-hauler', o.id, { hauler: r.haulerName, from: { date: from.date, planned: from.planned, delivered: from.delivered }, to: { date: r.date, planned: r.planned, delivered: r.delivered } });
    return { order: orderPublic(o) };
  }));
  app.delete('/api/schedule/runs/:runId', reqMgr, route(async req => {
    const { o, r } = runFor(req);
    if (r.delivered) throw new Refuse(409, `${r.haulerName} has ${r.delivered} loads recorded as delivered. Clear that number first.`);
    o.haulerRuns = o.haulerRuns.filter(x => x !== r); touch(o); rebalance(o, r.date);
    d.log(req.session.user, 'removed-outside-hauler', o.id, { hauler: r.haulerName, date: r.date });
    return { order: orderPublic(o) };
  }));

  // ── The day's office number, and carrying the owed work forward ────────────
  app.put('/api/schedule/days/:date', reqMgr, route(async req => {
    const date = req.params.date; if (!isDay(date)) throw new Refuse(400, 'Bad date');
    const number = txt((req.body || {}).number, 20), was = (S().scheduleDays[date] || {}).number || '';
    if (number) S().scheduleDays[date] = { number }; else delete S().scheduleDays[date];
    // Loads already submitted or approved keep the number they were hauled under.
    let n = 0; for (const l of S().loads) if (l.deliveryDate === date && !l.voided && !submitted(l) && (l.officeNumber || '') === was) { l.officeNumber = number; n++; }
    d.log(req.session.user, 'set-day-number', date, { from: was, to: number, loads: n });
    return { number };
  }));
  // Every open order with loads nobody has placed goes onto `date`, with the
  // drivers and trucks it had the last time it was scheduled.
  app.post('/api/schedule/carry', reqMgr, route(async req => {
    const date = (req.body || {}).date, only = (req.body || {}).orderId;
    if (!isDay(date) || date < d.today()) throw new Refuse(400, 'Pick today or a later day');
    const out = { date, carried: [], skipped: [], cleared: 0, warnings: [] };
    for (const o of orders().filter(x => !x.closed && (!only || x.id === only))) {
      const t = orderTotals(o);
      if (t.owed <= 0) { const n = dropUnstarted(o, l => l.deliveryDate < d.today()); if (n) { out.cleared += n; touch(o); d.log(req.session.user, 'cleared-unused-shares', o.id, { shares: n }); } continue; }
      if (t.unplaced <= 0) continue;
      const label = `${(d.findPo(o.poId) || {}).customer || ''} — ${o.material}`;
      const past = loadsOf(o.id).filter(l => l.deliveryDate < date && l.truckId), last = past.map(l => l.deliveryDate).sort().pop();
      const crew = (last ? past.filter(l => l.deliveryDate === last) : o.crew || []).filter(l => (S().drivers || []).some(x => x.id === l.truckId && x.active !== false && !(x.status === 'off' && date === d.today())));
      if (!crew.length) { out.skipped.push({ orderId: o.id, label, why: 'no driver on it before — place it yourself' }); continue; }
      const r = place(o, { date, driverIds: crew.map(l => l.truckId), trucks: Object.fromEntries(crew.map(l => [l.truckId, l.truckUnitId])) }, req, { dropTruck: true, quiet: true });
      if (r.placed) out.carried.push({ orderId: o.id, label, loads: t.unplaced }); out.warnings.push(...r.warnings);
    }
    return out;
  }));

  // ── The Excel week: read, checked by a person, then saved in one go ────────
  const importCtx = () => ({ drivers: (S().drivers || []).filter(x => x.active !== false).map(x => ({ id: x.id, name: x.name || x.id })), trucks: (S().trucks || []).filter(t => t.active !== false), yards: (S().vendors || []).filter(v => v.active !== false) });
  // Who was on it the last day the sheet shows: what "the same drivers" means
  // for a job whose days are already past.
  const lastCrew = j => { const es = (j.entries || []).filter(e => e.driverId && isDay(e.date)), last = es.map(e => e.date).sort().pop(); return es.filter(e => e.date === last).map(e => ({ truckId: String(e.driverId), truckUnitId: e.truckUnitId || null })); };
  const importKey = j => crypto.createHash('sha1').update([j.key, j.orderedOn].join('|')).digest('hex').slice(0, 16);
  app.post('/api/schedule/import/preview', reqMgr, (req, res) => {
    const b64 = String((req.body || {}).file || '').replace(/^data:[^,]*,/, '');
    if (!b64) return res.status(400).json({ error: 'Choose the Excel file' });
    if (b64.length > 14 * 1024 * 1024) return res.status(400).json({ error: 'That file is too large (10 MB at most)' });
    let p; try { p = parseSchedule(Buffer.from(b64, 'base64'), importCtx(), req.body.sheet); }
    catch (e) { return res.status(400).json({ error: `Could not read the file: ${e.message}` }); }
    const have = new Set(orders().map(o => o.importKey).filter(Boolean));
    res.json({ ok: true, today: d.today(), ...p, jobs: p.jobs.map(j => ({ ...j, importKey: importKey(j), already: have.has(importKey(j)) })) });
  });
  app.post('/api/schedule/import/commit', reqMgr, route(async req => {
    const b = req.body || {}, jobs = Array.isArray(b.jobs) ? b.jobs : [], out = { orders: 0, placed: 0, already: 0, warnings: [] };
    if (!jobs.length) throw new Refuse(400, 'Tick at least one job');
    if (jobs.length > 400) throw new Refuse(400, 'Too many jobs in one import');
    for (const [date, number] of Object.entries(b.dayNumbers || {})) if (isDay(date) && !S().scheduleDays[date] && txt(number, 20)) mark(), S().scheduleDays[date] = { number: txt(number, 20) };
    jobs.forEach((j, i) => {
      if (j.importKey && orders().some(o => o.importKey === j.importKey)) { out.already++; return; }
      try {
        const o = createOrder({ ...j, deliveredBefore: j.delivered, firstDay: (j.entries || []).map(e => e.date).filter(isDay).sort()[0] }, req, { importKey: j.importKey || '', crew: lastCrew(j) }, out.warnings);
        out.orders++;
        // Days already gone create no loads: the app does not invent trips it
        // never saw. What the sheet says was delivered is the count above.
        const ahead = (j.entries || []).filter(e => isDay(e.date) && e.date >= d.today());
        for (const date of [...new Set(ahead.map(e => e.date))].sort()) {
          if (orderTotals(o).owed <= 0) break;
          const es = ahead.filter(e => e.date === date), dr = es.filter(e => e.driverId);
          const r = place(o, { date, driverIds: dr.map(e => e.driverId), trucks: Object.fromEntries(dr.map(e => [e.driverId, e.truckUnitId])), haulers: es.filter(e => !e.driverId && e.haulerName).map(e => ({ name: e.haulerName })) }, req, { dropTruck: true, quiet: true });
          out.placed += r.placed; out.warnings.push(...r.warnings);
        }
      } catch (e) { if (e.refuse) throw new Refuse(e.refuse.status, `${j.customer || 'Job'} ${j.jobCode || ''} (row ${i + 1}): ${e.message.replace(/\.$/, '')}. Nothing was saved.`, { row: i }); throw e; }
    });
    d.log(req.session.user, 'imported-schedule', b.sheet || 'excel', { orders: out.orders, placed: out.placed, already: out.already });
    return out;
  }));

  return { beforeStart, onSubmit, forDriver, fingerprint, orderTotals, ordersOfPo: id => orders().filter(o => o.poId === id), orderById,
    removeOrdersOfPo: id => { const n = orders().filter(o => o.poId === id).length; if (n) S().jobOrders = orders().filter(o => o.poId !== id); return n; } };
};
