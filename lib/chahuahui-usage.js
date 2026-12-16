// 可选外部来源记录：只读茶话会自己的公开表情包使用账本。
// 不读聊天正文、不写回茶话会，也不影响表情包插件主流程。
import fs from 'node:fs';
import path from 'node:path';
import { HANA_HOME } from './shared.js';

export const CHAHUAHUI_USAGE_SCHEMA_VERSION = 1;
// 茶话会是 Hana v2 App，ctx.dataDir 的真实位置是 app-data/chahuahui，不是插件数据目录。
export const CHAHUAHUI_USAGE_FILE = path.join('app-data', 'chahuahui', 'v2', 'sticker-usage.json');
const MAX_EVENTS = 500;

function cleanText(value, maxLength) {
  return String(value ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLength);
}

function normalizeEvent(input) {
  if (!input || typeof input !== 'object') return null;
  const stickerId = cleanText(input.stickerId, 120);
  const partnerId = cleanText(input.partnerId, 120);
  const sentAt = cleanText(input.sentAt, 40);
  if (!stickerId || !partnerId || !sentAt || !Number.isFinite(Date.parse(sentAt))) return null;
  return { stickerId, partnerId, sentAt };
}

function normalizeUsageRaw(raw) {
  if (Number(raw?.schemaVersion) !== CHAHUAHUI_USAGE_SCHEMA_VERSION) return [];
  return (Array.isArray(raw.events) ? raw.events : [])
    .map(normalizeEvent)
    .filter(Boolean)
    .slice(-MAX_EVENTS);
}

function usageTextOf(result) {
  const content = result?.content;
  if (typeof content === 'string') return content;
  if (!content) return '';
  try {
    if (typeof content.length === 'number') return Buffer.from(content).toString('utf8');
    if (Array.isArray(content?.data)) return Buffer.from(content.data).toString('utf8');
  } catch {
    // 二进制内容转不了文本就是没有，不是错误
  }
  return '';
}

export function chahuahuiUsagePath(hanaHome = HANA_HOME) {
  return path.join(String(hanaHome || ''), CHAHUAHUI_USAGE_FILE);
}

export function readChahuahuiUsage({ hanaHome = HANA_HOME, fsModule = fs } = {}) {
  try {
    return normalizeUsageRaw(JSON.parse(fsModule.readFileSync(chahuahuiUsagePath(hanaHome), 'utf8')));
  } catch {
    return [];
  }
}

/**
 * 2026-12-16 - App 沙箱里裸 fs 读不到别的 App 的数据目录（只给了安装目录、自己的 app-data、语言包三条读根，
 * 读 <HANA_HOME>/app-data/chahuahui 会 ERR_ACCESS_DENIED 然后被静默吃成 []），
 * 所以线上走宿主给的 resources 通道（sdk.resources.read）；通道不在（本地/测试）才退回裸 fs。
 * 两条路都失败仍然返回 []，不抛。
 */
export async function readChahuahuiUsageAsync({ resources, dataDir, hanaHome = HANA_HOME } = {}) {
  if (resources && typeof resources.read === 'function' && dataDir) {
    try {
      const home = path.resolve(String(dataDir), '..', '..');
      const result = await resources.read({ kind: 'local-file', path: path.join(home, CHAHUAHUI_USAGE_FILE) });
      const text = usageTextOf(result);
      if (text.trim()) return normalizeUsageRaw(JSON.parse(text));
    } catch {
      // 通道读不到就退回裸 fs（后面再兜一层返回 []）
    }
  }
  return readChahuahuiUsage({ hanaHome });
}

export function summarizeChahuahuiUsage(events, { limit = 40 } = {}) {
  const bySticker = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const current = bySticker.get(event.stickerId);
    if (!current) {
      bySticker.set(event.stickerId, {
        stickerId: event.stickerId,
        partnerId: event.partnerId,
        lastSentAt: event.sentAt,
        lastSentMs: Date.parse(event.sentAt),
        count: 1,
      });
      continue;
    }
    current.count += 1;
    const eventMs = Date.parse(event.sentAt);
    if (eventMs > current.lastSentMs) {
      current.partnerId = event.partnerId;
      current.lastSentAt = event.sentAt;
      current.lastSentMs = eventMs;
    }
  }
  return [...bySticker.values()]
    .sort((a, b) => b.lastSentMs - a.lastSentMs)
    .map(({ lastSentMs, ...row }) => row)
    .slice(0, Math.max(1, Math.min(Number(limit) || 40, 100)));
}
