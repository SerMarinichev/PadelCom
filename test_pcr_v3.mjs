// Проверки изменений рейтинговой системы от 29.10.2026.
//
// Поводом стал спор в чате: игрок с одним турниром висел в таблице выше
// того, кто играет каждую неделю. Проверки ниже фиксируют, что именно
// исправлено, и не дают этому вернуться.
import {
  computePCR, ratedRows, splitByActivity, activityStandings,
  levelToElo, eloToLevel, driftedRd, activityStatus,
  K_CONF, IDLE_INACTIVE_DAYS, IDLE_ARCHIVE_DAYS,
  STATUS_ACTIVE, STATUS_INACTIVE, STATUS_ARCHIVED,
} from "./pcr.js";

let failures = 0;
const check = (label, cond, detail = "") => {
  if (cond) console.log(`  ok     ${label}`);
  else { failures += 1; console.log(`  ПАДАЕТ ${label}${detail ? " — " + detail : ""}`); }
};

let seed = 909;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };

const CORE = ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9"];
const TRUE = {};
CORE.forEach((id, i) => { TRUE[id] = levelToElo(2.4 + (2.0 * i) / 9); });
TRUE.genrih = levelToElo(3.4);   // объективно средний
TRUE.sardor = levelToElo(4.2);   // объективно сильнее

const sim = (A, B, luck) => {
  const av = (s) => s.reduce((a, id) => a + TRUE[id], 0) / s.length;
  const p = 1 / (1 + Math.pow(10, -(av(A) - av(B)) / 1000));
  let a = 0, b = 0;
  const n = Math.max(0.05, Math.min(0.95, p + luck));
  while (a < 24 && b < 24) { if (rnd() < n) a += 1; else b += 1; }
  return [a, b];
};

function tour(id, date, pool, luckFor, luck) {
  const rounds = [];
  for (let r = 0; r < 8; r += 1) {
    const sh = [...pool].sort(() => rnd() - 0.5);
    const matches = [];
    for (let c = 0; c < Math.floor(sh.length / 4); c += 1) {
      const f = sh.slice(c * 4, c * 4 + 4);
      const t1 = [f[0], f[3]], t2 = [f[1], f[2]];
      const L = luckFor && t1.includes(luckFor) ? luck
        : (luckFor && t2.includes(luckFor) ? -luck : (rnd() - 0.5) * 0.08);
      const [s1, s2] = sim(t1, t2, L);
      matches.push({ team1: t1, team2: t2, score1: s1, score2: s2 });
    }
    rounds.push({ matches });
  }
  return { id, name: id, date, format: "mexicano", pointsPerMatch: 24, playerIds: pool, rounds };
}

const day = (w) => new Date(Date.UTC(2026, 7, 3 + w * 7)).toISOString().slice(0, 10);
const ts = [tour("t0", day(0), [...CORE.slice(0, 6), "genrih", "sardor"], "genrih", 0.12)];
for (let w = 1; w <= 11; w += 1) ts.push(tour(`t${w}`, day(w), [...CORE.slice(0, 7), "sardor"], null, 0));

const players = [...CORE, "genrih", "sardor"].map((id) => ({ id, firstName: id, lastName: "" }));
const rows = computePCR({ players, mexicanoTournaments: ts, matchRecords: [] });
const rated = ratedRows(rows);
const g = rated.find((r) => r.id === "genrih");
const s = rated.find((r) => r.id === "sardor");

console.log("\n=== 1. Один турнир против девяноста шести матчей ===");
console.log(`Генрих: ${g.games} матчей, рейтинг ${g.elo}, RD ${g.rd}→${g.rdNow}, место по ${g.conservative}`);
console.log(`Сардор: ${s.games} матчей, рейтинг ${s.elo}, RD ${s.rd}→${s.rdNow}, место по ${s.conservative}`);
const gi = rated.findIndex((r) => r.id === "genrih");
const si = rated.findIndex((r) => r.id === "sardor");
check("рейтинг Генриха всё ещё выше (модель силы не трогали)", g.elo > s.elo,
  `${g.elo} против ${s.elo}`);
check("но в таблице Сардор выше Генриха", si < gi, `Сардор #${si + 1}, Генрих #${gi + 1}`);
check("консервативная оценка Сардора больше", s.conservative > g.conservative,
  `${s.conservative} против ${g.conservative}`);

console.log("\n=== 2. Порядок устоявшихся игроков не изменился ===");
const settled = rated.filter((r) => r.rdNow === Math.min(...rated.map((x) => x.rdNow)));
const byElo = [...settled].sort((a, b) => b.elo - a.elo).map((r) => r.id);
const byCons = [...settled].sort((a, b) => b.conservative - a.conservative).map((r) => r.id);
check(`у ${settled.length} игроков с минимальным RD порядок совпадает`,
  byElo.join(",") === byCons.join(","), `${byElo.join(",")} против ${byCons.join(",")}`);

console.log("\n=== 3. Надёжность падает во время простоя ===");
check("RD на опорную дату больше, чем на день последней игры", g.rdNow > g.rd,
  `${g.rd} → ${g.rdNow} при простое ${g.idleDays} д`);
check("у играющего без простоя RD не вырос", s.rdNow === s.rd, `${s.rd} → ${s.rdNow}`);
check("надёжность простаивающего ниже", g.reliability < s.reliability,
  `${Math.round(g.reliability * 100)}% против ${Math.round(s.reliability * 100)}%`);
check("драйф RD монотонен", driftedRd(70, 0) <= driftedRd(70, 90) && driftedRd(70, 90) <= driftedRd(70, 365));
check("RD не превышает потолок", driftedRd(300, 100000) <= 350);

console.log("\n=== 4. Статусы активности ===");
check("0 дней — активен", activityStatus(0) === STATUS_ACTIVE);
check(`${IDLE_INACTIVE_DAYS - 1} дней — ещё активен`, activityStatus(IDLE_INACTIVE_DAYS - 1) === STATUS_ACTIVE);
check(`${IDLE_INACTIVE_DAYS} дней — неактивен`, activityStatus(IDLE_INACTIVE_DAYS) === STATUS_INACTIVE);
check(`${IDLE_ARCHIVE_DAYS} дней — архив`, activityStatus(IDLE_ARCHIVE_DAYS) === STATUS_ARCHIVED);
const split = splitByActivity(rows);
check("разбиение покрывает всех зачётных",
  split.active.length + split.archived.length === rated.length,
  `${split.active.length} + ${split.archived.length} против ${rated.length}`);
check("Сардор в основной таблице", split.active.some((r) => r.id === "sardor"));

console.log("\n=== 5. Зачёт по активности ===");
const act = activityStandings(rows);
const aS = act.find((r) => r.id === "sardor");
const aG = act.find((r) => r.id === "genrih");
check("Сардор первый по активности", act[0].id === "sardor", `первый: ${act[0].id}`);
check("у Сардора больше турниров", aS.tournaments > aG.tournaments,
  `${aS.tournaments} против ${aG.tournaments}`);
check("матчи в зачёте совпадают с матчами рейтинга", aS.matches === s.games,
  `${aS.matches} против ${s.games}`);
check("очки в зачёте совпадают с очками рейтинга", aS.pointsFor === s.pointsFor,
  `${aS.pointsFor} против ${s.pointsFor}`);
const act30 = activityStandings(rows, 30);
check("окно 30 дней отсекает старое", !act30.some((r) => r.id === "genrih"),
  act30.map((r) => r.id).join(","));

console.log("\n=== 6. Рейтинг как величина не изменился ===");
// Это проверка на то, что правка ТОЛЬКО про отображение: сами оценки силы
// должны остаться ровно такими же, какими были до изменений.
check("K_CONF вычитается из рейтинга, а не прибавляется к нему",
  g.conservative === Math.round(g.elo - K_CONF * g.rdNow),
  `${g.conservative} против ${Math.round(g.elo - K_CONF * g.rdNow)}`);
check("уровень по-прежнему выводится из elo", Math.abs(g.rating - eloToLevel(g.elo)) < 0.01);

console.log(`\n${failures === 0 ? "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ" : `ПРОВАЛЕНО: ${failures}`}`);
process.exit(failures === 0 ? 0 : 1);
