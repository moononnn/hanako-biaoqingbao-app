// express.js - 极简情绪表达工具
// 助手传一个情绪词 -> 插件匹配标签 + 语义向量 -> 返回最佳表情包
// v0.16.0：加向量检索双通道（标签打分 + 语义相似度）
// v0.17.4-share: 公共常量和工具函数从 lib/shared.js 导入
// v0.32.3：加 stickerId 可选参数，有 stickerId 时跳过匹配直接发指定图；
//          prefs.vetoed 仍生效；cooldown/pushRecent/logDecision 照常走。
import { readFile, copyFile, mkdir, chmod, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import {
  DATA_DIR as dataDir, STICKERS_DIR as stickersDir,
  PREFERENCES_FILE, DECISION_LOG_FILE, VECTORS_FILE,
  HANA_HOME, MIME_MAP,
  readEmbeddingConfig, resolveEmbeddingApi, generateEmbeddings,
  cosineSimilarity, readVectors, readAgentFreq, isAutoImageEnabled, getAgentFreqSettings,
  markAgentStickerCooldown, resolveAgentId, collectPrefsForEmotion, atomicWriteJson, prefsScoreBonus,
  sanitizeTag,
} from '../lib/shared.js';
import { TAG_TO_GROUP, EMOTION_SYNONYMS, resolveEmotionFactor } from '../lib/emotion-groups.js';
import {
  familiesOfEmotion, termsOfFamilies, familyOf, isMockSticker, SINCERE_FAMILIES, MOCK_PENALTY,
} from '../lib/emotion-families.js';
import { getAgentDialectBias } from '../lib/dialect-bridge.js';
import { fitDecision } from '../lib/smart-fit.js';
import { imageSizeFromBuffer } from '../lib/image-size.js';
import { safeStickerPath } from '../lib/ball-core.js';
import { isWithinSameTurn, markStickerSent } from '../lib/same-turn.js';
import { resolveTurnKey } from '../lib/turn-anchor.js';
import { recordRecentMatch } from '../lib/recent-match.js';
import { readContextFits, readContextMisfits } from '../lib/context-feedback.js';
import { readAgentFits, readAgentFitBoosts } from '../lib/agent-fit-notes.js';
import { hasAdoptedUsage, scoreUsageMeaning } from '../lib/sticker-usage.js';
import { verifyPick, buildCandidateList } from '../lib/pick-verify.js';
import { isOccasionLocked, queryOccasionSet } from '../lib/occasion-gate.js';
import { peekInjection } from '../lib/pseudo-tag.js';
import { recordOutcome } from '../lib/emotion-probe.js';
import { clearDebt } from '../lib/carry-over.js';
import { readExposureStats, recordSuccessfulExposure, rerankWithExploration } from '../lib/exposure.js';
import {
  readGroupStore,
  filterStickersForAgent,
  getAgentGroupConfig,
  getKnownGroupIds,
  getGroupPreferenceBonus,
  getStickerGroupIds,
} from '../lib/sticker-groups.js';

const OUTPUT_DIR_CFG = join(dataDir, 'output-dir.json');
const NATIVE_MEDIA_MIN_VERSION = [0, 679, 0];

const recentlyUsedByAgent = new Map(); // v0.19.5 - 最近使用按助手隔离，避免不同助手互相影响去重
const MAX_RECENT = 5;

// 2026-10-17 - 分段耗时打点：宿主报过一次 30 秒工具超时，但不知道卡在哪一段。
// 只写 probe.log，不影向任何分支，出错静默。
function probeTiming(line) {
  try {
    appendFileSync(join(dataDir, 'probe.log'), `${new Date().toISOString()} [express] ${line}\n`, 'utf-8');
  } catch { /* 日志写不进去不能影响发图 */ }
}

function getRecent(agentId) {
  return recentlyUsedByAgent.get(agentId) || [];
}

function pushRecent(agentId, id) {
  const list = getRecent(agentId);
  list.push(id);
  if (list.length > MAX_RECENT) list.shift();
  recentlyUsedByAgent.set(agentId, list);
}

// v0.16.0 - 情绪词向量缓存（避免同一情绪词反复调 API）
const emotionVectorCache = new Map();
const EMOTION_CACHE_MAX = 50;

// v0.18.0 - 调一次 embedding API 取单个情绪词的向量
async function generateEmbedding(text) {
  const result = await generateEmbeddings(text);
  if (result?.ok && result.data?.[0]) return result.data[0];
  return null;
}

// v0.18.0 - 从 shared.js 读取已缓存的向量表
async function readVectorsCached() {
  return readVectors();
}

// v0.19.5 - 向量打分纯函数（供 execute 与单元测试复用）
// ⚠️ 副作用契约：原地修改 scored 数组（叠加 _score、补充新项）并返回同一个数组；
// 调用方依赖此行为，改动返回值语义前必须先改 execute。
// v0.25.0 - 新增 prefs 参数：向量补充通道同样应用偏好惩罚（修复 veto/不喜欢绕道向量通道钻回来的漏洞）
// v0.2.13 - 向量兜底分两档：标签通道 0 命中（纯语义兜底）时收紧，避免把「方向反」的图捞进来。
//   实测起因：「关切」在 315 张图的标签里 0 命中，全靠向量兜底，选中了标签为
//   委屈/心碎/难过的 stk_524（它语义描述写的是「求安慰…忍不住想哄她」）。
//   VECTOR_STRICT_MIN_SIM 是收紧后的相似度门槛，数值待实机校准（本地无法复现该词向量）。
export const VECTOR_MIN_SIM = 0.35;
export const VECTOR_STRICT_MIN_SIM = 0.45;

// 情绪词 → 所属语义组（词不在同义词表里则返回空数组，表示没有分类信息）
export function groupsOfEmotion(emotion) {
  const list = Array.isArray(emotion) ? emotion : [emotion];
  const groups = new Set();
  for (const em of list) {
    for (const g of (TAG_TO_GROUP[em] || [])) groups.add(g);
  }
  return [...groups];
}

// 图的标签是否落在指定情绪组里（emotion / scene / keywords 都看）
export function stickerTouchesGroups(sticker, groups) {
  const tags = sticker?.tags || {};
  for (const key of ['emotion', 'scene', 'keywords']) {
    for (const tag of (tags[key] || [])) {
      const gs = TAG_TO_GROUP[tag];
      if (gs && gs.some((g) => groups.has(g))) return true;
    }
  }
  return false;
}

// v0.7.7 - 纯向量兜底的准入判据：图的标签要落在「同类词集」里。
// 词集由查询词的家族 + 大类共同展开，比只看 6 大类细一档。
// 为什么要这层：向量只算语义距离，分不出方向（「不好意思」和「不是哥们」在向量空间里挨着）。
// 要求图的标签跟查询词同族，才允许它靠向量被捞出来。
export function stickerTouchesTerms(sticker, terms) {
  if (!terms || terms.size === 0) return false;
  const tags = sticker?.tags || {};
  for (const key of ['emotion', 'scene', 'keywords']) {
    for (const tag of (tags[key] || [])) {
      if (terms.has(tag)) return true;
    }
  }
  return false;
}

export function applyVectorBonus(scored, allStickers, emotionVec, vectorMap, excludeIds, prefs, groupConfig = null, knownGroupIds = null, opts = {}) {
  if (!emotionVec || !vectorMap || Object.keys(vectorMap).length === 0) return scored;

  // v0.2.13 - 兜底门槛与限组：只在 tags 通道 0 命中时由调用方传入 opts
  const minSim = Number.isFinite(opts.minSim) ? opts.minSim : VECTOR_MIN_SIM;
  const allowedGroups = Array.isArray(opts.allowedGroups) && opts.allowedGroups.length ? new Set(opts.allowedGroups) : null;
  // v0.7.7 - 新增同类词集准入：家族 + 大类展开后的词集，比只有 6 大类细一档
  const allowedTerms = opts.allowedTerms instanceof Set && opts.allowedTerms.size ? opts.allowedTerms : null;
  // v0.7.7 - 诚恳语境下，向量通道也不许把嘲讽怼人图补进来（标签通道已经扣过一回）
  const sincere = opts.sincere === true;
  // v0.8.0 - 场合门禁：向量通道比标签通道更容易绕过场合限制（它按余弦从全量图库里捞），
  // 所以已有项和补充项两处都得拦。opts 没带 occasions 时按空集处理，场合图一律不出。
  const queryOccasions = opts.queryOccasions instanceof Set ? opts.queryOccasions : null;

  // 给已有打分的表情包加向量 bonus
  for (const sticker of scored) {
    if (isOccasionLocked(sticker, queryOccasions)) continue;
    // 已经采用过用法的图不碰旧向量：它的向量是按旧标签算的，可能是错的。
    if (hasAdoptedUsage(sticker)) continue;
    const vec = vectorMap[sticker.id];
    if (vec) {
      sticker._score += cosineSimilarity(emotionVec, vec) * 10;
    }
  }

  // 补充纯向量命中（标签没匹配但语义相近的）
  const scoredIds = new Set(scored.map(s => s.id));
  for (const sticker of allStickers) {
    if (scoredIds.has(sticker.id) || excludeIds.includes(sticker.id) || prefs?.vetoed?.includes(sticker.id)) continue;
    // 场合不对的图连向量通道都不进：早安图不该靠「语义很近」借道回到「干劲十足」这种查询里。
    if (isOccasionLocked(sticker, queryOccasions)) continue;
    // 同上：采用过用法的图不靠旧向量回来。
    if (hasAdoptedUsage(sticker)) continue;
    const vec = vectorMap[sticker.id];
    if (vec) {
      const sim = cosineSimilarity(emotionVec, vec);
      if (sim > minSim) {
        // v0.2.13 - 收紧档：要求图的标签落在情绪同类里（无分类信息的词不受此限）
        if (allowedGroups && !stickerTouchesGroups(sticker, allowedGroups)) continue;
        // v0.7.7 - 同类词集准入：家族命中才算同类，方向不对的图不靠相似度借道回来
        if (allowedTerms && !stickerTouchesTerms(sticker, allowedTerms)) continue;
        // v0.7.7 - 诚恳语境：怼人图连向量补充都不进
        if (sincere && isMockSticker(sticker)) continue;
        // v0.25.0 - 补充命中也要吃偏好惩罚：vetoed/不喜欢次数照常降权，避免绕道向量通道复出
        const baseScore = sim * 10 + prefsScoreBonus(sticker.id, prefs);
        const groupBonus = baseScore > 0 ? getGroupPreferenceBonus(sticker, groupConfig, knownGroupIds) : 0;
        scored.push({ ...sticker, _score: baseScore + groupBonus });
      }
    }
  }

  scored.sort((a, b) => b._score - a._score);
  return scored;
}

// 向量检索：给已有打分加向量 bonus，并补充纯向量命中
async function applyVectorScoring(scored, allStickers, emotion, excludeIds, prefs, groupConfig = null, knownGroupIds = null, occasions = null) {
  // v0.19.5 - 修复：readVectorsCached 是 async，少了 await 会导致向量通道整体静默失效
  const vectorsData = await readVectorsCached();
  if (!vectorsData?.vectors || Object.keys(vectorsData.vectors).length === 0) return scored;

  // 获取或缓存情绪词向量（v0.19.5 - key 带模型与维度，换模型后不会命中旧缓存）
  const cacheKey = `${emotion}|${vectorsData.model || ''}|${vectorsData.dimensions || 0}`;
  let emotionVec = emotionVectorCache.get(cacheKey);
  if (!emotionVec) {
    emotionVec = await generateEmbedding(emotion);
    if (emotionVec) {
      emotionVectorCache.set(cacheKey, emotionVec);
      if (emotionVectorCache.size > EMOTION_CACHE_MAX) {
        const firstKey = emotionVectorCache.keys().next().value;
        emotionVectorCache.delete(firstKey);
      }
    }
  }
  if (!emotionVec) return scored;

  // v0.7.7 - 两条通道共用一套同类准入：家族 + 大类展开后的词集。
  // 为什么连有候选时也要限：旧代码只在 0 命中时收紧，有候选时补充通道完全不限，
  // 「不好意思」明明已经有道歉图入选，向量又把「不是哥们」按相似度补回来。
  const families = familiesOfEmotion(emotion);
  const groups = groupsOfEmotion(emotion);
  const allowedTerms = termsOfFamilies(families);
  for (const g of groups) {
    for (const w of (EMOTION_SYNONYMS[g] || [])) allowedTerms.add(w);
  }
  const sincere = families.some((f) => SINCERE_FAMILIES.has(f));

  // v0.2.13 - 标签通道 0 命中 → 纯向量兜底，收紧门槛：
  //   1) 情绪词有归类时，只收落在同类里的图（「关切」不再把「求安慰」的图捞出来）
  //   2) 同类图也没有时，不再退回不限组的纯向量——那一步会把方向相反的图硬捞回来
  // v0.7.7 - 实测起因：「不好意思」不在同义词表、图库也没有同名标签，0 命中后
  //   靠不限组向量兜底选走了「不是哥们」（嘲讽）。现在没有归类就干脆不配。
  if (scored.length === 0) {
    if (allowedTerms.size === 0) return scored;
    applyVectorBonus(scored, allStickers, emotionVec, vectorsData.vectors, excludeIds, prefs, groupConfig, knownGroupIds,
      { minSim: VECTOR_STRICT_MIN_SIM, allowedTerms, sincere, queryOccasions: occasions });
    return scored;
  }

  // 有标签候选时：补充通道同样只收同类的图（门槛仍是宽松档）
  return applyVectorBonus(scored, allStickers, emotionVec, vectorsData.vectors, excludeIds, prefs, groupConfig, knownGroupIds,
    { allowedTerms: allowedTerms.size ? allowedTerms : null, sincere, queryOccasions: occasions });
}

function reply(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

// v0.33.4 - 踩坑修正：0.712.5 宿主两个渲染组件对 aspectRatio 格式要求相反——
//   聊天流内嵌卡（SendButton chunk 的 wd）用 gd() 做 `e.split(":")` 拆分，**只认字符串 "W:H"**；
//   数字会直接 TypeError 崩掉整张卡（实测 1.99 → 没卡）。Chalkboard 卡（CardShell Cce）才认数字。
//   所以插件必须发字符串，这里保留原生 calcCardAspectRatio 的字符串产物，不再转数字。
// v0.31.7 - 卡片必须显式提供宽高比；新宿主对缺失 aspectRatio 的插件卡片可能不创建可见 iframe。
// v0.33.1 - 宿主槽位宽恒 400（只按比例算初始高度），且响应 ui.resize 宽度收窄（50~400 有效）。
// 卡片初始尺寸直接用 400:<目标高度> 贴合图高，图片加载后 fitCard 再上报实际宽度：
//   短边<400 的图贴原尺寸（小卡），≥400 的图填满 400（大卡），整卡随图收缩。
// size 缺省或解析失败时回退 '400:430'（旧行为，保证异常不炸）。
// v0.33.77 - 新增 sizeMode 档位：small=160 / medium=260 / large=400 / auto=原智能自适应。
//   固定档时初始宽度直接用档位宽（宿主开窗即按档位），高度按图比例算，避免先弹 400 大白框再缩。
// v0.33.78 - 固定档 + smart(小图自适应)开：原图小于档位宽时按原尺寸算初始高度，避免小图被拉伸；
//   关时一律按档位宽（强行统一）。与前端 fitDecision 同口径。
// v0.8.3 - 卡片上的常驻反馈按钮排已删（反馈改到右键菜单），这里只留 body 上下 padding，
// 不再给按钮区预留 30px，否则初始宽高比会多出一截白，得等前端 resize 才收。
const BTN_RESERVE = 12;
const SIZE_MODE_WIDTH = { small: 160, medium: 260, large: 400 };
function calcCardAspectRatio(size, smart, sizeMode) {
  if (!size || !size.width || !size.height) return '400:430';
  const ratio = size.height / size.width;
  let dispW;
  if (sizeMode && SIZE_MODE_WIDTH[sizeMode]) {
    const capW = SIZE_MODE_WIDTH[sizeMode];
    const minSide = Math.min(size.width, size.height);
    // 固定档 + 小图自适应开 + 原图小于档位宽 → 按原尺寸，不放大防糊
    if (smart !== false && minSide < capW) {
      dispW = size.width;
    } else {
      dispW = capW;
    }
  } else if (smart !== false) {
    // v0.33.72 - 智能开：一律按放大填满 400 算（0.686+ 聊天流宽度锁死，ui.resize 不生效，
    //   小图不再贴原尺寸留白；卡片高 = 放大后的图高 + 按钮区预留）
    dispW = 400;
  } else {
    // 关闭智能：回退旧行为（大图按 400 基准放大填满、小图原尺寸交给 iframe 内 fitCard）
    const minSide = Math.min(size.width, size.height);
    dispW = minSide >= 200 ? 400 : size.width;
  }
  // v0.33.102 - dispW 收敛到宿主槽位 [50, 400]：原尺寸分支（横图宽度 > 400、或超宽扁图）
  //   若直接按原宽算高度，aspectRatio 与前端 fitCard 实际显示口径不一致 → 卡片下方多出留白。
  //   前端 displayW = min(iframe宽≤400, naturalWidth) 天然不会超 400，这里补上同一上限。
  dispW = Math.max(50, Math.min(400, Math.round(dispW)));
  const imgH = Math.round(dispW * ratio);
  const totalH = Math.min(600, imgH + BTN_RESERVE);
  return `400:${Math.round(totalH)}`;
}

function normalizeCardEmotionLabel(value) {
  if (typeof value !== 'string') return '';
  const label = value.replace(/[\r\n\t]+/g, ' ').trim();
  return label.length > 6 ? '' : label;
}

export function primaryEmotionOf(sticker) {
  const emotions = Array.isArray(sticker?.tags?.emotion) ? sticker.tags.emotion : [];
  return emotions.find((tag) => normalizeCardEmotionLabel(tag)) || '';
}

// v0.34.57 - 给模型的「这张图的档案」：让 ta 知道自己发的是什么，而不是只看见一个标题。
// 只给判断需要的信息（画面 / 适合表达 / 情绪），分数、ID、分组这类内部字段不外露。
// 顺带把归属还给伙伴，并给一条退路，省得 ta 用「这是插件挑的」这类撇清的话。
export function buildStickerArchiveText(sticker, emotion) {
  const lines = ['你发出了这张表情包（这是这张图的档案，供你判断贴不贴你想表达的；别把它当成新话题来回应）：'];
  const description = String(sticker?.description || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (description) lines.push(`· 画面：${description}`);
  const semantic = String(sticker?.semantic_description || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (semantic) lines.push(`· 适合表达：${semantic}`);
  const emotions = (Array.isArray(sticker?.tags?.emotion) ? sticker.tags.emotion : [])
    .map((tag) => String(tag || '').trim())
    .filter(Boolean)
    .slice(0, 3);
  if (emotions.length) lines.push(`· 情绪：${emotions.join('、')}`);
  lines.push('这张图就是你自己的表达，不用交代来历。');
  // v0.34.62 - 同一轮只发一张：原来的「不合适就再调一次换一张」等于给了二次调用许可，
  // 配合 observer 双通道提示会让模型一轮连发两张。改成明写上限。
  lines.push('一轮只发这一张：不要再为了「补一张更贴的」重复调用表达工具，重复发图会被插件拦下，也显得吵。');
  lines.push('明显跑偏或特别贴的时候，可以用 note_sticker_fit 留一笔；不用每张都记。');
  return lines.join('\n');
}

export function buildStickerCard({
  id,
  description,
  score,
  emotion,
  primaryEmotion,
  agentId,
  sessionId,
  sessionRef,
  sessionPath,
  size,     // v0.32.3 - { width, height }，可选；缺省回退 '400:430'
  smart,    // v0.32.3 - 是否启用智能多档（默认 true）；false 回退旧行为
  sizeMode, // v0.33.77 - 图片尺寸档位 auto/small/medium/large（auto = 智能自适应）
}) {
  const emotionLabel = normalizeCardEmotionLabel(primaryEmotion) || normalizeCardEmotionLabel(emotion);
  return {
    type: 'iframe',
    pluginId: 'biaoqingbao',
    sessionId,
    sessionRef,
    sessionPath,
    route: `/sticker?id=${encodeURIComponent(id)}&label=${encodeURIComponent(description)}&score=${score}&emotion=${encodeURIComponent(emotion)}&agent=${encodeURIComponent(agentId || '')}${sessionPath ? `&sessionPath=${encodeURIComponent(sessionPath)}` : ''}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`,
    aspectRatio: calcCardAspectRatio(size, smart, sizeMode),
    title: emotionLabel ? `${emotionLabel}小表情来啦` : '小表情来啦',
  };
}

// Hana 0.679+ 将 plugin_card 作为 Chalkboard 入口，聊天里只显示占位卡；
// 0.679 的聊天流对插件工具的 details.media 也不消费（media 只进模型视觉 + session 文件注册），
// 唯一能让助手消息直接显示原图的原生通道是 deferred 任务广播的 file block（image-gen 同款）。
export function buildStickerMediaDetails(stagedFile, taskId = null) {
  // 0.679 的 ctx.stageFile 返回 { file, mediaItem }；旧宿主可能直接返回 mediaItem。
  const mediaItem = stagedFile?.mediaItem || stagedFile;
  return {
    media: { items: [mediaItem] },
    // 标准媒体占位契约：宿主先把 pending block 挂到当前助手消息，
    // deferred 文件到达后按 taskId 原地替换，避免图片漂到下一轮。
    ...(taskId ? {
      mediaGeneration: {
        source: 'plugin',
        kind: 'image',
        tasks: [{ taskId }],
      },
    } : {}),
  };
}

// v0.33.2 - deferred 原生图片块通道：
// server 对 deferred:resolve 的 result.sessionFiles 会广播 content_block(file)（image-gen 同款链路），
// 渲染端直接显示原图。这是 0.679 聊天流里助手消息显示图片的官方原生通道。
// 返回 { ok, taskId } = 图片已以原生块提交；ok=false = 通道不可用，由调用方降级到 card/media 协议。
// v0.33.64 - 时序修复（0.686.15 内测版复现）：宿主要在「工具结果返回并挂载 media_generation 占位块」
// 之后收到 deferred:resolve 才能按 taskId 原地替换；立即 resolve 时占位块还没挂上，
// 渲染端找不到可替换块，图片会漂到消息流末尾并随后续轮次反复出现（老 bug 复发）。
// 现在对齐 Hana 原生生图语义：register 返回 placeholder → 宿主挂载 → 延迟 resolve 原地替换。
// v0.33.65 - 0.686+ 宿主不再生成插件占位块（applyDeferredToolSurface 按工具名白名单，
// 只认 media_generate-image/video），插件 deferred 广播始终找不到替换目标 → 必然漂移双图。
// 0.686+ 由 isMediaOnlyHost 判走 media-only，本通道仅旧版宿主使用。
const DEFERRED_RESOLVE_DELAY_MS = 1500;
export async function trySendDeferredImage(ctx, stagedFile, options = {}) {
  const file = stagedFile?.file || stagedFile?.mediaItem || stagedFile;
  if (!file?.filePath) return { ok: false };
  const sessionPath = ctx?.sessionPath;
  const sessionId = ctx?.sessionId || file?.sessionId || null;
  if (!sessionPath && !sessionId) return { ok: false };
  if (typeof ctx?.bus?.request !== 'function') return { ok: false };
  const taskId = `bqbq-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    // 检查 register 返回值：旧宿主若对未知总线类型返回错误对象（而非抛错），
    // 不检查会误判成功导致假发图（工具回 success 但聊天里没有图）。
    const registered = await ctx.bus.request('deferred:register', {
      taskId,
      sessionId: sessionId || undefined,
      sessionPath: sessionPath || undefined,
      // 与 Hana 原生生图保持同一交付语义：成功只更新 UI，不唤醒父助手。
      // image-generation 类型还让历史恢复器把 sessionFiles 归回原回复。
      meta: {
        type: 'image-generation',
        mediaKind: 'image',
        toolName: 'biaoqingbao',
        deliveryIntent: 'ui_only',
        triggerParentTurn: false,
      },
    });
    if (!registered || registered.ok === false) {
      ctx?.log?.warn?.('[biaoqingbao] deferred:register 未获确认，降级:', registered ? JSON.stringify(registered) : '无返回');
      return { ok: false };
    }
    // 延迟 resolve：让宿主先把 media_generation 占位块挂到当前助手消息，再广播 file block 原地替换。
    const resolveDelayMs = Math.max(0, Number(options.resolveDelayMs) || DEFERRED_RESOLVE_DELAY_MS);
    const schedule = () => {
      ctx.bus.request('deferred:resolve', {
        taskId,
        result: { sessionFiles: [file] },
      }).then((resolved) => {
        if (!resolved || resolved.ok === false) {
          ctx?.log?.warn?.('[biaoqingbao] deferred:resolve 未获确认:', resolved ? JSON.stringify(resolved) : '无返回');
        }
      }).catch((e) => {
        ctx?.log?.warn?.('[biaoqingbao] deferred:resolve 失败:', e?.message || String(e));
      });
    };
    if (resolveDelayMs > 0) {
      setTimeout(schedule, resolveDelayMs);
    } else {
      schedule();
    }
    ctx?.log?.debug?.(`[biaoqingbao] deferred 原生图片块已注册，${resolveDelayMs}ms 后 resolve: ${taskId}`);
    return { ok: true, taskId };
  } catch (e) {
    ctx?.log?.warn?.('[biaoqingbao] deferred 发图失败，降级:', e?.message || String(e));
    return { ok: false };
  }
}

function parseAppVersion(version) {
  const match = String(version || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return match ? [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)] : null;
}

// 0.679+ 的新主聊天把 plugin_card 统一交给 Chalkboard；未知版本保守走旧卡片。
export function supportsNativeMediaDetails(version) {
  const current = parseAppVersion(version);
  if (!current) return false;
  for (let i = 0; i < NATIVE_MEDIA_MIN_VERSION.length; i += 1) {
    if (current[i] !== NATIVE_MEDIA_MIN_VERSION[i]) return current[i] > NATIVE_MEDIA_MIN_VERSION[i];
  }
  return true;
}

// v0.33.65 - 0.686+ 宿主把插件 details.media 直接渲染进聊天流（devkit 1.0 迁移，
// 桌面端渲染文件/图片卡），同时不再为白名单外的插件工具生成 media_generation 占位块；
// 此时走 deferred 广播必然找不到替换目标，图会漂到消息流末尾并跟随后续轮次反复出现。
// 所以 0.686+ 一律 media-only（只返回 details.media），旧版（< 0.686）保持 deferred/卡片链路。
export function isMediaOnlyHost(version) {
  const current = parseAppVersion(version);
  if (!current) return false;
  return current[0] > 0 || (current[0] === 0 && (current[1] > 686 || (current[1] === 686 && (current[2] || 0) >= 0)));
}

async function readHanaAppVersion() {
  try {
    const info = JSON.parse(await readFile(join(HANA_HOME, 'server-info.json'), 'utf8'));
    return typeof info?.version === 'string' ? info.version : null;
  } catch {
    return null;
  }
}

export function buildStickerDeliveryDetails(stagedFile, cardOptions, hostVersion) {
  return supportsNativeMediaDetails(hostVersion)
    ? buildStickerMediaDetails(stagedFile)
    : { card: buildStickerCard(cardOptions) };
}

async function getOutputDir() {
  try {
    const raw = JSON.parse(await readFile(OUTPUT_DIR_CFG, 'utf-8'));
    return join(raw.path || join(tmpdir(), 'biaoqingbao_sent'), 'biaoqingbao_sent');
  } catch {
    return join(tmpdir(), 'biaoqingbao_sent');
  }
}

// 偏好加载（v0.19.5 - 按 agentId 隔离：优先当前助手，兼容 default / 根级旧格式）
export function selectPreferenceMappings(data, agentId) {
  const raw = data && typeof data === 'object' ? data : {};
  const users = raw.users && typeof raw.users === 'object' ? raw.users : {};
  const current = agentId && users[agentId];
  const fallback = users.default;
  const legacy = Array.isArray(raw.mappings) ? raw.mappings : [];
  const target = current || fallback;
  const mappings = Array.isArray(target?.mappings) ? target.mappings.slice() : [];
  // 根级 mappings 是极老版本的全局偏好；新桶出现后仍要保留它，不能静默失效。
  if (legacy.length && (!target || target.mappings !== legacy)) mappings.push(...legacy);
  return mappings;
}

async function loadPreferencesFor(emotion, agentId) {
  try {
    const raw = await readFile(PREFERENCES_FILE, 'utf-8');
    const data = JSON.parse(raw);
    return collectPrefsForEmotion(selectPreferenceMappings(data, agentId), emotion);
  } catch {
    return { preferred: [], vetoed: [], dislikes: {} };
  }
}

let decisionLogWriteChain = Promise.resolve();

function enqueueDecisionLog(task) {
  const next = decisionLogWriteChain.then(task, task);
  decisionLogWriteChain = next.catch(() => {});
  return next;
}

async function logDecision(emotion, stickerId, ctx, metadata = {}) {
  return enqueueDecisionLog(async () => {
    try {
      let data = { version: 1, entries: [] };
      try { data = JSON.parse(await readFile(DECISION_LOG_FILE, 'utf-8')); } catch {}

      // v0.18.0 - 历史定位：存 session_id + 毫秒时间戳 + session 文件路径
      // 让后续聊天调整标签时能定位到当时具体那轮对话
      const sessionId = ctx?.sessionId || ctx?.sessionRef?.id || null;
      const sessionPath = ctx?.sessionPath || null;
      // 只记录 HANA_HOME 内的相对路径，避免把机器用户名和用户目录写进日志。
      let safeSessionPath = null;
      if (sessionPath) {
        const rel = relative(HANA_HOME, sessionPath);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) safeSessionPath = rel;
      }
      const contextTs = Date.now(); // express 被调用的毫秒时间戳

      const entry = {
        ts: new Date(contextTs).toISOString(),
        context_ts: contextTs,  // v0.18.0 新增：毫秒时间戳，供历史定位用
        type: 'express',
        decision: 'accepted',
        emotion,
        sticker_id: stickerId,
        agent: resolveAgentId(null, ctx),  // v0.19.5 - 与选图/反馈统一口径，避免写 unknown 导致前端反馈落错桶
        exploration: metadata.exploration || null,
      };
      if (sessionId) entry.session_id = sessionId;           // v0.18.0 新增：session 指针
      if (safeSessionPath) entry.session_path = safeSessionPath; // 相对 HANA_HOME 的可迁移路径

      data.entries.push(entry);
      if (data.entries.length > 500) data.entries = data.entries.slice(-500);
      atomicWriteJson(DECISION_LOG_FILE, data);
    } catch {}
  });
}

// 纯标签匹配打分（不调模型）
// bias：这位伙伴的方言气质权重，来自「说方言」应用（见 lib/dialect-bridge.js）。
// 只作用于情绪匹配分，偏好惩罚在系数之外照常生效；bias=null 时与原逻辑完全一致。
// v0.34.51 - 关键词通道权重与封顶（值来自实测扫描，脚本见工作台 biaoqingbao-context-experiment）
// 为什么需要这一组数：库里 keywords 是最富的字段（337 张图 / 334 张有 / 平均 9 个），
// 但自动路径过去完全不查它。对照实测：emotion 标签精确 +8，向量通道 cosine×10（典型 3~9 分），
// 关键词若只给 +5，加进去等于没加（五档结果一个都没变）。
// 为什么单字只精确匹配：单字近似会把「困」命中「困惑」、「累」命中「累赘」这类不相关标签。
// 为什么封顶 40：多条关键词同时命中时不能把情绪整个压掉（玩笑聊加班 ≠ 当下真想发加班怨气图）。
// v0.34.52 - 语义描述也纳入情境匹配
// semantic_description（30-50 字的「适合在什么场景发」）本来只拿去算向量，但里面写着的
// 「等待消息」「回复慢」「加班」这类词正好是话题词。让它也参与关键词命中，现有图库不用重识就能白捡一层情境信息。
// 权重低于短描述（长文本里出现一个词比短标签里出现更容易，误命中概率高）。
const KEYWORD_WEIGHT = { exact: 20, partial: 6, description: 5, semantic: 4, cap: 40 };

export function scoreStickers(stickers, emotion, excludeIds, prefs, bias = null, groupConfig = null, knownGroupIds = null, keywords = [], query = {}) {
  const emotions = (Array.isArray(emotion) ? emotion : [emotion]).filter(Boolean);
  const kwList = Array.isArray(keywords) ? keywords.filter(Boolean) : [];
  const scenes = Array.isArray(query.scene) ? query.scene : (query.scene ? [query.scene] : []);
  const tone = String(query.tone || '').trim();
  // v0.8.0 - 场合门禁的查询侧：查询自己没带场合信号时是空集，场合图一律锁死。
  const queryOccasions = query.occasions instanceof Set ? query.occasions : null;
  // v0.7.7 - 查询词覆盖到的情绪家族。家族比 6 大类细，覆盖了图库真实标签和模型的自由词。
  const queryFamilies = new Set(familiesOfEmotion(emotions));
  // 诚恳语境（抱歉/感谢/安慰/鼓励/夸奖/认真/关心）里，嘲讽怼人图不该出现
  const sincereQuery = [...queryFamilies].some((f) => SINCERE_FAMILIES.has(f));
  return stickers
    .filter(s => !excludeIds.includes(s.id) && !prefs?.vetoed?.includes(s.id))
    .map(sticker => {
      // v0.8.0 - 场合门禁放在最前面：连采用过用法的图也得过这道闸，场合不对就是不对。
      // 锁住的直接给 0 分，交给下面 filter(_score > 0) 剔掉，不进候选池也不扰复核。
      if (isOccasionLocked(sticker, queryOccasions)) {
        return { ...sticker, _score: 0, _occasionLocked: true };
      }
      // 已经采用过用法的图（usage）：旧标签/旧向量说的可能就是错的，
      // 不再拿它们说事；只有新用法本身命中当下的情绪/关键词，这张图才参选。
      if (hasAdoptedUsage(sticker)) {
        const usageScore = scoreUsageMeaning(sticker, { emotions, keywords: kwList, scenes, tone });
        return { ...sticker, _score: usageScore, _usageAdopted: true };
      }
      let emotionScore = 0;
      const emotionHitTags = [];
      const tags = sticker.tags || {};

      for (const em of emotions) {
        const emoLower = em.toLowerCase();
        for (const tag of (tags.emotion || [])) {
          const tagLower = tag.toLowerCase();
          if (tag === em) { emotionScore += 8; emotionHitTags.push(tag); }
          else if (tag.includes(em) || em.includes(tag)) { emotionScore += 5; emotionHitTags.push(tag); }
          else if (tagLower.includes(emoLower) || emoLower.includes(tagLower)) { emotionScore += 3; emotionHitTags.push(tag); }
          else if (TAG_TO_GROUP[em]?.some(g => TAG_TO_GROUP[tag]?.includes(g))) { emotionScore += 2; emotionHitTags.push(tag); }
        }
        for (const tag of (tags.scene || [])) {
          if (tag === em) { emotionScore += 5; emotionHitTags.push(tag); }
          else if (tag.includes(em) || em.includes(tag)) { emotionScore += 3; emotionHitTags.push(tag); }
          // v0.2.13 - scene 也参与组匹配：库里「安慰 / 关心」这类给予侧信号写在 scene 上，
          //   「关切」才能找到它们；「求安慰」不在表里，不会被误配。
          else if (TAG_TO_GROUP[em]?.some(g => TAG_TO_GROUP[tag]?.includes(g))) { emotionScore += 2; emotionHitTags.push(tag); }
        }
        for (const tag of (tags.keywords || [])) {
          if (tag === em) { emotionScore += 4; emotionHitTags.push(tag); }
          else if (tag.includes(em) || em.includes(tag)) { emotionScore += 2; emotionHitTags.push(tag); }
        }
        if (sticker.description && sticker.description.includes(em)) emotionScore += 3;
      }

      // v0.7.7 - 家族通道：查询词与图的标签落在同一家族就加分。
      // 情绪标签是作者对这张图气质的直接判断，给 6；场景/关键词是画面或场合的附带描述，给 3。
      // 每个家族每张图只计一次，避免一张图带四五个同族标签就把分数堆上天。
      if (queryFamilies.size > 0) {
        const hitFamilies = new Set();
        for (const tag of (tags.emotion || [])) {
          const f = familyOf(String(tag));
          if (f && queryFamilies.has(f) && !hitFamilies.has(f)) {
            hitFamilies.add(f);
            emotionScore += 6;
            emotionHitTags.push(tag);
          }
        }
        for (const key of ['scene', 'keywords']) {
          for (const tag of (tags[key] || [])) {
            const f = familyOf(String(tag));
            if (f && queryFamilies.has(f) && !hitFamilies.has(f)) {
              hitFamilies.add(f);
              emotionScore += 3;
              emotionHitTags.push(tag);
            }
          }
        }
      }

      // v0.34.51 - 关键词（情境）通道：只在调用方显式传 keywords 时参与，不传则与旧行为完全一致
      let keywordScore = 0;
      if (kwList.length > 0) {
        for (const kw of kwList) {
          const singleChar = kw.length <= 1;
          for (const tag of (tags.keywords || [])) {
            if (tag === kw) { keywordScore += KEYWORD_WEIGHT.exact; }
            else if (!singleChar && (tag.includes(kw) || kw.includes(tag))) { keywordScore += KEYWORD_WEIGHT.partial; }
          }
          if (!singleChar) {
            if (sticker.description && sticker.description.includes(kw)) { keywordScore += KEYWORD_WEIGHT.description; }
            if (sticker.semantic_description && sticker.semantic_description.includes(kw)) { keywordScore += KEYWORD_WEIGHT.semantic; }
          }
        }
        keywordScore = Math.min(KEYWORD_WEIGHT.cap, keywordScore);
      }

      // v0.7.7 - 诚恳语境下，嘲讽/怼人图扣分。
      // 起因：「不好意思」被配到「不是哥们」，而这图本身就是怼人的梗。
      // 扣 12 分足够把家族命中（+4）打成负分，直接出局；带 preferred 偏好还能救回来。
      if (sincereQuery && isMockSticker(sticker)) {
        emotionScore -= MOCK_PENALTY;
      }

      // 方言气质联动：有情绪命中才参与（关键词/场景独立查询不受干扰）
      if (emotionScore > 0 && bias) {
        emotionScore *= resolveEmotionFactor(emotionHitTags, bias);
        const intensity = sticker._source?.intensity;
        if (intensity && bias.intensity && bias.intensity[intensity] !== undefined) {
          emotionScore += bias.intensity[intensity];
        }
      }

      // v0.25.0 - 偏好加权统一走 prefsScoreBonus（preferred +10 / vetoed -20 / 不喜欢次数 -10×count）
      let sceneScore = 0;
      for (const scene of scenes) {
        if (!scene) continue;
        for (const tag of (tags.scene || [])) {
          if (tag === scene) sceneScore += 8;
          else if (scene.length > 1 && tag.length > 1 && (tag.includes(scene) || scene.includes(tag))) sceneScore += 2;
        }
      }
      // 图库的强度和语气不完整：只有明确标注/文本命中才加权，缺失不猜测。
      let toneScore = 0;
      if (tone && ((tags.atmosphere || []).includes(tone) || (sticker.semantic_description || '').includes(tone))) toneScore = 6;
      let intensityScore = 0;
      const strength = sticker._source?.intensity;
      if (query.intensity && strength) {
        const normalized = strength === 'high' ? 'strong' : strength;
        intensityScore = normalized === query.intensity ? 3 : -3;
      }
      const semanticScore = emotionScore + keywordScore + sceneScore;
      const baseScore = semanticScore + (semanticScore > 0 ? toneScore + intensityScore : 0) + prefsScoreBonus(sticker.id, prefs);
      // 偏爱组只提升已经命中语义的图，不把无关图带入候选。
      const groupBonus = semanticScore > 0 && baseScore > 0
        ? getGroupPreferenceBonus(sticker, groupConfig, knownGroupIds)
        : 0;
      const score = baseScore + groupBonus;

      return { ...sticker, _score: score };
    })
    .filter(s => s._score > 0)
    .sort((a, b) => b._score - a._score);
}

// 前三名保留一点随机性，但高分候选应更常出现。
export function pickTopCandidate(scored, random = Math.random) {
  const top = scored.slice(0, 3);
  if (!top.length) return null;
  // v0.7.7 - 分差明显时直接取第一，不再抽。
  //   实测：向量兜底留下的候选分数挤得很近，抽样等于随便挑一张，
  //   而「随便挑」正是跑偏的放大器。分差 ≥ 4（一档家族命中）或领先 50% 就定死第一。
  if (top.length === 1) return top[0];
  const gap = top[0]._score - top[1]._score;
  if (gap >= 4 || top[0]._score >= top[1]._score * 1.5) return top[0];
  const floor = Math.min(...top.map(s => s._score));
  const weights = top.map(s => Math.max(1, s._score - floor + 5));
  let ticket = random() * weights.reduce((sum, n) => sum + n, 0);
  for (let i = 0; i < top.length; i++) {
    ticket -= weights[i];
    if (ticket < 0) return top[i];
  }
  return top[top.length - 1];
}

export const name = "express";
export const description = "用表情包表达你自己的情绪。当你回复用户时，如果自己感受到了开心、委屈、心疼、无奈、感动、得意、无语等情绪，想用一张图片来表达自己的感受，就调用这个工具。传一个情绪词，比如 express({ emotion: '开心' })；如果想让图更贴当前话题，再带上 keywords，填对话里正在说的具体人事物，比如 express({ emotion: '无语', keywords: '加班,老板,下班' })。这是你自己的情绪表达方式，不是必须执行的任务。当前伙伴的分组白名单会自动生效，标为偏爱的分组只会小幅提高出现机会。";
export const sessionPermission = { kind: "session_file_output" };

export const parameters = {
  type: "object",
  properties: {
    emotion: {
      type: "string",
      description: "可选：你想表达的情绪或感受，一个词或短句。如：开心、委屈、心疼、想抱抱你、得意、无语、感动、治愈、吃瓜、撒娇、社死、emo。不填就用这一轮提醒里给出的候选；自己有更贴的词就直接填，不用照着抄。"
    },
    keywords: {
      type: "string",
      description: "可选：跟当前对话直接相关的具体词，逗号分隔，如 '加班,老板,下班' 或 '放鸽子,约饭'。从对话里正在说的人、事、物取，越具体越能选中贴题的图；不要填情绪词（情绪交给 emotion）。早安、晚安、生日快乐这类场合词尤其要填：图库里有只在那个场合用的图，不填它们不会出现。"
    },
    scene: { type: "string", description: "可选：具体使用情境，如等回复、催回复、加班（图库有对应场景标签时加分）" },
    tone: { type: "string", description: "可选：表达姿态，如自嘲、调侃、撒娇；仅在图的标签或语义描述明确匹配时加分" },
    intensity: { type: "string", enum: ["light", "medium", "strong"], description: "可选：期望情绪强度；图库未标注强度的图不受影响" },
    exclude_ids: {
      type: "array",
      items: { type: "string" },
      description: "可选：最近用过的表情包ID，避免重复"
    },
    stickerId: {
      type: "string",
      description: "可选：指定要发送的表情包 ID（精确匹配）。有 stickerId 时跳过情绪匹配，直接发指定图，但仍走偏好与冷却检查。配合 search_stickers 用：先搜出 id，再主动发想发的那张。传 emotion 只是为了兼容 schema 与偏好加载（vetoed/不喜欢仍生效）。"
    }
  },
  required: []
};

export async function execute(input, ctx) {
  const { exclude_ids = [], stickerId, keywords, scene, tone, intensity } = input || {};
  // 2026-12-07 实验分支：emotion 从必填改成可选。
  // 不填就用这一轮处境感知留下的候选（记录在伪标记里）；想自己填就覆盖。
  // 理由：让辅助模型替下一个说话的人选词，天花板就在那儿；选词权应该在开口的人手里。
  let emotion = sanitizeTag(input?.emotion || '', 30);
  let emotionFrom = emotion ? 'model' : '';
  if (!emotion) {
    try {
      const rec = peekInjection(ctx?.sessionPath);
      const lean = Array.isArray(rec?.lean) ? rec.lean.filter(Boolean) : [];
      if (lean[0]) { emotion = sanitizeTag(lean[0], 30); emotionFrom = 'lean'; }
    } catch { /* 读不到就走下面报错 */ }
  }
  if (!emotion) return reply({ ok: false, error: '请传入你想表达的情绪（这一轮没有候选，得自己给一个）' });
  // 卡头标题在 index.js 那层算（投递时写进 card.title，宿主重建后回落到它），
  // 那边读的是原始入参 input.emotion。不写回就会出现「图配上了但卡头没情绪词」。
  if (input && typeof input === 'object' && !input.emotion) input.emotion = emotion;
  const t0 = Date.now();
  const lap = (label) => probeTiming(`${label} +${Date.now() - t0}ms`);
  lap('start');

  // v0.34.51 - 情境关键词：字符串（逗号分隔）或数组都收，清洗后交给打分器
  const kwList = (Array.isArray(keywords) ? keywords : String(keywords || '').split(/[,，、]/))
    .map(k => sanitizeTag(k, 12))
    .filter(Boolean)
    .slice(0, 6);

  ctx?.log?.info?.(`[biaoqingbao] express 被调用: emotion="${emotion}"${kwList.length ? `, keywords="${kwList.join('、')}"` : ''}${stickerId ? `, stickerId="${stickerId}"` : ''}`);

  // 主动调用不再重复抽概率，只遵守自动配图总闸与每位助手自己的允许状态。
  const agentId = resolveAgentId(null, ctx);
  // v0.34.62 - 一轮只发一张：同一会话窗口内刚发过就拒第二次。ok:true + skipped，
  // 让模型当成「已经够了」收手，而不是当成报错去重试。
  const turnRef = ctx?.sessionId || ctx?.sessionRef?.id || ctx?.sessionPath || agentId;
  // v0.1.2 - 回合锚点：拿得到「触发本回合的用户消息文本」就用它判同一轮。
  // v0.8.1 - App 环境里模型发起的调用拿不到 messageText（宿主恒给 null），于是只剩 60 秒兜底窗，
  //   同一轮里隔 91 秒、292 秒各多冒一张（2026-11-30 那条会话）。
  //   现在锚点由 agent/pre-step 钩子每步登记（最后一条用户消息的文本），这里按 sessionId 取。
  const turn = resolveTurnKey(ctx);
  const turnKey = turn.key;
  lap(`turnkey ${turn.source}`);
  if (isWithinSameTurn(agentId, turnRef, { turnKey })) {
    ctx?.log?.info?.('[biaoqingbao] express 拒绝：这一轮已经发过表情包，不再发第二张');
    return reply({
      ok: true,
      data: {
        action: 'skipped',
        reason: 'same_turn_limit',
        message: '刚才这一轮已经发过一张表情包了，不用再发第二张，正常把话说完就好。',
      },
    });
  }
  const groupStore = readGroupStore();
  const groupConfig = getAgentGroupConfig(groupStore, agentId);
  const knownGroupIds = getKnownGroupIds(groupStore);
  let autoImageEnabled = true;
  try {
    autoImageEnabled = isAutoImageEnabled(readAgentFreq());
  } catch (error) {
    ctx?.log?.warn?.('[biaoqingbao] 自动配图状态读取失败，拒绝 express 发图:', error?.message || error);
    return reply({ ok: false, error: '自动配图状态读取失败，暂不发送表情包' });
  }
  if (!autoImageEnabled) {
    ctx?.log?.info?.('[biaoqingbao] 自动配图总闸已关闭，拒绝 express 发图');
    return reply({ ok: false, error: '自动配图已关闭，暂不发送表情包' });
  }
  try {
    const freqSettings = getAgentFreqSettings(agentId);
    if (!freqSettings.enabled) {
      ctx?.log?.info?.(`[biaoqingbao] 助手 ${agentId} 已关闭配图，拒绝发图`);
      return reply({ ok: false, error: '此助手已关闭表情包功能' });
    }
  } catch {}

  // 方言气质：从「说方言」应用问一句。读不到就当没开方言，不拦发图。
  const expressionBias = await getAgentDialectBias(agentId);

  // 读取表情包库
  let stickers = [];
  try {
    stickers = JSON.parse(await readFile(join(dataDir, 'stickers.json'), 'utf-8'));
  } catch {
    return reply({ ok: false, error: '表情包库为空或读取失败' });
  }

  if (stickers.length === 0) {
    return reply({ ok: false, error: '表情包库是空的，请先添加一些表情包' });
  }
  stickers = filterStickersForAgent(stickers, agentId, groupStore);
  lap(`lib ${stickers.length}`);
  if (stickers.length === 0) {
    return reply({ ok: true, data: { action: 'no_match', message: '当前伙伴的可用分组里没有表情包。可以到「伙伴配图频率」页调整分组白名单。' } });
  }

  // 加载偏好（v0.19.5 - 传入 agentId，偏好只属于当前助手）
  const prefs = await loadPreferencesFor(emotion, agentId);
  // v0.33.53 - “这次很应景”单独记账，只给相同情绪/场景轻量加成，不进入全局 preferred。
  const contextFits = readContextFits({ dataDir, agentId, contextEmotion: emotion });
  const effectivePrefs = {
    ...prefs,
    contextFits,
    // v0.7.7 - 「这次不应景」的场景负向账：只在这种情绪下把这张图往后放，与整图 dislikes 分开。
    contextMisfits: readContextMisfits({ dataDir, agentId, contextEmotion: emotion }),
    // v0.34.57 - 伙伴自评「跑偏」的降权（用户关掉自评时 readAgentFits 返回空对象，自然失效）
    agentFits: readAgentFits({ dataDir, agentId, contextEmotion: emotion }),
    // 2026-12-13 双向打分：只有「她标过应景 + 我标过到位」的图才加分；
    // 单边自夸不算数，不然自己给自己打高分就会越用越偏。
    agentBoosts: readAgentFitBoosts({
      dataDir, agentId, contextEmotion: emotion, approvedIds: Object.keys(contextFits),
    }),
  };

  // v0.32.3 - stickerId 指定路径：跳过打分/向量匹配，直接用指定图
  // prefs.vetoed 仍生效（手动指定不是绕过偏好的后门），pushRecent/cooldown/logDecision 后面统一走
  let best = null;
  if (stickerId) {
    const found = stickers.find(s => s.id === stickerId);
    if (!found) {
      return reply({ ok: false, error: `未找到ID为 "${stickerId}" 的表情包` });
    }
    if (prefs.vetoed?.includes(found.id)) {
      ctx?.log?.info?.(`[biaoqingbao] stickerId 指定路径拒绝: ${found.id} 已被 vetoed`);
      return reply({ ok: false, error: `表情包 "${found.id}" 已被标记为不喜欢（vetoed），拒绝发送` });
    }
    // v0.7.8 - 手动指定也看场景账：同一张图在这个场景下被说过两次不应景，就别再硬用了。
    // 只拦封顶那两次；被说过一次仍然放行，手动指定不是绕过用户意愿的后门，也不该一刀切。
    const sceneMisfits = Number(effectivePrefs?.contextMisfits?.[found.id] || 0);
    if (sceneMisfits >= 2) {
      ctx?.log?.info?.(`[biaoqingbao] stickerId 指定路径拒绝: ${found.id} 在「${emotion}」下被说过两次不应景`);
      return reply({ ok: false, error: `这张图在「${emotion}」这个场景下被说过两次不该用，换个场合或换张图吧` });
    }
    best = { ...found, _score: 'manual' };
  } else {
    const allExclude = [...new Set([...(exclude_ids || []), ...getRecent(agentId)])];

    // 打分匹配（v0.34.51：传入情境关键词；方言气质由 dialect-bridge 提供）
    const scenes = (Array.isArray(scene) ? scene : String(scene || '').split(/[,，、]/))
      .map(s => sanitizeTag(s, 12)).filter(Boolean).slice(0, 6);
    const query = { scene: scenes, tone: sanitizeTag(tone || '', 12), intensity: ['light', 'medium', 'strong'].includes(intensity) ? intensity : '' };
    // v0.8.0 - 场合信号：情绪词、关键词、场景、语气里出现早安/晚安这类硬场合词，才算这一场有场合。
    // 刻意不把对话原文丢进来：正文里一句「昨晚没睡好」就解锁晚安图，那是另一种跑偏。
    query.occasions = queryOccasionSet([
      ...(Array.isArray(emotion) ? emotion : [emotion]),
      ...kwList,
      ...scenes,
      query.tone,
    ]);
    let scored = scoreStickers(stickers, emotion, allExclude, effectivePrefs, expressionBias, groupConfig, knownGroupIds, kwList, query);

    if (scored.length === 0) {
      // 放宽限制：不排除最近用过的，再试一次
      const relaxed = scoreStickers(stickers, emotion, [], effectivePrefs, expressionBias, groupConfig, knownGroupIds, kwList, query);
      scored.push(...relaxed);
    }

    // v0.19.5 - 修复：applyVectorScoring 原地修改 scored 并返回同一个引用，
    // 若先 length=0 再 push(...vectorScored) 会把结果一起清空（vectorScored === scored），
    // 导致永远走到 no_match。恢复原地修改语义，不回填。
    // v0.25.0 - applyVectorScoring 传入 prefs：向量补充通道同样应用偏好惩罚
    await applyVectorScoring(scored, stickers, emotion, allExclude, effectivePrefs, groupConfig, knownGroupIds, query.occasions);
    lap(`vector ${scored.length}`);

    if (scored.length === 0) {
      return reply({
        ok: true,
        data: {
          action: 'no_match',
          message: `没有找到匹配「${emotion}」的表情包。你可以换个情绪词试试。`
        }
      });
    }

    // v0.33.53 - 固定小比例探索：新图优先于未曝光旧图，但只在语义合格候选里重排。
    const reranked = rerankWithExploration(scored, stickers, {
      stats: readExposureStats({ dataDir }),
      agentId,
      blockedIds: effectivePrefs.vetoed,
    });
    scored = reranked.scored;

    // 前三名按匹配分加权抽样：保留变化，但不抹平排序判断。
    best = pickTopCandidate(scored);

    // v0.7.7 - 第三档：小模型复核。候选摆给它看，换人或直接否决。
    // 失败/超时一律放行原选择（fail-open），不阻塞发图。
    const review = await verifyPick(ctx, {
      emotion,
      keywords: kwList,
      scenes,
      tone: query.tone,
      candidates: buildCandidateList(scored),
    });
    // v0.7.7 - 诊断口径：skip 要把原因写进 probe.log。
    //   只写 skip 会让「没调通」和「候选不足」长得一模一样，前者要修，后者是正常短路。
    const reviewNote = review.verified
      ? `verify ${review.pick || 'none'}`
      : `verify skip(${String(review.reason || '').replace(/[\r\n]+/g, ' ').slice(0, 80)})`;
    lap(reviewNote);
    if (review.verified) {
      if (!review.pick) {
        ctx?.log?.info?.(`[biaoqingbao] 复核判定候选都不贴「${emotion}」，这轮不配`);
        return reply({
          ok: true,
          data: {
            action: 'no_match',
            message: `图库里没有贴切「${emotion}」的图，这轮就不配了。别把这张当成自己的表情再提。`,
          },
        });
      }
      const picked = scored.find(s => s.id === review.pick);
      if (picked && picked.id !== best.id) {
        ctx?.log?.info?.(`[biaoqingbao] 复核换人: ${best.id} → ${picked.id}`);
        best = picked;
      }
    }

    if (!reranked.explored || !['fresh', 'unseen', 'underexposed'].includes(best._explorationKind)) {
      best._explorationKind = null;
    }
  }

  // 读取图片 -> 复制 -> stage
  lap(`best ${best?.id || '?'}`);
  const srcPath = safeStickerPath(stickersDir, best.file);
  if (!srcPath) return reply({ ok: false, error: `图片文件 ${best.file} 路径不安全` });
  let buffer;
  try {
    buffer = await readFile(srcPath);
  } catch {
    return reply({ ok: false, error: `图片文件 ${best.file} 读取失败` });
  }

  const sentDir = await getOutputDir();
  await mkdir(sentDir, { recursive: true }).catch(() => {});
  const filePath = join(sentDir, best.file);
  try { await copyFile(srcPath, filePath); } catch {}
  await chmod(filePath, 0o666).catch(() => {});
  lap('copied');

  const ext = best.file.split('.').pop().toLowerCase();
  const mime = MIME_MAP[ext] || 'image/png';

  // 防重复（v0.19.5 - 按助手独立记录；发图确认后才写，见下方）

  ctx?.log?.info?.(`[biaoqingbao] express 选中: ${best.description} (score=${best._score})`);

  // stage 发图（v0.19.5 - await，确保拿到 mediaItem 而非 Promise）
  let mediaItem = null;
  let stageSuccess = false;
  try {
    mediaItem = await ctx.stageFile({ filePath, sessionPath: ctx.sessionPath, label: best.description });
    stageSuccess = true;
    lap('staged');
  } catch (e) {
    ctx?.log?.warn?.('[biaoqingbao] stageFile 失败:', e.message);
    lap('stage-fail');
  }

  // v0.19.5 - 记录移到发图确认之后：stage 成功或降级 base64 都算已发出
  pushRecent(agentId, best.id);
  markStickerSent(agentId, turnRef, { turnKey });
  await logDecision(emotion, best.id, ctx, { exploration: best._explorationKind || null });
  markAgentStickerCooldown(agentId);
  lap('decided');
  // 探针：这一轮的结局。emotionFrom 分得清「模型自己给的词」和「照抄候选」，
  // 采纳率、自选率、候选命中率都能从这条算出来。
  recordOutcome({
    sessionKey: ctx?.sessionPath, agentId,
    // 自动补发跟我们自己配的分开计：前者没经过模型挑，贴不贴得单看。
    kind: input?.autofill ? 'autofill' : 'express',
    emotion, emotionFrom, leanTop: emotionFrom === 'lean' ? emotion : '',
    stickerId: best.id,
    score: typeof best._score === 'number' ? Math.round(best._score * 100) / 100 : null,
  });
  // 图真发出去了，欠账就算还上了。
  try { clearDebt(ctx?.sessionPath); } catch { /* 清账失败不影响发图 */ }

  if (stageSuccess && mediaItem) {
    // 当前公开 ToolContext 没有宿主版本字段，只读取 Hana 本机 server-info。
    const hostVersion = await readHanaAppVersion();
    lap('hostver');
    // v0.33.67 - B 方案真正落地：0.686+ 宿主（media-only 假设证伪后）强制走纯 details.card iframe，
    // 完全不调 deferred（避免宿主把广播当追加媒体块 → 末尾重复图）。旧版宿主保持原逻辑。
    const isNewHost = isMediaOnlyHost(hostVersion);
    // 新宿主：不调 deferred，直接拿 card iframe；旧宿主：保持 deferred → media/card 兼容链
    const deferredResult = isNewHost ? { ok: false } : await trySendDeferredImage(ctx, mediaItem);
    const deferredOk = deferredResult.ok === true;
    const useNativeMedia = supportsNativeMediaDetails(hostVersion);
    // v0.33.70 - size/smart 不再限定旧分支：新宿主（0.686+ 纯 card iframe）同样需要
    // 图片尺寸算初始 aspectRatio，否则恒回退 400:430 大白卡，小图撑不满卡片。
    let size = imageSizeFromBuffer(buffer);
    let smart = true;
    let sizeMode = 'auto';
    try {
      const cfg = JSON.parse(await readFile(join(dataDir, 'display-config.json'), 'utf8'));
      smart = cfg.smallImageFit !== false;
      sizeMode = ['auto', 'small', 'medium', 'large'].includes(cfg.sizeMode) ? cfg.sizeMode : 'auto';
    } catch {}
    const cardOptions = {
      id: best.id,
      description: best.description,
      score: best._score,
      emotion,
      primaryEmotion: primaryEmotionOf(best),
      agentId,
      sessionId: ctx.sessionId || ctx.sessionRef?.id || null,
      sessionRef: ctx.sessionRef,
      sessionPath: ctx.sessionPath,
      size,
      smart,
      sizeMode,
    };
    // v0.33.67 - 新宿主强制纯 card iframe（不附加 media，避免任何重复）；旧宿主走原 details 协议。
    // 2026-12-11 撤回：试过把这里的 card 去掉，结果图只剩末尾那张消息卡，位置落到整条回复的最后。
    // 卡头卡片那两张的真相（看 card-context-debug.log 确认）：宿主给同一条记录挂了两个
    // surface 实例，我们的认领机制只让一个画，另一个 STAND-DOWN 成空白。两个实例位置不同：
    // 工具结果那个在回复中段，消息卡那个在末尾。去掉这个就只剩末尾了。
    const details = isNewHost
      ? { card: buildStickerCard(cardOptions) }
      : buildStickerDeliveryDetails(mediaItem, cardOptions, hostVersion);
    const delivery = deferredOk ? 'deferred' : (isNewHost ? 'card' : (useNativeMedia ? 'media' : 'card'));
    await recordSuccessfulExposure({
      dataDir,
      agentId,
      stickerId: best.id,
    }).catch((error) => ctx?.log?.warn?.('[biaoqingbao] 曝光记账失败:', error?.message || error));
    await recordRecentMatch({
      dataDir,
      ctx,
      stickerId: best.id,
      description: best.description,
      emotion,
      agentId,
      ts: Date.now(),
      delivery,
    }).catch((error) => ctx?.log?.warn?.('[biaoqingbao] 最近配图记录失败:', error?.message || error));
    ctx?.log?.debug?.(`[biaoqingbao] express 交付协议: ${delivery}${hostVersion ? ` (Hana ${hostVersion})` : ' (未知版本)'}`);
    return {
      content: [{ type: 'text', text: buildStickerArchiveText(best, emotion) }],
      details,
    };
  }

  return reply({
    ok: true,
    data: {
      action: 'selected',
      sticker: {
        id: best.id,
        file: best.file,
        description: best.description,
        filePath,
        mime,
        url: `data:${mime};base64,${buffer.toString('base64')}`,
        score: best._score,
      }
    }
  });
}
