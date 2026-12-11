// 情绪交接实验（2026-12-07）的回归测试。
//
// 这次动的是一条基本盘：判断对象从「助手会有什么感受」换成「这一轮她的处境」，
// emotion 从必填换成可选。基本盘改动最容易悄悄退回去，所以把四件事钉死：
//   ① 注入文案不再替模型断言情绪、不再指定参数
//   ② 候选列表清洗得住脏输入，且顺序就是给出的顺序
//   ③ express 的 emotion 真的不再必填
//   ④ 探针能算出采纳率与影子对照的差异
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildHintText, buildInjectedMessages, sanitizeEmotionList } from '../lib/observer.js';
import { summarizeProbe, shouldSampleShadow } from '../lib/emotion-probe.js';
import { parameters as expressParameters } from '../tools/express.js';

test('注入文案：读处境、给方向，但不替模型定情绪词', () => {
  const text = buildHintText(
    { moment: '她被测试弹窗打断，有点烦', need: '安抚', lean: ['抱歉', '心疼'], emotion: '抱歉' },
    ['弹窗', '截图'],
    '刚被打断',
    { scene: '被打断', tone: '安慰', intensity: 'medium' },
    'express',
  );
  assert.match(text, /这一轮调 express 配张图/);
  assert.match(text, /她要的是安抚/);
  assert.match(text, /emotion 可以不填，默认「抱歉」/);
  assert.match(text, /其它方向还有「心疼」/);
  // 关键回归点：这两个句式就是当年逼得模型花一段推理去反驳的源头。
  assert.doesNotMatch(text, /情绪参数用/);
  assert.doesNotMatch(text, /你似乎有些/);
  // 也不能矫枉过正：商量口实测无效，评价口也无效，得是动作。
  assert.doesNotMatch(text, /由你判断/);
  assert.doesNotMatch(text, /挺合适/);
});

test('注入文案：只给处境不给候选时，也不退回断言句式', () => {
  const text = buildHintText({ moment: '她刚跑通，来报喜', need: '一起乐', lean: [] }, [], '', {}, 'express');
  assert.match(text, /她刚跑通/);
  assert.match(text, /emotion 填你此刻真实的感受就行/);
  assert.doesNotMatch(text, /参考这几个方向/);
  assert.doesNotMatch(text, /你似乎有些/);
});

test('注入文案：只有一个候选时不写「其它方向」', () => {
  const text = buildHintText({ moment: '她在抱怨', need: '认同', lean: ['无奈'] }, [], '', {}, 'express');
  assert.match(text, /默认「无奈」/);
  assert.doesNotMatch(text, /其它方向还有/);
});

test('注入文案：旧调用（直接传情绪词）仍然能走，不崩', () => {
  const text = buildHintText('好奇', ['聊技术'], '聊得起劲', {}, 'express');
  assert.match(text, /想表达「好奇」/);
  assert.match(text, /聊得起劲/);
  assert.match(text, /这一轮调 express 配张图/);
});

test('注入提示：追加在最后一条用户消息上，不改原对象', () => {
  const messages = [
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '回应' },
    { role: 'user', content: '这一轮' },
  ];
  const out = buildInjectedMessages(messages, { moment: '她有点烦', need: '安抚', lean: ['抱歉'] }, [], '', {}, 'express');
  assert.equal(out.length, messages.length);
  assert.equal(messages[2].content, '这一轮', '原消息不能被改');
  assert.match(out[2].content, /她有点烦/);
});

test('候选清洗：去重、截长、限量，脏输入不炸', () => {
  assert.deepEqual(sanitizeEmotionList(['得意', '偷着乐', '得意']), ['得意', '偷着乐']);
  assert.deepEqual(sanitizeEmotionList('抱歉,心疼、想抱抱你，哭笑不得'), ['抱歉', '心疼', '想抱抱你']);
  assert.deepEqual(sanitizeEmotionList(['得意', '偷着乐', '抱歉', '心疼']), ['得意', '偷着乐', '抱歉']);
  assert.deepEqual(sanitizeEmotionList(null), []);
  assert.deepEqual(sanitizeEmotionList([{ a: 1 }, null, '  ']), []);
  // 超长的词按上限截断，不能把一条长句塞进候选
  assert.ok(sanitizeEmotionList(['一二三四五六七八九十十一十二'])[0].length <= 12);
});

test('express：emotion 不再是必填参数', () => {
  assert.deepEqual(expressParameters.required, []);
  assert.match(expressParameters.properties.emotion.description, /可选/);
});

test('探针：采纳率、自选词与照抄候选分别可算', () => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  const file = join(dir, 'probe.jsonl');
  const rows = [
    { type: 'decision', hasEmotion: true, injected: true, lean: ['抱歉', '心疼'], emotion: '抱歉' },
    { type: 'decision', hasEmotion: true, injected: true, lean: ['得意'], emotion: '得意' },
    { type: 'decision', hasEmotion: true, injected: false, lean: ['好奇'], emotion: '好奇' },
    { type: 'decision', hasEmotion: false, injected: false, lean: [] },
    { type: 'outcome', kind: 'express', emotionFrom: 'model', emotion: '无奈' },
    { type: 'outcome', kind: 'express', emotionFrom: 'lean', emotion: '得意' },
    { type: 'outcome', kind: 'unused', emotion: '抱歉' },
    { type: 'shadow', v1Emotion: '好奇', v2Lean: ['好奇', '无聊'], same: true },
    { type: 'shadow', v1Emotion: '好奇', v2Lean: ['抱歉'], same: false },
    { type: 'shadow', error: 'timeout' },
    { type: 'shadow', v1Emotion: '心疼', v2Lean: ['心疼'], same: true },
  ];
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  try {
    const s = summarizeProbe(file);
    assert.equal(s.decisions, 4);
    assert.equal(s.judged, 3, '判成有情绪的轮次');
    assert.equal(s.injected, 2, '真注入了的才算，被闸门拦下的不算');
    assert.equal(s.outcomes, 3);
    assert.equal(s.adopted, 2);
    assert.equal(s.adoptRate, 100); // 2 采纳 / 2 注入
    assert.equal(s.emotionFromModel, 1);
    assert.equal(s.emotionFromLean, 1);
    assert.equal(s.shadow, 3, '出错的影子记录不计入');
    assert.equal(s.shadowSame, 2);
    assert.equal(s.shadowSameRate, 66.7);
    assert.equal(s.byLeanTop['抱歉'], 1);
    assert.equal(s.byLeanTop['得意'], 1);
    assert.equal(s.byLeanTop['好奇'], 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('探针：文件不存在时给空表，不抛', () => {
  const s = summarizeProbe(join(tmpdir(), 'definitely-not-here', 'nope.jsonl'));
  assert.equal(s.decisions, 0);
  assert.equal(s.adoptRate, 0);
});

test('影子对照：没开就一轮都不跑，不把埋探针变成多花额度', () => {
  assert.equal(shouldSampleShadow(() => 0, 0), false);
  assert.equal(shouldSampleShadow(() => 0.999, 0), false);
});

test('影子对照：开了之后是概率采样，不是恒开', () => {
  assert.equal(shouldSampleShadow(() => 0, 0.5), true);
  assert.equal(shouldSampleShadow(() => 0.9, 0.5), false);
  assert.equal(shouldSampleShadow(() => 0.9, 1), true);
});
