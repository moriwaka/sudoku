import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('code_artifact.html', import.meta.url), 'utf8');
const scriptOpen = html.lastIndexOf('<script>');
const scriptClose = html.lastIndexOf('</script>');
assert.ok(scriptOpen >= 0 && scriptClose > scriptOpen, 'App script tag not found');
const source = html.slice(scriptOpen + '<script>'.length, scriptClose);

let api;
const ctx = vm.createContext({
  self: {
    __captureExports(e) { api = e; },
    postMessage() {}
  },
  performance,
  Math,
  Int8Array,
  Int16Array,
  Set,
  Map,
  Array,
  Object,
  Number,
  Error
});
vm.runInContext(source, ctx);
assert.ok(api, 'Solver exports were not captured');

const ALL = api.ALL_CANDS;
const bit = d => 1 << (d - 1);
const m = (...ds) => ds.reduce((v, d) => v | bit(d), 0);
const no1 = ALL & ~bit(1);
const no12 = ALL & ~m(1, 2);
const t0 = performance.now();

const runFixture = (statKey, allowUniq, emptyOnly, ov) => {
  const grid = new Int8Array(81).fill(emptyOnly ? 1 : 0);
  const cands = new Int16Array(81).fill(emptyOnly ? 0 : ALL);
  for (const [k, v] of Object.entries(ov)) { grid[Number(k)] = 0; cands[Number(k)] = v; }
  let info = null;
  const res = api.applyCandidateElimination(grid, cands, s => { info = s; }, allowUniq);
  assert.equal(res, statKey, `Expected ${statKey}, got ${res}`);
  assert.ok(info && info.elims.length > 0 && info.keepCands.length > 0, `Missing info for ${statKey}`);
};

// 1. Unit-level & extended candidate fixtures
const fixtures = [
  ['nakedPair', false, true, { 0: m(1,2), 1: m(1,2), 3: m(1,2,3) }],
  ['hiddenPair', false, false, {
    0: m(1,2,3,4,5), 3: m(1,2,4,5,6),
    1: m(3,4,5,6,7), 2: m(3,4,5,6,7), 4: m(3,4,5,6,7), 5: m(3,4,5,6,7), 6: m(3,4,5,6,7), 7: m(3,4,5,6,7), 8: m(3,4,5,6,7)
  }],
  ['pointing', false, true, { 0: m(1,2,3), 1: m(1,4,5), 5: m(1,6,7), 9: m(2,4,8), 10: m(3,5,9), 3: m(6,7,8), 12: m(6,7,9) }],
  ['boxLine', false, true, { 0: m(1,2,3), 1: m(1,4,5), 9: m(1,6,7), 10: m(2,4,8), 11: m(3,5,9), 18: m(6,7,8), 19: m(6,7,9) }],
  ['nakedQuad', false, false, { 0: m(1,2,3), 1: m(2,3,4), 2: m(1,3,4), 3: m(1,2,4) }],
  ['hiddenQuad', false, false, {
    0: m(1,2,5,6,7,8,9), 3: m(2,3,5,6,7,8,9), 6: m(3,4,5,6,7,8,9), 4: m(1,4,5,6,7,8,9),
    1: m(5,6,7,8,9), 2: m(5,6,7,8,9), 5: m(5,6,7,8,9), 7: m(5,6,7,8,9), 8: m(5,6,7,8,9)
  }],
  ['emptyRectangle', false, false, (() => {
    const ov = {};
    for (const r of [0,1,2]) for (const c of [0,1,2]) ov[r*9+c] = no1;
    ov[1] = ALL; ov[9] = ALL; ov[18] = ALL;
    for (let r = 0; r < 9; r++) ov[r*9+4] = no1;
    ov[4] = ALL; ov[40] = ALL;
    return ov;
  })()],
  ['remotePairs', false, false, (() => {
    const ov = {};
    for (let c = 0; c < 9; c++) { ov[c] = no12; ov[27+c] = no12; ov[63+c] = no12; }
    for (let r = 0; r < 9; r++) { ov[r*9+4] = no12; ov[r*9+7] = no12; }
    for (const idx of [0,4,31,34,70,65]) ov[idx] = m(1,2);
    return ov;
  })()],
  ['simpleColoring', false, false, (() => {
    const ov = {};
    for (const r of [0,3,7]) for (let c = 0; c < 9; c++) ov[r*9+c] = no1;
    for (const c of [4,7]) for (let r = 0; r < 9; r++) ov[r*9+c] = no1;
    for (const idx of [0,4,31,34,70,65]) ov[idx] = ALL;
    return ov;
  })()],
  ['finnedXWing', false, false, (() => {
    const ov = {};
    for (let c = 0; c < 9; c++) { ov[c] = no1; ov[27+c] = no1; }
    for (const idx of [0,4,27,31,32]) ov[idx] = ALL;
    return ov;
  })()],
  ['jellyfish', false, false, (() => {
    const ov = {};
    for (const r of [0,3,6,7]) for (let c = 0; c < 9; c++) ov[r*9+c] = no1;
    for (const idx of [0,3,6,30,33,34,54,60,61,63,66,70]) ov[idx] = ALL;
    return ov;
  })()],
  ['uniqueRectangle', true, false, (() => {
    const ov = {};
    for (let c = 0; c < 9; c++) ov[c] = no12;
    for (let r = 0; r < 9; r++) ov[r*9] = no12;
    for (const r of [0,1,2]) for (const c of [0,1,2]) ov[r*9+c] = no12;
    ov[0] = m(1,2); ov[1] = m(1,2); ov[27] = m(1,2); ov[28] = m(1,2,3,4,5);
    return ov;
  })()],
  ['bugPlusOne', true, true, {
    0: m(1,2,3), 1: m(1,3), 9: m(2,3), 3: m(2,3), 12: m(3,4), 13: m(2,4),
    27: m(1,3), 28: m(1,4), 37: m(3,4), 30: m(2,4), 31: m(2,3), 40: m(3,4)
  }]
];
for (const [statKey, allowUniq, emptyOnly, ov] of fixtures) {
  runFixture(statKey, allowUniq, emptyOnly, ov);
}

// 2. Real-puzzle checks for Triples, X-Wing, XY/XYZ/W-Wing, Skyscraper, 2-String Kite, Swordfish
const advCases = [
  ['xWing', 'hard', '005602010302509046760003052506107294000925060920006075100264587600351429254798631'],
  ['xyWing', 'hard', '005672010302509746760003052506107294007925060920006075100264587678351429254798631'],
  ['skyscraper', 'expert', '308700006700240803020300071087460300060903740030027600870602034003074060600030107'],
  ['twoStringKite', 'expert', '287540096405679820060280400000100002000020000620007500006352784043700209072004630'],
  ['xyzWing', 'master', '128050940745000018369184725684519237937628451251473000572001064816040500493065102'],
  ['wWing', 'master', '450003162062004003030026040843217600275869314691435728314098206926301480587642931'],
  ['swordfish', 'master', '384250910761938524090401003010500098000192050950780001120605009609820105040319672']
];
for (const [statKey, expectedGrade, str] of advCases) {
  const puzzle = str.split('').map(Number);
  const ev = api.validatePuzzle(puzzle, 2000);
  assert.ok(ev && ev.grade === expectedGrade && ev.stats[statKey] > 0, `Expected ${statKey}/${expectedGrade}, got ${ev?.grade}`);
}

// 3. Naked & Hidden Triple fixtures
runFixture('nakedTriple', false, false, { 0: m(1,2), 3: m(2,3), 6: m(1,3), 4: m(1,2,3,4) });
runFixture('hiddenTriple', false, false, {
  0: m(1,2,4,5,6,7), 3: m(2,3,5,6,7,8), 6: m(1,3,4,6,7,8),
  1: m(4,5,6,7,8,9), 2: m(4,5,6,7,8,9), 4: m(4,5,6,7,8,9),
  5: m(4,5,6,7,8,9), 7: m(4,5,6,7,8,9), 8: m(4,5,6,7,8,9)
});

// 4. BUG+1 negative soundness test
{
  const grid = Array(81).fill(9), cands = Array(81).fill(0);
  const set = (r, c, mask) => { const idx = r * 9 + c; grid[idx] = 0; cands[idx] = mask; };
  set(0, 0, m(1,2,3));
  set(0, 1, m(1,2));
  set(0, 2, m(1,3));
  set(1, 0, m(1,4));
  set(2, 0, m(1,5));
  set(1, 3, m(4,5));
  set(1, 4, m(4,6));
  assert.notEqual(api.applyCandidateElimination(grid, cands, null, true), 'bugPlusOne');
}

// 5. traceContradiction soundness test
{
  const sample = '645183002912574683378962001001237060520600017060051200000705026056020004200016000'.split('').map(Number);
  const ev = api.validatePuzzle(sample, 2000);
  assert.ok(ev && ev.solution.length === 81);
  const emptyIdx = sample.indexOf(0);
  assert.equal(api.traceContradiction(sample, emptyIdx, ev.solution[emptyIdx], 8), null, 'True digit must not contradict');
  const init = api.initSolverState(sample);
  let foundTrace = null;
  for (let i = 0; i < 81 && !foundTrace; i++) {
    if (sample[i] !== 0) continue;
    for (let d = 1; d <= 9; d++) {
      if (d === ev.solution[i] || !(init.cands[i] & (1 << (d - 1)))) continue;
      const tr = api.traceContradiction(sample, i, d, 8);
      if (tr && tr.chain.length > 0) { foundTrace = tr; break; }
    }
  }
  assert.ok(foundTrace && typeof foundTrace.conflictIdx === 'number', 'Expected a valid contradiction trace');
}

// 6. Generation benchmark across all 5 levels
const summary = [];
for (const level of ['easy', 'medium', 'hard', 'master', 'expert']) {
  const s0 = performance.now();
  const cand = api.generatePuzzleForLevel(level);
  const ms = Math.round(performance.now() - s0);
  assert.ok(cand && cand.puzzle.length === 81 && cand.solution.length === 81, `Generation failed for ${level}`);
  assert.equal(api.countSolutions(cand.puzzle, 2), 1, `Non-unique solution for ${level}`);
  const reeval = api.evaluatePuzzle(cand.puzzle);
  assert.ok(reeval && reeval.grade === cand.evaluation.grade);
  summary.push(`${level}:${cand.evaluation.grade}(${ms}ms,holes=${cand.holes},exact=${cand.matchedExact})`);
}

const totalMs = Math.round(performance.now() - t0);
console.log(`solver unit tests OK in ${totalMs}ms — ${summary.join(', ')}`);
