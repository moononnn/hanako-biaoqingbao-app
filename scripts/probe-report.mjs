// scripts/probe-report.mjs - 把情绪探针的 jsonl 汇总成一张对照表。
//
// 用法：
//   node scripts/probe-report.mjs            读默认位置（DATA_DIR/emotion-probe.jsonl）
//   node scripts/probe-report.mjs <路径>     读指定文件
//   node scripts/probe-report.mjs --raw 20   另外打印最近 20 条原始记录，方便看具体判了什么
//
// 只看不改：这个脚本不写任何东西。
import { existsSync } from 'node:fs';
import { PROBE_FILE, summarizeProbe } from '../lib/emotion-probe.js';

const args = process.argv.slice(2);
const rawIdx = args.indexOf('--raw');
const rawCount = rawIdx >= 0 ? Number(args[rawIdx + 1] || 20) : 0;
const file = args.find((a, i) => !a.startsWith('--') && (rawIdx < 0 || i !== rawIdx + 1)) || PROBE_FILE;

if (!existsSync(file)) {
  console.log(`还没有探针数据：${file}`);
  console.log('跑几轮聊天再来看，或者先确认 DATA_DIR 指向的位置对不对。');
  process.exit(0);
}

const s = summarizeProbe(file);
const pct = (n) => `${n}%`;
console.log(`探针文件：${file}`);
console.log('');
console.log(`判断次数        ${s.decisions}`);
console.log(`判成有情绪      ${s.judged}`);
console.log(`真的注入        ${s.injected}   （被频率闸门拦下的不算）`);
console.log(`配了图          ${s.adopted} / 注入 ${s.injected}   采纳率 ${pct(s.adoptRate)}`);
console.log(`模型自己给的词  ${s.emotionFromModel}`);
console.log(`照抄候选        ${s.emotionFromLean}`);
console.log('');
console.log(`影子对照        ${s.shadow} 次，与新版重合 ${s.shadowSameRate}%`);
console.log('  （要开影子对照：DATA_DIR/shadow-rate.txt 里写 0.5 再重载应用）');
if (s.attention) {
  const rate = (n) => (s.attInjected ? Math.round((n / s.attInjected) * 1000) / 10 : 0);
  console.log('');
  console.log(`注意力探针（主模型有没有为配图花心思）`);
  console.log(`  采样轮次      ${s.attention}`);
  console.log(`  其中注入过    ${s.attInjected}`);
  console.log(`  思考里提到配图 ${s.attMentioned}   ${rate(s.attMentioned)}%`);
  if (s.attNoThinking) console.log(`  钩子没拿到思考 ${s.attNoThinking}（宿主没给，这指标就测不了）`);
}
console.log('');
console.log('候选首位分布：');
for (const [k, v] of Object.entries(s.byLeanTop).sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${k.padEnd(10, '　')} ${v}`);
}

if (rawCount > 0) {
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-rawCount);
  console.log('');
  console.log(`最近 ${lines.length} 条：`);
  for (const line of lines) console.log(line);
}
