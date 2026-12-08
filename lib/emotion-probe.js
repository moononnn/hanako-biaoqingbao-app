// lib/emotion-probe.js - 情绪交接实验的探针。
//
// 2026-12-07 起的一次实验：把「这一轮该配什么情绪」的选词权从辅助模型交回主模型。
// 这是一次基本盘改动，所以同时埋探针，把「改动后到底和改动前有什么不一样」记成结构化数据，
// 而不是只靠体感。
//
// 记三件事：
//   ① decision —— 每一轮辅助模型的判断（新版是处境+候选，旧版只有情绪词）
//   ② outcome  —— 这一轮最后有没有真配图、配的什么、emotion 是模型自己给的还是照抄候选
//   ③ shadow   —— 采样让旧版 prompt 在后台再判一次，把两套判断并排放在同一轮里对照
//
// 单独一份 jsonl，不跟 observer-debug.log 混在一起：那份是给人看的流水，这份是给统计用的。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './shared.js';
import { appendBoundedLog } from './log-trim.js';

export const PROBE_FILE = path.join(DATA_DIR, 'emotion-probe.jsonl');
// 影子对照采样率：1 = 每轮注入都再问一次旧版，0 = 关。
// 默认 0：影子对照是额外一次辅助模型调用，要钱也要通道。
// 怎么开：往 DATA_DIR/shadow-rate.txt 里写个数字（如 0.5），下一轮就生效，不用重载；
// 删掉文件就回到关。环境变量 BIAOQINGBAO_SHADOW_RATE 当辅助，宿主进程里不好设。
// 用文件而不是环境变量，是因为 App 跑在宿主进程里，process.env 改不了。
const SHADOW_FILE = path.join(DATA_DIR, 'shadow-rate.txt');

function clampRate(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function readShadowRate() {
  try {
    const raw = fs.readFileSync(SHADOW_FILE, 'utf8').trim();
    return clampRate(Number(raw));
  } catch { /* 没文件就看环境变量 */ }
  const env = process.env.BIAOQINGBAO_SHADOW_RATE;
  if (env === undefined || env === '') return 0;
  return clampRate(Number(env));
}

export const SHADOW_RATE_FILE = SHADOW_FILE;
export { readShadowRate };

function write(record) {
  try {
    appendBoundedLog(PROBE_FILE, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n', {
      max: 4 * 1024 * 1024,
      keep: 1 * 1024 * 1024,
    });
  } catch { /* 探针写不进去不影响配图 */ }
}

/** 辅助模型这一轮判了什么。 */
export function recordDecision({
  sessionKey = '', agentId = '', window = '', promptVersion = 'v2',
  hasEmotion = false, injected = false, moment = '', need = '', lean = [], emotion = '', reason = '',
  keywords = [], scene = '', tone = '', intensity = '', latencyMs = 0, freq = 0,
  hintLength = 0, source = 'emotion',
} = {}) {
  write({
    type: 'decision', promptVersion, source,
    session: shortSession(sessionKey), agentId, window, freq,
    hasEmotion, injected, moment, need, lean, emotion, reason,
    keywords, scene, tone, intensity, latencyMs, hintLength,
  });
}

/** 这一轮的结局：配了没配、谁给的词、最后配了哪张。 */
export function recordOutcome({
  sessionKey = '', agentId = '', kind = '', emotion = '', emotionFrom = '',
  stickerId = '', score = null, leanTop = '', note = '',
} = {}) {
  write({
    type: 'outcome', kind,
    session: shortSession(sessionKey), agentId,
    emotion, emotionFrom, leanTop, stickerId, score, note,
  });
}

/**
 * 注意力探针：注入之后，主模型到底为「配图」花了多少心思。
 *
 * 这是「打架」唯一可量的形态。以前那版的坑是文案把词写死（「你似乎有些好奇」），
 * 不认同就得花一段推理去驳回——那段推理就是白花的算力。新版把词降为默认值，
 * 理论上只要忽略就行，但到底忽略没有，只能看主模型自己的思考里有没有碰上这件事。
 *
 * @param {object} p
 * @param {boolean} p.mentioned 这一轮的思考里出现了表情包/配图/贴图/express
 * @param {boolean} p.hasThinking 宿主把思考内容一同交给了钩子
 */
export function recordAttention({
  sessionKey = '', agentId = '', injected = false, delivered = false,
  hasThinking = false, mentioned = false, snippet = '',
} = {}) {
  write({
    type: 'attention',
    session: shortSession(sessionKey), agentId,
    injected, delivered, hasThinking, mentioned,
    snippet: String(snippet || '').slice(0, 80),
  });
}

/** 影子对照：同一轮里旧版 prompt 会判成什么。 */
export function recordShadow({ sessionKey = '', agentId = '', v1 = {}, v2 = {}, latencyMs = 0, error = '' } = {}) {
  write({
    type: 'shadow',
    session: shortSession(sessionKey), agentId, latencyMs,
    v1Emotion: v1.emotion || '', v1Reason: v1.reason || '',
    v2Lean: v2.lean || [], v2Moment: v2.moment || '', v2Need: v2.need || '',
    same: Boolean(v1.emotion) && Array.isArray(v2.lean) && v2.lean.includes(v1.emotion),
    error,
  });
}

/** 影子对照要不要在这一轮跑。 */
export function shouldSampleShadow(random = Math.random, rate = readShadowRate()) {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return random() < rate;
}

// 会话路径只留尾巴，避免把完整本机路径写进日志。
function shortSession(sessionKey) {
  const text = String(sessionKey || '');
  if (!text) return '';
  const parts = text.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/');
}

/**
 * 把 jsonl 汇总成一张对照表。只读，不写。
 * @returns {{decisions:number, outcomes:number, injected:number, adopted:number, adoptRate:number,
 *            emotionFromModel:number, emotionFromLean:number, shadow:number, shadowSame:number,
 *            shadowSameRate:number, byEmotion:Record<string,number>, byLeanTop:Record<string,number>}}
 */
export function summarizeProbe(file = PROBE_FILE) {
  const out = {
    decisions: 0, judged: 0, injected: 0, outcomes: 0, adopted: 0, adoptRate: 0,
    emotionFromModel: 0, emotionFromLean: 0,
    shadow: 0, shadowSame: 0, shadowSameRate: 0,
    byEmotion: {}, byLeanTop: {},
  };
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch { return out; }
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'decision') {
      out.decisions++;
      if (row.hasEmotion) out.judged = (out.judged || 0) + 1;
      if (row.injected) out.injected++;
      const top = Array.isArray(row.lean) ? row.lean[0] : '';
      if (top) out.byLeanTop[top] = (out.byLeanTop[top] || 0) + 1;
      if (row.emotion) out.byEmotion[row.emotion] = (out.byEmotion[row.emotion] || 0) + 1;
    } else if (row.type === 'outcome') {
      out.outcomes++;
      if (row.kind === 'express') out.adopted++;
      if (row.emotionFrom === 'model') out.emotionFromModel++;
      if (row.emotionFrom === 'lean') out.emotionFromLean++;
    } else if (row.type === 'shadow') {
      if (row.error) continue;
      out.shadow++;
      if (row.same) out.shadowSame++;
    } else if (row.type === 'attention') {
      out.attention = (out.attention || 0) + 1;
      if (row.injected) out.attInjected = (out.attInjected || 0) + 1;
      if (row.injected && row.mentioned) out.attMentioned = (out.attMentioned || 0) + 1;
      if (row.hasThinking === false) out.attNoThinking = (out.attNoThinking || 0) + 1;
    }
  }
  out.adoptRate = out.injected ? Math.round((out.adopted / out.injected) * 1000) / 10 : 0;
  out.shadowSameRate = out.shadow ? Math.round((out.shadowSame / out.shadow) * 1000) / 10 : 0;
  return out;
}
