// tests/preferences-lazy-ui.test.mjs
//
// 2026-12-16 偏好设置页：伙伴配图自评记录改为便签式卡片，整页缩略图不再一进页面就拉原图。
// 图库原图平均 ~1.3MB，偏好页原本一次最多 98 张 = ~89MB，一进偏好设置就卡一会。
//
// 覆盖：
//   1. 偏好设置页里的 <img> 全部走 data-src，由 IntersectionObserver 滚到视口附近再取
//   2. 自评记录卡片化（af-item / 情绪胶囊 / 柔和方向标签 / 备注可点开）
//   3. /api/image 用 stickers.json 的 (mtime, size) 指纹缓存 id→文件索引
//
// 不覆盖真实 WebView 里的加载时序 —— 那只能实机看。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const manager = fs.readFileSync(path.join(root, 'ui', 'assets', 'sticker-manager.js'), 'utf8');
const panel = fs.readFileSync(path.join(root, 'ui', 'panel.html'), 'utf8');
const api = fs.readFileSync(path.join(root, 'server', 'api.js'), 'utf8');

test('偏好页缩略图：用 data-src + IntersectionObserver 懒加载，不再 src 直拉原图', () => {
  assert.ok(manager.includes('function armLazyImages(scope)'), '缺 armLazyImages');
  assert.ok(manager.includes('new IntersectionObserver'), '缺 IntersectionObserver');
  const start = manager.indexOf('function renderAgentFitLog()');
  const end = manager.indexOf('async function callPrefUpdate(');
  assert.ok(start > 0 && end > start, '找不到偏好页渲染函数区间');
  const section = manager.slice(start, end);
  const directSrc = section.match(/<img[^>]*\ssrc=/);
  assert.equal(directSrc, null, '偏好页还有 <img src= 直拉原图：' + (directSrc && directSrc[0]));
  assert.ok(section.includes('data-src="'), '偏好页缩略图应改用 data-src');
  assert.ok(section.includes('armLazyImages('), '渲染后应该调用 armLazyImages 挂观察');
});

test('伙伴配图自评：记录卡片化，方向标签柔和，备注可点开看全文', () => {
  assert.ok(panel.includes('.af-item{'), '缺 .af-item 卡片样式');
  assert.ok(panel.includes('.af-tag.is-off{') && panel.includes('.af-tag.is-on{'), '缺方向柔和小标样式');
  assert.ok(panel.includes('.af-note{') && panel.includes('.af-note.is-open{'), '缺备注两行折叠样式');
  assert.ok(manager.includes('class="af-item"'), '记录项应用 af-item');
  assert.ok(manager.includes("closest('.af-note')"), '备注点击应能展开全文');
});

test('偏好页渲染：同函数内的 var 循环变量不得重名（mi 被内层拨回会死循环）', () => {
  const start = manager.indexOf('async function renderPreferences');
  const end = manager.indexOf('async function callPrefUpdate(');
  const seg = manager.slice(start, end);
  const names = [...seg.matchAll(/for\s*\(\s*var\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  const dup = [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
  assert.deepEqual(dup, [], '循环变量重名会被 var 当成同一个：' + dup.join(', '));
});

test('/api/image：按 stickers.json 指纹缓存 id→文件索引', () => {
  assert.ok(api.includes('stickerFileIndexCache'), '缺索引缓存');
  assert.ok(api.includes('stat.mtimeMs'), '缓存要按 mtime 失效');
  assert.ok(api.includes('stickerFileIndex().get(id)'), '/api/image 应走缓存索引');
});
