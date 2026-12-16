// tests/turn-verdict-cache.test.mjs
//
// 覆盖 2026-12-01「同一回合只判一次」这批提速改动：
//   1. 回合指纹：同一回合里模型多走几步时不变化，新用户消息就变化
//   2. 缓存命中时不再调辅助模型（一个回合只付一次等待）
//   3. 判定为「不配图」的回合同样不再重复分析
//
// 背景：agent/pre-step 每步都会回调一次。老实现每步都重新问一次辅助模型，
// 实测同一回合连等 17.6s / 11.3s / 18s / 11.7s / 6.2s / 6.7s / 5.6s / 22s。
// 这些等待串行挡在回复正文之前，是「装了表情包以后回话变慢」的直接来源。

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';

// 必须赶在 import 之前：shared.js 模块加载时就按这个变量定下数据目录
const DATA_DIR = path.join(os.tmpdir(), `bqb-turn-cache-${process.pid}`);
mkdirSync(DATA_DIR, { recursive: true });
process.env.BQB_DATA_DIR = DATA_DIR;

// 把配置写成「辅助模型可用 + 本伙伴 100% 频率」，
// 让一遍真的走到底，才能验证第二次是不是真的没再发请求。
writeFileSync(path.join(DATA_DIR, 'text-config.json'), JSON.stringify({
  enabled: true,
  source: 'custom',
  customBaseUrl: 'https://example.invalid/v1',
  customApiKey: 'test-key',
  customModel: 'test-model',
}), 'utf-8');
writeFileSync(path.join(DATA_DIR, 'agent-freq.json'), JSON.stringify({
  version: 2,
  global_enabled: true,
  code_enabled: true,
  default_daily: 100,
  default_task: 100,
  agents: { hanako: { enabled: true, daily: 100, task: 100 } },
}), 'utf-8');

const observer = await import('../lib/observer.js');

// ── 构造一段像真会话的消息：user 一句话，后面跟着工具往返 ──
const userMsg = { role: 'user', content: '今天被放鸽子了，气死我了' };
const assistantToolCall = { role: 'assistant', content: [{ type: 'tool_use', name: 'read', input: { path: 'x' } }] };
const toolResult = { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] };

const SESSION = { sessionId: '01a2311d-1d17-7320-bf4f-fe7ce3582238', sessionPath: 'C:\\fake\\sessions\\s.jsonl' };

/** 假的 fetch：数一数到底发了几次请求，返回一份合格的情绪判定。 */
function makeFetch(counter, verdict = { has_emotion: true, emotion: '委屈', keywords: ['放鸽子'], scene: '被放鸽子', tone: '吐槽', intensity: 'medium', scene_type: '闲聊', reason: '被放鸽子' }) {
  return async () => {
    counter.calls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: JSON.stringify(verdict) } }] };
      },
      async text() { return ''; },
    };
  };
}

function makeCtx(counter, verdict) {
  return { network: { fetch: makeFetch(counter, verdict) } };
}

test('回合指纹：同一回合多走几步时保持不变', () => {
  const base = [userMsg];
  const step2 = [userMsg, assistantToolCall, toolResult];
  const step3 = [userMsg, assistantToolCall, toolResult, assistantToolCall, toolResult];
  const fp1 = observer.turnFingerprint(base);
  assert.ok(fp1, '应该能算出指纹');
  assert.equal(observer.turnFingerprint(step2), fp1);
  assert.equal(observer.turnFingerprint(step3), fp1);
});

test('回合指纹：用户又说了一句就换了一把', () => {
  const first = [userMsg, assistantToolCall, toolResult];
  const second = [...first, { role: 'assistant', content: [{ type: 'text', text: '别气了' }] }, { role: 'user', content: '嗯' }];
  assert.notEqual(observer.turnFingerprint(second), observer.turnFingerprint(first));
});

test('回合指纹：没有用户消息时给空串，不进缓存', () => {
  assert.equal(observer.turnFingerprint([]), '');
  assert.equal(observer.turnFingerprint([assistantToolCall]), '');
  assert.equal(observer.turnFingerprint(null), '');
});

test('回合指纹：跳过只有工具结果的空 user 消息，取真正那句话', () => {
  const msgs = [{ role: 'user', content: '原话' }, assistantToolCall, toolResult];
  const fpWithToolResult = observer.turnFingerprint(msgs);
  const fpOnlyUser = observer.turnFingerprint([{ role: 'user', content: '原话' }]);
  assert.equal(fpWithToolResult, fpOnlyUser);
});

test('回合指纹：💡 配图提示也是 role:user，不能当成用户说了新话', () => {
  const base = [userMsg, assistantToolCall, toolResult];
  const fp0 = observer.turnFingerprint(base);
  const nudged = [...base, { role: 'user', content: '💡 配图：大概想表达「委屈」' }, assistantToolCall, toolResult];
  assert.equal(observer.turnFingerprint(nudged), fp0);
});

test('同一回合第二步起不再调辅助模型', async () => {
  observer.__resetTurnVerdicts();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter);

  // 第一步：全新回合，要真问一次
  const first = await observer.observeBeforeStep({
    ctx,
    messages: [userMsg],
    session: SESSION,
  });
  assert.equal(counter.calls, 1, '第一步应该问一次辅助模型');
  assert.ok(first?.messages, '第一步应该带回注入后的消息');

  // 同一个回合，模型接着调工具，宿主又回调两次
  const second = await observer.observeBeforeStep({
    ctx,
    messages: [userMsg, assistantToolCall, toolResult],
    session: SESSION,
  });
  const third = await observer.observeBeforeStep({
    ctx,
    messages: [userMsg, assistantToolCall, toolResult, assistantToolCall, toolResult],
    session: SESSION,
  });

  assert.equal(counter.calls, 1, '后续步不许再问一次模型');
  assert.ok(second?.messages, '第二步仍然要带上配图提示');
  assert.ok(third?.messages, '第三步仍然要带上配图提示');
  // 复用的情绪要和第一步一致（同一句话不会一步之内换个情绪）
  assert.match(JSON.stringify(third.messages.at(-1).content), /委屈/);
});

test('新的一句用户消息会重新分析', async () => {
  observer.__resetTurnVerdicts();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter);

  await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  await observer.observeBeforeStep({ ctx, messages: [userMsg, assistantToolCall, toolResult], session: SESSION });
  assert.equal(counter.calls, 1);

  const nextTurn = [
    userMsg, assistantToolCall, toolResult,
    { role: 'assistant', content: [{ type: 'text', text: '别气了' }] },
    { role: 'user', content: '算了，我去吃饭' },
  ];
  await observer.observeBeforeStep({ ctx, messages: nextTurn, session: SESSION });
  assert.equal(counter.calls, 2, '新回合要重新问一次');
});

test('判定为不配图的回合，后续步也不再重复分析', async () => {
  observer.__resetTurnVerdicts();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter, { has_emotion: false, emotion: '', keywords: [], scene_type: '正事', reason: '纯技术讨论' });

  const first = await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  assert.equal(counter.calls, 1);
  assert.equal(first, undefined, '没情绪就不注入');

  const second = await observer.observeBeforeStep({
    ctx,
    messages: [userMsg, assistantToolCall, toolResult],
    session: SESSION,
  });
  assert.equal(counter.calls, 1, '不配图也是这回合的结论，不许再等一遍');
  assert.equal(second, undefined);
});

test('辅助模型失败也记一笔，后续步不再白等', async () => {
  observer.__resetTurnVerdicts();
  let calls = 0;
  const ctx = {
    network: {
      fetch: async () => {
        calls += 1;
        throw new Error('network down');
      },
    },
  };

  const first = await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  assert.equal(first, undefined);
  const afterFirst = calls;

  const second = await observer.observeBeforeStep({
    ctx,
    messages: [userMsg, assistantToolCall, toolResult],
    session: SESSION,
  });
  assert.equal(calls, afterFirst, '失败过的回合不该让后面每一步都再失败一次');
  assert.equal(second, undefined);
});

// ══════════════════════════════════════════════════════════
//  缓存本身的边界：会话隔离、过期、注入登记
//
//  这三项都不会报错，只会让行为静默跑偏：
//  跨会话串味 → 别人的情绪被用在这个会话上；不过期 → 旧判定一直挂在那里；
//  复用不登记 → 模型没发图时 post-assistant 不会补发，图就凭空少了。
// ══════════════════════════════════════════════════════════

const OTHER_SESSION = {
  sessionId: '01a29999-aaaa-7000-bf4f-000000000001',
  sessionPath: 'C:\\fake\\sessions\\other.jsonl',
};

test('不同会话的同一句话互不干扰', async () => {
  observer.__resetTurnVerdicts();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter);

  await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  assert.equal(counter.calls, 1);

  // 另一个会话说了同一句话：不共享缓存，得自己问一次
  const other = await observer.observeBeforeStep({ ctx, messages: [userMsg], session: OTHER_SESSION });
  assert.equal(counter.calls, 2, '另一个会话不能白拿别人的判定');
  assert.ok(other?.messages);
});

test('缓存过了 30 分钟就失效，同一句话会重新分析', async () => {
  observer.__resetTurnVerdicts();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter);

  await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  assert.equal(counter.calls, 1);

  const realNow = Date.now;
  Date.now = () => realNow() + 31 * 60 * 1000;
  try {
    await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  } finally {
    Date.now = realNow;
  }
  assert.equal(counter.calls, 2, '过期后应该重新问一次，不能拿半小时前的旧判定糊弄');
});

test('长回合里缓存一直有效：90 秒不会让它过期', async () => {
  // Code 页一个任务回合能跑半小时（实测最长 80 步）。
  // 90 秒 TTL 的时代，这类回合平均又问 3.9 次、最多 20 次，提速在长回合里几乎漏光。
  observer.__resetTurnVerdicts();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter);

  await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  assert.equal(counter.calls, 1);

  const realNow = Date.now;
  Date.now = () => realNow() + 5 * 60 * 1000;
  try {
    await observer.observeBeforeStep({
      ctx,
      messages: [userMsg, assistantToolCall, toolResult],
      session: SESSION,
    });
  } finally {
    Date.now = realNow;
  }
  assert.equal(counter.calls, 1, '回合还没结束，五分钟后再走一步也不该重新问');
});

test('复用路径也要登记注入记录（不然 post-assistant 不会补发）', async () => {
  observer.__resetTurnVerdicts();
  const pseudo = await import('../lib/pseudo-tag.js');
  pseudo.__resetInjectionsForTests?.();
  const counter = { calls: 0 };
  const ctx = makeCtx(counter);

  await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
  const first = pseudo.peekInjection(SESSION.sessionPath);
  assert.equal(first?.emotion, '委屈', '第一步要登记情绪，补发才有依据');

  // 第二步走复用：开头会 clearInjection，复用路径必须把它补回去
  const second = await observer.observeBeforeStep({
    ctx,
    messages: [userMsg, assistantToolCall, toolResult],
    session: SESSION,
  });
  assert.equal(counter.calls, 1, '复用不该再问模型');
  assert.ok(second?.messages);
  const again = pseudo.peekInjection(SESSION.sessionPath);
  assert.equal(again?.emotion, '委屈', '复用路径忘了登记的话，模型不发图就永远没人补');
});

// ══════════════════════════════════════════════════════════
//  频率抽签必须保持每步独立（这一批改动的红线）
//
//  提速只允许从「别重复问模型」上拿。抽签一旦合并成一回合一次，
//  配图率就不再是用户配的那个数：一个回合走 8 步，老版实际配图率是
//  1-(1-p)^8，90% 那档接近 100%；合并后只剩 90%，50% 那档直接拦腰砍。
// ══════════════════════════════════════════════════════════

test('频率为 0 时三步都不抽中，一次模型都不问', async () => {
  observer.__resetTurnVerdicts();
  const shared = await import('../lib/shared.js');
  shared.writeAgentFreq({
    version: 2, global_enabled: true, code_enabled: true,
    default_daily: 0, default_task: 0,
    agents: { hanako: { enabled: true, daily: 0, task: 0 } },
  });
  try {
    const counter = { calls: 0 };
    const ctx = makeCtx(counter);
    const steps = [
      [userMsg],
      [userMsg, assistantToolCall, toolResult],
      [userMsg, assistantToolCall, toolResult, assistantToolCall, toolResult],
    ];
    for (const msgs of steps) {
      const r = await observer.observeBeforeStep({ ctx, messages: msgs, session: SESSION });
      assert.equal(r, undefined, '没抽中就不该注入');
    }
    assert.equal(counter.calls, 0, '没抽中连模型都不该问');
  } finally {
    shared.writeAgentFreq({
      version: 2, global_enabled: true, code_enabled: true,
      default_daily: 100, default_task: 100,
      agents: { hanako: { enabled: true, daily: 100, task: 100 } },
    });
  }
});

test('没抽中的步不写缓存，后面抽中仍能正常分析（不把频率偷换成一次）', async () => {
  observer.__resetTurnVerdicts();
  const shared = await import('../lib/shared.js');
  // 用 1% 保证第一步大概率抽不中；抽不中就什么都不写，不留下「这回合不配图」的结论。
  shared.writeAgentFreq({
    version: 2, global_enabled: true, code_enabled: true,
    default_daily: 1, default_task: 1,
    agents: { hanako: { enabled: true, daily: 1, task: 1 } },
  });
  try {
    const counter = { calls: 0 };
    const ctx = makeCtx(counter);
    // 连跑 1000 步：1% 频率下每步独立抽签，200 步全不中的概率仍有 13%（会偶发假红），到 1000 步才降到万分之四。
    for (let i = 0; i < 1000; i += 1) {
      await observer.observeBeforeStep({ ctx, messages: [userMsg], session: SESSION });
      if (counter.calls > 0) break;
    }
    assert.ok(counter.calls > 0, '1% 抽 1000 次都没中，说明抽签被打断了');
  } finally {
    shared.writeAgentFreq({
      version: 2, global_enabled: true, code_enabled: true,
      default_daily: 100, default_task: 100,
      agents: { hanako: { enabled: true, daily: 100, task: 100 } },
    });
  }
});