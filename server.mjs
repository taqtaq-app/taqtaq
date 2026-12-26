/*
 * طق طق — السيرفر (شريحة أولى + شاشات التطبيق على نفس العنوان)
 * Zero-dependency Node.js server: accounts, ride requests, captain accept,
 * status changes, and live push over Server-Sent Events.
 *
 * Run:  node server.mjs            (defaults to port 8100)
 * Data: ./data/db.json             (JSON store; the shape mirrors the future Postgres tables)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import webpush from 'web-push';

const PORT = Number(process.env.PORT || 8100);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(ROOT, 'public');
/* the built app (one self-contained HTML file) is served at / so a phone that
   opens the site URL gets the app, and the API lives under /api on the same origin */
const APP_FILE = process.env.APP_FILE || path.join(ROOT, 'app.html');

/* ---------------- store ---------------- */

const empty = () => ({ captains: {}, rides: {}, suggestions: {}, lines: {}, photos: {}, admins: {}, sessions: {}, seq: 0 });
let db = empty();

/* Two backends behind the same calls:
   - DATABASE_URL set  -> Postgres (Neon). The whole document is one jsonb row, written
     on every change. This is what survives a restart on Render, whose disk is wiped.
   - DATABASE_URL unset -> the JSON file (laptop, the local two-phone test). */
const DATABASE_URL = process.env.DATABASE_URL || '';
/* مفتاح لوحة المراجعة. بيتحط في إعدادات Render وفي الخزنة، ومش بيوصل للتطبيق. */
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
let pool = null;
let writeChain = Promise.resolve();

function normalize(doc) {
  const d = doc && typeof doc === 'object' ? doc : empty();
  for (const k of ['captains', 'rides', 'suggestions', 'lines', 'photos', 'admins', 'sessions', 'subs', 'delreq']) if (!d[k]) d[k] = {};
  if (!d.settings || typeof d.settings !== 'object') d.settings = {};
  if (!d.settings.tariffs || typeof d.settings.tariffs !== 'object') d.settings.tariffs = {};
  if (!d.seq) d.seq = 0;
  if (!d.gone || typeof d.gone !== 'object') d.gone = {};
  if (!d.gone.captains || typeof d.gone.captains !== 'object') d.gone.captains = {};
  /* اللي اتحذف نهائي مبيرجعش حتى لو نسخة قديمة كتبته تاني */
  for (const id of Object.keys(d.gone.captains)) delete d.captains[id];
  return d;
}
function load() {
  try { db = normalize(JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); }
  catch { db = normalize(empty()); }   /* مستند جديد: لازم يعدي على normalize زي أي مستند */
}
async function initStore() {
  if (!DATABASE_URL) { load(); await migratePhotos(); console.log('store: file ' + DB_FILE); return; }
  const { default: pg } = await import('pg');
  const local = /localhost|127\.0\.0\.1/.test(DATABASE_URL);
  pool = new pg.Pool({ connectionString: DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false }, max: 4 });
  await pool.query('create table if not exists taqtaq_store (id text primary key, doc jsonb not null, updated_at timestamptz not null default now())');
  await pool.query('create table if not exists taqtaq_photo (captain_id text not null, kind text not null, data text not null, created_at timestamptz not null default now(), primary key (captain_id, kind))');
  const r = await pool.query("select doc from taqtaq_store where id = 'db'");
  db = normalize(r.rows.length ? r.rows[0].doc : null);
  if (!r.rows.length) save();
  await migratePhotos();
  console.log('store: postgres');
}
/* الحفظ كان بيستبدل المستند كله: أي نسختين من السيرفر (وقت النشر مثلاً) كل
   واحدة بتكتب نسختها، فاللي معاه ذاكرة أقدم بيمسح كباتن ومشاوير اتحفظت بعده.
   بقى الحفظ دمج على مستوى المجموعات: اللي إحنا شايفينه بيكسب في السجل الواحد،
   واللي عندنا مش شايفينه (اتكتب من نسخة تانية) بيفضل موجود. */
const MAP_KEYS = ['captains', 'rides', 'suggestions', 'lines', 'photos', 'admins', 'sessions', 'subs', 'delreq', 'settings'];
/* الدمج بيعيد أي سجل مش موجود في الكتابة الجديدة، يعني الحذف كان بيترجع تاني
   مع أول كتابة من نسخة قديمة. «gone» بيسجل اللي اتحذف نهائي، والدمج بيشيله
   بعد ما يدمج. المشاوير زي ما هي، الحذف هنا للكباتن بس. */
const GONE_SUB = `(select coalesce(array_agg(k), '{}'::text[]) from jsonb_object_keys(coalesce($1::jsonb->'gone'->'captains', '{}'::jsonb)) k)`;
const MERGE_SQL = (() => {
  const parts = MAP_KEYS
    .map((k) => (k === 'captains'
      ? `'captains', ((coalesce(taqtaq_store.doc->'captains', '{}'::jsonb) || coalesce($1::jsonb->'captains', '{}'::jsonb)) - ${GONE_SUB})`
      : `'${k}', coalesce(taqtaq_store.doc->'${k}', '{}'::jsonb) || coalesce($1::jsonb->'${k}', '{}'::jsonb)`))
    .join(', ');
  const drop = MAP_KEYS.map((k) => ` - '${k}'`).join('') + " - 'seq' - 'gone'";
  return `insert into taqtaq_store (id, doc) values ('db', $1::jsonb)
    on conflict (id) do update set doc = ((taqtaq_store.doc${drop}) || jsonb_build_object(${parts}, 'gone', coalesce(taqtaq_store.doc->'gone', '{}'::jsonb) || coalesce($1::jsonb->'gone', '{}'::jsonb), 'seq', greatest(coalesce((taqtaq_store.doc->>'seq')::bigint, 0), coalesce(($1::jsonb->>'seq')::bigint, 0)))), updated_at = now()`;
})();

function save() {
  if (!pool) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
    return;
  }
  const doc = JSON.stringify(db);
  writeChain = writeChain
    .then(() => pool.query(MERGE_SQL, [doc]))
    .catch((e) => console.error('postgres save failed:', e.message));
  return writeChain;
}
/* Wait for every queued write before the response goes out, so a ride the rider
   was told about is already in the database when the process dies (Render spins
   the free instance down, and every deploy replaces it). */
/* flush() بيكتب اللي في الذاكرة دلوقتي وينتظر لحد ما يوصل للداتابيز.
   قبل كده كان بيستنى آخر كتابة اتعملت بس، فأي مسار بيعدّل ويستدعي flush من غير
   ما يستدعي save كان التعديل بيضيع (حسابات المشرفين، الجلسات، التسعيرة، الأبونيات،
   أحداث الكابتن). دلوقتي flush = save + انتظار، فأي مسار بيستدعيه بيحفظ فعلاً. */
async function flush() {
  try { await save(); } catch (e) { console.error('flush failed:', e.message); }
}
function nextId(prefix) {
  db.seq = (db.seq || 0) + 1;
  return prefix + '-' + String(db.seq).padStart(4, '0');
}
/* ---------------- صور الكابتن: برّه مستند الطلب ----------------
   الصور كانت متخزنة جوه المستند، والمستند بيتكتب كله مع أي تغيير
   (يعني مع كل خطوة في أي مشوار). دلوقتي كل صورة ليها صف لوحدها،
   والمستند فضل صغير، والحفظ بقى سريع. */
async function savePhotos(captainId, photos) {
  for (const kind of Object.keys(photos)) {
    const data = photos[kind];
    if (!data) continue;
    if (pool) {
      await pool.query(
        'insert into taqtaq_photo (captain_id, kind, data) values ($1, $2, $3) on conflict (captain_id, kind) do update set data = $3',
        [captainId, kind, data]
      );
    } else {
      db.photos[captainId + ':' + kind] = data;
    }
  }
  if (!pool) save();
}
async function getPhoto(captainId, kind) {
  if (pool) {
    const r = await pool.query('select data from taqtaq_photo where captain_id = $1 and kind = $2', [captainId, kind]);
    return r.rows.length ? r.rows[0].data : null;
  }
  return db.photos[captainId + ':' + kind] || null;
}
/* صور البطاقة والرخصة بتتاخد للتحقق بس. أول ما القرار يتاخد (موافقة أو رفض)
   الصور بتتمسح من التخزين، والسجل بيفضل فيه إن الكابتن اتأكد منه ومتى.
   مفيش نسخة من الصورة بتفضل في أي مكان بعد كده. */
async function clearPhotos(captainId) {
  let n = 0;
  if (pool) {
    const r = await pool.query('delete from taqtaq_photo where captain_id = $1', [captainId]);
    n = r.rowCount || 0;
  } else {
    for (const k of Object.keys(db.photos || {})) if (k.indexOf(captainId + ':') === 0) { delete db.photos[k]; n++; }
    save();
  }
  return n;
}
async function photoKinds(captainId) {
  if (pool) {
    const r = await pool.query('select kind from taqtaq_photo where captain_id = $1', [captainId]);
    return r.rows.map((x) => x.kind);
  }
  return Object.keys(db.photos || {}).filter((k) => k.indexOf(captainId + ':') === 0).map((k) => k.split(':')[1]);
}
/* جرد بسيط لصاحب المشروع: أي سجل كابتن لسه فيه صورة، عشان ما يتراكمش صور في السكات. */
async function photosAudit() {
  const out = [];
  if (pool) {
    const r = await pool.query('select captain_id, kind from taqtaq_photo order by captain_id');
    const by = {};
    for (const row of r.rows) { by[row.captain_id] = by[row.captain_id] || []; by[row.captain_id].push(row.kind); }
    for (const id of Object.keys(by)) out.push({ id, kinds: by[id], exists: !!db.captains[id] });
    return out;
  }
  const by = {};
  for (const k of Object.keys(db.photos || {})) {
    const i = k.indexOf(':');
    const id = k.slice(0, i), kind = k.slice(i + 1);
    by[id] = by[id] || []; by[id].push(kind);
  }
  for (const id of Object.keys(by)) out.push({ id, kinds: by[id], exists: !!db.captains[id] });
  return out;
}

/* أي كابتن قديم لسه بصور جوه المستند: ننقلهم مرة واحدة عند التشغيل. */
async function migratePhotos() {
  let moved = 0;
  for (const c of Object.values(db.captains)) {
    const photos = {};
    if (c.idPhoto) { photos.id = c.idPhoto; delete c.idPhoto; }
    if (c.platePhoto) { photos.plate = c.platePhoto; delete c.platePhoto; }
    if (Object.keys(photos).length) {
      await savePhotos(c.id, photos);
      c.hasIdPhoto = !!photos.id || !!c.hasIdPhoto;
      c.hasPlatePhoto = !!photos.plate || !!c.hasPlatePhoto;
      moved++;
    }
  }
  if (moved) { save(); console.log('photos moved out of the document:', moved); }
}

const token = () => crypto.randomBytes(18).toString('base64url');
const now = () => new Date().toISOString();

/* ---------------- push (SSE) ---------------- */

const clients = new Set(); // {res, role, rideId, captainId}

function sseSend(c, event, data) {
  try {
    c.res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  } catch {
    clients.delete(c);
  }
}
/* مين الطلب اتسلّم له فعلاً وإمتى — قبل كده الرقم كان على مستوى الخط
   والطلب اللي مات والشاشة مقفولة كان بيتحسب على الكابتن ظلم. */
/* حدود اليوم والشهر بتوقيت القاهرة — الرقم لازم يتقفل زي ما الكابتن شايفه على تليفونه */
const CAIRO_TZ = 'Africa/Cairo';
function cairoOffsetMs(d) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: CAIRO_TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d);
  const o = {};
  parts.forEach((x) => { o[x.type] = x.value; });
  const asUTC = Date.UTC(+o.year, +o.month - 1, +o.day, (+o.hour) % 24, +o.minute, +o.second);
  return asUTC - d.getTime();
}
function cairoStartOfDay(d) {
  const off = cairoOffsetMs(d);
  const t = d.getTime() + off;
  return Math.floor(t / 86400000) * 86400000 - off;
}
function cairoStartOfMonth(d) {
  const off = cairoOffsetMs(d);
  const t = new Date(d.getTime() + off);
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) - off;
}
/* ملخص كاش الكابتن: من المشاوير الحقيقية بس، ومفيش أي رصيد عند التطبيق */
function captainSummary(list, capId, offersFrom) {
  /* الأرقام اللي مش على مشاويره هو (طلبات عدّت من غير قبول) بتتحسب من كل المشاوير
     اللي فيها عرض ليه، مش من اللي اتقبلت بس. */
  const src = Array.isArray(offersFrom) ? offersFrom : list;
  const nowD = new Date();
  const today = cairoStartOfDay(nowD);
  const week = today - 6 * 86400000;
  const month = cairoStartOfMonth(nowD);
  const at = (r) => Date.parse(r.endedAt || r.createdAt || 0) || 0;
  const win = (from) => {
    let cash = 0, done = 0, cancelled = 0, missed = 0, unconfirmed = 0, unable = 0;
    /* كل خط لوحده: الكابتن بيسأل «كسبت كام النهاردة» و«من أنهي خط» */
    const lines = {};
    for (const r of list) {
      if (at(r) < from) continue;
      if (r.voided) continue;   /* مشوار تجربة اتشال من حساب الكابتن */
      if (r.status === 'completed') {
        done++; const f = Number(r.fare) || 0; cash += f;
        const k = r.corridor || '';
        if (!lines[k]) lines[k] = { cash: 0, done: 0 };
        lines[k].cash += f; lines[k].done++;
      }
      else if (r.status === 'cancelled') cancelled++;
    }
    for (const r of src) {
      if (at(r) < from || r.status !== 'expired') continue;
      const o = (r.offers || {})[capId];
      if (!o) continue;
      if (o.unableAt) unable++;
      else if (o.seenAt) missed++;
      else unconfirmed++;
    }
    return { cash, done, cancelled, missed, unconfirmed, unable, lines, from: new Date(from).toISOString() };
  };
  return { today: win(today), week: win(week), month: win(month), all: win(0) };
}

/* لكل طلب ولكل كابتن: اتسلم له إمتى، شافه، مسّيه، ولا كان مش قادر يرد.
   ده اللي بيتبني عليه «محدش قبله» وتقييم الكابتن بعدين. */
function offerTo(ride, capId) {
  if (!ride || !capId || ride.status !== 'requested') return null;
  ride.offers = ride.offers || {};
  ride.deliveries = ride.deliveries || {};
  if (!ride.offers[capId]) {
    const at = now();
    ride.offers[capId] = { offeredAt: at, seenAt: null, unableAt: null, unableNote: '', ignoredAt: null };
    ride.deliveries[capId] = at;
    save();
  }
  return ride.offers[capId];
}
function markDelivered(ride, capId) { offerTo(ride, capId); }
function deliverToConnected(ride) {
  for (const c of [...clients]) {
    if (c.role !== 'captain' || !c.captainId || !sameCorridor(c, ride.corridor)) continue;
    const cap = db.captains[c.captainId];
    if (cap && cap.online === false) continue;
    markDelivered(ride, c.captainId);
  }
}

function broadcast(event, data, filter) {
  for (const c of [...clients]) if (!filter || filter(c)) sseSend(c, event, data);
}
/* الكباتن المتوصلين دلوقتي على الخط ده: شاشة الكابتن مفتوحة على السيرفر
   (SSE) وحسابه متوافق عليه. الرقم ده هو اللي بيقول للراكب إذا فيه حد
   فعلاً على الخط ولا مفيش. */
function onlineCaptains(corridor) {
  const seen = new Set();
  for (const c of clients) {
    if (c.role !== 'captain' || !c.captainId) continue;
    const cap = db.captains[c.captainId];
    if (!cap || (cap.status || 'approved') !== 'approved') continue;
    /* «متاح للطلبات» بقى حالة واحدة على السجل: الشاشة والتوكن والاستقبال كلهم بيقروا منها */
    if (cap.online === false) continue;
    if (corridor && cap.corridor && cap.corridor !== corridor) continue;
    seen.add(cap.id);
  }
  return seen.size;
}
/* كابتن فتح أو قفل شاشته: نبلّغ الركاب المستنيين على الخط عشان شاشتهم تتحدث */
function notifyWaiting() {
  for (const r of Object.values(db.rides)) {
    if (r.status !== 'requested') continue;
    broadcast('ride.updated', riderPayload(r), (c) => c.role === 'rider' && c.rideId === r.id);
  }
}

function publicRide(r) {
  return {
    id: r.id,
    status: r.status,
    from: r.from,
    to: r.to,
    corridor: r.corridor || '',
    stop: r.stop || r.to,
    km: r.km,
    fare: r.fare,
    option: r.option,
    fareMode: r.fareMode || '',
    riderName: r.riderName,
    captain: r.captainId && db.captains[r.captainId]
      ? {
          id: r.captainId,
          name: db.captains[r.captainId].name,
          plate: db.captains[r.captainId].plate,
          rating: db.captains[r.captainId].rating,
        }
      : null,
    /* عدد الكباتن المتوصلين على الخط دلوقتي */
    online: onlineCaptains(r.corridor),
    /* مفيش أرقام تليفون بتطلع للطرف التاني: الراكب والكابتن بيتكلموا جوّه التطبيق */
    chatOpen: liveOn(r),
    /* نقطة الاستلام: موقع الراكب اللي بعته بنفسه، أو الموقف لو طلب من الموقف */
    pickup: r.pickup || null,
    pickupKind: r.pickupKind || 'stand',
    fareBase: (typeof r.fareBase === 'number') ? r.fareBase : r.fare,
    pickupFee: r.pickupFee || 0,
    pickupLabel: r.pickupLabel || '',
    etaMin: r.etaMin || null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    history: r.history,
  };
}

/* موقع الراكب اللي بعته هو: الكابتن اللي لسه ما قبلش الطلب بيشوف نقطة تقريبية
   (حوالي كيلومتر) عشان يعرف المشوار بعيد عنه قد إيه، والنقطة بالظبط بتظهر
   للكابتن اللي قبل المشوار بس. */
function approxPoint(p) {
  const la = Number(p && p.lat), lo = Number(p && p.lon);
  if (!isFinite(la) || !isFinite(lo)) return null;
  return { lat: Math.round(la * 100) / 100, lon: Math.round(lo * 100) / 100 };
}
function captainPayload(r, capId) {
  const out = publicRide(r);
  if (r.pickupKind === 'rider' && r.pickup) {
    const mine = !!(r.captainId && r.captainId === capId);
    out.pickupExact = mine;
    if (!mine) out.pickup = approxPoint(r.pickup);
  }
  /* رقم الراكب: للكابتن اللي قبل المشوار بس، وبعد القبول */
  if (liveOn(r) && r.captainId && r.captainId === capId) out.riderPhone = r.riderPhone || '';
  return out;
}
/* نفس المشوار من ناحية الراكب: رقم الكابتن بيظهر بعد القبول بس.
   الأرقام بتتقفل أول ما المشوار يخلص أو يتلغي. */
function riderPayload(r) {
  const out = publicRide(r);
  if (liveOn(r) && r.captainId && db.captains[r.captainId]) {
    const ph = db.captains[r.captainId].phone || '';
    if (out.captain && ph) out.captain = Object.assign({}, out.captain, { phone: ph });
  }
  return out;
}
function broadcastCaptains(event, ride) {
  for (const c of [...clients]) {
    if (c.role !== 'captain' || !c.captainId) continue;
    if (!sameCorridor(c, ride.corridor)) continue;
    const cap = db.captains[c.captainId];
    if (cap && cap.online === false) continue;
    sseSend(c, event, captainPayload(ride, c.captainId));
  }
}

function applyCapLoc(ride, b) {
  // الكابتن ممكن يبعت lat/lon فاضية لو مفيش GPS — منحسبش مسافة من (0,0)
  if (!b || b.lat == null || b.lon == null) return;
  const lat = Number(b.lat), lon = Number(b.lon);
  if (!isFinite(lat) || !isFinite(lon)) return;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
  if (lat === 0 && lon === 0) return;
  ride.capLoc = { lat, lon };
  const pk = ride.pickup;
  if (pk && pk.lat != null && pk.lon != null && isFinite(Number(pk.lat)) && isFinite(Number(pk.lon))) {
    const km = haversineKm(lat, lon, Number(pk.lat), Number(pk.lon));
    // مسافة مستحيلة = قراية GPS غلط، منعرضش رقم وهمي
    if (isFinite(km) && km <= 60) ride.etaMin = Math.max(2, Math.round((km / 18) * 60 + 1));
  }
}


/* ---------- كلام المشوار وموقع الكابتن ----------
   الاتنين عايشين جوه سجل المشوار نفسه: مفيش جدول جديد ومفيش نسخة تانية
   على السيرفر. وأول ما المشوار يخلص بيتمسحوا من السجل، وبيفضل عدد الرسايل
   كرقم في سجل المشوار وبس. */
const LIVE_STATES = ['accepted', 'arrived', 'started'];
const CHAT_MAX = 300;
const CHAT_KEEP = 120;
function liveOn(ride) { return !!ride && LIVE_STATES.includes(ride.status); }
function liveWho(ride, req, url, b) {
  const t = String((b && b.token) || (url && url.searchParams.get('token')) || req.headers['x-captain-token'] || '');
  if (t && ride.riderToken && same(t, ride.riderToken)) return 'rider';
  if (t) {
    const cap = Object.values(db.captains).find((x) => x.token && x.token === t);
    if (cap && ride.captainId === cap.id) return 'captain';
  }
  const lc = linkedCaptain(adminFromBody(req, url, b));
  if (lc && ride.captainId === lc.id) return 'captain';
  return '';
}
function liveClear(ride) {
  if (!ride) return;
  if (Array.isArray(ride.chat) && ride.chat.length) ride.chatCount = ride.chat.length;
  delete ride.chat;
  delete ride.capPos;
}

/* ---------------- اقتراحات الخطوط ---------------- */

/* ---------- هوية المشرف ----------
   كل مشرف ليه حساب باسم وباسورد، والجلسة بتدوم 12 ساعة. كل عملية إدارية بتتسجل
   باسم اللي عملها، عشان يبقى فيه مسؤول عن كل قرار.
   مفتاح المالك القديم (ADMIN_TOKEN) لسه شغال كطريق طوارئ، وبيتسجل باسم «المالك». */
const SESSION_HOURS = 12;

function hashPass(pw, salt) { return crypto.scryptSync(String(pw), String(salt), 32).toString('hex'); }
function sha(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function same(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch { return false; }
}

/* صلاحيتين للمشرفين، منفصلين: مدير التشغيل بيشوف المشاوير والكباتن والموافقات،
   ومدير النظام هو الوحيد اللي بيلمس الصلاحيات والإعدادات الحساسة. صاحب المشروع
   بمفتاحه القديم فوق الاتنين. */
const ADMIN_ROLES = { ops: 'مدير تشغيل', sys: 'مدير النظام' };
function adminFrom(req, url, b) {
  const t = String((b && b.token) || url.searchParams.get('token') || req.headers['x-admin-token'] || '');
  if (!t) return null;
  const sess = db.sessions[sha(t)];
  if (sess && Number(sess.expiresAt) > Date.now()) {
    const a = db.admins[sess.adminId];
    if (a && a.active !== false) return { id: a.id, name: a.name, user: a.user, role: a.role === 'sys' ? 'sys' : 'ops', via: 'login' };
  }
  if (ADMIN_TOKEN && same(t, ADMIN_TOKEN)) return { id: 'owner', name: 'المالك', user: 'owner', role: 'sys', via: 'legacy', owner: true };
  return null;
}
/* الإعدادات الحساسة وإنشاء المشرفين: مدير النظام أو صاحب المشروع بس */
function sysFrom(req, url, b) {
  const me = adminFrom(req, url, b);
  if (!me) return null;
  if (me.via === 'legacy' || me.role === 'sys') return me;
  return null;
}
function adminOk(req, url, b) { return !!adminFrom(req, url, b); }

/* ---------- ملفات التحميل (APK) ----------
   الملف نفسه مش في الريبو (الريبو عام، وأي ملف فيه بيبقى متاح من GitHub).
   بنخزنه في قاعدة البيانات ونخدمه من /dl/<name>، والصفحة /download بتشاور عليه. */
async function putAsset(name, buf, sha) {
  if (pool) {
    await pool.query('create table if not exists taqtaq_asset (name text primary key, data text not null, sha256 text, size int, created_at timestamptz not null default now())');
    await pool.query('insert into taqtaq_asset (name, data, sha256, size) values ($1,$2,$3,$4) on conflict (name) do update set data = excluded.data, sha256 = excluded.sha256, size = excluded.size, created_at = now()', [name, buf.toString('base64'), sha, buf.length]);
    return;
  }
  const dir = path.join(DATA_DIR, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), buf);
}

/* نسخة التطبيق المنشورة: التطبيق بيسأل عليها كل ما يفتح، ولو فيه أحدث بيقوله */
async function setAppVersion(v) {
  if (pool) {
    await pool.query('create table if not exists taqtaq_app_version (id text primary key, version_code int not null, version_name text not null, file_name text not null, size int not null, sha256 text, notes text, updated_at timestamptz not null default now())');
    await pool.query("insert into taqtaq_app_version (id, version_code, version_name, file_name, size, sha256, notes) values ('apk',$1,$2,$3,$4,$5,$6) on conflict (id) do update set version_code = excluded.version_code, version_name = excluded.version_name, file_name = excluded.file_name, size = excluded.size, sha256 = excluded.sha256, notes = excluded.notes, updated_at = now()", [v.versionCode, v.versionName, v.fileName, v.size, v.sha256 || null, v.notes || null]);
    return;
  }
  db.settings = db.settings || {};
  db.settings.appVersion = v;
  save();
}

async function getAppVersion() {
  if (pool) {
    const r = await pool.query("select version_code, version_name, file_name, size, sha256, notes, updated_at from taqtaq_app_version where id = 'apk'");
    if (!r.rows.length) return null;
    const x = r.rows[0];
    return { versionCode: x.version_code, versionName: x.version_name, fileName: x.file_name, size: x.size, sha256: x.sha256, notes: x.notes, updatedAt: x.updated_at };
  }
  return (db.settings && db.settings.appVersion) || null;
}

async function getAsset(name) {
  if (pool) {
    const r = await pool.query('select data, sha256 from taqtaq_asset where name = $1', [name]);
    if (!r.rows.length) return null;
    return { buf: Buffer.from(r.rows[0].data, 'base64'), sha256: r.rows[0].sha256 };
  }
  const f = path.join(DATA_DIR, 'assets', name);
  if (!fs.existsSync(f)) return null;
  return { buf: fs.readFileSync(f), sha256: null };
}

/* ---------- تكتك صاحب المشروع ----------
   صاحب المشروع عنده تكتك. بدل ما يعمل حساب كابتن تاني على نفس التليفون
   (وده كان بيقلب سجل مشاويره ومحفظته على الكابتن)، سجل التكتك بيبقى مربوط
   بحساب المشرف، وجلسة المشرف بتشتغل مكان توكن الكابتن للسجل ده بالظبط.
   مفيش توسيع: الجلسة مش بتشتغل على أي كابتن تاني، وتوكن الكابتن زي ما هو. */
function linkedCaptain(me) {
  if (!me) return null;
  return Object.values(db.captains).find((c) => c.ownerAdminId && c.ownerAdminId === me.id) || null;
}
/* جلسة المشرف بتيجي في adminToken عشان ماتتلخبطش مع توكن الكابتن */
function adminFromBody(req, url, b) {
  const t = String((b && b.adminToken) || (url && url.searchParams.get('adminToken')) || '');
  if (!t) return null;
  return adminFrom(req, url, { token: t });
}
function captainFor(req, url, b) {
  const t = String((b && b.token) || (url && url.searchParams.get('token')) || req.headers['x-captain-token'] || '');
  if (t) {
    const c = Object.values(db.captains).find((x) => x.token && x.token === t);
    if (c) return c;
  }
  return linkedCaptain(adminFromBody(req, url, b));
}

function makeAdmin(user, name, password, role) {
  const u = String(user || '').trim().toLowerCase();
  const nm = String(name || '').trim();
  const pw = String(password || '');
  if (!/^[a-z0-9._-]{3,32}$/.test(u)) throw new Error('اسم المستخدم بحروف إنجليزي وأرقام من ٣ لـ ٣٢');
  if (nm.length < 3) throw new Error('اكتب اسم المشرف');
  if (pw.length < 8) throw new Error('الباسورد ٨ حروف على الأقل');
  const dup = Object.values(db.admins).find((a) => a.user === u);
  if (dup) throw new Error('اسم المستخدم ده موجود');
  const rl = role === 'sys' ? 'sys' : 'ops';
  const id = nextId('adm');
  const salt = crypto.randomBytes(16).toString('hex');
  db.admins[id] = { id, user: u, name: nm, role: rl, salt, hash: hashPass(pw, salt), createdAt: now(), active: true };
  return db.admins[id];
}
function adminLogin(user, password) {
  const u = String(user || '').trim().toLowerCase();
  const a = Object.values(db.admins).find((x) => x.user === u);
  if (!a || a.active === false) return null;
  if (!same(hashPass(password, a.salt), a.hash)) return null;
  const t = token() + token();
  db.sessions[sha(t)] = { adminId: a.id, createdAt: now(), expiresAt: Date.now() + SESSION_HOURS * 3600e3 };
  /* الجلسات القديمة بتتشال عشان الملف ما يكبرش */
  const cut = Date.now() - 24 * 3600e3;
  for (const [k, v] of Object.entries(db.sessions)) if (Number(v.expiresAt) < cut) delete db.sessions[k];
  a.lastLoginAt = now();
  return { token: t, admin: { id: a.id, name: a.name, user: a.user, role: a.role === 'sys' ? 'sys' : 'ops', roleLabel: ADMIN_ROLES[a.role === 'sys' ? 'sys' : 'ops'] }, expiresAt: db.sessions[sha(t)].expiresAt };
}

function createSuggestion(input) {
  const name = String(input.name || '').trim();
  const from = String(input.from || '').trim();
  const stops = Array.isArray(input.stops)
    ? input.stops.map((s) => String(s || '').trim()).filter(Boolean)
    : String(input.stops || '').split(/\n|،|,/).map((s) => s.trim()).filter(Boolean);
  if (name.length < 3) throw new Error('اسم الخط قصير');
  if (!from) throw new Error('اكتب الخط بيبدأ منين');
  if (stops.length < 2) throw new Error('لازم موقفين على الأقل');
  if (stops.length > 15) throw new Error('المواقف كتير، خليها 15 بالكتير');
  const id = nextId('sug');
  const s = {
    id, name, gov: String(input.gov || ''), from, stops,
    note: String(input.note || '').slice(0, 400),
    by: String(input.by || '').slice(0, 60),
    phone: normPhone(input.phone),
    status: 'pending', createdAt: now(), decidedAt: null, reason: '', lineId: null,
  };
  db.suggestions[id] = s;
  save();
  return s;
}

function decideSuggestion(id, action, fares, reason) {
  const s = db.suggestions[id];
  if (!s) throw new Error('مفيش اقتراح بالرقم ده');
  if (s.status !== 'pending') throw new Error('الاقتراح ده اتقرر خلاص');
  s.decidedAt = now();
  if (action === 'reject') {
    s.status = 'rejected';
    s.reason = String(reason || '').slice(0, 300);
    save();
    return s;
  }
  const list = Array.isArray(fares) ? fares.map((n) => Number(n)) : [];
  if (list.length !== s.stops.length || list.some((n) => !(n > 0))) throw new Error('لازم أجرة لكل موقف');
  const lineId = nextId('line');
  db.lines[lineId] = {
    id: lineId, name: s.name, gov: s.gov, from: s.from,
    stops: s.stops.map((n, i) => ({ name: n, fare: list[i] })),
    createdAt: now(), fromSuggestion: s.id,
  };
  s.status = 'approved';
  s.lineId = lineId;
  save();
  return s;
}

/* ---------------- http helpers ---------------- */

function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(s);
}
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    /* سقف جسم الطلب: لازم يستوعب صورتين (البطاقة واللوحة). كل صورة بحد أقصى
       PHOTO_MAX، والصورتين مع بعض بيقربوا 1.8 ميجا، فالسقف 3 ميجا. */
    if (size > 3 * 1024 * 1024) throw new Error('الطلب أكبر من المسموح، جرّب صور أصغر');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('bad json'); }
}
const normPhone = (p) => String(p || '').replace(/[^\d+]/g, '');

/* ---------------- domain ---------------- */

const FLOW = {
  requested: ['accepted', 'cancelled', 'expired'],
  accepted: ['arrived', 'cancelled'],
  arrived: ['started', 'cancelled'],
  started: ['completed'],
  completed: [],
  cancelled: [],
  expired: [],
};

function sameCorridor(c, corridor) {
  if (c.role !== 'captain') return false;
  if (!c.corridor || !corridor) return true;   /* a captain who has not picked a line sees every line */
  return c.corridor === corridor;
}

const PHOTO_MAX = 900 * 1024;
function cleanPhoto(v, label) {
  if (typeof v !== 'string' || !v.trim()) throw new Error('محتاج ' + label);
  const s = v.trim();
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) throw new Error('صورة ' + label + ' مش مقروءة، جرّب تاني');
  if (s.length > PHOTO_MAX) throw new Error('صورة ' + label + ' كبيرة، جرّب صورة أصغر');
  return s;
}
function haversineKm(aLat, aLon, bLat, bLon) {
  const R = 6371, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(bLat - aLat), dLon = rad(bLon - aLon);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

/* ورق التكتك نوعين بس: رخصة (بلوحة) أو فاتورة/ورق حر (بموتور وشاسيه).
   أغلب التكاتك مش مرخّصة، فاشتراط اللوحة كان بيقفل الباب على معظم الكباتن. */
async function createCaptain({ name, phone, docType, plate, motor, chassis, zone, corridor, idPhoto, platePhoto, invoicePhoto }) {
  name = String(name || '').trim();
  phone = normPhone(phone);
  const type = String(docType || '').trim();
  if (type !== 'license' && type !== 'invoice') throw new Error('اختار نوع الورق: رخصة أو فاتورة');
  plate = String(plate || '').trim();
  motor = String(motor || '').trim().slice(0, 40);
  chassis = String(chassis || '').trim().slice(0, 40);
  if (name.length < 3) throw new Error('الاسم قصير');
  if (phone.length < 9) throw new Error('رقم الموبايل مش صح');
  if (type === 'license' && !plate) throw new Error('رقم التكتك مطلوب مع الرخصة');
  if (type === 'invoice' && (!motor || !chassis)) throw new Error('رقم الموتور ورقم الشاسيه مطلوبين مع الفاتورة');
  const idImg = cleanPhoto(idPhoto, 'صورة البطاقة');
  const docImg = cleanPhoto(type === 'license' ? platePhoto : invoicePhoto, type === 'license' ? 'صورة الرخصة' : 'صورة الفاتورة');
  const dup = Object.values(db.captains).find((c) => c.phone === phone);
  if (dup) return { captain: dup, token: dup.token, created: false };
  const id = nextId('cap');
  const c = {
    id, name, phone,
    docType: type,
    plate: type === 'license' ? plate : '',
    motor: type === 'invoice' ? motor : '',
    chassis: type === 'invoice' ? chassis : '',
    zone: String(zone || ''),
    corridor: String(corridor || ''),
    rating: 4.9,
    token: token(),
    online: true,
    status: 'pending',
    hasIdPhoto: !!idImg,
    hasPlatePhoto: type === 'license' && !!docImg,
    hasInvoicePhoto: type === 'invoice' && !!docImg,
    createdAt: now(),
  };
  db.captains[id] = c;
  save();
  const photos = { id: idImg };
  photos[type === 'license' ? 'plate' : 'invoice'] = docImg;
  await savePhotos(id, photos);
  return { captain: c, token: c.token, created: true };
}

const STATION = { lat: 31.192217, lon: 30.0606141 };  /* موقف عوايد ضيف — من لينك جوجل ماب بتاعه */

/* زيادة الاستلام من مكان الراكب: ٥ جنيه ثابتة فوق أجرة المحطة، مهما كانت المسافة.
   رقم صاحب المشروع، وبيتطبق على السيرفر مش على الشاشة بس. */
const PICKUP_FEE = 5;

function createRide(input) {
  const kmRaw = (input.km == null || input.km === '') ? null : Number(input.km);
  const km = (kmRaw > 0) ? kmRaw : null;   /* the line flow has no km: the fare is fixed per stop */
  /* مشوار جوّه مدينة الأجرة فيها محددة رسميًا: مفيش سعر محسوب، الكابتن والراكب بيتفقوا */
  const fareMode = String(input.fareMode || '') === 'agree' ? 'agree' : '';
  const fare = fareMode ? null : Number(input.fare);
  if (!fareMode && !(fare > 0)) throw new Error('الأجرة مش صح');
  /* «تعالي موقعي»: زيادة ثابتة فوق أجرة المحطة، والتفكيك بيتحفظ مع المشوار */
  const riderPickup = input.pickupKind === 'rider' && input.pickup && isFinite(input.pickup.lat) && isFinite(input.pickup.lon);
  const pickupFee = (riderPickup && !fareMode) ? PICKUP_FEE : 0;
  const fareTotal = fareMode ? null : (fare + pickupFee);
  const from = String(input.from || '').trim();
  const to = String(input.to || '').trim();
  if (!from || !to) throw new Error('لازم نقطة انطلاق ووصول');
  const id = nextId('ride');
  const ride = {
    id,
    status: 'requested',
    from, to, km, fareMode,
    fare: fareTotal,          /* الإجمالي اللي بيتدفع */
    fareBase: fare,           /* الأجرة المكتوبة للمحطة */
    pickupFee,                /* زيادة الاستلام، ٠ لو الطلب من الموقف */
    corridor: String(input.corridor || ''),
    stop: String(input.stop || to),
    option: String(input.option || 'normal'),
    riderName: String(input.riderName || 'راكب').trim(),
    riderPhone: normPhone(input.riderPhone),
    /* مشوار الخط بيبدأ من الموقف: إحداثيات موقف عوايد ضيف اللي بعتها صاحب المشروع.
       لو الراكب بعت موقعه هو («تعالي موقعي»)، بنحتفظ بنقطته هو والكابتن بيشوفها. */
    pickup: (input.pickupKind === 'rider' && input.pickup && isFinite(input.pickup.lat) && isFinite(input.pickup.lon))
      ? { lat: Number(input.pickup.lat), lon: Number(input.pickup.lon) }
      : STATION,
    pickupKind: (input.pickupKind === 'rider' && input.pickup && isFinite(input.pickup.lat) && isFinite(input.pickup.lon)) ? 'rider' : 'stand',
    pickupLabel: String(input.pickupLabel || '').slice(0, 80),
    dest: input.dest || null,
    captainId: null,
    riderToken: token(),
    deliveries: {},
    offers: {},
    createdAt: now(),
    updatedAt: now(),
    history: [{ status: 'requested', at: now(), by: 'rider' }],
  };
  db.rides[id] = ride;
  save();
  deliverToConnected(ride);
  broadcastCaptains('ride.created', ride);
  pushRideToCaptains(ride);   /* نفس الحدث على موبايل الكابتن وهو مقفول — مش بيغيّر التوزيع */
  return ride;
}

/* ---------- إشعارات الويب (Web Push) ----------
   مفتاح VAPID بيتولد مرة واحدة وبيتخزن في الإعدادات على السيرفر، أو بييجي من متغيرات
   البيئة لو موجودة. مش محتاج حساب جوجل ولا مشروع Firebase ولا أي فلوس. */
let VAPID = null;
function ensureVapid() {
  if (VAPID) return VAPID;
  let pub = process.env.VAPID_PUBLIC_KEY || '';
  let priv = process.env.VAPID_PRIVATE_KEY || '';
  if (!pub || !priv) {
    if (!db.settings.vapid || !db.settings.vapid.publicKey) {
      const k = webpush.generateVAPIDKeys();
      db.settings.vapid = { publicKey: k.publicKey, privateKey: k.privateKey, at: now() };
      save();
    }
    pub = db.settings.vapid.publicKey;
    priv = db.settings.vapid.privateKey;
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:ma7moud.elmasry3@gmail.com', pub, priv);
  VAPID = { publicKey: pub, privateKey: priv };
  return VAPID;
}

/* اشتراك واحد لكل جهاز؛ بنشيل الاشتراك لو خدمة الدفع قالت إنه مات (404/410). */
/* اشتراكات الإشعارات ليها كتابتها لوحدها، مش جوه مستند التطبيق.
   المستند بيتكتب كله على أي تغيير، ونسختين من السيرفر (وقت النشر) كل واحدة
   بتكتب سجل الكابتن كامل، فالاشتراك اللي اتكتب في واحدة كان بيتمسح بكتابة
   التانية. دلوقتي كل اشتراك صف لوحده (taqtaq_push)، ومستند الطلبات
   والكباتن زي ما هو بالحرف. */
let pushSubs = {};
async function loadPushSubs() {
  pushSubs = {};
  if (pool) {
    try {
      await pool.query('create table if not exists taqtaq_push (captain_id text not null, endpoint text not null, keys jsonb not null, at timestamptz not null default now(), primary key (captain_id, endpoint))');
      const r = await pool.query('select captain_id, endpoint, keys, at from taqtaq_push');
      for (const row of r.rows) {
        (pushSubs[row.captain_id] = pushSubs[row.captain_id] || []).push({
          endpoint: row.endpoint, keys: row.keys || {},
          at: row.at && row.at.toISOString ? row.at.toISOString() : String(row.at || ''),
        });
      }
    } catch (e) { console.error('push subs load failed:', e.message); }
  } else {
    pushSubs = (db.pushsubs && typeof db.pushsubs === 'object') ? JSON.parse(JSON.stringify(db.pushsubs)) : {};
  }
  /* ترحيل: أي اشتراك كان متخزن جوه سجل الكابتن بيتنقل للجدول ويتشال من المستند */
  let moved = 0;
  for (const c of Object.values(db.captains || {})) {
    if (!Array.isArray(c.push) || !c.push.length) { if ('push' in c) delete c.push; continue; }
    for (const s of c.push) {
      if (!s || !s.endpoint) continue;
      const list = pushSubs[c.id] = pushSubs[c.id] || [];
      if (!list.some((x) => x.endpoint === s.endpoint)) { list.push({ endpoint: s.endpoint, keys: s.keys || {}, at: s.at || now() }); moved++; }
    }
    delete c.push;
  }
  if (moved || pool) {
    if (pool) { for (const id of Object.keys(pushSubs)) for (const s of pushSubs[id]) await pool.query('insert into taqtaq_push (captain_id, endpoint, keys) values ($1,$2,$3) on conflict (captain_id, endpoint) do nothing', [id, s.endpoint, s.keys]); }
    else { db.pushsubs = pushSubs; }
    save();
  }
}
function subsOf(captainId) { return (pushSubs[captainId] || []).slice(); }
async function addPushSub(cap, sub) {
  if (!cap || !sub || typeof sub.endpoint !== 'string' || !sub.endpoint) throw new Error('اشتراك الإشعارات مش مقروء');
  const clean = { endpoint: String(sub.endpoint).slice(0, 800), keys: { p256dh: String((sub.keys && sub.keys.p256dh) || ''), auth: String((sub.keys && sub.keys.auth) || '') }, at: now() };
  if (!clean.keys.p256dh || !clean.keys.auth) throw new Error('مفاتيح الإشعارات ناقصة');
  const list = (pushSubs[cap.id] || []).filter((x) => x.endpoint !== clean.endpoint);
  list.push(clean);
  pushSubs[cap.id] = list.slice(-5);
  if (pool) await pool.query('insert into taqtaq_push (captain_id, endpoint, keys, at) values ($1,$2,$3, now()) on conflict (captain_id, endpoint) do update set keys = $3, at = now()', [cap.id, clean.endpoint, clean.keys]);
  else { db.pushsubs = pushSubs; save(); }
  return clean;
}
async function dropPushSub(cap, endpoint) {
  if (!cap || !endpoint) return;
  pushSubs[cap.id] = (pushSubs[cap.id] || []).filter((x) => x.endpoint !== endpoint);
  if (!pushSubs[cap.id].length) delete pushSubs[cap.id];
  if (pool) await pool.query('delete from taqtaq_push where captain_id = $1 and endpoint = $2', [cap.id, String(endpoint)]);
  else { db.pushsubs = pushSubs; save(); }
}
async function dropAllPushSubs(captainId) {
  delete pushSubs[captainId];
  if (pool) await pool.query('delete from taqtaq_push where captain_id = $1', [captainId]);
  else { db.pushsubs = pushSubs; save(); }
}

/* مسح حساب وبياناته: سجل الكابتن، صوره، اشتراكات إشعاراته، طلبات الأبونية،
   والاسم والموبايل من المشاوير. المشوار نفسه بيفضل بأجرته ووقته كسجل حسابي،
   وده مكتوب في سياسة الخصوصية وصفحة الحذف. */
async function purgeAccount({ phone, captainId }) {
  const out = { captains: 0, photos: 0, push: 0, rides: 0, subs: 0 };
  const ph = normPhone(phone || '');
  const ids = [];
  for (const c of Object.values(db.captains || {})) {
    if ((captainId && c.id === captainId) || (ph && normPhone(c.phone) === ph)) ids.push(c.id);
  }
  for (const id of ids) {
    try { out.push += subsOf(id).length; await dropAllPushSubs(id); } catch (e) { }
    try {
      if (pool) { const r = await pool.query('delete from taqtaq_photo where captain_id = $1', [id]); out.photos += r.rowCount || 0; }
      else { for (const k of Object.keys(db.photos || {})) if (k.indexOf(id + ':') === 0) { delete db.photos[k]; out.photos++; } }
    } catch (e) { }
    delete db.captains[id];
    db.gone = db.gone || { captains: {} };
    db.gone.captains[id] = now();
    out.captains++;
  }
  for (const k of Object.keys(db.subs || {})) {
    const sub = db.subs[k];
    if (sub && ph && normPhone(sub.phone) === ph) { delete db.subs[k]; out.subs++; }
  }
  for (const r of Object.values(db.rides || {})) {
    let hit = false;
    if (ph && normPhone(r.riderPhone || '') === ph) hit = true;
    if (ids.length && ids.indexOf(r.captainId) >= 0) hit = true;
    if (!hit) continue;
    if (r.riderName && r.riderName !== 'راكب') r.riderName = 'راكب';
    if (r.riderPhone) r.riderPhone = '';
    if (r.riderToken) delete r.riderToken;
    if (ids.length && r.captainId && ids.indexOf(r.captainId) >= 0) { r.captainName = 'كابتن'; delete r.captainPhone; }
    out.rides++;
  }
  save();
  await flush();
  return out;
}

/* بيتبعت بعد إنشاء الطلب، في نفس اللحظة اللي الشاشات المفتوحة بتاخد فيها الحدث.
   أي فشل هنا مش بيأثر على الطلب نفسه. */
async function pushRideToCaptains(ride) {
  try {
    if (!ride || ride.status !== 'requested') return;
    const v = ensureVapid();
    const caps = Object.values(db.captains).filter((c) => (c.status || 'approved') === 'approved'
      && c.online !== false
      && subsOf(c.id).length && sameCorridor({ role: 'captain', corridor: c.corridor || '' }, ride.corridor));
    if (!caps.length) return;
    /* نص الإشعار بيقول كل اللي الكابتن محتاجه قبل ما يفتح التطبيق:
       راكب مستني في مكانه ولا من الموقف، الأجرة كام، ورايح فين. */
    const money = (typeof ride.fare === 'number') ? (ride.fare + ' ج.م') : '';
    const body = ride.pickupKind === 'rider'
      ? 'راكب مستنيك في موقعه · إلى ' + (ride.to || '') + (money ? ' · ' + money : '')
      : (ride.from || '') + ' ← ' + (ride.to || '') + (money ? ' · ' + money : '');
    const payload = JSON.stringify({
      title: 'طلب جديد على خطك',
      body: body,
      rideId: ride.id,
      tag: 'tt-' + ride.id,
      url: '/?captain=1&ride=' + encodeURIComponent(ride.id),
    });
    for (const c of caps) {
      for (const sub of subsOf(c.id)) {
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 120, urgency: 'high' });
        } catch (e) {
          const code = Number(e && e.statusCode);
          if (process.env.PUSH_DEBUG) console.error('push send', code, e && e.message);
          if (code === 404 || code === 410) await dropPushSub(c, sub.endpoint);
        }
      }
    }
  } catch (e) { if (process.env.PUSH_DEBUG) console.error('push outer', e && e.message); }
}

function setStatus(ride, status, by, captainId) {
  const allowed = FLOW[ride.status] || [];
  if (!allowed.includes(status)) throw new Error('مش مسموح: ' + ride.status + ' → ' + status);
  if (captainId && ride.captainId && ride.captainId !== captainId) throw new Error('المشوار مش لك');
  ride.status = status;
  ride.updatedAt = now();
  if (status === 'accepted') ride.acceptedAt = now();
  if (['completed', 'cancelled', 'expired'].includes(status)) {
    ride.endedAt = now();
    liveClear(ride);
    /* نقطة الاستلام بالظبط مالهاش لازمة بعد ما المشوار يخلص أو يتلغي: بتتمسح،
       وبيفضل منها بس إنه كان استلام من موقع الراكب وزيادته. */
    if (ride.pickup) { ride.pickup = null; ride.pickupClearedAt = now(); }
  }
  ride.history.push({ status, at: now(), by });
  save();
  broadcastCaptains('ride.updated', ride);
  broadcast('ride.updated', riderPayload(ride), (c) => c.role === 'rider' && c.rideId === ride.id);
  return ride;
}

/* ---------------- التسعيرة والأبونية: على السيرفر، مش على تليفون حد ---------------- */
const TARIFF_NUMS = ['base', 'perKm', 'perMin', 'minFare', 'rtDiscount', 'nightPct', 'waitPerMin', 'waitFreeMin', 'avgSpeed'];
const TARIFF_BOOLS = ['nightOn', 'waitOn'];
function cleanTariff(v) {
  const out = {};
  for (const k of TARIFF_NUMS) {
    const n = Number(v && v[k]);
    if (!isFinite(n) || n < 0 || n > 100000) throw new Error('رقم مش مقبول: ' + k);
    out[k] = n;
  }
  for (const k of TARIFF_BOOLS) out[k] = !!(v && v[k]);
  return out;
}
function tariffState() {
  return { tariffs: db.settings.tariffs || {}, updatedAt: db.settings.tariffsUpdatedAt || null, updatedBy: db.settings.tariffsUpdatedBy || '',
    plans: Array.isArray(db.settings.plans) ? db.settings.plans : null,
    plansUpdatedAt: db.settings.plansUpdatedAt || null, plansUpdatedBy: db.settings.plansUpdatedBy || '' };
}

/* ---------------- routes ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;

  // CORS for the prototype client served from another origin during testing
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, authorization');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  try {
    /* build = الكوميت اللي شغال دلوقتي. Render بيحطه لوحده، وبنستخدمه عشان
       نتأكد إن النسخة الجديدة بقت لايف فعلًا مش النسخة القديمة */
    /* عداد العرض: رقم واحد في الإعدادات، بيتقري من غير تسجيل دخول، وبيتكتب
       من لوحة المراجعة بس. مفيش رقم = null، يعني مفيش حاجة تظهر في الرئيسية. */
    if (p === '/api/promo' && req.method === 'GET') {
      const v = db.settings && db.settings.offerLeft;
      return json(res, 200, { left: (typeof v === 'number' && isFinite(v) && v >= 0) ? Math.floor(v) : null });
    }
    if (p === '/api/admin/promo' && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const raw = b && b.left;
      db.settings = db.settings || {};
      if (raw === '' || raw == null) {
        delete db.settings.offerLeft;
      } else {
        const n = Number(raw);
        if (!isFinite(n) || n < 0) return json(res, 400, { error: 'اكتب رقم صحيح أو سيب الخانة فاضية' });
        db.settings.offerLeft = Math.floor(n);
      }
      save(); await flush();
      const v = db.settings.offerLeft;
      return json(res, 200, { ok: true, left: (typeof v === 'number') ? v : null });
    }
    /* رفع ملف التحميل: صاحب المشروع بس */
    if (p === '/api/admin/apk' && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const name = String((b && b.name) || '').replace(/[^a-zA-Z0-9._-]/g, '');
      if (!/\.apk$/.test(name)) return json(res, 400, { error: 'اسم الملف لازم ينتهي بـ .apk' });
      const data = String((b && b.data) || '');
      if (!data) return json(res, 400, { error: 'مفيش ملف' });
      const buf = Buffer.from(data, 'base64');
      if (buf.length < 1000) return json(res, 400, { error: 'الملف صغير أو مش صالح' });
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      await putAsset(name, buf, sha);
      const vc = Number(b && b.versionCode);
      if (isFinite(vc) && vc > 0) {
        await setAppVersion({ versionCode: Math.floor(vc), versionName: String((b && b.versionName) || '').slice(0, 20), fileName: name, size: buf.length, sha256: sha, notes: String((b && b.notes) || '').slice(0, 300) });
      }
      return json(res, 200, { ok: true, name, size: buf.length, sha256: sha, versionCode: isFinite(vc) ? Math.floor(vc) : null });
    }

    /* آخر نسخة أندرويد منشورة — قراية عامة، من غير أي بيانات ناس */
    if (p === '/api/app-version' && req.method === 'GET') {
      const v = await getAppVersion();
      if (!v) return json(res, 200, { ok: true, versionCode: 0 });
      return json(res, 200, { ok: true, versionCode: v.versionCode, versionName: v.versionName, file: '/dl/' + v.fileName, size: v.size, sha256: v.sha256 || null, notes: v.notes || null });
    }

    if (p === '/api/health') return json(res, 200, { ok: true, at: now(), store: pool ? 'postgres' : 'file', rides: Object.keys(db.rides).length, captains: Object.keys(db.captains).length, build: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'dev' });

    /* عدد الكباتن المستنيين موافقة: رقم بس، من غير أي اسم أو رقم أو صورة.
       للقراية العامة (تنبيه بيقرا من غير هيدرز)، ومفيش أي كتابة عليه. */
    /* كام كابتن شاشة الكابتن مفتوحة على كل خط دلوقتي: أرقام بس، قراية عامة،
       عشان الراكب يعرف قبل ما يكتب اسمه ورقمه إذا فيه حد على الخط ولا لأ. */
    if (p === '/api/availability' && req.method === 'GET') {
      const ids = String(url.searchParams.get('c') || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);
      const out = {};
      for (const id of ids) out[id] = onlineCaptains(id);
      return json(res, 200, { at: now(), corridors: out, any: onlineCaptains('') });
    }

    if (p === '/api/keepwarm') {
      if (req.method === 'GET') {
        if (!adminOk(req, url)) return json(res, 401, { error: 'مش مصرح' });
        return json(res, 200, { minutes: keepWarmMinutes, last: keepWarmLast, url: PUBLIC_URL });
      }
      const b = await body(req);
      if (!sysFrom(req, url, b)) return json(res, 401, { error: 'الإعدادات دي لمدير النظام بس' });
      return json(res, 200, { minutes: scheduleKeepWarm(b.minutes), url: PUBLIC_URL });
    }

    if (p === '/api/admin/login' && req.method === 'POST') {
      const b = await body(req);
      const r = adminLogin(b.user, b.password);
      if (!r) return json(res, 401, { error: 'اسم المستخدم أو الباسورد مش صح' });
      await flush();
      return json(res, 200, r);
    }

    if (p === '/api/admin/me' && req.method === 'GET') {
      const me = adminFrom(req, url);
      if (!me) return json(res, 401, { error: 'مش مصرح' });
      const can = me.via === 'legacy' || me.role === 'sys';
      return json(res, 200, {
        admin: me,
        roleLabel: me.via === 'legacy' ? 'صاحب المشروع' : ADMIN_ROLES[me.role],
        canManageAdmins: can,
        admins: can ? Object.values(db.admins).map((a) => ({ id: a.id, user: a.user, name: a.name, role: a.role === 'sys' ? 'sys' : 'ops', roleLabel: ADMIN_ROLES[a.role === 'sys' ? 'sys' : 'ops'], createdAt: a.createdAt, lastLoginAt: a.lastLoginAt || null, active: a.active !== false })) : [],
      });
    }

    if (p === '/api/admin/accounts' && req.method === 'POST') {
      const b = await body(req);
      const me = sysFrom(req, url, b);
      if (!me) return json(res, 401, { error: 'إنشاء المشرفين لمدير النظام بس' });
      const a = makeAdmin(b.user, b.name, b.password, b.role);
      await flush();
      return json(res, 201, { admin: { id: a.id, user: a.user, name: a.name, role: a.role }, by: me.name });
    }

    if (p === '/api/admin/logout' && req.method === 'POST') {
      const b = await body(req);
      const t = String(b.token || '');
      if (t && db.sessions[sha(t)]) { delete db.sessions[sha(t)]; await flush(); }
      return json(res, 200, { ok: true });
    }

    /* حالة حساب الكابتن نفسه: الشاشة بتسأل عنها عشان أول ما تتم الموافقة
       تفتح لوحدها. قبل كده التليفون كان قاري الحالة مرة واحدة وقت التسجيل
       وبيفضل قاعد على «مستني موافقة» حتى بعد ما صاحب المشروع يوافق. */
    if (p === '/api/captain/status' && req.method === 'GET') {
      const t = String(url.searchParams.get('token') || req.headers['x-captain-token'] || '');
      const cap = Object.values(db.captains).find((c) => c.token && c.token === t);
      if (!cap) return json(res, 404, { error: 'مفيش حساب كابتن بالتوكن ده' });
      return json(res, 200, {
        status: cap.status || 'approved', name: cap.name, corridor: cap.corridor || '',
        plate: cap.plate || '', docType: cap.docType || 'license',
        online: cap.online !== false,
      });
    }

    /* «متاح للطلبات»: حالة واحدة على سجل الكابتن، والكابتن أو صاحب المشروع
       (بجلسته على تكتكه هو) بيقلبوها من أي شاشة. */
    if (p === '/api/captain/avail' && req.method === 'POST') {
      const b = await body(req);
      const cap = captainFor(req, url, b);
      if (!cap) return json(res, 401, { error: 'كابتن مش معروف' });
      cap.online = !!b.online;
      cap.availAt = now();
      save();
      await flush();
      notifyWaiting();
      return json(res, 200, { online: cap.online, at: cap.availAt });
    }

    /* مشاوير الكابتن نفسه وبس: التوكن بتاعه هو اللي بيحدد مين هو */
    if (p === '/api/captain/rides' && req.method === 'GET') {
      const t = String(url.searchParams.get('token') || req.headers['x-captain-token'] || '');
      const cap = captainFor(req, url, { token: t });
      if (!cap) return json(res, 403, { error: 'كابتن مش معروف' });
      const mine = Object.values(db.rides)
        .filter((r) => r.captainId === cap.id)
        .sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1))
        .slice(0, 300)
        .map((r) => ({
          id: r.id, status: r.status,
          createdAt: r.createdAt, deliveredAt: (r.deliveries || {})[cap.id] || null,
          offer: (r.offers || {})[cap.id] || null,
          acceptedAt: r.acceptedAt || null, endedAt: r.endedAt || null, updatedAt: r.updatedAt,
          from: r.from, to: r.to, stop: r.stop || r.to, corridor: r.corridor || '',
          km: r.km, fare: r.fare, fareMode: r.fareMode || '', option: r.option,
          riderName: r.riderName, captainName: cap.name,
        }));
      /* الطلبات اللي عدّت من غير ما حد يقبلها: بس اللي وصلت لشاشته فعلاً.
         اللي مات والشاشة مقفولة مش زنبه، فمش بيتحسب عليه. */
      const missed = Object.values(db.rides)
        .filter((r) => r.status === 'expired' && r.offers && r.offers[cap.id])
        .sort((a, b2) => (a.createdAt < b2.createdAt ? 1 : -1))
        .slice(0, 300)
        .map((r) => ({ id: r.id, ts: r.createdAt, deliveredAt: r.deliveries[cap.id], offer: (r.offers || {})[cap.id] || null, from: r.from, to: r.to, corridor: r.corridor || '' }));
      const allRides = Object.values(db.rides);
      const allMine = allRides.filter((r) => r.captainId === cap.id);
      return json(res, 200, { captain: { id: cap.id, name: cap.name, corridor: cap.corridor || '' }, rides: mine, missed, summary: captainSummary(allMine, cap.id, allRides) });
    }

    /* الكابتن بيقول للسيرفر: شفت الطلب، أو مش قادر أرد */
    if (p === '/api/captain/ride-event' && req.method === 'POST') {
      const b = await body(req);
      const cap = captainFor(req, url, b);
      if (!cap) return json(res, 403, { error: 'كابتن مش معروف' });
      const ride = db.rides[String(b.rideId || '')];
      if (!ride) return json(res, 404, { error: 'مفيش مشوار بالرقم ده' });
      const kind = String(b.kind || '');
      if (kind !== 'seen' && kind !== 'unable') return json(res, 400, { error: 'نوع مش معروف' });
      ride.offers = ride.offers || {};
      if (!ride.offers[cap.id]) {
        if (ride.status !== 'requested') return json(res, 409, { error: 'الطلب مش مفتوح' });
        ride.offers[cap.id] = { offeredAt: now(), seenAt: null, unableAt: null, unableNote: '', ignoredAt: null };
        ride.deliveries = ride.deliveries || {};
        ride.deliveries[cap.id] = ride.offers[cap.id].offeredAt;
      }
      const o = ride.offers[cap.id];
      if (kind === 'seen' && !o.seenAt) o.seenAt = now();
      if (kind === 'unable') { o.unableAt = now(); o.unableNote = String(b.note || '').slice(0, 80); }
      await flush();
      return json(res, 200, { ok: true, offer: o });
    }

    /* التسعيرة: قراءة للكل، وتعديل لمدير النظام أو صاحب المشروع بس */
    if (p === '/api/settings' && req.method === 'GET') {
      return json(res, 200, tariffState());
    }
    if (p === '/api/settings/tariffs' && req.method === 'PUT') {
      const b = await body(req);
      const me = sysFrom(req, url, b);
      if (!me) return json(res, 401, { error: 'التسعيرة بيعدّلها مدير النظام بس' });
      const gov = String(b.gov || '');
      if (gov !== 'alex' && gov !== 'beh') return json(res, 400, { error: 'محافظة مش معروفة' });
      const vals = cleanTariff(b.values || {});
      db.settings.tariffs = db.settings.tariffs || {};
      db.settings.tariffs[gov] = vals;
      db.settings.tariffsUpdatedAt = now();
      db.settings.tariffsUpdatedBy = me.name;
      await flush();
      return json(res, 200, { ok: true, ...tariffState() });
    }

    /* باقات الأبونية: زي التسعيرة بالظبط — قراية للكل، وتعديل لصاحب المشروع أو مدير النظام */
    if (p === '/api/settings/plans' && req.method === 'PUT') {
      const b = await body(req);
      const me = sysFrom(req, url, b);
      if (!me) return json(res, 401, { error: 'الباقات بيعدّلها صاحب المشروع أو مدير النظام' });
      if (!Array.isArray(b.plans)) return json(res, 400, { error: 'الباقات مش مظبوطة' });
      const clean = b.plans.slice(0, 4).map((bl) => ({
        zone: String(bl.zone || '').slice(0, 40), gov: String(bl.gov || '').slice(0, 10),
        name: String(bl.name || '').slice(0, 60), note: String(bl.note || '').slice(0, 200),
        plans: (Array.isArray(bl.plans) ? bl.plans : []).slice(0, 6).map((x) => ({
          id: String(x.id || '').slice(0, 20), name: String(x.name || '').slice(0, 60),
          price: Math.max(0, Number(x.price) || 0), trips: Math.max(0, Number(x.trips) || 0),
          best: !!x.best,
          perks: (Array.isArray(x.perks) ? x.perks : []).slice(0, 6).map((y) => String(y || '').slice(0, 120)),
        })),
      }));
      if (!db.settings || typeof db.settings !== 'object') db.settings = {};
      db.settings.plans = clean;
      db.settings.plansUpdatedAt = now();
      db.settings.plansUpdatedBy = me.name;
      await flush();
      return json(res, 200, { ok: true, ...tariffState() });
    }

    /* الأبونية: تسجيل طلب اشتراك على السيرفر (مفيش دفع في التطبيق) */
    if (p === '/api/subs' && req.method === 'POST') {
      const b = await body(req);
      const phone = normPhone(b.phone);
      const zone = String(b.zone || '').trim();
      const planId = String(b.planId || '').trim();
      if (phone.length < 9) return json(res, 400, { error: 'رقم الموبايل مش صح' });
      if (!zone || !planId) return json(res, 400, { error: 'اختار المنطقة والباقة' });
      const key = phone + '|' + zone;
      if (!db.subs || typeof db.subs !== 'object') db.subs = {};
      const had = db.subs[key];
      db.subs[key] = {
        id: had ? had.id : nextId('sub'),
        phone, zone, planId,
        name: String(b.name || (had && had.name) || '').slice(0, 60),
        status: had && had.status === 'active' ? 'active' : 'requested',
        createdAt: had ? had.createdAt : now(),
        updatedAt: now(),
      };
      await flush();
      return json(res, 200, { sub: db.subs[key], created: !had });
    }
    if (p === '/api/subs' && req.method === 'GET') {
      const me = adminFrom(req, url);
      if (!me) return json(res, 401, { error: 'مش مصرح' });
      return json(res, 200, { subs: Object.values(db.subs).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)) });
    }

    /* لوحة التشغيل: أرقام السيرفر للمشرفين بس */
    if (p === '/api/admin/board' && req.method === 'GET') {
      const me = adminFrom(req, url);
      if (!me) return json(res, 401, { error: 'لوحة التشغيل للمشرفين بس' });
      const all = Object.values(db.rides);
      const perCap = {};
      for (const c of Object.values(db.captains)) {
        const mine = all.filter((r) => r.captainId === c.id);
        perCap[c.id] = { id: c.id, name: c.name, status: c.status || 'approved', ...captainSummary(mine, c.id, all) };
      }
      /* آخر ٧ أيام: كام طلب اتفتح، وكام خلص، وكام اتلغى. قراءة بس من نفس المشاوير */
      const dayOf = (ts) => {
        const t = Date.parse(ts || 0) || 0;
        if (!t) return { start: 0, key: '' };
        const start = cairoStartOfDay(new Date(t));
        const k = new Date(start + cairoOffsetMs(new Date(start)));
        return { start, key: k.toISOString().slice(0, 10) };
      };
      const days = [];
      const t0 = cairoStartOfDay(new Date());
      for (let i = 6; i >= 0; i--) {
        const start = cairoStartOfDay(new Date(t0 - i * 86400000));
        const k = new Date(start + cairoOffsetMs(new Date(start)));
        const b = { day: k.toISOString().slice(0, 10), start: new Date(start).toISOString(), created: 0, done: 0, cancelled: 0 };
        for (const r of all) {
          if (dayOf(r.createdAt).start === start) b.created++;
          const e = dayOf(r.endedAt || r.updatedAt || r.createdAt).start;
          if (e === start) {
            if (r.status === 'completed') b.done++;
            else if (r.status === 'cancelled') b.cancelled++;
          }
        }
        days.push(b);
      }
      const rides = all
        .slice()
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, 200)
        .map((r) => ({
          id: r.id, status: r.status, fare: r.fare, corridor: r.corridor || '',
          captainId: r.captainId || '', riderName: r.riderName || '',
          createdAt: r.createdAt, endedAt: r.endedAt || '', voided: !!r.voided,
        }));
      return json(res, 200, {
        at: now(),
        rides,
        days,
        totals: captainSummary(all, '__none__', all),
        captains: Object.values(perCap).sort((a, b) => b.all.cash - a.all.cash),
        subs: Object.keys(db.subs).length,
        pendingCaptains: Object.values(db.captains).filter((c) => (c.status || 'approved') === 'pending').length,
      });
    }

    /* استيراد اللي على التليفون مرة واحدة: بيقرا، مبيبدأش من صفر، ومبيمسحش حاجة.
       أي تعارض بيتقال لصاحب المشروع بدل ما نختار بدلًا عنه. */
    if (p === '/api/import/local' && req.method === 'POST') {
      const b = await body(req);
      const me = sysFrom(req, url, b);
      if (!me) return json(res, 401, { error: 'الاستيراد لمدير النظام بس' });
      const report = { tariffs: [], subs: 0, conflicts: [] };
      const inTariffs = (b.tariffs && typeof b.tariffs === 'object') ? b.tariffs : {};
      db.settings.tariffs = db.settings.tariffs || {};
      for (const gov of ['alex', 'beh']) {
        if (!inTariffs[gov]) continue;
        if (db.settings.tariffs[gov]) {
          const a = JSON.stringify(db.settings.tariffs[gov]);
          const c = JSON.stringify(cleanTariff(inTariffs[gov]));
          if (a !== c) report.conflicts.push({ kind: 'tariff', gov, server: db.settings.tariffs[gov], phone: inTariffs[gov] });
          continue;
        }
        db.settings.tariffs[gov] = cleanTariff(inTariffs[gov]);
        report.tariffs.push(gov);
      }
      const subsIn = Array.isArray(b.subs) ? b.subs : [];
      for (const x of subsIn) {
        const phone = normPhone(x && x.phone);
        const zone = String((x && x.zone) || '').trim();
        const planId = String((x && x.planId) || '').trim();
        if (phone.length < 9 || !zone || !planId) continue;
        const key = phone + '|' + zone;
        if (db.subs[key]) { if (db.subs[key].planId !== planId) report.conflicts.push({ kind: 'sub', phone, zone, server: db.subs[key].planId, phoneValue: planId }); continue; }
        db.subs[key] = { id: nextId('sub'), phone, zone, planId, name: String(x.name || '').slice(0, 60), status: 'requested', createdAt: now(), updatedAt: now(), imported: true };
        report.subs++;
      }
      if (report.tariffs.length || report.subs) { db.settings.tariffsUpdatedBy = me.name; db.settings.tariffsUpdatedAt = now(); }
      await flush();
      return json(res, 200, report);
    }

    if (p === '/api/captains/pending/count') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
      const n = Object.values(db.captains).filter((c) => (c.status || 'approved') === 'pending').length;
      return json(res, 200, { pending: n });
    }

    if (p === '/api/captains' && req.method === 'POST') {
      const r = await createCaptain(await body(req));
      await flush();
      return json(res, 201, { captain: { id: r.captain.id, name: r.captain.name, docType: r.captain.docType, plate: r.captain.plate, zone: r.captain.zone, rating: r.captain.rating, status: r.captain.status || 'approved' }, token: r.token, created: r.created });
    }

    /* تكتك صاحب المشروع: بيتقرا ويتضاف من حسابه هو، ومربوط بيه بالظبط.
       بيتوافق عليه على طول لأنه هو اللي بيراجع، وبيتسجل مين اللي عمله. */
    if (p === '/api/owner/captain' && req.method === 'GET') {
      const me = adminFromBody(req, url, null);
      if (!me) return json(res, 401, { error: 'مش مصرح' });
      const c = linkedCaptain(me);
      if (!c) return json(res, 200, { captain: null });
      return json(res, 200, {
        captain: { id: c.id, name: c.name, plate: c.plate, corridor: c.corridor || '', zone: c.zone || '', status: c.status || 'approved', createdAt: c.createdAt, online: c.online !== false },
      });
    }
    if (p === '/api/owner/captain' && req.method === 'POST') {
      const b = await body(req);
      /* الربط بيدي موافقة تلقائية، فاللي يعمله صاحب المشروع أو مدير النظام بس */
      const me = sysFrom(req, url, { token: String((b && b.adminToken) || url.searchParams.get('adminToken') || '') });
      if (!me) return json(res, 401, { error: 'ربط تكتك بحسابك لصاحب المشروع أو مدير النظام' });
      const plate = String(b.plate || '').trim();
      const corridor = String(b.corridor || '').trim();
      const name = String(b.name || me.name || '').trim().slice(0, 60);
      if (!plate) return json(res, 400, { error: 'اكتب رقم التكتك' });
      let c = linkedCaptain(me);
      /* نفس اللوحة موجودة كسجل كابتن: نربطه بدل ما نعمل نسخة تانية لنفس التكتك */
      if (!c) c = Object.values(db.captains).find((x) => x.plate === plate) || null;
      if (c) {
        c.ownerAdminId = me.id;
        if (name) c.name = name;
        c.plate = plate;
        c.corridor = corridor;
        if (b.zone) c.zone = String(b.zone);
        if (b.phone) c.phone = normPhone(b.phone);
        c.status = 'approved';
        c.decidedBy = me.name;
        c.decidedVia = me.via;
        c.decidedAt = now();
      } else {
        const id = nextId('cap');
        c = {
          id, name: name || 'صاحب المشروع', phone: normPhone(b.phone) || '', plate,
          zone: String(b.zone || ''), corridor, rating: 4.9, token: token(), online: true,
          status: 'approved', ownerAdminId: me.id,
          decidedBy: me.name, decidedVia: me.via, decidedAt: now(), createdAt: now(),
        };
        db.captains[id] = c;
      }
      save();
      await flush();
      return json(res, 201, { captain: { id: c.id, name: c.name, plate: c.plate, corridor: c.corridor || '', status: c.status } });
    }

    /* مفتاح الإشعارات العام: المتصفح محتاجه عشان يعمل اشتراك */
    if (p === '/api/push/key' && req.method === 'GET') {
      try { const k = ensureVapid().publicKey; await flush(); return json(res, 200, { key: k }); }
      catch (e) { return json(res, 500, { error: 'الإشعارات مش متاحة دلوقتي' }); }
    }
    /* الكابتن بيسجّل اشتراك جهازه (أو بيشيله) بتوكنه هو */
    /* ---------- حذف الحساب والبيانات ----------
       جوجل بتطلب مسارين لأي تطبيق فيه إنشاء حساب: مسار جوه التطبيق، وصفحة
       على الويب توصلها من غير تسجيل دخول. الكابتن بيمسح حسابه بنفسه من
       الشاشة (متوثق بالتوكن)، واللي مش قادر يدخل بيسيب طلب من الصفحة. */
    if (p === '/delete-account' || p === '/delete-account.html') {
      const df = path.join(PUBLIC_DIR, 'delete-account.html');
      if (!fs.existsSync(df)) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return fs.createReadStream(df).pipe(res);
    }
    if (p === '/api/delete-request' && req.method === 'POST') {
      const b = await body(req);
      const phone = normPhone(b && b.phone);
      if (phone.length < 9) return json(res, 400, { error: 'اكتب رقم الموبايل اللي سجلت بيه' });
      const id = nextId('del');
      db.delreq[id] = { id, phone, role: String((b && b.role) || '').slice(0, 20), note: String((b && b.note) || '').slice(0, 300), at: now(), done: false };
      save();
      await flush();
      return json(res, 201, { ok: true, id, days: 7 });
    }
    if (p === '/api/captain/delete-me' && req.method === 'POST') {
      const b = await body(req);
      const cap = captainFor(req, url, b);
      if (!cap) return json(res, 401, { error: 'كابتن مش معروف' });
      const out = await purgeAccount({ captainId: cap.id, phone: cap.phone });
      return json(res, 200, { ok: true, deleted: out });
    }
    if (p === '/api/delete-requests' && req.method === 'GET') {
      if (!adminOk(req, url)) return json(res, 401, { error: 'مش مصرح' });
      const list = Object.values(db.delreq || {}).filter((x) => !x.done)
        .sort((a, b2) => (a.at < b2.at ? 1 : -1))
        .map((x) => ({ id: x.id, phone: x.phone, role: x.role || '', at: x.at }));
      return json(res, 200, { requests: list });
    }
    const drq = p.match(/^\/api\/delete-requests\/([^/]+)\/do$/);
    if (drq && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const rq = (db.delreq || {})[drq[1]];
      if (!rq) return json(res, 404, { error: 'مفيش طلب بالرقم ده' });
      const out = await purgeAccount({ phone: rq.phone });
      rq.done = true; rq.doneAt = now();
      save();
      await flush();
      return json(res, 200, { ok: true, deleted: out });
    }

    /* عدّاد الاشتراكات اللي على السيرفر: الشاشة بتسأل عنه عشان «شغالة» تبقى
       من السيرفر مش من المتصفح بس */
    if (p === '/api/captain/push' && req.method === 'GET') {
      const cap = captainFor(req, url, {});
      if (!cap) return json(res, 401, { error: 'كابتن مش معروف' });
      return json(res, 200, { count: subsOf(cap.id).length });
    }

    if (p === '/api/captain/push' && req.method === 'POST') {
      const b = await body(req);
      const cap = captainFor(req, url, b);
      if (!cap) return json(res, 401, { error: 'كابتن مش معروف' });
      if (b && b.remove && b.endpoint) { await dropPushSub(cap, String(b.endpoint)); return json(res, 200, { ok: true, count: subsOf(cap.id).length }); }
      try { await addPushSub(cap, b && b.subscription); } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 200, { ok: true, count: subsOf(cap.id).length });
    }

    /* تجربة إشعار لكابتن بعينه: صاحب المشروع بس. بتبعت إشعار حقيقي وترجع
       رد خدمة الدفع زي ما هو، عشان نعرف الإشعار وصل ولا اتقبل ولا اترفض */
    const pt = p.match(/^\/api\/captains\/([^/]+)\/push-test$/);
    if (pt && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const cap = db.captains[pt[1]];
      if (!cap) return json(res, 404, { error: 'مفيش كابتن بالرقم ده' });
      const subs = subsOf(cap.id);
      if (!subs.length) return json(res, 400, { error: 'الكابتن معندوش اشتراك إشعارات محفوظ' });
      ensureVapid();
      const payload = JSON.stringify({
        title: 'طق طق',
        body: 'دي تجربة إشعارات — لو وصلتك يبقى الإشعارات شغالة.',
        tag: 'tt-test-' + Date.now(),
        url: '/?captain=1',
      });
      const results = [];
      for (const sub of subs) {
        try {
          const r = await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 300, urgency: 'high' });
          results.push({ ok: true, status: (r && r.statusCode) || 201, host: (function () { try { return new URL(sub.endpoint).host; } catch (e) { return ''; } })() });
        } catch (e) {
          const code = Number(e && e.statusCode) || 0;
          results.push({ ok: false, status: code, host: (function () { try { return new URL(sub.endpoint).host; } catch (er) { return ''; } })(), error: String((e && e.body) || (e && e.message) || e).slice(0, 300) });
          if (code === 404 || code === 410) await dropPushSub(cap, sub.endpoint);
        }
      }
      return json(res, 200, { captain: cap.id, subs: subs.length, results });
    }

    /* تجربة إشعار لكابتن معيّن: بتبعت رسالة تجربة وترجّع نتيجة كل اشتراك،
       عشان نعرف الإشعار واصل ولا لأ من غير ما نكلم صاحب المشروع. */
    if (p === '/api/admin/push-test' && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const cap = db.captains[String(b.captainId || '')];
      if (!cap) return json(res, 404, { error: 'مفيش كابتن بالرقم ده' });
      const subs = subsOf(cap.id);
      if (!subs.length) return json(res, 200, { captainId: cap.id, subs: 0, results: [] });
      ensureVapid();
      const out = [];
      const payload = JSON.stringify({
        title: 'إشعار تجربة',
        body: 'دي تجربة إشعارات — لو وصلتك يبقى الإشعارات شغالة.',
        tag: 'tt-test-' + Date.now(),
        url: '/?captain=1',
      });
      for (const sub of subs) {
        let host = '';
        try { host = new URL(sub.endpoint).host; } catch (e) { host = 'bad-endpoint'; }
        try {
          const r = await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 60, urgency: 'high' });
          out.push({ host, status: (r && r.statusCode) || 201, ok: true });
        } catch (e) {
          const code = Number(e && e.statusCode) || 0;
          out.push({ host, status: code, ok: false, error: String(e && e.message || '').slice(0, 120) });
          if (code === 404 || code === 410) await dropPushSub(cap, sub.endpoint);
        }
      }
      await flush();
      return json(res, 200, { captainId: cap.id, subs: subs.length, results: out });
    }

    /* جرد الصور: مين لسه فيه صورة متخزنة، عشان صاحب المشروع يتأكد إن مفيش صور بتتراكم. */
    if (p === '/api/admin/photos' && req.method === 'GET') {
      if (!adminOk(req, url)) return json(res, 401, { error: 'مش مصرح' });
      const rows = await photosAudit();
      return json(res, 200, { photos: rows, total: rows.reduce((n, r) => n + r.kinds.length, 0) });
    }
    if (p === '/api/captains' && req.method === 'GET') {
      const all = Object.values(db.captains);
      if (adminOk(req, url)) {
        const list = all.map((c) => ({
          id: c.id, name: c.name, phone: c.phone, plate: c.plate, zone: c.zone, corridor: c.corridor || '',
          rating: c.rating, status: c.status || 'approved', docType: c.docType || 'license', motor: c.motor || '', chassis: c.chassis || '',
          hasId: !!(c.hasIdPhoto || c.idPhoto), hasPlate: !!(c.hasPlatePhoto || c.platePhoto), hasInvoice: !!c.hasInvoicePhoto,
          verified: !!c.verified, verifiedAt: c.verifiedAt || '', verifiedBy: c.verifiedBy || '', photosClearedAt: c.photosClearedAt || '',
          online: c.online !== false, availAt: c.availAt || '',
          createdAt: c.createdAt, self: !!c.ownerAdminId,
          /* اشتراكات الإشعارات: عددها والجهاز اللي جاية منه، من غير اللينك نفسه
             (اللينك مفتاح، مش بيتعرض لحد) */
          pushSubs: subsOf(c.id).length,
          pushHost: (function () { try { return (subsOf(c.id)[0] && new URL(subsOf(c.id)[0].endpoint).host) || ''; } catch (e) { return ''; } })(),
          pushAt: (subsOf(c.id).length && subsOf(c.id)[subsOf(c.id).length - 1].at) || '',
        })).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        return json(res, 200, { captains: list });
      }
      const list = all.filter((c) => (c.status || 'approved') === 'approved')
        .map((c) => ({ id: c.id, name: c.name, plate: c.plate, zone: c.zone, rating: c.rating }));
      return json(res, 200, { captains: list });
    }

    const cm = p.match(/^\/api\/captains\/([^/]+)\/(photo|approve|reject|verify|delete)$/);
    if (cm) {
      const cap = db.captains[cm[1]];
      if (!cap) return json(res, 404, { error: 'مفيش كابتن بالرقم ده' });
      if (cm[2] === 'photo') {
        if (!adminOk(req, url)) return json(res, 401, { error: 'مش مصرح' });
        const kq = url.searchParams.get('kind');
        const kind = (kq === 'plate' || kq === 'invoice') ? kq : 'id';
        const data = await getPhoto(cap.id, kind);
        if (!data) return json(res, 404, { error: 'مفيش صورة' });
        return json(res, 200, { data });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method' });
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const who = adminFrom(req, url, b);
      /* الحذف النهائي: للكابتن اللي اتاخد فيه قرار بس. المستني لسه بيتوافق أو بيترفض. */
      if (cm[2] === 'delete') {
        if ((cap.status || 'approved') === 'pending') return json(res, 400, { error: 'الكابتن لسه مستني قرار — وافق أو ارفض الأول' });
        if (cap.ownerAdminId) return json(res, 400, { error: 'التكتك ده مربوط بحساب صاحب المشروع، مش بيتحذف من هنا' });
        delete db.captains[cap.id];
        db.gone = db.gone || { captains: {} };
        db.gone.captains[cap.id] = now();
        try { await dropAllPushSubs(cap.id); } catch (e) { }
        try {
          if (pool) await pool.query('delete from taqtaq_photo where captain_id = $1', [cap.id]);
          else for (const k of Object.keys(db.photos || {})) if (k.indexOf(cap.id + ':') === 0) delete db.photos[k];
        } catch (e) { /* الصور بتتشال، والسجل بيتحذف برضه */ }
        save();
        await flush();
        return json(res, 200, { deleted: cap.id, by: who ? who.name : '' });
      }
      /* التحقق: الكابتن اتشاف واتأكد منه، والصور اتشالت خلاص. مسموح للكابتن
         المتوافق عليه من قبل كمان، عشان السجلات القديمة تتنضف. */
      if (cm[2] === 'verify') {
        cap.verified = true;
        cap.verifiedAt = now();
        cap.verifiedBy = who ? who.name : '';
        if (!cap.status) cap.status = 'approved';
        const cleared = await clearPhotos(cap.id);
        cap.hasIdPhoto = false; cap.hasPlatePhoto = false; cap.hasInvoicePhoto = false;
        cap.photosClearedAt = now();
        cap.photosClearedCount = cleared;
        save();
        await flush();
        return json(res, 200, { captain: { id: cap.id, name: cap.name, status: cap.status, verified: true, verifiedAt: cap.verifiedAt }, photosCleared: cleared });
      }
      cap.status = cm[2] === 'approve' ? 'approved' : 'rejected';
      cap.decidedAt = now();
      cap.decidedBy = who ? who.name : '';
      cap.decidedVia = who ? who.via : '';
      cap.reason = String(b.reason || '');
      if (cm[2] === 'approve') { cap.verified = true; cap.verifiedAt = now(); cap.verifiedBy = who ? who.name : ''; }
      /* القرار خلص: الصور مالهاش لازمة بعد كده، وبتتمسح على طول. */
      const cleared = await clearPhotos(cap.id);
      cap.hasIdPhoto = false; cap.hasPlatePhoto = false; cap.hasInvoicePhoto = false;
      cap.photosClearedAt = now();
      cap.photosClearedCount = cleared;
      save();
      await flush();
      return json(res, 200, { captain: { id: cap.id, name: cap.name, status: cap.status, verified: !!cap.verified, verifiedAt: cap.verifiedAt || '' }, photosCleared: cleared });
    }


    /* ---- كلام المشوار وموقع الكابتن: للراكب والكابتن بتاع نفس المشوار بس ---- */
    const lm = p.match(/^\/api\/rides\/([^/]+)\/(chat|loc)$/);
    if (lm) {
      const ride = db.rides[lm[1]];
      if (!ride) return json(res, 404, { error: 'مفيش مشوار بالرقم ده' });
      const b = req.method === 'POST' ? await body(req) : {};
      const who = liveWho(ride, req, url, b);
      if (!who) return json(res, 403, { error: 'مش مصرح' });

      if (lm[2] === 'chat') {
        if (req.method === 'GET') {
          if (!liveOn(ride)) return json(res, 200, { active: false, messages: [], at: now() });
          return json(res, 200, { active: true, messages: ride.chat || [], at: now() });
        }
        if (req.method !== 'POST') return json(res, 405, { error: 'مش مسموح' });
        if (!liveOn(ride)) return json(res, 409, { error: 'المشوار خلص، والكلام بيتمسح معاه' });
        const text = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, CHAT_MAX);
        if (!text) return json(res, 400, { error: 'اكتب رسالة' });
        ride.chat = Array.isArray(ride.chat) ? ride.chat : [];
        const last = ride.chat[ride.chat.length - 1];
        if (last && last.by === who && Date.now() - Date.parse(last.at) < 700) return json(res, 429, { error: 'استنى لحظة' });
        if (ride.chat.length >= CHAT_KEEP) ride.chat.splice(0, ride.chat.length - CHAT_KEEP + 1);
        const msg = { id: 'msg-' + crypto.randomBytes(4).toString('hex'), by: who, text, at: now() };
        ride.chat.push(msg);
        await flush();
        broadcast('chat.msg', { rideId: ride.id, msg }, (c) =>
          (c.role === 'rider' && c.rideId === ride.id) || (c.role === 'captain' && c.captainId === ride.captainId));
        return json(res, 201, { msg, messages: ride.chat });
      }

      /* الموقع: الكابتن بيبعته، والراكب بيقراه. بيتقبل والمشوار شغال بس */
      if (!liveOn(ride)) return json(res, 200, { active: false });
      if (req.method === 'POST') {
        if (who !== 'captain') return json(res, 403, { error: 'الكابتن هو اللي بيبعت الموقع' });
        const lat = Number(b.lat), lon = Number(b.lon);
        if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) {
          return json(res, 400, { error: 'إحداثيات مش صح' });
        }
        /* تليفون بيبعت كتير؟ بناخد أول قراية كل ثانيتين وبس، عشان الكتابة على الداتابيز تفضل خفيفة */
        if (ride.capPos && Date.now() - Date.parse(ride.capPos.at) < 2000) return json(res, 200, { ok: true, skipped: true });
        ride.capPos = { lat, lon, at: now(), acc: isFinite(Number(b.acc)) ? Math.round(Number(b.acc)) : null };
        await flush();
        broadcast('ride.pos', { rideId: ride.id, pos: ride.capPos }, (c) =>
          (c.role === 'rider' && c.rideId === ride.id) || (c.role === 'captain' && c.captainId === ride.captainId));
        return json(res, 200, { ok: true, at: ride.capPos.at });
      }
      return json(res, 200, { active: true, pickup: ride.pickup || null, pos: ride.capPos || null, at: now() });
    }

    if (p === '/api/rides' && req.method === 'POST') {
      const ride = createRide(await body(req));
      await flush();
      return json(res, 201, { ride: riderPayload(ride), riderToken: ride.riderToken });
    }

    const m = p.match(/^\/api\/rides\/([^/]+)(?:\/(accept|status|cancel))?$/);
    if (m) {
      const ride = db.rides[m[1]];
      if (!ride) return json(res, 404, { error: 'مفيش مشوار بالرقم ده' });
      const action = m[2];

      if (!action && req.method === 'GET') {
        const t = url.searchParams.get('token');
        const isRider = !!t && t === ride.riderToken;
        const isCaptain = !!t && !!ride.captainId && db.captains[ride.captainId]?.token === t;
        if (!isRider && !isCaptain && !adminFrom(req, url)) return json(res, 403, { error: 'مش مصرح' });
        if (isCaptain && !isRider) return json(res, 200, { ride: captainPayload(ride, ride.captainId) });
        return json(res, 200, { ride: isRider ? riderPayload(ride) : publicRide(ride) });
      }

      const b = req.method === 'POST' ? await body(req) : {};
      const captain = captainFor(req, url, b);

      if (action === 'accept') {
        if (!captain) return json(res, 403, { error: 'كابتن مش معروف' });
        if ((captain.status || 'approved') !== 'approved') return json(res, 403, { error: 'حسابك لسه مستني موافقة صاحب المشروع' });
        if (ride.status !== 'requested') return json(res, 409, { error: 'المشوار اتاخد خلاص' });
        ride.captainId = captain.id;
        applyCapLoc(ride, b);
        setStatus(ride, 'accepted', 'captain', captain.id);
        await flush();
        return json(res, 200, { ride: captainPayload(ride, captain.id) });
      }

      if (action === 'status') {
        if (!captain) return json(res, 403, { error: 'كابتن مش معروف' });
        if (ride.captainId !== captain.id) return json(res, 403, { error: 'المشوار مش لك' });
        applyCapLoc(ride, b);
        setStatus(ride, String(b.status || ''), 'captain', captain.id);
        await flush();
        return json(res, 200, { ride: captainPayload(ride, captain.id) });
      }

      if (action === 'cancel') {
        const isRider = b.token && b.token === ride.riderToken;
        const isCaptain = captain && ride.captainId === captain.id;
        if (!isRider && !isCaptain) return json(res, 403, { error: 'مش مصرح' });
        if (!['requested', 'accepted', 'arrived'].includes(ride.status)) return json(res, 409, { error: 'مينفعش تلغي دلوقتي' });
        setStatus(ride, 'cancelled', isRider ? 'rider' : 'captain');
        await flush();
        return json(res, 200, { ride: publicRide(ride) });
      }
    }

    /* مشوار تجربة اتحسب على كابتن: بيتشال من حساباته، وسجله بيفضل موجود */
    const vm = p.match(/^\/api\/admin\/rides\/([^/]+)\/void$/);
    if (vm && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      const r = db.rides[vm[1]];
      if (!r) return json(res, 404, { error: 'مفيش مشوار بالرقم ده' });
      const undo = !!(b && b.undo);
      r.voided = !undo;
      r.voidedAt = r.voided ? now() : '';
      r.voidedBy = r.voided ? (adminFrom(req, url, b) || {}).name || 'admin' : '';
      /* مشوار لسه مفتوح: بيتقفل كمان، عشان ما يفضلش طلب تجربة قاعد على شاشة أي كابتن */
      if (r.voided && ['requested', 'accepted', 'arrived', 'started'].indexOf(r.status) >= 0) {
        r.voidPrevStatus = r.status;
        r.status = 'cancelled';
        r.cancelledBy = 'admin';
        r.endedAt = now();
        r.updatedAt = now();
        r.history = Array.isArray(r.history) ? r.history : [];
        r.history.push({ status: 'cancelled', at: now(), by: 'admin' });
        if (r.pickup) { r.pickup = null; r.pickupClearedAt = now(); }
      } else if (undo && r.voidPrevStatus) {
        r.status = r.voidPrevStatus;
        delete r.voidPrevStatus;
        r.endedAt = '';
        r.updatedAt = now();
      }
      save(); await flush();
      broadcast('ride.updated', publicRide(r), (c) => c.role === 'captain' && sameCorridor(c, r.corridor));
      return json(res, 200, { ok: true, ride: { id: r.id, voided: !!r.voided, status: r.status } });
    }

    /* ---- اقتراحات الخطوط: الراكب بيبعت، وصاحب المشروع بس بيراجع ---- */

    if (p === '/api/suggestions' && req.method === 'POST') {
      try {
        const s = createSuggestion(await body(req));
        await flush();
        return json(res, 201, { suggestion: { id: s.id, status: s.status } });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }

    if (p === '/api/suggestions/count' && req.method === 'GET') {
      const n = Object.values(db.suggestions).filter((s) => s.status === 'pending').length;
      return json(res, 200, { pending: n });
    }

    if (p === '/api/suggestions' && req.method === 'GET') {
      if (!adminOk(req, url)) return json(res, 401, { error: 'مش مصرح' });
      const list = Object.values(db.suggestions).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return json(res, 200, { suggestions: list });
    }

    const sm = p.match(/^\/api\/suggestions\/([^/]+)\/(approve|reject)$/);
    if (sm && req.method === 'POST') {
      const b = await body(req);
      if (!adminOk(req, url, b)) return json(res, 401, { error: 'مش مصرح' });
      try {
        const s = decideSuggestion(sm[1], sm[2], b.fares, b.reason);
        await flush();
        return json(res, 200, { suggestion: s });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }

    if (p === '/api/lines' && req.method === 'GET') {
      return json(res, 200, { lines: Object.values(db.lines) });
    }

    if (p === '/api/stream') {
      const role = url.searchParams.get('role') === 'captain' ? 'captain' : 'rider';
      const rideId = url.searchParams.get('ride');
      const t = url.searchParams.get('token');
      if (role === 'captain') {
        const cap = captainFor(req, url, { token: t });
        if (!cap) return json(res, 403, { error: 'كابتن مش معروف' });
      } else if (rideId && db.rides[rideId] && t !== db.rides[rideId].riderToken) {
        return json(res, 403, { error: 'مش مصرح' });
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      const capMe = role === 'captain' ? captainFor(req, url, { token: t }) : null;
      const c = {
        res, role, rideId,
        corridor: role === 'captain' ? (url.searchParams.get('corridor') || (capMe && capMe.corridor) || '') : '',
        captainId: capMe ? capMe.id : null
      };
      clients.add(c);
      if (role === 'captain' && capMe) notifyWaiting();
      sseSend(c, 'hello', { role, at: now() });
      if (role === 'captain') {
        const openRides = (capMe.online === false) ? [] : Object.values(db.rides)
          .filter((r) => r.status === 'requested' && (!c.corridor || !r.corridor || r.corridor === c.corridor));
        openRides.forEach((r) => markDelivered(r, capMe.id));
        const open = openRides.map((r) => captainPayload(r, capMe.id));
        const mineRide = Object.values(db.rides)
          .find((r) => r.captainId === capMe.id && ['accepted', 'arrived', 'started'].includes(r.status));
        sseSend(c, 'snapshot', { open, mine: mineRide ? captainPayload(mineRide, capMe.id) : null, me: capMe.id });
      } else if (rideId && db.rides[rideId]) {
        sseSend(c, 'snapshot', { ride: riderPayload(db.rides[rideId]) });
      }
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { } }, 20000);
      req.on('close', () => {
        clearInterval(ping);
        clients.delete(c);
        if (role === 'captain' && capMe) notifyWaiting();
      });
      return;
    }

    // the app itself
    if ((p === '/' || p === '/index.html' || p === '/app') && fs.existsSync(APP_FILE)) {
      /* التطبيق بيتغيّر كل يوم، فالمتصفح مايحفظوش خالص: أي فتح بيجيب النسخة اللي على السيرفر.
         من غير كده تليفون فضّلت الصفحة مفتوحة عنده بيفضل على نسخة قديمة. */
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store, no-cache, must-revalidate, max-age=0', pragma: 'no-cache', expires: '0' });
      return fs.createReadStream(APP_FILE).pipe(res);
    }

    // Digital Asset Links: needed so the Android app opens the site full-screen (no address bar)
    if (p === '/.well-known/assetlinks.json') {
      const af = path.join(PUBLIC_DIR, '.well-known', 'assetlinks.json');
      if (fs.existsSync(af)) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return fs.createReadStream(af).pipe(res);
      }
    }

    // privacy policy page (plain public URL, needed for the Play listing)
    if (p === '/privacy' || p === '/privacy.html') {
      const pf = path.join(PUBLIC_DIR, 'privacy.html');
      if (fs.existsSync(pf)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return fs.createReadStream(pf).pipe(res);
      }
    }

    /* خدمة ملف التحميل من قاعدة البيانات (مش من الريبو) */
    if (p.indexOf('/dl/') === 0) {
      const raw = p.slice(4);
      const name = raw.replace(/[^a-zA-Z0-9._-]/g, '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/.test(raw)) return json(res, 404, { error: 'not found' });
      const a = await getAsset(name);
      if (!a) return json(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'content-type': 'application/vnd.android.package-archive',
        'content-length': String(a.buf.length),
        'content-disposition': 'attachment; filename="' + name + '"',
        'cache-control': 'no-store',
      });
      return res.end(a.buf);
    }

    /* صفحة تحميل نسخة الأندرويد (APK) — مسار عام، من غير أي إعلان */
    if (p === '/download' || p === '/download.html') {
      const dlf = path.join(PUBLIC_DIR, 'download.html');
      if (fs.existsSync(dlf)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return fs.createReadStream(dlf).pipe(res);
      }
    }

    if (p === '/terms' || p === '/terms.html') {
      const tf = path.join(PUBLIC_DIR, 'terms.html');
      if (fs.existsSync(tf)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return fs.createReadStream(tf).pipe(res);
      }
    }

    // test client (rider/captain debug screens)
    const file = (p === '/' || p === '/test') ? '/index.html' : p;
    const full = path.join(PUBLIC_DIR, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const type = full.endsWith('.webmanifest') ? 'application/manifest+json; charset=utf-8'
        : full.endsWith('.json') ? 'application/json; charset=utf-8'
        : full.endsWith('.png') ? 'image/png'
        : full.endsWith('.html') ? 'text/html; charset=utf-8'
        : full.endsWith('.css') ? 'text/css; charset=utf-8'
        : full.endsWith('.apk') ? 'application/vnd.android.package-archive'
        : full.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream';
      /* ملفات المكتبات الثابتة (الخرايط) بتتحفظ في المتصفح سنة، عشان الفتح التاني ما يحملهاش تاني */
      const vendor = p.indexOf('/vendor/') === 0 || p.indexOf('/img/') === 0;
      const extra = full.endsWith('.apk') ? { 'content-disposition': 'attachment; filename="' + path.basename(full) + '"' } : {};
      res.writeHead(200, Object.assign({ 'content-type': type, 'cache-control': vendor ? 'public, max-age=31536000, immutable' : 'no-store' }, extra));
      return fs.createReadStream(full).pipe(res);
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 400, { error: String(e && e.message ? e.message : e) });
  }
});

/* expire requests nobody accepted after 3 minutes */
setInterval(() => {
  for (const r of Object.values(db.rides)) {
    if (r.status === 'requested' && Date.now() - Date.parse(r.createdAt) > 180000) {
      /* القاعدة العادلة: «عرضناه على السيرفر» مش دليل إنه وصل تليفونه.
         اللي اتشاف على الشاشة ومسّي = مسّيه. اللي محدش أكّد وصوله = مش محسوب عليه. */
      const at = now();
      for (const o of Object.values(r.offers || {})) {
        if (o.seenAt) { if (!o.unableAt && !o.ignoredAt) o.ignoredAt = at; }
        else if (!o.unconfirmedAt) o.unconfirmedAt = at;
      }
      try { setStatus(r, 'expired', 'system'); } catch { }
    }
  }
}, 15000).unref?.();

/* إبقاء الخدمة صاحية: Render المجاني بينيم الخدمة بعد 15 دقيقة من غير زيارات،
   وأول واحد يفتح التطبيق بعد النوم بيستنى إقلاع بارد. بينج كل 10 دقايق على عنوان
   التطبيق نفسه بيمنع النوم، فالمستخدم (والمراجع في جوجل بلاي) بيلاقي التطبيق صاحي.
   عدد الدقايق قابل للتغيير من /api/keepwarm من غير إعادة نشر. */
const PUBLIC_URL = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://taqtaq.onrender.com';
let keepWarmMinutes = Number(process.env.KEEPWARM_MINUTES == null ? 10 : process.env.KEEPWARM_MINUTES);
let keepWarmTimer = null;
let keepWarmLast = null;
/* بنصحّي السيرفر بس، مش قاعدة البيانات. Neon المجاني بينيم الحساب بعد ٥ دقايق
   سكون وله حصة ساعات محدودة في الشهر؛ بينج على القاعدة كل ١٠ دقايق بيستهلك الحصة
   ومش بيضمن إنها صاحية (٥ دقايق سكون < ١٠ دقايق بينج). المستند كله في ذاكرة
   العملية، فالقراءة مش بتلمس القاعدة أصلاً — القاعدة بتصحى مع أول كتابة. */
function keepWarmTick() {
  const at = new Date().toISOString();
  fetch(PUBLIC_URL + '/api/health')
    .then((r) => r.text())
    .then(() => { keepWarmLast = { at, ok: true, db: 'untouched' }; })
    .catch(() => { keepWarmLast = { at, ok: false, db: 'untouched' }; });
}
function scheduleKeepWarm(minutes) {
  if (keepWarmTimer) { clearInterval(keepWarmTimer); keepWarmTimer = null; }
  keepWarmMinutes = Math.max(0, Number(minutes) || 0);
  if (keepWarmMinutes > 0) keepWarmTimer = setInterval(keepWarmTick, keepWarmMinutes * 60000);
  return keepWarmMinutes;
}

await initStore();
await loadPushSubs();
server.listen(PORT, HOST, () => {
  scheduleKeepWarm(keepWarmMinutes);
  console.log('طق طق server on http://' + HOST + ':' + PORT + '  (' + (pool ? 'postgres' : 'file ' + DB_FILE) + ')');
});
