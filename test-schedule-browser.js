#!/usr/bin/env node
// The weekly schedule in a real browser: typing a job, dragging it, the job
// window, and what the driver's phone shows. Starts its own server (port 4691).
//   NODE_PATH=<dir with playwright> CHROME_EXE=<chromium> node test-schedule-browser.js
const { spawn } = require('child_process'); const fs = require('fs'), os = require('os'), path = require('path');
let chromium; try { ({ chromium } = require('playwright-core')); } catch { ({ chromium } = require('playwright')); }
const PORT = process.env.PORT || 4691, B = `http://localhost:${PORT}`, SHOT = process.env.SHOT_DIR;
let pass = 0, fail = 0; const chk = (n, g, w) => { g = String(g); w = String(w); if (g === w) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n} — got '${g}' want '${w}'`); } };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vbt-schedb-'));
  for (const f of fs.readdirSync(__dirname)) if (/\.(js|json)$/.test(f) && !/^(data|telemetry)/.test(f)) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  for (const d of ['public', 'node_modules']) fs.symlinkSync(path.join(__dirname, d), path.join(dir, d));
  const env = { ...process.env, PORT, VBT_TEST_HOOKS: '1' }; delete env.DATABASE_URL;
  const srv = spawn('node', ['server.js'], { cwd: dir, env, stdio: 'ignore' }); let br;
  try {
    for (let i = 0; i < 40; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch {} await new Promise(r => setTimeout(r, 250)); }
    setTimeout(() => { console.log('  FAIL  the suite took too long'); srv.kill(); process.exit(1); }, 75000).unref(); br = await chromium.launch({ executablePath: process.env.CHROME_EXE, args: ['--no-sandbox'] }); const errs = [];
    const open = async (u, p, o) => { const c = await br.newContext(o); const pg = await c.newPage(); pg.on('pageerror', e => errs.push(u + ': ' + e.message)); pg.on('dialog', d => d.accept()); await pg.goto(B + '/login'); await pg.fill('[name=username]', u); await pg.fill('[name=password]', p); await pg.click('button'); await pg.waitForURL('**/app/'); await pg.waitForTimeout(700); return pg; };
    const p = await open('joshua', 'joshua123', { viewport: { width: 1360, height: 900 } });
    await p.click('#nav-schedule'); await p.waitForSelector('table.wk');
    const today = await p.evaluate(() => wk.today), cell = (d, t) => p.locator(`td[data-driver="${d}"][data-date="${t}"]`);
    chk('the week opens with a column per driver and one for outside haulers', await p.evaluate(() => [...document.querySelectorAll('.wk thead th')].slice(1).map(x => x.textContent).join(',')), 'Beryle,Matthew,Rigo,Leonardo,Carlos,Outside haulers');
    await cell('beryle', today).locator('.wk-add').click(); await p.waitForSelector('#wk-jobCode');
    chk('adding from a cell has the driver ticked and his usual truck chosen', await p.evaluate(() => `${[...document.querySelectorAll('.wk-drv:checked')].map(x => x.value)} ${document.querySelector('.wk-trk[data-d=beryle]').value} ${document.getElementById('wk-date').value === wk.today}`), 'beryle truck-2 true');
    for (const [k, v] of Object.entries({ jobCode: 'WHAT-01', customer: 'Wilson Test Homes', loads: '7', siteName: 'The Avenue', address: '2007 N Cobbler Dr', city: 'Fresno', lots: '75 to 87', superName: 'Billy', superPhone: '(559) 555-0177' })) await p.fill('#wk-' + k, v);
    await p.check('.wk-drv[value=rigo]'); await p.click('#wk-save'); await p.waitForSelector('.wk-card');
    const card = async (d, t) => (await cell(d, t).locator('.wk-card').first().innerText()).replace(/\s+/g, ' ');
    chk('one job shows under both drivers, split 4 and 3, each naming the other', `${/4 Fill Sand.*with Rigo.*Truck #2/.test(await card('beryle', today))} ${/3 Fill Sand.*with Beryle.*Truck #14/.test(await card('rigo', today))}`, 'true true');
    chk('no field hangs outside the form', await (async () => { await p.click('.wk-bar .btn.primary'); await p.waitForSelector('#wk-jobCode'); const r = await p.evaluate(() => { const m = document.querySelector('.wk-modal .modal').getBoundingClientRect(); return [...document.querySelectorAll('.wk-modal input,.wk-modal select')].every(x => x.getBoundingClientRect().right <= m.right); }); return r; })(), true);
    await p.fill('#wk-jobCode', 'what-01');
    chk('typing the code again fills customer, site, lots and superintendent', await p.evaluate(() => ['customer', 'siteName', 'city', 'lots', 'superPhone'].map(k => document.getElementById('wk-' + k).value).join('|')), 'Wilson Test Homes|The Avenue|Fresno|75 to 87|(559) 555-0177');
    await p.keyboard.press('Escape');
    if (await p.evaluate(() => new Date(wk.today + 'T12:00:00').getDay() !== 0)) {
      await cell('rigo', today).locator('.wk-card').dragTo(cell('leonardo', today)); await p.waitForTimeout(900);
      chk('dragged from Rigo to Leonardo: it moves, with his usual truck', `${await cell('rigo', today).locator('.wk-card').count()} ${/Truck #12/.test(await card('leonardo', today))}`, '0 true');
    }
    if (SHOT) await p.screenshot({ path: SHOT + '/week.png' });
    const d = await open('beryle', 'beryle123', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, geolocation: { latitude: 36.7, longitude: -119.7 }, permissions: ['geolocation'] });
    await d.waitForSelector('.trip-card.is-today'); const t = (await d.locator('.trip-card.is-today').innerText()).replace(/\s+/g, ' ');
    chk("Beryle's phone: his share, the whole job, the site, lots and a superintendent he can tap to call", `${/4 your share · job has 0 of 7 done/i.test(t)} ${/The Avenue/.test(t)} ${/75 to 87/.test(t)} ${await d.locator('a[href="tel:5595550177"]').count()}`, 'true true true 1');
    const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    await d.evaluate(async PNG => { const id = (await api('GET', '/api/my-dispatch')).loads[0].loadId; for (let i = 0; i < 2; i++) for (const a of [{ action: 'start-trip' }, { action: 'arrived-pickup', yardId: 'vbt' }, { action: 'loaded', ticket: { source: 'supplier', number: 'B' + Date.now() + i, netTons: 24, photo: PNG } }, { action: 'arrived-jobsite' }, { action: 'trip-complete' }]) await api('POST', `/api/loads/${id}/trip-action`, a); await api('PUT', '/api/loads/' + id, { pod: { signedBy: 'Billy', signature: PNG } }); await loadAll(); await renderDriver(); }, PNG);
    await d.waitForTimeout(400); if (SHOT) await d.screenshot({ path: SHOT + '/phone.png', fullPage: true });
    chk('after 2 loads he can stop without calling it incomplete', await d.locator('button', { hasText: 'Done for now — submit my 2 loads' }).count(), 1);
    const [rs] = await Promise.all([d.waitForResponse(r => /trip-action/.test(r.url()), { timeout: 9000 }), d.click('text=Done for now — submit my 2 loads')]); chk('his submission is accepted', `${rs.status()} ${rs.ok() ? '' : (await rs.text()).slice(0, 200)}`.trim(), '200');
    await p.evaluate(() => renderSchedule()); await p.waitForTimeout(500);
    chk("the office sees 2 submitted and the job still owing 5", `${/submitted.*2\/2 Fill Sand.*Job: 2 of 7 done, 5 owed/.test(await card('beryle', today))} ${await p.locator('.wk-owed').count()}`, 'true 1');
    await p.click('.wk-chip'); chk('the job window reads ordered, delivered, owed', (await p.locator('.wk-sum').innerText()).replace(/\s+/g, ' '), await p.evaluate(() => { const o = wk.orders[0]; return `7 ordered 2 delivered 5 owed ${o.placed} on a day`; }));
    // The map pictures come from OpenStreetMap, which refuses requests that do
    // not say which site is asking (the Referer header).
    const refs = []; await p.route('**://tile.openstreetmap.org/**', async r => { refs.push((await r.request().allHeaders()).referer || 'none'); r.fulfill({ contentType: 'image/png', body: Buffer.from(PNG.split(',')[1], 'base64') }); });
    await p.keyboard.press('Escape'); await p.evaluate(() => { document.querySelectorAll('.modal-bg.wk-modal').forEach(m => m.remove()); goTab('map'); });
    for (let i = 0; i < 30 && !refs.length; i++) await p.waitForTimeout(200);
    chk('every map picture request names the site, and only the site, never the page', refs.length ? [...new Set(refs)].join() : 'no tiles asked for', B + '/');
    chk('no page errors', errs.join(' | '), '');
  } catch (e) { fail++; console.log('  FAIL  the suite stopped:', e.message); }
  finally { if (br) await br.close(); srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(`\nschedule screen: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
