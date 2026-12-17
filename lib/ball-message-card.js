// Paper-plane messages: immutable image/caption snapshots bound to one stream card.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileAtomic } from './atomic-store/index.js';
import { buildSemanticContext, buildPartnerStickerContext, sanitizeBallText } from './ball-core.js';
import { readAgentName } from './agent-name.js';
import { appendBoundedLog } from './log-trim.js';

export const BALL_MESSAGE_TYPE = 'paper-plane-image';
// 伙伴自己配的图走另一个 customType：卡片标题是宿主从清单里读的静态字段，
// 复用用户那张卡会把「你发出的表情包」安到伙伴头上。
export const PARTNER_MESSAGE_TYPE = 'partner-sticker';
// Host card ids must use this public runtime format; prefix/hash also includes the App namespace.
const ID = /^a_[0-9a-f]{20}$/;
const HASH = /^[a-f0-9]{64}$/;
const IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp' };
// v0.1.28 - 内联像素闸门，见 buildMessageCardPayload 里的长注释。
export const MAX_INLINE_IMAGE_BASE64 = 384 * 1024;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const rootOf = (dataDir) => path.join(dataDir, 'ball-message-cards');

export function readMessageCard(dataDir, id) {
  if (!ID.test(String(id || ''))) return null;
  try {
    const record = JSON.parse(fs.readFileSync(path.join(rootOf(dataDir), id + '.json'), 'utf8'));
    if (record.id !== id || !HASH.test(record.imageHash) || !record.sessionId || !IMAGE_EXT[record.mimeType]) return null;
    return record;
  } catch { return null; }
}

// ═══ 渲染认领：同一条图片记录只准一个卡片实例真的画出来 ═══
//
// 2026-10-09 实机：宿主把同一条 partner-sticker 消息在聊天流里挂了两个卡片实例
// （两个不同 surfaceSessionId，间隔 44ms 先后查同一条记录），于是同一张图被画了两遍。
// 根治要宿主不重复挂，我们改不了；这里只做兜底：先到的实例认领，后到的让位。
//
// 三个刻意的取舍：
//   ① 没带实例身份（instance 为空）的一律放行 —— 认不出自己是谁就别参与判定，
//      宁可重复一次，也不要把唯一一张图判没了。
//   ② 认领是租约不是永久的（CLAIM_TTL_MS），持有者不再来续期就自动过期，
//      后来者可以接管 —— 挡住的是「多画一张」，不能变成「图消失了」。
//   ③ 只在内存里。宿主重载 App 进程时这张表从头开始，谁先到谁画，正常路径零影响。
const CLAIM_TTL_MS = 6000;
export const RENDER_CLAIM_TTL_MS = CLAIM_TTL_MS;
const renderClaims = new Map();
const CLAIM_DIAGNOSTIC_VERSION = 'render-diag-0.2.5';
const claimModuleStartedAt = new Date().toISOString();

export function __resetRenderClaimsForTests() { renderClaims.clear(); }

// 认领一张图的渲染权。
// 返回 { claimed: true } 表示「你画」，{ claimed: false, holder } 表示「别人在画，让位」。
export function claimRenderSlot(recordId, instance, now = Date.now()) {
  const id = String(recordId || '');
  const key = String(instance || '').trim();
  // 过期条目顺手清掉，表本身很小，扫一遍比维护结构省事。
  for (const [entryId, entry] of renderClaims) {
    if (now - entry.at > CLAIM_TTL_MS) renderClaims.delete(entryId);
  }
  if (!key) return { claimed: true, holder: null };
  const held = renderClaims.get(id);
  if (held && held.key !== key) return { claimed: false, holder: held.key };
  renderClaims.set(id, { key, at: now, leaseId: randomUUID() });
  return { claimed: true, holder: key };
}

// 退出只能释放自己拿到的那次租约，迟到的退出请求不能删掉恢复后的新租约。
export function releaseRenderSlot(recordId, instance, leaseId) {
  const key = String(instance || '').trim();
  const held = renderClaims.get(String(recordId || ''));
  if (!key || !held || held.key !== key || held.leaseId !== leaseId) return false;
  renderClaims.delete(String(recordId));
  return true;
}

export function cardImagePath(dataDir, record) {
  if (!HASH.test(String(record?.imageHash || '')) || !IMAGE_EXT[record.mimeType]) throw new Error('无效的图片记录');
  return path.join(rootOf(dataDir), 'images', record.imageHash + IMAGE_EXT[record.mimeType]);
}

export function prepareMessageCard({ dataDir, sessionId, requestId, sticker, text, bytes, mimeType, sender = 'user', triggerTurn = true, agentId = '', emotion = '' }) {
  if (!dataDir || !sessionId || !requestId) throw new Error('消息定位信息不完整');
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error('图片为空或超过 20MB');
  if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'].includes(mimeType)) throw new Error('不支持的图片类型');
  const id = 'a_' + digest('biaoqingbao-app\0' + sessionId + '\0' + requestId).slice(0, 20);
  const imageHash = digest(bytes);
  const textValue = sanitizeBallText(text, 2000);
  const senderValue = sender === 'partner' ? 'partner' : 'user';
  const existing = readMessageCard(dataDir, id);
  if (!existing && fs.existsSync(path.join(rootOf(dataDir), id + '.json'))) throw new Error('旧发送记录损坏，不能确认是否已经送达');
  if (existing) {
    if (existing.imageHash !== imageHash || existing.text !== textValue) throw new Error('同一个发送编号对应了不同内容，请重新发送');
    return existing;
  }
  const record = { id, sessionId, imageHash, mimeType, text: textValue, sender: senderValue,
    customType: senderValue === 'partner' ? PARTNER_MESSAGE_TYPE : BALL_MESSAGE_TYPE,
    stickerId: String(sticker?.id || ''), agentId: String(agentId || ''), emotion: String(emotion || ''),
    feedback: null, feedbackKind: null, feedbackBase: null,
    createdAt: new Date().toISOString(), state: 'prepared',
    triggerTurn: triggerTurn !== false };
  fs.mkdirSync(path.join(rootOf(dataDir), 'images'), { recursive: true });
  try { fs.writeFileSync(cardImagePath(dataDir, record), bytes, { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  writeFileAtomic(path.join(rootOf(dataDir), id + '.json'), JSON.stringify(record));
  return record;
}

export function setMessageCardState(dataDir, record, state, entryId = null) {
  const next = { ...record, state, entryId };
  writeFileAtomic(path.join(rootOf(dataDir), record.id + '.json'), JSON.stringify(next));
  return next;
}

// v0.1.17 - 卡片上的喜欢/应景/不喜欢直接把反馈状态写回记录本身（卡片是它自己的账本）。
export function setMessageCardFeedback(dataDir, record, patch = {}) {
  const next = { ...record, ...patch };
  writeFileAtomic(path.join(rootOf(dataDir), record.id + '.json'), JSON.stringify(next));
  return next;
}

// 三键状态机（与悬浮球、旧卡一致）：同维度再点=取消，跨维度=叠加成 both，both 再点某维度=只剩另一维度。
export function nextPositiveKind(prevFeedback, prevKind, tapped) {
  const kind = prevKind === 'context' || prevKind === 'both' ? prevKind : 'image';
  if (prevFeedback !== 'positive') return tapped;
  if (kind === tapped) return null;
  if (kind === 'both') return tapped === 'image' ? 'context' : 'image';
  return 'both';
}

// v0.7.7 - 卡片反馈四态：positive / negative（整图降权）/ misfit（只压这个场景）/ null（无）。
// 同维度再点 = 取消；negative 和 misfit 是同一根轴上的两档，互相切换。
// 这里只管「点完应该是什么态」，账怎么撤、怎么写由调用方按状态差去做。
export function nextCardFeedbackState(prevFeedback, prevKind, tapped) {
  if (tapped === 'misfit') {
    return { feedback: prevFeedback === 'misfit' ? null : 'misfit', kind: null };
  }
  if (tapped === 'negative') {
    return { feedback: prevFeedback === 'negative' ? null : 'negative', kind: null };
  }
  const kind = nextPositiveKind(prevFeedback, prevKind, tapped);
  return { feedback: kind === null ? null : 'positive', kind };
}

// v0.1.30 - 卡片上的聊天记录。它的命只在「还没确认修改」这段时间里：
// 它是这次调整的案卷（聊了啥、当时给的建议、哪几条不要了），确认写完标签就没用了，
// 所以确认成功时清空、不长期存。读的时候一律重新过一遍，不信任盘上的形状。
export function readMessageCardChat(record) {
  const chat = record?.chat;
  if (!chat || typeof chat !== 'object') return null;
  const messages = (Array.isArray(chat.messages) ? chat.messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'bot') && typeof m.text === 'string' && m.text)
    .map((m) => ({ role: m.role, text: m.text }));
  return {
    messages,
    suggestion: chat.suggestion && typeof chat.suggestion === 'object' ? chat.suggestion : null,
    oldTags: chat.oldTags && typeof chat.oldTags === 'object' ? chat.oldTags : null,
    dropped: (Array.isArray(chat.dropped) ? chat.dropped : []).filter((f) => typeof f === 'string'),
    updatedAt: typeof chat.updatedAt === 'string' ? chat.updatedAt : '',
  };
}

// chat 传 null 就是销案（确认改完之后调）。
export function saveMessageCardChat(dataDir, record, chat) {
  if (!record?.id) return record;
  const next = { ...record, chat: chat ? { ...chat, updatedAt: new Date().toISOString() } : null };
  writeFileAtomic(path.join(rootOf(dataDir), record.id + '.json'), JSON.stringify(next));
  return next;
}

export function buildMessageCardPayload({ record, dataDir, bytes, sticker, triggerTurn = undefined }) {
  // v0.1.24 - 两张卡的归属文案必须分开：
  //   纸飞机是「用户发来的图」，伙伴配图是「你自己发出去的图」。
  //   共用纸飞机那段（「请理解用户消息」）会让伙伴把自己的图当成用户发来的，
  //   下一轮把图当新话题回应，语气也变成「你发图给我了」。
  const isPartner = record.sender === 'partner';
  // v0.1.28 - 图太大就不送像素，只送引用。
  //
  // 宿主把会话记录写进 jsonl 时有条保护：单条记录超过 1MB 就做一次「瘦身投影」，
  // 把超长字符串换成 `[omitted N chars by Hana session JSONL guard]` 这句占位文字。
  // 它的白名单只认 user / assistant 正式消息的 content 与 text —— 我们经
  // session:send-custom 投的 custom_message 不在白名单里，图片那串 base64 会被就地
  // 换成那句文字，而「这是一张图」的结构还留着。之后每一轮重建模型请求，都会把
  // 这句占位文字当图片 base64 发出去，模型解码失败，那个窗口从此每轮都报
  // 400 Invalid base64 data，而且投影结果写进了磁盘，重发多少次都救不回来。
  //
  // 与其赌宿主那条 1MB 的线，不如自己先设闸：base64 超过上限就只送文字。
  // 图路径和语义本来就在文字里，伙伴仍然知道自己发的是什么；卡片显示走自己的
  // 图片接口读文件，跟这里送不送像素无关，用户那边看不出区别。
  //
  // v0.1.43 - 伙伴自己配的图一律不送像素（纸飞机那条路照旧送）。
  // 这张图是伙伴自己刚选的，哪张、什么情绪它全知道，语义都在 buildPartnerStickerContext 里，
  // 再把像素喂回给它收益几乎为零，代价却是实打实的两笔：
  //   ① 落进jsonl 之后，一旦超 1MB 就触发宿主那次「瘦身投影」，
  //      图被换成占位文字，那个窗口从此每轮 400（2026-10-06 那场事故就是这么来的）；
  //   ② 就算不触发投影，每一轮重建模型请求都要重发几百 KB，一段对话配几十张图就撑爆上下文。
  // 真正需要「看懂像素」的是用户发来的图（要据此理解语义），那条路一个字没动。
  const base64 = bytes.toString('base64');
  const inlineImage = !isPartner && base64.length <= MAX_INLINE_IMAGE_BASE64;
  const text = [isPartner ? '你刚刚发出了这张表情包。' : (record.text || '（发送了一张表情包）'),
    '[attached_image: ' + cardImagePath(dataDir, record) + ']',
    isPartner ? buildPartnerStickerContext({ sticker }) : buildSemanticContext({ sticker })];
  if (isPartner) text.push('（上面只是这张图的路径和说明。像素没有送回给你——你不需要再看一遍自己刚选的那张。）');
  else if (!inlineImage) text.push('（这张图太大了，没有随这条消息一起送进来；上面的路径和说明是准的。）');
  return {
    sessionId: record.sessionId, scope: 'all',
    customType: record.customType || BALL_MESSAGE_TYPE,
    display: true,
    // 用户发的图要唤醒伙伴回话；伙伴自己配的图不该再触发一轮
    triggerTurn: triggerTurn === undefined ? (record.triggerTurn !== false) : triggerTurn !== false,
    details: { cardInstanceId: record.id },
    content: [
      { type: 'text', text: text.join('\n\n') },
      ...(inlineImage ? [{ type: 'image', data: base64, mimeType: record.mimeType }] : []),
    ],
  };
}

export async function deliverMessageCard({ ctx, dataDir, record, bytes, sticker }) {
  if (record.state === 'accepted') return { ok: true, entryId: record.entryId, reused: true };
  if (record.state === 'sending' || record.state === 'unknown') {
    return { ok: false, status: 409, error: '上一条消息可能已经送达，请先看一下对话，不要重复发送' };
  }
  setMessageCardState(dataDir, record, 'sending');
  let result;
  try {
    result = await ctx.bus.request('session:send-custom',
      buildMessageCardPayload({ record, dataDir, bytes, sticker }), { timeoutMs: 8000 });
  } catch (error) {
    try { setMessageCardState(dataDir, record, 'unknown'); } catch { /* Keep sending state: never replay blindly. */ }
    return { ok: false, status: 504, error: '投递结果尚未确认，消息可能已经送达，请先看一下对话：' + (error?.message || error) };
  }
  if (result?.ok !== true) {
    const state = result?.ok === false ? 'rejected' : 'unknown';
    setMessageCardState(dataDir, record, state);
    return { ok: false, status: 500, error: result?.error || 'Hana 没有确认这条消息已接纳，请先看一下对话' };
  }
  try { setMessageCardState(dataDir, record, 'accepted', result.entryId || null); }
  catch (error) { ctx?.log?.warn?.('[biaoqingbao-ball] 消息已接纳，但状态记录失败：' + (error?.message || error)); }
  return { ok: true, entryId: result.entryId || null };
}

export function registerMessageCardRoutes(app, dataDir) {
  // v0.1.30 - 卡片重放（切窗口回来、App 重装）后靠它把聊天记录拿回去。
  // 没有记录就返回 null，不是错误：本来就只有「还没确认修改」的卡才有。
  app.get('/api/message-card/chat', (c) => {
    const record = readMessageCard(dataDir, c.req.query('id'));
    if (!record) return c.json({ ok: false, error: '这条图片记录已不可用' }, 404);
    const chat = readMessageCardChat(record);
    return c.json({ ok: true, data: chat ? { ...chat, stickerId: record.stickerId || '' } : null });
  });
  app.get('/api/paper-plane-message', (c) => {
    const record = readMessageCard(dataDir, c.req.query('id'));
    if (!record) return c.json({ ok: false, error: '这条图片记录已不可用' }, 404);
    // 同一段对话里同时挂着第二个实例时（见 claimRenderSlot 的注释），它拿 duplicate=true，
    // 该实例就把自己收起来，别把同一张图再画一遍。
    const instance = String(c.req.query('instance') || '');
    const at = Date.now();
    const previous = renderClaims.get(record.id);
    const slot = claimRenderSlot(record.id, instance, at);
    // 只记身份长度与摘要，绝不把 surface 身份/凭据原文写进日志；记日志失败不影响放行结果。
    try {
      appendBoundedLog(path.join(dataDir, 'card-context-debug.log'), new Date(at).toISOString() + ' | CLAIM ' + JSON.stringify({
        version: CLAIM_DIAGNOSTIC_VERSION, view: String(c.req.query('view') || '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 40),
        pid: process.pid, moduleStartedAt: claimModuleStartedAt, recordId: record.id,
        instanceLength: instance.length, instanceHash: instance ? digest(instance.trim()) : null,
        previousHolderHash: previous ? digest(previous.key) : null,
        previousAgeMs: previous ? at - previous.at : null,
        claimed: slot.claimed, holderHash: slot.holder ? digest(slot.holder) : null,
      }) + '\n');
    } catch { /* 诊断不可写时保持原有认领行为 */ }
    // 2026-12-17 - 图库那边这张图已经被删了没有：卡片重载（切窗回来 / 重载 App）后靠它回到占位态。
    // 卡片记录里的图是发送时拷的一份副本，不跟着图库删除走；不查这一眼，删过的卡重载后又会把图画出来。
    let stickerGone = false;
    if (record.stickerId) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'stickers.json'), 'utf8'));
        stickerGone = Array.isArray(meta) && !meta.some((item) => item && item.id === record.stickerId);
      } catch { stickerGone = false; }
    }
    return c.json({ ok: true, data: { id: record.id, sessionId: record.sessionId, duplicate: slot.claimed === false,
      stickerGone,
      claimToken: slot.claimed && slot.holder ? renderClaims.get(record.id)?.leaseId ?? null : null,
      text: record.text, state: record.state, createdAt: record.createdAt,
      stickerId: record.stickerId || '', agentId: record.agentId || '', emotion: record.emotion || '',
      // v0.1.27 - 卡头标题要用伙伴的名字，但卡片只能读到记录本身，所以在接口里一次给全。
      agentName: readAgentName(record.agentId) || '',
      feedback: record.feedback || null, feedbackKind: record.feedbackKind || null,
      sender: record.sender === 'partner' ? 'partner' : 'user' } });
  });
  app.post('/api/paper-plane-message/release', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || !readMessageCard(dataDir, body.id)) return c.json({ ok: false, error: '图片记录已不可用' }, 404);
    return c.json({ ok: true, released: releaseRenderSlot(body.id, body.instance, body.claimToken) });
  });
  app.get('/api/paper-plane-message/image', (c) => {
    const record = readMessageCard(dataDir, c.req.query('id'));
    if (!record) return c.text('图片记录不可用', 404);
    try {
      c.header('Content-Type', record.mimeType);
      c.header('Cache-Control', 'private, max-age=86400');
      c.header('X-Content-Type-Options', 'nosniff');
      return c.body(fs.readFileSync(cardImagePath(dataDir, record)));
    } catch { return c.text('图片已不可用', 404); }
  });
}
