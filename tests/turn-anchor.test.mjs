// v0.8.1 回合锚点回归：App 环境拿不到 messageText 时，同一轮会连着发两张。
//
// 现场（2026-11-30 会话 01a22ba1）：同一轮里 stk_522 → 91 秒后 stk_348，下一轮 stk_488 → 292 秒后 stk_400。
// 两次都超过 same-turn 的 60 秒兜底窗，护栏完全没响。
//
// 锚点现在来自 agent/pre-step 钩子（每步都能拿到 messages），这里只测登记与取回，不碰宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const load = async (rel) => {
  const src = readFileSync(new URL(rel, import.meta.url), 'utf-8');
  return import('data:text/javascript;base64,' + Buffer.from(src, 'utf-8').toString('base64'));
};

const anchor = await load('../lib/turn-anchor.js');
const sameTurn = await load('../lib/same-turn.js');
const {
  rememberTurn, turnKeyOf, resolveTurnKey, resetTurns,
  sessionIdFromPath, toTurnKey, TURN_TTL_MS,
} = anchor;
const { isWithinSameTurn, markStickerSent, resetSameTurnWindow } = sameTurn;

const SID = '01a22ba1-06e0-7546-a13d-2b8e26d80796';
const PATH = 'C:\\hana\\agents\\hanako\\sessions\\2026-11-30T08-45-03-075Z_01a22ba1-06e0-7546-a13d-2b8e26d80796.jsonl';

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] });
const toolResult = (text) => ({ role: 'toolResult', content: [{ type: 'text', text }] });

test.beforeEach(() => { resetTurns(); resetSameTurnWindow(); });

test('会话路径能认出 sessionId，认不出就给 null', () => {
  assert.equal(sessionIdFromPath(PATH), SID);
  assert.equal(sessionIdFromPath('C:\\x\\nomatch.jsonl'), null);
  assert.equal(sessionIdFromPath('C:\\x\\a.txt'), null);
  assert.equal(sessionIdFromPath(null), null);
});

test('登记的是最后一条用户消息，助手与工具结果不参与', () => {
  assert.equal(rememberTurn(SID, [
    user('聊了几句，你看看效果？'),
    assistant('好'),
    toolResult('{"ok":true}'),
    user('但是感觉语调还是冷冷的。。。'),
    assistant('我认'),
  ]), '但是感觉语调还是冷冷的。。。');
  assert.equal(turnKeyOf(SID), '但是感觉语调还是冷冷的。。。');
});

test('💡 配图提示不是用户发言，不能顶掉真正的回合锚点', () => {
  assert.equal(rememberTurn(SID, [
    user('她发现同轮配了两张图'),
    assistant('我先看看'),
    { role: 'user', content: '💡 配图：她在查同轮重复配图的问题' },
    assistant('继续查'),
  ]), '她发现同轮配了两张图');
  assert.equal(turnKeyOf(SID), '她发现同轮配了两张图');
});

test('内容为字符串或数组都能取出文本，空白归一', () => {
  assert.equal(rememberTurn(SID, [{ role: 'user', content: '  带  空白  ' }]), '带 空白');
  assert.equal(toTurnKey('   '), null);
  assert.equal(rememberTurn('s2', [{ role: 'user', content: ['纯文本'] }]), '纯文本');
});

test('过期锚点自动作废，不拿半小时前的消息挡住现在这一轮', () => {
  const t0 = 1_000_000;
  rememberTurn(SID, [user('上一轮')], { now: t0 });
  assert.equal(turnKeyOf(SID, { now: t0 + TURN_TTL_MS - 1 }), '上一轮');
  assert.equal(turnKeyOf(SID, { now: t0 + TURN_TTL_MS + 1 }), null);
});

test('resolveTurnKey：宿主给 messageText 就用，否则按 sessionId 取登记值', () => {
  rememberTurn(SID, [user('文件里的回合')]);
  const fromText = resolveTurnKey({ messageText: ' 按钮通道给的 ', sessionPath: PATH });
  assert.equal(fromText.source, 'messageText');
  assert.equal(fromText.key, '按钮通道给的');

  const fromPre = resolveTurnKey({ messageText: null, sessionPath: PATH });
  assert.equal(fromPre.source, 'pre-step');
  assert.equal(fromPre.key, '文件里的回合');

  const none = resolveTurnKey({ messageText: null, sessionPath: 'C:\\x\\a.jsonl' });
  assert.equal(none.source, 'none');
  assert.equal(none.key, null);
});

test('回归：同一轮里多了十几条工具消息、隔 300 秒再调，第二张仍然被挡', () => {
  const t0 = 1_000_000;
  rememberTurn(SID, [user('聊了几句，你看看效果？')]);
  const first = resolveTurnKey({ sessionPath: PATH });
  markStickerSent('hanako', SID, { turnKey: first.key, now: t0 });

  // 这一轮里模型跑了一串工具，pre-step 每步都重登记，但用户消息没变
  let messages = [user('聊了几句，你看看效果？')];
  for (let i = 0; i < 12; i++) {
    messages = [...messages, assistant(`第 ${i} 步`), toolResult(`第 ${i} 步结果`)];
    rememberTurn(SID, messages);
  }
  assert.equal(isWithinSameTurn('hanako', SID, { turnKey: resolveTurnKey({ sessionPath: PATH }).key, now: t0 + 91_000 }), true);
  assert.equal(isWithinSameTurn('hanako', SID, { turnKey: resolveTurnKey({ sessionPath: PATH }).key, now: t0 + 292_000 }), true);
});

test('她真发了新消息：锚点变了，新回合放行第二张', () => {
  const t0 = 1_000_000;
  rememberTurn(SID, [user('聊了几句，你看看效果？')]);
  markStickerSent('hanako', SID, { turnKey: resolveTurnKey({ sessionPath: PATH }).key, now: t0 });

  rememberTurn(SID, [user('聊了几句，你看看效果？'), assistant('好'), user('你再看看效果？')]);
  assert.equal(isWithinSameTurn('hanako', SID, { turnKey: resolveTurnKey({ sessionPath: PATH }).key, now: t0 + 300_000 }), false);
});

test('平台另注的「💡 这轮很适合配张表情图」提醒不顶掉锚点，隔两分钟也挡得住第二张（2026-12-17 两窗口）', () => {
  const t0 = 1_000_000;
  const hostHint = '💡 这轮很适合配张表情图（不过别为了配图扭曲你想说的话）。 emotion 填「开心」「无语」「心疼」这类关系词；花名：小花 · 关系：伙伴';
  rememberTurn(SID, [user('行！就这样装进来吧！')]);
  const first = resolveTurnKey({ sessionPath: PATH });
  assert.equal(first.key, '行！就这样装进来吧！');
  markStickerSent('hanako', SID, { turnKey: first.key, now: t0 });
  // 工具跑了几步后，平台把提醒作为一条 role:'user' 消息挂到了末尾
  rememberTurn(SID, [
    user('行！就这样装进来吧！'), assistant('好'), toolResult('{ok:true}'),
    { role: 'user', content: hostHint },
  ]);
  const second = resolveTurnKey({ sessionPath: PATH });
  assert.equal(second.key, '行！就这样装进来吧！', '锚点必须还是用户原话');
  assert.equal(isWithinSameTurn('hanako', SID, { turnKey: second.key, now: t0 + 130_000 }), true, '超了两分钟宽限也该挡住第二张');
});
