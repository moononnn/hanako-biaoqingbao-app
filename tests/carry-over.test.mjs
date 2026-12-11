// 欠账（carry-over）的回归测试。
//
// 这件事的目的：让「设的配图频率」和「实际看到的配图频率」对得上。
// 漏掉的那张不往回合末尾补（位置会不一致），记成欠账，下一轮由模型正常调工具补，
// 位置照样在回复中段。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  rememberDebt, peekDebt, clearDebt, __resetDebtsForTests,
  DEBT_TTL_MS, DEBT_MAX_TRIES,
} from '../lib/carry-over.js';
import { buildHintText } from '../lib/observer.js';

const S = 'agents/hanako/sessions/demo.jsonl';

test('欠账：记了能取回，还了取不到', () => {
  __resetDebtsForTests();
  rememberDebt(S, { emotion: '无奈', lean: ['无奈', '疑惑'], moment: '她被卡住了' });
  const d = peekDebt(S);
  assert.equal(d.emotion, '无奈');
  assert.deepEqual(d.lean, ['无奈', '疑惑']);
  assert.equal(d.tries, 1);
  clearDebt(S);
  assert.equal(peekDebt(S), null);
});

test('欠账：半小时前的不再追', () => {
  __resetDebtsForTests();
  const t0 = 1_700_000_000_000;
  rememberDebt(S, { emotion: '无奈' }, t0);
  assert.ok(peekDebt(S, t0 + 60_000));
  assert.equal(peekDebt(S, t0 + DEBT_TTL_MS + 1), null);
});

test('欠账：反复没配上时次数累加，超上限不再提', () => {
  __resetDebtsForTests();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < DEBT_MAX_TRIES + 1; i++) {
    rememberDebt(S, { emotion: '无奈' }, t0 + i * 1000);
  }
  // 第三次记完 tries 已经是 3，超过上限 2，就不该再追了
  assert.equal(peekDebt(S, t0 + 5000), null);
});

test('欠账：没有会话路径时不崩、也不落记录', () => {
  __resetDebtsForTests();
  rememberDebt('', { emotion: '无奈' });
  assert.equal(peekDebt(''), null);
  clearDebt('');
});

test('注入文案：带着欠账时说明白，不让人以为要配两张', () => {
  const text = buildHintText(
    { moment: '她在等结果', need: '安抚', lean: ['期待'], debt: { emotion: '无奈', lean: ['无奈'] } },
    [], '', {}, 'express',
  );
  assert.match(text, /上一轮那张还欠着（「无奈」），一并补上/);
  assert.match(text, /这一轮调 express 配张图/);
});

test('注入文案：欠账只有候选没有 emotion 时也能写', () => {
  const text = buildHintText(
    { moment: '她在等结果', lean: ['期待'], debt: { lean: ['抱歉'] } },
    [], '', {}, 'express',
  );
  assert.match(text, /上一轮那张还欠着（「抱歉」）/);
});

test('注入文案：没欠账时一个字都不多写', () => {
  const text = buildHintText({ moment: '她在等结果', lean: ['期待'] }, [], '', {}, 'express');
  assert.doesNotMatch(text, /还欠着/);
});
