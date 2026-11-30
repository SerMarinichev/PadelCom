// ---------------------------------------------------------------------------
// Классическое расписание Американо
// ---------------------------------------------------------------------------
// Расписание строится ЦЕЛИКОМ при создании турнира и дальше не пересобирается.
// Это и есть отличие от Мексикано: там каждый следующий раунд зависит от
// таблицы, здесь сетка известна заранее и результаты на неё не влияют.
//
// Гарантия, ради которой всё и делается:
//   каждый играет В ПАРЕ с каждым ровно один раз;
//   при полной дистанции (n-1 раундов) каждый играет ПРОТИВ каждого дважды.
//
// Первое достигается круговым методом (1-факторизация полного графа K_n) —
// тем же, которым разводят туры в шахматных и футбольных круговых турнирах.
// Второе — подбором того, какие пары встречаются между собой внутри раунда.
//
// Почему прежняя жеребьёвка повторяла пары: она строила КАЖДЫЙ раунд отдельно,
// жадно, не зная будущих. Ранние раунды разбирали «дешёвые» сочетания, а к
// концу оставались только повторы. Расписание, построенное сразу целиком,
// этой проблемы не имеет по устройству.

// --- круговой метод --------------------------------------------------------
// Игроки садятся в круг, один неподвижен, остальные сдвигаются на одну позицию
// каждый раунд. За n-1 раундов каждый побывает в паре с каждым ровно раз.
// Нечётное n дополняется фиктивным игроком: кто попал с ним в пару — отдыхает.
export function partnerRounds(ids) {
  const list = [...ids];
  const bye = list.length % 2 === 1 ? "__bye__" : null;
  if (bye) list.push(bye);
  const n = list.length;
  const fixed = list[0];
  let others = list.slice(1);
  const rounds = [];
  for (let r = 0; r < n - 1; r += 1) {
    const pairs = [[fixed, others[0]]];
    for (let i = 1; i < n / 2; i += 1) pairs.push([others[i], others[n - 1 - i]]);
    rounds.push(pairs.filter(([a, b]) => a !== bye && b !== bye));
    others = [others[others.length - 1], ...others.slice(0, -1)];
  }
  return rounds;
}

// --- разбиение пар раунда на матчи -----------------------------------------
// Пары уже определены. Остаётся решить, кто против кого играет — от этого
// зависит, сколько раз игроки встретятся соперниками. Перебираем все
// совершенные паросочетания на списке пар и берём то, где меньше повторов.
// Для 8 пар (16 игроков на 4 кортах) вариантов 105 — перебор мгновенный.
// Дальше включается ограничение по времени и работает жадный проход.
const PERFECT_MATCHING_LIMIT = 10;   // пар в раунде, до скольких идёт полный перебор

function opponentCost(teamA, teamB, seen) {
  let cost = 0;
  teamA.forEach((x) => teamB.forEach((y) => {
    const k = x < y ? `${x}|${y}` : `${y}|${x}`;
    const c = seen[k] || 0;
    // Квадрат: третья встреча хуже, чем две вторые у разных пар.
    cost += (c + 1) * (c + 1) - c * c;
  }));
  return cost;
}

function bestPairing(teams, seen, courts) {
  const usable = Math.min(courts, Math.floor(teams.length / 2));
  if (usable <= 0) return { matches: [], benched: teams };

  if (teams.length <= PERFECT_MATCHING_LIMIT * 2) {
    let best = null, bestCost = Infinity;
    const walk = (left, acc, cost) => {
      if (cost >= bestCost) return;                 // отсечение
      if (acc.length === usable) {
        if (cost < bestCost) { bestCost = cost; best = { matches: [...acc], benched: left }; }
        return;
      }
      if (!left.length) return;
      const [head, ...rest] = left;
      for (let i = 0; i < rest.length; i += 1) {
        const partner = rest[i];
        const remain = rest.filter((_, j) => j !== i);
        walk(remain, [...acc, [head, partner]], cost + opponentCost(head, partner, seen));
      }
      // head может и отдохнуть, если кортов меньше, чем пар
      if (left.length - 1 >= (usable - acc.length) * 2) walk(rest, acc, cost);
    };
    walk(teams, [], 0);
    if (best) return best;
  }

  // Жадный проход для больших раундов.
  const left = [...teams];
  const matches = [];
  while (matches.length < usable && left.length >= 2) {
    const a = left.shift();
    let bi = 0, bc = Infinity;
    left.forEach((b, i) => { const c = opponentCost(a, b, seen); if (c < bc) { bc = c; bi = i; } });
    matches.push([a, left[bi]]);
    left.splice(bi, 1);
  }
  return { matches, benched: left };
}

// --- вист-турнир -----------------------------------------------------------
// Круговой метод гарантирует партнёрства, но не распределяет соперников: кто-то
// встречается четырежды, кто-то единожды. Классическое решение для числа
// игроков, кратного четырём, — вист-турнир, где «каждый с каждым в паре один
// раз и против каждого дважды» является самим определением схемы.
//
// Строится циклически: игроки сидят по кругу (Z_{n-1}), один неподвижен
// (обозначен INF), каждый следующий раунд — сдвиг круга на единицу. Достаточно
// подобрать ОДИН базовый раунд; условие на него формулируется через разности
// номеров, поэтому проверять 15 раундов целиком не нужно:
//
//   разности внутри пар        — все различны, покрывают 1..(n-2)/2;
//   разности между соперниками — каждая из 1..(n-2)/2 ровно дважды.
//
// Подбор идёт перебором с отсечением и ограничен бюджетом шагов: если за него
// не уложились, вызывающий откатывается на круговой метод.
const WHIST_NODE_BUDGET = 400000;
const INF = "∞";

export function whistBaseRound(n) {
  if (n < 8 || n % 4 !== 0) return null;
  const m = n / 4;                       // игр в раунде
  const mod = n - 1;                     // размер круга
  const half = (n - 2) / 2;              // сколько различных разностей
  const D = (a, b) => Math.min((a - b + mod) % mod, (b - a + mod) % mod);

  let nodes = 0, found = null;

  const rec = (games, left, pdiff, odiff) => {
    if (found || nodes++ > WHIST_NODE_BUDGET) return;
    if (!left.size) {
      if (pdiff.size === half) {
        for (let k = 1; k <= half; k += 1) if ((odiff[k] || 0) !== 2) return;
        found = [...games];
      }
      return;
    }
    const pool = [...left].sort((a, b) => a - b);
    const anchor = pool[0];              // фиксируем наименьший: срезает перестановки игр
    const rest = pool.slice(1);
    for (let i = 0; i < rest.length && !found; i += 1) {
      for (let j = i + 1; j < rest.length && !found; j += 1) {
        for (let k = j + 1; k < rest.length && !found; k += 1) {
          const quad = [anchor, rest[i], rest[j], rest[k]];
          // три способа разбить четвёрку на пары
          for (const [w, y, x, z] of [
            [quad[0], quad[2], quad[1], quad[3]],
            [quad[0], quad[1], quad[2], quad[3]],
            [quad[0], quad[3], quad[1], quad[2]],
          ]) {
            if (found) break;
            const p1 = D(w, y), p2 = D(x, z);
            if (p1 === p2 || pdiff.has(p1) || pdiff.has(p2)) continue;
            const od = [D(w, x), D(w, z), D(y, x), D(y, z)];
            const next = { ...odiff };
            let bad = false;
            for (const d of od) { next[d] = (next[d] || 0) + 1; if (next[d] > 2) { bad = true; break; } }
            if (bad) continue;
            const remain = new Set(left);
            quad.forEach((v) => remain.delete(v));
            rec([...games, [w, x, y, z]], remain, new Set([...pdiff, p1, p2]), next);
          }
        }
      }
    }
  };

  // Игра с неподвижным игроком: (INF, p, q, r) — партнёры INF+q и p+r.
  const all = Array.from({ length: mod }, (_, i) => i);
  for (let a = 0; a < mod && !found; a += 1) {
    for (let b = a + 1; b < mod && !found; b += 1) {
      for (let c = b + 1; c < mod && !found; c += 1) {
        for (const q of [a, b, c]) {
          if (found) break;
          const [p, r] = [a, b, c].filter((v) => v !== q);
          const od = {};
          od[D(q, p)] = 1;
          od[D(q, r)] = (od[D(q, r)] || 0) + 1;
          if (Object.values(od).some((v) => v > 2)) continue;
          const remain = new Set(all);
          [a, b, c].forEach((v) => remain.delete(v));
          rec([[INF, p, q, r]], remain, new Set([D(p, r)]), od);
        }
      }
    }
  }
  return found && found.length === m ? found : null;
}

// Разворачивает базовый раунд в полное расписание и подставляет настоящие id.
function whistSchedule(ids) {
  const n = ids.length;
  const base = whistBaseRound(n);
  if (!base) return null;
  const mod = n - 1;
  const name = (v, shift) => (v === INF ? ids[mod] : ids[(v + shift) % mod]);
  const rounds = [];
  for (let s = 0; s < mod; s += 1) {
    rounds.push({
      matches: base.map(([w, x, y, z], i) => ({
        court: i + 1,
        team1: [name(w, s), name(y, s)],
        team2: [name(x, s), name(z, s)],
        score1: null, score2: null,
      })),
      sitting: [],
    });
  }
  return rounds;
}

// --- сборка расписания -----------------------------------------------------
// courts ограничивает число матчей в раунде. Если пар больше, чем кортов,
// лишние отдыхают — очередь отдыха выравнивается по числу уже пропущенных
// раундов, чтобы никто не сидел чаще других.
export function buildAmericanoSchedule(playerIds, courts = 1, targetRounds = null) {
  const ids = [...new Set((playerIds || []).filter(Boolean))];
  if (ids.length < 4) return { rounds: [], full: 0, warning: "нужно минимум 4 игрока" };

  // Когда игроков кратно четырём и кортов хватает на всех, пробуем вист:
  // он даёт не только партнёрства без повторов, но и ровное распределение
  // соперников. Не вышло — работает круговой метод.
  if (ids.length % 4 === 0 && courts >= ids.length / 4) {
    const w = whistSchedule(ids);
    if (w) {
      const take = targetRounds && targetRounds > 0 ? Math.min(targetRounds, w.length) : w.length;
      return { rounds: w.slice(0, take), full: w.length, generated: true, method: "whist" };
    }
  }

  const seatRounds = partnerRounds(ids);
  const seen = {};                   // счётчик встреч соперниками
  const sitCount = {};               // сколько раз игрок отдыхал
  ids.forEach((id) => { sitCount[id] = 0; });

  const rounds = [];
  seatRounds.forEach((pairs) => {
    // Пары, где игрок отдыхал чаще, ставим первыми: они получат корт раньше.
    const ordered = [...pairs].sort((p, q) => {
      const sp = sitCount[p[0]] + sitCount[p[1]];
      const sq = sitCount[q[0]] + sitCount[q[1]];
      return sq - sp;
    });
    const { matches, benched } = bestPairing(ordered, seen, courts);

    matches.forEach(([a, b]) => {
      a.forEach((x) => b.forEach((y) => {
        const k = x < y ? `${x}|${y}` : `${y}|${x}`;
        seen[k] = (seen[k] || 0) + 1;
      }));
    });
    const sitting = benched.flat();
    sitting.forEach((id) => { sitCount[id] += 1; });

    rounds.push({
      matches: matches.map(([a, b], i) => ({
        court: i + 1, team1: [...a], team2: [...b], score1: null, score2: null,
      })),
      sitting,
    });
  });

  const full = rounds.length;
  const take = targetRounds && targetRounds > 0 ? Math.min(targetRounds, full) : full;
  return { rounds: rounds.slice(0, take), full, generated: true, method: "circle" };
}

// --- отчёт о качестве расписания -------------------------------------------
// Возвращает то, что можно показать организатору до начала турнира, а тестам —
// проверить. Все числа считаются из самого расписания, а не декларируются.
export function scheduleReport(rounds, playerIds) {
  const ids = [...new Set((playerIds || []).filter(Boolean))];
  const partner = {}, opponent = {}, played = {}, sat = {};
  ids.forEach((id) => { played[id] = 0; sat[id] = 0; });
  const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  (rounds || []).forEach((r) => {
    (r.sitting || []).forEach((id) => { if (sat[id] !== undefined) sat[id] += 1; });
    (r.matches || []).forEach((m) => {
      const t1 = m.team1 || [], t2 = m.team2 || [];
      [t1, t2].forEach((t) => {
        if (t.length === 2) partner[key(t[0], t[1])] = (partner[key(t[0], t[1])] || 0) + 1;
        t.forEach((id) => { if (played[id] !== undefined) played[id] += 1; });
      });
      t1.forEach((x) => t2.forEach((y) => { opponent[key(x, y)] = (opponent[key(x, y)] || 0) + 1; }));
    });
  });

  const pv = Object.values(partner), ov = Object.values(opponent);
  const playedVals = Object.values(played), satVals = Object.values(sat);
  return {
    rounds: (rounds || []).length,
    partnerPairs: pv.length,
    partnerRepeats: pv.reduce((s, v) => s + (v - 1), 0),
    partnerMax: pv.length ? Math.max(...pv) : 0,
    opponentPairs: ov.length,
    opponentMin: ov.length ? Math.min(...ov) : 0,
    opponentMax: ov.length ? Math.max(...ov) : 0,
    possiblePairs: (ids.length * (ids.length - 1)) / 2,
    matchesMin: playedVals.length ? Math.min(...playedVals) : 0,
    matchesMax: playedVals.length ? Math.max(...playedVals) : 0,
    sitMin: satVals.length ? Math.min(...satVals) : 0,
    sitMax: satVals.length ? Math.max(...satVals) : 0,
  };
}
