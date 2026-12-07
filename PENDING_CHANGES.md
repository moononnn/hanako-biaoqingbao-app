# 本次改动（2026-12-07 实验分支 exp/emotion-handover）

性质：基本盘改动，实验性。合不进主干随时 revert 这个分支即可。

## 为什么动

Code 窗口同一条抱怨，辅助模型在 13:37 和 13:49 两次独立分析都判「好奇」，实际那一轮该是道歉。
两个原因：
1. 它猜的是「助手接下来会有什么感受」，而 pre-step 跑在我开口之前，它只能顺上下文惯性延续；
2. 注入文案写成「你似乎有些好奇（情绪参数用「好奇」）」，等于替我把词也定了，不认同就得花推理去否决。

## 改了什么

### ① 判断对象换成「这一轮她的处境」
`lib/observer.js` 新版 prompt 输出 `moment`（这一轮发生了什么、她什么状态）、`need`（更想要什么：
安抚/解释/一起乐/别打扰/帮忙确认）、`lean`（2-3 个候选表达，按贴合度排）。
旧版 prompt 保留为 `EMOTION_DETECT_PROMPT_V1`，只给影子对照用。

### ② emotion 变可选
`tools/express.js` 的 `required` 从 `["emotion"]` 改成 `[]`。
模型不填就用这一轮留下的候选（`lib/pseudo-tag.js` 的注入记录新增 `moment/need/lean`），
想自己填就覆盖。选词权交回开口的那一方。

### ③ 注入去掉断言和指定参数
`buildHintText` 从「你似乎有些好奇（情绪参数用「好奇」）」改成：
「这一轮她被测试弹窗打断，有点烦，她可能更想要安抚。要不要配图由你判断：想配就调工具，
emotion 填你此刻真实的感受；不用照着参考词抄。拿不准的话，可以参考这几个方向：「抱歉」、「心疼」。」
兼容旧调用（第一参数直接传情绪词仍然能走）。备注文案非空时才进 prompt。

### ④ 只认最后一条用户消息
prompt 里写死「以最后一条用户消息为准，之前的只当背景」，并在 reason 字段要求指向具体线索。

## 探针（`lib/emotion-probe.js` + `scripts/probe-report.mjs`）

单独一份 `DATA_DIR/emotion-probe.jsonl`，记三类：
- `decision`：这一轮判了什么（处境、候选、是否真注入、频率、耗时）
- `outcome`：结局（express 采纳 / unused 没采纳 / gated 被闸门拦 / error 分析失败），
  并区分 `emotionFrom: model | lean`，能算「模型自己选词」和「照抄候选」的比例
- `shadow`：影子对照，同一轮让旧版 prompt 再判一次，看新旧判断重合度

看数据：`node scripts/probe-report.mjs`（加 `--raw 20` 看最近原始记录）。

影子对照默认关（`BIAOQINGBAO_SHADOW_RATE`，默认 0）：它是额外一次辅助模型调用，
平时不开，不让埋探针变成多花钱。要看新旧差异时临时开 0.5，看完关掉。

## 验证
- 全量 `node --test --test-concurrency=1 "tests/*.test.mjs"`：见 TESTING.md 与提交说明。
- 新增 `tests/emotion-handover.test.mjs` 9 项：注入文案不含断言句式、旧调用兼容、候选清洗、
  express 的 emotion 不再必填、探针统计口径、影子采样默认关。
