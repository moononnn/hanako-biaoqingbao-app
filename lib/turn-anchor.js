// 回合锚点：同一轮里第二次发图要被挡住，靠的必须是「这一轮是哪条用户消息触发的」。
//
// 起因（2026-11-30 实测）：App 环境下工具上下文里 messageId / messageText 永远是 null
// （宿主故意不给，模型自己发起的调用不对应哪条聊天消息），same-turn 只剩 60 秒兜底窗。
// 那条会话里同一轮先发 stk_522、隔 91 秒又发 stk_348；下一轮 stk_488、隔 292 秒又发 stk_400。
// 两次都超过 60 秒，兜底窗直接放过。
//
// 走过的两条死路，都别再走：
//   1. 读会话文件：App 进程读 <HANA_HOME>/agents/** 会 ERR_ACCESS_DENIED（实测日志），
//      声明了 app/sessions.read 也不给裸 fs；会话内容要走宿主 API，为一张图不值得。
//   2. 等宿主传 messageText：模型发起的调用里它恒为 null，等不到。
//
// 现在的做法：agent/pre-step 钩子每步都能拿到完整 messages 和 sessionId，
// 在那里把「最后一条用户消息」的文本锚点登记进进程内表；express 按 sessionId 取回来。
// 同一轮里这个锚点不变（用户没发新消息），用户真发了新消息锚点才变 —— 正是要的语义。
export const TURN_TTL_MS = 30 * 60 * 1000;

// observer 追加到消息末尾的 💡 配图提示也是 role:'user'。它不是「用户又说了新话」，
// 不能拿它当回合锚点，否则一轮里多走几步，锚点就变成了提示文本，同轮护栏失效。
// （2026-12-16：同轮配出两张图，就是这个锚点被提示文本劫了。）
// 2026-12-17：平台还会另注一条「💡 这轮很适合配张表情图…」的提醒（不是本 App 的 observer 文案，
// 末尾带「花名：… · 关系：…」），它同样是 role:'user'。两个窗口（本会话 + tigexing 窗口）
// 隔了一分多钟又各发一张，就是它把锚点换了、超过两分钟宽限后被放行。
export const STICKER_NUDGE_MARK = '💡 配图：';
export const PLATFORM_NUDGE_MARK = '这轮很适合配张表情图';

/** 是不是「提醒用表情包」的非用户发言（本 App observer 的或平台另注的）。 */
export function isStickerNudgeText(text) {
  if (typeof text !== 'string') return false;
  return text.includes(STICKER_NUDGE_MARK) || text.includes(PLATFORM_NUDGE_MARK);
}

const NO_SPACE = /\s+/g;

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue; }
    if (!part || typeof part.text !== 'string') continue;
    // 图片、文件那些块不参与锚点，否则同一张图换一次描述就算新回合
    if (part.type && part.type !== 'text') continue;
    parts.push(part.text);
  }
  return parts.join(' ');
}

/**
 * 把一条用户消息压成稳定的锚点文本。取不到 / 全是空白返回 null。
 */
export function toTurnKey(messageText, limit = 300) {
  if (typeof messageText !== 'string') return null;
  const normalized = messageText.replace(NO_SPACE, ' ').trim();
  if (!normalized) return null;
  return normalized.slice(0, limit);
}

/** sessionId -> { key, at }，进程内、不写盘；插件重载后自动清空。 */
const turns = new Map();
const MAX_TRACKED = 200;

/**
 * 每步模型调用前登记这一轮的锚点（agent/pre-step 里调用）。
 * @param {string} sessionId
 * @param {Array} messages 宿主给 pre-step 的消息数组（注入前的那份）
 * @param {{now?: number}} [opts]
 */
export function rememberTurn(sessionId, messages, opts = {}) {
  if (!sessionId || !Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    const rawText = textOfContent(message.content);
    // 跳过我们自己注入的 💡 配图提示（以及平台另注的那种提醒）：它们不是用户说的话
    if (isStickerNudgeText(rawText)) continue;
    const key = toTurnKey(rawText);
    if (!key) continue;
    const now = typeof opts.now === 'number' ? opts.now : Date.now();
    if (turns.size >= MAX_TRACKED && !turns.has(sessionId)) {
      for (const [id, rec] of turns) {
        if (now - rec.at >= TURN_TTL_MS) turns.delete(id);
      }
      while (turns.size >= MAX_TRACKED) {
        const oldest = turns.keys().next().value;
        if (oldest === undefined) break;
        turns.delete(oldest);
      }
    }
    turns.set(sessionId, { key, at: now });
    return key;
  }
  return null;
}

/** 取这一轮的锚点；过期或没登记过返回 null。 */
export function turnKeyOf(sessionId, opts = {}) {
  if (!sessionId) return null;
  const rec = turns.get(sessionId);
  if (!rec) return null;
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  if (now - rec.at > TURN_TTL_MS) {
    turns.delete(sessionId);
    return null;
  }
  return rec.key;
}

/**
 * 从会话路径里认 sessionId：<时间戳>_<sessionId>.jsonl（宿主的命名方式）。
 * 认不出来返回 null，调用方退回时间窗。
 */
export function sessionIdFromPath(sessionPath) {
  if (typeof sessionPath !== 'string' || !sessionPath) return null;
  const base = sessionPath.split(/[\\/]/).pop() || '';
  if (!base.toLowerCase().endsWith('.jsonl')) return null;
  const stem = base.slice(0, -'.jsonl'.length);
  const cut = stem.lastIndexOf('_');
  if (cut < 0) return null;
  const id = stem.slice(cut + 1);
  return id || null;
}

/**
 * 工具拿到的回合锚点：宿主给了 messageText 就用它（按钮通道会给），
 * 否则按 sessionId 取 pre-step 登记的锚点。都拿不到返回 null，调用方退回 60 秒兜底窗。
 */
export function resolveTurnKey(ctx, deps = {}) {
  const {
    lookup = turnKeyOf,
    sessionIdOf = sessionIdFromPath,
  } = deps;
  const text = ctx?.messageText;
  if (typeof text === 'string' && text.trim()) {
    return { key: toTurnKey(text), source: 'messageText' };
  }
  const sessionId = ctx?.sessionId || sessionIdOf(ctx?.sessionPath);
  const key = lookup(sessionId);
  return key ? { key, source: 'pre-step' } : { key: null, source: 'none' };
}

/** 仅供测试清理进程内状态。 */
export function resetTurns() {
  turns.clear();
}
