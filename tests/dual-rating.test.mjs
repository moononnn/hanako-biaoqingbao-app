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
import { readAgentFitBoosts, agentFitBoost, readAgentFits } from '../lib/agent-fit-notes.js';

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

test('加分：只在她说应景过之后才算', () => {
  const p = { agentBoosts: { stk_1: 2 } };
  // 她没有应景记录时，打分器根本拿不到 agentBoosts（由 express 过滤），这里验证加分本身
  assert.equal(prefsScoreBonus('stk_1', p), 4);
});

test('加分：封顶两档，不会靠自夸无限加', () => {
  assert.equal(agentFitBoost(1), 2);
  assert.equal(agentFitBoost(2), 4);
  assert.equal(agentFitBoost(9), 4);
  assert.equal(agentFitBoost(0), 0);
});

test('加分比降权轻：纠错快、奖励慢', () => {
  assert.ok(agentFitBoost(9) < AGENT_FIT_MAX_COUNT * AGENT_FIT_STEP, '加满也顶不过一次满额降权');
});

test('冲突①：她标过应景，我的「跑偏」只罚一半', () => {
  const withoutFit = prefsScoreBonus('stk_1', { agentFits: { stk_1: 2 } });
  const withFit = prefsScoreBonus('stk_1', { agentFits: { stk_1: 2 }, contextFits: { stk_1: 1 } });
  assert.equal(withoutFit, -8); // 2 × 4
  assert.equal(withFit, -3); // 罚减半变成 -4，再加她应景的 +1
  assert.ok(withFit > withoutFit, '结果优先：她满意时不该被意图偏差重罚');
});

test('冲突②：她说应景、我标到位，两边都点头才吃得到加分 + 应景加成', () => {
  const both = prefsScoreBonus('stk_1', { contextFits: { stk_1: 1 }, agentBoosts: { stk_1: 1 } });
  assert.equal(both, 3); // 应景 +1，双向确认 +2
});

test('readAgentFitBoosts：没被她说应景的图一律不给', () => {
  const dir = withData(notesFor(3, 0));
  try {
    assert.deepEqual(readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心', approvedIds: [] }), {});
    assert.deepEqual(readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心', approvedIds: ['stk_9'] }), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readAgentFitBoosts：她应景过、我也标过到位，才进加分表', () => {
  const dir = withData(notesFor(2, 0));
  try {
    const got = readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心', approvedIds: ['stk_1'] });
    assert.deepEqual(got, { stk_1: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readAgentFitBoosts：她关掉自评开关时整个不生效', () => {
  const dir = withData(notesFor(2, 0), { agentSelfNote: false });
  try {
    assert.deepEqual(readAgentFitBoosts({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心', approvedIds: ['stk_1'] }), {});
    assert.deepEqual(readAgentFits({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('降权侧没被破坏：只有我标跑偏、她没表态时照常罚', () => {
  const dir = withData(notesFor(0, 2));
  try {
    assert.deepEqual(readAgentFits({ dataDir: dir, agentId: 'hanako', contextEmotion: '开心' }), { stk_1: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
