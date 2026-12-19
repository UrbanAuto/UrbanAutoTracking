// Urban Auto — трекер авто. Cloudflare Worker + D1.
//   POST /webhook            ← Telegram (повідомлення з групи → етапи й фото авто)
//   GET  /api/car/:code      → дані авто для кабінету клієнта
//   GET  /photo/:code/:id    → фото (Telegram-токен ніколи не потрапляє до клієнта)

import { handleContract, adminContracts, purgeContracts } from './contract.js';
import { classifyLabel, fixLatin, dates as cpDates, parseDigest, isServiceMessage, ARRIVAL_LINE_RE } from './cargoplus.js';
import { maybeChat, purgeChatState, morningGreeting, purgeMorningMarks, adminAiGet, adminAiSet, adminAiTest, adminMorningPreview, KYIV } from './chat.js';

// Етапи. Бот шукає в тексті повідомлення ключові слова (укр/рос/англ).
// Явно вказати етап можна й так: #етап3 або #3. Слова підлаштуємо під ваші реальні повідомлення.
// Повідомлення CargoPlus мають вигляд «📍 Статус: Розформований», «📅 Розформування контейнера: 20.11.2026»,
// «2015 FORD ESCAPE SE», «VIN: …». Статуси, яких я ще не бачив, треба додати сюди (regex на текст статусу).
const STAGES = [
  { id: 1, title: 'Викуплено з Аукціону',      re: /викуплен|выкуплен|куплен|вам\s+призначено|назначен|won|bought|purchased/i },
  { id: 2, title: 'Отримання з аукціону',      re: /отриман|отримали|забра[лв]|вивез|вывез|pick.?up|picked/i },
  { id: 3, title: 'Доставка',                  re: /прийом|прием|автовоз|доставк|прямує|в дорозі|в дороге|в пути|транспорт|delivery/i },
  { id: 4, title: 'Майданчик',                 re: /майданчик|площадк|склад|yard|warehouse/i },
  { id: 5, title: 'Завантаження в контейнер',  re: /завантаж|погруз|loaded|в контейнер/i },
  { id: 6, title: 'Розформування контейнера',  re: /розформ|розвантаж|devan|unload/i },
];
const CONTAINER_RE = /номер\s+контейнер[а-яіїєґ]*[ \t]*(?:№|#|:|-)?[ \t]*([^\n]{3,40})/i;   // «Номер контейнера: ABCDEFG2299 (MAERSK)»
const ROUTE_RE = /маршрут\s*:\s*([^\n]{3,80})/i;   // «🧭 Маршрут: Лос-Анджелес (США) → Клайпеда (Литва)»
const ORDER_RE = /cargoplus\.pro\/cars\/order_(\d+)/i;   // «…/cars/order_20171» — номер замовлення CargoPlus (запасний ключ авто)
const BOOKING_RE = /(?:номер\s+)?(?:букінг[а-яіїєґ]*|booking)[ \t]*(?:№|#|:|-)?[ \t]*([^\n]{3,40})/i;   // значення лише в ТОМУ Ж рядку: «Статус: Букінг» без номера не забирає наступний рядок

const VIN_RE = /(?<![A-Z0-9])[A-HJ-NPR-Z0-9]{17}(?![A-Z0-9])/i;
const TITLE_RE = /^\s*((?:19|20)\d{2}\s+[^\n]{2,})$/m;   // «2015 FORD ESCAPE SE»
const DATE_RE = /(\d{2})\.(\d{2})\.(20\d{2})/;           // «20.11.2026»
const LOT_RE = /(?:lot|лот)\s*[#№:]?\s*(\d{6,9})/i;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export default {
  // щохвилини (див. [triggers] у wrangler.toml)
  async scheduled(event, env, ctx) { ctx.waitUntil(flushBuffer(env)); ctx.waitUntil(purgeContracts(env).catch((e) => console.error('purge', String(e).slice(0, 120))));
    ctx.waitUntil(morningGreeting(env, new Date(event.scheduledTime)).catch((e) => console.error('morning', String(e).slice(0, 120))));
    ctx.waitUntil(portReminders(env, new Date(event.scheduledTime)).catch((e) => console.error('port7', String(e).slice(0, 120))));
    if (new Date(event.scheduledTime).getUTCMinutes() === 0) ctx.waitUntil(Promise.all([purgeChatState(env), purgeMorningMarks(env)]).catch((e) => console.error('purgeChat', String(e).slice(0, 120)))); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    try {
      if (req.method === 'POST' && url.pathname === '/webhook') return await webhook(req, env, ctx);
      if (url.pathname.startsWith('/admin/api/')) return await admin(req, env, url);
      let m;
      if ((m = url.pathname.match(/^\/api\/car\/([A-Za-z0-9]{6,32})$/))) return await apiCar(m[1].toUpperCase(), env);
      if ((m = url.pathname.match(/^\/photo\/([A-Za-z0-9]{6,32})\/(\d+)$/))) return await photo(req, ctx, env, m[1].toUpperCase(), +m[2]);
      if (url.pathname === '/') return new Response('Urban Auto tracking API', { headers: cors(env) });
      return json(env, { error: 'not_found' }, 404);
    } catch (e) {
      console.error(e);
      return json(env, { error: 'server_error' }, 500);
    }
  },
};

/* ───────────── допоміжне ───────────── */
const cors = (env) => ({ 'access-control-allow-origin': env.ALLOWED_ORIGIN || '*', 'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS', 'access-control-allow-headers': 'authorization,content-type', 'access-control-max-age': '600' });
const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(env) } });

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

function newCode() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return [...b].map((x) => ALPHABET[x % ALPHABET.length]).join('');
}

const clientLink = (env, code) => `${(env.SITE_URL || '').replace(/\/$/, '')}/?c=${code}`;

/* ───────────── API для клієнта ───────────── */
async function apiCar(code, env) {
  const car = await env.DB.prepare('SELECT code, vin, lot, booking, container, route, title, ship_exit, ship_entry, formation FROM cars WHERE code = ?1').bind(code).first();
  if (!car) return json(env, { error: 'not_found' }, 404);
  const { results } = await env.DB.prepare('SELECT id, stage, photo_id IS NOT NULL AS has_photo, ts FROM events WHERE code = ?1 ORDER BY ts, id').bind(code).all();

  const now = Date.now();
  const stages = STAGES.map((s) => ({ id: s.id, title: s.title, date: null, planned: false, photos: [] }));
  let current = 0, updated = 0;
  for (const ev of results) {
    const st = stages[ev.stage - 1];
    if (!st) continue;
    if (!st.date || ev.ts < st.date) st.date = ev.ts;
    if (ev.has_photo) st.photos.push(ev.id);
    if (ev.ts <= now) { current = Math.max(current, ev.stage); updated = Math.max(updated, ev.ts); } // майбутня дата = лише план
  }
  for (const st of stages) st.planned = !!st.date && st.date > now;
  // Сирі тексти з групи клієнту не віддаємо — лише етап, дату й фото.
  return json(env, { code: car.code, title: car.title, vin: car.vin, lot: car.lot, booking: car.booking, container: car.container, route: car.route, shipExit: car.ship_exit || null, shipEntry: car.ship_entry || null, formation: car.formation || null, current, updated: updated || null, stages });
}

async function photo(req, ctx, env, code, id) {
  const cache = caches.default;
  const hit = await cache.match(req);
  if (hit) return hit;
  const ev = await env.DB.prepare('SELECT photo_id, thumb_id FROM events WHERE id = ?1 AND code = ?2 AND photo_id IS NOT NULL').bind(id, code).first();
  if (!ev) return json(env, { error: 'not_found' }, 404);
  const wantThumb = new URL(req.url).searchParams.get('s') === 'thumb';
  const f = await tg(env, 'getFile', { file_id: (wantThumb && ev.thumb_id) || ev.photo_id });
  const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.file_path}`);
  if (!r.ok) return json(env, { error: 'file_unavailable' }, 502);
  const ext = (f.file_path.split('.').pop() || '').toLowerCase();
  const type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const res = new Response(r.body, { headers: { 'content-type': type, 'cache-control': 'public, max-age=86400', ...cors(env) } });
  ctx.waitUntil(cache.put(req, res.clone()));
  return res;
}

/* ───────────── адмін-панель (токен у заголовку Authorization: Bearer …) ───────────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function safeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

async function admin(req, env, url) {
  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!env.ADMIN_TOKEN || !safeEqual(token, env.ADMIN_TOKEN)) { await sleep(500); return json(env, { error: 'unauthorized' }, 401); }

  const path = url.pathname.slice('/admin/api'.length);
  let m;
  // список усіх авто
  if (req.method === 'GET' && path === '/cars') {
    const now = Date.now();
    const { results } = await env.DB.prepare(`
      SELECT c.code, c.title, c.vin, c.order_id, c.booking, c.container, c.route, c.created_at,
        (SELECT MAX(stage) FROM events e WHERE e.code = c.code AND e.ts <= ?1) AS current,
        (SELECT COUNT(*) FROM events e WHERE e.code = c.code AND e.photo_id IS NOT NULL) AS photos,
        (SELECT COUNT(*) FROM events e WHERE e.code = c.code) AS events,
        (SELECT MAX(e.ts) FROM events e WHERE e.code = c.code AND e.ts <= ?1) AS updated
      FROM cars c ORDER BY COALESCE(updated, c.created_at) DESC`).bind(now).all();
    const buffered = (await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE code = ''").first())?.n || 0;
    return json(env, { total: STAGES.length, stages: STAGES.map((s) => s.title), buffered, cars: results.map((c) => ({ ...c, current: c.current || 0 })) });
  }
  // деталі авто: етапи, фото, події
  if (req.method === 'GET' && (m = path.match(/^\/car\/([A-Za-z0-9]{6,32})$/))) {
    const code = m[1].toUpperCase();
    const car = await env.DB.prepare('SELECT code, title, vin, lot, order_id, booking, container, route, ship_exit, ship_entry, formation, created_at FROM cars WHERE code = ?1').bind(code).first();
    if (!car) return json(env, { error: 'not_found' }, 404);
    const { results } = await env.DB.prepare('SELECT id, stage, ts, msg_id, photo_id IS NOT NULL AS photo FROM events WHERE code = ?1 ORDER BY stage, ts, id').bind(code).all();
    return json(env, { car, stages: STAGES.map((s) => s.title), events: results });
  }
  // видалення авто разом з усіма подіями та фото; block=1 — ще й ігнорувати його повідомлення надалі
  if (req.method === 'DELETE' && (m = path.match(/^\/car\/([A-Za-z0-9]{6,32})$/))) {
    const code = m[1].toUpperCase();
    const car = await env.DB.prepare('SELECT vin, order_id FROM cars WHERE code = ?1').bind(code).first();
    if (!car) return json(env, { error: 'not_found' }, 404);
    const stmts = [
      env.DB.prepare('DELETE FROM events WHERE code = ?1').bind(code),
      env.DB.prepare('DELETE FROM ctx WHERE code = ?1').bind(code),
      env.DB.prepare('DELETE FROM push_group_cars WHERE code = ?1').bind(code),
      env.DB.prepare('DELETE FROM cars WHERE code = ?1').bind(code),
    ];
    if (url.searchParams.get('block') === '1') {
      if (car.vin) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO blocked (key, note, created_at) VALUES (?1, ?2, ?3)').bind(car.vin, 'видалено в адмінці', Date.now()));
      if (car.order_id) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO blocked (key, note, created_at) VALUES (?1, ?2, ?3)').bind(`order:${car.order_id}`, 'видалено в адмінці', Date.now()));
    }
    await env.DB.batch(stmts);
    return json(env, { ok: true });
  }
  // видалення однієї події/фото
  if (req.method === 'DELETE' && (m = path.match(/^\/event\/(\d+)$/))) {
    const r = await env.DB.prepare('DELETE FROM events WHERE id = ?1').bind(+m[1]).run();
    return json(env, { ok: true, deleted: r.meta?.changes || 0 });
  }
  // «чорний список» і розблокування
  if (req.method === 'GET' && path === '/blocked') {
    const { results } = await env.DB.prepare('SELECT key, note, created_at FROM blocked ORDER BY created_at DESC').all();
    return json(env, { blocked: results });
  }
  if (req.method === 'DELETE' && (m = path.match(/^\/blocked\/(.+)$/))) {
    await env.DB.prepare('DELETE FROM blocked WHERE key = ?1').bind(decodeURIComponent(m[1])).run();
    return json(env, { ok: true });
  }
  // ── договори (персональні дані розшифровуються лише тут) ──
  if (req.method === 'GET' && path === '/ai') return json(env, await adminAiGet(env));
  if (req.method === 'PUT' && path === '/ai') return json(env, await adminAiSet(env, await req.json().catch(() => ({}))));
  if (req.method === 'POST' && path === '/ai/morning-preview') {
    try { return json(env, await adminMorningPreview(env)); } catch (e) { return json(env, { error: String(e.message || e).slice(0, 300) }, 200); }
  }
  if (req.method === 'POST' && path === '/ai/test') {
    try { const b = await req.json().catch(() => ({})); return json(env, await adminAiTest(env, b.text, b.fortune === true)); }
    catch (e) { return json(env, { error: String(e.message || e).slice(0, 300) }, 200); }
  }
  if (req.method === 'GET' && path === '/contracts') return json(env, { contracts: await adminContracts(env) });
  if (req.method === 'DELETE' && (m = path.match(/^\/contracts\/(\d{1,9})$/))) {
    const r = await env.DB.prepare('DELETE FROM contracts WHERE number = ?1').bind(+m[1]).run();
    await env.DB.prepare('DELETE FROM kv WHERE k LIKE ?1 AND v LIKE ?2').bind('cdraft:%', `{"number":${+m[1]},%`).run();
    return json(env, { ok: true, deleted: r.meta?.changes || 0 });
  }

  // ── групи для пуш-сповіщень ──
  if (req.method === 'GET' && path === '/groups') {
    const { results } = await env.DB.prepare('SELECT chat_id, title, type, status, scope, last_error, created_at FROM push_groups ORDER BY created_at DESC').all();
    const { results: links } = await env.DB.prepare('SELECT chat_id, code FROM push_group_cars').all();
    return json(env, { groups: results.map((g) => ({ ...g, cars: links.filter((l) => l.chat_id === g.chat_id).map((l) => l.code) })) });
  }
  if (req.method === 'POST' && path === '/groups') {
    let body; try { body = await req.json(); } catch { return json(env, { error: 'bad_json' }, 400); }
    const id = String(body.chat_id || '').trim();
    if (!/^-?\d{5,20}$/.test(id)) return json(env, { error: 'bad_chat_id' }, 400);
    let chat; try { chat = await tg(env, 'getChat', { chat_id: id }); } catch (e) { return json(env, { error: 'bot_not_in_chat', detail: String(e).slice(0, 160) }, 400); }
    await env.DB.prepare("INSERT INTO push_groups (chat_id, title, type, status, scope, created_at) VALUES (?1,?2,?3,'active','cars',?4) ON CONFLICT(chat_id) DO UPDATE SET title = ?2, type = ?3, status = 'active', last_error = NULL")
      .bind(id, chat.title || chat.username || id, chat.type, Date.now()).run();
    return json(env, { ok: true, chat_id: id, title: chat.title || id });
  }
  if ((m = path.match(/^\/groups\/(-?\d{5,20})$/))) {
    const id = m[1];
    if (req.method === 'PUT') {
      let body; try { body = await req.json(); } catch { return json(env, { error: 'bad_json' }, 400); }
      const g = await env.DB.prepare('SELECT chat_id FROM push_groups WHERE chat_id = ?1').bind(id).first();
      if (!g) return json(env, { error: 'not_found' }, 404);
      const stmts = [];
      if (['active', 'disabled'].includes(body.status)) stmts.push(env.DB.prepare('UPDATE push_groups SET status = ?2, last_error = NULL WHERE chat_id = ?1').bind(id, body.status));
      if (['all', 'cars'].includes(body.scope)) stmts.push(env.DB.prepare('UPDATE push_groups SET scope = ?2 WHERE chat_id = ?1').bind(id, body.scope));
      if (Array.isArray(body.cars)) {
        stmts.push(env.DB.prepare('DELETE FROM push_group_cars WHERE chat_id = ?1').bind(id));
        for (const c of [...new Set(body.cars.map((x) => String(x).toUpperCase()).filter((x) => /^[A-Z0-9]{6,32}$/.test(x)))])
          stmts.push(env.DB.prepare('INSERT OR IGNORE INTO push_group_cars (chat_id, code) SELECT ?1, code FROM cars WHERE code = ?2').bind(id, c));
      }
      if (stmts.length) await env.DB.batch(stmts);
      return json(env, { ok: true });
    }
    if (req.method === 'DELETE') {
      await env.DB.batch([env.DB.prepare('DELETE FROM push_group_cars WHERE chat_id = ?1').bind(id), env.DB.prepare('DELETE FROM push_groups WHERE chat_id = ?1').bind(id)]);
      if (url.searchParams.get('leave') === '1') { try { await tg(env, 'leaveChat', { chat_id: id }); } catch (e) { /* вже поза групою */ } }
      return json(env, { ok: true });
    }
  }
  if (req.method === 'POST' && (m = path.match(/^\/groups\/(-?\d{5,20})\/test$/))) {
    try { await tg(env, 'sendMessage', { chat_id: m[1], text: '✅ Тестове сповіщення Urban Auto Tracking.\nЦя група підключена: сюди надходитимуть оновлення по авто.' }); return json(env, { ok: true }); }
    catch (e) { return json(env, { ok: false, error: String(e).slice(0, 200) }, 200); }
  }
  return json(env, { error: 'not_found' }, 404);
}

/* ───────────── Telegram webhook ───────────── */
async function webhook(req, env, ctx) {
  if (env.WEBHOOK_SECRET && req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET)
    return new Response('forbidden', { status: 403 });
  let update;
  try { update = await req.json(); } catch { return new Response('bad request', { status: 400 }); }
  // Бота додали/видалили з групи або каналу → група з'являється в адмінці (статус «pending»: пуші не йдуть, доки власник не підтвердить)
  const mc = update.my_chat_member;
  if (mc && ['group', 'supergroup', 'channel'].includes(mc.chat?.type)) {
    try {
      const st = mc.new_chat_member?.status, id = String(mc.chat.id);
      if (st === 'member' || st === 'administrator') {
        const was = mc.old_chat_member?.status;
        if (!was || was === 'left' || was === 'kicked') await greet(env, id); // привітання лише коли бота справді щойно додали (не при підвищенні до адміна)
        await env.DB.prepare("INSERT INTO push_groups (chat_id, title, type, status, scope, created_at) VALUES (?1,?2,?3,'pending','cars',?4) ON CONFLICT(chat_id) DO UPDATE SET title = ?2, type = ?3, last_error = NULL, status = CASE WHEN status = 'error' THEN 'active' ELSE status END")
          .bind(id, mc.chat.title || id, mc.chat.type, Date.now()).run();
      } else if (st === 'left' || st === 'kicked') {
        await env.DB.prepare("UPDATE push_groups SET status = 'error', last_error = 'бота видалено з групи' WHERE chat_id = ?1").bind(id).run();
      }
    } catch (e) { console.error('my_chat_member', e); }
  }
  const msg = update.message || update.channel_post || update.business_message; // business_message — режим «Секретар» (чат з ботом CargoPlus)
  // група стала супергрупою — переносимо підключення на новий chat_id
  if (msg?.migrate_to_chat_id) {
    try {
      const o = String(msg.chat.id), n = String(msg.migrate_to_chat_id);
      await env.DB.batch([
        env.DB.prepare('UPDATE push_groups SET chat_id = ?2 WHERE chat_id = ?1').bind(o, n),
        env.DB.prepare('UPDATE push_group_cars SET chat_id = ?2 WHERE chat_id = ?1').bind(o, n),
      ]);
    } catch (e) { console.error('migrate', e); }
  }
  if (msg && update.backfill) msg.__quiet = true; // імпорт історії (tools/backfill.mjs): без сповіщень у чат
  if (update.backfill_reset && msg) await env.DB.prepare("DELETE FROM ctx WHERE key LIKE ?1").bind(`${msg.chat.id}:%`).run(); // старт імпорту — без застарілого «поточного авто»
  if (msg) {
    try { await handleMessage(msg, env, ctx); } catch (e) { console.error('handleMessage', e); }
  }
  if (update.callback_query) {
    try { await handleCallback(update.callback_query, env); } catch (e) { console.error('callback', e); }
  }
  return new Response('ok'); // завжди 200, щоб Telegram не повторював «биті» повідомлення
}

const reply = (env, msg, text) => (msg.business_connection_id || msg.__quiet) ? null : // у чужому бізнес-чаті від імені бота нічого не пишемо
  tg(env, 'sendMessage', { chat_id: msg.chat.id, text, message_thread_id: msg.message_thread_id, // На повідомлення іншого бота — звичайне повідомлення, а не reply: так воно не адресоване йому й не запускає цикл бот↔бот
    ...(msg.from?.is_bot ? {} : { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } }) }).catch(console.error);

// Розбір повідомлення: VIN, назва авто, дата події, «сигнал» для визначення етапу.
function parseInfo(text) {
  const vin = (text.match(VIN_RE) || [])[0]?.toUpperCase();
  const lot = (text.match(LOT_RE) || [])[1];
  const title = (text.match(TITLE_RE) || [])[1]?.trim();
  const dt = cpDates(text);   // дати з тексту: розформування / формування контейнера / вихід судна (≈полудень за Києвом)
  // Для пошуку етапу прибираємо посилання, VIN, назву авто й «54 фото», щоб вони не давали хибних збігів
  const signal = text
    .replace(/https?:\/\/\S+/g, ' ').replace(new RegExp(VIN_RE.source, 'gi'), ' ')
    .replace(TITLE_RE, ' ').replace(/\d+\s*фото/gi, ' ').replace(/VIN:?/gi, ' ').replace(new RegExp(BOOKING_RE.source, 'gi'), ' ').replace(new RegExp(CONTAINER_RE.source, 'gi'), ' ').replace(new RegExp(ROUTE_RE.source, 'gi'), ' ').replace(/Статус:?[ \t]*[^\n]*/gi, ' ').replace(/вихід\s+судна[^\n]*|(?<![а-яіїєґ])формування\s+контейнера[^\n]*/gi, ' ').replace(ARRIVAL_LINE_RE, ' ');
  const booking = (text.match(BOOKING_RE) || [])[1]?.replace(/[\s.,;]+$/, '').trim() || null;
  const container = (text.match(CONTAINER_RE) || [])[1]?.replace(/[\s.,;]+$/, '').trim() || null;
  const orderId = (text.match(ORDER_RE) || [])[1] || null;
  const route = (text.match(ROUTE_RE) || [])[1]?.replace(/[\s.,;]+$/, '').trim() || null;
  const captionLabel = (text.match(/[A-HJ-NPR-Z0-9]{17}_([^\n]+)/i) || [])[1]?.trim() || null;   // «VIN_Видача з терміналу» → «Видача з терміналу»
  const statusLabel = (text.match(/Статус:?[ \t]*([^\n]+)/i) || [])[1]?.trim() || null;
  // Дата події залежить від етапу (див. handleMessage): розформування → дата розформування, завантаження → формування контейнера
  return { vin, lot, title, dt, signal, booking, container, orderId, route, captionLabel, statusLabel };
}

async function handleMessage(msg, env, ctx) {
  const chatId = String(msg.chat.id);
  // NFC: Telegram інколи надсилає «й» як «и» + U+0306 (дві частини) — без нормалізації слова на кшталт «Майданчик» не розпізнаються
  const text = (msg.text || msg.caption || '').normalize('NFC').trim();
  // Бізнес-чат (режим «Секретар»): беремо лише вхідні від співрозмовника, без команд
  if (msg.business_connection_id && (msg.from?.id !== msg.chat.id || text.startsWith('/'))) return;
  const ctxKey = `${chatId}:${msg.message_thread_id || 0}`;

  // договори: команди й дані клієнта в особистому чаті з дозволеним користувачем (CONTRACT_USERS)
  if (!msg.business_connection_id && ctx && await handleContract(msg, env, ctx)) return;

  // відповідь на привітання бота (у будь-якому чаті, де він є)
  if (await maybeTeaseReply(msg, env)) return;

  // живе спілкування (ШІ): відповіді на повідомлення бота, згадки в групах, особисті чати
  if (ctx && await maybeChat(msg, env, ctx)) return;

  // /id працює скрізь — щоб дізнатися chat_id групи для ALLOWED_CHATS
  if (/^\/id(@\w+)?$/i.test(text)) return await reply(env, msg, `chat_id: ${chatId}`);

  const allowed = (env.ALLOWED_CHATS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(chatId)) return; // чужі чати ігноруємо

  if (text.startsWith('/')) {
    // Команди, адресовані іншим ботам (напр. /start@cargoplus_notify_bot), не наші — мовчимо
    const target = (text.match(/^\/\w+@(\w+)/) || [])[1];
    if (target && target.toLowerCase() !== (env.BOT_USERNAME || 'urbanauto_tracking_bot').toLowerCase()) return;
    return handleCommand(msg, text, ctxKey, env);
  }

  // CargoPlus: службові повідомлення ігноруємо; зведення «Одночасно оновлено N авто» (без VIN) — окрема обробка, картки не міняємо
  if (isServiceMessage(text)) return;
  const digest = parseDigest(text);
  if (digest) return await handleDigest(msg, env, digest);

  // 1) до якого авто належить повідомлення
  const { vin, lot, title, dt, signal, booking, container, orderId, route, captionLabel, statusLabel } = parseInfo(text);
  const photos = msg.photo?.length ? msg.photo : null;
  // Зображення, надіслане «файлом» (без стиснення), теж вважаємо фото. Жодне фото не відкидаємо за розміром чи якістю.
  const doc = !photos && msg.document && /^image\//i.test(msg.document.mime_type || '') ? msg.document : null;
  const photoId = photos ? photos[photos.length - 1].file_id : doc ? doc.file_id : null;
  const thumbId = photos ? photos[Math.min(1, photos.length - 1)].file_id : doc ? (doc.thumbnail?.file_id || doc.file_id) : null;
  const uid = (photos ? photos[photos.length - 1].file_unique_id : doc?.file_unique_id) || null; // однакове фото, надіслане двічі, має однаковий uid
  // Авто, видалене в адмінці з позначкою «не додавати знову», ігноруємо (за VIN або номером замовлення)
  if (vin || orderId) {
    const b = await env.DB.prepare('SELECT 1 AS x FROM blocked WHERE key IN (?1, ?2)').bind(vin || '-', orderId ? `order:${orderId}` : '-').first();
    if (b) return;
  }

  // Є назва етапу (підпис «VIN_Назва» або рядок «Статус: Назва»), але в трекері такого етапу немає → повідомлення пропускаємо
  const label = captionLabel || statusLabel;
  const cls = classifyMessage(text, label, signal);   // { stage } | { out, key, label } (поза етапами) | null
  const outside = cls?.out ? cls : null;
  const textStage = cls?.stage || 0;
  const unknownStage = !!label && !cls;
  const skipKey = `skip:${chatId}:${msg.message_thread_id || 0}`;
  // фото без підпису (продовження альбому) після пропущеного етапу — теж пропускаємо, щоб не потрапили в попередній етап
  if (photoId && !text && !unknownStage && !outside) {
    const sk = await env.DB.prepare('SELECT code FROM ctx WHERE key = ?1').bind(skipKey).first();
    if (sk && Date.now() - Number(sk.code) < 10 * 60 * 1000) return;
  }
  let code = null, groupEvent = null, created = false;

  // Спершу шукаємо вже існуючу картку (VIN → номер замовлення CargoPlus → лот): нову створюємо лише якщо такої немає
  if (vin) code = (await env.DB.prepare('SELECT code FROM cars WHERE vin = ?1').bind(vin).first())?.code;
  if (!code && orderId) code = (await env.DB.prepare('SELECT code FROM cars WHERE order_id = ?1').bind(orderId).first())?.code;
  if (!code && lot) code = (await env.DB.prepare('SELECT code FROM cars WHERE lot = ?1').bind(lot).first())?.code;
  if (!code && (vin || lot) && !unknownStage && !outside) {
    ({ code, created } = await createCar(env, { vin, lot, orderId, title: title || (vin ? `VIN ${vin}` : `Лот ${lot}`) }));
  }
  if (code && !created) {
    // дозаповнюємо відсутні дані існуючої картки (VIN/лот/номер замовлення), нічого не перезаписуючи
    await env.DB.prepare('UPDATE cars SET vin = COALESCE(vin, ?1), lot = COALESCE(lot, ?2), order_id = COALESCE(order_id, ?3) WHERE code = ?4')
      .bind(vin || null, lot || null, orderId, code).run().catch(() => {}); // UNIQUE(vin) може збігтися з іншою карткою — тоді просто пропускаємо
  }
  let groupMarker = null;
  if (!code && msg.media_group_id) {
    groupEvent = await env.DB.prepare('SELECT code, stage FROM events WHERE group_id = ?1 AND chat_id = ?2 AND code <> \'\' LIMIT 1').bind(msg.media_group_id, chatId).first();
    code = groupEvent?.code;
  }
  // Підписане фото альбому могло бути ДУБЛІКАТОМ (подію не створено) — етап альбому все одно запам'ятовуємо, щоб наступні фото цього альбому
  // (нові) пішли в ТОЙ САМИЙ етап, а не в «поточний» етап авто.
  if (msg.media_group_id && !text) {
    const gm = await env.DB.prepare('SELECT v FROM kv WHERE k = ?1').bind(`grp:${chatId}:${msg.media_group_id}`).first();
    if (gm) { try { groupMarker = JSON.parse(gm.v); } catch { /* пошкоджений маркер ігноруємо */ } }
    if (groupMarker && !groupEvent) { groupEvent = { code: groupMarker.c, stage: groupMarker.s }; if (!code) code = groupMarker.c; }
  }
  // «Поточне авто» (reply або контекст чату) — лише для повідомлень БЕЗ власного ідентифікатора. Якщо в тексті є VIN / номер замовлення / лот,
  // а такої картки немає, це інше авто: не прив'язуємо його до чужої картки (так раніше маршрути потрапляли не тим авто).
  const hasId = !!(vin || orderId || lot);
  if (!code && !hasId && msg.reply_to_message) {
    code = (await env.DB.prepare('SELECT code FROM events WHERE chat_id = ?1 AND msg_id = ?2').bind(chatId, msg.reply_to_message.message_id).first())?.code;
  }
  if (!code && !hasId) code = (await env.DB.prepare('SELECT code FROM ctx WHERE key = ?1').bind(ctxKey).first())?.code;
  if (!code && photoId && !unknownStage && !outside) code = await bufferPhoto(env, msg, chatId, ctxKey, photoId, thumbId, uid);
  if (unknownStage || outside) {
    // Етап «поза етапами» (Букінг, Прямує до терміналу, Видача, Оформлений, Completed) або невідомий: у кабінет не додаємо,
    // але інформацію (букінг/контейнер/маршрут/дати) зберігаємо, а сповіщення йде в групу й у всі підключені групи.
    // Маркер пропуску потрібен лише для фото-альбому з підписом: його безпідписні частини теж не мають потрапити в попередній етап.
    if (photoId) await env.DB.prepare('INSERT INTO ctx (key, code) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET code = ?2').bind(skipKey, String(Date.now())).run();
    if (code) await saveInfo(env, code, { booking, container, route, dt });
    if (!(await once(env, `cp:${chatId}:${msg.message_id}`))) return;   // повторна доставка Telegram — не дублюємо
    const car = code ? await env.DB.prepare('SELECT title, vin FROM cars WHERE code = ?1').bind(code).first() : null;
    const infoLines = [route && `🧭 Маршрут: ${route}`, container && `📦 Контейнер: ${container}`, booking && `🗒️ Букінг: ${booking}`, dt.shipExit && `🚢 Вихід судна: ${fmtDate(dt.shipExit)}`, dt.shipEntry && `⚓️ Прибуття судна: ${fmtDate(dt.shipEntry)}`, dt.formation && `🏗️ Формування контейнера: ${fmtDate(dt.formation)}`].filter(Boolean);
    if (outside) {
      const shown = fixLatin(label || '').trim();
      const lines = [`ℹ️ «${shown && shown.toLowerCase() !== outside.label.toLowerCase() ? `${outside.label} / ${shown}` : outside.label}» — поза етапами трекера (у кабінет не додається)`,
        car && `🚗 ${car.title}`, car?.vin && `VIN: ${car.vin}`, ...infoLines, car && `🔗 ${clientLink(env, code)}`].filter(Boolean);
      await reply(env, msg, lines.join('\n'));
      if (!msg.__quiet && code) await pushToGroups(env, chatId, code, lines.join('\n'), photoId);   // у групи — лише про відоме авто; текст без авто нікуди не пересилаємо
    } else {
      await reply(env, msg, [`⚠️ Етапу «${label}» у трекері немає — повідомлення пропущено.`, car ? `🚗 ${car.title}${car.vin ? ` (VIN ${car.vin})` : ''}` : null,
        'Доступні етапи: ' + STAGES.map((st) => `${st.id}. ${st.title}`).join('; ')].filter(Boolean).join('\n'));
      // невідомий статус: лише попередження в робочій групі, в інші групи нічого не йде (немає етапу)
    }
    return;
  }
  if (!code) return; // не знаємо, чиє авто — ігноруємо (в інші групи такий текст не пересилаємо)
  await env.DB.prepare('INSERT INTO ctx (key, code) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET code = ?2').bind(ctxKey, code).run();
  // назва з повідомлення краща за заглушку «VIN …»
  if (title) await env.DB.prepare("UPDATE cars SET title = ?1 WHERE code = ?2 AND (title LIKE 'VIN %' OR title LIKE 'Лот %')").bind(title, code).run();
  // букінг, контейнер, маршрут, вихід судна, формування контейнера
  await saveInfo(env, code, { booking, container, route, dt });

  // 2) який етап
  let stage = textStage || groupEvent?.stage;
  if (textStage) await env.DB.prepare('DELETE FROM ctx WHERE key = ?1').bind(skipKey).run(); // відомий етап — пропуск закінчено
  if (!stage && photoId) {
    // фото без підпису (наступні альбоми) — в етап останнього фото-альбому цього авто: продовження альбому належить йому,
    // а не статусу з окремого тексту. Якщо фото-альбомів ще немає — тримаємо в буфері до підписаного альбому.
    // Фото з альбому, чий підписаний член ще не оброблений (паралельна доставка), не чіпаємо: у буфері його забере підписане фото
    if (msg.media_group_id && !groupEvent) {
      groupEvent = await env.DB.prepare('SELECT code, stage FROM events WHERE group_id = ?1 AND chat_id = ?2 AND code <> \'\' LIMIT 1').bind(msg.media_group_id, chatId).first();
      if (groupEvent) stage = groupEvent.stage;
      else return void await bufferPhoto(env, msg, chatId, ctxKey, photoId, thumbId, uid);
    }
    if (!stage) stage = (await env.DB.prepare('SELECT stage FROM events WHERE code = ?1 AND photo_id IS NOT NULL ORDER BY id DESC LIMIT 1').bind(code).first())?.stage;
    if (!stage) return void await bufferPhoto(env, msg, chatId, ctxKey, photoId, thumbId, uid);
  }

  // дата: з тексту («Розформування контейнера: 20.11.2026»), інакше — час повідомлення (для пересланих — оригіналу)
  const eventTs = textStage === 6 ? dt.unstuff : textStage === 5 ? dt.formation : null;   // розформування → його дата, завантаження → формування контейнера
  const ts = eventTs || (msg.forward_origin?.date || msg.date) * 1000;
  let added = false, wasDup = false;
  if (stage) {
    // те саме фото в цьому ЕТАПІ цього авто вже є (переслали двічі) — не дублюємо. Те саме зображення в іншому етапі — окремий запис
    const dup = uid ? await env.DB.prepare('SELECT 1 AS x FROM events WHERE code = ?1 AND uid = ?2 AND stage = ?3').bind(code, uid, stage).first() : null;
    wasDup = !!dup;
    if (!dup) {
      const r = await env.DB.prepare('INSERT OR IGNORE INTO events (code, stage, photo_id, thumb_id, uid, ts, chat_id, msg_id, group_id) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)')
        .bind(code, stage, photoId, thumbId, uid, ts, chatId, msg.message_id, msg.media_group_id || null).run();
      added = !!r.meta?.changes;
    }
    if (photoId && msg.media_group_id && textStage) {   // підписане фото альбому: запам'ятовуємо етап (і чи було воно дублікатом)
      await env.DB.prepare('INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2')
        .bind(`grp:${chatId}:${msg.media_group_id}`, JSON.stringify({ c: code, s: stage, t: Date.now(), d: wasDup ? 1 : 0, n: 0 })).run();
    }
    // Повідомлення з VIN/лотом «забирає» фото, що прийшли трохи раніше й чекали в буфері (пересилання йде паралельно)
    if ((vin || lot) && (photoId || captionLabel)) { // забирає підписаний альбом (або окреме повідомлення «VIN_Назва етапу», коли підпис пересилали відокремлено): фото належать його етапу, а не статусу з окремого тексту
      await env.DB.prepare("UPDATE events SET code = ?1, stage = ?2 WHERE code = '' AND chat_id = ?3 AND recv >= ?4")
        .bind(code, stage, chatId, Date.now() - 10 * 60 * 1000).run();
      await dedupePhotos(env, code);
    }
  }

  // 3) сповіщення в чат: що саме додано. Фото-альбом без підпису мовчки дописується в етап (щоб не було десятків відповідей).
  const silentPhoto = photoId && msg.media_group_id && !text;
  if (silentPhoto) {
    // повторно надісланий альбом (підписане фото — дублікат), але в ньому з'явилось НОВЕ фото: одне сповіщення, що воно додане в той самий етап
    if (added && groupMarker?.d && !groupMarker.n && !msg.__quiet) {
      await env.DB.prepare('UPDATE kv SET v = ?2 WHERE k = ?1').bind(`grp:${chatId}:${msg.media_group_id}`, JSON.stringify({ ...groupMarker, n: 1 })).run();
      await notify(env, msg, { code, created: false, stage, ts, photoId, note: '➕ У повторно надісланому альбомі є нові фото — додано в цей самий етап (дублікати пропущено)' });
    }
    return;
  }
  const info = booking || container || route || dt.shipExit || dt.shipEntry || dt.formation;
  if (!stage && !info && !created && !(vin || lot)) return;
  if (stage && !added && !created && !info) return; // дубль того, що вже збережено
  await notify(env, msg, { code, created, stage, ts, booking, container, route, photoId, unrecognized: !stage && !info && (vin || lot), statusLabel: stage && !captionLabel ? statusLabel : null, shipExit: dt.shipExit, shipEntry: dt.shipEntry, formation: dt.formation });
}

const fmtDate = (ts) => new Date(ts).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' });

async function notify(env, msg, { code, created, stage, ts, booking, container, route, photoId, unrecognized, statusLabel, shipExit, shipEntry, formation, note }) {
  const car = await env.DB.prepare('SELECT title, vin, lot, booking FROM cars WHERE code = ?1').bind(code).first();
  const lines = [created ? '🆕 Створено картку авто' : '✅ Додано в трекер', note, `🚗 ${car.title}`].filter(Boolean);
  if (car.vin) lines.push(`VIN: ${car.vin}`);
  if (stage) {
    lines.push(`📍 Етап ${stage}/${STAGES.length}: ${STAGES[stage - 1].title}`);
    if (statusLabel) lines.push(`🏷 Статус: ${fixLatin(statusLabel)}`);
    // Пізнє фото ранішого етапу лише підвантажується в свій етап — поточний етап авто не змінюється
    const cur = (await env.DB.prepare('SELECT MAX(stage) AS m FROM events WHERE code = ?1 AND ts <= ?2').bind(code, Date.now()).first())?.m || 0;
    if (cur > stage) lines.push(`↩️ Додано до раніших етапів, поточний етап не змінено: ${cur}/${STAGES.length} (${STAGES[cur - 1].title})`);
    lines.push(`📅 ${ts > Date.now() ? 'заплановано на ' : ''}${fmtDate(ts)}`);
    if (photoId) {
      const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE code = ?1 AND stage = ?2 AND photo_id IS NOT NULL').bind(code, stage).first())?.n;
      lines.push(`📷 Фото в етапі: ${n}`);
    }
  }
  if (route) lines.push(`🧭 Маршрут: ${route}`);
  if (container) lines.push(`📦 Контейнер: ${container}`);
  if (booking) lines.push(`🗒️ Букінг: ${booking}`);
  if (shipExit) lines.push(`🚢 Вихід судна: ${fmtDate(shipExit)}`);
  if (shipEntry) lines.push(`⚓️ Прибуття судна: ${fmtDate(shipEntry)}`);
  if (formation) lines.push(`🏗️ Формування контейнера: ${fmtDate(formation)}`);
  if (unrecognized) lines.push('⚠️ Етап у повідомленні не розпізнано — додайте вручну: /stage 1…' + STAGES.length);
  lines.push(`🔗 ${clientLink(env, code)}`);
  await reply(env, msg, lines.join('\n'));
  // Пуш у підключені групи (крім групи-джерела, яка вже отримала відповідь, і крім імпорту історії та попереджень)
  const pushText = lines.filter((l) => !l.startsWith('⚠️')).join('\n');
  if (!msg.__quiet && !unrecognized) await pushToGroups(env, String(msg.chat.id), code, pushText, photoId);
  // Нове авто (картку щойно створено) → питаємо, у які підключені групи його додати
  if (created && !msg.__quiet && !msg.business_connection_id) {
    try { await askWhichGroups(env, msg, code, car.title, car.vin, pushText, photoId, stage); } catch (e) { console.error('askWhichGroups', e); }
  }
}

/* ───────────── нагадування: судно з авто прибуває в порт ───────────── */
// Дата «Прибуття судна» (судозахід) береться з повідомлень CargoPlus (cars.ship_entry). Щодня о 10:00 за Києвом бот шле нагадування по авто,
// які прибувають протягом найближчих 7 днів (для кожної пари авто + дата — один раз; якщо дату перенесли, нагадування прийде ще раз).
// Отримувачі — ті самі, що й у звичайних сповіщень по авто (групи «усі авто» і групи, куди авто додано) + робоча група.
export const PORT_REMIND_DAYS = 7;
const dayNum = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); };
const inDays = (n) => n === 1 ? 'завтра' : n === 7 ? 'через тиждень' : `через ${n} ${n < 5 ? 'дні' : 'днів'}`;

export async function portReminders(env, now = new Date()) {
  const k = KYIV(now);
  if (k.hh < 10 || k.hh > 18) return;                                              // раз на день, не раніше 10:00 (якщо хвилину пропустили — надішлемо пізніше)
  const runKey = `port7run:${k.date}`;
  if (await env.DB.prepare('SELECT 1 AS x FROM kv WHERE k = ?1').bind(runKey).first()) return;
  const t = now.getTime(), today = dayNum(k.date);
  const { results: cars } = await env.DB.prepare(`SELECT c.code, c.title, c.vin, c.route, c.ship_entry FROM cars c
    WHERE c.ship_entry > ?1 AND c.ship_entry < ?2
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.code = c.code AND e.stage >= ?3 AND e.ts <= ?4)`)   // авто вже прибуло (етап 6) — нагадувати нема про що
    .bind(t, t + (PORT_REMIND_DAYS + 2) * 86400000, STAGES.length, t).all();
  for (const car of cars) {
    const arrival = KYIV(new Date(car.ship_entry)).date, days = dayNum(arrival) - today;
    if (days < 1 || days > PORT_REMIND_DAYS) continue;
    const first = await env.DB.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?1, ?2)').bind(`port7:${car.code}:${arrival}`, String(t)).run();
    if (!first.meta?.changes) continue;                                            // по цій даті вже нагадували
    const text = [`⚓️ ${days === 1 ? 'Завтра' : inDays(days)[0].toUpperCase() + inDays(days).slice(1)} судно з авто прибуває в порт`, `🚗 ${car.title}`, car.vin && `VIN: ${car.vin}`,
      car.route && `🧭 Маршрут: ${car.route}`, `📅 Прибуття судна: ${fmtDate(car.ship_entry)}`, `🔗 ${clientLink(env, car.code)}`].filter(Boolean).join('\n');
    const { results: groups } = await env.DB.prepare(`SELECT g.chat_id FROM push_groups g WHERE g.status = 'active'
      AND (g.scope = 'all' OR EXISTS (SELECT 1 FROM push_group_cars gc WHERE gc.chat_id = g.chat_id AND gc.code = ?1))`).bind(car.code).all();
    const ids = new Set(groups.map((g) => String(g.chat_id)));
    for (const c of String(env.ALLOWED_CHATS || '').split(',').map((x) => x.trim())) if (c.startsWith('-')) ids.add(c);   // робоча група
    for (const id of ids) await sendGroupMessage(env, id, text, null);
  }
  await env.DB.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?1, ?2)').bind(runKey, String(t)).run();
}

/* ───────────── вибір груп для нового авто ───────────── */
// Коли в чаті з'являється НОВЕ авто (напр. «🚗 Вам призначено авто» від CargoPlus), бот питає, у які підключені групи його додати.
// Кнопка групи прив'язує авто до неї (push_group_cars) і одразу дублює туди інформацію про авто; далі оновлення йдуть у групу самі.
// Групи зі scope «all» не пропонуємо: вони й так отримують усе.
async function offerGroups(env, sourceChatId) {
  const { results } = await env.DB.prepare("SELECT chat_id, title FROM push_groups WHERE status = 'active' AND scope <> 'all' AND chat_id <> ?1 ORDER BY created_at").bind(sourceChatId).all();
  return results;
}

async function askWhichGroups(env, msg, code, title, vin, text, photoId, stage) {
  const groups = await offerGroups(env, String(msg.chat.id));
  if (!groups.length) return;   // немає куди додавати — нічого не питаємо
  await env.DB.prepare('INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2')
    .bind(`ask:${code}`, JSON.stringify({ t: Date.now(), x: text, p: photoId || null, s: stage || 0 })).run();
  await tg(env, 'sendMessage', {
    chat_id: msg.chat.id, message_thread_id: msg.message_thread_id, disable_web_page_preview: true,
    text: askText(title, vin, []), reply_markup: askKeyboard(code, groups, new Set()),
  });
}

const askText = (title, vin, added) => [`❓ Куди додати авто?`, `🚗 ${title}${vin ? ` (VIN ${vin})` : ''}`,
  added.length ? `✅ Додано: ${added.join(', ')}` : null, '', 'Натисніть групу — одразу надішлю їй інформацію про авто. Далі оновлення по ньому йтимуть туди самі.'].filter((l) => l !== null).join('\n');

function askKeyboard(code, groups, added) {
  const rows = groups.map((g) => [{ text: `${added.has(g.chat_id) ? '✅' : '📣'} ${String(g.title || g.chat_id).slice(0, 40)}`, callback_data: `ag:${code}:${g.chat_id}` }]);
  rows.push([{ text: added.size ? '✔️ Готово' : '🚫 Нікуди не додавати', callback_data: `ag:${code}:x` }]);
  return { inline_keyboard: rows };
}

/** Текст для групи: те, що бот написав при створенні авто (+ поточний етап, якщо авто вже рушило далі). */
async function groupInfoText(env, code, car) {
  const saved = await env.DB.prepare('SELECT v FROM kv WHERE k = ?1').bind(`ask:${code}`).first();
  let s = null; try { s = saved ? JSON.parse(saved.v) : null; } catch { /* пошкоджений запис — збираємо текст заново */ }
  const cur = (await env.DB.prepare('SELECT MAX(stage) AS m FROM events WHERE code = ?1 AND ts <= ?2').bind(code, Date.now()).first())?.m || 0;
  const now = cur ? `📍 Зараз етап ${cur}/${STAGES.length}: ${STAGES[cur - 1].title}` : null;
  const lines = s?.x ? s.x.split('\n') : [`✅ Додано в трекер`, `🚗 ${car.title}`, car.vin && `VIN: ${car.vin}`, `🔗 ${clientLink(env, code)}`].filter(Boolean);
  if (now && cur > (s?.s || 0)) { const i = lines.findIndex((l) => l.startsWith('🔗')); lines.splice(i < 0 ? lines.length : i, 0, now); }
  return { text: lines.join('\n'), photoId: s?.p || null };
}

async function handleCallback(cq, env) {
  const answer = (text, alert = false) => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert }).catch(() => {});
  const m = /^ag:([A-Za-z0-9]{8}):(-?\d{5,20}|x)$/.exec(cq.data || '');
  const msg = cq.message;
  if (!m || !msg?.chat) return void await answer();
  const chatId = String(msg.chat.id);
  if (!(env.ALLOWED_CHATS || '').split(',').map((s) => s.trim()).includes(chatId)) return void await answer();   // кнопки працюють лише в робочих чатах
  const [, code, target] = m;
  const car = await env.DB.prepare('SELECT title, vin FROM cars WHERE code = ?1').bind(code).first();
  const edit = (text, markup) => tg(env, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text, disable_web_page_preview: true, reply_markup: markup || { inline_keyboard: [] } }).catch((e) => { if (!/not modified/i.test(String(e))) console.error('edit', String(e)); });
  if (!car) { await answer('Авто вже видалено', true); return void await edit('🗑 Авто видалено — додавати нікуди.'); }

  const groups = await offerGroups(env, chatId);
  const links = async () => new Set((await env.DB.prepare('SELECT chat_id FROM push_group_cars WHERE code = ?1').bind(code).all()).results.map((r) => r.chat_id));
  const finish = async (added) => {
    await env.DB.prepare('DELETE FROM kv WHERE k = ?1').bind(`ask:${code}`).run();
    const names = groups.filter((g) => added.has(g.chat_id)).map((g) => g.title || g.chat_id);
    await edit(`🚗 ${car.title}${car.vin ? ` (VIN ${car.vin})` : ''}\n` + (names.length ? `✅ Додано в: ${names.join(', ')}` : '🚫 У групи не додавали (авто лише в кабінеті).'));
  };

  if (target === 'x') { await answer('Готово'); return void await finish(await links()); }

  const g = groups.find((x) => x.chat_id === target);
  if (!g) { await answer('Ця група вже недоступна', true); return void await edit(askText(car.title, car.vin, []), askKeyboard(code, groups, await links())); }
  const r = await env.DB.prepare('INSERT OR IGNORE INTO push_group_cars (chat_id, code) VALUES (?1, ?2)').bind(g.chat_id, code).run();
  if (!r.meta?.changes) return void await answer('Вже додано в цю групу');   // повторне натискання — нічого не дублюємо
  const { text, photoId } = await groupInfoText(env, code, car);
  if (!(await sendGroupMessage(env, g.chat_id, text, photoId))) {
    await env.DB.prepare('DELETE FROM push_group_cars WHERE chat_id = ?1 AND code = ?2').bind(g.chat_id, code).run();   // не доставлено — прив'язку скасовуємо
    return void await answer('Не вдалося надіслати в групу. Перевірте, що бот ще в ній.', true);
  }
  await answer(`Додано в «${g.title || g.chat_id}»`);
  const added = await links();
  if (groups.every((x) => added.has(x.chat_id))) return void await finish(added);   // додано в усі — питання закрито
  await edit(askText(car.title, car.vin, groups.filter((x) => added.has(x.chat_id)).map((x) => x.title || x.chat_id)), askKeyboard(code, groups, added));
}

/* ───────────── привітання в новій групі ───────────── */
const GREETING_MARK = 'Всім привіт, ось і я';
const GREETING = `👋 ${GREETING_MARK}! 🚗💨

Я — бот Urban Auto Tracking. Буду надсилати вам сповіщення по всіх куплених машинах: де вони зараз, на якому етапі і з фоточками, щоб ви не нервувались і не питали «ну де моя тачка?» 😄

Обіцяю: пишу тільки по ділу, без флуду, і гроші в борг не прошу 💸

P.S. Це повідомлення краще нікому не відповідати. Ну, або відповісти. Я не ображаюсь 😏`;

async function greet(env, chatId) {
  try { await tg(env, 'sendMessage', { chat_id: chatId, text: GREETING }); } catch (e) { console.error('greet', chatId, String(e)); }
}

// Якщо хтось відповідає саме на привітання бота — інтригуємо
async function maybeTeaseReply(msg, env) {
  const r = msg.reply_to_message;
  if (!r || msg.from?.is_bot || msg.business_connection_id) return false;
  const botId = Number(String(env.BOT_TOKEN).split(':')[0]);
  if (r.from?.id !== botId || !(r.text || '').includes(GREETING_MARK)) return false;
  await tg(env, 'sendMessage', { chat_id: msg.chat.id, text: 'Побачите.... 😏', message_thread_id: msg.message_thread_id, reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } }).catch(console.error);
  return true;
}

/* ───────────── пуш у підключені групи ───────────── */
// Групи додаються в адмін-панелі (або з'являються там зі статусом «pending», коли бота додають у групу).
// Група отримує сповіщення про всі авто (scope = all) або лише про вибрані (push_group_cars).
async function pushToGroups(env, sourceChatId, code, text, photoId) {
  const { results } = await env.DB.prepare(`
    SELECT g.chat_id FROM push_groups g
    WHERE g.status = 'active' AND g.chat_id <> ?1
      AND (g.scope = 'all' OR (?2 IS NOT NULL AND EXISTS (SELECT 1 FROM push_group_cars gc WHERE gc.chat_id = g.chat_id AND gc.code = ?2)))`).bind(sourceChatId, code ?? null).all();
  for (const { chat_id } of results) await sendGroupMessage(env, chat_id, text, photoId);
}

/** Одне повідомлення в групу сповіщень; якщо бота видалили з групи — позначаємо це в адмінці. */
async function sendGroupMessage(env, chat_id, text, photoId) {
  try {
    let sent = false;
    if (photoId && text.length <= 1000) {
      try { await tg(env, 'sendPhoto', { chat_id, photo: photoId, caption: text }); sent = true; } catch (e) { /* напр. файл-зображення — шлемо текстом */ }
    }
    if (!sent) await tg(env, 'sendMessage', { chat_id, text, disable_web_page_preview: true });
    return true;
  } catch (e) {
    console.error('push', chat_id, String(e));
    // бота видалили з групи / група не існує — позначаємо, щоб це було видно в адмінці
    await env.DB.prepare("UPDATE push_groups SET status = 'error', last_error = ?2 WHERE chat_id = ?1").bind(chat_id, String(e).slice(0, 200)).run();
    return false;
  }
}

/** Зведення «Одночасно оновлено N авто — списком»: у ньому немає VIN, лише назви. Картки НЕ міняємо — лише повідомляємо. */
async function handleDigest(msg, env, d) {
  const chatId = String(msg.chat.id);
  if (!(await once(env, `dg:${chatId}:${msg.message_id}`))) return;   // повторна доставка Telegram
  const { results: cars } = await env.DB.prepare('SELECT code, title FROM cars').all();
  const norm = (x) => String(x).toLowerCase().replace(/\s+/g, ' ').trim();
  const byTitle = new Map();
  for (const c of cars) { const k = norm(c.title); byTitle.set(k, [...(byTitle.get(k) || []), c]); }
  const matched = []; let ambiguous = 0;
  for (const it of d.items) {
    const hit = byTitle.get(norm(it.title));
    if (!hit) continue;
    if (hit.length > 1) { ambiguous++; continue; }       // кілька авто з однаковою назвою — не вгадуємо
    matched.push({ ...it, car: hit[0] });
  }
  const describe = (m) => {
    if (m.kind === 'маршрут') return `🧭 ${m.value}`;
    const v = fixLatin(m.value), c = classifyLabel(v);
    return `🏷 ${v}` + (c?.stage ? ` (етап ${c.stage}/${STAGES.length})` : c?.out ? ' (поза етапами)' : ' (статус невідомий)');
  };
  const head = `📋 Одночасно оновлено ${d.n} авто (зведення — картки не змінюються)`;
  const build = (list) => [head, list.length ? `У вашому трекері: ${list.length}` : 'Серед авто в трекері змін немає',
    ...list.slice(0, 20).map((m) => `• ${m.car.title} — ${describe(m)}`), list.length > 20 ? `… і ще ${list.length - 20}` : null].filter(Boolean).join('\n');
  await reply(env, msg, build(matched) + (ambiguous ? `\n⚠️ Пропущено неоднозначних назв: ${ambiguous}` : ''));
  if (msg.__quiet) return;
  // групи сповіщень: «усі авто» — усе зведення, «вибрані» — лише їхні авто (і лише якщо вони там є)
  const { results: groups } = await env.DB.prepare("SELECT chat_id, scope FROM push_groups WHERE status = 'active' AND chat_id <> ?1").bind(chatId).all();
  const { results: sel } = await env.DB.prepare('SELECT chat_id, code FROM push_group_cars').all();
  for (const g of groups) {
    const mine = new Set(sel.filter((x) => x.chat_id === g.chat_id).map((x) => x.code));
    const list = g.scope === 'all' ? matched : matched.filter((m) => mine.has(m.car.code));
    if (g.scope !== 'all' && !list.length) continue;
    await sendGroupMessage(env, g.chat_id, build(list), null);
  }
}

// Фото, що понад 45 секунд чекали в буфері (підписаний альбом так і не прийшов), прикріплюємо до «поточного» авто їхнього чату
// й до його останнього етапу: краще показати фото, ніж втратити.
async function flushBuffer(env) {
  const cutoff = Date.now() - 45 * 1000;
  const { results } = await env.DB.prepare("SELECT DISTINCT chat_id FROM events WHERE code = '' AND recv < ?1").bind(cutoff).all();
  for (const { chat_id } of results) {
    const row = await env.DB.prepare("SELECT code FROM ctx WHERE key LIKE ?1 AND key NOT LIKE 'skip:%' LIMIT 1").bind(`${chat_id}:%`).first();
    if (!row) continue;
    const stage = (await env.DB.prepare('SELECT stage FROM events WHERE code = ?1 AND photo_id IS NOT NULL ORDER BY id DESC LIMIT 1').bind(row.code).first())?.stage
      || (await env.DB.prepare('SELECT stage FROM events WHERE code = ?1 ORDER BY id DESC LIMIT 1').bind(row.code).first())?.stage || 1;
    await env.DB.prepare("UPDATE events SET code = ?1, stage = ?2 WHERE code = '' AND chat_id = ?3 AND recv < ?4").bind(row.code, stage, chat_id, cutoff).run();
    await dedupePhotos(env, row.code);
  }
}

// Прибирає дублі фото в межах етапу однієї картки (однакові file_unique_id) — лишається найраніше збережене
async function dedupePhotos(env, code) {
  await env.DB.prepare('DELETE FROM events WHERE code = ?1 AND uid IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM events WHERE code = ?1 AND uid IS NOT NULL GROUP BY uid, stage)').bind(code).run();
}

// Фото без підпису прийшло раніше, ніж ми дізналися, до якого воно етапу: зберігаємо в буфері (code = '').
async function bufferPhoto(env, msg, chatId, ctxKey, photoId, thumbId, uid) {
  const ts = (msg.forward_origin?.date || msg.date) * 1000;
  // Фото лишається в буфері, доки його не забере підписаний альбом або (за ≈1 хв) cron прикріпить до поточного авто.
  // Не прикріплюємо одразу: порядок доставки паралельних повідомлень випадковий, і «останній етап» міг би бути хибним.
  await env.DB.prepare("INSERT OR IGNORE INTO events (code, stage, photo_id, thumb_id, uid, ts, chat_id, msg_id, group_id, recv) VALUES ('',0,?1,?2,?8,?3,?4,?5,?6,?7)")
    .bind(photoId, thumbId, ts, chatId, msg.message_id, msg.media_group_id || null, Date.now(), uid).run();
  return null; // фото вже збережено; далі обробляти нічого
}

/** Старі слова-ключі (укр/рос/англ) для довільного тексту без «Статус:»; найдальший збіг. */
function legacyStage(text) {
  let best = 0;
  for (const st of STAGES) if (st.re.test(text)) best = st.id;
  return best;
}

/** Що це за повідомлення: { stage } | { out, key, label } (статус поза етапами) | null. Явний тег #етап3 має пріоритет. */
function classifyMessage(text, label, signal) {
  const tag = text.match(/#\s*(?:етап|этап|stage)?\s*([1-9])\b/i);
  if (tag && +tag[1] <= STAGES.length) return { stage: +tag[1] };
  if (label) { const c = classifyLabel(label); if (c) return c; const l = legacyStage(fixLatin(label)); return l ? { stage: l } : null; }
  // без підпису й «Статус:» — перший змістовний рядок («Вам призначено авто», «Авто завантажено в контейнер», «Розформування контейнера: …»)
  for (const line of signal.split('\n').map((x) => x.replace(/[^\p{L}\p{N}\s:]/gu, ' ').trim()).filter(Boolean)) {
    const c = classifyLabel(line);
    if (c?.stage) return c;
  }
  const l = legacyStage(signal);
  return l ? { stage: l } : null;
}

/** Зберігає дані авто з повідомлення (нічого не затираючи порожнім). */
async function saveInfo(env, code, { booking, container, route, dt }) {
  if (booking) await env.DB.prepare('UPDATE cars SET booking = ?1 WHERE code = ?2').bind(booking, code).run();
  if (container) await env.DB.prepare('UPDATE cars SET container = ?1 WHERE code = ?2').bind(container, code).run();
  if (route) await env.DB.prepare('UPDATE cars SET route = ?1 WHERE code = ?2').bind(route, code).run();
  if (dt?.shipExit) await env.DB.prepare('UPDATE cars SET ship_exit = ?1 WHERE code = ?2').bind(dt.shipExit, code).run();
  if (dt?.shipEntry) await env.DB.prepare('UPDATE cars SET ship_entry = ?1 WHERE code = ?2').bind(dt.shipEntry, code).run();
  if (dt?.formation) await env.DB.prepare('UPDATE cars SET formation = ?1 WHERE code = ?2').bind(dt.formation, code).run();
}

/** true, якщо цей ключ бачимо вперше (захист від повторної доставки одного й того ж повідомлення Telegram). */
async function once(env, key) {
  const r = await env.DB.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?1, ?2)').bind(key, String(Date.now())).run();
  return !!r.meta?.changes;
}

async function createCar(env, { vin, lot, orderId, title }) {
  const code = newCode();
  const r = await env.DB.prepare('INSERT OR IGNORE INTO cars (code, vin, lot, order_id, title, created_at) VALUES (?1,?2,?3,?4,?5,?6)')
    .bind(code, vin || null, lot || null, orderId || null, title, Date.now()).run();
  if (!r.meta?.changes) {
    // паралельне повідомлення з тим самим VIN уже створило картку — беремо її
    const row = vin ? await env.DB.prepare('SELECT code FROM cars WHERE vin = ?1').bind(vin).first() : null;
    if (row) return { code: row.code, created: false };
    throw new Error('createCar: insert ignored, car not found');
  }
  return { code, created: true };
}

/* ───────────── команди ───────────── */
async function handleCommand(msg, text, ctxKey, env) {
  const chatId = String(msg.chat.id);
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@\w+$/, '');
  const arg = rest.join(' ').trim();
  const cur = async () => (await env.DB.prepare('SELECT code FROM ctx WHERE key = ?1').bind(ctxKey).first())?.code;

  if (cmd === '/start' || cmd === '/help') {
    return await reply(env, msg,
      'Команди:\n/car VIN Назва авто — створити/перейменувати авто\n/link — посилання для клієнта\n/stage N — вручну додати етап (1–6)\n/undo — видалити останню подію\n/id — chat_id групи\n\n' +
      'Етапи:\n' + STAGES.map((s) => `${s.id}. ${s.title}`).join('\n'));
  }
  if (cmd === '/car') {
    const vin = (arg.match(VIN_RE) || [])[0]?.toUpperCase();
    const title = arg.replace(VIN_RE, '').trim() || (vin ? `VIN ${vin}` : '');
    if (!title) return await reply(env, msg, 'Формат: /car VIN Назва авто\nнапр.: /car 1HGCV1F30LA012345 Honda Accord 2020');
    let code = vin ? (await env.DB.prepare('SELECT code FROM cars WHERE vin = ?1').bind(vin).first())?.code : null;
    if (code) {
      await env.DB.prepare('UPDATE cars SET title = ?1 WHERE code = ?2').bind(title, code).run();
      await reply(env, msg, `✏️ Оновлено: «${title}»\n${clientLink(env, code)}`);
    } else {
      const c = await createCar(env, { vin, lot: (arg.match(LOT_RE) || [])[1], title });
      code = c.code;
      await reply(env, msg, `✅ Створено картку авто «${title}»\nПосилання для клієнта: ${clientLink(env, code)}`);
    }
    return void await env.DB.prepare('INSERT INTO ctx (key, code) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET code = ?2').bind(ctxKey, code).run();
  }
  const code = await cur();
  if (!code) return await reply(env, msg, 'Спершу вкажіть авто: /car VIN Назва або надішліть повідомлення з VIN.');
  if (cmd === '/link') {
    const car = await env.DB.prepare('SELECT title FROM cars WHERE code = ?1').bind(code).first();
    return await reply(env, msg, `${car?.title}\n${clientLink(env, code)}`);
  }
  if (cmd === '/stage') {
    const n = +arg;
    if (!(n >= 1 && n <= STAGES.length)) return await reply(env, msg, `Формат: /stage 1…${STAGES.length}`);
    await env.DB.prepare('INSERT OR IGNORE INTO events (code, stage, photo_id, ts, chat_id, msg_id, group_id) VALUES (?1,?2,NULL,?3,?4,?5,NULL)')
      .bind(code, n, msg.date * 1000, chatId, msg.message_id).run();
    return await reply(env, msg, `✅ Етап ${n}: ${STAGES[n - 1].title}`);
  }
  if (cmd === '/undo') {
    const last = await env.DB.prepare('SELECT id, stage FROM events WHERE code = ?1 ORDER BY ts DESC, id DESC LIMIT 1').bind(code).first();
    if (!last) return await reply(env, msg, 'Подій немає.');
    await env.DB.prepare('DELETE FROM events WHERE id = ?1').bind(last.id).run();
    return await reply(env, msg, `↩️ Видалено останню подію (етап ${last.stage}).`);
  }
}
