// 表情包设置页 · 配色跟随 Hana 主题
// 保护：panel.html 的整套配色（--bg / --surface / --primary / --text / --border…）
// 由 panel-theme.js 从宿主主题 CSS 换算后写到 <html> 行内；拿不到时退回原来那套薄荷绿。
// 这里守住三件事：主题变量解析、配色换算（浅色/深色）、页面真的接上了。

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derivePanelPalette, parseThemeColor, readHostVarsFromCss } from "../ui/assets/panel-theme.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PANEL_HTML = fs.readFileSync(path.join(ROOT, "ui", "panel.html"), "utf8");
const PANEL_STYLE = PANEL_HTML.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
const PANEL_CSS_REST = PANEL_STYLE.replace(/:root\{[^}]*\}/, "");

test("解析宿主主题 CSS：读 :root 里的变量，顺带认出背景花纹", () => {
  const host = readHostVarsFromCss(`
    :root { --bg:#F8F4ED; --bg-card:#FCFAF5; --accent:#537D96; --accent-hover:#456A80;
      --text:#3B3D3F; --text-muted:#6B6F73; --text-light:#6B6F73; --border:rgba(122, 96, 88, 0.18);
      --green:#7BAE7F; --danger:#8B3A3A; }
    :root { background-image: linear-gradient(rgba(248,240,220,.78), rgba(248,240,220,.78)), url("x.webp"); }
  `);
  assert.equal(host.bg, "#F8F4ED");
  assert.equal(host.card, "#FCFAF5");
  assert.equal(host.accent, "#537D96");
  assert.equal(host.pattern, true, "带 background-image 的主题要认成有花纹");
  const plain = readHostVarsFromCss(":root{--bg:#FFFFFF;--accent:#1A1A1A}");
  assert.equal(plain.pattern, false);
});

test("浅色主题：设置页整套颜色跟着宿主主题走", () => {
  const palette = derivePanelPalette({
    bg: "#F8F4ED", card: "#FCFAF5", accent: "#537D96", accentHover: "#456A80",
    text: "#3B3D3F", muted: "#6B6F73", textLight: "#6B6F73",
    border: "rgba(122, 96, 88, 0.18)", danger: "#8B3A3A", green: "#7BAE7F",
  });
  assert.equal(palette["--bg"], "rgb(248, 244, 237)");
  assert.equal(palette["--surface"], "rgb(252, 250, 245)");
  assert.equal(palette["--primary"], "rgb(69, 106, 128)");
  assert.equal(palette["--primary-ink"], "rgb(255, 255, 255)");
  assert.equal(palette["--border"], "rgb(225, 217, 210)");
  assert.equal(palette["--text"], "rgb(59, 61, 63)");
  assert.equal(palette["--accent"], "rgb(232, 155, 176)", "樱花粉辅色没给就用默认");
});

test("深色主题：实心按钮上的字翻成深墨、阴影收掉", () => {
  const palette = derivePanelPalette({
    bg: "#383E43", card: "#41484E", accent: "#93BCD8", accentHover: "#A6C8DF",
    text: "#EBEEF0", muted: "#C5CACE", textLight: "#C5CACE",
    border: "rgba(225, 234, 240, 0.18)", danger: "#C77070", green: "#8CC790",
  });
  assert.equal(palette["--bg"], "rgb(56, 62, 67)");
  assert.equal(palette["--surface"], "rgb(65, 72, 78)");
  assert.equal(palette["--primary"], "rgb(147, 188, 216)");
  assert.equal(palette["--primary-ink"], "rgb(56, 62, 67)");
  assert.equal(palette["--shadow"], "none");
});

test("宿主主题变量没到就不出配色，保住 CSS 兜底", () => {
  assert.equal(derivePanelPalette({ bg: "#F2F5EF", accent: "" }), null);
  assert.equal(derivePanelPalette({}), null);
  assert.deepEqual(parseThemeColor("#F8F4ED"), { r: 248, g: 244, b: 237, a: 1 });
});

test("设置页真的接上主题：模块脚本 + 规则里不再写死旧调色板", () => {
  assert.match(PANEL_HTML, /<script type="module" src="\.\/assets\/panel-theme\.js"><\/script>/);
  assert.match(PANEL_STYLE, /--primary-ink:#fff;/, "兜底要有 --primary-ink");
  assert.match(PANEL_STYLE, /--primary-rgb:93,174,142;/, "兜底要有 --primary-rgb");
  for (const hex of ["#5dae8e", "#e89bb0", "#e6b8b0", "#c9dfd3", "#fffdf9", "#fbfdfc"]) {
    assert.ok(!PANEL_CSS_REST.toLowerCase().includes(hex), `${hex} 应改成变量，不再写死在规则里`);
  }
  assert.match(PANEL_CSS_REST, /var\(--primary-ink,#fff\)/, "主色底上的字跟 --primary-ink 走");
  const whiteBg = PANEL_CSS_REST.match(/background\s*:\s*#fff\b/g) || [];
  assert.equal(whiteBg.length, 2, "只剩两颗白色滑钮的底还是写死白，其余白底都走 --surface");
});
