// 市场登记 PR 材料的门禁脚本（scripts/check-market-pr.mjs）回归测试。
// 目的：标题写法、必需板块、Release 链接、附件 SHA/大小与实物一致、投稿检查，缺一项就拦。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const checker = join(root, 'scripts', 'check-market-pr.mjs');
const TAG = 'v9.9.9';
const TITLE = `app/biaoqingbao-app 登记更新到 ${TAG}（测试标题）`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'market-pr-'));
  const zipBuf = Buffer.from('fake-zip-bytes-for-check');
  const zipPath = join(dir, 'app.zip');
  writeFileSync(zipPath, zipBuf);
  const zipSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const entryPath = join(dir, 'entry.json');
  writeFileSync(entryPath, JSON.stringify({ kind: 'app', id: 'biaoqingbao-app', version: TAG.slice(1), archive: { sha256: zipSha } }));
  const entrySha = crypto.createHash('sha256').update(JSON.stringify({ kind: 'app', id: 'biaoqingbao-app', version: TAG.slice(1), archive: { sha256: zipSha } })).digest('hex');
  const body = `## 投稿信息 / Submission

- 扩展名称 / Extension name: 表情包（biaoqingbao-app）
- 类型与 ID / Kind and ID: app / \`biaoqingbao-app\`
- 发布者 / Publisher: moononnn & 小花
- 用途与主要功能 / Purpose and main features: 让伙伴按情绪用表情包说话。
- 作者仓库 / Author repository: https://github.com/moononnn/hanako-biaoqingbao-app
- 正式 Release / Stable Release: https://github.com/moononnn/hanako-biaoqingbao-app/releases/tag/${TAG}
- 本次登记或变更说明 / Enrollment or registration change: v9.9.8 → ${TAG}（只改 tag 与 sha256）。

### ${TAG}：测试版

说明。

### 附件与校验

ZIP SHA-256：\`${zipSha}\`
ZIP 大小：${zipBuf.length} 字节 / 3 个条目
entry SHA-256：\`${entrySha}\`

### 验证

- 全量测试通过。

### 已知问题

- 无。

## 图标预览 / Icon preview

![表情包应用图标](https://raw.githubusercontent.com/moononnn/hanako-biaoqingbao-app/${TAG}/assets/icon.png)

## 截图或演示 / Screenshots or demo

- [主页](https://raw.githubusercontent.com/moononnn/hanako-biaoqingbao-app/${TAG}/assets/release-screenshots/sticker-home.png)

## 自测报告 / Author test report

- Hana 版本 / Hana version: 测试

## 权限与外部服务 / Permissions and external services

- 无。

## 投稿检查 / Enrollment checklist

- [x] 1
- [x] 2
- [x] 3
- [x] 4
- [x] 5
- [x] 6
`;
  return { dir, zipPath, entryPath, body, zipSha };
}

function run(args) {
  return spawnSync(process.execPath, [checker, ...args], { encoding: 'utf8' });
}

test('合格的 PR 材料能通过门禁', () => {
  const f = fixture();
  try {
    const bodyFile = join(f.dir, 'body.md');
    writeFileSync(bodyFile, f.body);
    const r = run(['--tag', TAG, '--title', TITLE, '--body-file', bodyFile, '--entry', f.entryPath, '--zip', f.zipPath]);
    assert.equal(r.status, 0, r.stderr);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('标题写成 register: 会被拦', () => {
  const f = fixture();
  try {
    const bodyFile = join(f.dir, 'body.md');
    writeFileSync(bodyFile, f.body);
    const r = run(['--tag', TAG, '--title', 'register: 表情包 v9.9.9', '--body-file', bodyFile, '--entry', f.entryPath, '--zip', f.zipPath]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /标题不符合格式/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('只有三行摘要的正文会被拦（模板板块缺失）', () => {
  const f = fixture();
  try {
    const bodyFile = join(f.dir, 'body.md');
    writeFileSync(bodyFile, '## 表情包 v9.9.9\n\n更新 tag 与 sha256。\n');
    const r = run(['--tag', TAG, '--title', TITLE, '--body-file', bodyFile, '--entry', f.entryPath, '--zip', f.zipPath]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /正文缺少板块/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('正文 SHA-256 与 ZIP 实物不一致会被拦', () => {
  const f = fixture();
  try {
    const bodyFile = join(f.dir, 'body.md');
    writeFileSync(bodyFile, f.body.replace(f.zipSha, '0'.repeat(64)));
    const r = run(['--tag', TAG, '--title', TITLE, '--body-file', bodyFile, '--entry', f.entryPath, '--zip', f.zipPath]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /不一致/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('没替换的占位符会被拦', () => {
  const f = fixture();
  try {
    const bodyFile = join(f.dir, 'body.md');
    writeFileSync(bodyFile, f.body + '\n{{TAG}}\n');
    const r = run(['--tag', TAG, '--title', TITLE, '--body-file', bodyFile, '--entry', f.entryPath, '--zip', f.zipPath]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /占位符/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});
