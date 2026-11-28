// Classic rules of Americano and Mexicano. Run: node test_formats.mjs
import assert from "node:assert/strict";
import { buildRound, americanoSchedule, recommendedRounds, computeStandings, joinBaselineSitOuts } from "./engine.js";

const pk = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const ids = (n, p = "p") => [...Array(n)].map((_, i) => `${p}${String(i).padStart(2, "0")}`);
const byId = (list) => Object.fromEntries(list.map((id) => [id, { id }]));

function counts(rounds) {
  const P = {}, O = {}, games = {};
  rounds.forEach((r) => r.matches.forEach((m) => {
    P[pk(...m.team1)] = (P[pk(...m.team1)] || 0) + 1;
    P[pk(...m.team2)] = (P[pk(...m.team2)] || 0) + 1;
    m.team1.forEach((a) => m.team2.forEach((b) => { O[pk(a, b)] = (O[pk(a, b)] || 0) + 1; }));
    [...m.team1, ...m.team2].forEach((x) => { games[x] = (games[x] || 0) + 1; });
  }));
  return { P, O, games };
}

function validRound(round, active) {
  const seen = new Set();
  round.matches.forEach((m) => [...m.team1, ...m.team2].forEach((x) => {
    assert.ok(active.includes(x), `unknown player ${x}`);
    assert.ok(!seen.has(x), `player ${x} twice in one round`);
    seen.add(x);
  }));
  round.sitting.forEach((x) => assert.ok(!seen.has(x), `player ${x} plays and rests`));
  assert.equal(seen.size + round.sitting.length, active.length);
}

// Strict rest: whoever has rested least sits next.
function assertStrictRest(rounds, players) {
  const sits = Object.fromEntries(players.map((p) => [p, 0]));
  rounds.forEach((r, i) => {
    if (r.sitting.length) {
      const on = players.filter((p) => !r.sitting.includes(p));
      const maxSit = Math.max(...r.sitting.map((p) => sits[p]));
      const minPlay = Math.min(...on.map((p) => sits[p]));
      assert.ok(maxSit <= minPlay, `round ${i + 1}: rest out of turn`);
    }
    r.sitting.forEach((p) => { sits[p]++; });
  });
}

function play(t, rounds) {
  const players = byId(t.playerIds);
  for (let r = 0; r < rounds; r++) {
    const round = buildRound(t, players, computeStandings(t), {});
    validRound(round, t.playerIds.filter((id) => !(t.withdrawals || []).some((w) => w.playerId === id)));
    round.matches.forEach((m) => { m.score1 = 9; m.score2 = 7; });
    t.rounds.push(round);
  }
  return t;
}

// 1. Exact classic schedule: everyone partners everyone once, meets everyone twice.
const CLASSIC = [4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28];
CLASSIC.forEach((n) => {
  for (let c = 1; c <= Math.floor(n / 4); c++) {
    const s = americanoSchedule(n, c);
    assert.ok(s.exact, `n=${n} courts=${c}: not exact`);
  }
});

// 2. The same through the tournament flow, with strict rest, for typical line-ups.
[[4, 1], [5, 1], [8, 2], [8, 1], [9, 2], [12, 3], [12, 2], [13, 3], [16, 4], [16, 3], [17, 4], [20, 5], [24, 6]].forEach(([n, c]) => {
  const t = { format: "americano", playerIds: ids(n), courts: c, rounds: [] };
  const R = recommendedRounds("americano", n, c).rounds;
  play(t, R);
  const { P, O, games } = counts(t.rounds);
  const pairs = (n * (n - 1)) / 2;
  assert.equal(Object.keys(P).length, pairs, `n=${n}: someone never partnered`);
  assert.ok(Object.values(P).every((v) => v === 1), `n=${n} c=${c}: partner repeated`);
  assert.equal(Object.keys(O).length, pairs);
  assert.ok(Object.values(O).every((v) => v === 2), `n=${n} c=${c}: opponents not exactly twice`);
  assert.equal(new Set(Object.values(games)).size, 1, `n=${n}: unequal games`);
  assertStrictRest(t.rounds, t.playerIds);
});

// 3. Familiar lengths of the full schedule.
assert.equal(recommendedRounds("americano", 8, 2).rounds, 7);
assert.equal(recommendedRounds("americano", 9, 2).rounds, 9);
assert.equal(recommendedRounds("americano", 12, 3).rounds, 11);
assert.equal(recommendedRounds("americano", 16, 4).rounds, 15);
assert.equal(recommendedRounds("americano", 8, 2).exact, true);

// 4. Counts where the classic rule is impossible: partners never repeat,
//    no opponent more than twice, rest strict and level.
[6, 7, 10, 11, 14, 15, 18, 19, 22, 26, 27].forEach((n) => {
  const c = Math.floor(n / 4);
  const t = { format: "americano", playerIds: ids(n), courts: c, rounds: [] };
  const R = recommendedRounds("americano", n, c).rounds;
  play(t, R);
  const { P, O, games } = counts(t.rounds);
  assert.ok(Object.values(P).every((v) => v <= 1), `n=${n}: partner repeated`);
  assert.ok(Object.values(O).every((v) => v <= 2), `n=${n}: opponent more than twice`);
  assert.equal(new Set(Object.values(games)).size, 1, `n=${n}: unequal games`);
  assertStrictRest(t.rounds, t.playerIds);
});

// 5. Deterministic: same tournament, same round — wherever it is computed.
{
  const t = { format: "americano", playerIds: ids(10), courts: 2, rounds: [] };
  play(t, 3);
  const a = buildRound(t, byId(t.playerIds), {}, {});
  const b = buildRound(JSON.parse(JSON.stringify(t)), byId(t.playerIds), {}, {});
  assert.deepEqual(a, b);
}

// 6. Withdrawal mid-tournament: the rest is re-planned, partners still never repeat.
{
  const t = { format: "americano", playerIds: ids(9), courts: 2, rounds: [] };
  play(t, 3);
  t.withdrawals = [{ playerId: "p04" }];
  play(t, 4);
  const { P } = counts(t.rounds);
  assert.ok(Object.values(P).every((v) => v <= 1), "partner repeated after withdrawal");
  t.rounds.slice(3).forEach((r) => r.matches.forEach((m) => assert.ok(![...m.team1, ...m.team2].includes("p04"))));
}

// 7. Late entry: the newcomer is scheduled, no partner repeats.
{
  const t = { format: "americano", playerIds: ids(8), courts: 2, rounds: [] };
  play(t, 2);
  t.joins = [{ playerId: "p08", baselineSitOuts: joinBaselineSitOuts(t) }];
  t.playerIds.push("p08");
  play(t, 5);
  const { P, games } = counts(t.rounds);
  assert.ok(Object.values(P).every((v) => v <= 1), "partner repeated after late entry");
  assert.ok(games.p08 >= 3, "newcomer barely plays");
}

// 8. A tournament started with the old engine (rounds off the table) continues validly.
{
  const t = { format: "americano", playerIds: ids(8), courts: 2, rounds: [
    { matches: [{ team1: ["p00", "p01"], team2: ["p02", "p03"], score1: 9, score2: 7 }, { team1: ["p04", "p05"], team2: ["p06", "p07"], score1: 9, score2: 7 }], sitting: [] },
    { matches: [{ team1: ["p00", "p02"], team2: ["p01", "p03"], score1: 9, score2: 7 }, { team1: ["p04", "p06"], team2: ["p05", "p07"], score1: 9, score2: 7 }], sitting: [] },
  ] };
  play(t, 5);
  const { P } = counts(t.rounds);
  assert.ok(Object.values(P).every((v) => v <= 1), "legacy tournament: partner repeated");
}

// 9. Mexicano: the classic seeding — ranks 1-4 on court 1, 1+4 against 2+3 (or 1+3 against 2+4).
{
  const players = ids(8);
  const t = { format: "mexicano", playerIds: players, courts: 2, seeding: "1+4", rounds: [] };
  const r1 = buildRound(t, byId(players), computeStandings(t), {});
  validRound(r1, players);
  // Make the table: p00 > p01 > … > p07.
  t.rounds.push({ matches: [
    { team1: ["p00", "p01"], team2: ["p06", "p07"], score1: 16, score2: 0 },
    { team1: ["p02", "p03"], team2: ["p04", "p05"], score1: 10, score2: 6 },
  ], sitting: [] });
  t.rounds.push({ matches: [
    { team1: ["p00", "p02"], team2: ["p01", "p03"], score1: 9, score2: 7 },
    { team1: ["p04", "p06"], team2: ["p05", "p07"], score1: 9, score2: 7 },
  ], sitting: [] });
  const st = computeStandings(t);
  const r = buildRound(t, byId(players), st, { p07: 7, p06: 7 });
  const rank = Object.values(st).sort((a, b) => b.points - a.points || (b.points - b.conceded) - (a.points - a.conceded) || b.wins - a.wins || a.id.localeCompare(b.id)).map((s) => s.id);
  assert.deepEqual(r.matches[0].team1, [rank[0], rank[3]]);
  assert.deepEqual(r.matches[0].team2, [rank[1], rank[2]]);
  assert.deepEqual(r.matches[1].team1, [rank[4], rank[7]]);
  assert.deepEqual(r.matches[1].team2, [rank[5], rank[6]]);
  const r13 = buildRound({ ...t, seeding: "1+3" }, byId(players), st, {});
  assert.deepEqual(r13.matches[0].team1, [rank[0], rank[2]]);
  assert.deepEqual(r13.matches[0].team2, [rank[1], rank[3]]);
}

// 10. Mexicano rest: strict and independent of the score.
{
  const players = ids(10);
  const t = { format: "mexicano", playerIds: players, courts: 2, seeding: "1+4", rounds: [] };
  play(t, 10);
  assertStrictRest(t.rounds, players);
  const { games } = counts(t.rounds);
  assert.equal(new Set(Object.values(games)).size, 1);
}

console.log("test_formats: OK");
