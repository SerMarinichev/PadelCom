// Сквозная проверка: Американо создаётся с готовым расписанием на весь турнир,
// без повторов пар, и жеребьёвка по ходу ему не нужна.
import { scheduleReport } from "./americano.js";
const B = process.env.BASE || "http://127.0.0.1:3100";
let cookie = "";
async function call(p, o = {}) {
  const r = await fetch(B + p, {
    method: o.method || "GET",
    headers: { ...(o.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: o.body ? JSON.stringify(o.body) : undefined,
  });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  let j = null; try { j = await r.json(); } catch { /* пусто */ }
  return { status: r.status, json: j };
}
let fail = 0;
const ok = (l, c, d = "") => { if (c) console.log("  ok     " + l); else { fail++; console.log("  ПАДАЕТ " + l + (d ? " — " + d : "")); } };

await call("/api/admin/login", { method: "POST", body: { password: process.env.ADMIN_PASSWORD || "adm" } });
const ids = Array.from({ length: 16 }, (_, i) => `p${i + 1}`);

console.log("\n=== 16 игроков, 4 корта, до 16 очков ===");
const r = await call("/api/mexicano", { method: "POST", body: {
  format: "americano", name: "Американо 16", date: "2026-11-30",
  pointsPerMatch: 16, courts: 4, playerIds: ids,
} });
ok("турнир создан", r.status === 200, `HTTP ${r.status}`);
const t = r.json && r.json.tournament;
ok("расписание пришло сразу", !!t && (t.rounds || []).length > 0, `раундов ${t ? (t.rounds || []).length : 0}`);
ok("раундов ровно 15", t.rounds.length === 15, String(t.rounds.length));
ok("помечен как заранее составленный", t.scheduled === true);
ok("метод — вист", t.scheduleMethod === "whist", String(t.scheduleMethod));
ok("счёт до 16", t.pointsPerMatch === 16, String(t.pointsPerMatch));

const rep = scheduleReport(t.rounds, ids);
console.log(`  (отчёт: пар ${rep.partnerPairs}/${rep.possiblePairs}, повторов ${rep.partnerRepeats}, соперники ${rep.opponentMin}..${rep.opponentMax})`);
ok("повторов пар нет", rep.partnerRepeats === 0, String(rep.partnerRepeats));
ok("покрыты все 120 пар", rep.partnerPairs === 120, String(rep.partnerPairs));
ok("с каждым соперником ровно дважды", rep.opponentMin === 2 && rep.opponentMax === 2, `${rep.opponentMin}..${rep.opponentMax}`);
ok("никто не отдыхает", rep.sitMax === 0, String(rep.sitMax));
ok("все играют все 15 раундов", rep.matchesMin === 15 && rep.matchesMax === 15, `${rep.matchesMin}..${rep.matchesMax}`);
ok("отчёт сохранён в турнире", !!t.scheduleReport && t.scheduleReport.partnerRepeats === 0);

console.log("\n=== каждый раунд корректен ===");
let bad = 0;
t.rounds.forEach((rd, i) => {
  const seen = new Set();
  (rd.matches || []).forEach((m) => [...m.team1, ...m.team2].forEach((x) => seen.add(x)));
  if (seen.size !== 16 || (rd.matches || []).length !== 4) bad += 1;
});
ok("в каждом раунде 4 корта и все 16 игроков", bad === 0, `плохих раундов ${bad}`);
ok("счёт изначально пуст", t.rounds[0].matches.every((m) => m.score1 === null && m.score2 === null));

console.log("\n=== сохранение счёта не ломает расписание ===");
const withScore = { ...t, rounds: t.rounds.map((rd, i) => i === 0
  ? { ...rd, matches: rd.matches.map((m) => ({ ...m, score1: 16, score2: 11 })) } : rd) };
const up = await call(`/api/mexicano/${t.id}`, { method: "PUT", body: withScore });
ok("счёт сохранён", up.status === 200, `HTTP ${up.status}`);
const saved = up.json && up.json.tournament;
ok("раундов по-прежнему 15", saved.rounds.length === 15, String(saved.rounds.length));
ok("признак расписания сохранён", saved.scheduled === true);
const rep2 = scheduleReport(saved.rounds, ids);
ok("повторов пар по-прежнему нет", rep2.partnerRepeats === 0, String(rep2.partnerRepeats));

console.log("\n=== клиент не может сбросить признак расписания ===");
const tamper = { ...saved, scheduled: false, scheduleMethod: "подделка" };
const up2 = await call(`/api/mexicano/${t.id}`, { method: "PUT", body: tamper });
ok("признак устоял", up2.json.tournament.scheduled === true);
ok("метод устоял", up2.json.tournament.scheduleMethod === "whist", String(up2.json.tournament.scheduleMethod));

console.log("\n=== Мексикано не затронут ===");
const mx = await call("/api/mexicano", { method: "POST", body: {
  format: "mexicano", name: "Мексикано", date: "2026-11-30", pointsPerMatch: 24, courts: 4, playerIds: ids } });
ok("создан без раундов, как раньше", (mx.json.tournament.rounds || []).length === 0);
ok("не помечен как заранее составленный", mx.json.tournament.scheduled !== true);

console.log("\n=== ручной турнир задним числом не затронут ===");
const man = await call("/api/mexicano", { method: "POST", body: {
  format: "americano", name: "Задним числом", date: "2026-11-01", pointsPerMatch: 16,
  courts: 4, manual: true, playerIds: ids } });
ok("раунды пустые", (man.json.tournament.rounds || []).length === 0);

console.log(`\n${fail === 0 ? "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ" : "ПРОВАЛЕНО: " + fail}`);
process.exit(fail ? 1 : 0);
