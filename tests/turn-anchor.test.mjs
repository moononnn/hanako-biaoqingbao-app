// v0.8.1 回合锚点回归：App 环境拿不到 messageText 时，靠会话文件里的最后一条用户消息失守。
//
// 现场（2026-11-30 会话 01a22ba1）：同一轮里 stk_522 → 91 秒后 stk_348，下一轮 stk_488 → 292 秒后 stk_400。
// 两次都超过 same-turn 的 60 秒兜底窗，护栏完全没响。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const load = async (rel) => {
  const src = readFileSync(new URL(rel, import.meta.url), 'utf-8');
  return import('data:text/javascript;base64,' + Buffer.from(src, 'utf-8').toString('base64'));
};

const anchor = await load('../lib/turn-anchor.js');
const sameTurn = await load('../lib/same-turn.js');
const { lastUserTurnKey, resolveTurnKey, TURN_ANCHOR_PREFIX } = anchor;
const { isWithinSameTurn, markStickerSent, resetSameTurnWindow } = sameTurn;

const dir = mkdtempSync(join(tmpdir(), 'bqb-turn-anchor-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const entry = (id, role, text) => JSON.stringify({
  type: 'message',
  id,
  timestamp: '2026-11-30T12:37:47.000Z',
  message: { role, content: [{ type: 'text', text }] },
});

const writeSession = (name, lines) => {
  const p = join(dir, name);
  writeFileSync(p, lines.join('\n') + '\n', 'utf-8');
  return p;
};

test('取到最后一条用户消息的 id，助手与工具结果不参与', () => {
  const p = writeSession('a.jsonl', [
    entry('u1', 'user', '聊了几句，你看看效果？'),
    entry('a1', 'assistant', '好'),
    entry('t1', 'toolResult', '{"ok":true}'),
    entry('u2', 'user', '但是感觉语调还是冷冷的。。。'),
    entry('a2', 'assistant', '我认'),
  ]);
  assert.equal(lastUserTurnKey(p), TURN_ANCHOR_PREFIX + 'u2');
});

test('尾部块从半行开始也能找到（截断行跳过，不整体失败）', () => {
  const p = writeSession('b.jsonl', [
    entry('u1', 'user', '前一回合'),
    '{"type":"message","id":"cut',
    entry('u2', 'user', '这一回合'),
  ]);
  assert.equal(lastUserTurnKey(p), TURN_ANCHOR_PREFIX + 'u2');
});

test('没有用户消息、文件不存在、会话路径为空都返回 null', () => {
  const p = writeSession('c.jsonl', [entry('a1', 'assistant', '只有助手说话')]);
  assert.equal(lastUserTurnKey(p), null);
  assert.equal(lastUserTurnKey(join(dir, 'nope.jsonl')), null);
  assert.equal(lastUserTurnKey(''), null);
  assert.equal(lastUserTurnKey(null), null);
});

test('宿主给了 messageText 就用它，没给才读文件', () => {
  const p = writeSession('d.jsonl', [entry('u9', 'user', '文件里的回合')]);
  const fromText = resolveTurnKey({ messageText: '  带  空白  ', sessionPath: p });
  assert.equal(fromText.source, 'messageText');
  assert.equal(fromText.key, '带 空白');
  const fromFile = resolveTurnKey({ messageText: null, sessionPath: p });
  assert.equal(fromFile.source, 'session');
  assert.equal(fromFile.key, TURN_ANCHOR_PREFIX + 'u9');
  const none = resolveTurnKey({});
  assert.equal(none.source, 'none');
  assert.equal(none.key, null);
});

test('回归：同一轮隔 300 秒再调，文件锚点照样挡住第二张', () => {
  resetSameTurnWindow();
  const p = writeSession('e.jsonl', [
    entry('u1', 'user', '聊了几句，你看看效果？'),
    entry('u2', 'user', '但是感觉语调还是冷冷的。。。'),
  ]);
  const t0 = 1_000_000;
  const first = resolveTurnKey({ sessionPath: p });
  markStickerSent('hanako', p, { turnKey: first.key, now: t0 });

  // 会话文件在这一轮里没有新用户消息，尾部锚点不变，隔多久都算同一轮
  assert.equal(isWithinSameTurn('hanako', p, { turnKey: resolveTurnKey({ sessionPath: p }).key, now: t0 + 91_000 }), true);
  assert.equal(isWithinSameTurn('hanako', p, { turnKey: resolveTurnKey({ sessionPath: p }).key, now: t0 + 292_000 }), true);

  // 她真发了新消息：新回合，放行
  writeSession('e.jsonl', [
    entry('u1', 'user', '聊了几句，你看看效果？'),
    entry('u2', 'user', '但是感觉语调还是冷冷的。。。'),
    entry('u3', 'user', '你再看看效果？'),
  ]);
  assert.equal(isWithinSameTurn('hanako', p, { turnKey: resolveTurnKey({ sessionPath: p }).key, now: t0 + 300_000 }), false);
});
