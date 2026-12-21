// 表情包插件 - 公共函数模块
// 从 api.js / _batch-tasks.js / ui.js / express.js / observer.js 中提取的重复代码
// 所有路径基于插件根目录计算，不含任何硬编码用户路径

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { prepareVisionImages } from './gif-frames.js';
import { hostModelReady, callHostModel } from './model-host.js';
import { resolveFetcher } from './net.js';
import { touchPublicIndex } from './public-index-touch.js';
import { buildConfusableSection } from './known-confusables.js';
import { occasionSet } from './occasion-gate.js';
import { findTeachingMatch, mergeTeachingKeywords, buildTeachingText, buildTeachingNameList } from './teaching.js';
import {
  buildCodexRequest,
  codexCredentialProviderId,
  isCodexVisionProvider,
  parseCodexResponse,
} from './vision-codex.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.join(__dirname, '..');

// ── 路径常量 ──
export const HANA_HOME = process.env.HANA_HOME || path.join(homedir(), '.hanako');

// App 版（2026-10-04 迁移）：数据根从 plugin-data/<插件id> 换成 app-data/<应用id>，
// 后者是宿主发给 App 的数据目录。默认按 HANA_HOME 推导；需要覆盖时设 BQB_DATA_DIR。
// 注意：App 读不到 plugin-data/<别的 id>（fs 许可根不含），所以老数据必须先搬过来。
export const APP_ID = 'biaoqingbao-app';
export const DATA_DIR = process.env.BQB_DATA_DIR || path.join(HANA_HOME, 'app-data', APP_ID);
export const STICKERS_DIR = path.join(DATA_DIR, 'stickers');
// 旧位置（v0.26.0 及以前）：插件目录内 data/ 和 stickers/（仅作迁移源，不删除）
const LEGACY_DATA_DIR = path.join(PLUGIN_ROOT, 'data');
const LEGACY_STICKERS_DIR = path.join(PLUGIN_ROOT, 'stickers');
export const META_FILE = path.join(DATA_DIR, 'stickers.json');
export const VISION_CFG_FILE = path.join(DATA_DIR, 'vision-config.json');
export const TEXT_CFG_FILE = path.join(DATA_DIR, 'text-config.json');
export const EMBEDDING_CFG_FILE = path.join(DATA_DIR, 'embedding-config.json');
export const VECTORS_FILE = path.join(DATA_DIR, 'vectors.json');
export const PREFERENCES_FILE = path.join(DATA_DIR, 'preferences.json');
export const DECISION_LOG_FILE = path.join(DATA_DIR, 'decision-log.json');
export const AGENT_FREQ_FILE = path.join(DATA_DIR, 'agent-freq.json');
// 伙伴配图自评：单次「跑偏」的降权分与最大累计次数（2026-12-13 起双向打分，详见 lib/agent-fit-notes.js）
export const AGENT_FIT_STEP = 4;
export const AGENT_FIT_MAX_COUNT = 3;
export const BLOCKED_FILE = path.join(DATA_DIR, 'blocked-agents.json');

export const MODELS_JSON = path.join(HANA_HOME, 'models.json');

// ── 模型目录注入层（App 版）──
// App 环境读不到宿主目录：users.json / models.json / provider-catalog.json / config.yaml
// 全部 ERR_ACCESS_DENIED（2026-10-04 真机实测）。所以模型目录不再读文件，
// 改由宿主接口灌入：apply 里调 ctx.models.list() 后交给 setModelCatalog()。
// 接口形状：{ models: [{ id, name, provider, input: ["text"|"image"], reasoning, ... }] }（扁平数组）
let modelList = [];
let modelByProvider = {};

export function setModelCatalog(raw) {
  const arr = Array.isArray(raw) ? raw : (raw?.models || []);
  modelList = Array.isArray(arr) ? arr.filter(Boolean) : [];
  modelByProvider = {};
  for (const m of modelList) {
    const pid = m.provider || 'unknown';
    if (!modelByProvider[pid]) modelByProvider[pid] = [];
    modelByProvider[pid].push(m);
  }
  return modelList.length;
}

export function getModelCatalog() {
  return modelList;
}

export function resolveAgentId(event, ctx) {
  if (event?.agentId) return event.agentId;
  if (event?.agent?.id) return event.agent.id;
  if (ctx?.agentId) return ctx.agentId;
  if (ctx?.agent?.id) return ctx.agent.id;
  const sessionPath = ctx?.sessionManager?.sessionFile || ctx?.sessionManager?.sessionDir || ctx?.sessionPath;
  if (typeof sessionPath === 'string') {
    const match = sessionPath.match(/[\\/]agents[\\/]([^\\/]+)/);
    if (match) return match[1];
  }
  if (ctx?.cwd) {
    const match = String(ctx.cwd).match(/[\\/]agents[\\/]([^\\/]+)/);
    if (match) return match[1];
  }
  return 'unknown';
}
export const PROVIDER_CATALOG = path.join(HANA_HOME, 'provider-catalog.json');
export const SERVER_INFO = path.join(HANA_HOME, 'server-info.json');

export const MIME_MAP = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp'
};

// ── JSON 响应辅助 ──
export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ── 元数据读写 ──
function stickerFiles() {
  try { return fs.readdirSync(STICKERS_DIR).filter((name) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name)); }
  catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

export function readMeta() {
  try {
    let raw;
    try { raw = fs.readFileSync(META_FILE, 'utf-8'); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      // 保留既有旧数据/安装备份迁移机会；损坏的现有索引绝不自动覆盖。
      const migration = ensureDataDir();
      if (!migration.ok) throw new Error('旧图库迁移失败');
      if (migration.source !== 'fresh') raw = fs.readFileSync(META_FILE, 'utf-8');
      // 缺索引但仍有图片也不是新库，必须保留原图并先恢复索引。
      else if (stickerFiles().length === 0) return [];
      else throw error;
    }
    const meta = JSON.parse(raw);
    if (!Array.isArray(meta)) throw new Error('索引格式无效');
    return meta;
  } catch (cause) {
    const error = new Error('图库索引 stickers.json 损坏、缺失或无法读取，已停止操作以保护原数据；请先从备份恢复索引后重试。', { cause });
    error.code = 'STICKER_META_UNREADABLE';
    throw error;
  }
}

// 排他创建：只有本轮成功取得文件所有权后，失败时才允许清理。
export function writeNewStickerFile(filePath, data) {
  const fd = fs.openSync(filePath, 'wx');
  try {
    try { fs.writeFileSync(fd, data); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    try { fs.unlinkSync(filePath); } catch {}
    throw error;
  }
}

// 2026-12-13：Windows 上 rename 会被杀软/索引器瞬时占住（EPERM/EBUSY），
// 直接抛就是一次数据写入失败（release-tests 在临时目录撞过两次）。改成退避重试。
const RENAME_RETRY_DELAYS = [10, 25, 50, 100, 200];
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持就靠下次重试 */ }
}

// 原子写：先写临时文件再 rename，避免断电/崩溃留下半截 JSON
// v0.19.5 - 统一应用到图库、向量、偏好、频率等数据文件
// O3: rename 失败时清理残留 tmp；fsync 对本地插件场景可不做（进程崩溃由 OS flush 兜底）
export function atomicWriteJson(file, data) {
  const initialized = ensureDataDir();
  if (!initialized.ok) throw new Error('图库目录初始化或旧数据恢复失败，已停止保存');
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 清不掉也不挡报错 */ }
    throw e;
  }
  // 2026-12-13：Windows 上 rename 会被杀软/索引器瞬时占住（EPERM/EBUSY），
  // 直接抛就是一次写入失败（release-tests 在临时目录连续撞过两种错）。退避重试几次。
  let lastError = null;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS.length; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastError = e;
      const retriable = e?.code === 'EPERM' || e?.code === 'EBUSY' || e?.code === 'EACCES';
      if (!retriable || attempt === RENAME_RETRY_DELAYS.length) break;
      sleepSync(RENAME_RETRY_DELAYS[attempt]);
    }
  }
  try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 同上 */ }
  throw lastError;
}

export function writeMeta(d) {
  if (!Array.isArray(d)) throw new Error('图库索引必须是数组，已停止保存');
  atomicWriteJson(META_FILE, d);
  // 图库变动后刷新对外索引（去抖，失败不影响主流程）
  touchPublicIndex({ dataDir: DATA_DIR });
}

function hasStickerTagData(sticker) {
  const tags = sticker?.tags && typeof sticker.tags === 'object' ? sticker.tags : {};
  return Boolean(String(sticker?.semantic_description || '').trim())
    || ['emotion', 'scene', 'keywords'].some((key) => Array.isArray(tags[key]) && tags[key].some((value) => String(value || '').trim()));
}

export function backfillTaggedAtEntries(entries, now = new Date().toISOString()) {
  const list = Array.isArray(entries) ? entries : [];
  let updated = 0;
  for (const sticker of list) {
    if (!sticker || typeof sticker !== 'object' || sticker.tagged_at || !hasStickerTagData(sticker)) continue;
    sticker.tagged_at = sticker.added_at || now;
    updated += 1;
  }
  return { entries: list, updated };
}

export function backfillTaggedAt({ now = new Date().toISOString() } = {}) {
  const meta = readMeta();
  const result = backfillTaggedAtEntries(meta, now);
  if (result.updated > 0) writeMeta(result.entries);
  return result.updated;
}

// ── 确保数据目录存在 + 旧数据迁移/恢复（v0.26.1）──
// 数据从插件目录迁到 plugin-data 后，老用户的数据要带过来，来源按优先级：
//   ① 新位置已有数据（正常状态）→ 直接用
//   ② 插件目录旧位置（≤v0.26.0 的数据文件仍在，手动覆盖升级等场景）→ 复制
//   ③ Hana 安装备份（~/.hanako/plugin-backups/biaoqingbao/，更新插件时 Hana 会自动备份旧目录）
//      → 从最新备份恢复（用户更新过插件、旧目录被替换时数据在这）
// 一律复制不移动：旧位置留着兑底，绝不删用户任何东西。
// migrateDataDir 是纯函数（路径可注入，测试用）；ensureDataDir 用默认路径调用。
function restoreGallery(srcData, srcImages, destData, destImages) {
  const sourceMeta = path.join(srcData, 'stickers.json');
  const metadata = fs.readFileSync(sourceMeta);
  const entries = JSON.parse(metadata.toString('utf8'));
  if (!Array.isArray(entries)) throw new Error('备份图库索引格式无效');
  const indexedFiles = new Set();
  for (const entry of entries) {
    if (typeof entry?.file !== 'string' || !entry.file || /[\\/]/.test(entry.file) || entry.file === '..') {
      throw new Error('备份图库条目格式无效');
    }
    indexedFiles.add(entry.file);
    if (!fs.existsSync(path.join(srcImages, entry.file)) && !fs.existsSync(path.join(destImages, entry.file))) {
      throw new Error('备份图库缺少图片，已停止自动恢复');
    }
  }
  let currentPictures = [];
  try { currentPictures = fs.readdirSync(destImages).filter((name) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(name)); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (currentPictures.some((file) => !indexedFiles.has(file))) {
    throw new Error('现有图片未被备份索引完整覆盖，请手动恢复；原数据未被改动');
  }
  const files = [];
  function collect(source, target) {
    if (!fs.existsSync(source)) return;
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const from = path.join(source, entry.name);
      const to = path.join(target, entry.name);
      if (from === sourceMeta) continue;
      if (entry.isDirectory()) collect(from, to);
      else if (entry.isFile()) files.push({ from, to });
      else throw new Error('旧图库包含不支持的链接文件，已停止自动恢复');
    }
  }
  collect(srcData, destData);
  collect(srcImages, destImages);
  // 所有冲突先检查完再写；原图和现有偏好即使只差一个字节也不能自动覆盖。
  for (const file of files) {
    if (!fs.existsSync(file.to)) continue;
    if (!fs.lstatSync(file.to).isFile() || !fs.readFileSync(file.from).equals(fs.readFileSync(file.to))) {
      throw new Error('旧图库与现有图片或配置冲突，请手动恢复；原数据未被覆盖');
    }
    file.present = true;
  }
  const created = [];
  const temp = path.join(destData, `.stickers-migration-${randomUUID()}.tmp`);
  let tempCreated = false;
  try {
    for (const file of files) {
      if (file.present) continue;
      fs.mkdirSync(path.dirname(file.to), { recursive: true });
      fs.copyFileSync(file.from, file.to, fs.constants.COPYFILE_EXCL);
      created.push(file.to);
    }
    // 图片和配置全部复制成功后才公布索引；硬链接是原子且不替换已有目标的提交。
    fs.mkdirSync(destData, { recursive: true });
    const fd = fs.openSync(temp, 'wx');
    tempCreated = true;
    try { fs.writeFileSync(fd, metadata); }
    finally { fs.closeSync(fd); }
    const targetMeta = path.join(destData, 'stickers.json');
    fs.linkSync(temp, targetMeta);
    created.push(targetMeta);
  } catch (error) {
    for (const file of created.reverse()) { try { fs.unlinkSync(file); } catch {} }
    throw error;
  } finally {
    if (tempCreated) { try { fs.unlinkSync(temp); } catch {} }
  }
}

// App 子进程跑在 Node 权限沙箱里：白名单之外连 fs.existsSync() 都会抛 ERR_ACCESS_DENIED，
// 不是返回 false。看不见就当没有，别让一次摸不到的探测打断整段迁移。
function visible(target) {
  try { return fs.existsSync(target); }
  catch (error) {
    if (error?.code === 'ERR_ACCESS_DENIED') return false;
    throw error;
  }
}

export function migrateDataDir({ dataDir, stickersDir, legacyDataDir, legacyStickersDir, backupRoot } = {}) {
  const d = dataDir || DATA_DIR;
  const s = stickersDir || STICKERS_DIR;
  const ld = legacyDataDir || LEGACY_DATA_DIR;
  const ls = legacyStickersDir || LEGACY_STICKERS_DIR;
  const br = backupRoot || path.join(HANA_HOME, 'plugin-backups', 'biaoqingbao');
  try {
    fs.mkdirSync(s, { recursive: true });
    if (visible(path.join(d, 'stickers.json'))) {
      return { ok: true, source: 'existing' };
    }
    // ② 插件目录旧位置
    if (visible(path.join(ld, 'stickers.json'))) {
      restoreGallery(ld, ls, d, s);
      return { ok: true, source: 'legacy-plugin-dir' };
    }
    // ③ Hana 安装备份（最新优先）
    if (visible(br)) {
      const backups = fs.readdirSync(br)
        .filter((name) => {
          try { return fs.statSync(path.join(br, name)).isDirectory(); } catch { return false; }
        })
        .sort(); // 时间戳前缀，字典序 ≈ 时间序（最旧在前）
      for (let i = backups.length - 1; i >= 0; i--) {
        const bData = path.join(br, backups[i], 'data');
        if (visible(path.join(bData, 'stickers.json'))) {
          restoreGallery(bData, path.join(br, backups[i], 'stickers'), d, s);
          return { ok: true, source: 'install-backup:' + backups[i] };
        }
      }
    }
    return { ok: true, source: 'fresh' };
  } catch (e) {
    return { ok: false, error: e.message, code: e?.code || '' };
  }
}

export function ensureDataDir() {
  const result = migrateDataDir();
  if (!result.ok) {
    // 以前这类失败只在前端留一句固定文案，排查成本极高。真实原因记进 probe.log。
    try {
      fs.appendFileSync(path.join(DATA_DIR, 'probe.log'),
        `${new Date().toISOString()} [migrate] failed: ${result.code || ''} ${result.error || ''}\n`, 'utf-8');
    } catch {}
  }
  return result;
}

// ── ID 生成（统一格式：stk_NNN，找当前最大值 +1）──
export function genId(meta = readMeta()) {
  let max = 0;
  // 同一份已校验快照 + 磁盘占位，避免缺失条目的旧图被重新分配编号。
  const ids = [...meta.map((sticker) => sticker.id), ...stickerFiles().map((file) => path.parse(file).name)];
  for (const id of ids) {
    const match = /^(?:stk_|sticker_)(\d+)$/.exec(String(id));
    if (match) max = Math.max(max, Number(match[1]));
  }
  return 'stk_' + String(max + 1).padStart(3, '0');
}

// v0.25.2/v0.34.22 - 所有图库数据读改写共用一条进程内队列：把「读取快照 → 变更 → 保存」
// 串行化，避免 API、工具和悬浮球各自持有队列时互相覆盖。名称保留 enqueueToolWrite 兼容旧调用方。
let stickerDataWriteChain = Promise.resolve();
export function enqueueStickerDataWrite(task) {
  const p = stickerDataWriteChain.then(task, task);
  stickerDataWriteChain = p.catch(() => {});
  return p;
}

export function enqueueToolWrite(task) {
  return enqueueStickerDataWrite(task);
}

// ════════════════════════════════════════════════════════════════
// ══ API Key 占位符防护 ══
//
// 设置页不回显真 key，只在输入框里填一段掩码（比如 ********）。
// 以前这份表单提交时没做区分：只要打开过设置页、动任何一块设置、点一次保存，
// 那串掩码就会被当真 key 写回配置文件——真 key 没了，向量/视觉/文本模型紧接着全部报错。
// 所以约定：写入时收到掩码 = 「用户没改这个字段」，沿用磁盘上的旧值；
// 空字符串仍然算「明确清空」，用户想把 key 删掉时用得到。
const MASKED_SECRET_RE = /^\*{2,}$|^\s*\*{2,}\s*$/;
export function isMaskedSecret(value) {
  return typeof value === 'string' && MASKED_SECRET_RE.test(value.trim());
}
function keepSecretOnMask(incoming, existing) {
  if (!isMaskedSecret(incoming)) {
    // 半截掩码（比如 GET 吐出去的 "sk-csizf***"）不是真 key，但也不是全星号，
    // 全星号规则认不出它。只要它跟磁盘上那把 key 的前缀对得上，就当没改，
    // 否则一次 GET → POST 的来回就能把真 key 换成这串掩码。
    if (typeof incoming === 'string' && incoming.endsWith('***') && existing
      && String(existing).startsWith(incoming.slice(0, -3))) {
      return existing;
    }
    return incoming;
  }
  return typeof existing === 'string' ? existing : '';
}

// 视觉模型配置
// ════════════════════════════════════════════════════════════════

const VISION_CFG_DEFAULT = {
  source: 'hana', providerId: '', modelId: '',
  customBaseUrl: '', customApiKey: '', customModel: ''
};

export function readVisionConfig() {
  try {
    return { ...VISION_CFG_DEFAULT, ...JSON.parse(fs.readFileSync(VISION_CFG_FILE, 'utf-8')) };
  } catch { return { ...VISION_CFG_DEFAULT }; }
}

export function writeVisionConfig(cfg) {
  const clean = { ...cfg, customApiKey: keepSecretOnMask(cfg.customApiKey, readVisionConfig().customApiKey) };
  atomicWriteJson(VISION_CFG_FILE, clean);
}

export function getProviderApiConfig(providerId) {
  // App 环境读不到 provider-catalog.json（ERR_ACCESS_DENIED，2026-10-04 实测）。
  // 这里保留读文件尝试；App 里恒返回空——识图改走宿主的受管模型通道，不自取 key。
  try {
    if (fs.existsSync(PROVIDER_CATALOG)) {
      const catalog = JSON.parse(fs.readFileSync(PROVIDER_CATALOG, 'utf-8'));
      const provider = catalog.providers?.[providerId];
      if (provider) {
        return {
          apiKey: provider.api_key || '',
          baseUrl: provider.base_url || provider.api_base || '',
        };
      }
    }
  } catch {}
  return { apiKey: '', baseUrl: '' };
}

export function resolveVisionApi() {
  const cfg = readVisionConfig();
  if (cfg.source === 'custom') {
    return { baseUrl: cfg.customBaseUrl, apiKey: cfg.customApiKey, model: cfg.customModel };
  }
  if (cfg.providerId) {
    const pc = getProviderApiConfig(cfg.providerId);
    return { baseUrl: pc.baseUrl, apiKey: pc.apiKey, model: cfg.modelId };
  }
  return { baseUrl: '', apiKey: '', model: '' };
}

export function getAvailableVisionModels() {
  const result = [];
  for (const [pid, models] of Object.entries(modelByProvider)) {
    const visionModels = models.filter(m => (m.input || []).includes('image'));
    if (visionModels.length === 0) continue;
    result.push({
      providerId: pid,
      providerName: pid,
      models: visionModels.map(m => ({ id: m.id, name: m.name || m.id })),
    });
  }
  return result;
}

export function getAvailableTextModels() {
  const result = [];
  for (const [pid, models] of Object.entries(modelByProvider)) {
    const textModels = models.filter(m => (m.input || []).includes('text'));
    if (textModels.length === 0) continue;
    result.push({
      providerId: pid,
      providerName: pid,
      models: textModels.map(m => ({ id: m.id, name: m.name || m.id })),
    });
  }
  return result;
}

// 检测当前视觉模型是否是 reasoning/thinking 模型
export function isReasoningModel() {
  const cfg = readVisionConfig();
  if (cfg.source === 'custom') return true;
  if (!cfg.providerId || !cfg.modelId) return true;
  const m = modelList.find(x => x.provider === cfg.providerId && x.id === cfg.modelId);
  if (m && m.reasoning !== undefined) return m.reasoning === true;
  return true;
}

// ── 识图 prompt（统一版本）──
// v0.26.0：新增知名角色/梗图规则——画面里是知名角色、明星、网红、名梗、知名表情包系列时直接报名字
//   （如虹夏、月薪喵、熊猫头、猫meme），同时保留外观描述词（两者都写，搜名字搜描述都找得到）；
//   防幻觉升级：报名字前先核对至少两个独有特征（发型/瞳色/服装/系列格式），对不上只写外观不瞎猜；
//   高相似度角色（如爱音/波奇）走 known-confusables.js 对照表，具体辨别要点直接喂给模型。
const CONFUSABLE_SECTION = buildConfusableSection();
export const AUTOTAG_PROMPT = `分析这张表情包图片，为它生成管理标签。仔细观察图片内容、表情、动作、文字、风格。

只返回纯JSON对象，不要其他任何文字，不要用代码块包裹：

{"description":"","semantic_description":"","emotion":[],"scene":[],"keywords":[],"occasion":[],"atmosphere":[]}

字段要求：
- description：一句话描述这张图的具体内容和给人的感觉（10-25字）。画面里是知名角色/明星/网红/知名表情包系列时，优先用名字指代，如「虹夏震惊地睁大眼睛，表情夸张可爱」或「熊猫头一脸无辜地配着我不是我没有」
- semantic_description：以"这张表情包在聊天中回复什么"为中心，综合原图内容、文字梗、动作变化、说话视角、复合语气和触发场景，生成30-50字的语义描述。例如："猫咪一脸委屈地低头认错，适合犯错后道歉或被批评时发，又可怜又好笑"
- emotion：1-3个具体情绪词（如：委屈、撒娇、得意、社死）
- scene：适用对话场景，每个不超过4个字（如：催回复、吐槽、早安、安慰）
- occasion：这张图被画面钉死在哪个场合。只有画面里的文字或图案明确指向某个场合时才填，可选值只有：早安、晚安、生日、节日、恭喜。填了就是硬限制：写「早安」的图只会在早上的对话里出现，别的场合一律不出。所以只有画面本身写着早安、晚安、生日快乐、节日祝福这类字，才填；只是「适合打招呼」「气氛喜庆」不算，拿不准就留空数组。画面写的是日语或音译也算，要按意思转成中文组名：おはよう、欧嗨呦、欧哈哟 = 早安；こんばんは、空吧哇 = 晚安；おやすみ = 晚安。看不懂就不填，不要猜。
- keywords：8-12个词，三类都要写，缺一不可：①角色名/梗名/系列名——画面里是知名动漫角色、明星、网红、知名梗图或表情包系列时，必须打出（如「虹夏」「月薪喵」「猫meme」「呆猫八条」「熊猫头」）；认不出就不写这一类，但认得出就绝不能因为要写情境词而省略。②画面元素词：动物种类、动作、表情、文字等。③使用情境词：这张图适合在聊天里聊什么话题、什么情境时发出来（如「加班」「早起」「催回复」「被无视」「摸鱼」「等消息」「赶论文」），从画面动作、表情和梗义合理联想，写聊天里真会出现的说法；推不出来就不要硬写，宁缺勿谄。
- atmosphere：1-3个风格词（如：沙雕、治愈、温馨、俏皮）

重要：不要返回模板里的空值，必须根据图片实际内容填写。
${CONFUSABLE_SECTION ? `${CONFUSABLE_SECTION}
` : ''}防幻觉：报名字前先在心里核对至少两个独有特征（发型、瞳色、服装、配饰、标志物、系列格式），对得上才写名字；对不上或拿不准，只写外观描述，不要猜测。`;

export async function callCodexVision(ctx, cfg, messages, maxTokens, timeoutMs) {
  if (!ctx?.bus?.request) throw new Error('当前 Hana 版本没有可用的模型凭据接口');
  const credentialProviderId = codexCredentialProviderId(cfg.providerId);
  const credentials = await ctx.bus.request('provider:credentials', { providerId: credentialProviderId });
  if (credentials?.error) throw new Error(credentials.error);
  let providerBaseUrl = '';
  try {
    const m = modelList.find((x) => x.provider === cfg.providerId);
    providerBaseUrl = m?.baseUrl || '';
  } catch {}
  const request = buildCodexRequest({
    baseUrl: credentials?.baseUrl || providerBaseUrl,
    apiKey: credentials?.apiKey || '',
    accountId: credentials?.accountId || '',
    headers: credentials?.headers || {},
    model: cfg.modelId,
    messages,
    maxTokens,
    temperature: 0.3,
  });
  const fetcher = resolveFetcher(ctx);
  const response = await fetcher(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(request.body),
    // 宿主受控出口默认 30 秒就掉（network.defaultTimeoutMs），要显式给它同一个预算
    timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text().catch(() => '');
  if (!response.ok) throw new Error(`模型返回 HTTP ${response.status}: ${raw.substring(0, 200)}`);
  const text = parseCodexResponse(raw);
  if (!text) throw new Error('Codex 模型返回空正文');
  return text;
}

// ── 单图识图（异步，供 api.js 和 _batch-tasks.js 复用）──
export async function tagImage(imageBase64, fileName, { recognitionHints = '', ctx = null } = {}) {
  const cfg = readVisionConfig();
  const { baseUrl, apiKey, model } = resolveVisionApi();
  const codex = cfg.source !== 'custom' && isCodexVisionProvider(cfg.providerId);
  const hostReady = cfg.source !== 'custom'
    && hostModelReady(ctx)
    && Boolean(cfg.providerId && (cfg.modelId || model));
  if (!hostReady && !codex && (!apiKey || !baseUrl || !model)) {
    return { ok: false, error: '未配置视觉模型，请先在设置里选择或填写模型' };
  }
  const reasoning = isReasoningModel();
  // v0.2.10：思考型视觉模型的输出预算由 2500 抬到 12000（2026-10-12 实测）。
  // 起因：MiniMax-M3.1-Flash-Preview 这类关不掉思考的模型，会把 2500 全部吃在思考上，正文一个字不吐，
  // 识图直接落到末尾那句「thinking 模型未输出 JSON」。宿主通道只回 content、拿不到 reasoning，
  // 末尾那道从 reasoning_content 里捞 JSON 的退路在这条路径上用不上，只能先把预算放宽。
  const maxTokens = reasoning === false ? 1200 : 12000;

  try {
    const prepared = await prepareVisionImages(imageBase64, fileName);
    // v0.26.0 - 教学名单注入：用户教过的命名（最近 30 条）随 prompt 喂给视觉模型对照，
    // 让模型直接认出「这是呆猫八条」，比识别后文本向量匹配更准（同角色不同表情也能认）
    const teachingList = buildTeachingNameList();
    const safeRecognitionHints = typeof recognitionHints === 'string' ? recognitionHints.trim().slice(0, 12000) : '';
    const promptSections = [AUTOTAG_PROMPT, safeRecognitionHints, teachingList].filter(Boolean);
    const basePrompt = promptSections.join('\n\n');
    const prompt = prepared.animated
      ? basePrompt + `\n\n以下 ${prepared.images.length} 张图按时间顺序截取自同一个动态 GIF（原动画共 ${prepared.totalFrames} 帧）。请综合前后变化理解完整动作和梗，不要只描述第一帧。`
      : basePrompt;
    const visionContent = [
      { type: 'text', text: prompt },
      ...prepared.images.map(url => ({ type: 'image_url', image_url: { url } })),
    ];

    let content = '';
    let reasoningContent = '';
    let finishReason = '';
    if (hostReady) {
      // App 版：走宿主受管通道。宿主的模型通道本来就支持内联图片
      // （形状是 { type:"image", data, mimeType }，跟老代码的网址式不同），
      // 所以不用再取 provider:credentials —— 那项「能读密钥」的权限也就不需要了。
      const hostedContent = [
        { type: 'text', text: prompt },
        ...prepared.images
          .map((url) => {
            const m = /^data:([^;,]+);base64,(.*)$/.exec(String(url));
            return m ? { type: 'image', mimeType: m[1], data: m[2] } : null;
          })
          .filter(Boolean),
      ];
      const hosted = await callHostModel(ctx, {
        provider: cfg.providerId,
        model: cfg.modelId || model,
        messages: [{ role: 'user', content: hostedContent }],
        maxTokens,
        // 与另两条出站路径同一个阈值：以前只有 else 分支抬到 90 秒，
        // Codex 系视觉模型的用户拿到的还是 60 秒，而文档写的是无条件抬到 90。
        timeoutMs: prepared.animated ? 120000 : 90000,
      });
      if (!hosted.ok) throw new Error(hosted.error);
      content = hosted.text;
    } else if (codex) {
      content = await callCodexVision(ctx, cfg, [{ role: 'user', content: visionContent }], maxTokens, prepared.animated ? 120000 : 90000);
    } else {
      const resp = await resolveFetcher(ctx)(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{
            role: 'user',
            content: visionContent,
          }],
          max_tokens: maxTokens,
          temperature: 0.3,
        }),
        // 静态图 60 秒 → 90 秒：MiniMax 这类思考型视觉模型思考久了就超过 60，
        // 2026-10-13 早上有一批 6 张因此集体超时。与 GIF 的 120 秒拉近一点。
        // timeoutMs 给宿主受控出口看的（它默认 30 秒就掉），signal 妨万一回退到全局 fetch。
        timeoutMs: prepared.animated ? 120000 : 90000,
        signal: AbortSignal.timeout(prepared.animated ? 120000 : 90000),
      });

      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return { ok: false, error: `模型返回 HTTP ${resp.status}: ${text.substring(0, 200)}` };
      }

      const data = await resp.json();
      content = data.choices?.[0]?.message?.content || '';
      reasoningContent = data.choices?.[0]?.message?.reasoning_content || '';
      finishReason = data.choices?.[0]?.finish_reason || '';
    }

    // reasoning 模型 fallback：content 为空时，从 reasoning_content 提取 JSON 块
    if (!content.trim() && reasoningContent) {
      const matches = [...reasoningContent.matchAll(/\{[\s\S]*?\}/g)];
      for (let i = matches.length - 1; i >= 0; i--) {
        const candidate = matches[i][0];
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && (parsed.description || parsed.emotion || parsed.scene || parsed.keywords)) {
            content = candidate;
            break;
          }
        } catch {}
      }
      if (!content.trim()) {
        const greedy = reasoningContent.match(/\{[\s\S]*\}/);
        if (greedy) content = greedy[0];
      }
    }

    let tags = null;
    try { tags = JSON.parse(content); } catch {}
    if (!tags) {
      const m = content.match(/\{[\s\S]*\}/);
      if (m) { try { tags = JSON.parse(m[0]); } catch {} }
    }
    if (!tags) {
      return {
        ok: false,
        error: reasoning === true
          ? `thinking 模型未输出 JSON（finish_reason=${finishReason}），请尝试换非思考型视觉模型`
          : '返回格式无法解析',
        raw: content.substring(0, 500),
      };
    }

    // v0.26.0 教学匹配：识别文本与用户教学样本对比，命中则把用户命名并进关键词
    // （用户改过一次标签的图，下次同类图识别自动带上用户教的名字）
    let teachingUsed = false;
    try {
      const matchText = buildTeachingText(tags.description || '', Array.isArray(tags.keywords) ? tags.keywords : [], tags.semantic_description || '');
      const match = matchText.trim() ? await findTeachingMatch(matchText) : null;
      if (match && match.sample) {
        const merged = mergeTeachingKeywords(Array.isArray(tags.keywords) ? tags.keywords : [], match.sample);
        if (merged.length !== (Array.isArray(tags.keywords) ? tags.keywords.length : 0)) {
          tags.keywords = merged;
          teachingUsed = true;
        }
      }
    } catch {}

    return {
      ok: true,
      data: {
        // v0.19.5 - 识图结果统一走 sanitizeTag 清洗（去控制字符/换行/引号），不再只 trim
        description: sanitizeTag(tags.description || '', 100),
        semantic_description: sanitizeTag(tags.semantic_description || '', 300),
        emotion: Array.isArray(tags.emotion) ? tags.emotion.map(s => sanitizeTag(s)).filter(Boolean) : [],
        scene: Array.isArray(tags.scene) ? tags.scene.map(s => sanitizeTag(s, 10)).filter(Boolean) : [],
        // v0.8.0 - 场合锁：只收词表内的场合组名，模型乱写的词一律丢弃。
        // 标错的代价是这张图再也出不来，所以宁可丢，不可乱锁。
        occasion: [...occasionSet(Array.isArray(tags.occasion) ? tags.occasion : [])],
        keywords: Array.isArray(tags.keywords) ? tags.keywords.map(s => sanitizeTag(s, 30)).filter(Boolean) : [],
        atmosphere: Array.isArray(tags.atmosphere) ? tags.atmosphere.map(s => sanitizeTag(s, 30)).filter(Boolean) : [],
        teaching_used: teachingUsed,
      }
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ════════════════════════════════════════════════════════════════
//  Embedding 向量检索
// ════════════════════════════════════════════════════════════════

// v0.18.0 - schema 与 vision/text 对齐：source='hana'/'custom'
// 老 'preset' 自动迁移到 'custom'（预填 SF 入口）
const EMBEDDING_CFG_DEFAULT = {
  source: 'hana', providerId: '', modelId: '',
  dimensions: 1024, customBaseUrl: '', customApiKey: '', customModel: '', customDimensions: 1024,
  // v0.33.29 - 悬浮球识图确认入库时自动生成向量（分享版默认关，避免隐性消耗付费模型 token）
  autoVectorOnSave: false,
};

// 把老 'preset' schema 平滑迁移到新 schema（用户无感升级）
function migrateEmbeddingCfg(cfg) {
  if (!cfg || typeof cfg !== 'object') return { ...EMBEDDING_CFG_DEFAULT };
  const out = { ...EMBEDDING_CFG_DEFAULT, ...cfg };
  if (cfg.source === 'preset') {
    // 老预设 = 硅基流动 BAAI/bge-m3，转成 custom 预填
    out.source = 'custom';
    out.customBaseUrl = out.customBaseUrl || 'https://api.siliconflow.cn/v1';
    out.customModel = out.customModel || cfg.model || 'BAAI/bge-m3';
    out.customDimensions = out.customDimensions || cfg.dimensions || 1024;
  }
  // 老 schema 用 'model'，新 schema 用 'modelId'
  if (cfg.model && !cfg.modelId) out.modelId = cfg.model;
  if (out.source === 'hana' && !out.providerId && out.modelId && !out.customApiKey) {
    // 兼容老 'preset' 但未迁移的场景：留 modelId 让 UI 兜底
  }
  return out;
}

export function readEmbeddingConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(EMBEDDING_CFG_FILE, 'utf-8'));
    return migrateEmbeddingCfg(cfg);
  } catch { return { ...EMBEDDING_CFG_DEFAULT }; }
}

export function writeEmbeddingConfig(cfg) {
  const existing = readEmbeddingConfig();
  // 写入时去掉迁移残留字段，保证磁盘是干净的 schema
  const clean = {
    source: cfg.source || 'hana',
    providerId: cfg.providerId || '',
    modelId: cfg.modelId || '',
    dimensions: cfg.dimensions || 1024,
    customBaseUrl: cfg.customBaseUrl || '',
    customApiKey: keepSecretOnMask(cfg.customApiKey, existing.customApiKey),
    customModel: cfg.customModel || '',
    customDimensions: cfg.customDimensions || 1024,
    autoVectorOnSave: cfg.autoVectorOnSave === true,
  };
  atomicWriteJson(EMBEDDING_CFG_FILE, clean);
}

export function resolveEmbeddingApi(cfg) {
  if (!cfg) cfg = readEmbeddingConfig();
  if (cfg.source === 'custom') {
    return {
      baseUrl: cfg.customBaseUrl,
      // 磁盘上还泡着占位符 = 真 key 已经没了。直接说清楚，别拿 ******** 去换一个看不懂的 401。
      apiKey: isMaskedSecret(cfg.customApiKey) ? '' : cfg.customApiKey,
      model: cfg.customModel,
      dimensions: cfg.customDimensions || 1024,
    };
  }
  // source === 'hana'
  const pc = getProviderApiConfig(cfg.providerId);
  return { baseUrl: pc.baseUrl, apiKey: pc.apiKey, model: cfg.modelId, dimensions: cfg.dimensions || 1024 };
}

// 自动发现 Hana 已配置的 embedding 模型
// 与 vision/text 一致：只读 models.json（用户主动勾选为「在用」的模型）
// 启发式筛选：id 含 bge/embed，且不是 reranker / 多模态 embedding
export function getAvailableEmbeddingModels() {
  const result = [];
  for (const [pid, models] of Object.entries(modelByProvider)) {
    const embedModels = models.filter(m => {
      const id = (m.id || '').toLowerCase();
      if (id.includes('rerank')) return false;
      if (id.includes('vl-embed') || id.includes('vision-embed') || id.includes('image-embed') || id.includes('audio-embed') || id.includes('video-embed')) return false;
      const isEmbed = id.includes('bge') || id.includes('embed');
      const hasTextInput = (m.input || []).includes('text');
      return isEmbed && hasTextInput;
    });
    if (embedModels.length === 0) continue;
    result.push({
      providerId: pid,
      providerName: pid,
      models: embedModels.map(m => ({ id: m.id, name: m.name || m.id })),
    });
  }
  return result;
}

export async function generateEmbeddings(texts, ctx = null) {
  const { baseUrl, apiKey, model } = resolveEmbeddingApi();
  if (!apiKey || !baseUrl || !model) {
    return { ok: false, error: '未配置 Embedding 模型' };
  }
  const input = Array.isArray(texts) ? texts : [texts];
  try {
    // App 里全局 fetch 不通，得走宿主的受控出口（清单 network 白名单放行对应域名）
    const fetcher = resolveFetcher(ctx);
    const resp = await fetcher(`${baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input }),
      // 宿主给工具执行的 RPC 上限是 30 秒，这里必须留足余量：
      // 超时就直接放弃向量通道，改走标签匹配，不能把整次发图拖成「工具超时」。
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      return { ok: false, error: `Embedding API HTTP ${resp.status}: ${t.substring(0, 200)}` };
    }
    const data = await resp.json();
    // v0.19.5 - 按 API 返回的 index 排序，避免个别实现乱序导致向量错位；d 可能为 null 用可选链
    const embeddings = (data.data || [])
      .slice()
      .sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0))
      .map(d => d?.embedding)
      .filter(v => Array.isArray(v) && v.length > 0 && v.every(n => typeof n === 'number' && Number.isFinite(n)));
    if (embeddings.length === 0) {
      return { ok: false, error: 'Embedding API 返回空向量' };
    }
    if (embeddings.length !== input.length) {
      return { ok: false, error: `Embedding API 返回数量不一致（期望 ${input.length}，实际 ${embeddings.length}）` };
    }
    const dim = embeddings[0].length;
    for (const v of embeddings) {
      if (v.length !== dim) {
        return { ok: false, error: 'Embedding API 返回的向量维度不一致' };
      }
    }
    return { ok: true, data: embeddings };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

export function readVectors() {
  try {
    return JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf-8'));
  } catch {
    return { version: 1, model: '', dimensions: 0, generated_at: '', vectors: {} };
  }
}

export function writeVectors(data) {
  atomicWriteJson(VECTORS_FILE, data);
}

// ════════════════════════════════════════════════════════════════
//  内容分析模型配置
// ════════════════════════════════════════════════════════════════

const TEXT_CFG_DEFAULT = {
  enabled: false, source: 'hana', providerId: '', modelId: '',
  customBaseUrl: '', customApiKey: '', customModel: ''
};

export function readTextConfig() {
  try {
    return { ...TEXT_CFG_DEFAULT, ...JSON.parse(fs.readFileSync(TEXT_CFG_FILE, 'utf-8')) };
  } catch { return { ...TEXT_CFG_DEFAULT }; }
}

export function writeTextConfig(cfg) {
  const clean = { ...cfg, customApiKey: keepSecretOnMask(cfg.customApiKey, readTextConfig().customApiKey) };
  atomicWriteJson(TEXT_CFG_FILE, clean);
}

// ════════════════════════════════════════════════════════════════
//  助手配图频率控制
// ════════════════════════════════════════════════════════════════

function clampFreq(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function normalizeAgentFreqConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  // daily / task 两个字段名沿用老配置（当时叫「日常 / 正事」），现在装的是：
  // daily = 聊天窗口那档，task = Code 窗口那档。
  // 不新增字段、不迁数据：老用户原来填的「正事 20%」正好就是 Code 页的默认期望，改了反而要多一步。
  const defaultDaily = clampFreq(cfg.default_daily ?? cfg.default_freq, 50);
  const defaultTask = clampFreq(cfg.default_task, 20);
  // 独立总闸：旧配置没有这个字段时默认开启；关闭只改变总闸，不改写任何伙伴的频率。
  const globalEnabled = cfg.global_enabled !== false;
  // Code 窗口总闸：false = 代码窗口一张都不发（不注入提示词，模型自己调 express 也拒）。
  // 默认 true，旧配置没这个字段就是跟随各自频率，行为不变。
  const codeEnabled = cfg.code_enabled !== false;
  const normalized = {
    version: 2,
    global_enabled: globalEnabled,
    code_enabled: codeEnabled,
    default_daily: defaultDaily,
    default_task: defaultTask,
    agents: {},
  };

  for (const [id, value] of Object.entries(cfg.agents || {})) {
    if (!id) continue;
    if (typeof value === 'number') {
      normalized.agents[id] = {
        enabled: value !== 0,
        daily: value === 0 ? defaultDaily : clampFreq(value, defaultDaily),
        task: defaultTask,
      };
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const daily = clampFreq(value.daily ?? value.overall, defaultDaily);
    const task = clampFreq(value.task, defaultTask);
    normalized.agents[id] = {
      enabled: typeof value.enabled === 'boolean' ? value.enabled : !(daily === 0 && task === 0),
      daily,
      task,
    };
  }
  return normalized;
}

let agentFreqCache = null;
let agentFreqCacheKey = null;

// routes / extensions / tools 可能各自持有一份模块缓存；用文件指纹发现另一入口刚保存的配置，
// 避免总闸关闭后某个入口还拿着旧值继续自动配图。
function agentFreqFileKey() {
  try {
    const stat = fs.statSync(AGENT_FREQ_FILE);
    return `${stat.mtimeNs ?? stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

export function readAgentFreq() {
  const fileKey = agentFreqFileKey();
  if (agentFreqCache && agentFreqCacheKey === fileKey) return agentFreqCache;
  try {
    const raw = JSON.parse(fs.readFileSync(AGENT_FREQ_FILE, 'utf-8'));
    agentFreqCache = normalizeAgentFreqConfig(raw);
    if (Object.keys(raw?.agents || {}).length === 0) {
      try {
        const blocked = JSON.parse(fs.readFileSync(BLOCKED_FILE, 'utf-8'));
        for (const id of (blocked.blockedIds || [])) {
          if (!agentFreqCache.agents[id]) {
            agentFreqCache.agents[id] = {
              enabled: false,
              daily: agentFreqCache.default_daily,
              task: agentFreqCache.default_task,
            };
          }
        }
      } catch {}
    }
  } catch {
    try {
      const blocked = JSON.parse(fs.readFileSync(BLOCKED_FILE, 'utf-8'));
      const agents = {};
      for (const id of (blocked.blockedIds || [])) agents[id] = { enabled: false, daily: 50, task: 20 };
      agentFreqCache = normalizeAgentFreqConfig({ agents });
    } catch {
      agentFreqCache = normalizeAgentFreqConfig({});
    }
  }
  agentFreqCacheKey = agentFreqFileKey();
  return agentFreqCache;
}

export function writeAgentFreq(config) {
  const normalized = normalizeAgentFreqConfig(config);
  atomicWriteJson(AGENT_FREQ_FILE, normalized);
  agentFreqCache = normalized;
  agentFreqCacheKey = agentFreqFileKey();
  return agentFreqCache;
}

export function isAutoImageEnabled(config = readAgentFreq()) {
  return config?.global_enabled !== false;
}

// Code 窗口总闸：关掉后代码窗口连 express 都不让发。
export function isCodeWindowEnabled(config = readAgentFreq()) {
  return config?.code_enabled !== false;
}

export function getAgentFreqSettings(agentId) {
  const config = readAgentFreq();
  return config.agents[agentId] || {
    enabled: true,
    daily: config.default_daily,
    task: config.default_task,
  };
}

// express 真正发图后标记一次；下一个 context 消耗该标记，避免连续两轮都提示配图。
const agentCooldown = new Set();

export function markAgentStickerCooldown(agentId) {
  if (agentId) agentCooldown.add(agentId);
}

export function consumeAgentStickerCooldown(agentId) {
  if (!agentId || !agentCooldown.has(agentId)) return false;
  agentCooldown.delete(agentId);
  return true;
}

// ── HTML 转义（防止 XSS）──
export function escapeHtml(s) {
  if (!s) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ════════════════════════════════════════════════════════════════
//  偏好与词匹配纯函数（v0.19.5 抽出，供 express / observer / 测试复用）
// ════════════════════════════════════════════════════════════════

// 标签文本清洗：去控制字符/换行/引号/反引号/$（收窄注入面），限制长度（识图结果与 observer 情绪共用）
export function sanitizeTag(raw, maxLen = 30) {
  if (raw === undefined || raw === null) return '';
  let s = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, '')  // 控制字符（已含 \r \n \t）
    .replace(/[`$'"\[\]{}]/g, '')        // v0.19.5 - 模板字符串与引号注入面
    .trim();
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

// 按情绪过滤某位助手自己的偏好映射（不串号：只收本助手的 mappings）
// v0.25.0 - 新增 dislikes：不喜欢累计次数（多轮不喜欢 → 频率衰减），跨映射同图次数相加
export function collectPrefsForEmotion(mappings, emotion) {
  const result = { preferred: [], vetoed: [], dislikes: {} };
  // v0.19.5 - 空情绪直接返回，避免 ctxEmotion.includes('') 恒真收集全部
  if (!emotion) return result;
  for (const m of (mappings || [])) {
    const ctxEmotion = m?.context?.emotion;
    if (ctxEmotion && (emotion.includes(ctxEmotion) || ctxEmotion.includes(emotion))) {
      result.preferred = result.preferred.concat(m.preferred_ids || []);
      result.vetoed = result.vetoed.concat(m.vetoed_ids || []);
      const dc = m.dislike_counts || {};
      for (const [id, count] of Object.entries(dc)) {
        if (count > 0) result.dislikes[id] = (result.dislikes[id] || 0) + count;
      }
    }
  }
  return result;
}

// v0.25.0 - 偏好对选图的分数加成（纯函数，标签通道与向量补充通道共用）
//   preferred +10（想多见）
//   vetoed   -20（历史硬拉黑，用户明确说过不喜欢的，保持强排除）
//   dislikes -5 × min(count, 5)（累计不喜欢四级梯度：1 次轻降频、2 次明显降频、3 次基本不出现、5 次以上彻底出局）
// v0.33.53 - contextFits 是“这次很应景”的独立正反馈，只给当前情绪/场景轻量加成，不能替代 preferred。
export function prefsScoreBonus(stickerId, prefs) {
  const p = prefs || {};
  let bonus = 0;
  if ((p.preferred || []).includes(stickerId)) bonus += 10;
  if ((p.vetoed || []).includes(stickerId)) bonus -= 20;
  const dc = (p.dislikes || {})[stickerId] || 0;
  // 2026-12-13：我标过「到位」但她说不好时，以她为准（她真的在看看图，我看不到图），
  // 只让扣分“稍轻一点”。两个系数差得刻意：
  //   · 场景不应景是单次印象，打 0.8；
  //   · 整图不喜欢是她反复否定的累积，只打 0.9 —— 一次自评不该把累积结论抵消掉太多。
  const lenient = (p.agentBoosts || {})[stickerId] > 0;
  if (dc > 0) bonus -= Math.min(dc, 5) * 5 * (lenient ? 0.9 : 1);
  const contextFit = (p.contextFits || {})[stickerId] || 0;
  if (contextFit > 0) bonus += Math.min(Number(contextFit) || 0, 3);
  // v0.7.7 - 场景负向（用户点「这次不应景」）：只在当前情绪这一栏里扣，不动整图账。
  // -3 × min(count, 2)：一次轻推、两次明显靠后，但不至于像 dislike 那样彻底出局。
  const contextMisfit = (p.contextMisfits || {})[stickerId] || 0;
  if (contextMisfit > 0) bonus -= Math.min(Number(contextMisfit) || 0, 2) * 3 * (lenient ? 0.8 : 1);
  // v0.34.57 - 伙伴自评「跑偏」降权：早期只降不升，权重比用户的喜欢/不喜欢轻一档。
  // 2026-12-13 - 双向打分（按用户要求）：同一张图以最近一次自评的方向为准：
  //   ① 她说「应景」过的图，我标的「跑偏」只罚一半 —— 结果优先。
  //   ② 加分分两档：我单边标「到位」轻加（+1），她也说应景就重加（+3）。
  //   ③ 她明确说「不应景」时，单边自评不给分 —— 结果压过意图。
  const agentFit = (p.agentFits || {})[stickerId] || 0;
  if (agentFit > 0) {
    const halved = contextFit > 0 ? 0.5 : 1;
    bonus -= Math.min(Number(agentFit) || 0, AGENT_FIT_MAX_COUNT) * AGENT_FIT_STEP * halved;
  }
  const agentBoost = (p.agentBoosts || {})[stickerId] || 0;
  // 她说过不好的（不喜欢 / 不应景），我的自评一律不给正分：
  // 她真的在看图，我看不到图的像素，这种时候以她为准。
  if (agentBoost > 0 && contextMisfit <= 0 && dc <= 0) {
    const n = Math.min(Number(agentBoost) || 0, 2);
    bonus += contextFit > 0 ? n * 3 : n * 1;
  }
  return bonus;
}

// 问候词匹配：中文/日文词用包含判断，纯英文字母词用词边界（避免 this/while/something 误判 hi）
export function matchRitualWord(text, word) {
  if (/^[a-z]+$/.test(word)) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`).test(text);
  }
  return text === word || text.includes(word);
}

// v0.33.73 - 文本分析模型调用是否值得重试（宿主输出契约：模型只吐思考无正文时报「模型未回复正文」，
// 思考被宿主剥掉、插件拿不到；这是概率性失败，重试一次大概率拿到正文。超时同理）。
// 只对这类临时性错误重试；模型不存在、鉴权失败、格式错等确定性错误直接失败，不浪费一次调用。
export function isRetriableTextCallError(err) {
  const msg = typeof err === 'string' ? err : (err && err.message ? err.message : String(err || ''));
  return /未回复正文|仅思考|空正文|timeout|aborted|超时|abort/i.test(msg);
}
