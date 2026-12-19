// Розбір повідомлень бота CargoPlus (@cargoplus_notify_bot). Чисті функції без доступу до бази — їх легко тестувати.
//
// Що надсилає CargoPlus (спостереження за групою):
//   1) повідомлення про одне авто (з VIN): «Вам призначено авто», «Статус: …», «Маршрут: …», «Номер контейнера / Номер букінга /
//      Вихід судна / Прибуття судна / Формування контейнера», «Авто завантажено в контейнер», «Розформування контейнера: дата»;
//   2) фото-альбоми з підписом «VIN_Назва етапу» (Отримання з аукціону, Доставка, Майданчик, Завантаження в контейнер,
//      Розформування контейнера, Прийом автовозу, Видача з терміналу);
//   3) зведення «Одночасно оновлено N авто — надсилаю одним списком»: рядки «• назва — Маршрут/Статус: …» БЕЗ VIN;
//   4) службові повідомлення («Це бот сповіщень CargoPlus…», «Telegram підключено…»).
// Статуси бувають і українською, і англійською (інколи з кириличною «С» у слові «Сompleted»).

/* ───────────── латиниця з кириличними двійниками («Сompleted» → «Completed») ───────────── */
const CYR2LAT = { А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X', І: 'I', а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i' };
/** У словах, де є хоч одна латинська літера, кириличні двійники замінюються на латинські. Чисто українські слова не чіпаємо. */
export function fixLatin(s) {
  return String(s ?? '').normalize('NFC').replace(/[\p{L}'’-]+/gu, (w) => (/[A-Za-z]/.test(w) ? w.replace(/[А-ЯІа-яі]/g, (ch) => CYR2LAT[ch] || ch) : w));
}

/* ───────────── статуси → етапи трекера ───────────── */
// stage = номер етапу (1…6). out = статус поза етапами трекера: у кабінет не додається, лише сповіщення (за рішенням власника).
// Порядок важливий: перший збіг виграє, тому статуси «поза етапами» стоять першими.
export const STATUS_RULES = [
  { out: true, key: 'terminal_out', label: 'Видача з терміналу', re: /видач[аіу]\s+з\s+термінал|terminal\s*out|(?:issued?|release[d]?)\s+from\s+terminal/i },
  { out: true, key: 'to_terminal', label: 'Прямує до терміналу', re: /прямує\s+до\s+термінал|heading\s+to\s+(?:the\s+)?terminal|en\s*route\s+to\s+terminal/i },
  { out: true, key: 'cleared', label: 'Оформлений (митниця)', re: /оформлен|cleared\s+(?:at|through)\s+customs|customs\s+cleared/i },
  { out: true, key: 'completed', label: 'Завершено', re: /^\s*(?:completed|завершен\S*|виконан\S*)\s*$/i },
  { out: true, key: 'booking', label: 'Букінг', re: /^\s*(?:букінг\S*|booking)\s*$/i },
  { stage: 6, re: /розформ|прибув\s+у\s+порт\s+призначення|arrived\s+at\s+(?:the\s+)?destination\s+port|unstuff|devan|unload/i },
  { stage: 5, re: /завантажено\s+в\s+контейнер|завантаження\s+в\s+контейнер|в\s+дорозі\s+морем|в\s+пути\s+морем|at\s+sea|loaded\s+(?:in|into)\s+container|container\s+loaded/i },
  { stage: 4, re: /порт\s+завантаження|port\s+of\s+loading|майданчик|площадк|yard/i },
  { stage: 3, re: /в\s+дорозі\s+з\s+аукціон|in\s+transit\s+from\s+auction|прийом\s+автовоз|truck[\s-]*in|доставк|delivery|автовоз/i },
  { stage: 2, re: /отримання\s+з\s+аукціон|отримано\s+з\s+аукціон|pick[\s-]*up|picked/i },
  { stage: 1, re: /викуплен|вам\s+призначено|призначено\s+авто|bought\s+at\s+auction|purchased|\bwon\b/i },
];

/** Назва статусу/етапу → { stage } | { out, key, label } | null (невідомий). */
export function classifyLabel(label) {
  const t = fixLatin(String(label || '')).trim();   // fixLatin також робить NFC («и»+U+0306 → «й»)
  if (!t) return null;
  for (const r of STATUS_RULES) if (r.re.test(t)) return r.out ? { out: true, key: r.key, label: r.label } : { stage: r.stage };
  return null;
}

/* ───────────── службові повідомлення й упізнавання CargoPlus ───────────── */
const SERVICE_RE = /Це бот сповіщень CargoPlus|Щоб отримувати сповіщення, відкрийте кабінет|Цей чат не підключений до кабінету|Telegram підключено\.|^\s*\/(?:start|stop|help)\b/i;
export const isServiceMessage = (text) => SERVICE_RE.test(String(text || ''));

export const CARGOPLUS_USERNAME = 'cargoplus_notify_bot';
/** Повідомлення від бота CargoPlus (напряму, пересланe від нього або схоже за форматом). */
export function isCargoPlusMessage(msg, text) {
  const u = (x) => String(x || '').toLowerCase();
  if (u(msg.from?.username) === CARGOPLUS_USERNAME) return true;
  if (u(msg.forward_origin?.sender_user?.username) === CARGOPLUS_USERNAME || u(msg.forward_from?.username) === CARGOPLUS_USERNAME) return true;
  return /cargoplus\.pro\/cars|Одночасно оновлено|^\s*(?:📍\s*)?Статус\s*:|Вам призначено авто|Номер контейнера\s*:|Номер букінга\s*:/im.test(String(text || ''));
}

/* ───────────── дати ───────────── */
const D = '(\\d{2})\\.(\\d{2})\\.(20\\d{2})';
const toTs = (m) => (m ? Date.UTC(+m[3], +m[2] - 1, +m[1], 9) : null);   // дата з тексту ≈ полудень за Києвом
// (?<![а-яіїєґ]) — щоб «формування контейнера» не збігалося всередині слова «розформування контейнера»
// Дата прибуття судна в порт призначення (судозахід): «Прибуття судна», «Судозахід / Дата судозаходу», «Прибуття в порт», «ETA»
const ARR = '(?:прибуття\\s+судна|прибуття\\s+(?:в|у)\\s+порт(?:\\s+призначення)?|(?:дата\\s+)?судозах[іо]д[а-яіїєґ]*|очікуван[а-яіїєґ]*\\s+прибуття|(?<![A-Za-zА-Яа-яІіЇїЄєҐґ])ETA)';
/** Рядок з датою прибуття — прибираємо з «сигналу» для визначення етапу, щоб він не давав хибних збігів. */
export const ARRIVAL_LINE_RE = new RegExp(`${ARR}[^\\n]*`, 'gi');
export const dates = (text) => ({
  shipEntry: toTs(text.match(new RegExp(`${ARR}\\s*:?[ \\t]*${D}`, 'i'))),
  unstuff: toTs(text.match(new RegExp(`розформування\\s+контейнера\\s*:?[ \\t]*${D}`, 'i'))),
  formation: toTs(text.match(new RegExp(`(?<![а-яіїєґ])формування\\s+контейнера\\s*:?[ \\t]*${D}`, 'i'))),
  shipExit: toTs(text.match(new RegExp(`вихід\\s+судна\\s*:?[ \\t]*${D}`, 'i'))),
});

/* ───────────── зведення «Одночасно оновлено N авто» ───────────── */
/** Повертає { n, items:[{title, kind:'маршрут'|'статус', value}], more } або null, якщо це не зведення. */
export function parseDigest(text) {
  const t = String(text || '').normalize('NFC');
  if (!/Одночасно\s+оновлено\s+\d+\s+авто|надсилаю\s+одним\s+списком/i.test(t)) return null;
  const n = +((t.match(/оновлено\s+(\d+)/i) || [])[1] || 0);
  const items = [];
  for (const line of t.split('\n')) {
    // «• 2021 LAND ROVER —  Маршрут: Саванна (США) → Klaipėda» (між тире і словом може стояти емодзі)
    const m = line.match(/^\s*[•·]\s*(.+?)\s+[—–]\s+(?:[^\s:]+\s+)?(Маршрут|Статус)\s*:\s*(.+?)\s*$/i);
    if (m) items.push({ title: m[1].trim(), kind: m[2].toLowerCase(), value: m[3].trim() });
  }
  const more = +((t.match(/і\s+ще\s+(\d+)/i) || [])[1] || 0);
  return { n: n || items.length + more, items, more };
}
