// 双向打分（2026-12-13）的回归测试。
//
// 规则要点：
//   ① 降权可以单边生效 —— 最坏只是少用一张好图；
//   ② 升权必须两边点头 —— 她标过应景 + 我标过到位，才加分；
//   ③ 冲突时结果优先 —— 她满意过的图，我标「跑偏」只罚一半；
//     她说过不应景的图，我标「到位」不加分。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { prefsScoreBonus, AGENT_FIT_STEP, AGENT_FIT_MAX_COUNT } from '../lib/shared.js';
import { readAgentFitBoosts, agentFitBoost, readAgentFits, applyAgentFitNote } from '../lib/agent-fit-notes.js';

function withData(notes, cfg = { agentSelfNote: true }) {
  const dir = mkdtempSync(join(tmpdir(), 'dual-'));
  if (notes) writeFileSync(join(dir, 'agent-fit-notes.json'), JSON.stringify(notes), 'utf8');
  writeFileSync(join(dir, 'display-config.json'), JSON.stringify(cfg), 'utf8');
  return dir;
}

const notesFor = (on, off) => ({
  version: 1,
  byAgent: { hanako: { 开心: { stk_1: { on, off, lastAt: '2026-12-13T00:00:00.000Z', note: '' } } } },
});

test('加分：我单边标到位也能加，轻一档', () => {
  // 她没表态时，我标过到位：+1 × n（n 封顶 2）
  assert.equal(prefsScoreBonus('stk_1', { agentBoosts: { stk_1: 1 } }), 1);
  assert.equal(prefsScoreBonus('stk_1', { agentBoosts: { stk_1: 2 } }), 2);
});

test('加分：两人都说好时加得更多', () => {
  const single = prefsScoreBonus('stk_1', { agentBoosts: { stk_1: 1 } });
  const pair = prefsScoreBonus('stk_1', { agentBoosts: { stk_1: 1 }, contextFits: { stk_1: 1 } });
  assert.equal(single, 1);
  assert.equal(pair, 4); // 她应景 +1，双边确认 +3
  assert.ok(pair > single * 2, '两边都喜欢的该明显往前排');
});

test('加分：封顶两档，不会靠自夸无限加', () => {
  assert.equal(agentFitBoost(1), 1);
  assert.equal(agentFitBoost(2), 2);
  assert.equal(agentFitBoost(9), 2);
  assert.equal(agentFitBoost(9, { alsoUserLiked: true }), 6);
});

test('她说不好时以她为准：我的「到位」不给分，但扣得稍轻一点', () => {
  // 场景不应景：正常 -3，我标到位时 -2.4
  const plain = prefsScoreBonus('stk_1', { contextMisfits: { stk_1: 1 } });
  const mine = prefsScoreBonus('stk_1', { contextMisfits: { stk_1: 1 }, agentBoosts: { stk_1: 2 } });
  assert.equal(plain, -3);
  assert.ok(Math.abs(mine - -2.4) < 1e-9, `应为 -2.4，实际 ${mine}`);
});

test('整图不喜欢：扣分只打九折，累积结论不该被一次自评狂抹', () => {
  const plain = prefsScoreBonus('stk_1', { dislikes: { stk_1: 2 } });
  const mine = prefsScoreBonus('stk_1', { dislikes: { stk_1: 2 }, agentBoosts: { stk_1: 2 } });
  assert.equal(plain, -10);
  assert.equal(mine, -9); // -10 × 0.9
});

test('她说不好时我的加分不抵消她的扣分', () => {
  const r = prefsScoreBonus('stk_1', { contextMisfits: { stk_1: 1 }, agentBoosts: { stk_1: 2 } });
  assert.ok(r < 0, '不能一边扣一边被自评加回来');
});

test('冲突①：她标过应景，我的「跑偏」只罚一半', () => {
  const withoutFit = prefsScoreBonus('stk_1', { agentFits: { stk_1: 2 } });
  const withFit = prefsScoreBonus('stk_1', { agentFits: { stk_1: 2 }, contextFits: { stk_1: 1 } });
  assert.equal(withoutFit, -8); // 2 × 4
  assert.equal(withFit, -3); // 罚减半变成 -4，再加她应景的 +1
  assert.ok(withFit > withoutFit, '结果优先：她满意时不该被意图偏差重罚');
});

test('冲突②：两人都说好，吃得到两边的分', () => {
  const both = prefsScoreBonus('stk_1', { contextFits: { stk_1: 1 }, agentBoosts: { stk_1: 1 } });
  assert.equal(both, 4); // 应景 +1，双边确认 +3
});

test('readAgentFitBoosts：我标过到位的都交，不再要求她先表态', () => {
  const dir = withData(notesFor(3, 0));
  try {
    assert.deepEqual(readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), { stk_1: 3 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readAgentFitBoosts：她关掉自评开关时整个不生效', () => {
  const dir = withData(notesFor(2, 0), { agentSelfNote: false });
  try {
    assert.deepEqual(readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), {});
    assert.deepEqual(readAgentFits({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('降权侧没被破坏：只有我标跑偏、她没表态时照常罚', () => {
  const dir = withData(notesFor(0, 2));
  try {
    assert.deepEqual(readAgentFits({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), { stk_1: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('记一边清另一边：先跑偏后到位，只算到位；再跑偏，到位清零', async () => {
  const dir = withData(null);
  const base = { dataDir: dir, agentId: 'hanako', emotion: '开心', stickerId: 'stk_1' };
  const read = () => ({
    offs: readAgentFits({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }),
    ons: readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }),
  });
  try {
    await applyAgentFitNote({ ...base, fit: 'off', now: 1000 });
    assert.deepEqual(read(), { offs: { stk_1: 1 }, ons: {} });

    const afterOn = await applyAgentFitNote({ ...base, fit: 'on', now: 2000 });
    assert.equal(afterOn.off, 0);
    assert.equal(afterOn.on, 1);
    assert.deepEqual(read(), { offs: {}, ons: { stk_1: 1 } });

    const afterOff = await applyAgentFitNote({ ...base, fit: 'off', now: 3000 });
    assert.equal(afterOff.off, 1);
    assert.equal(afterOff.on, 0);
    assert.deepEqual(read(), { offs: { stk_1: 1 }, ons: {} });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('旧账本里方向冲突的同一张图：两边都不算分', () => {
  const dir = withData(notesFor(2, 2));
  try {
    assert.deepEqual(readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), {});
    assert.deepEqual(readAgentFits({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
