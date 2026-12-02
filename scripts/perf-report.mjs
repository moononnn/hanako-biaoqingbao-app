#!/usr/bin/env node
// scripts/perf-report.mjs — 配图开销报告
//
// 读 observer-debug.log，算清楚三件事：
//   1. 这次提速到底省了多少：pre-step 回调了多少次、真正问模型的多少次、
//      复用命中了多少次（每一次复用，在老版本里都是一次真实模型调用）。
//   2. 有没有把质量弄坏：失败率、注入率、无情绪率的分布。
//   3. 回合结构：一个回合平均走几步、几步里问了几次模型。
//
// 用法：
//   node scripts/perf-report.mjs
//   node scripts/perf-report.mjs --hours 6
//   node scripts/perf-report.mjs --split 2026-12-01T10:20:00Z   # 按时间点切前后两段对比
//   node scripts/perf-report.mjs --log "C:\...\observer-debug.log"
//
// 只读，不改任何东西。

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ── 参数 ────────────────────────────────────────────────
const argv = process.argv.slice(2);
function arg(name, fallback = '') {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
const hasFlag = (name) => argv.includes(`--${name}`);

const HANA_HOME = process.env.HANA_HOME || join(homedir(), '.hanako');
const defaultLog = process.env.BQB_DATA_DIR
  ? join(process.env.BQB_DATA_DIR, 'observer-debug.log')
  : join(HANA_HOME, 'app-data', 'biaoqingbao-app', 'observer-debug.log');
const logPath = arg('log', defaultLog);
const hours = Number(arg('hours', '0')) || 0;
const splitAt = arg('split', '');
const asJson = hasFlag('json');

if (!existsSync(logPath)) {
  console.error(`找不到日志：${logPath}`);
  console.error('提示：App 没跑过分析时不会生成这个文件；也可以在 App 里先聊几句再来跑。');
  process.exit(1);
}

// ── 解析 ────────────────────────────────────────────────
const LINE_RE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \[context\] (.*)$/;
const MS_RE = /耗时 (\d+)ms/;
const MSG_RE = /agent=\S+ messages=(-?\d+)/;
const SID_RE = /\bs=([A-Za-z0-9_-]+)/;
const FP_RE = /\bfp=(\S+)/;

/**
 * 一条日志归成哪种事件。
 * 「复用」和「真分析」是最关键的两类：每一次复用，在老版本里就是一次真实模型调用。
 */
function classify(body) {
  // 子代理会话行必须先认出来：它不在其他任何分支里，会被归到 other 然后丢掉，
  // 而排除子代理步数全靠它。丢掉的后果是排除失效且不报错（数字静默失真）。
  if (body.includes('子代理会话')) return { kind: 'subagent' };
  if (body.includes('♻️ 同一回合复用判定')) return { kind: 'reuse', tagged: 'reuse_inject' };
  if (body.includes('♻️ 同一回合已判过')) return { kind: 'reuse', tagged: 'reuse_skip' };
  if (body.includes('✅ 情绪感知')) return { kind: 'analyze', outcome: 'inject', ms: num(body) };
  if (body.includes('无情绪波动')) return { kind: 'analyze', outcome: 'none', ms: num(body) };
  if (body.includes('校准未通过')) return { kind: 'analyze', outcome: 'reject', ms: num(body) };
  if (body.includes('情绪分析失败')) return { kind: 'analyze', outcome: 'fail', ms: num(body) };
  if (body.includes('窗口频率=') && body.includes('未通过')) return { kind: 'lotto_miss' };
  if (MSG_RE.test(body)) {
    const fpMatch = body.match(FP_RE);
    return { kind: 'step', messages: Number(body.match(MSG_RE)[1]), fp: fpMatch ? fpMatch[1] : '' };
  }
  if (body.includes('窗口=')) return { kind: 'window' };
  return { kind: 'other' };
}

function num(body) {
  const m = body.match(MS_RE);
  return m ? Number(m[1]) : null;
}

// ── 读日志 ──────────────────────────────────────────────
const raw = readFileSync(logPath, 'utf-8').split('\n');
const now = Date.now();
const cutoff = hours > 0 ? now - hours * 3600 * 1000 : 0;

const events = [];for (const line of raw) {
  const m = line.match(LINE_RE);
  if (!m) continue;
  const ts = Date.parse(m[1]);
  if (!Number.isFinite(ts)) continue;
  if (cutoff && ts < cutoff) continue;
  const body = m[2];
  const ev = classify(body);
  if (ev.kind === 'other') continue;
  const sidMatch = body.match(SID_RE);
  events.push({
    ts,
    sid: sidMatch ? sidMatch[1] : 'unknown',
    legacy: !sidMatch,
    body,
    ...ev,
  });
}

if (events.length === 0) {
  console.error('日志里没有可统计的事件（可能太新或被轮转掉了）。');
  process.exit(1);
}

// ── 撇除子代理会话 ──────────────────────────────────────
// 子代理会话的 pre-step 同样会记 step 行，但它们一张图都不会配（路径里带 subagent-sessions，
// 观察器进去第一件事就是返回）。不排掉的话「每回合步数」被拉高、「问模型次数」不变，
// 比例看着特别好看，但那是假数。今天实测 1691 条 step 里有 283 条是子代理的。
const subagentSids = new Set();
const subagentSteps = new Set();
for (let i = 0; i < events.length; i += 1) {
  if (!events[i].body.includes('子代理会话')) continue;
  if (events[i].sid && events[i].sid !== 'unknown') subagentSids.add(events[i].sid);
  // 老日志那行没带 s=，往前找最近的那个 step 单独标记。
  for (let j = i - 1; j >= 0 && j > i - 4; j -= 1) {
    if (events[j].kind === 'step') { subagentSteps.add(events[j]); break; }
  }
}
const subagentCount = events.filter(e => e.kind === 'step'
  && (subagentSids.has(e.sid) || subagentSteps.has(e))).length;
const kept = events.filter(e => !subagentSids.has(e.sid) && !subagentSteps.has(e));
if (kept.length === 0) {
  console.error('排除子代理会话后没有剩下任何事件。');
  process.exit(1);
}
events.length = 0;
events.push(...kept);

// ── 切回合 ──────────────────────────────────────────────
// 回合靠「指纹」认：指纹是「最后一条用户消息的下标 + 内容」，它变了才是真的换了一轮。
// 不能靠 messages 条数：一个回合里 messages 每步 +2，一路涨到两百多，
// 实际一个长会话会被算成一整个回合（207 步那种数就是这么来的）。
// 带 fp 的新日志只认 fp；没 fp 的老日志退化到「条数不再增长 + 间隔超 15 分钟」。
const TURN_GAP_MS = 15 * 60 * 1000;
const turnOf = new Map();
const turns = [];
let lastMessages = new Map();

for (const ev of events) {
  if (ev.kind !== 'step') continue;
  const prevTurn = turnOf.get(ev.sid);
  const fpValid = ev.fp && ev.fp !== '-';
  let isNew;
  if (!prevTurn) {
    isNew = true;
  } else if (fpValid) {
    // 没有用户消息的步（fp 为 -）不切回合，沿用上一个
    isNew = Boolean(prevTurn.fp) && prevTurn.fp !== ev.fp;
  } else {
    isNew = ev.messages <= (lastMessages.get(ev.sid) ?? -1) || ev.ts - prevTurn.lastTs > TURN_GAP_MS;
  }
  if (isNew) {
    const turn = { sid: ev.sid, fp: fpValid ? ev.fp : '', startTs: ev.ts, lastTs: ev.ts, steps: 0, analyze: 0, reuse: 0, waitMs: 0, inject: 0 };
    turns.push(turn);
    turnOf.set(ev.sid, turn);
  }
  const turn = turnOf.get(ev.sid);
  if (!turn.fp && fpValid) turn.fp = ev.fp;
  turn.steps += 1;
  turn.lastTs = ev.ts;
  lastMessages.set(ev.sid, ev.messages);
}

// 把分析事件归到最近的那个回合（按会话 + 时间）
function findTurn(sid, ts) {
  const t = turnOf.get(sid);
  if (t && ts >= t.startTs - 1000 && ts <= t.lastTs + 60000) return t;
  const list = turns.filter(x => x.sid === sid && ts >= x.startTs - 1000 && ts <= x.lastTs + 60000);
  return list.length ? list[list.length - 1] : null;
}

const totals = {
  steps: 0,
  analyze: 0,
  reuse: 0,
  reuseInject: 0,
  reuseSkip: 0,
  inject: 0,
  none: 0,
  reject: 0,
  fail: 0,
  lottoMiss: 0,
  durations: [],
};

for (const ev of events) {
  if (ev.kind === 'step') totals.steps += 1;
  if (ev.kind === 'lotto_miss') totals.lottoMiss += 1;
  const turn = findTurn(ev.sid, ev.ts);
  if (ev.kind === 'reuse') {
    totals.reuse += 1;
    if (ev.tagged === 'reuse_inject') totals.reuseInject += 1; else totals.reuseSkip += 1;
    if (turn) turn.reuse += 1;
  }
  if (ev.kind === 'analyze') {
    totals.analyze += 1;
    if (ev.ms) totals.durations.push(ev.ms);
    if (turn) { turn.analyze += 1; if (ev.ms) turn.waitMs += ev.ms; }
    if (ev.outcome === 'inject') { totals.inject += 1; if (turn) turn.inject += 1; }
    if (ev.outcome === 'none') totals.none += 1;
    if (ev.outcome === 'reject') totals.reject += 1;
    if (ev.outcome === 'fail') totals.fail += 1;
  }
}

// ── 统计 ────────────────────────────────────────────────
const pct = (a, b) => (b > 0 ? `${Math.round(a / b * 1000) / 10}%` : '—');
const secs = (ms) => {
  if (!ms) return '0 秒';
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
};
function pctile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}
const avg = (arr) => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);

function summarize(list) {
  const turnsWithAnalyze = list.filter(t => t.analyze + t.reuse > 0);
  return {
    turns: list.length,
    turnsWithAnalyze: turnsWithAnalyze.length,
    avgSteps: list.length ? Math.round(list.reduce((a, t) => a + t.steps, 0) / list.length * 10) / 10 : 0,
    maxSteps: list.reduce((a, t) => Math.max(a, t.steps), 0),
    avgAnalyze: turnsWithAnalyze.length
      ? Math.round(turnsWithAnalyze.reduce((a, t) => a + t.analyze + t.reuse, 0) / turnsWithAnalyze.length * 10) / 10
      : 0,
    maxAnalyze: list.reduce((a, t) => Math.max(a, t.analyze + t.reuse), 0),
  };
}

const turnSummary = summarize(turns);
const legacyCalls = totals.analyze + totals.reuse;   // 老版本等于这么多次真实模型调用
const avgMs = avg(totals.durations);
const savedMs = Math.max(0, legacyCalls - totals.analyze) * avgMs;

const spanFrom = new Date(events[0].ts).toLocaleString('zh-CN');
const spanTo = new Date(events[events.length - 1].ts).toLocaleString('zh-CN');
const legacyCount = events.filter(e => e.legacy).length;

function block(label, s) {
  console.log(label);
  console.log('─'.repeat(46));
  console.log(`  pre-step 回调       ${s.totals.steps} 次`);
  console.log(`  真正问模型          ${s.totals.analyze} 次`);
  console.log(`  复用命中            ${s.totals.reuse} 次`);
  if (s.totals.reuse > 0) {
    console.log(`    · 复用后仍提示配图 ${s.totals.reuseInject} 次`);
    console.log(`    · 复用判定不配图   ${s.totals.reuseSkip} 次`);
  }
  console.log('');
  console.log(`  老版本会问          ${s.legacyCalls} 次（= 真分析 + 复用）`);
  console.log(`  估算省下等待        ${secs(s.savedMs)}（按平均 ${Math.round(s.avgMs / 100) / 10} 秒/次）`);
  console.log('');
  console.log(`  平均耗时            ${Math.round(s.avgMs / 100) / 10} 秒`);
  console.log(`  p50 / p90 / 最长    ${Math.round(s.p50 / 100) / 10}s / ${Math.round(s.p90 / 100) / 10}s / ${Math.round(s.max / 100) / 10}s`);
  console.log('');
  console.log(`  注入               ${s.totals.inject} 次（占分析 ${pct(s.totals.inject, s.totals.analyze)}）`);
  console.log(`  判无情绪            ${s.totals.none} 次`);
  console.log(`  校准未通过          ${s.totals.reject} 次`);
  console.log(`  分析失败            ${s.totals.fail} 次（失败率 ${pct(s.totals.fail, s.totals.analyze)}）`);
  console.log('');
  console.log(`  回合数              ${s.turns.turns} 个（有分析的 ${s.turns.turnsWithAnalyze} 个）`);
  console.log(`  每回合步数          平均 ${s.turns.avgSteps}，最多 ${s.turns.maxSteps}`);
  console.log(`  每回合问模型        平均 ${s.turns.avgAnalyze}，最多 ${s.turns.maxAnalyze}`);
  console.log('');
}

function pack(list) {
  const sub = list.length ? list : turns;
  const dur = [];
  let analyze = 0, reuse = 0, reuseInject = 0, reuseSkip = 0, inject = 0, none = 0, reject = 0, fail = 0;
  for (const ev of events.filter(e => sub.some(t => t.sid === e.sid && e.ts >= t.startTs - 1000 && e.ts <= t.lastTs + 60000))) {
    if (ev.kind === 'analyze') {
      analyze += 1;
      if (ev.ms) dur.push(ev.ms);
      if (ev.outcome === 'inject') inject += 1;
      if (ev.outcome === 'none') none += 1;
      if (ev.outcome === 'reject') reject += 1;
      if (ev.outcome === 'fail') fail += 1;
    }
    if (ev.kind === 'reuse') {
      reuse += 1;
      if (ev.tagged === 'reuse_inject') reuseInject += 1; else reuseSkip += 1;
    }
  }
  const a = avg(dur);
  return {
    turns: summarize(sub),
    totals: { steps: sub.reduce((x, t) => x + t.steps, 0), analyze, reuse, reuseInject, reuseSkip, inject, none, reject, fail },
    avgMs: a,
    p50: pctile(dur, 0.5),
    p90: pctile(dur, 0.9),
    max: dur.length ? Math.max(...dur) : 0,
    legacyCalls: analyze + reuse,
    savedMs: Math.max(0, legacyCalls - analyze) * a,
  };
}

if (asJson) {
  console.log(JSON.stringify({ logPath, spanFrom, spanTo, events: events.length, ...pack(turns) }, null, 2));
  process.exit(0);
}

console.log('');
console.log(`表情包 · 配图开销报告`);
console.log(`日志：${logPath}`);
console.log(`覆盖：${spanFrom} → ${spanTo}（${events.length} 条事件${subagentCount ? `，已排除 ${subagentCount} 条子代理会话的步` : ''}${legacyCount ? `，其中 ${legacyCount} 条是没带会话标识的老格式` : ''}）`);
console.log('');

if (splitAt) {
  const cut = Date.parse(splitAt);
  if (!Number.isFinite(cut)) {
    console.error(`--split 的时间解析不了：${splitAt}`);
    process.exit(1);
  }
  const before = turns.filter(t => t.startTs < cut);
  const after = turns.filter(t => t.startTs >= cut);
  block(`改前（${new Date(cut).toLocaleString('zh-CN')} 之前）`, pack(before));
  block(`改后（${new Date(cut).toLocaleString('zh-CN')} 之后）`, pack(after));
} else {
  block('全部', pack(turns));
}

console.log('怎么读：');
console.log('  ·「复用命中」每多 1 次，就少一次真实模型调用，也就少一段挡在回话前的等待。');
console.log('  ·「每回合问模型」改前等于「每回合步数」；这个数明显小于步数，说明提速生效了。');
console.log('  · 失败率、注入占比这两项用来盯质量：注入占比骤降不一定是提速的功劳，可能是抽签被吞或分析变差了。');
console.log('');