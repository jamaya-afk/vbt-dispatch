#!/usr/bin/env node
// Weekly schedule: shared orders, what is still owed, outside haulers, the
// day's office number, carrying work forward, and the Excel import.
//   node test-schedule.js              file mode, port 4690; starts its own server
// The workbook used here is built in the test, in the office's layout, with
// made-up customers and phone numbers.
const { spawn } = require('child_process'); const fs = require('fs'); const os = require('os'); const path = require('path'); const zlib = require('zlib');
const PORT = process.env.PORT || 4690, B = `http://localhost:${PORT}`;
let pass = 0, fail = 0; const chk = (n, got, want) => { const g = typeof got === 'string' ? got : JSON.stringify(got), w = typeof want === 'string' ? want : JSON.stringify(want); if (g === w) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}\n        got  ${g}\n        want ${w}`); } };
const day = n => { const t = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date()); return new Date(Date.parse(t + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10); };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
async function login(u, p) { const r = await fetch(B + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `username=${u}&password=${p}` }); return r.headers.get('set-cookie').split(';')[0]; }
const call = async (c, m, u, b) => { const r = await fetch(B + u, { method: m, headers: { cookie: c || '', 'Content-Type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { text: t }; } return { status: r.status, ...j }; };
// A minimal .xlsx: one sheet, inline strings, dates as Excel serials.
function xlsx(name, cells) {
  const col = n => { let s = ''; while (n) { s = String.fromCharCode(65 + (n - 1) % 26) + s; n = Math.floor((n - 1) / 26); } return s; };
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); const rows = {};
  for (const [r, c, v] of cells) (rows[r] = rows[r] || []).push([c, v]);
  const sheet = `<worksheet><sheetData>${Object.keys(rows).map(Number).sort((a, b) => a - b).map(r => `<row r="${r}">${rows[r].sort((a, b) => a[0] - b[0]).map(([c, v]) => typeof v === 'number' ? `<c r="${col(c)}${r}"><v>${v}</v></c>` : `<c r="${col(c)}${r}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`;
  const files = { 'xl/workbook.xml': `<workbook><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`, 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>', 'xl/worksheets/sheet1.xml': sheet };
  const parts = [], dir = []; let off = 0;
  for (const [n, t] of Object.entries(files)) { const nb = Buffer.from(n), d = zlib.deflateRawSync(Buffer.from(t)); const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(d.length, 18); h.writeUInt16LE(nb.length, 26); const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(d.length, 20); c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(off, 42); parts.push(h, nb, d); dir.push(c, nb); off += 30 + nb.length + d.length; }
  const cd = Buffer.concat(dir), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(3, 8); e.writeUInt16LE(3, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16); return Buffer.concat([...parts, cd, e]).toString('base64');
}
const serial = d => Date.parse(d + 'T00:00:00Z') / 864e5 + 25569;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbt-sched-'));   // its own copy, so data.json here is never touched
  for (const f of fs.readdirSync(__dirname)) if (/\.(js|json)$/.test(f) && !/^(data|telemetry)/.test(f)) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  fs.symlinkSync(path.join(__dirname, 'public'), path.join(dir, 'public')); fs.symlinkSync(path.join(__dirname, 'node_modules'), path.join(dir, 'node_modules'));
  const env = { ...process.env, PORT, VBT_TEST_HOOKS: '1' }; delete env.DATABASE_URL;
  const srv = spawn('node', ['server.js'], { cwd: dir, env, stdio: ['ignore', fs.openSync(path.join(dir, 'log'), 'w'), 'inherit'] });
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
    const M = await login('joshua', 'joshua123'), ber = await login('beryle', 'beryle123'), rig = await login('rigo', 'rigo123');
    const week = async d => call(M, 'GET', '/api/schedule' + (d ? '?week=' + d : '')); const T0 = day(0), T1 = day(1);
    const ord = async (id, d) => (await week(d)).orders.find(o => o.id === id); const tot = o => o && [o.ordered, o.delivered, o.owed, o.placed, o.unplaced];
    const cells = async (id, d) => (await week(d)).entries.filter(e => e.orderId === id && e.date === d).map(e => `${e.driverId}:${e.loads}`).sort().join(' ');
    let tk = 0; const act = (c, l, b) => call(c, 'POST', `/api/loads/${l}/trip-action`, b);
    const haul = async (c, l) => { let r = await act(c, l, { action: 'start-trip' }); if (r.status !== 200) return r; await act(c, l, { action: 'arrived-pickup', yardId: 'vbt' }); await act(c, l, { action: 'loaded', ticket: { source: 'supplier', number: 'S' + Date.now() + (++tk), netTons: 24, photo: PNG } }); await act(c, l, { action: 'arrived-jobsite' }); return act(c, l, { action: 'trip-complete' }); };

    console.log('── One job, several drivers ──');
    chk('a driver cannot see or change the schedule; signed out is 401', [(await call(ber, 'GET', '/api/schedule')).status, (await call(ber, 'POST', '/api/schedule/orders', {})).status, (await call('', 'GET', '/api/schedule')).status], [403, 403, 401]);
    const job = { customer: 'Bravo Concrete', jobCode: '3003A-02', address: 'Church and Fowler', city: 'Fresno', lots: '75 to 87', superName: 'Enrique', superPhone: '(559) 555-0145', material: 'Fill Sand', loads: 7, yardId: 'vbt' };
    const a = await call(M, 'POST', '/api/schedule/orders', { ...job, date: T0, driverIds: ['beryle', 'rigo'], trucks: { beryle: 'truck-2', rigo: 'truck-14' } });
    const O = a.order.id;
    chk('7 loads for two drivers: the job is one order, split 4 and 3 with nobody typing a split', [a.status, await cells(O, T0), tot(await ord(O))], [200, 'beryle:4 rigo:3', [7, 0, 7, 7, 0]]);
    chk('it is the same record Dispatch shows: two loads today, right truck, PO number = the job code', (await call(M, 'GET', '/api/today')).loads.filter(l => l.poNumber === '3003A-02').map(l => `${l.driverName} ${l.truckNum} ${l.loadsAssigned}`).sort(), ['Beryle Truck #2 4', 'Rigo Truck #14 3']);
    await call(M, 'POST', `/api/schedule/orders/${O}/place`, { date: T0, driverIds: ['matthew'], trucks: { matthew: 'truck-4' } });
    chk('a third driver joins the day: the shares re-split by themselves', await cells(O, T0), 'beryle:3 matthew:2 rigo:2');
    const wk = await week(), L = Object.fromEntries(wk.entries.filter(e => e.orderId === O).map(e => [e.driverId, e.loadId]));
    chk('a share typed by hand is kept, the others re-split around it', [(await call(M, 'PUT', '/api/schedule/entries/' + L.matthew, { loads: 1, was: { driverId: 'matthew', date: T0 } })).status, await cells(O, T0)], [200, 'beryle:3 matthew:1 rigo:3']);
    const md = (await call(ber, 'GET', '/api/my-dispatch')).loads[0];
    chk("the driver's phone has the lots, the superintendent, his share and the whole job", [md.order.lots, md.order.superName, md.order.superPhone, md.order.share, md.order.ordered, md.order.myTotal], ['75 to 87', 'Enrique', '(559) 555-0145', 3, 7, 7]);

    console.log('── He can haul more than his share; the job is the limit ──');
    for (let i = 0; i < 4; i++) await haul(ber, L.beryle);
    chk('Beryle hauls 4 on a share of 3: accepted, his share follows, the job owes 3', [(await week()).entries.find(e => e.loadId === L.beryle).loads, tot(await ord(O)).slice(0, 3)], [4, [7, 4, 3]]);
    await haul(rig, L.rigo); await haul(rig, L.rigo);
    const st = await act(ber, L.beryle, { action: 'start-trip' });
    chk('one load left and Beryle is on his way for it: Rigo cannot start for the same one', [st.status, (await act(rig, L.rigo, { action: 'start-trip' })).code], [200, 'job_complete']);
    await act(ber, L.beryle, { action: 'arrived-pickup', yardId: 'vbt' }); await act(ber, L.beryle, { action: 'loaded', ticket: { source: 'supplier', number: 'Z' + Date.now(), netTons: 24, photo: PNG } }); await act(ber, L.beryle, { action: 'arrived-jobsite' }); await act(ber, L.beryle, { action: 'trip-complete' });
    chk('all 7 delivered: nothing owed, and nobody can start an eighth', [tot(await ord(O, T0)).slice(0, 3), (await act(rig, L.rigo, { action: 'start-trip' })).code, (await act(ber, L.beryle, { action: 'start-trip' })).code], [[7, 7, 0], 'job_complete', 'job_complete']);
    await call(rig, 'PUT', '/api/loads/' + L.rigo, { ticketImage: PNG, pod: { signedBy: 'Site', signature: PNG } });
    const sub = await act(rig, L.rigo, { action: 'incomplete' });
    chk("Rigo submits 2 of his 3: not an incomplete delivery — the job finished without his third", [sub.status, sub.load.loadsDelivered, sub.load.loadsAssigned, sub.load.isPartial], [200, 2, 2, false]);
    chk('another load of the same job must be ordered, not slipped in', (await call(M, 'POST', `/api/schedule/orders/${O}/place`, { date: T1, driverIds: ['rigo'] })).code, 'nothing_owed');
    chk('the order cannot be cut below what is delivered', (await call(M, 'PUT', '/api/schedule/orders/' + O, { loads: 5 })).status, 400);
    const more = await call(M, 'POST', '/api/schedule/orders', { ...job, loads: 10, lots: '90, 91' });
    chk('the customer orders 10 more under the same code: a second order on the same PO', [more.order.poId === a.order.poId, more.order.owed, (await call(M, 'GET', '/api/data')).pos.filter(p => p.poNumber === '3003A-02').length], [true, 10, 1]);
    const other = await call(M, 'POST', '/api/schedule/orders', { ...job, address: 'Kent and 17th', city: 'Lemoore' });
    chk('the same code at another address is another job, with its own PO, and says so', [other.order.poNumber, other.warnings.length], ['3003A-02 (2)', 1]);
    chk("another customer cannot take the code; nothing is left behind", [(await call(M, 'POST', '/api/schedule/orders', { ...job, customer: 'Someone New' })).code, (await call(M, 'GET', '/api/schedule/known')).customers.includes('Someone New')], ['code_taken', false]);
    chk('tons on the sheet: 12.5 tons is one load, priced and planned at 12.5', await (async () => { const r = await call(M, 'POST', '/api/schedule/orders', { customer: 'Tons Co', address: '1 Elm', city: 'Sanger', material: '3/4 Rock', loads: 1, tons: 12.5, yardId: 'vulcan', date: T1, driverIds: ['carlos'] }); return (await call(M, 'GET', '/api/data')).loads.find(l => l.orderId === r.order.id).tonsPerLoad; })(), 12.5);

    console.log('── Moving work, and two people at once ──');
    const P = more.order.id; await call(M, 'POST', `/api/schedule/orders/${P}/place`, { date: T1, driverIds: ['beryle', 'rigo'], trucks: { beryle: 'truck-2', rigo: 'truck-14' } });
    const pl = (await week(T1)).entries.filter(e => e.orderId === P);
    chk('10 loads tomorrow: 5 and 5', await cells(P, T1), 'beryle:5 rigo:5');
    const mv = pl.find(e => e.driverId === 'rigo').loadId;
    chk('dragged to Leonardo: the load moves; the truck of the driver before does not come along', [(await call(M, 'PUT', '/api/schedule/entries/' + mv, { driverId: 'leonardo', was: { driverId: 'rigo', date: T1 } })).status, (({ driverId, truckUnitId }) => [driverId, truckUnitId])((await week(T1)).entries.find(e => e.loadId === mv))], [200, ['leonardo', null]]);
    chk('a second screen still showing Rigo is refused, not merged', (await call(M, 'PUT', '/api/schedule/entries/' + mv, { date: day(2), was: { driverId: 'rigo', date: T1 } })).code, 'stale_entry');
    chk("a truck already on another driver's work that day is a conflict", (await call(M, 'PUT', '/api/schedule/entries/' + mv, { truckUnitId: 'truck-2' })).code, 'assignment_conflict');
    chk('work that is started or done cannot be dragged; the past takes no new work', [(await call(M, 'PUT', '/api/schedule/entries/' + L.beryle, { date: T1 })).code, (await call(M, 'POST', `/api/schedule/orders/${P}/place`, { date: day(-1), driverIds: ['rigo'] })).status], ['not_movable', 400]);
    chk('an order changed on another screen is refused', await (async () => { const o = await ord(P, T1); await call(M, 'PUT', '/api/schedule/orders/' + P, { lots: '1', rev: o.rev }); return (await call(M, 'PUT', '/api/schedule/orders/' + P, { lots: '2', rev: o.rev })).code; })(), 'stale_order');
    chk('Edit PO cannot pull a week of work onto one date', (await call(M, 'PUT', '/api/pos/' + a.order.poId, { deliveryDate: day(3) })).code, 'scheduled_weekly');
    chk('taken off the schedule: his share goes to the driver left', [(await call(M, 'DELETE', '/api/schedule/entries/' + mv)).status, await cells(P, T1)], [200, 'beryle:10']);
    const held = await call(await login('carlos', 'carlos123'), 'GET', '/api/shifts/current'); const ans = Object.fromEntries(held.inspectionItems.map(i => [i, i === 'Brakes' ? 'defect' : 'ok']));
    await call(await login('carlos', 'carlos123'), 'POST', '/api/shifts/start', { truckId: 'truck-14', odometer: 99, inspection: { answers: ans, remarks: 'no pedal' }, signature: PNG });
    chk('a truck held out of service cannot be put on the schedule, forced or not', [(await call(M, 'POST', `/api/schedule/orders/${P}/place`, { date: T1, driverIds: ['rigo'], trucks: { rigo: 'truck-14' } })).code, (await call(M, 'POST', `/api/schedule/orders/${P}/place`, { date: T1, driverIds: ['rigo'], trucks: { rigo: 'truck-14' }, force: true })).code, await cells(P, T1)], ['vehicle_held', 'vehicle_held', 'beryle:10']);

    console.log('── Outside haulers ──');
    const Q = (await call(M, 'POST', '/api/schedule/orders', { customer: 'KB Test Homes', jobCode: 'KBPS-09', address: '2275 Main', city: 'Fresno', material: 'Fill Sand', loads: 4, yardId: 'vbt', date: T0, haulers: [{ name: 'Precision Construction' }] })).order;
    const run = (await week()).runs.find(r => r.orderId === Q.id);
    chk('an outside hauler takes the job: planned 4, no driver, no load on any phone', [run.haulerName, run.planned, (await call(M, 'GET', '/api/data')).loads.filter(l => l.orderId === Q.id).length], ['Precision Construction', 4, 0]);
    chk('the office records 3 delivered: who and when are kept, the job owes 1', [(await call(M, 'PUT', '/api/schedule/runs/' + run.id, { delivered: 3 })).status, tot(await ord(Q.id)).slice(0, 3), (await week()).runs.find(r => r.id === run.id).recordedBy], [200, [4, 3, 1], 'Joshua']);
    chk('it cannot record more than the job has, or be removed with deliveries on it', [(await call(M, 'PUT', '/api/schedule/runs/' + run.id, { delivered: 9 })).status, (await call(M, 'DELETE', '/api/schedule/runs/' + run.id)).status], [400, 409]);
    chk('a PO with outside deliveries on it cannot be deleted', (await call(M, 'DELETE', '/api/pos/' + Q.poId)).status, 403);

    console.log('── Office number, closing an order ──');
    await call(M, 'PUT', '/api/schedule/days/' + T1, { number: '3085' });
    const on = async () => (await call(M, 'GET', '/api/data')).loads.filter(l => l.deliveryDate === T1).map(l => l.officeNumber);
    chk('one number for the whole day, on every customer that day', [[...new Set(await on())], new Set((await call(M, 'GET', '/api/today?date=' + T1)).loads.map(l => l.customer)).size > 1], [['3085'], true]);
    chk('closing needs a reason; the rest is not owed any more and the unstarted shares go', [(await call(M, 'POST', `/api/schedule/orders/${P}/close`, {})).status, (await call(M, 'POST', `/api/schedule/orders/${P}/close`, { reason: 'customer has enough' })).removed, await cells(P, T1)], [400, 1, '']);
    chk('reopened, it owes again', (await call(M, 'POST', `/api/schedule/orders/${P}/close`, { reopen: true })).order.owed, 10);

    console.log('── The Excel week ──');
    const hd = (r, c, d) => [[r, c, 'SUPER ON SITE'], [r, c + 1, 'DRIVER'], [r, c + 2, 'DAY'], [r, c + 3, d ? serial(d) : 2], [r, c + 4, 'NOTES'], [r, c + 5, 'PICK UP PLANT']];
    const blk = (r, c, sup, drv, truck, cust, code, task, yard, extra = []) => [[r, c, sup], [r + 2, c, '(559) 555-0111'], [r, c + 1, drv], [r + 2, c + 1, truck], [r, c + 2, cust], [r + 1, c + 2, 'THE GROVE'], [r + 2, c + 2, '12 OAK ST'], [r + 3, c + 2, 'FRESNO'], [r + 4, c + 2, 'Lots # 4, 5'], [r, c + 3, code], [r, c + 4, task], [r, c + 5, yard], ...extra];
    const PAST = day(-3);
    const file = xlsx('DATA TO MAKE SAMPLES', [...hd(2, 1, PAST), ...hd(2, 8, null), ...blk(3, 1, 'BILLY', 'BERYLE', 'TRUCK # 2', 'ACME HOMES', 'ACM-1', '7 LOADS FILL SAND', 'VBT SHOP', [[5, 5, 'PO 3083'], [4, 6, 'DELIVERD 2 LOADS']]), ...blk(3, 8, 'BILLY', 'MATT', 'TRUCK 4', 'Acme Homes', 'ACM-1', '7 LOADS FILL SAND', 'VBT YARD', [[5, 12, 'PO 3083'], [5, 13, 'DELIVERD 1 LOAD']]),
      ...hd(12, 1, T1), ...blk(13, 1, 'BILLY', 'RIGO', 'TRUCK 12', 'ACME HOMES', 'ACM-1', '7 LOADS FILL SAND', 'VBT YARD', [[14, 5, 'MISSING 4'], [15, 5, 'PO 3084']]), ...blk(19, 1, 'JOE', 'BIG RIG', 'END DUMP', 'BETA CO', 'B-9', '12.5 TONS 3/4 ROCK', 'MYSTERY QUARRY', [[21, 5, 'PO 3084'], [22, 5, 'GATE CODE 5']]), [26, 2, 'RIGO'], [26, 3, 'SOMEWHERE'], [27, 3, 'NEED HOURLY BILL']]);
    const pv = await call(M, 'POST', '/api/schedule/import/preview', { file }); const J = pv.jobs, ac = J.find(j => j.jobCode === 'ACM-1'), be = J.find(j => j.jobCode === 'B-9');
    chk('one job from three driver cells: 7 ordered, 3 delivered, 4 owed, spelled one way, site / address / city / lots / superintendent read', [J.length, ac.loads, ac.delivered, ac.owed, ac.siteName, ac.address, ac.city, ac.lots, ac.superName, ac.superPhone, ac.entries.map(e => e.driverId)], [2, 7, 3, 4, 'The Grove', '12 Oak St', 'Fresno', '4, 5', 'Billy', '(559) 555-0111', ['beryle', 'matthew', 'rigo']]);
    chk('tons, an outside hauler, a note and a yard nobody knows are read as such; the block with no loads is listed, not dropped', [be.loads, be.tons, be.entries[0].haulerName, be.notes, be.yardId, be.warnings.length, pv.skipped.length], [1, 12.5, 'Big Rig', ['GATE CODE 5'], '', 1, 1]);
    chk("the day numbers are read; reading the file saved nothing", [pv.dayNumbers[PAST], pv.dayNumbers[T1], (await week()).orders.some(o => o.jobCode === 'ACM-1')], ['3083', '3084', false]);
    const bad = await call(M, 'POST', '/api/schedule/import/commit', { jobs: J });
    chk('a job with no yard chosen stops the import and saves nothing at all, naming the job', [bad.status, /Beta Co B-9.*Nothing was saved/.test(bad.error), (await week()).orders.some(o => o.jobCode === 'ACM-1')], [400, true, false]);
    be.yardId = 'vulcan';
    const ok = await call(M, 'POST', '/api/schedule/import/commit', { jobs: J, dayNumbers: pv.dayNumbers });
    const acO = (await week(T1)).orders.find(o => o.jobCode === 'ACM-1');
    chk('saved: 4 still owed and on Rigo tomorrow; the past days made no loads and no trips, only the count from the sheet', [ok.orders, tot(acO), acO.before, acO.byDrivers, await cells(acO.id, T1), (await call(M, 'GET', '/api/data')).loads.filter(l => l.deliveryDate === PAST).length], [2, [7, 3, 4, 4, 0], 3, 0, 'rigo:4', 0]);
    chk('a day that already had a number keeps it', (await week(T1)).days.find(x => x.date === T1).number, '3085');
    const again = await call(M, 'POST', '/api/schedule/import/commit', { jobs: J });
    chk('the same file again adds nothing', [again.orders, again.already], [0, 2]);
    const oldWeek = xlsx('Week', [...hd(2, 1, PAST), ...blk(3, 1, 'BILLY', 'LEONARDO', 'TRUCK 12', 'OLD WEEK CO', 'OW-1', '5 LOADS FILL SAND', 'VBT YARD', [[4, 6, 'DELIVERD 2 LOADS']])]);
    const ow = await call(M, 'POST', '/api/schedule/import/preview', { file: oldWeek }); await call(M, 'POST', '/api/schedule/import/commit', { jobs: ow.jobs });
    const owO = (await week()).orders.find(o => o.jobCode === 'OW-1');
    const cw = await call(M, 'POST', '/api/schedule/carry', { date: day(2), orderId: owO.id });
    chk('a week already past: 3 still owed on no day, then carried with the driver and truck the sheet had', [tot(owO), cw.carried.length, (await week(day(2))).entries.filter(e => e.orderId === owO.id).map(e => [e.driverId, e.truckUnitId, e.loads])], [[5, 2, 3, 0, 3], 1, [['leonardo', 'truck-12', 3]]]);
    chk('a file that is not a schedule is refused in words', [(await call(M, 'POST', '/api/schedule/import/preview', { file: Buffer.from('hello').toString('base64') })).status, (await call(M, 'POST', '/api/schedule/import/preview', { file: xlsx('X', [[1, 1, 'hi']]) })).status], [400, 400]);

    console.log('── Carrying the owed work forward ──');
    await call(M, 'PUT', '/api/schedule/runs/' + run.id, { delivered: 2 });
    const R = (await call(M, 'POST', '/api/schedule/orders', { customer: 'Carry Co', jobCode: 'CC-1', address: '9 Pine', city: 'Clovis', material: 'Fill Sand', loads: 6, yardId: 'vbt', date: T0, driverIds: ['leonardo'], trucks: { leonardo: 'truck-12' } })).order;
    const leo = await login('leonardo', 'leo123'), rl = (await week()).entries.find(e => e.orderId === R.id).loadId;
    await haul(leo, rl); await haul(leo, rl); await call(leo, 'PUT', '/api/loads/' + rl, { ticketImage: PNG, pod: { signedBy: 'S', signature: PNG } }); await act(leo, rl, { action: 'incomplete' });
    chk('Leonardo does 2 of 6 and submits: 4 are owed and on nobody', tot(await ord(R.id)), [6, 2, 4, 0, 4]);
    const cy = await call(M, 'POST', '/api/schedule/carry', { date: T1 });
    chk('one tap puts owed work on tomorrow with the same driver and truck; the job that only had an outside hauler is named, not guessed', [cy.carried.some(x => x.orderId === R.id && x.loads === 4), await cells(R.id, T1), cy.skipped.some(x => x.orderId === Q.id)], [true, 'leonardo:4', true]);
    chk('tapped twice, nothing doubles', [(await call(M, 'POST', '/api/schedule/carry', { date: T1 })).carried.length, await cells(R.id, T1)], [0, 'leonardo:4']);
    chk('a voided load is owed again', await (async () => { await call(M, 'POST', `/api/loads/${rl}/void`, { reason: 'wrong site' }); return tot(await ord(R.id)).slice(0, 3); })(), [6, 0, 6]);

    console.log('── Money and history ──');
    await call(M, 'POST', `/api/loads/${L.rigo}/approve`, { acknowledge: true });
    const bt = await call(M, 'POST', '/api/billing-batches', { loadIds: [L.rigo] });
    chk('a load from the schedule bills like any other: 2 loads, planned 25 t each', bt.batches && [bt.batches[0].poNumber, bt.batches[0].totalLoads, bt.batches[0].totalTons], ['3003A-02', 2, 50]);
    chk('every change is in the audit log', await (async () => { const g = await call(M, 'GET', '/api/audit-log?limit=5000'); const r = Array.isArray(g) ? g : g.entries || g.log || Object.values(g); const s = new Set(r.map(e => e && e.action)); return ['created-order', 'scheduled-order', 'changed-schedule', 'closed-order', 'recorded-outside-hauler', 'imported-schedule', 'returned-share'].filter(x => !s.has(x)); })(), []);
    await call(M, 'POST', '/api/_test/save-mode', { mode: 'fail' });
    const sf = await call(M, 'POST', '/api/schedule/orders', { ...job, customer: 'Never Co', jobCode: 'NEVER' }); await call(M, 'POST', '/api/_test/save-mode', { mode: 'ok' });
    chk('the database refuses the save: 503, and the job is nowhere', [sf.status, (await week()).orders.some(o => o.jobCode === 'NEVER')], [503, false]);
  } catch (e) { fail++; console.log('  FAIL  the suite stopped:', e.stack); }
  finally { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(`\nschedule: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
