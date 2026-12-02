// tests/perf-report.test.mjs
//
// 统计脚本自己的测试。
//
// 为什么值得单独测：报告数字是判断「这次提速到底有没有效」的唯一依据。
// 脚本算错了不会报错，只会安静地给出一个好看的假数——那样测试停一天也是白停。
// 这里造一份答案已知的日志，跑一遍脚本，逐项对数字。
//
// 覆盖的坑：
//   1. 子代理会话的步必须排除（它们一图都不会配，混进来会把「每回合步数」拉高）
//   2. 回合靠指纹切，不靠 messages 条数（条数在回合里一路增长，根本切不开）
//   3. 复用命中要算作「老版本会多问一次」，这是提速的唯一凭据
//   4. 注入占比、失败率的分母必须是真分析次数

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync, mkdtempSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const run = promisify(execFile);
const SCRIPT = path.resolve(import.meta.dirname, '../scripts/perf-report.mjs');

function line(ts, body) {
  return `2026-12-03T${ts}Z [context] ${body}`;
}

// ── 一份答案已知的日志 ──────────────────────────────────
// 会话 aaa：
//   回合 1（fp=3:5:111）：走 3 步，其中第 1 步真分析（7 秒，注入）
//   回合 2（fp=9:5:222）：走 3 步，真分析 1 次（注入）+ 复用 1 次
// 会话 bbb：全新会话，2 步，真分析 1 次（无情绪）
// 子代理 ccc：2 步，全程"子代理会话，不配图"，必须被排除
const LOG = [
  // 回合 1
  line('10:00:00.000', 's=aaa agent=hanako messages=3 fp=3:5:111'),
  line('10:00:00.100', 's=aaa 窗口=聊天 namespace=home 频率=90%'),
  line('10:00:07.000', 's=aaa ✅ 情绪感知: 委屈 | 关键词数: 2 | 窗口: 聊天 | freq: 90 | 耗时 7000ms'),
  line('10:00:08.000', 's=aaa agent=hanako messages=5 fp=3:5:111'),
  line('10:00:09.000', 's=aaa agent=hanako messages=7 fp=3:5:111'),
  // 回合 2
  line('10:05:00.000', 's=aaa agent=hanako messages=9 fp=9:5:222'),
  line('10:05:06.000', 's=aaa ✅ 情绪感知: 兴奋 | 关键词数: 3 | 窗口: 聊天 | freq: 90 | 耗时 6000ms'),
  line('10:05:07.000', 's=aaa agent=hanako messages=11 fp=9:5:222'),
  line('10:05:08.000', 's=aaa ♻️ 同一回合复用判定: 兴奋（省掉一次辅助模型）'),
  line('10:05:09.000', 's=aaa agent=hanako messages=13 fp=9:5:222'),
  // 会话 bbb：全新会话
  line('10:10:00.000', 's=bbb agent=hanako messages=2 fp=2:4:333'),
  line('10:10:05.000', 's=bbb 无情绪波动，跳过：纯技术讨论 | 耗时 5000ms'),
  line('10:10:06.000', 's=bbb agent=hanako messages=4 fp=2:4:333'),
  // 子代理 ccc：这两步必须被踢掉
  line('10:12:00.000', 's=ccc agent=hanako messages=1 fp=1:3:444'),
  line('10:12:00.001', 's=ccc 子代理会话，不配图'),
  line('10:12:09.000', 's=ccc agent=hanako messages=4 fp=1:3:444'),
  line('10:12:09.001', 's=ccc 子代理会话，不配图'),
].join('\n');

let out;
test('跑一遍报告', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bqb-perf-'));
  const logPath = path.join(dir, 'observer-debug.log');
  writeFileSync(logPath, LOG, 'utf-8');
  const { stdout } = await run(process.execPath, [SCRIPT, '--log', logPath, '--json'], {
    env: { ...process.env, BQB_DATA_DIR: dir },
  });
  out = JSON.parse(stdout);
});

test('子代理会话的步被排除干净', () => {
  // aaa 三步 + 三步 = 6，bbb 两步 = 2，共 8；ccc 的那两步不算
  assert.equal(out.totals.steps, 8, '子代理的两步不该进 pre-step 总数');
});

test('真分析与复用各算各的', () => {
  assert.equal(out.totals.analyze, 3, 'aaa 两次 + bbb 一次');
  assert.equal(out.totals.reuse, 1);
  assert.equal(out.totals.reuseInject, 1);
  assert.equal(out.totals.reuseSkip, 0);
  // 老版本会问的次数 = 真分析 + 复用
  assert.equal(out.legacyCalls, 4);
});

test('回合按指纹切，不按消息条数', () => {
  // aaa 两个回合（fp 变了一次）+ bbb 一个 = 3 个；ccc 被排除后不产生回合
  assert.equal(out.turns.turns, 3, '三个带分析或走到分析的回合');
  assert.equal(out.turns.maxSteps, 3, '最长的那一回合是 3 步，不是整个会话 6 步');
  assert.equal(out.turns.avgSteps, Math.round(8 / 3 * 10) / 10);
});

test('每回合问模型次数算的是「真分析 + 复用」', () => {
  // aaa 回合 1：1 次；aaa 回合 2：1 次真分析 + 1 次复用 = 2；bbb：1 次
  // 三个回合总共 4 次 / 3 回合 = 1.3
  assert.equal(out.turns.avgAnalyze, Math.round(4 / 3 * 10) / 10);
  assert.equal(out.turns.maxAnalyze, 2);
});

test('注入占比与失败率的分母是真分析次数', () => {
  assert.equal(out.totals.inject, 2, 'aaa 两次都注入了');
  assert.equal(out.totals.none, 1, 'bbb 判无情绪');
  assert.equal(out.totals.fail, 0);
  // 成功率不是这批改动的成绩，但分母错了整张表就跟着错
  assert.equal(out.totals.inject + out.totals.none + out.totals.reject + out.totals.fail, out.totals.analyze);
});

test('耗时统计只认真分析，不含复用的假想耗时', () => {
  assert.equal(out.avgMs, 6000, '(7000 + 6000 + 5000) / 3');
  assert.equal(out.max, 7000);
});

test('第一版本给出的数字要能被人工复核', () => {
  // 省下等待 = 复用次数 × 平均耗时
  assert.equal(out.savedMs, 1 * 6000, '一次复用 × 平均 6 秒');
});