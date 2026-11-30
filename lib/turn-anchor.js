// 回合锚点：同一轮里第二次发图要被挡住，靠的必须是「这一轮是哪条用户消息触发的」。
//
// 起因（实测）：App 环境下工具上下文里拿不到 messageText，same-turn 只剩 60 秒兜底窗。
// 2026-11-30 那条会话里，同一轮先发了 stk_522、隔 91 秒又发 stk_348；
// 下一轮先发 stk_488、隔 292 秒又发 stk_400。两次都超过 60 秒，兜底窗直接放过。
//
// 解法：不指望宿主传参，直接读会话文件尾部，取「最后一条用户消息」的 entry id。
// 同一条用户消息驱动的一整轮里，这个 id 不变，不管中间跑了多少步工具、隔了几分钟；
// 用户真发了新消息，id 才会变 —— 正是要的语义。
//
// 只读、只读尾部块，不解析整份会话；任何异常都返回 null，让调用方退回时间窗。
import { openSync, readSync, closeSync, fstatSync } from 'node:fs';

// 锚点前缀：和「用户消息文本」那种锚点区分开，日志里一眼能看出走的是哪条路。
export const TURN_ANCHOR_PREFIX = 'msg:';

// 尾部读多少字节：一条消息撑死几十 KB，256 KB 足够覆盖最后若干条。
const DEFAULT_TAIL_BYTES = 256 * 1024;

function readTail(filePath, maxBytes) {
  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (!size) return '';
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf-8');
  } finally {
    closeSync(fd);
  }
}

/**
 * 取会话文件里最后一条用户消息的 entry id。
 * 尾部块可能从一个半行开始，那一行解析失败直接跳过，不影响后面的行。
 * @returns {string|null} 形如 "msg:01a2..."，取不到返回 null
 */
export function lastUserTurnKey(sessionPath, { maxBytes = DEFAULT_TAIL_BYTES } = {}) {
  if (typeof sessionPath !== 'string' || !sessionPath) return null;
  let text;
  try {
    text = readTail(sessionPath, maxBytes);
  } catch {
    return null;
  }
  if (!text) return null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // 尾部块开头的半行，或写坏的行
    }
    const message = entry?.message;
    if (message?.role !== 'user') continue;
    const id = entry?.id || message?.id;
    if (typeof id === 'string' && id) return TURN_ANCHOR_PREFIX + id;
  }
  return null;
}

/**
 * 工具拿到的回合锚点：宿主给了用户消息文本就用它（插件版 ctx 有这一项），
 * 没给就从会话文件读。两条都拿不到返回 null，调用方退回 60 秒兜底窗。
 */
export function resolveTurnKey(ctx, deps = {}) {
  const read = deps.lastUserTurnKey || lastUserTurnKey;
  const text = ctx?.messageText;
  if (typeof text === 'string' && text.trim()) {
    return { key: text.replace(/\s+/g, ' ').trim().slice(0, 300), source: 'messageText' };
  }
  const key = read(ctx?.sessionPath, deps.readOptions || {});
  return key ? { key, source: 'session' } : { key: null, source: 'none' };
}
