// Инцидент 26 декабря 2026: база выросла до 1 048 887 байт — на 311 байт больше
// лимита Contents API в 1 МиБ. GitHub ответил 200 с пустым содержимым,
// сервер прочитал это как пустую базу, и первое же автосохранение записало
// поверх 31 байт. Защита от затирания не сработала: она сравнивает новое со
// старым, а старое тоже прочиталось как пустое.
//
// Тест держит базу заведомо больше 1 МиБ и проверяет три вещи:
//   1. Чтение отдаёт настоящие данные, а не {}.
//   2. Приложение видит игроков, а не пустую базу.
//   3. Попытка записать пустоту поверх отклоняется.
//
// Нужны: BASE (адрес сервера), ADMIN_PASSWORD, BLOB (путь к файлу мока).
const BASE = process.env.BASE || "http://127.0.0.1:8787";
const BLOB = process.env.BLOB || "/tmp/mock-blob.json";
const fs = await import("node:fs");
const crypto = await import("node:crypto");

// Подписанная сессия игрока: PUT /api/data доступен только верифицированным.
const SECRET = process.env.SESSION_SECRET || "s";
const body = Buffer.from(JSON.stringify({ playerId: "p0", exp: Date.now() + 86400000 })).toString("base64url");
const COOKIE = `padelcom_player=${body}.${crypto.createHmac("sha256", SECRET).update(body).digest("hex")}`;
const H = { "Content-Type": "application/json", Cookie: COOKIE };

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed++;
};

// База заведомо за порогом: 60 игроков с длинным полем-наполнителем.
const filler = "x".repeat(18000);
const big = {
  players: Array.from({ length: 60 }, (_, i) => ({
    id: `p${i}`, firstName: `Игрок${i}`, lastName: "Тестовый", telegram: `@player${i}`, note: filler,
  })),
  places: [{ id: "pl1" }, { id: "pl2" }, { id: "pl3" }],
  placeTypes: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
  sessions: [{ id: "s1" }, { id: "s2" }, { id: "s3" }],
  eventTypes: [{ id: "e1" }, { id: "e2" }, { id: "e3" }],
  matchRecords: [{ id: "m1" }, { id: "m2" }, { id: "m3" }],
  tournaments: [], mexicanoTournaments: [], teams: [], pairs: [], polls: [],
  closedTransfers: [], articles: [], videos: [], ratingSnapshots: [],
};
fs.writeFileSync(BLOB, JSON.stringify(big, null, 2));
const size = fs.statSync(BLOB).size;
check("база в тесте больше 1 МиБ", size > 1024 * 1024, `${size} байт`);

// 1. Чтение отдаёт данные, а не пустоту.
const read = await (await fetch(`${BASE}/api/data`)).json();
check("GET /api/data возвращает игроков", Array.isArray(read.players) && read.players.length === 60,
  `получено ${Array.isArray(read.players) ? read.players.length : typeof read.players}`);
check("GET /api/data не отдал пустой объект", Object.keys(read).length >= 15, `ключей: ${Object.keys(read).length}`);

// 2. Запись пустоты поверх отклоняется.
const wipe = await fetch(`${BASE}/api/data`, {
  method: "PUT", headers: H, body: JSON.stringify({ mexicanoTournaments: [] }),
});
const wipeBody = await wipe.text();
check("затирание базы отклонено", wipe.status >= 400 && !/not-verified/.test(wipeBody), `статус ${wipe.status}: ${wipeBody.slice(0, 120)}`);

// 3. После отклонённой попытки база цела.
const after = JSON.parse(fs.readFileSync(BLOB, "utf8"));
check("база после отклонённой записи цела", Array.isArray(after.players) && after.players.length === 60,
  `игроков: ${Array.isArray(after.players) ? after.players.length : "нет"}`);

// 4. Обычная осмысленная запись по-прежнему проходит.
const edited = { ...after, players: after.players.map((p, i) => (i === 0 ? { ...p, firstName: "Переименован" } : p)) };
const ok = await fetch(`${BASE}/api/data`, {
  method: "PUT", headers: H, body: JSON.stringify(edited),
});
check("обычная запись в большую базу проходит", ok.status === 200, `статус ${ok.status}`);
const final = JSON.parse(fs.readFileSync(BLOB, "utf8"));
check("изменение сохранилось", final.players[0].firstName === "Переименован", final.players[0].firstName);

console.log(failed ? `\n${failed} проверок не прошло` : "\nвсе проверки прошли");
process.exit(failed ? 1 : 0);
