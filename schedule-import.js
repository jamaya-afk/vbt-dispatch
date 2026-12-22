// Reads the office's weekly dispatch workbook (.xlsx) into jobs the schedule
// can check and save. Pure functions: nothing here touches the store, and
// nothing is saved from here. The reader is small on purpose — an .xlsx is a
// zip of XML — so the app needs no spreadsheet dependency.
const zlib = require('zlib');

const MAX_PART = 40 * 1024 * 1024;   // one unpacked part; a week of dispatch is a few hundred KB

function unzip(buf) {
  let e = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('This is not an .xlsx file');
  const files = new Map(); const count = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The .xlsx file is damaged');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    files.set(buf.toString('utf8', p + 46, p + 46 + nl), { method, csize, off });
    p += 46 + nl + xl + cl;
  }
  return (name) => {
    const f = files.get(name); if (!f) return null;
    if (f.off + 30 > buf.length) throw new Error('The .xlsx file is damaged');
    const start = f.off + 30 + buf.readUInt16LE(f.off + 26) + buf.readUInt16LE(f.off + 28);
    const raw = buf.subarray(start, start + f.csize);
    if (f.method === 0) return raw.toString('utf8');
    if (f.method !== 8) throw new Error('The .xlsx file uses a compression this reader does not know');
    return zlib.inflateRawSync(raw, { maxOutputLength: MAX_PART }).toString('utf8');
  };
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = s => String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, k) => k[0] === '#' ? String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1))) : (ENT[k] || m));
const texts = xml => [...String(xml).matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => unxml(m[1])).join('');
const colNum = ref => { let n = 0; for (const c of ref.replace(/\d+/g, '')) n = n * 26 + c.charCodeAt(0) - 64; return n; };

// → [{ name, rows: Map(rowNumber → Map(colNumber → string|number)) }]
function readWorkbook(buf) {
  const part = unzip(buf);
  const wb = part('xl/workbook.xml'); if (!wb) throw new Error('This is not an .xlsx workbook');
  const rels = new Map([...(part('xl/_rels/workbook.xml.rels') || '').matchAll(/<Relationship\b[^>]*>/g)].map(m => [(/\bId="([^"]*)"/.exec(m[0]) || [])[1], (/\bTarget="([^"]*)"/.exec(m[0]) || [])[1]]));
  const shared = [...(part('xl/sharedStrings.xml') || '').matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map(m => texts(m[1] || ''));
  const out = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = unxml((/\bname="([^"]*)"/.exec(m[0]) || [])[1] || ''), rid = (/\br:id="([^"]*)"/.exec(m[0]) || [])[1];
    const target = rels.get(rid); if (!target) continue;
    const xml = part(target.startsWith('/') ? target.slice(1) : 'xl/' + target); if (!xml) continue;
    const rows = new Map();
    for (const c of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      if (!c[2]) continue;
      const ref = (/\br="([A-Z]+\d+)"/.exec(c[1]) || [])[1]; if (!ref) continue;
      const t = (/\bt="(\w+)"/.exec(c[1]) || [])[1];
      const v = (/<v>([\s\S]*?)<\/v>/.exec(c[2]) || [])[1];
      let val;
      if (t === 's') val = shared[Number(v)]; else if (t === 'inlineStr') val = texts(c[2]); else if (t === 'str' || t === 'e' || t === 'b') val = v == null ? '' : unxml(v); else val = v == null ? '' : Number(v);
      if (val === '' || val == null) continue;
      const r = Number(ref.replace(/\D+/g, '')); if (!rows.has(r)) rows.set(r, new Map());
      rows.get(r).set(colNum(ref), val);
    }
    out.push({ name, rows });
  }
  return out;
}
const str = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
function cellDate(v) {
  if (typeof v === 'number' && v > 36526 && v < 73051) return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);   // 2000 … 2100
  const m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/.exec(str(v)); if (!m) return '';
  return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

// ── The layout: six columns per driver, repeated across; days down. Each job
// is a block of rows starting where a driver is named.
const isHeader = (s) => /^SUPER ON SITE$/i.test(s);
function headersOf(sheet) {
  const out = [];
  for (const [r, cols] of sheet.rows) for (const [c, v] of cols) if (isHeader(str(v)) && /^DRIVER$/i.test(str(cols.get(c + 1)))) out.push({ r, c, date: cellDate(cols.get(c + 3)) });
  // A header whose date cell is broken takes the date of its neighbours on the same row.
  for (const h of out) if (!h.date) h.date = (out.find(x => x.r === h.r && x.date) || {}).date || '';
  return out;
}
const MATERIAL_RULES = [[/FILL\s*SAND/i, 'Fill Sand'], [/COLD\s*MIX/i, 'Cold Mix'], [/BASE\s*ROCK/i, 'Base Rock'], [/RECYCLED?\s*(BASE|YARD)/i, 'Recycle Base'], [/3\s*\/\s*(4)?[^A-Z]*(CRUSHED\s*)?ROCK/i, '3/4 Rock'], [/\bDIRT\b/i, 'Dirt'], [/GRAVEL/i, 'Gravel'], [/\bROCK\b/i, 'Rock']];
function readTask(s) {
  const m = /^(\d+(?:\.\d+)?)\.?\s*(LOADS?|TONS?)\b\s*(?:OF\s+)?(.*)$/i.exec(s); if (!m) return null;
  const n = Number(m[1]), tons = /^TON/i.test(m[2]);
  const rule = MATERIAL_RULES.find(([re]) => re.test(m[3])); if (!rule && !m[3]) return null;
  const warnings = [];
  let loads = tons ? Math.max(1, Math.ceil(n / 25)) : Math.ceil(n);
  if (!tons && !Number.isInteger(n)) warnings.push(`the sheet says ${n} loads — entered as ${loads}`);
  if (!rule) warnings.push(`"${m[3]}" is not on the material list`);
  if (/RECYCLE\s*YARD/i.test(m[3])) warnings.push('"recycle yard" read as Recycle Base');
  return { loads, tons: tons ? n : null, material: rule ? rule[1] : 'Other', warnings };
}
const PHONE = /(?:P\s*#?\s*)?\(?(\d{3})\)?[\s.-]*(\d{3})[\s.-]*(\d{4})/i;
const STREET = /^\d+\s+\S+/;
const CROSS = /\S+\s+(?:AND|&)\s+\S+/i;
const PLAIN = new Set('ST RD DR LN CT PL AVE WAY HWY CO INC LOT JOB BIG OLD NEW RED RIG ASH ELM OAK BAY FIG FOX SUN KEN DON JIM JOE LEO DAN BOB TOM RAY SAM MAX BEN RON DE LA EL LOS SAN DEL'.split(' '));
const SMALL = new Set(['AND', 'OF', 'THE', 'AT', 'ON']);
// ALL-CAPS text is made readable; short words stay as typed (BCI, KB, MAG, CVC).
const title = s => /[a-z]/.test(s) ? s : s.split(' ').map((w, i) => SMALL.has(w) ? (i ? w.toLowerCase() : w[0] + w.slice(1).toLowerCase()) : w.length <= 3 && /^[A-Z]+$/.test(w) && !PLAIN.has(w) ? w : /\d/.test(w) ? w.toLowerCase() : w[0] + w.slice(1).toLowerCase()).join(' ');

function parseBlock(rows, ctx) {
  const lines = c => rows.map(r => r[c]).filter(Boolean);
  const b = { supers: [], phone: '', truck: '', driver: '', customer: '', code: rows[0][3], site: '', address: '', city: '', lots: '', tasks: [], yards: [], po: '', delivered: 0, missing: null, orderFrom: '', notes: [] };
  for (const s of lines(0)) { const m = PHONE.exec(s); if (m) b.phone = `(${m[1]}) ${m[2]}-${m[3]}`; else b.supers.push(title(s)); }
  const names = [];
  for (const s of lines(1)) { if (/TRUCK|END DUMP/i.test(s)) b.truck = s; else names.push(s); }
  b.driver = names.join(' ');
  const place = [];
  lines(2).forEach((s, i) => {
    if (i === 0) { b.customer = s.replace(/[\s,]+$/, ''); return; }
    const lot = /^LOTS?\s*#?\s*(.*)$/i.exec(s);
    if (lot) b.lots = lot[1].replace(/[\s,]+$/, '');
    else if (/\bBILL\b/i.test(s)) b.notes.push(s);
    else place.push(s.replace(/[\s,]+$/, ''));
  });
  if (place.length) { const last = place[place.length - 1]; if (place.length > 1 || !(STREET.test(last) || CROSS.test(last))) b.city = title(place.pop().replace(/[\s,]+CA\.?$/i, '')); }
  const ai = place.findIndex(s => STREET.test(s)); const ci = ai >= 0 ? ai : place.findIndex(s => CROSS.test(s));
  if (ci >= 0) b.address = title(place.splice(ci, 1)[0]);
  b.site = place.map(title).join(', ');
  const common = (s) => {
    let m;
    if ((m = /^PO\s*#?\s*(\d{3,6})$/i.exec(s))) { b.po = m[1]; return true; }
    if ((m = /^DELIVER+E?D?\s+(\d+)(\s+LOADS?)?$/i.exec(s)) && !/^DELIVER\s/i.test(s)) { b.delivered += Number(m[1]); b.notes.push(s); return true; }
    if ((m = /^MISSING\s+(\d+)$/i.exec(s))) { b.missing = Number(m[1]); b.notes.push(s); return true; }
    if ((m = /^ORDER FROM\s+(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})$/i.exec(s))) { b.orderFrom = cellDate(m[1]); return true; }
    return false;
  };
  for (const r of rows) {
    const t = r[4], y = r[5]; let task = null;
    if (t && !common(t)) { task = readTask(t); if (task) b.tasks.push(task); else b.notes.push(t); }
    if (y && !common(y)) { const known = ctx.yardOf(y); if (task) task.yard = y; else if (known || (b.tasks.length === 1 && rows.indexOf(r) <= 2 && !b.yards.length && !/WILL|HELP|MORNING|PURCHASE|INVOICED|RECEIVED|CHARGE|^ON /i.test(y))) b.yards.push(y); else b.notes.push(y); }
  }
  return b;
}

// ctx: { drivers: [{id, name}], trucks: [{id, truckNum}], yards: [{id, name}] }
function parseSchedule(buf, ctx, sheetName) {
  const sheets = readWorkbook(buf).map(s => ({ ...s, heads: headersOf(s) })).filter(s => s.heads.length);
  if (!sheets.length) throw new Error('No schedule found: no sheet has the "SUPER ON SITE / DRIVER" headings');
  const sheet = (sheetName && sheets.find(s => s.name === sheetName)) || sheets.find(s => /^DATA TO MAKE SAMPLES$/i.test(s.name.trim())) || sheets[0];
  const norm = s => str(s).toUpperCase().replace(/[^A-Z0-9 ]/g, '');
  const driverOf = s => { const w = norm(s).split(' ')[0]; if (w.length < 3) return null; const hits = ctx.drivers.filter(d => { const n = norm(d.name).split(' ')[0]; return n === w || n.startsWith(w); }); return hits.length === 1 ? hits[0] : null; };
  const truckOf = s => { const m = /(\d+[A-Z]?)\s*$/i.exec(str(s)); return m ? ctx.trucks.find(t => ((/(\d+[A-Z]?)\s*$/i.exec(str(t.truckNum)) || [])[1] || '').toUpperCase() === m[1].toUpperCase()) || null : null; };
  const words = s => norm(s).split(' ').map(w => w.replace(/S$/, '')).filter(w => w.length > 2 && !['THE', 'YARD', 'SHOP', 'PRE', 'LOAD'].includes(w));
  const yardOf = s => {
    if (/\bVBT\b/i.test(s)) return ctx.yards.find(y => y.id === 'vbt') || null;
    const w = words(s); if (!w.length) return null;
    const exact = ctx.yards.find(y => words(y.name).join(' ') === w.join(' ')); if (exact) return exact;
    const hits = ctx.yards.filter(y => { const yw = words(y.name); return yw.length && yw.every(x => w.includes(x)); });
    return hits.length === 1 ? hits[0] : null;
  };
  const cell = (r, c) => { const row = sheet.rows.get(r); return row ? str(row.get(c)) : ''; };
  const last = Math.max(...sheet.rows.keys());
  const blocks = [], dayNumbers = {};
  for (const h of sheet.heads) {
    const end = Math.min(...sheet.heads.filter(x => x.c === h.c && x.r > h.r).map(x => x.r), last + 1);
    let cur = null;
    for (let r = h.r + 1; r < end; r++) {
      const row = [0, 1, 2, 3, 4, 5].map(i => cell(r, h.c + i)); const d = row[1];
      const starts = d && !/TRUCK|END DUMP/i.test(d) && (driverOf(d) || !cur || !cur.rows[cur.rows.length - 1][1] || /TRUCK|END DUMP/i.test(cur.rows[cur.rows.length - 1][1]));
      if (starts) { cur = { date: h.date, row: r, rows: [] }; blocks.push(cur); }
      if (cur && row.some(Boolean)) cur.rows.push(row);
    }
  }
  const jobs = new Map(), skipped = [];
  for (const bl of blocks) {
    const b = parseBlock(bl.rows, { yardOf });
    if (b.po && bl.date) { dayNumbers[bl.date] = dayNumbers[bl.date] || {}; dayNumbers[bl.date][b.po] = (dayNumbers[bl.date][b.po] || 0) + 1; }
    if (!b.customer || !b.tasks.length) { skipped.push({ date: bl.date, row: bl.row, driver: b.driver, text: bl.rows.flat().filter(Boolean).join(' · ').slice(0, 200) }); continue; }
    b.tasks.forEach((t, i) => {
      const yardText = t.yard || b.yards[0] || '';
      const key = [norm(b.customer), norm(b.code), b.code ? '' : norm(b.site + b.address), t.material, t.tons || t.loads, b.orderFrom].join('|');
      let j = jobs.get(key);
      if (!j) {
        j = { key, customer: title(b.customer), jobCode: b.code, siteName: b.site, address: b.address, city: b.city, lots: b.lots, superName: b.supers.join(', '), superPhone: b.phone, material: t.material, loads: t.loads, tons: t.tons,
          orderedOn: b.orderFrom || bl.date, yardText, yardId: (yardOf(yardText) || {}).id || '', delivered: 0, lastMissing: null, entries: [], notes: [], warnings: [...t.warnings] };
        jobs.set(key, j);
      }
      for (const k of ['lots', 'superPhone', 'address', 'city']) if (!j[k] && b[k === 'superPhone' ? 'phone' : k]) j[k] = b[k === 'superPhone' ? 'phone' : k];
      if (i === 0) { j.delivered += b.delivered; if (b.missing != null && (!j.lastMissing || bl.date >= j.lastMissing.date)) j.lastMissing = { date: bl.date, n: b.missing }; }
      const drv = driverOf(b.driver), truck = truckOf(b.truck);
      if (!j.entries.some(e => e.date === bl.date && e.driverText === b.driver)) j.entries.push({ date: bl.date, driverText: b.driver, driverId: drv ? drv.id : '', haulerName: drv ? '' : title(b.driver), truckUnitId: truck && drv ? truck.id : '', truckText: b.truck });
      for (const n of [...b.notes, ...b.yards.slice(1).map(y => 'yard: ' + y)]) if (!/^(DELIVER+E?D?\s+\d|MISSING\s+\d)/i.test(n) && !j.notes.includes(n)) j.notes.push(n);
    });
  }
  // One spelling per customer: "Kb Homes" and "KB Homes" are the same one.
  const spelling = new Map();
  for (const j of jobs.values()) { const k = norm(j.customer); const m = spelling.get(k) || new Map(); m.set(j.customer, (m.get(j.customer) || 0) + 1); spelling.set(k, m); }
  for (const j of jobs.values()) j.customer = [...spelling.get(norm(j.customer))].sort((a, z) => z[1] - a[1])[0][0];
  const list = [...jobs.values()].map(j => {
    const owed = Math.max(0, j.loads - j.delivered);
    if (!j.yardId) j.warnings.push(j.yardText ? `yard "${j.yardText}" is not on the yard list` : 'no pickup yard on the sheet');
    if (j.delivered > j.loads) j.warnings.push(`the sheet shows ${j.delivered} delivered against ${j.loads}`);
    if (j.lastMissing && j.lastMissing.n !== owed) j.warnings.push(`the sheet's last note says ${j.lastMissing.n} missing; the delivered notes leave ${owed}`);
    j.entries.sort((a, z) => a.date.localeCompare(z.date));
    return { ...j, delivered: Math.min(j.delivered, j.loads), owed };
  }).sort((a, z) => a.entries[0].date.localeCompare(z.entries[0].date) || a.customer.localeCompare(z.customer));
  const dates = [...new Set(sheet.heads.map(h => h.date).filter(Boolean))].sort();
  return { sheet: sheet.name, sheets: sheets.map(s => s.name), dates, jobs: list, skipped, blocks: blocks.length,
    dayNumbers: Object.fromEntries(Object.entries(dayNumbers).map(([d, m]) => [d, Object.entries(m).sort((a, z) => z[1] - a[1])[0][0]])) };
}
module.exports = { parseSchedule, readWorkbook };
