// lib/card-title.js - 卡片标题的唯一一份算法（前端 ui/assets/message-card-view.js 里有同源的一份）。
//
// 2026-12-07 现场：宿主在卡片文档重建（切窗口回来）之后，会把卡头标题退回投递时写死的
// card.title；我们事后用 hana.chrome.set 提交的标题它回执成功，却没落到画面上。
// 所以标题必须在投递那一刻就算对，写进 card.title —— 重建多少次都还是那句话。
import fs from 'node:fs';
import path from 'node:path';
import { HANA_HOME } from './shared.js';

export const PARTNER_NAME_MAX = 12;
export const PARTNER_EMOTION_MAX = 8;
export const USER_NAME_FALLBACK = '你';

// 超长的、带引号换行的、不是字符串的一律当没有，宁可少写一截也不让标题里冒出半句脏字。
export function titlePiece(value, maxLength) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[「」"']/g, '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > maxLength) return '';
  return text;
}

export function cardTitleFor({ sender, agentName, emotion, userName } = {}) {
  if (sender !== 'partner') return (titlePiece(userName, PARTNER_NAME_MAX) || USER_NAME_FALLBACK) + '丢了一张过来';
  const name = titlePiece(agentName, PARTNER_NAME_MAX);
  const mood = titlePiece(emotion, PARTNER_EMOTION_MAX);
  const head = name ? name + ' 顺手配了张' : '顺手配了张';
  return mood ? head + '「' + mood + '」的表情包' : head + '表情包';
}

// 用户显示名只用来写「某某丢了一张过来」，读不到就退回「你」。
export function readOwnerDisplayName() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(HANA_HOME, 'users.json'), 'utf-8'));
    const users = Array.isArray(data?.users) ? data.users : [];
    const owner = users.find(u => u?.userId === data.defaultUserId) || users.find(u => u?.kind === 'legacy_owner') || users[0];
    const raw = typeof owner?.displayName === 'string' ? owner.displayName : (typeof owner?.username === 'string' ? owner.username : '');
    return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24);
  } catch { return ''; }
}
