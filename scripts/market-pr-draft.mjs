#!/usr/bin/env node
// 从 scripts/market-pr-template.md 复制一份市场登记 PR 正文草稿，预填版本号。
// 用法：node scripts/market-pr-draft.mjs --tag v0.10.1 --out <草稿路径> [--force]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}

const tag = String(arg('tag') || '').trim();
const out = String(arg('out') || '').trim();
const force = process.argv.includes('--force');
if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error('用法：node scripts/market-pr-draft.mjs --tag vX.Y.Z --out <草稿路径> [--force]');
  console.error('缺少或不合法的 --tag（例：v0.10.1）');
  process.exit(1);
}
if (!out) {
  console.error('缺少 --out：请给出草稿保存路径（草稿不要提交进仓库）');
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.join(here, 'market-pr-template.md');
const template = fs.readFileSync(templatePath, 'utf8');
const body = template
  .replaceAll('{{TAG}}', tag)
  .replaceAll('{{VERSION}}', tag.replace(/^v/, ''));

const target = path.resolve(out);
if (fs.existsSync(target) && !force) {
  console.error(`草稿已存在：${target}（要覆盖加 --force）`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, body, 'utf8');
console.log(`已从模板生成 PR 草稿：${target}`);
console.log('把里面的 {{...}} 换成真实值，写完跑 scripts/check-market-pr.mjs 校验。');
