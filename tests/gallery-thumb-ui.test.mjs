// tests/gallery-thumb-ui.test.mjs
//
// 2026-12-17 图库内存优化：列表卡片不再直接解码原图，滚到附近才在本地缩成 480px 方图（WebP）。
// 图库 361 张原图盘上 458MB，全解码约 1.5GB（动图按帧更多）；卡片只显示 180~220px 的方图。
//
// 覆盖：
//   1. 图库主网格 / 首页「最近入库」/ 分组详情：img 走 data-thumb-id，不再 src 直拉原图
//   2. 缩略图生成：createImageBitmap + canvas 裁方 + toBlob(image/webp)，失败回退原图直链
//   3. 懒加载与释放：IntersectionObserver 进视口附近才取，离远了摘掉 src；缩略图按 id 缓存
//   4. 点开看大图仍拉原图（动图照常动），关掉时释放
//
// 不覆盖真实 WebView 里的加载时序与内存数字 —— 那只能实机看。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const manager = fs.readFileSync(path.join(root, 'ui', 'assets', 'sticker-manager.js'), 'utf8');
const panel = fs.readFileSync(path.join(root, 'ui', 'panel.html'), 'utf8');

function section(from, to, label) {
  const start = manager.indexOf(from);
  const end = manager.indexOf(to, start);
  assert.ok(start > 0 && end > start, '找不到区间：' + label);
  return manager.slice(start, end);
}

test('图库主网格：卡片 img 用 data-thumb-id 懒取缩略图，不再 src 直拉原图', () => {
  const seg = section('function renderGrid(stickers)', 'function showError(', 'renderGrid');
  assert.equal(/<img[^>]*\ssrc=/.test(seg), false, '主网格还有 <img src= 直拉原图');
  assert.ok(seg.includes('data-thumb-id="'), '主网格卡片应带 data-thumb-id');
  assert.ok(seg.includes('armThumbImages(grid)'), '渲染完应给网格挂懒加载观察');
  assert.ok(seg.includes("data-full=\"1\""), '动图卡片应标 data-full，列表里直接挂原图照常动（不走缩略图）');
  assert.equal(seg.includes('gif-badge'), false, '动图在列表里照常动，不该再挂静帧角标');
});

test('首页最近入库 / 分组详情：也走缩略图，不直拉原图', () => {
  const strip = section('function renderHomeStrip()', '// ── 列表缩略图', 'renderHomeStrip');
  assert.equal(/<img[^>]*\ssrc=/.test(strip), false, '首页缩略带还有 <img src= 直拉原图');
  assert.ok(strip.includes('data-thumb-id="') && strip.includes('armThumbImages(strip)'), '首页缩略带应走缩略图');

  const detail = section('function renderGroupDetail()', 'async function setGroupNaming', 'renderGroupDetail');
  assert.equal(/<img[^>]*\ssrc=/.test(detail), false, '分组详情还有 <img src= 直拉原图');
  assert.ok(detail.includes('data-thumb-id="') && detail.includes('armThumbImages(grid)'), '分组详情应走缩略图');
});

test('缩略图生成：createImageBitmap 裁方 → canvas → WebP blob；失败回退原图', () => {
  const seg = section('function makeThumbBlobUrl(blob)', 'function armThumbImages(scope)', '缩略图生成');
  assert.ok(seg.includes('createImageBitmap(blob)'), '应本地解码');
  assert.ok(seg.includes('drawImage(bitmap'), '应裁方绘制到画布');
  assert.ok(seg.includes("'image/webp'"), '应输出 WebP 小图');
  assert.ok(seg.includes('createObjectURL(outBlob)'), '应转成 blob URL 给 <img>');
  assert.ok(seg.includes('bitmap.close'), '用完应关闭 bitmap 释放解码内存');
  assert.ok(seg.includes('stickerOriginalUrl(id)'), '失败时要回退原图直链，不能空卡片');
  assert.ok(seg.includes('if (thumbCache.has(id)) return thumbCache.get(id)'), '缩略图应按 id 缓存');
});

test('懒加载与释放：IntersectionObserver 进视口附近才取，离远了摘掉 src', () => {
  assert.ok(manager.includes('function armThumbImages(scope)'), '缺 armThumbImages');
  const seg = section('function armThumbImages(scope)', 'function applyFilter()', 'armThumbImages');
  assert.ok(seg.includes('new IntersectionObserver'), '缺 IntersectionObserver');
  assert.ok(seg.includes("rootMargin: '300px 0px'"), '进视口前一段距离才加载');
  assert.ok(seg.includes("rootMargin: '1200px 0px'"), '离视口很远要释放');
  assert.ok(seg.includes("img.removeAttribute('src')"), '离远了应摘掉 src 释放解码内存');
  assert.ok(seg.includes('typeof IntersectionObserver !== \'function\''), '老环境要能退回直接加载');
});

test('点开看大图：仍拉原图（动图照常动），关掉时释放', () => {
  const start = manager.indexOf("点击图片放大");
  assert.ok(start > 0, '找不到图片放大点击处理');
  const seg = section('// 点击图片放大', '// ESC 关闭弹窗', '图片放大点击处理');
  assert.equal(seg.includes('img.src = e.target.src'), false, '放大不应直接复用列表缩略图地址');
  assert.ok(seg.includes('stickerOriginalUrl(zoomId)'), '放大应走原图地址');
  assert.ok(seg.includes("img.removeAttribute('src')"), '关掉大图时应释放 src');
});

test('动图不走缩略图：data-full 直接挂原图，列表里照常动', () => {
  const seg = section('function loadThumbInto(img)', '// 给一组带 data-thumb-id 的图挂懒加载', 'loadThumbInto');
  assert.ok(seg.includes("img.getAttribute('data-full') === '1'"), '应认 data-full 标记');
  assert.ok(seg.includes('stickerOriginalUrl(id)'), '动图应直接挂原图');
  assert.ok(seg.includes('thumbUrlFor(id)'), '静态图仍走缩略图');
  assert.equal(panel.includes('gif-badge'), false, '不该再有“列表里只显示第一帧”的角标样式');
});
