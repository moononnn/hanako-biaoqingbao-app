// lib/carry-over.js - 欠账：该配图却没配上的那一轮，记着，下一轮还。
//
// 为什么要这个（2026-12-11）：
// 宿主只有两个挂载点 —— 我在回复里调工具配的图挂在回复中段；回合结束后插消息只能落末尾。
// 自动补图走的是后者，于是同一件事有两种位置，用户不接受。
// 那就只走中段那条，但不能因此漏掉：漏掉的记成欠账，下一轮由我正常调工具补，
// 位置照样在中段。这样一来「设了 15% 的频率」最终就真的接近 15%，而不是「注入了但没配」。
//
// 三个刻意的取舍：
//   ① 只记在内存里，进程重启就没了 —— 欠账是「这一阵子的手感」，不是账本。
//   ② 有保质期（TTL）：半小时前那点情绪现在补已经没意义，过期就丢。
//   ③ 有次数上限：一直配不上（图库没贴切的）就一直提醒会烦，最多提醒两次。

const TTL_MS = 30 * 60 * 1000;
const MAX_TRIES = 2;

const debts = new Map();

function keyOf(sessionPath) {
  return String(sessionPath || '').trim();
}

/** 记一笔欠账：这一轮提醒过、但没配上。 */
export function rememberDebt(sessionPath, info = {}, now = Date.now()) {
  const key = keyOf(sessionPath);
  if (!key) return;
  const prev = debts.get(key);
  debts.set(key, {
    emotion: String(info.emotion || ''),
    lean: Array.isArray(info.lean) ? info.lean.slice(0, 3) : [],
    moment: String(info.moment || ''),
    need: String(info.need || ''),
    keywords: Array.isArray(info.keywords) ? info.keywords.slice(0, 5) : [],
    at: now,
    // 同一笔欠账被反复记（连续几轮都没配）时累加次数，超上限就不再提。
    tries: prev && now - prev.at < TTL_MS ? (prev.tries || 0) + 1 : 1,
  });
}

/** 取这一笔欠账；过期或已还清返回 null。 */
export function peekDebt(sessionPath, now = Date.now()) {
  const key = keyOf(sessionPath);
  if (!key) return null;
  const d = debts.get(key);
  if (!d) return null;
  if (now - d.at > TTL_MS) { debts.delete(key); return null; }
  if ((d.tries || 0) > MAX_TRIES) { debts.delete(key); return null; }
  return d;
}

/** 还上了（或者用户不再需要），清掉。 */
export function clearDebt(sessionPath) {
  const key = keyOf(sessionPath);
  if (key) debts.delete(key);
}

export function __resetDebtsForTests() { debts.clear(); }
export const DEBT_TTL_MS = TTL_MS;
export const DEBT_MAX_TRIES = MAX_TRIES;
