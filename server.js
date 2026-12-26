// PadelCom server — plain Node.js, no external dependencies.
// Data is persisted to a private GitHub repository (via the Contents API) because
// Render's free-tier filesystem is wiped on every redeploy/restart/spin-down — a
// local data.json file would lose everything each time. GitHub was chosen after
// jsonblob.com (the original store) started silently blocking/losing data —
// GitHub gives us a generous, well-documented API and a free version history
// of every save as a bonus (each save is a commit).
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

// ---- admin auth config ----
// Set these on Render (Settings -> Environment), never commit real values to GitHub.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || ADMIN_PASSWORD || "padelcom-dev-secret";

// ---- Telegram bot (optional: only active if TELEGRAM_BOT_TOKEN is set) ----
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";
const TELEGRAM_API = TELEGRAM_BOT_TOKEN ? `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}` : null;
// Verifies incoming webhook calls really come from Telegram (via the secret_token header
// Telegram echoes back on every request once configured via setWebhook).
const TELEGRAM_WEBHOOK_SECRET = crypto.createHash("sha256").update(TELEGRAM_BOT_TOKEN || "none").digest("hex").slice(0, 32);
async function telegramCall(method, body) {
  if (!TELEGRAM_API) throw new Error("TELEGRAM_BOT_TOKEN не настроен на сервере");
  const r = await fetch(`${TELEGRAM_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await r.json();
  if (!data.ok) throw new Error(data.description || "Telegram API error");
  return data.result;
}

// ---- Telegram Login Widget (https://core.telegram.org/widgets/login) ----
// Verifies the signed payload the widget hands back to the browser, per Telegram's
// documented algorithm: secret_key = SHA256(bot_token); hash = HMAC-SHA256(data-check-
// string, secret_key), where data-check-string is every field except `hash`, sorted by
// key, joined as "key=value" with newlines.
function verifyTelegramLoginPayload(payload) {
  if (!TELEGRAM_BOT_TOKEN) return { ok: false, reason: "TELEGRAM_BOT_TOKEN не настроен на сервере" };
  const { hash, ...rest } = payload || {};
  if (!hash) return { ok: false, reason: "no hash in payload" };
  const dataCheckString = Object.keys(rest).filter((k) => rest[k] !== undefined && rest[k] !== null)
    .sort().map((k) => `${k}=${rest[k]}`).join("\n");
  const secretKey = crypto.createHash("sha256").update(TELEGRAM_BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "signature mismatch" };
  const authDate = Number(rest.auth_date) * 1000;
  if (!authDate || Date.now() - authDate > 24 * 60 * 60 * 1000) return { ok: false, reason: "auth_date too old (re-open the login page and try again)" };
  return { ok: true };
}
let cachedBotUsername = null;
async function getBotUsername() {
  if (cachedBotUsername) return cachedBotUsername;
  const me = await telegramCall("getMe");
  cachedBotUsername = me.username;
  return cachedBotUsername;
}

// ---- /match conversational flow (Telegram bot) ----
// Mirrors the exact same participant-narrowing logic already used in the app's
// match form: only players who are actually part of TODAY's event are offered,
// and each pick removes that player from the remaining button choices.
function resolveParticipantsServer(splitAmong, pairs) {
  const set = new Set();
  (splitAmong || []).forEach((token) => {
    if (typeof token === "string" && token.startsWith("pair:")) {
      const primaryId = token.slice(5);
      const pr = (pairs || []).find((x) => x.primaryId === primaryId);
      if (pr) { set.add(pr.primaryId); set.add(pr.secondaryId); } else set.add(primaryId);
    } else {
      set.add(token);
    }
  });
  return [...set];
}
function sessionParticipantIdsServer(s, pairs) {
  const set = new Set();
  (s.expenses || []).forEach((e) => resolveParticipantsServer(e.splitAmong, pairs).forEach((id) => set.add(id)));
  return [...set];
}
function playerName(p) { return [p.firstName, p.lastName].filter(Boolean).join(" ").trim() || "Без имени"; }
// Render's server clock is UTC, but events are dated by Tashkent-local convention
// (Asia/Tashkent, UTC+5). Between 00:00–04:59 Tashkent time, raw UTC would still
// report the previous calendar day — exactly the hours right after a late evening
// padel session, when someone is most likely to send /матч. Using the club's own
// timezone here keeps "today" consistent with whatever date the event was created
// with in the app.
function todayISOServer() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Tashkent" });
}

// Полная отметка времени для журналирования. Всегда серверная и всегда в UTC:
// часы на телефоне организатора могут отставать на часы, а «зафиксировано в
// 19:42» имеет смысл только тогда, когда это время проставил не тот, кто вносит
// данные. Отображается уже в местном поясе.
// Время начала турнира в виде ЧЧ:ММ. Нужно для турниров, которые заносят
// задним числом: дата у них своя, а время игры иначе потерялось бы.
function normalizeStartTime(v) {
  if (typeof v !== "string") return null;
  const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

function nowISOServer() {
  return new Date().toISOString();
}

// ---- снимки рейтинга -------------------------------------------------------
// Рейтинг пересчитывается из всей истории при каждом открытии таблицы, поэтому
// старые значения «плывут»: когда бывшие соперники играют новые матчи, их
// оценка уточняется, а вместе с ней и ожидаемый счёт в уже сыгранных матчах.
// Измеренное расхождение на недельной дельте доходило до 23 Elo — игрок видел
// одно число в день турнира и другое неделю спустя.
//
// Снимок фиксирует, что рейтинг показывал НА МОМЕНТ завершения турнира.
// Считает его сервер по той же модели, что и клиент: присланному клиентом
// рейтингу доверять нельзя, а нужна здесь именно воспроизводимость.
// ---- расписание Американо --------------------------------------------------
// Американо строится ЦЕЛИКОМ при создании турнира: сетка известна заранее и от
// результатов не зависит. Это и даёт гарантию «каждый с каждым в паре ровно
// один раз» — прежняя пораундовая жеребьёвка её дать не могла, потому что
// строила каждый раунд жадно, не зная будущих.
//
// Считает сервер, а не браузер: расписание должно быть одинаковым у всех и не
// зависеть от того, с какого устройства создавали турнир.
let americanoModulePromise = null;
function loadAmericanoModule() {
  if (!americanoModulePromise) americanoModulePromise = import("./americano.js");
  return americanoModulePromise;
}

let pcrModulePromise = null;
function loadPcrModule() {
  // pcr.js — ESM, server.js — CommonJS, поэтому только динамический import.
  // Модуль кэшируется: это чистый расчёт без состояния.
  if (!pcrModulePromise) pcrModulePromise = import("./pcr.js");
  return pcrModulePromise;
}

const RATING_SNAPSHOT_LIMIT = 400;   // примерно 4 года еженедельных турниров

async function buildRatingSnapshot(data, tournamentId) {
  const pcr = await loadPcrModule();
  const rows = pcr.computePCR(data);
  return {
    id: `snap-${tournamentId || "manual"}-${Date.now().toString(36)}`,
    at: nowISOServer(),
    tournamentId: tournamentId || null,
    lastGameDate: rows.lastGameDate || null,
    gamesCount: rows.gamesCount || 0,
    // Только зачётные: незачётные строки в таблице не показываются.
    rows: rows.filter((r) => r.rated).map((r) => ({
      playerId: r.id,
      elo: r.elo,
      conservative: r.conservative,
      rating: r.rating,
      rd: r.rd,
      rdNow: r.rdNow,
      games: r.games,
    })),
  };
}

// Проставляет отметки времени раундам и матчам турнира, сравнивая присланное
// состояние с тем, что лежит на сервере. Новый раунд получает createdAt,
// матч с впервые внесённым или изменённым счётом — scoredAt и автора.
// Неизменившиеся матчи сохраняют свою прежнюю отметку, иначе любое сохранение
// турнира переписывало бы время ввода всех результатов разом.
function stampTournamentRounds(prev, incoming, actor) {
  const now = nowISOServer();
  const prevRounds = (prev && prev.rounds) || [];
  const nextRounds = Array.isArray(incoming.rounds) ? incoming.rounds : prevRounds;
  return nextRounds.map((r, ri) => {
    const old = prevRounds[ri] || null;
    const oldMatches = (old && old.matches) || [];
    const matches = (r.matches || []).map((m, mi) => {
      const om = oldMatches[mi] || null;
      const filled = m.score1 !== null && m.score1 !== undefined && m.score2 !== null && m.score2 !== undefined;
      if (!filled) return { ...m, scoredAt: null, scoredBy: null };
      const unchanged = om && Number(om.score1) === Number(m.score1) && Number(om.score2) === Number(m.score2);
      // Неизменившийся результат сохраняет свою отметку — в том числе пустую.
      // Турниры, игравшиеся до появления этой механики, отметок не имеют, и
      // проставлять им «сейчас» нельзя: это выдало бы время обновления за время
      // игры. Пустое поле честнее неверного.
      if (unchanged) return { ...m, scoredAt: om.scoredAt || null, scoredBy: om.scoredBy || null };
      return { ...m, scoredAt: now, scoredBy: actor };
    });
    // Время ставится только действительно новому раунду; у ранее существовавших
    // остаётся то, что было, даже если это пусто.
    return { ...r, matches, createdAt: old ? (old.createdAt || null) : (r.createdAt || now) };
  });
}

const MATCH_FLOW_STEPS = ["type", "p1a", "p1b", "p2a", "p2b", "score"];
// In-memory (not persisted to GitHub) — deliberately so: this only needs to survive
// for the few seconds Telegram might take to retry a slow-to-acknowledge webhook
// call, and checking it must be instant with no round-trip, or it can't actually
// close the race window (a GitHub-backed check would itself be racy against a
// retry arriving before the first delivery's save had completed). Render's free
// tier runs this as a single process, so a plain in-memory Set is sufficient.
const seenTelegramUpdateIds = new Set();
// All webhook updates are chained through this single promise, one at a time —
// even though Node accepts requests concurrently, each update's load→process→save
// cycle now only starts once the previous one has fully finished. Must live at
// true module scope (not inside the per-request handler below, which re-runs for
// every request) — otherwise each request would get its own fresh, already-resolved
// queue and never actually wait for the previous one, which is exactly what let two
// genuinely different button taps race and silently drop a player from the flow.
let telegramWebhookQueue = Promise.resolve();
function flowKey(chatId) { return `${chatId}`; }
// In-memory, not GitHub-backed — deliberately. The step-by-step player selection
// is transient conversation state that only matters for the few seconds it takes
// someone to tap through it; it never needs to survive a restart. Keeping it here
// instead of round-tripping through GitHub on every single tap is what actually
// fixes the "player got dropped" bug at its root, rather than just papering over
// the race with locks: there is no slow, remote read-modify-write cycle in the
// middle of the flow for two taps to race against anymore. The player list itself
// (names, ids) is captured into the flow once at /матч time, so later steps don't
// need to touch storage at all — only the final score does.
// Диагностика бота: держится в памяти процесса и намеренно не сохраняется.
// Переживать перезапуск ей не нужно — она отвечает на вопрос «доходит ли до нас
// что-нибудь прямо сейчас», а ради этого ответа переписывать базу нельзя.
let lastTelegramEvent = null;
let lastTelegramCommand = null;

const telegramFlows = new Map();

async function startMatchFlow(data, chatId, starterName) {
  const existing = telegramFlows.get(flowKey(chatId));
  if (existing) {
    await telegramCall("sendMessage", { chat_id: chatId, text: `Уже есть матч в процессе записи (начал ${existing.starterName || "кто-то"}) — закончите его или отправьте /отмена, чтобы начать заново.` });
    return "refused — a flow is already active in this chat";
  }
  const today = todayISOServer();
  const sessions = (data.sessions || []).filter((s) => s.date === today);
  console.log(`[startMatchFlow] today=${today} sessionsFound=${sessions.length} totalSessionsInData=${(data.sessions || []).length}`);
  if (sessions.length === 0) {
    await telegramCall("sendMessage", { chat_id: chatId, text: "На сегодня не нашёл событие в PadelCom — сначала создайте его в приложении." });
    return `no session for ${today} (${(data.sessions || []).length} total sessions in data)`;
  }
  // If more than one event today, just use the first — keeps the flow simple;
  // rare edge case for a padel group with more than one session per day.
  const session = sessions[0];
  const participantIds = sessionParticipantIdsServer(session, data.pairs || []);
  if (participantIds.length < 2) {
    await telegramCall("sendMessage", { chat_id: chatId, text: `В событии «${session.type || "Падел"}» пока отмечено меньше 2 участников — добавьте их в приложении, затем повторите /матч.` });
    return `session found but only ${participantIds.length} participants`;
  }
  // Snapshot the participants' names right now, so every later step (button taps)
  // reads only from this in-memory copy — no further storage reads needed until
  // the very end.
  const players = participantIds.map((id) => (data.players || []).find((p) => p.id === id)).filter(Boolean);
  // Scoped to the CHAT, not the individual sender — this is a shared group activity,
  // so any participant should be able to tap the buttons and carry the flow forward,
  // not just whoever happened to type /матч first.
  const flow = { step: "type", sessionId: session.id, matchType: null, p1: [], p2: [], players, starterName };
  telegramFlows.set(flowKey(chatId), flow);
  const msg = await telegramCall("sendMessage", {
    chat_id: chatId, text: "Записываю матч 🏓\nОдиночный или парный?",
    reply_markup: { inline_keyboard: [[{ text: "Одиночный", callback_data: "mf:type:single" }, { text: "Парный", callback_data: "mf:type:double" }]] },
  });
  flow.messageId = msg.message_id;
  return `ok — sent buttons message_id=${msg.message_id}`;
}

function cancelMatchFlow(chatId) {
  telegramFlows.delete(flowKey(chatId));
}

function playerButtons(flow, ids, prefix) {
  const players = ids.map((id) => flow.players.find((p) => p.id === id)).filter(Boolean);
  const rows = [];
  for (let i = 0; i < players.length; i += 2) {
    rows.push(players.slice(i, i + 2).map((p) => ({ text: playerName(p), callback_data: `mf:${prefix}:${p.id}` })));
  }
  return rows;
}

async function advanceMatchFlow(chatId, action) {
  const flow = telegramFlows.get(flowKey(chatId));
  if (!flow) return;
  const remaining = () => flow.players.map((p) => p.id).filter((id) => !flow.p1.includes(id) && !flow.p2.includes(id));
  const nameOf = (id) => playerName(flow.players.find((p) => p.id === id) || {});
  const editText = async (text, keyboard) => {
    await telegramCall("editMessageText", { chat_id: chatId, message_id: flow.messageId, text, reply_markup: keyboard ? { inline_keyboard: keyboard } : undefined }).catch(() => {});
  };

  // Every branch below is synchronous right up until its own `await editText(...)`,
  // so even if two taps for this same flow land back-to-back, the state mutation
  // itself (flow.p1 = ..., flow.p1.push(...)) can never be interleaved by the other.
  if (action.startsWith("type:")) {
    flow.matchType = action.slice(5);
    flow.step = "p1a";
    await editText(`Участник 1${flow.matchType === "double" ? " — игрок 1" : ""}:`, playerButtons(flow, remaining(), "p1a"));
    return;
  }
  if (action.startsWith("p1a:")) {
    flow.p1 = [action.slice(4)];
    if (flow.matchType === "double") {
      flow.step = "p1b";
      await editText("Участник 1 — игрок 2:", playerButtons(flow, remaining(), "p1b"));
    } else {
      flow.step = "p2a";
      await editText("Участник 2:", playerButtons(flow, remaining(), "p2a"));
    }
    return;
  }
  if (action.startsWith("p1b:")) {
    flow.p1.push(action.slice(4));
    flow.step = "p2a";
    await editText("Участник 2 — игрок 1:", playerButtons(flow, remaining(), "p2a"));
    return;
  }
  if (action.startsWith("p2a:")) {
    flow.p2 = [action.slice(4)];
    if (flow.matchType === "double") {
      flow.step = "p2b";
      await editText("Участник 2 — игрок 2:", playerButtons(flow, remaining(), "p2b"));
    } else {
      flow.step = "score";
      await editText(`${flow.p1.map(nameOf).join(" / ")} vs ${flow.p2.map(nameOf).join(" / ")}\n\nПришлите счёт в формате 6:3`);
    }
    return;
  }
  if (action.startsWith("p2b:")) {
    flow.p2.push(action.slice(4));
    flow.step = "score";
    await editText(`${flow.p1.map(nameOf).join(" / ")} vs ${flow.p2.map(nameOf).join(" / ")}\n\nПришлите счёт в формате 6:3`);
    return;
  }
}

// Confirmations for the /матч flow's final step are staged here rather than sent
// immediately inside finishMatchFlow — that function runs as the updateBlob
// *mutator*, which executes strictly BEFORE the actual GitHub save. Sending
// "Записал ✓" from inside it would tell the user their match was recorded even
// if the save that follows then fails (network blip, GitHub rate limit, sha
// conflict exhausting retries, etc.) — exactly the failure mode where the bot
// confirms success but the match never actually reaches storage. The webhook
// handler below only flushes this queue after `await task` (the full
// updateBlob call, save included) has resolved without throwing.
const telegramPendingConfirmations = new Map(); // chatId -> message text

async function finishMatchFlow(data, chatId, text) {
  const flow = telegramFlows.get(flowKey(chatId));
  if (!flow || flow.step !== "score") return false;
  const m = text.trim().match(/^(\d+)\s*[:\-–]\s*(\d+)$/);
  if (!m) {
    await telegramCall("sendMessage", { chat_id: chatId, text: "Не понял счёт — пришлите в формате 6:3" }).catch(() => {});
    return true;
  }
  const nameOf = (id) => playerName(flow.players.find((p) => p.id === id) || {});
  // The ONE point in the whole flow that actually needs to touch storage — reuses
  // the caller's already-loaded data so there's still only a single load/save per
  // webhook update, not a second one racing against it.
  data.matchRecords = data.matchRecords || [];
  data.matchRecords.push({
    id: crypto.randomUUID().slice(0, 8), date: todayISOServer(), matchType: flow.matchType, sessionId: flow.sessionId,
    participant1: flow.p1, participant2: flow.p2, score1: parseInt(m[1], 10), score2: parseInt(m[2], 10),
  });
  telegramFlows.delete(flowKey(chatId));
  telegramPendingConfirmations.set(chatId, `Записал ✓\n${flow.p1.map(nameOf).join(" / ")} ${m[1]} : ${m[2]} ${flow.p2.map(nameOf).join(" / ")}`);
  return true;
}
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const COOKIE_NAME = "padelcom_admin";

function sign(payload) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
}
function makeSessionToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...(payload || {}), exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  return `${body}.${sign(body)}`;
}
function verifySessionToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return false;
  const [body, sig] = token.split(".");
  const expected = sign(body);
  const a = Buffer.from(sig || "", "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (typeof payload.exp !== "number" || Date.now() >= payload.exp) return false;
    return payload; // truthy object (not just `true`) — callers that only check for
                     // truthiness (e.g. admin auth) keep working unchanged.
  } catch {
    return false;
  }
}
function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}
function isAdminRequest(req) {
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[COOKIE_NAME]);
}
const PLAYER_COOKIE_NAME = "padelcom_player";
function playerSessionFromRequest(req) {
  const cookies = parseCookies(req);
  return verifySessionToken(cookies[PLAYER_COOKIE_NAME]); // false, or { playerId, tgUserId, exp }
}
// ---- GitHub-backed storage ----
// GITHUB_REPO must be "owner/repo" (a private repo dedicated to data, separate
// from the app's own code repo). GITHUB_TOKEN is a fine-grained PAT scoped to
// that repo only, with Contents: Read & write.
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_REPO = process.env.GITHUB_REPO || "";
const GITHUB_DATA_PATH = process.env.GITHUB_DATA_PATH || "data.json";
const GITHUB_API = process.env.GITHUB_API_BASE || "https://api.github.com";

function githubConfigured() {
  return !!(GITHUB_TOKEN && GITHUB_REPO);
}

async function githubRequest(method, apiPath, body) {
  const r = await fetch(`${GITHUB_API}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "PadelCom-App",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r;
}

// All GitHub saves (from anywhere in the server) are chained through this single
// promise, one at a time — see saveBlob() below for why this needs to live here,
// at true module scope, rather than inside any per-request handler.
let githubSaveQueue = Promise.resolve();

async function loadBlob() {
  if (!githubConfigured()) throw new Error("GITHUB_TOKEN / GITHUB_REPO не настроены");
  const r = await githubRequest("GET", `/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`);
  if (r.status === 404) {
    // Раньше здесь возвращался пустой объект «как при первом запуске». Из-за
    // этого исчезнувший или переименованный файл выглядел исправно работающей
    // пустой базой: приложение поднималось, админка показывала нули, а первое
    // же сохранение закрепляло пустоту. Теперь это явная ошибка, а создание
    // файла с нуля — отдельное осознанное действие (/api/admin/storage/init).
    const err = new Error(`github 404: файл данных ${GITHUB_DATA_PATH} не найден в ${GITHUB_REPO}. Проверьте GITHUB_REPO, GITHUB_DATA_PATH и ветку по умолчанию. Если база действительно создаётся с нуля — используйте инициализацию в админ-панели.`);
    err.code = "data-file-missing";
    throw err;
  }
  if (!r.ok) {
    const body = await r.text().catch(() => "");
    throw new Error(`github ${r.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
  const json = await r.json();
  let content = json.encoding === "base64" && json.content
    ? Buffer.from(json.content, "base64").toString("utf8")
    : "";
  // Contents API отдаёт содержимое только для файлов до 1 МиБ. Всё, что больше,
  // приходит с encoding:"none" и ПУСТЫМ content — без признака ошибки, со
  // статусом 200. 26 декабря база перешла этот порог (1 048 887 байт, на 311
  // байт больше лимита), пустой ответ был прочитан как пустая база, и первое
  // же автосохранение записало поверх 31 байт. Проверка на затирание не помогла:
  // она сравнивает новое со старым, а старое тоже прочиталось как пустое.
  // Blobs API тех же ограничений не имеет и отдаёт base64 до 100 МБ.
  if (!content && json.sha) {
    const br = await githubRequest("GET", `/repos/${GITHUB_REPO}/git/blobs/${json.sha}`);
    if (!br.ok) {
      const body = await br.text().catch(() => "");
      throw new Error(`github blobs ${br.status} (файл ${json.size} байт, Contents API содержимое не отдал)${body ? `: ${body.slice(0, 300)}` : ""}`);
    }
    const bj = await br.json();
    content = bj.encoding === "base64" && bj.content ? Buffer.from(bj.content, "base64").toString("utf8") : "";
  }
  // Пустой ответ на непустой файл больше никогда не выглядит пустой базой:
  // это ошибка чтения, и сервер обязан её назвать, а не отдать {} наверх.
  if (!content) {
    if (json.size > 0) {
      const err = new Error(`github: файл данных ${GITHUB_DATA_PATH} существует (${json.size} байт), но содержимое прочитать не удалось. Запись заблокирована, чтобы не затереть базу.`);
      err.code = "data-unreadable";
      throw err;
    }
    return {};
  }
  return JSON.parse(content);
}

async function saveBlob(data) {
  // Every caller anywhere in the server — the Telegram bot, player login, admin
  // actions, the app's own autosave — goes through this SAME queue, one write at a
  // time. This closes the GitHub sha-conflict race for the write itself, but NOT
  // the "lost update" race on its own — see updateBlob() below for that.
  const task = githubSaveQueue.then(() => saveBlobInner(data));
  githubSaveQueue = task.catch(() => {});
  return task;
}
// Read-modify-write as a single, indivisible step in the queue. Using loadBlob()
// and saveBlob() as two SEPARATE calls (even both awaited in the same handler)
// leaves a gap: another queued write can land in between, and the "current" data
// this handler read is then stale by the time it saves — exactly what caused a
// Telegram login's verification flag to vanish under a concurrent app autosave.
// Queuing the READ together with the WRITE guarantees the mutator always sees
// every change that was queued before it, no matter how slow GitHub itself is.
async function updateBlob(mutator) {
  const task = githubSaveQueue.then(async () => {
    const current = await loadBlob();
    const next = await mutator(current);
    if (!next) return current; // mutator signaled nothing changed — skip the write entirely
    return saveBlobInner(next);
  });
  githubSaveQueue = task.catch(() => {});
  return task;
}
// Коллекции, потеря которых означает потерю базы. Служебные ключи
// (telegramLastEvent, telegramChats, настройки) сюда не входят: они по природе
// перезаписываются целиком.
const PROTECTED_COLLECTIONS = [
  "players", "places", "placeTypes", "sessions", "eventTypes", "tournaments",
  "mexicanoTournaments", "matchRecords", "teams", "pairs", "polls",
  "closedTransfers", "articles", "videos", "ratingSnapshots",
];

// Последний рубеж перед записью в хранилище. Через saveBlobInner проходит КАЖДАЯ
// запись — автосохранение приложения, админские маршруты, бот, вход игрока, —
// поэтому проверка стоит здесь, а не в отдельных обработчиках.
//
// 23 октября база была стёрта полной заменой объекта: все коллекции оказались
// пустыми массивами, и ни один слой этого не заметил. Проверка ниже отклоняет
// такую запись и называет, что именно пропадало.
function assessDestructiveWrite(current, next) {
  if (!current || typeof current !== "object" || Array.isArray(current)) return null;
  if (!next || typeof next !== "object" || Array.isArray(next)) {
    return "новое состояние не является объектом данных";
  }
  const emptied = [];
  let before = 0, after = 0;
  PROTECTED_COLLECTIONS.forEach((key) => {
    const oldArr = Array.isArray(current[key]) ? current[key] : null;
    if (!oldArr) return;
    const newArr = Array.isArray(next[key]) ? next[key] : [];
    before += oldArr.length;
    after += newArr.length;
    // Коллекция, в которой что-то было, не может стать пустой одной записью.
    if (oldArr.length >= 3 && newArr.length === 0) {
      emptied.push(`${key}: было ${oldArr.length}, стало 0`);
      return;
    }
    // И не может разом потерять больше половины. Точечные удаления идут по
    // одному и сюда не попадают; срабатывает только массовая потеря в одном
    // сохранении — признак устаревшего или сломанного клиента.
    if (oldArr.length >= 5 && newArr.length < oldArr.length / 2) {
      emptied.push(`${key}: было ${oldArr.length}, стало ${newArr.length}`);
    }
  });
  if (emptied.length) return `теряются записи — ${emptied.join("; ")}`;
  // Массовая потеря без полного обнуления: больше половины записей разом.
  const lost = before - after;
  if (before >= 20 && lost >= 10 && after < before / 2) {
    return `пропадает больше половины записей — было ${before}, станет ${after}`;
  }
  return null;
}

async function saveBlobInner(data, attempt = 1, allowDestructive = false) {
  if (!githubConfigured()) throw new Error("GITHUB_TOKEN / GITHUB_REPO не настроены");
  // GitHub requires the current file's sha to update it (prevents silently clobbering
  // a concurrent write) — fetch it fresh every time rather than caching in memory.
  let sha;
  let currentData = null;
  const getR = await githubRequest("GET", `/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`);
  if (getR.ok) {
    const j = await getR.json();
    sha = j.sha;
    // Содержимое обычно приходит этим же запросом. Но свыше 1 МиБ Contents API
    // отдаёт пустой content со статусом 200 — тогда дочитываем через Blobs API.
    // Без этого currentData оставался null, assessDestructiveWrite на null молча
    // возвращает «проблем нет», и защита от затирания выключалась ровно в тот
    // момент, когда база становилась достаточно большой, чтобы её потеря стоила
    // дорого. Так 26 декабря и была стёрта база.
    try {
      let txt = j.encoding === "base64" && j.content ? Buffer.from(j.content, "base64").toString("utf8") : "";
      if (!txt && j.sha) {
        const br = await githubRequest("GET", `/repos/${GITHUB_REPO}/git/blobs/${j.sha}`);
        if (br.ok) {
          const bj = await br.json();
          txt = bj.encoding === "base64" && bj.content ? Buffer.from(bj.content, "base64").toString("utf8") : "";
        }
      }
      currentData = txt ? JSON.parse(txt) : null;
    } catch { currentData = null; }
    // Файл есть и непустой, а прочитать его не удалось — записывать поверх
    // нельзя: сравнивать не с чем, и любая запись пройдёт без проверки.
    if (currentData === null && j.size > 0 && !allowDestructive) {
      const err = new Error(`Запись отклонена: текущая база (${j.size} байт) не читается, сравнить с ней новое состояние невозможно. Повторите позже.`);
      err.code = "current-unreadable";
      throw err;
    }
  } else if (getR.status !== 404) {
    const body = await getR.text().catch(() => "");
    throw new Error(`github ${getR.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }

  if (!allowDestructive) {
    const problem = assessDestructiveWrite(currentData, data);
    if (problem) {
      console.error(`[saveBlob] ЗАПИСЬ ОТКЛОНЕНА: ${problem}`);
      const err = new Error(`Запись отклонена: ${problem}. Если это намеренная массовая очистка, выполните её через админ-панель по частям.`);
      err.code = "destructive-write";
      throw err;
    }
  }

  const payload = JSON.stringify(data, null, 2);
  const content = Buffer.from(payload, "utf8").toString("base64");
  const putR = await githubRequest("PUT", `/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`, {
    message: `data update — ${new Date().toISOString()}`,
    content,
    ...(sha ? { sha } : {}),
  });
  if (!putR.ok) {
    // The write queue (see saveBlob above) already prevents this in the normal case —
    // this retry is a safety net for the rare remaining case of an edit made directly
    // on GitHub itself, outside our own queue. One retry with a freshly-fetched sha is
    // enough; if it still fails, something else is genuinely wrong and should surface.
    if (putR.status === 409 && attempt < 3) {
      console.log(`[saveBlob] sha conflict, retrying (attempt ${attempt + 1})`);
      return saveBlobInner(data, attempt + 1, allowDestructive);
    }
    const body = await putR.text().catch(() => "");
    throw new Error(`github ${putR.status} (payload ${(payload.length / 1024).toFixed(0)}KB)${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
  return data;
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}
// Generic handler for "one admin entity by id" routes (PUT to edit, DELETE to remove).
// Returns true if it handled the request (matched prefix + method), false otherwise.
async function handleAdminEntityRoute(req, res, url, prefix, arrayKey, extraOnDelete) {
  if (!url.startsWith(prefix) || (req.method !== "PUT" && req.method !== "DELETE")) return false;
  if (!isAdminRequest(req)) {
    send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" });
    return true;
  }
  const id = url.slice(prefix.length);
  try {
    const data = await loadBlob();
    const arr = data[arrayKey] || [];
    if (req.method === "DELETE") {
      data[arrayKey] = arr.filter((x) => x.id !== id);
      if (extraOnDelete) extraOnDelete(data, id);
    } else {
      const patch = await readJsonBody(req);
      data[arrayKey] = arr.map((x) => (x.id === id ? { ...x, ...patch, id } : x));
    }
    await saveBlob(data);
    send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
  } catch (e) {
    send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
  }
  return true;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "Access-Control-Allow-Origin": "*", ...headers });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];

  // ---- YouTube oEmbed proxy (official public endpoint, no API key needed) ----
  if (req.url.split("?")[0] === "/api/oembed" && req.method === "GET") {
    const parsed = new URL(req.url, `http://${req.headers.host}`);
    const target = parsed.searchParams.get("url") || "";
    try {
      if (!/youtube\.com|youtu\.be/i.test(target)) throw new Error("unsupported platform");
      const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(target)}&format=json`);
      if (!r.ok) throw new Error(`upstream ${r.status}`);
      const json = await r.json();
      send(res, 200, JSON.stringify({ title: json.title, thumbnail: json.thumbnail_url }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 404, JSON.stringify({ error: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- admin auth ----
  if (url === "/api/admin/login" && req.method === "POST") {
    try {
      const { password } = await readJsonBody(req);
      if (!ADMIN_PASSWORD) {
        send(res, 500, JSON.stringify({ error: "ADMIN_PASSWORD is not configured on the server" }), { "Content-Type": "application/json" });
        return;
      }
      if (password !== ADMIN_PASSWORD) {
        send(res, 401, JSON.stringify({ error: "wrong password" }), { "Content-Type": "application/json" });
        return;
      }
      const token = makeSessionToken();
      send(res, 200, JSON.stringify({ ok: true }), {
        "Content-Type": "application/json",
        "Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Lax`,
      });
    } catch {
      send(res, 400, JSON.stringify({ error: "bad request" }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/admin/logout" && req.method === "POST") {
    send(res, 200, JSON.stringify({ ok: true }), {
      "Content-Type": "application/json",
      "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`,
    });
    return;
  }

  if (url === "/api/admin/session" && req.method === "GET") {
    send(res, 200, JSON.stringify({ authenticated: isAdminRequest(req) }), { "Content-Type": "application/json" });
    return;
  }

  // ---- protected admin mutations: server verifies the session itself, the
  // client cannot bypass this by editing the page or crafting its own request ----
  if (url === "/api/admin/players" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const player = { id: crypto.randomUUID(), firstName: body.firstName || "", lastName: body.lastName || "", gender: body.gender || "male" };
      data.players = [...(data.players || []), player];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, player }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (await handleAdminEntityRoute(req, res, url, "/api/admin/players/", "players", (data, id) => {
    data.pairs = (data.pairs || []).filter((pr) => pr.primaryId !== id && pr.secondaryId !== id);
    (data.sessions || []).forEach((s) => {
      s.expenses = (s.expenses || []).map((e) => ({ ...e, splitAmong: (e.splitAmong || []).filter((x) => x !== id && x !== `pair:${id}`) }));
    });
  })) return;

  if (url === "/api/admin/venues" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const venue = { id: crypto.randomUUID(), name: body.name || "", type: body.type || "" };
      data.places = [...(data.places || []), venue];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, venue }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/admin/pairs" && req.method === "PUT") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.pairs)) throw new Error("pairs must be an array");
      const data = await loadBlob();
      data.pairs = body.pairs;
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (await handleAdminEntityRoute(req, res, url, "/api/admin/venues/", "places")) return;
  if (url === "/api/admin/sessions" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const session = { id: crypto.randomUUID(), type: body.type || "", date: body.date || "", time: body.time || "", timeEnd: body.timeEnd || "", place: body.place || "", expenses: [], closed: false, messages: [], photos: [] };
      data.sessions = [...(data.sessions || []), session];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, session }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }
  if (await handleAdminEntityRoute(req, res, url, "/api/admin/sessions/", "sessions")) return;
  if (url === "/api/admin/tournaments" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const tournament = {
        id: crypto.randomUUID(), name: body.name || "", date: body.date || "",
        matchType: body.matchType || "single", gender: body.gender || "male",
        format: body.format || "round_robin", ageCategory: body.ageCategory || "",
        levelMin: body.levelMin || "", levelMax: body.levelMax || "",
        maxParticipants: body.maxParticipants || null,
        participants: body.participants || [], matches: [],
        stages: body.format === "mixed"
          ? [
              { id: "qualifying", name: "Отборочный этап", participantIds: [...(body.participants || [])], matches: [] },
              { id: "main", name: "Основной турнир", participantIds: [], matches: [] },
              { id: "consolation", name: "Турнир для выбывших", participantIds: [], matches: [] },
            ]
          : null,
      };
      data.tournaments = [tournament, ...(data.tournaments || [])];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, tournament }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }
  if (await handleAdminEntityRoute(req, res, url, "/api/admin/tournaments/", "tournaments")) return;
  if (url === "/api/admin/polls" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const poll = {
        id: crypto.randomUUID(), question: body.question || "",
        options: (body.options || []).map((text) => ({ id: crypto.randomUUID(), text })),
        votes: {}, closed: false,
      };
      data.polls = [poll, ...(data.polls || [])];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, poll }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }
  if (await handleAdminEntityRoute(req, res, url, "/api/admin/polls/", "polls")) return;
  if (url === "/api/admin/closed-transfers" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const record = { id: crypto.randomUUID(), from: body.from, to: body.to, amount: Number(body.amount) || 0, date: new Date().toISOString().slice(0, 10) };
      data.closedTransfers = [...(data.closedTransfers || []), record];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, record }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }
  if (await handleAdminEntityRoute(req, res, url, "/api/admin/closed-transfers/", "closedTransfers")) return;

  if (url === "/api/admin/match-records" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const record = {
        id: crypto.randomUUID(), date: body.date || "", matchType: body.matchType || "double",
        sessionId: body.sessionId || null, participant1: body.participant1 || [], participant2: body.participant2 || [],
        score1: Number(body.score1) || 0, score2: Number(body.score2) || 0,
      };
      data.matchRecords = [record, ...(data.matchRecords || [])];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, record }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }
  if (await handleAdminEntityRoute(req, res, url, "/api/admin/match-records/", "matchRecords")) return;

  // ---- protected admin mutations: articles (WikiPadel) ----
  if (url === "/api/admin/articles" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const article = { id: crypto.randomUUID(), title: body.title || "", body: body.body || "", cover: body.cover || "", createdAt: new Date().toISOString().slice(0, 10) };
      data.articles = [article, ...(data.articles || [])];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, article }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url.startsWith("/api/admin/articles/") && req.method === "PUT") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    const id = url.split("/").pop();
    try {
      const patch = await readJsonBody(req);
      const data = await loadBlob();
      data.articles = (data.articles || []).map((a) => (a.id === id ? { ...a, ...patch, id } : a));
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url.startsWith("/api/admin/articles/") && req.method === "DELETE") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    const id = url.split("/").pop();
    try {
      const data = await loadBlob();
      data.articles = (data.articles || []).filter((a) => a.id !== id);
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- protected admin mutations: WikiPadel "Правила" (special article id "seed-rules") ----
  if (url === "/api/admin/rules" && req.method === "PUT") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const list = data.articles || [];
      const idx = list.findIndex((a) => a.id === "seed-rules");
      const article = { id: "seed-rules", title: body.title || "Правила падела", body: body.body || "", cover: body.cover || "" };
      if (idx >= 0) list[idx] = { ...list[idx], ...article }; else list.unshift(article);
      data.articles = list;
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, article }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- protected admin mutations: WikiPadel NTRP scale (editable override of the
  // hardcoded default; the app falls back to its built-in scale until this is set) ----
  if (url === "/api/admin/ntrp-scale" && req.method === "PUT") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      data.ntrpScale = Array.isArray(body.ntrpScale) ? body.ntrpScale : [];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, ntrpScale: data.ntrpScale }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- protected admin mutations: videos (WikiPadel) ----
  if (url === "/api/admin/videos" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const data = await loadBlob();
      const video = { id: crypto.randomUUID(), url: body.url || "", title: body.title || "", cover: body.cover || "" };
      data.videos = [...(data.videos || []), video];
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true, video }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }
  if (await handleAdminEntityRoute(req, res, url, "/api/admin/videos/", "videos")) return;

  // ---- protected admin mutations: simple reference lists (типы объектов/событий и т.п.) ----
  // Whitelisted keys only — this endpoint replaces the whole list at once, which keeps it
  // simple and lets new list-type reference data reuse it later without new server code.
  const LIST_KEYS = ["placeTypes", "eventTypes"];
  if (url.startsWith("/api/admin/lists/") && req.method === "PUT") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    const key = url.slice("/api/admin/lists/".length);
    if (!LIST_KEYS.includes(key)) { send(res, 404, JSON.stringify({ error: "unknown list" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.items)) throw new Error("items must be an array");
      const data = await loadBlob();
      data[key] = body.items;
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- protected admin mutations: settings (currency etc.) ----
  if (url === "/api/admin/settings" && req.method === "PUT") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const patch = await readJsonBody(req);
      const data = await loadBlob();
      if (patch.currency) data.currency = patch.currency;
      if (patch.language) data.language = patch.language;
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- Telegram bot integration ----
  // Создание файла данных с нуля. Отдельное действие именно потому, что
  // автоматическое создание и привело к потере: отсутствие файла больше не
  // трактуется как «новая база». Работает только если файла действительно нет.
  if (url === "/api/admin/storage/init" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const probe = await githubRequest("GET", `/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`);
      if (probe.ok) {
        send(res, 409, JSON.stringify({ error: "file-exists", detail: "Файл данных уже существует — инициализация отменена." }), { "Content-Type": "application/json" });
        return;
      }
      if (probe.status !== 404) {
        const body = await probe.text().catch(() => "");
        throw new Error(`github ${probe.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
      }
      const empty = {};
      PROTECTED_COLLECTIONS.forEach((k) => { empty[k] = []; });
      await saveBlobInner(empty, 1, true);
      send(res, 200, JSON.stringify({ ok: true, created: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e.message || e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/admin/storage/status" && req.method === "GET") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    const result = { configured: githubConfigured(), repo: GITHUB_REPO, path: GITHUB_DATA_PATH, connected: false, fileExists: false, error: "" };
    if (githubConfigured()) {
      try {
        const r = await githubRequest("GET", `/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`);
        if (r.ok) { result.connected = true; result.fileExists = true; }
        else if (r.status === 404) {
          result.connected = true; result.fileExists = false;
          result.error = "Файл данных не найден. Приложение не будет работать, пока файл не вернут или не создадут заново.";
        }
        else { const body = await r.text().catch(() => ""); result.error = `${r.status}${body ? `: ${body.slice(0, 200)}` : ""}`; }
      } catch (e) {
        result.error = String(e);
      }
    }
    send(res, 200, JSON.stringify(result), { "Content-Type": "application/json" });
    return;
  }

  if (url === "/api/admin/telegram/status" && req.method === "GET") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const data = await loadBlob();
      let info = null;
      let apiError = "";
      if (TELEGRAM_API) {
        try { info = await telegramCall("getWebhookInfo"); }
        catch (e) { apiError = String(e.message || e); }
      }
      send(res, 200, JSON.stringify({
        configured: !!TELEGRAM_API,
        tokenPreview: TELEGRAM_BOT_TOKEN ? `${TELEGRAM_BOT_TOKEN.slice(0, 6)}… (${TELEGRAM_BOT_TOKEN.length} символов)` : "не задан",
        apiError,
        webhookUrl: info ? info.url : "",
        pendingUpdates: info ? info.pending_update_count : null,
        lastDeliveryError: info ? info.last_error_message : "",
        lastDeliveryErrorAt: info && info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : "",
        // Из памяти процесса; после перезапуска сервера пусто, пока не придёт
        // первое событие — это ожидаемо и лучше, чем коммит на каждое сообщение.
        lastEvent: lastTelegramEvent || data.telegramLastEvent || null,
        matchDebug: lastTelegramCommand || data.telegramMatchDebug || null,
        chats: data.telegramChats || [],
        selectedChatId: data.telegramChatId || "",
      }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/admin/telegram/setup-webhook" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const { baseUrl } = await readJsonBody(req);
      if (!baseUrl) throw new Error("baseUrl обязателен");
      await telegramCall("setWebhook", {
        url: `${baseUrl.replace(/\/$/, "")}/api/telegram/webhook`,
        secret_token: TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: ["message", "poll_answer", "callback_query"],
      });
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: String(e.message || e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/admin/telegram/select-chat" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const { chatId } = await readJsonBody(req);
      const data = await loadBlob();
      data.telegramChatId = chatId;
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/admin/telegram/send-poll" && req.method === "POST") {
    if (!isAdminRequest(req)) { send(res, 401, JSON.stringify({ error: "not authenticated" }), { "Content-Type": "application/json" }); return; }
    try {
      const { pollId } = await readJsonBody(req);
      const data = await loadBlob();
      if (!data.telegramChatId) throw new Error("Сначала выберите чат для публикации");
      const poll = (data.polls || []).find((p) => p.id === pollId);
      if (!poll) throw new Error("Голосование не найдено");
      const result = await telegramCall("sendPoll", {
        chat_id: data.telegramChatId,
        question: poll.question,
        options: poll.options.map((o) => o.text),
        is_anonymous: false,
      });
      poll.telegram = { chatId: data.telegramChatId, messageId: result.message_id, pollId: result.poll.id };
      await saveBlob(data);
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: String(e.message || e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // Public endpoint — Telegram calls this. Protected by the secret_token header instead
  // of our usual session auth, since Telegram itself (not a logged-in admin) is the caller.
async function processTelegramUpdate(update, data) {
      let changed = false;

      // Diagnostic breadcrumb: record that *something* reached us, regardless of type,
      // so the admin panel can show "last event received at ..." — this is the fastest
      // way to tell a Telegram-side problem (privacy mode, webhook not registered) apart
      // from a server-side one (chat/poll matching, storage save failing). Kept here
      // (not just in Render's own logs) because that log viewer has repeatedly proven
      // awkward to read live — the admin panel is a more reliable channel for this.
      // Диагностическая метка живёт В ПАМЯТИ процесса, а не в базе. Раньше она
      // писалась в данные и выставляла changed = true безусловно — то есть любое
      // сообщение в группе, включая разговоры не по делу, вызывало полную запись
      // базы в GitHub. Отсюда тысячи коммитов и, главное, секундное окно между
      // сбоем хранилища и затиранием базы. Админка читает метку из памяти.
      lastTelegramEvent = { type: Object.keys(update).find((k) => k !== "update_id") || "unknown", at: new Date().toISOString() };

      // Remember any chat the bot has seen a message in, so the admin can pick it from
      // a list instead of hunting down a numeric chat id by hand.
      if (update.message && update.message.chat) {
        const chat = update.message.chat;
        data.telegramChats = data.telegramChats || [];
        const existing = data.telegramChats.find((c) => String(c.id) === String(chat.id));
        const title = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || String(chat.id);
        // Сохраняем, только если список чатов реально изменился. Раньше changed
        // взводился и для давно известного чата с тем же названием, поэтому
        // каждое сообщение в группе всё равно уходило коммитом в хранилище.
        if (!existing) {
          data.telegramChats.push({ id: chat.id, title });
          changed = true;
        } else if (existing.title !== title) {
          existing.title = title;
          changed = true;
        }
      }

      // /матч (or /match) command: starts the step-by-step "add a match" bot flow.
      // /отмена (or /cancel): clears a stuck or wrong flow so the chat can start over.
      if (update.message && typeof update.message.text === "string") {
        const text = update.message.text.trim();
        const chatId = update.message.chat.id;
        const fromUser = update.message.from;
        const starterName = [fromUser.first_name, fromUser.last_name].filter(Boolean).join(" ") || fromUser.username || "кто-то";
        const isMatchCmd = /^\/(матч|match)(@\w+)?/i.test(text);
        const isCancelCmd = /^\/(отмена|cancel)(@\w+)?/i.test(text);
        lastTelegramCommand = { text, isMatchCmd, at: new Date().toISOString(), result: "" };
        console.log(`[telegram webhook] message text=${JSON.stringify(text)} isMatchCommand=${isMatchCmd} hasActiveFlow=${telegramFlows.has(flowKey(chatId))}`);
        if (isCancelCmd) {
          cancelMatchFlow(chatId);
          await telegramCall("sendMessage", { chat_id: chatId, text: "Отменил запись матча." }).catch(() => {});
          changed = true;
        } else if (isMatchCmd) {
          try {
            lastTelegramCommand.result = await startMatchFlow(data, chatId, starterName);
          } catch (flowErr) {
            lastTelegramCommand.result = `error: ${String(flowErr.message || flowErr)}`;
          }
          changed = true;
        } else if (telegramFlows.has(flowKey(chatId))) {
          const handled = await finishMatchFlow(data, chatId, text);
          if (handled) changed = true;
        }
      }

      // Inline keyboard button taps for the /матч flow — any participant in the chat
      // can advance it, not just whoever originally typed /матч (this is a shared,
      // group activity — restricting it to one person caused taps to silently do
      // nothing for everyone else). Purely in-memory — does not touch storage.
      if (update.callback_query && typeof update.callback_query.data === "string" && update.callback_query.data.startsWith("mf:")) {
        const cq = update.callback_query;
        const chatId = cq.message.chat.id;
        await telegramCall("answerCallbackQuery", { callback_query_id: cq.id }).catch(() => {});
        await advanceMatchFlow(chatId, cq.data.slice(3));
      }

      // A poll answer: match it back to a PadelCom poll + player by Telegram @username.
      if (update.poll_answer) {
        const pa = update.poll_answer;
        const poll = (data.polls || []).find((p) => p.telegram && p.telegram.pollId === pa.poll_id);
        const username = pa.user && pa.user.username;
        if (poll && username) {
          const player = (data.players || []).find((pl) => pl.telegram && pl.telegram.replace(/^@/, "").toLowerCase() === username.toLowerCase());
          if (player) {
            poll.votes = poll.votes || {};
            if (pa.option_ids && pa.option_ids.length > 0) {
              const opt = poll.options[pa.option_ids[0]];
              if (opt) poll.votes[player.id] = opt.id;
            } else {
              delete poll.votes[player.id];
            }
            changed = true;
          }
        }
      }

      return changed ? data : null;
}

  // ---- player identity: "Войти через Telegram" (Telegram Login Widget) ----
  if (url === "/api/telegram/bot-username" && req.method === "GET") {
    try {
      const username = await getBotUsername();
      send(res, 200, JSON.stringify({ username }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: String(e.message || e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/player/login" && req.method === "POST") {
    try {
      const payload = await readJsonBody(req);
      const check = verifyTelegramLoginPayload(payload);
      if (!check.ok) { send(res, 401, JSON.stringify({ error: check.reason }), { "Content-Type": "application/json" }); return; }
      const tgUserId = String(payload.id);
      const tgUsername = (payload.username || "").toLowerCase();
      let matchedPlayer = null;
      try {
        await updateBlob((data) => {
          let player = (data.players || []).find((p) => p.telegramUserId && String(p.telegramUserId) === tgUserId);
          if (!player && tgUsername) {
            player = (data.players || []).find((p) => p.telegram && p.telegram.replace(/^@/, "").toLowerCase() === tgUsername);
          }
          if (!player) { const err = new Error("no-match"); err.noMatch = true; throw err; }
          player.telegramUserId = tgUserId;
          player.telegramVerified = true;
          if (tgUsername && !player.telegram) player.telegram = `@${payload.username}`;
          matchedPlayer = player;
          return data;
        });
      } catch (e) {
        if (e.noMatch) {
          send(res, 404, JSON.stringify({ error: "no-match", detail: "Ваш Telegram не сопоставлен ни с одним игроком. Попросите администратора указать ваш @username в карточке игрока и попробуйте снова." }), { "Content-Type": "application/json" });
          return;
        }
        throw e;
      }
      const token = makeSessionToken({ playerId: matchedPlayer.id, tgUserId });
      send(res, 200, JSON.stringify({ ok: true, playerId: matchedPlayer.id, playerName: [matchedPlayer.firstName, matchedPlayer.lastName].filter(Boolean).join(" ") }), {
        "Content-Type": "application/json",
        "Set-Cookie": `${PLAYER_COOKIE_NAME}=${token}; HttpOnly; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Lax`,
      });
    } catch (e) {
      console.error("player login error:", e);
      send(res, 502, JSON.stringify({ error: "server-error", detail: "Не удалось войти — сервер сейчас недоступен. Попробуйте ещё раз через минуту." }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/player/session" && req.method === "GET") {
    const session = playerSessionFromRequest(req);
    if (!session) { send(res, 200, JSON.stringify({ loggedIn: false }), { "Content-Type": "application/json" }); return; }
    try {
      const data = await loadBlob();
      const player = (data.players || []).find((p) => p.id === session.playerId);
      if (!player) { send(res, 200, JSON.stringify({ loggedIn: false }), { "Content-Type": "application/json" }); return; }
      send(res, 200, JSON.stringify({ loggedIn: true, playerId: player.id, playerName: [player.firstName, player.lastName].filter(Boolean).join(" ") }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 200, JSON.stringify({ loggedIn: false }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/player/logout" && req.method === "POST") {
    send(res, 200, JSON.stringify({ ok: true }), {
      "Content-Type": "application/json",
      "Set-Cookie": `${PLAYER_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`,
    });
    return;
  }

  if (url === "/api/telegram/webhook" && req.method === "POST") {
    console.log(`[telegram webhook] incoming request at ${new Date().toISOString()}`);
    if (req.headers["x-telegram-bot-api-secret-token"] !== TELEGRAM_WEBHOOK_SECRET) {
      console.log(`[telegram webhook] REJECTED — secret token mismatch (got: ${JSON.stringify(req.headers["x-telegram-bot-api-secret-token"])})`);
      send(res, 401, "not telegram", { "Content-Type": "text/plain" });
      return;
    }
    try {
      const update = await readJsonBody(req);
      console.log(`[telegram webhook] accepted — update type: ${Object.keys(update).find((k) => k !== "update_id")} update_id=${update.update_id}`);

      // Idempotency guard against Telegram re-delivering the exact same update
      // (e.g. if a prior response was slow) — checked instantly, in memory.
      if (update.update_id != null) {
        if (seenTelegramUpdateIds.has(update.update_id)) {
          console.log(`[telegram webhook] DUPLICATE update_id=${update.update_id} — ignoring re-delivery`);
          send(res, 200, "OK", { "Content-Type": "text/plain" });
          return;
        }
        seenTelegramUpdateIds.add(update.update_id);
        if (seenTelegramUpdateIds.size > 200) {
          const first = seenTelegramUpdateIds.values().next().value;
          seenTelegramUpdateIds.delete(first);
        }
      }

      const task = telegramWebhookQueue.then(() => updateBlob((data) => processTelegramUpdate(update, data)));
      telegramWebhookQueue = task.catch(() => {}); // keep the chain alive even if this update errors
      try {
        await task;
        // Only now that the save has actually landed do we tell the user their
        // match was recorded — see telegramPendingConfirmations for why this
        // can't happen any earlier.
        for (const [chatId, text] of telegramPendingConfirmations) {
          await telegramCall("sendMessage", { chat_id: chatId, text }).catch(() => {});
        }
      } catch (saveErr) {
        console.error("[telegram webhook] save failed after processing update:", saveErr);
        // The match was computed but never actually reached storage — tell the
        // affected chat plainly rather than leaving them thinking it worked
        // (they already saw no confirmation) or silently losing the result.
        for (const chatId of telegramPendingConfirmations.keys()) {
          await telegramCall("sendMessage", { chat_id: chatId, text: "Не удалось сохранить матч (проблема с хранилищем) — пришлите счёт ещё раз через минуту." }).catch(() => {});
        }
        throw saveErr;
      } finally {
        telegramPendingConfirmations.clear();
      }
      send(res, 200, "OK", { "Content-Type": "text/plain" });
    } catch (e) {
      console.error("telegram webhook error:", e);
      send(res, 200, "OK", { "Content-Type": "text/plain" }); // always 200 so Telegram doesn't retry-storm
    }
    return;
  }

  // ---- storage API (proxied to the external persistent store) ----
  if (url === "/api/data" && req.method === "GET") {
    try {
      const data = await loadBlob();
      send(res, 200, JSON.stringify(data), { "Content-Type": "application/json" });
    } catch (e) {
      // Do NOT fail soft with "{}" here — that would look like "no data yet" to the
      // client and get saved back, permanently wiping real data on a transient outage.
      send(res, 502, JSON.stringify({ error: "storage load failed", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- PCR questionnaire ----
  // One player's answers and the starting level they produce. A player may only
  // write their own; an admin may write anyone's, which is also the route for
  // correcting a questionnaire after the fact, since players can't retake it.
  if (url === "/api/pcr/questionnaire" && req.method === "PUT") {
    const session = playerSessionFromRequest(req);
    const admin = isAdminRequest(req);
    if (!session && !admin) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const targetId = admin && body.playerId ? body.playerId : (session && session.playerId);
      if (!targetId) { send(res, 400, JSON.stringify({ error: "no player" }), { "Content-Type": "application/json" }); return; }
      let found = false;
      await updateBlob((data) => {
        data.players = (data.players || []).map((p) => {
          if (p.id !== targetId) return p;
          found = true;
          return {
            ...p,
            pcrQuestionnaire: {
              answers: body.answers && typeof body.answers === "object" ? body.answers : {},
              level: Number(body.level) || 0,
              completedAt: new Date().toISOString(),
              byAdmin: !!admin && !!body.playerId,
            },
          };
        });
        return data;
      });
      if (!found) { send(res, 404, JSON.stringify({ error: "player not found" }), { "Content-Type": "application/json" }); return; }
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- Mexicano tournaments ----
  // Kept on their own endpoints rather than riding the whole-blob /api/data save:
  // a tournament is edited round-by-round, live on court, while other people may
  // have the app open. Each write here is a targeted read-modify-write through the
  // same serialized queue, so one organiser entering scores can't be clobbered by
  // someone else's unrelated autosave.
  if (url === "/api/mexicano" && req.method === "POST") {
    const creatorSession = playerSessionFromRequest(req);
    if (!creatorSession && !isAdminRequest(req)) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    const creator = creatorSession ? creatorSession.playerId : "admin";
    try {
      const body = await readJsonBody(req);
      const wantFormat = body.format === "americano" ? "americano" : "mexicano";
      const wantManual = body.manual === true;
      const wantPlayers = Array.isArray(body.playerIds) ? body.playerIds : [];
      const wantCourts = Number(body.courts) || 1;
      const wantTarget = Number(body.targetRounds) > 0 ? Number(body.targetRounds) : null;

      // Расписание готовится ДО записи в хранилище: если генерация почему-то
      // не удалась, турнир всё равно создаётся — просто с пустыми раундами,
      // как раньше, и организатор соберёт их вручную.
      let schedule = { rounds: [], full: 0, method: null, report: null };
      if (wantFormat === "americano" && !wantManual && wantPlayers.length >= 4) {
        try {
          const am = await loadAmericanoModule();
          const built = am.buildAmericanoSchedule(wantPlayers, wantCourts, wantTarget);
          schedule = {
            rounds: built.rounds || [],
            full: built.full || 0,
            method: built.method || null,
            report: am.scheduleReport(built.rounds || [], wantPlayers),
          };
        } catch (e) {
          console.error(`[americano] расписание не построено: ${e && e.message}`);
        }
      }

      let created = null;
      await updateBlob((data) => {
        created = {
          id: crypto.randomUUID().slice(0, 8),
          name: body.name || "Mexicano",
          date: body.date || todayISOServer(),
          pointsPerMatch: Number(body.pointsPerMatch) || 24,
          courts: wantCourts,
          format: wantFormat,
          seeding: body.seeding === "1+3" ? "1+3" : "1+4",
          venueId: typeof body.venueId === "string" && body.venueId ? body.venueId : null,
          startTime: normalizeStartTime(body.startTime),
          // Турнир, заносимый задним числом: раунды в нём составляются вручную,
          // а не жеребьёвкой. Отдельный признак нужен, чтобы интерфейс не
          // предлагал сформировать раунд алгоритмом там, где состав уже известен.
          manual: body.manual === true,
          targetRounds: Number(body.targetRounds) > 0 ? Number(body.targetRounds) : null,
          playerIds: wantPlayers,
          withdrawals: [],
          rounds: schedule.rounds,
          // Признак, что сетка сгенерирована заранее и жеребьёвка по ходу
          // турнира не нужна: интерфейс по нему прячет «Сформировать раунд».
          scheduled: schedule.rounds.length > 0,
          scheduleMethod: schedule.method,
          scheduleFull: schedule.full,
          scheduleReport: schedule.report,
          finished: false,
          createdAt: nowISOServer(),
          createdBy: creator,
        };
        data.mexicanoTournaments = [...(data.mexicanoTournaments || []), created];
        return data;
      });
      send(res, 200, JSON.stringify({ ok: true, tournament: created }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url.startsWith("/api/mexicano/") && req.method === "PUT") {
    const editorSession = playerSessionFromRequest(req);
    if (!editorSession && !isAdminRequest(req)) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    const editor = editorSession ? editorSession.playerId : "admin";
    const id = decodeURIComponent(url.slice("/api/mexicano/".length));
    try {
      const body = await readJsonBody(req);
      let found = false;
      let saved = null;
      let justFinished = false;
      await updateBlob(async (data) => {
        data.mexicanoTournaments = (data.mexicanoTournaments || []).map((t) => {
          if (t.id !== id) return t;
          found = true;
          // id/createdAt/createdBy и все отметки времени — серверные: клиент их
          // не задаёт и не может переписать.
          const rounds = stampTournamentRounds(t, body, editor);
          // Записи о вступлении: чистим поля и ставим серверное время. Клиент
          // присылает только кто, с какого раунда и с каким базовым уровнем
          // пропусков; момент вступления фиксирует сервер.
          const joins = Array.isArray(body.joins)
            ? body.joins.filter((j) => j && typeof j.playerId === "string").map((j) => {
                const was = (t.joins || []).find((x) => x.playerId === j.playerId);
                return {
                  playerId: j.playerId,
                  round: Number.isFinite(Number(j.round)) ? Number(j.round) : 0,
                  baselineSitOuts: Number.isFinite(Number(j.baselineSitOuts)) ? Number(j.baselineSitOuts) : 0,
                  at: (was && was.at) || nowISOServer(),
                };
              })
            : (t.joins || []);
          const startTime = body.startTime === undefined
            ? (t.startTime || null)
            : normalizeStartTime(body.startTime);
          const venueId = body.venueId === undefined
            ? (t.venueId || null)
            : (typeof body.venueId === "string" && body.venueId ? body.venueId : null);
          const next = {
            ...t, ...body, rounds, venueId, joins, startTime,
            manual: body.manual === undefined ? (t.manual === true) : body.manual === true,
          // Признаки сгенерированного расписания ставит только создание турнира.
          // Клиент их не меняет: иначе достаточно одного сохранения старой
          // версией страницы, чтобы турнир «забыл», что сетка готова заранее.
          scheduled: t.scheduled === true,
          scheduleMethod: t.scheduleMethod || null,
          scheduleFull: t.scheduleFull || 0,
          scheduleReport: t.scheduleReport || null,
            id: t.id, createdAt: t.createdAt, createdBy: t.createdBy || null,
            updatedAt: nowISOServer(), updatedBy: editor,
          };
          // Переход «идёт» → «завершён» — единственный момент, когда снимается
          // рейтинг. Снимаем именно по переходу, а не по признаку finished:
          // иначе каждое сохранение завершённого турнира плодило бы снимки.
          if (!t.finished && next.finished === true) justFinished = true;
          saved = next;
          return next;
        });
        if (justFinished) {
          // Снимок строится уже ПОСЛЕ внесения турнира в data, чтобы в него
          // попали его собственные матчи. Сбой расчёта не должен срывать
          // сохранение самого турнира — результаты важнее снимка.
          try {
            const snap = await buildRatingSnapshot(data, id);
            const list = Array.isArray(data.ratingSnapshots) ? data.ratingSnapshots : [];
            // Один снимок на турнир: если турнир открывали заново и снова
            // завершали, старый снимок заменяется, а не копится рядом.
            data.ratingSnapshots = [...list.filter((s) => s && s.tournamentId !== id), snap]
              .slice(-RATING_SNAPSHOT_LIMIT);
          } catch (e) {
            console.error(`[rating snapshot] не удалось снять рейтинг по турниру ${id}: ${e && e.message}`);
          }
        }
        return data;
      });
      if (!found) { send(res, 404, JSON.stringify({ error: "not found" }), { "Content-Type": "application/json" }); return; }
      // Возвращаем турнир со свежими серверными отметками: иначе клиент не
      // увидит время внесения результата до перезагрузки страницы.
      send(res, 200, JSON.stringify({ ok: true, tournament: saved }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url.startsWith("/api/mexicano/") && req.method === "DELETE") {
    if (!playerSessionFromRequest(req) && !isAdminRequest(req)) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    const id = decodeURIComponent(url.slice("/api/mexicano/".length));
    try {
      await updateBlob((data) => {
        data.mexicanoTournaments = (data.mexicanoTournaments || []).filter((t) => t.id !== id);
        return data;
      });
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  // ---- teams (corporate / group rosters) ----
  // Written exclusively through these endpoints so a stale /api/data autosave
  // can never wipe a roster someone else just created (same pattern as
  // mexicanoTournaments and matchRecords).
  if (url === "/api/teams" && req.method === "POST") {
    if (!playerSessionFromRequest(req) && !isAdminRequest(req)) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    try {
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      if (!name) { send(res, 400, JSON.stringify({ error: "name required" }), { "Content-Type": "application/json" }); return; }
      let created = null;
      await updateBlob((data) => {
        created = {
          id: crypto.randomUUID().slice(0, 8),
          name,
          note: String(body.note || "").trim(),
          playerIds: Array.isArray(body.playerIds) ? body.playerIds.filter((x) => typeof x === "string") : [],
          createdAt: new Date().toISOString(),
        };
        data.teams = [...(data.teams || []), created];
        return data;
      });
      send(res, 200, JSON.stringify({ ok: true, team: created }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url.startsWith("/api/teams/") && req.method === "PUT") {
    if (!playerSessionFromRequest(req) && !isAdminRequest(req)) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    const id = decodeURIComponent(url.slice("/api/teams/".length));
    try {
      const body = await readJsonBody(req);
      let found = false;
      await updateBlob((data) => {
        data.teams = (data.teams || []).map((t) => {
          if (t.id !== id) return t;
          found = true;
          const next = { ...t };
          if (body.name !== undefined) next.name = String(body.name || "").trim() || t.name;
          if (body.note !== undefined) next.note = String(body.note || "").trim();
          if (Array.isArray(body.playerIds)) next.playerIds = body.playerIds.filter((x) => typeof x === "string");
          // id/createdAt are server-owned and never taken from the client.
          return { ...next, id: t.id, createdAt: t.createdAt };
        });
        return data;
      });
      if (!found) { send(res, 404, JSON.stringify({ error: "not found" }), { "Content-Type": "application/json" }); return; }
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url.startsWith("/api/teams/") && req.method === "DELETE") {
    if (!playerSessionFromRequest(req) && !isAdminRequest(req)) { send(res, 403, JSON.stringify({ error: "not-verified" }), { "Content-Type": "application/json" }); return; }
    const id = decodeURIComponent(url.slice("/api/teams/".length));
    try {
      await updateBlob((data) => {
        data.teams = (data.teams || []).filter((t) => t.id !== id);
        return data;
      });
      send(res, 200, JSON.stringify({ ok: true }), { "Content-Type": "application/json" });
    } catch (e) {
      send(res, 502, JSON.stringify({ error: "storage error", detail: String(e) }), { "Content-Type": "application/json" });
    }
    return;
  }

  if (url === "/api/data" && (req.method === "PUT" || req.method === "POST")) {
    // Real enforcement point: only a verified player (or the admin, via its own
    // /api/admin/* endpoints) may write. Hiding buttons in the UI is just
    // convenience — this is what actually stops an unverified visitor from adding,
    // editing, or deleting anything, even by calling the API directly.
    if (!playerSessionFromRequest(req)) {
      send(res, 403, JSON.stringify({ error: "not-verified", detail: "Только верифицированные через Telegram аккаунты могут вносить изменения. Войдите через Telegram (меню → «Войти через Telegram»)." }), { "Content-Type": "application/json" });
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const incoming = JSON.parse(body); // validate
        let result = incoming;
        await updateBlob((current) => {
          // Telegram-related fields are written exclusively by the webhook or by
          // "Войти через Telegram", out-of-band from any client tab. A browser tab's
          // in-memory copy can be stale by the time it saves, and because every save
          // overwrites the whole blob, a stale save would otherwise silently erase
          // chats/events/verification the webhook or a login discovered in the
          // meantime. Always keep the server's current values here regardless of
          // what the client sent — no client legitimately needs to change them.
          // This whole merge now runs INSIDE the same queued step as the write
          // itself (see updateBlob), so "current" is guaranteed to already include
          // every earlier queued change — not just whatever loadBlob happened to
          // return before this request even reached the queue.
          incoming.telegramChats = current.telegramChats || [];
          incoming.telegramChatId = current.telegramChatId || incoming.telegramChatId || "";
          incoming.telegramLastEvent = current.telegramLastEvent || null;
          // Same staleness risk applies to votes a Telegram poll_answer added in the
          // background: merge any vote the current server copy has that the incoming
          // (possibly stale) copy is missing, per poll, rather than dropping it.
          const currentPolls = current.polls || [];
          incoming.polls = (incoming.polls || []).map((p) => {
            const curPoll = currentPolls.find((cp) => cp.id === p.id);
            if (curPoll && curPoll.votes) {
              return { ...p, votes: { ...curPoll.votes, ...(p.votes || {}) } };
            }
            return p;
          });
          // Same reasoning for per-player verification: "Войти через Telegram" writes
          // telegramVerified/telegramUserId directly on a player record, independently
          // of any open app tab. A stale client save that doesn't know about a login
          // that just happened would otherwise silently un-verify that player.
          const currentPlayers = current.players || [];
          incoming.players = (incoming.players || []).map((p) => {
            const curPlayer = currentPlayers.find((cp) => cp.id === p.id);
            let merged = p;
            if (curPlayer && curPlayer.telegramVerified && !p.telegramVerified) {
              merged = { ...merged, telegramVerified: curPlayer.telegramVerified, telegramUserId: curPlayer.telegramUserId };
            }
            // The PCR questionnaire is written by its own endpoint and the regular
            // app client never sends the field, so a plain save would drop it.
            if (curPlayer && curPlayer.pcrQuestionnaire && !p.pcrQuestionnaire) {
              merged = { ...merged, pcrQuestionnaire: curPlayer.pcrQuestionnaire };
            }
            return merged;
          });
          // ntrpScale is admin-only (edited from the admin panel, never sent by the
          // regular app client since it doesn't include this field in its save
          // payload at all) — always keep whatever the server currently has, or the
          // very next autosave from any open app tab would silently erase it.
          incoming.ntrpScale = current.ntrpScale || [];
          incoming.language = current.language || "ru";
          // Снимки рейтинга пишет только сервер, при завершении турнира. Клиент
          // это поле не присылает вовсе, поэтому обычное сохранение стёрло бы
          // его целиком — а вместе с ним пропал бы весь смысл фиксации истории.
          incoming.ratingSnapshots = current.ratingSnapshots || [];
          // Same staleness risk for matches recorded via the Telegram /матч bot flow:
          // finishMatchFlow() pushes directly into storage out-of-band from any open
          // app tab. A stale client save (loaded before the bot's match was added)
          // would otherwise silently erase it when its own, incomplete matchRecords
          // array overwrites the whole blob. Merge back in any current match missing
          // from the incoming payload — deletion of a match record only ever happens
          // through the dedicated /api/admin/match-records/:id DELETE endpoint, never
          // through this general save, so nothing legitimate is lost by preserving
          // them here.
          // Mexicano tournaments are written exclusively through /api/mexicano/*
          // by whoever is running the tournament on court — out-of-band from any
          // other open app tab. Same staleness risk as matchRecords: a tab that
          // loaded before the tournament started would otherwise wipe it on its
          // next autosave. Server state always wins here; deletion goes through
          // the dedicated DELETE endpoint, never through this general save.
          incoming.mexicanoTournaments = current.mexicanoTournaments || [];
          // Teams are written exclusively through /api/teams/* — same reasoning.
          incoming.teams = current.teams || [];

          const incomingMatchIds = new Set((incoming.matchRecords || []).map((m) => m.id));
          const missingMatches = (current.matchRecords || []).filter((m) => !incomingMatchIds.has(m.id));
          incoming.matchRecords = [...(incoming.matchRecords || []), ...missingMatches];
          result = incoming;
          return incoming;
        });
        send(res, 200, JSON.stringify(result), { "Content-Type": "application/json" });
      } catch (e) {
        send(res, 502, JSON.stringify({ error: "storage save failed", detail: String(e) }), { "Content-Type": "application/json" });
      }
    });
    return;
  }

  // ---- static files ----
  let filePath = path.join(PUBLIC_DIR, url === "/" ? "index.html" : (url === "/admin" ? "admin.html" : (url === "/mexicano" ? "mexicano.html" : (url === "/rating" ? "rating.html" : (url === "/teams" ? "teams.html" : url)))));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    return send(res, 403, "Forbidden");
  }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      fs.readFile(path.join(PUBLIC_DIR, "index.html"), (err2, indexContent) => {
        if (err2) return send(res, 404, "Not found");
        send(res, 200, indexContent, { "Content-Type": MIME[".html"], "Cache-Control": "no-cache, no-store, must-revalidate" });
      });
      return;
    }
    const ext = path.extname(filePath);
    const isManifest = url === "/manifest.json";
    const contentType = isManifest ? "application/manifest+json; charset=utf-8" : (MIME[ext] || "application/octet-stream");
    // no-cache on html/js so a new deploy is always picked up immediately, never stuck on an old cached bundle.
    // Icons rarely change, so they can cache longer.
    const cacheControl = ext === ".html" || ext === ".js" ? "no-cache, no-store, must-revalidate" : "public, max-age=86400";
    send(res, 200, content, { "Content-Type": contentType, "Cache-Control": cacheControl });
  });
});

server.listen(PORT, () => console.log(`PadelCom running on port ${PORT}`));
