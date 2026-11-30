// ============================================================================
// Tournament engine — shared by Mexicano and Americano
// ============================================================================
// Both formats play in pairs and score individually: whatever your pair scores
// in a round is added to your own total. Both follow the classic rules of the
// format, without local variations:
//
//   Mexicano  — round 1 is a draw, every round after is seeded from the live
//               standings (ranks 1-4 to court 1, 5-8 to court 2, …) and paired
//               1+4 against 2+3 (or 1+3 against 2+4) inside each court.
//   Americano — the score is ignored; a fixed schedule in which everyone
//               partners everyone exactly once and meets everyone exactly twice.
//
// In both, rest is shared out strictly evenly, and players can withdraw or join
// mid-tournament without corrupting the schedule or the table.

export const FORMATS = { MEXICANO: "mexicano", AMERICANO: "americano" };

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// ---------------------------------------------------------------------------
// Who is still in
// ---------------------------------------------------------------------------
// A withdrawal (injury, had to leave) takes a player out of all future rounds
// but keeps every point they already earned — they stay in the table with the
// games they actually played.
// Базовый уровень пропусков для игрока, вступающего в турнир прямо сейчас:
// среднее по тем, кто уже в игре. Вызывается в момент добавления, результат
// сохраняется в записи о вступлении.
export function joinBaselineSitOuts(tournament) {
  const history = buildHistory(tournament);
  const active = activePlayerIds(tournament);
  if (!active.length || !(tournament.rounds || []).length) return 0;
  const total = active.reduce((sum, id) => sum + (history.sitOuts[id] || 0), 0);
  return Math.round(total / active.length);
}

export function activePlayerIds(tournament) {
  const out = new Set((tournament.withdrawals || []).map((w) => w.playerId));
  return (tournament.playerIds || []).filter((id) => !out.has(id));
}

// ---------------------------------------------------------------------------
// History: who has already played with and against whom
// ---------------------------------------------------------------------------
export function buildHistory(tournament) {
  const partner = {};   // pairKey -> times they were partners
  const opponent = {};  // pairKey -> times they faced each other
  const sitOuts = {};   // playerId -> rounds sat out
  const lastSat = {};   // playerId -> index of the last round they sat out
  const played = {};    // playerId -> rounds actually on court

  (tournament.playerIds || []).forEach((id) => { sitOuts[id] = 0; played[id] = 0; lastSat[id] = -1; });

  // Игрок, добавленный по ходу турнира, не участвовал в прошедших раундах и
  // потому имеет ноль пропусков. Само по себе это отправило бы его отдыхать
  // первым же раундом: selectSitters сажает тех, у кого пропусков меньше всего.
  // Поэтому ему засчитывается базовый уровень — средний по тем, кто уже играл
  // на момент его вступления. Он встаёт в середину очереди на отдых: ни сразу
  // на скамейку, ни с правом играть без перерыва, пока остальные догоняют.
  // Базовый уровень фиксируется при добавлении и дальше не пересчитывается,
  // иначе очередь менялась бы задним числом с каждым новым раундом.
  (tournament.joins || []).forEach((j) => {
    if (j && j.playerId && sitOuts[j.playerId] !== undefined && Number.isFinite(Number(j.baselineSitOuts))) {
      sitOuts[j.playerId] = Number(j.baselineSitOuts);
    }
  });

  (tournament.rounds || []).forEach((round, ri) => {
    (round.sitting || []).forEach((id) => {
      if (sitOuts[id] === undefined) return;
      sitOuts[id]++;
      lastSat[id] = ri;
    });
    (round.matches || []).forEach((m) => {
      const t1 = m.team1 || [], t2 = m.team2 || [];
      [...t1, ...t2].forEach((id) => { if (played[id] !== undefined) played[id]++; });
      if (t1.length === 2) partner[pairKey(t1[0], t1[1])] = (partner[pairKey(t1[0], t1[1])] || 0) + 1;
      if (t2.length === 2) partner[pairKey(t2[0], t2[1])] = (partner[pairKey(t2[0], t2[1])] || 0) + 1;
      t1.forEach((a) => t2.forEach((b) => { opponent[pairKey(a, b)] = (opponent[pairKey(a, b)] || 0) + 1; }));
    });
  });

  return { partner, opponent, sitOuts, lastSat, played };
}

// ---------------------------------------------------------------------------
// How many can be on court, and who rests
// ---------------------------------------------------------------------------
export function playingCount(totalPlayers, courts) {
  return Math.min(Math.floor(totalPlayers / 4) * 4, courts * 4);
}

// Rest is allocated strictly, not approximately. Everyone with the fewest
// sit-outs so far is a candidate to sit next; ties go to whoever sat longest
// ago. Crucially the score is never consulted — letting points influence rest
// is what makes leaders quietly skip their turn and produces the 1-vs-3 spread
// that a naive implementation ends up with over a long tournament.
export function selectSitters(active, history, courts) {
  const n = active.length;
  const toPlay = playingCount(n, courts);
  const need = n - toPlay;
  if (need <= 0) return [];
  const ranked = [...active].sort((a, b) => {
    const sa = history.sitOuts[a] || 0, sb = history.sitOuts[b] || 0;
    if (sa !== sb) return sa - sb;                         // fewest rests sits next
    const la = history.lastSat[a] ?? -1, lb = history.lastSat[b] ?? -1;
    if (la !== lb) return la - lb;                         // longest since last rest
    return String(a).localeCompare(String(b));             // stable, reproducible
  });
  return ranked.slice(0, need);
}

// ---------------------------------------------------------------------------
// Pairing within a group of four
// ---------------------------------------------------------------------------
// The four are ordered by seed: g[0] is seed 1 on that court, g[1] seed 2 and
// so on. Recording the seeds on the match lets the round show which seed each
// player was.
function splitsOfFour(g) {
  const [r1, r2, r3, r4] = g;
  return [
    { team1: [r1, r4], team2: [r2, r3], seeds1: [1, 4], seeds2: [2, 3], scheme: "1+4" },
    { team1: [r1, r3], team2: [r2, r4], seeds1: [1, 3], seeds2: [2, 4], scheme: "1+3" },
  ];
}

// ---------------------------------------------------------------------------
// Mexicano round — the classic rule, nothing else
// ---------------------------------------------------------------------------
// Round 1 is a draw. Every round after is seeded from the live table: ranks
// 1-4 play court 1, 5-8 court 2, and so on, and inside each court the pairs are
// formed by the configured scheme — 1+4 against 2+3 (default) or 1+3 against
// 2+4. The table order is the one players see: points, then point difference,
// then wins. Ratings, repeat avoidance or swaps between courts never override
// that, so every pairing can be explained from the table alone. Rest is shared
// strictly evenly (selectSitters) and never depends on the score.
function buildMexicanoRound(active, standings, history, courts, seeding, roundIndex) {
  const sitters = selectSitters(active, history, courts);
  const sitSet = new Set(sitters);
  const playing = active.filter((id) => !sitSet.has(id));

  let ranked;
  if (roundIndex === 0) {
    ranked = [...playing];
    for (let i = ranked.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ranked[i], ranked[j]] = [ranked[j], ranked[i]];
    }
  } else {
    const s = (id) => standings[id] || {};
    ranked = [...playing].sort((a, b) => {
      const pa = s(a).points || 0, pb = s(b).points || 0;
      if (pa !== pb) return pb - pa;
      const da = pa - (s(a).conceded || 0), db = pb - (s(b).conceded || 0);
      if (da !== db) return db - da;
      const wa = s(a).wins || 0, wb = s(b).wins || 0;
      if (wa !== wb) return wb - wa;
      return String(a).localeCompare(String(b));
    });
  }

  const scheme = seeding === "1+3" ? "1+3" : "1+4";
  const matches = [];
  for (let i = 0; i + 3 < ranked.length; i += 4) {
    const split = splitsOfFour(ranked.slice(i, i + 4)).find((o) => o.scheme === scheme);
    matches.push({
      court: matches.length + 1,
      team1: split.team1, team2: split.team2,
      seeds1: split.seeds1, seeds2: split.seeds2, scheme: split.scheme,
      score1: null, score2: null,
    });
  }
  return { matches, sitting: sitters };
}

// ---------------------------------------------------------------------------
// Americano — the classic schedule
// ---------------------------------------------------------------------------
// The rule of the format: over the full schedule every player partners every
// other player exactly once and plays against every other player exactly
// twice. Such a schedule is a whist tournament design; it exists whenever the
// player count leaves remainder 0 or 1 when divided by 4 (4, 5, 8, 9, 12, …).
// It cannot be found round by round — early rounds use up the combinations the
// late rounds need — so the whole schedule is fixed up front from a proven
// table and the rounds are played in order. The score is never consulted.
//
//   • N = 4k or 4k+1 — exact classic schedule from the table below. With 4k+1
//     players exactly one rests each round and everyone rests exactly once.
//   • N = 4k+3 — the classic rule is impossible. The schedule for N+1 is used
//     with one seat left empty: partners never repeat, no opponent is met more
//     than twice, everyone rests the same number of times.
//   • N = 4k+2, or fewer courts than the design needs — same guarantees where
//     they are achievable, found by a deterministic search over the whole
//     schedule (never round by round).
//   • A withdrawal, a late entry or a manually changed round breaks the fixed
//     table; from then on the remaining rounds are re-planned as a whole with
//     the history so far, under the same rules.
//
// Tables: Z-cyclic whist designs. For N = 4k the points are 0..N-2 plus a fixed
// point (-1) and round r adds r to every other point mod N-1; for N = 4k+1 the
// points are 0..N-1 mod N and point 0 rests in the base round. WHIST_9 is the
// full design for nine players over Z3×Z3 (no cyclic one exists). Every table
// is checked by the tests: each pair partners once and meets twice.
const CYCLIC_WHIST = {
  4: [[[-1,1],[0,2]]],
  5: [[[3,2],[1,4]]],
  8: [[[-1,2],[4,5]],[[1,6],[0,3]]],
  12: [[[-1,3],[5,6]],[[8,10],[0,4]],[[9,1],[2,7]]],
  13: [[[2,9],[10,11]],[[6,1],[4,7]],[[3,5],[8,12]]],
  16: [[[-1,5],[13,14]],[[1,8],[4,6]],[[10,0],[9,12]],[[11,2],[3,7]]],
  17: [[[11,10],[5,14]],[[15,12],[6,13]],[[2,7],[3,9]],[[4,8],[1,16]]],
  20: [[[-1,6],[8,12]],[[9,15],[4,16]],[[11,0],[2,18]],[[14,13],[5,10]],[[3,1],[7,17]]],
  21: [[[11,20],[9,13]],[[19,12],[4,7]],[[17,1],[2,8]],[[15,14],[10,18]],[[3,5],[6,16]]],
  24: [[[-1,11],[12,18]],[[22,7],[13,16]],[[19,3],[0,21]],[[4,17],[2,14]],[[15,6],[5,10]],[[20,1],[8,9]]],
  25: [[[18,6],[15,22]],[[13,4],[11,14]],[[23,17],[9,10]],[[3,24],[5,20]],[[7,2],[1,12]],[[16,8],[19,21]]],
  28: [[[-1,0],[4,22]],[[18,14],[8,25]],[[3,5],[13,19]],[[21,20],[16,23]],[[2,17],[10,26]],[[1,6],[7,15]],[[11,24],[9,12]]],
};
const WHIST_9 = [[[[1,2],[3,6]],[[4,8],[5,7]]],[[[2,0],[4,7]],[[5,6],[3,8]]],[[[0,1],[5,8]],[[3,7],[4,6]]],[[[4,5],[6,0]],[[7,2],[8,1]]],[[[5,3],[7,1]],[[8,0],[6,2]]],[[[3,4],[8,2]],[[6,1],[7,0]]],[[[7,8],[0,3]],[[1,5],[2,4]]],[[[8,6],[1,4]],[[2,3],[0,5]]],[[[6,7],[2,5]],[[0,4],[1,3]]]];

// Schedules for counts where the classic rule is impossible (N = 4k+2, and
// 4k+3 where no N+1 table keeps rest strict), on the full number of courts.
// Found offline by the search below run long; each is checked by the tests:
// partners never repeat, no opponent more than twice, rest strict and level.
// Key "players:courts"; rounds separated by ",", four base-36 digits per match.
const REDUCED = {
  "6:1": "4210,5423,5031,5312,3402,4015",
  "7:1": "3541,6024,6150,3256,3401,3126,2504",
  "10:2": "72591463,80241675,15483096,39587120,07389264",
  "14:3": "a81730dc4965,370152bc84a9,54132a6dc7b9,7d463c820a5b,3b967021c8d4,6b810c4a95d2,29a1d3b78650",
  "15:3": "6a08592d374b,5e9acd84103b,ae237cd58196,0b4ec12a6793,d0b5614c78e2,7e5c028d94ba,3815e94d7260,9c0362be7da1,6b5ace914382,05417bc8ad63",
  "18:4": "7gca836d9efb2054,059h8ba137e6dgf4,8f0h12695bcde74g,eg2857b3c1fh06da,40b62c31aehd598g,7f23d01gah9486cb,9f64157a2e0c3ghb,a4c379edf28h61g5,09c7a5fe2hdb8134",
  "22:5": "a4g3d7li82c9f5j10ehb,i9cgef4da7jb8k065lh3,40a2jkcl38ei1bd67fgh,03ijg142b85kacl7h69d,agkh627j1l0ic8f3954e,baci3k9h8gdj017e6f25,jge1hi64bl9f530kd872,d5a9h4jclg682ekibf13,l2e5g6c0a189bd4jfki7,l84bk9jfah12e376dc05,0794g23ld1kc5hibfae6",
  "26:6": "g2ed6p7hjflbn814ck9035ia,bf1572gmd8l6j3kocip4han0,dac8enimol45h07f9j136b2k,clbig6omh9ejp2k875n13fd4,b0dm4oh21gkna6fpcj8e7l93,0pj4ilm27ko59cfnb3ghea1d,ke786fijgb9po2a0h4m5l3c1,7mpj48g95hc2anbki1od6e03,jhag58m3n92de1460lpi7ocf,a467l5ged9pobh8imck1f0n3,06g57nl8faem9khi23pcdbjo,fekp98506onliga173b24mjd,20b1dlkh94amfi8g6j5cnoep",
  "27:6": "3f24n0cgbmjphia9odk617e5,d064eiqo8n3j7bh952clgma1,pq30j1ch6bkf78imeld94o5a,9b538k2p6ehjgaqd4fmlno0i,mc6doh4l0fjn3qb8e1igp72k,49pe6qn783ck5h2gaifl0bd1,q2ajo9m37cfpk0h186nledg5,4mkq9lc2bpoinaejf78g5163,5ikmofhqb2g04d81cna79plj,4cqbp36ahg8md5j7e0lin91o,b30l8jgopc4hn62e59akd71f,37mjdcinl6kgfq5opah0281b,5698qlm7fi3h1koacbeg2dp4,f21ck90ql7abhd3o45jinepm,5qhpal61gjkimnb48f9e72o0,md2il1qjn4g9p6fb3kec58a0,dnlh4kfj26iq39g7me08cabo,pog1ef203nk5cjmh76849qid",
};
function decodeRounds(code, c) {
  return code.split(",").map((r) => {
    const v = [...r].map((ch) => parseInt(ch, 36)), ms = [];
    for (let m = 0; m < c; m++) ms.push([[v[m * 4], v[m * 4 + 1]], [v[m * 4 + 2], v[m * 4 + 3]]]);
    return ms;
  });
}

function whistRounds(n) {
  if (n === 9) return WHIST_9.map((r) => r.map(([t1, t2]) => [[...t1], [...t2]]));
  const base = CYCLIC_WHIST[n];
  if (!base) return null;
  const m = n % 4 === 0 ? n - 1 : n;
  const rounds = [];
  for (let r = 0; r < m; r++) {
    const s = (x) => (x === -1 ? m : (x + r) % m);
    rounds.push(base.map(([t1, t2]) => [[s(t1[0]), s(t1[1])], [s(t2[0]), s(t2[1])]]));
  }
  return rounds;
}

// Deterministic randomness: the same tournament must produce the same schedule
// in the browser, on the PadelCom server and in YURGO SPORT.
function hashString(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffleWith(arr, rand) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Fewer courts than the design has tables: the design's matches are kept as
// they are (so the rule still holds exactly) and dealt into rounds of `c`
// matches. Each round must be played by the players with the fewest games so
// far — the strict rest rule — so the deal is a small search, not a greedy
// pass. If no strict deal is found within the budget, the closest greedy deal
// is used: the rule on partners and opponents is never traded for it.
function packMatches(natural, n, c) {
  const all = natural.flat();
  const players = all.map((m) => [...m[0], ...m[1]]);
  const byPlayer = Array.from({ length: n }, () => []);
  players.forEach((ps, i) => ps.forEach((p) => byPlayer[p].push(i)));

  // Deal the matches `ids` into `need` rounds of `c` (the last may be short
  // when `final`), the players with fewest games always on court first.
  // `games` is updated in place on success. Returns the rounds or null.
  const deal = (ids, games, need, final, strict, rand, budgetLimit) => {
    const rank = rand ? shuffleWith([...ids], rand) : [...ids];
    const pos = new Map(rank.map((m, i) => [m, i]));
    const inSet = new Set(ids);
    const lists = byPlayer.map((l) => l.filter((m) => inSet.has(m)).sort((x, y) => pos.get(x) - pos.get(y)));
    const used = new Set(), rounds = [];
    let left = ids.length, budget = budgetLimit;
    const dealRound = () => {
      if (rounds.length === need) return true;
      if (--budget < 0) return false;
      const k = final && rounds.length === need - 1 ? left : Math.min(c, left);
      if (k <= 0) return false;
      const sorted = [...games].sort((x, y) => x - y);
      const g = strict ? sorted[4 * k - 1] : Infinity;
      const taken = new Set(), pick = [];
      const choose = (from) => {
        if (pick.length === k) {
          if (strict) for (let p = 0; p < n; p++) if (games[p] < g && !taken.has(p)) return false;
          pick.forEach((m) => { used.add(m); players[m].forEach((p) => games[p]++); });
          left -= k; rounds.push(pick.map((m) => all[m]));
          if (dealRound()) return true;
          rounds.pop(); left += k;
          pick.forEach((m) => { used.delete(m); players[m].forEach((p) => games[p]--); });
          return false;
        }
        if (budget < 0) return false;
        let must = -1;
        if (strict) for (let p = 0; p < n; p++) if (games[p] < g && !taken.has(p)) { must = p; break; }
        let cands = must >= 0 ? lists[must] : rank.slice(from);
        if (!strict) {
          const load = (m) => players[m].reduce((t, p) => t + games[p], 0);
          cands = cands.filter((m) => !used.has(m)).sort((x, y) => load(x) - load(y) || pos.get(x) - pos.get(y));
        }
        for (const m of cands) {
          if (used.has(m) || (strict && must < 0 && pos.get(m) < from)) continue;
          const ps = players[m];
          if (ps.some((p) => taken.has(p) || games[p] > g)) continue;
          budget--;
          ps.forEach((p) => taken.add(p)); pick.push(m);
          const ok = choose(must >= 0 || !strict ? from : pos.get(m) + 1);
          pick.pop(); ps.forEach((p) => taken.delete(p));
          if (ok) return true;
          if (budget < 0) return false;
        }
        return false;
      };
      return choose(0);
    };
    if (!dealRound()) return null;
    return { rounds, rest: ids.filter((m) => !used.has(m)) };
  };

  // 1. Block by block. A rest cycle (everyone rests equally) spans `L` rounds
  //    and uses `B` rounds of the design; dealing one block at a time keeps the
  //    search small. Matches that do not fit a block move on to the next.
  {
    const s = n - 4 * c;
    const gcd = (x, y) => (y === 0 ? x : gcd(y, x % y));
    const L = s ? n / gcd(n, s) : 1;
    const B = Math.max(1, Math.round((L * c) / natural[0].length));
    const games = new Array(n).fill(0), rounds = [];
    let carry = [], next = 0, ok = true;
    let id = 0;
    const idsOf = natural.map((r) => r.map(() => id++));
    const pending = natural.map((_, i) => i);
    while (ok && (pending.length || carry.length)) {
      const take = Math.min(B, pending.length);
      const final = take === pending.length;
      let res = null, chosen = null;
      // The next design rounds in order first; if they cannot be dealt
      // strictly, other choices of design rounds for this block.
      for (let attempt = 0; attempt < 24 && !res; attempt++) {
        const rand = attempt ? seededRandom(hashString(`blk:${n}:${c}:${pending.length}:${attempt}`)) : null;
        chosen = final ? [...pending] : (attempt < 2 ? pending.slice(0, take) : shuffleWith([...pending], rand).slice(0, take));
        const block = [...carry, ...chosen.flatMap((r) => idsOf[r])];
        const need = final ? Math.ceil(block.length / c) : Math.floor(block.length / c);
        const g = [...games];
        res = deal(block, g, need, final, true, attempt % 2 ? rand : null, 8000);
        if (res) games.splice(0, n, ...g);
        if (final && attempt >= 3) break;
      }
      if (!res) ok = false;
      else {
        rounds.push(...res.rounds); carry = res.rest;
        chosen.forEach((r) => pending.splice(pending.indexOf(r), 1));
      }
    }
    if (ok) return rounds;
  }

  // 2. Whole design at once: strict deals, then one that keeps every round full.
  const ids = [...all.keys()], need = Math.ceil(all.length / c);
  for (let attempt = 0; attempt < 8; attempt++) {
    const strict = attempt < 6;
    const res = deal(ids, new Array(n).fill(0), need, true, strict,
      attempt ? seededRandom(hashString(`deal:${n}:${c}:${attempt}`)) : null, 60000);
    if (res) return res.rounds;
  }

  // 3. Greedy deal, players behind on games first.
  const left = all.map((m, i) => ({ m, players: players[i] }));
  const games = new Array(n).fill(0), rounds = [];
  while (left.length) {
    left.sort((x, y) => x.players.reduce((t, p) => t + games[p], 0) - y.players.reduce((t, p) => t + games[p], 0));
    const usedP = new Set(), pick = [];
    for (let k = 0; k < left.length && pick.length < c; k++) {
      if (left[k].players.some((p) => usedP.has(p))) continue;
      left[k].players.forEach((p) => usedP.add(p)); pick.push(k);
    }
    const chosen = pick.map((k) => left[k]);
    for (let k = pick.length - 1; k >= 0; k--) left.splice(pick[k], 1);
    chosen.forEach((x) => x.players.forEach((p) => games[p]++));
    rounds.push(chosen.map((x) => x.m));
  }
  return rounds;
}

// The rounds of a fixed design can be played in any order; the order is chosen
// so that rest follows the strict rule — whoever has rested least sits next —
// at every point of the tournament, not only at the end.
function restFairAt(sitsBefore, sitting, n) {
  if (!sitting.length) return true;
  const out = new Set(sitting);
  let maxSit = -Infinity, minPlay = Infinity;
  for (let p = 0; p < n; p++) {
    if (out.has(p)) maxSit = Math.max(maxSit, sitsBefore[p]);
    else minPlay = Math.min(minPlay, sitsBefore[p]);
  }
  return maxSit <= minPlay;
}
function sittersOf(round, n) {
  const on = new Set(round.flatMap(([t1, t2]) => [...t1, ...t2]));
  return [...Array(n).keys()].filter((p) => !on.has(p));
}
function orderRounds(rounds, n) {
  const sit = rounds.map((r) => sittersOf(r, n));
  if (sit.every((x) => !x.length)) return rounds;
  const sits = new Array(n).fill(0), used = new Array(rounds.length).fill(false), order = [];
  let budget = 20000;
  const dfs = () => {
    if (order.length === rounds.length) return true;
    if (--budget < 0) return false;
    for (let i = 0; i < rounds.length; i++) {
      if (used[i] || !restFairAt(sits, sit[i], n)) continue;
      used[i] = true; order.push(i); sit[i].forEach((p) => sits[p]++);
      if (dfs()) return true;
      used[i] = false; order.pop(); sit[i].forEach((p) => sits[p]--);
    }
    return false;
  };
  return dfs() ? order.map((i) => rounds[i]) : null;
}

// Whole-schedule search for the cases with no exact table, and for re-planning
// after a withdrawal or a late entry. Rest always follows the strict rule —
// whoever has rested least sits next — and the search may only move rests in
// ways that keep it so. Within that, the matches of all remaining rounds are
// arranged together by simulated annealing (never round by round): a repeated
// partner costs most, a third meeting with the same opponent next, and within
// those limits opponents are spread as evenly as possible. `init` carries the
// history so far in index space.
function searchSchedule(n, c, R, init, seed, effort = 1, cap = 600000) {
  const s = n - 4 * c, width = 4 * c;
  const rand = seededRandom(seed);
  const P = Array.from({ length: n }, (_, i) => Int16Array.from(init ? init.partner[i] : new Array(n).fill(0)));
  const O = Array.from({ length: n }, (_, i) => Int16Array.from(init ? init.opponent[i] : new Array(n).fill(0)));
  const sitOuts = init ? [...init.sitOuts] : new Array(n).fill(0);
  const lastSat = init ? [...init.lastSat] : new Array(n).fill(-1);
  const offset = init ? init.played : 0;

  // Initial rest plan by the strict rule; remaining ties are broken by a key
  // that changes each time a player rests, so the groups resting together vary.
  const tie = (p) => hashString(`${seed}:${p}:${sitOuts[p]}`);
  const sitPlan = [];
  for (let r = 0; r < R; r++) {
    const order = [...Array(n).keys()].sort((a, b) =>
      sitOuts[a] - sitOuts[b] || lastSat[a] - lastSat[b] || tie(a) - tie(b) || a - b);
    const sit = order.slice(0, s);
    sit.forEach((p) => { sitOuts[p]++; lastSat[p] = offset + r; });
    sitPlan.push(sit);
  }
  const slots = sitPlan.map((sit) => {
    const out = new Set(sit);
    return shuffleWith([...Array(n).keys()].filter((p) => !out.has(p)), rand);
  });
  // before[t][p] — rests of p before round t (history included).
  const before = [];
  {
    const acc = init ? [...init.sitOuts] : new Array(n).fill(0);
    for (let t = 0; t <= R; t++) {
      before.push([...acc]);
      if (t < R) sitPlan[t].forEach((p) => acc[p]++);
    }
  }

  const fP = (k) => (k <= 1 ? 0 : 1000 * (k - 1) * (k - 1));
  const fO = (k) => (k <= 2 ? k * k : 100 * (k - 2) * (k - 2) + 4);
  let cost = 0;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) cost += fP(P[a][b]) + fO(O[a][b]);
  const bump = (M, f, a, b, d) => { cost -= f(M[a][b]); M[a][b] += d; M[b][a] += d; cost += f(M[a][b]); };
  const apply = (sl, base, d) => {
    const a = sl[base], b = sl[base + 1], x = sl[base + 2], y = sl[base + 3];
    bump(P, fP, a, b, d); bump(P, fP, x, y, d);
    bump(O, fO, a, x, d); bump(O, fO, a, y, d); bump(O, fO, b, x, d); bump(O, fO, b, y, d);
  };
  slots.forEach((sl) => { for (let m = 0; m < c; m++) apply(sl, m * 4, 1); });

  const fairRound = (t) => {
    if (!s) return true;
    const out = new Set(sitPlan[t]);
    let maxSit = -Infinity, minPlay = Infinity;
    for (let p = 0; p < n; p++) {
      if (out.has(p)) maxSit = Math.max(maxSit, before[t][p]); else minPlay = Math.min(minPlay, before[t][p]);
    }
    return maxSit <= minPlay;
  };
  // Exchange rests: x rests in round r instead of r2, y in r2 instead of r.
  const exchange = (r, r2, x, y) => {
    const k = slots[r].indexOf(y), k2 = slots[r2].indexOf(x);
    apply(slots[r], k - (k % 4), -1); apply(slots[r2], k2 - (k2 % 4), -1);
    slots[r][k] = x; slots[r2][k2] = y;
    sitPlan[r][sitPlan[r].indexOf(x)] = y; sitPlan[r2][sitPlan[r2].indexOf(y)] = x;
    apply(slots[r], k - (k % 4), 1); apply(slots[r2], k2 - (k2 % 4), 1);
    const lo = Math.min(r, r2), hi = Math.max(r, r2);
    // x now rests later (if r < r2) and y earlier, or the other way round.
    const dx = r < r2 ? -1 : 1;
    for (let t = lo + 1; t <= hi; t++) { before[t][x] += dx; before[t][y] -= dx; }
  };

  let best = { slots: slots.map((x) => [...x]), sit: sitPlan.map((x) => [...x]) }, bestCost = cost;
  if (width >= 4 && R > 0) {
    const iters = Math.min(cap * effort, 8000 * R * c * effort);
    for (let it = 0; it < iters && bestCost > 0; it++) {
      const T = 30 * Math.pow(0.02 / 30, it / iters);
      const pre = cost;
      if (s && R > 1 && rand() < 0.25) {
        const r = Math.floor(rand() * R);
        const x = sitPlan[r][Math.floor(rand() * s)];
        const y = slots[r][Math.floor(rand() * width)];
        const cands = [];
        for (let t = 0; t < R; t++) if (t !== r && sitPlan[t].includes(y) && !sitPlan[t].includes(x)) cands.push(t);
        if (!cands.length) continue;
        const r2 = cands[Math.floor(rand() * cands.length)];
        exchange(r, r2, x, y);
        let ok = true;
        for (let t = Math.min(r, r2); t <= Math.max(r, r2) && ok; t++) ok = fairRound(t);
        const delta = cost - pre;
        if (ok && (delta <= 0 || rand() < Math.exp(-delta / T))) {
          if (cost < bestCost) { bestCost = cost; best = { slots: slots.map((q) => [...q]), sit: sitPlan.map((q) => [...q]) }; }
        } else exchange(r, r2, y, x);
        continue;
      }
      const r = Math.floor(rand() * R), sl = slots[r];
      const i = Math.floor(rand() * width);
      let j = Math.floor(rand() * (width - 1)); if (j >= i) j++;
      const mi = Math.floor(i / 4), mj = Math.floor(j / 4);
      if (mi === mj && Math.floor((i % 4) / 2) === Math.floor((j % 4) / 2)) continue; // same pair: no change
      apply(sl, mi * 4, -1); if (mj !== mi) apply(sl, mj * 4, -1);
      [sl[i], sl[j]] = [sl[j], sl[i]];
      apply(sl, mi * 4, 1); if (mj !== mi) apply(sl, mj * 4, 1);
      const delta = cost - pre;
      if (delta <= 0 || rand() < Math.exp(-delta / T)) {
        if (cost < bestCost) { bestCost = cost; best = { slots: slots.map((q) => [...q]), sit: sitPlan.map((q) => [...q]) }; }
      } else {
        apply(sl, mi * 4, -1); if (mj !== mi) apply(sl, mj * 4, -1);
        [sl[i], sl[j]] = [sl[j], sl[i]];
        apply(sl, mi * 4, 1); if (mj !== mi) apply(sl, mj * 4, 1);
      }
    }
  }
  return best.slots.map((sl) => {
    const ms = [];
    for (let m = 0; m < c; m++) ms.push([[sl[m * 4], sl[m * 4 + 1]], [sl[m * 4 + 2], sl[m * 4 + 3]]]);
    return ms;
  });
}

function scheduleStats(n, rounds, init) {
  const P = {}, O = {};
  if (init) {
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      if (init.partner[a][b]) P[`${a}|${b}`] = init.partner[a][b];
      if (init.opponent[a][b]) O[`${a}|${b}`] = init.opponent[a][b];
    }
  }
  const k = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  rounds.forEach((ms) => ms.forEach(([t1, t2]) => {
    P[k(t1[0], t1[1])] = (P[k(t1[0], t1[1])] || 0) + 1;
    P[k(t2[0], t2[1])] = (P[k(t2[0], t2[1])] || 0) + 1;
    t1.forEach((x) => t2.forEach((y) => { O[k(x, y)] = (O[k(x, y)] || 0) + 1; }));
  }));
  const pv = Object.values(P), ov = Object.values(O), pairs = (n * (n - 1)) / 2;
  const maxPartner = pv.length ? Math.max(...pv) : 0, maxOpponent = ov.length ? Math.max(...ov) : 0;
  const exact = pv.length === pairs && pv.every((v) => v === 1) && ov.length === pairs && ov.every((v) => v === 2);
  return { maxPartner, maxOpponent, exact };
}

// One full cycle of the schedule for n players on the courts available, in
// index space 0..n-1. Cached: it depends on nothing but n and the court count.
const cycleCache = new Map();
function americanoCycle(n, courts) {
  const c = playingCount(n, courts) / 4;
  if (c < 1) return null;
  const key = `${n}:${c}`;
  if (cycleCache.has(key)) return cycleCache.get(key);

  let tables = null;
  if (n % 4 === 0 || n % 4 === 1) tables = whistRounds(n);
  else if (n % 4 === 3 && !REDUCED[`${n}:${c}`]) {
    // The N+1 design with one seat left empty. Which seat is empty decides
    // whether rest can be kept strict, so every choice is tried.
    const w = whistRounds(n + 1);
    for (let ph = n; w && ph >= 0 && !tables; ph--) {
      const relabel = (x) => (x === ph ? n : x === n ? ph : x);
      const t = w.map((r) => r.filter(([t1, t2]) => ![...t1, ...t2].includes(ph))
        .map(([t1, t2]) => [t1.map(relabel), t2.map(relabel)]));
      if (t[0].length === c) tables = orderRounds(t, n);
    }
  }

  let rounds = null;
  if (tables) {
    // Exact tables keep the rule even if rest cannot be made strict mid-way;
    // the reduced (N+1) table is only used when rest can be kept strict too.
    if (tables[0].length === c) rounds = orderRounds(tables, n) || (n % 4 === 3 ? null : tables);
    else if (n % 4 !== 3) rounds = packMatches(tables, n, c);
  }
  if (!rounds && REDUCED[`${n}:${c}`]) rounds = decodeRounds(REDUCED[`${n}:${c}`], c);
  if (!rounds) {
    const s = n - 4 * c;
    const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
    const restCycle = s ? n / gcd(n, s) : 1;
    const pairs = (n * (n - 1)) / 2;
    // Classic counts beyond the tables: the classic length. Otherwise one full
    // rest cycle (everyone rests equally), which the search reliably fills
    // without repeats; play beyond it is re-planned with the history.
    const R = n % 4 === 0 || n % 4 === 1 ? Math.ceil(pairs / (2 * c)) : restCycle;
    rounds = searchSchedule(n, c, R, null, hashString(`cycle:${n}:${c}`));
  }
  const cycle = { rounds, stats: scheduleStats(n, rounds, null) };
  cycleCache.set(key, cycle);
  return cycle;
}

// Round k of the fixed schedule for the tournament's own player list, players
// in the order they were entered. Past the end of the schedule (the organiser
// plays on) there is no table: the extra rounds are re-planned with the full
// history, so repeats are as few and as late as possible.
function plannedRound(ids, courts, k) {
  const cycle = americanoCycle(ids.length, courts);
  if (!cycle || !cycle.rounds.length) return null;
  if (k >= cycle.rounds.length) return null;
  const label = ids;
  const matches = cycle.rounds[k].map(([t1, t2]) => ({ team1: t1.map((i) => label[i]), team2: t2.map((i) => label[i]) }));
  const on = new Set(matches.flatMap((m) => [...m.team1, ...m.team2]));
  return { matches, sitting: label.filter((id) => !on.has(id)) };
}

const roundSignature = (matches) => (matches || [])
  .map((m) => [pairKey(...(m.team1 || [])), pairKey(...(m.team2 || []))].sort().join("#"))
  .sort().join(";");

const asRound = (plan) => ({
  matches: plan.matches.map((m, i) => ({ court: i + 1, team1: m.team1, team2: m.team2, score1: null, score2: null })),
  sitting: plan.sitting,
});

function buildAmericanoRound(tournament, active) {
  const ids = tournament.playerIds || [];
  const rounds = tournament.rounds || [];
  const played = rounds.length;
  const courts = tournament.courts;

  // The fixed table applies while the tournament is exactly what it was set up
  // as: same players, no one gone, no one added, every round as scheduled.
  const intact = !(tournament.withdrawals || []).length && !(tournament.joins || []).length
    && active.length === ids.length;
  if (intact) {
    let onPlan = true;
    for (let k = 0; k < played && onPlan; k++) {
      const p = plannedRound(ids, courts, k);
      onPlan = !!p && roundSignature(p.matches) === roundSignature(rounds[k].matches);
    }
    if (onPlan) {
      const next = plannedRound(ids, courts, played);
      if (next) return asRound(next);
    }
  }
  return asRound(replanRound(tournament, active));
}

// Re-planning: the remaining rounds are laid out together, counting every
// partnership and meeting already played, under the same rules.
function replanRound(tournament, active) {
  const ids = [...active].sort((a, b) => String(a).localeCompare(String(b)));
  const n = ids.length;
  const c = playingCount(n, tournament.courts) / 4;
  if (c < 1) return { matches: [], sitting: ids };
  const idx = new Map(ids.map((id, i) => [id, i]));
  const history = buildHistory(tournament);
  const partner = Array.from({ length: n }, () => new Array(n).fill(0));
  const opponent = Array.from({ length: n }, () => new Array(n).fill(0));
  const fill = (map, M) => Object.entries(map).forEach(([key, v]) => {
    const [a, b] = key.split("|").map((x) => idx.get(x));
    if (a === undefined || b === undefined) return;
    M[a][b] = v; M[b][a] = v;
  });
  fill(history.partner, partner);
  fill(history.opponent, opponent);
  const played = (tournament.rounds || []).length;
  const init = {
    partner, opponent, played,
    sitOuts: ids.map((id) => history.sitOuts[id] || 0),
    lastSat: ids.map((id) => (history.lastSat[id] ?? -1)),
  };
  const full = tournament.targetRounds
    || (recommendedRounds(FORMATS.AMERICANO, (tournament.playerIds || []).length, tournament.courts) || {}).rounds
    || played + 1;
  // Repeats that a plan adds on top of the history: partners met again,
  // opponents met a third time.
  const added = (rounds) => {
    const P = partner.map((row) => [...row]), O = opponent.map((row) => [...row]);
    let p = 0, o = 0;
    rounds.forEach((ms) => ms.forEach(([t1, t2]) => {
      [t1, t2].forEach(([x, y]) => { if (++P[x][y] > 1) p++; P[y][x] = P[x][y]; });
      t1.forEach((x) => t2.forEach((y) => { if (++O[x][y] > 2) o++; O[y][x] = O[x][y]; }));
    }));
    return { p, o };
  };
  // Look as far ahead as the round can be kept clean: the longest horizon for
  // which a plan with no new repeats exists decides this round, so a repeat
  // that cannot be avoided is pushed to the end rather than played now.
  let fresh = 0;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) if (!partner[a][b]) fresh++;
  const wanted = Math.min(40, full > played ? full - played : 4); // past the planned length: 4 rounds ahead
  const seed = hashString(`replan:${ids.join("|")}:${played}:${tournament.courts}`);
  // A handful of horizons, longest first, each search bounded — so a round is
  // ready in well under a second or two even for large fields, on any machine.
  const top = Math.min(wanted, Math.floor(fresh / (2 * c)));
  const horizons = [...new Set([top, Math.ceil(top * 0.75), Math.ceil(top / 2), Math.ceil(top / 3), 2, 1])]
    .filter((h) => h >= 1 && h <= top);
  let plan = null, fallback = null;
  for (const h of horizons) {
    const rounds = searchSchedule(n, c, h, init, seed + h, 1, 120000);
    const r = added(rounds);
    if (!r.p && !r.o) { plan = rounds[0]; break; }
    if (!r.p && !fallback) fallback = rounds[0];
  }
  if (!plan) plan = fallback || searchSchedule(n, c, wanted, init, seed, 1, 120000)[0];
  const matches = plan.map(([t1, t2]) => ({ team1: t1.map((i) => ids[i]), team2: t2.map((i) => ids[i]) }));
  const on = new Set(matches.flatMap((m) => [...m.team1, ...m.team2]));
  return { matches, sitting: ids.filter((id) => !on.has(id)) };
}

// `levels` (playerId -> PC Rating) is accepted for compatibility with existing
// callers; the classic formats do not use it — pairings follow only the
// schedule (Americano) or the tournament table (Mexicano).
export function buildRound(tournament, playersById, standings, levels) {
  const active = activePlayerIds(tournament).filter((id) => playersById[id]);
  if (tournament.format === FORMATS.AMERICANO) {
    return buildAmericanoRound(tournament, active);
  }
  const history = buildHistory(tournament);
  const roundIndex = (tournament.rounds || []).length;
  return buildMexicanoRound(active, standings || {}, history, tournament.courts, tournament.seeding, roundIndex);
}

// Exposed for tests and for checking a schedule in the admin tools.
export function americanoSchedule(playerCount, courts) {
  const cycle = americanoCycle(playerCount, courts);
  return cycle ? { rounds: cycle.rounds, ...cycle.stats } : null;
}


// ---------------------------------------------------------------------------
// Standings
// ---------------------------------------------------------------------------
export function computeStandings(tournament) {
  const standings = {};
  (tournament.playerIds || []).forEach((id) => {
    standings[id] = { id, points: 0, conceded: 0, played: 0, sitOuts: 0, wins: 0 };
  });
  (tournament.rounds || []).forEach((round) => {
    (round.sitting || []).forEach((id) => { if (standings[id]) standings[id].sitOuts++; });
    (round.matches || []).forEach((m) => {
      if (m.score1 === null || m.score1 === undefined || m.score2 === null || m.score2 === undefined) return;
      const s1 = Number(m.score1) || 0, s2 = Number(m.score2) || 0;
      (m.team1 || []).forEach((id) => {
        if (!standings[id]) return;
        standings[id].points += s1; standings[id].conceded += s2; standings[id].played++;
        if (s1 > s2) standings[id].wins++;
      });
      (m.team2 || []).forEach((id) => {
        if (!standings[id]) return;
        standings[id].points += s2; standings[id].conceded += s1; standings[id].played++;
        if (s2 > s1) standings[id].wins++;
      });
    });
  });
  return standings;
}

export function sortedStandings(standings, nameOf) {
  return Object.values(standings).sort((a, b) => {
    if (b.points !== a.points) return b.points - a.points;
    const da = a.points - a.conceded, db = b.points - b.conceded;
    if (db !== da) return db - da;
    if (b.wins !== a.wins) return b.wins - a.wins;
    return String(nameOf(a.id)).localeCompare(String(nameOf(b.id)));
  });
}

// ---------------------------------------------------------------------------
// How many rounds to play
// ---------------------------------------------------------------------------
// Two different questions depending on the format:
//
//   Americano — the length of the full classic schedule (see americanoCycle):
//               until everyone has partnered everyone exactly once. For 8
//               players on 2 courts that's the familiar 7.
//
//   Mexicano  — there's no natural end, so the thing worth aligning to is rest:
//               with s people resting each round, rest only comes out exactly
//               level when the round count is a multiple of n/gcd(n, s).
export function recommendedRounds(format, playerCount, courts) {
  const n = playerCount;
  const playing = playingCount(n, courts);
  if (playing < 4) return null;
  const sitters = n - playing;

  if (format === FORMATS.AMERICANO) {
    const cycle = americanoCycle(n, courts);
    const st = cycle.stats;
    const reason = st.exact
      ? "каждый сыграет с каждым в паре ровно один раз, против каждого — дважды"
      : st.maxPartner <= 1 && st.maxOpponent <= 2
        ? "полное правило для такого числа игроков недостижимо: партнёры не повторяются, против одного соперника — не больше двух раз, отдых поровну"
        : "полное правило для такого числа игроков недостижимо: повторы сведены к минимуму, отдых поровну";
    return { rounds: cycle.rounds.length, reason, exact: st.exact };
  }

  if (sitters === 0) {
    return { rounds: 8, reason: "все играют каждый раунд, отдыха нет — число раундов любое" };
  }
  const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
  const cycle = n / gcd(n, sitters);          // rounds for rest to come out exactly level
  let r = cycle;
  while (r < 6) r += cycle;                    // aim for a sensible tournament length
  return { rounds: r, reason: `кратно ${cycle} — у всех будет поровну отдыха` };
}

// Does a given round count divide rest evenly?
export function restIsEven(playerCount, courts, rounds) {
  const playing = playingCount(playerCount, courts);
  const sitters = playerCount - playing;
  if (sitters === 0) return true;
  return (rounds * sitters) % playerCount === 0;
}
