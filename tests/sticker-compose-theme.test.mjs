// 表情包 · 输入面板深浅色回归
// 保护：这个面板的配色是自己硬编码的一整套，不吃宿主的主题样式表，所以深色得自己来。
// 宿主的明暗写在 iframe 地址的 hana-theme-appearance 上：页头内联脚本趁样式表之前先定首帧，
// 之后面板订阅 hana.theme 跟着换。CSS 只换配色变量，布局一条不动。
// 起因：宿主换了深色主题，面板还是那片浅绿，亮得扎眼。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveComposePalette, hasBackgroundPattern, parseThemeColor } from "../ui/assets/sticker-compose-theme.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_CSS = fs.readFileSync(path.join(ROOT, "ui", "assets", "sticker-compose.css"), "utf8");
const PANEL_HTML = fs.readFileSync(path.join(ROOT, "ui", "sticker-compose.html"), "utf8");
const PANEL_JS = fs.readFileSync(path.join(ROOT, "ui", "assets", "sticker-compose.js"), "utf8");

const LIGHT = PANEL_CSS.match(/:where\(:root\)\{([^}]*)\}/)?.[1] ?? "";
const DARK = PANEL_CSS.match(/:where\(html\[data-appearance=dark\]\)\{([^}]*)\}/)?.[1] ?? "";

function token(palette, name) {
  return palette.match(new RegExp(`${name}:([^;}]+)`))?.[1]?.trim() ?? "";
}

// 粗略的相对亮度：只用来判「深色确实比浅色深」，不是配色计算。
function luminance(color) {
  const hex = color.match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!hex) return NaN;
  const channel = offset => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

test("首帧就把明暗定下来：页头内联脚本排在样式表前面", () => {
  const head = PANEL_HTML.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? "";
  const readAt = head.indexOf("hana-theme-appearance");
  const cssAt = head.indexOf("sticker-compose.css");
  assert.ok(readAt > 0, "页头要读地址上的 hana-theme-appearance");
  assert.ok(cssAt > readAt, "这段脚本要排在样式表前面，免得先亮一下再变暗");
  assert.match(head, /prefers-color-scheme: dark/, "宿主没说的时候跟系统偏好");
  assert.match(head, /dataset\.appearance/, "定下来的结果写在 html 的 data-appearance 上");
});

test("面板订阅宿主主题：切换主题不用重开面板", () => {
  assert.match(PANEL_JS, /hana\.theme\.getSnapshot\(\)/, "先取一次当前主题");
  assert.match(PANEL_JS, /hana\.theme\.subscribe\(/, "再订阅变化");
  assert.match(PANEL_JS, /dataset\.appearance/, "变化落到 data-appearance 上");
});

test("深色只换配色变量，布局一条不动", () => {
  assert.ok(DARK, "要有 :where(html[data-appearance=dark]) 这一块");
  for (const name of ["--bg", "--surface", "--primary", "--soft", "--line", "--text", "--muted", "--ink-strong", "--accent", "--danger"]) {
    assert.ok(token(DARK, name), `深色要重定 ${name}`);
    assert.notEqual(token(DARK, name), token(LIGHT, name), `${name} 的深浅两套值不能一样`);
  }
  assert.match(DARK, /color-scheme:dark/, "原生控件和滚动条也要跟着变暗");
  for (const prop of ["padding", "height", "gap", "font-size", "display"]) {
    assert.doesNotMatch(DARK, new RegExp(`(^|;)${prop}:`), `${prop} 属于布局，不该出现在配色块里`);
  }
});

test("深色确实压暗了底、提亮了字", () => {
  const darkBg = luminance(token(DARK, "--bg"));
  const darkText = luminance(token(DARK, "--text"));
  const lightBg = luminance(token(LIGHT, "--bg"));
  assert.ok(Number.isFinite(darkBg), "深色背景要是 #rrggbb");
  assert.ok(darkBg < 0.12, `深色底得够暗，现在是 ${darkBg.toFixed(3)}`);
  assert.ok(darkText > 0.55, `深色下的字得够亮，现在是 ${darkText.toFixed(3)}`);
  assert.ok(darkBg < lightBg, "深色底该比浅色底暗");
});

test("颜色都走变量：规则里不再写死浅色十六进制", () => {
  const rules = PANEL_CSS
    .replace(/:where\(:root\)\{[^}]*\}/, "")
    .replace(/:where\(html\[data-appearance=dark\]\)\{[^}]*\}/, "");
  for (const hex of ["#f7f9f4", "#fdfcfa", "#315c4b", "#e6f3ed", "#d5e5dd", "#34483d", "#73877a", "#5dae8e", "#a55b67", "#fdecee", "#e4c3c8", "#c9dfd3"]) {
    assert.ok(!rules.includes(hex), `${hex} 应该只出现在配色块里，规则里要用 var()`);
  }
});

// ── 配色跟 Hana 当前主题走（sticker-compose-theme.js）────────────────────

test("解析宿主主题颜色：hex / 8 位 hex / rgba 都认", () => {
  assert.deepEqual(parseThemeColor("#F8F4ED"), { r: 248, g: 244, b: 237, a: 1 });
  assert.deepEqual(parseThemeColor("#4B3A2814"), { r: 75, g: 58, b: 40, a: 0x14 / 255 });
  assert.deepEqual(parseThemeColor("rgba(83, 125, 150, 0.08)"), { r: 83, g: 125, b: 150, a: 0.08 });
  assert.equal(parseThemeColor(""), null);
});

test("浅色主题整套面板颜色跟着宿主主题走", () => {
  const palette = deriveComposePalette({
    bg: "#F8F4ED",
    card: "#FCFAF5",
    accent: "#537D96",
    accentHover: "#456A80",
    text: "#3B3D3F",
    muted: "#6B6F73",
    border: "rgba(122, 96, 88, 0.18)",
    danger: "#8B3A3A",
  });
  assert.equal(palette["--surface"], "rgb(252, 250, 245)");
  assert.equal(palette["--primary"], "rgb(69, 106, 128)");
  assert.equal(palette["--primary-ink"], "rgb(255, 255, 255)");
  assert.equal(palette["--ink-strong"], "rgb(69, 106, 128)");
  assert.equal(palette["--line"], "rgb(225, 217, 210)");
  assert.equal(palette["--soft"], "rgb(228, 230, 227)");
  assert.equal(palette["--accent-ring"], "rgba(83, 125, 150, 0.16)");
  assert.match(palette["--danger-soft"], /^rgb\(/);
  assert.equal(palette["--pattern-mask"], "rgba(248, 244, 237, 0.5)");
});

test("浅色主题主色不够深时，压暗到白字读得清", () => {
  const palette = deriveComposePalette({
    bg: "#F5F8F3",
    card: "#F9FBF7",
    accent: "#5BA88C",
    accentHover: "#4D9179",
    text: "#2E3832",
    muted: "#5E6B63",
    border: "rgba(91, 168, 140, 0.22)",
    danger: "#8B4A3A",
  });
  const m = palette["--primary"].match(/rgb\((\d+), (\d+), (\d+)\)/);
  assert.ok(m, "--primary 要是 rgb(...)");
  const lum = (r, g, b) => {
    const c = (v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
  };
  const ratio = 1.05 / (lum(+m[1], +m[2], +m[3]) + 0.05);
  assert.ok(ratio >= 4.5, `浅色主按钮白字对比要够，现在 ${ratio.toFixed(2)}`);
  assert.notEqual(palette["--primary"], "rgb(77, 145, 121)", "原主色不够深，应该被压暗");
});

test("深色主题实心按钮上的字翻成深墨", () => {
  const palette = deriveComposePalette({
    bg: "#383E43",
    card: "#41484E",
    accent: "#93BCD8",
    accentHover: "#A6C8DF",
    text: "#EBEEF0",
    muted: "#C5CACE",
    border: "rgba(225, 234, 240, 0.18)",
    danger: "#C77070",
  });
  assert.equal(palette["--primary"], "rgb(147, 188, 216)");
  assert.equal(palette["--primary-ink"], "rgb(56, 62, 67)");
  // 深色主题原 accent 在 --soft 上只有约 3.9:1，要提亮到白字读得清（4.5:1）
  assert.match(palette["--ink-strong"], /^rgb\(/);
  assert.notEqual(palette["--ink-strong"], "rgb(147, 188, 216)");
  assert.equal(palette["--surface"], "rgb(65, 72, 78)");
  assert.match(palette["--danger-ink"], /^rgb\(/);
});

test("宿主主题变量还没到时不出面板色板，保住 CSS 兜底", () => {
  assert.equal(deriveComposePalette({ bg: "#F8F1DF", accent: "" }), null);
  assert.equal(deriveComposePalette({}), null);
});

test("面板接上主题换算：宿主主题表 + 跟随换主题", () => {
  assert.match(PANEL_JS, /from '\.\/sticker-compose-theme\.js'/);
  assert.match(PANEL_JS, /followComposePalette\(hana\)/);
  const themeScript = fs.readFileSync(path.join(ROOT, "ui", "assets", "sticker-compose-theme.js"), "utf8");
  assert.match(themeScript, /data-host-theme/);
  assert.match(themeScript, /cssUrl/);
  assert.match(themeScript, /MutationObserver/);
  assert.match(themeScript, /document\.head/);
  // 兜底色板用 :where 把特异性降到 0，宿主主题的 :root 变量才压得住
  assert.match(PANEL_CSS, /:where\(:root\)/);
  assert.match(PANEL_CSS, /:where\(html\[data-appearance=dark\]\)/);
  // 主按钮文字跟 --primary 配套：深色主题翻成深墨，不再写死白字
  assert.match(token(LIGHT, "--primary-ink"), /^#fff/i);
  assert.match(token(DARK, "--primary-ink"), /^#fff/i);
  assert.match(PANEL_CSS, /var\(--primary-ink\)/);
  // 危险色改用面板自己的 --danger-ink（行内可换），不再直接用宿主的 --danger
  assert.ok(token(LIGHT, "--danger-ink"), "浅色兜底要有 --danger-ink");
  assert.ok(token(DARK, "--danger-ink"), "深色兜底要有 --danger-ink");
  assert.match(PANEL_CSS, /var\(--danger-ink,var\(--danger\)\)/);
});

test("识别宿主主题背景花纹：有底图的主题压一层底色纱，纯色主题不受影响", () => {
  assert.equal(hasBackgroundPattern(""), false);
  assert.equal(hasBackgroundPattern("none"), false);
  assert.equal(hasBackgroundPattern("linear-gradient(rgba(248, 240, 220, 0.78), rgba(248, 240, 220, 0.78)), url(\"data:image/webp;base64,xx\")"), true);
  assert.equal(hasBackgroundPattern("url(\"themes/wallpaper.jpg\")"), true);
  assert.match(PANEL_CSS, /html\[data-host-pattern\] body\{background-color:var\(--pattern-mask,var\(--bg\)\)!important\}/);
  const themeScript = fs.readFileSync(path.join(ROOT, "ui", "assets", "sticker-compose-theme.js"), "utf8");
  assert.match(themeScript, /dataset\.hostPattern/);
});
