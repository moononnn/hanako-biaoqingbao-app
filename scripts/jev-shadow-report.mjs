#!/usr/bin/env node
// Jev 旁路实验汇总（2026-12-16）
// 用法： node scripts/jev-shadow-report.mjs [--data-dir <dir>]
//
// 回答两个问题：
//   1. 这次实验有没有真的跑起来（成功/失败、今日多少条）——防止又「白跑几天」
//   2. Jev 的 should_send 能不能区别「现在这套会发」和「现在这套不会发」；强度对不对得上
//
// 口径：
//   - 正样本 = actual.decision === 'injected'（现在的判定：这一轮该配）
//   - 负样本 = actual.decision === 'no_emotion'（现在的判定：没情绪，不配）
//   - 其它 decision（rejected 等）不进判别力统计，单独列个数
//   - 只统计有 jev 答案的条目（失败条目不参与）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
let dataDirArg = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data-dir' && args[i + 1]) dataDirArg = args[++i];
}
const hanaHome = process.env.HANA_HOME || path.join(os.homedir(), '.hanako');
const dataDir = dataDirArg || process.env.BQB_DATA_DIR || path.join(hanaHome, 'app-data', 'biaoqingbao-app');
const logPath = path.join(dataDir, 'jev-shadow-log.json');

let entries = [];
try {
  const raw = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  entries = Array.isArray(raw?.entries) ? raw.entries : [];
} catch (e) {
  console.log('读不到旁路日志：' + logPath + '（' + (e?.message || e) + '）');
  process.exit(1);
}

const today = new Date().toISOString().slice(0, 10);
const ok = entries.filter((x) => x && x.jev && Number.isFinite(Number(x.jev.should_send)));
const failed = entries.filter((x) => x && !x.jev);
const todayEntries = entries.filter((x) => String(x.ts || '').startsWith(today));
const todayOk = todayEntries.filter((x) => x && x.jev && Number.isFinite(Number(x.jev.should_send))).length;
const todayFailed = todayEntries.length - todayOk;

function nums(list) {
  return list.map(Number).filter(Number.isFinite);
}
function median(list) {
  const a = nums(list).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function mean(list) {
  const a = nums(list);
  return a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
}
function fmt(n, d = 2) {
  return Number.isFinite(n) ? n.toFixed(d) : '—';
}

const pos = ok.filter((x) => x.actual?.decision === 'injected');
const neg = ok.filter((x) => x.actual?.decision === 'no_emotion');
const other = ok.filter((x) => x.actual?.decision !== 'injected' && x.actual?.decision !== 'no_emotion');

console.log('Jev 旁路实验报告  ' + new Date().toISOString());
console.log('数据：' + logPath);
console.log('');
console.log('一、实验有没有跑起来');
console.log('  日志总条数 ' + entries.length + '（最多 2000，旧的会被挤掉）');
console.log('  有 Jev 答案 ' + ok.length + ' 条；失败 ' + failed.length + ' 条');
console.log('  今天（UTC ' + today + '）成功 ' + todayOk + ' / 失败 ' + todayFailed);
if (failed.length) {
  const lastFail = failed[failed.length - 1];
  console.log('  最近一条失败：' + String(lastFail.ts || '') + ' ' + String(lastFail.error || '').slice(0, 100));
}
if (todayOk > 0 && todayFailed === 0) console.log('  ✅ 今天到目前全部成功');
if (todayOk === 0) console.log('  ⚠ 今天还没有成功条目：先别等，查一下网络/配置/额度');
console.log('');

console.log('二、对比样本');
const showGroup = (name, list) => {
  const ss = list.map((x) => Number(x.jev.should_send));
  const ii = list.map((x) => Number(x.jev.intensity));
  console.log('  ' + name + '：n=' + list.length
    + '  should_send 中位 ' + fmt(median(ss)) + '（' + fmt(Math.min(...ss)) + '~' + fmt(Math.max(...ss)) + '）'
    + '  intensity 均值 ' + fmt(mean(ii)));
};
showGroup('正样本 injected    ', pos);
showGroup('负样本 no_emotion  ', neg);
if (other.length) console.log('  其它 decision（不参与判别力统计）：n=' + other.length);
console.log('');

console.log('三、Jev 能不能区别「该发 / 不该发」');
let auc = NaN;
if (pos.length && neg.length) {
  let wins = 0;
  for (const p of pos) {
    for (const n of neg) {
      const a = Number(p.jev.should_send);
      const b = Number(n.jev.should_send);
      if (a > b) wins += 1;
      else if (a === b) wins += 0.5;
    }
  }
  auc = wins / (pos.length * neg.length);
  console.log('  AUC = ' + fmt(auc, 3) + '（1 完美，0.5 瞎猜；正 ' + pos.length + ' / 负 ' + neg.length + '）');
  for (const t of [0.3, 0.4, 0.5, 0.6, 0.7]) {
    const tp = pos.filter((x) => Number(x.jev.should_send) >= t).length;
    const tn = neg.filter((x) => Number(x.jev.should_send) < t).length;
    console.log('    阈值 ' + t.toFixed(1) + '：同意 ' + ((tp + tn) + '/' + (pos.length + neg.length))
      + '（' + Math.round((tp + tn) / (pos.length + neg.length) * 100) + '%）  Jev 想说发的占该发的 ' + tp + '/' + pos.length
      + '，不该发但还是说发的 ' + (neg.length - tn) + '/' + neg.length);
  }
} else {
  console.log('  还没有足够的正负样本（正 ' + pos.length + ' / 负 ' + neg.length + '），算不了 AUC');
}
console.log('');

console.log('四、强度打分（Jev 0~3 分 vs 现在判的 light/medium/strong）');
for (const level of ['light', 'medium', 'strong']) {
  const g = ok.filter((x) => x.actual?.intensity === level && Number.isFinite(Number(x.jev.intensity)));
  console.log('  ' + level.padEnd(6) + '：n=' + g.length + '  Jev intensity 均值 ' + fmt(mean(g.map((x) => x.jev.intensity))));
}
console.log('');

console.log('五、耗时 / 花费');
const jl = ok.map((x) => x.latency_ms);
const al = ok.map((x) => x.actual?.emotion_latency_ms);
console.log('  Jev 耗时中位 ' + fmt(median(jl), 0) + 'ms；现在这套情绪分析中位 ' + fmt(median(al), 0) + 'ms');
let tokensToday = 0, tokensAll = 0;
for (const x of ok) {
  const n = Number(x.usage?.input_tokens) || 0;
  tokensAll += n;
  if (String(x.ts || '').startsWith(today)) tokensToday += n;
}
console.log('  输入 tokens：今天 ' + tokensToday + '；全部 ' + tokensAll + '（单价 $0.042/M，今天约 $' + (tokensToday / 1e6 * 0.042).toFixed(5) + '）');
console.log('');

console.log('六、判定');
if (pos.length < 20 || neg.length < 10) {
  console.log('  样本还不够下结论：正 ' + pos.length + ' / 负 ' + neg.length + '（建议至少 正 20 / 负 10）');
  console.log('  照现在的采样速度，再攒一两天就能出结果。');
} else if (Number.isFinite(auc)) {
  if (auc >= 0.85) console.log('  分离度不错：AUC ' + fmt(auc, 3) + '，可以拿阈值表挑一个一致率高的点考虑试接替');
  else if (auc >= 0.7) console.log('  有点区分力但不算强：AUC ' + fmt(auc, 3) + '，看一下阈值表再决定');
  else console.log('  区分力弱：AUC ' + fmt(auc, 3) + '，Jev 现在的问法/状态喂法还需要调');
}
