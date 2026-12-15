#!/usr/bin/env node
// 市场登记 PR 材料门禁：标题写法、正文板块、Release/SHA/大小与实物一致、没有漏填项。
// 用法：
//   node scripts/check-market-pr.mjs --tag v0.10.1 --title "<PR 标题>" --body-file <草稿> --entry <最终 entry.json> --zip <最终官方 ZIP>
// 退出码 0 = 通过；1 = 有不通过项（逐条列出）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}

const problems = [];
const tag = String(arg('tag') || '').trim();
const title = String(arg('title') || '').trim();
const bodyFile = String(arg('body-file') || '').trim();
const entryFile = String(arg('entry') || '').trim();
const zipFile = String(arg('zip') || '').trim();

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

if (!/^v\d+\.\d+\.\d+$/.test(tag)) problems.push('缺少或不合法的 --tag（例：v0.10.1）');
if (!title) problems.push('缺少 --title');
if (!bodyFile) problems.push('缺少 --body-file');
if (!entryFile) problems.push('缺少 --entry');
if (!zipFile) problems.push('缺少 --zip');

let body = '';
let entry = null;
let zipStat = null;
if (bodyFile) {
  try { body = fs.readFileSync(bodyFile, 'utf8'); } catch { problems.push(`读不到正文草稿：${bodyFile}`); }
}
if (entryFile) {
  try { entry = JSON.parse(fs.readFileSync(entryFile, 'utf8')); } catch { problems.push(`entry 解析失败：${entryFile}`); }
}
if (zipFile) {
  try { zipStat = fs.statSync(zipFile); } catch { problems.push(`读不到 ZIP：${zipFile}`); }
}

// 1) 标题：项目一直用「app/biaoqingbao-app 登记更新到 vX.Y.Z（...）」
if (tag && title) {
  const ok = new RegExp(`^app/biaoqingbao-app 登记更新到 ${tag.replace(/\./g, '\\.')}（.+）$`).test(title);
  if (!ok) problems.push(`标题不符合格式：期望「app/biaoqingbao-app 登记更新到 ${tag}（一句话改动）」，当前是「${title}」`);
  if (/^register\b/i.test(title)) problems.push('标题不要用 register: / 注册 这类写法，用「app/biaoqingbao-app 登记更新到 vX.Y.Z（...）」');
}

if (body) {
  // 2) 模板板块必须齐全，别缩水成几行摘要
  const requiredHeadings = [
    '## 投稿信息 / Submission',
    '## 图标预览 / Icon preview',
    '## 截图或演示 / Screenshots or demo',
    '## 自测报告 / Author test report',
    '## 权限与外部服务 / Permissions and external services',
    '## 投稿检查 / Enrollment checklist',
    '### 附件与校验',
    '### 验证',
    '### 已知问题',
  ];
  for (const h of requiredHeadings) {
    if (!body.includes(h)) problems.push(`正文缺少板块：${h}`);
  }

  // 3) 投稿信息必填行不能空着
  const fields = ['扩展名称 / Extension name', '类型与 ID / Kind and ID', '发布者 / Publisher', '用途与主要功能 / Purpose and main features', '作者仓库 / Author repository', '正式 Release / Stable Release', '本次登记或变更说明 / Enrollment or registration change'];
  for (const f of fields) {
    const m = body.match(new RegExp(`^- ${f}:\\s*(.*)$`, 'm'));
    if (!m || !m[1].trim()) problems.push(`投稿信息缺字段或为空：${f}`);
  }

  // 4) Release 链接与标签一致
  const releaseLine = body.match(/^- 正式 Release \/ Stable Release:\s*(.*)$/m);
  const releaseUrl = `https://github.com/moononnn/hanako-biaoqingbao-app/releases/tag/${tag}`;
  if (releaseLine && !releaseLine[1].includes(releaseUrl)) problems.push(`正式 Release 链接没有指向 ${tag}：${releaseLine[1].trim()}`);
  if (tag && !body.includes(`/releases/tag/${tag}`)) problems.push(`正文没有包含 ${tag} 的 Release 链接`);

  // 5) 图标与截图链接带上本版 tag
  if (tag && !body.includes(`/assets/icon.png`)) problems.push('图标预览缺少图标链接');
  if (tag && !body.includes(`/assets/release-screenshots/`)) problems.push('截图板块缺少截图链接');
  const rawLinks = [...body.matchAll(/raw\.githubusercontent\.com\/moononnn\/hanako-biaoqingbao-app\/([^/]+)\//g)].map(m => m[1]);
  if (tag && rawLinks.length && rawLinks.some(t => t !== tag)) problems.push(`图标/截图链接里有不是 ${tag} 的 tag：${[...new Set(rawLinks)].join(', ')}`);

  // 6) 附件校验与实物一致
  const zipShaFromBody = (body.match(/ZIP SHA-256[：:]\s*`?([0-9a-f]{64})`?/) || [])[1] || '';
  const entryShaFromBody = (body.match(/entry SHA-256[：:]\s*`?([0-9a-f]{64})`?/) || [])[1] || '';
  if (!zipShaFromBody) problems.push('正文缺少 ZIP SHA-256（64 位十六进制）');
  if (!entryShaFromBody) problems.push('正文缺少 entry SHA-256（64 位十六进制）');
  if (entry) {
    const archiveSha = String(entry?.archive?.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(archiveSha)) problems.push('entry.archive.sha256 缺失或格式不对');
    if (zipShaFromBody && archiveSha && zipShaFromBody !== archiveSha) problems.push(`正文 ZIP SHA-256 与 entry.archive.sha256 不一致：${zipShaFromBody} ≠ ${archiveSha}`);
    if (entry.kind !== 'app' || entry.id !== 'biaoqingbao-app') problems.push('entry 的 kind/id 不是 app/biaoqingbao-app');
    if (tag && String(entry.version || '') !== tag.replace(/^v/, '')) problems.push(`entry.version（${entry.version}）与 --tag（${tag}）不一致`);
  }
  if (zipStat && entry) {
    const actualZipSha = sha256File(zipFile);
    if (zipShaFromBody && zipShaFromBody !== actualZipSha) problems.push(`正文 ZIP SHA-256 与 ZIP 实物不一致：${zipShaFromBody} ≠ ${actualZipSha}`);
    const sizeLine = body.match(/ZIP 大小[：:]\s*([0-9][0-9,]*)\s*字节/);
    if (!sizeLine) problems.push('正文缺少 ZIP 大小（字节）');
    else {
      const statedSize = Number(sizeLine[1].replace(/,/g, ''));
      if (statedSize !== zipStat.size) problems.push(`正文 ZIP 大小与实物不一致：${statedSize} ≠ ${zipStat.size}`);
    }
  }
  if (entryFile && entryShaFromBody) {
    try {
      const actualEntrySha = sha256File(entryFile);
      if (entryShaFromBody !== actualEntrySha) problems.push(`正文 entry SHA-256 与 entry 实物不一致：${entryShaFromBody} ≠ ${actualEntrySha}`);
    } catch { /* 读不到已在上面报过 */ }
  }

  // 7) 投稿检查：全部勾上
  const checkSection = body.split('## 投稿检查 / Enrollment checklist')[1] || '';
  if (/- \[ \]/.test(checkSection)) problems.push('投稿检查还有没勾上的项');
  const checked = (checkSection.match(/- \[x\]/gi) || []).length;
  if (checked < 6) problems.push(`投稿检查勾选数不足（${checked}/6）`);

  // 8) 不能留占位符或待填
  if (/\{\{[^}]+\}\}/.test(body)) problems.push('正文还留着未替换的 {{...}} 占位符');
  if (/待填|待打包|\bTODO\b/i.test(body)) problems.push('正文还有「待填 / 待打包 / TODO」没替换');
}

if (problems.length) {
  console.error('市场 PR 材料校验不通过：');
  for (const p of problems) console.error(' - ' + p);
  process.exit(1);
}
console.log(`市场 PR 材料校验通过：${tag} / ${title}`);
console.log(`ZIP sha256=${sha256File(zipFile)} size=${zipStat.size}`);
