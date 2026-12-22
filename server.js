// VBT Dispatch — Clean Build
// Core scope: Login, POs, Board, Driver guided flow, Approvals, Ready to Bill
const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const IS_PROD = process.env.NODE_ENV === 'production';

// ── REQUIRED SECRETS ─────────────────────────────────────────────────────────
// Production refuses to boot without these. There are deliberately no
// fallback values anywhere in the source: a known default session secret lets
// anyone forge a login cookie, a known default encryption key makes the stored
// QuickBooks tokens readable, and a missing DATABASE_URL would silently write
// the day's dispatch to a disk Railway wipes on the next deploy.
const REQUIRED_PROD_SECRETS = {
  DATABASE_URL:      'Postgres connection string — the only durable store',
  SESSION_SECRET:    'signs login cookies (any long random string)',
  QB_ENCRYPTION_KEY: 'encrypts QuickBooks OAuth tokens at rest (any long random string)',
};
if (IS_PROD) {
  const missing = Object.keys(REQUIRED_PROD_SECRETS).filter(k => !String(process.env[k] || '').trim());
  if (missing.length) {
    console.error('FATAL: required production secrets are not set:');
    for (const k of missing) console.error(`  ${k.padEnd(18)} — ${REQUIRED_PROD_SECRETS[k]}`);
    console.error('Set them in the Railway service variables and redeploy.');
    process.exit(1);
  }
}
// Dev only: a per-process random value, never a literal in the source.
// Sessions and dev-only QuickBooks tokens reset on each restart, which is fine
// locally and impossible in production because of the guard above.
if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('⚠ SESSION_SECRET not set — using a random per-process value (dev only; sessions reset on restart).');
}
if (!process.env.QB_ENCRYPTION_KEY) {
  process.env.QB_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  console.warn('⚠ QB_ENCRYPTION_KEY not set — using a random per-process value (dev only; QuickBooks tokens reset on restart).');
}

const qb = require('./qb');
const mailer = require('./mailer');
const geocoder = require('./geocode');

const app = express();

// ── ASYNC ROUTE SAFETY ───────────────────────────────────────────────────────
// Express 4 does not catch a rejected promise from an async handler: the
// request hangs forever and the caller sees nothing, while the in-memory
// store may already be half-changed. Every handler registered through
// app.<verb>() is wrapped here once, centrally, so a throw becomes next(err)
// and the error middleware at the bottom answers with a real 500.
// test-e2e.sh section 20 fails if this block is removed.
function wrapAsyncHandler(fn) {
  if (Array.isArray(fn)) return fn.map(wrapAsyncHandler);
  if (typeof fn !== 'function' || fn.length === 4) return fn;   // error middleware stays as-is
  return function asyncSafe(req, res, next) {
    let out;
    try { out = fn(req, res, next); } catch (e) { return next(e); }
    if (out && typeof out.then === 'function') out.then(undefined, next);
  };
}
for (const verb of ['get', 'post', 'put', 'delete', 'patch', 'all']) {
  const original = app[verb].bind(app);
  app[verb] = function (pathArg, ...handlers) {
    if (verb === 'get' && handlers.length === 0) return original(pathArg);   // app.get('setting name')
    return original(pathArg, ...handlers.map(wrapAsyncHandler));
  };
}

// ── LINXUP WEBHOOK GATE — before any body is parsed ─────────────────────────
// The OA7 audit found the webhook's JSON body was parsed by the global parser
// before its token was checked: an unauthenticated 20 MB body cost a full
// parse (measured: ~130–330 ms and ~30 MB of heap per request). The gate runs
// first: token, then size, then content type; only then does a parser with
// the webhook's own 2 MB cap read the body. `linxup` is constructed further
// down; the gate only touches it when a request arrives.
function linxupWebhookGate(req, res, next) {
  const auth = linxup.authorize(req.headers);
  if (!auth.ok) {
    if (auth.status === 401) linxup.counters.unauthorized++;
    res.set('Connection', 'close');   // stop reading a body we will never use
    return res.status(auth.status).json(auth.status === 404 ? { error: 'Not found' } : { error: 'Unauthorized' });
  }
  const len = Number(req.headers['content-length'] || 0);
  if (len > LINXUP_WEBHOOK_MAX_BYTES) { linxup.counters.rejected++; res.set('Connection', 'close'); return res.status(413).json({ error: 'Payload too large' }); }
  if (!/^application\/(.+\+)?json\b/i.test(String(req.headers['content-type'] || ''))) { linxup.counters.rejected++; return res.status(415).json({ error: 'Send JSON (Content-Type: application/json)' }); }
  next();
}
const LINXUP_WEBHOOK_MAX_BYTES = 2 * 1024 * 1024;
app.post('/api/linxup/:type', linxupWebhookGate, express.json({ limit: LINXUP_WEBHOOK_MAX_BYTES, type: () => true }), (err, req, res, next) => {
  // A body the webhook parser refused (too large without a length header,
  // or not JSON) answers here, counted, before the global parser ever runs.
  if (!err) return next();
  linxup.counters.rejected++;
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
  return res.status(400).json({ error: 'Invalid JSON' });
});

app.use(express.json({
  limit: '25mb',
}));
app.use(express.urlencoded({ extended: true }));

// ── SESSION (Postgres-backed when DATABASE_URL is set) ───────────────────────
// Railway terminates TLS at its proxy; trusting one hop lets express-session
// see the request as https so the cookie can be Secure in production.
if (IS_PROD) app.set('trust proxy', 1);
const sessionOpts = {
  secret: process.env.SESSION_SECRET,
  name: 'vbt.sid',
  resave: false, saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 7, httpOnly: true, sameSite: 'lax', secure: IS_PROD }
};
// Railway/Supabase Postgres needs TLS; a local test database does not.
// `?sslmode=disable` in DATABASE_URL (or PGSSL=disable) turns it off.
function pgSsl() {
  const url = String(process.env.DATABASE_URL || '');
  if (process.env.PGSSL === 'disable' || /sslmode=disable/.test(url)) return false;
  return { rejectUnauthorized: false };
}
// Database condition, for /healthz and for naming failures honestly.
const dbState = { lastOkAt: '', lastFailAt: '', lastFailMessage: '', failures: 0 };
const DB_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  '57P01', '57P02', '57P03', '08000', '08003', '08006', '08001', '08004', '53300']);
function isDbError(err) {
  if (!err) return false;
  if (err.dbUnreachable) return true;
  if (DB_ERROR_CODES.has(err.code)) return true;
  if (err.name === 'AggregateError' && Array.isArray(err.errors) && err.errors.some(isDbError)) return true;
  return /timeout exceeded when trying to connect|Connection terminated|connect ETIMEDOUT|connect ECONNREFUSED|the database system is (starting|shutting)/i.test(String(err.message || ''));
}
function noteDbFailure(err) {
  dbState.failures++;
  dbState.lastFailAt = new Date().toISOString();
  dbState.lastFailMessage = String(err && err.message || err || '').slice(0, 200);
}

let sessionPool = null;
if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    // ONE pool for the whole app (the dispatch store reuses it in initPg).
    // Small and long-lived: Supabase's pooler hands out a limited number of
    // server connections, and every fresh TCP connect is a chance to time out
    // on a flaky path, so keep a few warm sockets instead of churning.
    sessionPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: pgSsl(),
      max: Number(process.env.PG_POOL_MAX || 5),
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      idleTimeoutMillis: 60000,         // hold idle sockets a minute rather than reconnecting per request
      connectionTimeoutMillis: 8000,    // fail a dead host fast; never hang boot or a request forever
      allowExitOnIdle: false,
    });
    sessionPool.on('error', e => { noteDbFailure(e); console.error('Pool error:', e.message); });
    sessionPool.on('connect', () => { dbState.lastOkAt = new Date().toISOString(); });
    const pgSession = require('connect-pg-simple')(session);
    const pgStore = new pgSession({
      pool: sessionPool,
      tableName: 'user_sessions',
      createTableIfMissing: true,
      pruneSessionInterval: 60 * 15,
      errorLog: (...a) => console.error('[session store]', ...a),
    });
    // Resilience: a session-store READ failure must not turn every request
    // into a 500. It is treated as "no session" — the caller is anonymous,
    // sees the login page, and protected routes still refuse them. Nothing
    // is ever fabricated: a login WRITE that fails still fails loudly.
    const rawGet = pgStore.get.bind(pgStore), rawTouch = pgStore.touch.bind(pgStore), rawSet = pgStore.set.bind(pgStore);
    pgStore.get = (sid, cb) => rawGet(sid, (err, sess) => {
      if (err) { noteDbFailure(err); console.error('[session store] read failed, treating request as anonymous:', err.message); return cb(null, null); }
      cb(null, sess);
    });
    pgStore.touch = (sid, sess, cb) => rawTouch(sid, sess, (err) => { if (err) noteDbFailure(err); cb(); });
    pgStore.set = (sid, sess, cb) => rawSet(sid, sess, (err) => { if (err) { noteDbFailure(err); err.dbUnreachable = true; } cb(err); });
    sessionOpts.store = pgStore;
    console.log('✓ Session store: Postgres');
  } catch (e) {
    console.error('⚠ Postgres session store failed:', e.message);
  }
}
app.use(session(sessionOpts));

// ── RESPONSE HEADERS ─────────────────────────────────────────────────────────
// The app is never meant to be framed by another site (a framed dispatch
// board is a click-jacking target: Approve, Send to QuickBooks), a photo is
// never to be sniffed into a script, and in production the browser is told to
// use https only.
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  // Other sites learn only this site's address, never the page. Not
  // 'same-origin': OpenStreetMap refuses map tiles to a site that does not
  // name itself, and the Fleet Map goes blank.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  next();
});

// ── SESSION GUARD ────────────────────────────────────────────────────────────
// Runs before every route, so no handler can forget it.
//  1. A login that was revoked — the office disabled or removed the driver, or
//     the password changed — stops working on its next request, not when its
//     seven-day cookie runs out. revokeUserSessions() records the moment in
//     memory (immediate, covers the in-memory session store) and deletes the
//     user's rows from user_sessions (durable across a restart).
//  2. A session that signed in with a published default password can reach
//     only the change-password page until it has chosen a new one.
const sessionsRevokedAt = new Map();   // username -> ms; sessions signed in at or before it are dead
const FORCE_PASSWORD_CHANGE = IS_PROD || process.env.VBT_FORCE_PASSWORD_CHANGE === '1';
const PASSWORD_CHANGE_OPEN = new Set(['/change-password', '/api/account/password', '/logout', '/login', '/logo.png', '/healthz']);
async function revokeUserSessions(username, keepReq) {
  const uname = String(username || '').toLowerCase();
  if (!uname) return;
  const now = Date.now();
  sessionsRevokedAt.set(uname, now);
  // The session doing the change (a user changing their own password) stays.
  if (keepReq?.session?.user?.username === uname) keepReq.session.user.loginAt = now + 1;
  if (sessionPool) {
    try {
      await sessionPool.query(`DELETE FROM user_sessions WHERE sess->'user'->>'username' = $1 AND sid <> $2`, [uname, keepReq?.sessionID || '']);
    } catch (e) {
      // Still revoked for this process (the map above); a restart before the
      // rows expire would bring them back, so say so where it will be seen.
      if (e.code !== '42P01') console.error(`[sessions] could not delete stored sessions for "${uname}":`, e.message);
    }
  }
}
app.use((req, res, next) => {
  const u = req.session?.user;
  if (!u) return next();
  const cut = sessionsRevokedAt.get(String(u.username || '').toLowerCase());
  if (cut && !(Number(u.loginAt) > cut)) {
    // A fresh, anonymous session: the request goes on as a signed-out visitor.
    return req.session.regenerate(() => next());
  }
  // An account that still opens with a published default is NOT SET UP: it has
  // no session at all (a session from before this rule ends here). Holding it
  // on the change-password page would let whoever signed in first — anyone who
  // has read the source — choose the account's password.
  if (FORCE_PASSWORD_CHANGE && accountsOnDefaultPassword.has(String(u.username || '').toLowerCase())) return req.session.regenerate(() => next());
  // Held: signed in with a temporary password someone else set (the owner's
  // set-up value, an admin reset, an office-set driver password).
  const held = !!u.mustChangePassword;
  if (held && !PASSWORD_CHANGE_OPEN.has(req.path)) {
    if (req.path.startsWith('/api/')) return res.set('X-VBT-Auth', 'password-change').status(403).json({ error: 'password_change_required', message: 'Choose a new password first.', changeAt: '/change-password' });
    return res.redirect('/change-password');
  }
  next();
});

// ── SUPABASE STORAGE (for photo uploads — Phase 2) ──────────────────────────
const SUPABASE_URL    = process.env.SUPABASE_URL || '';
const SUPABASE_KEY    = process.env.SUPABASE_SERVICE_KEY || '';
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'vbt-photos';
let supabaseEnabled = false;
let supabase = null;

// ── SINGLE COMPANY ───────────────────────────────────────────────────────────
// This is Valley Best's own internal system. There is no multi-tenancy, no
// signup, no subscriptions and no Stripe — all of that was removed
// deliberately. There is exactly one operation and one dataset.
//
// The users table still carries a company_id column because it holds real
// driver logins and dropping a column from a live table risks losing them.
// It is pinned to the single constant below and is never varied.

console.log('[Supabase config] URL:', SUPABASE_URL ? SUPABASE_URL : '(missing)');
console.log('[Supabase config] KEY:', SUPABASE_KEY ? `[${SUPABASE_KEY.slice(0,8)}...${SUPABASE_KEY.slice(-4)}, len=${SUPABASE_KEY.length}]` : '(missing)');
console.log('[Supabase config] BUCKET:', SUPABASE_BUCKET);

if (SUPABASE_URL && SUPABASE_KEY) {
  try {
    const { createClient } = require('@supabase/supabase-js');
    supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    supabaseEnabled = true;
    console.log('✓ Supabase Storage configured (bucket: ' + SUPABASE_BUCKET + ')');
  } catch (e) {
    console.error('⚠ Supabase init failed:', e.message);
  }
} else {
  console.log('⚠ Supabase not configured — photo uploads will be rejected (no DB/file fallback by design)');
}

// Generate a strong random folder path so public URLs are unguessable
function randomKey(len = 16) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

// Upload a base64 image to Supabase, return its public URL
async function uploadPhoto(kind, dataUrl, loadId) {
  console.log(`[uploadPhoto] called: kind=${kind}, loadId=${loadId}, supabaseEnabled=${supabaseEnabled}, bucket=${SUPABASE_BUCKET}`);

  if (!supabaseEnabled) {
    console.log('[uploadPhoto] Supabase not enabled, throwing');
    throw new Error('Supabase not configured');
  }
  if (!dataUrl || !dataUrl.startsWith('data:')) {
    console.log('[uploadPhoto] Invalid data URL');
    throw new Error('Invalid image data');
  }

  const match = dataUrl.match(/^data:(image\/[a-z]+);base64,(.+)$/);
  if (!match) {
    console.log('[uploadPhoto] Bad format, dataUrl starts with:', dataUrl.slice(0, 50));
    throw new Error('Invalid data URL format');
  }
  const contentType = match[1];
  const base64 = match[2];
  const buffer = Buffer.from(base64, 'base64');
  console.log(`[uploadPhoto] parsed ${contentType}, buffer size: ${buffer.length} bytes`);

  const ext = contentType === 'image/png' ? 'png' : 'jpg';
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm   = String(now.getMonth() + 1).padStart(2, '0');
  const folder = (kind === 'signature') ? 'signatures' : 'tickets';
  const path = `${folder}/${yyyy}/${mm}/${loadId || 'unknown'}-${randomKey(16)}.${ext}`;

  console.log(`[uploadPhoto] uploading to: bucket="${SUPABASE_BUCKET}", path="${path}"`);

  const { data: uploadData, error } = await supabase.storage
    .from(SUPABASE_BUCKET)
    .upload(path, buffer, { contentType, upsert: false });

  if (error) {
    console.error('[uploadPhoto] SUPABASE ERROR:', JSON.stringify(error, null, 2));
    console.error('[uploadPhoto] error.message:', error.message);
    console.error('[uploadPhoto] error.statusCode:', error.statusCode);
    throw new Error(`Supabase upload failed: ${error.message || JSON.stringify(error)}`);
  }
  console.log('[uploadPhoto] upload succeeded, data:', uploadData);

  const { data: urlData } = supabase.storage.from(SUPABASE_BUCKET).getPublicUrl(path);
  console.log('[uploadPhoto] public URL:', urlData.publicUrl);
  return urlData.publicUrl;
}

// ── USERS & TRUCKS ───────────────────────────────────────────────────────────
// ── USERS ────────────────────────────────────────────────────────────────────
// Roles:
//   admin   — full access. Can manage pricing, delete records, archive, sync, everything.
//             Currently: Oscar, Perla, Joshua.
//   manager — reserved for future office staff (e.g. dispatcher hires) who do day-to-day
//             dispatch but shouldn't touch pricing or destructive actions. Unused for now.
//   driver  — locked-down mobile flow, sees only their own loads.
// The passwords a fresh install is seeded with. They are in the source and
// were printed in the README, so they are public: anyone who has read either
// knows them. An environment variable (<NAME>_PASS) replaces one at seed time;
// a login that still verifies against any value in this list is asked for a
// new password before it can do anything (see PASSWORD CHANGE below).
const SEED_DEFAULT_PASSWORDS = {
  joshua: 'joshua123', oscar: 'oscar123', perla: 'perla123',
  beryle: 'beryle123', matthew: 'matthew123', rigo: 'rigo123', leonardo: 'leo123', carlos: 'carlos123',
};
// Also public, from earlier READMEs, whether or not an account ever used them.
const PUBLISHED_PASSWORDS = new Set([...Object.values(SEED_DEFAULT_PASSWORDS), 'vbt2025!']);
const seedPass = (uname) => process.env[uname.toUpperCase() + '_PASS'] || SEED_DEFAULT_PASSWORDS[uname];
const USERS = {
  // Admins (full power)
  joshua:   { password: seedPass('joshua'),   role: 'admin',   truckId: null,       displayName: 'Joshua'   },
  oscar:    { password: seedPass('oscar'),    role: 'admin',   truckId: null,       displayName: 'Oscar'    },
  perla:    { password: seedPass('perla'),    role: 'admin',   truckId: null,       displayName: 'Perla'    },
  // Drivers
  beryle:   { password: seedPass('beryle'),   role: 'driver',  truckId: 'beryle',   displayName: 'Beryle'   },
  matthew:  { password: seedPass('matthew'),  role: 'driver',  truckId: 'matthew',  displayName: 'Matthew'  },
  rigo:     { password: seedPass('rigo'),     role: 'driver',  truckId: 'rigo',     displayName: 'Rigo'     },
  leonardo: { password: seedPass('leonardo'), role: 'driver',  truckId: 'leonardo', displayName: 'Leonardo' },
  carlos:   { password: seedPass('carlos'),   role: 'driver',  truckId: 'carlos',   displayName: 'Carlos'   },
};

// LEGACY NAMING: `TRUCKS` is really the DRIVER roster — `id` is the driver's
// login and `load.truckId` points at a driver, not a vehicle. Renaming that
// field would touch a hundred call sites and every saved load, so it stays.
// The real vehicle fleet lives in `store.trucks` (see DEFAULT_TRUCKS below)
// and a load's vehicle is `load.truckUnitId`.
const TRUCKS = [
  { id: 'beryle',   label: 'Beryle',   truckNum: 'Truck #2'  },
  { id: 'matthew',  label: 'Matthew',  truckNum: 'Truck #4'  },
  { id: 'rigo',     label: 'Rigo',     truckNum: 'Truck #14' },
  { id: 'leonardo', label: 'Leonardo', truckNum: 'Truck #12' },
  { id: 'carlos',   label: 'Carlos',   truckNum: 'Truck #2B' },
];

// ── FLEET — real vehicles, independent of drivers ────────────────────────────
// Seeded once from the five trucks Valley Best already runs, preserving each
// truck number and its historical driver. After seeding these are ordinary
// editable records: any driver can take any truck.
const DEFAULT_TRUCKS = [
  { id: 'truck-2',   truckNum: 'Truck #2',   type: 'End Dump',   status: 'available', defaultDriverId: 'beryle',   mileage: null, maintenanceNotes: '', active: true },
  { id: 'truck-4',   truckNum: 'Truck #4',   type: 'End Dump',   status: 'available', defaultDriverId: 'matthew',  mileage: null, maintenanceNotes: '', active: true },
  { id: 'truck-14',  truckNum: 'Truck #14',  type: 'End Dump',   status: 'available', defaultDriverId: 'rigo',     mileage: null, maintenanceNotes: '', active: true },
  { id: 'truck-12',  truckNum: 'Truck #12',  type: 'End Dump',   status: 'available', defaultDriverId: 'leonardo', mileage: null, maintenanceNotes: '', active: true },
  { id: 'truck-2b',  truckNum: 'Truck #2B',  type: 'End Dump',   status: 'available', defaultDriverId: 'carlos',   mileage: null, maintenanceNotes: '', active: true },
];

const TRUCK_STATUSES  = ['available', 'in-service', 'maintenance', 'out-of-service'];
const DRIVER_STATUSES = ['available', 'working', 'off'];

// The DRIVER roster in the legacy `{ id, label, truckNum }` shape the UI's
// Driver dropdown still expects. Kept separate from store.trucks, which is the
// vehicle fleet — conflating the two is what put truck ids in the driver
// picker and left driverName blank on every new load.
function driverRoster() {
  const fleet = store.trucks || [];
  const src = (store.drivers || []).filter(d => d.active !== false);
  if (!src.length) return TRUCKS.map(t => ({ ...t, active: true }));
  return src.map(d => {
    const t = fleet.find(x => x.id === d.defaultTruckId);
    return { id: d.id, label: d.name || d.id, truckNum: t ? t.truckNum : '', active: true };
  });
}

// ONE driver roster. store.drivers is the dispatch source of truth (name,
// default truck, status, active); the Postgres users table only holds the
// login for that same id (users.truck_id === driver id === load.truckId).
// Everything that names a driver — Drivers & Trucks, Quick Assign, PO
// creation, assignment validation, driver login — resolves through here.
function rosterDriver(id) {
  return (store.drivers || []).find(d => d.id === id) || null;
}
function upsertRosterDriver({ id, name, defaultTruckId, active, status, phone, notes, linxupPersonId }) {
  if (!Array.isArray(store.drivers)) store.drivers = [];
  let d = rosterDriver(id);
  if (!d) {
    d = { id, name: name || id, login: id, phone: '', status: 'available', defaultTruckId: null, active: true, notes: '' };
    store.drivers.push(d);
  }
  if (name !== undefined && String(name).trim()) d.name = String(name).trim();
  if (defaultTruckId !== undefined) d.defaultTruckId = defaultTruckId || null;
  if (active !== undefined) d.active = !!active;
  if (status !== undefined && DRIVER_STATUSES.includes(status)) d.status = status;
  if (phone !== undefined) d.phone = phone;
  if (notes !== undefined) d.notes = notes;
  // Which Linxup person this driver is. Informational only: it lets the board
  // say "Linxup reports Rigo in Truck #2" and flag a disagreement.
  if (linxupPersonId !== undefined) d.linxupPersonId = (linxupPersonId === null || linxupPersonId === '') ? null : Number(linxupPersonId);
  return d;
}
// Roster + login state, for the Drivers & Trucks screen.
async function fleetDrivers() {
  const logins = new Map();
  if (pg) {
    try {
      const r = await pg.query(`SELECT username, truck_id, active FROM users WHERE company_id = $1 AND role = 'driver'`, [DEFAULT_COMPANY_ID]);
      r.rows.forEach(row => logins.set(row.truck_id || row.username, { username: row.username, active: row.active !== false }));
    } catch (e) { console.error('[fleetDrivers] users lookup failed:', e.message); }
  }
  return (store.drivers || []).map(d => {
    const login = logins.get(d.id) || (!pg && (store.fileLogins || {})[d.id] ? { username: d.id, active: d.active !== false } : null);
    return {
      id: d.id, username: d.id, displayName: d.name || d.id,
      defaultTruckId: d.defaultTruckId || null, status: d.status || 'available',
      active: d.active !== false, phone: d.phone || '', notes: d.notes || '',
      hasLogin: !!login, loginActive: login ? login.active : false,
      linxupPersonId: d.linxupPersonId == null ? null : Number(d.linxupPersonId),
    };
  });
}

// The truck a load is running on. Falls back to the driver's historical truck
// so loads created before the fleet existed still show the right vehicle.
function getTruckForLoad(l) {
  if (!l) return null;
  const fleet = store.trucks || [];
  if (l.truckUnitId) {
    const t = fleet.find(x => x.id === l.truckUnitId);
    if (t) return t;
  }
  // No fallback to the driver's usual truck: showing a truck number the
  // dispatcher never assigned is worse than showing none.
  return null;
}

// ── TRAILERS ─────────────────────────────────────────────────────────────────
// A trailer is a third, independent asset: any truck can pull any trailer, so
// nothing is derived from the truck. `defaultTruckId` is only a Quick Assign
// pre-fill (like a truck's "usual driver"). Trailers are never deleted once a
// load references them — deactivated instead, so history keeps its trailer.
const TRAILER_STATUSES = ['available', 'in-service', 'maintenance', 'out-of-service'];
function getTrailerForLoad(l) {
  if (!l || !l.trailerId) return null;
  return (store.trailers || []).find(t => t.id === l.trailerId) || null;
}
function trailerPublic(t) {
  return t ? { id: t.id, number: t.number, type: t.type || '', status: t.status || 'available' } : null;
}

// ── SCALE / INTERNAL TICKETS (one per trip) ──────────────────────────────────
// A trip's ticket is the supplier scale ticket (net tons from the scale) or a
// VBT internal ticket for material out of our own yard. The number is unique
// across every trip on every load, live or archived — the same physical
// ticket can never be counted twice. Voided loads are excluded: a load that
// was voided and re-run legitimately reuses its tickets.
const TICKET_SOURCES = ['supplier', 'vbt'];
function ticketKey(n) { return String(n == null ? '' : n).trim().toUpperCase().replace(/\s+/g, ''); }
function allLoadsWithArchive() {
  return [...store.loads, ...(store.archive || []).flatMap(b => b.loads || [])];
}
// Archived loads and POs are full copies inside store.archive[]. Anything that
// still refers to a load by id after it was archived — a billing batch, a
// vendor bill, a freight segment, a report — resolves it through here, so
// archiving never breaks a link.
function loadsInArchive() { return (store.archive || []).flatMap(b => b.loads || []); }
function posInArchive()   { return (store.archive || []).flatMap(b => b.pos || []); }
function findLoadAnywhere(id) { return store.loads.find(l => l.id === id) || loadsInArchive().find(l => l.id === id) || null; }
function findPoAnywhere(id)   { return store.pos.find(p => p.id === id) || posInArchive().find(p => p.id === id) || null; }
// Which trip (on which load) already carries this ticket number, if any.
function findTicketOwner(number, exclude = {}) {
  const k = ticketKey(number); if (!k) return null;
  for (const l of allLoadsWithArchive()) {
    if (l.voided) continue;
    for (const t of (l.trips || [])) {
      if (!t.ticket || ticketKey(t.ticket.number) !== k) continue;
      if (exclude.loadId === l.id && Number(exclude.tripNum) === Number(t.tripNum)) continue;
      return { load: l, trip: t };
    }
  }
  return null;
}
// The refusal names the load that owns the ticket so the driver can tell a
// typo from a genuinely reused ticket.
function ticketOwnerMessage(number, owner) {
  const l = owner.load;
  const po = store.pos.find(p => p.id === l.poId) || (store.archive || []).flatMap(b => b.pos || []).find(p => p.id === l.poId) || {};
  const who = l.driverName ? `, ${l.driverName}` : '';
  return `Ticket #${String(number).trim()} is already recorded on ${l.id} (PO ${po.poNumber || '—'}, ${po.customer || 'unknown customer'}, load ${owner.trip.tripNum} of ${l.loadsAssigned}${who}). Please check the ticket number.`;
}
function parseTons(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}
// Validate + shape the ticket a driver (or manager) submitted. Returns
// { ticket } or { error }. Photo: a Supabase URL (preferred) or, only when
// the upload service is not configured, the inline data URL.
function buildTicket(input, { by, existing } = {}) {
  const t = input || {};
  const source = String(t.source || '').trim().toLowerCase();
  if (!TICKET_SOURCES.includes(source)) return { error: 'Ticket source must be "supplier" (scale ticket) or "vbt" (internal ticket)' };
  const number = String(t.number || '').trim();
  if (!number) return { error: 'Ticket number is required' };
  if (number.length > 40) return { error: 'Ticket number is too long' };
  const netTons = parseTons(t.netTons);
  if (Number.isNaN(netTons)) return { error: 'Net tons must be a number' };
  if (netTons != null && (netTons < 0 || netTons > 200)) return { error: 'Net tons out of range (0–200)' };
  if (source === 'supplier' && netTons == null) return { error: 'Net tons from the scale ticket are required for a supplier ticket' };
  const photoUrl = t.photoUrl ? String(t.photoUrl).trim() : '';
  const photo = (!photoUrl && typeof t.photo === 'string' && t.photo.startsWith('data:image/')) ? t.photo : '';
  if (photoUrl && !/^https?:\/\//.test(photoUrl)) return { error: 'Ticket photo must be an uploaded image URL' };
  if (source === 'supplier' && !photoUrl && !photo && !(existing && (existing.photoUrl || existing.photo))) {
    return { error: 'A photo of the scale ticket is required' };
  }
  const ticket = {
    source, number, netTons,
    photoUrl: photoUrl || (existing && !photo ? existing.photoUrl || '' : ''),
    photo:    photo    || (existing && !photoUrl ? existing.photo || '' : ''),
    // OCR is assistive only: when a reading was shown to the driver it is kept
    // here for audit; the confirmed values above are what count.
    ocr: t.ocr && typeof t.ocr === 'object' ? { number: t.ocr.number == null ? '' : String(t.ocr.number), netTons: parseTons(t.ocr.netTons) || null } : (existing ? existing.ocr || null : null),
    entry: t.ocr && typeof t.ocr === 'object' ? 'ocr-confirmed' : 'typed',
    confirmedBy: by || '',
    confirmedAt: new Date().toISOString(),
  };
  if (ticket.photoUrl) ticket.photo = '';
  return { ticket };
}
// Planned vs actual tons on a load — derived, never stored. Planned stays the
// existing quantity-per-load rule (25 t default) × delivered; actual is the sum
// of confirmed ticket tons. They are reported side by side and never summed.
// ── THE DELIVERED COUNT ─────────────────────────────────────────────────────
// A delivered load is a completed trip: Start → Arrived at pickup → Loaded →
// Arrived at jobsite → Complete, recorded by the driver's taps. The count on
// the load is derived from those trips and can never be typed in. The only
// loads where the record stands on its own are the ones from before per-trip
// tracking, which have no trips[] at all. When a load's record and its trips
// disagree (older data, or anything that bypassed the trip steps), nothing
// downstream — approval, Ready to Bill, costing — trusts the record.
// ONE definition of "completed": the trip carries its completion stamp (set by
// trip-complete, or by the finalizer when the driver stopped at the jobsite).
// The delivered count, the delivered tons, vendor costing and the freight
// segment all read this predicate — never "has a ticket" or "trip exists".
function tripIsCompleted(t) { return !!(t && t.timestamps && t.timestamps.completed); }
function completedTripCount(l) { return (l.trips || []).filter(tripIsCompleted).length; }
function deliveredRecord(l) {
  const record = Number(l.loadsDelivered) || 0, completed = completedTripCount(l), perTrip = (l.trips || []).length > 0;
  return { record, completed, perTrip, count: perTrip ? Math.min(record, completed) : record, mismatch: perTrip && record !== completed };
}
// The ONE tons calculation. Every screen, the approval checklist, Ready to
// Bill, the invoice line and the freight segment read this.
//   Delivered actual tons = ticket tons of COMPLETED trips only.
// A ticket is proof of loading, not of delivery: a trip that was started,
// arrived, loaded and ticketed but never completed stays on the record as an
// open ticket and contributes zero tons, zero tickets and no ticket number
// to anything that bills or approves. A pre-trip-tracking load (no trips)
// has no tickets and reports planned tons from its delivered count, as before.
function loadTons(l) {
  const trips = Array.isArray(l.trips) ? l.trips : [];
  const delivered = deliveredRecord(l).count;
  const hasTicket = t => !!(t.ticket && t.ticket.number);
  const done = trips.filter(tripIsCompleted);
  const ticketed = done.filter(hasTicket);
  const withTons = ticketed.filter(t => t.ticket.netTons != null);
  const round2 = n => Math.round(n * 100) / 100;
  const actualTons = round2(withTons.reduce((s, t) => s + Number(t.ticket.netTons), 0));
  // Loaded and ticketed, not delivered: shown, never counted.
  const openTickets = trips.filter(t => !tripIsCompleted(t) && hasTicket(t))
    .map(t => ({ tripNum: t.tripNum, number: t.ticket.number, netTons: t.ticket.netTons == null ? null : Number(t.ticket.netTons), source: t.ticket.source }));
  const openTons = round2(openTickets.reduce((s, t) => s + (t.netTons || 0), 0));
  const unit = unitKey(l.customerUnit || 'ton');
  const qty = unit === 'ton' ? ((l.tonsPerLoad ? Number(l.tonsPerLoad) : null) ?? qtyPerLoad('ton', l.material)) : null;
  const plannedTons = qty != null ? round2(qty * delivered) : null;
  const sources = new Set(ticketed.map(t => t.ticket.source));
  const tonsSource = !withTons.length ? 'planned' : sources.size > 1 ? 'mixed' : [...sources][0];
  return {
    plannedTons, actualTons,
    tickets: ticketed.length, ticketsWithTons: withTons.length,
    tripsCompleted: done.length,
    // Every completed trip has confirmed tons → the actual figure is complete.
    actualComplete: done.length > 0 && done.every(t => t.ticket && t.ticket.netTons != null),
    missingTickets: done.filter(t => !hasTicket(t)).map(t => t.tripNum),
    tonsSource,
    ticketNumbers: ticketed.map(t => t.ticket.number),
    openTickets, openTons,
  };
}
// Billing basis is a per-customer choice. Default is planned (25 t rule);
// "actual" bills the confirmed ticket tons instead. Nothing switches on its own.
const BILLING_BASES = ['planned', 'actual', 'contract'];
function customerBillingBasis(customerName) { return billingBasisOf({ customer: customerName }).basis; }
// The billing basis of an order, and where it comes from — never assumed in
// silence. Three bases for a per-ton price:
//   planned  — the quantity-per-load rule (25 t per load by default)
//   actual   — the net tons on the scale tickets of the delivered trips
//   contract — whatever the contract defines; the app does not compute it
// Source, in order: the PO's own basis (an override, with its reason) → the
// customer's basis when a person set it → otherwise "planned", marked ASSUMED
// (confirmed: false) so every screen and document that shows it says so.
const BILLING_BASIS_WORDS = { planned: 'planned tons (per-load rule)', actual: 'scale-ticket tons', contract: 'contract-defined quantity' };
function billingBasisOf(po) {
  po = po || {};
  if (BILLING_BASES.includes(po.billingBasis)) return { basis: po.billingBasis, source: 'po', confirmed: true, note: po.billingBasisNote || '', setBy: po.billingBasisSetBy || '', setAt: po.billingBasisSetAt || '' };
  const lc = String(po.customer || '').toLowerCase().trim();
  const c = (store.customers || []).find(x => String(x.name || '').toLowerCase().trim() === lc);
  const basis = c && BILLING_BASES.includes(c.billingBasis) ? c.billingBasis : 'planned';
  // "planned" is also the value a customer record is born with; it counts as a
  // decision only once a person has set or confirmed it.
  const confirmed = !!(c && (c.billingBasisSetAt || basis !== 'planned'));
  return { basis, source: confirmed ? 'customer' : 'assumed', confirmed, note: (c && c.billingBasisNote) || '', setBy: (c && c.billingBasisSetBy) || '', setAt: (c && c.billingBasisSetAt) || '' };
}

// Generic fallback materials list (for the "Other" vendor or legacy data)
const MATERIALS = ['Fill Sand','Gravel','Rock','3/4 Rock','Cold Mix','Recycle Base','Dirt','Base Rock','Other'];

// System constants
const TONS_PER_LOAD = 25;  // 1 truck load = 25 tons (per business rule from owner)

// System-wide default rates — used as fallback when a customer has no negotiated rate.
// Editable by admin in the Vendors & Prices → Default Rates tab.
// Both customer (revenue) and vendor (cost) defaults; per-material.
const DEFAULT_RATES = {
  customer: {
    'Fill Sand':    { unit: 'ton', price: 25 },
    'Gravel':       { unit: 'ton', price: 25 },
    'Rock':         { unit: 'ton', price: 25 },
    '3/4 Rock':     { unit: 'ton', price: 25 },
    'Cold Mix':     { unit: 'ton', price: 25 },
    'Recycle Base': { unit: 'ton', price: 25 },
    'Dirt':         { unit: 'ton', price: 25 },
    'Base Rock':    { unit: 'ton', price: 25 },
    'Other':        { unit: 'ton', price: 25 },
  },
  vendor: {
    'Fill Sand':    { unit: 'ton', price: 22 },
    'Gravel':       { unit: 'ton', price: 22 },
    'Rock':         { unit: 'ton', price: 22 },
    '3/4 Rock':     { unit: 'ton', price: 22 },
    'Cold Mix':     { unit: 'ton', price: 22 },
    'Recycle Base': { unit: 'ton', price: 22 },
    'Dirt':         { unit: 'ton', price: 22 },
    'Base Rock':    { unit: 'ton', price: 22 },
    'Other':        { unit: 'ton', price: 22 },
  },
};

// Default vendors seeded the first time the app runs
// Each vendor has its own list of materials with unit/price/notes
const DEFAULT_VENDORS = [
  { id: 'vulcan',     name: 'Vulcan',                 location: 'Fresno, CA',      active: true },
  { id: 'teichert',   name: 'Teichert',               location: 'Sacramento, CA',  active: true },
  { id: 'granite',    name: 'Granite Construction',   location: 'Fresno, CA',      active: true },
  { id: 'cemex',      name: 'CEMEX',                  location: 'Fresno, CA',      active: true },
  { id: 'keith',      name: 'Keith Farms',            location: 'Fowler, CA',      active: true },
  { id: 'hanson',     name: 'Hanson',                 location: 'Bakersfield, CA', active: true },
  { id: 'vbt',        name: 'VBT Yard',               location: 'Fresno, CA',      active: true },
  { id: 'other',      name: 'Other',                  location: '',                active: true },
];

// Default per-vendor prices (just a starting set — manager edits these)
const DEFAULT_VENDOR_PRICES = {
  vulcan: [
    { id: 'v1', material: '3/4 Rock',   unit: 'TON', price: 38, active: true, notes: '' },
    { id: 'v2', material: 'Base Rock',  unit: 'TON', price: 22, active: true, notes: '' },
    { id: 'v3', material: 'Sand',       unit: 'TON', price: 28, active: true, notes: '' },
  ],
  teichert: [
    { id: 't1', material: 'Fill Sand',  unit: 'TON', price: 18, active: true, notes: '' },
    { id: 't2', material: 'Gravel',     unit: 'TON', price: 32, active: true, notes: '' },
  ],
  granite: [
    { id: 'g1', material: '3/4 Rock',   unit: 'TON', price: 30, active: true, notes: '' },
    { id: 'g2', material: 'Rock',       unit: 'TON', price: 26, active: true, notes: '' },
  ],
  cemex: [
    { id: 'c1', material: 'Cold Mix',   unit: 'TON', price: 95, active: true, notes: '' },
    { id: 'c2', material: 'Base Rock',  unit: 'TON', price: 24, active: true, notes: '' },
  ],
  keith: [
    { id: 'k1', material: 'Fill Sand',  unit: 'TON', price: 16, active: true, notes: '' },
    { id: 'k2', material: 'Recycle Base', unit: 'TON', price: 14, active: true, notes: '' },
  ],
  hanson: [
    { id: 'h1', material: 'Rock',       unit: 'TON', price: 32, active: true, notes: '' },
  ],
  vbt: [
    { id: 'vb1', material: 'Dirt',      unit: 'TON', price: 0, active: true, notes: 'Internal yard' },
  ],
  other: []
};

// ── DATA STORE — Postgres primary, file backup ───────────────────────────────
const DATA_FILE = path.join(__dirname, 'data.json');
let pg = null;
let store = {
  pos: [],
  loads: [],
  archive: [],
  vendors: [],          // [{ id, name, location, active }]
  vendorPrices: {},     // { vendorId: [{ id, material, unit, price, active, notes }] }
  customers: [],        // [{ id, name, code, address, city, phone, email, notes, active, createdAt }]
  customerPrices: {},   // { customerNameLower: [{ id, material, unit, price, active, notes }] }
  defaultRates: null,   // { customer: { mat: { unit, price } }, vendor: { mat: { unit, price } } }
  auditLog: [],         // [{ id, at, user, displayName, role, action, target, details }]
  nextPoNum: 1001,
  nextLoadId: 1,
};

// Default company every legacy VBT record belongs to. Phase 2 will add real
// per-company stores; for now, every existing PO/load/customer is logically
// owned by this company.
const DEFAULT_COMPANY_ID   = 'vbt';
const DEFAULT_COMPANY_NAME = 'Valley Best Trucking';
const DEFAULT_COMPANY_SLUG = 'vbt';

async function initPg() {
  if (!process.env.DATABASE_URL) {
    if (IS_PROD) {
      // Caught earlier at boot, but defensively re-fail here.
      console.error('FATAL: DATABASE_URL is required in production.');
      process.exit(1);
    }
    persistence.mode = 'file';
    persistence.durable = false;
    console.warn('⚠ No DATABASE_URL — dev mode, using file storage (data resets on redeploy!)');
    return;
  }
  try {
    if (!sessionPool) {
      const { Pool } = require('pg');
      pg = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: pgSsl(),
        max: Number(process.env.PG_POOL_MAX || 5),
        keepAlive: true, keepAliveInitialDelayMillis: 10000,
        idleTimeoutMillis: 60000, connectionTimeoutMillis: 8000,
      });
    } else {
      pg = sessionPool;  // reuse same pool
    }
    await pg.query('SELECT 1');
    await pg.query(`CREATE TABLE IF NOT EXISTS dispatch_data (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    // Additive only: lets /api/admin/backups show when each restore point was written.
    await pg.query(`ALTER TABLE dispatch_data ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ`);
    // GPS history: one row per accepted driver point while a trip is open.
    // Rows, not the JSON store, so the trail never bloats dispatch_data or
    // its backups. Future mileage/route analytics read from here.
    await pg.query(`
      CREATE TABLE IF NOT EXISTS driver_locations (
        id          BIGSERIAL PRIMARY KEY,
        driver_id   TEXT NOT NULL,
        load_id     TEXT NOT NULL,
        trip_number INTEGER NOT NULL,
        lat         DOUBLE PRECISION NOT NULL,
        lng         DOUBLE PRECISION NOT NULL,
        accuracy    REAL,
        at          TIMESTAMPTZ NOT NULL
      )
    `);
    await pg.query(`CREATE INDEX IF NOT EXISTS driver_locations_driver_at ON driver_locations (driver_id, at)`);
    await pg.query(`CREATE INDEX IF NOT EXISTS driver_locations_load_trip_at ON driver_locations (load_id, trip_number, at)`);
    await pg.query(`CREATE INDEX IF NOT EXISTS driver_locations_at ON driver_locations (at)`);

    // Multi-tenant scaffolding tables. Created here so Phase 2 (per-company
    // stores) can layer on without another migration step.
    await pg.query(`
      CREATE TABLE IF NOT EXISTS companies (
        id                      TEXT PRIMARY KEY,
        name                    TEXT NOT NULL,
        slug                    TEXT NOT NULL UNIQUE,
        active                  BOOLEAN NOT NULL DEFAULT true,
        plan                    TEXT NOT NULL DEFAULT 'trial',
        subscription_status     TEXT NOT NULL DEFAULT 'trialing',
        current_period_end      TIMESTAMPTZ,
        trial_ends_at           TIMESTAMPTZ,
        created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pg.query(`
      CREATE TABLE IF NOT EXISTS users (
        id            TEXT PRIMARY KEY,
        company_id    TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        username      TEXT NOT NULL,
        password      TEXT NOT NULL,
        role          TEXT NOT NULL,
        truck_id      TEXT,
        display_name  TEXT,
        active        BOOLEAN NOT NULL DEFAULT true,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (company_id, username)
      )
    `);
    // A password someone else set for the user (set-up value, admin reset,
    // office-set driver login) is temporary: replaced at the first sign-in.
    await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change BOOLEAN NOT NULL DEFAULT false');
    persistence.mode = 'postgres';
    persistence.durable = true;
    console.log('✓ Postgres connected — Valley Best data is durable');
  } catch (e) {
    console.error('✗ Postgres connection failed:', e.message);
    persistence.mode = 'file';
    persistence.durable = false;
    persistence.lastError = e.message;
    persistence.degradedSince = new Date().toISOString();
    if (IS_PROD) {
      console.error('FATAL: cannot start without database in production.');
      process.exit(1);
    }
    pg = null;
  }
}

// Idempotent: seed the default VBT company + migrate the hardcoded USERS map
// into the users table. Run after initPg(). Safe to call on every boot.
async function seedDefaultCompanyAndUsers() {
  if (!pg) return;
  try {
    await pg.query(`
      INSERT INTO companies (id, name, slug, active, plan, subscription_status)
      VALUES ($1, $2, $3, true, 'internal', 'active')
      ON CONFLICT (id) DO NOTHING
    `, [DEFAULT_COMPANY_ID, DEFAULT_COMPANY_NAME, DEFAULT_COMPANY_SLUG]);

    // Seed logins ONCE, into an empty users table. After that the logins are
    // the office's: a driver removed from Drivers & Trucks must not come back
    // on the next deploy with the default password.
    const have = await pg.query('SELECT count(*)::int AS n FROM users WHERE company_id = $1', [DEFAULT_COMPANY_ID]);
    if ((have.rows[0] || {}).n > 0) { console.log(`✓ Default company "${DEFAULT_COMPANY_ID}" present; ${have.rows[0].n} login(s) on record — seed logins not re-inserted`); return; }
    // Production never plants a published default: a login with no
    // <NAME>_PASS gets a random set-up password, printed once in this log.
    // (With a published default, whoever signs in first — anyone who has read
    // the source — would choose the account's new password.)
    const seedPw = {}; const oneTime = [];
    for (const [uname, u] of Object.entries(USERS)) {
      if (IS_PROD && isPublishedPassword(u.password)) { seedPw[uname] = crypto.randomBytes(9).toString('base64url'); oneTime.push(uname); }
      else seedPw[uname] = u.password;
    }
    for (const [uname, u] of Object.entries(USERS)) {
      const userId = `user-${DEFAULT_COMPANY_ID}-${uname}`;
      await pg.query(`
        INSERT INTO users (id, company_id, username, password, role, truck_id, display_name, active, must_change)
        VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8)
        ON CONFLICT (company_id, username) DO NOTHING
      `, [userId, DEFAULT_COMPANY_ID, uname, hashPassword(seedPw[uname]), u.role, u.truckId || null, u.displayName || uname, !isPublishedPassword(seedPw[uname])]);
    }
    if (oneTime.length) {
      console.warn('⚠ First start with no <NAME>_PASS set for: ' + oneTime.join(', ') + '. Each was given a random set-up password, shown ONCE here:');
      for (const uname of oneTime) console.warn(`    ${uname}: ${seedPw[uname]}`);
      console.warn('  Sign in with it and choose your own on Change password. These lines are not printed again.');
    }
    console.log(`✓ Seeded default company "${DEFAULT_COMPANY_ID}" + ${Object.keys(USERS).length} legacy users`);
  } catch (e) {
    console.error('✗ Seed default company/users failed:', e.message);
    // Don't crash — legacy hardcoded login will still work.
  }
}

// Which logins still open with a published default password. Read-only; the
// result is logged, shown on /healthz (office) and to the office in the app.
async function auditDefaultPasswords() {
  accountsOnDefaultPassword.clear();
  try {
    if (pg) {
      const r = await pg.query('SELECT username, password FROM users WHERE company_id = $1 AND active = true', [DEFAULT_COMPANY_ID]);
      for (const row of r.rows) {
        const candidates = new Set([SEED_DEFAULT_PASSWORDS[row.username], 'vbt2025!'].filter(Boolean));
        if (![...candidates].some(c => verifyPassword(c, row.password).ok)) continue;
        // Provisioning from the service variables: <NAME>_PASS (8+, private)
        // becomes the login's TEMPORARY password — the person replaces it at
        // the first sign-in — and its sessions end. Nothing else is ever
        // changed from the environment: a password someone chose stays.
        const envPw = String(process.env[row.username.toUpperCase() + '_PASS'] || '');
        if (envPw.length >= PASSWORD_MIN && !isPublishedPassword(envPw)) {
          await pg.query('UPDATE users SET password = $1, must_change = true WHERE company_id = $2 AND username = $3', [hashPassword(envPw), DEFAULT_COMPANY_ID, row.username]);
          await revokeUserSessions(row.username);
          console.warn(`[security] "${row.username}" was not set up (published default). It now opens once with ${row.username.toUpperCase()}_PASS and must choose its own password at that sign-in.`);
          continue;
        }
        accountsOnDefaultPassword.add(row.username);
        // Not set up: any session it still has ends now.
        if (FORCE_PASSWORD_CHANGE) await revokeUserSessions(row.username);
      }
    } else {
      for (const [uname, u] of Object.entries(USERS)) if (isPublishedPassword(u.password) && !(store.fileLogins || {})[uname]?.selfChanged) accountsOnDefaultPassword.add(uname);
    }
  } catch (e) { console.error('[security] default-password check failed:', e.message); return; }
  if (accountsOnDefaultPassword.size) {
    const names = [...accountsOnDefaultPassword].sort();
    console.warn(FORCE_PASSWORD_CHANGE
      ? `⚠ ${names.length} login(s) are NOT SET UP and cannot sign in (published default password): ${names.join(', ')}. Set ${names.map(n => n.toUpperCase() + '_PASS').join(', ')} to a private temporary value (8+ characters) in the service variables and redeploy, or have an admin reset them (Admin → reset sign-in).`
      : `⚠ ${names.length} login(s) still open with a published default password: ${names.join(', ')}. (Allowed outside production only.)`);
    if (FORCE_PASSWORD_CHANGE && pg) {
      const admins = await pg.query("SELECT username FROM users WHERE company_id = $1 AND active = true AND role = 'admin'", [DEFAULT_COMPANY_ID]).catch(() => ({ rows: [] }));
      if (admins.rows.length && admins.rows.every(a => accountsOnDefaultPassword.has(a.username))) console.error(`✗ NO ADMIN CAN SIGN IN: every admin login is not set up. Set ${admins.rows.map(a => a.username.toUpperCase() + '_PASS').join(' or ')} in the service variables and redeploy.`);
    }
  }
}

// A store row must be a JSON object. Anything else (bad JSON, an array, a
// string) means the row is damaged and must NOT be silently replaced.
function parseStoreRow(text) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('store row is not a JSON object');
  return parsed;
}

// Load the store. `persistence.loaded` becomes true ONLY after an existing
// store row was read and validated, or after the database was proven to be
// genuinely empty (no store row AND no backup rows). A successful connection
// is not a successful load: if the read fails for any reason the process
// stays in a locked state where saveData() refuses to write, so a transient
// read error can never turn into "seed an empty store over production".
async function loadData() {
  persistence.loaded = false;
  persistence.loadError = '';
  if (pg) {
    const r = await pg.query("SELECT value FROM dispatch_data WHERE key='store'");
    if (r.rows.length) {
      store = parseStoreRow(r.rows[0].value);
      normalizeStore();
      persistence.loaded = true;
      console.log(`✓ Loaded from Postgres: ${store.pos.length} POs, ${store.loads.length} loads`);
      return;
    }
    // No store row. Before treating this as a brand-new database, make sure
    // there is no backup row either — a missing store next to an existing
    // backup means the row was lost, not that the company is new.
    const backups = await pg.query("SELECT key FROM dispatch_data WHERE key LIKE 'store_%'");
    if (backups.rows.length) {
      throw new Error(`'store' row is missing but backups exist (${backups.rows.map(x => x.key).join(', ')}) — refusing to seed. Restore a backup instead.`);
    }
    // Genuinely empty database: seed defaults, and in dev migrate data.json.
    if (!IS_PROD && fs.existsSync(DATA_FILE)) {
      try {
        store = parseStoreRow(fs.readFileSync(DATA_FILE, 'utf8'));
        normalizeStore();
        persistence.loaded = true;
        await saveData();
        console.log(`✓ Migrated data.json to Postgres: ${store.pos.length} POs`);
        return;
      } catch (e) { console.warn('File read error (ignored, DB is empty):', e.message); }
    }
    normalizeStore();
    persistence.loaded = true;
    console.log('✓ Empty database — seeded defaults (no store row, no backups)');
    return;
  }
  // File mode — DEV ONLY (production exits at boot without DATABASE_URL).
  if (fs.existsSync(DATA_FILE)) {
    store = parseStoreRow(fs.readFileSync(DATA_FILE, 'utf8'));
    normalizeStore();
    persistence.loaded = true;
    console.log(`✓ Loaded from file: ${store.pos.length} POs`);
    return;
  }
  normalizeStore();
  persistence.loaded = true;
}

// One extra restore point that a couple of quick saves cannot rotate away:
// the store exactly as it was when this process booted. Written once, after
// a successful load, never on a locked process.
async function snapshotBootStore() {
  if (!pg || !persistence.loaded) return;
  try {
    await pg.query(`
      INSERT INTO dispatch_data(key, value, updated_at)
      SELECT 'store_boot', value, now() FROM dispatch_data WHERE key = 'store'
      ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `);
  } catch (e) { console.warn('store_boot snapshot skipped:', e.message); }
}

// store_before_restore is restorable too, so a restore is itself undoable.
const RESTORE_KEYS = ['store_prev', 'store_boot', 'store_before_restore'];
async function listBackups() {
  if (!pg) return [];
  const r = await pg.query(`SELECT key, length(value) AS bytes, updated_at FROM dispatch_data WHERE key = 'store' OR key LIKE 'store_%' ORDER BY key`);
  // Sizes and timestamps only — a backup is never parsed into the live store here.
  return r.rows.map(row => ({ key: row.key, bytes: Number(row.bytes), updatedAt: row.updated_at }));
}

// Restore the live store from a backup row. Atomic from the application's
// point of view, and serialized with every other write of the row:
//   1. a QuickBooks send in flight refuses the restore — its batch state
//      lives in memory and would be replaced underneath it;
//   2. the whole operation runs in the write queue (queueWrite), so no save
//      can interleave with it, and any save queued after it serializes the
//      store as the restore left it;
//   3. the backup is parsed and normalized exactly as boot would, BEFORE
//      anything is written — a backup that cannot be installed changes nothing;
//   4. one transaction: the current 'store' row → 'store_before_restore'
//      (so the restore is itself undoable), the backup → 'store'. Both or
//      neither. Until it commits, memory and the rollback point are untouched;
//   5. only after the commit is memory replaced (in place), and the restored
//      state becomes the rollback point — so a later failed save rolls back
//      to the RESTORED state, never to the data the restore replaced. This
//      also clears the locked state if the process booted with a bad row.
async function restoreFromBackup(key) {
  if (!pg) throw new Error('Restore requires Postgres');
  if (!RESTORE_KEYS.includes(key)) throw new Error(`Unknown backup "${key}"`);
  const inFlight = [...(store.billingBatches || []), ...(store.vendorBills || [])].filter(b => b && b.syncStatus === 'syncing').map(b => b.id);
  if (inFlight.length) throw Object.assign(new Error(`A QuickBooks send is in flight (${inFlight.join(', ')}). Wait for it to finish, then restore.`), { code: 'send_in_flight' });
  return queueWrite(async () => {
    const r = await pg.query('SELECT value FROM dispatch_data WHERE key = $1', [key]);
    if (!r.rows.length) throw Object.assign(new Error(`Backup "${key}" does not exist`), { code: 'no_backup' });
    const candidate = parseStoreRow(r.rows[0].value);
    // Normalize the candidate the way loadData would, by standing it in for
    // the live store for the duration of one synchronous call. Nothing else
    // runs in between, so no reader can see the stand-in.
    const live = store; store = candidate;
    let restoredJson;
    try { normalizeStore(); restoredJson = JSON.stringify(store); } finally { store = live; }
    const counts = { pos: (candidate.pos || []).length, loads: (candidate.loads || []).length };
    if (testWriteShouldFail()) { const e = new Error('test hook: simulated database write failure'); e.code = 'ECONNRESET'; throw e; }
    const client = await pg.connect();
    try {
      await client.query('BEGIN');
      await client.query(`
        INSERT INTO dispatch_data(key, value, updated_at)
        SELECT 'store_before_restore', value, now() FROM dispatch_data WHERE key = 'store'
        ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
      `);
      await client.query(
        "INSERT INTO dispatch_data(key, value, updated_at) VALUES('store', $1, now()) ON CONFLICT(key) DO UPDATE SET value = $1, updated_at = now()",
        [restoredJson]
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    // Committed. Memory, the rollback point and the lock state follow.
    replaceStoreContents(candidate);
    lastGoodJson = restoredJson;
    // The backup's counters are older than the ids issued since; the
    // high-water marks (outside the row, untouched by this restore) win —
    // read again here, because a process that booted locked never read them.
    await loadIdHighWater();
    reconcileIdCounters();
    persistence.loaded = true; persistence.loadError = '';
    persistence.lastSaveOk = true; persistence.lastSaveAt = new Date().toISOString(); persistence.lastError = ''; persistence.degradedSince = '';
    return { restoredFrom: key, ...counts };
  });
}

// Persistence health, surfaced to /healthz and to the dispatcher's screen.
// A silent fallback to a local file is the single most dangerous failure mode
// here: everything looks fine until Railway redeploys and the day's loads are
// gone. So it is tracked and reported loudly rather than logged once.
const persistence = {
  mode: 'unknown',        // 'postgres' | 'file' | 'unknown'
  durable: false,
  loaded: false,          // true ONLY after the existing store was read and validated
  loadError: '',
  lastSaveOk: null,
  lastSaveAt: '',
  lastError: '',
  degradedSince: '',
  rollbacks: 0,           // failed saves whose in-memory change was undone (see rollbackStore)
  lastRollbackAt: '',
};

// Writes are serialized. Every handler mutates the shared in-memory store
// and then saves the whole thing; two overlapping saves used to race for the
// row lock, and the OLDER snapshot could commit last. Now each save waits for
// the one before it, serializes the store only when its turn comes, and so
// always writes a superset of what the previous save wrote.
//
// `rotatePrev: false` is for background saves (GPS flush, notification log,
// status reconciliation): they write the store but leave `store_prev` alone,
// so the one-step undo copy is the state before the last thing a PERSON did,
// not before the last GPS ping.
// ── ROLLBACK ─────────────────────────────────────────────────────────────────
// A handler mutates the store and then saves it. If the save fails, the
// in-memory change must not outlive the failure: the caller was told "not
// saved", so the board must not show it and the next unrelated save must not
// smuggle it onto disk. `lastGoodJson` is the store exactly as it was last
// written successfully (or as it was loaded at boot); on a failed write the
// store is put back to it. Because mutating requests run one at a time (the
// write lock below), the only unsaved change in memory at that moment is the
// failing request's own.
//
// The QuickBooks and vendor-bill send/retry/void routes opt out through the
// request context: their in-flight state (an invoice QuickBooks has already
// issued) IS their recovery record and must survive a failed save.
const { AsyncLocalStorage } = require('async_hooks');
const requestCtx = new AsyncLocalStorage();
let lastGoodJson = null;
// Replace what the live store holds — in place, never by reassigning `store`:
// every function reads the module variable, and a request in flight may hold
// a reference to the object. Used by the rollback and by a restore.
function replaceStoreContents(next) {
  for (const k of Object.keys(store)) delete store[k];
  Object.assign(store, next);
}
// A rollback undoes the ONE unsaved change in memory: the failing request's
// own, under the write lock. A save with no owning request — a background
// flush, a notification log entry — has no such change to undo, and rolling
// the whole store back for it would sweep away whatever a locked request has
// changed but not yet saved. So: no request context, no rollback; the next
// save carries the memory state forward and the caller is told it failed.
// The QuickBooks routes run outside the write lock (they talk to QuickBooks
// for seconds) and hold their batch or bill, its loads and the connection
// object across that call. A LOCKED request's failed save meanwhile rolls the
// store back — and a rollback replaces every object in the store, so the
// route would then write QuickBooks' answer onto orphans: the live batch
// stuck 'syncing' for good while the response said "sent", loads un-billed
// against a live invoice. So the records an exempt route works on are PINNED
// for the request: a rollback puts those very objects back into the restored
// store. Their state is the route's own recovery record and is never rolled
// back — the rule keepOnFailure already applies to the route's own saves.
const pinnedRecords = new Set();
function pinExemptRecords(url) {
  const pins = [];
  const m = /^\/api\/(billing-batches|vendor-bills)\/([^/]+)\/(send|retry|void)$/.exec(url);
  if (m) {
    let id = m[2]; try { id = decodeURIComponent(id); } catch { /* keep as sent */ }
    const coll = m[1] === 'billing-batches' ? 'billingBatches' : 'vendorBills';
    const obj = (store[coll] || []).find(x => x && x.id === id);
    if (obj) {
      pins.push({ coll, obj });
      const loadIds = new Set([...(obj.loadIds || []), ...(obj.tripRefs || []).map(r => r && r.loadId)]);
      for (const l of store.loads) if (loadIds.has(l.id)) pins.push({ coll: 'loads', obj: l });
    }
  }
  if (/^\/api\/(billing-batches|vendor-bills|quickbooks)\//.test(url) && store.qbConnection && typeof store.qbConnection === 'object') pins.push({ coll: 'qbConnection', obj: store.qbConnection });
  for (const p of pins) pinnedRecords.add(p);
  return () => { for (const p of pins) pinnedRecords.delete(p); };
}
function rollbackStore(err) {
  const ctx = requestCtx.getStore();
  if (!ctx || ctx.keepOnFailure || !lastGoodJson) return false;
  const pins = [...pinnedRecords];
  replaceStoreContents(JSON.parse(lastGoodJson));
  for (const p of pins) {
    if (p.coll === 'qbConnection') { store.qbConnection = p.obj; continue; }
    if (!Array.isArray(store[p.coll])) store[p.coll] = [];
    const i = store[p.coll].findIndex(x => x && x.id === p.obj.id);
    if (i >= 0) store[p.coll][i] = p.obj; else store[p.coll].push(p.obj);
  }
  persistence.rollbacks++;
  persistence.lastRollbackAt = new Date().toISOString();
  if (err && !err.userMessage) err.userMessage = 'Unable to save — the database did not accept the write. Your change was not applied; please try again.';
  console.warn(`[rollback] store restored to the last saved state after a failed write (${err && err.message})`);
  return true;
}
let testSaveFailLeft = null;   // test hook: fail this many saves, then behave again (null = until reset)

// ── LINXUP TELEMETRY ─────────────────────────────────────────────────────────
// Truck positions and tracker facts from Linxup's Push API (linxup.js). Off
// unless LINXUP_WEBHOOK_TOKEN is set. Its data never enters the JSON store.
const { Linxup, LinxupApi, trackerSource, unwrapList, normStop, normVehicleTrip, normFenceEvent, normUsage } = require('./linxup');
const linxup = new Linxup({
  token: process.env.LINXUP_WEBHOOK_TOKEN || '', tokenNext: process.env.LINXUP_WEBHOOK_TOKEN_NEXT || '',
  companyId: process.env.LINXUP_COMPANY_ID || null,
  getPg: () => pg,
  filePath: path.join(__dirname, 'telemetry.json'),
  failWrites: () => testSaveMode === 'fail' && process.env.VBT_TEST_HOOKS === '1' && !IS_PROD,
});

let saveChain = Promise.resolve();
// Every write of the store row goes through this one queue — each ordinary
// save, and a restore — so no two writes of the row can ever interleave, and
// a save queued after a restore serializes the store as the restore left it.
function queueWrite(run) {
  const p = saveChain.then(run, run);
  saveChain = p.catch(() => {});
  return p;
}
function saveData(opts) {
  return queueWrite(() => writeStore(opts || {}));
}
// Test hook only (VBT_TEST_HOOKS=1, never production): 'fail' makes the next
// saves throw a database-style error, to prove handlers roll back and answer
// honestly when the write does not happen.
let testSaveMode = 'ok';
let testSaveSkip = 0;   // 'fail' after this many successful saves (0 = immediately)
let testSaveDelayMs = 0;   // every save waits this long first — opens the window the disconnect test needs
// Test hook only: should this database write be refused? Counts down the
// "after" skip and the remaining failures exactly as the save-mode hook says.
// Asked by every write of the store row — an ordinary save and a restore.
function testWriteShouldFail() {
  if (!(testSaveMode === 'fail' && process.env.VBT_TEST_HOOKS === '1' && !IS_PROD && testSaveSkip-- <= 0)) return false;
  if (testSaveFailLeft != null && --testSaveFailLeft <= 0) { testSaveMode = 'ok'; testSaveFailLeft = null; }
  return true;
}

// ── ID HIGH-WATER MARKS ──────────────────────────────────────────────────────
// LOAD-<n> and the auto PO number PO-<n> come from counters. The counters live
// in the store row so they travel with the data — but the row is restorable
// (an older backup carries older counters) and a failed save rolls the
// in-memory counters back. Neither may hand an id out twice. So the highest
// value ever issued is also kept OUTSIDE the row: in memory for the life of
// the process (never rolled back), and in its own dispatch_data row
// 'id_high_water' (file mode: data-ids.json), written in the same transaction
// as every save and never rotated, backed up or restored. A new id is the max
// of the store counter, the high-water mark and the highest id on record,
// live or archived — unique across restart, restore and failed saves.
const ID_HIGH_WATER_FILE = path.join(__dirname, 'data-ids.json');
const idHighWater = { load: 1, po: 1001 };
function highestNumberedId(re, items) {
  let max = 0;
  for (const x of items) { const m = re.exec(String((x && x.id) || '')); if (m) max = Math.max(max, Number(m[1])); }
  return max;
}
function highestAutoPoNumber() {
  let max = 0;
  for (const p of [...store.pos, ...posInArchive()]) { const m = /^PO-(\d+)$/.exec(String(p.poNumber || '').trim()); if (m) max = Math.max(max, Number(m[1])); }
  return max;
}
// Bring the store counters and the high-water marks up to each other and to
// what is on record. Run after boot, after a restore, and before every id.
function reconcileIdCounters() {
  const loadNext = Math.max(Number(store.nextLoadId) || 1, Number(idHighWater.load) || 1, highestNumberedId(/^LOAD-(\d+)$/, [...store.loads, ...loadsInArchive()]) + 1);
  const poNext = Math.max(Number(store.nextPoNum) || 1001, Number(idHighWater.po) || 1001, highestAutoPoNumber() + 1);
  store.nextLoadId = loadNext; idHighWater.load = loadNext;
  store.nextPoNum = poNext; idHighWater.po = poNext;
}
function nextLoadId() {
  reconcileIdCounters();
  const n = store.nextLoadId++;
  idHighWater.load = store.nextLoadId;
  return `LOAD-${n}`;
}
function nextAutoPoNumber() {
  reconcileIdCounters();
  let n; do { n = store.nextPoNum++; } while (findPoByNumber(`PO-${n}`));
  idHighWater.po = store.nextPoNum;
  return `PO-${n}`;
}
async function loadIdHighWater() {
  try {
    let saved = null;
    if (pg) { const r = await pg.query("SELECT value FROM dispatch_data WHERE key = 'id_high_water'"); if (r.rows.length) saved = JSON.parse(r.rows[0].value); }
    else if (fs.existsSync(ID_HIGH_WATER_FILE)) saved = JSON.parse(fs.readFileSync(ID_HIGH_WATER_FILE, 'utf8'));
    if (saved && typeof saved === 'object') {
      idHighWater.load = Math.max(idHighWater.load, Number(saved.load) || 1);
      idHighWater.po = Math.max(idHighWater.po, Number(saved.po) || 1001);
    }
  } catch (e) { console.warn('[ids] high-water marks could not be read (continuing from the records):', e.message); }
}
// Time-based ids. <prefix>-<ms>-<n>: the millisecond keeps ids apart across
// restarts and restores, the per-process sequence keeps them apart within
// one, and `exists` (for records kept in the store) makes a repeat impossible
// even if the clock were set back.
let idSeq = 0, idSeqMs = 0;
function genId(prefix, exists) {
  let id;
  do {
    // The sequence restarts every millisecond, so an id stays short. A vendor
    // bill's id is also its QuickBooks DocNumber, 21 characters at most: a
    // sequence that only ever climbed would one day be cut off there, and two
    // bills made in the same millisecond would share a document number.
    const now = Date.now();
    if (now !== idSeqMs) { idSeqMs = now; idSeq = 0; }
    id = `${prefix}-${now}-${++idSeq}`;
  } while (exists && exists(id));
  return id;
}
// <prefix>-<ms>, bumped past any id already on record (the PO id, the archive batch id).
function uniqueTimeId(prefix, exists) {
  let t = Date.now(), id = `${prefix}-${t}`;
  while (exists(id)) id = `${prefix}-${++t}`;
  return id;
}
// <prefix>-<slug>-<n> for trucks and trailers: the number is already unique
// among them; the suffix is re-drawn until the id is too.
function uniqueSlugId(prefix, text, exists) {
  const slug = String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let id; do { id = `${prefix}-${slug}-${Math.floor(Math.random() * 1000)}`; } while (exists(id));
  return id;
}

async function writeStore({ rotatePrev = true } = {}) {
  // The single most important line in this file. If the store was never
  // successfully loaded, whatever is in memory is seed data or nothing, and
  // writing it would overwrite the company's real records.
  if (!persistence.loaded) {
    const msg = 'REFUSED: store was never loaded from the database — writing now would overwrite production data';
    persistence.lastSaveOk = false;
    persistence.lastError = msg;
    throw new Error(msg);
  }
  if (testSaveDelayMs > 0 && process.env.VBT_TEST_HOOKS === '1' && !IS_PROD) await new Promise(r => setTimeout(r, testSaveDelayMs));
  if (testWriteShouldFail()) {
    const e = new Error('test hook: simulated database write failure');
    e.code = 'ECONNRESET';
    persistence.lastSaveOk = false;
    persistence.lastError = e.message;
    rollbackStore(e);
    throw e;
  }
  const j = JSON.stringify(store);
  if (pg) {
    try {
      // Snapshot the previous value before overwriting. The whole operation
      // lives in one row, so a bad write would otherwise be unrecoverable.
      // Both statements run in one transaction so the backup and the new
      // value can never disagree.
      const client = await pg.connect();
      try {
        await client.query('BEGIN');
        if (rotatePrev) await client.query(`
          INSERT INTO dispatch_data(key, value, updated_at)
          SELECT 'store_prev', value, now() FROM dispatch_data WHERE key = 'store'
          ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        `);
        await client.query(
          "INSERT INTO dispatch_data(key,value,updated_at) VALUES('store',$1,now()) ON CONFLICT(key) DO UPDATE SET value=$1, updated_at=now()",
          [j]
        );
        // The id high-water marks ride in the same transaction, in their own
        // row: never rotated into store_prev, never touched by a restore.
        await client.query(
          "INSERT INTO dispatch_data(key,value,updated_at) VALUES('id_high_water',$1,now()) ON CONFLICT(key) DO UPDATE SET value=$1, updated_at=now()",
          [JSON.stringify(idHighWater)]
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
      persistence.lastSaveOk = true;
      persistence.lastSaveAt = new Date().toISOString();
      persistence.lastError = '';
      persistence.degradedSince = '';
      lastGoodJson = j;
      return;
    } catch (e) {
      console.error('PG write error:', e.message);
      persistence.lastSaveOk = false;
      persistence.lastError = e.message;
      if (!persistence.degradedSince) persistence.degradedSince = new Date().toISOString();
      // Never fall back to local disk when Postgres is the configured store —
      // a file write would look like success and vanish on the next deploy.
      rollbackStore(e);
      throw e;
    }
  }
  {
    // File mode (dev only). A failed write is a failed save here too, so
    // development behaves like production: the handler answers with an error
    // instead of pretending the change was recorded.
    try {
      fs.writeFileSync(DATA_FILE, j);
      fs.writeFileSync(ID_HIGH_WATER_FILE, JSON.stringify(idHighWater));
      persistence.lastSaveOk = true;
      persistence.lastSaveAt = new Date().toISOString();
      lastGoodJson = j;
    } catch (e) {
      persistence.lastSaveOk = false;
      persistence.lastError = e.message;
      rollbackStore(e);
      throw e;
    }
  }
}

// Ensure all loads have required fields (backward compat for old data)
function normalizeStore() {
  if (!store.pos)     store.pos = [];
  if (!store.loads)   store.loads = [];
  if (!store.archive) store.archive = [];
  if (!Array.isArray(store.auditLog)) store.auditLog = [];
  if (!store.customerPrices || typeof store.customerPrices !== 'object') store.customerPrices = {};
  if (!store.defaultRates || typeof store.defaultRates !== 'object') {
    store.defaultRates = JSON.parse(JSON.stringify(DEFAULT_RATES));
  }
  // ONE-TIME wipe: starting fresh with named user accounts.
  // After first run with auditLogResetV1=true, this block does nothing.
  if (!store.auditLogResetV1) {
    if (store.auditLog.length > 0) {
      console.log(`[normalize] Wiping ${store.auditLog.length} legacy audit entries (pre-named-accounts)`);
    }
    store.auditLog = [];
    store.auditLogResetV1 = true;
  }
  // Seed vendors only if missing (preserves user edits)
  if (!Array.isArray(store.vendors) || store.vendors.length === 0) {
    store.vendors = JSON.parse(JSON.stringify(DEFAULT_VENDORS));
  }
  // An empty {} counts as unseeded — a fresh install starts with vendorPrices:{},
  // which is a truthy object, so the old check fell through to the else branch
  // and gave every yard an empty price list instead of the defaults.
  if (!store.vendorPrices || typeof store.vendorPrices !== 'object' || Object.keys(store.vendorPrices).length === 0) {
    store.vendorPrices = JSON.parse(JSON.stringify(DEFAULT_VENDOR_PRICES));
  } else {
    // Make sure every existing vendor has an entry (even if empty)
    // Saved coordinates: drop anything that is not a valid point.
  store.vendors.forEach(v => { if (v.geo && !validLatLng(v.geo.lat, v.geo.lng)) delete v.geo; });
  store.pos.forEach(p => { if (p.geo && !validLatLng(p.geo.lat, p.geo.lng)) delete p.geo; });
  store.vendors.forEach(v => {
      if (!Array.isArray(store.vendorPrices[v.id])) store.vendorPrices[v.id] = [];
    });
  }
  // ── FLEET & DRIVERS ────────────────────────────────────────────────────────
  // Seeded once, then owned by the user. Never overwrites existing records —
  // only adds a truck/driver that isn't there yet, so edits survive restarts.
  // Seeded ONCE, onto a store with no vehicle yet (first boot, or a legacy
  // store whose fleet array held only driver rows); after that the fleet is
  // the office's. A seed truck the office removed stays removed across restarts.
  if (!Array.isArray(store.trucks)) store.trucks = [];
  const isLegacyDriverRow = (t) => t && !String(t.id || '').startsWith('truck-') && USERS[t.id];
  if (!store.trucks.some(t => t && !isLegacyDriverRow(t))) {
    DEFAULT_TRUCKS.forEach(dt => { if (!store.trucks.some(t => t.id === dt.id)) store.trucks.push({ ...dt }); });
  }
  // Trailers: no seed — the office adds them. Existing loads simply have no trailer.
  if (!Array.isArray(store.trailers)) store.trailers = [];
  // Shifts (the driver's day) and freight segments (one continuous billable
  // operation). Additive: loads without a segment behave exactly as before.
  if (!Array.isArray(store.shifts)) store.shifts = [];
  if (!Array.isArray(store.defectReports)) store.defectReports = [];
  if (!Array.isArray(store.reviewAcks)) store.reviewAcks = [];
  // Weekly schedule: orders (what a job owes), outside haulers, the day's office number.
  if (!Array.isArray(store.jobOrders)) store.jobOrders = [];
  if (!Array.isArray(store.haulers)) store.haulers = [];
  if (!store.scheduleDays || typeof store.scheduleDays !== 'object' || Array.isArray(store.scheduleDays)) store.scheduleDays = {};
  if (!store.issuedDocs || typeof store.issuedDocs !== 'object' || Array.isArray(store.issuedDocs)) store.issuedDocs = {};
  if (!Array.isArray(store.freightSegments)) store.freightSegments = [];
  store.trailers.forEach(t => { if (t.active === undefined) t.active = true; if (!t.status) t.status = 'available'; });
  store.trucks.forEach(t => {
    if (!t.status) t.status = 'available';
    if (t.active === undefined) t.active = true;
    if (!('mileage' in t)) t.mileage = null;
    if (!('maintenanceNotes' in t)) t.maintenanceNotes = '';
    if (!('type' in t)) t.type = '';
  });

  // Seeded ONCE, onto a store with no roster yet; after that the roster is the
  // office's. A seed driver the office removed stays removed across restarts.
  if (!Array.isArray(store.drivers)) store.drivers = [];
  if (store.drivers.length === 0) TRUCKS.forEach(d => {
    if (!store.drivers.some(x => x.id === d.id)) {
      store.drivers.push({
        id: d.id,                       // matches the login + legacy load.truckId
        name: d.label,
        login: d.id,
        phone: '',
        status: 'available',
        defaultTruckId: (DEFAULT_TRUCKS.find(t => t.defaultDriverId === d.id) || {}).id || null,
        active: true,
        notes: '',
      });
    }
  });
  store.drivers.forEach(d => {
    if (!d.status) d.status = 'available';
    if (d.active === undefined) d.active = true;
  });

  // ONE-TIME backfill: loads that existed before the fleet did get the truck
  // their driver historically ran, so past deliveries keep truck attribution.
  // Guarded by a flag — after this runs once, a load with no truck stays
  // unassigned rather than silently inheriting the driver's usual vehicle.
  if (!store.truckUnitBackfillV1) {
    let n = 0;
    store.loads.forEach(l => {
      if (!l.truckUnitId) {
        const t = DEFAULT_TRUCKS.find(x => x.defaultDriverId === l.truckId);
        if (t) { l.truckUnitId = t.id; n++; }
      }
    });
    store.truckUnitBackfillV1 = true;
    if (n) console.log(`[normalize] Backfilled truck on ${n} pre-fleet load(s)`);
  }
  store.loads.forEach(l => { if (!('truckUnitId' in l)) l.truckUnitId = null; });

  // ── CUSTOMER NOTIFICATIONS ─────────────────────────────────────────────────
  // Off for every PO unless a dispatcher turns it on. Existing POs are
  // backfilled to OFF so enabling the feature never emails a past customer.
  if (!Array.isArray(store.notificationLog)) store.notificationLog = [];
  store.pos.forEach(p => {
    if (!p.notifications || typeof p.notifications !== 'object') {
      p.notifications = { enabled: false, contacts: [], events: { ...DEFAULT_NOTIFY_EVENTS } };
    }
    if (!Array.isArray(p.notifications.contacts)) p.notifications.contacts = [];
    p.notifications.events = { ...DEFAULT_NOTIFY_EVENTS, ...(p.notifications.events || {}) };
    if (p.notifications.enabled === undefined) p.notifications.enabled = false;
  });

  // ── UNIT CONFIG (P4) ───────────────────────────────────────────────────────
  // Quantity of each unit in one load. Seeded only with what Valley Best has
  // actually stated (1 load = 25 tons). Everything else stays unset until
  // management enters the real figure — the app reports "unpriced" rather
  // than guessing.
  if (!store.unitConfig || typeof store.unitConfig !== 'object') {
    store.unitConfig = { byUnit: { ...DEFAULT_UNIT_QTY_PER_LOAD }, byMaterial: {} };
  }
  if (!store.unitConfig.byUnit)     store.unitConfig.byUnit = { ...DEFAULT_UNIT_QTY_PER_LOAD };
  // Earlier builds seeded hour:1 and mile:1 as "quantity per load", which
  // silently turned a per-mile rate into rate × 1. Those units are measured
  // per load now; the fabricated seed value is removed (a deliberately
  // configured different number is left alone).
  for (const u of Object.keys(MEASURED_UNITS)) {
    if (Number(store.unitConfig.byUnit[u]) === 1) { delete store.unitConfig.byUnit[u]; console.log(`[normalize] removed fabricated ${u}:1 quantity-per-load seed`); }
  }
  if (!store.unitConfig.byMaterial) store.unitConfig.byMaterial = {};

  // ── COST RATES (P5) ────────────────────────────────────────────────────────
  // Operating-cost inputs. Deliberately null: inventing a wage or a fuel price
  // would produce confident, wrong margins. Each stays out of the cost total
  // until management sets it.
  if (!store.costRates || typeof store.costRates !== 'object') {
    store.costRates = {
      driverWagePerHour:  null,
      fuelPricePerGallon: null,
      truckMpgLoaded:     null,
      truckCostPerMile:   null,
      updatedAt: '', updatedBy: '',
    };
  }

  if (!store.nextPoNum)  store.nextPoNum = 1001;
  if (!store.nextLoadId) store.nextLoadId = 1;

  // MIGRATION — store.trucks ended up holding two different kinds of record.
  // One branch wrote the DRIVER roster into it ({id:'beryle', label:'Beryle'})
  // and another wrote the VEHICLE fleet ({id:'truck-2', truckNum:'Truck #2'}).
  // Both seeds could run, leaving people and vehicles mixed in one array —
  // which is why the PO form's Driver dropdown was listing truck ids and every
  // new load came out with a blank driver name.
  //
  // Split them: store.trucks keeps vehicles, store.drivers keeps people.
  // Nothing is discarded — a driver entry found here is folded into
  // store.drivers if it isn't already there.
  if (Array.isArray(store.trucks)) {
    const isDriverRow = (t) => t && !String(t.id || '').startsWith('truck-') && USERS[t.id];
    const strays = store.trucks.filter(isDriverRow);
    if (strays.length) {
      strays.forEach(s => {
        const existing = store.drivers.find(d => d.id === s.id);
        if (existing) {
          if (!existing.name && s.label) existing.name = s.label;
        } else {
          const veh = DEFAULT_TRUCKS.find(t => t.defaultDriverId === s.id);
          store.drivers.push({
            id: s.id, name: s.label || s.id, login: s.id, phone: '',
            status: 'available', defaultTruckId: veh ? veh.id : null,
            active: s.active !== false, notes: '',
          });
        }
      });
      store.trucks = store.trucks.filter(t => !isDriverRow(t));
      console.log(`[normalize] Split ${strays.length} driver record(s) out of the vehicle fleet`);
    }
  }
  store.trucks.forEach(t => { if (t.active === undefined) t.active = true; });

  store.loads.forEach(l => {
    if (!l.timestamps)     l.timestamps = {};
    if (!l.gps)            l.gps = {};
    if (!l.pod)            l.pod = { signedBy: '', signature: '', signedAt: '' };
    if (!l.approvalStatus) l.approvalStatus = l.status === 'completed' ? 'approved' : 'pending';
    if (!l.billStatus)     l.billStatus = 'not-ready';
    if (!l.ticketImage)    l.ticketImage = '';
    // `locked` is DERIVED from the approval state, never stored independently:
    // submitted and approved loads are locked, everything else is editable.
    // (Old data had approved loads with locked=false, which let the generic
    // manager update rewrite approved work.)
    l.locked = l.approvalStatus === 'approved' || l.approvalStatus === 'submitted';
    if (l.voided === undefined) l.voided = false;
    if (l.loadsDelivered === undefined) l.loadsDelivered = 0;
    // Date-move tracking
    if (!l.originalScheduledDate) l.originalScheduledDate = l.deliveryDate;
    if (!Array.isArray(l.moveHistory)) l.moveHistory = [];
  });
  store.pos.forEach(p => {
    if (!p.materials) p.materials = [];
  });

  // Customer master list — backfill from existing PO customer names so the
  // dropdown is populated on first deploy. This runs only when there's no
  // master list yet; once it exists, manager edits via /api/customers stay.
  if (!Array.isArray(store.customers)) store.customers = [];
  if (store.customers.length === 0 && store.pos.length > 0) {
    const seen = new Map();  // lowercased name → preserve first-seen casing
    store.pos.forEach(p => {
      const name = (p.customer || '').trim();
      if (!name) return;
      const k = name.toLowerCase();
      if (!seen.has(k)) seen.set(k, name);
    });
    seen.forEach((name) => {
      // Sample address/city from the most recent PO that uses this name
      const sample = store.pos.slice().reverse().find(p =>
        (p.customer || '').toLowerCase().trim() === name.toLowerCase()
      ) || {};
      store.customers.push({
        id: genId('cust', id => (store.customers || []).some(c => c.id === id)),
        name,
        code: '',
        address: sample.address || '',
        city: sample.city || '',
        phone: '',
        email: '',
        notes: '',
        active: true,
        createdAt: new Date().toISOString(),
      });
    });
    if (store.customers.length) {
      console.log(`[normalize] Seeded customer master with ${store.customers.length} entries from existing POs`);
    }
  }
  // Make sure customers all have required fields (in case loaded from older shape)
  store.customers.forEach(c => {
    if (!c.id) c.id = genId('cust', id => (store.customers || []).some(x => x.id === id));
    if (c.active === undefined) c.active = true;
    if (!c.createdAt) c.createdAt = new Date().toISOString();
    if (!('qbCustomerId' in c)) c.qbCustomerId = '';
  });
  store.vendors.forEach(v => {
    if (!('qbVendorId' in v)) v.qbVendorId = '';
  });

  // ── QuickBooks state ───────────────────────────────────────────────────────
  if (!store.qbConnection || typeof store.qbConnection !== 'object') {
    store.qbConnection = {
      status: 'disconnected',
      environment: '',
      realmId: '',
      accessTokenEnc: '',
      refreshTokenEnc: '',
      accessExpiresAt: '',
      refreshExpiresAt: '',
      connectedAt: '',
      connectedBy: '',
      lastError: '',
      lastSyncAt: '',
    };
  }
  if (!store.driverLocations || typeof store.driverLocations !== 'object') store.driverLocations = {};
  if (!Array.isArray(store.billingBatches)) store.billingBatches = [];
  // A batch still 'syncing' when the process starts was interrupted mid-send.
  // Without an invoice id the external result is UNKNOWN (the invoice may or
  // may not exist in QuickBooks): the batch is parked for reconciliation, never
  // silently re-sendable. With an invoice id the invoice is confirmed and only
  // the finishing steps failed: 'failed', and Retry confirms it.
  store.billingBatches.forEach(b => {
    if (b.syncStatus === 'syncing') {
      if (b.qbInvoiceId) { b.syncStatus = 'failed'; b.mayExistInQuickBooks = false; b.errorMessage = `Send was interrupted by a server restart after invoice ${b.qbInvoiceNumber || b.qbInvoiceId} was created. Retry confirms it in QuickBooks; nothing is re-sent.`; }
      else markExternalUnknown(b, 'invoice', { message: 'Send was interrupted by a server restart', kind: 'restart' });
      b.syncingSince = '';
    }
    // Older data: a failed batch flagged "may exist" is an unknown result.
    if (b.syncStatus === 'failed' && b.mayExistInQuickBooks && !b.qbInvoiceId) markExternalUnknown(b, 'invoice', { message: b.errorMessage || 'QuickBooks did not answer', kind: 'legacy_flag' });
  });
  if (!Array.isArray(store.qbSyncLog))      store.qbSyncLog = [];
  if (!Array.isArray(store.vendorBills))    store.vendorBills = [];
  store.vendorBills.forEach(b => {
    if (b.syncStatus === 'syncing') {
      if (b.qbBillId) { b.syncStatus = 'failed'; b.mayExistInQuickBooks = false; b.errorMessage = `Send was interrupted by a server restart after bill ${b.qbDocNumber || b.qbBillId} was created. Retry confirms it in QuickBooks; nothing is re-sent.`; }
      else markExternalUnknown(b, 'bill', { message: 'Send was interrupted by a server restart', kind: 'restart' });
      b.syncingSince = '';
    }
    if (b.syncStatus === 'failed' && b.mayExistInQuickBooks && !b.qbBillId) markExternalUnknown(b, 'bill', { message: b.errorMessage || 'QuickBooks did not answer', kind: 'legacy_flag' });
  });

  // Backfill load fields used by billing batches
  store.loads.forEach(l => {
    if (!('billingBatchId' in l))      l.billingBatchId = '';
    if (!('qbInvoiceId' in l))         l.qbInvoiceId = '';
    if (!('qbInvoiceNumber' in l))     l.qbInvoiceNumber = '';
    if (!('sentToQuickBooksAt' in l))  l.sentToQuickBooksAt = '';
    if (!('vendorBillId' in l))        l.vendorBillId = '';
    if (!('qbBillId' in l))            l.qbBillId = '';
  });
}

// Valley Best runs on Pacific time. "Today" is the Pacific calendar date,
// never the UTC one (which flips to tomorrow at 4–5pm in Fresno and would
// end every driver's day mid-afternoon).
const OPERATING_TZ = process.env.OPERATING_TZ || 'America/Los_Angeles';
function todayStrAt(d) {
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: OPERATING_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function todayStr() { return todayStrAt(new Date()); }

// The driver's workday: their own loads that are today or earlier and still
// open. Never future work, never other drivers' work. One definition, used by
// every endpoint the driver app reads.
// The driver's active work: today's loads, plus the loads of the driver's
// ACTIVE shift when that shift started on an earlier date (an 11 PM start is
// still the same day at 12:10 AM). An unfinished load from an earlier day
// that belongs to no active shift is never served as today's work: it is
// listed separately for the office to move or close. Nothing is deleted.
function activeShiftLoadIds(u) {
  const s = openShiftFor(u.truckId);
  if (!s) return { dates: new Set(), ids: new Set() };
  return {
    dates: new Set([s.date]),
    ids: new Set(segmentsForShift(s).flatMap(x => x.loadIds || [])),
  };
}
function driverWorkdayLoads(u) {
  const today = todayStr();
  const act = activeShiftLoadIds(u);
  return store.loads.filter(l =>
    l.truckId === u.truckId &&
    !l.voided &&
    l.status !== 'completed' &&
    l.approvalStatus !== 'approved' &&
    ((l.deliveryDate || today) === today || act.dates.has(l.deliveryDate) || act.ids.has(l.id)
      // A trip under way is the driver's current work whatever the calendar
      // says — he is in the truck with the material (started before midnight
      // with no Start day, or the office moved the load's date mid-haul) —
      // for the same hours a workday stays active. Older than that it is an
      // abandoned trip, and a load merely assigned on another day, or paused
      // between trips, is the office's to move or close (§39's rule).
      || tripUnderWay(l) || deliveredAwaitingSubmission(l))
  );
}
function driverEarlierOpenLoads(u) {
  const today = todayStr();
  const act = activeShiftLoadIds(u);
  return store.loads.filter(l =>
    l.truckId === u.truckId && !l.voided && l.status !== 'completed' && l.approvalStatus !== 'approved' &&
    l.deliveryDate && l.deliveryDate < today && !act.dates.has(l.deliveryDate) && !act.ids.has(l.id) && !tripUnderWay(l) && !deliveredAwaitingSubmission(l)
  );
}
// A trip started and not completed within the window a workday stays active
// (SHIFT_STALE_HOURS, 20 h): the driver is in the truck with the material,
// whatever date the load carries. Needs the trip's own ISO start stamp; a
// legacy trip without one, or one older than the window, is stale work.
// Every trip delivered within the same window and not yet submitted: the
// driver still owes the signature and the submission, so the card stays on
// his phone (badged with its day) instead of going back to the office.
function deliveredAwaitingSubmission(l, now = Date.now()) {
  if (l.approvalStatus === 'submitted' || l.approvalStatus === 'approved' || l.status === 'completed') return false;
  const done = (l.trips || []).filter(tripIsCompleted);
  if (!done.length || done.length < (Number(l.loadsAssigned) || 0)) return false;
  const last = Math.max(...done.map(t => Date.parse((t.isoStamps || {}).completed || '') || NaN).filter(Number.isFinite), -Infinity);
  return Number.isFinite(last) && now - last < SHIFT_STALE_HOURS * 3600e3;
}
const PRELOAD_HOLD_HOURS = 96;
function tripUnderWay(l, now = Date.now()) {
  const t = (l.trips || []).find(x => x.timestamps && x.timestamps.start && !x.timestamps.completed);
  const iso = t && t.isoStamps && t.isoStamps.start;
  const at = iso ? Date.parse(iso) : NaN;
  // A pre-load (loaded for a later day, marked by the driver at End day) is
  // still his to deliver after a night or a weekend.
  return Number.isFinite(at) && now - at < (t.preload ? PRELOAD_HOLD_HOURS : SHIFT_STALE_HOURS) * 3600e3;
}
// Rates and billing state are office information; the driver payload never
// carries them.
const DRIVER_HIDDEN_LOAD_FIELDS = [
  'customerRate', 'customerUnit', 'customerRateIsDefault', 'vendorRate', 'vendorUnit', 'vendorRateIsDefault',
  'vendorIsInternal', 'pricePerUnit', 'tonsPerLoad', 'billStatus', 'billedAt', 'billingBatchId',
  'qbInvoiceId', 'qbInvoiceNumber', 'sentToQuickBooksAt', 'billing',
];
function driverSafeLoad(l) {
  const out = { ...l };
  for (const k of DRIVER_HIDDEN_LOAD_FIELDS) delete out[k];
  return out;
}
function driverSafePo(p) {
  const { notifications, ...rest } = p;
  return rest;
}

// ── PRICING HELPERS ──────────────────────────────────────────────────────────
// Customer key uses lowercase for case-insensitive lookup
function customerKey(name) { return String(name || '').toLowerCase().trim(); }

// Resolve customer rate for a customer + material.
// Returns { unit, price, isDefault } — isDefault flags when default rate was used (for UI badge)
function resolveCustomerRate(customer, material) {
  const key = customerKey(customer);
  const list = store.customerPrices[key] || [];
  const found = list.find(p => p.material === material && p.active);
  if (found) return { unit: found.unit || 'ton', price: Number(found.price) || 0, isDefault: false };
  // Fallback to system default
  const def = (store.defaultRates?.customer || {})[material] || (DEFAULT_RATES.customer[material]) || { unit: 'ton', price: 25 };
  return { unit: def.unit || 'ton', price: Number(def.price) || 0, isDefault: true };
}

// Resolve vendor rate for a vendor + material.
// VBT Yard returns 0 (internal inventory).
// ── CUSTOMER NOTIFICATIONS ───────────────────────────────────────────────────
// Which milestones a customer can be told about. All default OFF: a dispatcher
// opts a PO in, then picks the events. Nothing is ever sent by default.
const DEFAULT_NOTIFY_EVENTS = {
  driverAssigned: false,
  arrivedPickup:  false,
  loaded:         false,
  arrivedJobsite: false,
  delivered:      false,
  podReady:       false,
  delay:          false,
};

// Guarantees a PO has notification settings. Belt and braces: normalizeStore
// backfills at boot and PO creation sets them, but any PO reaching this code
// without them would otherwise throw inside an async handler.
function ensureNotifyCfg(po) {
  if (!po) return null;
  if (!po.notifications || typeof po.notifications !== 'object') {
    po.notifications = { enabled: false, contacts: [], events: { ...DEFAULT_NOTIFY_EVENTS } };
  }
  if (!Array.isArray(po.notifications.contacts)) po.notifications.contacts = [];
  po.notifications.events = { ...DEFAULT_NOTIFY_EVENTS, ...(po.notifications.events || {}) };
  return po.notifications;
}

function logNotification(entry) {
  try {
    if (!Array.isArray(store.notificationLog)) store.notificationLog = [];
    store.notificationLog.push({
      id: genId('NTF'),
      at: new Date().toISOString(),
      event: entry.event,
      loadId: entry.loadId || '',
      poId: entry.poId || '',
      poNumber: entry.poNumber || '',
      customer: entry.customer || '',
      to: entry.to || '',
      subject: entry.subject || '',
      status: entry.status,              // sent | dry-run | failed | skipped
      reason: entry.reason || '',
      messageId: entry.messageId || '',
      triggeredBy: entry.triggeredBy || '',
    });
    if (store.notificationLog.length > 5000) store.notificationLog = store.notificationLog.slice(-5000);
  } catch (e) {
    console.error('[logNotification] failed:', e.message);
  }
}

// Fire a customer update for a load milestone.
//
// Deliberately fire-and-forget: a slow or failing mail server must never
// delay a driver tapping "Loaded" in a yard with one bar of signal. The
// result is recorded in the notification log either way.
function notifyLoadEvent(load, po, eventKey, opts = {}) {
  try {
    if (!po || !load) return;
    const cfg = ensureNotifyCfg(po);
    const base = {
      event: eventKey, loadId: load.id, poId: po.id,
      poNumber: po.poNumber, customer: po.customer, triggeredBy: opts.user || '',
    };
    if (!cfg || !cfg.enabled)          return logNotification({ ...base, status: 'skipped', reason: 'notifications off for this PO' });
    if (!cfg.events?.[eventKey])       return logNotification({ ...base, status: 'skipped', reason: `event "${eventKey}" not selected` });
    const recipients = (cfg.contacts || []).filter(c => c && c.email).map(c => c.email);
    if (!recipients.length)            return logNotification({ ...base, status: 'skipped', reason: 'no contact email on this PO' });

    const truck = getTruckForLoad(load);
    const pickup = resolvePickupYard(load, po, opts.trip);
    const { subject, text, html } = mailer.buildMessage(eventKey, {
      customer: po.customer,
      jobName: po.job || po.customer,
      address: po.address, city: po.city,
      material: load.material,
      loadNum: opts.loadNum || (load.loadsDelivered || 0) + 1,
      totalLoads: load.loadsAssigned,
      truckNum: truck ? truck.truckNum : '',
      yardName: pickup.name,
      poNumber: po.poNumber,
      when: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
      note: opts.note || '',
    });

    // The mail goes out after this request has answered, and its log entry is
    // saved in the background. That save must run with NO request context:
    // a promise chain inherits the context of the request that started it,
    // and under that context a failed save would roll the whole store back —
    // long after this request's lock was released, sweeping away whatever
    // another request has changed but not yet saved. A background save that
    // fails is simply reported; the next save carries memory forward.
    requestCtx.exit(() => {
      for (const to of recipients) {
        mailer.send({ to, subject, text, html })
          .then(r => {
            logNotification({
              ...base, to, subject,
              status: r.sent ? 'sent' : r.dryRun ? 'dry-run' : 'failed',
              reason: r.error || '', messageId: r.messageId || '',
            });
            return saveData({ rotatePrev: false });
          })
          .catch(e => {
            logNotification({ ...base, to, subject, status: 'failed', reason: e.message });
            console.warn('[notify] background save of the notification log failed:', e.message);
          });
      }
    });
  } catch (e) {
    console.error('[notifyLoadEvent] failed:', e.message);
  }
}

// ── PICKUP YARD — SINGLE SOURCE OF TRUTH ─────────────────────────────────────
// The yard the driver is sent to must always come from the load assignment,
// never from a free-text PO label. Previously the driver was shown
// `po.pickup`, a string that defaulted to "VBT Yard" — so a dispatcher who
// assigned Vulcan on the load still sent the driver to the Valley Best yard.
//
// Authority, highest first:
//   1. trip.actualYardId    — where the driver actually went on THIS trip
//   2. load.actualYardId    — where the driver actually went on this load
//   3. load.vendorId        — what the dispatcher assigned for this load
//   4. po.plannedVendorId   — PO-level fallback for legacy rows
//   5. 'vbt'                — the internal yard
// The NAME is always looked up from the vendor record, so the label can never
// drift from the id.
function resolvePickupYard(load, po, trip) {
  const id =
    (trip && trip.actualYardId) ||
    load?.actualYardId ||
    load?.vendorId ||
    po?.plannedVendorId ||
    'vbt';
  const v = store.vendors.find(x => x.id === id);
  const isActual = !!((trip && trip.actualYardId) || load?.actualYardId);
  return {
    id,
    name: v?.name || load?.vendorName || 'VBT Yard',
    location: v?.location || '',
    address: v?.address || '',
    isInternal: id === 'vbt',
    isActual,
    // Saved coordinates for this yard, or null. Never a guess.
    geo: geoPublic(v?.geo),
  };
}

// ── SAVED LOCATIONS (yards, vendors, jobsites) ───────────────────────────────
// A record's `geo` is optional: { lat, lng, source: 'manual'|'geocoded',
// confirmed, setAt, setBy, address, precision }. Missing geo means "no
// coordinates known" and every screen must cope with that. Coordinates are
// only ever written through the /location endpoints (office only).
function validLatLng(lat, lng) {
  const la = Number(lat), ln = Number(lng);
  return isFinite(la) && isFinite(ln) && la >= -90 && la <= 90 && ln >= -180 && ln <= 180 && !(la === 0 && ln === 0);
}
function geoPublic(g) {
  if (!g || !validLatLng(g.lat, g.lng)) return null;
  return { lat: g.lat, lng: g.lng, source: g.source || 'manual', confirmed: !!g.confirmed, setAt: g.setAt || '', precision: g.precision || '' };
}
// Apply a Set Location request to a record. Returns { geo } or throws with
// a status. Rules:
//   manual  → stored as source 'manual', confirmed true.
//   geocode → refused with 409 when the existing geo is confirmed unless
//             overwrite:true; stored as 'geocoded', confirmed false.
//   confirm → marks the current geocoded result confirmed (locks it).
//   clear   → removes coordinates (requires clear:true).
async function applyLocationRequest(rec, body, user, addressText) {
  const b = body || {};
  const existing = rec.geo && validLatLng(rec.geo.lat, rec.geo.lng) ? rec.geo : null;
  const stamp = () => ({ setAt: new Date().toISOString(), setBy: user.username });
  if (b.clear === true) { delete rec.geo; return { action: 'cleared', geo: null }; }
  if (b.confirm === true) {
    if (!existing) { const e = new Error('No coordinates to confirm'); e.status = 400; throw e; }
    rec.geo = { ...existing, confirmed: true, ...stamp() };
    return { action: 'confirmed', geo: geoPublic(rec.geo) };
  }
  if (b.geocode === true) {
    if (existing && existing.confirmed && b.overwrite !== true) {
      const e = new Error('This location was confirmed by hand. Pass overwrite:true to replace it with a geocoded result.'); e.status = 409; e.geo = geoPublic(existing); throw e;
    }
    const text = String(b.address || addressText || '').trim();
    if (!text) { const e = new Error('No address on record to geocode'); e.status = 400; throw e; }
    const hit = await geocoder.geocodeAddress(text);
    if (!hit) { const e = new Error(`Geocoder found nothing for "${text}". Enter the coordinates manually.`); e.status = 404; throw e; }
    if (!validLatLng(hit.lat, hit.lng)) { const e = new Error('Geocoder returned an invalid point'); e.status = 502; throw e; }
    rec.geo = { lat: Math.round(hit.lat * 1e6) / 1e6, lng: Math.round(hit.lng * 1e6) / 1e6, source: 'geocoded', confirmed: false, address: text, precision: hit.precision || '', provider: hit.provider || '', displayName: hit.displayName || '', ...stamp() };
    return { action: 'geocoded', geo: geoPublic(rec.geo), match: { displayName: rec.geo.displayName, precision: rec.geo.precision } };
  }
  if (b.lat !== undefined || b.lng !== undefined) {
    if (!validLatLng(b.lat, b.lng)) { const e = new Error('lat must be -90..90 and lng -180..180'); e.status = 400; throw e; }
    rec.geo = { lat: Math.round(Number(b.lat) * 1e6) / 1e6, lng: Math.round(Number(b.lng) * 1e6) / 1e6, source: 'manual', confirmed: true, address: String(b.address || addressText || '').trim(), ...stamp() };
    return { action: 'set', geo: geoPublic(rec.geo) };
  }
  const e = new Error('Send {lat,lng} to set, {geocode:true} to geocode the address, {confirm:true} or {clear:true}'); e.status = 400; throw e;
}

// Office-facing view of a load: the load plus its ONE authoritative pickup
// yard. Every manager screen reads `load.pickup`, never vendorName /
// actualYardName / po.pickup on its own.
function withPickup(l) {
  const po = store.pos.find(p => p.id === l.poId) || {};
  const segs = segmentsForLoad(l).map(s => { const p = segmentPublic(s); return { id: p.id, customer: p.customer, originName: p.originName, destinationLabel: p.destinationLabel, status: p.status, locked: p.locked, timeStart: p.timeStart, timeEnd: p.timeEnd, odStart: p.odStart, odEnd: p.odEnd, billableMiles: p.billableMiles, billableHours: p.billableHours, tripCount: p.tripCount, loadIds: p.loadIds }; });
  return { ...l, ...(l.orderId ? { order: schedule.forDriver(l) } : {}), pickup: resolvePickupYard(l, po), trailer: trailerPublic(getTrailerForLoad(l)), tons: loadTons(l), segments: segs, billing: billingSummary(l),
    // The approval checklist rides along only while a load waits for approval.
    ...(l.approvalStatus === 'submitted' ? { approval: approvalChecklist(l) } : {}) };
}

function resolveVendorRate(vendorId, material) {
  if (vendorId === 'vbt') return { unit: 'ton', price: 0, isDefault: false, isInternal: true };
  const list = store.vendorPrices[vendorId] || [];
  const found = list.find(p => p.material === material && p.active);
  if (found) return { unit: found.unit || 'ton', price: Number(found.price) || 0, isDefault: false };
  const def = (store.defaultRates?.vendor || {})[material] || (DEFAULT_RATES.vendor[material]) || { unit: 'ton', price: 22 };
  return { unit: def.unit || 'ton', price: Number(def.price) || 0, isDefault: true };
}

// Compute revenue for a load given its snapshot rates and delivered count
// Handles unit='load' (price per load) vs unit='ton' (price × tons-per-load × loads delivered)
// ── UNIT MODEL ───────────────────────────────────────────────────────────────
// How much of a unit fits in one Valley Best truck load. This is a BUSINESS
// FACT, not something the code may assume.
//
// The old code multiplied by tonsPerLoad (25) for every unit that wasn't
// 'load' — so a $38/CY rock price became $950 per load, while
// /api/material-costs used a different formula entirely and reported $76 for
// the very same load. Both cannot be right, and guessing a cubic-yards-per-
// load figure would just bake in a new wrong number.
//
// So: units Valley Best has actually defined get a quantity. Units that have
// not been defined return null, and every caller reports the load as
// "unpriced — set quantity per load" instead of inventing a total.
//
// CONFIRMED Valley Best rule: 1 truck load = 25 tons. Valley Best hauls and
// delivers material by weight — CY is a concrete-placement unit and is not
// part of this workflow, so it is deliberately absent here and never appears
// as a configuration warning.
//
//   ton  → 25   confirmed: 1 Valley Best load = 25 tons
//   load → 1    the rate already IS per load
//   hour → 1    hourly work; the rate is per load-hour
//   mile → 1    per-mile rate, multiplied by miles at call time
//
// The engine stays open: any other unit can be given a quantity per load in
// costing settings, and only units actually in use are ever flagged.
const priceOk = v => v === undefined || (v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0);   // $0 stays a legal price; negative or non-numeric never
const DEFAULT_UNIT_QTY_PER_LOAD = {
  ton:  TONS_PER_LOAD,   // the single definition of the 25-ton rule
  load: 1,
};
// Units whose quantity is MEASURED on each load, never configured as a
// constant: a per-mile or per-hour rate needs the miles/hours recorded on
// that load (load.miles / load.hours). Until they are, the amount is
// reported as not calculable — never as rate × 1.
const MEASURED_UNITS = { mile: 'miles', hour: 'hours' };

// Units Valley Best actually operates in. Anything outside this list still
// works if configured, but these are what the UI offers by default.
const SUPPORTED_UNITS = ['ton', 'load', 'hour', 'mile'];

function unitKey(unit) { return String(unit || 'ton').trim().toLowerCase(); }

// Quantity of `unit` in one load, optionally overridden per material
// (crushed rock and sand do not weigh the same per cubic yard).
// Returns null when Valley Best has not defined it.
function qtyPerLoad(unit, material) {
  const u = unitKey(unit);
  if (MEASURED_UNITS[u]) return null;   // miles/hours come from the load itself
  const cfg = store.unitConfig || {};
  const perMat = (cfg.byMaterial || {})[material];
  if (perMat && perMat[u] != null && perMat[u] !== '') return Number(perMat[u]);
  const byUnit = cfg.byUnit || {};
  if (byUnit[u] != null && byUnit[u] !== '') return Number(byUnit[u]);
  if (DEFAULT_UNIT_QTY_PER_LOAD[u] != null) return DEFAULT_UNIT_QTY_PER_LOAD[u];
  return null;  // unconfigured — caller must not fabricate a number
}

// The one money calculation. Every screen uses this so the same load can
// never show two different figures.
//   { amount, unconfigured, unit, qtyPerLoad, rate, delivered }
//   `measured` = { miles, hours } recorded on the load, for mile/hour units.
//   An unconfigured result carries `reason` so every screen can say WHY the
//   figure is missing instead of showing $0.
function computeAmount(rate, unit, delivered, material, tonsPerLoadOverride, measured) {
  const r = Number(rate) || 0;
  const n = Number(delivered) || 0;
  const u = unitKey(unit);
  const base = { unit: u, rate: r, delivered: n };
  if (MEASURED_UNITS[u]) {
    const field = MEASURED_UNITS[u];
    const m = measured && measured[field];
    if (m == null || m === '' || !isFinite(Number(m))) {
      return { ...base, amount: null, unconfigured: true, qtyPerLoad: null, quantity: null,
               reason: `${field} not recorded on this load — a per-${u} rate cannot be calculated yet` };
    }
    return { ...base, amount: r * Number(m), unconfigured: false, qtyPerLoad: null, quantity: Number(m), reason: '' };
  }
  // A per-load snapshot of tons wins for ton-priced loads (legacy loads carry it)
  const qty = (u === 'ton' && tonsPerLoadOverride) ? Number(tonsPerLoadOverride) : qtyPerLoad(u, material);
  if (qty == null) {
    return { ...base, amount: null, unconfigured: true, qtyPerLoad: null, quantity: null,
             reason: `no quantity per load configured for unit "${u}" (Costing settings)` };
  }
  return { ...base, amount: r * qty * n, unconfigured: false, qtyPerLoad: qty, quantity: qty * n, reason: '' };
}

// Revenue for a load. Planned quantity (qty-per-load × delivered) unless the
// customer's billing basis is "actual" AND the load is ton-priced, in which
// case the confirmed ticket tons are the quantity. A load on an actual-basis
// customer with completed trips that have no ticket tons is NOT priceable —
// it is flagged, never silently billed on the planned figure.
// The customer rate a load bills at. An explicit price fixed when the load
// was made (or by Edit PO on a customer change) stays fixed. A DEFAULT
// snapshot is a placeholder, not a price — the rule vendor cost already
// follows — so it is resolved live until a batch freezes the line: the office
// adds the customer's price afterwards and the approved load bills at it.
// A legacy load with no rate at all resolves the same way, never to $0.
function effectiveCustomerRate(load, po) {
  const snap = load.customerRate;
  if (!load.customerRateIsDefault && snap != null && snap !== '') return { rate: Number(snap) || 0, unit: unitKey(load.customerUnit || 'ton'), isDefault: false };
  const p = po || findPoAnywhere(load.poId) || {};
  const live = resolveCustomerRate(p.customer, load.material);
  return { rate: Number(live.price) || 0, unit: unitKey(live.unit || load.customerUnit || 'ton'), isDefault: !!live.isDefault, resolvedLive: true };
}
function revenueDetail(load) {
  const eff = effectiveCustomerRate(load);
  return { ...revenueDetailAt(load, eff), rateIsDefault: eff.isDefault };
}
// Money on one load, for the office screens: what it bills and what it costs.
function billingSummary(l) {
  const r = revenueDetail(l); const c = costDetail(l);
  return { amount: r.amount, unit: r.unit, rate: r.rate, basis: r.basis || 'planned', quantity: r.quantity, rateIsDefault: !!r.rateIsDefault, unconfigured: !!r.unconfigured, reason: r.reason || '',
    ...(r.unit === 'ton' ? { basisSource: r.basisSource || 'assumed', basisConfirmed: r.basisConfirmed !== false && !!r.basisSource, plannedTons: r.plannedTons == null ? null : r.plannedTons, ticketTons: r.ticketTons == null ? null : r.ticketTons } : {}),
    cost: { amount: c.amount, unconfigured: !!c.unconfigured, reason: c.reason || '', estimated: (c.lines || []).some(ln => ln.isDefault && !ln.unconfigured), internal: (c.lines || []).length > 0 && (c.lines || []).every(ln => ln.internal) } };
}
function revenueDetailAt(load, eff) {
  const unit = eff.unit;
  // Nothing is priced from a delivered count that disagrees with the trips.
  const dr = deliveredRecord(load);
  if (dr.mismatch) return { unit, rate: eff.rate, delivered: dr.record, amount: null, unconfigured: true, qtyPerLoad: null, quantity: null, basis: 'planned',
    reason: `the delivered count (${dr.record}) on ${load.id} does not match its completed trips (${dr.completed}) — reject or void the load before billing` };
  // Hour and mile customers: the measure comes from the load's CLOSED freight
  // segment(s), counted once per segment and attributed to the first load
  // in the segment. Other loads in the same segment carry zero, naming where
  // the measure was billed, so nothing ever multiplies. A load with no
  // segment keeps the manual miles/hours fields exactly as before.
  if (MEASURED_UNITS[unit]) {
    const segs = segmentsForLoad(load);
    if (segs.length) {
      const field = MEASURED_UNITS[unit];
      const open = segs.find(s => s.status === 'open');
      if (open) return { unit, rate: eff.rate, delivered: Number(load.loadsDelivered) || 0, amount: null, unconfigured: true, qtyPerLoad: null, quantity: null, basis: 'segment', reason: `freight segment ${open.id} (${open.customer}) is still open — its ${field} are not final yet` };
      // An ending typed by the office when it closed the driver's day is not
      // billable until a manager has confirmed or corrected it.
      const review = segs.find(s => s.needsReview);
      if (review) return { unit, rate: eff.rate, delivered: Number(load.loadsDelivered) || 0, amount: null, unconfigured: true, qtyPerLoad: null, quantity: null, basis: 'segment', reason: `freight segment ${review.id} (${review.customer}) was closed by the office for the driver — confirm its ending time and odometer (with a reason) before its ${field} are billed` };
      // The measure belongs to the segment's first load. If that load was
      // voided before it was billed, the hours or miles would otherwise vanish:
      // this load would price at $0 "billed with" a load that bills nothing.
      // Refused instead, with the way out named.
      for (const s of segs) {
        const ownerId = (s.loadIds || [])[0];
        if (!ownerId || ownerId === load.id) continue;
        const owner = findLoadAnywhere(ownerId);
        if (owner && owner.voided && !(owner.billStatus === 'billed' || owner.billingBatchId || owner.qbInvoiceId)) {
          return { unit, rate: eff.rate, delivered: Number(load.loadsDelivered) || 0, amount: null, unconfigured: true, qtyPerLoad: null, quantity: null, basis: 'segment',
            reason: `the ${field} on freight ${s.id} belong to ${ownerId}, which is voided and was never billed — restore ${ownerId} to bill them, or they stay unbilled` };
        }
      }
      let measure = 0; const billedWith = [];
      for (const s of segs) {
        const p = segmentPublic(s);
        const m = field === 'miles' ? p.billableMiles : p.billableHours;
        if ((s.loadIds || [])[0] === load.id) measure += m || 0;
        else billedWith.push(`${s.loadIds[0]} on ${s.id}`);
      }
      const d = computeAmount(eff.rate, unit, dr.count, load.material, load.tonsPerLoad, { [field]: measure });
      d.basis = 'segment'; d.segmentIds = segs.map(s => s.id);
      if (billedWith.length && measure === 0) d.reason = `${field} billed with ${billedWith.join(', ')}`;
      return d;
    }
  }
  const d = computeAmount(eff.rate, eff.unit, dr.count, load.material, load.tonsPerLoad, { miles: load.miles, hours: load.hours });
  d.basis = 'planned';
  if (d.unit !== 'ton') return d;
  const po = findPoAnywhere(load.poId) || {};
  // Frozen by a batch → the batch's basis; otherwise the order's, live.
  const bb = load.billingBasisFixed ? { basis: load.billingBasisFixed, source: 'batch', confirmed: load.billingBasisConfirmed !== false, note: '' } : billingBasisOf(po);
  const tons = loadTons(load);
  d.basisSource = bb.source; d.basisConfirmed = bb.confirmed; d.basisNote = bb.note || '';
  // Both quantities, whichever one is billed, so the difference is never hidden.
  d.plannedTons = d.quantity != null ? d.quantity : null; d.ticketTons = tons.actualTons;
  if (bb.basis === 'contract') {
    // Not computed: the app does not know the contract. Nothing is priced in silence.
    return { ...d, basis: 'contract', amount: null, quantity: null, unconfigured: true, reason: `contract-defined billing basis${bb.note ? ` (${bb.note})` : ''} — the billed quantity is not computed here; bill it by hand (Mark Billed with the invoice reference)` };
  }
  if (bb.basis !== 'actual') return d;
  d.basis = 'actual';
  d.actualTons = tons.actualTons;
  d.ticketCount = tons.ticketsWithTons;
  if ((Number(load.loadsDelivered) || 0) === 0) return d;
  if (!tons.actualComplete || tons.ticketsWithTons < (Number(load.loadsDelivered) || 0)) {
    const missing = Math.max(0, (Number(load.loadsDelivered) || 0) - tons.ticketsWithTons);
    return { ...d, amount: null, unconfigured: true, quantity: null,
             reason: `${po.customer || 'this customer'} is billed on actual ticket tons, but ${missing} of ${load.loadsDelivered} delivered load${load.loadsDelivered === 1 ? '' : 's'} on ${load.id} ${missing === 1 ? 'has' : 'have'} no confirmed ticket tons` };
  }
  return { ...d, amount: d.rate * tons.actualTons, quantity: tons.actualTons, unconfigured: false, reason: '' };
}
// Material cost of a load, one line per (yard, unit, rate). The yard the driver
// ACTUALLY loaded at decides the vendor, trip by trip — never the planned one.
// The rate is the one fixed at the scale when the driver arrived
// (trip.vendorRate). Trips recorded before that snapshot existed use the load's
// planned rate when the yard matches the plan, and the vendor's price on file
// when it does not. Loads with no completed trips (legacy, or counted by hand)
// fall back to the load-level snapshot exactly as before.
//
// An external yard with no price is reported as NOT priceable, never as $0:
// a $0 vendor bill is a wrong number, not a free load.
//
//   [{ yardId, yardName, internal, material, unit, rate, isDefault,
//      loads, tripNums, amount, quantity, unconfigured, reason }]
function loadCostLines(load, { unbilledOnly = false } = {}) {
  const po = findPoAnywhere(load.poId) || {};
  const material = load.material;
  const plannedId = load.vendorId || po.plannedVendorId || 'vbt';
  const nameOf = id => ((store.vendors || []).find(v => v.id === id) || {}).name || (isInternalYardId(id) ? 'VBT Yard' : String(id));
  const lines = new Map();
  const add = ({ yardId, rate, unit, isDefault, count, tripNum, extra }) => {
    const internal = isInternalYardId(yardId);
    const r = internal ? 0 : (Number(rate) || 0);
    const u = unitKey(unit || 'ton');
    const key = `${yardId}|${u}|${r}`;
    if (!lines.has(key)) lines.set(key, { yardId, yardName: nameOf(yardId), internal, material, unit: u, rate: r, isDefault: !!isDefault, loads: 0, tripNums: [], extraLoads: 0, amount: 0, quantity: 0, unconfigured: false, reason: '' });
    const ln = lines.get(key);
    ln.loads += count;
    if (tripNum != null) ln.tripNums.push(tripNum);
    if (extra) ln.extraLoads += count;   // hand-counted loads with no trip record behind them
    const d = computeAmount(r, u, count, material, load.tonsPerLoad, { miles: load.miles, hours: load.hours });
    if (d.unconfigured) { ln.unconfigured = true; ln.reason = ln.reason || d.reason; }
    else if (!internal && r <= 0 && count > 0) { ln.unconfigured = true; ln.reason = ln.reason || `no price on file for ${material} at ${ln.yardName}`; }
    else { ln.amount += d.amount; ln.quantity += d.quantity; }
  };
  const unit = load.vendorUnit || 'ton';
  const done = (load.trips || []).filter(tripIsCompleted);
  // A load-level claim (a bill created before trips were tracked one by one,
  // or a legacy load with no trip records) covers the whole load — and its
  // cost stays exactly what that bill charged (planned yard, planned rate),
  // so history does not move underneath a bill that was already paid.
  if (unbilledOnly && load.vendorBillId) return [];
  if (!done.length || MEASURED_UNITS[unitKey(unit)] || load.vendorBillId) {
    add({ yardId: (resolvePickupYard(load, po) || {}).id || plannedId, rate: load.vendorRate, unit, isDefault: load.vendorRateIsDefault, count: Number(load.loadsDelivered) || 0 });
    return [...lines.values()];
  }
  // The delivered count is the record (a manager may have corrected it down);
  // when it is below the number of completed trips, only that many trips are
  // costed, in order, so cost and revenue always describe the same loads.
  const counted = done.slice(0, Math.min(done.length, Math.max(0, Number(load.loadsDelivered) || 0)));
  for (const t of counted) {
    if (unbilledOnly && t.vendorBillId) continue;
    const yardId = t.actualYardId || plannedId;
    let rate, u, isDefault;
    // A real price fixed at the scale stays fixed (a later price-list change
    // never re-prices old hauls). A snapshot that was only a default or a
    // missing price is a placeholder, not a price: it is resolved live, so
    // the office can add the vendor's price afterwards and bill correctly.
    const realSnapshot = t.vendorRate != null && !t.vendorRateIsDefault && (Number(t.vendorRate) > 0 || isInternalYardId(yardId));
    if (realSnapshot) { rate = t.vendorRate; u = t.vendorUnit || unit; isDefault = false; }
    else if (t.vendorRate == null && yardId === plannedId) { rate = load.vendorRate; u = unit; isDefault = load.vendorRateIsDefault; }
    else { const vr = resolveVendorRate(yardId, material); rate = vr.price; u = vr.unit; isDefault = vr.isDefault; }
    add({ yardId, rate, unit: u, isDefault, count: 1, tripNum: t.tripNum });
  }
  // A delivered count above the recorded trips is never costed: a load with
  // trips pays its vendor for the trips that were completed, nothing else.
  // (Loads from before per-trip tracking, with no trips at all, took the
  // load-level branch above.)
  return [...lines.values()];
}
function costDetail(load) {
  const lines = loadCostLines(load);
  const unit = unitKey(load.vendorUnit || 'ton');
  const bad = lines.find(ln => ln.unconfigured);
  const amount = lines.reduce((s, ln) => s + ln.amount, 0);
  const quantity = lines.reduce((s, ln) => s + ln.quantity, 0);
  return {
    unit, rate: Number(load.vendorRate) || 0, delivered: Number(load.loadsDelivered) || 0,
    amount: bad ? null : Math.round(amount * 100) / 100,
    quantity: bad ? null : quantity,
    unconfigured: !!bad, reason: bad ? bad.reason : '',
    qtyPerLoad: qtyPerLoad(unit, load.material),
    lines,
  };
}

// Back-compat numeric wrappers. An unconfigured unit yields 0 rather than a
// made-up figure; callers that care read the *Detail form and surface the
// `unconfigured` flag to the user.
function computeRevenue(load) { const d = revenueDetail(load); return d.amount == null ? 0 : d.amount; }
function computeCost(load)    { const d = costDetail(load);    return d.amount == null ? 0 : d.amount; }

// ── AUDIT LOG ────────────────────────────────────────────────────────────────
// Records every meaningful manager action — used for activity log + future QBO push tracking
// action: short verb-noun like 'approved-load', 'rejected-load', 'moved-loads', 'reassigned-load',
//         'edited-price', 'deleted-vendor', 'archived-batch', 'marked-billed', 'created-po',
//         'updated-po', 'deleted-po', 'created-vendor', 'updated-vendor', 'added-price', 'deleted-price'
// target: short id reference (loadId, poId, vendorId, batchId, etc.)
// details: object with anything useful — old/new values, count, reason, etc.
function logAction(user, action, target, details) {
  try {
    // user may be a session object or just a username string — accept both
    let username = 'system';
    let displayName = 'System';
    let role = '';
    if (typeof user === 'string') {
      username = user;
      const u = USERS[user];
      displayName = u?.displayName || (user.charAt(0).toUpperCase() + user.slice(1));
      role = u?.role || '';
    } else if (user && typeof user === 'object') {
      username = user.username || 'system';
      displayName = user.displayName || username;
      role = user.role || '';
    }
    const entry = {
      id: genId('AUD'),
      at: new Date().toISOString(),
      user: username,
      displayName,
      role,
      action,
      target: target || '',
      details: details || {},
    };
    if (!Array.isArray(store.auditLog)) store.auditLog = [];
    store.auditLog.push(entry);
    // Cap at 5000 entries; older ones are still in archive batches
    if (store.auditLog.length > 5000) {
      store.auditLog = store.auditLog.slice(-5000);
    }
    return entry;
  } catch (e) {
    // Audit logging must never break the operation it's recording.
    console.error('[logAction] failed:', e.message, '— action:', action, 'target:', target);
    return null;
  }
}


// ── AUTH ─────────────────────────────────────────────────────────────────────
// A page is sent to the login form. An API call is told, in JSON, that it is
// not signed in: a fetch() follows a redirect silently and would hand the
// screen the login page's HTML as if it were the answer, so an expired session
// used to look like a tap that did nothing (and a GPS post that "succeeded").
function reqAuth(req, res, next) {
  if (req.session?.user) return next();
  // (A page opened in a tab under /api — a print page, the QuickBooks return —
  // asks for HTML and still goes to the login form.)
  const navigation = req.method === 'GET' && req.accepts(['json', 'html']) === 'html';
  if (req.originalUrl.startsWith('/api/') && !navigation) return res.set('X-VBT-Auth', 'signed-out').status(401).json({ error: 'session_expired', message: 'You are signed out. Sign in again.' });
  res.redirect('/login');
}
// Signed out is not "forbidden": an office screen whose session ended must be
// told so (401, like reqAuth), or it shows "Office access required" to the
// office and never returns to the login form.
function signedOut(req, res) {
  if (req.session?.user) return false;
  res.set('X-VBT-Auth', 'signed-out').status(401).json({ error: 'session_expired', message: 'You are signed out. Sign in again.' });
  return true;
}
function reqMgr(req, res, next)   { if (signedOut(req, res)) return; const r = req.session.user.role; if (r === 'admin' || r === 'manager') return next(); res.status(403).json({ error: 'Office access required' }); }
// Admin only. A manager (a dispatcher login, when the office adds one) runs
// the day — POs, assignment, approval, billing — but does not restore a
// backup, connect or disconnect QuickBooks, or set the default rates.
function reqAdmin(req, res, next) {
  if (signedOut(req, res)) return;
  const r = req.session?.user?.role;
  if (r === 'admin') return next();
  res.status(403).json({ error: 'Admin access required', adminOnly: true });
}

// Live database probe with its own short timeout, so /healthz answers in
// under ~3 s even when the host is silently dropping packets.
async function probeDatabase() {
  if (!pg) return { configured: false, reachable: false, latencyMs: null, error: 'not configured (file mode)' };
  const t0 = Date.now();
  try {
    await Promise.race([
      pg.query('SELECT 1'),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('health probe timed out after 3000 ms'), { code: 'ETIMEDOUT' })), 3000)),
    ]);
    dbState.lastOkAt = new Date().toISOString();
    return { configured: true, reachable: true, latencyMs: Date.now() - t0, error: '' };
  } catch (e) {
    noteDbFailure(e);
    return { configured: true, reachable: false, latencyMs: Date.now() - t0, error: String(e.message || e).slice(0, 200) };
  }
}

app.get('/healthz', async (req, res) => {
  const db = await probeDatabase();
  const dbDown = db.configured && !db.reachable;
  const notLoaded = !persistence.loaded;
  const reason = dbDown ? 'database_unreachable' : notLoaded ? 'store_not_loaded' : '';
  // In production the public answer is the verdict only. The detail below —
  // error messages with their paths and roles, the size of the store, the
  // integrations' state — is for the office (signed in) or a monitor that
  // presents HEALTH_TOKEN, not for anyone who finds the URL.
  const r = req.session?.user?.role;
  const tok = String(process.env.HEALTH_TOKEN || '');
  const given = String(req.get('x-health-token') || '');
  const tokenOk = !!tok && given.length === tok.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(tok));
  if (IS_PROD && !(r === 'admin' || r === 'manager') && !tokenOk) {
    return res.status(reason ? 503 : 200).json({
      ok: !reason, status: reason ? 'degraded' : 'ok', reason, app: 'running',
      db: { configured: db.configured, reachable: db.reachable },
      loaded: persistence.loaded,
      time: new Date().toISOString(),
      detail: 'sign in as office staff (or send X-Health-Token) for the full report',
    });
  }
  res.status(reason ? 503 : 200).json({
  ok: !reason,
  status: reason ? 'degraded' : 'ok',
  reason,
  app: 'running',
  db: { ...db, lastOkAt: dbState.lastOkAt, lastFailAt: dbState.lastFailAt, lastFailMessage: dbState.lastFailMessage, failures: dbState.failures },
  sessionStore: { backend: pg ? 'postgres' : 'memory', condition: dbDown ? 'unreachable — requests are treated as anonymous until it returns' : 'ok' },
  hasDb: !!process.env.DATABASE_URL,
  // `loaded` is the truth about the data: durable=true only says Postgres is
  // reachable. A process that could not read its store reports loaded=false
  // and refuses every write.
  loaded: persistence.loaded,
  loadError: persistence.loadError,
  persistence: {
    mode: persistence.mode,
    durable: persistence.durable && persistence.loaded,
    loaded: persistence.loaded,
    loadError: persistence.loadError,
    lastSaveOk: persistence.lastSaveOk,
    lastSaveAt: persistence.lastSaveAt,
    lastError: persistence.lastError,
    degradedSince: persistence.degradedSince,
    rollbacks: persistence.rollbacks,
    lastRollbackAt: persistence.lastRollbackAt,
  },
  fileStorage: supabaseEnabled ? 'supabase' : 'base64-in-database',
  linxup: linxup.health(),
  linxupApi: linxupApi.status(),
  // merged in from the second /healthz the branch merge left behind — Express
  // only ever ran the first registration, so those fields were being dropped
  pgConnected: !!pg,
  supabaseEnabled,
  prod: IS_PROD,
  node: process.version,
  uptimeSeconds: Math.round(process.uptime()),
  storeSummary: persistence.loaded ? { pos: store.pos.length, loads: store.loads.length, archiveBatches: (store.archive || []).length, bytes: Buffer.byteLength(JSON.stringify(store)) } : null,
  recentErrors,
  security: { forcePasswordChange: FORCE_PASSWORD_CHANGE, accountsOnDefaultPassword: [...accountsOnDefaultPassword].sort() },
  time: new Date().toISOString(),
  });
});

// Persistence banner for the dispatcher. If data is not reaching Postgres,
// the person entering loads is the one who needs to know — not just the log.
app.get('/api/persistence', reqAuth, (req, res) => {
  res.json({
    ...persistence,
    fileStorage: supabaseEnabled ? 'supabase' : 'base64-in-database',
    warning: !persistence.loaded
      ? 'LOCKED: the dispatch data could not be read from the database. Nothing has been changed or overwritten. An admin can restore a backup from Settings.'
      : !persistence.durable
      ? 'Data is NOT in Postgres — it will be lost on the next redeploy. Set DATABASE_URL.'
      : persistence.lastSaveOk === false
        ? 'The last save did not reach Postgres. Recent changes may be at risk.'
        : '',
  });
});

// ── STORE LOCK ───────────────────────────────────────────────────────────────
// While the store is not loaded, every dispatch API answers 503 instead of
// serving an empty board that the office could mistake for lost data, and
// instead of accepting a write that saveData() would refuse anyway. Health,
// identity and the backup/restore endpoints stay reachable so the situation
// can be seen and fixed.
const LOCK_EXEMPT = new Set(['/api/persistence', '/api/me', '/api/admin/backups', '/api/admin/restore']);
app.use('/api', (req, res, next) => {
  if (persistence.loaded || LOCK_EXEMPT.has(req.originalUrl.split('?')[0])) return next();
  res.status(503).json({
    error: 'Dispatch data is locked: the store could not be loaded from the database. Nothing was overwritten.',
    locked: true,
    loadError: persistence.loadError,
  });
});

// ── WRITE LOCK ───────────────────────────────────────────────────────────────
// One dispatch write at a time. Every mutating /api request holds this lock
// for its whole life (handler and save), so when a failed save rolls the store
// back to the last persisted state (rollbackStore), no other request's unsaved
// change can be swept away with it. Reads never wait. For a five-truck fleet
// the wait is milliseconds; a hung handler releases after 30 s regardless.
//
// The lock protects the handler's WORK — its mutation and its save — not the
// connection. It is released when the handler ends its response (res.end runs
// whether or not the client is still listening), never when the socket
// closes: a phone that drops the connection mid-save keeps the lock until that
// save has settled, so nothing can interleave with a write that may still
// roll the store back.
//
// Exempt on purpose: the QuickBooks and vendor-bill send/retry/void routes
// (they talk to QuickBooks for seconds, must not stall the drivers' taps, and
// keep their in-flight state on a failed save — it is their recovery record),
// GPS pings, the QuickBooks connection routes and the test hooks.
const WRITE_LOCK_EXEMPT = /^\/api\/(billing-batches\/[^/]+\/(send|retry|void)|vendor-bills\/[^/]+\/(send|retry|void)|driver-location|linxup\/|quickbooks\/|_test\/)/;
let writeLockTail = Promise.resolve();
// Reads do not take the lock, but they wait for the writes already in flight
// when they arrive: a GET must describe committed state, never a change that
// is still being saved and may yet roll back. Normally that wait is the few
// milliseconds of one save; it is bounded by the 30 s handler fallback.
// Identity and health answer at once — they carry no dispatch data.
const READ_NO_WAIT = new Set(['/api/me', '/api/persistence']);
app.use('/api', (req, res, next) => {
  if (req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.method === 'GET') {
    if (READ_NO_WAIT.has(req.originalUrl.split('?')[0])) return next();
    const inFlight = writeLockTail;
    inFlight.then(() => next());
    return;
  }
  const urlPath = req.originalUrl.split('?')[0];
  if (WRITE_LOCK_EXEMPT.test(urlPath)) {
    // Outside the lock, but its records survive another request's rollback (see pinExemptRecords).
    const unpin = pinExemptRecords(urlPath);
    let unpinned = false;
    const unpinOnce = () => { if (unpinned) return; unpinned = true; clearTimeout(pinTimer); unpin(); };
    const pinTimer = setTimeout(unpinOnce, 5 * 60 * 1000);
    const end = res.end;
    res.end = function (...args) { const r = end.apply(this, args); unpinOnce(); return r; };
    return requestCtx.run({ keepOnFailure: true }, next);
  }
  let release; const held = new Promise(r => { release = r; });
  const wait = writeLockTail; writeLockTail = wait.then(() => held);
  wait.then(() => {
    let released = false;
    const done = () => { if (released) return; released = true; clearTimeout(timer); release(); };
    const timer = setTimeout(done, 30000);
    const end = res.end;
    res.end = function (...args) { const r = end.apply(this, args); done(); return r; };
    requestCtx.run({ keepOnFailure: false }, next);
  });
});

// ── LINXUP WEBHOOKS ──────────────────────────────────────────────────────────
// Linxup POSTs here, one URL per message type. No session, no CSRF, outside
// the write lock; a bearer token (constant-time compare) and the company id
// are the gate. 200 only for what was stored (or was already stored); 503
// when the telemetry store refused the write, so Linxup can retry.
app.post('/api/linxup/:type', async (req, res) => {
  const auth = linxup.authorize(req.headers);
  if (!auth.ok) {
    if (auth.status === 401) linxup.counters.unauthorized++;
    return res.status(auth.status).json(auth.status === 404 ? { error: 'Not found' } : { error: 'Unauthorized' });
  }
  if (Number(req.headers['content-length'] || 0) > 2 * 1024 * 1024) return res.status(413).json({ error: 'Payload too large' });
  const r = await linxup.handle(String(req.params.type || '').toLowerCase(), req.body);
  res.status(r.status).json(r.json);
});
// The office's view of the integration (never the token).
app.get('/api/linxup/health', reqMgr, (req, res) => res.json({ ...linxup.health(), recent: linxup.recent }));
// ── LINXUP API V3 (pull, read-only) — wiring ─────────────────────────────────
// Configured only by environment: LINXUP_API_BASE_URL (the account's host
// link from Setup → API/Developers), LINXUP_API_KEY (an "Experimental"/V3
// key), LINXUP_API_AUTH (bearer | header:<Name> | jwt:<login path>; default
// bearer), LINXUP_API_INVENTORY_PATH (the trackers/devices list endpoint from
// the account's Swagger), LINXUP_API_TIMEOUT_MS. Nothing it reads can change
// dispatch: it fills the tracker mirror (so trackers can be linked to trucks
// before any webhook message) and reports what the account returns.
let linxupApi = new LinxupApi({
  baseUrl: process.env.LINXUP_API_BASE_URL || '', apiKey: process.env.LINXUP_API_KEY || '',
  auth: process.env.LINXUP_API_AUTH || 'bearer', timeoutMs: process.env.LINXUP_API_TIMEOUT_MS,
});
let linxupInventoryPath = process.env.LINXUP_API_INVENTORY_PATH || '';
// What the office may see: configuration state and the last probe's summary.
// Four different things, never one number: trackers VBT knows (the mirror),
// how many the API inventory listed, how many have sent a webhook message,
// how many are linked to a truck.
function linxupInventoryCounts() {
  const all = linxup.listTrackers();
  const linked = new Set((store.trucks || []).filter(t => t.linxup && t.linxup.trackerId != null).map(t => Number(t.linxup.trackerId)));
  return { trackers: all.length, fromApi: all.filter(t => t.apiSeenAt).length, heardByWebhook: all.filter(t => t.lastMessageAt).length, linked: all.filter(t => linked.has(t.trackerId)).length,
    lastInventoryAt: all.reduce((m, t) => t.apiSeenAt && t.apiSeenAt > m ? t.apiSeenAt : m, '') || null };
}
// The picker and the mapping review work from the mirror, whichever side filled it.
function linxupMirrorUsable() { return linxup.enabled || linxupApi.configured || linxup.trackers.size > 0; }
// Merge what the inventory listed into the mirror as "seen in the API" —
// with or without the webhook token, since the inventory is the API's own.
// Idempotent: the same tracker again refreshes its row, never duplicates it.
async function mergeLinxupInventory(trackers, summary) {
  let merged = 0; const at = new Date();
  for (const t of trackers) {
    if (t.trackerId == null) continue;
    try { await linxup.upsertTracker({ trackerId: t.trackerId, name: t.name, deviceNumber: t.deviceNumber, deviceSerialNumber: t.deviceSerialNumber, vin: t.vin, make: t.make, model: t.model, year: t.year, licensePlate: t.licensePlate, lastHeardFrom: t.lastHeardFrom, statusCode: t.statusCode }, at, { source: 'api' }); merged++; }
    catch (e) { summary.mergeError = e.message; break; }
  }
  return merged;
}
async function refreshLinxupInventory() {
  if (!linxupApi.configured) return { skipped: 'not-configured', merged: 0, summary: null, trackers: [] };
  if (!linxupInventoryPath || !linxupInventoryPath.startsWith('/')) return { skipped: 'no-inventory-path', merged: 0, summary: null, trackers: [] };
  const { summary, trackers } = await linxupApi.probe(linxupInventoryPath);
  const merged = summary.ok ? await mergeLinxupInventory(trackers, summary) : 0;
  return { skipped: null, merged, summary, trackers };
}
app.get('/api/linxup-api/status', reqMgr, (req, res) => res.json({ ...linxupApi.status(), inventoryPath: linxupInventoryPath, webhook: { enabled: linxup.enabled }, inventory: linxupInventoryCounts(), workbookRows: trackerWorkbook().length }));
// The read-only connectivity check. One GET of the inventory path; the answer
// is summarized (status, count, field names, how many carry an id / VIN /
// IMEI / serial) and the trackers it names are merged into the mirror so the
// Drivers & Trucks picker can link them. No position is read or stored here.
app.post('/api/linxup-api/probe', reqMgr, async (req, res) => {
  if (!linxupApi.configured) return res.status(400).json({ error: 'Linxup API is not configured. Set LINXUP_API_BASE_URL and LINXUP_API_KEY in the server environment (Railway → Variables); see README.', ...linxupApi.status() });
  const path = String(req.body?.path || linxupInventoryPath || '').trim();
  if (!path || !path.startsWith('/')) return res.status(400).json({ error: 'Set LINXUP_API_INVENTORY_PATH to the tracker list endpoint shown in the account\'s Swagger (a path starting with /), or pass {"path"} here for a one-off check.' });
  const { summary, trackers } = await linxupApi.probe(path);
  const merged = summary.ok ? await mergeLinxupInventory(trackers, summary) : 0;
  logAction(req.session.user, 'linxup-api-probe', 'linxup', { path, ok: summary.ok, status: summary.status, items: summary.items, merged });
  res.status(summary.ok ? 200 : 502).json({ ...summary, merged, inventory: linxupInventoryCounts(), trackers: trackers.map(t => ({ trackerId: t.trackerId, name: t.name, deviceNumber: t.deviceNumber, deviceSerialNumber: t.deviceSerialNumber, vin: t.vin, licensePlate: t.licensePlate, lastHeardFrom: t.lastHeardFrom, statusCode: t.statusCode, identityFields: t.identityFields })) });
});
// ── Tracker workbook: the owner's equipment reference (linxup-tracker-setup.json) ──
// One row per Linxup tracker name ("VBT #4"), its device serial, VIN and dash
// cam id. It is reference data, not proof: a truck is linked only when the
// live inventory (or a webhook message) confirms the same identity uniquely.
const TRACKER_SETUP_FILE = path.join(__dirname, 'linxup-tracker-setup.json');
function trackerWorkbook() { try { const j = JSON.parse(fs.readFileSync(TRACKER_SETUP_FILE, 'utf8')); return Array.isArray(j.trackers) ? j.trackers : []; } catch { return []; } }
function vbtNameForTruck(truckNum) { const n = String(truckNum || '').trim().replace(/^truck\s*#?\s*/i, '').trim(); return n ? `VBT #${n}` : ''; }
const normIdent = v => String(v || '').trim().toUpperCase();
// Strongest identifier first — exact, unique VIN; exact, unique serial; the
// exact name corroborated by VIN or serial — among live trackers not linked
// elsewhere, and only when nothing known about the two contradicts. Anything
// else is reported, never linked. Case and surrounding whitespace are the only
// differences forgiven.
function matchTrackerForTruck(truck, trackers, linkedBy) {
  const free = trackers.filter(x => x.trackerId != null && (x.apiSeenAt || x.lastMessageAt) && (!linkedBy.has(x.trackerId) || linkedBy.get(x.trackerId).id === truck.id));
  const serialEq = (x, v) => normIdent(x.deviceSerialNumber) === normIdent(v) || normIdent(x.deviceNumber) === normIdent(v);
  const conflicts = (x) => {
    const c = [];
    if (truck.vin && x.vin && normIdent(truck.vin) !== normIdent(x.vin)) c.push(`truck VIN ${truck.vin} ≠ tracker VIN ${x.vin}`);
    if (truck.trackerSerial && (x.deviceSerialNumber || x.deviceNumber) && !serialEq(x, truck.trackerSerial)) c.push(`truck tracker serial ${truck.trackerSerial} ≠ tracker's ${x.deviceSerialNumber || x.deviceNumber}`);
    return c;
  };
  const rule = (by, pred, corroborate) => {
    const c = free.filter(pred); if (!c.length) return null;
    if (c.length > 1) return { status: 'ambiguous', by, candidates: c.map(x => x.trackerId), note: `${c.length} live trackers match by ${by} — decide by hand` };
    const x = c[0]; const bad = conflicts(x); if (bad.length) return { status: 'conflict', by, candidate: x.trackerId, note: `${bad.join('; ')} — not linked, review` };
    if (corroborate && !corroborate(x)) return { status: 'uncorroborated', by, candidate: x.trackerId, note: 'the name matches but no VIN or serial confirms it — not linked' };
    return { status: 'match', by, tracker: x };
  };
  if (truck.vin) { const r = rule('vin', x => x.vin && normIdent(x.vin) === normIdent(truck.vin)); if (r) return r; }
  if (truck.trackerSerial) { const r = rule('serial', x => serialEq(x, truck.trackerSerial)); if (r) return r; }
  const want = vbtNameForTruck(truck.truckNum);
  if (want) { const r = rule('name', x => normIdent(x.name) === normIdent(want), x => (truck.vin && x.vin && normIdent(x.vin) === normIdent(truck.vin)) || (truck.trackerSerial && serialEq(x, truck.trackerSerial))); if (r) return r; }
  return { status: 'none', note: truck.vin || truck.trackerSerial ? 'no live tracker reports this VIN or serial' : 'no VIN or tracker serial on the truck to match by' };
}
// Apply the workbook: refresh the inventory (when the API is configured), copy
// the workbook's VIN and serial onto the truck with the same number when the
// truck has none (an existing different value is kept and flagged), then link
// the one live tracker the identifiers prove — for trucks the workbook names.
// A truck the workbook does not name is never linked here: an exact VIN or
// serial match is reported as a proposal for a person. Existing links are
// never replaced. Drivers, assignments and every operational record are
// untouched; the workbook's driver column is reported as what it says.
app.post('/api/linxup-api/apply-workbook', reqMgr, async (req, res) => {
  const rows = trackerWorkbook();
  if (!rows.length) return res.status(400).json({ error: 'No tracker workbook on file (linxup-tracker-setup.json)' });
  const refreshed = await refreshLinxupInventory();
  const trucks = (store.trucks || []).filter(t => t.active !== false);
  const trackers = linxup.listTrackers();
  const linkedBy = new Map(); for (const t of trucks) if (t.linxup && t.linxup.trackerId != null) linkedBy.set(Number(t.linxup.trackerId), t);
  const results = []; let changed = false; const usedRows = new Set();
  for (const t of trucks) {
    const row = rows.find(r => normIdent(r.tracker) === normIdent(vbtNameForTruck(t.truckNum))) || null;
    const out = { truckId: t.id, truckNum: t.truckNum, workbookRow: row ? row.tracker : null, workbookDriver: row ? (row.driverField || '') : '', usualDriverId: t.defaultDriverId || null, vin: t.vin || '', trackerSerial: t.trackerSerial || '', set: [], linked: null, status: '', notes: [] };
    if (row) {
      usedRows.add(row.tracker);
      if (row.vin) { if (!t.vin) { t.vin = row.vin; out.vin = row.vin; out.set.push('vin'); changed = true; } else if (normIdent(t.vin) !== normIdent(row.vin)) out.notes.push(`truck VIN ${t.vin} differs from the workbook's ${row.vin} — kept, review`); }
      else out.notes.push('the workbook has no VIN for this tracker — none recorded');
      if (row.serial) { if (!t.trackerSerial) { t.trackerSerial = row.serial; out.trackerSerial = row.serial; out.set.push('trackerSerial'); changed = true; } else if (normIdent(t.trackerSerial) !== normIdent(row.serial)) out.notes.push(`truck tracker serial ${t.trackerSerial} differs from the workbook's ${row.serial} — kept, review`); }
      if (row.driverField) out.notes.push(`the workbook's driver column says "${row.driverField}" — VBT's usual driver is unchanged`);
    }
    const m = (row || t.vin || t.trackerSerial) ? matchTrackerForTruck(t, trackers, linkedBy) : { status: 'none', note: 'no workbook record with this truck number and no VIN or tracker serial on the truck' };
    if (t.linxup && t.linxup.trackerId != null) {
      out.status = 'already-linked'; out.linked = { trackerId: Number(t.linxup.trackerId), by: t.linxup.matchSource || 'existing', trackerName: t.linxup.name || '' };
      if (m.status === 'match' && m.tracker.trackerId !== Number(t.linxup.trackerId)) out.notes.push(`a different live tracker (${m.tracker.trackerId}) matches by ${m.by} — the existing link was kept, review`);
      else if (m.status !== 'match' && m.status !== 'none') out.notes.push(m.note);
    } else if (m.status === 'match' && row) {
      const x = m.tracker;
      t.linxup = { trackerId: x.trackerId, name: x.name ?? null, deviceNumber: x.deviceNumber ?? null, deviceSerialNumber: x.deviceSerialNumber ?? null, vin: x.vin ?? null,
        linkedAt: new Date().toISOString(), linkedBy: req.session.user.username, seen: true, matchSource: `workbook+${x.apiSeenAt ? 'api' : 'webhook'}:${m.by}` };
      linkedBy.set(x.trackerId, t); changed = true; out.status = 'linked'; out.linked = { trackerId: x.trackerId, by: m.by, trackerName: x.name || '' };
      logAction(req.session.user, 'linked-tracker', t.id, { truckNum: t.truckNum, before: null, after: t.linxup, source: t.linxup.matchSource });
    } else if (m.status === 'match') {
      out.status = 'proposed'; out.proposal = { trackerId: m.tracker.trackerId, by: m.by, trackerName: m.tracker.name || '' }; out.notes.push(`tracker ${m.tracker.trackerId} (${m.tracker.name || 'unnamed'}) matches by ${m.by}, but the workbook does not name this truck — confirm on Drivers & Trucks`);
    } else {
      out.status = m.status === 'none' ? (row ? 'unmatched' : 'no-record') : m.status; out.notes.push(m.note);
      if (m.candidates) out.candidates = m.candidates; if (m.candidate) out.candidate = m.candidate;
    }
    results.push(out);
  }
  const workbookWithoutTruck = rows.filter(r => !usedRows.has(r.tracker)).map(r => ({ tracker: r.tracker, serial: r.serial, vin: r.vin || null, driverField: r.driverField || null, note: 'no VBT truck with this number — nothing created' }));
  if (changed) await saveData();
  logAction(req.session.user, 'applied-tracker-workbook', 'linxup', { linked: results.filter(r => r.status === 'linked').map(r => `${r.truckNum}→${r.linked.trackerId}`), updated: results.filter(r => r.set.length).map(r => `${r.truckNum}:${r.set.join('+')}`),
    flagged: results.filter(r => !['linked', 'already-linked'].includes(r.status)).map(r => `${r.truckNum}:${r.status}`), inventoryMerged: refreshed.merged, inventorySkipped: refreshed.skipped });
  res.json({ ok: true, changed, inventory: { refreshed: !refreshed.skipped, skipped: refreshed.skipped, merged: refreshed.merged, summary: refreshed.summary ? { ok: refreshed.summary.ok, status: refreshed.summary.status, items: refreshed.summary.items, error: refreshed.summary.error || '' } : null, ...linxupInventoryCounts() },
    trucks: results, workbookWithoutTruck, note: 'Links were made only where the workbook names the truck and exactly one live tracker proves the identity. Drivers and assignments were not touched; the workbook\'s driver column is reported, not applied.' });
});
// ── Report probe: one read-only call to a documented V3 report, summarized ──
// The account's Swagger lists trips, stops, geofence visits and usage hours
// (each with an in-progress variant) and the tracker list. Before any of them
// is persisted or displayed, the office runs it once from here and sees what
// it really returns: status, shape, count, field names and types, the time
// range of the rows and how old the newest one is, whether rows carry
// coordinates, pagination hints, and whether the existing evidence
// normalizers (the webhook message shapes) accept the rows as they are. Only
// these eight paths can be called; the query string is the office's own (from
// Swagger), passed through after a character check. Coordinates and addresses
// are redacted in the sample; nothing is stored; the key never appears.
const LINXUP_REPORTS = {
  trackers: '/api/v3/trackers',
  trips: '/api/v3/trips', 'trips-in-progress': '/api/v3/trips/in-progress',
  stops: '/api/v3/stops', 'stops-in-progress': '/api/v3/stops/in-progress',
  'geofence-visits': '/api/v3/geofence-visits', 'geofence-visits-in-progress': '/api/v3/geofence-visits/in-progress',
  'usage-hours': '/api/v3/usage-hours',
};
const REPORT_NORMALIZER = { trips: normVehicleTrip, 'trips-in-progress': normVehicleTrip, stops: normStop, 'stops-in-progress': normStop, 'geofence-visits': normFenceEvent, 'geofence-visits-in-progress': normFenceEvent, 'usage-hours': normUsage };
const REPORT_TIME_KEYS = ['startDateTime', 'endDateTime', 'beginDate', 'beginDateTime', 'enterDateTime', 'exitDateTime', 'startDate', 'endDate', 'date', 'timestamp', 'eventDateTime', 'lastHeardFrom', 'createdAt', 'updatedAt'];
// A. The report endpoints require startDate and endDate as epoch-millisecond Longs (confirmed live for
// trips and stops/in-progress, Oct 2026: an absent one answers 500 "Required request parameter
// 'startDate' for method parameter type Long is not present"). The tracker list takes none. Every
// report call goes through here: an empty query gets the last `hours` (default 24, 1–168) ending now;
// a typed query is sent exactly as typed, and the caller is told when it lacks the window.
const LINXUP_DEFAULT_WINDOW_H = 24;
function linxupReportRequest(report, query, { hours, now = Date.now() } = {}) {
  const path = LINXUP_REPORTS[report];
  if (report === 'trackers') return { path: path + (query ? '?' + query : ''), query, window: null, queryNote: '' };
  if (!query) {
    const h = Math.min(168, Math.max(1, Math.round(Number(hours) || LINXUP_DEFAULT_WINDOW_H))); const to = Math.floor(now), from = to - h * 3600 * 1000;
    const q = `startDate=${from}&endDate=${to}`;
    return { path: `${path}?${q}`, query: q, window: { defaulted: true, hours: h, from: new Date(from).toISOString(), to: new Date(to).toISOString() }, queryNote: '' };
  }
  const params = new URLSearchParams(query); const ms = (k) => /^\d+$/.test(params.get(k) || '') ? Number(params.get(k)) : null;
  const from = ms('startDate'), to = ms('endDate');
  const queryNote = !params.has('startDate') || !params.has('endDate') ? 'This query has no startDate/endDate. Linxup requires both on report endpoints, as epoch-millisecond numbers; leave the query empty to let VBT supply the window.'
    : (from == null || to == null) ? 'startDate/endDate are not plain numbers. Linxup takes them as epoch milliseconds (for example 1792134000000).' : '';
  return { path: `${path}?${query}`, query, window: { defaulted: false, hours: from != null && to != null ? Math.round((to - from) / 3600e3) : null, from: from != null ? new Date(from).toISOString() : null, to: to != null ? new Date(to).toISOString() : null }, queryNote };
}
const REDACT_KEY = /lat|lng|long|address|street|city|zip|postal|coordinates|location|geometry|points/i;
const KEEP_KEY = /id$|Id$|name|type|status|code|date|time|minutes|miles|hours|engine|authorized|vin|serial|device|fleet|group|count|page|total|next|cursor|hasMore|size/i;
function reportTimeValue(v) { if (v == null || v === '') return null; const n = Number(v); const d = Number.isFinite(n) ? new Date(n < 1e11 ? n * 1000 : n) : new Date(String(v)); return Number.isNaN(d.getTime()) ? null : d; }
function redactSample(o, depth = 0) {
  if (o == null || typeof o !== 'object') return o;
  if (Array.isArray(o)) return `[array of ${o.length}]`;
  const out = {};
  for (const [k, val] of Object.entries(o)) {
    if (REDACT_KEY.test(k) && !/id$/i.test(k)) { out[k] = `[redacted ${Array.isArray(val) ? 'array' : typeof val}]`; continue; }
    if (val && typeof val === 'object') { out[k] = depth < 1 ? redactSample(val, depth + 1) : `[${Array.isArray(val) ? 'array' : 'object'}]`; continue; }
    out[k] = KEEP_KEY.test(k) || typeof val === 'boolean' ? val : `[${typeof val}]`;
  }
  return out;
}
function summarizeReport(report, r, req = {}) {
  const { list, envelope } = r.ok ? unwrapList(r.json) : { list: null, envelope: '' };
  const items = list || [];
  const first = items.find(x => x && typeof x === 'object') || null;
  const fieldTypes = first ? Object.fromEntries(Object.entries(first).map(([k, val]) => [k, val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val === 'object' ? `object{${Object.keys(val).slice(0, 12).join(',')}}` : typeof val])) : {};
  let minAt = null, maxAt = null;
  for (const it of items) { if (!it || typeof it !== 'object') continue; for (const k of REPORT_TIME_KEYS) { const d = reportTimeValue(it[k]); if (!d) continue; if (!minAt || d < minAt) minAt = d; if (!maxAt || d > maxAt) maxAt = d; } }
  // Which time-like fields the rows carry, and whether VBT reads them: a field here under "other" is a time the probe and the rules do not use yet.
  const timeKeys = { recognized: first ? Object.keys(first).filter(k => REPORT_TIME_KEYS.includes(k)) : [], other: first ? Object.keys(first).filter(k => /date|time/i.test(k) && !REPORT_TIME_KEYS.includes(k)) : [] };
  // Did the rows cover the window asked for? A round row count that starts well after the window's start looks like a silent cap.
  let coverage = null;
  if (req.window && req.window.from && req.window.to) {
    const wf = Date.parse(req.window.from), wt = Date.parse(req.window.to);
    const requestedHours = Math.round((wt - wf) / 3600e3), rowsHours = minAt ? Math.round((maxAt - minAt) / 3600e3) : 0;
    const truncationSuspected = items.length >= 50 && items.length % 50 === 0 && !!minAt && (minAt - wf) > 3600e3;
    coverage = { requestedFrom: req.window.from, requestedTo: req.window.to, requestedHours, rowsFrom: minAt ? minAt.toISOString() : null, rowsTo: maxAt ? maxAt.toISOString() : null, rowsHours, truncationSuspected,
      note: truncationSuspected ? `${items.length} rows covering ${rowsHours} h of the ${requestedHours} h asked, with no paging metadata in the answer — a cap is suspected. Ask for a shorter window; VBT does not page until Linxup's paging is documented.` : '' };
  }
  const withTracker = items.filter(it => it && typeof it === 'object' && ((it.tracker && (it.tracker.trackerId != null || it.tracker.id != null)) || it.trackerId != null)).length;
  const withCoords = items.filter(it => it && typeof it === 'object' && Object.keys(it).some(k => /lat|lng|longitude/i.test(k))).length;
  const envelopeKeys = r.ok && r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? Object.keys(r.json).filter(k => k !== envelope) : [];
  const pagination = envelopeKeys.filter(k => /page|size|total|next|cursor|hasMore|links|offset|limit/i.test(k));
  const norm = REPORT_NORMALIZER[report];
  let readiness = null;
  if (norm && items.length) {
    const errs = new Map(); let ok = 0;
    for (const it of items.slice(0, 50)) { const n = norm(it || {}); if (n.ok) ok++; else (n.errors || []).forEach(e => errs.set(e, (errs.get(e) || 0) + 1)); }
    readiness = { tested: Math.min(items.length, 50), acceptedByExistingNormalizer: ok, rejected: Math.min(items.length, 50) - ok, reasons: [...errs.entries()].map(([text, count]) => ({ text, count })) };
  }
  return {
    report, path: LINXUP_REPORTS[report], at: new Date().toISOString(), ok: !!r.ok, status: r.status, error: r.ok ? '' : (r.error || `HTTP ${r.status}`), timeout: !!r.timeout,
    // Where it failed and what Linxup actually said — the key, the token and any JWT-looking string are scrubbed; the body is a 300-character preview, never a payload.
    vbtStatus: r.ok ? 200 : (r.stage === 'config' ? 400 : 502),
    upstream: { status: r.status || null, stage: r.stage || (r.ok ? 'ok' : 'upstream'), contentType: r.contentType || '', requestId: r.requestId || null, bodyPreview: r.bodyPreview || '', loginPerformed: !!r.loginPerformed, authMode: r.authMode || linxupApi.authMode, timeout: !!r.timeout, pagingHeaders: r.pagingHeaders || {} },
    shape: r.ok ? (list ? (envelope ? `object with "${envelope}" list` : 'array') : (r.json && typeof r.json === 'object' ? `object without a list (keys: ${Object.keys(r.json).slice(0, 12).join(', ')})` : typeof r.json)) : '',
    items: list ? list.length : null, fieldTypes, envelopeKeys, pagination,
    timeRange: minAt ? { from: minAt.toISOString(), to: maxAt.toISOString(), newestAgeMinutes: Math.max(0, Math.round((Date.now() - maxAt) / 60000)) } : null,
    identity: { withTrackerId: withTracker, withCoordinates: withCoords },
    timeKeys, coverage,
    readiness, sample: first ? redactSample(first) : null,
    note: 'Read-only. Nothing was stored. Coordinates and addresses are redacted in the sample. A report row is historical evidence, never a live position and never a delivered load.',
  };
}
app.post('/api/linxup-api/report-probe', reqMgr, async (req, res) => {
  const report = String(req.body?.report || '').trim();
  if (!LINXUP_REPORTS[report]) return res.status(400).json({ error: `Unknown report. One of: ${Object.keys(LINXUP_REPORTS).join(', ')}` });
  const query = String(req.body?.query || '').trim().replace(/^\?/, '');
  if (query.length > 400 || /[^A-Za-z0-9_.:+\-%=&,TZ|]/.test(query)) return res.status(400).json({ error: 'The query may only contain Swagger-style parameters (letters, digits, = & , : . + - % _ |), at most 400 characters' });
  if (!linxupApi.configured) return res.status(400).json({ error: 'Linxup API is not configured (LINXUP_API_BASE_URL and LINXUP_API_KEY).' });
  const rq = linxupReportRequest(report, query, { hours: req.body?.hours });
  const r = await linxupApi.get(rq.path);
  const summary = summarizeReport(report, r, rq); summary.query = rq.query; summary.requestPath = rq.path;
  if (rq.window) summary.window = rq.window; if (rq.queryNote) summary.queryNote = rq.queryNote;
  logAction(req.session.user, 'linxup-report-probe', 'linxup', { report, ok: summary.ok, status: summary.status, items: summary.items, query: rq.query.slice(0, 120), windowDefaulted: !!(rq.window && rq.window.defaulted), newestAgeMinutes: summary.timeRange ? summary.timeRange.newestAgeMinutes : null, truncationSuspected: !!(summary.coverage && summary.coverage.truncationSuspected) });
  res.status(summary.ok ? 200 : 502).json(summary);
});
// Tracker ↔ truck mapping review. Links are made by a person on Drivers &
// Trucks; this only compares what VBT holds (truck.linxup, and the VIN /
// tracker serial the office may type on the truck from the tracker
// inventory sheet) with what Linxup reports, and flags what a person must
// look at: duplicates, trucks with no tracker, trackers with no truck,
// identity mismatches, and matches that are only suggestions. A tracker's
// current person is shown as what Linxup reports — never as the driver.
app.get('/api/linxup-api/mapping', reqMgr, (req, res) => {
  const trucks = (store.trucks || []).filter(t => t.active !== false);
  const trackers = linxup.listTrackers();
  const norm = v => String(v || '').trim().toUpperCase();
  const byTracker = new Map();
  for (const t of trucks) if (t.linxup && t.linxup.trackerId != null) { const k = Number(t.linxup.trackerId); byTracker.set(k, [...(byTracker.get(k) || []), t]); }
  const flags = [];
  const rows = trucks.map(t => {
    const link = t.linxup && t.linxup.trackerId != null ? t.linxup : null;
    const tr = link ? linxup.tracker(link.trackerId) : null;
    const row = { truckId: t.id, truckNum: t.truckNum, vin: t.vin || '', trackerSerial: t.trackerSerial || '', linked: !!link, trackerId: link ? Number(link.trackerId) : null,
      tracker: tr ? { name: tr.name, deviceNumber: tr.deviceNumber, deviceSerialNumber: tr.deviceSerialNumber, vin: tr.vin, active: tr.active !== false, lastMessageAt: tr.lastMessageAt || null, apiSeenAt: tr.apiSeenAt || null, apiLastHeardFrom: tr.apiLastHeardFrom || null, source: trackerSource(tr), linxupReports: tr.personName || '' } : null, matchSource: link ? link.matchSource || '' : '',
      status: 'ok', notes: [] };
    if (!link) {
      row.status = 'unlinked';
      // Suggestions only: a VIN or serial typed on the truck that equals exactly one unlinked tracker's.
      const cands = trackers.filter(x => !byTracker.has(x.trackerId) && ((t.vin && norm(x.vin) === norm(t.vin)) || (t.trackerSerial && (norm(x.deviceSerialNumber) === norm(t.trackerSerial) || norm(x.deviceNumber) === norm(t.trackerSerial)))));
      if (cands.length === 1) { row.suggestion = { trackerId: cands[0].trackerId, name: cands[0].name, by: norm(cands[0].vin) === norm(t.vin) && t.vin ? 'vin' : 'serial' }; row.notes.push(`matches tracker ${cands[0].trackerId} by ${row.suggestion.by} — confirm on Drivers & Trucks`); }
      else if (cands.length > 1) { row.status = 'ambiguous'; row.notes.push(`${cands.length} trackers match this truck's VIN/serial — decide by hand`); }
      else row.notes.push(t.vin || t.trackerSerial ? 'no tracker reports this VIN/serial yet' : 'no tracker linked; no VIN or tracker serial on the truck to match by');
    } else {
      if ((byTracker.get(Number(link.trackerId)) || []).length > 1) { row.status = 'duplicate'; row.notes.push(`tracker ${link.trackerId} is linked to ${byTracker.get(Number(link.trackerId)).map(x => x.truckNum).join(' and ')}`); }
      if (!tr) { if (row.status === 'ok') row.status = 'unverified'; row.notes.push('linked tracker is not in the mirror yet (no webhook message, not in the API inventory)'); }
      else {
        if (t.vin && tr.vin && norm(t.vin) !== norm(tr.vin)) { row.status = 'mismatch'; row.notes.push(`truck VIN ${t.vin} ≠ tracker VIN ${tr.vin}`); }
        if (t.trackerSerial && tr.deviceSerialNumber && norm(t.trackerSerial) !== norm(tr.deviceSerialNumber) && norm(t.trackerSerial) !== norm(tr.deviceNumber || '')) { row.status = 'mismatch'; row.notes.push(`truck's tracker serial ${t.trackerSerial} ≠ tracker's ${tr.deviceSerialNumber}`); }
        if (link.vin && tr.vin && norm(link.vin) !== norm(tr.vin)) { row.status = 'mismatch'; row.notes.push(`tracker now reports VIN ${tr.vin}; it reported ${link.vin} when linked — moved?`); }
        if (link.deviceNumber && tr.deviceNumber && norm(link.deviceNumber) !== norm(tr.deviceNumber)) { row.status = 'mismatch'; row.notes.push(`tracker now reports IMEI ${tr.deviceNumber}; it reported ${link.deviceNumber} when linked`); }
        if (tr.active === false) row.notes.push('Linxup reports this tracker inactive');
      }
    }
    if (row.status !== 'ok') flags.push({ kind: row.status, truckNum: t.truckNum, text: row.notes.join('; ') });
    return row;
  });
  const orphans = trackers.filter(x => !byTracker.has(x.trackerId)).map(x => ({ trackerId: x.trackerId, name: x.name, deviceNumber: x.deviceNumber, deviceSerialNumber: x.deviceSerialNumber, vin: x.vin, active: x.active !== false, lastMessageAt: x.lastMessageAt || null, apiSeenAt: x.apiSeenAt || null, apiLastHeardFrom: x.apiLastHeardFrom || null, source: x.source, linxupReports: x.personName || '' }));
  orphans.forEach(o => flags.push({ kind: 'tracker-unlinked', trackerId: o.trackerId, text: `tracker ${o.name || o.trackerId} is not linked to any truck` }));
  res.json({ enabled: linxupMirrorUsable(), webhookEnabled: linxup.enabled, api: linxupApi.status(), inventory: linxupInventoryCounts(), trucks: rows, unlinkedTrackers: orphans, flags,
    note: 'Links are made by a person on Drivers & Trucks. A tracker\'s "linxupReports" person is what Linxup says, never VBT\'s assigned or usual driver.' });
});

app.get('/api/linxup/trackers', reqMgr, (req, res) => {
  const linked = new Map((store.trucks || []).filter(t => t.linxup && t.linxup.trackerId != null).map(t => [Number(t.linxup.trackerId), t]));
  res.json({ enabled: linxup.enabled, trackers: linxup.listTrackers().map(t => ({ ...t, latest: linxup.latestFor(t.trackerId), linkedTruckId: linked.has(t.trackerId) ? linked.get(t.trackerId).id : null, linkedTruckNum: linked.has(t.trackerId) ? linked.get(t.trackerId).truckNum : '' })),
    persons: linxup.listPersons() });
});
// L2: a load's telemetry evidence (live or archived), beside its VBT record.
app.get('/api/loads/:id/telemetry', reqMgr, async (req, res) => {
  const l = findLoadAnywhere(req.params.id);
  if (!l) return res.status(404).json({ error: 'Load not found' });
  res.json(await loadTelemetryEvidence(l));
});
// Linxup's geofences (learned from its events) and how they map to VBT yards.
app.get('/api/linxup/geofences', reqMgr, (req, res) => {
  const vendors = (store.vendors || []).filter(v => v.active !== false);
  // A mapping held by an inactive yard still holds the fence: shown, named inactive.
  const byId = new Map((store.vendors || []).filter(v => v.linxupGeofenceId != null).map(v => [Number(v.linxupGeofenceId), v]));
  const lc = s => String(s || '').trim().toLowerCase();
  const stale = (store.vendors || []).filter(v => v.linxupGeofenceId != null && !linxup.geofence(v.linxupGeofenceId))
    .map(v => { const gone = linxup.deletedGeofence(v.linxupGeofenceId); return { vendorId: v.id, name: v.name, active: v.active !== false, geofenceId: Number(v.linxupGeofenceId), deleted: !!gone, deletedAt: gone ? gone.deletedAt : null, geofenceName: gone ? gone.name : null }; });
  res.json({ enabled: linxup.enabled,
    geofences: linxup.listGeofences().map(g => { const m = byId.get(g.geofenceId) || null; const s = m ? null : vendors.find(v => lc(v.name) === lc(g.name)) || null;
      return { ...g, mappedVendorId: m ? m.id : null, mappedVendorName: m ? m.name : '', mappedVendorActive: m ? m.active !== false : null, suggestedVendorId: s ? s.id : null, suggestedVendorName: s ? s.name : '' }; }),
    vendors: vendors.map(v => ({ id: v.id, name: v.name, linxupGeofenceId: v.linxupGeofenceId ?? null, stale: stale.some(x => x.vendorId === v.id) })),
    staleMappings: stale });
});
// Map a VBT yard to a Linxup geofence by id (a manager's decision, saved on the vendor).
app.put('/api/vendors/:id/linxup-geofence', reqMgr, async (req, res) => {
  const v = (store.vendors || []).find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Vendor not found' });
  const gid = req.body?.geofenceId == null || req.body.geofenceId === '' ? null : Number(req.body.geofenceId);
  if (gid != null && !Number.isFinite(gid)) return res.status(400).json({ error: 'geofenceId must be a number' });
  if (gid != null && !linxup.geofence(gid)) { const gone = linxup.deletedGeofence(gid); return res.status(400).json({ error: gone ? `Linxup deleted that geofence${gone.name ? ` ("${gone.name}")` : ''} on ${String(gone.deletedAt || '').slice(0, 10)} — pick a current one.` : 'Unknown Linxup geofence — VBT has not heard from it yet' }); }
  const other = gid != null ? (store.vendors || []).find(x => x.id !== v.id && Number(x.linxupGeofenceId) === gid) : null;
  if (other) return res.status(409).json({ error: `That geofence is already mapped to ${other.name}${other.active === false ? ' (inactive — clear its mapping there first)' : ''}.` });
  const before = v.linxupGeofenceId ?? null;
  if (gid == null) delete v.linxupGeofenceId; else v.linxupGeofenceId = gid;
  logAction(req.session.user, 'mapped-geofence', v.id, { vendor: v.name, from: before, to: gid, geofenceName: gid != null ? linxup.geofence(gid).name : '' });
  await saveData();
  res.json({ success: true, vendor: v, geofence: gid != null ? linxup.geofence(gid) : null });
});

// ── BACKUP / RESTORE (admin) ─────────────────────────────────────────────────
// store_prev = the value before the most recent save; store_boot = the value
// when this process last started. Restoring first copies the current row to
// store_before_restore, so a restore is itself undoable.
app.get('/api/admin/backups', reqAdmin, async (req, res) => {
  const rows = await listBackups();
  res.json({ loaded: persistence.loaded, loadError: persistence.loadError, restorable: RESTORE_KEYS, backups: rows });
});
app.post('/api/admin/restore', reqAdmin, async (req, res) => {
  const { from, confirm } = req.body || {};
  if (!RESTORE_KEYS.includes(from)) return res.status(400).json({ error: `from must be one of ${RESTORE_KEYS.join(', ')}` });
  if (confirm !== 'RESTORE') return res.status(400).json({ error: 'Pass confirm: "RESTORE" to replace the live dispatch data with this backup' });
  let result;
  try { result = await restoreFromBackup(from); }
  catch (e) {
    // Nothing changed: the live row, the backups, memory and the rollback point are as they were.
    return res.status(409).json({ error: e.message, code: e.code || 'restore_failed', restored: false, loaded: persistence.loaded });
  }
  logAction(req.session.user, 'restore-backup', from, { pos: result.pos, loads: result.loads });
  try { await saveData(); }   // the audit entry; the restore itself is already on record
  catch (e) {
    // The restore is committed and in memory — the failed save rolled memory
    // back to exactly the restored state, which is now the rollback point.
    // Only the audit entry is missing. Say that; never "the restore failed".
    return res.json({ success: true, ...result, loaded: persistence.loaded, auditSaved: false,
      warning: `Restored. The audit entry could not be saved (${e.message}); the restored data is in the database and in memory.` });
  }
  res.json({ success: true, ...result, loaded: persistence.loaded, auditSaved: true });
});

// Test-only hooks. Never mounted in production; used by test-e2e.sh to prove
// the async wrapper above is still in place (a hung request = missing wrapper).
if (process.env.VBT_TEST_HOOKS === '1' && !IS_PROD) {
  // Fake QuickBooks: replaces the qb module's network calls so the billing
  // state machine (concurrency, failure, retry, void) can be exercised
  // without Intuit. `mode` = ok | fail | slow.
  // Modes (invoices: `mode`, bills: `billMode`):
  //   ok      — answers normally
  //   slow    — answers after delayMs
  //   fail    — QuickBooks refuses (an HTTP 400 style error; nothing created)
  //   timeout — no answer, nothing created (the request never reached Intuit)
  //   lost    — no answer, but the entity WAS created (the response was lost)
  // The fake QuickBooks. `invoicesCreated` / `billsCreated` count documents
  // that EXIST on the fake's side; `invoiceCreateCalls` / `billCreateCalls`
  // count create requests received — the two differ exactly when a document
  // was created and the answer lost, which is the case the UNKNOWN state is
  // for. Modes: ok | slow | fail/http400 (refused, nothing created) | thrown
  // (blew up before the request) | timeout (nothing created, no answer) |
  // http503 (nothing created, ambiguous answer) | lost/reset (CREATED, answer
  // lost) | http500 (CREATED, 5xx answer) | nobody (CREATED, 2xx with no body).
  // Intuit's requestid replay is modelled: a create that repeats a requestid
  // already on a document returns that document instead of a second one.
  const fakeQb = { mode: 'ok', billMode: 'ok', delayMs: 0, invoicesCreated: 0, invoicesVoided: 0, invoices: [], billsCreated: 0, billsDeleted: 0, bills: [], invoiceCreateCalls: 0, billCreateCalls: 0, invoiceRequestIds: [], billRequestIds: [], replays: 0 };
  const fakeHttp = (path, status) => { const e = new Error(`QB API POST ${path} → ${status}: ${status >= 500 ? 'Internal Server Error' : 'Bad Request'}`); e.statusCode = status; e.uncertain = qb.httpOutcome(status, true).uncertain; return e; };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const noAnswer = what => { const e = new Error(`Fake QuickBooks: no answer while creating ${what} (socket hang up)`); e.uncertain = true; e.timeout = true; return e; };
  app.post('/api/_test/qb-fake', reqMgr, async (req, res) => {
    Object.assign(fakeQb, { mode: req.body?.mode || 'ok', billMode: req.body?.billMode || 'ok', delayMs: Number(req.body?.delayMs || 0) });
    if (req.body?.connected !== false) {
      store.qbConnection = { ...(store.qbConnection || {}), realmId: 'test-realm', status: 'connected', companyName: 'Fake QB', connectedAt: new Date().toISOString() };
    } else if (store.qbConnection) {
      store.qbConnection.status = 'disconnected';
    }
    // The fake connection lives on the store like the real one, so a rollback
    // after a simulated failed save does not silently disconnect the tests.
    try { await saveData({ rotatePrev: false }); } catch {}
    // Customers live in a registry keyed by every name they were ever found or
    // created under, as QuickBooks does: a lookup by a name it does not know
    // creates a new (duplicate) customer. Ids keep the 'CUST-<Name>' form.
    fakeQb.customers = fakeQb.customers || {};
    qb.findOrCreateCustomer = async (conn, c) => {
      const key = n => String(n || '').toLowerCase().trim();
      for (const n of [c.name, ...(c.altNames || [])].filter(Boolean)) { const hit = fakeQb.customers[key(n)]; if (hit) return { customer: hit, created: false }; }
      const made = { Id: 'CUST-' + (c.name || 'x').replace(/\W/g, ''), DisplayName: c.name };
      fakeQb.customers[key(c.name)] = made; fakeQb.customersCreated = (fakeQb.customersCreated || 0) + 1;
      return { customer: made, created: false };   // answered as a match, as the fake always did; `customersCreated` counts the new ones
    };
    for (const n of (req.body?.customers || [])) { const k = String(n).toLowerCase().trim(); if (!fakeQb.customers[k]) fakeQb.customers[k] = { Id: 'CUST-' + String(n).replace(/\W/g, ''), DisplayName: n }; }   // names QuickBooks already knows
    qb.findOrCreateVendor = async (conn, v) => ({ vendor: { Id: 'VEND-' + (v.name || 'x').replace(/\W/g, ''), DisplayName: v.name }, created: false });
    qb.createInvoice = async (conn, args) => {
      const m = fakeQb.mode;
      fakeQb.invoiceCreateCalls++; fakeQb.invoiceRequestIds.push(args.requestId || '');
      if (m === 'slow') await wait(fakeQb.delayMs || 1500);
      // Intuit replays the original answer for a repeated requestid.
      const prior = args.requestId && fakeQb.invoices.find(i => i.requestId === args.requestId);
      if (prior && m === 'ok') { fakeQb.replays++; return prior; }
      // Nothing created:
      if (m === 'fail' || m === 'http400') { const e = new Error('Fake QuickBooks: invoice rejected'); e.statusCode = 400; e.uncertain = qb.httpOutcome(400, true).uncertain; throw e; }
      if (m === 'thrown') throw new Error('Fake QuickBooks: item lookup blew up before the request was sent');
      if (m === 'timeout') throw noAnswer('an invoice');
      if (m === 'http503') throw fakeHttp('/invoice', 503);
      // Created on QuickBooks' side…
      fakeQb.invoicesCreated++;
      const inv = { Id: 'INV-' + fakeQb.invoicesCreated, DocNumber: args.docNumber || String(1000 + fakeQb.invoicesCreated), memo: args.memo, lines: args.lines, PrivateNote: args.privateNote, CustomerRef: { value: String(args.qbCustomerId) }, requestId: args.requestId || '' };
      fakeQb.invoices.push(inv);
      // …and the answer never reaches VBT, or reaches it unreadable.
      if (m === 'lost' || m === 'reset') throw noAnswer('an invoice');
      if (m === 'http500') throw fakeHttp('/invoice', 500);
      if (m === 'nobody') throw qb.noEntityError('Invoice');
      return inv;
    };
    qb.findInvoiceForBatch = async (conn, { batchId }) => fakeQb.invoices.find(i => qb.invoiceNoteNamesBatch(i.PrivateNote, batchId)) || null;   // the real matcher, so a test proves it
    qb.getEntity = async (conn, type, id) => (type === 'Invoice' ? fakeQb.invoices : type === 'Bill' ? fakeQb.bills : []).find(x => x.Id === id) || null;
    qb.voidInvoice = async (conn, id) => {
      if (fakeQb.mode === 'fail') throw new Error('Fake QuickBooks: void rejected');
      fakeQb.invoicesVoided++;
      return { Id: id, status: 'Voided' };
    };
    qb.createBill = async (conn, args) => {
      const m = fakeQb.billMode;
      fakeQb.billCreateCalls++; fakeQb.billRequestIds.push(args.requestId || '');
      if (m === 'slow') await wait(fakeQb.delayMs || 1500);
      const prior = args.requestId && fakeQb.bills.find(b => b.requestId === args.requestId);
      if (prior && m === 'ok') { fakeQb.replays++; return prior; }
      if (m === 'fail' || m === 'http400') { const e = new Error('Fake QuickBooks: bill rejected'); e.statusCode = 400; e.uncertain = qb.httpOutcome(400, true).uncertain; throw e; }
      if (m === 'thrown') throw new Error('Fake QuickBooks: account lookup blew up before the request was sent');
      if (m === 'timeout') throw noAnswer('a bill');
      if (m === 'http503') throw fakeHttp('/bill', 503);
      fakeQb.billsCreated++;
      const bill = { Id: 'BILL-' + fakeQb.billsCreated, DocNumber: args.docNumber || '', lines: args.lines, PrivateNote: args.memo, requestId: args.requestId || '' };
      fakeQb.bills.push(bill);
      if (m === 'lost' || m === 'reset') throw noAnswer('a bill');
      if (m === 'http500') throw fakeHttp('/bill', 500);
      if (m === 'nobody') throw qb.noEntityError('Bill');
      return bill;
    };
    qb.findBillByDocNumber = async (conn, docNumber) => fakeQb.bills.find(b => b.DocNumber === docNumber) || null;
    qb.deleteBill = async (conn, id) => {
      if (fakeQb.billMode === 'fail') throw new Error('Fake QuickBooks: delete rejected');
      fakeQb.billsDeleted++;
      return { Id: id, status: 'Deleted' };
    };
    fakeQb.attachments = fakeQb.attachments || [];
    qb.fetchRemoteAsBuffer = async (url) => ({ buffer: Buffer.from('fake-image:' + url), contentType: 'image/png' });
    qb.attachToEntity = async (conn, args) => { const id = 'ATT-' + (fakeQb.attachments.length + 1); fakeQb.attachments.push({ Id: id, entityType: args.entityType, entityId: String(args.entityId), fileName: args.fileName, contentType: args.contentType, bytes: args.buffer ? args.buffer.length : 0 }); return { Id: id }; };
    res.json({ ok: true, fakeQb });
  });
  app.get('/api/_test/qb-fake', reqMgr, (req, res) => res.json(fakeQb));
  const fakeGeo = { calls: 0, mode: 'ok' };
  geocoder.setGeocoderForTests(async (q) => {
    fakeGeo.calls++;
    if (fakeGeo.mode === 'none') return null;
    if (fakeGeo.mode === 'fail') throw new Error('fake geocoder down');
    return { lat: 36.6, lng: -119.6, displayName: 'FAKE MATCH: ' + q, precision: 'city', provider: 'fake' };
  });
  app.get('/api/_test/geocode-calls', reqMgr, (req, res) => res.json(fakeGeo));
  app.post('/api/_test/geocode-mode', reqMgr, (req, res) => { fakeGeo.mode = req.body?.mode || 'ok'; res.json(fakeGeo); });
  app.post('/api/_test/backdate-location', reqMgr, (req, res) => {
    const loc = (store.driverLocations || {})[req.body?.driverId];
    if (!loc) return res.status(404).json({ error: 'no location' });
    loc.at = new Date(Date.now() - Number(req.body?.seconds || 0) * 1000).toISOString();
    res.json({ ok: true, at: loc.at });
  });
  app.post('/api/_test/reset-login-limits', (req, res) => { loginFailures.clear(); res.json({ ok: true }); });
  // Plant a record the state machine would never produce (older data, a bypass), to prove the guards downstream.
  app.post('/api/_test/set-load', reqMgr, async (req, res) => { const l = findLoadAnywhere(String(req.body?.id || '')); if (!l) return res.status(404).json({ error: 'no load' }); Object.assign(l, req.body?.fields || {}); await saveData(); res.json({ ok: true, load: l }); });
  const fakeLinxupApi = { mode: 'off', calls: [], logins: 0 };
  // Ten trackers shaped like the real /api/v3/trackers answer (asset.vin, deviceSerialNumber, lastHeardFrom, statusCode), with the workbook's identities; VBT #2 has no VIN.
  const FAKE_LINXUP_INVENTORY = () => {
    const rows = trackerWorkbook(); const now = Date.now();
    const list = rows.map((r, i) => ({ trackerId: 9001 + i, name: r.tracker, deviceNumber: 'DN-' + r.serial, deviceSerialNumber: r.serial, deviceType: 'OBD', fleetId: 1, hasCamera: true, lastHeardFrom: now - (i + 1) * 60000, statusCode: 'ONLINE', asset: r.vin ? { vin: r.vin, make: 'Peterbilt' } : {} }));
    return fakeLinxupApi.inventoryOverride || list;
  };
  // Linxup API fake: replaces the pull client with one whose fetch is a stub.
  // modes: ok (array of trackers) · envelope (object with data[]) · unauthorized ·
  // timeout · malformed (non-JSON) · down (connection refused) · jwt (login then
  // list; a second call with an expired token must re-login) · off (unconfigured)
  app.post('/api/_test/linxup-api-fake', reqMgr, (req, res) => {
    const mode = String(req.body?.mode || 'ok'); fakeLinxupApi.mode = mode; fakeLinxupApi.calls = []; fakeLinxupApi.logins = 0; fakeLinxupApi.inventoryOverride = Array.isArray(req.body?.inventory) ? req.body.inventory : null; fakeLinxupApi.tripsSeries = Math.max(0, Math.min(2000, Number(req.body?.tripsSeries) || 0));
    const items = Array.isArray(req.body?.items) ? req.body.items : [{ trackerId: 7001, name: 'VBT 140', deviceNumber: 'IMEI-7001', deviceSerialNumber: 'SN-7001', vin: 'VIN7001' }, { trackerId: 7002, name: 'VBT 141', deviceNumber: 'IMEI-7002', deviceSerialNumber: 'SN-7002', vin: 'VIN7002' }];
    const fetchImpl = async (url, init) => {
      const h = init.headers || {};
      fakeLinxupApi.calls.push({ url: String(url).replace(/key-[a-z0-9]+/gi, '[redacted]'), method: init.method, hasAuth: !!(h.Authorization || h['X-API-Key']), auth: String(h.Authorization || h['X-API-Key'] || ''),
        xApiKey: h['X-API-Key'] === 'key-secret-123', accept: h.Accept || '', bodyEmpty: init.body === undefined || init.body === null || init.body === '', bearerJwt: /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(String(h.Authorization || '')) });
      const reply = (status, body, ct = 'application/json', extra = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (n) => String(n).toLowerCase() === 'content-type' ? ct : (extra[String(n).toLowerCase()] || null) }, text: async () => typeof body === 'string' ? body : JSON.stringify(body) });
      if (mode === 'down') { const e = new Error('connect ECONNREFUSED 127.0.0.1:1'); throw e; }
      if (mode === 'timeout') return new Promise((_, rej) => { init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }); });
      if (mode === 'unauthorized') return reply(401, { message: 'Unauthorized' });
      if (mode === 'malformed') return reply(200, '<html>login page</html>', 'text/html');
      if (mode === 'jwt' || mode === 'jwt-403' || mode === 'reports' || mode === 'reports-auth-fail') {
        // The login exactly as the account's Swagger does it; anything else is refused like Linxup does (403).
        if (init.method === 'POST') {
          if (mode === 'reports-auth-fail') return reply(500, 'upstream auth error', 'text/plain', { 'x-request-id': 'req-auth-500' });
          const okLogin = /\/api\/v3\/jwts$/.test(String(url)) && h['X-API-Key'] === 'key-secret-123' && h.Accept === 'text/plain' && (init.body === undefined || init.body === null || init.body === '');
          if (mode === 'jwt-403' || !okLogin) return reply(403, '', 'text/plain');
          fakeLinxupApi.logins++; const exp = Math.floor(Date.now() / 1000) + (fakeLinxupApi.logins === 1 ? 30 : 3600);
          return reply(200, 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ exp, sub: 'fake' })).toString('base64url') + '.c2ln', 'text/plain');
        }
        if (!/^Bearer eyJhbGciOiJIUzI1NiJ9\./.test(String(h.Authorization || ''))) return reply(401, { message: 'bad token' });
        if (mode !== 'reports') return reply(200, items);
      }
      if (mode === 'envelope') return reply(200, { data: items, page: 1 });
      if (mode === 'inventory') return reply(200, FAKE_LINXUP_INVENTORY());
      if (mode === 'reports') {
        const u = String(url); const now = Date.now(); const trk = { trackerId: 9004, name: 'VBT #4', deviceNumber: 'DN-88X151490025', deviceSerialNumber: '88X151490025' };
        // The contract the real account showed (Oct 2026): every report needs startDate and endDate as epoch-millisecond
        // Longs, or it answers 500 with this exact body. The tracker list does not.
        const qs = new URL(u).searchParams; const isReport = /\/api\/v3\/(trips|stops|geofence-visits|usage-hours)(\/in-progress)?(\?|$)/.test(u);
        if (isReport) for (const p of ['startDate', 'endDate']) {
          if (!qs.has(p)) return reply(500, { status: 500, type: 'OTHER', description: `Required request parameter '${p}' for method parameter type Long is not present` });
          if (!/^\d+$/.test(qs.get(p))) return reply(500, { status: 500, type: 'OTHER', description: `Failed to convert value of type 'java.lang.String' to required type 'java.lang.Long' for '${p}'` });
        }
        const winFrom = Number(qs.get('startDate')), winTo = Number(qs.get('endDate')); const inWin = (t) => t >= winFrom && t <= winTo;
        // A long series of trips (one every 40 min back from now): the answer is the NEWEST 100 inside the window, oldest first, with no paging metadata — what the real 7-day window looked like.
        if (fakeLinxupApi.tripsSeries && (/\/api\/v3\/trips\?/.test(u) || /\/api\/v3\/trips$/.test(u))) {
          const all = []; for (let i = 0; i < fakeLinxupApi.tripsSeries; i++) { const end = now - 40 * 60e3 - i * 40 * 60e3; all.push({ tripId: 50000 + i, tracker: trk, asset: { vin: '1NPVLP9X0ED252913' }, startDateTime: end - 25 * 60e3, endDateTime: end, startLatitude: 36.74, startLongitude: -119.77, endLatitude: 36.8, endLongitude: -119.7, distanceMiles: 6.1, durationMinutes: 25, authorized: true }); }
          return reply(200, all.filter(t => inWin(t.startDateTime)).slice(0, 100).reverse());
        }
        if (/\/api\/v3\/trips\?/.test(u) || /\/api\/v3\/trips$/.test(u)) return reply(200, [
          { tripId: 41001, tracker: trk, asset: { vin: '1NPVLP9X0ED252913' }, startDateTime: now - 3 * 3600e3, endDateTime: now - 2 * 3600e3, startLatitude: 36.74, startLongitude: -119.77, endLatitude: 37.0, endLongitude: -119.5, startAddress: { street: '1 Yard Rd', city: 'Fresno' }, endAddress: { street: '9 Fork Rd', city: 'North Fork' }, distanceMiles: 41.2, durationMinutes: 60, authorized: true, startGeofence: { geofenceId: 77, name: 'Vulcan Fresno' } },
          { tripId: 41002, tracker: trk, asset: { vin: '1NPVLP9X0ED252913' }, startDateTime: now - 90 * 60e3, endDateTime: now - 40 * 60e3, startLatitude: 37.0, startLongitude: -119.5, endLatitude: 36.74, endLongitude: -119.77, distanceMiles: 40.9, durationMinutes: 50, authorized: true }].filter(t => inWin(t.startDateTime)));
        if (/\/api\/v3\/stops\/in-progress/.test(u)) return reply(200, { data: [{ stopId: 77001, tracker: trk, beginDate: now - 20 * 60e3, latitude: 36.74, longitude: -119.77, stopType: 'OFF', address: { street: '1 Yard Rd' }, geofence: { geofenceId: 77, name: 'Vulcan Fresno' } }], page: 1, totalPages: 1, totalElements: 1 });
        if (/\/api\/v3\/geofence-visits\/in-progress/.test(u)) return reply(400, { timestamp: now, status: 400, error: 'Bad Request', message: 'startDate is required', path: '/api/v3/geofence-visits/in-progress' }, 'application/json', { 'x-request-id': 'req-400' });
        if (/\/api\/v3\/geofence-visits$/.test(u) || /\/api\/v3\/geofence-visits\?/.test(u)) return reply(200, [{ tracker: trk, geofence: { geofenceId: 77, name: 'Vulcan Fresno' }, eventType: 'FENCE_EXIT', enterDateTime: now - 4 * 3600e3, exitDateTime: now - 3 * 3600e3, durationMinutes: 60 }]);
        if (/\/api\/v3\/stops$/.test(u) || /\/api\/v3\/stops\?/.test(u)) return reply(200, '<html><body>Service temporarily unavailable</body></html>', 'text/html');
        if (/\/api\/v3\/usage-hours/.test(u)) return reply(500, { timestamp: now, status: 500, error: 'Internal Server Error', message: "Required request parameter 'startDate' for method parameter type String is not present; key key-secret-123; token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln", path: '/api/v3/usage-hours' }, 'application/json', { 'x-request-id': 'req-500' });
        if (/\/api\/v3\/trackers/.test(u)) return reply(200, FAKE_LINXUP_INVENTORY());
        return reply(404, { message: 'no such report' });
      }
      return reply(200, items);
    };
    const jwtMode = mode === 'jwt' || mode === 'jwt-403' || mode === 'reports' || mode === 'reports-auth-fail';
    linxupApi = mode === 'off' ? new LinxupApi({}) : new LinxupApi({ baseUrl: req.body?.baseUrl || (jwtMode ? 'https://fake.linxup.test/pullapi' : 'https://fake.linxup.test'), apiKey: 'key-secret-123', auth: jwtMode ? 'jwt:/api/v3/jwts' : (req.body?.auth || 'bearer'), timeoutMs: 300, fetchImpl });
    linxupInventoryPath = req.body?.inventoryPath !== undefined ? String(req.body.inventoryPath) : (jwtMode ? '/api/v3/trackers' : '/trackers');
    res.json({ ok: true, mode });
  });
  app.get('/api/_test/linxup-api-fake', reqMgr, (req, res) => {
    res.json(fakeLinxupApi);   // a read: reports the fake's call log, saves nothing
  });
  app.post('/api/_test/set-shift', reqMgr, async (req, res) => { const s = (store.shifts || []).find(x => x.id === String(req.body?.id || '')); if (!s) return res.status(404).json({ error: 'no shift' }); Object.assign(s, req.body?.patch || {}); await saveData(); res.json({ ok: true, shift: shiftPublic(s) }); });
  app.post('/api/_test/set-po', reqMgr, async (req, res) => { const p = findPoAnywhere(String(req.body?.id || '')); if (!p) return res.status(404).json({ error: 'no po' }); Object.assign(p, req.body?.patch || {}); await saveData(); res.json({ success: true, po: p }); });
  // 'fail' makes every save throw until set back to 'ok'.
  app.post('/api/_test/linxup-prune', reqMgr, async (req, res) => { try { res.json(await linxup.prune(req.body?.now ? Number(req.body.now) : Date.now())); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.post('/api/_test/save-mode', reqMgr, (req, res) => { testSaveMode = req.body?.mode === 'fail' ? 'fail' : 'ok'; testSaveSkip = Number(req.body?.after || 0); testSaveFailLeft = req.body?.count ? Number(req.body.count) : null; testSaveDelayMs = Math.max(0, Number(req.body?.delayMs || 0)); res.json({ mode: testSaveMode, after: testSaveSkip, count: testSaveFailLeft, delayMs: testSaveDelayMs }); });
  app.get('/api/_test/today', (req, res) => res.json({ tz: OPERATING_TZ, today: todayStrAt(req.query.at ? new Date(String(req.query.at)) : new Date()) }));
  app.get('/api/_test/async-throw', async (req, res) => { throw new Error('test: async throw'); });
  app.get('/api/_test/async-reject', (req, res) => Promise.reject(new Error('test: rejected promise')));
  app.get('/api/_test/sync-throw', (req, res) => { throw new Error('test: sync throw'); });
}
app.get('/logo.png', (req, res) => res.sendFile(path.join(__dirname, 'public', 'logo.png')));
// Browsers ask for this on every first visit; without it each page logged a 404.
app.get('/favicon.ico', (req, res) => res.type('png').sendFile(path.join(__dirname, 'public', 'logo.png')));

// ── PASSWORDS ────────────────────────────────────────────────────────────────
// scrypt (Node built-in, no dependency). Stored form: scrypt$<salt>$<hash>.
// Rows written before this existed hold plaintext; verifyPassword accepts
// them ONCE and the login handler immediately rewrites the row hashed, so
// every account migrates on its next successful login with no reset.
function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function verifyPassword(plain, stored) {
  if (!stored) return { ok: false, needsRehash: false };
  if (String(stored).startsWith('scrypt$')) {
    const [, saltHex, hashHex] = String(stored).split('$');
    try {
      const salt = Buffer.from(saltHex, 'hex');
      const expected = Buffer.from(hashHex, 'hex');
      const actual = crypto.scryptSync(String(plain), salt, expected.length, { N: 16384, r: 8, p: 1 });
      return { ok: actual.length === expected.length && crypto.timingSafeEqual(actual, expected), needsRehash: false };
    } catch { return { ok: false, needsRehash: false }; }
  }
  // Legacy plaintext row: constant-time compare, then rehash on success.
  const a = Buffer.from(String(plain)), b = Buffer.from(String(stored));
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { ok, needsRehash: ok };
}

// ── LOGIN RATE LIMIT ─────────────────────────────────────────────────────────
// In-memory, per username and per source address. Enough to stop password
// guessing against a five-driver company; a distributed limiter would need
// shared state this single-process app does not have.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_USER = 8;
const LOGIN_MAX_PER_IP = 40;
const loginFailures = new Map();   // key -> [timestamps]
function loginKeyFailures(key) {
  const now = Date.now();
  const arr = (loginFailures.get(key) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  loginFailures.set(key, arr);
  return arr;
}
function loginBlocked(ip, user) {
  return loginKeyFailures('u:' + user).length >= LOGIN_MAX_PER_USER || loginKeyFailures('ip:' + ip).length >= LOGIN_MAX_PER_IP;
}
function loginFailed(ip, user) {
  loginKeyFailures('u:' + user).push(Date.now());
  loginKeyFailures('ip:' + ip).push(Date.now());
}
function loginSucceeded(user) { loginFailures.delete('u:' + user); }
setInterval(() => { for (const k of loginFailures.keys()) loginKeyFailures(k); }, LOGIN_WINDOW_MS).unref();

function isPublishedPassword(pw) { return PUBLISHED_PASSWORDS.has(String(pw)); }
// Logins known to still open with a published default (checked at boot and
// kept current as people sign in and change). Shown to the office.
const accountsOnDefaultPassword = new Set();
// One way into a session, for every login path: a new session id (a cookie
// planted before sign-in is worthless after it), the moment of sign-in (what
// revocation compares against), and the default-password hold.
function signIn(req, res, user, passwordUsed, opts = {}) {
  const onDefault = isPublishedPassword(passwordUsed);
  if (onDefault) accountsOnDefaultPassword.add(user.username); else accountsOnDefaultPassword.delete(user.username);
  // A published default opens nothing in production — not even the
  // change-password page. The account waits for its set-up password.
  if (onDefault && FORCE_PASSWORD_CHANGE) {
    console.warn(`[LOGIN] REFUSED: "${user.username}" used a published default password — the login is not set up`);
    loginFailed(req.ip || req.socket?.remoteAddress || '', user.username);
    return res.redirect('/login?error=setup');
  }
  const hold = !!opts.mustChange && FORCE_PASSWORD_CHANGE;
  req.session.regenerate((err) => {
    if (err) { noteDbFailure(err); console.error('[LOGIN] session could not be created:', err.message); return res.redirect('/login?error=db'); }
    req.session.user = { ...user, loginAt: Date.now(), ...(hold ? { mustChangePassword: true } : {}) };
    req.session.save((err2) => {
      if (err2) { noteDbFailure(err2); console.error('[LOGIN] session could not be saved:', err2.message); return res.redirect('/login?error=db'); }
      if (hold) console.warn(`[LOGIN] "${user.username}" signed in with a temporary password — held on /change-password`);
      res.redirect(hold ? '/change-password' : '/app/');
    });
  });
}

app.get('/login', (req, res) => {
  const ref = String(req.query.ref || '').replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const err = req.query.error === 'setup'
    ? '<p class="err">This login has not been set up yet. Ask the Valley Best administrator for your set-up password.</p>'
    : req.query.error === 'locked'
    ? '<p class="err">Too many sign-in attempts. Wait 15 minutes and try again.</p>'
    : req.query.error === 'db'
    ? `<p class="err">Database unreachable — reference ${ref || 'n/a'}. Your password was not checked; nothing is wrong with it. Try again in a minute.</p>`
    : req.query.error ? '<p class="err">Invalid username or password</p>' : '';
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Valley Best Concrete — Dispatch</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Inter',system-ui,sans-serif;background:linear-gradient(135deg,#0a0e1a 0%,#1a2342 50%,#0a0e1a 100%);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;color:#fff}
.card{background:rgba(255,255,255,.05);backdrop-filter:blur(20px);border-radius:18px;border:1px solid rgba(255,255,255,.1);padding:40px 36px;width:100%;max-width:400px;box-shadow:0 8px 40px rgba(0,0,0,.4)}
.logo-wrap{text-align:center;margin-bottom:24px}
.logo-wrap img{max-width:220px;width:100%;height:auto}
.tagline{font-size:11px;color:rgba(255,255,255,.5);text-align:center;margin-top:10px;letter-spacing:.15em;text-transform:uppercase;font-weight:500}
label{font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:rgba(255,255,255,.55);display:block;margin-bottom:6px;font-weight:600}
input{width:100%;padding:11px 14px;border:1px solid rgba(255,255,255,.12);border-radius:10px;font-size:14px;font-family:inherit;margin-bottom:14px;color:#fff;background:rgba(255,255,255,.05)}
input:focus{outline:none;border-color:#60a8f0;background:rgba(255,255,255,.08)}
input::placeholder{color:rgba(255,255,255,.3)}
button{width:100%;padding:12px;background:linear-gradient(135deg,#3b82f6 0%,#2563eb 100%);color:#fff;border:none;border-radius:10px;font-size:14px;font-weight:600;font-family:inherit;cursor:pointer;margin-top:8px}
button:hover{box-shadow:0 8px 24px rgba(59,130,246,.4)}
.err{color:#fca5a5;font-size:12px;margin-bottom:16px;background:rgba(220,38,38,.12);padding:10px 14px;border-radius:8px;border:1px solid rgba(220,38,38,.3);text-align:center}
.footer{font-size:10px;color:rgba(255,255,255,.3);text-align:center;margin-top:24px}
</style></head><body><div class="card">
  <div class="logo-wrap"><img src="/logo.png" alt="VBC"><div class="tagline">Dispatch System</div></div>
  ${err}
  <form method="POST" action="/login">
    <label>Username</label><input name="username" autocapitalize="none" autocorrect="off" autocomplete="username">
    <label>Password</label><input name="password" type="password" autocomplete="current-password">
    <button type="submit">Sign in</button>
  </form>
  <div class="footer">Authorized access only</div>
</div></body></html>`);
});

app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const cleanName = username?.toLowerCase().trim();
  if (!cleanName || !password) return res.redirect('/login?error=1');
  const ip = req.ip || req.socket?.remoteAddress || '';
  if (loginBlocked(ip, cleanName)) {
    console.warn(`[LOGIN] RATE LIMITED: username="${cleanName}" ip=${ip}`);
    return res.redirect('/login?error=locked');   // a 4xx would not be followed by the browser
  }

  // 1) DB-backed users — the real driver/office login store, written by the
  //    Drivers & Trucks screen.
  if (pg) {
    try {
      const r = await pg.query(
        'SELECT id, company_id, username, password, role, truck_id, display_name, active, must_change FROM users WHERE username = $1',
        [cleanName]
      );
      let dbUser = null;
      for (const row of r.rows) {
        if (!row.active) continue;
        const v = verifyPassword(password, row.password);
        if (!v.ok) continue;
        dbUser = row;
        if (v.needsRehash) {
          await pg.query('UPDATE users SET password = $1 WHERE id = $2', [hashPassword(password), row.id]);
          console.log(`[LOGIN] migrated plaintext password to scrypt for "${row.username}"`);
        }
        break;
      }
      if (dbUser) {
        loginSucceeded(cleanName);
        // A driver's session truckId must be a roster id (that is what
        // load.truckId holds). users.truck_id normally equals the username;
        // if it was ever set to something that is not a roster driver (an
        // old screen let it hold a vehicle id), fall back to the username so
        // the driver still sees their own loads.
        let sessTruckId = dbUser.truck_id;
        if (dbUser.role === 'driver' && !rosterDriver(sessTruckId)) sessTruckId = dbUser.username;
        console.log(`[LOGIN] SUCCESS (db): username="${dbUser.username}", role="${dbUser.role}"`);
        return signIn(req, res, {
          username:    dbUser.username,
          role:        dbUser.role,
          truckId:     sessTruckId,
          displayName: dbUser.display_name || dbUser.username,
        }, password, { mustChange: !!dbUser.must_change });
      }
      // The users table answered and did not accept this login. That is the
      // final word: it must NOT fall through to the hardcoded legacy map,
      // otherwise a changed password or a deactivated account would still be
      // openable with the original seed password.
      console.log(`[LOGIN] FAILED (db): username="${cleanName}"`);
      loginFailed(ip, cleanName);
      return res.redirect('/login?error=1');
    } catch (e) {
      // The database could not be asked. Say so — never "wrong password", and
      // never a fallback login: with Postgres configured there is no other
      // source of truth for who may sign in.
      console.error('[LOGIN] DB lookup error:', e.message);
      noteDbFailure(e);
      const ref = 'E' + Date.now().toString(36).slice(-6).toUpperCase();
      recentErrors.unshift({ ref, at: new Date().toISOString(), method: 'POST', path: '/login', role: 'anonymous', kind: 'database', message: String(e.message || e).slice(0, 300), where: 'login: users lookup' });
      if (recentErrors.length > 10) recentErrors.length = 10;
      return res.redirect('/login?error=db&ref=' + ref);
    }
  }

  // 2) No database (dev / file mode only): drivers created on the Drivers &
  //    Trucks screen keep a scrypt-hashed login inside the store, so a driver
  //    added there can sign in exactly as they would with Postgres.
  //    A seed login whose password was changed on /change-password is kept
  //    here too (selfChanged), and that is then the final word for it: the
  //    seed password below no longer opens the account.
  const fl = (store.fileLogins || {})[cleanName];
  const seedUser = USERS[cleanName];
  if (fl && fl.selfChanged && seedUser) {
    if (!verifyPassword(password, fl.password).ok || (seedUser.role === 'driver' && rosterDriver(cleanName)?.active === false)) {
      console.log(`[LOGIN] FAILED (file mode): username="${cleanName}"`);
      loginFailed(ip, cleanName);
      return res.redirect('/login?error=1');
    }
    loginSucceeded(cleanName);
    console.log(`[LOGIN] SUCCESS (file mode): username="${cleanName}", role="${seedUser.role}"`);
    return signIn(req, res, { username: cleanName, role: seedUser.role, truckId: seedUser.truckId, displayName: seedUser.displayName || cleanName }, password, { mustChange: !!fl.mustChange });
  }
  if (fl && rosterDriver(cleanName)?.active !== false && verifyPassword(password, fl.password).ok) {
    loginSucceeded(cleanName);
    console.log(`[LOGIN] SUCCESS (file mode): username="${cleanName}", role="driver"`);
    return signIn(req, res, { username: cleanName, role: 'driver', truckId: cleanName, displayName: rosterDriver(cleanName)?.name || cleanName }, password, { mustChange: !!fl.mustChange });
  }

  // 3) Legacy fallback: hardcoded VBT users (dev / no-database mode only).
  const u = USERS[cleanName];
  if (!u || !verifyPassword(password, u.password).ok) {
    console.log(`[LOGIN] FAILED: username="${cleanName}"`);
    loginFailed(ip, cleanName);
    return res.redirect('/login?error=1');
  }
  loginSucceeded(cleanName);
  console.log(`[LOGIN] SUCCESS (legacy): username="${cleanName}", role="${u.role}"`);
  signIn(req, res, {
    username:    cleanName,
    role:        u.role,
    truckId:     u.truckId,
    displayName: u.displayName || (cleanName.charAt(0).toUpperCase() + cleanName.slice(1)),
  }, password, { mustChange: true });   // file mode: a seed login's <NAME>_PASS is a set-up password until the person changes it
});

// ── PASSWORD CHANGE ──────────────────────────────────────────────────────────
// Anyone signed in can change their own password here. A session that signed
// in with a published default is held on this page (SESSION GUARD) until it
// has: the seed passwords are in the source and were in the README, and an
// office login opens pricing, approvals and the QuickBooks connection.
const PASSWORD_MIN = 8;
function newPasswordProblem(username, next, confirm) {
  const pw = String(next || '');
  if (pw.length < PASSWORD_MIN) return `The new password needs at least ${PASSWORD_MIN} characters.`;
  if (pw.length > 200) return 'The new password is too long.';
  if (pw !== String(confirm ?? pw)) return 'The two new passwords are not the same.';
  if (isPublishedPassword(pw)) return 'That password is one of the published defaults. Choose another.';
  if (pw.toLowerCase().includes(String(username).toLowerCase())) return 'The new password must not contain your username.';
  return '';
}
// Where this user's password lives, and how to replace it.
async function passwordRecord(username) {
  if (pg) {
    const r = await pg.query('SELECT id, password, active FROM users WHERE company_id = $1 AND username = $2', [DEFAULT_COMPANY_ID, username]);
    const row = r.rows[0];
    if (!row || !row.active) return null;
    return { hash: row.password, write: (h) => pg.query('UPDATE users SET password = $1, must_change = false WHERE id = $2', [h, row.id]).then(() => false) };
  }
  // File mode (dev only). A seed login opens with its seed password until it
  // has been changed here; an office-set driver login is in fileLogins.
  const fl = (store.fileLogins || {})[username];
  const seed = USERS[username];
  const own = fl && (fl.selfChanged || !seed);
  const hash = own ? fl.password : seed ? seed.password : null;
  if (!hash) return null;
  return { hash, alsoAccept: !own && fl ? fl.password : null, write: async (h) => {
    if (!store.fileLogins) store.fileLogins = {};
    store.fileLogins[username] = { ...(store.fileLogins[username] || {}), password: h, selfChanged: !!seed, mustChange: false, changedAt: new Date().toISOString() };
    return true;   // the store changed: the caller saves
  } };
}
function changePasswordPage(req, msg) {
  const u = req.session.user;
  const forced = !!u.mustChangePassword;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Change password — VBT Dispatch</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:linear-gradient(135deg,#0a0e1a 0%,#1a2342 50%,#0a0e1a 100%);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;color:#fff}
.card{background:rgba(255,255,255,.05);border-radius:18px;border:1px solid rgba(255,255,255,.1);padding:36px 32px;width:100%;max-width:420px;box-shadow:0 8px 40px rgba(0,0,0,.4)}
h1{font-size:19px;margin-bottom:8px}
p.lead{font-size:13px;line-height:1.5;color:rgba(255,255,255,.7);margin-bottom:20px}
label{font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:rgba(255,255,255,.55);display:block;margin-bottom:6px;font-weight:600}
input{width:100%;padding:12px 14px;border:1px solid rgba(255,255,255,.12);border-radius:10px;font-size:16px;font-family:inherit;margin-bottom:14px;color:#fff;background:rgba(255,255,255,.05)}
input:focus{outline:none;border-color:#60a8f0;background:rgba(255,255,255,.08)}
button{width:100%;padding:13px;background:#2563eb;color:#fff;border:none;border-radius:10px;font-size:15px;font-weight:600;font-family:inherit;cursor:pointer;margin-top:6px}
.err{color:#fca5a5;font-size:13px;margin-bottom:16px;background:rgba(220,38,38,.12);padding:10px 14px;border-radius:8px;border:1px solid rgba(220,38,38,.3)}
.links{font-size:12px;text-align:center;margin-top:18px}.links a{color:rgba(255,255,255,.6)}
</style></head><body><div class="card">
  <h1>${forced ? 'Choose a new password' : 'Change password'}</h1>
  <p class="lead">${forced
    ? `You signed in as <b>${esc(u.username)}</b> with the password this account was set up with. That password is not private, so it has to be replaced before you continue. This takes one minute and nothing else changes.`
    : `Signed in as <b>${esc(u.username)}</b>. Your other devices will be signed out.`}</p>
  ${msg ? `<p class="err">${esc(msg)}</p>` : ''}
  <form method="POST" action="/api/account/password">
    <label>Current password</label><input name="current" type="password" autocomplete="current-password" required>
    <label>New password (at least ${PASSWORD_MIN} characters)</label><input name="next" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN}" required>
    <label>New password again</label><input name="confirm" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN}" required>
    <button type="submit">Save new password</button>
  </form>
  <div class="links">${forced ? '<a href="/logout">Sign out</a>' : '<a href="/app/">Back to the app</a>'}</div>
</div></body></html>`;
}
const PW_MESSAGES = {
  current: 'The current password is not right.',
  locked: 'Too many attempts. Wait 15 minutes and try again.',
  db: 'The database could not be reached. Nothing changed; try again in a minute.',
  none: 'This login has no password on record here. Ask the office to reset it on Drivers & Trucks.',
};
app.get('/change-password', reqAuth, (req, res) => {
  const code = String(req.query.error || '');
  res.send(changePasswordPage(req, PW_MESSAGES[code] || (code === 'new' ? String(req.query.msg || '').slice(0, 200) : '')));
});
// Under /api so it takes the write lock like every other change (in file mode
// the password lives in the store). Answers JSON to a JSON caller and a
// redirect to the form.
app.post('/api/account/password', reqAuth, async (req, res) => {
  const u = req.session.user;
  const uname = String(u.username || '').toLowerCase();
  const wantsJson = req.is('application/json');
  const fail = (status, code, message) => wantsJson
    ? res.status(status).json({ error: code === 'new' ? 'new_password_refused' : 'password_' + code, message })
    : res.redirect('/change-password?error=' + code + (code === 'new' ? '&msg=' + encodeURIComponent(message) : ''));
  const ip = req.ip || req.socket?.remoteAddress || '';
  if (loginBlocked(ip, 'pw:' + uname)) return fail(429, 'locked', PW_MESSAGES.locked);
  const b = req.body || {};
  let rec;
  try { rec = await passwordRecord(uname); }
  catch (e) { noteDbFailure(e); console.error('[password] lookup failed:', e.message); return fail(503, 'db', PW_MESSAGES.db); }
  if (!rec) return fail(409, 'none', PW_MESSAGES.none);
  const currentOk = verifyPassword(String(b.current || ''), rec.hash).ok || (rec.alsoAccept && verifyPassword(String(b.current || ''), rec.alsoAccept).ok);
  if (!currentOk) { loginFailed(ip, 'pw:' + uname); return fail(400, 'current', PW_MESSAGES.current); }
  const problem = newPasswordProblem(uname, b.next, wantsJson && b.confirm === undefined ? b.next : b.confirm)
    || (String(b.next) === String(b.current) ? 'The new password must be different from the current one.' : '');
  if (problem) return fail(400, 'new', problem);
  let storeChanged;
  try { storeChanged = await rec.write(hashPassword(String(b.next))); }
  catch (e) { noteDbFailure(e); console.error('[password] write failed:', e.message); return fail(503, 'db', PW_MESSAGES.db); }
  logAction(u, 'changed-own-password', uname, { forced: !!u.mustChangePassword });
  // File mode: the password is in the store, and a refused save rolls it back
  // (the error middleware answers 503). With Postgres the row is already
  // written; the audit line rides with this save.
  if (storeChanged) await saveData();
  else await saveData().catch(e => console.error('[password] audit line not saved:', e.message));
  loginSucceeded('pw:' + uname);
  delete req.session.user.mustChangePassword;
  await revokeUserSessions(uname, req);
  accountsOnDefaultPassword.delete(uname);
  console.log(`[password] "${uname}" changed their own password`);
  req.session.save(() => wantsJson ? res.json({ ok: true }) : res.redirect('/app/'));
});

app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/login'); });

// ── STATIC + PROTECTED APP SHELL ─────────────────────────────────────────────
// These three serve the actual application. Without them the site answers
// "Cannot GET /" — Express has no route for the root and never serves
// public/index.html. They sat next to the Stripe routes and were lost when
// those were removed by line range.
app.use('/app', reqAuth, express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.get(['/app', '/app/'], reqAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/', (req, res) => res.redirect(req.session?.user ? '/app/' : '/login'));

// ── ACCOUNT PROVISIONING (admin) ─────────────────────────────────────────────
// Who can sign in, and how each login stands: not set up (published default —
// locked in production), temporary (a password someone else set; replaced at
// the next sign-in), or set (a password the person chose). Never a password.
async function loginStates() {
  const out = [];
  if (pg) {
    const r = await pg.query('SELECT username, role, display_name, active, must_change FROM users WHERE company_id = $1 ORDER BY role, username', [DEFAULT_COMPANY_ID]);
    for (const row of r.rows) out.push({ username: row.username, role: row.role, displayName: row.display_name || row.username, active: !!row.active,
      state: !row.active ? 'disabled' : accountsOnDefaultPassword.has(row.username) ? 'not-set-up' : row.must_change ? 'temporary' : 'set' });
  } else {
    const names = new Set([...Object.keys(USERS), ...Object.keys(store.fileLogins || {})]);
    for (const uname of [...names].sort()) { const fl = (store.fileLogins || {})[uname] || null, seed = USERS[uname];
      out.push({ username: uname, role: seed ? seed.role : 'driver', displayName: seed ? seed.displayName : (rosterDriver(uname)?.name || uname), active: !(rosterDriver(uname) && rosterDriver(uname).active === false),
        state: accountsOnDefaultPassword.has(uname) ? 'not-set-up' : (fl ? fl.mustChange : !!seed) ? 'temporary' : 'set' }); }
  }
  return out;
}
app.get('/api/admin/logins', reqAdmin, async (req, res) => {
  const logins = await loginStates();
  res.json({ enforced: FORCE_PASSWORD_CHANGE, logins, notSetUp: logins.filter(l => l.state === 'not-set-up').map(l => l.username), temporary: logins.filter(l => l.state === 'temporary').map(l => l.username) });
});
// Reset a login: a random temporary password, shown ONCE to the admin to hand
// to the person. Their sessions end; they choose their own at the next
// sign-in. This is the only way a password is issued for someone else.
app.post('/api/admin/logins/:username/reset', reqAdmin, async (req, res) => {
  const uname = String(req.params.username || '').toLowerCase().trim();
  const temp = crypto.randomBytes(9).toString('base64url');
  let found = false;
  if (pg) {
    const r = await pg.query('UPDATE users SET password = $1, must_change = true WHERE company_id = $2 AND username = $3 AND active = true', [hashPassword(temp), DEFAULT_COMPANY_ID, uname]);
    found = r.rowCount > 0;
  } else if (USERS[uname] || (store.fileLogins || {})[uname]) {
    if (!store.fileLogins) store.fileLogins = {};
    store.fileLogins[uname] = { ...(store.fileLogins[uname] || {}), password: hashPassword(temp), mustChange: true, selfChanged: !!USERS[uname], resetAt: new Date().toISOString() };
    found = true;
  }
  if (!found) return res.status(404).json({ error: 'No active login with that username' });
  accountsOnDefaultPassword.delete(uname);
  logAction(req.session.user, 'reset-login', uname, { by: req.session.user.username });   // never the password
  await saveData();
  await revokeUserSessions(uname);
  res.json({ success: true, username: uname, temporaryPassword: temp, note: 'Shown once. The person must choose their own password at the next sign-in; all their sessions were ended.' });
});

// ── API: WHO AM I ────────────────────────────────────────────────────────────
app.get('/api/me', reqAuth, (req, res) => {
  const u = req.session.user;
  console.log(`[/api/me] username="${u.username}", role="${u.role}"`);
  res.json({
    username:    u.username,
    role:        u.role,
    truckId:     u.truckId,
    displayName: u.displayName || u.username,
    // Office only: logins that still open with a published default password.
    ...(FORCE_PASSWORD_CHANGE && (u.role === 'admin' || u.role === 'manager') && accountsOnDefaultPassword.size ? { accountsOnDefaultPassword: [...accountsOnDefaultPassword].sort() } : {}),
  });
});

// ── API: SUBSCRIPTION STATUS ─────────────────────────────────────────────────
// ── API: PHOTO UPLOAD (Supabase Storage) ────────────────────────────────────
// Body: { kind: 'ticket' | 'signature', loadId, dataUrl }
// Returns: { url } — the load record then stores this URL instead of base64
app.post('/api/upload-photo', reqAuth, async (req, res) => {
  if (!supabaseEnabled) {
    return res.status(503).json({ error: 'Photo upload service not configured', fallback: true });
  }
  const { kind, loadId, dataUrl } = req.body;
  if (!kind || !dataUrl) return res.status(400).json({ error: 'kind and dataUrl required' });
  if (!['ticket', 'signature'].includes(kind)) return res.status(400).json({ error: 'Invalid kind' });

  // Driver auth: must own the load they're uploading for
  if (req.session.user.role === 'driver') {
    const l = store.loads.find(x => x.id === loadId);
    if (!l) return res.status(404).json({ error: 'Load not found' });
    if (l.truckId !== req.session.user.truckId) return res.status(403).json({ error: 'Not your load' });
    if (l.locked) return res.status(403).json({ error: 'Load is locked' });
  }

  try {
    const url = await uploadPhoto(kind, dataUrl, loadId);
    console.log(`[upload-photo] ${kind} for ${loadId} → ${url}`);
    res.json({ success: true, url });
  } catch (e) {
    console.error('[upload-photo] failed:', e.message);
    res.status(500).json({ error: 'Upload failed: ' + e.message });
  }
});

// ── API: DRIVER LOCATION ─────────────────────────────────────────────────────
// Last-known position per driver, sent by the driver app in the background.
// Only the latest point is kept (no track history — that is ELD territory and
// deliberately not built here), so the store stays small. Throttled to one
// accepted point per driver per 20s; more frequent posts are acknowledged
// and dropped.
const LOCATION_MIN_INTERVAL_MS = 20 * 1000;
app.post('/api/driver-location', reqAuth, async (req, res) => {
  const u = req.session.user;
  if (u.role !== 'driver') return res.status(403).json({ error: 'Driver only' });
  const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
  const accuracy = req.body?.accuracy == null ? null : Number(req.body.accuracy);
  if (!isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'lat/lng out of range' });
  }
  if (accuracy != null && (!isFinite(accuracy) || accuracy < 0 || accuracy > 100000)) {
    return res.status(400).json({ error: 'accuracy out of range' });
  }
  if (!store.driverLocations) store.driverLocations = {};
  const prev = store.driverLocations[u.truckId];
  const now = Date.now();
  if (prev && now - Date.parse(prev.at) < LOCATION_MIN_INTERVAL_MS) {
    return res.status(202).json({ accepted: false, reason: 'throttled' });
  }
  // The load and trip this point belongs to come from the driver's own
  // workday records — never from the request body. A driver without an
  // open trip gets a last-known position only, no history row.
  const active = activeTripForDriver(u);
  const point = {
    driverId: u.truckId, lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6,
    accuracy: accuracy == null ? null : Math.round(accuracy), at: new Date(now).toISOString(),
    loadId: active ? active.load.id : null,
  };
  store.driverLocations[u.truckId] = point;
  if (active) recordLocationHistory(point, active);
  // The office reads positions from memory. Persisting the whole store for
  // every ping would write megabytes to Postgres every few seconds across
  // five trucks, so location-only changes are flushed at most every 5 min
  // (any other save carries them along anyway).
  if (now - lastLocationFlush > 5 * 60 * 1000) { lastLocationFlush = now; await saveData({ rotatePrev: false }); }
  res.json({ accepted: true });
});
let lastLocationFlush = 0;

// The driver's open trip, if any: a load they are working today whose
// current trip has started and not completed, OR a load between trips (the
// last trip completed, more loads still to run) — that return leg belongs
// to the trip just delivered. Returns null when the driver is not mid-work,
// so idle GPS activity is never recorded.
function activeTripForDriver(u) {
  for (const l of driverWorkdayLoads(u)) {
    const trips = l.trips || [];
    if (!trips.length || l.approvalStatus === 'submitted') continue;
    const idx = activeTripIdx(l);
    const t = trips[idx];
    if (t && t.timestamps?.start && !t.timestamps?.completed) return { load: l, tripNumber: t.tripNum || idx + 1 };
    if (!t && idx > 0 && (l.loadsDelivered || 0) < (l.loadsAssigned || 0)) {
      const prev = trips[idx - 1];
      return { load: l, tripNumber: prev.tripNum || idx };   // returning: attribute to the trip just completed
    }
  }
  return null;
}

// Fire-and-forget insert. The driver's request must never wait on, or fail
// because of, the history table: the last-known position is already in
// memory, and a lost history row is logged, not surfaced to the phone.
function recordLocationHistory(point, active) {
  if (!pg) return;
  pg.query(
    `INSERT INTO driver_locations (driver_id, load_id, trip_number, lat, lng, accuracy, at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [point.driverId, active.load.id, active.tripNumber, point.lat, point.lng, point.accuracy, point.at]
  ).catch(e => console.error('[driver_locations] insert failed:', e.message));
}

// Retention: rows older than DRIVER_LOCATION_RETENTION_DAYS (default 180)
// are removed at boot and once a day. Nothing else ever deletes history.
const DRIVER_LOCATION_RETENTION_DAYS = Math.max(1, parseInt(process.env.DRIVER_LOCATION_RETENTION_DAYS || '180', 10) || 180);
async function pruneLocationHistory() {
  if (!pg) return 0;
  try {
    const r = await pg.query(`DELETE FROM driver_locations WHERE at < now() - ($1 || ' days')::interval`, [String(DRIVER_LOCATION_RETENTION_DAYS)]);
    if (r.rowCount) console.log(`[driver_locations] pruned ${r.rowCount} row(s) older than ${DRIVER_LOCATION_RETENTION_DAYS} days`);
    return r.rowCount;
  } catch (e) { console.error('[driver_locations] prune failed:', e.message); return 0; }
}

// Office read of a load's GPS trail (for the map's route line later).
app.get('/api/loads/:id/track', reqMgr, async (req, res) => {
  if (!pg) return res.json({ loadId: req.params.id, points: [], note: 'history requires Postgres' });
  const r = await pg.query(
    `SELECT id, driver_id AS "driverId", trip_number AS "tripNumber", lat, lng, accuracy, at
       FROM driver_locations WHERE load_id = $1 ORDER BY at ASC LIMIT 5000`, [req.params.id]);
  res.json({ loadId: req.params.id, points: r.rows });
});

// Office view: where each driver was last seen.
app.get('/api/driver-locations', reqMgr, (req, res) => {
  const rows = Object.values(store.driverLocations || {}).map(loc => {
    const d = rosterDriver(loc.driverId);
    return { ...loc, driverName: d ? d.name : loc.driverId, ageSeconds: Math.max(0, Math.round((Date.now() - Date.parse(loc.at)) / 1000)) };
  });
  res.json({ locations: rows });
});

// ── FLEET LIVE STATUS ────────────────────────────────────────────────────────
// One row per active driver for the manager's fleet map. Everything here is
// DERIVED from records the app already keeps — the roster, the vehicle, the
// driver's workday loads, the current trip's stamps and the last GPS point.
// There is no separate status store: the display status is a pure function
// of those inputs (fleetWorkflowStatus), and "live" is a pure function of
// the GPS age. A point older than FLEET_STALE_MS, or no point at all, is
// reported as Offline with the real timestamp (or null), never as current.
const FLEET_STALE_MS = 5 * 60 * 1000;
const FLEET_STATUS = {
  available:  'Available',
  assigned:   'Assigned',
  toYard:     'Going to Yard',
  atYard:     'At Yard',
  enRoute:    'Loaded / En Route',
  atJobsite:  'At Jobsite',
  returning:  'Returning',
  completed:  'Completed',
  offline:    'Offline',
};

// Which of a driver's loads is "current": one with an unfinished trip first,
// then the first open load with trips still to run.
function fleetCurrentLoad(openLoads) {
  const withOpenTrip = openLoads.find(l => {
    const t = (l.trips || [])[activeTripIdx(l)];
    return t && t.timestamps?.start && !t.timestamps?.completed;
  });
  if (withOpenTrip) return withOpenTrip;
  return openLoads.find(l => (l.loadsDelivered || 0) < (l.loadsAssigned || 0) && l.approvalStatus !== 'submitted') || openLoads[0] || null;
}

// Pure: (current load, its current trip, whether any work remains today,
// whether the driver had any load today) → { key, since }.
function fleetWorkflowStatus({ load, trip, workRemains, hadWorkToday }) {
  if (!load) return { key: hadWorkToday ? 'completed' : 'available', since: null };
  const ts = trip && trip.isoStamps ? trip.isoStamps : {};
  const tstamps = trip && trip.timestamps ? trip.timestamps : {};
  if (tstamps.completed)      return { key: workRemains ? 'returning' : 'completed', since: ts.completed || null };
  if (tstamps.arrivedJobsite) return { key: 'atJobsite', since: ts.arrivedJobsite || null };
  if (tstamps.loadedAt)       return { key: 'enRoute',   since: ts.loadedAt || null };
  if (tstamps.arrivedPickup)  return { key: 'atYard',    since: ts.arrivedPickup || null };
  if (tstamps.start)          return { key: 'toYard',    since: ts.start || null };
  if (load.approvalStatus === 'submitted' || load.allTripsDone) return { key: workRemains ? 'returning' : 'completed', since: load.submittedAt || null };
  return { key: 'assigned', since: null };
}

function fleetLiveRows(now = Date.now()) {
  const today = todayStr();
  const dayLoads = store.loads.filter(l => !l.voided && l.deliveryDate === today);
  const coveredTrucks = new Set();   // linked trucks already shown under a driver
  const rows = (store.drivers || []).filter(d => d.active !== false).map(d => {
    const u = { truckId: d.id };
    const open = driverWorkdayLoads(u);
    const todays = store.loads.filter(l => l.truckId === d.id && !l.voided && l.deliveryDate === today);
    const load = fleetCurrentLoad(open);
    // The previous trip on the current load counts as "just completed" only
    // while no new trip has been started.
    let trip = null;
    if (load) {
      const idx = activeTripIdx(load);
      trip = load.trips[idx] || (idx > 0 ? load.trips[idx - 1] : null);
    }
    const remainingOnLoad = load ? (load.loadsDelivered || 0) < (load.loadsAssigned || 0) && load.approvalStatus !== 'submitted' : false;
    const otherOpen = load ? open.some(l => l.id !== load.id) : open.length > 0;
    const wf = fleetWorkflowStatus({ load, trip, workRemains: remainingOnLoad || otherOpen, hadWorkToday: todays.length > 0 });

    const po = load ? (store.pos.find(p => p.id === load.poId) || {}) : null;
    const truck = load ? getTruckForLoad(load) : null;
    const shiftRec = openShiftFor(d.id);
    // The truck the driver is actually on: the load's, else the open day's.
    const onTruck = truck || (shiftRec ? (store.trucks || []).find(t => t.id === shiftRec.truckId) || null : null);
    const usual = !onTruck && d.defaultTruckId ? (store.trucks || []).find(t => t.id === d.defaultTruckId) : null;
    const vehicle = onTruck || usual || null;

    // GPS source, always named: Linxup from the truck the driver is on when it
    // is linked and has reported; otherwise the driver's phone. Never merged.
    const tel = onTruck ? truckTelematics(onTruck, load && load.truckUnitId === onTruck.id ? load : null, now, dayLoads) : null;
    const phone = (store.driverLocations || {})[d.id] || null;
    let loc = null;
    if (tel && tel.at) {
      coveredTrucks.add(onTruck.id);
      loc = { lat: tel.lat, lng: tel.lng, accuracy: null, at: tel.at, ageSeconds: tel.ageSeconds, stale: tel.state === 'stale' || tel.state === 'offline', source: 'linxup',
        speed: tel.speed, heading: tel.heading, engineOn: tel.engineOn, address: tel.address, place: tel.place };
    } else if (phone) {
      const ageSeconds = Math.max(0, Math.round((now - Date.parse(phone.at)) / 1000));
      loc = { lat: phone.lat, lng: phone.lng, accuracy: phone.accuracy == null ? null : phone.accuracy, at: phone.at, ageSeconds, stale: ageSeconds * 1000 > FLEET_STALE_MS, source: 'phone' };
    }
    const stale = !loc || loc.stale;
    const live = !stale && d.status !== 'off';
    const trailer = load ? getTrailerForLoad(load) : null;
    const tripNumber = load ? Math.min(activeTripIdx(load) + 1, Math.max(load.loadsAssigned || 1, 1)) : null;
    const tons = load ? loadTons(load) : null;
    const curTicket = trip && trip.ticket ? { number: trip.ticket.number, netTons: trip.ticket.netTons, source: trip.ticket.source, tripNum: trip.tripNum } : null;

    return {
      driverId: d.id,
      driverName: d.name || d.id,
      driverStatus: d.status || 'available',        // roster: available | working | off
      truckUnitId: vehicle ? vehicle.id : null,
      truckNum: vehicle ? vehicle.truckNum : '',
      truckIsAssigned: !!onTruck,                    // false = showing the driver's usual truck
      telematics: tel,                               // Linxup on that truck, or null
      trailerId: trailer ? trailer.id : null,
      trailerNum: trailer ? trailer.number : '',
      shift: (() => { const s = openShiftFor(d.id); if (!s) return null; const sd = shiftDerived(s); return { id: s.id, startAt: s.startAt, truckNum: s.truckNum, trailerNum: s.trailerNum, startOdometer: s.startOdometer, onBreak: sd.openBreak, segment: sd.openSegment ? { id: sd.openSegment.id, customer: sd.openSegment.customer, originName: sd.openSegment.originName, destinationLabel: sd.openSegment.destinationLabel, odStart: sd.openSegment.odStart, timeStart: sd.openSegment.timeStart } : null }; })(),
      status: live ? FLEET_STATUS[wf.key] : FLEET_STATUS.offline,
      statusKey: live ? wf.key : 'offline',
      workflowStatus: FLEET_STATUS[wf.key],          // what the stamps say, regardless of GPS
      workflowKey: wf.key,
      since: wf.since,                               // ISO time the current stage began, or null
      live,
      load: load ? {
        id: load.id, poId: load.poId,
        poNumber: po.poNumber || '', customer: po.customer || '', jobCode: po.jobCode || '',
        address: po.address || '', city: po.city || '',
        material: load.material,
        loadsAssigned: load.loadsAssigned, loadsDelivered: load.loadsDelivered || 0,
        loadNumber: Math.min((load.loadsDelivered || 0) + (trip && trip.timestamps?.completed ? 1 : 1), Math.max(load.loadsAssigned || 1, 1)),
        tripNumber,
        tripStartedAt: (trip && trip.isoStamps && trip.isoStamps.start) || null,
        pickup: resolvePickupYard(load, po, trip),
        // Jobsite from the PO: address always, coordinates only when saved.
        destination: { address: po.address || '', city: po.city || '', geo: geoPublic(po.geo) },
        approvalStatus: load.approvalStatus,
        // Proof so far: the current trip's ticket and the running actual tons.
        currentTicket: curTicket,
        plannedTons: tons.plannedTons, actualTons: tons.actualTons, tickets: tons.tickets, tonsSource: tons.tonsSource,
        freightSegmentId: load.freightSegmentId || null,
      } : null,
      gps: loc,
    };
  });
  // Linked trucks nobody is on today still belong on the map: a truck row.
  (store.trucks || []).filter(t => t.active && t.linxup && t.linxup.trackerId != null && !coveredTrucks.has(t.id)).forEach(t => {
    const tel = truckTelematics(t, null, now, dayLoads);
    if (!tel.at) return;
    const quiet = tel.state === 'offline' || tel.state === 'stale';
    rows.push({
      driverId: 'truck:' + t.id, driverName: '', driverStatus: '', truckUnitId: t.id, truckNum: t.truckNum, truckIsAssigned: true, telematics: tel,
      trailerId: null, trailerNum: '', shift: null,
      status: quiet ? FLEET_STATUS.offline : tel.label, statusKey: quiet ? 'offline' : 'available',
      workflowStatus: 'No driver on this truck today', workflowKey: 'available', since: null, live: !quiet, load: null,
      gps: { lat: tel.lat, lng: tel.lng, accuracy: null, at: tel.at, ageSeconds: tel.ageSeconds, stale: quiet, source: 'linxup', speed: tel.speed, heading: tel.heading, engineOn: tel.engineOn, address: tel.address, place: tel.place },
    });
  });
  return rows;
}

app.get('/api/fleet/live', reqMgr, (req, res) => {
  const rows = fleetLiveRows();
  const version = crypto.createHash('sha1').update(rows.map(r => [r.driverId, r.statusKey, r.since, r.load?.id, r.gps?.at, r.gps?.stale, r.gps?.source, r.telematics?.state,
    r.load?.pickup?.id, r.load?.pickup?.geo?.lat, r.load?.pickup?.geo?.lng, r.load?.destination?.geo?.lat, r.load?.destination?.geo?.lng].join(':')).join('|')).digest('hex').slice(0, 16);
  res.json({
    generatedAt: new Date().toISOString(),
    staleAfterSeconds: FLEET_STALE_MS / 1000,
    version,
    count: rows.length,
    trucks: rows,
  });
});

// ── API: DATA (board, lists, etc.) ──────────────────────────────────────────
app.get('/api/data', reqAuth, async (req, res) => {
  const u = req.session.user;
  // Self-heal stale PO statuses on every fetch (cheap operation, fixes legacy data)
  // A read never saves. The PO status is derived from the loads; a stale one
  // (legacy data) is corrected in memory here so the screen is right, and the
  // correction reaches disk with the next real save — every save writes the
  // whole store. Saving from a GET ran outside the write lock, and a failed
  // save there rolled back a concurrent request's unsaved change (I21).
  if (u.role !== 'driver') {
    const fixed = reconcilePoStatuses();
    if (fixed.length) console.log(`[/api/data] Reconciled ${fixed.length} stale PO status(es) in memory; the next save persists them`);
  }
  // Build "yards" view (just the active vendors with name + location, for the driver yard picker)
  const yards = store.vendors.filter(v => v.active).map(v => ({ id: v.id, name: v.name, location: v.location, address: v.address || '' }));

  if (u.role === 'driver') {
    // Same workday scope as /api/my-dispatch, and no pricing/billing fields.
    const myLoads = driverWorkdayLoads(u).map(driverSafeLoad);
    const myPoIds = new Set(myLoads.map(l => l.poId));
    const myPos = store.pos.filter(p => myPoIds.has(p.id)).map(driverSafePo);
    return res.json({ trucks: driverRoster(), materials: MATERIALS, yards, pos: myPos, loads: myLoads });
  }
  // Manager sees full vendor data
  res.json({
    trucks: driverRoster(),          // legacy contract: the DRIVER dropdown
    fleet:  store.trucks || [],      // the actual vehicles
    trailers: store.trailers || [],  // trailers, independent of trucks
    drivers: store.drivers || [],    // the roster (same list Quick Assign uses)
    materials: MATERIALS,
    yards,
    vendors: store.vendors,
    vendorPrices: store.vendorPrices,
    customers: store.customers || [],
    pos: store.pos,
    loads: store.loads.map(withPickup)
  });
});

// ── API: DRIVER DISPATCH (enriched view for drivers — guided flow) ──────────
app.get('/api/my-dispatch', reqAuth, (req, res) => {
  const u = req.session.user;
  if (u.role !== 'driver') return res.status(403).json({ error: 'Driver only' });

  // === DIAGNOSTIC LOGGING ===
  console.log(`\n[my-dispatch] Driver "${u.username}" requested loads`);
  console.log(`[my-dispatch] Logged-in driver user ID: "${u.username}"`);
  console.log(`[my-dispatch] Logged-in driver truckId: "${u.truckId}"`);
  console.log(`[my-dispatch] Total loads in store: ${store.loads.length}`);

  // Show all loads' truckIds so we can see what's actually saved
  const truckIdSummary = {};
  store.loads.forEach(l => {
    const key = l.truckId || '(unassigned)';
    truckIdSummary[key] = (truckIdSummary[key] || 0) + 1;
  });
  console.log(`[my-dispatch] Loads grouped by truckId:`, JSON.stringify(truckIdSummary));

  // Check exact match
  const exactMatch = store.loads.filter(l => l.truckId === u.truckId);
  console.log(`[my-dispatch] Loads with EXACT truckId match: ${exactMatch.length}`);

  // Drivers see only their CURRENT WORKDAY — today's loads, plus anything
  // older still open (a load that ran past midnight or was left unfinished
  // must not silently vanish on the driver). Never future work.
  const myLoads = driverWorkdayLoads(u);

  console.log(`[my-dispatch] Loads after filtering (not voided, not completed, not approved): ${myLoads.length}`);

  // Show why loads were filtered out (if any)
  if (exactMatch.length > 0 && myLoads.length === 0) {
    console.log(`[my-dispatch] WARNING: ${exactMatch.length} loads matched truckId but were filtered out:`);
    exactMatch.forEach(l => {
      console.log(`  - ${l.id}: voided=${l.voided}, status="${l.status}", approvalStatus="${l.approvalStatus}"`);
    });
  }
  myLoads.forEach(l => {
    console.log(`[my-dispatch] Returning: ${l.id} (${l.material}, ${l.loadsAssigned} loads, status=${l.status}, approvalStatus=${l.approvalStatus})`);
  });

  const enriched = myLoads.map(l => {
    const po = store.pos.find(p => p.id === l.poId) || {};
    // Resolve against the CURRENT trip so a per-trip yard change is reflected
    const curTrip = (Array.isArray(l.trips) && l.trips.length) ? l.trips[activeTripIdx(l)] : null;
    const pickup  = resolvePickupYard(l, po, curTrip);
    const truck   = getTruckForLoad(l);
    const trailer = getTrailerForLoad(l);
    const tons    = loadTons(l);
    return {
      loadId: l.id,
      truckId:    l.truckUnitId || null,
      truckLabel: truck ? (truck.truckNum || truck.label || '') : '',
      truckType:  truck ? (truck.type || '') : '',
      trailerId:    trailer ? trailer.id : null,
      trailerLabel: trailer ? trailer.number : '',
      // Per-trip pickup history so the driver can see where each haul went,
      // with the ticket confirmed at Loaded (photo as a URL, or inline only
      // when the upload service was unavailable).
      trips: (l.trips || []).map(t => ({
        tripNum: t.tripNum,
        timestamps: t.timestamps || {},
        yardId: t.actualYardId || pickup.id,
        yardName: t.actualYardName || (store.vendors.find(v => v.id === (t.actualYardId || pickup.id)) || {}).name || pickup.name,
        ticket: t.ticket ? { source: t.ticket.source, number: t.ticket.number, netTons: t.ticket.netTons, photoUrl: t.ticket.photoUrl || '', photo: t.ticket.photo || '', entry: t.ticket.entry } : null,
      })),
      tons: { plannedTons: tons.plannedTons, actualTons: tons.actualTons, tickets: tons.tickets, tonsSource: tons.tonsSource },
      photoUploadAvailable: supabaseEnabled,
      poNumber: po.poNumber || '—',
      customer: po.customer || '',
      jobName: po.job || po.customer || '',
      jobCode: po.jobCode || '',
      // Pickup comes from the load assignment, never the PO's free-text label.
      pickupLocation:  pickup.name,
      pickupYardId:    pickup.id,
      pickupIsInternal: pickup.isInternal,
      pickupIsActual:  pickup.isActual,
      plannedVendorId: pickup.id,
      deliveryLocation: po.address || po.city || '',
      city: po.city || '',
      material: l.material,
      loadsAssigned: l.loadsAssigned,
      loadsDelivered: l.loadsDelivered,
      tripsCompleted: completedTripCount(l),   // what "Stop early" will submit: the completed trips, never a typed number
      notes: po.notes || '',
      order: schedule.forDriver(l),   // the shared job: lots, superintendent, what is still owed
      officeNumber: l.officeNumber || '',
      deliveryDate: l.deliveryDate,
      timestamps: l.timestamps || {},
      pod: l.pod || {},
      ticketImage:    l.ticketImage    || '',
      ticketImageUrl: l.ticketImageUrl || '',
      ticketImageAt:  l.ticketImageAt  || '',
      isPartial:      !!l.isPartial,
      approvalStatus: l.approvalStatus,
      rejectReason: l.rejectReason || '',
      moveHistory:  l.moveHistory || [],
      originalScheduledDate: l.originalScheduledDate || l.deliveryDate,
    };
  });
  // Unfinished loads from earlier days: named, never served as today's work.
  const earlierOpen = driverEarlierOpenLoads(u).map(l => { const po = store.pos.find(p => p.id === l.poId) || {}; return { loadId: l.id, date: l.deliveryDate, poNumber: po.poNumber || '', customer: po.customer || '', loadsDelivered: l.loadsDelivered || 0, loadsAssigned: l.loadsAssigned }; });
  res.json({ loads: enriched, today: todayStr(), earlierOpen });
});

// ── API: CREATE PO ──────────────────────────────────────────────────────────
// ── PO NUMBERS ───────────────────────────────────────────────────────────────
// The customer is the reusable record; the PO number identifies ONE order and
// must be unique across active and archived POs. Same customer, same jobsite,
// same date with different PO numbers is normal.
function poNumberKey(n) { return String(n || '').trim().toLowerCase(); }
function findPoByNumber(n, excludeId) {
  const k = poNumberKey(n); if (!k) return null;
  const all = [...store.pos, ...(store.archive || []).flatMap(b => b.pos || [])];
  return all.find(p => p.id !== excludeId && poNumberKey(p.poNumber) === k) || null;
}
function duplicatePoMessage(n) { return `PO #${String(n).trim()} already exists. Please enter a different PO number.`; }

// Live check for the PO form: does this number already belong to an order?
app.get('/api/pos/check-number', reqMgr, (req, res) => {
  const n = String(req.query.poNumber || '').trim();
  if (!n) return res.json({ poNumber: '', exists: false });
  const hit = findPoByNumber(n, req.query.excludeId || null);
  res.json({ poNumber: n, exists: !!hit, poId: hit?.id || null, customer: hit?.customer || '', deliveryDate: hit?.deliveryDate || '', message: hit ? duplicatePoMessage(n) : '' });
});

// Jobsites a customer has been delivered to before (active + archived POs),
// so a dispatcher picks an existing address instead of retyping it. Saved
// coordinates ride along so a new PO for the same site can inherit them.
// One jobsite = one address in one city. Case, doubled spaces and a trailing
// period or comma are the same site ("400 Ridge Rd." is "400 Ridge Rd");
// "Road" and "Rd" are not guessed to be. Display only — no record is merged.
function jobsiteKey(address, city) {
  const n = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').replace(/[\s.,#]+$/, '').trim();
  return `${n(address)}|${n(city)}`;
}
// The pin a site should carry: a confirmed one over an unconfirmed one, and
// among equals the one set most recently (a correction wins over a copy).
function bestJobsitePin(poList) {
  let best = null;
  for (const p of poList) {
    const g = p.geo; if (!g || !validLatLng(g.lat, g.lng)) continue;
    if (!best || (!!g.confirmed && !best.geo.confirmed) || (!!g.confirmed === !!best.geo.confirmed && String(g.setAt || '') > String(best.geo.setAt || ''))) best = { po: p, geo: g };
  }
  return best;
}
app.get('/api/jobsites', reqMgr, (req, res) => {
  const cust = customerKey(req.query.customer || '');
  const all = [...store.pos, ...(store.archive || []).flatMap(b => b.pos || [])]
    .filter(p => !cust || customerKey(p.customer) === cust)
    .filter(p => (p.address || '').trim() || (p.city || '').trim());
  const sites = new Map();
  all.forEach(p => {
    const key = jobsiteKey(p.address, p.city);
    const cur = sites.get(key) || { address: (p.address || '').trim(), city: (p.city || '').trim(), customer: p.customer || '', count: 0, lastUsed: '', lastPoId: null, geo: null, geoPoId: null, pos: [] };
    cur.count++; cur.pos.push(p);
    if ((p.deliveryDate || '') >= cur.lastUsed) { cur.lastUsed = p.deliveryDate || ''; cur.lastPoId = p.id; cur.address = (p.address || '').trim(); cur.city = (p.city || '').trim(); }
    sites.set(key, cur);
  });
  const out = [...sites.values()].map(({ pos: list, ...site }) => { const b = bestJobsitePin(list); return { ...site, geo: b ? geoPublic(b.geo) : null, geoPoId: b ? b.po.id : null }; });
  res.json({ jobsites: out.sort((a, b) => b.lastUsed.localeCompare(a.lastUsed)) });
});

app.post('/api/pos', reqMgr, async (req, res) => {
  try {
  const { po, splits } = req.body;
  console.log(`\n[create-PO] Manager creating PO`);
  console.log(`[create-PO] PO data:`, JSON.stringify(po));
  console.log(`[create-PO] Splits received:`, JSON.stringify(splits));
  if (!po?.customer || !po?.deliveryDate) return res.status(400).json({ error: 'Customer and date required' });

  // If a customerId was supplied, use its canonical name (defends against the
  // client sending stale text). If only a name was supplied, look it up in
  // the master; if it doesn't exist, auto-add it so the master stays in sync.
  if (!Array.isArray(store.customers)) store.customers = [];
  let resolvedCustomer = String(po.customer || '').trim();
  let autoAddedCustomerId = null;   // rolled back with the PO if the save fails
  // The customer is resolved (and, if new, added) only once every check below
  // has passed — a refused PO must not leave a new customer in the master.

  // PO number: unique per order. Blank → next auto number that is not taken.
  let poNumber = String(po.poNumber || '').trim();
  if (poNumber) {
    if (findPoByNumber(poNumber)) return res.status(409).json({ error: duplicatePoMessage(poNumber), poNumber, duplicate: true });
  } else {
    poNumber = nextAutoPoNumber();
  }
  // The yards: a pickup yard is a record VBT owns, never free text or a stale id.
  const yardProblem = yardId => { if (!yardId) return null; const vv = store.vendors.find(v => v.id === yardId); if (!vv) return `Unknown pickup yard "${yardId}"`; if (vv.active === false) return `${vv.name} is inactive — mark it active on Vendors or pick another yard`; return null; };
  { const yp = yardProblem(po.plannedVendorId); if (yp) return res.status(400).json({ error: yp }); }
  for (const sp of (splits || [])) {
    if (sp.truckUnitId && !(store.trucks || []).some(t => t.id === sp.truckUnitId)) return res.status(400).json({ error: `Unknown truck "${sp.truckUnitId}"` });
    if (sp.truckId && !driverRoster().some(d => d.id === sp.truckId)) return res.status(400).json({ error: `Unknown or inactive driver "${sp.truckId}"` });
    if (sp.material && sp.loadsAssigned) { const yp = yardProblem(sp.vendorId); if (yp) return res.status(400).json({ error: yp }); }
    if (sp.material && sp.loadsAssigned && !(Number.isInteger(Number(sp.loadsAssigned)) && Number(sp.loadsAssigned) >= 1)) return res.status(400).json({ error: `Loads for ${sp.material} must be a whole number, 1 or more (got ${sp.loadsAssigned})` });
    if (sp.trailerId) {   // the same refusals as Quick Assign
      const tr = (store.trailers || []).find(x => x.id === sp.trailerId);
      if (!tr) return res.status(400).json({ error: `Unknown trailer "${sp.trailerId}"` });
      if (tr.active === false) return res.status(400).json({ error: `Trailer ${tr.number} is deactivated` });
      if (tr.status === 'maintenance' || tr.status === 'out-of-service') return res.status(400).json({ error: `Trailer ${tr.number} is ${tr.status}` });
    }
  }
  // The same rules as Quick Assign. An off-duty driver or a truck in the shop
  // is refused outright. A conflict with work already on the board that day
  // (a driver mid-haul, a truck on another driver's load, the same truck on
  // two drivers in this PO) is reported and needs `force` to go ahead.
  const conflicts = [];
  const pseudo = [];
  for (const [i, sp] of (splits || []).entries()) {
    if (!sp.material || !sp.loadsAssigned) continue;
    const rd = sp.truckId ? rosterDriver(sp.truckId) : null;
    if (rd && rd.status === 'off') return res.status(400).json({ error: `${rd.name} is marked off today` });
    const tk = sp.truckUnitId ? (store.trucks || []).find(t => t.id === sp.truckUnitId) : null;
    if (tk && refuseHeldTruck(res, tk.id)) return;   // never overridable: not a conflict, a hold
    if (tk && (tk.active === false || tk.status === 'maintenance' || tk.status === 'out-of-service')) return res.status(400).json({ error: `${tk.truckNum} is ${tk.active === false ? 'deactivated' : tk.status}` });
    const probe = { id: `load assignment ${i + 1} of this PO`, poId: '__new__', deliveryDate: po.deliveryDate, truckId: sp.truckId || null, truckUnitId: sp.truckUnitId || null, trailerId: sp.trailerId || null,
                    driverName: (driverRoster().find(d => d.id === sp.truckId) || {}).label || '', trips: [], approvalStatus: 'pending', voided: false };
    const blank = { ...probe, truckId: null, truckUnitId: null, trailerId: null, driverName: '' };
    assignmentConflicts(blank, { driverId: sp.truckId || undefined, truckUnitId: sp.truckUnitId || undefined, trailerId: sp.trailerId || undefined }, { extraLoads: pseudo, skipDriverBusy: true })
      .forEach(c => conflicts.push({ ...c, split: i }));
    pseudo.push(probe);
  }
  if (conflicts.length && req.body.force !== true) {
    console.warn(`[create-PO] assignment conflict refused (409): ${conflicts.map(c => c.message).join(' ')}`);
    return res.status(409).json({ error: conflicts.map(c => c.message).join(' '), code: 'assignment_conflict', conflicts });
  }
  // Every check passed. If a customerId was supplied, use its canonical name
  // (defends against the client sending stale text). If only a name was
  // supplied, look it up in the master; if it doesn't exist, auto-add it so
  // the master stays in sync.
  if (po.customerId) {
    const c = store.customers.find(x => x.id === po.customerId);
    if (c) resolvedCustomer = c.name;
  } else {
    // Doubled spaces are the same customer ("Hilltop  Grading" is Hilltop Grading); the master's spelling wins.
    const normName = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const lc = normName(resolvedCustomer);
    const existing = store.customers.find(x => normName(x.name) === lc);
    if (existing) {
      resolvedCustomer = existing.name;  // canonicalize spelling
    } else if (resolvedCustomer) {
      // Auto-add to the master. Use the address/city from this PO as initial fields.
      const newCust = {
        id: genId('cust', id => (store.customers || []).some(c => c.id === id)),
        name: resolvedCustomer,
        code: '', address: po.address || '', city: po.city || '',
        phone: '', email: '', notes: '',
        active: true, createdAt: new Date().toISOString(),
      };
      store.customers.push(newCust);
      autoAddedCustomerId = newCust.id;
      console.log(`[create-PO] Auto-added customer to master: "${resolvedCustomer}"`);
    }
  }
  // Same jobsite as an earlier PO: inherit its saved coordinates (never guessed).
  let inheritedGeo;
  const allPosForSite = [...store.pos, ...(store.archive || []).flatMap(b => b.pos || [])];
  if (po.jobsiteFromPoId) {
    const src = allPosForSite.find(x => x.id === po.jobsiteFromPoId);
    if (src && src.geo && validLatLng(src.geo.lat, src.geo.lng)) inheritedGeo = { ...src.geo, inheritedFromPoId: src.id };
  }
  // The same address typed again (not picked) is the same site: its best pin
  // is carried, marked as inherited. Nothing is geocoded or guessed.
  if (!inheritedGeo && ((po.address || '').trim() || (po.city || '').trim())) {
    const key = jobsiteKey(po.address, po.city);
    const same = allPosForSite.filter(x => customerKey(x.customer) === customerKey(resolvedCustomer) && jobsiteKey(x.address, x.city) === key);
    const b = bestJobsitePin(same);
    if (b) inheritedGeo = { ...b.geo, inheritedFromPoId: b.po.id, inheritedBy: 'same-address' };
  }
  const newPo = {
    ...(inheritedGeo ? { geo: inheritedGeo } : {}),
    id: uniqueTimeId('PO', id => !!findPoAnywhere(id)),
    poNumber,
    customer:        resolvedCustomer,
    job:             po.job || resolvedCustomer,
    jobCode:         po.jobCode || '',                                 // optional customer job code
    address:         po.address || '',
    city:            po.city || '',
    deliveryDate:    po.deliveryDate,
    pickup:          po.pickup || 'VBT Yard',                          // human label of planned pickup
    plannedVendorId: po.plannedVendorId || 'vbt',                      // structured planned pickup vendor
    notes:           po.notes || '',
    status:          po.deliveryDate > todayStr() ? 'scheduled' : 'active',
    materials:       [],
    // Customer updates start OFF on every new PO. A dispatcher opts in.
    notifications:   { enabled: false, contacts: [], events: { ...DEFAULT_NOTIFY_EVENTS } },
    createdAt:       new Date().toISOString(),
  };

  // Aggregate materials from splits
  const matCounts = {};
  (splits || []).forEach(s => {
    if (!s.material || !s.loadsAssigned) return;
    matCounts[s.material] = (matCounts[s.material] || 0) + Number(s.loadsAssigned);
  });
  newPo.materials = Object.keys(matCounts).map(m => ({ material: m, totalLoads: matCounts[m] }));

  store.pos.push(newPo);

  // Create one load record per split
  (splits || []).forEach(s => {
    if (!s.material || !s.loadsAssigned) {
      console.log(`[create-PO] SKIPPING split — missing material or loadsAssigned:`, JSON.stringify(s));
      return;
    }
    store.loads.push(makeLoadForPo(newPo, s));
  });

  // Audit logging is best-effort — never let it block PO/load creation
  try {
    logAction(req.session.user, 'created-po', newPo.id, {
      poNumber: newPo.poNumber,
      customer: newPo.customer,
      deliveryDate: newPo.deliveryDate,
      loadCount: store.loads.filter(l => l.poId === newPo.id).length,
      ...(conflicts.length ? { conflictsOverridden: { types: conflicts.map(c => c.type), reason: String(req.body.reason || '').trim() } } : {}),
    });
  } catch (e) {
    console.error('[create-PO] audit log failed (non-fatal):', e.message);
  }

  try {
    await saveData();
  } catch (e) {
    // A PO is on record only once it is in the database. Roll the in-memory
    // copy back so the board cannot show a PO that would vanish on the next
    // restart, then answer with the real failure instead of success.
    console.error('[create-PO] saveData failed — rolling back:', e.message);
    store.pos = store.pos.filter(p => p.id !== newPo.id);
    store.loads = store.loads.filter(l => l.poId !== newPo.id);
    if (autoAddedCustomerId) store.customers = store.customers.filter(c => c.id !== autoAddedCustomerId);
    store.auditLog = (store.auditLog || []).filter(a => !(a.action === 'created-po' && a.target === newPo.id));
    throw e;
  }
  console.log(`[create-PO] DONE. Total POs: ${store.pos.length}, total loads: ${store.loads.length}`);
  res.json({ success: true, po: newPo });
  } catch (err) {
    // A database failure goes to the error middleware: 503 with a reference
    // id, the same answer every other route gives — but saying plainly that
    // nothing was created, since the PO was rolled back above.
    if (isDbError(err)) { err.userMessage = 'Unable to save — the database did not accept the write. Nothing was created; please try again.'; throw err; }
    console.error('[create-PO] CRASH:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to create PO: ' + (err.message || 'unknown error') });
    }
  }
});

// One load on an order, from a New PO form split or an Add-load request: the
// driver (legacy field truckId), the vehicle, the trailer, the yard, and the
// customer and vendor prices in force right now, snapshotted onto the load.
function makeLoadForPo(po, s) {
  const truck = driverRoster().find(t => t.id === s.truckId);   // DRIVER, not vehicle
  const vendor = s.vendorId ? store.vendors.find(v => v.id === s.vendorId) : null;
  const trailer = s.trailerId ? (store.trailers || []).find(t => t.id === s.trailerId && t.active !== false) : null;
  let customerRate = { price: 25, unit: 'ton', isDefault: true };
  let vendorRate   = { price: 22, unit: 'ton', isDefault: true, isInternal: false };
  try {
    customerRate = resolveCustomerRate(po.customer, s.material);
    vendorRate   = resolveVendorRate(s.vendorId, s.material);
  } catch (e) {
    console.warn('[make-load] price resolution failed, using fallback defaults:', e.message);
  }
  return {
    id: nextLoadId(),
    poId: po.id,
    material: s.material,
    vendorId: s.vendorId || null,
    vendorName: vendor?.name || '',
    unit: s.unit || customerRate.unit || 'ton',
    pricePerUnit: vendorRate.price,
    loadsAssigned: Number(s.loadsAssigned) || 0,
    loadsDelivered: 0,
    truckId: s.truckId || null,               // legacy name: this is the DRIVER
    driverName: truck?.label || '',
    // Vehicle, chosen independently of the driver. Deliberately NOT defaulted
    // to that driver's historical truck — a driver can run a different truck
    // any day, and silently assuming one would put the wrong truck number in
    // front of the driver. Unset until the dispatcher picks.
    truckUnitId: s.truckUnitId || null,
    trailerId: trailer ? trailer.id : null,
    deliveryDate: po.deliveryDate,
    status: s.truckId ? 'active' : 'unassigned',
    timestamps: {},
    trips: [],
    gps: {},
    pod: { signedBy: '', signature: '', signedAt: '' },
    ticketImage: '',
    ticketImageAt: '',
    approvalStatus: 'pending',
    submittedAt: '',
    approvedAt: '',
    approvedBy: '',
    rejectReason: '',
    billStatus: 'not-ready',
    billedAt: '',
    locked: false,
    voided: false,
    notes: '',
    // Pricing snapshots
    tonsPerLoad: qtyPerLoad('ton', s.material),
    customerRate: customerRate.price,
    customerUnit: customerRate.unit,
    customerRateIsDefault: customerRate.isDefault,
    vendorRate: vendorRate.price,
    vendorUnit: vendorRate.unit,
    vendorRateIsDefault: vendorRate.isDefault,
    vendorIsInternal: vendorRate.isInternal || false,
  };
}
// A PO's materials and status are derived from its loads, never edited.
function poMaterialsFromLoads(poId) {
  const counts = {};
  store.loads.filter(l => l.poId === poId && !l.voided).forEach(l => { counts[l.material] = (counts[l.material] || 0) + (Number(l.loadsAssigned) || 0); });
  return Object.keys(counts).map(m => ({ material: m, totalLoads: counts[m] }));
}
function poStatusFromLoads(po) {
  const linked = store.loads.filter(l => l.poId === po.id && !l.voided);
  const allDone = linked.length > 0 && linked.every(l => l.status === 'completed' || l.approvalStatus === 'approved' || l.billStatus === 'billed');
  return allDone ? 'completed' : (po.deliveryDate > todayStr() ? 'scheduled' : 'active');
}

// ── API: UPDATE PO ──────────────────────────────────────────────────────────
// The rules are written down in PO-EDITING.md. The PO is the order; loads are
// the work. A change to the order follows through to loads that are still
// OPERATIONAL (pending or rejected, not locked, no trip started, nothing
// delivered). Loads with a field record — a trip, a delivery, a submission,
// an approval, an invoice — are HISTORY and keep the facts they were done
// under. Once any load is approved or billed, the fields that identify the
// order on an invoice are frozen. Nothing changes until every check passes.
const PO_EDITABLE = ['base', 'poNumber', 'customer', 'customerId', 'job', 'jobCode', 'address', 'city', 'deliveryDate', 'plannedVendorId', 'notes', 'reason', 'force'];
const PO_INVOICE_FIELDS = ['poNumber', 'customer', 'jobCode', 'job', 'address', 'city'];
// Where the work went and for whom: frozen as soon as any load on the order
// has delivered work or is submitted (the ticket, the signature and the GPS
// stamps describe a delivery to this address for this customer).
const PO_WORK_FIELDS = ['customer', 'address', 'city'];
function loadIsOperational(l) {
  return !l.voided && !l.locked && l.approvalStatus !== 'submitted' && l.approvalStatus !== 'approved'
    && !(l.trips || []).length && !(Number(l.loadsDelivered) || 0);
}
app.put('/api/pos/:id', reqMgr, async (req, res) => {
  const idx = store.pos.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const old = store.pos[idx];
  const body = req.body || {};
  const unknown = Object.keys(body).filter(k => !PO_EDITABLE.includes(k));
  // Two operators: the form says what it showed (base) for each field it
  // changes; a field that no longer reads that way was changed by someone
  // else while the form was open — refused (409 stale_po), never merged over.
  if (body.base && typeof body.base === 'object') {
    const stale = Object.keys(body.base).filter(k => PO_EDITABLE.includes(k) && !['base', 'reason', 'force', 'customerId'].includes(k) && body[k] !== undefined && String(body.base[k] ?? '').trim() !== String(old[k] ?? '').trim());
    if (stale.length) return res.status(409).json({ error: `This PO changed while the form was open (${stale.join(', ')}). The form shows the current order; check it and save again.`, code: 'stale_po', stale, current: Object.fromEntries(stale.map(k => [k, old[k] ?? ''])) });
  }
  if (unknown.length) return res.status(400).json({ error: `These fields cannot be changed through a PO update: ${unknown.join(', ')}. Status and materials follow the loads; jobsite coordinates and customer updates have their own actions.`, rejectedFields: unknown });

  // The customer, resolved as on creation: canonical spelling from the master,
  // a new name added to it (only once the whole edit is accepted).
  let customer = old.customer, autoAddedCustomerId = null;
  if (body.customerId || body.customer !== undefined) {
    if (!Array.isArray(store.customers)) store.customers = [];
    const byId = body.customerId ? store.customers.find(c => c.id === body.customerId) : null;
    const typed = String(body.customer ?? '').trim();
    if (byId) customer = byId.name;
    else {
      if (!typed) return res.status(400).json({ error: 'Customer cannot be blank' });
      const existing = store.customers.find(c => String(c.name || '').toLowerCase().trim() === typed.toLowerCase());
      if (existing) customer = existing.name;
      else { customer = typed; autoAddedCustomerId = genId('cust', id => (store.customers || []).some(c => c.id === id)); }
    }
  }
  const next = { ...old, customer };
  for (const k of ['job', 'jobCode', 'address', 'city', 'notes', 'deliveryDate', 'plannedVendorId']) if (body[k] !== undefined) next[k] = typeof body[k] === 'string' ? body[k].trim() : body[k];
  if (body.poNumber !== undefined) next.poNumber = String(body.poNumber).trim();
  if (customer !== old.customer && body.job === undefined && (old.job || '') === (old.customer || '')) next.job = customer;   // a job name that mirrored the customer follows it
  if (body.deliveryDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(body.deliveryDate))) return res.status(400).json({ error: 'Delivery date must be YYYY-MM-DD' });
  let newYard = null;
  if (body.plannedVendorId !== undefined) {
    newYard = store.vendors.find(v => v.id === body.plannedVendorId && v.active !== false);
    if (!newYard) return res.status(400).json({ error: 'Unknown pickup yard' });
    next.pickup = newYard.name;
  }
  const changed = k => String(next[k] ?? '') !== String(old[k] ?? '');
  const mine = store.loads.filter(l => l.poId === old.id && !l.voided);
  // Archived loads count: a PO stays live while it still has unbilled loads,
  // but its billed loads in the archive were invoiced under these fields.
  const hasApproved = allLoadsWithArchive().some(l => l.poId === old.id && (l.approvalStatus === 'approved' || l.billStatus === 'billed'));
  if (hasApproved) {
    const frozen = PO_INVOICE_FIELDS.filter(changed);
    if (frozen.length) return res.status(403).json({ error: `This PO has approved loads; ${frozen.join(', ')} cannot change.`, frozenFields: frozen });
  }
  // Delivered or submitted work is history even before approval: the record
  // of where it went (address, city) and for whom (customer) stays. A new
  // address is a new order; a typo is corrected on the next PO.
  const hasDelivered = allLoadsWithArchive().some(l => l.poId === old.id && !l.voided && (l.approvalStatus === 'submitted' || (Number(l.loadsDelivered) || 0) > 0 || (l.trips || []).some(tripIsCompleted)));
  if (hasDelivered) {
    const frozen = PO_WORK_FIELDS.filter(changed);
    if (frozen.length) return res.status(403).json({ error: `This PO has delivered loads; ${frozen.join(', ')} cannot change — the deliveries on record went to this jobsite for this customer. Put a new address on a new PO.`, frozenFields: frozen, code: 'po_work_frozen' });
  }
  if (changed('poNumber')) {
    if (!next.poNumber) return res.status(400).json({ error: 'PO number cannot be blank' });
    if (findPoByNumber(next.poNumber, old.id)) return res.status(409).json({ error: duplicatePoMessage(next.poNumber), duplicate: true });
  }
  // Work from the weekly schedule sits on several days; one PO date must not
  // pull it all onto one of them.
  if (changed('deliveryDate') && mine.some(l => l.orderId)) return res.status(409).json({ error: 'This job is on the weekly schedule. Move its days there — the PO date does not move them.', code: 'scheduled_weekly' });
  const operational = mine.filter(loadIsOperational);

  // Date: operational loads follow; work in progress and history keep theirs.
  // A truck or trailer already on another driver's load on the new date is a
  // conflict — shown in the app, Cancel or go ahead (audited).
  const dateMoved = changed('deliveryDate') ? operational : [];
  const dateKept  = changed('deliveryDate') ? mine.filter(l => !loadIsOperational(l)).map(l => l.id) : [];
  const conflicts = [];
  for (const l of dateMoved) assignmentConflicts({ ...l, deliveryDate: next.deliveryDate }, { truckUnitId: l.truckUnitId || undefined, trailerId: l.trailerId || undefined }).forEach(c => conflicts.push(c));
  if (conflicts.length && body.force !== true) {
    return res.status(409).json({ error: conflicts.map(c => c.message).join(' '), code: 'assignment_conflict', conflicts });
  }
  // Customer: operational loads still on the old customer's list rate are
  // re-priced from the new customer's; a hand-set rate stays.
  const repriced = [], keptPrice = [], priceChanges = new Map();
  if (changed('customer')) {
    for (const l of operational) {
      const was = resolveCustomerRate(old.customer, l.material);
      if (Number(l.customerRate) === was.price && (l.customerUnit || 'ton') === was.unit) { priceChanges.set(l.id, resolveCustomerRate(customer, l.material)); repriced.push(l.id); }
      else keptPrice.push(l.id);
    }
  }
  // Planned yard: operational loads that were following the plan follow it
  // again, re-priced with that vendor's rate. An explicit yard stays; a yard
  // a driver already loaded at is a fact (such loads are not operational).
  const yardChanged = [];
  if (newYard && changed('plannedVendorId')) {
    for (const l of operational) if ((l.vendorId || old.plannedVendorId || 'vbt') === (old.plannedVendorId || 'vbt')) yardChanged.push(l.id);
  }
  const geoCleared = !!(old.geo && (changed('address') || changed('city')));

  // ── Every check passed: apply ──
  const now = new Date().toISOString(), by = req.session.user.username;
  const reason = String(body.reason || '').trim();
  if (autoAddedCustomerId) store.customers.push({ id: autoAddedCustomerId, name: customer, code: '', address: next.address || '', city: next.city || '', phone: '', email: '', notes: '', active: true, createdAt: now });
  for (const l of dateMoved) {
    if (!l.originalScheduledDate) l.originalScheduledDate = l.deliveryDate;
    l.moveHistory = l.moveHistory || [];
    l.moveHistory.push({ from: l.deliveryDate, to: next.deliveryDate, reason: reason || 'PO date changed', movedBy: by, movedAt: now, scope: 'po-edit' });
    l.deliveryDate = next.deliveryDate;
  }
  for (const [id, rate] of priceChanges) { const l = mine.find(x => x.id === id); l.customerRate = rate.price; l.customerUnit = rate.unit; l.customerRateIsDefault = rate.isDefault; }
  for (const id of yardChanged) {
    const l = mine.find(x => x.id === id);
    const vr = resolveVendorRate(newYard.id, l.material);
    l.vendorId = newYard.id; l.vendorName = newYard.name; l.actualYardId = null; l.actualYardName = '';
    l.vendorRate = vr.price; l.vendorUnit = vr.unit; l.vendorRateIsDefault = vr.isDefault; l.vendorIsInternal = !!vr.isInternal; l.pricePerUnit = vr.price;
  }
  if (changed('deliveryDate')) {
    if (!next.originalDeliveryDate) next.originalDeliveryDate = old.deliveryDate;
    next.poMoveHistory = [...(old.poMoveHistory || []), { from: old.deliveryDate, to: next.deliveryDate, reason: reason || 'PO date changed', movedBy: by, movedAt: now }];
  }
  if (geoCleared) delete next.geo;   // the saved pin described the old address
  next.id = old.id; next.createdAt = old.createdAt;
  store.pos[idx] = next;
  next.status = poStatusFromLoads(next);
  next.materials = poMaterialsFromLoads(next.id);
  const fields = {};
  for (const k of ['poNumber', 'customer', 'job', 'jobCode', 'address', 'city', 'deliveryDate', 'plannedVendorId', 'notes']) if (changed(k)) fields[k] = { from: old[k] ?? '', to: next[k] ?? '' };
  const propagation = { dateMoved: dateMoved.map(l => l.id), dateKept, repriced, keptPrice, yardChanged, geoCleared,
    ...(conflicts.length ? { conflictsOverridden: { types: conflicts.map(c => c.type), reason } } : {}) };
  logAction(req.session.user, 'updated-po', next.id, { poNumber: next.poNumber, changes: Object.keys(fields), fields, propagation });
  await saveData();
  res.json({ success: true, po: next, propagation });
});

// ── API: ADD A LOAD TO AN ORDER ─────────────────────────────────────────────
// "They need two more loads" is an edit to the order, not a new PO. The same
// validation, price snapshot and conflict rules as the New PO form apply, and
// nothing already on the PO changes. (PO-EDITING.md)
app.post('/api/pos/:id/loads', reqMgr, async (req, res) => {
  const po = store.pos.find(p => p.id === req.params.id);
  if (!po) return res.status(404).json({ error: 'Not found' });
  const s = req.body || {};
  if (!s.material || !(Number(s.loadsAssigned) > 0)) return res.status(400).json({ error: 'Material and number of loads are required' });
  if (s.truckUnitId && !(store.trucks || []).some(t => t.id === s.truckUnitId)) return res.status(400).json({ error: `Unknown truck "${s.truckUnitId}"` });
  if (s.truckId && !driverRoster().some(d => d.id === s.truckId)) return res.status(400).json({ error: `Unknown or inactive driver "${s.truckId}"` });
  if (s.vendorId && !store.vendors.some(v => v.id === s.vendorId)) return res.status(400).json({ error: 'Unknown pickup yard' });
  const rd = s.truckId ? rosterDriver(s.truckId) : null;
  if (rd && rd.status === 'off') return res.status(400).json({ error: `${rd.name} is marked off today` });
  const tk = s.truckUnitId ? (store.trucks || []).find(t => t.id === s.truckUnitId) : null;
  if (tk && refuseHeldTruck(res, tk.id)) return;
  if (tk && (tk.active === false || tk.status === 'maintenance' || tk.status === 'out-of-service')) return res.status(400).json({ error: `${tk.truckNum} is ${tk.active === false ? 'deactivated' : tk.status}` });
  const blank = { id: 'the new load', poId: po.id, deliveryDate: po.deliveryDate, truckId: null, truckUnitId: null, trailerId: null, driverName: '', trips: [], approvalStatus: 'pending', voided: false };
  const conflicts = assignmentConflicts(blank, { driverId: s.truckId || undefined, truckUnitId: s.truckUnitId || undefined, trailerId: s.trailerId || undefined }, { skipDriverBusy: true });
  if (conflicts.length && s.force !== true) return res.status(409).json({ error: conflicts.map(c => c.message).join(' '), code: 'assignment_conflict', conflicts });

  const load = makeLoadForPo(po, { ...s, vendorId: s.vendorId || po.plannedVendorId || 'vbt' });
  const before = { status: po.status, materials: po.materials };
  store.loads.push(load);
  po.materials = poMaterialsFromLoads(po.id);
  po.status = poStatusFromLoads(po);                      // a completed order with new work is open again
  logAction(req.session.user, 'added-load', load.id, {
    poNumber: po.poNumber, customer: po.customer, material: load.material, loadsAssigned: load.loadsAssigned,
    driver: load.driverName, truck: (getTruckForLoad(load) || {}).truckNum || '', yard: load.vendorName,
    ...(conflicts.length ? { conflictsOverridden: { types: conflicts.map(c => c.type), reason: String(s.reason || '').trim() } } : {}),
  });
  try { await saveData(); }
  catch (e) {
    // On record only once saved — the same promise the New PO form makes.
    store.loads = store.loads.filter(l => l.id !== load.id);
    po.materials = before.materials; po.status = before.status;
    store.auditLog = (store.auditLog || []).filter(a => !(a.action === 'added-load' && a.target === load.id));
    if (isDbError(e)) e.userMessage = 'Unable to save — the database did not accept the write. Nothing was added; please try again.';
    throw e;
  }
  res.json({ success: true, load, po });
});

// ── API: SAVED LOCATIONS (office only) ──────────────────────────────────────
// PUT /api/vendors/:id/location   PUT /api/pos/:id/location
//   { lat, lng }            manual set (confirmed)
//   { geocode: true }       geocode the stored address (explicit action only)
//   { geocode: true, overwrite: true }   replace a confirmed location
//   { confirm: true }       confirm the current geocoded result
//   { clear: true }         remove coordinates
async function locationHandler(kind, req, res) {
  const rec = kind === 'vendor' ? store.vendors.find(v => v.id === req.params.id) : store.pos.find(p => p.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'Not found' });
  // A yard with a street address geocodes by it; without one, the name and the city are all there is (a city-level point at best — confirm it on the map).
  const addressText = kind === 'vendor' ? ([rec.address, rec.location].filter(Boolean).join(', ') || [rec.name, rec.location].filter(Boolean).join(', ')) : [rec.address, rec.city].filter(Boolean).join(', ');
  try {
    const result = await applyLocationRequest(rec, req.body, req.session.user, addressText);
    logAction(req.session.user, 'set-location', `${kind}:${rec.id}`, { action: result.action, geo: result.geo, name: rec.name || rec.poNumber || rec.customer });
    await saveData();
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message, geo: e.geo || geoPublic(rec.geo) });
  }
}
app.put('/api/vendors/:id/location', reqMgr, (req, res) => locationHandler('vendor', req, res));
app.put('/api/pos/:id/location',     reqMgr, (req, res) => locationHandler('po', req, res));
// The order's own billing basis — an override of the customer's, with a reason.
// '' removes the override. Refused once any load of the order is on a billing
// batch: the batch froze the basis it priced on.
app.put('/api/pos/:id/billing-basis', reqMgr, async (req, res) => {
  const po = store.pos.find(p => p.id === req.params.id);
  if (!po) return res.status(404).json({ error: 'PO not found' });
  const b = req.body || {};
  const basis = String(b.basis ?? '');
  if (basis && !BILLING_BASES.includes(basis)) return res.status(400).json({ error: 'basis must be "planned", "actual", "contract" or "" (follow the customer)' });
  const reason = String(b.reason || '').trim();
  if (reason.length < 3) return res.status(400).json({ error: 'A reason is required to change an order\'s billing basis' });
  const note = String(b.note || '').trim();
  if (basis === 'contract' && note.length < 3) return res.status(400).json({ error: 'Say what the contract bills on (note)' });
  const batched = store.loads.filter(l => l.poId === po.id && l.billingBatchId && !l.voided);
  if (batched.length) return res.status(409).json({ error: `${batched.length} load${batched.length === 1 ? ' of this order is' : 's of this order are'} on a billing batch — the basis is frozen with the batch. Void the batch first.`, code: 'basis_frozen' });
  const from = billingBasisOf(po);
  if (basis) { po.billingBasis = basis; po.billingBasisNote = note; po.billingBasisSetAt = new Date().toISOString(); po.billingBasisSetBy = req.session.user.displayName || req.session.user.username; }
  else { delete po.billingBasis; delete po.billingBasisNote; delete po.billingBasisSetAt; delete po.billingBasisSetBy; }
  logAction(req.session.user, 'changed-po-billing-basis', po.id, { poNumber: po.poNumber, from: from.basis, fromSource: from.source, to: basis || '(follow the customer)', note, reason });
  await saveData();
  res.json({ success: true, billingBasis: billingBasisOf(po) });
});

// ── API: DELETE PO ──────────────────────────────────────────────────────────
// Field evidence is never deleted. Anything a driver recorded on the road —
// a delivered trip, a scale ticket, a customer signature — or work that is
// waiting for approval, approved, or billed, is corrected by VOIDING (kept,
// not counted), never by removing the record. A load that was merely
// assigned, or whose trip was started by mistake with nothing recorded, may
// still be deleted.
function loadHasFieldRecord(l) {
  if (l.approvalStatus === 'approved' || l.approvalStatus === 'submitted') return true;
  if (l.billingBatchId || l.qbInvoiceId || l.vendorBillId || (l.vendorBillIds || []).length) return true;
  if ((Number(l.loadsDelivered) || 0) > 0) return true;
  if ((l.trips || []).some(t => t.ticket || (t.timestamps && t.timestamps.completed))) return true;
  if (l.pod && (l.pod.signature || l.pod.signatureUrl)) return true;
  return false;
}
function fieldRecordMessage(count, what) {
  return `Cannot delete — ${count} load${count === 1 ? '' : 's'} ${what} ${count === 1 ? 'has' : 'have'} delivered work, a ticket, a signature, or ${count === 1 ? 'is' : 'are'} awaiting approval or billed. `
       + 'Deliveries are kept as history: void the load instead (it stops counting, the evidence stays).';
}

app.delete('/api/pos/:id', reqMgr, async (req, res) => {
  const idx = store.pos.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  // Deleting a PO deletes its loads, so nothing with a field record may be
  // on it. Voided ≠ deleted: a voided approved load stays on the record.
  // Archived loads count too — history keeps pointing at this PO.
  const linked = allLoadsWithArchive().filter(l => l.poId === req.params.id);
  const blocking = linked.filter(loadHasFieldRecord);
  if (blocking.length) {
    const voidedCount = blocking.filter(l => l.voided).length;
    return res.status(403).json({
      error: fieldRecordMessage(blocking.length, 'on this PO') + (voidedCount ? ` (${voidedCount} already voided — they stay as history.)` : ''),
      blockingLoadIds: blocking.map(l => l.id),
    });
  }
  if (schedule.ordersOfPo(req.params.id).some(o => o.deliveredBefore || (o.haulerRuns || []).some(r => r.delivered))) return res.status(403).json({ error: 'Loads are recorded as delivered on this job (before the app, or by an outside hauler). Close its orders on the weekly schedule instead.' });
  schedule.removeOrdersOfPo(req.params.id);
  const deletedPo = store.pos[idx];
  const linkedCount = store.loads.filter(l => l.poId === req.params.id).length;
  store.pos.splice(idx, 1);
  store.loads = store.loads.filter(l => l.poId !== req.params.id);
  logAction(req.session.user, 'deleted-po', req.params.id, {
    poNumber: deletedPo.poNumber,
    customer: deletedPo.customer,
    loadsRemoved: linkedCount,
  });
  await saveData();
  res.json({ success: true });
});

// ── API: UPDATE LOAD (office: a short allowlist | driver: evidence only) ────
// Everything that is an operation has its own route with its own rule —
// conflict checks, the trip state machine, pricing at creation or yard
// change, approval, billing, history — and is refused here with the route
// to use. A generic update can therefore never bypass one, whoever calls it.
const OFFICE_LOAD_FIELDS = new Set(['notes', 'loadsAssigned', 'pod', 'ticketImage', 'ticketImageUrl']);
const LOAD_FIELD_ROUTE = {
  truckId: 'Quick Assign (POST /api/loads/:id/assign)', truckUnitId: 'Quick Assign (POST /api/loads/:id/assign)', trailerId: 'Quick Assign (POST /api/loads/:id/assign)',
  driverName: 'Quick Assign (POST /api/loads/:id/assign)', vendorId: 'Quick Assign (POST /api/loads/:id/assign)', vendorName: 'Quick Assign (POST /api/loads/:id/assign)',
  deliveryDate: 'Move Date (POST /api/loads/move) or Edit PO', originalScheduledDate: 'Move Date (POST /api/loads/move)', moveHistory: 'Move Date (POST /api/loads/move)',
  loadsDelivered: "the driver's trip steps (POST /api/loads/:id/trip-action)", trips: "the driver's trip steps", timestamps: "the driver's trip steps", isoStamps: "the driver's trip steps", gps: "the driver's trip steps",
  isPartial: "the driver's trip steps", allTripsDone: "the driver's trip steps", actualYardId: "the driver's trip steps", actualYardName: "the driver's trip steps", status: 'derived from the trips and the approval',
  approvalStatus: 'approve / reject', approvedAt: 'approve', approvedBy: 'approve', submittedAt: "the driver's submission", rejectReason: 'reject', approvalWarnings: 'approve', locked: 'approve / reject', completedAt: 'approve',
  billStatus: 'Mark Billed / unbill / billing batches', billedAt: 'billing', billedBy: 'billing', billingBatchId: 'billing batches', qbInvoiceId: 'billing batches', qbInvoiceNumber: 'billing batches',
  manualBillRef: 'Mark Billed', billHistory: 'billing', billStatusBeforeVoid: 'void / unvoid', vendorBillId: 'vendor bills', vendorBillIds: 'vendor bills', vendorBillExtraId: 'vendor bills', qbBillId: 'vendor bills',
  voided: 'void / unvoid', voidedAt: 'void', voidedBy: 'void', voidReason: 'void', unvoidedAt: 'unvoid', unvoidedBy: 'unvoid',
  material: 'delete the load and add it again on Edit PO (prices are set at creation)', unit: 'Vendors & Prices (set at creation)', pricePerUnit: 'Vendors & Prices (set at creation)',
  customerRate: 'Vendors & Prices (set at creation or by Edit PO)', customerUnit: 'Vendors & Prices', customerRateIsDefault: 'Vendors & Prices', tonsPerLoad: 'Default Rates (set at creation)',
  vendorRate: 'Vendors & Prices (set at creation or yard change)', vendorUnit: 'Vendors & Prices', vendorRateIsDefault: 'Vendors & Prices', vendorIsInternal: 'Vendors & Prices',
  miles: 'the freight segment', hours: 'the freight segment', freightSegmentId: 'the freight segment', reassignHistory: 'Quick Assign', id: 'never', poId: 'never', createdAt: 'never', createdBy: 'never',
};
app.put('/api/loads/:id', reqAuth, async (req, res) => {
  const u = req.session.user;
  const idx = store.loads.findIndex(l => l.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const l = store.loads[idx];
  if (l.locked) return res.status(403).json({ error: 'Load is locked' });

  if (u.role === 'driver') {
    if (l.truckId !== u.truckId) return res.status(403).json({ error: 'Not your load' });
    if (l.voided) return res.status(409).json({ error: `This load was cancelled by the office${l.voidReason ? ` (${l.voidReason})` : ''}. Nothing more can be recorded on it — call dispatch.`, code: 'load_voided' });
    // Drivers attach the signature, the ticket photo and notes here. Progress
    // (delivered count, timestamps, GPS) comes ONLY from the trip steps — the
    // state machine is the record, so a direct write is refused, not ignored.
    const progressFields = ['loadsDelivered', 'timestamps', 'isoStamps', 'gps', 'trips', 'isPartial', 'allTripsDone', 'actualYardId', 'actualYardName'];
    const attempted = progressFields.filter(k => req.body[k] !== undefined);
    if (attempted.length) {
      return res.status(400).json({ error: `Progress is recorded through the trip steps (Start, Arrived, Loaded, Complete); ${attempted.join(', ')} cannot be set directly.`, protectedFields: attempted });
    }
    const allowed = {};
    if (req.body.pod)        allowed.pod        = { ...l.pod, ...req.body.pod, ...((req.body.pod.signature || req.body.pod.signatureUrl) ? { signedAt: new Date().toISOString() } : {}) };   // signed when the server received it, not when the phone's clock said
    if (req.body.ticketImage){ allowed.ticketImage = req.body.ticketImage; allowed.ticketImageAt = new Date().toISOString(); }
    if (req.body.ticketImageUrl){ allowed.ticketImageUrl = req.body.ticketImageUrl; allowed.ticketImageAt = new Date().toISOString(); allowed.ticketImage = ''; /* clear legacy base64 */ }
    if (req.body.notes !== undefined) allowed.notes = req.body.notes;
    store.loads[idx] = { ...l, ...allowed };
  } else {
    // Office — the allowlist: notes; the planned count while the load is
    // still operational (no trip started, nothing delivered — the Edit PO
    // rule); the ticket photo and the signature, evidence the office may
    // attach on the driver's behalf (approval still needs the driver's own
    // submission). Anything else names the route that owns it, and nothing
    // is written when any field is refused.
    if (l.voided) return res.status(403).json({ error: 'Load is voided — unvoid it first' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const refused = Object.keys(body).filter(k => !OFFICE_LOAD_FIELDS.has(k));
    if (refused.length) {
      return res.status(400).json({
        error: `These fields cannot be changed through a load update: ${refused.map(k => `${k} → ${LOAD_FIELD_ROUTE[k] || 'not editable'}`).join('; ')}.`,
        protectedFields: refused, routes: Object.fromEntries(refused.map(k => [k, LOAD_FIELD_ROUTE[k] || 'not editable'])),
      });
    }
    const allowed = {}, details = { changes: [] };
    if (body.loadsAssigned !== undefined) {
      const n = Number(body.loadsAssigned);
      if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: 'loadsAssigned must be a whole number of at least 1' });
      if (!loadIsOperational(l)) return res.status(409).json({ error: 'The planned count can change only while the load is operational (no trip started, nothing delivered). Add or delete loads on the Edit PO screen instead.', code: 'not_operational' });
      if (n !== l.loadsAssigned) { allowed.loadsAssigned = n; details.loadsAssigned = { from: l.loadsAssigned, to: n }; details.changes.push('loadsAssigned'); }
    }
    if (body.notes !== undefined) { allowed.notes = String(body.notes); details.changes.push('notes'); }
    if (body.pod) { if (typeof body.pod !== 'object' || Array.isArray(body.pod)) return res.status(400).json({ error: 'pod must be an object' }); allowed.pod = { ...l.pod, ...body.pod }; details.changes.push('pod'); }
    if (body.ticketImage) { allowed.ticketImage = String(body.ticketImage); allowed.ticketImageAt = new Date().toISOString(); details.changes.push('ticketImage'); }
    if (body.ticketImageUrl) { allowed.ticketImageUrl = String(body.ticketImageUrl); allowed.ticketImageAt = new Date().toISOString(); allowed.ticketImage = ''; details.changes.push('ticketImageUrl'); }
    store.loads[idx] = { ...l, ...allowed };
    logAction(req.session.user, 'updated-load', l.id, details);
  }
  await saveData();
  res.json({ success: true, load: store.loads[idx] });
});

// ── API: DELETE LOAD (manager only) ─────────────────────────────────────────
app.delete('/api/loads/:id', reqMgr, async (req, res) => {
  const idx = store.loads.findIndex(l => l.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  if (store.loads[idx].billingBatchId || store.loads[idx].qbInvoiceId) {
    return res.status(403).json({ error: 'Load is in a billing batch — void the batch instead of deleting' });
  }
  if (loadHasFieldRecord(store.loads[idx])) {
    return res.status(403).json({ error: 'Cannot delete — this load has delivered work, a ticket, a signature, or is awaiting approval. Deliveries are kept as history: void the load instead (it stops counting, the evidence stays).' });
  }
  const deleted = store.loads[idx];
  store.loads.splice(idx, 1);
  logAction(req.session.user, 'deleted-load', deleted.id, {
    poId: deleted.poId, material: deleted.material, driver: deleted.driverName
  });
  await saveData();
  res.json({ success: true });
});

// ── PER-TRIP HELPERS ────────────────────────────────────────────────────────
// A "load" is a manager-assigned bundle of N truck trips between yard and
// jobsite. Each individual yard→jobsite cycle is a "trip" and gets its own
// timestamps inside `load.trips[]`. The top-level `timestamps` object on the
// load mirrors the CURRENT trip's progress so existing UI/code (board status,
// step tracker, single-trip analytics) keeps working.
//
// Schema:
//   load.trips = [
//     { tripNum: 1, timestamps: {start, arrivedPickup, loadedAt, arrivedJobsite, completed},
//                   isoStamps:  {same fields, ISO instants},
//                   gps:        {same fields, lat/lng objects} },
//     { tripNum: 2, ... },
//     ...
//   ]
//
// Migration: a legacy load that has top-level `timestamps` but no `trips[]`
// gets its existing stamps moved into trips[0] the first time it's touched.
function ensureTripsMigrated(load) {
  if (Array.isArray(load.trips) && load.trips.length) return;
  load.trips = [];
  const ts = load.timestamps || {};
  const iso = load.isoStamps || {};
  const gps = load.gps || {};
  if (ts.start || ts.arrivedPickup || ts.loadedAt || ts.arrivedJobsite || ts.completed) {
    load.trips.push({
      tripNum: 1,
      timestamps: { ...ts },
      isoStamps:  { ...iso },
      gps:        { ...gps },
    });
  }
}

// Index of the trip currently in progress (latest trip without `completed`).
// Returns load.trips.length if all existing trips are complete (= where a new
// trip would go).
function activeTripIdx(load) {
  ensureTripsMigrated(load);
  for (let i = load.trips.length - 1; i >= 0; i--) {
    if (!load.trips[i].timestamps?.completed) return i;
  }
  return load.trips.length;
}

// ── API: DRIVER TRIP ACTIONS ────────────────────────────────────────────────
// Per-trip flow: each trip is one yard→jobsite cycle. A load with
// loadsAssigned=5 means the driver does 5 trips. Each trip captures all five
// timestamps; analytics and the load detail timeline see them individually.
//
// Action sequence per trip:
//   start-trip → arrived-pickup → loaded → arrived-jobsite → trip-complete
//
// After each trip-complete:
//   - If loadsDelivered < loadsAssigned: driver sees "Trip N of M complete"
//     and a "Start Trip N+1" button which calls start-trip for the next trip.
//   - If loadsDelivered === loadsAssigned: driver sees "All trips complete —
//     upload ticket + signature → submit" which goes through the existing
//     ticket / signature flow and then calls `delivered` to lock & submit.
//
// `incomplete` is for "I'm stopping early" — driver submits with a partial
// count of loads delivered.
app.post('/api/loads/:id/trip-action', reqAuth, async (req, res) => {
  const u = req.session.user;
  const idx = store.loads.findIndex(l => l.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const l = store.loads[idx];
  if (u.role === 'driver' && l.truckId !== u.truckId) return res.status(403).json({ error: 'Not your load' });
  if (l.locked) return res.status(403).json({ error: 'Load is locked' });
  // A load the office cancelled takes no more work. A phone that has not
  // refreshed may still show the card; its tap is refused and told why, so
  // the driver is never told "Submitted" about a load that no longer counts.
  if (l.voided) return res.status(409).json({ error: `This load was cancelled by the office${l.voidReason ? ` (${l.voidReason})` : ''}. Nothing more can be recorded on it — call dispatch.`, code: 'load_voided' });
  // A stale open day blocks every trip action for that driver — the same
  // rule the screen shows, enforced here so a direct request cannot add
  // work to (or around) a day the office has to close first.
  if (u.role === 'driver') { const st = staleOpenShiftFor(u.truckId); if (st) return res.status(409).json({ error: STALE_MSG(st), code: 'stale_shift_open' }); }

  const { action, gps } = req.body;
  const now = new Date();
  const time = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Los_Angeles' });
  const iso  = now.toISOString();

  // Get (or create) the trip this action applies to. `delivered` /
  // `incomplete` are load-level finalizers — they don't need an active trip.
  const isFinalizer = (action === 'delivered' || action === 'incomplete');
  // Guard: don't allow starting more trips than the assigned count
  // Dispatch: no trip starts on a held truck — the load's, or the one the driver's day is on.
  if (action === 'start-trip') {
    const dayTruck = (openShiftFor(l.truckId) || {}).truckId;
    if (refuseHeldTruck(res, l.truckUnitId) || (dayTruck && dayTruck !== l.truckUnitId && refuseHeldTruck(res, dayTruck))) return;
  }
  // A load placed from the weekly schedule draws on its order: the driver's
  // count is his share, and the order says whether there is another to haul.
  if (action === 'start-trip' && l.orderId && !(l.trips || [])[activeTripIdx(l)]) {
    const no = schedule.beforeStart(l, u); if (no) return res.status(no.status).json(no.body);
  }
  if (action === 'start-trip' && (l.loadsDelivered || 0) >= l.loadsAssigned) {
    return res.status(400).json({ error: 'All assigned loads already delivered — submit when ready' });
  }
  const tripIdx = activeTripIdx(l);
  let trip = l.trips[tripIdx];
  if (!trip && action === 'start-trip') {
    // Starting a fresh trip — create it. Who drove it and on what is stamped
    // here, once, so a later reassignment of the load can never re-attribute
    // hauls that were already done by someone else.
    const truckOnLoad = getTruckForLoad(l);
    trip = {
      tripNum: tripIdx + 1, timestamps: {}, isoStamps: {}, gps: {},
      driverId: l.truckId || null, driverName: l.driverName || '',
      truckUnitId: l.truckUnitId || null, truckNum: truckOnLoad ? truckOnLoad.truckNum : '',
      trailerId: l.trailerId || null,
    };
    l.trips[tripIdx] = trip;
    // If this is trip ≥ 2, reset top-level intermediate stamps so the step
    // tracker shows the new trip from a clean state. The previous trip's
    // data lives in trips[tripIdx - 1] and is preserved.
    if (trip.tripNum > 1) {
      l.timestamps = {};
      l.isoStamps  = {};
    }
  } else if (!trip && isFinalizer && l.trips.length) {
    // All trips done — finalizer references the most recent trip for any
    // last-second `completed` stamp logic below.
    trip = l.trips[l.trips.length - 1];
  }
  if (!trip) {
    // No trip at all and not starting one — caller is out of sequence
    return res.status(400).json({ error: 'No active trip — press Start Trip to begin' });
  }

  // Helper: stamp a step on the active trip AND mirror to top-level for
  // backward compat (so existing UI/board/status code keeps working).
  const stampBoth = (key) => {
    trip.timestamps = { ...trip.timestamps, [key]: time };
    trip.isoStamps  = { ...trip.isoStamps,  [key]: iso };
    trip.gps        = { ...trip.gps,        [key]: gps || null };
    l.timestamps    = { ...l.timestamps,    [key]: time };
    l.isoStamps     = { ...l.isoStamps,     [key]: iso };
    l.gps           = { ...l.gps,           [key]: gps || null };
  };

  if (action === 'start-trip') {
    // A second tap while the first is still in flight must not move the
    // recorded start time (or its GPS fix) to the later tap.
    if (trip.timestamps?.start) return res.status(400).json({ error: `Trip ${trip.tripNum} is already started` });
    stampBoth('start');
  } else if (action === 'arrived-pickup') {
    if (!trip.timestamps?.start) return res.status(400).json({ error: 'Must start trip first' });
    if (trip.timestamps?.arrivedPickup) return res.status(400).json({ error: 'Already marked arrived at pickup' });
    // The planned pickup is already on the load. When it is our own yard the
    // driver is not asked to pick it: an arrival with no yard given resolves
    // to the planned internal yard automatically.
    const plannedPickup = resolvePickupYard(l, store.pos.find(p => p.id === l.poId) || {}, trip);
    const yard = req.body.yardId
      ? store.vendors.find(y => y.id === req.body.yardId)
      : (plannedPickup && isInternalYardId(plannedPickup.id) ? store.vendors.find(y => y.id === plannedPickup.id) : null);
    // Freight segment decision first — nothing is stamped if the driver has
    // to enter an odometer or finish another customer's freight.
    if (req.body.yardId && (!yard || yard.active === false)) return res.status(400).json({ error: 'Unknown or inactive yard — pick the yard from the list', code: 'yard_unknown' });
    const poForSeg = store.pos.find(p => p.id === l.poId) || {};
    const dec = segmentDecision(u, l, poForSeg, yard, req.body || {});
    if (dec.status) return res.status(dec.status).json({ success: false, error: dec.error, code: dec.code, segment: dec.segment, preview: dec.preview, floor: dec.floor });
    stampBoth('arrivedPickup');
    if (yard) {
      l.actualYardId   = yard.id;
      l.actualYardName = yard.name;
      // Stamp the yard onto this trip too so per-trip analytics know which
      // yard each trip used (a driver could rotate yards across trips).
      trip.actualYardId   = yard.id;
      trip.actualYardName = yard.name;
      // Cost follows the actual yard. The vendor rate for THIS trip is fixed
      // here, at the scale, from the yard the driver really used — a planned
      // VBT pickup that turns into a Vulcan pickup is costed at Vulcan's price.
      const vr = resolveVendorRate(yard.id, l.material);
      trip.vendorRate = vr.price; trip.vendorUnit = vr.unit || 'ton';
      trip.vendorRateIsDefault = !!vr.isDefault; trip.vendorIsInternal = !!vr.isInternal;
    }
    if (dec.join) {
      joinSegment(dec.join, l, yard);
      l.freightSegmentId = dec.join.id; trip.freightSegmentId = dec.join.id;
    } else if (dec.open) {
      const seg = openSegment(dec.shift, l, poForSeg, yard, { odometer: dec.odometer, by: u, at: iso });
      l.freightSegmentId = seg.id; trip.freightSegmentId = seg.id;
      logAction(u, 'opened-freight-segment', seg.id, { customer: seg.customer, origin: seg.originName, destination: seg.destination.label, odStart: seg.odStart, loadId: l.id });
    }
    // Fired after the yard is stamped so the customer is told the correct one
    notifyLoadEvent(l, store.pos.find(p => p.id === l.poId), 'arrivedPickup', { user: u.username, trip, loadNum: (l.loadsDelivered || 0) + 1 });
  } else if (action === 'loaded') {
    if (!trip.timestamps?.arrivedPickup) return res.status(400).json({ error: 'Must mark arrived at pickup first' });
    if (trip.timestamps?.loadedAt) return res.status(400).json({ error: 'This load is already marked loaded' });
    // The ticket is captured here, at the scale, once. Number + source always;
    // net tons and a photo for a supplier scale ticket. Never twice: the
    // number is checked against every trip on every load, live or archived.
    const built = buildTicket(req.body.ticket, { by: u.username });
    if (built.error) return res.status(400).json({ error: built.error });
    const owner = findTicketOwner(built.ticket.number, { loadId: l.id, tripNum: trip.tripNum });
    if (owner) return res.status(409).json({ error: ticketOwnerMessage(built.ticket.number, owner), ownerLoadId: owner.load.id, ownerTripNum: owner.trip.tripNum });
    trip.ticket = built.ticket;
    // The load-level ticket photo (approval gate, billing attachment, board
    // "missing ticket" flag) is satisfied by the first trip photo — the
    // driver is not asked for the same photo again at the end of the day.
    if (!l.ticketImage && !l.ticketImageUrl) {
      if (built.ticket.photoUrl) { l.ticketImageUrl = built.ticket.photoUrl; l.ticketImageAt = iso; }
      else if (built.ticket.photo) { l.ticketImage = built.ticket.photo; l.ticketImageAt = iso; }
    }
    stampBoth('loadedAt');
    notifyLoadEvent(l, store.pos.find(p => p.id === l.poId), 'loaded', { user: u.username, trip, loadNum: (l.loadsDelivered || 0) + 1 });
  } else if (action === 'arrived-jobsite') {
    if (!trip.timestamps?.loadedAt) return res.status(400).json({ error: 'Must mark loaded / leaving yard first' });
    if (trip.timestamps?.arrivedJobsite) return res.status(400).json({ error: 'Already marked arrived at the job site' });
    stampBoth('arrivedJobsite');
    notifyLoadEvent(l, store.pos.find(p => p.id === l.poId), 'arrivedJobsite', { user: u.username, trip, loadNum: (l.loadsDelivered || 0) + 1 });
  } else if (action === 'trip-complete') {
    // Ends the current trip. Increments loadsDelivered. Does NOT submit for
    // approval — that's the `delivered` action below, which fires only after
    // the LAST trip's ticket + signature are captured.
    if (!trip.timestamps?.arrivedJobsite) return res.status(400).json({ error: 'Must mark arrived at job site first' });
    if (trip.timestamps?.completed)        return res.status(400).json({ error: 'Trip already complete' });
    stampBoth('completed');
    l.loadsDelivered = completedTripCount(l);   // the count IS the completed trips
    notifyLoadEvent(l, store.pos.find(p => p.id === l.poId), 'delivered', { user: u.username, trip, loadNum: l.loadsDelivered });
    // If that was the LAST trip, also stamp the load-level "completed" so the
    // existing board/status code recognizes the load as ready-to-submit.
    if (l.loadsDelivered >= l.loadsAssigned) {
      l.allTripsDone = true;
    }
  } else if (action === 'delivered' || action === 'incomplete') {
    // Final submission — collect ticket + signature, lock and submit for approval.
    if (!l.ticketImage && !l.ticketImageUrl)
      return res.status(400).json({ error: 'Ticket photo required' });
    if (!l.pod?.signedBy || (!l.pod.signature && !l.pod.signatureUrl))
      return res.status(400).json({ error: 'Customer signature required' });

    // The delivered count is the number of completed trips — a fact from the
    // driver's taps, never a number typed into a dialog. A trip the driver is
    // standing at the jobsite with is completed by this submission (the drop
    // confirmation, as the single-trip flow always worked); a trip merely
    // started or loaded is not a delivery and is not counted. "Stop early"
    // ends the driver's work on the load with exactly what was completed.
    // Counted first, stamped only once the submission is accepted: a refused
    // submission (a typed count that disagrees) must not leave the trip
    // completed behind it.
    const willComplete = !trip.timestamps?.completed && !!trip.timestamps?.arrivedJobsite;
    const completed = completedTripCount(l) + (willComplete ? 1 : 0);
    if (completed <= 0) return res.status(400).json({ error: 'No trip has been completed on this load yet, so there is nothing to submit. If nothing was delivered, ask the office to cancel the load.', code: 'nothing_delivered' });
    if (action === 'incomplete' && req.body.delivered !== undefined && req.body.delivered !== null && Number(req.body.delivered) !== completed) {
      return res.status(400).json({ error: `VBT counts ${completed} completed trip${completed === 1 ? '' : 's'} on this load. Stop early submits that number; it cannot be changed here.`, code: 'delivered_mismatch', completedTrips: completed });
    }
    if (willComplete) stampBoth('completed');
    l.loadsDelivered = completed;
    l.isPartial = completed < l.loadsAssigned;
    schedule.onSubmit(l, u);   // on a scheduled order, what he did not haul goes back to the order

    l.approvalStatus = 'submitted';
    l.submittedAt    = new Date().toISOString();
    l.locked         = true;
  } else {
    return res.status(400).json({ error: 'Unknown action: ' + action });
  }
  await saveData();
  res.json({ success: true, load: l });
});

// ── SHIFTS — the driver's whole workday ─────────────────────────────────────
// One record per driver per day: truck, trailer, start/end time and odometer,
// breaks, truck changes, the pre-trip inspection with signature. Everything
// the driver does between Start day and End day belongs to it. Daily miles
// come from here and only here; nothing bills from a shift.
// The inspection checklist. Every item says why it is asked:
//   required — a component the regulations list for the driver's inspection
//              and written report (49 CFR 396.11(a)(1), 392.7; 13 CCR 1215):
//              service brakes including trailer brake connections, parking
//              brake, steering, lighting devices and reflectors, tires, horn,
//              windshield wipers, mirrors, coupling devices, wheels and rims,
//              emergency equipment.
//   company  — on Valley Best's own Daily Log checklist, not on that list.
//   reminder — neither; kept because the fleet asked for it.
// `covers` is the regulation's (or the paper's) wording the item stands for.
// The list was assembled from those sources; whether it is complete for this
// fleet's vehicle classes is for the carrier's compliance adviser to confirm.
const INSPECTION_CHECKLIST = [
  { name: 'Brakes',                    basis: 'required', blocking: true,  covers: 'service brakes ("Brake Inspection" on the company checklist)' },
  { name: 'Trailer brake connections', basis: 'required', blocking: true,  covers: 'trailer brake connections — air and electrical lines ("Connections" on the company checklist)' },
  { name: 'Parking brake',             basis: 'required', blocking: true,  covers: 'parking brake' },
  { name: 'Steering',                  basis: 'required', blocking: true,  covers: 'steering mechanism ("Steering System")' },
  { name: 'Lights and reflectors',     basis: 'required', blocking: false, covers: 'lighting devices and reflectors' },
  { name: 'Tires and wheels',          basis: 'required', blocking: true,  covers: 'tires; wheels and rims' },
  { name: 'Horn',                      basis: 'required', blocking: false, covers: 'horn' },
  { name: 'Windshield and wipers',     basis: 'required', blocking: false, covers: 'windshield wipers' },
  { name: 'Mirrors',                   basis: 'required', blocking: false, covers: 'rear-vision mirrors' },
  { name: 'Coupling / fifth wheel',    basis: 'required', blocking: true,  covers: 'coupling devices' },
  { name: 'Emergency equipment',       basis: 'required', blocking: false, covers: 'emergency equipment — fire extinguisher, warning triangles ("Fire Extinguisher")' },
  { name: 'Oil and water',             basis: 'company',  blocking: false, covers: 'engine oil and coolant levels ("Oil & Water")' },
  { name: 'Insurance and registration', basis: 'company', blocking: false, covers: 'proof of insurance and registration in the truck' },
  { name: 'Fluid leaks',               basis: 'reminder', blocking: false, covers: 'visible leaks under the truck' },
  { name: 'Trailer and tarp',          basis: 'reminder', blocking: false, covers: 'trailer body, gates and tarp' },
];
const INSPECTION_ITEMS = INSPECTION_CHECKLIST.map(i => i.name);
// ── DVIR — the driver's answers, the defects, the clearance ──────────────────
// The inspection is the driver's own statement, item by item. The app never
// answers for him: every item must arrive as 'ok' or 'defect'; nothing is
// assumed from silence. A defect needs his words (remarks) and his explicit
// statement whether the truck is safe to drive today.
//   safe to drive  → the day starts; the defect is an open report the office
//                    must close (corrected / no correction needed, by whom).
//   not safe       → the day does not start on that truck; the truck is HELD:
//                    nobody starts a day on it, or changes to it, until the
//                    office records the clearance.
// Two kinds of defect:
//   BLOCKING (brakes, steering, tires and wheels, the coupling) — the truck is
//     out of service. It is held whatever the driver declares; his "safe to
//     drive" is recorded and changes nothing.
//   MINOR (everything else) — the driver states whether the truck is safe to
//     drive today; "not safe" holds it the same way.
// A held truck starts no day, takes no truck change, no assignment and no
// trip, until an admin records the clearance (what was repaired, by whom).
// A report is closed only by a person, with a name and a note. Nothing clears
// a truck automatically — not time, not a later satisfactory inspection. The
// inspection as the driver made it is never edited; every later step (closed,
// reopened, closed again) is appended to the report's history.
const BLOCKING_INSPECTION_ITEMS = INSPECTION_CHECKLIST.filter(i => i.blocking).map(i => i.name);
function readInspection(insp) {
  insp = insp || {};
  const answers = insp.answers && typeof insp.answers === 'object' && !Array.isArray(insp.answers) ? insp.answers : null;
  if (!answers) return { error: 'Answer every inspection item (OK or Defect) — the inspection is not filled in for you', code: 'inspection_incomplete' };
  const clean = {}; const unanswered = [];
  for (const item of INSPECTION_ITEMS) {
    const a = answers[item];
    if (a === 'ok' || a === 'defect') clean[item] = a; else unanswered.push(item);
  }
  if (unanswered.length) return { error: `Answer every inspection item — not answered: ${unanswered.join(', ')}`, code: 'inspection_incomplete', unanswered };
  const other = Array.isArray(insp.defects) ? insp.defects.map(x => String(x).trim()).filter(x => x && !INSPECTION_ITEMS.includes(x)) : [];
  const defects = [...INSPECTION_ITEMS.filter(i => clean[i] === 'defect'), ...other];
  const satisfactory = defects.length === 0;
  if (typeof insp.satisfactory === 'boolean' && insp.satisfactory !== satisfactory) return { error: satisfactory ? 'Every item is marked OK but the inspection says "not satisfactory" — mark the defective item' : `Marked satisfactory, but a defect is listed (${defects.join(', ')})`, code: 'inspection_contradiction' };
  const remarks = String(insp.remarks || '').trim().slice(0, 1000);
  const blocking = defects.filter(d => BLOCKING_INSPECTION_ITEMS.includes(d));
  if (!satisfactory) {
    if (remarks.length < 3) return { error: `Describe the defect (${defects.join(', ')}) in the remarks`, code: 'defect_remarks_required' };
    // Only a minor defect asks the driver; a blocking one is not his to waive.
    if (!blocking.length && typeof insp.safeToOperate !== 'boolean') return { error: 'Say whether the truck is safe to drive today with this defect', code: 'safe_to_operate_required' };
  }
  const declared = satisfactory || typeof insp.safeToOperate !== 'boolean' ? null : insp.safeToOperate;
  return { answers: clean, defects, satisfactory, remarks, blocking, safeToOperate: declared,
    severity: satisfactory ? null : blocking.length ? 'out-of-service' : 'minor',
    hold: !satisfactory && (blocking.length > 0 || declared === false),
    holdReason: satisfactory ? null : blocking.length ? 'blocking-defect' : declared === false ? 'driver-declared-not-safe' : null };
}
function openDefectReports(truckId) { return (store.defectReports || []).filter(r => r.status === 'open' && (!truckId || r.truckId === truckId)); }
function truckHold(truckId) { return truckId ? openDefectReports(truckId).find(r => r.hold) || null : null; }
function defectReportPublic(r) {
  const { signature, ...rest } = r;
  return { ...rest, hasSignature: !!(r.signatureUrl || signature), held: r.status === 'open' && !!r.hold };
}
const HOLD_MSG = (r) => `${r.truckNum} is held out of service: ${r.defects.join(', ')} reported by ${r.driverName} on ${r.date}${r.holdReason === 'blocking-defect' ? ` (${r.blocking.join(', ')} — a blocking defect)` : ' as not safe to drive'}. An admin must record the clearance first.`;
// The one question every path that puts a truck on work asks.
function refuseHeldTruck(res, truckId) {
  const hold = truckHold(truckId);
  if (!hold) return false;
  res.status(409).json({ error: HOLD_MSG(hold), code: 'vehicle_held', report: defectReportPublic(hold) });
  return true;
}
// Today's open day only. An open day from an earlier date is "stale": it is
// never treated as today's day (no trips attach to it, no segment opens on
// it) and it blocks a new Start day until the office closes it.
// OPEN SHIFT → ACTIVE UNTIL 20 HOURS → STALE → OFFICE CLOSE. A driver's
// workday is their open shift, not the calendar date: a day started at
// 11 PM is still the same day at 12:10 AM. Once an open shift is 20 hours
// old it is stale: the driver can no longer act on it, and the office
// closes it with a reason before a new day can start.
const SHIFT_STALE_HOURS = Number(process.env.SHIFT_STALE_HOURS || 20);
function shiftAgeHours(s, now = Date.now()) { return (now - Date.parse(s.startAt)) / 3600000; }
function shiftIsStale(s, now = Date.now()) { return s.status === 'open' && shiftAgeHours(s, now) >= SHIFT_STALE_HOURS; }
function openShiftFor(driverId) { return (store.shifts || []).find(s => s.driverId === driverId && s.status === 'open' && !shiftIsStale(s)) || null; }
function staleOpenShiftFor(driverId) { return (store.shifts || []).find(s => s.driverId === driverId && s.status === 'open' && shiftIsStale(s)) || null; }
function isInternalYardId(id) { return id === 'vbt'; }
function openShiftOnTruck(truckId) { return (store.shifts || []).find(s => s.truckId === truckId && s.status === 'open') || null; }
function openShiftWithTrailer(trailerId, exceptShiftId) { return (store.shifts || []).find(s => s.trailerId === trailerId && s.status === 'open' && s.id !== exceptShiftId) || null; }
function parseOdometer(v) {
  if (v === '' || v == null) return null;
  const n = Number(String(v).replace(/,/g, ''));
  if (!isFinite(n) || n < 0 || n > 9999999 || Math.round(n) !== n) return NaN;
  return n;
}
function fmtClock(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: OPERATING_TZ });
}
// Odometer legs of a shift: one per vehicle. A truck change ends one leg at
// the old truck's reading and starts the next at the new truck's reading, so
// readings from two vehicles are never subtracted from each other.
function shiftLegs(s) {
  const legs = [];
  let cur = { truckId: s.startTruckId || s.truckId, truckNum: s.startTruckNum || s.truckNum, from: s.startOdometer, fromAt: s.startAt, to: null, toAt: '' };
  for (const e of (s.events || [])) {
    if (e.type !== 'truck-change') continue;
    cur.to = e.fromOdometer; cur.toAt = e.at; legs.push(cur);
    cur = { truckId: e.toTruckId, truckNum: e.toTruckNum, from: e.toOdometer, fromAt: e.at, to: null, toAt: '' };
  }
  if (s.status === 'closed') { cur.to = s.endOdometer; cur.toAt = s.endAt; }
  legs.push(cur);
  return legs;
}
function shiftBreakMinutes(s, now = Date.now()) {
  return Math.round((s.breaks || []).reduce((sum, b) => {
    const a = Date.parse(b.startAt), z = b.endAt ? Date.parse(b.endAt) : now;
    return sum + Math.max(0, (z - a) / 60000);
  }, 0));
}
// Everything a Daily Log needs, derived on every read, never stored.
function shiftDerived(s) {
  const legs = shiftLegs(s);
  const dailyMiles = s.status === 'closed'
    ? legs.reduce((sum, l) => sum + (l.to != null && l.from != null ? Math.max(0, l.to - l.from) : 0), 0)
    : null;
  const breakMinutes = shiftBreakMinutes(s);
  const spanMinutes = s.endAt ? Math.round((Date.parse(s.endAt) - Date.parse(s.startAt)) / 60000) : null;
  const workMinutes = spanMinutes == null ? null : Math.max(0, spanMinutes - breakMinutes);
  const segs = segmentsForShift(s).map(segmentPublic);
  const closedSegs = segs.filter(x => x.status === 'closed');
  const billableMiles = closedSegs.reduce((sum, x) => sum + (x.billableMiles || 0), 0);
  const billableMinutes = closedSegs.reduce((sum, x) => sum + (x.billableMinutes || 0), 0);
  return {
    legs, dailyMiles, breakMinutes, spanMinutes, workMinutes,
    billableMiles, billableMinutes,
    // Non-billable is a remainder, never a stored figure.
    nonBillableMiles: dailyMiles == null ? null : Math.max(0, dailyMiles - billableMiles),
    openBreak: (s.breaks || []).some(b => !b.endAt),
    openSegment: segs.find(x => x.status === 'open') || null,
    segments: segs,
  };
}
function shiftPublic(s) {
  if (!s) return null;
  const { inspection, dayLog, fuel, ...rest } = s;
  return {
    ...rest,
    inspection: inspection ? { ...inspection, signature: inspection.signature ? '[stored]' : '' , hasSignature: !!(inspection.signatureUrl || inspection.signature) } : null,
    fuel: (fuel || []).filter(f => !f.removed).map(fuelPublic),
    dayLog: dayLogSummary(dayLog),
    stale: shiftIsStale(s),
    ageHours: Math.round(shiftAgeHours(s) * 10) / 10,
    staleAfterHours: SHIFT_STALE_HOURS,
    ...shiftDerived(s),
  };
}
// Filled in by the freight-segment layer below; the shift layer only asks.
function segmentsForShift(s) { return (store.freightSegments || []).filter(x => x.shiftId === s.id); }
// ── FREIGHT SEGMENTS — one continuous billable freight operation ─────────────
// A segment is the customer-billable window inside a shift: origin yard →
// destination jobsite, time start/end, odometer start/end, holding one or
// more loads and their trips. Billable miles and hours live here ONCE. Loads
// keep tons. VBT → yard repositioning is outside every segment and can never
// reach an invoice. A segment closes only by an explicit action; "Delivered"
// on a load does not close it. Loads without a segment behave as before.
function destinationKey(po) { return [(po.address || ''), (po.city || '')].map(x => String(x).toLowerCase().trim()).join('|'); }
function destinationLabelOf(po) { return [po.address, po.city].filter(Boolean).join(', ') || po.job || po.customer || '—'; }
function segmentKeyFor(po) { return `${customerKey(po.customer)}#${destinationKey(po)}`; }
function segmentById(id) { return (store.freightSegments || []).find(x => x.id === id) || null; }
function openSegmentForShift(s) { return segmentsForShift(s).find(x => x.status === 'open') || null; }
function segmentsForLoad(l) { return (store.freightSegments || []).filter(x => (x.loadIds || []).includes(l.id)); }
function segmentTrips(seg) {
  const out = [];
  for (const lid of seg.loadIds || []) {
    const l = findLoadAnywhere(lid); if (!l) continue;
    for (const t of (l.trips || [])) if (t.freightSegmentId === seg.id) out.push({ load: l, trip: t });
  }
  return out;
}
// Locked = closed and every load in it approved (voided loads do not hold it
// open, but at least one approved load is needed). Derived, never stored,
// exactly like a load's own lock.
function segmentLocked(seg) {
  if (seg.status !== 'closed') return false;
  // Closed by the office on the driver's behalf (a forgotten End day): the
  // ending time and odometer are the office's, not the driver's, so the
  // segment waits for a manager to confirm or correct them before it locks.
  if (seg.needsReview) return false;
  const loads = (seg.loadIds || []).map(findLoadAnywhere).filter(Boolean);
  // A voided load means a correction is under way: the segment opens for
  // correction with it, and locks again when the load is restored or re-run.
  return loads.length > 0 && loads.every(l => l.approvalStatus === 'approved' && !l.voided);
}
function segmentPublic(seg) {
  if (!seg) return null;
  const trips = segmentTrips(seg);
  const loads = (seg.loadIds || []).map(findLoadAnywhere).filter(Boolean);
  const tons = loads.reduce((acc, l) => { const t = loadTons(l); acc.actual += t.actualTons; acc.planned += t.plannedTons || 0; return acc; }, { actual: 0, planned: 0 });
  // Delivered tons only — the same rule as loadTons: a ticket on a trip that
  // never completed is on the log's rows but not in the total.
  const tripTons = trips.reduce((s, x) => s + (tripIsCompleted(x.trip) && x.trip.ticket && x.trip.ticket.netTons != null ? Number(x.trip.ticket.netTons) : 0), 0);
  const billableMinutes = seg.timeEnd ? Math.max(0, Math.round((Date.parse(seg.timeEnd) - Date.parse(seg.timeStart)) / 60000)) : null;
  return {
    ...seg,
    destinationLabel: seg.destination ? seg.destination.label : '',
    billableMiles: seg.odEnd == null ? null : Math.max(0, seg.odEnd - seg.odStart),
    billableMinutes,
    billableHours: billableMinutes == null ? null : Math.round(billableMinutes / 60 * 100) / 100,
    tripCount: trips.length,
    tripsDelivered: trips.filter(x => tripIsCompleted(x.trip)).length,
    actualTons: Math.round(tripTons * 100) / 100,
    loadActualTons: Math.round(tons.actual * 100) / 100,
    plannedTons: Math.round(tons.planned * 100) / 100,
    ticketNumbers: trips.map(x => x.trip.ticket && x.trip.ticket.number).filter(Boolean),
    poNumbers: [...new Set(loads.map(l => (findPoAnywhere(l.poId) || {}).poNumber).filter(Boolean))],
    locked: segmentLocked(seg),
    approvedLoads: loads.filter(l => l.approvalStatus === 'approved' && !l.voided).length,
  };
}
// Odometer window validation against the shift and its other segments. A
// segment belongs to one vehicle: its readings must fall inside the current
// odometer leg of the shift's truck.
function validateSegmentWindow(shift, seg, { odStart, odEnd }, excludeId) {
  const legs = shiftLegs(shift);
  const leg = legs.find(lg => lg.truckId === seg.truckId && (lg.to == null || (odStart >= lg.from && odStart <= lg.to))) || legs[legs.length - 1];
  if (odStart < leg.from) return `Odometer ${odStart.toLocaleString()} is below ${seg.truckNum}'s reading at the start of this leg (${leg.from.toLocaleString()})`;
  if (leg.to != null && odEnd != null && odEnd > leg.to) return `Odometer ${odEnd.toLocaleString()} is beyond ${seg.truckNum}'s final reading on this leg (${leg.to.toLocaleString()})`;
  if (odEnd != null && odEnd < odStart) return `The ending odometer (${odEnd.toLocaleString()}) cannot be below the starting odometer (${odStart.toLocaleString()})`;
  for (const other of segmentsForShift(shift)) {
    if (other.id === (excludeId || seg.id) || other.odEnd == null) continue;
    // Odometers are per vehicle: after a truck change, the new truck's
    // readings have nothing to do with the freight closed on the old one.
    if (other.truckId && seg.truckId && other.truckId !== seg.truckId) continue;
    const a = odStart, z = odEnd == null ? odStart : odEnd;
    if (a < other.odEnd && z > other.odStart) return `Overlaps the ${other.customer} freight (${other.odStart.toLocaleString()} → ${other.odEnd.toLocaleString()})`;
    if (odEnd == null && a < other.odEnd) return `Odometer ${a.toLocaleString()} is inside the closed ${other.customer} freight (${other.odStart.toLocaleString()} → ${other.odEnd.toLocaleString()})`;
  }
  return null;
}
function openSegment(shift, l, po, yard, { odometer, by, at }) {
  const seg = {
    id: genId('FS', id => (store.freightSegments || []).some(s => s.id === id)), shiftId: shift.id, date: shift.date,
    driverId: shift.driverId, driverName: shift.driverName,
    truckId: shift.truckId, truckNum: shift.truckNum, trailerId: shift.trailerId, trailerNum: shift.trailerNum,
    customer: po.customer || '', key: segmentKeyFor(po),
    destination: { poId: po.id, address: po.address || '', city: po.city || '', label: destinationLabelOf(po), geo: geoPublic(po.geo) },
    originYardId: yard ? yard.id : null, originName: yard ? yard.name : '',
    originYards: yard ? [{ id: yard.id, name: yard.name }] : [],
    timeStart: at, odStart: odometer, timeEnd: '', odEnd: null,
    loadIds: [l.id], status: 'open',
    openedBy: by.username, closedBy: '', closedAt: '', closeReason: '', edits: [],
    truckMismatch: l.truckUnitId && l.truckUnitId !== shift.truckId ? { loadTruckId: l.truckUnitId, shiftTruckId: shift.truckId } : null,
  };
  store.freightSegments.push(seg);
  return seg;
}
function joinSegment(seg, l, yard) {
  if (!seg.loadIds.includes(l.id)) seg.loadIds.push(l.id);
  if (yard && !seg.originYards.some(y => y.id === yard.id)) seg.originYards.push({ id: yard.id, name: yard.name });
}
// Explicit close. Driver: own segment, no trip still en route. Manager: with
// a reason, may close with a trip en route (the trip keeps its stamps).
function closeSegment(seg, { odometer, by, reason, at, forced }) {
  if (seg.status !== 'open') return { error: 'This freight segment is already closed' };
  const shift = (store.shifts || []).find(s => s.id === seg.shiftId);
  const odo = parseOdometer(odometer);
  if (odo == null || Number.isNaN(odo)) return { error: 'Enter the ending odometer as a whole number' };
  const bad = shift ? validateSegmentWindow(shift, seg, { odStart: seg.odStart, odEnd: odo }) : (odo < seg.odStart ? 'Ending odometer below the starting odometer' : null);
  if (bad) return { error: bad };
  const enRoute = segmentTrips(seg).filter(x => !x.trip.timestamps?.completed);
  if (enRoute.length && !forced) return { error: `Load ${enRoute[0].trip.tripNum} of ${enRoute[0].load.loadsAssigned} on PO ${(store.pos.find(p => p.id === enRoute[0].load.poId) || {}).poNumber || enRoute[0].load.id} is still en route — confirm the drop before finishing the freight`, code: 'trip_en_route' };
  seg.timeEnd = at || new Date().toISOString(); seg.odEnd = odo; seg.status = 'closed';
  seg.closedBy = by.username; seg.closedAt = seg.timeEnd; seg.closeReason = reason || 'driver';
  return { ok: true };
}
async function closeOpenSegmentForShift(shift, { odometer, by, reason, at }) {
  const seg = openSegmentForShift(shift);
  if (!seg) return null;
  const r = closeSegment(seg, { odometer, by, reason, at, forced: true });
  if (r.error) return { error: r.error };
  logAction(by, 'closed-freight-segment', seg.id, { customer: seg.customer, odometer, reason, forced: true });
  return seg;
}
// Called from the driver's "Arrived at pickup". Decides, BEFORE anything is
// stamped, whether this trip joins the open segment, opens a new one (needs
// an odometer), or must wait for another customer's freight to be finished.
function segmentDecision(u, l, po, yard, body) {
  const shift = openShiftFor(l.truckId);
  if (!shift) return { none: true };                       // no day open: legacy path, no segment
  const open = openSegmentForShift(shift);
  const key = segmentKeyFor(po);
  if (open && open.key === key) return { join: open, shift };
  if (open) return { status: 409, code: 'segment_open', error: `Finish the ${open.customer} freight (${open.originName} → ${open.destination.label}) before starting ${po.customer || 'another customer'}'s`, segment: segmentPublic(open) };
  // Our own yard is never where billable freight begins: VBT → anywhere is
  // repositioning, inside the day's miles only. No segment, no odometer.
  if (yard && isInternalYardId(yard.id)) return { none: true, internal: true };
  const odo = parseOdometer(body.odometer);
  const floor = Math.max(currentOdometerFloor(shift), ...segmentsForShift(shift).filter(x => x.odEnd != null && x.truckId === shift.truckId).map(x => x.odEnd));
  // A request for one more input, not a refusal: answered 200 with success:false
  // so the phone's console stays clean and the app opens the odometer prompt.
  if (odo == null) return { status: 200, code: 'odometer_required', error: `Starting freight for ${po.customer}: ${yard ? yard.name : 'pickup'} → ${destinationLabelOf(po)}. Enter the odometer reading now.`, preview: { customer: po.customer, originName: yard ? yard.name : '', destinationLabel: destinationLabelOf(po), floor, truckNum: shift.truckNum } };
  if (Number.isNaN(odo)) return { status: 400, error: 'Odometer must be a whole number' };
  const probe = { id: '__new__', truckId: shift.truckId, truckNum: shift.truckNum, odStart: odo };
  const bad = validateSegmentWindow(shift, probe, { odStart: odo, odEnd: null }, '__new__');
  if (bad) return { status: 400, error: bad, code: 'odometer_invalid', floor };
  return { open: true, shift, odometer: odo };
}

app.get('/api/freight-segments', reqMgr, (req, res) => {
  const date = req.query.date || todayStr();
  const list = (store.freightSegments || []).filter(x => (req.query.all ? true : x.date === date || x.status === 'open') && (!req.query.driverId || x.driverId === req.query.driverId));
  res.json({ date, segments: list.map(segmentPublic) });
});
app.get('/api/freight-segments/:id', reqAuth, (req, res) => {
  const seg = segmentById(req.params.id);
  if (!seg) return res.status(404).json({ error: 'Freight segment not found' });
  if (req.session.user.role === 'driver' && seg.driverId !== req.session.user.truckId) return res.status(403).json({ error: 'Not your freight' });
  res.json({ segment: segmentPublic(seg), trips: segmentTrips(seg).map(({ load, trip }) => ({ loadId: load.id, material: load.material, tripNum: trip.tripNum, yardName: trip.actualYardName || '', ticket: trip.ticket ? { number: trip.ticket.number, netTons: trip.ticket.netTons, source: trip.ticket.source } : null, timestamps: trip.timestamps || {} })) });
});
// "Finish freight": the explicit close. Driver on their own segment; manager
// with a reason (may close with a trip still en route).
app.post('/api/freight-segments/:id/close', reqAuth, async (req, res) => {
  const u = req.session.user;
  const seg = segmentById(req.params.id);
  if (!seg) return res.status(404).json({ error: 'Freight segment not found' });
  if (u.role === 'driver' && seg.driverId !== u.truckId) return res.status(403).json({ error: 'Not your freight' });
  const segShift = (store.shifts || []).find(x => x.id === seg.shiftId);
  if (segShift && staleForDriver(segShift, u)) return res.status(409).json({ error: STALE_MSG(segShift), code: 'stale_shift_open' });
  const reason = String(req.body?.reason || '').trim();
  if (u.role !== 'driver' && !reason) return res.status(400).json({ error: 'A reason is required to close freight on the driver\'s behalf' });
  const r = closeSegment(seg, { odometer: req.body?.odometer, by: u, reason: u.role === 'driver' ? 'driver' : reason, forced: u.role !== 'driver' });
  if (r.error) return res.status(400).json({ error: r.error, code: r.code });
  logAction(u, 'closed-freight-segment', seg.id, { customer: seg.customer, odStart: seg.odStart, odEnd: seg.odEnd, billableMiles: seg.odEnd - seg.odStart, reason: seg.closeReason, forced: u.role !== 'driver' });
  issueFreightBillIfLocked(seg, u, 'freight closed with every load approved');
  await saveData();
  res.json({ success: true, segment: segmentPublic(seg) });
});
// Reopen (manager): only while nothing in it is approved and the day is still
// open, so a driver can carry on with the same freight after a mistaken close.
app.post('/api/freight-segments/:id/reopen', reqMgr, async (req, res) => {
  const seg = segmentById(req.params.id);
  if (!seg) return res.status(404).json({ error: 'Freight segment not found' });
  if (seg.status !== 'closed') return res.status(400).json({ error: 'This freight segment is open' });
  if (segmentLocked(seg)) return res.status(403).json({ error: 'This freight segment is locked — its loads are approved. Void a load to correct it.' });
  const shift = (store.shifts || []).find(s => s.id === seg.shiftId);
  if (!shift || shift.status !== 'open') return res.status(400).json({ error: 'The driver\'s day is closed; reopen is only possible during the day' });
  if (openSegmentForShift(shift)) return res.status(400).json({ error: 'Another freight segment is open on this day' });
  if (shift.truckId !== seg.truckId) return res.status(400).json({ error: 'The driver has changed truck since; this segment cannot be reopened' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required' });
  seg.edits.push({ at: new Date().toISOString(), by: req.session.user.username, type: 'reopen', reason, before: { timeEnd: seg.timeEnd, odEnd: seg.odEnd } });
  seg.timeEnd = ''; seg.odEnd = null; seg.status = 'open'; seg.closedBy = ''; seg.closedAt = ''; seg.closeReason = '';
  logAction(req.session.user, 'reopened-freight-segment', seg.id, { customer: seg.customer, reason });
  await saveData();
  res.json({ success: true, segment: segmentPublic(seg) });
});
// Manager correction of the window (times, odometers) with a reason, until locked.
app.put('/api/freight-segments/:id', reqMgr, async (req, res) => {
  const seg = segmentById(req.params.id);
  if (!seg) return res.status(404).json({ error: 'Freight segment not found' });
  if (segmentLocked(seg)) return res.status(403).json({ error: 'This freight segment is locked — its loads are approved. Void a load to correct it.' });
  const b = req.body || {};
  const reason = String(b.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to change a freight segment' });
  const next = { odStart: seg.odStart, odEnd: seg.odEnd, timeStart: seg.timeStart, timeEnd: seg.timeEnd };
  if (b.odStart !== undefined) { next.odStart = parseOdometer(b.odStart); if (next.odStart == null || Number.isNaN(next.odStart)) return res.status(400).json({ error: 'odStart must be a whole number' }); }
  if (b.odEnd !== undefined)   { next.odEnd = parseOdometer(b.odEnd); if (Number.isNaN(next.odEnd)) return res.status(400).json({ error: 'odEnd must be a whole number' }); }
  for (const k of ['timeStart', 'timeEnd']) {
    if (b[k] === undefined) continue;
    const t = Date.parse(b[k]); if (!isFinite(t)) return res.status(400).json({ error: `${k} must be a date/time` });
    next[k] = new Date(t).toISOString();
  }
  if (seg.status === 'closed' && (next.odEnd == null || !next.timeEnd)) return res.status(400).json({ error: 'A closed freight segment needs both an ending odometer and an ending time' });
  if (next.timeEnd && Date.parse(next.timeEnd) <= Date.parse(next.timeStart)) return res.status(400).json({ error: 'The ending time must be after the starting time' });
  const shift = (store.shifts || []).find(s => s.id === seg.shiftId);
  const bad = shift ? validateSegmentWindow(shift, seg, { odStart: next.odStart, odEnd: next.odEnd }) : null;
  if (bad) return res.status(400).json({ error: bad });
  seg.edits.push({ at: new Date().toISOString(), by: req.session.user.username, type: 'edit', reason, before: { odStart: seg.odStart, odEnd: seg.odEnd, timeStart: seg.timeStart, timeEnd: seg.timeEnd }, after: next });
  Object.assign(seg, next);
  // A manager edit with a reason is the review an office-closed segment waits for.
  const reviewed = !!seg.needsReview;
  if (reviewed) { seg.reviewedAt = new Date().toISOString(); seg.reviewedBy = req.session.user.username; seg.needsReview = null; }
  logAction(req.session.user, 'edited-freight-segment', seg.id, { customer: seg.customer, reason, after: next, reviewed });
  issueFreightBillIfLocked(seg, req.session.user, reviewed ? 'reviewed and confirmed' : 'edited');
  await saveData();
  res.json({ success: true, segment: segmentPublic(seg) });
});
// The Freight Bill: rendered from the segment and its trips. DRAFT until locked.
// ── PAPERWORK FROM THE RECORDS ───────────────────────────────────────────────
// Every document here is read from the operational record at the moment it is
// opened. Nothing is typed into a document and nothing is stored for one, so a
// document can never disagree with dispatch, and there is exactly one per
// record: the Freight Bill of a freight segment is FB-<segment id>, the
// delivery ticket of a load is DT-<load id>; a reprint is the same document.
// FINAL appears only once the record is locked (approved); until then the page
// says DRAFT and why. A quantity that does not reconcile is printed as an
// exception and keeps the page DRAFT — it is never smoothed over.
function docVersion(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 10); }
function imgTag(url, inline, alt) {
  const src = url || (/^data:image\//.test(String(inline || '')) ? inline : '');
  return src ? `<img src="${esc(src)}" alt="${esc(alt)}" style="max-width:100%;max-height:520px;border:1px solid #ccc;border-radius:6px">` : '';
}
// What must agree before a load's paperwork is final. Words, not codes.
function loadPaperworkChecks(l) {
  const out = [];
  const dr = deliveredRecord(l);
  const trips = l.trips || [];
  if (dr.mismatch) out.push(`Delivered count on the load (${dr.record}) does not match its completed trips (${dr.completed})`);
  const done = trips.filter(tripIsCompleted);
  const noTicket = done.filter(t => !(t.ticket && t.ticket.number));
  if (noTicket.length) out.push(`${noTicket.length} delivered trip${noTicket.length === 1 ? ' has' : 's have'} no ticket number (trip ${noTicket.map(t => t.tripNum).join(', ')})`);
  const noImage = done.filter(t => t.ticket && t.ticket.source === 'supplier' && !(t.ticket.photoUrl || t.ticket.photo));
  if (noImage.length) out.push(`${noImage.length} supplier ticket${noImage.length === 1 ? ' has' : 's have'} no photo (trip ${noImage.map(t => t.tripNum).join(', ')})`);
  const open = trips.filter(t => !tripIsCompleted(t));
  if (open.length) out.push(`${open.length} trip${open.length === 1 ? ' was' : 's were'} started and not delivered (trip ${open.map(t => t.tripNum).join(', ')}) — listed, not counted`);
  const pod = l.pod || {};
  if (done.length && !(pod.signedBy && (pod.signature || pod.signatureUrl))) out.push('No customer signature (POD) on record');
  if (l.voided) out.push(`This load is VOID${l.voidReason ? ': ' + l.voidReason : ''}`);
  return out;
}
// The delivery ticket and proof of delivery of one load: what was hauled, the
// trips with their scale tickets, the customer's signature, the images. No
// prices — it is the document a driver or a customer may hold.
function deliveryTicketLive(l) {
  const po = findPoAnywhere(l.poId) || {};
  const truck = getTruckForLoad(l), trailer = getTrailerForLoad(l);
  const dr = deliveredRecord(l), tons = loadTons(l), checks = loadPaperworkChecks(l);
  const approved = l.approvalStatus === 'approved' && !l.voided;
  // Final once a person approved it. Gaps the approver accepted stay printed —
  // the document never hides them — but the approval is what makes it final.
  const final = approved;
  const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${esc(v == null || v === '' ? '—' : v)}</div></div>`;
  const pod = l.pod || {};
  const rows = (l.trips || []).map(t => { const st = t.isoStamps || {}; const done = tripIsCompleted(t);
    return `<tr><td>${esc(t.tripNum)}</td><td>${esc(t.actualYardName || resolvePickupYard(l, po, null).name + ' (planned)')}</td><td>${esc(t.ticket ? t.ticket.number : '—')}${t.ticket && t.ticket.source === 'vbt' ? ' <small>(VBT)</small>' : ''}</td><td class="r">${t.ticket && t.ticket.netTons != null ? Number(t.ticket.netTons).toFixed(2) : '—'}</td><td>${esc(t.truckNum || (truck ? truck.truckNum : ''))}</td><td>${st.loadedAt ? esc(fmtClock(st.loadedAt)) : '—'}</td><td>${st.completed ? esc(fmtClock(st.completed)) : '—'}</td><td>${done ? 'delivered' : '<b>not delivered</b>'}</td></tr>`; }).join('');
  const images = (l.trips || []).filter(t => t.ticket && (t.ticket.photoUrl || t.ticket.photo)).map(t => `<div class="block" style="page-break-inside:avoid"><div class="k">Ticket ${esc(t.ticket.number || '')} · trip ${esc(t.tripNum)}${tripIsCompleted(t) ? '' : ' · NOT delivered'}</div>${imgTag(t.ticket.photoUrl, t.ticket.photo, 'ticket ' + (t.ticket.number || ''))}</div>`).join('')
    + ((l.ticketImageUrl || l.ticketImage) && !(l.trips || []).some(t => t.ticket && ((t.ticket.photoUrl && t.ticket.photoUrl === l.ticketImageUrl) || (t.ticket.photo && t.ticket.photo === l.ticketImage))) ? `<div class="block" style="page-break-inside:avoid"><div class="k">Ticket photo on the load</div>${imgTag(l.ticketImageUrl, l.ticketImage, 'ticket photo')}</div>` : '');
  const version = docVersion({ id: l.id, po: po.poNumber, customer: po.customer, material: l.material, delivered: dr, trips: (l.trips || []).map(t => [t.tripNum, t.ticket && t.ticket.number, t.ticket && t.ticket.netTons, t.isoStamps && t.isoStamps.completed]), pod: [pod.signedBy, pod.signedAt], approved: [l.approvalStatus, l.approvedAt], voided: !!l.voided });
  const body = `<h1>Delivery Ticket / Proof of Delivery <span style="font-size:13px;font-weight:600;color:#555">DT-${esc(l.id)}</span></h1>
  <div class="sub">${esc(fmtLogDate(l.deliveryDate || ''))} · <span class="stamp ${final ? 'final' : 'draft'}">${l.voided ? 'VOID' : final ? `FINAL — approved by ${esc(l.approvedBy || 'the office')}${l.approvedAt ? ' ' + esc(fmtClock(l.approvedAt)) : ''}${checks.length ? ' with the exceptions below' : ''}` : l.approvalStatus === 'submitted' ? 'DRAFT — awaiting approval' : 'DRAFT — not yet submitted'}</span></div>
  <div class="grid">${kv('Customer', po.customer)}${kv('PO', po.poNumber)}${kv('Job', po.job)}${kv('Deliver to', destinationLabelOf(po))}
    ${kv('Material', l.material)}${kv('Driver', l.driverName)}${kv('Truck', truck ? truck.truckNum : '')}${kv('Trailer', trailer ? trailer.number : '')}
    ${(() => { const jo = l.orderId && schedule.orderById(l.orderId); return `${jo && jo.lots ? kv('Lots', jo.lots) : ''}${l.officeNumber ? kv('Office no.', l.officeNumber) : ''}`; })()}
    ${kv('Loads delivered', `${dr.count} of ${l.loadsAssigned} planned`)}${kv('Ticket tons', tons.actualTons ? tons.actualTons.toFixed(2) : '—')}${kv('Planned tons', tons.plannedTons != null ? Number(tons.plannedTons).toFixed(2) : '—')}</div>
  ${checks.length ? `<div class="block" style="border-color:#c00"><b>${final ? 'Exceptions on this record — it was approved with them' : 'Exceptions on this record — to resolve before approval'}</b><ul style="margin:6px 0 0 18px">${checks.map(c => `<li>${esc(c)}</li>`).join('')}</ul></div>` : ''}
  <h2>Trips</h2><table><tr><th>#</th><th>Pickup yard</th><th>Ticket</th><th class="r">Net tons</th><th>Truck</th><th>Loaded</th><th>Delivered</th><th>Status</th></tr>${rows || '<tr><td colspan="8">No trips recorded</td></tr>'}</table>
  <h2>Received by (customer signature)</h2><div class="block" style="page-break-inside:avoid">${pod.signedBy ? `<b>${esc(pod.signedBy)}</b>${pod.signedAt ? ' · ' + esc(new Date(pod.signedAt).toLocaleString('en-US', { timeZone: OPERATING_TZ })) : ''}<br>${imgTag(pod.signatureUrl, pod.signature, 'customer signature') || '<i>signature image not on record</i>'}` : '<i>Not signed</i>'}</div>
  ${images ? `<h2>Scale tickets</h2>${images}` : ''}
  <div class="foot">DT-${esc(l.id)} · record version ${version} · one delivery ticket per load; a reprint is this same document. Generated from the dispatch record — nothing on it was typed for the document.</div>`;
  return { body, final, checks, version };
}
function freightBillLive(seg) {
  const p = segmentPublic(seg);
  const docNo = 'FB-' + seg.id;
  const trips = segmentTrips(seg);
  const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${esc(v == null || v === '' ? '—' : v)}</div></div>`;
  const shift = (store.shifts || []).find(x => x.id === seg.shiftId) || null;
  const loads = (seg.loadIds || []).map(findLoadAnywhere).filter(Boolean);
  // Lunch: the breaks the driver tapped that fall inside this freight's window.
  const within = (b) => b.startAt && Date.parse(b.startAt) >= Date.parse(seg.timeStart) && (!seg.timeEnd || Date.parse(b.startAt) <= Date.parse(seg.timeEnd));
  const lunch = shift ? (shift.breaks || []).filter(within) : [];
  const fuel = shift ? fuelLive(shift) : [];
  const gallons = fuel.reduce((n, f) => n + (Number(f.gallons) || 0), 0);
  // Quantities must reconcile, load by load, before the bill can be final.
  const recon = loads.map(l => { const dr = deliveredRecord(l); const mine = (l.trips || []).filter(t => t.freightSegmentId === seg.id);
    return { l, dr, tripsHere: mine.length, deliveredHere: mine.filter(tripIsCompleted).length, checks: loadPaperworkChecks(l) }; });
  const exceptions = recon.flatMap(r => r.checks.map(c => `${(findPoAnywhere(r.l.poId) || {}).poNumber || r.l.id} (${r.l.id}): ${c}`));
  if (seg.status === 'closed' && seg.odEnd == null) exceptions.push('The freight is closed with no ending odometer');
  const dl = shift && shift.dayLog ? shift.dayLog : null;
  const extra = `<h2>Quantities</h2><table><tr><th>PO</th><th>Load</th><th>Material</th><th class="r">Planned</th><th class="r">Delivered (load)</th><th class="r">Completed trips</th><th class="r">In this freight</th><th>Approval</th></tr>${recon.map(r => `<tr><td>${esc((findPoAnywhere(r.l.poId) || {}).poNumber || '')}</td><td>${esc(r.l.id)}</td><td>${esc(r.l.material)}</td><td class="r">${esc(r.l.loadsAssigned)}</td><td class="r">${r.dr.record}</td><td class="r">${r.dr.completed}${r.dr.mismatch ? ' ⚠' : ''}</td><td class="r">${r.deliveredHere}${r.tripsHere !== r.deliveredHere ? ` (+${r.tripsHere - r.deliveredHere} not delivered)` : ''}</td><td>${r.l.voided ? 'VOID' : esc(r.l.approvalStatus || 'not submitted')}</td></tr>`).join('')}</table>
  ${exceptions.length ? `<div class="block" style="border-color:#c00"><b>${p.locked ? 'Exceptions on record — the loads were approved with them' : 'Exceptions — to resolve before the loads are approved'}</b><ul style="margin:6px 0 0 18px">${exceptions.map(c => `<li>${esc(c)}</li>`).join('')}</ul></div>` : ''}
  <div class="grid" style="margin-top:12px">${kv('Lunch', lunch.length ? lunch.map(b => `${fmtClock(b.startAt)} – ${b.endAt ? fmtClock(b.endAt) : 'open'}`).join(', ') : 'none recorded')}${kv('Fuel purchased (day)', fuel.length ? `${gallons.toFixed(1)} gal` : 'none recorded')}${kv('Fuel location', fuel.length ? [...new Set(fuel.map(f => f.location || f.yardName || '').filter(Boolean))].join(', ') : '')}
    ${kv("Driver's signature", dl ? `${!dl.signedBy || dl.signedBy === seg.driverId ? seg.driverName : dl.signedBy} signed the Daily Log ${fmtClock(dl.signedAt)}` : 'Daily Log not signed yet')}</div>
  ${dl && (dl.signatureUrl || dl.signature) ? `<div class="block" style="page-break-inside:avoid;max-width:340px">${imgTag(dl.signatureUrl, dl.signature, 'driver signature')}</div>` : ''}`;
  const rows = trips.map(({ load, trip }, i) => {
    const po = findPoAnywhere(load.poId) || {};
    const ts = trip.timestamps || {};
    return `<tr><td>${i + 1}</td><td>${esc(po.poNumber || '')}</td><td>${esc(load.material)}</td><td>${esc(trip.actualYardName || seg.originName)}</td><td>${esc(trip.ticket ? trip.ticket.number : '—')}${trip.ticket && trip.ticket.source === 'vbt' ? ' <small>(VBT)</small>' : ''}</td><td class="r">${trip.ticket && trip.ticket.netTons != null ? Number(trip.ticket.netTons).toFixed(2) : '—'}</td><td>${esc(ts.arrivedPickup || '')}</td><td>${esc(ts.loadedAt || '')}</td><td>${esc(ts.arrivedJobsite || '')}</td><td>${esc(ts.completed || '')}</td></tr>`;
  }).join('');
  const body = `<h1>Freight Bill / Log <span style="font-size:13px;font-weight:600;color:#555">${esc(docNo)}</span></h1><div class="sub">${esc(fmtLogDate(seg.date))} · <span class="stamp ${p.locked ? 'final' : 'draft'}">${p.locked ? 'FINAL — all loads approved' : (seg.status === 'open' ? 'DRAFT — freight still open' : seg.needsReview ? 'DRAFT — closed by the office, awaiting review' : 'DRAFT — awaiting approval')}</span></div>
  <div class="grid">${kv('Customer', seg.customer)}${kv('PO', p.poNumbers.join(', '))}${kv('Origin', seg.originName + (seg.originYards.length > 1 ? ` (+ ${seg.originYards.slice(1).map(y => y.name).join(', ')})` : ''))}${kv('Destination', seg.destination.label)}
    ${kv('Driver', seg.driverName)}${kv('Truck', seg.truckNum)}${kv('Trailer', seg.trailerNum)}
    ${kv('Time start', fmtClock(seg.timeStart))}${kv('Time end', seg.timeEnd ? fmtClock(seg.timeEnd) : 'open')}${kv('Total hours', p.billableHours == null ? null : p.billableHours.toFixed(2))}
    ${kv('OD start', seg.odStart.toLocaleString())}${kv('OD end', seg.odEnd == null ? 'open' : seg.odEnd.toLocaleString())}${kv('Billable miles', p.billableMiles == null ? null : p.billableMiles.toLocaleString())}</div>
  <h2>Loads</h2><table><tr><th>#</th><th>PO</th><th>Material</th><th>Pickup yard</th><th>Ticket</th><th class="r">Net tons</th><th>At yard</th><th>Loaded</th><th>At job</th><th>Delivered</th></tr>${rows}
    <tr class="tot"><td colspan="5">${trips.length} load${trips.length === 1 ? '' : 's'} · ${p.ticketNumbers.length} ticket${p.ticketNumbers.length === 1 ? '' : 's'}</td><td class="r">${p.actualTons.toFixed(2)}</td><td colspan="4">actual tons (planned ${p.plannedTons.toFixed(2)})</td></tr></table>
  ${seg.truckMismatch ? `<div class="block" style="border-color:#c60">Note: the load was dispatched on a different truck than the driver's day (${esc(((store.trucks || []).find(t => t.id === seg.truckMismatch.loadTruckId) || {}).truckNum || seg.truckMismatch.loadTruckId)}); odometer readings are from ${esc(seg.truckNum)}.</div>` : ''}
  ${(seg.edits || []).length ? `<h2>Corrections</h2><table>${seg.edits.map(e => `<tr><td>${esc(fmtClock(e.at))}</td><td>${esc(e.by)}</td><td>${esc(e.type)}</td><td>${esc(e.reason)}</td></tr>`).join('')}</table>` : ''}
  ${extra}
  <div class="foot">Closed ${seg.closedAt ? esc(fmtClock(seg.closedAt)) + ' by ' + esc(seg.closedBy) + (seg.closeReason && seg.closeReason !== 'driver' ? ' — ' + esc(seg.closeReason) : '') : 'not yet'} · Billable time and miles are this segment's own and are never split across its loads.</div>`;
  const version = docVersion({ id: seg.id, od: [seg.odStart, seg.odEnd], t: [seg.timeStart, seg.timeEnd], status: seg.status, locked: p.locked, trips: trips.map(x => [x.load.id, x.trip.tripNum, x.trip.ticket && x.trip.ticket.number, x.trip.ticket && x.trip.ticket.netTons, x.trip.isoStamps && x.trip.isoStamps.completed]), recon: recon.map(r => [r.l.id, r.dr.record, r.dr.completed, r.l.approvalStatus, !!r.l.voided]) });
  const final = p.locked;
  return { body: body + `<div class="foot">${esc(docNo)} · record version ${version} · one Freight Bill per freight; a reprint is this same document.</div>`, final, locked: p.locked, exceptions, loads, version, docNo };
}
// ── ISSUED DOCUMENTS ─────────────────────────────────────────────────────────
// A document is ISSUED when its record is approved (a delivery ticket) or
// locked (a Freight Bill). At that moment the page is kept, word for word,
// with who issued it and when. From then on:
//   · opening the document shows the record as it reads now — which is the
//     issued page for as long as nothing under it has changed;
//   · if anything it prints HAS changed (a customer renamed, a jobsite or a
//     yard edited, a load voided), the ISSUED page is what is shown, with a
//     notice that the record has moved on. It is never rewritten in silence.
//     ?current=1 shows the record as it reads today, marked as such;
//   · a new issue happens only through the record's own audited path (void →
//     restore → approve again), and every issue is kept in the history.
// Images are not copied into the snapshot: they are referenced by a
// fingerprint and read back from the record, where they cannot be changed
// once the load is locked.
const sha16 = (x) => crypto.createHash('sha256').update(String(x)).digest('hex').slice(0, 16);
function freezeHtml(html) { return String(html).replace(/src="(data:image\/[^"]+)"/g, (m, d) => `src="vbtimg:${sha16(d)}"`); }
function thawHtml(html, sources) {
  const map = new Map((sources || []).filter(Boolean).map(d => [sha16(d), d]));
  return String(html).replace(/src="vbtimg:([0-9a-f]{16})"/g, (m, k) => map.has(k) ? `src="${map.get(k)}"` : 'src="" alt="image no longer on record"');
}
function issuedList(key) { store.issuedDocs = store.issuedDocs || {}; return store.issuedDocs[key] || []; }
function issueDocument(key, body, user, why) {
  const html = freezeHtml(body); const hash = sha16(html);
  store.issuedDocs = store.issuedDocs || {};
  const holder = { issuedDocs: (store.issuedDocs[key] = store.issuedDocs[key] || []) };
  const last = holder.issuedDocs[holder.issuedDocs.length - 1];
  if (last && last.hash === hash) return last;
  const rec = { at: new Date().toISOString(), by: (user && (user.displayName || user.username)) || 'system', why, hash, html };
  holder.issuedDocs.push(rec);
  if (holder.issuedDocs.length > 6) holder.issuedDocs.splice(1, holder.issuedDocs.length - 6);   // the first issue and the latest five
  return rec;
}
const whenWords = (iso) => new Date(iso).toLocaleString('en-US', { timeZone: OPERATING_TZ });
function issuedView(key, live, sources, { current, selfUrl, voidNote } = {}) {
  const issues = issuedList(key);
  const last = issues[issues.length - 1];
  if (!last) return { ...live, issued: null };
  const same = sha16(freezeHtml(live.body)) === last.hash;
  const history = issues.length > 1 ? `<div class="foot">Issue history: ${issues.map((x, i) => `${i + 1}. ${esc(whenWords(x.at))} by ${esc(x.by)} (${esc(x.why)})`).join(' · ')}</div>` : '';
  const stamp = `<div class="foot">Issued ${esc(whenWords(last.at))} by ${esc(last.by)} (${esc(last.why)}) · issue ${issues.length} · fingerprint ${last.hash}</div>`;
  if (same) return { ...live, body: live.body + stamp + history, issued: { ...last, html: undefined }, changedSinceIssue: false };
  const notice = (text, link, label) => `<div class="block" style="border-color:#c00;background:#fff6f6"><b>${text}</b>${voidNote ? ' ' + esc(voidNote) : ''} <a href="${esc(link)}">${label}</a></div>`;
  if (current) return { ...live, final: false, body: notice(`Current record — NOT the issued document. The record has changed since this was issued on ${esc(whenWords(last.at))}.`, selfUrl, 'Show the document as issued') + live.body + history, issued: { ...last, html: undefined }, changedSinceIssue: true };
  return { ...live, final: true, body: notice(`This is the document as issued on ${esc(whenWords(last.at))} by ${esc(last.by)}. The underlying record has changed since then; this document was not rewritten.`, selfUrl + '?current=1', 'Show the record as it reads now') + thawHtml(last.html, sources) + stamp + history, issued: { ...last, html: undefined }, changedSinceIssue: true };
}
function loadImageSources(l) { return [l.pod && l.pod.signature, l.ticketImage, ...(l.trips || []).map(t => t.ticket && t.ticket.photo)]; }
function deliveryTicketBody(l, opts = {}) {
  return issuedView('load:' + l.id, deliveryTicketLive(l), loadImageSources(l), { current: opts.current, selfUrl: `/api/loads/${encodeURIComponent(l.id)}/delivery-ticket`, voidNote: l.voided ? `This load has since been VOIDED${l.voidReason ? ` (${l.voidReason})` : ''}.` : '' });
}
function freightBillBody(seg, opts = {}) {
  const live = freightBillLive(seg);
  const sh = (store.shifts || []).find(x => x.id === seg.shiftId);
  return issuedView('freight:' + seg.id, live, [...live.loads.flatMap(loadImageSources), sh && sh.dayLog && sh.dayLog.signature], { current: opts.current, selfUrl: `/api/freight-segments/${encodeURIComponent(seg.id)}/freight-bill` });
}
// Issue what has just become final. Called where a record is approved or a
// freight locks; issuing twice in a row with nothing changed adds nothing.
function issueDocsForLoad(l, user, why) {
  if (l.approvalStatus === 'approved' && !l.voided) issueDocument('load:' + l.id, deliveryTicketLive(l).body, user, why);
  for (const seg of (store.freightSegments || []).filter(x => (x.loadIds || []).includes(l.id))) issueFreightBillIfLocked(seg, user, why);
}
function issueFreightBillIfLocked(seg, user, why) { if (segmentLocked(seg)) issueDocument('freight:' + seg.id, freightBillLive(seg).body, user, why); }
function canSeeLoadDocs(u, l) { return u.role !== 'driver' || l.truckId === u.truckId || (l.trips || []).some(t => t.driverId === u.truckId); }
app.get('/api/freight-segments/:id/freight-bill', reqAuth, (req, res) => {
  const seg = segmentById(req.params.id);
  if (!seg) return res.status(404).send('Freight segment not found');
  if (req.session.user.role === 'driver' && seg.driverId !== req.session.user.truckId) return res.status(403).send('Not your freight');
  const fb = freightBillBody(seg, { current: req.query.current === '1' });
  res.type('html').send(printPage(`Freight Bill ${seg.date} ${seg.customer}`, fb.body, { draft: !fb.final }));
});
// The packet: the Freight Bill, then each load's delivery ticket with its
// signed POD and scale-ticket images — what goes in the folder, in one print.
const PAGE_BREAK = '<div style="page-break-before:always;height:0"></div>';
app.get('/api/freight-segments/:id/packet', reqAuth, (req, res) => {
  const seg = segmentById(req.params.id);
  if (!seg) return res.status(404).send('Freight segment not found');
  if (req.session.user.role === 'driver' && seg.driverId !== req.session.user.truckId) return res.status(403).send('Not your freight');
  const fb = freightBillBody(seg);
  const tickets = fb.loads.map(l => deliveryTicketBody(l));
  res.type('html').send(printPage(`Packet ${seg.date} ${seg.customer}`, [fb.body, ...tickets.map(t => t.body)].join(PAGE_BREAK), { draft: !(fb.final && tickets.every(t => t.final)) }));
});
app.get('/api/loads/:id/delivery-ticket', reqAuth, (req, res) => {
  const l = findLoadAnywhere(req.params.id);
  if (!l) return res.status(404).send('Load not found');
  if (!canSeeLoadDocs(req.session.user, l)) return res.status(403).send('Not your load');
  const t = deliveryTicketBody(l, { current: req.query.current === '1' });
  res.type('html').send(printPage(`Delivery Ticket ${l.id}`, t.body, { draft: !t.final }));
});
// The invoice's supporting packet: the batch as it was frozen (lines and
// amounts are the batch's own, never re-priced here), then every load's
// delivery ticket. Office only — it carries money.
app.get('/api/billing-batches/:id/packet', reqMgr, (req, res) => {
  const b = (store.billingBatches || []).find(x => x.id === req.params.id);
  if (!b) return res.status(404).send('Billing batch not found');
  const loads = (b.loadIds || []).map(findLoadAnywhere).filter(Boolean);
  const missing = (b.loadIds || []).filter(id => !findLoadAnywhere(id));
  const tickets = loads.map(l => deliveryTicketBody(l));
  const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${esc(v == null || v === '' ? '—' : v)}</div></div>`;
  const usd = n => n == null ? '—' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sent = b.syncStatus === 'sent_to_quickbooks';
  const r2 = n => Math.round(Number(n) * 100) / 100;
  const qty = li => MEASURED_UNITS[li.unit] ? `${r2(li.measure)} ${li.unit}${r2(li.measure) === 1 ? '' : 's'}` : li.unit === 'ton' ? `${r2(li.tons).toFixed(2)} tons` : `${li.loads} load${li.loads === 1 ? '' : 's'}`;
  // Ton lines bill on planned tons (the quantity-per-load rule) unless the
  // customer's billing basis is "actual". Either way the packet says which, and
  // shows the scale-ticket tons beside the billed tons so the difference is seen.
  const basisWords = li => MEASURED_UNITS[li.unit] ? 'freight ' + MEASURED_UNITS[li.unit] : li.unit === 'ton' ? (li.basis === 'actual' ? 'scale-ticket tons' : 'planned tons (per-load rule)') : 'loads delivered';
  const fb = b.billingBasis || null;   // frozen with the batch (absent on batches made before this was recorded)
  const basisSource = !fb ? '' : fb.source === 'po' ? `set on this order${fb.setBy ? ' by ' + fb.setBy : ''}${fb.note ? ' — ' + fb.note : ''}` : fb.source === 'customer' ? `set on the customer record${fb.setBy ? ' by ' + fb.setBy : ''}` : 'NOT CONFIRMED — no one has set a billing basis for this customer; planned tons were assumed';
  const billedTons = (b.lineItems || []).filter(li => li.unit === 'ton').reduce((n, li) => n + (Number(li.tons) || 0), 0);
  const ticketTons = r2(loads.reduce((n, l) => n + (loadTons(l).actualTons || 0), 0));
  const plannedLines = (b.lineItems || []).some(li => li.unit === 'ton' && li.basis !== 'actual');
  const tonNote = plannedLines && ticketTons > 0 && Math.abs(r2(billedTons) - ticketTons) >= 0.01
    ? `<div class="block" style="border-color:#c60"><b>Billed ${r2(billedTons).toFixed(2)} tons; the scale tickets total ${ticketTons.toFixed(2)} tons</b> (${(r2(billedTons) - ticketTons > 0 ? '+' : '') + r2(r2(billedTons) - ticketTons).toFixed(2)}). This invoice was priced on planned tons per load, not on ticket tons.${fb ? ' Basis: ' + esc(basisSource) + '.' : ''} The billed amount is the batch's frozen amount and is not changed by this difference.</div>`
    : (fb && plannedLines && !fb.confirmed ? `<div class="block" style="border-color:#c60"><b>Billing basis: planned tons — ${esc(basisSource)}.</b></div>` : (fb && (b.lineItems || []).some(li => li.unit === 'ton') ? `<div class="sub2" style="margin:8px 0">Billing basis: ${esc(fb.words || fb.basis)} — ${esc(basisSource)}.</div>` : ''));
  const STATUS_WORDS = { ready_to_bill: 'ready to send', syncing: 'being sent now', failed: 'QuickBooks refused it', pending: 'not sent yet' };
  const cover = `<h1>Invoice packet <span style="font-size:13px;font-weight:600;color:#555">${esc(b.id)}</span></h1>
  <div class="sub"><span class="stamp ${sent ? 'final' : 'draft'}">${b.voided || b.syncStatus === 'voided' ? 'VOIDED' : sent ? `SENT — QuickBooks invoice ${esc(b.qbInvoiceNumber || b.qbDocNumber || b.qbInvoiceId || '')}` : b.syncStatus === 'unknown' ? 'QuickBooks result unknown — reconcile before relying on this packet' : 'NOT SENT — ' + esc(STATUS_WORDS[b.syncStatus] || b.syncStatus || 'not sent yet')}</span></div>
  <div class="grid">${kv('Customer', b.customer)}${kv('PO', b.poNumber)}${kv('Jobsite', [b.address, b.city].filter(Boolean).join(', '))}${kv('Deliveries', b.deliveryStart === b.deliveryEnd ? b.deliveryStart : `${b.deliveryStart} – ${b.deliveryEnd}`)}${kv('Loads', b.totalLoads)}${kv('Total', usd(b.totalAmount))}</div>
  <h2>Invoice lines (as frozen on the batch)</h2><table><tr><th>Description</th><th>Billed on</th><th class="r">Quantity</th><th class="r">Rate</th><th class="r">Amount</th></tr>${(b.lineItems || []).map(li => `<tr><td>${esc(li.description || li.material || '')}</td><td>${esc(basisWords(li))}</td><td class="r">${esc(qty(li))}</td><td class="r">${li.rate != null ? usd(li.rate) + (li.unit ? ' / ' + esc(li.unit) : '') : '—'}</td><td class="r">${usd(li.amount)}</td></tr>`).join('')}<tr class="tot"><td colspan="4">Total</td><td class="r">${usd(b.totalAmount)}</td></tr></table>
  ${tonNote}
  <h2>Supporting documents</h2><table><tr><th>Load</th><th>Delivery ticket</th><th class="r">Delivered</th><th>Tickets</th><th>POD</th><th>Record</th></tr>${loads.map((l, i) => `<tr><td>${esc(l.id)}</td><td>DT-${esc(l.id)}</td><td class="r">${deliveredRecord(l).count}</td><td>${esc((l.trips || []).filter(tripIsCompleted).map(t => t.ticket && t.ticket.number).filter(Boolean).join(', ') || '—')}</td><td>${l.pod && l.pod.signedBy ? 'signed by ' + esc(l.pod.signedBy) : '<b>missing</b>'}</td><td>${tickets[i].changedSinceIssue ? '<b>as issued ' + esc(whenWords(tickets[i].issued.at)) + ' — the record has changed since</b>' : tickets[i].final ? 'final' : '<b>' + esc(tickets[i].checks[0] || 'not final') + '</b>'}</td></tr>`).join('')}</table>
  ${missing.length ? `<div class="block" style="border-color:#c00"><b>${missing.length} load${missing.length === 1 ? '' : 's'} on this batch could not be found:</b> ${esc(missing.join(', '))}</div>` : ''}
  <div class="foot">Packet for batch ${esc(b.id)} · the amounts are the batch's frozen lines; the delivery tickets are read from the load records.</div>`;
  res.type('html').send(printPage(`Invoice packet ${b.id}`, [cover, ...tickets.map(t => t.body)].join(PAGE_BREAK), { draft: !!missing.length || !tickets.every(t => t.final) }));
});
function shiftOwnedBy(s, u) { return u.role !== 'driver' || s.driverId === u.truckId; }
// A driver may act only on today's day. An open day from an earlier date is
// resolved by the office (close with a reason), never by the driver on a
// later date — so it cannot be quietly merged into today.
function staleForDriver(s, u) { return u.role === 'driver' && shiftIsStale(s); }
const STALE_MSG = (s) => `Your day from ${s.date} was never ended (open ${Math.floor(shiftAgeHours(s))} hours). Ask the office to close it.`;
function currentOdometerFloor(s) {
  const legs = shiftLegs(s); return legs[legs.length - 1].from;
}
async function storeSignature(dataUrl, ownerId) {
  if (!dataUrl) return { url: '', inline: '' };
  if (/^https?:\/\//.test(dataUrl)) return { url: dataUrl, inline: '' };
  if (!String(dataUrl).startsWith('data:image/')) return { error: 'Signature must be an image' };
  if (supabaseEnabled) {
    try { return { url: await uploadPhoto('signature', dataUrl, ownerId), inline: '' }; }
    catch (e) { console.error('[shift] signature upload failed, keeping inline:', e.message); }
  }
  return { url: '', inline: dataUrl };
}

// What the driver's Start day screen needs: the open shift if any, trucks with
// their last reading, trailers, and the driver's usual truck/trailer.
app.get('/api/shifts/current', reqAuth, (req, res) => {
  const u = req.session.user;
  const driverId = u.role === 'driver' ? u.truckId : String(req.query.driverId || '');
  if (!driverId) return res.status(400).json({ error: 'driverId required' });
  const d = rosterDriver(driverId);
  const shift = openShiftFor(driverId);
  const stale = staleOpenShiftFor(driverId);
  const trucks = (store.trucks || []).filter(t => t.active !== false).map(t => ({
    id: t.id, truckNum: t.truckNum, type: t.type || '', status: t.status || 'available', lastOdometer: t.mileage == null ? null : t.mileage,
    inUseBy: (openShiftOnTruck(t.id) || {}).driverName || '',
    held: !!truckHold(t.id),
    openDefects: openDefectReports(t.id).map(r => ({ id: r.id, defects: r.defects, remarks: r.remarks, driverName: r.driverName, date: r.date, severity: r.severity, hold: !!r.hold })),
  }));
  const trailers = (store.trailers || []).filter(t => t.active !== false).map(t => ({ id: t.id, number: t.number, type: t.type || '', status: t.status || 'available', defaultTruckId: t.defaultTruckId || null }));
  const usualTruckId = d ? d.defaultTruckId || null : null;
  // Today's dispatched truck comes first: the office put the driver's loads on
  // it, so his day (and its freight) should be on the same truck. One truck
  // across today's open loads and free to take → the default; otherwise the
  // usual truck as before. A suggestion the driver can change, never written.
  const todayLoads = d ? driverWorkdayLoads({ truckId: driverId }).filter(l => l.truckUnitId && l.approvalStatus !== 'submitted' && l.approvalStatus !== 'approved') : [];
  const todayTruckIds = [...new Set(todayLoads.map(l => l.truckUnitId))];
  const assignedTruckId = todayTruckIds.length === 1 && trucks.some(t => t.id === todayTruckIds[0] && t.status === 'available' && !t.inUseBy) ? todayTruckIds[0] : null;
  const defaultTruckId = assignedTruckId || usualTruckId;
  const assignedTrailerId = assignedTruckId ? ((todayLoads.find(l => l.truckUnitId === assignedTruckId && l.trailerId) || {}).trailerId || null) : null;
  const usualTrailer = defaultTruckId ? trailers.find(t => t.defaultTruckId === defaultTruckId) : null;
  res.json({
    shift: shiftPublic(shift), staleShift: shiftPublic(stale), inspectionItems: INSPECTION_ITEMS, blockingInspectionItems: BLOCKING_INSPECTION_ITEMS, inspectionChecklist: INSPECTION_CHECKLIST, trucks, trailers,
    vehiclesOperated: shift ? vehiclesOperated(shift) : [], loadedNotDelivered: shift ? loadedNotDelivered(driverId) : [],
    defaults: { truckId: defaultTruckId, trailerId: assignedTrailerId || (usualTrailer ? usualTrailer.id : null), assignedTruckId, usualTruckId },
    lastShift: (() => { const prev = (store.shifts || []).filter(s => s.driverId === driverId && s.status === 'closed').sort((a, b) => (b.endAt || '').localeCompare(a.endAt || ''))[0]; if (!prev) return null; const pd = shiftDerived(prev); return { id: prev.id, truckId: prev.truckId, trailerId: prev.trailerId, truckNum: prev.truckNum, trailerNum: prev.trailerNum, date: prev.date, endAt: prev.endAt, endOdometer: prev.endOdometer, dailyMiles: pd.dailyMiles, billableMiles: pd.billableMiles, closedBy: prev.closedBy, dayLog: dayLogSummary(prev.dayLog) }; })(),
    today: todayStr(),
  });
});

// The pre-trip inspection of ONE truck (with whatever trailer is attached),
// made before the driver operates it: at Start day, and again for the
// replacement truck at a truck change. Returns { respond } when the answer is a
// refusal (nothing is to be changed by the caller; a hold may already have
// been recorded and saved here), otherwise the inspection record to store.
async function preTripInspection(b, { u, truck, trailer, driverName, odo, now, when }) {
  const refuse = (status, body) => ({ respond: { status, body } });
  const hold = truckHold(truck.id);
  if (hold) return refuse(409, { error: HOLD_MSG(hold), code: 'vehicle_held', report: defectReportPublic(hold) });
  const insp = readInspection(b.inspection);
  if (insp.error) return refuse(400, { error: insp.error, code: insp.code, unanswered: insp.unanswered });
  const { defects } = insp;
  // An open defect another driver judged safe is shown to this driver and must be acknowledged by him.
  const known = openDefectReports(truck.id);
  const acked = new Set(Array.isArray(b.acknowledgedDefectReports) ? b.acknowledgedDefectReports.map(String) : []);
  const unseen = known.filter(r => !acked.has(r.id));
  if (unseen.length) return refuse(409, { error: `${truck.truckNum} has ${unseen.length === 1 ? 'an open defect report' : unseen.length + ' open defect reports'} the office has not closed: ${unseen.map(r => `${r.defects.join(', ')} (${r.driverName}, ${r.date})`).join('; ')}. Confirm you have seen ${unseen.length === 1 ? 'it' : 'them'}.`, code: 'open_defects', reports: unseen.map(defectReportPublic) });
  const sig = await storeSignature(b.signature || b.signatureUrl, 'shift');
  if (sig.error) return refuse(400, { error: sig.error });
  if (!sig.url && !sig.inline) return refuse(400, { error: 'Sign the inspection' + (when.startsWith('Your day') ? ' to start your day' : ' of the truck you are changing to') });
  const vehicle = { truckId: truck.id, truckNum: truck.truckNum, trailers: trailer ? [{ id: trailer.id, number: trailer.number }] : [] };
  let report = null;
  if (defects.length) {
    report = newDefectReport({ source: 'pre-trip', truck, trailer, u, driverName, insp, odo, now, sig });
    store.defectReports.push(report);
  }
  if (report && report.hold) {
    // A blocking defect, or the driver's own "not safe": the truck stops here.
    logAction(u, 'vehicle-held', report.id, { truck: truck.truckNum, defects, blocking: insp.blocking, holdReason: insp.holdReason, driverDeclaredSafe: insp.safeToOperate, remarks: insp.remarks });
    await saveData();
    const why = insp.holdReason === 'blocking-defect'
      ? `${insp.blocking.join(', ')} ${insp.blocking.length === 1 ? 'is a defect that takes' : 'are defects that take'} the truck out of service${insp.safeToOperate === true ? ' — that is not the driver\'s call to waive' : ''}`
      : 'you reported it not safe to drive';
    return refuse(409, { error: `${truck.truckNum} is now held out of service and the office has been told: ${why}. ${when} — pick another truck, or wait for the clearance.`, code: insp.holdReason === 'blocking-defect' ? 'vehicle_out_of_service' : 'vehicle_not_safe', report: defectReportPublic(report) });
  }
  // The last end-of-day report on this truck, as it was put in front of this
  // driver before he drove it (the regulations have him review it).
  const last = lastVehicleReport(truck.id);
  const record = { kind: 'pre-trip', ...vehicle, trailerId: trailer ? trailer.id : null, trailerNum: trailer ? trailer.number : '', odometer: odo,
    items: INSPECTION_ITEMS, answers: insp.answers, satisfactory: insp.satisfactory, noDefect: insp.satisfactory, defects, remarks: insp.remarks, signatureUrl: sig.url, signature: sig.inline, at: now, by: driverName,
    ...(report ? { safeToOperate: true, severity: 'minor', defectReportId: report.id } : {}),
    ...(known.length ? { acknowledgedOpenDefects: known.map(r => ({ id: r.id, defects: r.defects, reportedBy: r.driverName, date: r.date })) } : {}),
    ...(last ? { lastReportShown: last } : {}) };
  return { insp, report, known, record };
}
function newDefectReport({ source, truck, trailer, u, driverName, insp, odo, now, sig }) {
  return {
    id: genId('DR', id => (store.defectReports || []).some(r => r.id === id)), status: 'open', date: todayStr(), at: now, source,
    truckId: truck.id, truckNum: truck.truckNum, trailerId: trailer ? trailer.id : null, trailerNum: trailer ? trailer.number : '',
    driverId: u.truckId, driverName, defects: insp.defects, blocking: insp.blocking, severity: insp.severity, remarks: insp.remarks,
    // What the driver declared (null when a blocking defect made the question moot or he gave none).
    safeToOperate: insp.safeToOperate, hold: insp.hold, holdReason: insp.holdReason, odometer: odo,
    // The inspection or report as he made it, kept here and never edited.
    inspection: { items: INSPECTION_ITEMS, answers: insp.answers || null, remarks: insp.remarks, at: now },
    signatureUrl: sig.url, signature: sig.inline, shiftId: null, resolution: null,
    history: [{ type: 'reported', at: now, by: driverName, source, defects: insp.defects, severity: insp.severity, hold: insp.hold, holdReason: insp.holdReason, driverDeclaredSafe: insp.safeToOperate }],
  };
}
// Every power unit the driver operated in this day, in order, each with the
// trailer(s) that were attached to it.
function vehiclesOperated(s) {
  const trailerOf = (id) => { const t = id ? (store.trailers || []).find(x => x.id === id) : null; return t ? { id: t.id, number: t.number } : (id ? { id, number: String(id) } : null); };
  const changes = (s.events || []).filter(e => e.type === 'truck-change');
  const out = [];
  const add = (truckId, truckNum, trailerId) => {
    let v = out.find(x => x.truckId === truckId);
    if (!v) { v = { truckId, truckNum, trailers: [] }; out.push(v); }
    const tr = trailerOf(trailerId); if (tr && !v.trailers.some(x => x.id === tr.id)) v.trailers.push(tr);
  };
  add(s.startTruckId || s.truckId, s.startTruckNum || s.truckNum, changes.length ? changes[0].fromTrailerId : s.trailerId);
  for (const e of changes) add(e.toTruckId, e.toTruckNum, e.toTrailerId);
  const legs = shiftLegs(s);
  for (const v of out) { const mine = legs.filter(l => l.truckId === v.truckId); v.odometerStart = mine.length ? mine[0].from : null; v.odometerEnd = mine.length ? mine[mine.length - 1].to : null; }
  return out;
}
const vehicleLabel = (v) => `${v.truckNum}${(v.trailers || []).length ? ' with trailer ' + v.trailers.map(t => t.number).join(', ') : ''}`;
function lastVehicleReport(truckId) {
  let best = null;
  for (const s of (store.shifts || [])) for (const r of (s.vehicleReports || [])) if (r.truckId === truckId && (!best || String(r.signedAt) > String(best.signedAt))) best = { id: r.id, date: r.date, driverName: r.driverName, noDefect: r.noDefect, defects: r.defects, signedAt: r.signedAt };
  return best;
}
// The end-of-day written report: one per vehicle operated, each an explicit
// "no defects" or the defects found or reported during the day, signed once by
// the driver. Validated in full before anything is stored.
function readVehicleReports(s, b) {
  const vehicles = vehiclesOperated(s);
  const given = Array.isArray(b.vehicleReports) ? b.vehicleReports : null;
  const out = [];
  for (const v of vehicles) {
    const g = given ? given.find(x => x && x.truckId === v.truckId) : (b.noDefectsAllVehicles === true ? { noDefects: true } : null);
    if (!g) return { error: `Report on every vehicle you drove today — nothing was said about ${vehicleLabel(v)}. Say "no defects", or list what you found.`, code: 'vehicle_report_required', vehicles };
    const defects = Array.isArray(g.defects) ? [...new Set(g.defects.map(x => String(x).trim()).filter(Boolean))] : [];
    if (g.noDefects === true && defects.length) return { error: `${v.truckNum}: marked "no defects" and a defect is listed (${defects.join(', ')})`, code: 'vehicle_report_contradiction' };
    if (g.noDefects !== true && !defects.length) return { error: `${v.truckNum}: say "no defects", or list the defect(s) found or reported today`, code: 'vehicle_report_required', vehicles };
    const remarks = String(g.remarks || '').trim().slice(0, 1000);
    const blocking = defects.filter(x => BLOCKING_INSPECTION_ITEMS.includes(x));
    if (defects.length && remarks.length < 3) return { error: `${v.truckNum}: describe the defect (${defects.join(', ')})`, code: 'defect_remarks_required' };
    if (defects.length && !blocking.length && typeof g.safeToOperate !== 'boolean') return { error: `${v.truckNum}: say whether it is safe to drive with this defect`, code: 'safe_to_operate_required' };
    const declared = !defects.length || typeof g.safeToOperate !== 'boolean' ? null : g.safeToOperate;
    out.push({ v, noDefect: !defects.length, defects, blocking, remarks, safeToOperate: declared,
      severity: !defects.length ? null : blocking.length ? 'out-of-service' : 'minor', hold: defects.length > 0 && (blocking.length > 0 || declared === false),
      holdReason: !defects.length ? null : blocking.length ? 'blocking-defect' : declared === false ? 'driver-declared-not-safe' : null });
  }
  return { reports: out };
}
// Trips loaded and not yet delivered on the driver's loads — what End day asks
// about: "is this a pre-load for the next day?"
function loadedNotDelivered(driverId) {
  const out = [];
  for (const l of store.loads) {
    if (l.voided || l.truckId !== driverId) continue;
    for (const t of (l.trips || [])) {
      const st = t.isoStamps || {};
      if (st.loadedAt && !st.arrivedJobsite && !tripIsCompleted(t)) { const po = findPoAnywhere(l.poId) || {}; out.push({ loadId: l.id, tripNum: t.tripNum, poNumber: po.poNumber || '', customer: po.customer || '', material: l.material || '', ticketNumber: t.ticket ? t.ticket.number || '' : '', preload: !!t.preload }); }
    }
  }
  return out;
}
app.post('/api/shifts/start', reqAuth, async (req, res) => {
  const u = req.session.user;
  if (u.role !== 'driver') return res.status(403).json({ error: 'Drivers start their own day' });
  const b = req.body || {};
  const existing = openShiftFor(u.truckId);
  if (existing) return res.status(409).json({ error: `Your day is already open (started ${fmtClock(existing.startAt)} on ${existing.truckNum})`, code: 'shift_open', shift: shiftPublic(existing) });
  const stale = staleOpenShiftFor(u.truckId);
  if (stale) return res.status(409).json({ error: `Your day from ${stale.date} was never ended (open ${Math.floor(shiftAgeHours(stale))} hours). Ask the office to close it, then start today.`, code: 'stale_shift_open', shift: shiftPublic(stale) });
  const truck = (store.trucks || []).find(t => t.id === b.truckId);
  if (!truck) return res.status(400).json({ error: 'Pick the truck you are driving' });
  if (truck.active === false) return res.status(400).json({ error: `${truck.truckNum} is deactivated` });
  if (truck.status === 'maintenance' || truck.status === 'out-of-service') return res.status(400).json({ error: `${truck.truckNum} is ${truck.status}` });
  const onTruck = openShiftOnTruck(truck.id);
  if (onTruck) return res.status(409).json({ error: `${truck.truckNum} is already on ${onTruck.driverName}'s open day`, code: 'truck_in_use' });
  let trailer = null;
  if (b.trailerId) {
    trailer = (store.trailers || []).find(t => t.id === b.trailerId);
    if (!trailer) return res.status(400).json({ error: 'Unknown trailer' });
    if (trailer.active === false) return res.status(400).json({ error: `Trailer ${trailer.number} is deactivated` });
    const onTrailer = openShiftWithTrailer(trailer.id);
    if (onTrailer) return res.status(409).json({ error: `Trailer ${trailer.number} is already on ${onTrailer.driverName}'s open day (${onTrailer.truckNum})`, code: 'trailer_in_use' });
  }
  const odo = parseOdometer(b.odometer);
  if (odo == null || Number.isNaN(odo)) return res.status(400).json({ error: 'Enter the starting odometer as a whole number' });
  if (truck.mileage != null && odo < truck.mileage && !b.acceptLowerOdometer) {
    return res.status(400).json({ error: `${truck.truckNum} last read ${truck.mileage.toLocaleString()} — the starting odometer cannot be lower. Check the reading, or confirm it if the last one was wrong.`, code: 'odometer_below_last', lastOdometer: truck.mileage });
  }
  const now = new Date().toISOString();
  const d = rosterDriver(u.truckId);
  const driverName = (d && d.name) || u.displayName || u.username;
  const pre = await preTripInspection(b, { u, truck, trailer, driverName, odo, now, when: 'Your day was not started on it' });
  if (pre.respond) return res.status(pre.respond.status).json(pre.respond.body);
  const { insp, report, known } = pre; const { defects } = insp;
  const shift = {
    id: genId('SH', id => (store.shifts || []).some(s => s.id === id)), date: todayStr(),
    driverId: u.truckId, driverName,
    truckId: truck.id, truckNum: truck.truckNum, startTruckId: truck.id, startTruckNum: truck.truckNum,
    trailerId: trailer ? trailer.id : null, trailerNum: trailer ? trailer.number : '',
    startAt: now, startOdometer: odo, endAt: '', endOdometer: null,
    status: 'open', breaks: [], events: [],
    inspection: pre.record,
    // Marks a day recorded under the per-vehicle inspection rules: a pre-trip
    // for every truck operated and a signed end-of-day report for each.
    dvir: 1, inspections: [], vehicleReports: [],
    notes: '', closedBy: '', closedAt: '', closeReason: '',
  };
  if (report) report.shiftId = shift.id;
  if (truck.mileage != null && odo < truck.mileage) shift.events.push({ type: 'odometer-below-last', at: now, truckId: truck.id, lastOdometer: truck.mileage, odometer: odo });
  truck.mileage = odo;
  store.shifts.push(shift);
  logAction(u, 'started-shift', shift.id, { truck: truck.truckNum, trailer: shift.trailerNum, odometer: odo, satisfactory: insp.satisfactory, defects, ...(report ? { defectReportId: report.id, safeToOperate: true } : {}), ...(known.length ? { acknowledgedOpenDefects: known.map(r => r.id) } : {}) });
  await saveData();
  res.json({ success: true, shift: shiftPublic(shift) });
});

// ── DRIVER VEHICLE INSPECTION REPORTS — retrieval and print ──────────────────
// One record per vehicle per driver's day, assembled from what was recorded
// and never edited afterwards: the pre-trip inspection made before the truck
// was driven (item by item), the signed end-of-day report (an explicit "no
// defects", or the defects found or reported that day), and the repair and
// clearance history of any defect. Kept with the dispatch data — nothing
// prunes shifts or defect reports — so a report is retrievable for as long as
// the data is (the applicable minimum the sources give is three months).
function dvirRecords(shift) {
  const pres = [shift.inspection, ...(shift.inspections || [])].filter(Boolean);
  return vehiclesOperated(shift).map(v => {
    const pre = pres.find(i => (i.truckId || shift.startTruckId || shift.truckId) === v.truckId) || null;
    const eod = (shift.vehicleReports || []).find(r => r.truckId === v.truckId) || null;
    const defects = (store.defectReports || []).filter(d => d.shiftId === shift.id && d.truckId === v.truckId);
    return {
      id: `DVIR-${shift.id}-${v.truckId}`, shiftId: shift.id, date: shift.date, driverId: shift.driverId, driverName: shift.driverName,
      truckId: v.truckId, truckNum: v.truckNum, trailers: v.trailers, odometerStart: v.odometerStart, odometerEnd: v.odometerEnd,
      preTrip: pre ? { at: pre.at, items: pre.items || INSPECTION_ITEMS, answers: pre.answers || null, noDefect: typeof pre.satisfactory === 'boolean' ? pre.satisfactory : null, defects: pre.defects || [], remarks: pre.remarks || '', signed: !!(pre.signatureUrl || pre.signature),
        acknowledgedOpenDefects: pre.acknowledgedOpenDefects || [], lastReportShown: pre.lastReportShown || null } : null,
      endOfDay: eod ? { id: eod.id, signedAt: eod.signedAt, signedBy: eod.signedBy, noDefect: eod.noDefect, defects: eod.defects, remarks: eod.remarks, reportedEarlier: eod.reportedEarlier || [], signed: !!(eod.signatureUrl || eod.signature) } : null,
      defectReports: defects.map(defectReportPublic),
      // What is missing is said, never filled in.
      gaps: [!pre ? 'no pre-trip inspection is recorded for this vehicle' : (!pre.answers ? 'the pre-trip inspection has no item-by-item answers (recorded before they were required)' : ''),
             shift.status !== 'closed' ? 'the day is still open — no end-of-day report yet' : (!eod ? 'no end-of-day vehicle report was made' : '')].filter(Boolean),
    };
  });
}
app.get('/api/dvir', reqMgr, (req, res) => {
  const q = req.query;
  const rows = (store.shifts || []).filter(sh => (!q.from || sh.date >= q.from) && (!q.to || sh.date <= q.to) && (!q.driverId || sh.driverId === q.driverId))
    .flatMap(dvirRecords).filter(r => !q.truckId || r.truckId === q.truckId)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(a.truckNum).localeCompare(String(b.truckNum)));
  const dates = (store.shifts || []).map(sh => sh.date).filter(Boolean).sort();
  res.json({ reports: rows, count: rows.length, oldestOnRecord: dates[0] || null, retention: 'kept with the dispatch data; nothing prunes shifts, inspections or defect reports' });
});
app.get('/api/shifts/:id/dvir', reqAuth, (req, res) => {
  const sh = (store.shifts || []).find(x => x.id === req.params.id);
  if (!sh) return res.status(404).send('Shift not found');
  if (!shiftOwnedBy(sh, req.session.user)) return res.status(403).send('Not your day');
  const recs = dvirRecords(sh).filter(r => !req.query.truckId || r.truckId === req.query.truckId);
  const basis = Object.fromEntries(INSPECTION_CHECKLIST.map(i => [i.name, i]));
  const sigOf = (o) => o ? imgTag(o.signatureUrl, o.signature, 'driver signature') : '';
  const pres = [sh.inspection, ...(sh.inspections || [])].filter(Boolean);
  const pages = recs.map(r => {
    const pre = pres.find(i => (i.truckId || sh.startTruckId || sh.truckId) === r.truckId) || null;
    const eod = (sh.vehicleReports || []).find(q => q.truckId === r.truckId) || null;
    const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${esc(v == null || v === '' ? '—' : v)}</div></div>`;
    const items = r.preTrip && r.preTrip.answers ? r.preTrip.items.map(n => `<tr><td>${esc(n)}</td><td>${esc((basis[n] || {}).basis || '')}</td><td>${r.preTrip.answers[n] === 'ok' ? 'OK' : r.preTrip.answers[n] === 'defect' ? '<b>DEFECT</b>' : '—'}</td></tr>`).join('') : '';
    const final = sh.status === 'closed' && !!eod && !!r.preTrip;
    const body = `<h1>Driver's Vehicle Inspection Report <span style="font-size:13px;font-weight:600;color:#555">${esc(r.id)}</span></h1>
    <div class="sub">Valley Best Trucking · ${esc(fmtLogDate(sh.date))} · <span class="stamp ${final ? 'final' : 'draft'}">${final ? 'SIGNED — end-of-day report on file' : 'INCOMPLETE — ' + esc(r.gaps.join('; '))}</span></div>
    <div class="grid">${kv('Driver', sh.driverName)}${kv('Truck / tractor', r.truckNum)}${kv('Trailer(s)', r.trailers.length ? r.trailers.map(t => t.number).join(', ') : 'none attached')}${kv('Odometer', `${r.odometerStart == null ? '—' : Number(r.odometerStart).toLocaleString()} – ${r.odometerEnd == null ? 'open' : Number(r.odometerEnd).toLocaleString()}`)}</div>
    <h2>Pre-trip inspection — before the vehicle was operated</h2>
    ${r.preTrip ? `<div class="sub2">Inspected ${esc(fmtClock(r.preTrip.at))} · ${r.preTrip.noDefect ? '<b>No defect found</b> — every item marked OK by the driver' : `<b>Defects: ${esc(r.preTrip.defects.join(', '))}</b> — ${esc(r.preTrip.remarks)}`}</div>
      ${items ? `<table><tr><th>Item</th><th>Asked because</th><th>Driver's answer</th></tr>${items}</table>` : '<div class="block">Recorded before item-by-item answers were required: the driver marked the vehicle ' + (r.preTrip.noDefect ? 'satisfactory' : 'not satisfactory') + '.</div>'}
      ${r.preTrip.lastReportShown ? `<div class="sub2" style="margin-top:6px">Last report on this vehicle, shown to the driver before he drove it: ${esc(r.preTrip.lastReportShown.date)} by ${esc(r.preTrip.lastReportShown.driverName)} — ${r.preTrip.lastReportShown.noDefect ? 'no defects' : esc((r.preTrip.lastReportShown.defects || []).join(', ') || 'defects reported that day')}.</div>` : ''}
      ${r.preTrip.acknowledgedOpenDefects.length ? `<div class="sub2">Open defect reports the driver acknowledged: ${esc(r.preTrip.acknowledgedOpenDefects.map(a => `${a.defects.join(', ')} (${a.reportedBy}, ${a.date})`).join('; '))}.</div>` : ''}
      <div class="block" style="max-width:340px;page-break-inside:avoid"><div class="k">Driver's signature — pre-trip</div>${sigOf(pre) || '<i>not on record</i>'}</div>` : '<div class="block" style="border-color:#c00"><b>No pre-trip inspection is recorded for this vehicle.</b></div>'}
    <h2>End-of-day report — at the completion of the day's work</h2>
    ${eod ? `<div class="block" style="page-break-inside:avoid"><b>${eod.noDefect ? 'No defect or deficiency was found by or reported to the driver today.' : 'Defects found or reported today:'}</b>
        ${eod.defects.length ? `<div>At the end of the day: ${esc(eod.defects.join(', '))} — ${esc(eod.remarks)}</div>` : ''}
        ${(eod.reportedEarlier || []).map(e => `<div>Reported at the ${esc(e.source)}: ${esc(e.defects.join(', '))} — ${esc(e.remarks || '')} (report ${esc(e.id)})</div>`).join('')}
        <div class="sub2" style="margin-top:6px">${esc(eod.signedBy)} · signed ${esc(new Date(eod.signedAt).toLocaleString('en-US', { timeZone: OPERATING_TZ }))} (server time)</div>${sigOf(eod) || ''}</div>`
      : `<div class="block" style="border-color:#c00"><b>${sh.status === 'closed' ? 'No end-of-day vehicle report was made for this vehicle' + (sh.closeReason && sh.closeReason !== 'driver' ? ` (the day was closed by the office: ${esc(sh.closeReason)})` : '') + '.' : 'The day is still open.'}</b> Nothing is filled in for the driver.</div>`}
    <h2>Defects — repair and clearance</h2>
    ${r.defectReports.length ? r.defectReports.map(d => `<div class="block" style="page-break-inside:avoid"><b>${esc(d.id)} — ${esc(d.defects.join(', '))}</b> (${esc(d.severity || '')}${d.hold ? '; vehicle held out of service' : ''}) — “${esc(d.remarks)}”
        <table>${(d.history || []).map(h => `<tr><td>${esc(new Date(h.at).toLocaleString('en-US', { timeZone: OPERATING_TZ }))}</td><td>${esc(h.type)}</td><td>${esc(h.by || '')}${h.role ? ' (' + esc(h.role) + ')' : ''}</td><td>${esc(h.type === 'cleared' ? `${DEFECT_DECISIONS[h.decision] || h.decision} — ${h.responsible}: ${h.repair}` : h.type === 'reopened' ? h.reason : h.type === 'reported' ? (h.hold ? 'vehicle held' : 'driver: safe to drive') : '')}</td></tr>`).join('')}</table>
        ${d.status === 'open' ? '<b>Not yet corrected or certified.</b>' : ''}</div>`).join('') : '<div class="sub2">No defect was reported on this vehicle this day.</div>'}
    <div class="foot">${esc(r.id)} · generated from the inspection and report records as the driver made them; they are not editable. This page is a record of what was captured — whether it satisfies the carrier's inspection-report obligations is for the carrier's compliance adviser to confirm.</div>`;
    return { body, final };
  });
  if (!pages.length) return res.status(404).send('No vehicle on this day matches');
  res.type('html').send(printPage(`Vehicle Inspection Report ${sh.date} ${sh.driverName}`, pages.map(x => x.body).join(PAGE_BREAK), { draft: !pages.every(x => x.final) }));
});

// Defect reports: the office's list, and the one way a report is closed.
app.get('/api/defect-reports', reqMgr, (req, res) => {
  const status = String(req.query.status || '');
  const rows = (store.defectReports || []).filter(r => !status || r.status === status).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ reports: rows.map(defectReportPublic), open: openDefectReports().length, held: openDefectReports().filter(r => r.hold).length, blockingItems: BLOCKING_INSPECTION_ITEMS });
});
const DEFECT_DECISIONS = { 'corrected': 'Above defects corrected', 'no-correction-needed': 'Above defects need not be corrected for safe operation' };
// Closing a report. A minor report is the office's (manager or admin). A HOLD
// is released only by an admin — that is the vehicle's clearance — and a
// blocking defect is cleared only by a repair, never by "no correction needed".
app.post('/api/defect-reports/:id/resolve', reqMgr, async (req, res) => {
  const r = (store.defectReports || []).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'Defect report not found' });
  if (r.status !== 'open') return res.status(409).json({ error: `Already closed by ${r.resolution?.by || 'the office'} (${r.resolution?.decisionText || r.status})`, code: 'already_resolved' });
  if (r.hold && req.session.user.role !== 'admin') return res.status(403).json({ error: `${r.truckNum} is held out of service — only an admin records its clearance`, code: 'clearance_admin_only', adminOnly: true });
  const b = req.body || {};
  if (!DEFECT_DECISIONS[b.decision]) return res.status(400).json({ error: 'Choose: corrected, or no correction needed for safe operation' });
  if (r.holdReason === 'blocking-defect' && b.decision !== 'corrected') return res.status(400).json({ error: `${r.blocking.join(', ')} is a blocking defect — the truck is cleared by the repair, not by "no correction needed"`, code: 'repair_required' });
  const by = String(b.by || '').trim().slice(0, 80);
  if (by.length < 2) return res.status(400).json({ error: 'Name the mechanic or person who checked the truck' });
  const note = String(b.note || '').trim().slice(0, 1000);
  if (note.length < 3) return res.status(400).json({ error: b.decision === 'corrected' ? 'Say what was repaired' : 'Say why no correction is needed' });
  const wasHeld = !!r.hold;
  const at = new Date().toISOString();
  const clearedBy = req.session.user.displayName || req.session.user.username;
  r.status = 'cleared';
  // repair (what was done) · person responsible (by) · clearance (who recorded it, when)
  r.resolution = { decision: b.decision, decisionText: DEFECT_DECISIONS[b.decision], by, note, recordedBy: clearedBy, recordedByRole: req.session.user.role, at, releasedHold: wasHeld };
  (r.history = r.history || []).push({ type: 'cleared', at, by: clearedBy, role: req.session.user.role, decision: b.decision, responsible: by, repair: note, releasedHold: wasHeld });
  logAction(req.session.user, wasHeld ? 'cleared-vehicle-hold' : 'resolved-defect-report', r.id, { truck: r.truckNum, defects: r.defects, decision: b.decision, by, note, releasedHold: wasHeld });
  await saveData();
  res.json({ success: true, report: defectReportPublic(r), truckStillHeld: !!truckHold(r.truckId) });
});
// A correction to a closed report: it is reopened with a reason. The earlier
// closure stays in the history; if the report held the truck, the hold is back.
app.post('/api/defect-reports/:id/reopen', reqMgr, async (req, res) => {
  const r = (store.defectReports || []).find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'Defect report not found' });
  if (r.status === 'open') return res.status(409).json({ error: 'This report is already open', code: 'already_open' });
  const reason = String((req.body || {}).reason || '').trim().slice(0, 500);
  if (reason.length < 3) return res.status(400).json({ error: 'Say why the report is reopened' });
  const at = new Date().toISOString();
  const by = req.session.user.displayName || req.session.user.username;
  (r.history = r.history || []).push({ type: 'reopened', at, by, role: req.session.user.role, reason, previousResolution: r.resolution });
  r.status = 'open'; r.resolution = null;
  logAction(req.session.user, 'reopened-defect-report', r.id, { truck: r.truckNum, defects: r.defects, reason, holdRestored: !!r.hold });
  await saveData();
  res.json({ success: true, report: defectReportPublic(r), truckHeld: !!truckHold(r.truckId) });
});

app.post('/api/shifts/:id/break', reqAuth, async (req, res) => {
  const u = req.session.user;
  const s = (store.shifts || []).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (!shiftOwnedBy(s, u)) return res.status(403).json({ error: 'Not your day' });
  if (staleForDriver(s, u)) return res.status(409).json({ error: STALE_MSG(s), code: 'stale_shift_open' });
  if (s.status !== 'open') return res.status(400).json({ error: 'This day is closed' });
  const open = (s.breaks || []).find(b => !b.endAt);
  const now = new Date().toISOString();
  if (req.body?.action === 'start') {
    if (open) return res.status(400).json({ error: 'A break is already running' });
    s.breaks.push({ startAt: now, endAt: '' });
  } else if (req.body?.action === 'end') {
    if (!open) return res.status(400).json({ error: 'No break is running' });
    open.endAt = now;
  } else return res.status(400).json({ error: 'action must be start or end' });
  await saveData();
  res.json({ success: true, shift: shiftPublic(s) });
});

// A truck change mid-day: the old truck's final reading and the new truck's
// first reading are both captured, and the open freight segment (if any) is
// closed at the old reading — one vehicle per segment, always.
app.post('/api/shifts/:id/truck-change', reqAuth, async (req, res) => {
  const u = req.session.user;
  const s = (store.shifts || []).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (!shiftOwnedBy(s, u)) return res.status(403).json({ error: 'Not your day' });
  if (staleForDriver(s, u)) return res.status(409).json({ error: STALE_MSG(s), code: 'stale_shift_open' });
  if (s.status !== 'open') return res.status(400).json({ error: 'This day is closed' });
  const b = req.body || {};
  const to = (store.trucks || []).find(t => t.id === b.toTruckId);
  if (!to) return res.status(400).json({ error: 'Pick the truck you are changing to' });
  if (to.id === s.truckId) return res.status(400).json({ error: `You are already on ${to.truckNum}` });
  if (to.active === false || to.status === 'maintenance' || to.status === 'out-of-service') return res.status(400).json({ error: `${to.truckNum} is not available` });
  if (refuseHeldTruck(res, to.id)) return;
  const onTruck = openShiftOnTruck(to.id);
  if (onTruck) return res.status(409).json({ error: `${to.truckNum} is on ${onTruck.driverName}'s open day`, code: 'truck_in_use' });
  const fromOdo = parseOdometer(b.fromOdometer), toOdo = parseOdometer(b.toOdometer);
  if (fromOdo == null || Number.isNaN(fromOdo)) return res.status(400).json({ error: `Enter ${s.truckNum}'s final odometer` });
  if (toOdo == null || Number.isNaN(toOdo)) return res.status(400).json({ error: `Enter ${to.truckNum}'s starting odometer` });
  const floor = currentOdometerFloor(s);
  if (fromOdo < floor) return res.status(400).json({ error: `${s.truckNum}'s final reading cannot be below its starting reading ${floor.toLocaleString()}` });
  if (to.mileage != null && toOdo < to.mileage && !b.acceptLowerOdometer) return res.status(400).json({ error: `${to.truckNum} last read ${to.mileage.toLocaleString()} — the starting odometer cannot be lower`, code: 'odometer_below_last', lastOdometer: to.mileage });
  let trailer = null;
  if (b.toTrailerId !== undefined && b.toTrailerId) {
    trailer = (store.trailers || []).find(t => t.id === b.toTrailerId);
    if (!trailer || trailer.active === false) return res.status(400).json({ error: 'Unknown or deactivated trailer' });
    const onTrailer = openShiftWithTrailer(trailer.id, s.id);
    if (onTrailer) return res.status(409).json({ error: `Trailer ${trailer.number} is already on ${onTrailer.driverName}'s open day (${onTrailer.truckNum})`, code: 'trailer_in_use' });
  }
  const now = new Date().toISOString();
  // The replacement truck's own pre-trip inspection, before he drives it. A
  // day recorded before this rule (no `dvir` marker) changes trucks as it did.
  let pre = null;
  if (s.dvir) {
    const effTrailer = b.toTrailerId !== undefined ? trailer : ((store.trailers || []).find(t => t.id === s.trailerId) || null);
    pre = await preTripInspection(b, { u, truck: to, trailer: effTrailer, driverName: s.driverName, odo: toOdo, now, when: 'You are still on ' + s.truckNum });
    if (pre.respond) return res.status(pre.respond.status).json(pre.respond.body);
    if (pre.report) pre.report.shiftId = s.id;
  }
  const closed = await closeOpenSegmentForShift(s, { odometer: fromOdo, by: u, reason: 'truck-change', at: now });
  if (closed && closed.error) { if (pre && pre.report) store.defectReports = store.defectReports.filter(r => r !== pre.report); return res.status(400).json({ error: closed.error }); }
  const from = (store.trucks || []).find(t => t.id === s.truckId);
  if (from) from.mileage = fromOdo;
  to.mileage = toOdo;
  s.events.push({ type: 'truck-change', at: now, fromTruckId: s.truckId, fromTruckNum: s.truckNum, fromOdometer: fromOdo, toTruckId: to.id, toTruckNum: to.truckNum, toOdometer: toOdo,
                  fromTrailerId: s.trailerId, toTrailerId: b.toTrailerId === undefined ? s.trailerId : (trailer ? trailer.id : null), closedSegmentId: closed ? closed.id : null });
  if (pre) (s.inspections = s.inspections || []).push(pre.record);
  s.truckId = to.id; s.truckNum = to.truckNum;
  if (b.toTrailerId !== undefined) { s.trailerId = trailer ? trailer.id : null; s.trailerNum = trailer ? trailer.number : ''; }
  logAction(u, 'changed-truck', s.id, { from: from ? from.truckNum : s.truckId, fromOdometer: fromOdo, to: to.truckNum, toOdometer: toOdo, closedSegmentId: closed ? closed.id : null });
  await saveData();
  res.json({ success: true, shift: shiftPublic(s) });
});

// End day. Never force-closes freight: an open segment answers 409 with its
// details so the driver finishes the freight first. A manager may close with
// a logged reason through /close.
async function endShift(s, { odometer, by, reason, signature, forced, dryRun }) {
  const odo = parseOdometer(odometer);
  if (odo == null || Number.isNaN(odo)) return { error: 'Enter the ending odometer as a whole number' };
  const floor = currentOdometerFloor(s);
  if (odo < floor) return { error: `The ending odometer cannot be below ${s.truckNum}'s starting reading ${floor.toLocaleString()}` };
  // The day cannot end before its freight did: a closed segment on the
  // current truck fixes a floor, otherwise daily miles would fall below
  // billable miles.
  const lastFreight = segmentsForShift(s).filter(x => x.status === 'closed' && x.truckId === s.truckId && x.odEnd != null).sort((a, b) => b.odEnd - a.odEnd)[0];
  if (lastFreight && odo < lastFreight.odEnd) return { error: `The ${lastFreight.customer} freight ended at ${lastFreight.odEnd.toLocaleString()} — the day's ending odometer cannot be lower` };
  const openSeg = segmentsForShift(s).find(x => x.status === 'open');
  if (openSeg && !forced) return { error: `Freight segment still open — finish the ${openSeg.customer} freight (${openSeg.originName} → ${openSeg.destinationLabel}) before ending your day`, code: 'segment_open', segment: segmentPublic(openSeg), status: 409 };
  if (dryRun) return { ok: true };
  const now = new Date().toISOString();
  if (openSeg && forced) {
    const closed = await closeOpenSegmentForShift(s, { odometer: odo, by, reason: 'end-of-day-manager', at: now });
    if (closed && closed.error) return { error: closed.error };
    // The office typed this ending; the driver never confirmed it. Flag the
    // segment so it cannot lock (and its Freight Bill cannot go FINAL) until a
    // manager reviews the window with a reason.
    if (closed && !closed.error) {
      closed.needsReview = { at: now, by: by.username, reason: reason || 'closed by manager', note: 'Ending time and odometer were entered by the office when the day was closed for the driver. Review or correct them, then confirm with a reason.' };
    }
  }
  (s.breaks || []).forEach(b => { if (!b.endAt) b.endAt = now; });
  if (signature) { const sig = await storeSignature(signature, 'shift'); if (!sig.error) { s.endSignatureUrl = sig.url; s.endSignature = sig.inline; } }
  s.endAt = now; s.endOdometer = odo; s.status = 'closed';
  s.closedBy = by.username; s.closedAt = now; s.closeReason = reason || (forced ? 'closed by manager' : 'driver');
  const truck = (store.trucks || []).find(t => t.id === s.truckId);
  if (truck) truck.mileage = odo;
  return { ok: true };
}
app.post('/api/shifts/:id/end', reqAuth, async (req, res) => {
  const u = req.session.user;
  const s = (store.shifts || []).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (!shiftOwnedBy(s, u)) return res.status(403).json({ error: 'Not your day' });
  if (staleForDriver(s, u)) return res.status(409).json({ error: STALE_MSG(s), code: 'stale_shift_open' });
  if (s.status !== 'open') return res.status(400).json({ error: 'This day is already closed' });
  const b = req.body || {};
  // Everything is checked before anything is written: the odometer and the
  // open freight (dry run), the report on every vehicle driven, the pre-loads,
  // the signature.
  const dry = await endShift(s, { odometer: b.odometer, by: u, forced: false, dryRun: true });
  if (dry.error) return res.status(dry.status || 400).json({ error: dry.error, code: dry.code, segment: dry.segment });
  let vr = null, sig = { url: '', inline: '' };
  if (s.dvir) {
    vr = readVehicleReports(s, b);
    if (vr.error) return res.status(400).json({ error: vr.error, code: vr.code, vehicles: vr.vehicles });
  }
  const waiting = loadedNotDelivered(s.driverId);
  const preloads = [];
  for (const x of (Array.isArray(b.preloads) ? b.preloads : [])) {
    const hit = waiting.find(w => w.loadId === String(x && x.loadId) && Number(w.tripNum) === Number(x && x.tripNum));
    if (!hit) return res.status(400).json({ error: 'A pre-load is a trip that is loaded and not yet at the jobsite — that trip is not one', code: 'not_a_preload' });
    preloads.push(hit);
  }
  if (s.dvir) {
    sig = await storeSignature(b.signature || b.signatureUrl, 'shift');
    if (sig.error) return res.status(400).json({ error: sig.error });
    if (!sig.url && !sig.inline) return res.status(400).json({ error: 'Sign the end-of-day vehicle report', code: 'signature_required' });
  }
  const r = await endShift(s, { odometer: b.odometer, by: u, signature: s.dvir ? undefined : b.signature, forced: false });
  if (r.error) return res.status(r.status || 400).json({ error: r.error, code: r.code, segment: r.segment });
  if (vr) {
    const vehicles = vehiclesOperated(s);
    s.vehicleReports = vr.reports.map(x => {
      const v = vehicles.find(y => y.truckId === x.v.truckId) || x.v;
      let report = null;
      if (x.defects.length) {
        report = newDefectReport({ source: 'end-of-day', truck: { id: v.truckId, truckNum: v.truckNum }, trailer: v.trailers[0] || null, u, driverName: s.driverName,
          insp: { defects: x.defects, blocking: x.blocking, severity: x.severity, remarks: x.remarks, safeToOperate: x.safeToOperate, hold: x.hold, holdReason: x.holdReason, answers: null }, odo: v.odometerEnd, now: s.endAt, sig });
        report.shiftId = s.id; report.date = s.date;
        store.defectReports.push(report);
        if (report.hold) logAction(u, 'vehicle-held', report.id, { truck: v.truckNum, defects: x.defects, blocking: x.blocking, holdReason: x.holdReason, source: 'end-of-day', remarks: x.remarks });
      }
      // Defects reported on this vehicle earlier in the same day (its pre-trip) belong to the day's report too.
      const earlier = (store.defectReports || []).filter(d => d.shiftId === s.id && d.truckId === v.truckId && d !== report).map(d => ({ id: d.id, source: d.source || 'pre-trip', defects: d.defects, remarks: d.remarks, status: d.status }));
      return { id: genId('VR', id => (store.shifts || []).some(sh => (sh.vehicleReports || []).some(q => q.id === id))), kind: 'end-of-day', shiftId: s.id, date: s.date, driverId: s.driverId, driverName: s.driverName,
        truckId: v.truckId, truckNum: v.truckNum, trailers: v.trailers, odometerStart: v.odometerStart, odometerEnd: v.odometerEnd,
        // noDefect is the whole day's answer for this vehicle: nothing found at the end AND nothing reported earlier.
        noDefect: x.noDefect && !earlier.length, defects: x.defects, remarks: x.remarks, safeToOperate: x.safeToOperate, severity: x.severity, hold: x.hold,
        defectReportId: report ? report.id : null, reportedEarlier: earlier, signedAt: s.endAt, signedBy: s.driverName, signatureUrl: sig.url, signature: sig.inline };
    });
  }
  for (const pl of preloads) {
    const l = store.loads.find(x => x.id === pl.loadId); const t = l && (l.trips || []).find(x => Number(x.tripNum) === Number(pl.tripNum));
    if (t && !t.preload) { t.preload = { at: s.endAt, by: s.driverName, shiftId: s.id, date: s.date }; logAction(u, 'marked-preload', l.id, { tripNum: t.tripNum, ticket: t.ticket ? t.ticket.number : '', date: s.date }); }
  }
  logAction(u, 'ended-shift', s.id, { odometer: s.endOdometer, dailyMiles: shiftDerived(s).dailyMiles, ...(vr ? { vehicleReports: s.vehicleReports.map(q => ({ truck: q.truckNum, noDefect: q.noDefect, defects: q.defects })) } : {}), ...(preloads.length ? { preloads: preloads.map(q => q.loadId) } : {}) });
  await saveData();
  res.json({ success: true, shift: shiftPublic(s) });
});
app.post('/api/shifts/:id/close', reqMgr, async (req, res) => {
  const u = req.session.user;
  const s = (store.shifts || []).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (s.status !== 'open') return res.status(400).json({ error: 'This day is already closed' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to close a driver\'s day for them' });
  const r = await endShift(s, { odometer: req.body?.odometer, by: u, reason, forced: true });
  if (r.error) return res.status(r.status || 400).json({ error: r.error, code: r.code });
  logAction(u, 'closed-shift-for-driver', s.id, { driver: s.driverName, odometer: s.endOdometer, reason });
  await saveData();
  res.json({ success: true, shift: shiftPublic(s) });
});
app.get('/api/shifts', reqMgr, (req, res) => {
  const date = req.query.date || todayStr();
  let list = (store.shifts || []).filter(s => (req.query.all ? true : s.date === date) && (!req.query.driverId || s.driverId === req.query.driverId));
  res.json({ date, shifts: list.map(shiftPublic) });
});
app.get('/api/shifts/:id', reqAuth, (req, res) => {
  const s = (store.shifts || []).find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (!shiftOwnedBy(s, req.session.user)) return res.status(403).json({ error: 'Not your day' });
  res.json({ shift: shiftPublic(s) });
});

// ── PRINT PAGES: Daily Log and Freight Bill ──────────────────────────────────
// Rendered from the records on every request. No stored documents, no PDF.
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function printPage(title, body, { draft } = {}) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font:13px/1.45 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111;margin:0;padding:24px;background:#fff}
 h1{font-size:20px;margin:0 0 2px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:#555;margin:18px 0 6px}
 .sub{color:#555;margin-bottom:14px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px 18px}
 .k{font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:#666}.v{font-weight:700;font-variant-numeric:tabular-nums}
 table{width:100%;border-collapse:collapse;margin-top:6px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ddd;font-variant-numeric:tabular-nums}th{font-size:10px;text-transform:uppercase;letter-spacing:.06em;color:#666}
 td.r,th.r{text-align:right}.tot td{font-weight:700;border-top:2px solid #111}
 .block{border:1px solid #ccc;border-radius:8px;padding:12px 14px;margin:10px 0}
 .draft{position:fixed;top:40%;left:0;right:0;text-align:center;font-size:96px;font-weight:900;color:rgba(200,0,0,.12);transform:rotate(-20deg);pointer-events:none}
 .stamp{display:inline-block;padding:2px 8px;border-radius:12px;font-size:11px;font-weight:700}.stamp.draft{position:static;transform:none;font-size:11px;background:#fee;color:#b00;opacity:1}.stamp.final{background:#e8f7ee;color:#0a6b3a}
 .foot{margin-top:24px;font-size:11px;color:#666}.sig img{max-height:70px;border:1px solid #ddd;border-radius:6px;background:#fff}
 @media print{body{padding:0}.noprint{display:none}}
</style></head><body>${draft ? '<div class="draft">DRAFT</div>' : ''}
<div class="noprint" style="margin-bottom:12px"><button onclick="window.print()">Print</button></div>
${body}<div class="foot">Valley Best Dispatch · generated ${esc(new Date().toLocaleString('en-US', { timeZone: OPERATING_TZ }))}</div></body></html>`;
}
const hm = (mins) => mins == null ? '—' : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
app.get('/api/shifts/:id/daily-log', reqAuth, (req, res) => {
  const s = (store.shifts || []).find(x => x.id === req.params.id);
  if (!s) return res.status(404).send('Shift not found');
  if (!shiftOwnedBy(s, req.session.user)) return res.status(403).send('Not your day');
  const d = shiftDerived(s);
  const kv = (k, v) => `<div><div class="k">${esc(k)}</div><div class="v">${esc(v == null || v === '' ? '—' : v)}</div></div>`;
  const legs = d.legs.map(l => `<tr><td>${esc(l.truckNum)}</td><td>${esc(fmtClock(l.fromAt))}${l.toAt ? ' → ' + esc(fmtClock(l.toAt)) : ' → open'}</td><td class="r">${l.from == null ? '—' : l.from.toLocaleString()}</td><td class="r">${l.to == null ? '—' : l.to.toLocaleString()}</td><td class="r">${l.to != null && l.from != null ? (l.to - l.from).toLocaleString() : '—'}</td></tr>`).join('');
  const segs = d.segments.map(x => `<div class="block"><b>${esc(x.customer)}</b> · ${esc(x.originName)} → ${esc(x.destinationLabel)} <span class="stamp ${x.status === 'closed' ? 'final' : 'draft'}">${x.status}</span>
    <div class="grid" style="margin-top:6px">${kv('Time', `${fmtClock(x.timeStart)} → ${x.timeEnd ? fmtClock(x.timeEnd) : 'open'}`)}${kv('Billable hours', x.billableMinutes == null ? null : (x.billableMinutes / 60).toFixed(2))}${kv('Odometer', `${x.odStart.toLocaleString()} → ${x.odEnd == null ? 'open' : x.odEnd.toLocaleString()}`)}${kv('Billable miles', x.billableMiles == null ? null : x.billableMiles.toLocaleString())}${kv('Loads / trips', `${x.loadIds.length} / ${x.tripCount}`)}${kv('Actual tons', x.actualTons ? x.actualTons.toFixed(2) : null)}</div></div>`).join('') || '<div class="sub">No freight segments on this day.</div>';
  const breaks = (s.breaks || []).map(b => `<tr><td>${esc(fmtClock(b.startAt))}</td><td>${b.endAt ? esc(fmtClock(b.endAt)) : 'open'}</td><td class="r">${b.endAt ? Math.round((Date.parse(b.endAt) - Date.parse(b.startAt)) / 60000) : '—'}</td></tr>`).join('');
  const insp = s.inspection || {};
  const body = `<h1>Daily Log — ${esc(s.driverName)}</h1><div class="sub">${esc(s.date)} · ${esc(s.startTruckNum || s.truckNum)}${s.trailerNum ? ' + trailer ' + esc(s.trailerNum) : ''} <span class="stamp ${s.status === 'closed' ? 'final' : 'draft'}">${s.status === 'closed' ? 'day closed' : 'day open'}</span></div>
  <div class="grid">${kv('Shift start', fmtClock(s.startAt))}${kv('Shift end', s.endAt ? fmtClock(s.endAt) : 'open')}${kv('Start odometer', s.startOdometer.toLocaleString())}${kv('End odometer', s.endOdometer == null ? null : s.endOdometer.toLocaleString())}
    ${kv('Daily miles', d.dailyMiles == null ? null : d.dailyMiles.toLocaleString())}${kv('Billable miles', d.billableMiles.toLocaleString())}${kv('Non-billable miles', d.nonBillableMiles == null ? null : d.nonBillableMiles.toLocaleString())}${kv('Breaks', hm(d.breakMinutes))}${kv('Work time', hm(d.workMinutes))}${kv('Billable hours', (d.billableMinutes / 60).toFixed(2))}</div>
  <h2>Odometer legs</h2><table><tr><th>Truck</th><th>Period</th><th class="r">Start</th><th class="r">End</th><th class="r">Miles</th></tr>${legs}</table>
  <h2>Freight segments (billable)</h2>${segs}
  <h2>Breaks</h2>${breaks ? `<table><tr><th>Start</th><th>End</th><th class="r">Minutes</th></tr>${breaks}</table>` : '<div class="sub">None recorded.</div>'}
  <h2>Pre-trip inspection</h2><div class="block">${insp.satisfactory ? 'All items satisfactory' : `Defects: ${esc((insp.defects || []).join(', '))}`}${insp.remarks ? ` · Remarks: ${esc(insp.remarks)}` : ''} · ${esc(fmtClock(insp.at))}
    <div class="sig" style="margin-top:6px">${insp.signatureUrl || insp.signature ? `<img src="${esc(insp.signatureUrl || insp.signature)}" alt="signature">` : 'no signature'}</div>
    <div class="sub" style="margin-top:6px">Items: ${esc((insp.items || INSPECTION_ITEMS).join(' · '))}</div></div>
  ${(s.events || []).length ? `<h2>Events</h2><table>${s.events.map(e => `<tr><td>${esc(fmtClock(e.at))}</td><td>${esc(e.type === 'truck-change' ? `Truck change ${e.fromTruckNum} (${e.fromOdometer.toLocaleString()}) → ${e.toTruckNum} (${e.toOdometer.toLocaleString()})` : e.type)}</td></tr>`).join('')}</table>` : ''}`;
  res.type('html').send(printPage(`Daily Log ${s.date} ${s.driverName}`, body, { draft: s.status !== 'closed' }));
});

// ── DAILY LOG BOOK (paperwork P1) ────────────────────────────────────────────
// One printable Daily Log Book per driver per operational day, read from the
// records VBT already owns: the shift (truck, trailer, odometers, breaks,
// inspection), its freight segments, the trips with their tickets, and the
// POs they were hauled for. Nothing in it is a second copy of that data: it
// is derived on every read. Only two inputs are new because no record held
// them: fuel purchases (on the shift) and the driver's end-of-day signature
// (on the shift that owns the day, with a snapshot of exactly what was
// signed). An unknown reading stays unknown: miles come only from valid
// odometer readings, counts only from completed trips, a checklist only
// from a recorded inspection, and a day that was never started is never
// invented.
const DAYLOG_MAX_GALLONS = 999;
function shiftById(id) { return (store.shifts || []).find(s => s.id === id) || null; }
function dateOfIso(iso) { return iso ? todayStrAt(new Date(iso)) : ''; }
function fmtLogDate(dateStr) {
  // "9/14/2026 MON" — the paper form's date box (operating time zone).
  if (!dateStr) return '';
  const d = new Date(`${dateStr}T12:00:00Z`);
  const wd = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(d).toUpperCase();
  const [y, m, dd] = dateStr.split('-').map(Number);
  return `${m}/${dd}/${y} ${wd}`;
}
function dailyLogShifts(driverId, date) {
  return (store.shifts || []).filter(s => s.driverId === driverId && s.date === date).sort((a, b) => String(a.startAt).localeCompare(String(b.startAt)));
}
// Which operational day owns a trip: the day of the freight segment it ran
// inside; else the day whose shift window it started in (a day that crossed
// midnight keeps its trips); else the operating date of its first stamp — a
// trip run with no day open shows on the date it ran, flagged.
function tripDayOwner(driverId, trip) {
  const startIso = trip.isoStamps && trip.isoStamps.start;
  if (!startIso) return null;
  if (trip.freightSegmentId) {
    const seg = segmentById(trip.freightSegmentId); const sh = seg && shiftById(seg.shiftId);
    if (sh) return { date: sh.date, how: 'segment', shiftId: sh.id };
  }
  const sh = (store.shifts || []).find(s => s.driverId === driverId && s.startAt && s.startAt <= startIso && (!s.endAt || startIso <= s.endAt)
    && (Date.parse(startIso) - Date.parse(s.startAt)) < SHIFT_STALE_HOURS * 3600e3);
  if (sh) return { date: sh.date, how: 'shift', shiftId: sh.id };
  return { date: dateOfIso(startIso), how: 'clock', shiftId: null };
}
function tripsForDriverDay(driverId, date) {
  const out = [];
  for (const l of [...store.loads, ...loadsInArchive()]) {
    for (const t of (l.trips || [])) {
      if ((t.driverId || l.truckId) !== driverId) continue;
      const owner = tripDayOwner(driverId, t);
      if (!owner || owner.date !== date) continue;
      out.push({ load: l, trip: t, owner });
    }
    // A pre-load delivered on a later day: its DELIVERY belongs to the day it
    // was delivered (the day it was loaded keeps it as a pre-load, uncounted).
    for (const t of (l.trips || [])) {
      if (!t.preload || !tripIsCompleted(t) || (t.driverId || l.truckId) !== driverId) continue;
      const done = dateOfIso(t.isoStamps && t.isoStamps.completed);
      const owner = tripDayOwner(driverId, t);
      if (done === date && owner && owner.date !== date) out.push({ load: l, trip: t, owner: { date, how: 'preload-delivery', shiftId: null }, preloadDelivery: true, loadedOn: owner.date });   // the driver's day that loaded it
    }
  }
  return out.sort((a, b) => String(a.trip.isoStamps.start).localeCompare(String(b.trip.isoStamps.start)));
}
function fuelLive(s) { return (s.fuel || []).filter(f => !f.removed); }
function fuelPublic(f) {
  const { receipt, ...rest } = f;
  return { ...rest, hasReceipt: !!(f.receiptUrl || receipt), receipt: receipt ? '[stored]' : '' };
}
function dayLogSummary(dl) {
  if (!dl) return null;
  return { signedAt: dl.signedAt, signedBy: dl.signedBy, hash: dl.hash, hasSignature: !!(dl.signatureUrl || dl.signature) };
}
// The odometer rows of one shift, in the paper form's shape: start → first
// freight origin (repositioning), each freight segment (origin → jobsite,
// loads = its completed trips), the gaps between, and the last reading →
// end of day. One truck change ends the rows of one leg and starts the next.
// Miles appear only when both readings exist and the later one is not lower;
// a lower reading is kept, shown, and flagged — never "corrected".
function dailyLogMileRows(s, exceptions) {
  const legs = shiftLegs(s);
  const segs = segmentsForShift(s).map(segmentPublic).sort((a, b) => (a.odStart ?? 0) - (b.odStart ?? 0) || String(a.timeStart).localeCompare(String(b.timeStart)));
  const rows = []; const used = new Set(); let contradictory = false;
  const flagsOf = (from, to) => {
    const flags = [];
    if (from == null || to == null) flags.push('missing');
    else if (to < from) flags.push('decreasing');
    return flags;
  };
  const push = (r) => {
    r.flags = flagsOf(r.odStart, r.odEnd);
    r.miles = r.flags.length ? null : r.odEnd - r.odStart;
    if (r.flags.includes('decreasing')) contradictory = true;
    rows.push(r);
  };
  legs.forEach((leg, li) => {
    const legSegs = segs.filter(x => x.truckId === leg.truckId && (x.timeStart || '') >= (leg.fromAt || '') && (!leg.toAt || (x.timeStart || '') <= leg.toAt));
    let cursor = leg.from, cursorLabel = li === 0 ? 'Start of day' : `Truck change to ${leg.truckNum}`;
    legSegs.forEach(x => {
      used.add(x.id);
      if (x.odStart != null && (cursor == null || x.odStart !== cursor)) {
        if (cursor != null && x.odStart < cursor) exceptions.push({ code: 'odometer_contradictory', text: `${leg.truckNum}: freight ${x.customer} started at ${x.odStart.toLocaleString()}, below the previous reading ${cursor.toLocaleString()}` });
        push({ kind: 'reposition', truckNum: leg.truckNum, from: cursorLabel, to: x.originName || 'yard', odStart: cursor, odEnd: x.odStart, loads: null, billable: false, poNumbers: [], material: '' });
      }
      push({ kind: 'freight', truckNum: leg.truckNum, segmentId: x.id, customer: x.customer, from: x.originName || (x.originYards || []).map(y => y.name).join(', ') || 'yard', to: x.destinationLabel || 'jobsite', odStart: x.odStart, odEnd: x.odEnd, loads: x.tripsDelivered, trips: x.tripCount, billable: true, poNumbers: x.poNumbers || [], material: [...new Set((x.loadIds || []).map(id => (findLoadAnywhere(id) || {}).material).filter(Boolean))].join(', '), status: x.status });
      if (x.status !== 'closed' || x.odEnd == null) { exceptions.push({ code: 'segment_open', text: `Freight ${x.customer} (${x.originName} → ${x.destinationLabel}) has no ending odometer${x.status === 'closed' ? '' : ' — still open'}` }); cursor = null; }
      else { if (x.odEnd < x.odStart) exceptions.push({ code: 'odometer_decreasing', text: `Freight ${x.customer}: ending odometer ${x.odEnd.toLocaleString()} is below its start ${x.odStart.toLocaleString()}` }); cursor = x.odEnd; }
      cursorLabel = x.destinationLabel || 'jobsite';
    });
    const isLast = li === legs.length - 1;
    const legEndLabel = leg.toAt ? (isLast && s.status === 'closed' ? 'End of day' : `Truck change from ${leg.truckNum}`) : 'End of day (day open)';
    // Closing row: last reading → the leg's end. An open day with no freight
    // yet has nothing to show; an open day after freight shows "no reading".
    if (leg.to != null || legSegs.length) push({ kind: 'return', truckNum: leg.truckNum, from: cursorLabel, to: legEndLabel, odStart: cursor, odEnd: leg.to, loads: null, billable: false, poNumbers: [], material: '' });
    if (leg.to != null && cursor != null && leg.to < cursor) exceptions.push({ code: 'odometer_contradictory', text: `${leg.truckNum}: the ${legEndLabel.toLowerCase()} reading ${leg.to.toLocaleString()} is below the last freight reading ${cursor.toLocaleString()}` });
    if (leg.to != null && leg.from != null && leg.to < leg.from) exceptions.push({ code: 'odometer_decreasing', text: `${leg.truckNum}: ending reading ${leg.to.toLocaleString()} is below the starting reading ${leg.from.toLocaleString()}` });
  });
  segs.filter(x => !used.has(x.id)).forEach(x => {
    exceptions.push({ code: 'segment_truck_mismatch', text: `Freight ${x.customer} was recorded on ${x.truckNum}, not on this day's truck legs — its miles are shown but not added to the day` });
    push({ kind: 'freight', truckNum: x.truckNum, segmentId: x.id, customer: x.customer, from: x.originName || 'yard', to: x.destinationLabel || 'jobsite', odStart: x.odStart, odEnd: x.odEnd, loads: x.tripsDelivered, trips: x.tripCount, billable: true, poNumbers: x.poNumbers || [], material: '', status: x.status, unmatched: true });
  });
  // The day's miles are the legs' miles (start → end per truck), never the
  // sum of the rows: a row inside a leg is already inside that leg's miles.
  // Readings that contradict each other anywhere in the day leave the total
  // unknown: a flagged row is shown, never averaged into a number.
  let milesToday = 0, valid = s.status === 'closed' && !contradictory;
  for (const leg of legs) {
    if (leg.from == null || leg.to == null) { valid = false; continue; }
    if (leg.to < leg.from) { valid = false; continue; }
    milesToday += leg.to - leg.from;
  }
  return { rows, legs, milesToday: valid ? milesToday : null, milesValid: valid };
}
function dailyLogInspection(s) {
  const insp = s.inspection;
  if (!insp || typeof insp.satisfactory !== 'boolean') return { recorded: false, shiftId: s.id, truckNum: s.startTruckNum || s.truckNum, items: (insp && insp.items) || INSPECTION_ITEMS, checklist: ((insp && insp.items) || INSPECTION_ITEMS).map(name => ({ name, state: 'blank' })), satisfactory: null, defects: [], remarks: (insp && insp.remarks) || '', at: (insp && insp.at) || '', hasSignature: false };
  const items = insp.items || INSPECTION_ITEMS;
  const defects = insp.defects || [];
  // Satisfactory: the driver attested every item — each gets its X. Not
  // satisfactory: he listed defects, not a per-item verdict — a defect marks
  // the items its text names; the others stay blank (not attested).
  const checklist = items.map(name => {
    // The driver's own answer, where the inspection recorded one per item.
    if (insp.answers && insp.answers[name]) return insp.answers[name] === 'defect' ? { name, state: 'defect', defect: name } : { name, state: 'ok' };
    if (insp.satisfactory) return { name, state: 'ok' };
    const hit = defects.find(d => String(d).toLowerCase().includes(name.toLowerCase().split(' ')[0].replace(/s$/, '')) || name.toLowerCase().includes(String(d).toLowerCase()));
    return { name, state: hit ? 'defect' : 'blank', defect: hit || '' };
  });
  // Fields added only where the inspection recorded them, so a log signed
  // before per-item answers existed still reads exactly as it was signed.
  return { recorded: true, shiftId: s.id, truckNum: s.startTruckNum || s.truckNum, items, checklist, satisfactory: insp.satisfactory, defects, remarks: insp.remarks || '', at: insp.at || '', hasSignature: !!(insp.signatureUrl || insp.signature),
    ...(insp.answers ? { answered: true } : {}), ...(insp.defectReportId ? { safeToOperate: insp.safeToOperate, defectReportId: insp.defectReportId } : {}),
    ...(insp.acknowledgedOpenDefects ? { acknowledgedOpenDefects: insp.acknowledgedOpenDefects } : {}) };
}
// Everything below the sign-off block is what the driver signs; the hash is
// taken over exactly these sections, in this order.
function dailyLogContent(driverId, date) {
  const shifts = dailyLogShifts(driverId, date);
  const exceptions = [];
  const roster = rosterDriver(driverId);
  const trips = tripsForDriverDay(driverId, date);
  const first = shifts[0] || null, last = shifts[shifts.length - 1] || null;
  if (!first) exceptions.push({ code: 'no_shift', text: trips.length ? 'No day was started for this date — the trips below ran with no day open (no odometers, no inspection, no hours)' : 'No day was started for this date' });
  if (shifts.length > 1) exceptions.push({ code: 'multiple_shifts', text: `${shifts.length} days were started on this date — all are shown in order` });
  shifts.forEach(s => { if (s.status === 'open') exceptions.push({ code: 'shift_open', text: `The day on ${s.truckNum} is still open — hours and miles are not final` }); });
  const header = {
    driverId, driverName: first ? first.driverName : (roster && roster.name) || driverId,
    date, dateLabel: fmtLogDate(date),
    truckNum: first ? (shifts.map(s => s.startTruckNum || s.truckNum).concat(shifts.flatMap(s => (s.events || []).filter(e => e.type === 'truck-change').map(e => e.toTruckNum))).filter((v, i, a) => a.indexOf(v) === i).join(' / ')) : '',
    trailerNum: first ? shifts.map(s => s.trailerNum).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' / ') : '',
    shiftIds: shifts.map(s => s.id), shiftStatus: first ? (shifts.every(s => s.status === 'closed') ? 'closed' : 'open') : 'none',
  };
  // Hours: from the shift's own stamps and its breaks, only when they are in order.
  const breakMinutes = shifts.reduce((n, s) => n + Math.round((s.breaks || []).reduce((sum, b) => sum + (b.endAt ? Math.max(0, (Date.parse(b.endAt) - Date.parse(b.startAt)) / 60000) : 0), 0)), 0);
  let spanMinutes = null;
  if (first && last && last.endAt && shifts.every(s => s.status === 'closed')) {
    spanMinutes = shifts.reduce((n, s) => n + Math.round((Date.parse(s.endAt) - Date.parse(s.startAt)) / 60000), 0);
    if (spanMinutes < 0) { exceptions.push({ code: 'time_contradictory', text: 'The day ended before it started — hours cannot be computed' }); spanMinutes = null; }
  }
  shifts.forEach(s => { if ((s.breaks || []).some(b => !b.endAt)) exceptions.push({ code: 'break_open', text: 'A break is still running — it is not counted' }); });
  const hours = {
    timeStart: first ? first.startAt : '', timeEnd: last && last.endAt ? last.endAt : '',
    timeStartLabel: first ? fmtClock(first.startAt) : '', timeEndLabel: last && last.endAt ? fmtClock(last.endAt) : '',
    breakMinutes, spanMinutes, workMinutes: spanMinutes == null ? null : Math.max(0, spanMinutes - breakMinutes),
    totalHours: spanMinutes == null ? null : Math.round(Math.max(0, spanMinutes - breakMinutes) / 60 * 100) / 100,
    breaks: shifts.flatMap(s => (s.breaks || []).map(b => ({ startAt: b.startAt, endAt: b.endAt || '', minutes: b.endAt ? Math.round((Date.parse(b.endAt) - Date.parse(b.startAt)) / 60000) : null }))),
  };
  // Odometer rows and the day's miles, per shift, legs never double counted.
  const mileRows = []; let milesToday = first ? 0 : null; let milesValid = !!first;
  const legs = [];
  shifts.forEach(s => { const m = dailyLogMileRows(s, exceptions); mileRows.push(...m.rows); legs.push(...m.legs.map(l => ({ truckNum: l.truckNum, from: l.from, to: l.to, fromAt: l.fromAt, toAt: l.toAt, miles: l.from != null && l.to != null && l.to >= l.from ? l.to - l.from : null }))); if (m.milesToday == null) milesValid = false; else milesToday += m.milesToday; });
  if (first && !milesValid) milesToday = null;
  if (first && shifts.every(s => s.status === 'closed') && !milesValid) exceptions.push({ code: 'miles_unknown', text: 'Miles today cannot be computed from the readings recorded — see the flagged rows' });
  const closedSegs = shifts.flatMap(s => segmentsForShift(s)).map(segmentPublic).filter(x => x.status === 'closed' && x.odEnd != null && x.odEnd >= x.odStart);
  const billableMiles = closedSegs.reduce((n, x) => n + x.billableMiles, 0);
  const miles = { rows: mileRows, legs, milesToday, billableMiles: first ? billableMiles : null, nonBillableMiles: milesToday == null ? null : Math.max(0, milesToday - billableMiles) };
  // One row per trip. Loads delivered = completed trips only.
  const tripRows = trips.map(({ load: l, trip: t, owner, preloadDelivery, loadedOn }) => {
    const po = findPoAnywhere(l.poId) || {};
    const planned = resolvePickupYard(l, po, null);
    // On the day it was loaded, a pre-load is a pre-load — whatever happened to
    // it afterwards — so that day's log never changes when it is delivered.
    const preloadDay = !!t.preload && !preloadDelivery && !(tripIsCompleted(t) && dateOfIso(t.isoStamps && t.isoStamps.completed) === owner.date);
    if (preloadDay) {
      const st0 = t.isoStamps || {};
      return {
        loadId: l.id, tripNum: t.tripNum, poId: l.poId || '', poNumber: po.poNumber || '', customer: po.customer || l.customer || '', material: l.material || '',
        startLocation: t.actualYardName || `${planned.name} (planned)`, startLocationSource: t.actualYardName ? 'actual' : 'planned',
        destination: destinationLabelOf(po), truckNum: t.truckNum || '', segmentId: t.freightSegmentId || '',
        ticketNumber: t.ticket ? t.ticket.number || '' : '', ticketSource: t.ticket ? t.ticket.source || '' : '', netTons: t.ticket && t.ticket.netTons != null ? Number(t.ticket.netTons) : null,
        startAt: st0.start || '', arrivedPickupAt: st0.arrivedPickup || '', loadedAt: st0.loadedAt || '', arrivedJobsiteAt: '', completedAt: '',
        status: 'preload', counted: false, association: owner.how, preload: { markedAt: t.preload.at },
      };
    }
    const completed = tripIsCompleted(t);
    const finalized = l.approvalStatus === 'submitted' || l.approvalStatus === 'approved' || !!l.allTripsDone;
    const st = t.isoStamps || {};
    if (owner.how === 'clock') exceptions.push({ code: 'trip_without_day', text: `Trip ${t.tripNum} on ${po.poNumber || l.id} ran with no day open — no odometer or freight record for it` });
    if (!completed) exceptions.push({ code: 'trip_incomplete', text: `Trip ${t.tripNum} on ${po.poNumber || l.id} was not completed — it is listed but not counted as a load` });
    return {
      loadId: l.id, tripNum: t.tripNum, poId: l.poId || '', poNumber: po.poNumber || '', customer: po.customer || l.customer || '', material: l.material || '',
      startLocation: t.actualYardName || (st.arrivedPickup ? 'Yard not recorded' : `${planned.name} (planned)`), startLocationSource: t.actualYardName ? 'actual' : (st.arrivedPickup ? 'unknown' : 'planned'),
      destination: destinationLabelOf(po), truckNum: t.truckNum || '', segmentId: t.freightSegmentId || '',
      ticketNumber: t.ticket ? t.ticket.number || '' : '', ticketSource: t.ticket ? t.ticket.source || '' : '', netTons: t.ticket && t.ticket.netTons != null ? Number(t.ticket.netTons) : null,
      startAt: st.start || '', arrivedPickupAt: st.arrivedPickup || '', loadedAt: st.loadedAt || '', arrivedJobsiteAt: st.arrivedJobsite || '', completedAt: st.completed || '',
      status: completed ? 'completed' : (finalized ? 'not-completed' : 'in-progress'), counted: completed, association: owner.how,
      ...(preloadDelivery ? { preloadDelivery: { loadedOn } } : {}),
    };
  });
  const totals = {
    tripsListed: tripRows.length, loadsDelivered: tripRows.filter(r => r.counted).length,
    ticketTons: Math.round(tripRows.filter(r => r.counted && r.netTons != null).reduce((n, r) => n + r.netTons, 0) * 100) / 100,
    ticketsOnCompleted: tripRows.filter(r => r.counted && r.ticketNumber).length,
    milesToday, billableMiles: miles.billableMiles, nonBillableMiles: miles.nonBillableMiles, totalHours: hours.totalHours, breakMinutes,
  };
  const inspections = shifts.flatMap(sh => [dailyLogInspection(sh), ...(sh.inspections || []).map(i => dailyLogInspection({ ...sh, inspection: i, startTruckNum: i.truckNum }))]);
  if (first && inspections.some(i => !i.recorded)) exceptions.push({ code: 'inspection_missing', text: 'No pre-trip inspection is recorded for this day — the checklist is left blank' });
  const fuel = shifts.flatMap(s => fuelLive(s).map(f => ({ ...fuelPublic(f), shiftId: s.id })));
  if (first && !fuel.length) exceptions.push({ code: 'fuel_none', text: 'No fuel purchase recorded' });
  const comments = [];
  inspections.forEach(i => { if (i.recorded && !i.satisfactory) comments.push({ kind: 'defect', text: `Pre-trip defects (${i.truckNum}): ${i.defects.join(', ')}` }); if (i.remarks) comments.push({ kind: 'remark', text: `Inspection remarks (${i.truckNum}): ${i.remarks}` }); });
  const preloadRows = tripRows.filter(r => r.status === 'preload');
  preloadRows.forEach(r => comments.push({ kind: 'preload', text: `Pre-load: ${r.material} on ${r.poNumber || r.loadId}${r.ticketNumber ? ` (ticket ${r.ticketNumber})` : ''} loaded at ${r.startLocation} for delivery on a later day — not a delivery today` }));
  shifts.forEach(s => {
    (s.vehicleReports || []).forEach(q => comments.push({ kind: 'vehicle-report', text: `End-of-day vehicle report — ${vehicleLabel(q)}: ${q.noDefect ? 'no defects found or reported today' : [q.defects.length ? `defects found: ${q.defects.join(', ')} (${q.remarks})` : 'no new defects at the end of the day', ...(q.reportedEarlier || []).map(e => `reported at the ${e.source}: ${e.defects.join(', ')}`)].join('; ')} — signed ${fmtClock(q.signedAt)}` }));
    if (s.dvir && s.status === 'closed' && !(s.vehicleReports || []).length) exceptions.push({ code: 'vehicle_report_missing', text: 'No end-of-day vehicle report was made for this day (the day was closed by the office) — none is invented' });
    if (s.notes) comments.push({ kind: 'note', text: s.notes });
    (s.events || []).forEach(e => {
      if (e.type === 'truck-change') comments.push({ kind: 'event', text: `Truck change ${fmtClock(e.at)}: ${e.fromTruckNum} at ${Number(e.fromOdometer).toLocaleString()} → ${e.toTruckNum} at ${Number(e.toOdometer).toLocaleString()}` });
      else if (e.type === 'odometer-below-last') comments.push({ kind: 'event', text: `Starting odometer ${Number(e.odometer).toLocaleString()} was below the truck's last reading ${Number(e.lastOdometer).toLocaleString()} — confirmed by the driver` });
    });
    if (s.status === 'closed' && s.closeReason && s.closeReason !== 'driver') comments.push({ kind: 'office', text: `Day closed by the office (${s.closedBy}): ${s.closeReason}` });
    segmentsForShift(s).forEach(x => { if (x.needsReview) comments.push({ kind: 'office', text: `Freight ${x.customer} ending entered by the office — ${x.needsReview.reason || 'review'}` }); });
  });
  // The office's follow-up on a defect is the office's record, made after the
  // driver signs; it is shown beside the log, never part of what he signed.
  const defectFollowUp = inspections.filter(i => i.defectReportId).map(i => {
    const r = (store.defectReports || []).find(x => x.id === i.defectReportId);
    if (!r) return null;
    if (r.status === 'open') exceptions.push({ code: 'defect_open', text: `${r.truckNum}: ${r.defects.join(', ')} reported at the pre-trip inspection — the office has not recorded a correction or a clearance yet.` });
    return { id: r.id, truckNum: r.truckNum, defects: r.defects, driverSaid: 'safe to drive today', status: r.status, resolution: r.resolution ? { decisionText: r.resolution.decisionText, by: r.resolution.by, note: r.resolution.note, at: r.resolution.at } : null };
  }).filter(Boolean);
  return { header, hours, miles, trips: tripRows, totals, inspections, fuel, comments, exceptions, shifts, defectFollowUp };
}
function dailyLogHash(content) {
  const { header, hours, miles, trips, totals, inspections, fuel, comments } = content;
  return crypto.createHash('sha256').update(JSON.stringify({ header, hours, miles, trips, totals, inspections, fuel, comments })).digest('hex');
}
function dailyLogChanges(snapshot, content) {
  const changed = [];
  for (const k of ['header', 'hours', 'miles', 'trips', 'totals', 'inspections', 'fuel', 'comments']) {
    if (JSON.stringify(snapshot[k]) !== JSON.stringify(content[k])) changed.push(k);
  }
  return changed;
}
function buildDailyLog(driverId, date) {
  const c = dailyLogContent(driverId, date);
  const { shifts, ...content } = c;
  const owner = shifts[0] || null;
  const hash = dailyLogHash(content);
  const dl = owner && owner.dayLog ? owner.dayLog : null;
  let signoff = null, status;
  if (dl) {
    const changes = dl.hash === hash ? [] : dailyLogChanges(dl.snapshot || {}, content);
    signoff = { signedAt: dl.signedAt, signedBy: dl.signedBy, hasSignature: !!(dl.signatureUrl || dl.signature), hash: dl.hash, changed: dl.hash !== hash, changes, history: (dl.history || []).map(h => ({ signedAt: h.signedAt, hash: h.hash })) };
    if (signoff.changed) content.exceptions.push({ code: 'changed_since_signed', text: `This log changed after it was signed at ${fmtClock(dl.signedAt)} (${changes.join(', ')}) — the driver must review and sign again; the signed version is kept` });
  }
  if (!owner) status = 'no-day';
  else if (content.header.shiftStatus !== 'closed') status = 'open';
  else if (!dl) status = 'unsigned';
  else status = signoff.changed ? 'changed' : 'signed';
  const canSign = !!owner && content.header.shiftStatus === 'closed' && !shifts.some(s => segmentsForShift(s).some(x => x.status === 'open'));
  return { ...content, hash, status, canSign, signoff, ownerShiftId: owner ? owner.id : null, generatedAt: new Date().toISOString() };
}
function dailyLogAccess(req, res) {
  const u = req.session.user;
  const driverId = u.role === 'driver' ? u.truckId : String(req.query.driverId || req.body?.driverId || '');
  if (!driverId) { res.status(400).json({ error: 'driverId required' }); return null; }
  if (u.role === 'driver' && driverId !== u.truckId) { res.status(403).json({ error: 'Not your log' }); return null; }
  const date = String(req.query.date || req.body?.date || todayStr());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'date must be YYYY-MM-DD' }); return null; }
  return { u, driverId, date };
}
app.get('/api/daily-log', reqAuth, (req, res) => {
  const a = dailyLogAccess(req, res); if (!a) return;
  res.json({ log: buildDailyLog(a.driverId, a.date), today: todayStr(), yards: (store.vendors || []).filter(v => v.active !== false).map(v => ({ id: v.id, name: v.name })) });
});
// The days a driver has anything on: a shift, or a trip — newest first.
app.get('/api/daily-log/recent', reqAuth, (req, res) => {
  const a = dailyLogAccess(req, res); if (!a) return;
  const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 14));
  const dates = new Set((store.shifts || []).filter(s => s.driverId === a.driverId).map(s => s.date));
  for (const l of [...store.loads, ...loadsInArchive()]) for (const t of (l.trips || [])) { if ((t.driverId || l.truckId) !== a.driverId) continue; const o = tripDayOwner(a.driverId, t); if (o) dates.add(o.date); }
  const days = [...dates].sort().reverse().slice(0, limit).map(date => {
    const log = buildDailyLog(a.driverId, date);
    return { date, dateLabel: log.header.dateLabel, status: log.status, truckNum: log.header.truckNum, loadsDelivered: log.totals.loadsDelivered, tripsListed: log.totals.tripsListed, milesToday: log.totals.milesToday, signedAt: log.signoff ? log.signoff.signedAt : '', exceptions: log.exceptions.length };
  });
  res.json({ driverId: a.driverId, days, today: todayStr() });
});
// Fuel purchases: the one Daily Log input no record held. Attached to the
// shift that owns the day, stamped by the server, soft-removed with a reason
// so the history stays. The driver adds his own; the office adds or removes
// with a reason. Adding or removing after the log was signed does not touch
// the signed snapshot — it makes the live log "changed" until re-signed.
function parseGallons(v) { const n = Number(String(v ?? '').replace(/,/g, '').trim()); return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN; }
app.post('/api/shifts/:id/fuel', reqAuth, async (req, res) => {
  const u = req.session.user;
  const s = shiftById(req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (!shiftOwnedBy(s, u)) return res.status(403).json({ error: 'Not your day' });
  const b = req.body || {};
  const gallons = parseGallons(b.gallons);
  if (!(gallons > 0) || gallons > DAYLOG_MAX_GALLONS) return res.status(400).json({ error: `Enter the gallons as a number between 0 and ${DAYLOG_MAX_GALLONS}` });
  let location = String(b.location || '').trim(), yardId = '';
  if (b.yardId) { const y = (store.vendors || []).find(v => v.id === b.yardId); if (!y) return res.status(400).json({ error: 'Unknown yard' }); yardId = y.id; if (!location) location = y.name; }
  if (!location) return res.status(400).json({ error: 'Where was the fuel bought?' });
  if (location.length > 120) return res.status(400).json({ error: 'Location is too long' });
  const reason = String(b.reason || '').trim();
  if (u.role !== 'driver' && !reason) return res.status(400).json({ error: 'A reason is required when the office records fuel for a driver' });
  let receipt = { url: '', inline: '' };
  if (b.receipt) {
    if (!String(b.receipt).startsWith('data:image/')) return res.status(400).json({ error: 'The receipt must be a photo' });
    if (supabaseEnabled) { try { receipt.url = await uploadPhoto('fuel', b.receipt, s.id); } catch (e) { console.error('[daylog] receipt upload failed, keeping inline:', e.message); receipt.inline = b.receipt; } }
    else receipt.inline = b.receipt;
  }
  const entry = {
    id: genId('FU', id => (store.shifts || []).some(x => (x.fuel || []).some(f => f.id === id))),
    at: new Date().toISOString(), gallons, location, yardId,
    receiptUrl: receipt.url, receipt: receipt.inline,
    by: u.username, byRole: u.role, reason, removed: null,
  };
  s.fuel = s.fuel || []; s.fuel.push(entry);
  logAction(u, 'added-fuel', s.id, { fuelId: entry.id, gallons, location, reason, date: s.date, driverId: s.driverId });
  await saveData();
  res.json({ success: true, fuel: fuelPublic(entry), log: buildDailyLog(s.driverId, s.date) });
});
app.delete('/api/shifts/:id/fuel/:fuelId', reqAuth, async (req, res) => {
  const u = req.session.user;
  const s = shiftById(req.params.id);
  if (!s) return res.status(404).json({ error: 'Shift not found' });
  if (!shiftOwnedBy(s, u)) return res.status(403).json({ error: 'Not your day' });
  const f = (s.fuel || []).find(x => x.id === req.params.fuelId);
  if (!f) return res.status(404).json({ error: 'Fuel entry not found' });
  if (f.removed) return res.status(400).json({ error: 'Already removed' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Say why this fuel entry is being removed' });
  if (u.role === 'driver' && f.by !== u.username) return res.status(403).json({ error: 'The office recorded this entry — ask them to remove it' });
  f.removed = { at: new Date().toISOString(), by: u.username, reason };
  logAction(u, 'removed-fuel', s.id, { fuelId: f.id, gallons: f.gallons, location: f.location, reason, date: s.date, driverId: s.driverId });
  await saveData();
  res.json({ success: true, log: buildDailyLog(s.driverId, s.date) });
});
// The driver's end-of-day acknowledgment: his own log, his own signature,
// the server's clock. What he signed is kept verbatim with its hash; a later
// change to any source (a trip, a ticket, fuel, master data) is detected on
// every read and the log reads "changed since signed" until he signs again.
// The office never signs for a driver; a trip's delivery signature or the
// inspection signature is never reused as this acknowledgment.
app.post('/api/daily-log/sign', reqAuth, async (req, res) => {
  const u = req.session.user;
  if (u.role !== 'driver') return res.status(403).json({ error: 'Only the driver signs his own Daily Log' });
  const a = dailyLogAccess(req, res); if (!a) return;
  const log = buildDailyLog(a.driverId, a.date);
  if (log.status === 'no-day') return res.status(400).json({ error: 'No day was started for this date — there is nothing to sign', code: 'no_day' });
  if (!log.canSign) return res.status(400).json({ error: log.header.shiftStatus !== 'closed' ? 'End your day first, then review and sign the Daily Log' : 'Finish the open freight first', code: 'day_open' });
  const sig = await storeSignature(req.body?.signature || req.body?.signatureUrl, 'daylog');
  if (sig.error) return res.status(400).json({ error: sig.error });
  if (!sig.url && !sig.inline) return res.status(400).json({ error: 'Sign the Daily Log to confirm it' });
  const owner = shiftById(log.ownerShiftId);
  const { signoff, status, canSign, generatedAt, hash, ownerShiftId, ...snapshot } = log;
  const prev = owner.dayLog;
  const now = new Date().toISOString();
  owner.dayLog = {
    signedAt: now, signedBy: u.username, driverId: a.driverId, date: a.date,
    signatureUrl: sig.url, signature: sig.inline, hash, snapshot,
    history: prev ? [{ signedAt: prev.signedAt, signedBy: prev.signedBy, hash: prev.hash, signatureUrl: prev.signatureUrl, signature: prev.signature, snapshot: prev.snapshot }, ...(prev.history || [])].slice(0, 5) : [],
  };
  logAction(u, 'signed-daily-log', owner.id, { date: a.date, hash, resigned: !!prev, loadsDelivered: snapshot.totals.loadsDelivered, milesToday: snapshot.totals.milesToday });
  await saveData();
  res.json({ success: true, log: buildDailyLog(a.driverId, a.date) });
});
// Printable Daily Log Book in the paper form's shape. ?signed=1 renders the
// snapshot exactly as signed (with its signature), whatever changed since.
function dailyLogPage(log, { signedView } = {}) {
  const n = (v) => v == null ? '—' : Number(v).toLocaleString();
  const t = (iso) => iso ? fmtClock(iso) : '—';
  const h = log.header, so = log.signoff;
  const flagged = (r) => r.flags && r.flags.length;
  const mileRows = log.miles.rows.map(r => `<tr class="${flagged(r) ? 'flag' : ''}${r.kind === 'freight' ? ' frt' : ''}">
    <td>${esc(r.kind === 'freight' ? (r.poNumbers || []).join(', ') || '—' : '')}</td><td>${esc(r.kind === 'freight' ? r.material || '' : '')}</td>
    <td>${esc(r.from)}</td><td>${esc(r.to)}${r.kind === 'freight' && r.customer ? `<div class="sub2">${esc(r.customer)}</div>` : ''}</td>
    <td class="r">${n(r.odStart)}</td><td class="r">${n(r.odEnd)}</td>
    <td class="r">${r.miles == null ? `<span class="warn" title="${esc((r.flags || []).join(', '))}">${r.flags.includes('decreasing') ? 'reading lower' : 'no reading'}</span>` : n(r.miles)}</td>
    <td class="r">${r.kind === 'freight' ? `${r.loads}${r.trips > r.loads ? ` <span class="sub2">(${r.trips - r.loads} not completed)</span>` : ''}` : ''}</td></tr>`).join('');
  const tripRows = log.trips.map(r => `<tr class="${r.counted ? '' : 'flag'}"><td>${r.tripNum}</td><td>${esc(r.poNumber || '—')}</td><td>${esc(r.customer)}</td><td>${esc(r.material)}</td>
    <td>${esc(r.startLocation)}</td><td>${esc(r.destination)}</td><td>${esc(r.ticketNumber || '—')}</td><td class="r">${r.netTons == null ? '—' : r.netTons.toFixed(2)}</td>
    <td>${t(r.startAt)}</td><td>${t(r.loadedAt)}</td><td>${t(r.completedAt)}</td><td>${r.status === 'preload' ? 'Pre-load — loaded for a later day' : r.status === 'completed' ? (r.preloadDelivery ? `Completed (pre-loaded ${esc(r.preloadDelivery.loadedOn)})` : 'Completed') : r.status === 'in-progress' ? 'In progress' : 'Not completed'}${r.association === 'clock' ? ' · no day open' : ''}</td></tr>`).join('');
  const insp = log.inspections;
  const checklist = (insp.length ? insp : [{ recorded: false, checklist: INSPECTION_ITEMS.map(name => ({ name, state: 'blank' })) }]).map(i => `<div class="block">
    ${insp.length > 1 ? `<div class="sub2"><b>${esc(i.truckNum)}</b></div>` : ''}
    <div class="chk">${i.checklist.map(c => `<div class="ci ${c.state}"><span class="box">${c.state === 'ok' ? 'X' : c.state === 'defect' ? '✗' : '&nbsp;'}</span>${esc(c.name)}${c.defect ? `<span class="sub2"> — ${esc(c.defect)}</span>` : ''}</div>`).join('')}</div>
    <div class="sub2" style="margin-top:6px">${i.recorded ? `${i.satisfactory ? 'All items marked satisfactory' : `Not satisfactory — defects: ${esc((i.defects || []).join(', '))}${i.checklist.some(c => c.state === 'blank') ? ' (items not named were not individually attested)' : ''}`} · inspected ${t(i.at)} · ${i.hasSignature ? 'inspection signed' : 'inspection NOT signed'}` : '<b>No pre-trip inspection recorded for this day</b>'}</div></div>`).join('');
  const fuel = log.fuel.length ? `<table><tr><th>Time</th><th>Location</th><th class="r">Gallons</th><th>Recorded by</th></tr>${log.fuel.map(f => `<tr><td>${t(f.at)}</td><td>${esc(f.location)}</td><td class="r">${f.gallons.toFixed(2)}</td><td>${esc(f.by)}${f.byRole !== 'driver' ? ` (office: ${esc(f.reason)})` : ''}${f.hasReceipt ? ' · receipt' : ''}</td></tr>`).join('')}<tr class="tot"><td></td><td>Total</td><td class="r">${log.fuel.reduce((s, f) => s + f.gallons, 0).toFixed(2)}</td><td></td></tr></table>` : '<div class="sub2">No fuel purchase recorded.</div>';
  const comments = log.comments.length ? `<ul>${log.comments.map(c => `<li>${esc(c.text)}</li>`).join('')}</ul>` : '<div class="sub2">None.</div>';
  const exceptions = log.exceptions.filter(e => e.code !== 'fuel_none');
  const sigBlock = so && (!so.changed || signedView)
    ? `<div class="sig"><img src="${esc(so.signatureUrl || so.signature || '')}" alt="driver signature"></div><div><b>${esc(so.signedByName || h.driverName)}</b> · signed ${esc(new Date(so.signedAt).toLocaleString('en-US', { timeZone: OPERATING_TZ }))} (server time)</div>`
    : so && so.changed ? `<div class="warn"><b>Changed since it was signed</b> at ${esc(new Date(so.signedAt).toLocaleString('en-US', { timeZone: OPERATING_TZ }))}: ${esc(so.changes.join(', '))}. The driver must review and sign again. <a href="?driverId=${encodeURIComponent(h.driverId)}&date=${encodeURIComponent(h.date)}&signed=1">Open the signed version</a>.</div>`
    : `<div class="sub2">Not signed${log.status === 'open' ? ' — the day is still open' : log.status === 'no-day' ? ' — no day to sign' : ''}.</div><div class="line">Signature</div>`;
  const stamp = signedView ? '<span class="stamp final">SIGNED VERSION</span>' : log.status === 'signed' ? '<span class="stamp final">SIGNED</span>' : `<span class="stamp draft">${log.status === 'changed' ? 'CHANGED SINCE SIGNED' : log.status === 'open' ? 'DAY OPEN' : log.status === 'no-day' ? 'NO DAY STARTED' : 'UNSIGNED'}</span>`;
  const body = `<style>
    .hdr{display:grid;grid-template-columns:2fr 1fr 1fr 1.4fr;gap:0;border:1px solid #111;margin-top:10px}.hdr>div{padding:6px 8px;border-right:1px solid #111}.hdr>div:last-child{border-right:0}
    .hrs{display:grid;grid-template-columns:repeat(4,1fr);border:1px solid #111;border-top:0}.hrs>div{padding:6px 8px;border-right:1px solid #111}.hrs>div:last-child{border-right:0}
    .sub2{font-size:11px;color:#555}.warn{color:#b00;font-weight:700}tr.flag td{background:#fff4f4}tr.frt td{font-weight:600}
    .chk{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:4px 14px}.ci{font-size:12px}.box{display:inline-block;width:16px;height:16px;border:1px solid #111;text-align:center;line-height:16px;font-size:11px;font-weight:700;margin-right:6px;vertical-align:middle}.ci.defect .box{color:#b00}
    .line{border-bottom:1px solid #111;height:44px;margin-top:8px;font-size:10px;color:#666}
    .exc{border:1px solid #e0b4b4;background:#fff4f4;border-radius:8px;padding:8px 12px;margin:10px 0}.exc li{font-size:12px}
  </style>
  <h1>Daily Log Book — Valley Best Trucking ${stamp}</h1>
  <div class="hdr"><div><div class="k">Driver</div><div class="v">${esc(h.driverName)}</div></div><div><div class="k">Truck</div><div class="v">${esc(h.truckNum || '—')}</div></div><div><div class="k">Trailer</div><div class="v">${esc(h.trailerNum || '—')}</div></div><div><div class="k">Date</div><div class="v">${esc(h.dateLabel)}</div></div></div>
  <div class="hrs"><div><div class="k">Time start</div><div class="v">${esc(log.hours.timeStartLabel || '—')}</div></div><div><div class="k">Time end</div><div class="v">${esc(log.hours.timeEndLabel || '—')}</div></div><div><div class="k">Breaks</div><div class="v">${log.hours.breakMinutes ? hm(log.hours.breakMinutes) : '—'}</div></div><div><div class="k">Total time</div><div class="v">${log.hours.totalHours == null ? '—' : `${log.hours.totalHours} hr (${hm(log.hours.workMinutes)})`}</div></div></div>
  ${exceptions.length ? `<div class="exc"><b>Needs attention</b><ul>${exceptions.map(e => `<li>${esc(e.text)}</li>`).join('')}</ul></div>` : ''}
  <h2>Odometer and loads</h2>
  ${log.miles.rows.length ? `<table><tr><th>Invoice # / PO</th><th>Material</th><th>Start location</th><th>Destination</th><th class="r">OD start</th><th class="r">OD end</th><th class="r">Miles</th><th class="r">Loads</th></tr>${mileRows}
  <tr class="tot"><td colspan="6">Miles today${log.totals.milesToday == null ? ' (cannot be computed from the readings recorded)' : ''}</td><td class="r">${n(log.totals.milesToday)}</td><td class="r">${log.totals.loadsDelivered}</td></tr></table>
  <div class="sub2" style="margin-top:4px">Billable (freight) miles ${n(log.totals.billableMiles)} · non-billable ${n(log.totals.nonBillableMiles)} · miles are the odometer legs start → end, each reading counted once; a lower or missing reading is flagged, never corrected.</div>` : '<div class="sub2">No odometer readings — no day was started.</div>'}
  <h2>Trips (one row per load hauled)</h2>
  ${log.trips.length ? `<table><tr><th>#</th><th>PO</th><th>Customer</th><th>Material</th><th>From</th><th>To</th><th>Ticket</th><th class="r">Net tons</th><th>Start</th><th>Loaded</th><th>Delivered</th><th>Status</th></tr>${tripRows}
  <tr class="tot"><td colspan="7">Loads delivered (completed trips only) · ticket tons on completed trips</td><td class="r">${log.totals.ticketTons.toFixed(2)}</td><td colspan="3"></td><td>${log.totals.loadsDelivered} of ${log.totals.tripsListed}</td></tr></table>` : '<div class="sub2">No trips on this date.</div>'}
  <h2>Condition checklist — mark X if condition is satisfactory</h2>${checklist}
  <h2>Comments / repairs</h2>${comments}
  ${(log.defectFollowUp || []).map(f => `<div class="block"><b>Defect report ${esc(f.id)} — ${esc(f.truckNum)}: ${esc(f.defects.join(', '))}</b><br>Driver: ${esc(f.driverSaid)}.<br>${f.resolution ? `${esc(f.resolution.decisionText)} — ${esc(f.resolution.by)}, ${esc(new Date(f.resolution.at).toLocaleString('en-US', { timeZone: OPERATING_TZ }))}: ${esc(f.resolution.note)}` : '<b>Not yet corrected or cleared by the office.</b>'}</div>`).join('')}
  <h2>Fuel purchase</h2>${fuel}
  <h2>Driver's signature</h2><div class="block">${sigBlock}</div>`;
  return printPage(`Daily Log Book ${h.date} ${h.driverName}`, body, { draft: signedView ? false : log.status !== 'signed' });
}
app.get('/api/daily-log/print', reqAuth, (req, res) => {
  const a = dailyLogAccess(req, res); if (!a) return;
  const live = buildDailyLog(a.driverId, a.date);
  if (req.query.signed && live.signoff) {
    const owner = shiftById(live.ownerShiftId); const dl = owner.dayLog;
    const snap = { ...dl.snapshot, status: 'signed', canSign: false, exceptions: dl.snapshot.exceptions || [], signoff: { ...live.signoff, changed: false, signatureUrl: dl.signatureUrl, signature: dl.signature } };
    return res.type('html').send(dailyLogPage(snap, { signedView: true }));
  }
  if (live.signoff) { const owner = shiftById(live.ownerShiftId); live.signoff.signatureUrl = owner.dayLog.signatureUrl; live.signoff.signature = owner.dayLog.signature; }
  res.type('html').send(dailyLogPage(live));
});

// ── API: TICKETS ────────────────────────────────────────────────────────────
// Live duplicate check for the driver's ticket form (same shape as the PO
// number check): tells them before they confirm.
app.get('/api/tickets/check', reqAuth, (req, res) => {
  const number = String(req.query.number || '').trim();
  if (!number) return res.status(400).json({ error: 'number required' });
  const owner = findTicketOwner(number, { loadId: req.query.loadId, tripNum: req.query.tripNum });
  if (owner) return res.json({ available: false, message: ticketOwnerMessage(number, owner), ownerLoadId: owner.load.id, ownerTripNum: owner.trip.tripNum });
  res.json({ available: true, message: `Ticket #${number} is not on file yet.` });
});

// Correct a trip's ticket. Driver: own load, until it is submitted. Manager:
// until the load is approved and locked. After approval the ticket is proof
// and does not change — void and re-run the load instead.
app.put('/api/loads/:id/trips/:tripNum/ticket', reqAuth, async (req, res) => {
  const u = req.session.user;
  const l = store.loads.find(x => x.id === req.params.id);
  if (!l) return res.status(404).json({ error: 'Not found' });
  if (u.role === 'driver' && l.truckId !== u.truckId) return res.status(403).json({ error: 'Not your load' });
  if (l.locked) return res.status(403).json({ error: 'Load is locked — its tickets are final' });
  const trip = (l.trips || []).find(t => Number(t.tripNum) === Number(req.params.tripNum));
  if (!trip) return res.status(404).json({ error: 'No such trip on this load' });
  if (!trip.timestamps?.loadedAt) return res.status(400).json({ error: 'This trip has not been loaded yet — the ticket is captured at Loaded' });
  const before = trip.ticket ? { ...trip.ticket, photo: trip.ticket.photo ? '[stored]' : '' } : null;
  const built = buildTicket(req.body.ticket || req.body, { by: u.username, existing: trip.ticket });
  if (built.error) return res.status(400).json({ error: built.error });
  const owner = findTicketOwner(built.ticket.number, { loadId: l.id, tripNum: trip.tripNum });
  if (owner) return res.status(409).json({ error: ticketOwnerMessage(built.ticket.number, owner), ownerLoadId: owner.load.id, ownerTripNum: owner.trip.tripNum });
  trip.ticket = built.ticket;
  logAction(u, 'corrected-ticket', l.id, { tripNum: trip.tripNum, before, after: { source: built.ticket.source, number: built.ticket.number, netTons: built.ticket.netTons } });
  await saveData();
  res.json({ success: true, ticket: trip.ticket, tons: loadTons(l) });
});

// ── API: MANAGER APPROVALS ──────────────────────────────────────────────────
// ── APPROVAL CHECKLIST ───────────────────────────────────────────────────────
// What the office confirms before a load is approved and locked for billing:
// who hauled it, on which truck, from which yard, the ticket(s), and the
// delivery (count and signature). Every item is a fact from the record, never
// an assumption. A ⚠ item does not stop the manager: approving with it is a
// decision, taken in the app (acknowledge: true) and written to the audit log
// and onto the load, so billing can see what was known to be missing.
function approvalChecklist(l) {
  const po = findPoAnywhere(l.poId) || {};
  const truck = getTruckForLoad(l);
  const pickup = resolvePickupYard(l, po);
  const trips = l.trips || [];
  const yardIds = [...new Set(trips.filter(t => t.actualYardId).map(t => t.actualYardId))];
  const yardName = id => (store.vendors.find(v => v.id === id) || {}).name || id;
  const tons = loadTons(l);
  const pod = l.pod || {};
  const delivered = Number(l.loadsDelivered) || 0;
  const hasDriver = !!(l.truckId && l.truckId !== 'unassigned');
  const items = [];
  items.push({ key: 'driver', label: 'Driver', ok: hasDriver, value: l.driverName || (hasDriver ? l.truckId : ''),
    note: !hasDriver ? 'no driver on this load' : (l.reassignHistory || []).length ? `handed over ${l.reassignHistory.length}× — each trip keeps its own driver` : '' });
  items.push({ key: 'truck', label: 'Truck', ok: !!truck, value: truck ? truck.truckNum : '', note: truck ? '' : 'no truck recorded on this load' });
  items.push({ key: 'pickup', label: 'Pickup yard', ok: true,
    value: yardIds.length === 1 ? yardName(yardIds[0]) : yardIds.length > 1 ? yardIds.map(yardName).join(' + ') : pickup.name,
    note: yardIds.length ? 'confirmed at the scale' : trips.length ? 'planned yard — arrival was never confirmed' : 'planned yard' });
  const ticketProblems = [];
  if (!l.ticketImage && !l.ticketImageUrl) ticketProblems.push('no ticket photo');
  if (tons.missingTickets.length) ticketProblems.push(`no ticket on trip ${tons.missingTickets.join(', ')}`);
  if (customerBillingBasis(po.customer) === 'actual' && delivered > 0 && !tons.actualComplete)
    ticketProblems.push(`${po.customer} is billed on actual tons and ${Math.max(1, delivered - tons.ticketsWithTons)} ticket(s) have no tons`);
  // A ticket on a trip that never completed is shown here so the approver
  // sees it, and is counted nowhere: not in the tons, not on the invoice.
  const openNote = tons.openTickets.map(t => `ticket #${t.number} on trip ${t.tripNum} was loaded but never delivered${t.netTons != null ? ` (${t.netTons} t, not counted)` : ''}`).join('; ');
  items.push({ key: 'ticket', label: 'Ticket', ok: !ticketProblems.length,
    value: tons.tickets ? `${tons.tickets} ticket${tons.tickets === 1 ? '' : 's'}${tons.ticketsWithTons ? ` · ${tons.actualTons} t` : ''}` : ((l.ticketImage || l.ticketImageUrl) ? 'photo on file' : ''),
    note: [ticketProblems.join('; ') || (tons.plannedTons != null ? `planned ${tons.plannedTons} t${tons.ticketsWithTons ? `, actual ${tons.actualTons} t` : ''}` : ''), openNote].filter(Boolean).join('; ') });
  const signed = !!(pod.signedBy && (pod.signature || pod.signatureUrl));
  const deliveryProblems = [];
  if (!delivered) deliveryProblems.push('nothing delivered');
  if (!signed) deliveryProblems.push('no customer signature');
  items.push({ key: 'delivery', label: 'Delivery', ok: !deliveryProblems.length,
    value: `${delivered}/${l.loadsAssigned} load${l.loadsAssigned === 1 ? '' : 's'}${l.isPartial ? ' (partial)' : ''}${signed ? ` · signed by ${pod.signedBy}` : ''}`,
    note: deliveryProblems.join('; ') || (l.isPartial ? 'submitted as incomplete by the driver' : '') });
  // The delivered count must be the completed trips. A disagreement is not a
  // gap a manager can acknowledge: it is refused until the record is corrected
  // (reject so the driver re-submits, or void).
  const dr = deliveredRecord(l);
  if (dr.mismatch) items.push({ key: 'count', label: 'Delivered count', ok: false, block: true,
    value: `${dr.record} submitted · ${dr.completed} completed trip${dr.completed === 1 ? '' : 's'} on record`,
    note: 'the delivered count does not match the completed trips — cannot be approved; reject it so the driver re-submits, or void it' });
  // Money, at the moment the office locks the load for billing: what it will
  // invoice and at what rate, and what it will cost. A $0 line is a ⚠ to
  // acknowledge; a default rate or an unpriceable line is said in words.
  const rev = revenueDetail(l);
  const qtyWord = rev.quantity == null ? '' : rev.unit === 'ton' ? `${Number(rev.quantity).toFixed(2)} t` : `${rev.quantity} ${rev.unit}${Number(rev.quantity) === 1 ? '' : 's'}`;
  const basisWord = rev.basis === 'actual' ? ' · actual tons' : rev.basis === 'segment' ? ' · freight' : '';
  const billNotes = [];
  // A freight load whose hours or miles are billed with another load in the
  // same segment is $0 by design — said, not flagged.
  const billedElsewhere = rev.basis === 'segment' && !rev.unconfigured && !(rev.amount > 0) && !!rev.reason;
  if (rev.unconfigured) billNotes.push(`not priceable yet — ${rev.reason}`);
  else if (billedElsewhere) billNotes.push(rev.reason);
  else if (!(rev.amount > 0)) billNotes.push('$0 — nothing would be invoiced for this load');
  if (rev.rateIsDefault && !rev.unconfigured) billNotes.push('default rate — no customer price on file');
  items.push({ key: 'billing', label: 'Billing', ok: rev.unconfigured || rev.amount > 0 || billedElsewhere,
    value: rev.unconfigured ? `not priceable · $${rev.rate}/${rev.unit}` : `$${(rev.amount || 0).toFixed(2)} · ${qtyWord ? qtyWord + ' ' : ''}@ $${rev.rate}/${rev.unit}${basisWord}`,
    note: billNotes.join('; ') });
  const cost = costDetail(l);
  const costEstimated = (cost.lines || []).some(ln => ln.isDefault && !ln.unconfigured);
  const costInternal = (cost.lines || []).length > 0 && cost.lines.every(ln => ln.internal);
  items.push({ key: 'cost', label: 'Vendor cost', ok: true,
    value: costInternal ? 'our own yard — none' : cost.unconfigured ? 'not priceable' : `$${(cost.amount || 0).toFixed(2)}${costEstimated ? ' (estimate — default rate)' : ''}`,
    note: cost.unconfigured ? (cost.reason || '') : '' });
  const warnings = items.filter(i => !i.ok).map(i => `${i.label}: ${i.note}`);
  const blocking = items.filter(i => i.block).map(i => `${i.label}: ${i.note}`);
  return { items, warnings, blocking, ready: !warnings.length };
}

app.post('/api/loads/:id/approve', reqMgr, async (req, res) => {
  const idx = store.loads.findIndex(l => l.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const l = store.loads[idx];
  // A voided load is history: it is neither approved nor sent back. (A stale
  // Approvals screen, or the API, could otherwise approve it and turn its
  // billStatus from 'voided' to 'ready'.)
  if (l.voided) return res.status(409).json({ error: `This load is voided${l.voidReason ? ` (${l.voidReason})` : ''} — restore it first if it should be approved.`, code: 'load_voided' });
  if (l.approvalStatus !== 'submitted') return res.status(400).json({ error: 'Load not submitted for approval' });
  // The checklist is confirmed in the app; a load with a ⚠ item is approved
  // only with an explicit acknowledgement, and what was missing is recorded.
  const check = approvalChecklist(l);
  if (check.blocking.length) {
    return res.status(409).json({ error: `This load cannot be approved — ${check.blocking.join('; ')}.`, code: 'approval_blocked', checklist: check });
  }
  if (!check.ready && req.body?.acknowledge !== true) {
    return res.status(409).json({ error: `This load is not complete — ${check.warnings.join('; ')}.`, code: 'approval_incomplete', checklist: check });
  }
  if (!check.ready) l.approvalWarnings = check.warnings;
  l.approvalStatus = 'approved';
  l.approvedAt     = new Date().toISOString();
  l.approvedBy     = req.session.user.displayName || req.session.user.username;
  l.status         = 'completed';
  l.completedAt    = new Date().toISOString();
  l.billStatus     = 'ready';
  l.locked         = true;  // permanently locked
  // Mark PO completed if all loads done
  const po = store.pos.find(p => p.id === l.poId);
  if (po) {
    const remaining = store.loads.filter(x => x.poId === po.id && x.status !== 'completed' && !x.voided);
    if (!remaining.length) { po.status = 'completed'; po.completedAt = new Date().toISOString(); }
  }
  // Ticket facts are frozen with the approval: what was approved is on record.
  const tons = loadTons(l);
  logAction(req.session.user, 'approved-load', l.id, {
    poNumber: po?.poNumber || '',
    customer: po?.customer || '',
    material: l.material,
    driver:   l.driverName,
    trailer:  (getTrailerForLoad(l) || {}).number || '',
    delivered: l.loadsDelivered,
    assigned:  l.loadsAssigned,
    isPartial: !!l.isPartial,
    plannedTons: tons.plannedTons,
    actualTons:  tons.actualTons,
    tickets:     tons.ticketNumbers,
    missingTickets: tons.missingTickets,
    ...(tons.openTickets.length ? { openTickets: tons.openTickets.map(t => t.number) } : {}),
    ...(check.ready ? {} : { approvedWithWarnings: check.warnings }),
  });
  issueDocsForLoad(l, req.session.user, 'approved');
  await saveData();
  res.json({ success: true, approvedWithWarnings: check.ready ? [] : check.warnings });
});

app.post('/api/loads/:id/reject', reqMgr, async (req, res) => {
  const idx = store.loads.findIndex(l => l.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const l = store.loads[idx];
  if (l.voided) return res.status(409).json({ error: `This load is voided${l.voidReason ? ` (${l.voidReason})` : ''} — restore it first if it should go back to the driver.`, code: 'load_voided' });
  if (l.approvalStatus !== 'submitted') return res.status(400).json({ error: 'Load not submitted' });
  l.approvalStatus = 'rejected';
  l.rejectReason   = req.body.reason || 'No reason provided';
  l.locked         = false;  // unlock so driver can fix
  const po = store.pos.find(p => p.id === l.poId);
  logAction(req.session.user, 'rejected-load', l.id, {
    poNumber: po?.poNumber || '',
    driver:   l.driverName,
    reason:   l.rejectReason,
  });
  await saveData();
  res.json({ success: true });
});

// ── API: VOID / UNVOID A LOAD ────────────────────────────────────────────────
// The correction path for delivered work. Approved loads are never deleted —
// the ticket, signature, GPS and timestamps are legal proof and stay on the
// record permanently. Voiding marks the load as not counting: it drops out of
// dispatch, Ready to Bill, analytics and reporting, but the evidence remains
// and the reason is on the audit trail.
//
// Until now `load.voided` was read in dozens of places and set by nothing, so
// "void it instead" was advice with no way to follow it.
app.post('/api/loads/:id/void', reqMgr, async (req, res) => {
  const l = store.loads.find(x => x.id === req.params.id);
  if (!l) return res.status(404).json({ error: 'Load not found' });
  if (l.voided) return res.status(400).json({ error: 'This load is already voided' });

  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to void a load' });

  // A load already invoiced must be corrected through the billing batch, or
  // our records and QuickBooks would disagree about what was billed.
  if (l.billingBatchId || l.qbInvoiceId) {
    const b = (store.billingBatches || []).find(x => x.id === l.billingBatchId);
    return res.status(409).json({
      error: 'This load is on a billing batch'
        + (l.qbInvoiceNumber ? ` (QuickBooks invoice ${l.qbInvoiceNumber})` : '')
        + '. Void the batch first — that releases the load and keeps QuickBooks in step.',
      billingBatchId: l.billingBatchId || '',
      batchStatus: b ? b.syncStatus : '',
    });
  }

  // The same rule for the vendor side: trips already on a vendor bill are
  // released by voiding the bill, never left silently inside a payable for
  // a load the office says never counted.
  const onBills = (store.vendorBills || []).filter(b => b.syncStatus !== 'voided' && (b.loadIds || []).includes(l.id));
  if (onBills.length) {
    return res.status(409).json({
      error: `This load's trips are on vendor bill ${onBills.map(b => `${b.id} (${b.syncStatus})`).join(', ')}. Void the vendor bill first — that releases the trips and keeps QuickBooks in step.`,
      code: 'on_vendor_bill', vendorBillIds: onBills.map(b => b.id),
    });
  }
  const po = store.pos.find(p => p.id === l.poId) || {};
  l.voided     = true;
  l.voidedAt   = new Date().toISOString();
  l.voidedBy   = req.session.user.displayName || req.session.user.username;
  l.voidReason = reason;
  // Remember what the billing state was, so restoring the load puts it back
  // exactly there. A load marked billed by hand must never come back as
  // "ready" — that is how the same delivery gets invoiced twice.
  l.billStatusBeforeVoid = l.billStatus || 'not-ready';
  l.billStatus = 'voided';   // out of Ready to Bill; approvalStatus is left as history

  logAction(req.session.user, 'voided-load', l.id, {
    poNumber: po.poNumber || '', customer: po.customer || '',
    material: l.material, driver: l.driverName,
    delivered: l.loadsDelivered, wasApproved: l.approvalStatus === 'approved',
    wasBilled: l.billStatusBeforeVoid === 'billed',
    reason,
  });
  await saveData();
  res.json({ success: true, load: l });
});

// Reverse a void. Voiding by mistake should not be permanent — this restores
// the load rather than recreating it, so the original evidence is unchanged.
app.post('/api/loads/:id/unvoid', reqMgr, async (req, res) => {
  const l = store.loads.find(x => x.id === req.params.id);
  if (!l) return res.status(404).json({ error: 'Load not found' });
  if (!l.voided) return res.status(400).json({ error: 'This load is not voided' });
  // Its PO must be on the live record. A voided load is never archived, but
  // its PO goes to the archive with the PO's billed loads; brought back now,
  // the load would sit in Ready to Bill with no PO to bill it under.
  if (!store.pos.some(p => p.id === l.poId)) return res.status(409).json({ error: 'This load\'s PO is archived with its billed loads. Unarchive that history first, then unvoid the load.', code: 'po_archived' });

  l.voided = false;
  // Back to the billing state it had before the void. Approved-and-unbilled
  // returns to Ready to Bill; a load that was already billed stays billed.
  const before = l.billStatusBeforeVoid;
  l.billStatus = before === 'billed' ? 'billed' : (l.approvalStatus === 'approved' ? 'ready' : 'not-ready');
  delete l.billStatusBeforeVoid;
  const prior = l.voidReason;
  l.unvoidedAt = new Date().toISOString();
  l.unvoidedBy = req.session.user.displayName || req.session.user.username;
  l.voidReason = '';
  l.voidedAt = '';
  l.voidedBy = '';

  logAction(req.session.user, 'unvoided-load', l.id, { previousReason: prior, billStatus: l.billStatus });
  await saveData();
  res.json({ success: true, load: l });
});

// ── API: BILLING ─────────────────────────────────────────────────────────────
app.get('/api/ready-to-bill', reqMgr, (req, res) => {
  const filters = req.query;
  let items = store.loads.filter(isReadyToBill);   // the one rule — the tile, the strip and the reports count the same loads
  if (filters.month)    items = items.filter(l => (l.deliveryDate || '').startsWith(filters.month));
  if (filters.material) items = items.filter(l => l.material === filters.material);
  if (filters.truckId)  items = items.filter(l => l.truckId === filters.truckId);
  if (filters.poId)     items = items.filter(l => l.poId === filters.poId);
  // Enrich with PO data and what each load is worth as it stands — priced by
  // the same engine that prices the invoice, so the screen and QuickBooks agree.
  const enriched = items.map(l => {
    const po = store.pos.find(p => p.id === l.poId) || {};
    const r = revenueDetail(l);
    const priceable = r.amount != null && !r.unconfigured;
    return { ...l, poNumber: po.poNumber, customer: po.customer, city: po.city, address: po.address,
      amount: priceable ? Math.round(r.amount * 100) / 100 : null, priceable,
      priceReason: priceable ? '' : (r.reason || 'not priceable yet'), basis: r.basis || 'planned', rateLabel: `$${r.rate}/${r.unit}`, customerRateIsDefault: !!r.rateIsDefault };
  });
  const priced = enriched.filter(x => x.priceable);
  res.json({ items: enriched, totals: { count: enriched.length, amount: Math.round(priced.reduce((s, x) => s + x.amount, 0) * 100) / 100, priced: priced.length, unpriced: enriched.length - priced.length } });
});

app.post('/api/loads/bill', reqMgr, async (req, res) => {
  const ids = req.body.loadIds || [];
  // The invoice made outside QuickBooks, so the record says where the money
  // went. The screen requires it; the API keeps it optional for older callers.
  const reference = String(req.body.reference || '').trim();
  // Decide first, change nothing until every load passes: a refused request
  // must leave no load marked billed behind it (that mark would ride along
  // with the next save, with no reference and no audit entry).
  const eligible = store.loads.filter(l => ids.includes(l.id) && !l.voided && l.approvalStatus === 'approved' && l.billStatus === 'ready');
  // Duplicate-billing guard: a load already claimed by a billing batch must
  // not be manually marked billed — void the batch first to release it.
  const skipped = eligible.filter(l => l.billingBatchId || l.qbInvoiceId).map(l => l.id);
  if (skipped.length) {
    return res.status(409).json({
      error: `${skipped.length} load(s) already belong to a billing batch — void the batch before billing them manually.`,
      skipped,
    });
  }
  const billedAt = new Date().toISOString();
  const billedIds = [];
  for (const l of eligible) {
    l.billStatus = 'billed';
    l.billedAt   = billedAt;
    l.billedBy   = req.session.user.username;
    l.manualBillRef = reference;
    billedIds.push(l.id);
  }
  const count = billedIds.length;
  if (count > 0) {
    logAction(req.session.user, 'marked-billed', '', {
      count,
      loadIds: billedIds,
      reference,
    });
  }
  await saveData();
  res.json({ success: true, billed: count });
});

// ── API: UNBILL (manual billing only) ───────────────────────────────────────
// The reverse of "Mark Billed (manual)", for a load that was marked billed by
// hand and never reached QuickBooks: it goes back to Ready to Bill with the
// reason on the record. A load on a billing batch or with an invoice is never
// unbilled here — voiding the batch is the one way to release it, so the
// invoice in QuickBooks and the load can never disagree. There is no button
// that re-bills anything silently.
app.post('/api/loads/:id/unbill', reqMgr, async (req, res) => {
  const l = store.loads.find(x => x.id === req.params.id);
  if (!l) {
    const archived = findLoadAnywhere(req.params.id);
    return res.status(archived ? 400 : 404).json({ error: archived ? 'This load is archived. Unarchive its batch first, then unbill it.' : 'Load not found' });
  }
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to unbill' });
  if (l.billStatus !== 'billed') return res.status(400).json({ error: 'This load is not billed' });
  if (l.billingBatchId || l.qbInvoiceId) {
    return res.status(409).json({
      error: `This load was billed through batch ${l.billingBatchId || ''}${l.qbInvoiceNumber ? ` (invoice ${l.qbInvoiceNumber})` : ''}. Void the batch to release it — the invoice and the load must never disagree.`,
      code: 'billed_by_batch', billingBatchId: l.billingBatchId || null,
    });
  }
  const was = { billedAt: l.billedAt || '', billedBy: l.billedBy || '', reference: l.manualBillRef || '' };
  l.billStatus = 'ready'; l.billedAt = ''; l.billedBy = ''; l.manualBillRef = '';
  l.billHistory = [...(l.billHistory || []), { action: 'unbilled', at: new Date().toISOString(), by: req.session.user.username, reason, ...was }];
  logAction(req.session.user, 'unbilled-load', l.id, { reason, ...was });
  await saveData();
  res.json({ success: true, load: l });
});

// ═══════════════════════════════════════════════════════════════════════════
// QUICKBOOKS ONLINE INTEGRATION
// ═══════════════════════════════════════════════════════════════════════════
// Loads only enter QB after admin approval AND an explicit "Send to QuickBooks"
// click on a billing batch. Approved loads are locked from deletion; if a batch
// is wrong, it is voided (not deleted), and a correction batch may be created.

// genId lives with the id high-water marks (see "ID HIGH-WATER MARKS" above).

// An inline image (data:image/png;base64,…) as a buffer, for an attachment.
function dataUrlToBuffer(dataUrl) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ''));
  if (!m) throw new Error('not an inline image');
  return { buffer: Buffer.from(m[2], 'base64'), contentType: m[1] };
}
function logQbSync(entry) {
  try {
    const e = {
      id: genId('QBL'),
      at: new Date().toISOString(),
      actionType: entry.actionType,
      relatedLoadIds: entry.relatedLoadIds || [],
      relatedBatchId: entry.relatedBatchId || '',
      qbEntityType: entry.qbEntityType || '',
      qbEntityId: entry.qbEntityId || '',
      requestSummary: entry.requestSummary || '',
      responseStatus: entry.responseStatus || 'success',  // success | error
      statusCode: entry.statusCode || 0,
      errorMessage: entry.errorMessage || '',
      user: entry.user || '',
    };
    if (!Array.isArray(store.qbSyncLog)) store.qbSyncLog = [];
    store.qbSyncLog.push(e);
    if (store.qbSyncLog.length > 5000) store.qbSyncLog = store.qbSyncLog.slice(-5000);
    return e;
  } catch (err) {
    console.error('[logQbSync] failed:', err.message);
    return null;
  }
}

// Group selected approved loads into one billing batch per (customer, PO, jobsite, week-range).
// Returns { groups: [{ key, customer, poNumber, ..., loadIds, lineItems, total }] }
function buildBillingGroups(loadIds) {
  const out = new Map();
  for (const id of loadIds) {
    const l = store.loads.find(x => x.id === id);
    if (!l) continue;
    if (l.approvalStatus !== 'approved') continue;
    if (l.billStatus !== 'ready') continue;
    if (l.voided) continue;
    if (l.billingBatchId) continue;  // already in a batch
    const po = store.pos.find(p => p.id === l.poId) || {};
    const key = [
      (po.customer || '').toLowerCase().trim(),
      po.poNumber || '',
      (po.address || '').toLowerCase().trim(),
      (po.city || '').toLowerCase().trim(),
    ].join('|');
    if (!out.has(key)) {
      out.set(key, {
        key,
        customer: po.customer || '',
        poNumber: po.poNumber || '',
        poId: po.id || '',
        jobCode: po.jobCode || '',
        address: po.address || '',
        city: po.city || '',
        loads: [],
      });
    }
    out.get(key).loads.push({ load: l, po });
  }

  const groups = [];
  for (const g of out.values()) {
    const dates = g.loads.map(x => x.load.deliveryDate).filter(Boolean).sort();
    const ticketImages   = [];
    const signatureImages = [];
    const approvalStamps = [];
    const loadIdsInGroup = [];
    const unconfiguredLoadIds = [];

    // Group line items by material+unit+rate (so different rates don't collapse)
    const lineMap = new Map();
    for (const { load, po } of g.loads) {
      loadIdsInGroup.push(load.id);
      const revD = revenueDetail(load);
      const rev = revD.amount == null ? 0 : revD.amount;
      // Tons are whatever the engine priced: the quantity-per-load rule
      // (planned) or, for a customer billed on actual, the confirmed ticket
      // tons. Planned and actual never land on the same line.
      const basis = revD.basis || 'planned';
      const tons = revD.unit !== 'ton' ? 0
        : basis === 'actual' ? (revD.quantity || 0)
        : (revD.qtyPerLoad != null ? revD.qtyPerLoad * (Number(load.loadsDelivered) || 0) : 0);
      const unit = revD.unit;
      const rate = Number(revD.rate) || 0;   // the effective rate (a default snapshot resolves live until the batch freezes it)
      const lk = `${load.material}|${unit}|${rate}|${basis}`;
      if (!lineMap.has(lk)) {
        lineMap.set(lk, {
          material: load.material,
          unit, rate, basis,
          loads: 0, tons: 0, amount: 0, tickets: 0, measure: 0, segmentIds: [],
          unconfigured: false, reasons: [],
          rateIsDefault: false,   // a load priced at the default customer rate (no price on file) — flagged on the preview, never silently a price
          loadIds: [],
        });
      }
      const ln = lineMap.get(lk);
      ln.loads += Number(load.loadsDelivered) || 0;
      ln.tons  += tons;
      ln.tickets += loadTons(load).ticketsWithTons;
      if (revD.rateIsDefault) ln.rateIsDefault = true;
      // Hour/mile quantity: the segment's measure, added once per segment. A
      // load whose measure went to another load in the same segment carries
      // the explanation onto the line.
      if (MEASURED_UNITS[unit] && !revD.unconfigured) ln.measure += revD.quantity || 0;
      if (MEASURED_UNITS[unit] && !revD.unconfigured && revD.reason && !(revD.quantity > 0)) { ln.notes = ln.notes || []; if (!ln.notes.includes(revD.reason)) ln.notes.push(revD.reason); }
      (revD.segmentIds || []).forEach(id => { if (!ln.segmentIds.includes(id)) ln.segmentIds.push(id); });
      ln.amount += rev;
      ln.loadIds.push(load.id);
      if (revD.unconfigured) { ln.unconfigured = true; if (!ln.reasons.includes(revD.reason)) ln.reasons.push(revD.reason); unconfiguredLoadIds.push(load.id); }

      // One ticket image per completed trip (the proof behind each invoiced
      // load and its tons): stored URL or inline image. A load with no
      // per-trip photos keeps its load-level copy, as before.
      const tripImages = (load.trips || []).filter(tripIsCompleted).filter(t => t.ticket && (t.ticket.photoUrl || t.ticket.photo))
        .map(t => ({ loadId: load.id, tripNum: t.tripNum, ticketNumber: t.ticket.number || '', url: t.ticket.photoUrl || '', dataUrl: !t.ticket.photoUrl }));
      if (tripImages.length) ticketImages.push(...tripImages);
      else if (load.ticketImageUrl) ticketImages.push({ loadId: load.id, url: load.ticketImageUrl });
      else if (load.ticketImage) ticketImages.push({ loadId: load.id, dataUrl: true });
      if (load.pod?.signatureUrl || load.pod?.signature) signatureImages.push({ loadId: load.id, url: load.pod.signatureUrl || '', dataUrl: !load.pod.signatureUrl });
      if (load.approvedAt) approvalStamps.push({ loadId: load.id, at: load.approvedAt, by: load.approvedBy });
    }

    const lineItems = [...lineMap.values()].map(ln => ({
      ...ln,
      description: `${ln.material} — ${ln.loads} load${ln.loads === 1 ? '' : 's'}`
        + (ln.unit === 'ton'
            ? (ln.basis === 'actual'
                ? ` (${ln.tons.toFixed(2)} ton actual from ${ln.tickets} ticket${ln.tickets === 1 ? '' : 's'} @ $${ln.rate}/ton)`
                : ` (${ln.tons.toFixed(2)} ton @ $${ln.rate}/ton)`)
            : MEASURED_UNITS[ln.unit] && ln.segmentIds.length
              ? (ln.measure > 0
                  ? ` (${ln.measure.toFixed(2)} ${MEASURED_UNITS[ln.unit]} from freight ${ln.segmentIds.join(', ')} @ $${ln.rate}/${ln.unit})`
                  : ` (${(ln.notes || []).join('; ') || `${MEASURED_UNITS[ln.unit]} billed on freight ${ln.segmentIds.join(', ')}`})`)
              : MEASURED_UNITS[ln.unit]
                ? ` (${ln.measure.toFixed(2)} ${MEASURED_UNITS[ln.unit]} @ $${ln.rate}/${ln.unit})`
                : ` (@ $${ln.rate}/${ln.unit})`)
        + (ln.unconfigured ? ' [NOT PRICEABLE]' : ''),
    }));
    const totalAmount = lineItems.reduce((s, ln) => s + ln.amount, 0);
    const totalLoads  = lineItems.reduce((s, ln) => s + ln.loads, 0);
    const totalTons   = lineItems.reduce((s, ln) => s + ln.tons, 0);
    const unconfigured = lineItems.some(ln => ln.unconfigured);

    groups.push({
      // A group with any line the engine could not price is flagged so it is
      // shown as such in the preview and refused as a batch — never sent as $0.
      unconfigured,
      unconfiguredLoadIds: [...new Set(unconfiguredLoadIds)],
      unconfiguredReasons: [...new Set(lineItems.flatMap(ln => ln.reasons || []))],
      key: g.key,
      customer: g.customer,
      poNumber: g.poNumber,
      poId: g.poId,
      jobCode: g.jobCode,
      address: g.address,
      city: g.city,
      deliveryStart: dates[0] || '',
      deliveryEnd: dates[dates.length - 1] || '',
      loadIds: loadIdsInGroup,
      totalLoads, totalTons, totalAmount,
      lineItems,
      ticketImages, signatureImages, approvalStamps,
      // Every ticket number behind this invoice, for the record.
      ticketNumbers: g.loads.flatMap(({ load }) => loadTons(load).ticketNumbers),
    });
  }
  return groups;
}

// ── QB CONNECTION ENDPOINTS ──────────────────────────────────────────────────
// Status (no token data) — visible to managers so they know if billing will work.
app.get('/api/quickbooks/status', reqMgr, (req, res) => {
  const cfg = qb.configSummary();
  const c = store.qbConnection || {};
  res.json({
    config: cfg,
    connection: {
      status: c.status || 'disconnected',
      environment: c.environment || cfg.environment,
      realmId: c.realmId || '',
      connectedAt: c.connectedAt || '',
      connectedBy: c.connectedBy || '',
      accessExpiresAt: c.accessExpiresAt || '',
      refreshExpiresAt: c.refreshExpiresAt || '',
      lastError: c.lastError || '',
      lastSyncAt: c.lastSyncAt || '',
    },
  });
});

// Begin OAuth — admin only. Stores random state in session and redirects.
app.get('/api/quickbooks/connect', reqAdmin, (req, res) => {
  if (!qb.isConfigured()) {
    return res.status(400).send('QuickBooks not configured. Set QB_CLIENT_ID, QB_CLIENT_SECRET, and QB_REDIRECT_URI.');
  }
  const state = require('crypto').randomBytes(24).toString('hex');
  req.session.qbOauthState = state;
  req.session.qbOauthUser  = req.session.user.username;
  res.redirect(qb.buildAuthUrl(state));
});

// OAuth callback — Intuit redirects here with code, state, and realmId.
app.get('/api/quickbooks/callback', reqAuth, async (req, res) => {
  try {
    const { code, state, realmId, error, error_description } = req.query;
    if (error) {
      logQbSync({ actionType: 'oauth_connect', responseStatus: 'error', errorMessage: `${error}: ${error_description || ''}`, user: req.session.user?.username });
      return res.status(400).send(`QuickBooks authorization failed: ${error_description || error}`);
    }
    if (!code || !state || !realmId) {
      return res.status(400).send('Missing code/state/realmId from QuickBooks callback.');
    }
    if (state !== req.session.qbOauthState) {
      return res.status(400).send('OAuth state mismatch — please try connecting again.');
    }
    if (!['admin', 'manager'].includes(req.session.user.role)) {
      return res.status(403).send('Only an admin can complete QuickBooks setup.');
    }
    const tok = await qb.exchangeCodeForToken(code);
    const conn = store.qbConnection;
    qb.applyTokenToConnection(conn, tok);
    conn.realmId = String(realmId);
    conn.environment = qb.QB_ENVIRONMENT;
    conn.connectedAt = new Date().toISOString();
    conn.connectedBy = req.session.user.username;
    conn.lastError = '';
    delete req.session.qbOauthState;

    logQbSync({ actionType: 'oauth_connect', qbEntityType: 'Realm', qbEntityId: String(realmId), user: req.session.user.username, requestSummary: `Connected to ${qb.QB_ENVIRONMENT}` });
    logAction(req.session.user, 'qb-connected', String(realmId), { environment: qb.QB_ENVIRONMENT });
    await saveData();
    res.send(`<html><body style="font-family:system-ui;padding:40px;text-align:center">
      <h2 style="color:#0a8a3a">QuickBooks connected</h2>
      <p>Realm: <code>${realmId}</code> · Environment: <strong>${qb.QB_ENVIRONMENT}</strong></p>
      <p><a href="/app/">Return to dispatch</a></p>
      <script>setTimeout(()=>{location.href='/app/#qb-settings'},1500)</script>
    </body></html>`);
  } catch (e) {
    console.error('[qb callback]', e);
    logQbSync({ actionType: 'oauth_connect', responseStatus: 'error', errorMessage: e.message, user: req.session.user?.username });
    res.status(500).send(`QuickBooks connect failed: ${e.message}`);
  }
});

app.post('/api/quickbooks/disconnect', reqAdmin, async (req, res) => {
  const conn = store.qbConnection;
  try {
    if (conn.refreshTokenEnc) {
      const refresh = qb.decrypt(conn.refreshTokenEnc);
      await qb.revokeToken(refresh).catch(() => {});
    }
  } finally {
    conn.status = 'disconnected';
    conn.realmId = '';
    conn.accessTokenEnc = '';
    conn.refreshTokenEnc = '';
    conn.accessExpiresAt = '';
    conn.refreshExpiresAt = '';
    conn.connectedAt = '';
    conn.connectedBy = '';
    conn.lastError = '';
    logQbSync({ actionType: 'oauth_disconnect', user: req.session.user.username });
    logAction(req.session.user, 'qb-disconnected', '', {});
    await saveData();
    res.json({ success: true });
  }
});

// ── BILLING BATCH ENDPOINTS ─────────────────────────────────────────────────
// Preview groups for a selection without persisting anything
app.post('/api/billing-batches/preview', reqMgr, (req, res) => {
  const ids = req.body?.loadIds || [];
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'loadIds required' });
  const groups = buildBillingGroups(ids);
  if (!groups.length) return res.status(400).json({ error: 'No eligible loads to bill (must be approved, ready, and not yet in a batch)' });
  res.json({ groups });
});

// Create batch records from a selection. Marks loads with billingBatchId so they
// can't be reused. Does NOT call QuickBooks yet — that happens on /send.
app.post('/api/billing-batches', reqMgr, async (req, res) => {
  const ids = req.body?.loadIds || [];
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'loadIds required' });
  const groups = buildBillingGroups(ids);
  if (!groups.length) return res.status(400).json({ error: 'No eligible loads to bill' });
  const bad = groups.filter(g => g.unconfigured);
  if (bad.length) {
    return res.status(400).json({
      error: 'Some loads cannot be priced yet, so no batch was created: ' + [...new Set(bad.flatMap(g => g.unconfiguredReasons))].join('; ')
           + '. Fix the pricing or unit configuration, then bill again.',
      unconfiguredLoadIds: bad.flatMap(g => g.unconfiguredLoadIds),
    });
  }

  const created = [];
  const now = new Date().toISOString();
  for (const g of groups) {
    const batchId = genId('BB', id => store.billingBatches.some(b => b.id === id));
    const batch = {
      id: batchId,
      customer: g.customer,
      // The customer master's own id, so a rename between now and the send
      // still finds the master and the QuickBooks customer it already holds.
      customerId: ((store.customers || []).find(c => String(c.name || '').toLowerCase().trim() === String(g.customer || '').toLowerCase().trim()) || {}).id || '',
      poNumber: g.poNumber,
      poId: g.poId,
      jobCode: g.jobCode,
      address: g.address,
      city: g.city,
      deliveryStart: g.deliveryStart,
      deliveryEnd: g.deliveryEnd,
      loadIds: g.loadIds,
      totalLoads: g.totalLoads,
      totalTons: g.totalTons,
      totalAmount: g.totalAmount,
      lineItems: g.lineItems,
      // The basis this invoice was priced on, where it came from, and whether a
      // person had confirmed it — frozen here with the lines.
      billingBasis: (() => { const l0 = (g.loadIds || []).map(id => store.loads.find(x => x.id === id)).find(Boolean); const bb = billingBasisOf(l0 ? (findPoAnywhere(l0.poId) || {}) : {}); return { ...bb, words: BILLING_BASIS_WORDS[bb.basis], frozenAt: new Date().toISOString() }; })(),
      ticketImageRefs: g.ticketImages,
      ticketNumbers: g.ticketNumbers || [],
      signatureImageRefs: g.signatureImages,
      approvalStamps: g.approvalStamps,
      qbCustomerId: '',
      qbInvoiceId: '',
      qbInvoiceNumber: '',
      qbDocNumber: '',
      attachmentIds: [],
      syncStatus: 'ready_to_bill',
      errorMessage: '',
      createdAt: now,
      createdBy: req.session.user.username,
      sentAt: '', sentBy: '',
      voidedAt: '', voidedBy: '', voidReason: '',
    };
    store.billingBatches.push(batch);
    // Mark loads as part of this batch (lock against duplicate billing)
    for (const lid of g.loadIds) {
      const l = store.loads.find(x => x.id === lid);
      if (!l) continue;
      l.billingBatchId = batchId;
      // The basis the invoice priced on (planned tons or the scale tickets) is
      // frozen with the batch: a later change to the customer's billing basis
      // must not re-price a sent invoice on Load Details, the review or
      // Profitability.
      { const bb = billingBasisOf(findPoAnywhere(l.poId) || {}); l.billingBasisFixed = bb.basis; l.billingBasisConfirmed = bb.confirmed; l.billingBasisSource = bb.source; }
      // A default customer rate was a placeholder until now. The line this
      // batch froze is the load's rate from here on, so Load Details,
      // Profitability and the end-of-day review say what the invoice says.
      if (l.customerRateIsDefault || l.customerRate == null || l.customerRate === '') {
        const eff = effectiveCustomerRate(l);
        l.customerRate = eff.rate; l.customerUnit = eff.unit; l.customerRateIsDefault = false; l.customerRateFixedBy = batchId;
      }
    }
    created.push(batch);
  }
  logAction(req.session.user, 'created-billing-batches', '', {
    count: created.length, batchIds: created.map(b => b.id), totalLoads: created.reduce((s, b) => s + b.totalLoads, 0),
  });
  await saveData();
  res.json({ success: true, batches: created });
});

// List billing batches with filters
app.get('/api/billing-batches', reqMgr, (req, res) => {
  const f = req.query;
  let items = [...(store.billingBatches || [])];
  if (f.status)   items = items.filter(b => b.syncStatus === f.status);
  if (f.customer) items = items.filter(b => (b.customer || '').toLowerCase().includes(String(f.customer).toLowerCase()));
  if (f.poNumber) items = items.filter(b => (b.poNumber || '').toLowerCase().includes(String(f.poNumber).toLowerCase()));
  if (f.month)    items = items.filter(b => (b.deliveryStart || '').startsWith(f.month));
  if (f.city)     items = items.filter(b => (b.city || '').toLowerCase().includes(String(f.city).toLowerCase()));
  items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ items });
});

app.get('/api/billing-batches/:id', reqMgr, (req, res) => {
  const b = store.billingBatches.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Batch not found' });
  // Enrich with load detail so the UI can show full ticket/signature URLs.
  // Archived loads still belong to their batch.
  const loads = b.loadIds.map(findLoadAnywhere).filter(Boolean).map(l => ({
    id: l.id,
    deliveryDate: l.deliveryDate,
    material: l.material,
    loadsDelivered: l.loadsDelivered,
    driverName: l.driverName,
    ticketImageUrl: l.ticketImageUrl || '',
    podSignatureUrl: l.pod?.signatureUrl || '',
    qbInvoiceId: l.qbInvoiceId,
    qbInvoiceNumber: l.qbInvoiceNumber,
  }));
  res.json({ batch: b, loads });
});

// Write a QuickBooks invoice back onto the batch and each of its loads. Used
// by a normal send and by a retry that found the invoice QuickBooks created
// during an interrupted send.
// ── EXTERNAL RESULT UNKNOWN ─────────────────────────────────────────────────
// The third outcome of a QuickBooks create, beside confirmed success and
// confirmed failure: the request may have reached QuickBooks and VBT cannot
// tell whether the document was created (timeout, dropped connection, 5xx,
// an answer with no body or no entity, a restart mid-send). The batch or bill
// is parked in syncStatus 'unknown' — "External result unknown — reconcile
// before sending again" — and nothing may create a second document until
// QuickBooks has been asked: Send is refused, Retry becomes a lookup, Void
// looks up first, the loads stay claimed by the batch. The idempotency key
// (Intuit's requestid, = our batch/bill id) is kept with the record.
const EXTERNAL_UNKNOWN = 'unknown';
function markExternalUnknown(b, kind, e) {
  const doc = kind === 'bill' ? 'bill' : 'invoice';
  b.syncStatus = EXTERNAL_UNKNOWN;
  b.mayExistInQuickBooks = true;
  b.syncingSince = '';
  const prev = b.reconcile || {};
  b.reconcile = {
    reason: String(e?.message || 'QuickBooks did not answer'),
    kind: e?.kind || (e?.timeout ? 'timeout' : e?.noEntity ? 'no_entity_in_response' : e?.statusCode ? `http_${e.statusCode}` : 'transport'),
    statusCode: e?.statusCode || 0,
    at: new Date().toISOString(),
    requestId: b.id,                 // the requestid the create was sent with; a re-send reuses it
    lookup: doc === 'bill' ? `Bill with DocNumber "${b.id.slice(0, 21)}"` : `Invoice whose private note contains "batch ${b.id}"${b.poNumber ? ` (DocNumber ${String(b.poNumber).slice(0, 21)})` : ''}`,
    attempts: Number(prev.attempts) || 0,
    result: '',
    resolvedAt: '',
  };
  b.errorMessage = `External result unknown — QuickBooks may have created the ${doc} (${b.reconcile.reason}). Reconcile before sending again: "Reconcile" asks QuickBooks for ${b.reconcile.lookup}; nothing is re-sent until it answers.`;
}
function externalUnknownRefusal(b, kind) {
  const doc = kind === 'bill' ? 'bill' : 'invoice';
  return { error: `External result unknown — QuickBooks may already have this ${doc} (${b.reconcile?.reason || 'no answer'}). Reconcile first; nothing was sent.`, code: 'external_unknown', reconcile: b.reconcile || null };
}
// Reconcile an UNKNOWN send: ask QuickBooks whether the document exists.
// Returns { status, body } to refuse with nothing changed (QuickBooks not
// connected, or the lookup itself failed), or { found } once QuickBooks has
// answered: found → the document is adopted (recorded on the batch/bill, the
// loads marked billed) and nothing is re-created; not found → the unknown is
// resolved as "does not exist" and a create is allowed again, carrying the
// same requestid. An operator may instead state, on the record, that they
// checked QuickBooks by hand and found no document.
async function reconcileExternalUnknown(b, kind, user, { operatorStatement = false, reason = '' } = {}) {
  const doc = kind === 'bill' ? 'bill' : 'invoice';
  const findAction = kind === 'bill' ? 'find_bill' : 'find_invoice';
  const now = new Date().toISOString();
  b.reconcile = b.reconcile || { requestId: b.id, attempts: 0 };
  b.reconcile.attempts = (Number(b.reconcile.attempts) || 0) + 1;
  if (operatorStatement) {
    b.reconcile.result = 'operator_confirmed_absent'; b.reconcile.resolvedAt = now; b.reconcile.resolvedBy = user;
    b.mayExistInQuickBooks = false;
    logQbSync({ actionType: findAction, relatedBatchId: b.id, requestSummary: `Operator states QuickBooks has no ${doc} for ${kind === 'bill' ? 'vendor bill' : 'batch'} ${b.id} (checked by hand): ${reason}`, user });
    return { found: null };
  }
  const conn = store.qbConnection;
  if (!conn?.realmId || conn.status !== 'connected') {
    return { status: 409, body: { ...externalUnknownRefusal(b, kind), error: `External result unknown — QuickBooks may already have this ${doc}, and QuickBooks is not connected so it cannot be checked. Reconnect QuickBooks and reconcile, or state on the record that you checked QuickBooks and found no ${doc}. Nothing changed.` } };
  }
  let found = null;
  try {
    found = kind === 'bill'
      ? await qb.findBillByDocNumber(conn, b.id.slice(0, 21))
      : await qb.findInvoiceForBatch(conn, { docNumber: b.poNumber ? String(b.poNumber).slice(0, 21) : '', batchId: b.id, qbCustomerId: b.qbCustomerId });
  } catch (e) {
    logQbSync({ actionType: findAction, relatedBatchId: b.id, responseStatus: 'error', errorMessage: e.message, user });
    return { status: 502, body: { error: `External result unknown — QuickBooks could not be checked for an existing ${doc}: ${e.message}. Nothing was sent and nothing changed; reconcile again in a moment.`, code: 'external_unknown', reconcile: b.reconcile } };
  }
  b.reconcile.resolvedAt = now; b.reconcile.resolvedBy = user;
  if (found) {
    b.reconcile.result = 'found';
    if (kind === 'bill') recordQbBill(b, found, user); else recordInvoiceOnBatch(b, found, user);
    logQbSync({ actionType: kind === 'bill' ? 'recover_bill' : 'recover_invoice', relatedBatchId: b.id, relatedLoadIds: b.loadIds, qbEntityType: kind === 'bill' ? 'Bill' : 'Invoice', qbEntityId: found.Id,
      requestSummary: `Reconciled: found ${doc} ${found.DocNumber || found.Id} in QuickBooks from the send whose result was unknown; adopted, nothing re-created`, user });
    return { found };
  }
  b.reconcile.result = 'not_found';
  b.mayExistInQuickBooks = false;
  logQbSync({ actionType: findAction, relatedBatchId: b.id, requestSummary: `Reconciled: QuickBooks has no ${doc} for ${b.id}; creating again is allowed (same requestid ${b.id})`, user });
  return { found: null };
}

// A QuickBooks call may have refreshed the stored login tokens (qb.js rotates
// them when the access token is near expiry; "caller persists"). A route that
// then refuses — the document is not there, QuickBooks did not answer — still
// owes the store that refresh, or a later rollback hands QuickBooks back the
// retired tokens. Quiet: the refusal is the answer, a failed save is logged.
async function saveConnectionQuietly() {
  try { await saveData({ rotatePrev: false }); }
  catch (e) { console.warn('[qb] the refreshed QuickBooks tokens could not be saved yet:', e.message); }
}

function recordInvoiceOnBatch(b, invoice, user) {
  b.qbInvoiceId = invoice.Id;
  b.qbInvoiceNumber = invoice.DocNumber || '';
  b.qbDocNumber = invoice.DocNumber || '';
  b.sentAt = new Date().toISOString();
  b.sentBy = user;
  b.syncStatus = 'sent_to_quickbooks';
  b.syncingSince = '';
  b.mayExistInQuickBooks = false;
  b.errorMessage = '';
  for (const lid of b.loadIds) {
    const l = findLoadAnywhere(lid);
    if (l) {
      l.qbInvoiceId = invoice.Id;
      l.qbInvoiceNumber = invoice.DocNumber || '';
      l.sentToQuickBooksAt = b.sentAt;
      l.billStatus = 'billed';
      l.billedAt = b.sentAt;
    }
  }
  if (store.qbConnection) store.qbConnection.lastSyncAt = b.sentAt;
}

// Send a batch to QuickBooks: ensures customer exists, creates invoice, attaches
// ticket photos + signatures, writes IDs back to the batch and each load.
app.post('/api/billing-batches/:id/send', reqMgr, async (req, res) => {
  const b = store.billingBatches.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Batch not found' });
  // Duplicate-invoice guards, checked BEFORE the first await so two
  // simultaneous requests cannot both pass (Node runs this section without
  // interleaving). Any batch that already has a QuickBooks invoice id is
  // never re-sent, whatever its status says.
  if (b.qbInvoiceId) {
    return res.status(400).json({ error: `Already sent (invoice ${b.qbInvoiceNumber || b.qbInvoiceId}). Void the batch to correct it.` });
  }
  if (b.syncStatus === 'syncing') {
    return res.status(409).json({ error: 'This batch is already being sent to QuickBooks. Wait for it to finish.', batch: b });
  }
  if (b.syncStatus === 'voided') return res.status(400).json({ error: 'Cannot send a voided batch' });
  if (b.syncStatus === EXTERNAL_UNKNOWN || (b.mayExistInQuickBooks && !b.qbInvoiceId)) return res.status(409).json({ ...externalUnknownRefusal(b, 'invoice'), batch: b });
  if (b.syncStatus === 'failed') return res.status(400).json({ error: 'This batch failed earlier. Use Retry, which checks it first.', batch: b });
  if ((b.lineItems || []).some(ln => ln.unconfigured || ln.amount == null)) {
    return res.status(400).json({ error: 'This batch has a line the costing engine could not price. It will not be sent as $0; void it, fix the pricing, and re-bill.' });
  }
  const conn = store.qbConnection;
  if (!conn?.realmId || conn.status !== 'connected') return res.status(400).json({ error: 'QuickBooks not connected' });

  const wasStatus = b.syncStatus;
  b.syncStatus = 'syncing';
  b.syncingSince = new Date().toISOString();
  b.errorMessage = '';
  try { await saveData(); } catch (e) {
    // Nothing has been sent. A batch left 'syncing' here would refuse every
    // send, retry, void and restore until a restart; put it back as it was.
    b.syncStatus = wasStatus; b.syncingSince = '';
    throw e;
  }

  const user = req.session.user.username;
  try {
    // 1. Find or create customer in QB and remember the mapping
    // The master by the id frozen on the batch first (a rename since the batch
    // was made must not lose the QuickBooks customer VBT already resolved),
    // then by the batch's name for batches made before the id was kept.
    const localCust = (b.customerId && store.customers.find(c => c.id === b.customerId))
      || store.customers.find(c => (c.name || '').toLowerCase().trim() === (b.customer || '').toLowerCase().trim());
    let qbCustomerId = localCust?.qbCustomerId || '';
    if (!qbCustomerId) {
      const lookup = await qb.findOrCreateCustomer(conn, {
        name: b.customer,
        // The master's current name as a second lookup when it differs from the
        // name frozen on the batch: QuickBooks may know the customer by either.
        altNames: localCust && localCust.name && localCust.name.toLowerCase().trim() !== String(b.customer || '').toLowerCase().trim() ? [localCust.name] : [],
        address: b.address,
        city: b.city,
        phone: localCust?.phone || '',
        email: localCust?.email || '',
      });
      qbCustomerId = lookup.customer?.Id;
      if (!qbCustomerId) throw new Error('QuickBooks did not return a customer ID');
      // Looked up again by id: a rollback during the call above may have replaced the customer object.
      const liveCust = localCust && (store.customers || []).find(c => c.id === localCust.id);
      if (liveCust) liveCust.qbCustomerId = qbCustomerId;
      logQbSync({
        actionType: lookup.created ? 'create_customer' : 'find_customer',
        relatedBatchId: b.id,
        qbEntityType: 'Customer',
        qbEntityId: qbCustomerId,
        requestSummary: `${lookup.created ? 'Created' : 'Matched'} customer "${b.customer}"`,
        user,
      });
    }
    b.qbCustomerId = qbCustomerId;

    // 2. Build invoice memo with PO + job + dates + batch ID
    const memoParts = [];
    if (b.poNumber)      memoParts.push(`PO ${b.poNumber}`);
    if (b.jobCode)       memoParts.push(`Job ${b.jobCode}`);
    if (b.address)       memoParts.push(b.address + (b.city ? `, ${b.city}` : ''));
    if (b.deliveryStart) memoParts.push(b.deliveryStart === b.deliveryEnd ? b.deliveryStart : `${b.deliveryStart} to ${b.deliveryEnd}`);
    memoParts.push(`Batch ${b.id}`);
    const memo = memoParts.join(' · ');

    // 3. Create invoice
    const invoice = await qb.createInvoice(conn, {
      qbCustomerId,
      lines: b.lineItems.map(ln => ({
        description: ln.description,
        // Hour/mile lines carry the freight measure; a line whose measure was
        // billed with another load in the same freight is a $0, 0-quantity line.
        quantity: ln.unit === 'ton' ? ln.tons : (MEASURED_UNITS[ln.unit] && (ln.segmentIds || []).length ? ln.measure : ln.loads),
        amount: ln.amount,
      })),
      memo,
      privateNote: `VBT Dispatch billing batch ${b.id}. PO ${b.poNumber}. Loads: ${b.loadIds.join(', ')}` + ((b.ticketNumbers || []).length ? `. Tickets: ${b.ticketNumbers.join(', ')}` : ''),
      docNumber: b.poNumber ? String(b.poNumber).slice(0, 21) : undefined,
      txnDate: b.deliveryEnd || b.deliveryStart || undefined,
      // Idempotency key: the batch id, the same on every attempt for this batch.
      requestId: b.id,
    });
    if (!invoice?.Id) throw qb.noEntityError('Invoice');
    recordInvoiceOnBatch(b, invoice, user);

    logQbSync({
      actionType: 'create_invoice',
      relatedBatchId: b.id,
      relatedLoadIds: b.loadIds,
      qbEntityType: 'Invoice',
      qbEntityId: invoice.Id,
      requestSummary: `Invoice ${invoice.DocNumber || invoice.Id} for ${b.customer} — $${b.totalAmount.toFixed(2)}`,
      user,
    });

    // 4. Loads were marked billed by recordInvoiceOnBatch above.
    // Save before attempting attachments — if attachments fail we still have a valid invoice.
    await saveData();

    // 5. Attach supporting documents (best-effort; failures are logged but don't fail the send)
    const attachmentIds = [];
    for (const ref of (b.ticketImageRefs || [])) {
      // The image by its stored URL, else the inline image kept on the trip's
      // ticket (or the load, for a load-level reference).
      let inline = '';
      if (!ref.url) {
        const l = findLoadAnywhere(ref.loadId) || store.loads.find(x => x.id === ref.loadId);
        const t = ref.tripNum != null ? ((l && l.trips) || []).find(x => x.tripNum === ref.tripNum) : null;
        const img = t ? (t.ticket || {}).photo : (l || {}).ticketImage;
        inline = /^data:image\//.test(String(img || '')) ? String(img) : '';
        if (!inline) continue;
      }
      try {
        const { buffer, contentType } = ref.url ? await qb.fetchRemoteAsBuffer(ref.url) : dataUrlToBuffer(inline);
        const ext = (contentType.split('/')[1] || 'jpg').split(';')[0];
        const att = await qb.attachToEntity(conn, {
          entityType: 'Invoice',
          entityId: invoice.Id,
          fileName: `ticket-${ref.loadId}${ref.tripNum != null ? '-trip' + ref.tripNum : ''}.${ext}`,
          contentType,
          buffer,
          includeOnSend: true,
        });
        if (att?.Id) attachmentIds.push({ kind: 'ticket', loadId: ref.loadId, qbAttachableId: att.Id });
        logQbSync({ actionType: 'attach_file', relatedBatchId: b.id, relatedLoadIds: [ref.loadId], qbEntityType: 'Invoice', qbEntityId: invoice.Id, requestSummary: `ticket-${ref.loadId}`, user });
      } catch (e) {
        logQbSync({ actionType: 'attach_file', relatedBatchId: b.id, relatedLoadIds: [ref.loadId], qbEntityType: 'Invoice', qbEntityId: invoice.Id, responseStatus: 'error', errorMessage: e.message, user });
      }
    }
    // The signed POD, from its stored URL or decoded from the inline image
    // (the two ways the phone stores a signature). Best-effort like the tickets.
    for (const ref of (b.signatureImageRefs || [])) {
      const l = findLoadAnywhere(ref.loadId) || store.loads.find(x => x.id === ref.loadId);
      const url = l?.pod?.signatureUrl || ref.url || '';
      const inline = !url && /^data:image\//.test(String(l?.pod?.signature || '')) ? String(l.pod.signature) : '';
      if (!url && !inline) continue;
      try {
        const { buffer, contentType } = url ? await qb.fetchRemoteAsBuffer(url) : dataUrlToBuffer(inline);
        const ext = (contentType.split('/')[1] || 'png').split(';')[0];
        const att = await qb.attachToEntity(conn, {
          entityType: 'Invoice',
          entityId: invoice.Id,
          fileName: `signature-${ref.loadId}.${ext}`,
          contentType,
          buffer,
          includeOnSend: true,
        });
        if (att?.Id) attachmentIds.push({ kind: 'signature', loadId: ref.loadId, qbAttachableId: att.Id });
        logQbSync({ actionType: 'attach_file', relatedBatchId: b.id, relatedLoadIds: [ref.loadId], qbEntityType: 'Invoice', qbEntityId: invoice.Id, requestSummary: `signature-${ref.loadId}`, user });
      } catch (e) {
        logQbSync({ actionType: 'attach_file', relatedBatchId: b.id, relatedLoadIds: [ref.loadId], qbEntityType: 'Invoice', qbEntityId: invoice.Id, responseStatus: 'error', errorMessage: e.message, user });
      }
    }
    b.attachmentIds = attachmentIds;
    logAction(req.session.user, 'sent-to-quickbooks', b.id, {
      invoiceId: invoice.Id, invoiceNumber: invoice.DocNumber, amount: b.totalAmount, loads: b.loadIds.length,
    });
    await saveData();
    res.json({ success: true, batch: b });
  } catch (e) {
    console.error('[qb send]', e);
    b.syncingSince = '';
    // Three outcomes, never two. The invoice is confirmed (its id is on the
    // batch) and only a later step failed → 'failed', Retry confirms it.
    // QuickBooks definitively refused → 'failed', retryable. Anything that
    // may have reached QuickBooks without a readable answer → UNKNOWN: parked
    // for reconciliation, never "nothing was created".
    if (b.qbInvoiceId) {
      b.syncStatus = 'failed'; b.mayExistInQuickBooks = false;
      b.errorMessage = `Invoice ${b.qbInvoiceNumber || b.qbInvoiceId} was created in QuickBooks but finishing the batch failed: ${e.message}. Do not resend; Retry confirms the invoice, or void the batch to correct it.`;
    } else if (e.uncertain) {
      markExternalUnknown(b, 'invoice', e);
    } else {
      b.syncStatus = 'failed'; b.mayExistInQuickBooks = false; b.errorMessage = e.message;
    }
    if (store.qbConnection) store.qbConnection.lastError = e.message;
    logQbSync({
      actionType: 'create_invoice',
      relatedBatchId: b.id,
      relatedLoadIds: b.loadIds,
      responseStatus: 'error',
      errorMessage: b.syncStatus === EXTERNAL_UNKNOWN ? `External result unknown: ${e.message}` : e.message,
      statusCode: e.statusCode || 0,
      user,
    });
    await saveData();
    res.status(b.syncStatus === EXTERNAL_UNKNOWN ? 502 : 500).json({ error: b.errorMessage || e.message, code: b.syncStatus === EXTERNAL_UNKNOWN ? 'external_unknown' : undefined, batch: b });
  }
});

// Void a batch — reverses our local lock so a corrected batch can be created.
// Optionally also voids the QB invoice (default true if it was sent).
app.post('/api/billing-batches/:id/void', reqMgr, async (req, res) => {
  const b = store.billingBatches.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Batch not found' });
  if (b.syncStatus === 'voided') return res.status(400).json({ error: 'Already voided' });
  const reason = (req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Reason required' });

  if (b.syncStatus === 'syncing') return res.status(409).json({ error: 'This batch is being sent right now. Wait for it to finish, then void it.' });

  // UNKNOWN result: the invoice may exist. Void never releases the loads on
  // an assumption — QuickBooks is asked first (or the operator states, on the
  // record, that they checked and found none). Found → adopted, then voided
  // there like any sent batch below. Not found → QuickBooks answered; the
  // void proceeds. Not connected or lookup failed → refused, nothing changed.
  if (b.syncStatus === EXTERNAL_UNKNOWN || (b.mayExistInQuickBooks && !b.qbInvoiceId)) {
    const r = await reconcileExternalUnknown(b, 'invoice', req.session.user.username, { operatorStatement: req.body?.confirmedNoInvoiceInQuickBooks === true, reason });
    if (r.status) { await saveData(); return res.status(r.status).json(r.body); }
    if (r.found) { logAction(req.session.user, 'recovered-billing-batch', b.id, { invoiceId: r.found.Id, invoiceNumber: r.found.DocNumber || '', during: 'void' }); await saveData(); }
  }

  // A batch that has a QuickBooks invoice can only be voided here if that
  // invoice is voided too — otherwise the loads would go back to Ready to
  // Bill while a live invoice for them still exists in QuickBooks. The one
  // exception is an explicit statement that the invoice was already voided
  // in QuickBooks by hand (alreadyVoidedInQuickBooks: true), which is logged.
  const conn = store.qbConnection;
  let qbVoided = false;
  if (b.qbInvoiceId) {
    if (req.body?.alreadyVoidedInQuickBooks === true) {
      logQbSync({ actionType: 'void_invoice', relatedBatchId: b.id, qbEntityType: 'Invoice', qbEntityId: b.qbInvoiceId, requestSummary: `Operator states invoice was voided in QuickBooks manually: ${reason}`, user: req.session.user.username });
    } else {
      if (!conn || conn.status !== 'connected') {
        return res.status(409).json({
          error: `QuickBooks invoice ${b.qbInvoiceNumber || b.qbInvoiceId} exists for this batch and QuickBooks is not connected. `
               + 'Reconnect QuickBooks so the invoice can be voided, or void it in QuickBooks yourself and then void this batch with "already voided in QuickBooks".',
          qbInvoiceId: b.qbInvoiceId, qbInvoiceNumber: b.qbInvoiceNumber,
        });
      }
      try {
        await qb.voidInvoice(conn, b.qbInvoiceId);
        qbVoided = true;
        logQbSync({ actionType: 'void_invoice', relatedBatchId: b.id, qbEntityType: 'Invoice', qbEntityId: b.qbInvoiceId, requestSummary: reason, user: req.session.user.username });
      } catch (e) {
        logQbSync({ actionType: 'void_invoice', relatedBatchId: b.id, qbEntityType: 'Invoice', qbEntityId: b.qbInvoiceId, responseStatus: 'error', errorMessage: e.message, user: req.session.user.username });
        await saveConnectionQuietly();
        return res.status(502).json({ error: `Failed to void in QuickBooks: ${e.message}. The batch and its loads are unchanged.` });
      }
    }
  }

  b.syncStatus = 'voided';
  b.voidedAt = new Date().toISOString();
  b.voidedBy = req.session.user.username;
  b.voidReason = reason;

  // Free the loads so a corrected batch can be created. Loads themselves are
  // NOT deleted — they keep their approved/locked status and full audit trail.
  // An archived load is released too (in its archive copy), so the record
  // never says "billed" against an invoice that no longer exists.
  for (const lid of b.loadIds) {
    const l = findLoadAnywhere(lid);
    if (l) {
      l.billingBatchId = '';
      // A rate this batch fixed is a placeholder again, resolved live from the list.
      if (l.customerRateFixedBy === b.id) { l.customerRateIsDefault = true; l.customerRateFixedBy = ''; }
      l.billingBasisFixed = ''; delete l.billingBasisConfirmed; delete l.billingBasisSource;   // the basis follows the order again until the next batch
      l.billStatus = 'ready';     // back to ready-to-bill so a corrected batch can pick it up
      l.qbInvoiceId = '';
      l.qbInvoiceNumber = '';
      l.sentToQuickBooksAt = '';
      l.billedAt = '';
    }
  }
  logAction(req.session.user, 'voided-billing-batch', b.id, { reason, qbVoided, manualQbVoid: req.body?.alreadyVoidedInQuickBooks === true, loads: b.loadIds.length });
  await saveData();
  res.json({ success: true, batch: b, qbVoided });
});

// Retry a failed send (same logic as /send; allowed when status === 'failed')
app.post('/api/billing-batches/:id/retry', reqMgr, async (req, res) => {
  const b = store.billingBatches.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Batch not found' });
  if (b.syncStatus !== 'failed' && b.syncStatus !== EXTERNAL_UNKNOWN) return res.status(400).json({ error: 'Only a failed batch, or one whose QuickBooks result is unknown, can be retried' });
  const user = req.session.user.username;
  if (b.qbInvoiceId) {
    // The invoice exists; the batch failed AFTER it was created (the save or
    // an attachment step). Confirm it is in QuickBooks and mark the batch
    // sent — never a second invoice, never a batch stuck between states.
    const conn = store.qbConnection;
    if (!conn?.realmId || conn.status !== 'connected') return res.status(400).json({ error: `Invoice ${b.qbInvoiceNumber || b.qbInvoiceId} exists for this batch, but QuickBooks is not connected to confirm it. Reconnect QuickBooks, then retry.` });
    let inv = null;
    try { inv = await qb.getEntity(conn, 'Invoice', b.qbInvoiceId); }
    catch (e) { await saveConnectionQuietly(); return res.status(502).json({ error: `Could not confirm invoice ${b.qbInvoiceNumber || b.qbInvoiceId} in QuickBooks: ${e.message}. Nothing changed; retry in a moment.` }); }
    if (!inv) { await saveConnectionQuietly(); return res.status(409).json({ error: `Invoice ${b.qbInvoiceNumber || b.qbInvoiceId} is recorded on this batch but QuickBooks does not have it. Void the batch (stating it was already voided in QuickBooks) and bill again.` }); }
    recordInvoiceOnBatch(b, inv, user);
    logQbSync({ actionType: 'recover_invoice', relatedBatchId: b.id, relatedLoadIds: b.loadIds, qbEntityType: 'Invoice', qbEntityId: inv.Id, requestSummary: `Confirmed invoice ${inv.DocNumber || inv.Id} in QuickBooks after an interrupted send; batch marked sent. Ticket and signature attachments were not uploaded — add them in QuickBooks if needed.`, user });
    logAction(req.session.user, 'recovered-billing-batch', b.id, { invoiceId: inv.Id, invoiceNumber: inv.DocNumber || '' });
    await saveData();
    return res.json({ success: true, recovered: true, batch: b });
  }
  // UNKNOWN result (no answer, 5xx, no body, restart mid-send): Retry is a
  // reconciliation, not a re-send. QuickBooks is asked for the invoice first.
  // Found → adopted, loads billed, nothing re-created. Not found → QuickBooks
  // answered; the batch goes back to ready and the client sends again with
  // the same requestid. Not connected / lookup failed → refused, unchanged.
  let reconciled;
  if (b.syncStatus === EXTERNAL_UNKNOWN || b.mayExistInQuickBooks) {
    const r = await reconcileExternalUnknown(b, 'invoice', user);
    if (r.status) { await saveData(); return res.status(r.status).json(r.body); }
    if (r.found) {
      logAction(req.session.user, 'recovered-billing-batch', b.id, { invoiceId: r.found.Id, invoiceNumber: r.found.DocNumber || '' });
      await saveData();
      return res.json({ success: true, recovered: true, reconciled: 'found', batch: b });
    }
    reconciled = b.reconcile?.result || 'not_found';
  }
  // Reset so the client can POST /send again.
  b.syncStatus = 'ready_to_bill';
  b.errorMessage = '';
  b.syncingSince = '';
  logAction(req.session.user, 'retry-billing-batch', b.id, reconciled ? { reconciled } : {});
  await saveData();
  // The client POSTs /send after /retry; the reset is confirmed here.
  res.json({ success: true, reconciled, batch: b });
});

// ── VENDOR BILLS (PAYABLES) ─────────────────────────────────────────────────
// One bill per vendor, built from what was ACTUALLY loaded at that vendor's
// yard: cost lines come from loadCostLines(), trip by trip, so a load whose
// trips rotated between yards is billed to each yard for its own trips. Each
// trip is claimed by the bill that includes it (trip.vendorBillId), so the
// same haul can never be billed to a vendor twice.
function buildVendorBillGroups(loadIds) {
  const out = new Map();
  for (const id of loadIds) {
    const l = findLoadAnywhere(id);          // archived loads are still owed to their vendor
    if (!l) continue;
    if (l.approvalStatus !== 'approved') continue;
    if (l.voided) continue;
    for (const ln of loadCostLines(l, { unbilledOnly: true })) {
      if (ln.internal || !ln.yardId) continue;            // our own yard: no vendor to pay
      const v = store.vendors.find(x => x.id === ln.yardId);
      if (!v) continue;
      // A default rate is an estimate, not the vendor's price. It may show on
      // Material Costs as an estimate, but it never goes on a bill: the office
      // adds the vendor's price, and the bill is built from that.
      if (ln.isDefault && !ln.unconfigured) { ln.unconfigured = true; ln.reason = `no ${v.name} price on file for ${ln.material} — add it under Vendors & Prices, then bill`; }
      if (!out.has(v.id)) out.set(v.id, { vendorId: v.id, vendor: v, lines: new Map(), loadIds: [], tripRefs: [], dates: [], unconfigured: false, reasons: [] });
      const g = out.get(v.id);
      if (!g.loadIds.includes(l.id)) g.loadIds.push(l.id);
      g.dates.push(l.deliveryDate);
      // What this bill claims: each recorded trip, the hand-counted remainder
      // ('extra'), or the whole load when there are no trip records at all.
      const refs = ln.tripNums.map(n => ({ loadId: l.id, tripNum: n }));
      if (ln.extraLoads) refs.push({ loadId: l.id, tripNum: 'extra' });
      if (!refs.length) refs.push({ loadId: l.id, tripNum: null });
      g.tripRefs.push(...refs);
      const lk = `${ln.material}|${ln.unit}|${ln.rate}`;
      if (!g.lines.has(lk)) g.lines.set(lk, { material: ln.material, unit: ln.unit, rate: ln.rate, isDefault: false, loads: 0, tons: 0, amount: 0, loadIds: [], tripRefs: [], unconfigured: false, reasons: [] });
      const gl = g.lines.get(lk);
      gl.loads += ln.loads;
      gl.amount += ln.amount;
      gl.tons += ln.unit === 'ton' ? ln.quantity : 0;
      if (!gl.loadIds.includes(l.id)) gl.loadIds.push(l.id);
      gl.tripRefs.push(...refs);
      if (ln.isDefault) gl.isDefault = true;
      if (ln.unconfigured) {
        gl.unconfigured = true; g.unconfigured = true;
        if (!gl.reasons.includes(ln.reason)) gl.reasons.push(ln.reason);
        if (!g.reasons.includes(ln.reason)) g.reasons.push(ln.reason);
      }
    }
  }
  const groups = [];
  for (const g of out.values()) {
    const dates = g.dates.filter(Boolean).sort();
    const lineItems = [...g.lines.values()].map(ln => ({
      ...ln,
      description: `${ln.material} — ${ln.loads} load${ln.loads === 1 ? '' : 's'}`
        + (ln.unit === 'ton' ? ` (${ln.tons.toFixed(2)} ton @ $${ln.rate}/ton)` : ` (@ $${ln.rate}/${ln.unit})`)
        + (ln.isDefault ? ` [default rate — no ${g.vendor.name} price on file for ${ln.material}]` : '')
        + (ln.unconfigured ? ' [NOT PRICEABLE]' : ''),
    }));
    groups.push({
      unconfigured: g.unconfigured,
      unconfiguredReasons: g.reasons,
      vendorId: g.vendorId,
      vendorName: g.vendor.name,
      deliveryStart: dates[0] || '',
      deliveryEnd: dates[dates.length - 1] || '',
      loadIds: g.loadIds,
      tripRefs: g.tripRefs,
      totalAmount: lineItems.reduce((s, ln) => s + ln.amount, 0),
      lineItems,
    });
  }
  return groups;
}
// Claim (or release) the trips a bill covers. Bills created before trips were
// tracked individually claim the whole load, exactly as they always did.
function claimVendorBillRefs(bill, claim) {
  const refs = (bill.tripRefs || []).length ? bill.tripRefs : (bill.loadIds || []).map(loadId => ({ loadId, tripNum: null }));
  for (const ref of refs) {
    const l = findLoadAnywhere(ref.loadId); if (!l) continue;
    if (ref.tripNum == null) l.vendorBillId = claim ? bill.id : '';
    else if (ref.tripNum === 'extra') l.vendorBillExtraId = claim ? bill.id : '';
    else { const t = (l.trips || []).find(x => Number(x.tripNum) === Number(ref.tripNum)); if (t) t.vendorBillId = claim ? bill.id : ''; }
    const ids = new Set(l.vendorBillIds || []);
    if (claim) ids.add(bill.id); else ids.delete(bill.id);
    l.vendorBillIds = [...ids];
  }
}

app.post('/api/vendor-bills/preview', reqMgr, (req, res) => {
  const ids = req.body?.loadIds || [];
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'loadIds required' });
  const groups = buildVendorBillGroups(ids);
  if (!groups.length) return res.status(400).json({ error: 'No eligible vendor costs (loads must be approved, vendor must be external)' });
  res.json({ groups });
});

app.post('/api/vendor-bills', reqMgr, async (req, res) => {
  const ids = req.body?.loadIds || [];
  const groups = buildVendorBillGroups(ids);
  if (!groups.length) return res.status(400).json({ error: 'No eligible vendor costs' });
  const bad = groups.filter(g => g.unconfigured);
  if (bad.length) return res.status(400).json({ error: 'Some loads cannot be costed yet, so no bill was created: ' + [...new Set(bad.flatMap(g => g.unconfiguredReasons))].join('; ') + '. Add the vendor price, then bill again.' });
  const created = [];
  const now = new Date().toISOString();
  for (const g of groups) {
    const bill = {
      id: genId('VB', id => store.vendorBills.some(b => b.id === id)),
      vendorId: g.vendorId,
      vendorName: g.vendorName,
      deliveryStart: g.deliveryStart,
      deliveryEnd: g.deliveryEnd,
      loadIds: g.loadIds,
      tripRefs: g.tripRefs,
      totalAmount: g.totalAmount,
      lineItems: g.lineItems,
      qbVendorId: '', qbBillId: '', qbDocNumber: '',
      syncStatus: 'ready',
      errorMessage: '',
      mayExistInQuickBooks: false,
      createdAt: now,
      createdBy: req.session.user.username,
      sentAt: '', sentBy: '',
      voidedAt: '', voidedBy: '', voidReason: '',
    };
    store.vendorBills.push(bill);
    claimVendorBillRefs(bill, true);
    // The price this bill pays is now the trip's price: a trip priced live
    // (no vendor price when it was loaded) is fixed at the billed rate, so
    // Material Costs and Profitability keep agreeing with the payable.
    for (const ln of bill.lineItems || []) for (const ref of ln.tripRefs || []) {
      const ld = findLoadAnywhere(ref.loadId); const t = ld && (ld.trips || []).find(x => x.tripNum === ref.tripNum);
      if (t && (t.vendorRate == null || t.vendorRateIsDefault || !(Number(t.vendorRate) > 0))) { t.vendorRate = ln.rate; t.vendorUnit = ln.unit; t.vendorRateIsDefault = false; t.vendorRateFixedBy = bill.id; }
    }
    created.push(bill);
  }
  logAction(req.session.user, 'created-vendor-bills', '', { count: created.length, billIds: created.map(b => b.id) });
  await saveData();
  res.json({ success: true, bills: created });
});

app.get('/api/vendor-bills', reqMgr, (req, res) => {
  const f = req.query;
  let items = [...(store.vendorBills || [])];
  if (f.status)   items = items.filter(b => b.syncStatus === f.status);
  if (f.vendorId) items = items.filter(b => b.vendorId === f.vendorId);
  if (f.month)    items = items.filter(b => (b.deliveryStart || '').startsWith(f.month));
  items.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  res.json({ items });
});

// Write a QuickBooks Bill back onto the vendor bill and its loads.
function recordQbBill(b, bill, user) {
  b.qbBillId = bill.Id;
  b.qbDocNumber = bill.DocNumber || '';
  b.syncStatus = 'sent';
  b.mayExistInQuickBooks = false;
  b.errorMessage = '';
  b.sentAt = new Date().toISOString();
  b.sentBy = user;
  for (const lid of b.loadIds) {
    const l = findLoadAnywhere(lid);
    if (l) l.qbBillId = bill.Id;
  }
}

app.post('/api/vendor-bills/:id/send', reqMgr, async (req, res) => {
  const b = store.vendorBills.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  // Same guards as an invoice batch, checked before the first await so two
  // clicks on Send cannot both pass: a bill that already exists in QuickBooks
  // is never re-sent, whatever its status says; one mid-send is left alone.
  if (b.qbBillId) return res.status(400).json({ error: `Already sent (QuickBooks bill ${b.qbDocNumber || b.qbBillId}). Void it to correct it.` });
  if (b.syncStatus === 'syncing') return res.status(409).json({ error: 'This bill is already being sent to QuickBooks. Wait for it to finish.', bill: b });
  if (b.syncStatus === 'voided') return res.status(400).json({ error: 'Cannot send a voided bill' });
  if (b.syncStatus === EXTERNAL_UNKNOWN || (b.mayExistInQuickBooks && !b.qbBillId)) return res.status(409).json({ ...externalUnknownRefusal(b, 'bill'), bill: b });
  if (b.syncStatus === 'failed') return res.status(400).json({ error: 'This bill failed earlier. Use Retry, which checks QuickBooks first.', bill: b });
  if ((b.lineItems || []).some(ln => ln.unconfigured || ln.amount == null)) return res.status(400).json({ error: 'This bill has a line that could not be priced. It will not be sent as $0; void it, add the vendor price, and bill again.' });
  const conn = store.qbConnection;
  if (!conn?.realmId || conn.status !== 'connected') return res.status(400).json({ error: 'QuickBooks not connected' });
  const user = req.session.user.username;
  const wasStatus = b.syncStatus;
  b.syncStatus = 'syncing'; b.syncingSince = new Date().toISOString(); b.errorMessage = '';
  // Nothing has been sent if this save fails: never leave the bill 'syncing' (it would refuse every send, retry, void and restore until a restart).
  try { await saveData(); } catch (e) { b.syncStatus = wasStatus; b.syncingSince = ''; throw e; }
  try {
    const localVendor = store.vendors.find(v => v.id === b.vendorId);
    let qbVendorId = localVendor?.qbVendorId || '';
    if (!qbVendorId) {
      const lookup = await qb.findOrCreateVendor(conn, { name: b.vendorName });
      qbVendorId = lookup.vendor?.Id;
      if (!qbVendorId) throw new Error('QuickBooks did not return a vendor ID');
      const liveVendor = localVendor && store.vendors.find(v => v.id === localVendor.id);   // looked up again: a rollback during the call may have replaced the object
      if (liveVendor) liveVendor.qbVendorId = qbVendorId;
      logQbSync({ actionType: lookup.created ? 'create_vendor' : 'find_vendor', relatedBatchId: b.id, qbEntityType: 'Vendor', qbEntityId: qbVendorId, requestSummary: `${lookup.created ? 'Created' : 'Matched'} vendor "${b.vendorName}"`, user });
    }
    b.qbVendorId = qbVendorId;

    const memo = `VBT Dispatch vendor bill ${b.id} · ${b.deliveryStart}${b.deliveryEnd && b.deliveryEnd !== b.deliveryStart ? ' to ' + b.deliveryEnd : ''} · Loads: ${b.loadIds.join(', ')}`;
    const bill = await qb.createBill(conn, {
      qbVendorId,
      lines: b.lineItems.map(ln => ({ description: ln.description, amount: ln.amount })),
      memo,
      docNumber: b.id.slice(0, 21),
      txnDate: b.deliveryEnd || b.deliveryStart || undefined,
      requestId: b.id,   // idempotency key, the same on every attempt for this bill
    });
    if (!bill?.Id) throw qb.noEntityError('Bill');
    recordQbBill(b, bill, user);
    b.syncingSince = '';
    logQbSync({ actionType: 'create_bill', relatedBatchId: b.id, relatedLoadIds: b.loadIds, qbEntityType: 'Bill', qbEntityId: bill.Id, requestSummary: `Bill for ${b.vendorName} — $${b.totalAmount.toFixed(2)}`, user });
    logAction(req.session.user, 'sent-vendor-bill', b.id, { qbBillId: bill.Id, vendor: b.vendorName, amount: b.totalAmount });
    await saveData();
    res.json({ success: true, bill: b });
  } catch (e) {
    console.error('[vendor bill send]', e);
    b.syncingSince = '';
    // Same three outcomes as an invoice batch: bill confirmed but a later step
    // failed → 'failed' (Retry confirms it); QuickBooks refused → 'failed',
    // retryable; may have reached QuickBooks without a readable answer →
    // UNKNOWN, parked for reconciliation, never "nothing was created".
    if (b.qbBillId) {
      b.syncStatus = 'failed'; b.mayExistInQuickBooks = false;
      b.errorMessage = `Bill ${b.qbDocNumber || b.qbBillId} was created in QuickBooks but finishing the vendor bill failed: ${e.message}. Do not resend; Retry confirms the bill, or void it to correct it.`;
    } else if (e.uncertain) {
      markExternalUnknown(b, 'bill', e);
    } else {
      b.syncStatus = 'failed'; b.mayExistInQuickBooks = false; b.errorMessage = e.message;
    }
    logQbSync({ actionType: 'create_bill', relatedBatchId: b.id, relatedLoadIds: b.loadIds, responseStatus: 'error', errorMessage: b.syncStatus === EXTERNAL_UNKNOWN ? `External result unknown: ${e.message}` : e.message, statusCode: e.statusCode || 0, user });
    await saveData();
    res.status(b.syncStatus === EXTERNAL_UNKNOWN ? 502 : 500).json({ error: b.errorMessage || e.message, code: b.syncStatus === EXTERNAL_UNKNOWN ? 'external_unknown' : undefined, bill: b });
  }
});

// Retry a failed bill. When the failed send got no answer from QuickBooks the
// bill is looked up there by our document number: found → adopted, never
// re-created; not found → the bill goes back to ready and the client sends.
app.post('/api/vendor-bills/:id/retry', reqMgr, async (req, res) => {
  const b = store.vendorBills.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  if (b.syncStatus !== 'failed' && b.syncStatus !== EXTERNAL_UNKNOWN) return res.status(400).json({ error: 'Only a failed bill, or one whose QuickBooks result is unknown, can be retried' });
  const user = req.session.user.username;
  if (b.qbBillId) {
    // The bill exists; the send failed AFTER it was created. Confirm it in
    // QuickBooks and mark the vendor bill sent — never a second bill.
    const conn = store.qbConnection;
    if (!conn?.realmId || conn.status !== 'connected') return res.status(400).json({ error: `Bill ${b.qbDocNumber || b.qbBillId} exists for this vendor bill, but QuickBooks is not connected to confirm it. Reconnect QuickBooks, then retry; nothing is re-sent.` });
    let bill = null;
    try { bill = await qb.getEntity(conn, 'Bill', b.qbBillId); }
    catch (e) { await saveConnectionQuietly(); return res.status(502).json({ error: `Could not confirm bill ${b.qbDocNumber || b.qbBillId} in QuickBooks: ${e.message}. Nothing changed; retry in a moment.` }); }
    if (!bill) { await saveConnectionQuietly(); return res.status(409).json({ error: `Bill ${b.qbDocNumber || b.qbBillId} is recorded on this vendor bill but QuickBooks does not have it. Void the vendor bill (stating it was already removed in QuickBooks) and bill again.` }); }
    recordQbBill(b, bill, user);
    logQbSync({ actionType: 'recover_bill', relatedBatchId: b.id, relatedLoadIds: b.loadIds, qbEntityType: 'Bill', qbEntityId: bill.Id, requestSummary: `Confirmed bill ${bill.DocNumber || bill.Id} in QuickBooks after an interrupted finish; nothing re-created`, user });
    logAction(req.session.user, 'recovered-vendor-bill', b.id, { qbBillId: bill.Id });
    await saveData();
    return res.json({ success: true, recovered: true, bill: b });
  }
  // UNKNOWN result: Retry is a reconciliation. QuickBooks is asked for a bill
  // with our document number first; found → adopted, never re-created; not
  // found → back to ready, the client sends again with the same requestid.
  let reconciled;
  if (b.syncStatus === EXTERNAL_UNKNOWN || b.mayExistInQuickBooks) {
    const r = await reconcileExternalUnknown(b, 'bill', user);
    if (r.status) { await saveData(); return res.status(r.status).json(r.body); }
    if (r.found) {
      logAction(req.session.user, 'recovered-vendor-bill', b.id, { qbBillId: r.found.Id });
      await saveData();
      return res.json({ success: true, recovered: true, reconciled: 'found', bill: b });
    }
    reconciled = b.reconcile?.result || 'not_found';
  }
  b.syncStatus = 'ready';
  b.errorMessage = '';
  b.syncingSince = '';
  logAction(req.session.user, 'retry-vendor-bill', b.id, reconciled ? { reconciled } : {});
  await saveData();
  res.json({ success: true, reconciled, bill: b });
});

// Void a vendor bill: releases its trips so a corrected bill can be built.
// A bill that exists in QuickBooks is deleted there first (QuickBooks has no
// "void" for bills), or the operator states it was already removed by hand.
app.post('/api/vendor-bills/:id/void', reqMgr, async (req, res) => {
  const b = store.vendorBills.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  if (b.syncStatus === 'voided') return res.status(400).json({ error: 'Already voided' });
  if (b.syncStatus === 'syncing') return res.status(409).json({ error: 'This bill is being sent right now. Wait for it to finish, then void it.' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'Reason required' });
  const user = req.session.user.username;
  // UNKNOWN result: the bill may exist in QuickBooks. Void asks QuickBooks
  // first (or takes the operator's statement, on the record, that they
  // checked and found none); found → adopted and removed there below.
  if (b.syncStatus === EXTERNAL_UNKNOWN || (b.mayExistInQuickBooks && !b.qbBillId)) {
    const r = await reconcileExternalUnknown(b, 'bill', user, { operatorStatement: req.body?.confirmedNoBillInQuickBooks === true, reason });
    if (r.status) { await saveData(); return res.status(r.status).json(r.body); }
    if (r.found) { logAction(req.session.user, 'recovered-vendor-bill', b.id, { qbBillId: r.found.Id, during: 'void' }); await saveData(); }
  }
  let qbDeleted = false;
  if (b.qbBillId) {
    if (req.body?.alreadyDeletedInQuickBooks === true) {
      logQbSync({ actionType: 'delete_bill', relatedBatchId: b.id, qbEntityType: 'Bill', qbEntityId: b.qbBillId, requestSummary: `Operator states bill was removed in QuickBooks manually: ${reason}`, user });
    } else {
      const conn = store.qbConnection;
      if (!conn || conn.status !== 'connected') return res.status(409).json({ error: `QuickBooks bill ${b.qbDocNumber || b.qbBillId} exists for this vendor bill and QuickBooks is not connected. Reconnect QuickBooks so it can be removed, or remove it there yourself and void with "already removed in QuickBooks".`, qbBillId: b.qbBillId });
      try {
        await qb.deleteBill(conn, b.qbBillId);
        qbDeleted = true;
        logQbSync({ actionType: 'delete_bill', relatedBatchId: b.id, qbEntityType: 'Bill', qbEntityId: b.qbBillId, requestSummary: reason, user });
      } catch (e) {
        logQbSync({ actionType: 'delete_bill', relatedBatchId: b.id, qbEntityType: 'Bill', qbEntityId: b.qbBillId, responseStatus: 'error', errorMessage: e.message, user });
        await saveConnectionQuietly();
        return res.status(502).json({ error: `Failed to remove the bill in QuickBooks: ${e.message}. The vendor bill and its loads are unchanged.` });
      }
    }
  }
  b.syncStatus = 'voided';
  b.voidedAt = new Date().toISOString();
  b.voidedBy = user;
  b.voidReason = reason;
  claimVendorBillRefs(b, false);
  // The price this bill fixed onto trips it priced live goes with it: those
  // trips are placeholders again (priced from the list), so a corrected price
  // reaches the next bill instead of the voided bill's rate.
  let tripsUnfixed = 0;
  for (const ln of b.lineItems || []) for (const ref of ln.tripRefs || []) {
    const ld = findLoadAnywhere(ref.loadId); const t = ld && (ld.trips || []).find(x => x.tripNum === ref.tripNum);
    if (t && t.vendorRateFixedBy === b.id) { t.vendorRateIsDefault = true; t.vendorRateFixedBy = ''; t.vendorRateUnfixedBy = b.id; tripsUnfixed++; }
  }
  for (const lid of b.loadIds) { const l = findLoadAnywhere(lid); if (l && b.qbBillId && l.qbBillId === b.qbBillId) l.qbBillId = ''; }
  logAction(req.session.user, 'voided-vendor-bill', b.id, { reason, qbDeleted, manualQbDelete: req.body?.alreadyDeletedInQuickBooks === true, vendor: b.vendorName, loads: b.loadIds.length, tripsUnfixed });
  await saveData();
  res.json({ success: true, bill: b, qbDeleted });
});
// ── QB SYNC LOG ─────────────────────────────────────────────────────────────
app.get('/api/qb-sync-log', reqMgr, (req, res) => {
  const f = req.query || {};
  let items = [...(store.qbSyncLog || [])];
  if (f.status)     items = items.filter(e => e.responseStatus === f.status);
  if (f.actionType) items = items.filter(e => e.actionType === f.actionType);
  if (f.batchId)    items = items.filter(e => e.relatedBatchId === f.batchId);
  if (f.loadId)     items = items.filter(e => (e.relatedLoadIds || []).includes(f.loadId));
  items.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  // Cap to most recent 500 entries unless `limit` is set
  const limit = Math.min(parseInt(f.limit || '500', 10) || 500, 5000);
  res.json({ items: items.slice(0, limit) });
});

// ── API: MOVE LOADS TO A NEW DATE ────────────────────────────────────────────
// Body:
//   { scope: 'po' | 'remaining' | 'single', poId?, loadId?, newDate, reason }
// scope='po'        → moves all unlocked loads belonging to a PO
// scope='remaining' → moves only loads that are NOT yet completed/approved (i.e. undelivered)
// scope='single'    → moves one specific load
app.post('/api/loads/move', reqMgr, async (req, res) => {
  const { scope, poId, loadId, newDate, reason } = req.body;
  if (!newDate) return res.status(400).json({ error: 'New date is required' });
  if (!reason || !reason.trim()) return res.status(400).json({ error: 'Reason is required' });

  // Figure out which loads to move
  let toMove = [];
  if (scope === 'single') {
    if (!loadId) return res.status(400).json({ error: 'loadId required for single move' });
    const l = store.loads.find(x => x.id === loadId);
    if (!l) return res.status(404).json({ error: 'Load not found' });
    toMove = [l];
  } else if (scope === 'po' || scope === 'remaining') {
    if (!poId) return res.status(400).json({ error: 'poId required' });
    let candidates = store.loads.filter(l => l.poId === poId && !l.voided);
    if (scope === 'remaining') {
      // Only loads that haven't been delivered/approved/billed
      candidates = candidates.filter(l =>
        l.approvalStatus !== 'approved' &&
        l.approvalStatus !== 'submitted' &&
        l.billStatus !== 'billed' &&
        l.status !== 'completed'
      );
    }
    toMove = candidates;
  } else {
    return res.status(400).json({ error: 'Invalid scope' });
  }

  if (!toMove.length) return res.status(400).json({ error: 'No eligible loads to move' });

  // Locked loads (approved/billed) can't be moved — skip them
  const movable = toMove.filter(l => !l.locked);
  const skipped = toMove.length - movable.length;

  if (!movable.length) return res.status(400).json({ error: 'All eligible loads are locked (approved or billed)' });

  // The same rules as assignment: a load mid-haul does not change dates, and a
  // truck or trailer already on another driver's load on the new date is a
  // conflict — reported, and overridden only with `force` (audited).
  const conflicts = [];
  for (const l of movable) {
    const open = openTripOf(l);
    if (open) conflicts.push({ type: 'load-in-progress', loadId: l.id, message: `${l.driverName || l.truckId} is mid-haul on ${l.id} (trip ${open.tripNum} of ${l.loadsAssigned}); finish or reassign it before moving its date.` });
    assignmentConflicts({ ...l, deliveryDate: newDate }, { truckUnitId: l.truckUnitId || undefined, trailerId: l.trailerId || undefined }).forEach(c => conflicts.push(c));
  }
  if (conflicts.length && req.body.force !== true) {
    return res.status(409).json({ error: conflicts.map(c => c.message).join(' '), code: 'assignment_conflict', conflicts });
  }

  const movedAt = new Date().toISOString();
  const movedBy = req.session.user.username;

  movable.forEach(l => {
    const fromDate = l.deliveryDate;
    if (!l.originalScheduledDate) l.originalScheduledDate = fromDate;
    l.moveHistory = l.moveHistory || [];
    l.moveHistory.push({
      from:    fromDate,
      to:      newDate,
      reason:  reason.trim(),
      movedBy, movedAt, scope
    });
    l.deliveryDate = newDate;
  });

  // If we moved every load on the PO and the PO has its own deliveryDate,
  // update the PO's deliveryDate to match (keeps the PO list consistent).
  // But ONLY for scope='po' — for 'remaining' and 'single' the PO date stays the same.
  if (scope === 'po' && poId) {
    const po = store.pos.find(p => p.id === poId);
    if (po) {
      if (!po.originalDeliveryDate) po.originalDeliveryDate = po.deliveryDate;
      po.deliveryDate = newDate;
      po.poMoveHistory = po.poMoveHistory || [];
      po.poMoveHistory.push({ from: po.originalDeliveryDate, to: newDate, reason: reason.trim(), movedBy, movedAt });
      // If the PO was completed and we move it, reactivate it
      if (po.status === 'completed') po.status = 'active';
    }
  }

  // Audit log entry
  const targetPo = store.pos.find(p => p.id === poId);
  logAction(req.session.user, 'moved-loads', loadId || poId, {
    scope,
    newDate,
    reason: reason.trim(),
    poNumber:  targetPo?.poNumber || '',
    customer:  targetPo?.customer || '',
    moved:     movable.length,
    skipped,
    ...(conflicts.length ? { conflictsOverridden: conflicts.map(c => c.type) } : {}),
  });

  await saveData();
  res.json({
    success: true,
    moved: movable.length,
    skipped,
    newDate,
    loadIds: movable.map(l => l.id)
  });
});

// ── API: VENDORS & PRICING ───────────────────────────────────────────────────
// List vendors (manager only — drivers get this through /api/data as 'yards')
app.get('/api/vendors', reqMgr, (req, res) => {
  res.json({ vendors: store.vendors, vendorPrices: store.vendorPrices });
});

// Add a new vendor
// A new yard that looks like an existing one (one name inside the other, a
// distinctive word in common, or the same street address) is a POSSIBLE
// EXISTING LOCATION: said to the office, never merged, created only when the
// office says it really is another place. Two records for one yard would
// split its cost history and its Linxup mapping.
const VENDOR_GENERIC_WORDS = new Set(['yard', 'yards', 'materials', 'material', 'inc', 'llc', 'co', 'company', 'construction', 'the', 'and', 'of', 'sand', 'rock', 'gravel', 'plant', 'quarry', 'pit', 'supply', 'aggregates', 'aggregate', 'ready', 'mix', 'trucking', 'farms', 'farm', 'north', 'south', 'east', 'west']);
function vendorNameTokens(name) { return String(name || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !VENDOR_GENERIC_WORDS.has(w)); }
function vendorLookalikes(name, address, exceptId) {
  const squash = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const n = squash(name), toks = new Set(vendorNameTokens(name)), addr = squash(address);
  return (store.vendors || []).filter(v => v.id !== exceptId).filter(v => {
    const vn = squash(v.name); if (!vn) return false;
    if (vn === n || (n.length >= 4 && vn.length >= 4 && (vn.includes(n) || n.includes(vn)))) return true;
    if (vendorNameTokens(v.name).some(t => toks.has(t))) return true;
    if (addr && addr.length >= 6 && squash(v.address) === addr) return true;
    return false;
  }).map(v => ({ id: v.id, name: v.name, location: v.location || '', address: v.address || '', active: v.active !== false }));
}
app.post('/api/vendors', reqMgr, async (req, res) => {
  const { name, location, address, force } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name required' });
  const id = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || ('vendor-' + Date.now());
  if (store.vendors.find(v => v.id === id)) return res.status(400).json({ error: 'A vendor with that name already exists' });
  if (store.vendors.some(v => String(v.name || '').trim().toLowerCase() === String(name).trim().toLowerCase())) return res.status(400).json({ error: 'A vendor with that name already exists' });
  const lookalikes = vendorLookalikes(name, address);
  if (lookalikes.length && force !== true) {
    return res.status(409).json({ error: `Possible existing yard: ${lookalikes.map(v => `${v.name}${v.location ? ' (' + v.location + ')' : ''}${v.active ? '' : ' — inactive'}`).join(', ')}. Use it, or create "${String(name).trim()}" anyway as a separate yard.`, code: 'possible_duplicate', candidates: lookalikes });
  }
  const newVendor = { id, name: String(name).trim(), location: String(location || '').trim(), address: String(address || '').trim(), active: true };
  store.vendors.push(newVendor);
  store.vendorPrices[id] = [];
  logAction(req.session.user, 'created-vendor', id, { name: newVendor.name, address: newVendor.address, ...(lookalikes.length ? { lookalikesOverridden: lookalikes.map(v => v.id) } : {}) });
  await saveData();
  res.json({ success: true, vendor: newVendor });
});

// Update a vendor (rename/relocate/toggle active)
app.put('/api/vendors/:id', reqMgr, async (req, res) => {
  const v = store.vendors.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  const before = { name: v.name, location: v.location, address: v.address || '', active: v.active };
  // Every refusal before the first change.
  if (req.body.name !== undefined) {
    const nn = String(req.body.name).trim();
    if (!nn) return res.status(400).json({ error: 'Name required' });
    if (store.vendors.some(x => x.id !== v.id && String(x.name || '').trim().toLowerCase() === nn.toLowerCase())) return res.status(400).json({ error: 'Another yard already has that name' });
  }
  if (req.body.name !== undefined)     v.name = String(req.body.name).trim();
  if (req.body.location !== undefined) v.location = String(req.body.location).trim();
  if (req.body.address !== undefined)  v.address = String(req.body.address).trim();
  if (req.body.active !== undefined)   v.active = !!req.body.active;
  logAction(req.session.user, 'updated-vendor', v.id, {
    name: v.name,
    changes: Object.keys(req.body),
    before,
  });
  await saveData();
  res.json({ success: true, vendor: v });
});

// Delete a vendor (only if no active loads reference it)
app.delete('/api/vendors/:id', reqMgr, async (req, res) => {
  const id = req.params.id;
  const idx = store.vendors.findIndex(v => v.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  // Refuse if any load (live or archived) plans or hauled from this yard, or a
  // vendor bill names it: deleting it would drop real cost from every screen.
  const inUse = allLoadsWithArchive().some(l => !l.voided && (l.vendorId === id || (l.trips || []).some(t => t.actualYardId === id)))
    || [...store.pos, ...(store.archive || []).flatMap(b => b.pos || [])].some(p => p.plannedVendorId === id)
    || (store.vendorBills || []).some(b => b.vendorId === id && b.syncStatus !== 'voided');
  if (inUse) return res.status(400).json({ error: 'Cannot delete — loads were planned or hauled from this yard, or a vendor bill names it. Mark it inactive instead.' });
  const deleted = store.vendors[idx];
  store.vendors.splice(idx, 1);
  delete store.vendorPrices[id];
  logAction(req.session.user, 'deleted-vendor', id, { name: deleted.name });
  await saveData();
  res.json({ success: true });
});

// Add a material price to a vendor
app.post('/api/vendors/:id/prices', reqMgr, async (req, res) => {
  const v = store.vendors.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: 'Vendor not found' });
  const { material, unit, price, notes } = req.body;
  if (!material || !material.trim()) return res.status(400).json({ error: 'Material required' });
  if (price === undefined || !priceOk(price)) return res.status(400).json({ error: 'Price must be a number of 0 or more' });
  if (!store.vendorPrices[v.id]) store.vendorPrices[v.id] = [];
  // Prevent dupes (same material+unit on the same vendor)
  if (store.vendorPrices[v.id].some(p => p.material === material.trim() && (p.unit || '') === (unit || ''))) {
    return res.status(400).json({ error: 'That material already exists for this vendor' });
  }
  const newPrice = {
    id: genId('price', id => (store.vendorPrices[v.id] || []).some(p => p.id === id)),
    material: material.trim(),
    unit: (unit || '').trim(),
    price: Number(price) || 0,
    active: true,
    notes: (notes || '').trim(),
  };
  store.vendorPrices[v.id].push(newPrice);
  logAction(req.session.user, 'added-price', v.id + ':' + newPrice.id, {
    vendorName: v.name,
    material:   newPrice.material,
    unit:       newPrice.unit,
    price:      newPrice.price,
  });
  await saveData();
  res.json({ success: true, price: newPrice });
});

// Update a price row
app.put('/api/vendors/:id/prices/:priceId', reqMgr, async (req, res) => {
  const list = store.vendorPrices[req.params.id];
  if (!list) return res.status(404).json({ error: 'Vendor not found' });
  const p = list.find(x => x.id === req.params.priceId);
  if (!p) return res.status(404).json({ error: 'Price not found' });
  const v = store.vendors.find(x => x.id === req.params.id);
  const before = { material: p.material, unit: p.unit, price: p.price, active: p.active };
  if (!priceOk(req.body.price)) return res.status(400).json({ error: 'Price must be a number of 0 or more' });
  if (req.body.material !== undefined) p.material = String(req.body.material).trim();
  if (req.body.unit !== undefined)     p.unit     = String(req.body.unit).trim();
  if (req.body.price !== undefined)    p.price    = Number(req.body.price) || 0;
  if (req.body.active !== undefined)   p.active   = !!req.body.active;
  if (req.body.notes !== undefined)    p.notes    = String(req.body.notes).trim();
  // Only log price-edits if price actually changed (not on every blur from inline editing)
  const priceChanged = req.body.price !== undefined && Number(req.body.price) !== before.price;
  const rowChanged = p.material !== before.material || p.unit !== before.unit;
  if (priceChanged || rowChanged || req.body.active !== undefined) {
    logAction(req.session.user, 'edited-price', req.params.id + ':' + p.id, {
      vendorName: v?.name || req.params.id,
      material:   p.material,
      unit:       p.unit,
      before:     { price: before.price, active: before.active, material: before.material, unit: before.unit },
      after:      { price: p.price, active: p.active, material: p.material, unit: p.unit },
    });
  }
  await saveData();
  res.json({ success: true, price: p });
});

// Delete a price row
app.delete('/api/vendors/:id/prices/:priceId', reqMgr, async (req, res) => {
  const list = store.vendorPrices[req.params.id];
  if (!list) return res.status(404).json({ error: 'Vendor not found' });
  const idx = list.findIndex(x => x.id === req.params.priceId);
  if (idx === -1) return res.status(404).json({ error: 'Price not found' });
  const deleted = list[idx];
  const v = store.vendors.find(x => x.id === req.params.id);
  list.splice(idx, 1);
  logAction(req.session.user, 'deleted-price', req.params.id + ':' + deleted.id, {
    vendorName: v?.name || req.params.id,
    material:   deleted.material,
    price:      deleted.price,
  });
  await saveData();
  res.json({ success: true });
});

// ── API: AUDIT LOG ───────────────────────────────────────────────────────────
// Filterable: ?user=manager&action=approved-load&since=2026-04-01&until=2026-04-30&limit=200
app.get('/api/audit-log', reqMgr, (req, res) => {
  const { user, action, since, until } = req.query;
  const limit = Math.min(Number(req.query.limit) || 500, 2000);

  let entries = (store.auditLog || []).slice();  // newest last in storage; we'll reverse for display

  if (user)   entries = entries.filter(e => e.user === user);
  if (action) entries = entries.filter(e => e.action === action);
  if (since)  entries = entries.filter(e => e.at >= since);
  if (until)  entries = entries.filter(e => e.at <= (until + 'T23:59:59'));

  // Newest first for display
  entries.reverse();
  const total = entries.length;
  entries = entries.slice(0, limit);

  // Distinct lists for filter dropdowns — show displayName, send username back as filter value
  const userMap = {};
  (store.auditLog || []).forEach(e => {
    if (e.user && !userMap[e.user]) userMap[e.user] = e.displayName || e.user;
  });
  const allUsers = Object.entries(userMap)
    .map(([username, displayName]) => ({ username, displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const allActions = [...new Set((store.auditLog || []).map(e => e.action))].sort();

  res.json({ entries, total, allUsers, allActions });
});

// ── API: FLEET (Drivers + Trucks admin) ──────────────────────────────────────
// Drivers live in the `users` table (companies/users seeded in initPg).
// Trucks live in the JSON store. Both share an id (the driver's username) so
// existing loads and history stay valid when drivers/trucks are renamed.

// Helper: list all driver-role users for the active company. Falls back to
// the legacy hardcoded USERS map when the DB isn't reachable so the dispatch
// board never goes blank.
// GET /api/fleet — office only. Vehicles + the driver roster with login state.
app.get('/api/fleet', reqMgr, async (req, res) => {
  res.json({ trucks: store.trucks || [], trailers: store.trailers || [], drivers: await fleetDrivers(), truckStatuses: TRUCK_STATUSES, trailerStatuses: TRAILER_STATUSES, driverStatuses: DRIVER_STATUSES,
    linxup: { enabled: linxupMirrorUsable(), webhookEnabled: linxup.enabled, apiConfigured: linxupApi.configured, inventory: linxupInventoryCounts(), trackers: linxup.listTrackers(), persons: linxup.listPersons() } });
});

// Link a VBT truck to a Linxup tracker by id. The tracker's IMEI and VIN are
// remembered so a later Device Update that contradicts them is flagged, not
// silently accepted. One tracker links to one truck.
app.put('/api/fleet/trucks/:id/linxup', reqMgr, async (req, res) => {
  const t = (store.trucks || []).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Truck not found' });
  const trackerId = req.body?.trackerId == null || req.body.trackerId === '' ? null : Number(req.body.trackerId);
  const before = t.linxup ? { ...t.linxup } : null;
  if (trackerId == null) {
    delete t.linxup;
  } else {
    if (!Number.isFinite(trackerId)) return res.status(400).json({ error: 'trackerId must be a number' });
    const other = (store.trucks || []).find(x => x.id !== t.id && x.linxup && Number(x.linxup.trackerId) === trackerId);
    if (other) return res.status(409).json({ error: `That tracker is already linked to ${other.truckNum}. Unlink it there first.` });
    const tr = linxup.tracker(trackerId);
    t.linxup = { trackerId, name: tr ? tr.name : null, deviceNumber: tr ? tr.deviceNumber : null, deviceSerialNumber: tr ? tr.deviceSerialNumber : null, vin: tr ? tr.vin : null,
      linkedAt: new Date().toISOString(), linkedBy: req.session.user.username, seen: !!tr, matchSource: 'manual' };
  }
  logAction(req.session.user, trackerId == null ? 'unlinked-tracker' : 'linked-tracker', t.id, { truckNum: t.truckNum, before, after: t.linxup || null });
  await saveData();
  res.json({ success: true, truck: t });
});

// ── Trailers CRUD — independent of trucks ──
app.post('/api/fleet/trailers', reqMgr, async (req, res) => {
  const { number, type, status, defaultTruckId, notes } = req.body || {};
  const num = String(number || '').trim();
  if (!num) return res.status(400).json({ error: 'Trailer number is required' });
  if ((store.trailers || []).some(t => String(t.number).toLowerCase() === num.toLowerCase())) {
    return res.status(400).json({ error: 'A trailer with that number already exists' });
  }
  if (defaultTruckId && !(store.trucks || []).some(t => t.id === defaultTruckId)) return res.status(400).json({ error: 'Unknown truck' });
  const trailer = {
    id: uniqueSlugId('trailer', num, id => (store.trailers || []).some(t => t.id === id)),
    number: num,
    type: String(type || '').trim(),
    status: TRAILER_STATUSES.includes(status) ? status : 'available',
    defaultTruckId: defaultTruckId || null,   // pre-fill only; never a rule
    notes: String(notes || '').trim(),
    active: true,
  };
  store.trailers.push(trailer);
  logAction(req.session.user, 'added-trailer', trailer.id, { number: trailer.number });
  await saveData();
  res.json({ success: true, trailer });
});

app.put('/api/fleet/trailers/:id', reqMgr, async (req, res) => {
  const t = (store.trailers || []).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Trailer not found' });
  const before = { ...t };
  const b = req.body || {};
  // Every refusal before the first change: a 400 must not leave the number or type edited.
  const num = b.number !== undefined && String(b.number).trim() ? String(b.number).trim() : null;
  if (num && (store.trailers || []).some(x => x.id !== t.id && String(x.number).toLowerCase() === num.toLowerCase())) return res.status(400).json({ error: 'A trailer with that number already exists' });
  if (b.status !== undefined && !TRAILER_STATUSES.includes(b.status)) return res.status(400).json({ error: `Status must be one of: ${TRAILER_STATUSES.join(', ')}` });
  if (b.defaultTruckId !== undefined && b.defaultTruckId && !(store.trucks || []).some(x => x.id === b.defaultTruckId)) return res.status(400).json({ error: 'Unknown truck' });
  if (num) t.number = num;
  if (b.type !== undefined) t.type = String(b.type || '').trim();
  if (b.status !== undefined) t.status = b.status;
  if (b.defaultTruckId !== undefined) t.defaultTruckId = b.defaultTruckId || null;
  if (b.notes !== undefined) t.notes = String(b.notes || '').trim();
  if (b.active !== undefined) t.active = !!b.active;
  logAction(req.session.user, 'updated-trailer', t.id, { number: t.number, before, after: { ...t } });
  await saveData();
  res.json({ success: true, trailer: t });
});

app.delete('/api/fleet/trailers/:id', reqMgr, async (req, res) => {
  const t = (store.trailers || []).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Trailer not found' });
  if (allLoadsWithArchive().some(l => l.trailerId === t.id)) {
    t.active = false;
    logAction(req.session.user, 'deactivated-trailer', t.id, { number: t.number, reason: 'has load history' });
    await saveData();
    return res.json({ success: true, deactivated: true, message: 'Trailer has delivery history — deactivated instead of deleted.' });
  }
  store.trailers = store.trailers.filter(x => x.id !== t.id);
  logAction(req.session.user, 'deleted-trailer', t.id, { number: t.number });
  await saveData();
  res.json({ success: true, deactivated: false });
});

// ── Drivers CRUD — roster first, login second ──
// Creating a driver here makes them dispatchable immediately (roster) and
// able to log in (users table, when Postgres is available).
app.post('/api/drivers', reqMgr, async (req, res) => {
  const { username, password, displayName } = req.body || {};
  const defaultTruckId = req.body?.defaultTruckId ?? req.body?.truckId ?? '';
  const uname = String(username || '').toLowerCase().trim();
  if (!uname || !/^[a-z0-9_.-]+$/.test(uname)) {
    return res.status(400).json({ error: 'username must be lowercase letters/numbers/_.-' });
  }
  if (rosterDriver(uname)) return res.status(409).json({ error: 'A driver with that username already exists' });
  if (defaultTruckId && !(store.trucks || []).some(t => t.id === defaultTruckId)) {
    return res.status(400).json({ error: 'Unknown truck for default truck' });
  }
  const dName = String(displayName || '').trim() || (uname.charAt(0).toUpperCase() + uname.slice(1));
  let loginCreated = false;
  if (pg) {
    if (!password || String(password).length < 4) return res.status(400).json({ error: 'password must be at least 4 characters' });
    try {
      const existing = await pg.query('SELECT 1 FROM users WHERE company_id=$1 AND username=$2', [DEFAULT_COMPANY_ID, uname]);
      if (existing.rows.length) return res.status(409).json({ error: 'username already exists' });
      await pg.query(
        `INSERT INTO users (id, company_id, username, password, role, truck_id, display_name, active, must_change)
         VALUES ($1, $2, $3, $4, 'driver', $5, $6, true, true)`,
        [`user-${DEFAULT_COMPANY_ID}-${uname}`, DEFAULT_COMPANY_ID, uname, hashPassword(password), uname, dName]
      );
      loginCreated = true;
    } catch (e) {
      console.error('[POST /api/drivers]', e.message);
      return res.status(500).json({ error: 'Could not create the login: ' + e.message });
    }
  } else if (password && String(password).length >= 4) {
    // File mode (no Postgres, never production): the login lives in the store.
    if (!store.fileLogins) store.fileLogins = {};
    store.fileLogins[uname] = { password: hashPassword(String(password)), mustChange: true, createdAt: new Date().toISOString() };
    loginCreated = true;
  }
  upsertRosterDriver({ id: uname, name: dName, defaultTruckId: defaultTruckId || null, active: true });
  logAction(req.session.user, 'created-driver', uname, { displayName: dName, defaultTruckId: defaultTruckId || null, loginCreated });
  try { await saveData(); } catch (e) {
    // The roster rolled back with the store; the login row must not outlive
    // it, or the driver can never be added again ("username already exists").
    if (loginCreated && pg) await pg.query('DELETE FROM users WHERE company_id=$1 AND username=$2', [DEFAULT_COMPANY_ID, uname]).catch(err => console.error('[POST /api/drivers] could not remove the login after a failed save:', err.message));
    throw e;
  }
  res.json({ ok: true, loginCreated, drivers: await fleetDrivers(), roster: driverRoster() });
});

app.put('/api/drivers/:username', reqMgr, async (req, res) => {
  const uname = String(req.params.username || '').toLowerCase();
  const d = rosterDriver(uname);
  if (!d) return res.status(404).json({ error: 'driver not found' });
  const b = req.body || {};
  const defaultTruckId = b.defaultTruckId ?? b.truckId;
  if (defaultTruckId && !(store.trucks || []).some(t => t.id === defaultTruckId)) {
    return res.status(400).json({ error: 'Unknown truck for default truck' });
  }
  if (b.status !== undefined && !DRIVER_STATUSES.includes(b.status)) {
    return res.status(400).json({ error: `Status must be one of: ${DRIVER_STATUSES.join(', ')}` });
  }
  if (b.linxupPersonId !== undefined && b.linxupPersonId !== null && b.linxupPersonId !== '' && !Number.isFinite(Number(b.linxupPersonId))) return res.status(400).json({ error: 'linxupPersonId must be a number' });
  // The login row first, the roster after: a login write that fails answers
  // 500 with the roster unchanged (the roster change would otherwise ride
  // along with the next unrelated save).
  if (pg) {
    const sets = []; const vals = []; let i = 1;
    if (b.displayName !== undefined) { sets.push(`display_name = $${i++}`); vals.push(String(b.displayName).trim()); }
    if (b.active !== undefined)      { sets.push(`active = $${i++}`); vals.push(!!b.active); }
    if (b.password !== undefined && String(b.password).length >= 4) { sets.push(`password = $${i++}`); vals.push(hashPassword(String(b.password))); sets.push('must_change = true'); }   // the office knows it: temporary
    // truck_id is the driver's roster id, never a vehicle.
    sets.push(`truck_id = $${i++}`); vals.push(uname);
    vals.push(DEFAULT_COMPANY_ID, uname);
    try {
      await pg.query(`UPDATE users SET ${sets.join(', ')} WHERE company_id = $${i++} AND username = $${i++}`, vals);
    } catch (e) {
      console.error('[PUT /api/drivers]', e.message);
      return res.status(500).json({ error: 'The login could not be updated; nothing changed: ' + e.message });
    }
  } else if (b.password !== undefined && String(b.password).length >= 4) {
    if (!store.fileLogins) store.fileLogins = {};
    store.fileLogins[uname] = { ...(store.fileLogins[uname] || {}), password: hashPassword(String(b.password)), mustChange: true, ...(USERS[uname] ? { selfChanged: true } : {}) };
  }
  upsertRosterDriver({ id: uname, name: b.displayName ?? b.name, defaultTruckId, active: b.active, status: b.status, phone: b.phone, notes: b.notes, linxupPersonId: b.linxupPersonId });
  logAction(req.session.user, 'updated-driver', uname, { fields: Object.keys(b) });
  await saveData();
  // A new password or a disabled driver ends the phone's session now, not
  // when its seven-day cookie runs out.
  const passwordSet = b.password !== undefined && String(b.password).length >= 4;
  if (passwordSet || b.active === false) await revokeUserSessions(uname);
  if (passwordSet) { if (isPublishedPassword(b.password)) accountsOnDefaultPassword.add(uname); else accountsOnDefaultPassword.delete(uname); }
  res.json({ ok: true, drivers: await fleetDrivers(), roster: driverRoster() });
});

// Disable by default so historical loads keep their driver. ?hard=1 removes
// a driver with no load history at all.
app.delete('/api/drivers/:username', reqMgr, async (req, res) => {
  const uname = String(req.params.username || '').toLowerCase();
  const d = rosterDriver(uname);
  if (!d) return res.status(404).json({ error: 'driver not found' });
  const inUse = store.loads.some(l => l.truckId === uname);
  if (req.query.hard === '1') {
    if (inUse) return res.status(409).json({ error: 'driver has loads — disable instead of deleting' });
    store.drivers = store.drivers.filter(x => x.id !== uname);
    if (pg) await pg.query('DELETE FROM users WHERE company_id=$1 AND username=$2', [DEFAULT_COMPANY_ID, uname]).catch(e => console.error('[DELETE /api/drivers]', e.message));
    logAction(req.session.user, 'deleted-driver', uname, {});
  } else {
    d.active = false;
    if (pg) await pg.query('UPDATE users SET active=false WHERE company_id=$1 AND username=$2', [DEFAULT_COMPANY_ID, uname]).catch(e => console.error('[DELETE /api/drivers]', e.message));
    logAction(req.session.user, 'disabled-driver', uname, {});
  }
  await saveData();
  await revokeUserSessions(uname);
  accountsOnDefaultPassword.delete(uname);
  res.json({ ok: true, drivers: await fleetDrivers(), roster: driverRoster() });
});

// ── API: CUSTOMER MASTER ────────────────────────────────────────────────────
// The Customer Master is the canonical list of customers used as a dropdown
// when creating POs. This prevents typos that fragment a single real customer
// into multiple billing/pricing/report entries (e.g. "ABC Concrete" vs
// "A.B.C Concrete" vs "ABC Conrete"). On first deploy normalizeStore()
// backfills the master from distinct customer names already used on POs.
//
// Note: Customer pricing in store.customerPrices is still keyed by
// customerKey(name). That stays the same — the dropdown just enforces a
// consistent name spelling so no two records collide.

app.get('/api/customers', reqMgr, (req, res) => {
  const customers = (store.customers || []).slice().sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''))
  );
  // Annotate each with usage stats so the admin UI can show "5 POs · 2 prices"
  const annotated = customers.map(c => {
    const lc = String(c.name || '').toLowerCase().trim();
    const poCount = store.pos.filter(p => String(p.customer || '').toLowerCase().trim() === lc).length;
    const priceCount = (store.customerPrices?.[lc] || []).length;
    return { ...c, poCount, priceCount };
  });
  res.json({ customers: annotated });
});


app.post('/api/customers', reqMgr, async (req, res) => {
  const { name, code, address, city, phone, email, notes, billingBasis } = req.body;
  const trimmed = String(name || '').trim();
  if (!trimmed) return res.status(400).json({ error: 'Customer name required' });
  if (billingBasis !== undefined && !BILLING_BASES.includes(billingBasis)) return res.status(400).json({ error: 'billingBasis must be "planned", "actual" or "contract"' });
  if (billingBasis === 'contract' && String(req.body.billingBasisNote || '').trim().length < 3) return res.status(400).json({ error: 'Say what the contract bills on (billingBasisNote)' });
  // Reject duplicates (case-insensitive). This is the whole point of the master.
  const lc = trimmed.toLowerCase();
  if ((store.customers || []).some(c => String(c.name || '').toLowerCase().trim() === lc)) {
    return res.status(400).json({ error: 'A customer with that name already exists' });
  }
  const newCust = {
    id: genId('cust', id => (store.customers || []).some(c => c.id === id)),
    name: trimmed,
    code:    String(code    || '').trim(),
    address: String(address || '').trim(),
    city:    String(city    || '').trim(),
    phone:   String(phone   || '').trim(),
    email:   String(email   || '').trim(),
    notes:   String(notes   || '').trim(),
    // planned = quantity-per-load rule (25 t); actual = confirmed ticket tons
    billingBasis: billingBasis || 'planned',
    // Set only when a person chose it; without these the basis reads as assumed.
    ...(billingBasis ? { billingBasisSetAt: new Date().toISOString(), billingBasisSetBy: req.session.user.displayName || req.session.user.username, billingBasisNote: String(req.body.billingBasisNote || '').trim() } : {}),
    active:  true,
    createdAt: new Date().toISOString(),
  };
  store.customers.push(newCust);
  logAction(req.session.user, 'created-customer', newCust.id, { name: newCust.name });
  await saveData();
  res.json({ success: true, customer: newCust });
});

app.put('/api/customers/:id', reqMgr, async (req, res) => {
  const c = (store.customers || []).find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'Customer not found' });
  const oldName = c.name;
  const newName = req.body.name !== undefined ? String(req.body.name).trim() : c.name;
  // If the name is being changed, refuse if the new name collides with another customer
  if (newName.toLowerCase() !== c.name.toLowerCase()) {
    if ((store.customers || []).some(x => x.id !== c.id && String(x.name || '').toLowerCase().trim() === newName.toLowerCase())) {
      return res.status(400).json({ error: 'Another customer already has that name' });
    }
    if (!newName) return res.status(400).json({ error: 'Customer name required' });
  }
  // Every refusal comes before the first change: a 400 here must not leave
  // the master renamed while its POs and prices still carry the old name.
  if (req.body.billingBasis !== undefined && !BILLING_BASES.includes(req.body.billingBasis)) return res.status(400).json({ error: 'billingBasis must be "planned", "actual" or "contract"' });
  if (req.body.billingBasis === 'contract' && String(req.body.billingBasisNote ?? c.billingBasisNote ?? '').trim().length < 3) return res.status(400).json({ error: 'Say what the contract bills on (billingBasisNote)' });
  // Apply changes
  c.name = newName;
  if (req.body.code    !== undefined) c.code    = String(req.body.code    || '').trim();
  if (req.body.address !== undefined) c.address = String(req.body.address || '').trim();
  if (req.body.city    !== undefined) c.city    = String(req.body.city    || '').trim();
  if (req.body.phone   !== undefined) c.phone   = String(req.body.phone   || '').trim();
  if (req.body.email   !== undefined) c.email   = String(req.body.email   || '').trim();
  if (req.body.notes   !== undefined) c.notes   = String(req.body.notes   || '').trim();
  if (req.body.active  !== undefined) c.active  = !!req.body.active;
  if (req.body.billingBasis !== undefined) {
    if (req.body.billingBasis !== (c.billingBasis || 'planned')) {
      logAction(req.session.user, 'changed-billing-basis', c.id, { customer: c.name, from: c.billingBasis || 'planned', to: req.body.billingBasis });
    } else if (!c.billingBasisSetAt) {
      logAction(req.session.user, 'confirmed-billing-basis', c.id, { customer: c.name, basis: req.body.billingBasis });
    }
    c.billingBasis = req.body.billingBasis;
    c.billingBasisSetAt = new Date().toISOString(); c.billingBasisSetBy = req.session.user.displayName || req.session.user.username;
    if (req.body.billingBasisNote !== undefined) c.billingBasisNote = String(req.body.billingBasisNote || '').trim();
  }
  // If the name changed, propagate to existing POs and re-key any pricing.
  // POs store the customer NAME (so all the existing pricing/billing/reports
  // code works unchanged), and pricing tables key by lowercased name. So a
  // rename has to update both: rewrite po.customer on every PO, and re-key
  // store.customerPrices.
  if (newName !== oldName) {
    let renamed = 0;
    store.pos.forEach(p => {
      if (String(p.customer || '').toLowerCase().trim() === oldName.toLowerCase().trim()) {
        p.customer = newName;
        if (p.job === oldName) p.job = newName;
        renamed++;
      }
    });
    // Loads cache the customer via po.customer at render time, but archives
    // store snapshots. Update those too for consistency.
    (store.archive || []).forEach(b => {
      (b.pos || []).forEach(p => {
        if (String(p.customer || '').toLowerCase().trim() === oldName.toLowerCase().trim()) {
          p.customer = newName;
          if (p.job === oldName) p.job = newName;
        }
      });
    });
    // Re-key customerPrices
    const oldKey = oldName.toLowerCase().trim();
    const newKey = newName.toLowerCase().trim();
    if (oldKey !== newKey && store.customerPrices?.[oldKey]) {
      store.customerPrices[newKey] = (store.customerPrices[newKey] || []).concat(store.customerPrices[oldKey]);
      delete store.customerPrices[oldKey];
    }
    logAction(req.session.user, 'renamed-customer', c.id, { from: oldName, to: newName, posUpdated: renamed });
  } else {
    logAction(req.session.user, 'updated-customer', c.id, { name: c.name, changes: Object.keys(req.body) });
  }
  await saveData();
  res.json({ success: true, customer: c });
});

app.delete('/api/customers/:id', reqMgr, async (req, res) => {
  const idx = (store.customers || []).findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Customer not found' });
  const c = store.customers[idx];
  // Refuse if this customer is referenced by any non-archived POs.
  const lc = String(c.name || '').toLowerCase().trim();
  const linkedPos = store.pos.filter(p => String(p.customer || '').toLowerCase().trim() === lc).length;
  if (linkedPos > 0) {
    return res.status(403).json({ error: `Cannot delete — ${linkedPos} active PO${linkedPos===1?'':'s'} reference this customer. Mark inactive instead.` });
  }
  store.customers.splice(idx, 1);
  // Drop pricing rows tied to this customer
  if (store.customerPrices?.[lc]) delete store.customerPrices[lc];
  logAction(req.session.user, 'deleted-customer', c.id, { name: c.name });
  await saveData();
  res.json({ success: true });
});

// ── API: CUSTOMER PRICING ────────────────────────────────────────────────────
// Get all customer prices (manager+admin)
app.get('/api/customer-prices', reqMgr, (req, res) => {
  // Build a sorted list of customers with their price arrays
  const customers = Object.entries(store.customerPrices || {})
    .map(([key, prices]) => {
      // Find display name (capitalized) from existing POs that match this customer key
      const samplePo = store.pos.find(p => customerKey(p.customer) === key);
      const displayName = samplePo?.customer || key;
      return { key, displayName, prices };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  // Also list customers from existing POs that don't yet have prices set (for the dropdown)
  const allPoCustomers = [...new Set(store.pos.map(p => p.customer).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  res.json({ customers, allPoCustomers, defaultRates: store.defaultRates });
});

// Add a customer price row
app.post('/api/customer-prices', reqMgr, async (req, res) => {
  const { customer, material, unit, price, notes } = req.body;
  if (!customer || !customer.trim()) return res.status(400).json({ error: 'Customer name required' });
  if (!material || !material.trim()) return res.status(400).json({ error: 'Material required' });
  if (price === undefined || !priceOk(price)) return res.status(400).json({ error: 'Price must be a number of 0 or more' });

  const key = customerKey(customer);
  if (!Array.isArray(store.customerPrices[key])) store.customerPrices[key] = [];

  // Reject duplicates (same material+unit on same customer)
  if (store.customerPrices[key].some(p => p.material === material.trim() && (p.unit || '') === (unit || ''))) {
    return res.status(400).json({ error: 'That material already has a price for this customer' });
  }
  const newPrice = {
    id: genId('cprice', id => (store.customerPrices[key] || []).some(p => p.id === id)),
    material: material.trim(),
    unit: (unit || 'ton').trim(),
    price: Number(price) || 0,
    active: true,
    notes: (notes || '').trim(),
  };
  store.customerPrices[key].push(newPrice);
  logAction(req.session.user, 'added-customer-price', key + ':' + newPrice.id, {
    customer: customer.trim(), material: newPrice.material, unit: newPrice.unit, price: newPrice.price,
  });
  await saveData();
  res.json({ success: true, price: newPrice, customer: customer.trim() });
});

// Update a customer price row
app.put('/api/customer-prices/:customerKey/:priceId', reqMgr, async (req, res) => {
  const list = store.customerPrices[req.params.customerKey];
  if (!list) return res.status(404).json({ error: 'Customer not found' });
  const p = list.find(x => x.id === req.params.priceId);
  if (!p) return res.status(404).json({ error: 'Price not found' });

  const before = { material: p.material, unit: p.unit, price: p.price, active: p.active };
  if (!priceOk(req.body.price)) return res.status(400).json({ error: 'Price must be a number of 0 or more' });
  if (req.body.material !== undefined) p.material = String(req.body.material).trim();
  if (req.body.unit !== undefined)     p.unit     = String(req.body.unit).trim();
  if (req.body.price !== undefined)    p.price    = Number(req.body.price) || 0;
  if (req.body.active !== undefined)   p.active   = !!req.body.active;
  if (req.body.notes !== undefined)    p.notes    = String(req.body.notes).trim();

  const priceChanged = req.body.price !== undefined && Number(req.body.price) !== before.price;
  if (priceChanged || req.body.active !== undefined) {
    logAction(req.session.user, 'edited-customer-price', req.params.customerKey + ':' + p.id, {
      customerKey: req.params.customerKey, material: p.material,
      before: { price: before.price, active: before.active },
      after:  { price: p.price, active: p.active },
    });
  }
  await saveData();
  res.json({ success: true, price: p });
});

// Delete a customer price row
app.delete('/api/customer-prices/:customerKey/:priceId', reqMgr, async (req, res) => {
  const list = store.customerPrices[req.params.customerKey];
  if (!list) return res.status(404).json({ error: 'Customer not found' });
  const idx = list.findIndex(x => x.id === req.params.priceId);
  if (idx === -1) return res.status(404).json({ error: 'Price not found' });
  const deleted = list[idx];
  list.splice(idx, 1);
  // Clean up empty customer entry
  if (list.length === 0) delete store.customerPrices[req.params.customerKey];
  logAction(req.session.user, 'deleted-customer-price', req.params.customerKey + ':' + deleted.id, {
    customerKey: req.params.customerKey, material: deleted.material, price: deleted.price,
  });
  await saveData();
  res.json({ success: true });
});

// ── API: DEFAULT RATES (admin-only) ─────────────────────────────────────────
// ── PRICE HISTORY (read-only) ────────────────────────────────────────────────
// What VBT actually paid a yard, or billed a customer, for a material: read
// from the vendor bills and the invoice batches that were SENT (voided and
// unsent documents are not history; default-rate lines are estimates, not
// prices). A suggestion for the price forms — never a price source, never
// applied on its own.
app.get('/api/price-history', reqMgr, (req, res) => {
  const side = req.query.side === 'customer' ? 'customer' : 'vendor';
  const material = String(req.query.material || '').trim().toLowerCase();
  const unit = req.query.unit ? unitKey(req.query.unit) : null;
  if (!material) return res.status(400).json({ error: 'material required' });
  const rows = [];
  if (side === 'vendor') {
    const vendorId = String(req.query.vendorId || '');
    if (!vendorId) return res.status(400).json({ error: 'vendorId required' });
    for (const b of store.vendorBills || []) {
      if (b.vendorId !== vendorId || b.syncStatus !== 'sent') continue;
      for (const ln of [...(b.lineItems || [])].reverse()) {   // within one bill the later line is the later haul
        if (String(ln.material || '').trim().toLowerCase() !== material || ln.isDefault || ln.unconfigured) continue;
        if (unit && unitKey(ln.unit || 'ton') !== unit) continue;
        rows.push({ rate: Number(ln.rate), unit: unitKey(ln.unit || 'ton'), loads: ln.loads, amount: ln.amount, date: String(b.sentAt || b.createdAt || '').slice(0, 10), hauled: b.deliveryEnd || b.deliveryStart || '', docId: b.id, kind: 'vendor bill', party: b.vendorName });
      }
    }
  } else {
    const ck = customerKey(req.query.customer || '');
    if (!ck) return res.status(400).json({ error: 'customer required' });
    for (const b of store.billingBatches || []) {
      if (customerKey(b.customer) !== ck || b.syncStatus !== 'sent_to_quickbooks') continue;
      for (const ln of [...(b.lineItems || [])].reverse()) {
        const mat = String(ln.material || String(ln.description || '').split(' — ')[0] || '').trim().toLowerCase();
        if (mat !== material || ln.rateIsDefault || ln.rate == null) continue;
        if (unit && unitKey(ln.unit || 'ton') !== unit) continue;
        rows.push({ rate: Number(ln.rate), unit: unitKey(ln.unit || 'ton'), loads: ln.loads, amount: ln.amount, date: String(b.sentAt || b.sentToQuickBooksAt || b.createdAt || '').slice(0, 10), hauled: b.deliveryEnd || b.deliveryStart || '', docId: b.id, kind: 'invoice', party: b.customer });
      }
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date) || String(b.docId).localeCompare(String(a.docId)));
  res.json({ side, material: req.query.material, unit, last: rows[0] || null, history: rows.slice(0, 12), count: rows.length });
});

app.get('/api/default-rates', reqMgr, (req, res) => {
  res.json({ defaultRates: store.defaultRates, materials: MATERIALS });
});

app.put('/api/default-rates', reqAdmin, async (req, res) => {
  const { side, material, unit, price } = req.body;  // side: 'customer' | 'vendor'
  if (!['customer', 'vendor'].includes(side)) return res.status(400).json({ error: 'Invalid side' });
  if (!material) return res.status(400).json({ error: 'Material required' });
  if (price === undefined || !priceOk(price)) return res.status(400).json({ error: 'Price must be a number of 0 or more' });
  if (!store.defaultRates[side]) store.defaultRates[side] = {};
  const before = store.defaultRates[side][material] ? { ...store.defaultRates[side][material] } : null;
  store.defaultRates[side][material] = {
    unit: (unit || 'ton').trim(),
    price: Number(price) || 0,
  };
  logAction(req.session.user, 'edited-default-rate', side + ':' + material, {
    side, material, before, after: store.defaultRates[side][material],
  });
  await saveData();
  res.json({ success: true, defaultRates: store.defaultRates });
});

// ── API: PRICING PREVIEW (for PO modal — show rate before saving) ────────────
// GET /api/pricing-preview?customer=Wilson%20Homes&material=3/4%20Rock&vendorId=vulcan
app.get('/api/pricing-preview', reqMgr, (req, res) => {
  const { customer, material, vendorId } = req.query;
  if (!customer || !material) return res.status(400).json({ error: 'customer and material required' });

  const cust = resolveCustomerRate(customer, material);
  const vend = resolveVendorRate(vendorId || '', material);

  // Same engine as billing and profitability, for exactly one load. A unit
  // that cannot be priced yet comes back as null with the reason — never $0.
  const revD  = computeAmount(cust.price, cust.unit, 1, material, null, {});
  const costD = computeAmount(vend.price, vend.unit, 1, material, null, {});
  const revPerLoad  = revD.amount;
  const costPerLoad = costD.amount;
  const marginPerLoad = (revPerLoad == null || costPerLoad == null) ? null : revPerLoad - costPerLoad;

  res.json({
    customer: { rate: cust.price, unit: cust.unit, isDefault: cust.isDefault, perLoad: revPerLoad, unconfigured: revD.unconfigured, reason: revD.reason, qtyPerLoad: revD.qtyPerLoad },
    vendor:   { rate: vend.price, unit: vend.unit, isDefault: vend.isDefault, isInternal: vend.isInternal || false, perLoad: costPerLoad, unconfigured: costD.unconfigured, reason: costD.reason, qtyPerLoad: costD.qtyPerLoad },
    margin:   { perLoad: marginPerLoad, percent: (marginPerLoad != null && revPerLoad > 0) ? (marginPerLoad / revPerLoad * 100) : null },
    calculable: marginPerLoad != null,
    tonsPerLoad: qtyPerLoad('ton', material),
  });
});

// ── API: DURATION ANALYTICS ──────────────────────────────────────────────────
// Computes average duration breakdowns from driver timestamps. Used by Admin to
// see which yards/jobsites/materials/drivers are eating the most time.
//
// Five duration intervals per load (all in MINUTES, only included when both
// endpoints are recorded):
//   startToYard      = arrivedPickup  - start
//   yardService      = loadedAt       - arrivedPickup    ← key for yard ranking
//   yardToJobsite    = arrivedJobsite - loadedAt
//   jobsiteService   = completed      - arrivedJobsite
//   total            = completed      - start
//
// Filters (all optional, all combinable):
//   ?from=YYYY-MM-DD   only loads with deliveryDate >= from
//   ?to=YYYY-MM-DD     only loads with deliveryDate <= to
//   ?driver=truckId    only loads dispatched to that driver
//   ?yard=vendorId     only loads where ACTUAL yard (or planned vendor) matches
//   ?customer=name     case-insensitive exact match against po.customer
//   ?city=name         case-insensitive exact match against po.city
//   ?material=name     exact match against load.material
//   ?po=poNumber       exact match against po.poNumber
//   ?status=...        approval status (approved | submitted | rejected | pending)
//
// Returns aggregations grouped by yard, customer, jobcode, city, material,
// driver — each with avg / median / p90 / count / min / max minutes for every
// duration interval. Also returns slowest/fastest yard leaderboards on the
// yardService interval.
app.get('/api/duration-analytics', reqMgr, (req, res) => {
  const { from, to, driver, yard, customer, city, material, po, status } = req.query;

  // Pull from active store + archive so historical months still count
  const archivedLoads = (store.archive || []).flatMap(b => b.loads || []);
  const allLoads = [...store.loads, ...archivedLoads];
  const lcEq = (a, b) => String(a || '').toLowerCase().trim() === String(b || '').toLowerCase().trim();

  // Apply filters
  const matched = allLoads.filter(l => {
    if (l.voided) return false;
    const poRow = store.pos.find(p => p.id === l.poId)
              || (store.archive || []).flatMap(b => b.pos || []).find(p => p.id === l.poId)
              || {};
    if (from && (l.deliveryDate || '') < from) return false;
    if (to   && (l.deliveryDate || '') > to)   return false;
    if (driver   && l.truckId !== driver)                                 return false;
    if (yard     && resolvePickupYard(l, poRow).id !== yard)             return false;
    if (customer && !lcEq(poRow.customer, customer))                      return false;
    if (city     && !lcEq(poRow.city, city))                              return false;
    if (material && l.material !== material)                              return false;
    if (po       && poRow.poNumber !== po)                                return false;
    if (status   && (l.approvalStatus || 'pending') !== status)           return false;
    return true;
  });

  // Compute durations in minutes for ONE trip. Returns null for an interval
  // that can't be computed (missing endpoint).
  //
  // The source of truth is the individual trip record in load.trips[]. The
  // load-level timestamps/isoStamps are only a mirror of the CURRENT trip and
  // are reset when a new trip starts, so reading them reported a 3-trip load
  // as a single data point and discarded trips 1 and 2.
  const durationsForTrip = (l, source) => {
    const iso = source.isoStamps || {};
    const ts  = source.timestamps || {};
    const baseDate = l.deliveryDate || '';

    // Get a Date for a step. Prefer the ISO stamp (accurate). Fall back to
    // parsing the display string against the load's deliveryDate, which is
    // best-effort for legacy loads (pre-isoStamps).
    const at = (key) => {
      if (iso[key]) return new Date(iso[key]);
      if (ts[key] && baseDate) {
        // ts[key] looks like "02:34 PM" — combine with the load's date
        const m = String(ts[key]).match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
        if (m) {
          let h = Number(m[1]); const mn = Number(m[2]); const ap = (m[3] || '').toUpperCase();
          if (ap === 'PM' && h < 12) h += 12;
          if (ap === 'AM' && h === 12) h = 0;
          return new Date(`${baseDate}T${String(h).padStart(2,'0')}:${String(mn).padStart(2,'0')}:00`);
        }
      }
      return null;
    };

    const diff = (a, b) => {
      if (!a || !b) return null;
      let d = (b - a) / 60000;  // ms → minutes
      // If the trip rolled past midnight using legacy display-only stamps, b may
      // appear earlier than a — add a day. Only do this for legacy fallback;
      // ISO stamps don't have this issue.
      if (d < 0 && d > -1440 && !iso[Object.keys(iso)[0]]) d += 1440;
      return d > 0 ? Math.round(d * 10) / 10 : null;  // drop nonsensical negatives
    };

    const start          = at('start');
    const arrivedPickup  = at('arrivedPickup');
    const loadedAt       = at('loadedAt');
    const arrivedJobsite = at('arrivedJobsite');
    const completed      = at('completed');

    return {
      startToYard:    diff(start, arrivedPickup),
      yardService:    diff(arrivedPickup, loadedAt),
      yardToJobsite:  diff(loadedAt, arrivedJobsite),
      jobsiteService: diff(arrivedJobsite, completed),
      total:          diff(start, completed),
    };
  };

  // Expand every matched load into one record PER TRIP. A load with
  // loadsAssigned=3 yields three records, each with its own timings and its
  // own pickup yard (a driver can rotate yards between trips).
  //
  // Legacy loads saved before per-trip tracking have no trips[]; they fall
  // back to their load-level stamps as a single synthetic trip so historical
  // data is preserved rather than dropped.
  const tripRecords = [];
  matched.forEach(l => {
    const trips = (Array.isArray(l.trips) && l.trips.length)
      ? l.trips
      : [{
          tripNum: 1,
          timestamps: l.timestamps || {},
          isoStamps:  l.isoStamps  || {},
          actualYardId: l.actualYardId,
        }];
    trips.forEach((t, i) => {
      tripRecords.push({
        load: l,
        tripNum: t.tripNum || (i + 1),
        // Per-trip yard wins, then the load's actual yard, then the assignment
        yardId: resolvePickupYard(l, store.pos.find(p => p.id === l.poId), t).id,
        d: durationsForTrip(l, t),
      });
    });
  });

  // Aggregate helper — given a list of numbers, compute count/avg/median/p90/min/max
  const stats = (nums) => {
    const xs = nums.filter(n => typeof n === 'number' && isFinite(n));
    if (!xs.length) return { count: 0, avg: null, median: null, p90: null, min: null, max: null };
    const sorted = [...xs].sort((a, b) => a - b);
    const sum = xs.reduce((s, x) => s + x, 0);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    return {
      count: xs.length,
      avg:    Math.round(sum / xs.length * 10) / 10,
      median: pct(0.5),
      p90:    pct(0.9),
      min:    sorted[0],
      max:    sorted[sorted.length - 1],
    };
  };

  // Group loads by an arbitrary key fn, returning aggregations per group + per
  // duration interval.
  // keyFn receives a TRIP RECORD ({ load, tripNum, yardId, d }), so a load
  // whose trips used different yards contributes to each yard's stats.
  const groupBy = (keyFn, labelFn = (k) => k) => {
    const buckets = new Map();
    tripRecords.forEach(r => {
      const k = keyFn(r);
      if (!k) return;  // skip records with no group identity (e.g. no driver)
      if (!buckets.has(k)) buckets.set(k, { rows: [], loadIds: new Set() });
      buckets.get(k).rows.push(r.d);
      buckets.get(k).loadIds.add(r.load.id);
    });
    const out = [];
    for (const [k, b] of buckets.entries()) {
      const arr = b.rows;
      out.push({
        key: k,
        label: labelFn(k),
        trips: arr.length,          // number of individual hauls measured
        loads: b.loadIds.size,      // number of distinct load records behind them
        startToYard:    stats(arr.map(d => d.startToYard)),
        yardService:    stats(arr.map(d => d.yardService)),
        yardToJobsite:  stats(arr.map(d => d.yardToJobsite)),
        jobsiteService: stats(arr.map(d => d.jobsiteService)),
        total:          stats(arr.map(d => d.total)),
      });
    }
    return out;
  };

  const yardLabel = (id) => {
    const v = store.vendors.find(x => x.id === id);
    return v ? v.name : id;
  };
  const truckLabel = (id) => {
    const t = driverRoster().find(x => x.id === id);
    return t ? t.label : id;
  };

  const poFor = (l) =>
    store.pos.find(p => p.id === l.poId)
    || (store.archive || []).flatMap(b => b.pos || []).find(p => p.id === l.poId)
    || {};

  const byYard     = groupBy(r => r.yardId, yardLabel);
  const byCustomer = groupBy(r => poFor(r.load).customer || '', x => x);
  const byJobCode  = groupBy(r => poFor(r.load).jobCode  || '', x => x || '(no job code)');
  const byCity     = groupBy(r => poFor(r.load).city     || '', x => x || '(no city)');
  const byMaterial = groupBy(r => r.load.material || '', x => x);
  const byDriver   = groupBy(r => r.load.truckId || '',  truckLabel);

  // Slowest / fastest yards on yard service time (only yards with ≥3 loads
  // for stat stability)
  const MIN_SAMPLE = 3;
  const yardsWithEnough = byYard.filter(g => g.yardService.count >= MIN_SAMPLE);
  const slowestYards = [...yardsWithEnough].sort((a, b) => (b.yardService.avg || 0) - (a.yardService.avg || 0)).slice(0, 5);
  const fastestYards = [...yardsWithEnough].sort((a, b) => (a.yardService.avg || 0) - (b.yardService.avg || 0)).slice(0, 5);
  const slowestJobsites = byCustomer
    .filter(g => g.jobsiteService.count >= 3)
    .sort((a, b) => (b.jobsiteService.avg || 0) - (a.jobsiteService.avg || 0))
    .slice(0, 5);

  // Overall summary — every trip across every matched load
  const all = tripRecords.map(r => r.d);
  const overall = {
    matchedLoads: matched.length,
    matchedTrips: tripRecords.length,
    startToYard:    stats(all.map(d => d.startToYard)),
    yardService:    stats(all.map(d => d.yardService)),
    yardToJobsite:  stats(all.map(d => d.yardToJobsite)),
    jobsiteService: stats(all.map(d => d.jobsiteService)),
    total:          stats(all.map(d => d.total)),
  };

  res.json({
    overall,
    byYard, byCustomer, byJobCode, byCity, byMaterial, byDriver,
    slowestYards, fastestYards, slowestJobsites,
  });
});

// ── API: PROFITABILITY ───────────────────────────────────────────────────────
// Returns revenue / cost / margin breakdown by customer, by job code, by load
// Optional filter: ?month=YYYY-MM (defaults to all-time)
// Only counts loads that have actually been delivered (loadsDelivered > 0)
app.get('/api/profitability', reqMgr, (req, res) => {
  const monthFilter = req.query.month || '';

  // Active store + archived loads — both count for historical profitability
  const archivedLoads = (store.archive || []).flatMap(b => b.loads || []);
  const allLoads = [...store.loads, ...archivedLoads];
  const allPos   = [...store.pos,   ...((store.archive || []).flatMap(b => b.pos || []))];

  let eligible = allLoads.filter(l => {
    if (l.voided) return false;
    if (Number(l.loadsDelivered || 0) <= 0) return false;
    if (monthFilter && !(l.deliveryDate || '').startsWith(monthFilter)) return false;
    return true;
  });

  // Aggregations
  const byCustomer = {};   // { customerKey: { displayName, loads, revenue, cost, margin } }
  const byJobCode  = {};   // similar but keyed by jobCode (skip blanks)
  const byVendor   = {};   // { vendorId: { name, loads, revenue, cost, margin, ... } }
  const topLoads   = [];   // each: { id, poNumber, customer, material, driver, delivered, rev, cost, margin }
  let grandRev = 0, grandCost = 0, grandLoads = 0;
  // Loads whose unit has no quantity-per-load defined contribute $0 cost,
  // which makes margin look better than it is. Count them so the UI can say
  // the figure is incomplete instead of quietly overstating profit.
  const unpriced = { costLoads: 0, revenueLoads: 0, units: new Set() };

  const est = { revenue: 0, revenueLoads: 0, cost: 0, costLoads: 0 };   // priced at a default rate — an estimate, as Material Costs already says
  eligible.forEach(l => {
    const po = allPos.find(p => p.id === l.poId) || {};
    const revD = revenueDetail(l);
    const costD = costDetail(l);
    if (!revD.unconfigured && revD.rateIsDefault) { est.revenue += revD.amount || 0; est.revenueLoads++; }
    if (!costD.unconfigured && (costD.lines || []).some(ln => ln.isDefault && !ln.unconfigured)) { est.cost += costD.amount || 0; est.costLoads++; }
    if (costD.unconfigured) { unpriced.costLoads++; unpriced.units.add(costD.unit); }
    if (revD.unconfigured)  { unpriced.revenueLoads++; unpriced.units.add(revD.unit); }
    const rev    = revD.amount == null ? 0 : revD.amount;
    const cost   = costD.amount == null ? 0 : costD.amount;
    const margin = rev - cost;

    grandRev   += rev;
    grandCost  += cost;
    grandLoads += Number(l.loadsDelivered) || 0;

    // By customer
    const custKey = customerKey(po.customer || '');
    if (custKey) {
      if (!byCustomer[custKey]) byCustomer[custKey] = { displayName: po.customer, loads: 0, revenue: 0, cost: 0, margin: 0 };
      byCustomer[custKey].loads   += Number(l.loadsDelivered) || 0;
      byCustomer[custKey].revenue += rev;
      byCustomer[custKey].cost    += cost;
      byCustomer[custKey].margin  += margin;
    }

    // By job code (only if PO has one)
    if (po.jobCode) {
      const jcKey = po.jobCode;
      if (!byJobCode[jcKey]) byJobCode[jcKey] = { jobCode: po.jobCode, customer: po.customer || '', loads: 0, revenue: 0, cost: 0, margin: 0 };
      byJobCode[jcKey].loads   += Number(l.loadsDelivered) || 0;
      byJobCode[jcKey].revenue += rev;
      byJobCode[jcKey].cost    += cost;
      byJobCode[jcKey].margin  += margin;
    }

    // By vendor (where the cost goes — payables): one share per yard the
    // load's trips were actually loaded at, the same split Material Costs and
    // the vendor bills use, so the three never disagree about a yard.
    const vId = resolvePickupYard(l, po).id;   // the load's current pickup yard, for the per-load lists below
    const costLines = (costD.lines && costD.lines.length) ? costD.lines : [{ yardId: vId, loads: Number(l.loadsDelivered) || 0, amount: cost }];
    const lineLoads = costLines.reduce((s, ln) => s + (Number(ln.loads) || 0), 0) || 1;
    for (const ln of costLines) {
      const vId = ln.yardId;
      if (!vId) continue;
      const v = store.vendors.find(x => x.id === vId);
      if (!byVendor[vId]) byVendor[vId] = {
        name: v?.name || vId,
        isInternal: vId === 'vbt',
        loads: 0, revenue: 0, cost: 0, margin: 0
      };
      const share  = (Number(ln.loads) || 0) / lineLoads;
      const lnCost = costD.unconfigured ? 0 : (Number(ln.amount) || 0);
      byVendor[vId].loads   += Number(ln.loads) || 0;
      byVendor[vId].revenue += rev * share;
      byVendor[vId].cost    += lnCost;
      byVendor[vId].margin  += rev * share - lnCost;
    }

    // Individual load entry (for top/bottom load lists)
    topLoads.push({
      id: l.id,
      poId: l.poId,
      poNumber: po.poNumber || '',
      customer: po.customer || '',
      jobCode:  po.jobCode  || '',
      material: l.material,
      driver:   l.driverName || '',
      delivered: Number(l.loadsDelivered) || 0,
      assigned:  Number(l.loadsAssigned)  || 0,
      isPartial: !!l.isPartial,
      vendorName: resolvePickupYard(l, po).name,
      vendorIsInternal: vId === 'vbt',
      deliveryDate: l.deliveryDate || '',
      revenue: rev,
      cost,
      margin,
      marginPct: rev > 0 ? (margin / rev * 100) : 0,
    });
  });

  // Sort top/bottom (top 10 most profitable, bottom 10 least)
  const sortedByMargin = [...topLoads].sort((a, b) => b.margin - a.margin);
  const topByMargin = sortedByMargin.slice(0, 10);
  const bottomByMargin = sortedByMargin.slice(-10).reverse();

  // Available month options for filter
  const months = [...new Set(allLoads.map(l => (l.deliveryDate || '').slice(0, 7)).filter(Boolean))].sort().reverse();

  res.json({
    monthFilter,
    months,
    grand: {
      revenue: grandRev,
      cost: grandCost,
      estimatedRevenue: est.revenue, estimatedRevenueLoads: est.revenueLoads,
      estimatedCost: est.cost, estimatedCostLoads: est.costLoads,
      margin: grandRev - grandCost,
      marginPct: grandRev > 0 ? ((grandRev - grandCost) / grandRev * 100) : 0,
      loads: grandLoads,
      loadCount: eligible.length,
      // Truthfulness flags — see `unpriced` above
      unpricedCostLoads: unpriced.costLoads,
      unpricedRevenueLoads: unpriced.revenueLoads,
      unpricedUnits: [...unpriced.units],
      costIncomplete: unpriced.costLoads > 0,
    },
    byCustomer: Object.entries(byCustomer)
      .map(([k, v]) => ({ key: k, ...v, marginPct: v.revenue > 0 ? (v.margin / v.revenue * 100) : 0 }))
      .sort((a, b) => b.margin - a.margin),
    byJobCode: Object.entries(byJobCode)
      .map(([k, v]) => ({ key: k, ...v, marginPct: v.revenue > 0 ? (v.margin / v.revenue * 100) : 0 }))
      .sort((a, b) => b.margin - a.margin),
    byVendor: Object.entries(byVendor)
      .map(([k, v]) => ({ key: k, ...v, marginPct: v.revenue > 0 ? (v.margin / v.revenue * 100) : 0 }))
      .sort((a, b) => b.margin - a.margin),
    topByMargin,
    bottomByMargin,
  });
});

// ── API: VENDOR / MATERIAL COSTS (payables — what VBT owes outside vendors) ─
// Returns totals broken down by vendor. VBT Yard is excluded (internal inventory, no cost).
app.get('/api/material-costs', reqMgr, (req, res) => {
  // Filter by month if supplied (YYYY-MM), otherwise all-time
  const monthFilter = req.query.month || '';

  // Cost is attributed to the yard each trip was ACTUALLY loaded at, from the
  // same cost lines that build vendor bills and Profitability, so the three
  // screens can never disagree. Archived loads count: archiving moves a load
  // off the board, not out of the company's history.
  const allLoads = [...store.loads, ...loadsInArchive()];
  const eligible = allLoads.filter(l => {
    if (l.voided) return false;
    if (monthFilter && !(l.deliveryDate || '').startsWith(monthFilter)) return false;
    return true;
  });

  const byVendor = {};   // { vendorId: { name, totalLoads, totalCost, byMaterial: { mat: { loads, cost } } } }
  eligible.forEach(l => {
    if ((Number(l.loadsDelivered) || 0) === 0) return;  // only count loads actually delivered (so cost is real)
    for (const ln of loadCostLines(l)) {
      if (ln.internal || !ln.yardId) continue;  // VBT Yard = internal, no cost
      const v = store.vendors.find(x => x.id === ln.yardId);
      if (!v) continue;
      if (!byVendor[ln.yardId]) byVendor[ln.yardId] = { name: v.name, location: v.location, totalLoads: 0, totalCost: 0, byMaterial: {} };
      const bv = byVendor[ln.yardId];
      bv.totalLoads += ln.loads;
      bv.totalCost  += ln.amount;
      if (ln.unconfigured) {
        bv.unconfigured = true;
        bv.unconfiguredUnits = [...new Set([...(bv.unconfiguredUnits || []), ln.unit])];
      }
      if (!bv.byMaterial[l.material]) bv.byMaterial[l.material] = { loads: 0, cost: 0, unit: ln.unit, unitPrice: ln.rate, unitPriceMin: ln.rate, unitPriceMax: ln.rate, mixedRates: false, unconfigured: false, estimated: false };
      const bm = bv.byMaterial[l.material];
      bm.loads += ln.loads;
      bm.cost  += ln.amount;
      // Trips of one material at one yard can carry different fixed rates
      // (a price change between hauls): said as a range, never one number.
      if (ln.rate !== bm.unitPrice) { bm.mixedRates = true; bm.unitPriceMin = Math.min(bm.unitPriceMin, ln.rate); bm.unitPriceMax = Math.max(bm.unitPriceMax, ln.rate); }
      if (ln.unconfigured) bv.byMaterial[l.material].unconfigured = true;
      // A default rate is an estimate, not the vendor's price: said so here,
      // as a vendor bill refuses it (the invoice never carries it either).
      if (ln.isDefault) { bv.byMaterial[l.material].estimated = true; bv.estimated = true; bv.estimatedCost = (bv.estimatedCost || 0) + ln.amount; }
    }
  });

  // List of available months (for filter dropdown)
  const months = [...new Set(allLoads.map(l => (l.deliveryDate || '').slice(0, 7)).filter(Boolean))].sort().reverse();

  // Grand total
  const grandTotal = Object.values(byVendor).reduce((s, v) => s + v.totalCost, 0);
  const grandLoads = Object.values(byVendor).reduce((s, v) => s + v.totalLoads, 0);
  const estimatedTotal = Object.values(byVendor).reduce((s, v) => s + (v.estimatedCost || 0), 0);

  res.json({
    vendors: byVendor,
    months,
    monthFilter,
    grandTotal,
    grandLoads,
    estimatedTotal,   // the part of grandTotal priced at a default rate, not a vendor's price
  });
});
// ── PO STATUS RECONCILIATION ─────────────────────────────────────────────────
// Walks through every PO and corrects its status based on the actual state of its loads.
// Returns the list of POs that got fixed.
function reconcilePoStatuses() {
  const fixed = [];
  store.pos.forEach(p => {
    const linked = store.loads.filter(l => l.poId === p.id && !l.voided);
    if (linked.length === 0) {
      // PO has no live loads — leave its status alone
      return;
    }
    const allDone = linked.every(l =>
      l.status === 'completed' ||
      l.approvalStatus === 'approved' ||
      l.billStatus === 'billed'
    );
    const correctStatus = allDone
      ? 'completed'
      : (p.deliveryDate > todayStr() ? 'scheduled' : 'active');

    if (p.status !== correctStatus) {
      const before = p.status;
      p.status = correctStatus;
      if (correctStatus === 'completed' && !p.completedAt) p.completedAt = new Date().toISOString();
      fixed.push({ id: p.id, poNumber: p.poNumber, before, after: correctStatus });
    }
  });
  return fixed;
}

// ── API: REPORTS / FINANCE ───────────────────────────────────────────────────
app.get('/api/reports', reqMgr, async (req, res) => {
  // Self-heal stale PO statuses (POs that should be 'completed' but stuck on 'active')
  // In memory only — a read never saves (see /api/data).
  const fixed = reconcilePoStatuses();
  if (fixed.length) console.log(`[reports] Reconciled ${fixed.length} stale PO status(es) in memory:`, fixed);

  // Live + archived: archiving moves billed loads off the board, not out of
  // the company's history, so the numbers here do not drop when it happens.
  const allLoads = [...store.loads, ...loadsInArchive()];
  const allPos   = [...store.pos, ...posInArchive()];

  // Driver performance
  const driverStats = {};
  driverRoster().forEach(t => {
    const tLoads = allLoads.filter(l => l.truckId === t.id && !l.voided);
    driverStats[t.id] = {
      label: t.label,
      truckNum: t.truckNum,
      totalLoads: tLoads.reduce((s, l) => s + (Number(l.loadsAssigned) || 0), 0),
      delivered: tLoads.reduce((s, l) => s + (Number(l.loadsDelivered) || 0), 0),
      completed: tLoads.filter(l => l.status === 'completed').length,
      // "Active now" is the work the driver holds right now, as the board
      // counts it — today's open loads and work begun on an earlier day and
      // still open — not every load ever left unapproved.
      active:    tLoads.filter(l => loadHoldsResources(l) && l.deliveryDate && (l.deliveryDate === todayStr() || (l.deliveryDate < todayStr() && loadWorkStarted(l)))).length,
    };
  });

  // Customer volume (voided loads count nowhere, as in every other table here)
  const custStats = {};
  allPos.forEach(p => {
    if (!custStats[p.customer]) custStats[p.customer] = { pos: 0, loads: 0, delivered: 0 };
    custStats[p.customer].pos++;
    const pLoads = allLoads.filter(l => l.poId === p.id && !l.voided);
    custStats[p.customer].loads     += pLoads.reduce((s, l) => s + (Number(l.loadsAssigned) || 0), 0);
    custStats[p.customer].delivered += pLoads.reduce((s, l) => s + (Number(l.loadsDelivered) || 0), 0);
  });

  // Material breakdown
  const matStats = {};
  allLoads.forEach(l => {
    if (l.voided) return;
    if (!matStats[l.material]) matStats[l.material] = { ordered: 0, delivered: 0 };
    matStats[l.material].ordered   += Number(l.loadsAssigned) || 0;
    matStats[l.material].delivered += Number(l.loadsDelivered) || 0;
  });

  // Weekly trend (last 8 weeks)
  const weeks = [];
  for (let w = 7; w >= 0; w--) {
    const wStart = new Date();
    wStart.setDate(wStart.getDate() - w * 7 - wStart.getDay() + 1);
    wStart.setHours(0, 0, 0, 0);
    const wEnd = new Date(wStart);
    wEnd.setDate(wStart.getDate() + 6);
    const wStartStr = wStart.toISOString().slice(0, 10);
    const wEndStr   = wEnd.toISOString().slice(0, 10);
    const wLoads = allLoads.filter(l => !l.voided && l.deliveryDate >= wStartStr && l.deliveryDate <= wEndStr);
    weeks.push({
      label: wStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      ordered:   wLoads.reduce((s, l) => s + (Number(l.loadsAssigned) || 0), 0),
      delivered: wLoads.reduce((s, l) => s + (Number(l.loadsDelivered) || 0), 0),
    });
  }

  // Totals
  const billed = allLoads.filter(l => l.billStatus === 'billed' && !l.voided);
  const ready  = store.loads.filter(isReadyToBill);

  res.json({
    driverStats, custStats, matStats, weeks,
    totals: {
      activePOs:    store.pos.filter(p => p.status === 'active').length,
      scheduledPOs: store.pos.filter(p => p.status === 'scheduled').length,
      totalLoads:   allLoads.filter(l => !l.voided).length,
      readyToBill:  ready.length,
      billedThisMonth: billed.filter(l => (l.billedAt || '').startsWith(new Date().toISOString().slice(0, 7))).length,
    }
  });
});

// ── API: HISTORY (billed loads, ready to archive) ───────────────────────────
app.get('/api/history', reqMgr, (req, res) => {
  // Loads that are billed (waiting to be archived)
  const billed = store.loads.filter(l => l.billStatus === 'billed' && !l.voided)
    .map(l => {
      const po = store.pos.find(p => p.id === l.poId) || {};
      return { ...l, poNumber: po.poNumber, customer: po.customer, city: po.city, address: po.address, pickup: resolvePickupYard(l, po) };
    });
  // Archive batches carry full load copies; keep photo payloads out of this list.
  const slim = l => ({ ...l, ticketImage: l.ticketImage ? '[stored]' : '', pod: l.pod ? { ...l.pod, signature: l.pod.signature ? '[stored]' : '' } : l.pod });
  const archive = (store.archive || []).map(b => ({ ...b, loads: (b.loads || []).map(slim) }));
  res.json({ billed, archive });
});

// Archive billed loads → move into store.archive[] (Postgres) and off the active board
app.post('/api/history/archive', reqMgr, async (req, res) => {
  // Archiving moves billed loads (and POs whose loads are all billed) out of
  // the active lists into store.archive[] — full copies, in Postgres, the
  // single source of truth. Nothing leaves the database.
  // A load on a billing batch is archived only once that batch has actually
  // reached QuickBooks. One still 'syncing', 'failed' or waiting to be sent
  // stays live, where the batch screens can still act on it.
  const batchById = new Map((store.billingBatches || []).map(b => [b.id, b]));
  const batchSettled = l => !l.billingBatchId || (batchById.get(l.billingBatchId) || {}).syncStatus === 'sent_to_quickbooks';
  const billed = store.loads.filter(l => l.billStatus === 'billed' && !l.voided && batchSettled(l));
  const heldBack = store.loads.filter(l => l.billStatus === 'billed' && !l.voided && !batchSettled(l)).length;
  if (!billed.length) return res.status(400).json({ error: heldBack ? `No loads to archive yet — ${heldBack} billed load${heldBack === 1 ? ' is' : 's are'} on a batch that has not finished sending to QuickBooks.` : 'No billed loads to archive' });

  const billedPoIds = new Set(billed.map(l => l.poId));
  // Only archive POs whose ALL loads are billed (otherwise leave the PO active)
  const fullyBilledPos = [...billedPoIds].filter(pid => {
    const all = store.loads.filter(l => l.poId === pid && !l.voided);
    // A job on the weekly schedule keeps its PO live: more loads are ordered under the same code.
    return all.length > 0 && !schedule.ordersOfPo(pid).length && all.every(l => l.billStatus === 'billed' && batchSettled(l));
  });
  const archivedPos = store.pos.filter(p => fullyBilledPos.includes(p.id));

  const batchId = uniqueTimeId('BATCH', id => (store.archive || []).some(b => b.batchId === id));
  store.archive.unshift({
    batchId,
    archivedAt: new Date().toISOString(),
    archivedBy: req.session.user.username,
    poCount: archivedPos.length,
    loadCount: billed.length,
    // Full copies, not just counts: the approved evidence stays in the
    // database even though it leaves the active board.
    pos: archivedPos,
    loads: billed,
  });
  logAction(req.session.user, 'archived-batch', batchId, {
    poCount: archivedPos.length,
    loadCount: billed.length,
  });

  // Remove archived loads + their fully-completed POs from the active store
  const billedIds = new Set(billed.map(l => l.id));
  store.loads = store.loads.filter(l => !billedIds.has(l.id));
  store.pos   = store.pos.filter(p => !fullyBilledPos.includes(p.id));

  await saveData();
  res.json({ success: true, archived: { pos: archivedPos.length, loads: billed.length, batchId }, heldBack });
});

// Unarchive one batch: its POs and loads come back onto the active lists
// exactly as they were archived — to re-bill after a voided batch, or to
// correct something after the fact. Nothing is created or lost: the same
// records move back, the archive entry is removed, and the move is audited
// with its reason.
app.post('/api/history/:batchId/unarchive', reqMgr, async (req, res) => {
  const idx = (store.archive || []).findIndex(b => b.batchId === req.params.batchId);
  if (idx === -1) return res.status(404).json({ error: 'Archive batch not found' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ error: 'A reason is required to unarchive' });
  const b = store.archive[idx];
  const liveLoadIds = new Set(store.loads.map(l => l.id)), livePoIds = new Set(store.pos.map(p => p.id));
  const loads = (b.loads || []).filter(l => !liveLoadIds.has(l.id));
  const pos = (b.pos || []).filter(p => !livePoIds.has(p.id));
  // A load comes back onto its PO: the PO is still live (it kept unbilled
  // loads) or it comes back in this same batch.
  const orphan = loads.filter(l => !livePoIds.has(l.poId) && !pos.some(p => p.id === l.poId));
  if (orphan.length) return res.status(409).json({ error: `${orphan.length} load(s) in this batch belong to a PO that sits in another archive batch; unarchive that batch first.`, loadIds: orphan.map(l => l.id) });
  store.loads.push(...loads);
  store.pos.push(...pos);
  store.archive.splice(idx, 1);
  logAction(req.session.user, 'unarchived-batch', b.batchId, { reason, poCount: pos.length, loadCount: loads.length, archivedAt: b.archivedAt, archivedBy: b.archivedBy });
  await saveData();
  res.json({ success: true, restored: { pos: pos.length, loads: loads.length }, batchId: b.batchId });
});

// ── CREDENTIAL FILE GUARD ────────────────────────────────────────────────────
// A Google service-account key was once committed to this repository. The
// app no longer uses Google at all, but a key file appearing on disk is still
// a sign something went wrong, so it is called out loudly and never read.
if (fs.existsSync(path.join(__dirname, 'service-account.json'))) {
  console.warn('⚠ SECURITY: service-account.json is present on disk. Nothing uses it — delete it and rotate the key.');
}

// ── LIVE REFRESH ─────────────────────────────────────────────────────────────
// A tiny fingerprint of what the caller should currently be seeing. Clients
// poll this and only pull the full payload when the value changes, so a phone
// sitting in a truck cab all day costs almost nothing.
//
// Polling on purpose: for a five-truck fleet it is far more reliable than a
// WebSocket that has to survive cell handoffs, tunnels and screen sleep.
function dispatchFingerprint(loads) {
  const parts = loads.map(l => [
    l.id, l.truckId || '-', l.truckUnitId || '-', l.vendorId || '-',
    l.actualYardId || '-', l.loadsAssigned, l.loadsDelivered,
    l.status, l.approvalStatus, l.billStatus || '-', l.deliveryDate,
    (l.trips || []).length,
  ].join(':'));
  parts.sort();
  return require('crypto').createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

app.get('/api/dispatch-version', reqAuth, (req, res) => {
  const u = req.session.user;
  const today = todayStr();
  if (u.role !== 'driver') {
    const dayLoads = store.loads.filter(l => !l.voided && l.deliveryDate === today);
    return res.json({ version: officeFingerprint(today), count: dayLoads.length, at: new Date().toISOString() });
  }
  const scope = driverWorkdayLoads(u);
  const orderBits = scope.map(l => { const p = store.pos.find(x => x.id === l.poId) || {}; return [p.address, p.city, p.notes, p.jobCode, p.job].join('~'); }).join('|');
  const version = require('crypto').createHash('sha1').update(dispatchFingerprint(scope) + '#' + orderBits).digest('hex').slice(0, 16);
  res.json({ version: version + '-' + today.slice(5), count: scope.length, at: new Date().toISOString() });
});

// ═══════════════════════════════════════════════════════════════════════════
// FLEET (TRUCKS) & DRIVERS — real, independent entities
// ═══════════════════════════════════════════════════════════════════════════
// NOTE: /api/fleet is registered earlier (the company-scoped version added on
// the other branch). Express only runs the first match, so the duplicate that
// the branch merge left here was dead code and has been removed. Live driver
// and truck availability for Quick Assign comes from /api/today instead.

// ── TODAY BOARD — everything Quick Assign needs in ONE call ─────────────────
// The dispatcher must never wait on several round trips to assign a load.
// ── THE DISPATCH BOARD ───────────────────────────────────────────────────────
// One answer to "what is happening with my trucks right now". Every status the
// office sees is computed here, once, with the same rule the assignment
// conflict check uses (loadHoldsResources). The screen never recomputes one.
//
//   Loads:   unassigned → assigned → in-progress → awaiting-approval →
//            ready-to-bill → completed (approved and billed)
//   Drivers: available · assigned · in-progress · completed (worked today,
//            done) · off
//   Trucks:  available · assigned · in-progress · unavailable (shop)
const BOARD_STAGE_LABEL = { toYard: 'Going to yard', atYard: 'At yard', enRoute: 'Loaded / en route', atJobsite: 'At jobsite', returning: 'Returning', completed: 'Done', assigned: 'Assigned', available: 'Available' };
// ONE Ready-to-Bill rule for the tile, the table, the strip and the reports:
// approved, not yet billed, not voided, and not already on a batch (a load on
// an unsent, failed or unknown batch belongs to that batch, not to the list).
function isReadyToBill(l) {
  return l.approvalStatus === 'approved' && l.billStatus === 'ready' && !l.voided && !l.billingBatchId;
}
function boardBucket(l) {
  if (l.approvalStatus === 'approved') return l.billStatus === 'billed' ? 'completed' : 'ready-to-bill';
  if (l.approvalStatus === 'submitted') return 'awaiting-approval';
  // Sent back by the office: the driver still holds it, to fix and resubmit.
  // Its own word on every screen, instead of reading as In Progress here and
  // "rejected" on Load Details.
  if (l.approvalStatus === 'rejected' && l.truckId && l.truckId !== 'unassigned') return 'rejected';
  if (!l.truckId || l.truckId === 'unassigned') return 'unassigned';
  if ((l.loadsDelivered || 0) > 0 || (l.trips || []).length > 0) return 'in-progress';
  return 'assigned';
}
// Where the driver is on the current trip, in the words the Fleet Map uses.
function boardStage(l) {
  const trips = l.trips || [];
  const idx = activeTripIdx(l);
  const trip = trips[idx] || (idx > 0 ? trips[idx - 1] : null);
  const remains = (l.loadsDelivered || 0) < (l.loadsAssigned || 0) && l.approvalStatus !== 'submitted';
  const wf = fleetWorkflowStatus({ load: l, trip, workRemains: remains, hadWorkToday: true });
  return { key: wf.key, label: BOARD_STAGE_LABEL[wf.key] || wf.key, since: wf.since };
}
// What a load still needs before it can proceed, or be approved — plain words.
function boardMissing(l, pickup, truck) {
  const b = boardBucket(l);
  if (b === 'completed' || b === 'ready-to-bill') return [];
  if (b === 'awaiting-approval') return approvalChecklist(l).warnings;   // the same rule the approval dialog shows
  const out = [];
  if (!l.truckId || l.truckId === 'unassigned') out.push('driver');
  if (l.truckId && l.truckId !== 'unassigned' && !truck) out.push('truck');
  if (!pickup || !pickup.id) out.push('pickup yard');
  return out;
}
// One load as the board shows it. `holding` is the day's live work, for the
// double-booking check (same truck or trailer under two drivers).
function boardLoadRow(l, holding) {
  const po = findPoAnywhere(l.poId) || {};
  const pickup = resolvePickupYard(l, po);
  const truck = getTruckForLoad(l);
  const trailer = getTrailerForLoad(l);
  const bucket = boardBucket(l);
  const stage = bucket === 'in-progress' ? boardStage(l) : null;
  const conflicts = [];
  // Work already planned on a truck that has since been held: said on the row.
  if (loadHoldsResources(l) && truckHold(l.truckUnitId)) conflicts.push(`${truck ? truck.truckNum : 'The truck'} is held out of service (${truckHold(l.truckUnitId).defects.join(', ')}) — put this load on another truck or wait for the clearance`);
  if (loadHoldsResources(l) && l.truckId) {
    for (const o of holding) {
      if (o.id === l.id || !o.truckId || o.truckId === l.truckId) continue;
      if (l.truckUnitId && o.truckUnitId === l.truckUnitId) conflicts.push(`${truck ? truck.truckNum : 'This truck'} is also on ${o.driverName || o.truckId}'s load ${o.id}`);
      if (l.trailerId && o.trailerId === l.trailerId) conflicts.push(`Trailer ${trailer ? trailer.number : ''} is also on ${o.driverName || o.truckId}'s load ${o.id}`);
    }
  }
  const tons = loadTons(l);
  return {
    id: l.id, bucket, poId: l.poId, deliveryDate: l.deliveryDate,
    notifyOn: !!po.notifications?.enabled,
    poNumber: po.poNumber || '', customer: po.customer || '',
    jobName: po.job || po.customer || '', jobCode: po.jobCode || '',
    address: po.address || '', city: po.city || '',
    destination: [po.address, po.city].filter(Boolean).join(', '),
    material: l.material,
    loadsAssigned: l.loadsAssigned, loadsDelivered: l.loadsDelivered || 0,
    driverId: l.truckId || null, driverName: l.driverName || '',
    truckUnitId: l.truckUnitId || null, truckNum: truck ? truck.truckNum : '',
    trailerId: l.trailerId || null, trailerNum: trailer ? trailer.number : '',
    yardId: pickup.id, yardName: pickup.name, yardIsActual: !!pickup.isActual,
    locked: !!l.locked, approvalStatus: l.approvalStatus, billStatus: l.billStatus || '',
    // Billing, in the words the office needs: ready to bill by the one rule,
    // or already claimed by a batch. And why a load came back, when it did.
    readyToBill: isReadyToBill(l), billingBatchId: l.billingBatchId || '',
    rejectReason: l.approvalStatus === 'rejected' ? (l.rejectReason || '') : '',
    isPartial: !!l.isPartial,
    stage: stage ? stage.label : '', stageKey: stage ? stage.key : '', stageSince: stage ? stage.since : null,
    missing: boardMissing(l, pickup, truck),
    conflicts,
    missingTicket: !l.ticketImage && !l.ticketImageUrl,
    tons: { plannedTons: tons.plannedTons, actualTons: tons.actualTons, tickets: tons.tickets, missingTickets: tons.missingTickets },
  };
}
// ── TELEMATICS ON THE BOARD ─────────────────────────────────────────────────
// What Linxup says about a VBT truck, next to what VBT says. One rule, like
// boardBucket: offline > stale > at place > moving > idling / stopped. VBT's
// assignment is the truth; Linxup's driver is shown as "Linxup driver" and a
// disagreement is an attention item, never a reassignment.
const TEL_STALE_MS = 10 * 60 * 1000, TEL_OFFLINE_MS = 24 * 60 * 60 * 1000, TEL_MOVING_MPH = 3;
const PLACE_RADIUS_M = { vendor: 250, jobsite: 300, yard: 250 };
function metersBetween(aLat, aLng, bLat, bLng) {
  const R = 6371000, toRad = x => x * Math.PI / 180;
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// The nearest VBT place with saved coordinates: a yard/vendor pin or the
// jobsite pin of a load on the board. Linxup's own fence (on the position)
// wins when present; this is the fallback and the only source for jobsites.
function nearestVbtPlace(lat, lng, dayLoads) {
  let best = null;
  const consider = (kind, id, name, geo, radius) => {
    if (!geo || !validLatLng(geo.lat, geo.lng) || !geo.confirmed) return;   // an unconfirmed geocode is not a place
    const d = metersBetween(lat, lng, geo.lat, geo.lng);
    if (d <= radius && (!best || d < best.distance)) best = { kind, id, name, distance: Math.round(d), source: 'vbt' };
  };
  (store.vendors || []).forEach(v => consider(v.id === 'vbt' ? 'yard' : 'vendor', v.id, v.name, v.geo, v.id === 'vbt' ? PLACE_RADIUS_M.yard : PLACE_RADIUS_M.vendor));
  const poIds = new Set((dayLoads || []).map(l => l.poId));
  (store.pos || []).filter(p => poIds.has(p.id)).forEach(p => consider('jobsite', p.id, [p.customer, p.city].filter(Boolean).join(' · ') || p.poNumber, p.geo, PLACE_RADIUS_M.jobsite));
  return best;
}
function truckTelematics(truck, holdingLoad, now, dayLoads) {
  const link = truck && truck.linxup && truck.linxup.trackerId != null ? truck.linxup : null;
  if (!link) return { state: 'not-linked', label: 'Not linked', source: 'linxup', trackerId: null };
  const tr = linxup.tracker(link.trackerId);
  const p = linxup.latestFor(link.trackerId);
  const base = { source: 'linxup', trackerId: Number(link.trackerId), trackerName: (tr && tr.name) || link.name || '', trackerActive: !tr || tr.active !== false,
    inactiveSince: tr && tr.active === false ? tr.statusChangedAt : null };
  // Did the tracker's own identity stop matching what was linked?
  const mismatch = [];
  if (tr && link.vin && tr.vin && link.vin !== tr.vin) mismatch.push(`VIN now ${tr.vin} (linked as ${link.vin})`);
  if (tr && link.deviceNumber && tr.deviceNumber && link.deviceNumber !== tr.deviceNumber) mismatch.push(`device now ${tr.deviceNumber} (linked as ${link.deviceNumber})`);
  base.trackerMismatch = mismatch.length ? mismatch.join('; ') : null;
  // Linxup's driver: informational, mapped to a VBT driver only through
  // linxupPersonId. The mirror holds the latest word (every Position and
  // Device Update refreshes it; a Device Update without a person clears it).
  const personId = tr ? tr.personId : null;
  const personName = tr ? tr.personName : null;
  const mapped = personId != null ? (store.drivers || []).find(d => Number(d.linxupPersonId) === Number(personId)) : null;
  base.linxupDriver = personId != null ? { personId, name: personName || String(personId), vbtDriverId: mapped ? mapped.id : null, vbtDriverName: mapped ? mapped.name : null } : null;
  base.assignedDriverId = holdingLoad ? holdingLoad.truckId : null;
  base.assignedDriverName = holdingLoad ? holdingLoad.driverName : '';
  base.driverMismatch = !!(mapped && holdingLoad && holdingLoad.truckId && mapped.id !== holdingLoad.truckId);
  // The most recent Linxup geofence visit on this truck (L2), for the board.
  const lv = linxup.lastVisitFor(link.trackerId);
  base.lastFence = lv ? { name: lv.geofenceName || `geofence ${lv.geofenceId}`, geofenceId: lv.geofenceId, enteredAt: lv.enteredAt, leftAt: lv.leftAt, minutes: lv.durationMin, source: 'Linxup geofence' } : null;
  if (!p) return { ...base, state: 'offline', label: base.trackerActive ? 'No position yet' : 'Tracker inactive', at: null, ageSeconds: null };
  const ageSeconds = Math.max(0, Math.round((now - Date.parse(p.at)) / 1000));
  const fence = p.geofenceName ? { kind: 'fence', id: p.geofenceId, name: p.geofenceName, source: 'linxup' } : null;
  const place = fence || nearestVbtPlace(p.lat, p.lng, dayLoads);
  let state, label;
  if (!base.trackerActive) { state = 'offline'; label = 'Tracker inactive'; }
  else if (ageSeconds * 1000 > TEL_OFFLINE_MS) { state = 'offline'; label = 'Offline'; }
  else if (p.engineOn !== false && ageSeconds * 1000 > TEL_STALE_MS) { state = 'stale'; label = 'Stale'; }
  else if ((p.speed || 0) > TEL_MOVING_MPH) { state = 'moving'; label = 'Moving'; }
  else if (place) { state = 'at-place'; label = `At ${place.name}`; }
  else if (p.engineOn === false) { state = 'stopped'; label = 'Stopped'; }
  else if (p.engineOn === true) { state = 'idling'; label = 'Idling'; }
  else { state = 'stopped'; label = 'Stopped'; }
  return { ...base, state, label, at: p.at, ageSeconds, lat: p.lat, lng: p.lng, speed: p.speed, heading: p.heading, direction: p.direction, engineOn: p.engineOn,
    odometer: p.odometer, fuelLevel: p.fuelLevel, battery: p.battery, accuracy: p.accuracy, signal: p.signal, speeding: p.speeding,
    address: p.addressLine || '', place: place ? place.name : null, placeKind: place ? place.kind : null, placeSource: place ? place.source : null };
}
// What needs a person, telemetry-wise. Informational: nothing here changes a record.
function telemetryIssues(truckRows) {
  const out = [];
  for (const t of truckRows) {
    const x = t.telematics; if (!x || x.state === 'not-linked') continue;
    if (x.trackerMismatch) out.push({ truckId: t.id, truckNum: t.truckNum, kind: 'tracker-mismatch', text: `${t.truckNum}: its Linxup tracker now reports ${x.trackerMismatch}. Was it moved to another truck? Check the link.` });
    if (x.driverMismatch) out.push({ truckId: t.id, truckNum: t.truckNum, kind: 'driver-mismatch', text: `Linxup reports ${x.linxupDriver.name} in ${t.truckNum}, but VBT has ${x.assignedDriverName || 'someone else'} assigned.` });
    if (t.inUseOnLoadId && (x.state === 'stale' || x.state === 'offline')) out.push({ truckId: t.id, truckNum: t.truckNum, kind: x.state, text: `${t.truckNum} is on a load but its Linxup GPS is ${x.state === 'stale' ? `stale (${Math.round(x.ageSeconds / 60)} min)` : x.label.toLowerCase()}.` });
  }
  return out;
}

// ── LINXUP EVIDENCE FOR A LOAD (L2) ──────────────────────────────────────────
// What the truck's own telemetry says about a load, beside what the driver's
// taps say. Evidence only: nothing here writes to a load, a trip or a status.
// Every line names its source (Linxup geofence · Linxup GPS · Linxup stop ·
// Linxup vehicle trip · Linxup usage · VBT driver app). Attribution is by
// truck and time: each VBT trip's window, start − 30 min to completed + 30 min
// (or now), on the truck that trip ran on. A Linxup "vehicle trip" is an
// ignition cycle and is never called a VBT trip.
const EV_PAD_MS = 30 * 60 * 1000, EV_FAR_M = 30 * 1609, EV_LIVE_MS = 10 * 60 * 1000;
// A vendor's Linxup fence: the manager's mapping first, else an exact name
// match in the mirror, labelled so nobody mistakes a guess for a decision.
function fenceForVendor(v) {
  if (!v) return null;
  if (v.linxupGeofenceId != null) { const g = linxup.geofence(v.linxupGeofenceId); return { geofenceId: Number(v.linxupGeofenceId), name: g ? g.name : v.name, confidence: 'mapped' }; }
  const name = String(v.name || '').trim().toLowerCase();
  const g = name ? linxup.listGeofences().find(x => String(x.name || '').trim().toLowerCase() === name) : null;
  return g ? { geofenceId: g.geofenceId, name: g.name, confidence: 'name' } : null;
}
function nearWindow(positions, geo, radius) {
  let first = null, last = null, count = 0;
  for (const p of positions) { if (metersBetween(p.lat, p.lng, geo.lat, geo.lng) <= radius) { count++; if (!first) first = p.at; last = p.at; } }
  return count ? { firstAt: first, lastAt: last, count, source: 'Linxup GPS' } : null;
}
const stopPublic  = s => ({ startAt: s.startAt, endAt: s.endAt, minutes: s.durationMin, type: s.stopType, address: s.addressLine || '', geofence: s.geofenceName || '', source: 'Linxup stop' });
const vtripPublic = t => ({ startAt: t.startAt, endAt: t.endAt, minutes: t.durationMin, miles: t.distanceMi, authorizedMiles: t.authorizedMi, unauthorizedMiles: t.unauthorizedMi, from: t.startGeofenceName || t.startAddressLine || '', to: t.endGeofenceName || t.endAddressLine || '', source: 'Linxup vehicle trip' });
const usagePublic = u => ({ startAt: u.startAt, endAt: u.endAt, minutes: u.durationMin, engineOn: u.engineOn, from: u.startGeofenceName || u.startAddressLine || '', to: u.endGeofenceName || u.endAddressLine || '', source: 'Linxup usage' });
async function loadTelemetryEvidence(load, opts = {}) {
  const now = opts.now || Date.now();
  const po = findPoAnywhere(load.poId) || {};
  const out = { loadId: load.id, poNumber: po.poNumber || '', customer: po.customer || '', enabled: linxup.enabled, linked: false, truckNum: '', current: null, trips: [], timeline: [], flags: [], note: '' };
  if (!linxup.enabled) { out.note = 'Linxup is not connected.'; return out; }
  const truckFor = trip => (store.trucks || []).find(t => t.id === ((trip && trip.truckUnitId) || load.truckUnitId)) || null;
  const mainTruck = truckFor(null);
  out.truckNum = mainTruck ? mainTruck.truckNum : '';
  if (mainTruck && mainTruck.linxup && mainTruck.linxup.trackerId != null) { out.linked = true; out.current = truckTelematics(mainTruck, loadHoldsResources(load) ? load : null, now, []); }
  const started = (load.trips || []).filter(t => t.timestamps && t.timestamps.start);
  if (!started.length) { out.note = out.linked ? 'No VBT trip has started on this load yet; there is nothing to correlate.' : 'The truck on this load is not linked to a Linxup tracker.'; return out; }
  const only = opts.tripIndexes ? new Set(opts.tripIndexes) : null;
  const T = (ev, at, text, source, kind) => out.timeline.push({ at, text, source, kind, tripNum: ev.tripNum });
  for (let i = 0; i < started.length; i++) {
    if (only && !only.has(i)) continue;
    const trip = started[i];
    const truck = truckFor(trip);
    const ts = trip.isoStamps || {};
    const ev = { tripNum: trip.tripNum || i + 1, truckNum: truck ? truck.truckNum : '', linked: !!(truck && truck.linxup && truck.linxup.trackerId != null),
      vbt: { start: ts.start || null, arrivedPickup: ts.arrivedPickup || null, loadedAt: ts.loadedAt || null, arrivedJobsite: ts.arrivedJobsite || null, completed: ts.completed || null, source: 'VBT driver app' },
      pickup: null, jobsite: null, otherVisits: [], stops: [], vehicleTrips: [], usage: [], positions: 0, flags: [], note: '' };
    out.trips.push(ev);
    if (!ev.linked) { ev.note = 'The truck this trip ran on is not linked to a Linxup tracker.'; continue; }
    out.linked = true;
    const startMs = Date.parse(ts.start), endMs = ts.completed ? Date.parse(ts.completed) : now;
    // The window is padded 30 min each side, but never reaches into the
    // neighbouring trips: back-to-back hauls on one truck keep their own record.
    const prevEnd = i > 0 && started[i - 1].isoStamps && started[i - 1].isoStamps.completed ? Date.parse(started[i - 1].isoStamps.completed) : -Infinity;
    const nextStart = i + 1 < started.length && started[i + 1].isoStamps && started[i + 1].isoStamps.start ? Date.parse(started[i + 1].isoStamps.start) : Infinity;
    const from = Math.max(startMs - EV_PAD_MS, prevEnd), to = Math.min(endMs + EV_PAD_MS, now, nextStart);
    const w = await linxup.window(truck.linxup.trackerId, from, to);
    const pickup = resolvePickupYard(load, po, trip);
    const vendor = (store.vendors || []).find(v => v.id === pickup.id) || null;
    const fence = fenceForVendor(vendor);
    // A pin is a reference only once a person confirmed it; a geocoded point
    // nobody checked (often city-level) must not call a driver's tap wrong.
    const vendorPin = vendor && vendor.geo && validLatLng(vendor.geo.lat, vendor.geo.lng) ? vendor.geo : null;
    const jobPin = po.geo && validLatLng(po.geo.lat, po.geo.lng) ? po.geo : null;
    const vendorGeo = vendorPin && vendorPin.confirmed ? vendorPin : null;
    const jobGeo = jobPin && jobPin.confirmed ? jobPin : null;
    const pickupVisits = fence ? w.visits.filter(v => Number(v.geofenceId) === Number(fence.geofenceId)) : [];
    const pickupGps = vendorGeo ? nearWindow(w.positions, vendorGeo, PLACE_RADIUS_M.vendor) : null;
    const jobsiteGps = jobGeo ? nearWindow(w.positions, jobGeo, PLACE_RADIUS_M.jobsite) : null;
    const near = (s, geo, r) => !!geo && s.lat != null && metersBetween(s.lat, s.lng, geo.lat, geo.lng) <= r;
    const jobsiteStops = w.stops.filter(s => near(s, jobGeo, PLACE_RADIUS_M.jobsite));
    const pickupStops = w.stops.filter(s => near(s, vendorGeo, PLACE_RADIUS_M.vendor) || (fence && s.geofenceId != null && Number(s.geofenceId) === Number(fence.geofenceId)));
    ev.positions = w.positions.length;
    ev.pickup = { name: pickup.name, fence: fence ? { geofenceId: fence.geofenceId, name: fence.name, confidence: fence.confidence } : null, pinned: !!vendorGeo, pinUnconfirmed: !!(vendorPin && !vendorGeo),
      visits: pickupVisits.map(v => ({ enteredAt: v.enteredAt, leftAt: v.leftAt, minutes: v.durationMin, source: 'Linxup geofence' })),
      gps: pickupGps, stops: pickupStops.map(stopPublic),
      evidence: pickupVisits.length ? 'geofence' : pickupGps ? 'gps' : (fence || vendorGeo) ? 'none' : 'no-reference' };
    ev.jobsite = { name: [po.address, po.city].filter(Boolean).join(', ') || po.customer || 'Jobsite', pinned: !!jobGeo, pinUnconfirmed: !!(jobPin && !jobGeo), gps: jobsiteGps, stops: jobsiteStops.map(stopPublic),
      evidence: jobsiteGps ? 'gps' : jobGeo ? 'none' : 'no-reference' };
    ev.otherVisits = w.visits.filter(v => !fence || Number(v.geofenceId) !== Number(fence.geofenceId)).map(v => ({ name: v.geofenceName, enteredAt: v.enteredAt, leftAt: v.leftAt, minutes: v.durationMin, source: 'Linxup geofence' }));
    ev.stops = w.stops.map(stopPublic); ev.vehicleTrips = w.trips.map(vtripPublic); ev.usage = w.usage.map(usagePublic);
    // Discrepancies — attention items, never a verdict. Only when the tracker
    // did report during the trip (silence is not evidence of anything).
    const tapPickup = ts.arrivedPickup || ts.loadedAt;
    if (tapPickup && w.positions.length && ev.pickup.evidence === 'none')
      ev.flags.push({ kind: 'pickup-mismatch', text: `Pickup telemetry mismatch — trip ${ev.tripNum}: the driver tapped Arrived at ${pickup.name} at ${fmtClock(tapPickup)}; Linxup shows no visit to ${fence ? fence.name : pickup.name} by ${truck.truckNum} in this trip's window (${w.positions.length} position${w.positions.length === 1 ? '' : 's'}).` });
    if (ts.arrivedJobsite && w.positions.length && ev.jobsite.evidence === 'none')
      ev.flags.push({ kind: 'jobsite-mismatch', text: `Jobsite telemetry mismatch — trip ${ev.tripNum}: the driver tapped Arrived at jobsite at ${fmtClock(ts.arrivedJobsite)}; Linxup never placed ${truck.truckNum} within ${PLACE_RADIUS_M.jobsite} m of the jobsite pin in this trip's window.` });
    if (!ts.completed && out.current && out.current.at && out.current.ageSeconds * 1000 <= EV_LIVE_MS && jobGeo && vendorGeo) {
      const dP = metersBetween(out.current.lat, out.current.lng, vendorGeo.lat, vendorGeo.lng), dJ = metersBetween(out.current.lat, out.current.lng, jobGeo.lat, jobGeo.lng);
      if (dP > EV_FAR_M && dJ > EV_FAR_M) ev.flags.push({ kind: 'location-attention', text: `Location attention — ${truck.truckNum} is ${Math.round(Math.min(dP, dJ) / 1609)} mi from both ${pickup.name} and the jobsite while trip ${ev.tripNum} is open.` });
    }
    out.flags.push(...ev.flags);
    // The timeline: Linxup's story and the driver's taps side by side, each line labelled.
    pickupVisits.concat(w.visits.filter(v => !pickupVisits.includes(v))).forEach(v => { T(ev, v.enteredAt, `Entered ${v.geofenceName} geofence`, 'Linxup geofence', 'fence-enter'); if (v.leftAt) T(ev, v.leftAt, `Exited ${v.geofenceName} geofence (${v.durationMin} min inside)`, 'Linxup geofence', 'fence-exit'); });
    if (pickupGps && !pickupVisits.length) { T(ev, pickupGps.firstAt, `GPS near ${pickup.name} (first of ${pickupGps.count} fixes)`, 'Linxup GPS', 'near-pickup'); if (pickupGps.lastAt !== pickupGps.firstAt) T(ev, pickupGps.lastAt, `GPS last near ${pickup.name}`, 'Linxup GPS', 'near-pickup'); }
    if (jobsiteGps) { T(ev, jobsiteGps.firstAt, `GPS near jobsite (first of ${jobsiteGps.count} fixes)`, 'Linxup GPS', 'near-jobsite'); if (jobsiteGps.lastAt !== jobsiteGps.firstAt) T(ev, jobsiteGps.lastAt, 'GPS last near jobsite', 'Linxup GPS', 'near-jobsite'); }
    w.stops.forEach(s => T(ev, s.startAt, `${s.stopType === 'idle' ? 'Idling' : s.stopType === 'off' ? 'Stopped, engine off' : 'Stop'}${s.durationMin != null ? ` ${s.durationMin} min` : ''} ${jobsiteStops.includes(s) ? 'near jobsite' : pickupStops.includes(s) ? `near ${pickup.name}` : s.geofenceName ? `in ${s.geofenceName}` : s.addressLine ? `at ${s.addressLine}` : ''}`.trim(), 'Linxup stop', 'stop'));
    w.trips.forEach(t => { T(ev, t.startAt, `Linxup vehicle trip began${t.startGeofenceName ? ' at ' + t.startGeofenceName : t.startAddressLine ? ' at ' + t.startAddressLine : ''}`, 'Linxup vehicle trip', 'vehicle-trip'); if (t.endAt) T(ev, t.endAt, `Linxup vehicle trip ended${t.endGeofenceName ? ' at ' + t.endGeofenceName : t.endAddressLine ? ' at ' + t.endAddressLine : ''}${t.distanceMi != null ? ` · ${t.distanceMi} mi` : ''}${t.durationMin != null ? ` · ${t.durationMin} min` : ''}`, 'Linxup vehicle trip', 'vehicle-trip'); });
    w.usage.forEach(u => T(ev, u.startAt, `Usage period, engine ${u.engineOn === false ? 'off' : 'on'}${u.durationMin != null ? ` · ${u.durationMin} min` : ''}`, 'Linxup usage', 'usage'));
    [['start', 'Driver tapped Start trip'], ['arrivedPickup', 'Driver tapped Arrived at pickup'], ['loadedAt', 'Driver tapped Loaded'], ['arrivedJobsite', 'Driver tapped Arrived at jobsite'], ['completed', 'Driver tapped Trip complete']]
      .forEach(([k, txt]) => { if (ts[k]) T(ev, ts[k], txt, 'VBT driver app', 'vbt'); });
  }
  out.timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return out;
}

// ── THE CALENDAR ─────────────────────────────────────────────────────────────
// Scheduled work by date: the planning view beside the dispatch board (which
// is about now). Every row is boardLoadRow — the same statuses, pickup yard,
// driver and truck the board shows — read straight from each load's own
// deliveryDate, so a PO date change moves the item the moment it is saved;
// there is no second schedule to drift. Archived loads are included for the
// history, flagged. Voided loads are not work. Telemetry has no part here:
// nothing from Linxup is read, shown or allowed to move a date.
const CAL_MAX_DAYS = 93;
function calendarRows(from, to) {
  const inRange = l => !l.voided && l.deliveryDate && l.deliveryDate >= from && l.deliveryDate <= to;
  const byDay = new Map();
  for (const l of store.loads.filter(inRange)) { if (!byDay.has(l.deliveryDate)) byDay.set(l.deliveryDate, []); byDay.get(l.deliveryDate).push(l); }
  const days = {};
  for (const [date, ls] of byDay) { const holding = ls.filter(loadHoldsResources); days[date] = ls.map(l => ({ ...boardLoadRow(l, holding), archived: false })); }
  for (const b of store.archive || []) for (const l of b.loads || []) {
    if (!inRange(l)) continue;
    const rows = (days[l.deliveryDate] = days[l.deliveryDate] || []);
    if (rows.some(x => x.id === l.id)) continue;   // never twice, whatever the archive holds
    rows.push({ ...boardLoadRow(l, []), archived: true, archiveBatchId: b.batchId || null });
  }
  const order = r => (r.driverName ? '0' + r.driverName : '1') + ':' + r.poNumber + ':' + r.id;
  for (const date of Object.keys(days)) days[date].sort((a, b) => order(a).localeCompare(order(b)));
  return days;
}
// Changes when any scheduled day changes (a PO created, moved, assigned,
// progressed, approved, billed or archived), so the office refreshes the
// calendar for days other than today too.
function calendarFingerprint() {
  const parts = store.loads.filter(l => !l.voided).map(l => `${l.id}:${l.deliveryDate}:${l.truckId || '-'}:${l.truckUnitId || '-'}:${l.loadsDelivered || 0}:${l.approvalStatus}:${l.billStatus || '-'}`);
  parts.sort();
  return require('crypto').createHash('sha1').update(parts.join('|') + '#' + (store.archive || []).length).digest('hex').slice(0, 12);
}
app.get('/api/calendar', reqMgr, (req, res) => {
  const today = todayStr();
  const from = String(req.query.from || today), to = String(req.query.to || from);
  const okDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T12:00:00Z'));
  if (!okDate(from) || !okDate(to)) return res.status(400).json({ error: 'from and to must be YYYY-MM-DD' });
  if (to < from) return res.status(400).json({ error: 'to must not be before from' });
  const span = Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86400000) + 1;
  if (span > CAL_MAX_DAYS) return res.status(400).json({ error: `At most ${CAL_MAX_DAYS} days at a time` });
  const days = calendarRows(from, to);
  const totals = {};
  for (const [date, rows] of Object.entries(days)) totals[date] = {
    loads: rows.length,
    loadsAssigned: rows.reduce((s, r) => s + (Number(r.loadsAssigned) || 0), 0),
    loadsDelivered: rows.reduce((s, r) => s + (Number(r.loadsDelivered) || 0), 0),
    unassigned: rows.filter(r => r.bucket === 'unassigned').length,
    byBucket: rows.reduce((m, r) => { const k = r.archived ? 'archived' : r.bucket; m[k] = (m[k] || 0) + 1; return m; }, {}),
  };
  res.json({ ok: true, from, to, today, days, totals, version: calendarFingerprint() });
});

// The office's live-refresh fingerprint: the day's loads plus everything the
// attention row shows (submitted and ready-to-bill counts, the drivers' open
// days), so the board refreshes when any of them change and only then.
function officeFingerprint(day) {
  const dayLoads = store.loads.filter(l => !l.voided && l.deliveryDate === day);
  const live = store.loads.filter(l => !l.voided);
  const extra = [
    'sub:' + live.filter(l => l.approvalStatus === 'submitted').length,
    'rtb:' + live.filter(isReadyToBill).length,
    'sh:' + (store.shifts || []).filter(s => s.status === 'open').map(s => s.id + ':' + (s.truckId || '')).sort().join(','),
    'lx:' + linxup.version,   // a new truck position or tracker change repaints the board
    'dr:' + (store.defectReports || []).filter(r => r.status === 'open').map(r => r.id).sort().join(','),   // a defect reported or cleared
    'cal:' + calendarFingerprint(),   // any scheduled day changing repaints the calendar
    'wk:' + schedule.fingerprint(),   // an order, an outside hauler or a day number changed
    'd:' + todayStr(),   // midnight repaints an open screen onto the new day
  ].join('|');
  return require('crypto').createHash('sha1').update(dispatchFingerprint(dayLoads) + '#' + extra).digest('hex').slice(0, 16);
}

// The board for one day — Dispatch reads it, the Calendar's day view reads
// it, and the end-of-day review sorts it. One function so nothing is counted
// two ways.
async function buildBoard(dayArg) {
  const today = todayStr();
  const day = dayArg || today;
  const now = Date.now();
  const dayLoads = store.loads.filter(l => !l.voided && l.deliveryDate === day);
  // Work begun on another day and still open (a trip left overnight, a load
  // half delivered, a mid-haul load whose date the office moved forward)
  // holds its driver and truck on today's board just as today's work does.
  // It is not on the day's list — the Carried Over tile shows the earlier
  // ones — but it counts for who is free and what is on which truck. On a
  // past or future day's board only earlier work counts, as before.
  const carriedWork = store.loads.filter(l => !l.voided && l.deliveryDate && l.deliveryDate !== day && loadHoldsResources(l) && loadWorkStarted(l) && (l.deliveryDate < day || day === today));
  const holding = [...dayLoads.filter(loadHoldsResources), ...carriedWork];
  const loads = dayLoads.map(l => boardLoadRow(l, holding));
  // Linxup, per truck: computed once here, shared by the truck, driver and load rows.
  const telByTruck = new Map((store.trucks || []).filter(t => t.active).map(t => [t.id, truckTelematics(t, holding.find(l => l.truckUnitId === t.id && loadMidTrip(l)) || holding.find(l => l.truckUnitId === t.id) || null, now, dayLoads)]));
  loads.forEach(l => { l.telematics = l.truckUnitId ? telByTruck.get(l.truckUnitId) || null : null; });

  // Drivers: their state comes from the loads that hold them today, plus what
  // they are doing right now and on which truck.
  const drivers = (store.drivers || []).filter(d => d.active).map(d => {
    const mine = [...dayLoads, ...carriedWork].filter(l => l.truckId === d.id);
    const held = mine.filter(loadHoldsResources);
    const current = held.find(loadMidTrip) || held[0] || null;
    const state = d.status === 'off' ? 'off' : held.some(loadMidTrip) ? 'in-progress' : held.length ? 'assigned' : mine.length ? 'completed' : 'available';
    const shift = openShiftFor(d.id);
    const truck = current ? getTruckForLoad(current) : (shift ? (store.trucks || []).find(t => t.id === shift.truckId) : null);
    const usual = !truck && d.defaultTruckId ? (store.trucks || []).find(t => t.id === d.defaultTruckId) : null;
    const row = current ? (loads.find(x => x.id === current.id) || boardLoadRow(current, holding)) : null;   // a carried-over load has no row on the day's list
    return {
      id: d.id, name: d.name, status: d.status, state,
      openLoadIds: held.map(l => l.id),
      loadsToday: mine.length,
      available: held.length === 0 && d.status !== 'off',
      lastSeen: (store.driverLocations || {})[d.id] || null,
      truckUnitId: truck ? truck.id : (usual ? usual.id : null),
      truckNum: truck ? truck.truckNum : (usual ? usual.truckNum : ''),
      truckIsUsual: !truck && !!usual,
      dayStartedAt: shift ? shift.startAt : null,
      // Linxup on the truck this driver is actually on (a load's truck or the
      // open shift's), never the "usual" truck.
      telematics: truck ? telByTruck.get(truck.id) || null : null,
      currentLoadId: current ? current.id : null,
      stage: row ? (row.stage || 'Assigned') : (state === 'completed' ? 'Done for the day' : state === 'off' ? 'Off' : 'Available'),
      customer: row ? row.customer : '', poNumber: row ? row.poNumber : '',
      pickup: row ? row.yardName : '', destination: row ? row.destination : '',
      progress: row ? `${row.loadsDelivered}/${row.loadsAssigned}` : '',
    };
  });

  // One load per truck: the one with a trip under way wins over one merely
  // assigned, so the chip's state is the truck's real state (two open loads
  // on one truck are both still on the driver's row and the cards).
  const truckLoad = new Map();
  holding.forEach(l => { if (l.truckUnitId && (!truckLoad.has(l.truckUnitId) || loadMidTrip(l))) truckLoad.set(l.truckUnitId, l); });
  const trucks = (store.trucks || []).filter(t => t.active).map(t => {
    const l = truckLoad.get(t.id) || null;
    const hold = truckHold(t.id);
    const unavailable = t.status === 'maintenance' || t.status === 'out-of-service' || !!hold;
    const state = unavailable ? 'unavailable' : l ? (loadMidTrip(l) ? 'in-progress' : 'assigned') : 'available';
    return {
      id: t.id, truckNum: t.truckNum, type: t.type, status: t.status, state,
      inUseOnLoadId: l ? l.id : null, driverName: l ? (l.driverName || '') : '',
      available: !l && t.status === 'available' && !hold,
      ...(hold ? { held: true, heldFor: hold.defects.join(', '), defectReportId: hold.id } : {}),
      telematics: telByTruck.get(t.id) || null,
    };
  });
  const telIssues = telemetryIssues(trucks);
  // L2: evidence flags for loads under way on linked trucks (the open trip only, to keep the board quick).
  for (const l of holding) {
    const started = (l.trips || []).filter(x => x.timestamps && x.timestamps.start);
    const open = started.length && !started[started.length - 1].timestamps.completed;
    const truck = l.truckUnitId ? (store.trucks || []).find(x => x.id === l.truckUnitId) : null;
    if (!open || !truck || !truck.linxup || truck.linxup.trackerId == null) continue;
    try {
      const ev = await loadTelemetryEvidence(l, { now, tripIndexes: [started.length - 1] });
      ev.flags.forEach(f => telIssues.push({ truckId: truck.id, truckNum: truck.truckNum, loadId: l.id, kind: f.kind, text: f.text }));
    } catch (e) { console.error('[linxup] evidence failed for', l.id, e.message); }
  }
  // The day's submitted loads: every trip is checked once more, so the
  // approver and the end-of-day review see a yard or a jobsite the telemetry
  // disagrees with before the load is approved. Evidence only.
  for (const l of dayLoads.filter(x => x.approvalStatus === 'submitted')) {
    const truck = l.truckUnitId ? (store.trucks || []).find(x => x.id === l.truckUnitId) : null;
    if (!linxup.enabled || !truck || !truck.linxup || truck.linxup.trackerId == null) continue;
    try {
      const ev = await loadTelemetryEvidence(l, { now });
      ev.flags.forEach(f => telIssues.push({ truckId: truck.id, truckNum: truck.truckNum, loadId: l.id, kind: f.kind, text: `${f.text} Check the yard and the jobsite before approving.` }));
    } catch (e) { console.error('[linxup] evidence failed for', l.id, e.message); }
  }
  // A yard mapped to a geofence Linxup has deleted (or VBT no longer knows):
  // its visits no longer count as evidence. Said here; the mapping is a
  // person's to change on Vendors.
  if (linxup.enabled) for (const v of (store.vendors || []).filter(v => v.active !== false && v.linxupGeofenceId != null && !linxup.geofence(v.linxupGeofenceId))) {
    const gone = linxup.deletedGeofence(v.linxupGeofenceId);
    telIssues.push({ truckId: null, truckNum: '', vendorId: v.id, kind: 'fence-gone', text: `${v.name} is mapped to Linxup geofence ${gone && gone.name ? `"${gone.name}" (${v.linxupGeofenceId})` : v.linxupGeofenceId}, which ${gone ? 'Linxup deleted' : 'VBT no longer knows'} — its visits no longer count as pickup evidence. Remap the yard on Vendors.` });
  }
  const trailerBusy = new Map();
  holding.forEach(l => { if (l.trailerId) trailerBusy.set(l.trailerId, l.id); });
  const trailers = (store.trailers || []).filter(t => t.active !== false).map(t => ({
    id: t.id, number: t.number, type: t.type || '', status: t.status || 'available',
    defaultTruckId: t.defaultTruckId || null,
    inUseOnLoadId: trailerBusy.get(t.id) || null,
    available: !trailerBusy.has(t.id) && (t.status || 'available') === 'available',
  }));

  // Attention: what needs a person, wherever it sits on the calendar.
  const live = store.loads.filter(l => !l.voided);
  const submittedAll = live.filter(l => l.approvalStatus === 'submitted');
  const readyAll = live.filter(isReadyToBill);
  const readyAmount = Math.round(readyAll.reduce((s, l) => { const r = revenueDetail(l); return s + (r.amount == null ? 0 : r.amount); }, 0) * 100) / 100;
  const carried = live.filter(l => l.deliveryDate && l.deliveryDate < today && l.approvalStatus !== 'approved' && l.approvalStatus !== 'submitted');

  const count = b => loads.filter(l => l.bucket === b).length;
  const st = (arr, s) => arr.filter(x => x.state === s).length;
  const board = ({
    date: day, today, isToday: day === today,
    version: officeFingerprint(day),
    loads, drivers, trucks, trailers,
    // Unfinished work from earlier days, shown when the office asks for it.
    carriedOver: carried.map(l => boardLoadRow(l, [])),
    // The drivers' day: shifts dated today (open or closed) plus any still-open
    // shift from an earlier date, which the office must see and close.
    shifts: (store.shifts || []).filter(s => s.date === day || s.status === 'open').map(shiftPublic),
    yards: store.vendors.filter(v => v.active).map(v => ({ id: v.id, name: v.name, isInternal: v.id === 'vbt' })),
    summary: {
      jobs: new Set(dayLoads.map(l => l.poId)).size,
      loads: dayLoads.length,
      unassigned: count('unassigned'),
      assigned: count('assigned'),
      inProgress: count('in-progress'),
      awaitingApproval: count('awaiting-approval'),
      rejected: count('rejected'),
      readyToBill: count('ready-to-bill'),
      completed: count('completed'),
      driversWorking: drivers.filter(d => d.openLoadIds.length > 0).length,
      driversAvailable: drivers.filter(d => d.available).length,
      missingTicket: loads.filter(l => l.missingTicket && l.bucket === 'awaiting-approval').length,
      drivers: { available: st(drivers, 'available'), assigned: st(drivers, 'assigned'), inProgress: st(drivers, 'in-progress'), completed: st(drivers, 'completed'), off: st(drivers, 'off') },
      trucks:  { available: st(trucks, 'available'), assigned: st(trucks, 'assigned'), inProgress: st(trucks, 'in-progress'), unavailable: st(trucks, 'unavailable') },
    },
    attention: {
      unassigned: count('unassigned'),
      inProgress: count('in-progress'),
      awaitingApproval: submittedAll.length,
      rejected: count('rejected'),   // sent back to the driver: his to fix, the office's to re-approve
      readyToBill: readyAll.length,
      readyToBillAmount: readyAmount,
      missingInfo: loads.filter(l => l.missing.length).length,
      conflicts: loads.filter(l => l.conflicts.length).length,
      carriedOver: carried.length,
      availableDrivers: drivers.filter(d => d.available).length,
      availableTrucks: trucks.filter(t => t.available).length,
      telemetry: telIssues.length,
      vehicleDefects: openDefectReports().length,
      vehiclesHeld: openDefectReports().filter(r => r.hold).length,
    },
    telemetryIssues: telIssues,
    linxup: { enabled: linxup.enabled, linkedTrucks: trucks.filter(t => t.telematics && t.telematics.state !== 'not-linked').length },
  });
  board.review = classifyDay(board).counts;   // the End-of-day tile: how many loads need a person
  return board;
}
app.get('/api/today', reqMgr, async (req, res) => {
  if (req.query.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date))) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  res.json(await buildBoard(req.query.date));
});

// ── END-OF-DAY REVIEW ────────────────────────────────────────────────────────
// The day's work sorted into clean / still open / needs attention / blocked,
// from the rules the screens already apply: the board rows (missing, conflicts,
// telemetry), the approval checklist, the one billing engine and the batch
// state machine. Nothing here decides anything or writes anything — it tells
// the office which loads need a person tonight, and why, so the nightly check
// is a short list of exceptions instead of every load on every screen.
function classifyDay(board) {
  const day = board.date;
  const batches = store.billingBatches || [];
  // Today's review carries the backlog (unfinished work from earlier days);
  // another day's review judges that day's loads on their own.
  const rows = [...board.loads, ...(board.isToday ? (board.carriedOver || []) : []).filter(c => !board.loads.some(l => l.id === c.id))];
  const items = [];
  for (const r of rows) {
    const l = store.loads.find(x => x.id === r.id); if (!l) continue;
    const reasons = []; let state = 'clean'; let next = '';
    const open  = (why, nxt) => { if (state === 'clean') state = 'open'; reasons.push(why); if (nxt && !next) next = nxt; };
    const attn  = (why, nxt) => { if (state !== 'blocked') state = 'attention'; reasons.push(why); if (nxt && !next) next = nxt; };
    const block = (why, nxt) => { state = 'blocked'; reasons.push(why); if (nxt) next = nxt; };
    const money = billingSummary(l);
    const carried = !!(r.deliveryDate && r.deliveryDate < day);
    const batch = l.billingBatchId ? batches.find(b => b.id === l.billingBatchId) : null;
    // Gaps the approval checklist raised (or the approver acknowledged) are
    // said once, by the checklist's words; the money checks below skip what
    // the checklist already covers.
    let said = [];
    switch (r.bucket) {
      case 'unassigned': attn('no driver', 'assign a driver'); break;
      case 'assigned': if (carried) attn(`assigned since ${r.deliveryDate}, never started`, 'move it to a day or close it'); else open('assigned, not started yet'); break;
      case 'in-progress': {
        const where = `${r.stage || 'under way'}, ${r.loadsDelivered}/${r.loadsAssigned} delivered`;
        // Every trip delivered but not submitted: the hauling is done, the
        // driver's signature and submission are what is missing.
        const allDone = (Number(r.loadsAssigned) || 0) > 0 && (Number(r.loadsDelivered) || 0) >= Number(r.loadsAssigned);
        const pl = (l.trips || []).find(t => t.preload && !tripIsCompleted(t));
        if (pl) { open(`pre-loaded ${pl.preload.date}${pl.ticket && pl.ticket.number ? ` (ticket ${pl.ticket.number})` : ''} for delivery on a later day — loaded, not yet delivered`, 'the driver delivers it'); break; }
        if (carried && allDone) attn(`all ${r.loadsAssigned} delivered on ${r.deliveryDate}, not yet submitted`, 'the driver signs and submits from the phone, or the office moves it to today');
        else if (carried) attn(`unfinished since ${r.deliveryDate} — ${where}`, 'the driver finishes it or stops early');
        else if (allDone) open(`all ${r.loadsAssigned} delivered — waiting for the driver's submission`);
        else open(`still under way — ${where}`);
        break;
      }
      case 'rejected': attn(`sent back to the driver${r.rejectReason ? `: ${r.rejectReason}` : ''}`, 'waiting on the driver to fix and resubmit'); break;
      case 'awaiting-approval': {
        const ck = approvalChecklist(l); said = ck.warnings;
        if (ck.blocking.length) block(ck.blocking.join('; '), 'reject or void it');
        else if (ck.warnings.length) attn(`waiting for approval with gaps — ${ck.warnings.join('; ')}`, 'approve with the gaps acknowledged, or reject');
        else open('completed — waiting for approval', 'approve it');   // the office's step: open work, not clean
        break;
      }
      case 'ready-to-bill': {
        if (batch && batch.syncStatus === 'unknown') block(`QuickBooks result unknown on batch ${batch.id}`, 'reconcile the batch');
        else if (batch && batch.syncStatus === 'failed') attn(`QuickBooks refused batch ${batch.id}${batch.errorMessage ? `: ${batch.errorMessage}` : ''}`, 'retry or fix the batch');
        else if (batch) { next = 'send the batch'; reasons.push(`approved · on batch ${batch.id}, not sent`); }
        else { next = 'bill it'; reasons.push('approved, not yet billed'); }   // the day's work and its approval are done; billing is its own cycle (Ready to Bill)
        // Acknowledged at approval by a person: said, not raised again.
        said = l.approvalWarnings || [];
        if (said.length) reasons.push(`gaps acknowledged at approval: ${said.join('; ')}`);
        break;
      }
      case 'completed': {
        if (batch && batch.syncStatus === 'unknown') block(`QuickBooks result unknown on batch ${batch.id}`, 'reconcile the batch');
        else reasons.push(batch ? `billed · ${batch.qbInvoiceNumber ? 'invoice ' + batch.qbInvoiceNumber : 'batch ' + batch.id}` : `billed by hand${l.manualBillRef ? ' · ' + l.manualBillRef : ''}`);
        break;
      }
    }
    // Money, on anything delivered and not yet billed: what the office would
    // otherwise find only on Ready to Bill or the approval card.
    const moneyMatters = (r.bucket === 'awaiting-approval' || r.bucket === 'ready-to-bill');
    const billingSaid = said.some(w => String(w).startsWith('Billing:'));
    if (moneyMatters) {
      if (money.unconfigured) block(`not priceable: ${money.reason}`, 'fix the price or the unit');
      else if (money.amount === 0 && !billingSaid && !(money.basis === 'segment' && money.reason)) attn('$0 — nothing would be invoiced');
      if (money.rateIsDefault && !money.unconfigured && !billingSaid) attn('default customer rate — no price on file');
      if (money.cost && money.cost.estimated) attn('vendor cost at a default rate — an estimate');
      if (money.cost && money.cost.unconfigured) attn(`vendor cost not priceable: ${money.cost.reason}`);
    }
    if (r.bucket !== 'awaiting-approval') for (const m of r.missing || []) if (!(r.bucket === 'unassigned' && m === 'driver')) attn(`missing ${m}`);
    for (const c of r.conflicts || []) attn(c);
    for (const t of (board.telemetryIssues || []).filter(t => t.loadId === r.id)) attn(t.text);
    items.push({ id: r.id, poNumber: r.poNumber, customer: r.customer, driverName: r.driverName, truckNum: r.truckNum, material: r.material, bucket: r.bucket, deliveryDate: r.deliveryDate,
      loadsDelivered: r.loadsDelivered, loadsAssigned: r.loadsAssigned, amount: (moneyMatters || r.bucket === 'completed') && !money.unconfigured ? money.amount : null, state, reasons, next });
  }
  const order = { blocked: 0, attention: 1, open: 2, clean: 3 };
  items.sort((a, b) => order[a.state] - order[b.state] || String(a.customer).localeCompare(String(b.customer)));
  const counts = { total: items.length, clean: items.filter(i => i.state === 'clean').length, open: items.filter(i => i.state === 'open').length, attention: items.filter(i => i.state === 'attention').length, blocked: items.filter(i => i.state === 'blocked').length };
  // Reconciliation, in sentences: the day's deliveries against approval and billing.
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const own = items.filter(i => !i.deliveryDate || i.deliveryDate >= day);   // carried rows (dated earlier) are reconciled apart
  const delivered = own.reduce((s, i) => s + (i.loadsDelivered || 0), 0);
  const withWork = own.filter(i => (i.loadsDelivered || 0) > 0);
  const carriedRows = items.filter(i => i.deliveryDate && i.deliveryDate < day);
  const carriedDelivered = carriedRows.reduce((s, i) => s + (i.loadsDelivered || 0), 0);
  const by = b => items.filter(i => i.bucket === b).length;
  const batched = items.filter(i => i.bucket === 'ready-to-bill' && store.loads.find(x => x.id === i.id)?.billingBatchId).length;
  const reconciliation = [];
  if (!delivered) reconciliation.push(`No deliveries on ${day}.`);
  else {
    reconciliation.push(`${n(delivered, 'delivery', 'deliveries')} on ${n(withWork.length, 'load', 'loads')} — ${by('awaiting-approval')} waiting for approval, ${by('ready-to-bill') - batched} ready to bill, ${batched} on a batch, ${by('completed')} billed.`);
    const notSubmitted = withWork.filter(i => i.bucket === 'in-progress' || i.bucket === 'rejected' || i.bucket === 'assigned').length;
    reconciliation.push(notSubmitted ? `${n(notSubmitted, 'load has', 'loads have')} deliveries but ${notSubmitted === 1 ? 'is' : 'are'} not submitted (still open or sent back).` : 'Every delivered load is submitted, approved or billed.');
  }
  if (carriedRows.length) reconciliation.push(`${n(carriedRows.length, 'load', 'loads')} carried from earlier days (${n(carriedDelivered, 'delivery', 'deliveries')} on record there).`);
  const assumedBasis = [...new Set(items.filter(i => i.bucket === 'awaiting-approval' || i.bucket === 'ready-to-bill').map(i => store.loads.find(x => x.id === i.id)).filter(Boolean)
    .filter(l => { const b0 = billingSummary(l); return b0.unit === 'ton' && !b0.unconfigured && b0.basisSource === 'assumed'; }).map(l => (findPoAnywhere(l.poId) || {}).customer).filter(Boolean))];
  if (assumedBasis.length) reconciliation.push(`Billing basis not confirmed for ${assumedBasis.join(', ')} — planned tons are assumed until someone sets it on the customer or the order.`);
  const defaults = items.filter(i => i.reasons.some(x => x.startsWith('default customer rate'))).length;
  if (defaults) reconciliation.push(`${n(defaults, 'load is', 'loads are')} priced at a default customer rate.`);
  const estimates = items.filter(i => i.reasons.some(x => x.startsWith('vendor cost at a default rate'))).length;
  if (estimates) reconciliation.push(`${n(estimates, 'vendor cost is', 'vendor costs are')} at a default rate (estimates).`);
  const unknown = new Set(items.flatMap(i => i.reasons.filter(x => x.startsWith('QuickBooks result unknown')))).size;
  if (unknown) reconciliation.push(`${n(unknown, 'batch needs', 'batches need')} QuickBooks reconciliation.`);
  if (counts.open) reconciliation.push(`${n(counts.open, 'load is', 'loads are')} still open.`);
  // The drivers' days and the trucks: the paperwork side of the same evening.
  const days = classifyDriverDays(board);
  const vehicles = openDefectReports().map(r => {
    const text = r.hold ? `${r.truckNum} is HELD out of service — ${r.defects.join(', ')} reported by ${r.driverName} on ${r.date}${r.holdReason === 'blocking-defect' ? ' (blocking defect)' : ' (driver: not safe to drive)'}` : `${r.truckNum}: ${r.defects.join(', ')} reported by ${r.driverName} on ${r.date} (minor; driver: safe to drive) — not yet corrected or cleared`;
    return { key: `vehicle|${r.id}`, code: r.hold ? 'vehicle_held' : 'defect_open', reportId: r.id, truckNum: r.truckNum, text, severity: 'attention', next: 'record the repair or the clearance on Vehicle Defects', resolveOnly: true };
  });
  // Acknowledgments: a person read the exception and wrote why it stands. An
  // acknowledgment belongs to the exact wording it was made against — when the
  // facts change, the exception reads differently and is open again.
  const acks = new Map((store.reviewAcks || []).filter(a => a.date === day).map(a => [a.key, a]));
  const ackOf = key => { const a = acks.get(key); return a ? { by: a.by, at: a.at, note: a.note } : null; };
  for (const i of items) {
    i.key = reviewKey(day, 'load:' + i.id, i.reasons.join('|'));
    i.acknowledgeable = i.state === 'attention';
    i.ack = i.acknowledgeable ? ackOf(i.key) : null;
  }
  for (const d of days) for (const it of d.items) it.ack = it.severity === 'attention' ? ackOf(it.key) : null;
  const dayItems = days.flatMap(d => d.items);
  counts.acknowledged = items.filter(i => i.ack).length;
  counts.paperwork = {
    attention: dayItems.filter(i => i.severity === 'attention' && !i.ack).length + vehicles.length,
    open: dayItems.filter(i => i.severity === 'open').length,
    acknowledged: dayItems.filter(i => i.ack).length,
    notes: dayItems.filter(i => i.severity === 'note').length,
  };
  const unsigned = days.filter(d => d.logStatus === 'unsigned' || d.logStatus === 'changed').length;
  if (days.length) reconciliation.push(`${n(days.length, 'driver day', 'driver days')}: ${days.filter(d => d.logStatus === 'signed').length} Daily Log${days.filter(d => d.logStatus === 'signed').length === 1 ? '' : 's'} signed, ${unsigned} waiting for the driver's signature, ${days.filter(d => d.logStatus === 'open').length} still open${days.some(d => d.logStatus === 'no-day') ? `, ${days.filter(d => d.logStatus === 'no-day').length} hauled with no day started` : ''}.`);
  if (vehicles.length) reconciliation.push(`${n(vehicles.length, 'vehicle defect report is', 'vehicle defect reports are')} open${vehicles.some(v => v.code === 'vehicle_held') ? ' — a truck is held' : ''}.`);
  return { date: day, counts, items, reconciliation, days, vehicles };
}
function reviewKey(day, subject, wording) { return `${day}|${subject}|${crypto.createHash('sha1').update(String(wording)).digest('hex').slice(0, 10)}`; }
// One entry per driver who worked the day (a day started, or trips run). Built
// from the Daily Log the driver signs — the same exceptions, in the same
// words — plus what only the office can see: a day never ended, a log not
// signed, freight left open, hours that look wrong. Nothing is written.
//   attention — needs a person: fix it, or acknowledge it with a note.
//   open      — today's work still under way; not an exception yet.
//   note      — said once, never counted (no fuel recorded, no break recorded).
const LONG_DAY_HOURS = 14, SHORT_DAY_HOURS = 0.5;
function classifyDriverDays(board) {
  const day = board.date;
  const ids = new Set((store.shifts || []).filter(s => s.date === day).map(s => s.driverId));
  // …and whoever has work on this day's board (a trip run with no day started must still be seen).
  for (const r of board.loads) { const l = store.loads.find(x => x.id === r.id); if (l && l.truckId && (l.trips || []).length) ids.add(l.truckId); }
  const out = [];
  for (const driverId of ids) {
    let log; try { log = buildDailyLog(driverId, day); } catch (e) { console.error('[day-review] daily log failed for', driverId, e.message); continue; }
    if (log.status === 'no-day' && !log.trips.length) continue;
    const items = [];
    const add = (code, text, severity, next) => items.push({ key: reviewKey(day, 'driver:' + driverId + ':' + code, text), code, text, severity, next: next || '' });
    const h = log.header;
    if (log.status === 'no-day') add('no_shift', `${log.trips.length} trip${log.trips.length === 1 ? '' : 's'} ran with no day started — no inspection, odometer or hours exist for this day`, 'attention', board.isToday ? 'have the driver tap Start day now (inspection, truck, odometer); what already ran stays without them' : 'nothing can be added after the fact; acknowledge it with what happened');
    else if (log.status === 'open') { if (board.isToday) add('shift_open', `day still open (started ${log.hours.timeStartLabel}${h.truckNum ? ' on ' + h.truckNum : ''})`, 'open'); else add('shift_never_ended', `the day started ${log.hours.timeStartLabel} was never ended`, 'attention', "close it on Today → Drivers' day with the ending odometer"); }
    else if (log.status === 'unsigned') add('log_unsigned', 'Daily Log not signed by the driver', 'attention', 'the driver reviews and signs it on the phone (Review & sign Daily Log)');
    else if (log.status === 'changed') add('log_changed', `Daily Log changed after it was signed (${(log.signoff.changes || []).join(', ')})`, 'attention', 'the driver reviews and signs it again');
    const covered = new Set(['no_shift', 'shift_open', 'changed_since_signed', 'defect_open']);
    // No day started: said once for the driver, not again for each of his trips.
    if (log.status === 'no-day') { covered.add('trip_without_day'); covered.add('inspection_missing'); }
    for (const e of log.exceptions) {
      if (covered.has(e.code)) continue;
      if (e.code === 'fuel_none') { add(e.code, 'no fuel purchase recorded', 'note'); continue; }
      if (e.code === 'multiple_shifts') { add(e.code, e.text, 'note'); continue; }
      if (e.code === 'vehicle_report_missing') { add(e.code, e.text, 'attention', 'nothing can be signed for the driver; acknowledge it with what happened'); continue; }
      // A trip under way on a day that is still open today is the day's work, not an exception yet.
      if (e.code === 'trip_incomplete' && board.isToday && (log.status === 'open' || log.status === 'no-day')) { add(e.code, e.text.replace('was not completed', 'is not completed yet'), 'open'); continue; }
      add(e.code, e.text, 'attention', e.code === 'inspection_missing' ? 'no inspection exists for this day; acknowledge it' : e.code === 'miles_unknown' ? 'correct the reading with the driver, or acknowledge it' : '');
    }
    for (const r of log.trips.filter(t => t.status === 'preload')) add('preload', `pre-load: ${r.material} on ${r.poNumber || r.loadId}${r.ticketNumber ? ` (ticket ${r.ticketNumber})` : ''} loaded for a later day — not an unfinished delivery`, 'note');
    // Every truck driven needs its own pre-trip inspection on record.
    for (const sh of dailyLogShifts(driverId, day)) for (const rec of dvirRecords(sh)) if (!rec.preTrip && sh.dvir) add('pretrip_missing', `${rec.truckNum} was driven with no pre-trip inspection on record`, 'attention', 'nothing can be added after the fact; acknowledge it with what happened');
    const hrs = log.hours || {};
    if (h.shiftStatus === 'closed') {
      if (hrs.totalHours == null) add('hours_unknown', 'hours cannot be computed for this day', 'attention');
      else if (hrs.totalHours > LONG_DAY_HOURS) add('hours_long', `${hrs.totalHours.toFixed(2)} hours on the day — unusually long; check the End day time`, 'attention', 'confirm the hours with the driver');
      else if (hrs.totalHours < SHORT_DAY_HOURS && log.trips.length) add('hours_short', `${hrs.totalHours.toFixed(2)} hours on a day with ${log.trips.length} trip${log.trips.length === 1 ? '' : 's'} — unusually short; check the Start and End day times`, 'attention', 'confirm the hours with the driver');
      if (hrs.totalHours != null && hrs.totalHours > 8 && !(hrs.breakMinutes > 0)) add('no_break', `no break recorded on a ${hrs.totalHours.toFixed(2)}-hour day`, 'note');
    }
    for (const s of dailyLogShifts(driverId, day)) for (const seg of segmentsForShift(s)) {
      if (seg.status === 'open') add('freight_open', `freight for ${seg.customer} is still open — Finish freight was not tapped, so its miles and hours are not final`, board.isToday && s.status === 'open' ? 'open' : 'attention', 'the driver taps Finish freight, or the office closes it with the odometer');
      else if (seg.needsReview) add('freight_review', `freight for ${seg.customer} was closed by the office — its end time and odometer need review`, 'attention', 'review the times on the Freight Bill');
    }
    const state = items.some(i => i.severity === 'attention') ? 'attention' : items.some(i => i.severity === 'open') ? 'open' : 'clean';
    out.push({ driverId, driverName: h.driverName, truckNum: h.truckNum || '', trailerNum: h.trailerNum || '', logStatus: log.status, totalHours: hrs.totalHours == null ? null : hrs.totalHours, milesToday: log.miles ? log.miles.milesToday : null,
      loads: log.totals ? log.totals.loadsDelivered : null, fuelEntries: (log.fuel || []).length, state, items });
  }
  out.sort((a, b) => String(a.driverName).localeCompare(String(b.driverName)));
  return out;
}
app.get('/api/day-review', reqMgr, async (req, res) => {
  const board = await buildBoard(req.query.date);
  res.json({ ...classifyDay(board), isToday: board.isToday, version: board.version });
});
// Acknowledge one exception on the review: who read it, when, and why it
// stands. It changes no load, no day, no document — the exception stays on the
// list, marked acknowledged. A blocked item and a vehicle defect cannot be
// acknowledged away; they are resolved where they live.
app.post('/api/day-review/acknowledge', reqMgr, async (req, res) => {
  const b = req.body || {};
  const board = await buildBoard(b.date);
  const review = classifyDay(board);
  const key = String(b.key || '');
  const target = review.items.find(i => i.key === key) || review.days.flatMap(d => d.items).find(i => i.key === key);
  if (!target) return res.status(409).json({ error: 'That exception is no longer on the review (it was fixed or it changed). Reopen the review.', code: 'stale_review' });
  if (review.items.includes(target) ? !target.acknowledgeable : target.severity !== 'attention') return res.status(400).json({ error: 'This item cannot be acknowledged — it is resolved by its next step', code: 'not_acknowledgeable' });
  if (b.undo) {
    const n0 = store.reviewAcks.length;
    store.reviewAcks = store.reviewAcks.filter(a => !(a.date === review.date && a.key === key));
    if (store.reviewAcks.length === n0) return res.status(409).json({ error: 'Not acknowledged', code: 'not_acknowledged' });
    logAction(req.session.user, 'unacknowledged-review-exception', key, { date: review.date });
  } else {
    if (target.ack) return res.status(409).json({ error: `Already acknowledged by ${target.ack.by}`, code: 'already_acknowledged' });
    const note = String(b.note || '').trim().slice(0, 500);
    if (note.length < 3) return res.status(400).json({ error: 'Write why this stands (a few words) — the note is the acknowledgment' });
    store.reviewAcks.push({ date: review.date, key, note, by: req.session.user.displayName || req.session.user.username, at: new Date().toISOString(), text: target.text || (target.reasons || []).join(' · ') });
    logAction(req.session.user, 'acknowledged-review-exception', key, { date: review.date, note, exception: target.text || (target.reasons || []).join(' · ') });
  }
  await saveData();
  res.json({ success: true, review: classifyDay(await buildBoard(b.date)) });
});

app.post('/api/fleet/trucks', reqMgr, async (req, res) => {
  const { truckNum, type, status, mileage, maintenanceNotes, defaultDriverId } = req.body || {};
  if (!truckNum || !String(truckNum).trim()) return res.status(400).json({ error: 'Truck number is required' });
  const num = String(truckNum).trim();
  if ((store.trucks || []).some(t => t.truckNum.toLowerCase() === num.toLowerCase())) {
    return res.status(400).json({ error: 'A truck with that number already exists' });
  }
  const truck = {
    id: uniqueSlugId('truck', num, id => (store.trucks || []).some(t => t.id === id)),
    truckNum: num,
    type: type || '',
    status: TRUCK_STATUSES.includes(status) ? status : 'available',
    mileage: mileage === '' || mileage == null ? null : Number(mileage),
    maintenanceNotes: maintenanceNotes || '',
    defaultDriverId: defaultDriverId || null,
    active: true,
  };
  store.trucks.push(truck);
  logAction(req.session.user, 'added-truck', truck.id, { truckNum: truck.truckNum });
  await saveData();
  res.json({ success: true, truck });
});

app.put('/api/fleet/trucks/:id', reqMgr, async (req, res) => {
  const t = (store.trucks || []).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Truck not found' });
  const before = { ...t };
  const b = req.body || {};
  // Every refusal before the first change: a 400 must not leave the number or type edited.
  if (b.status !== undefined && !TRUCK_STATUSES.includes(b.status)) return res.status(400).json({ error: `Status must be one of: ${TRUCK_STATUSES.join(', ')}` });
  if (b.truckNum !== undefined && String(b.truckNum).trim()) t.truckNum = String(b.truckNum).trim();
  if (b.type !== undefined) t.type = b.type;
  if (b.status !== undefined) t.status = b.status;
  if (b.mileage !== undefined) t.mileage = b.mileage === '' || b.mileage == null ? null : Number(b.mileage);
  if (b.maintenanceNotes !== undefined) t.maintenanceNotes = b.maintenanceNotes;
  if (b.defaultDriverId !== undefined) t.defaultDriverId = b.defaultDriverId || null;
  if (b.active !== undefined) t.active = !!b.active;
  // Identity the office may type from the tracker inventory sheet; compared with what Linxup reports, never used to link by itself.
  if (b.vin !== undefined) t.vin = String(b.vin || '').trim().slice(0, 40);
  if (b.trackerSerial !== undefined) t.trackerSerial = String(b.trackerSerial || '').trim().slice(0, 40);
  logAction(req.session.user, 'updated-truck', t.id, { truckNum: t.truckNum, before, after: { ...t } });
  await saveData();
  res.json({ success: true, truck: t });
});

// Trucks are never deleted once they have history — deactivate instead.
app.delete('/api/fleet/trucks/:id', reqMgr, async (req, res) => {
  const t = (store.trucks || []).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Truck not found' });
  const used = store.loads.some(l => l.truckUnitId === t.id);
  if (used) {
    t.active = false;
    logAction(req.session.user, 'deactivated-truck', t.id, { truckNum: t.truckNum, reason: 'has load history' });
    await saveData();
    return res.json({ success: true, deactivated: true, message: 'Truck has delivery history — deactivated instead of deleted.' });
  }
  store.trucks = store.trucks.filter(x => x.id !== t.id);
  logAction(req.session.user, 'deleted-truck', t.id, { truckNum: t.truckNum });
  await saveData();
  res.json({ success: true, deactivated: false });
});


// ── QUICK ASSIGN — driver, truck and pickup yard in one mobile-friendly call ──
// Everything else (customer, job, material, quantity, PO, date) already lives
// on the load and is never re-entered.
// ── ASSIGNMENT CONFLICTS ─────────────────────────────────────────────────────
// A driver queuing several loads in a day is normal. A conflict is something
// that cannot physically be true right now: the driver is mid-haul on another
// load, the truck (or trailer) is on another driver's load the same day, or
// the load being moved is mid-haul under its current driver. The dispatcher
// is told exactly what, and can go ahead with `force` — the override is
// written to the audit log with the reason given.
function loadMidTrip(l) { return (l.trips || []).some(t => t.timestamps && t.timestamps.start && !t.timestamps.completed); }
// Work the driver has actually begun on a load: a trip started, or a load
// delivered. Begun on an earlier day and still open, it is the driver's
// unfinished work today — on the phone, on the board and in the conflict check.
function loadWorkStarted(l) { return (l.trips || []).length > 0 || (Number(l.loadsDelivered) || 0) > 0; }
// A load holds its driver, truck and trailer while it is live work: not
// voided, not submitted or approved, and not yet fully delivered. The conflict
// check and the dispatch board's availability both use this one rule, so a
// driver whose work is done (or awaiting approval) is shown free on both.
function loadHoldsResources(l) {
  if (l.voided || l.approvalStatus === 'approved' || l.approvalStatus === 'submitted') return false;
  const assigned = Number(l.loadsAssigned) || 0, delivered = Number(l.loadsDelivered) || 0;
  return !(assigned > 0 && delivered >= assigned);
}
function openTripOf(l) { return (l.trips || []).find(t => t.timestamps && t.timestamps.start && !t.timestamps.completed) || null; }
// `skipDriverBusy`: creating a PO is planning the queue — the next job for a
// driver who is out hauling right now is normal, not a conflict. Moving an
// existing load onto a driver who is mid-haul (Quick Assign, Board) is acted
// on now, so that one does warn.
function assignmentConflicts(l, { driverId, truckUnitId, trailerId }, { extraLoads = [], skipDriverBusy = false } = {}) {
  const out = [];
  const poOf = id => findPoAnywhere(id) || {};
  const label = x => x.poId === '__new__' ? x.id : `${x.id} (PO ${poOf(x.poId).poNumber || '—'}${poOf(x.poId).customer ? ', ' + poOf(x.poId).customer : ''})`;
  const drvName = id => (rosterDriver(id) || {}).name || id;
  const sameDay = [...store.loads, ...extraLoads].filter(x => x.id !== l.id && loadHoldsResources(x) && x.deliveryDate === l.deliveryDate);
  // Work begun on another day and still open holds its driver and truck
  // today too: a driver mid-haul on yesterday's load, or on a load the office
  // moved to tomorrow mid-haul, and the truck he is on. Planning a future day
  // against today's unfinished work is not a conflict.
  if (l.deliveryDate && l.deliveryDate <= todayStr()) {
    sameDay.push(...[...store.loads, ...extraLoads].filter(x => x.id !== l.id && loadHoldsResources(x) && x.deliveryDate && x.deliveryDate !== l.deliveryDate && loadWorkStarted(x) && (x.deliveryDate < l.deliveryDate || l.deliveryDate === todayStr())));
  }
  const whenBusy = other => other.deliveryDate === l.deliveryDate ? 'the same day' : other.deliveryDate < l.deliveryDate ? `unfinished since ${other.deliveryDate}` : `under way now (dated ${other.deliveryDate})`;
  const newDriver = driverId !== undefined ? driverId : l.truckId;
  if (driverId !== undefined && driverId !== l.truckId) {
    const open = openTripOf(l);
    const cur = l.driverName || drvName(l.truckId);
    if (open && l.truckId) out.push({ type: 'load-in-progress', loadId: l.id, message: `${cur} is mid-haul on this load (trip ${open.tripNum} of ${l.loadsAssigned}). Reassigning moves the remaining work${driverId ? ' to ' + drvName(driverId) : ''}; the trips already done stay on ${cur}'s record.` });
    if (driverId && !skipDriverBusy) {
      const busy = sameDay.find(x => x.truckId === driverId && loadMidTrip(x));
      if (busy) out.push({ type: 'driver-busy', loadId: busy.id, message: `${drvName(driverId)} is already mid-haul on ${label(busy)}.` });
    }
  }
  if (truckUnitId !== undefined && truckUnitId) {
    const other = sameDay.find(x => x.truckUnitId === truckUnitId && x.truckId && x.truckId !== newDriver);
    if (other) {
      const t = (store.trucks || []).find(x => x.id === truckUnitId);
      out.push({ type: 'truck-busy', loadId: other.id, message: `${t ? t.truckNum : truckUnitId} is on ${other.driverName || drvName(other.truckId)}'s load ${label(other)} ${whenBusy(other)}.` });
    }
  }
  if (trailerId !== undefined && trailerId) {
    const other = sameDay.find(x => x.trailerId === trailerId && x.truckId && x.truckId !== newDriver);
    if (other) {
      const t = (store.trailers || []).find(x => x.id === trailerId);
      out.push({ type: 'trailer-busy', loadId: other.id, message: `Trailer ${t ? t.number : trailerId} is on ${other.driverName || drvName(other.truckId)}'s load ${label(other)} ${whenBusy(other)}.` });
    }
  }
  return out;
}

app.post('/api/loads/:id/assign', reqMgr, async (req, res) => {
  const l = store.loads.find(x => x.id === req.params.id);
  if (!l) return res.status(404).json({ error: 'Load not found' });
  if (l.locked) return res.status(403).json({ error: 'Load is approved and locked' });
  if (l.voided) return res.status(409).json({ error: `This load is voided${l.voidReason ? ` (${l.voidReason})` : ''} — restore it first if it should be dispatched.`, code: 'load_voided' });
  const { driverId, truckUnitId, yardId, trailerId, force, reason } = req.body || {};

  // Validate every part first; nothing on the load changes until the whole
  // assignment is acceptable, so a refused truck cannot leave a changed trailer.
  let tr = null, drv = null, t = null, v = null;
  if (trailerId !== undefined) {
    tr = trailerId ? (store.trailers || []).find(x => x.id === trailerId) : null;
    if (trailerId && !tr) return res.status(400).json({ error: 'Unknown trailer' });
    if (tr && tr.active === false) return res.status(400).json({ error: `Trailer ${tr.number} is deactivated` });
    if (tr && (tr.status === 'maintenance' || tr.status === 'out-of-service')) return res.status(400).json({ error: `Trailer ${tr.number} is ${tr.status}` });
  }
  if (driverId !== undefined) {
    drv = driverId ? driverRoster().find(x => x.id === driverId) : null;   // active roster only
    if (driverId && !drv) return res.status(400).json({ error: 'Unknown or inactive driver' });
    const rd = driverId ? rosterDriver(driverId) : null;
    if (rd && rd.status === 'off') return res.status(400).json({ error: `${rd.name} is marked off today` });
  }
  if (truckUnitId !== undefined) {
    t = truckUnitId ? (store.trucks || []).find(x => x.id === truckUnitId) : null;
    if (truckUnitId && !t) return res.status(400).json({ error: 'Unknown truck' });
    if (t && t.active === false) return res.status(400).json({ error: `${t.truckNum} is deactivated` });
    if (t && (t.status === 'maintenance' || t.status === 'out-of-service')) return res.status(400).json({ error: `${t.truckNum} is ${t.status}` });
    // A held truck takes no assignment. `force` overrides conflicts, not a hold.
    if (t && refuseHeldTruck(res, t.id)) return;
  }
  // …and a driver is not put on a load whose truck is held: that is dispatching
  // the held truck by its other handle. Taking the driver off stays allowed.
  if (truckUnitId === undefined && driverId && l.truckUnitId && refuseHeldTruck(res, l.truckUnitId)) return;
  if (yardId !== undefined) {
    v = store.vendors.find(x => x.id === yardId);
    if (yardId && !v) return res.status(400).json({ error: 'Unknown pickup yard' });
    if (v && v.active === false) return res.status(400).json({ error: `${v.name} is inactive — mark it active on Vendors or pick another yard` });
  }
  // Two operators: the sheet says what it showed (base) for each field it
  // changes; a field another operator changed meanwhile is refused (409
  // stale_assignment) and the sheet reopens on the current state. Fields the
  // sheet did not touch merge as before. Never bypassed by `force` — that is
  // for conflicts the operator saw, not for ones hidden from him.
  const base = req.body && req.body.base && typeof req.body.base === 'object' ? req.body.base : null;
  if (base) {
    const poOf = store.pos.find(p => p.id === l.poId);
    const now = { driverId: l.truckId || null, truckUnitId: l.truckUnitId || null, yardId: resolvePickupYard(l, poOf).id || null, trailerId: l.trailerId || null };
    const word = { driverId: 'driver', truckUnitId: 'truck', yardId: 'yard', trailerId: 'trailer' };
    const label = (k, v) => k === 'driverId' ? (v ? (driverRoster().find(x => x.id === v) || {}).label || v : 'unassigned') : k === 'truckUnitId' ? (v ? ((store.trucks || []).find(x => x.id === v) || {}).truckNum || v : 'no truck') : k === 'yardId' ? (v ? ((store.vendors || []).find(x => x.id === v) || {}).name || v : 'none') : (v ? ((store.trailers || []).find(x => x.id === v) || {}).number || v : 'none');
    const stale = Object.keys(word).filter(k => k in base && req.body[k] !== undefined && (base[k] || null) !== now[k]);
    if (stale.length) return res.status(409).json({ error: `This load changed while the sheet was open — ${stale.map(k => `the ${word[k]} is now ${label(k, now[k])}`).join(', ')}. The sheet shows the current state; check it and confirm again.`, code: 'stale_assignment', stale: stale.map(k => word[k]), current: now });
  }
  const conflicts = assignmentConflicts(l, { driverId, truckUnitId, trailerId });
  if (conflicts.length && force !== true) {
    console.warn(`[assign] conflict refused (409) on ${l.id}: ${conflicts.map(c => c.message).join(' ')}`);
    return res.status(409).json({ error: conflicts.map(c => c.message).join(' '), code: 'assignment_conflict', conflicts });
  }

  const changes = {};
  if (conflicts.length) changes.conflictsOverridden = { types: conflicts.map(c => c.type), reason: String(reason || '').trim() };
  if (trailerId !== undefined) {
    changes.trailer = { from: (getTrailerForLoad(l) || {}).number || 'none', to: tr ? tr.number : 'none' };
    l.trailerId = tr ? tr.id : null;
  }
  if (driverId !== undefined) {
    changes.driver = { from: l.driverName || 'Unassigned', to: drv?.label || 'Unassigned' };
    // A load handed to another driver keeps the record of who did what: each
    // finished trip carries its own driver stamp, and the handover is written down.
    if (driverId !== l.truckId && l.truckId && (l.trips || []).length) {
      const open = openTripOf(l);
      l.reassignHistory = l.reassignHistory || [];
      l.reassignHistory.push({
        at: new Date().toISOString(), by: req.session.user.username,
        from: l.truckId, fromName: l.driverName || '', to: driverId || null, toName: drv?.label || '',
        atTrip: open ? open.tripNum : null,
        tripsDone: (l.trips || []).filter(x => x.timestamps && x.timestamps.completed).length,
        reason: String(reason || '').trim(),
      });
    }
    l.truckId = driverId || null;
    l.driverName = drv?.label || '';
    l.status = driverId ? (l.status === 'unassigned' ? 'active' : l.status) : 'unassigned';
  }
  if (truckUnitId !== undefined) {
    changes.truck = { from: (getTruckForLoad(l) || {}).truckNum || 'none', to: t?.truckNum || 'none' };
    l.truckUnitId = truckUnitId || null;
  }
  if (yardId !== undefined) {
    changes.yard = { from: resolvePickupYard(l, store.pos.find(p => p.id === l.poId)).name, to: v?.name || '' };
    l.vendorId = yardId || null;
    l.vendorName = v?.name || '';
    // actualYardId is a load-level mirror of the CURRENT trip's yard. A new
    // assignment must win over that mirror, otherwise the driver keeps seeing
    // the yard they used on the last completed trip. The permanent per-trip
    // record in trips[].actualYardId is deliberately left untouched — that is
    // delivery history and must never be rewritten.
    l.actualYardId = null;
    l.actualYardName = '';
    // Re-price against the new yard so cost follows the actual supplier.
    if (yardId) {
      const vr = resolveVendorRate(yardId, l.material);
      l.vendorRate = vr.price;
      l.vendorUnit = vr.unit;
      l.vendorRateIsDefault = vr.isDefault;
      l.vendorIsInternal = !!vr.isInternal;
      l.pricePerUnit = vr.price;
    }
  }

  logAction(req.session.user, 'quick-assigned-load', l.id, changes);
  // Tell the customer only when a driver was actually put on the load —
  // not when the truck or yard alone changed.
  if (changes.driver && l.truckId) {
    notifyLoadEvent(l, store.pos.find(p => p.id === l.poId), 'driverAssigned', { user: req.session.user.username });
  }
  await saveData();
  const po = store.pos.find(p => p.id === l.poId) || {};
  res.json({ success: true, load: l, pickup: resolvePickupYard(l, po), truck: getTruckForLoad(l), trailer: trailerPublic(getTrailerForLoad(l)), conflictsOverridden: conflicts.length ? conflicts.map(c => c.type) : undefined });
});
// ═══════════════════════════════════════════════════════════════════════════
// COSTING SETTINGS — unit model (P4) and operating rates (P5)
// ═══════════════════════════════════════════════════════════════════════════
// Reports which units are actually in use and which of them still have no
// quantity-per-load defined, so management can see exactly what to fill in.
app.get('/api/costing/settings', reqMgr, (req, res) => {
  const unitsInUse = new Map();
  store.loads.forEach(l => {
    [[l.vendorUnit, 'cost'], [l.customerUnit, 'revenue']].forEach(([u, side]) => {
      const k = unitKey(u || 'ton');
      if (!unitsInUse.has(k)) unitsInUse.set(k, { unit: k, side: new Set(), loads: 0, materials: new Set() });
      const e = unitsInUse.get(k);
      e.side.add(side); e.loads++; if (l.material) e.materials.add(l.material);
    });
  });
  const units = [...unitsInUse.values()].map(e => ({
    unit: e.unit,
    usedFor: [...e.side],
    loads: e.loads,
    materials: [...e.materials],
    qtyPerLoad: qtyPerLoad(e.unit, null),
    configured: qtyPerLoad(e.unit, null) != null,
  }));
  res.json({
    unitConfig: store.unitConfig,
    costRates: store.costRates,
    unitsInUse: units,
    // Units genuinely in use on real loads that cannot be priced: an
    // unconfigured quantity-per-load, or a measured unit (mile/hour) — those
    // need miles/hours recorded on each load rather than a setting.
    needsAttention: units.filter(u => !u.configured && u.loads > 0).map(u => u.unit),
    measuredUnits: MEASURED_UNITS,
    supportedUnits: SUPPORTED_UNITS,
    tonsPerLoadRule: TONS_PER_LOAD,
  });
});

app.put('/api/costing/units', reqMgr, async (req, res) => {
  const { byUnit, byMaterial } = req.body || {};
  const clean = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      if (v === '' || v === null) { out[unitKey(k)] = null; continue; }
      const n = Number(v);
      if (!isFinite(n) || n <= 0) return { error: `Quantity per load for "${k}" must be a positive number` };
      out[unitKey(k)] = n;
    }
    return { out };
  };
  // Everything is checked before anything changes: a bad material entry must not leave the unit table half-applied.
  let unitOut = null; const matOut = {};
  if (byUnit !== undefined) {
    const r = clean(byUnit);
    if (r.error) return res.status(400).json({ error: r.error });
    unitOut = r.out;
  }
  if (byMaterial !== undefined) {
    for (const [mat, units] of Object.entries(byMaterial || {})) {
      const r = clean(units);
      if (r.error) return res.status(400).json({ error: `${mat}: ${r.error}` });
      matOut[mat] = r.out;
    }
  }
  if (unitOut) store.unitConfig.byUnit = { ...store.unitConfig.byUnit, ...unitOut };
  for (const [mat, out] of Object.entries(matOut)) store.unitConfig.byMaterial[mat] = { ...(store.unitConfig.byMaterial[mat] || {}), ...out };
  logAction(req.session.user, 'updated-unit-config', '', { byUnit, byMaterial });
  await saveData();
  res.json({ success: true, unitConfig: store.unitConfig });
});

app.put('/api/costing/rates', reqMgr, async (req, res) => {
  const fields = ['driverWagePerHour', 'fuelPricePerGallon', 'truckMpgLoaded', 'truckCostPerMile'];
  const before = { ...store.costRates };
  // Everything is checked before anything changes: a bad later field must not leave an earlier one applied.
  const next = {};
  for (const f of fields) {
    if (!(f in (req.body || {}))) continue;
    const v = req.body[f];
    if (v === '' || v === null) { next[f] = null; continue; }
    const n = Number(v);
    if (!isFinite(n) || n < 0) return res.status(400).json({ error: `${f} must be a non-negative number` });
    next[f] = n;
  }
  Object.assign(store.costRates, next);
  store.costRates.updatedAt = new Date().toISOString();
  store.costRates.updatedBy = req.session.user.username;
  logAction(req.session.user, 'updated-cost-rates', '', { before, after: { ...store.costRates } });
  await saveData();
  res.json({ success: true, costRates: store.costRates });
});

// ═══════════════════════════════════════════════════════════════════════════
// CUSTOMER NOTIFICATIONS — Gmail
// ═══════════════════════════════════════════════════════════════════════════
app.get('/api/notifications/status', reqMgr, (req, res) => {
  res.json({
    mailer: mailer.status(),
    eventKeys: Object.keys(DEFAULT_NOTIFY_EVENTS),
    posEnabled: store.pos.filter(p => p.notifications && p.notifications.enabled).length,
    totalPos: store.pos.length,
  });
});

// Verify the Gmail credentials without emailing a customer.
app.post('/api/notifications/verify', reqMgr, async (req, res) => {
  const r = await mailer.verify();
  res.json(r);
});

// Send a test message to the signed-in dispatcher (or a given address).
// `force` bypasses the dry-run flag — this is the one path where that is safe,
// because the operator chose the recipient themselves.
app.post('/api/notifications/test', reqMgr, async (req, res) => {
  const to = (req.body?.to || '').trim();
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'A valid email address is required' });
  const { subject, text, html } = mailer.buildMessage('delivered', {
    customer: 'Test Customer', jobName: 'Test Job', address: '123 Example St', city: 'Fresno',
    material: '3/4 Rock', loadNum: 1, totalLoads: 1, truckNum: 'Truck #12',
    yardName: 'VBT Yard', poNumber: 'PO-TEST',
    when: new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }),
    note: 'This is a test from Valley Best Dispatch. No real delivery is involved.',
  });
  const r = await mailer.send({ to, subject: '[TEST] ' + subject, text, html, force: true });
  logNotification({ event: 'test', to, subject, status: r.sent ? 'sent' : 'failed', reason: r.error || '', messageId: r.messageId || '', triggeredBy: req.session.user.username });
  await saveData();
  res.json(r.sent ? { success: true, messageId: r.messageId } : { error: r.error || 'Send failed' });
});

// Per-PO settings
app.get('/api/pos/:id/notifications', reqMgr, (req, res) => {
  const po = store.pos.find(p => p.id === req.params.id);
  if (!po) return res.status(404).json({ error: 'PO not found' });
  ensureNotifyCfg(po);
  const cust = store.customers.find(c => (c.name || '').toLowerCase().trim() === (po.customer || '').toLowerCase().trim());
  res.json({
    notifications: po.notifications,
    eventKeys: Object.keys(DEFAULT_NOTIFY_EVENTS),
    // Offer the customer-master email as a starting point, don't auto-use it
    suggestedEmail: cust?.email || '',
    mailer: mailer.status(),
  });
});

app.put('/api/pos/:id/notifications', reqMgr, async (req, res) => {
  const po = store.pos.find(p => p.id === req.params.id);
  if (!po) return res.status(404).json({ error: 'PO not found' });
  ensureNotifyCfg(po);
  const b = req.body || {};

  // Everything is checked before anything changes: a refused request must not
  // leave the contact list emptied or the events switched.
  let clean = null;
  if (b.contacts !== undefined) {
    if (!Array.isArray(b.contacts)) return res.status(400).json({ error: 'contacts must be a list' });
    clean = [];
    for (const c of b.contacts) {
      const email = String(c?.email || '').trim();
      if (!email) continue;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: `"${email}" is not a valid email address` });
      clean.push({ name: String(c.name || '').trim(), email });
    }
  }
  let ev = null;
  if (b.events !== undefined) {
    ev = { ...po.notifications.events };
    for (const [k, v] of Object.entries(b.events || {})) {
      if (k in DEFAULT_NOTIFY_EVENTS) ev[k] = !!v;
    }
  }
  // Refuse to arm notifications with nowhere to send them — otherwise the
  // dispatcher believes the customer is being kept informed and they are not.
  if (b.enabled !== undefined && b.enabled && !(clean !== null ? clean : po.notifications.contacts).length) {
    return res.status(400).json({ error: 'Add at least one customer email before turning updates on' });
  }
  if (clean !== null) po.notifications.contacts = clean;
  if (ev !== null) po.notifications.events = ev;
  if (b.enabled !== undefined) po.notifications.enabled = !!b.enabled;

  logAction(req.session.user, 'updated-po-notifications', po.id, {
    poNumber: po.poNumber, enabled: po.notifications.enabled,
    contacts: po.notifications.contacts.length,
    events: Object.entries(po.notifications.events).filter(([, v]) => v).map(([k]) => k),
  });
  await saveData();
  res.json({ success: true, notifications: po.notifications });
});

app.get('/api/notifications/log', reqMgr, (req, res) => {
  const f = req.query || {};
  let items = [...(store.notificationLog || [])];
  if (f.poId)   items = items.filter(e => e.poId === f.poId);
  if (f.loadId) items = items.filter(e => e.loadId === f.loadId);
  if (f.status) items = items.filter(e => e.status === f.status);
  items.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  res.json({ items: items.slice(0, Math.min(parseInt(f.limit || '300', 10) || 300, 2000)) });
});

// ── RESILIENCE ───────────────────────────────────────────────────────────────
// Drivers are in the field and the dispatcher may be on a phone. One bad
// request must degrade to a 500 for that caller — never take the whole
// dispatch system offline for everyone.
// ── WEEKLY SCHEDULE (schedule.js) ────────────────────────────────────────────
function canonicalCustomer(name) {
  const norm = x => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim(); const k = norm(name); if (!k) return '';
  const c = (store.customers || []).find(x => norm(x.name) === k); return c ? c.name : String(name).replace(/\s+/g, ' ').trim();
}
function createSchedulePo(b, user) {
  if (!(store.customers || []).some(c => customerKey(c.name) === customerKey(b.customer))) (store.customers = store.customers || []).push({ id: genId('cust', id => store.customers.some(c => c.id === id)), name: b.customer, code: '', address: b.address, city: b.city, phone: '', email: '', notes: '', active: true, createdAt: new Date().toISOString() });
  const yard = store.vendors.find(v => v.id === b.plannedVendorId);
  const key = jobsiteKey(b.address, b.city);
  const pin = (b.address || b.city) ? bestJobsitePin([...store.pos, ...(store.archive || []).flatMap(x => x.pos || [])].filter(x => customerKey(x.customer) === customerKey(b.customer) && jobsiteKey(x.address, x.city) === key)) : null;
  const po = { ...(pin ? { geo: { ...pin.geo, inheritedFromPoId: pin.po.id, inheritedBy: 'same-address' } } : {}), id: uniqueTimeId('PO', id => !!findPoAnywhere(id)), poNumber: b.poNumber || nextAutoPoNumber(), customer: b.customer, job: b.job, jobCode: b.jobCode, address: b.address, city: b.city,
    deliveryDate: b.deliveryDate, pickup: yard ? yard.name : 'VBT Yard', plannedVendorId: b.plannedVendorId || 'vbt', notes: '', status: b.deliveryDate > todayStr() ? 'scheduled' : 'active', materials: [], notifications: { enabled: false, contacts: [], events: { ...DEFAULT_NOTIFY_EVENTS } }, createdAt: new Date().toISOString(), fromSchedule: true };
  store.pos.push(po);
  logAction(user, 'created-po', po.id, { poNumber: po.poNumber, customer: po.customer, from: 'weekly schedule' });
  return po;
}
const schedule = require('./schedule')(app, {
  reqMgr, store: () => store, save: () => saveData(), today: todayStr, log: logAction, genId, materials: MATERIALS,
  rollback: () => { const n = persistence.rollbacks; rollbackStore(new Error('schedule change refused part-way')); persistence.rollbacks = n; },   // a refusal, not a failed save
  allLoads: allLoadsWithArchive, completedTripCount, isOperational: loadIsOperational, makeLoad: makeLoadForPo, calendarRows, truckHold, holdMessage: HOLD_MSG, conflicts: assignmentConflicts,
  findPo: id => findPoAnywhere(id), findPoByNumber, jobsiteKey, customerKey, canonicalCustomer, createPo: createSchedulePo,
  refreshPo: id => { const po = store.pos.find(p => p.id === id); if (po) { po.materials = poMaterialsFromLoads(id); if (store.loads.some(l => l.poId === id && !l.voided)) po.status = poStatusFromLoads(po); } },
  // Work not begun follows its order: the material's price, the yard's cost, the tons.
  repriceLoad: (l, { material, yardId, tonsPerLoad }) => {
    if (material !== l.material) { const r = resolveCustomerRate((findPoAnywhere(l.poId) || {}).customer, material); l.material = material; l.customerRate = r.price; l.customerUnit = r.unit; l.customerRateIsDefault = r.isDefault; }
    const v = store.vendors.find(x => x.id === yardId), vr = resolveVendorRate(yardId, material);
    l.vendorId = yardId; l.vendorName = v ? v.name : ''; l.vendorRate = vr.price; l.vendorUnit = vr.unit; l.vendorRateIsDefault = vr.isDefault; l.vendorIsInternal = !!vr.isInternal; l.pricePerUnit = vr.price;
    l.tonsPerLoad = tonsPerLoad ? Math.round(tonsPerLoad * 100) / 100 : qtyPerLoad('ton', material);
  },
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // A malformed or oversized request body is the caller's mistake, not ours.
  // Returning 500 for it hides real server faults in the noise.
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    console.warn(`[bad request] ${req.method} ${req.originalUrl}: ${err.message}`);
    return res.status(400).json({ error: 'Malformed JSON in request body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Upload too large (limit 25MB)' });
  }
  console.error(`[express error] ${req.method} ${req.originalUrl}:`, err && err.stack || err);
  // Keep the last few failures in memory and surface them on /healthz, so a
  // generic 500 can be traced without access to the host's log stream.
  const ref = 'E' + Date.now().toString(36).slice(-6).toUpperCase();
  const dbErr = isDbError(err);
  if (dbErr) noteDbFailure(err);
  const frame = String(err && err.stack || '').split('\n').slice(1).find(l => l.includes('server.js') || l.includes('qb.js') || l.includes('mailer.js') || l.includes('geocode.js'));
  recentErrors.unshift({
    ref, at: new Date().toISOString(), method: req.method, path: req.originalUrl.split('?')[0],
    role: req.session?.user?.role || 'anonymous', kind: dbErr ? 'database' : 'application', message: String(err && err.message || err).slice(0, 300),
    where: frame ? frame.trim().replace(/^at\s+/, '').replace(__dirname + '/', '') : '',
  });
  if (recentErrors.length > 10) recentErrors.length = 10;
  if (dbErr) {
    const msg = err.userMessage
      ? `${err.userMessage} (reference ${ref})`
      : `Database unreachable — reference ${ref}. The dispatch data is safe; retry in a moment or check /healthz.`;
    return res.status(503).json({ error: msg, ref, reason: 'database_unreachable' });
  }
  res.status(500).json({ error: `Server error — please retry. If it persists, check the server log. (ref ${ref})`, ref });
});
const recentErrors = [];

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection] staying alive:', reason && reason.stack || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException] staying alive:', err && err.stack || err);
});

// ── STARTUP ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
(async () => {
  await initPg();
  await seedDefaultCompanyAndUsers();
  try {
    await loadData();
    await auditDefaultPasswords();
    await snapshotBootStore();
    // Ids never rewind: the counters in the row are raised to the high-water
    // marks kept outside it and to the highest id on record before anything
    // is issued. A rolled-back row or an older restore cannot reset them.
    await loadIdHighWater();
    reconcileIdCounters();
    // Derived PO statuses are corrected once here, in memory; the first real
    // save persists them. Reads never save (I21).
    const stalePos = reconcilePoStatuses();
    if (stalePos.length) console.log(`[boot] Reconciled ${stalePos.length} stale PO status(es); persisted with the next save`);
    lastGoodJson = JSON.stringify(store);   // the rollback point until the first successful save
    await pruneLocationHistory();
    setInterval(pruneLocationHistory, 24 * 60 * 60 * 1000).unref();
    // Telemetry tables and the in-memory latest positions; retention nightly.
    try {
      await linxup.init();
      const lp = await linxup.prune(); if (lp.dropped || lp.thinned) console.log(`[linxup] retention: dropped ${lp.dropped}, thinned ${lp.thinned}`);
      setInterval(() => linxup.prune().catch(e => console.error('[linxup] prune failed:', e.message)), 24 * 60 * 60 * 1000).unref();
      console.log(`✓ Linxup telemetry ${linxup.enabled ? 'ON' : 'off (no LINXUP_WEBHOOK_TOKEN)'} — ${linxup.trackers.size} tracker(s) known`);
    } catch (e) { console.error('[linxup] init failed (telemetry unavailable until restart):', e.message); }
  } catch (e) {
    // Fail SAFE, not fail closed: the process stays up so /healthz and the
    // dispatcher's screen show exactly what happened and an admin can restore
    // a backup — but every read of dispatch data and every write is refused
    // (see the lock middleware and saveData) until a load succeeds.
    persistence.loaded = false;
    persistence.loadError = e.message;
    console.error('✗ STORE LOAD FAILED — running LOCKED, nothing will be written:', e.message);
  }
  app.listen(PORT, () => {
    console.log(`VBT Dispatch on port ${PORT}${persistence.loaded ? '' : ' (LOCKED — store not loaded)'}`);
    if (!pg) console.warn('⚠ No Postgres — data will reset on redeploy');
  });
})();
