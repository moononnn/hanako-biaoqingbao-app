// lib/observer.js - 情绪感知器 + 场景频率控制（App 版）
//
// 从插件版 extensions/observer.js 移植。判断逻辑、频率抽样、注入文案尽量逐字保留，
// 只换环境依赖，改动点如下：
//
//   1. 事件源：插件版挂在 Pi SDK extension 的 'context' 事件上（pi.on('context')），
//      App 版挂在宿主钩子 ctx.hooks.onDecision('agent/pre-step') 上，由 index.js 调用。
//   2. 辅助模型：插件版走本地 HTTP 自调 /api/text-analysis，App 里起不了本地服务，
//      改为直接调用 lib/text-analysis.js（与 HTTP 路由同一份实现）。
//   3. 工具发现路线：插件版要给模型解释「怎么找到 biaoqingbao_express」这套旧宿主拐杖，
//      App 里工具就叫 express 且直接可见，文案改为直呼其名。
//   4. 注入通道：插件版走双通道（custom 消息 + 用户消息尾部追加）。App 版只保留
//      尾部追加这一条 —— 宿主是否保留 role:'custom' 未经验证，赌不起；单通道同时
//      也消掉了「两条通道说同一件事、模型各发一张」的老问题。
//   5. 频率口径（2026-10-25）：不再问模型「这是闲聊还是正事」，改看会话挂在哪个页面
//      （session:get 的 namespace：home / code）。聊天页走 daily 那档，Code 页走 task 那档。
//      scene_type 照样问、照样进日志，但不再参与频率决定——它只当现场记录用。
//
// 待实机确认：pre-step 返回的 messages 是否只在本次请求生效、不落进会话历史。
// 插件版靠 custom role 保证不落历史，App 版改成追加到用户消息尾部后需要复核这一条。
// 若不落历史，两种环境行为等价。

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  readTextConfig, readAgentFreq, isAutoImageEnabled, isCodeWindowEnabled, getAgentFreqSettings,
  consumeAgentStickerCooldown, resolveAgentId, matchRitualWord, sanitizeTag,
  DATA_DIR,
} from './shared.js';
import { analyzeConversation } from './text-analysis.js';
import { runJevShadow, shouldSampleNegative } from './jev-shadow.js';
import { clearInjection, rememberInjection, peekInjection } from './pseudo-tag.js';
import { recordDecision, recordOutcome, recordShadow, shouldSampleShadow } from './emotion-probe.js';
import { rememberDebt, peekDebt, clearDebt } from './carry-over.js';
import { resolveExpressToolName, splitExpressToolName, pickExpressToolNameFromMessages } from './tool-name.js';
import { getSessionMetaResolver, isCodeSession, isSubagentSession, pickWindowFreq, resolveEffectiveNamespace, shouldSkipForCodeWindow, windowLabel } from './session-kind.js';
// 自记的 Code 会话名单（会话 id）：分区解析偶尔会问错会话，这名单能兜住。
import { readCodeSessions } from './input-button.js';
import { createInflightGuard, createBusyBackoff } from './hook-throttle.js';
import { isRpcBusyError } from './rpc-retry.js';
import { isStickerNudgeText } from './turn-anchor.js';

// 测试开关（2026-12-12）：DATA_DIR/force-inject.txt 存在就跳过「有没有情绪」和频率闸门，
// 每轮都注入。只为快速验证文案能不能推动模型调工具用，不做生产用途。
// 用文件不用设置项：开起来不用重载，删掉马上恢复。
function forceInjectOn() {
  try {
    return readFileSync(join(DATA_DIR, 'force-inject.txt'), 'utf8').trim().toLowerCase() !== 'off';
  } catch { return false; }
}

// 1MB / 3000 行：这份日志是排障用的，一天就能写到几百 KB。
// 只留 200 行的话，出了事回头看已经滚没了。1MB 量级做一次重写也就百来毫秒，不影响主流程。
const DEBUG_LOG_MAX_BYTES = 1024 * 1024;
const DEBUG_LOG_KEEP_LINES = 3000;

export function passesFrequency(percent, randomValue = Math.random()) {
  const probability = Math.max(0, Math.min(100, Number(percent) || 0));
  return randomValue < probability / 100;
}

// 会话分区（聊天页 / Code 页）解析器全进程共用一份：
// 宿主总线对象在进程内是同一个，缓存也就能共用（配图准入和输入栏按钮问的是同一段会话）。
async function resolveSessionMeta(ctx, session) {
  const bus = ctx?.bus;
  if (!bus || typeof bus.request !== 'function') return { namespace: '', title: '', sessionId: '' };
  const resolver = getSessionMetaResolver(bus, (line) => appendLog(observerLogPath(), `[context] ${line}`));
  return resolver({ sessionId: session?.sessionId, sessionPath: session?.sessionPath });
}

/** 同步看缓存里的会话分区，拿不到就是 null（第一轮、或换了新的总线对象）。 */
function peekSessionMeta(ctx, session) {
  const bus = ctx?.bus;
  if (!bus) return null;
  const resolver = getSessionMetaResolver(bus);
  if (!resolver || typeof resolver.peek !== 'function') return null;
  return resolver.peek({ sessionId: session?.sessionId, sessionPath: session?.sessionPath });
}

export function getConditionalScenePercent(sceneFreq, preFreq) {
  if (preFreq <= 0 || sceneFreq <= 0) return 0;
  return Math.min(100, sceneFreq / preFreq * 100);
}

// ── 旧版情绪感知 prompt（v1，2026-12-07 起只给影子对照用）──
// 仍是「预测助手会感受到什么情绪」，与新版并排采样，结果只进探针，不参与任何决定。
// 留在这里的价值就一个：能拿同一轮的处境，对照两套判断到底差在哪里。
//
// v0.34.51 - keywords 输出：完整语境不再只压进一个情绪词，改由 keywords 承载
//   「此刻在聊什么具体事」，供 express 的情境通道检索用。
//   emotion 仍要求是纯感受词，禁止把事件塞进情绪词里（实测长句向量匹配会退化成近随机）。
const EMOTION_DETECT_PROMPT_V1 = `你是一个情绪感知器。分析对话上下文，判断助手在回复用户时可能感受到什么情绪、此刻在聊什么具体的事，以及当前对话的场景类型。

只返回纯JSON（不要markdown代码块）：
{"has_emotion": true/false, "emotion": "", "keywords": [], "scene": "", "tone": "", "intensity": "", "scene_type": "", "reason": ""}

- has_emotion：助手在回复时是否有情绪波动（true=有，false=没有）
- emotion：助手可能感受到的情绪，一个词或短句。必须是情绪感受词，不要行为描述。
  ✅ 正确：兴奋、得意、委屈、心疼、无奈、感动、无语、治愈、吃瓜、撒娇、社死、emo、想抱抱你、哭笑不得、偷着乐
  ❌ 错误：耐心解释、正在思考、认真分析、努力帮忙（这些是行为，不是情绪）
  注意：尽量用具体的情绪词（如"兴奋""得意"）而不是泛词（如"开心"）。只写感受本身，不要把发生的事情塞进这个词里（写"哭笑不得"，不要写"被连续放鸽子的哭笑不得"）。
- keywords：3-6 个具体词，从对话里正在说的人、事、物中提取（如"加班""放鸽子""生日""猫""赶论文"）。这些词会拿去表情包库里找同一话题的图，越具体越好；不要放情绪词（"开心""难过"这类不要），不要抽象概念，不要长句。
- scene：这张图要回应的具体情境，最多4字（如"等回复""加班"）；不明确就留空。与 scene_type 的聊天类型不同。
- tone：回复时的表达姿态，如"自嘲""调侃""撒娇""安慰"；不明确就留空，不要把用户情绪误当伙伴的语气。
- intensity：伙伴这次表达的情绪强度，light / medium / strong；拿不准就留空。
- scene_type：当前对话场景，三选一："闲聊"（日常聊天、吐槽、玩梗、情感交流）、"正事"（技术讨论、写代码、查资料、工作执行）、"中性"（介于两者之间，或难以判断时）
- reason：一句话说明为什么（说清是什么事引发了什么情绪）

判断标准：
- 关注的是"助手在回复时会感受到什么情绪"，不是用户的状态
- 即使是技术讨论，如果助手可能感到兴奋、得意、挫败等情绪，has_emotion 也可以是 true
- 纯粹的信息检索、文件操作、无情感色彩的执行任务 = 无情绪
- 情绪不需要很强烈，只要有"想表达点什么"的感觉就行`;

// ── 新版处境感知 prompt（v2，2026-12-07 实验分支）──
// 三处关键差别：
//   ① 不再预测「助手会感受到什么」，改读「这一轮她是什么状态、更想要什么」；
//   ② 以最后一条用户消息为准，之前的内容只当背景（现场就是被之前的技术讨论带跑的）；
//   ③ lean 给 2-3 个候选方向而不是钉死一个词——选词的权留给真正要开口的那一方。
const EMOTION_DETECT_PROMPT = `你是一个对话处境感知器。你的任务不是预测回复者会有什么感受，而是读清楚：这一轮刚刚发生了什么、她此刻是什么状态、这一轮更适合用什么方式回应。

只返回纯JSON（不要markdown代码块）：
{"has_emotion": true/false, "moment": "", "need": "", "lean": [], "keywords": [], "scene": "", "tone": "", "intensity": "", "scene_type": "", "reason": ""}

- has_emotion：这一轮有没有值得配一张图的情绪色彩（false = 纯信息、纯执行，没什么可表达的）
- moment：一句话说清这一轮发生了什么、她此刻什么状态。说事，不要堆形容词。**不超过40字。**
  ✅ 「她被测试弹窗打断，有点烦，需要先安抚」
  ✅ 「她刚看到效果跑通，兴奋地来报喜」
  ❌ 「好奇」（这是猜回复者的感受，不是读处境）
- need：这一轮她要的是哪种情绪回应，三选一：「安抚」（她难受、累、被坑，需要先被安）、「一起乐」（她开心、跑通了，想有人跟她一起高兴）、「认同」（她在抱怨、吐槽或求证，需要被站队）。三个都不沾，就说明这一轮不该配图，has_emotion 给 false。
- lean：如果这一轮真要配一张图，2-3 个最合适的表达，按贴合度排序，只写感受词
  ✅ ["抱歉","心疼"] ✅ ["得意","偷着乐"] ❌ ["耐心解释","认真分析"]（行为不是感受）
  实在想不出贴切的就留空数组。
- keywords：3-6 个从对话里正在说的人、事、物中提取的具体词（如"加班""放鸽子""弹窗""截图"）。这些词会拿去图库找同话题的图，越具体越好；不要放情绪词，不要抽象概念，不要长句。
- scene：这张图要回应的具体情境，最多4字（如"等回复""加班"）；不明确就留空。
- tone：回应时的姿态，如"自嘲""调侃""撒娇""安慰"；不明确就留空。
- intensity：这一轮情绪强度，light / medium / strong；拿不准就留空。
- scene_type：三选一："闲聊"（日常聊天、吐槽、玩梗、情感交流）、"正事"（技术讨论、写代码、查资料、工作执行）、"中性"（或者难以判断时）
- reason：一句话说明为什么（不超过30字），要指向最后一条用户消息里的具体线索

判断要求：
- 以最后一条用户消息为准：这一轮的变化就在它身上，之前的内容只当背景，不要被整段对话的基调带跑
- 不预测回复者会有什么感受，也不替它选词：你只负责读清处境、给出可选方向
- 即使是技术讨论，如果刚跑通、卡住、被夸、被抱怨，也算有情绪色彩
- 纯信息检索、文件操作、无情感的执行任务 = 无情绪`;

// ── 调辅助模型分析情绪（与 /api/text-analysis 同一条链路）──
// 宿主给 pre-step 的硬超时是 30 秒（实测 RPC callback.hooks.adjudicate timed out
// after 30000ms）。实测选定的辅助模型典型响应 14～18 秒：单次要给足，
// 不能再靠「两次短超时相加」拼——总时长一样，但每次都被砍一半。
// 预算 24 秒（单次上限 22 秒），留出余量给宿主的 30 秒闸门。
//
// 2026-12-01 短暂收到 14 秒后当天撤回：14 秒只盖住 85.2% 的分析，每七八回合就会
// 无声地少配一张图；24 秒盖住 99.5%。提速只能从「别重复问」上拿，不能从压缩准确率上拿。
const OBSERVE_BUDGET_MS = 24000;

async function callEmotionAnalysis(ctx, messages, agentId = 'unknown') {
  const result = await analyzeConversation({
    ctx,
    messages,
    prompt: EMOTION_DETECT_PROMPT,
    totalBudgetMs: OBSERVE_BUDGET_MS,
  });
  if (!result.ok) return { ok: false, error: result.error || '模型调用失败' };
  return result;
}

// ── Jev 旁路观测点 ──
// v0.34.54：这里采样，判出来的分才有对照物。正样本（真贴了图）必采，
// 负样本抽 25%，正负都有才判得出 Jev 到底更准还是只是更敢发。
const JEV_STATE_TURNS = 6;

function extractMsgText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.find(part => part?.type === 'text' && typeof part.text === 'string')?.text || '';
  }
  return '';
}

export function buildJevState(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .filter(m => m?.role === 'user' || m?.role === 'assistant')
    // 2026-12-16：跳过我们自己追加的 💡 配图提示。它是 role:'user'，混进 state 会让 Jev
    // 看到一句人为的催配话，判断就不干净了。
    .filter(m => !isNudgeMessage(m))
    .map(m => {
      const text = extractMsgText(m.content);
      return text ? `${m.role === 'user' ? '用户' : '助手'}：${text}` : '';
    })
    .filter(Boolean)
    // 先滤掉没正文的（工具调用步），再取最后 6 条。原来先 slice 后滤，工具步一多就拼出空 state，
    // Jev 直接报「缺少 state」，旁路白丢样本。
    .slice(-JEV_STATE_TURNS)
    .join('\n');
}

function observeJev(logPath, ctx, messages, session, { decision, data, emotion, sceneType, agentId, emotionLatencyMs, positive }) {
  if (!positive && !shouldSampleNegative()) return;
  const jevState = buildJevState(messages);
  // 工具步里最后几条可能全是工具消息，拼不出 state；空 state 发出去 Jev 会拒收（缺 state），不发也不记。
  if (!jevState) return;
  void runJevShadow({
    state: jevState,
    actual: {
      decision,
      has_emotion: data?.has_emotion === true,
      emotion: emotion || data?.emotion || '',
      scene_type: sceneType || data?.scene_type || '',
      intensity: data?.intensity || '',
      emotion_latency_ms: emotionLatencyMs,
    },
    agentId,
    sessionId: session?.sessionId || '',
    positive,
    // ctx 必须带上：App 里全局 fetch 不通，Jev 得走宿主的受控出口
    ctx,
  }).catch((error) => {
    appendLog(logPath, `[context] Jev 旁路失败: ${error.message}`);
  });
}

// ── ritual 词表（问候词短路）──
// v0.8.1 - 消息超过这个长度就不当问候。真问候都很短：一句「早安」或「早安呀，起来了吗」。
const RITUAL_MAX_CHARS = 20;
const RITUAL_WORDS = [
  '早安', '早呀', '早上好', '早安呀', '中午好', '下午好', '晚上好',
  '晚安', '晚安安', '不早了', '该睡了',
  '你好', '哈喽', '嗨', 'hi', 'hello',
  '在吗', '想你'
];

export function detectRitual(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let last = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') { last = messages[i]; break; }
  }
  if (!last) return null;
  const text = (typeof last.content === 'string' ? last.content :
                (Array.isArray(last.content) ? (last.content.find(p => p?.type === 'text')?.text || '') : ''))
               .toLowerCase().trim();
  if (!text) return null;
  // v0.8.1 - 长消息不当问候。实测：一段讨论「早安这个词怎么配图」的技术对话也含「早安」，
  // 以前照样触发问候注入，等于在聊别的事时被硬配一张问候图。真问候都很短。
  if (text.length > RITUAL_MAX_CHARS) return null;
  for (const w of RITUAL_WORDS) {
    // v0.19.5 - 英文短词用词边界（matchRitualWord），避免 this/while/something 误判 hi
    if (matchRitualWord(text, w)) return { word: w, text };
  }
  return null;
}

// ── 调试日志（带轮转，最多保留 200 行）──
export function observerLogPath() {
  return join(DATA_DIR, 'observer-debug.log');
}

function appendLog(logPath, line) {
  try {
    const dir = dirname(logPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    const entry = `${ts} ${line}\n`;
    try {
      const stat = statSync(logPath);
      if (stat.size > DEBUG_LOG_MAX_BYTES) {
        const old = readFileSync(logPath, 'utf-8').split('\n').slice(-DEBUG_LOG_KEEP_LINES).join('\n');
        writeFileSync(logPath, old + entry, { encoding: 'utf-8' });
        return;
      }
    } catch { /* 文件不存在就往下走正常追加 */ }
    writeFileSync(logPath, entry, { flag: 'a', encoding: 'utf-8' });
  } catch { /* 写日志失败不能影响主流程 */ }
}

// v0.34.51 - 关键词清洗：数组或逗号分隔字符串都收，去重、截长、限个数
const MAX_KEYWORDS = 6;
const KEYWORD_MAX_LEN = 12;
export function sanitizeKeywords(raw, maxCount = MAX_KEYWORDS) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，、]/) : []);
  const out = [];
  for (const item of list) {
    const k = sanitizeTag(item, KEYWORD_MAX_LEN);
    if (!k || out.includes(k)) continue;
    out.push(k);
    if (out.length >= maxCount) break;
  }
  return out;
}

// 新版 lean 候选的清洗：数组或分隔符字符串都收，去重、每个不超十二字、最多三个。
// 只做形状清洗，不替模型判词好不好。
export function sanitizeEmotionList(raw, max = 3) {
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[,，、;；]/) : []);
  const out = [];
  for (const item of list) {
    // 只收字符串：辅助模型偶尔把候选写成对象，String() 会变成 "[object Object]" 混进候选。
    if (typeof item !== 'string') continue;
    const word = sanitizeTag(item, 12);
    if (word && !out.includes(word)) out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

// 影子对照：采样让旧版 prompt 在后台再判一次，结果只写探针，不参与任何决定。
// 故意不 await：它不参与这一轮的注入，不能把钩子拖住；失败静默。
async function runShadowCompare({ ctx, messages, agentId, sessionKey, mine }) {
  if (!shouldSampleShadow()) return;
  // 先等几秒再问：影子对照与下一轮的主分析会抢同一条模型通道，
  // 撞上就是 RPC 槽满，正常那一步反而被拖。错开比抢快重要。
  await new Promise((r) => { const t = setTimeout(r, SHADOW_DELAY_MS); t.unref?.(); });
  const startedAt = Date.now();
  try {
    const result = await analyzeConversation({
      ctx, messages, prompt: EMOTION_DETECT_PROMPT_V1, totalBudgetMs: OBSERVE_BUDGET_MS,
    });
    if (!result.ok) {
      recordShadow({ sessionKey, agentId, v2: mine, latencyMs: Date.now() - startedAt, error: result.error || 'failed' });
      return;
    }
    const data = result.data || {};
    recordShadow({
      sessionKey, agentId,
      v1: { emotion: sanitizeTag(data.emotion || '', 30), reason: sanitizeTag(data.reason || '', 40) },
      v2: mine,
      latencyMs: Date.now() - startedAt,
    });
  } catch (e) {
    recordShadow({ sessionKey, agentId, v2: mine, error: String(e?.message || e) });
  }
}

// 影子对照推迟多久才去问旧版（毫秒）。5 秒：够下一轮主分析先跑，又不至于拖太久。
const SHADOW_DELAY_MS = 5000;

// ── 注入提示 ──
// 工具名由调用方传进来：宿主 1.0.x 给的是短名 express，1.1.x 起变成
// `app__<appId>__express_<hash>` 这种完整名，裸喊短名会被判未知工具。
// 这里只负责把拿到的名字原样写进文案，命名规则不归这个文件管。
export function buildHintText(context, keywords = [], reason = '', query = {}, toolName = '') {
  // 2026-12-07 实验分支：第一参数既可以是情绪词（旧调用），也可以是处境对象：
  //   { moment, need, lean[], emotion }
  // 关键差别：不再把「情绪参数用「X」」钉死。一个具体的词被写进指令，
  // 另一个模型就得花一段推理去驳回它（现场就是这样）。选词的权交回给要开口的那一方。
  const ctx = (typeof context === 'object' && context !== null) ? context : { emotion: String(context || '') };
  const emotion = String(ctx.emotion || '').trim();
  const moment = String(ctx.moment || '').trim();
  const need = String(ctx.need || '').trim();
  const lean = Array.isArray(ctx.lean) ? ctx.lean.map((x) => String(x || '').trim()).filter(Boolean) : [];
  // 上一轮欠的那张（lib/carry-over.js）；没有就是 null。
  const debt = ctx.debt && typeof ctx.debt === 'object' ? ctx.debt : null;
  const kwList = keywords.join('、');
  const extra = [
    kwList ? `关键词：${kwList}` : '',
    // 场景留给选图用（express 拿它做情境检索）；语气和强度那两项没人用，砍了省字。
    query.scene ? `场景：${query.scene}` : '',
  ].filter(Boolean).join('；');
  const because = reason ? `（${reason}）` : '';
  // 完整名照抄，并把 tool_call 的两个参数一并写清：10-16 实测模型自己试错两次才走通，
  // 少这次试错就少一轮正文重写。
  // 查不到名字时也写 tool_call + 裸短名：1.1.x 实测 server=biaoqingbao-app、tool=express 能解析，
  // 而直接裸调 express 会被当成未知延迟工具。
  const full = splitExpressToolName(toolName);
  const toolRef = full
    ? `用 tool_call 调它（server 填 \`${full.server}\`，tool 填 \`${full.tool}\`）`
    : (toolName === 'express'
      ? '调用 express 工具即可'
      : '用 tool_call 调它（server 填 `biaoqingbao-app`，tool 填 `express`）');
  const argHint = `${toolRef}${extra ? `，可带上${extra}` : ''}。`.replace('可以带上这些参考：', '可带上');
  // v0.7.7 - 从「这一轮就配一张」改成「合适才配」：
  //   原来的硬口令把「不想配」这条路堵死了，模型只能拿最接近的图硬凑，
  //   而最接近的图往往方向相反（「不好意思」→「不是哥们」）。
  // 2026-12-12 - 文案再压短：原来 250 多字，实测我的思考里几乎不提配图（mention 3.6%），
  //   埋在一堆工具输出后面根本读不到。压到 120 字内，只留「做什么 + 默认值 + 三条护栏」。
  const guards = '一轮最多一张；没贴切的就跳过；别用文字写标记代替，那样发不出图。';
  const head = '配图：';
  // 上一轮欠的：说清楚是欠账，别让我以为这一轮要配两张。
  const debtText = debt && (debt.emotion || (debt.lean || [])[0])
    ? `上一轮那张还欠着（「${debt.emotion || debt.lean[0]}」）。`
    : (debt ? '上一轮那张还欠着。' : '');
  const lead = moment
    ? `${moment}${need ? `，要${need}` : ''}。`
    : (emotion ? `大概想表达「${emotion}」${because}。` : `要表达点什么${because}。`);
  const permission = lean.length
    ? `emotion 不填默认「${lean[0]}」${lean.length > 1 ? `，其它方向还有${lean.slice(1).map((x) => `「${x}」`).join('、')}` : ''}。`
    : 'emotion 填你此刻真实的感受。';
  return `💡 ${head}${debtText}${lead}${permission}${argHint}${guards}`;
}

// 注入提示：不改宿主传进来的消息对象，返回一份新的消息数组。
//
// 2026-12-13 找到真正的断点：宿主从 12-10 起改了契约，日志里明写
//   hooks.onDecision("agent/pre-step") mutated committed prefix (firstDivergedIndex=365,
//   committedCount=470); decision rejected
// 一个回合里模型往往要连调几步工具，那条用户消息早就被"提交"了，
// 再去改它的 content 就是改已提交前缀，整份 decision 直接被丢。
// 后果是自己都没意识到：辅助模型跑了、日志写了"已注入"、文案一条都没送到模型。
// 所以改成只往末尾追加一条独立提示，前 N 条一个字节都不碰。
//
// 同一个回合里会回调很多次，所以先看看末尾是不是已经挂着我们的提示：
// 是就换成新的（不堆叠），不是就往后追加一条。
const NUDGE_MARK = '💡 配图：';

function isNudgeMessage(message) {
  const content = message?.content;
  if (typeof content === 'string') return content.includes(NUDGE_MARK);
  if (Array.isArray(content)) {
    return content.some((part) => part?.type === 'text' && String(part.text || '').includes(NUDGE_MARK));
  }
  return false;
}

// 2026-12-17：平台另注的「💡 这轮很适合配张表情图…」提醒也是 role:'user'，同样不算用户发言。
// 不跳过它，同一回合里会被当成「用户说了新话」：指纹变 → 重新分析重注，回合锚点也被顶掉。
function isPlatformNudgeMessage(message) {
  const content = message?.content;
  if (typeof content === 'string') return isStickerNudgeText(content) && !content.includes(NUDGE_MARK);
  if (Array.isArray(content)) {
    return content.some((part) => part?.type === 'text' && isStickerNudgeText(String(part.text || '')));
  }
  return false;
}

function isAnyNudgeMessage(message) {
  return isNudgeMessage(message) || isPlatformNudgeMessage(message);
}

export function buildInjectedMessages(messages, context, keywords = [], reason = '', query = {}, toolName = '') {
  if (!Array.isArray(messages)) return null;
  // 2026-12-16：找到真正的用户消息（跳过我们自己追加的 💡 提示）。
  // 它之后只要已经挂着一条提示，这一回合就提醒过了；后面的步不再追加。
  // 原来只看末尾是不是提示，但模型调一次工具后提示就不在末尾了，于是每一步又注一遍，
  // 同一步里的模型被反复催着发第二张（本次「同轮配两张图」的根因）。
  let lastRealUser = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue;
    if (isAnyNudgeMessage(messages[i])) continue;
    if (!extractMsgText(messages[i].content)) continue; // 工具结果也标 role:'user'，有正文的才是用户的话
    lastRealUser = i;
    break;
  }
  if (lastRealUser < 0) return null; // 没有用户消息时不注入
  for (let i = lastRealUser + 1; i < messages.length; i += 1) {
    if (isAnyNudgeMessage(messages[i])) return null; // 本回合已经提醒过了（含平台另注的那种）
  }
  const nudge = buildHintText(context, keywords, reason, query, toolName);
  return [...messages, { role: 'user', content: nudge }];
}

// ── 主入口：agent/pre-step ──
// 返回 { messages } 表示改写这一轮要发的消息；返回 undefined 表示什么都不做。
// 任何异常都不许冒泡到钩子外面，配图失败不能影响聊天。

// ── 同一回合只判一次（2026-12-01）──
// 现场：一个用户回合里模型往往要连调几步工具，每步宿主都会回调一次 agent/pre-step。
// 老实现每一步都重新抽频率、重新问一次辅助模型，于是同一回合能连排好几次串行等待。
// observer-debug.log 2026-12-01 09:46:39 → 09:49:28 就是这个形状：同一条会话连等
//   17.6s / 11.3s / 18s / 11.7s / 6.2s / 6.7s / 5.6s / 22s（超时），两分五十秒全花在
//   回话开始之前。情绪由用户那句话决定，一步之内不会变；重复分析只是把同一份答案
//   排队等第二遍，还顺带把宿主的 App RPC 待处理位占住。
//
// 缓存键：这个会话里「最后一条用户消息的绝对下标 + 内容指纹」。
//   用绝对下标而不只是内容，是因为同一句话连发两次（「嗯」/「嗯」）确实也是两个回合；
//   新回合的用户消息会让下标变，指纹自然不同。
//
// TTL 从 90 秒提到 30 分钟（2026-12-03）：90 秒是按「普通聊天一回合几秒」拍的，
// 但 Code 页一个任务回合能跑半小时（实测最长 80 步）。缓存一过期就再问一次，
// 于是这类回合平均又问 3.9 次、最多 20 次 —— 提速在短回合里生效了，在长回合里几乎漏光。
// 指纹已经含下标，会话被压缩时下标会变、自然不命中，TTL 只是最后一道兜底，不用短。
const TURN_VERDICT_TTL_MS = 30 * 60 * 1000;
const TURN_VERDICT_MAX = 64;
const turnVerdicts = new Map();

function fingerprintHash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return h;
}

/** 最后一条有正文的 user 消息的位置与指纹；没有就返回空串。 */
export function turnFingerprint(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== 'user') continue;
    // 2026-12-16：跳过我们自己追加的 💡 配图提示。它也是 role:'user'，宿主把它带进下一步后，
    // 会被当成「用户说了新的话」→ 指纹变了 → 同一回合重新分析、重新注入、再催一张，同轮连出两张。
    if (isAnyNudgeMessage(messages[i])) continue;
    const text = extractMsgText(messages[i].content);
    if (!text) continue;
    return `${i}:${text.length}:${fingerprintHash(text)}`;
  }
  return '';
}

function readTurnVerdict(sessionKey, fp) {
  if (!sessionKey || !fp) return null;
  const hit = turnVerdicts.get(sessionKey);
  if (!hit) return null;
  if (hit.fp !== fp || Date.now() - hit.at > TURN_VERDICT_TTL_MS) {
    turnVerdicts.delete(sessionKey);
    return null;
  }
  return hit.verdict;
}

// verdict 两种形状：
//   { action: 'inject', emotion, keywords, reason, query }  这一回合要提示配图
//   { action: 'skip', why }                                 这一回合不配图
// 「不配图」也缓存：没情绪、失败、频率没过都是这回合的结论，后面的步再问一遍
// 只会再等一次同样的时长 —— 实测失败那次已经等了 22 秒，没有第二次能更快。
function writeTurnVerdict(sessionKey, fp, verdict) {
  if (!sessionKey || !fp) return;
  if (turnVerdicts.size >= TURN_VERDICT_MAX) turnVerdicts.delete(turnVerdicts.keys().next().value);
  turnVerdicts.set(sessionKey, { fp, at: Date.now(), verdict });
}

/** 只给测试用：清空回合缓存。 */
export function __resetTurnVerdicts() {
  turnVerdicts.clear();
}

// 钩子级节流（2026-10-26）：同一会话在飞时不再排第二份，撞上宿主 RPC 上限就整体退避一小会儿。
// 这两条空转在实机日志里就是一小时 1150 条 adjudicator threw（机制见 lib/hook-throttle.js）。
const inflight = createInflightGuard();
const busyBackoff = createBusyBackoff({ windowMs: 20000 });
// 同时在跑的情绪分析上限（2026-10-26）。
// 这一步一次要问模型，实测中位数 5.3 秒、九成 14 秒内、最慢 25 秒。
// 多会话、多步数同时开跑时，它会把钩子占住很久；宿主那边给本 App 的待处理位就这么多，
// 占久了别的调用就排不进去。宁可少判几步，也不让一步拖住全局。
const MAX_CONCURRENT_EMOTION = 2;
let emotionRunning = 0;

/** 供测试与诊断看：当前在飞的会话数、退避还要等多久、几份情绪分析在跑。 */
export function observerThrottleState() {
  return {
    inflight: inflight.size(),
    busyRemainingMs: busyBackoff.remainingMs(),
    emotionRunning,
    maxEmotion: MAX_CONCURRENT_EMOTION,
  };
}

export async function observeBeforeStep(input = {}) {
  const logPath = observerLogPath();
  const key = input?.session?.sessionId || input?.session?.sessionPath || '';
  if (busyBackoff.blocked()) {
    appendLog(logPath, `[context] 刚撞过宿主 RPC 上限，退避 ${Math.round(busyBackoff.remainingMs() / 1000)}s 内不再动手`);
    return;
  }
  const release = inflight.enter(key);
  if (!release) {
    appendLog(logPath, '[context] 上一轮还在跑，这次不再排一份');
    return;
  }
  try {
    return await observeBeforeStepInner(input);
  } finally {
    release();
  }
}

async function observeBeforeStepInner({ ctx, messages, session } = {}) {
  const logPath = observerLogPath();
  const agentId = resolveAgentId({}, { sessionPath: session?.sessionPath });
  const sessionKey = session?.sessionPath || '';
  // 指纹先算出来，下面的回合缓存要用：一个回合里 messages 会一路增长（每步 +2），
  // 光看条数分不出是不是同一轮；指纹由「最后一条用户消息的下标 + 内容」决定。
  const turnFp = turnFingerprint(messages);
  // 探针：上一轮注入了却没用上（没调 express）也算一条结局，采纳率要能算出来。
  // 同一个回合里每步都会进这里，必须拿 turnFp 排掉重复：否则一步一条 unused，
  // 分母不变分子暴涨，采纳率被碾成个位数（实测过：36 次注入报出 113 条 unused）。
  const leftover = peekInjection(sessionKey);
  if (leftover && leftover.status === 'pending' && leftover.turnFp !== turnFp) {
    recordOutcome({
      sessionKey, agentId, kind: 'unused',
      emotion: leftover.emotion || '',
      leanTop: Array.isArray(leftover.lean) ? (leftover.lean[0] || '') : '',
      note: leftover.source || '',
    });
    // 没配上的记成欠账，下一轮由我自己调工具补——位置照样在回复中段。
    // 这是「频率设定等于实际效果」的闭环：漏了会追，但不靠往末尾插消息。
    rememberDebt(sessionKey, leftover);
  }
  // 每轮先清掉上一轮留下的注入记录：post-assistant 只在「本轮真的提醒过」时才补发，
  // 残留记录会把下一轮带偏（比如上一轮提醒了、这一轮却没提醒）。
  clearInjection(sessionKey);
  const msgCount = Array.isArray(messages) ? messages.length : -1;
  appendLog(logPath, `[context] agent=${agentId} messages=${msgCount}`);

  // 子代理会话一律不配图（2026-10-26）：那是她自己派出去干活的窗口，不是聊天。
  // 看路径不花一次 RPC，而且这些会话本来就查不到分区。要放在频率、辅助模型之前，
  // 否则每步都白排一次情绪模型，把宿主那条 128 槽的 RPC 通道填满。
  if (isSubagentSession({ sessionPath: session?.sessionPath, sessionKind: session?.kind })) {
    appendLog(logPath, '[context] 子代理会话，不配图');
    return;
  }

  try {
    // 0. 全局总闸与连续配图冷却；全局关闭不改写各伙伴原有频率配置。
    const freqConfig = readAgentFreq();
    if (!isAutoImageEnabled(freqConfig)) {
      appendLog(logPath, '[context] 自动配图总闸已关闭，跳过情绪检测与配图提示');
      return;
    }
    const freqSettings = getAgentFreqSettings(agentId);
    if (!freqSettings.enabled) {
      appendLog(logPath, `[context] 助手 ${agentId} 已关闭配图，跳过`);
      return;
    }
    if (consumeAgentStickerCooldown(agentId)) {
      appendLog(logPath, `[context] 助手 ${agentId} 上一轮刚发过图，本轮冷却`);
      return;
    }

    // 0.4 已知这个会话是 Code 页、而 Code 总闸关着：同步收手，一条 RPC 都不发。
    //     以前是先 await 一次分区查询才知道自己该关，等于闸拉下了还得跑一趟。
    const cachedMeta = peekSessionMeta(ctx, session);
    if (cachedMeta && isCodeSession(cachedMeta.namespace) && !isCodeWindowEnabled(freqConfig)) {
      appendLog(logPath, '[context] Code 窗口总闸已关（缓存命中），直接跳过，不再查会话');
      return;
    }

    // 0.5 看窗口：聊天页走日常那档，Code 页走正事那档。
    //     两档口径不再由模型猜「这是闲聊还是正事」，改看这个会话挂在哪个页面。
    //     Code 总闸关着时用 shouldSkipForCodeWindow：明确是 Code 就跳过，
    //     **判不出分区也跳过**（从严）——跟工具准入、补发路径同口径。
    //     口径分叉过的后果：注入层判「在聊天页」塞了配图提示，工具层判「在 Code 页」
    //     把发图拒掉，用户看到的是「总闸关了还被怂恿配图，然后又被拒」（2026-10-29 实测）。
    const sessionMeta = await resolveSessionMeta(ctx, session);
    // 分区可能被问错（把 Code 页会话答成 home），用应用自记的 Code 会话名单兜一下：
    // 名单里的会话一定在 Code 页出现过，名单外的不受影响（聊天页不会进名单）。
    const knownCodeIds = isCodeWindowEnabled(freqConfig) ? [] : readCodeSessions();
    const namespace = resolveEffectiveNamespace({
      namespace: sessionMeta.namespace,
      sessionId: session?.sessionId || sessionMeta.sessionId,
      knownCodeSessionIds: knownCodeIds,
    });
    const inCode = isCodeSession(namespace);
    if (shouldSkipForCodeWindow({ namespace, codeEnabled: isCodeWindowEnabled(freqConfig) })) {
      appendLog(logPath, `[context] Code 窗口总闸已关（${namespace ? '判定为 Code' : '分区判不出，按 Code 处理'}），跳过`);
      return;
    }
    const windowFreq = pickWindowFreq(freqSettings, inCode);
    appendLog(logPath, `[context] 窗口=${windowLabel(inCode)} namespace=${sessionMeta.namespace || '未查到'} 频率=${windowFreq}%`);

    // Code 窗口总开关的判定已经统一到上面那行 shouldSkipForCodeWindow，
    // 这里不再单独写一份口径（两处各写一份就是这次出问题的原因）。

    // 1. 读配置
    const config = readTextConfig();
    if (!config.enabled) {
      appendLog(logPath, '[context] 辅助模型未启用，跳过');
      return;
    }

    // 2. 没消息不分析
    if (!Array.isArray(messages) || messages.length === 0) {
      return;
    }

    // 3. 问候：按本窗口那档抽一次，不调用辅助模型
    //    这一步不吃回合缓存：ritual 判定本来就是纯本地的（零等待），
    //    而频率抽签必须保持「每步各抽一次」——老版就是每步独立抽，
    //    合并成一次会把低频率档的实际配图率拦腰砍掉（见下面第 4 步的注释）。
    const ritualHit = detectRitual(messages);
    if (ritualHit) {
      if (!isAutoImageEnabled(readAgentFreq())) {
        appendLog(logPath, '[context] 自动配图总闸在问候提示前关闭，跳过');
        return;
      }
      if (!passesFrequency(windowFreq)) {
        appendLog(logPath, `[context] ritual 命中但${windowLabel(inCode)}窗口频率=${windowFreq}% 未通过`);
        return;
      }
      // 先看宿主写给模型的工具清单（会话语义里自带完整名），拿不到再问会话名单。
      const toolName = pickExpressToolNameFromMessages(messages)
        || await resolveExpressToolName(ctx, session?.sessionId);
      appendLog(logPath, `[context] 工具名=${toolName || '未查到，用默认'}`);
      const next = buildInjectedMessages(messages, { emotion: '开心' }, [ritualHit.word], '', {}, toolName);
      if (next) {
        appendLog(logPath, `[context] ritual 命中: ${ritualHit.word} -> 提示 express('开心')`);
        rememberInjection(sessionKey, { emotion: '开心', agentId, source: 'ritual' });
        return { messages: next };
      }
      return;
    }

    // 4. 按本窗口那档预筛，提前省掉部分辅助模型调用
    //    这一步必须每一步都重新抽（老行为，一个字不能改）：配图率是用户按“这句话多大
    //    概率配图”理解的，而一个回合里模型往往要连调好几步工具。老版每步独立抽一次，
    //    实际配图率是 1-(1-p)^步数，90% 那档接近 100%，50% 那档也能到 99%。
    //    如果把抽签合并成一回合一次，90% 档会抽掉近 10 个点，50% 档直接拦腰砍。
    //    所以抽签照旧每步独立；能省的只是「抽中之后那次模型分析」，见第 6 步前面的缓存。
    const preFreq = windowFreq;
    if (!passesFrequency(preFreq)) {
      appendLog(logPath, `[context] 助手 ${agentId} 窗口频率=${preFreq}% 未通过，跳过`);
      return;
    }

    // 5. 再检查一次总闸，覆盖频率预筛期间用户刚好关闭开关的竞态。
    if (!isAutoImageEnabled(readAgentFreq())) {
      appendLog(logPath, '[context] 自动配图总闸在情绪检测前关闭，跳过');
      return;
    }

    // 5.5 同一回合只分析一次：抽中之后先看这一回合是不是已经问过了。
    //     情绪由用户那句话决定，一步之内不会变；重复分析只是把同一份答案排队等第二遍，
    //     还顺带把宿主的 App RPC 待处理位占住。
    //     注意这里只跳过「分析」，不跳过「抽签」——每步该不该配图仍然各抽各的。
    const turnCached = readTurnVerdict(sessionKey, turnFp);
    if (turnCached) {
      if (turnCached.action === 'skip') {
        appendLog(logPath, `[context] ♻️ 同一回合已判过（${turnCached.why}），不重复分析`);
        return;
      }
      const cachedToolName = pickExpressToolNameFromMessages(messages)
        || await resolveExpressToolName(ctx, session?.sessionId);
      const cachedInjected = buildInjectedMessages(
        messages, {
          moment: turnCached.moment, need: turnCached.need, lean: turnCached.lean, emotion: turnCached.emotion,
        }, turnCached.keywords, turnCached.reason, turnCached.query, cachedToolName,
      );
      if (cachedInjected) {
        appendLog(logPath, `[context] ♻️ 同一回合复用判定: ${turnCached.emotion}（省掉一次辅助模型）`);
        rememberInjection(sessionKey, {
          emotion: turnCached.emotion,
          moment: turnCached.moment || '',
          need: turnCached.need || '',
          lean: Array.isArray(turnCached.lean) ? turnCached.lean : [],
          keywords: turnCached.keywords,
          reason: turnCached.reason,
          query: turnCached.query,
          agentId,
          source: 'emotion',
        });
        return { messages: cachedInjected };
      }
      appendLog(logPath, '[context] 同一回合已提醒过，不再重复注入');
      return;
    }

    // 6. 调辅助模型分析情绪 + 场景（并发封顶，超过就先跳过这一步）
    if (emotionRunning >= MAX_CONCURRENT_EMOTION) {
      appendLog(logPath, `[context] 已有 ${emotionRunning} 份情绪分析在跑，这一步跳过，不抢宿主通道`);
      return;
    }
    emotionRunning += 1;
    const emotionStartedAt = Date.now();
    let result;
    try {
      result = await callEmotionAnalysis(ctx, messages, agentId);
    } finally {
      // 不论成功、报错还是被拒，这一步的坑都要退回去，否则一次异常就永久少一个并发位。
      emotionRunning = Math.max(0, emotionRunning - 1);
    }
    const emotionLatencyMs = Date.now() - emotionStartedAt;
    if (!result.ok) {
      appendLog(logPath, `[context] 情绪分析失败: ${result.error} | 耗时 ${emotionLatencyMs}ms`);
      // 探针：失败率也要能算——辅助模型超时被当成「没情绪」时，采纳率会淡得很冤。
      recordOutcome({ sessionKey, agentId, kind: 'error', note: String(result.error || '').slice(0, 60) });
      // 失败也记一笔：这一步已经等过一次（超时那次就是 12 秒），下一步再问大概率还是同样的结局。
      writeTurnVerdict(sessionKey, turnFp, { action: 'skip', why: '分析失败' });
      return;
    }

    const data = result.data;
    // 测试开关：开了就跳过「有没有情绪」和频率两道门，每轮都注入。
    const forceInject = forceInjectOn();
    if (!data?.has_emotion && !forceInject) {
      appendLog(logPath, `[context] 无情绪波动，跳过：${data?.reason || 'unknown'} | 耗时 ${emotionLatencyMs}ms`);
      // 探针：判成「不用配」也要记。只看注入的那几笔，会高估处境判断的准头。
      recordDecision({
        sessionKey, agentId, window: windowLabel(inCode), promptVersion: 'v2',
        hasEmotion: false, reason: sanitizeTag(data?.reason || '', 40),
        keywords: sanitizeKeywords(data?.keywords), latencyMs: emotionLatencyMs, freq: windowFreq,
      });
      observeJev(logPath, ctx, messages, session, { decision: 'no_emotion', data, agentId, emotionLatencyMs, positive: false });
      writeTurnVerdict(sessionKey, turnFp, { action: 'skip', why: '无情绪波动' });
      return;
    }

    // v0.19.5 - 情绪词清洗（共用 sanitizeTag，去控制字符/换行/引号）
    // 2026-12-07 实验分支：新版给的是 lean 候选列表（排序），emotion 兼容旧输出。
    const moment = sanitizeTag(data.moment || '', 60);
    const need = sanitizeTag(data.need || '', 6);
    const lean = sanitizeEmotionList(data.lean);
    const emotion = lean[0] || sanitizeTag(data.emotion || '', 30);
    if (!emotion && !moment) {
      appendLog(logPath, '[context] has_emotion=true 但既没候选也没处境，跳过');
      writeTurnVerdict(sessionKey, turnFp, { action: 'skip', why: '情绪词不合规' });
      return;
    }

    // v0.34.51 - 关键词与 reason：一起注入，让配图检索有情境信息可用
    const keywords = sanitizeKeywords(data.keywords);
    const reason = sanitizeTag(data.reason || '', 40);
    const query = {
      scene: sanitizeTag(data.scene || '', 4),
      tone: sanitizeTag(data.tone || '', 12),
      intensity: ['light', 'medium', 'strong'].includes(data.intensity) ? data.intensity : '',
    };

    // 7. 窗口频率校准：预筛和最终用的是同一档，校准系数是 1（留着这层是为了日志能对上）
    const sceneType = data.scene_type || '中性';
    const sceneFreq = windowFreq;
    const conditionalPercent = getConditionalScenePercent(sceneFreq, preFreq);
    // 上一轮欠的那张：欠着就不管闸门，直接注入——不然「设了频率但实际没配上」永远追不回来。
    const debt = peekDebt(sessionKey);
    if (!debt && !forceInject && !passesFrequency(conditionalPercent)) {
      appendLog(logPath, `[context] 情绪=${emotion} 窗口=${windowLabel(inCode)} 目标=${sceneFreq}% 校准未通过 | 耗时 ${emotionLatencyMs}ms`);
      // 探针：判对了但被频率闸门拦下的那些，与「判对也注入」分开，才能算出闸门本身挡了多少。
      recordDecision({
        sessionKey, agentId, window: windowLabel(inCode), promptVersion: 'v2',
        hasEmotion: true, moment, need, lean, emotion, reason,
        keywords, scene: query.scene, tone: query.tone, intensity: query.intensity,
        latencyMs: emotionLatencyMs, freq: sceneFreq,
      });
      recordOutcome({ sessionKey, agentId, kind: 'gated', emotion, leanTop: lean[0] || '', note: '校准未通过' });
      observeJev(logPath, ctx, messages, session, { decision: 'rejected', data, emotion, sceneType, agentId, emotionLatencyMs, positive: false });
      writeTurnVerdict(sessionKey, turnFp, { action: 'skip', why: '校准未通过' });
      return;
    }

    // 8. 注入提示
    const toolName = pickExpressToolNameFromMessages(messages)
      || await resolveExpressToolName(ctx, session?.sessionId);
    appendLog(logPath, `[context] 工具名=${toolName || '未查到，用默认'}`);
    const injected = buildInjectedMessages(
      messages, { moment, need, lean, emotion, debt }, keywords, reason, query, toolName,
    );
    if (injected) {
      appendLog(logPath, `[context] ✅ 处境感知: ${moment || emotion}${lean.length ? ` | 候选=${lean.join('/')}` : ''}${debt ? ` | 还欠账(${debt.emotion || '-'} 第${debt.tries}次)` : ''} | 关键词数: ${keywords.length} | 窗口: ${windowLabel(inCode)} | freq: ${sceneFreq} | 耗时 ${emotionLatencyMs}ms`);
      rememberInjection(sessionKey, { emotion, moment, need, lean, keywords, reason, query, agentId, source: 'emotion', turnFp });
      // 探针：这一轮判了什么，完整记一笔（不是给人看的流水，是给统计用的）
      recordDecision({
        sessionKey, agentId, window: windowLabel(inCode), promptVersion: 'v2', source: 'emotion',
        hasEmotion: true, injected: true, moment, need, lean, emotion, reason,
        keywords, scene: query.scene, tone: query.tone, intensity: query.intensity,
        latencyMs: emotionLatencyMs, freq: sceneFreq,
      });
      observeJev(logPath, ctx, messages, session, { decision: 'injected', data, emotion, sceneType, agentId, emotionLatencyMs, positive: true });
      writeTurnVerdict(sessionKey, turnFp, { action: 'inject', emotion, moment, need, lean, keywords, reason, query });
      // 影子对照：采样让旧版 prompt 在后台再判一次，两套判断放在同一轮里并排。
      // 故意不 await：它不参与这一轮的注入，不能把钩子拖住。
      void runShadowCompare({ ctx, messages, agentId, sessionKey, mine: { moment, need, lean } });
      return { messages: injected };
    }
  } catch (e) {
    // 宿主 RPC 槽满：退一步，别下一步接着撞。
    if (isRpcBusyError(e)) busyBackoff.trip();
    appendLog(logPath, `[context] ❌ 出错: ${e?.message || e}`);
  }
}
