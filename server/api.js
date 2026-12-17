// 表情包插件 - API 路由
// 提供：列表 / 图片 / 上传 / 修改 / 删除 / 识图自动打标 / 模型配置
// v0.17.4-share: 公共函数统一从 lib/shared.js 导入，消除代码重复
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  STICKERS_DIR, DATA_DIR, PREFERENCES_FILE, BLOCKED_FILE,
  HANA_HOME, MIME_MAP,
  readMeta, writeMeta, enqueueStickerDataWrite, genId, writeNewStickerFile,
  readVisionConfig, writeVisionConfig, getProviderApiConfig,
  getAvailableVisionModels, getAvailableTextModels,
  callCodexVision, tagImage,
  readEmbeddingConfig, writeEmbeddingConfig, resolveEmbeddingApi,
  generateEmbeddings, readVectors, writeVectors,
  readTextConfig, writeTextConfig,
  isRetriableTextCallError,
  readAgentFreq as readAgentFreqConfig, writeAgentFreq as writeAgentFreqConfig,
  isAutoImageEnabled, getAgentFreqSettings,
  json, atomicWriteJson,
  resolveAgentId,
} from '../lib/shared.js';
import { isHostStickerId, readHostStickerBytes } from '../lib/host-packs.js';
import { upsertTeachingSample, removeTeachingSample } from '../lib/teaching.js';
import { hasAdoptedUsage, scoreUsageMeaning } from '../lib/sticker-usage.js';
import {
  GROUPS_FILE_NAME,
  MAX_GROUPS,
  readGroupStore,
  isGroupStoreReadable,
  getGroupStoreError,
  writeGroupStore,
  groupStorePath,
  nameMigrationStorePath,
  createGroup,
  renameGroup,
  updateGroupRecognition,
  deleteGroup,
  mergeGroupStores,
  normalizeGroupStore,
  buildRecognitionGroupHints,
  suggestGroupsForTags,
  readNameMigrationStore,
  normalizeNameMigrationStore,
  isNameMigrationStoreReadable,
  getNameMigrationStoreError,
  createNameMigrationRecord,
  planGroupNameMigration,
  applyNameMigration,
  MAX_NAME_MIGRATIONS,
  MAX_NAME_MIGRATION_ITEMS,
  getStickerGroupIds,
  getAgentGroupConfig,
  getKnownGroupIds,
  getGroupPreferenceBonus,
  filterStickersForAgent,
  normalizeGroupIds,
  normalizeStickerGroupMemberships,
  updateStickerGroupMembership,
  applyGroupNaming,
  planGroupNaming,
  renameGroupNaming,
  revertGroupNaming,
  clearGroupNaming,
} from '../lib/sticker-groups.js';
import { extractStickerArchive, hasImageSignature, detectImageFormat } from '../lib/zip-images.js';
import {
  exportStickerArchive,
  buildMigrationPayload,
  resolveExportDataKeys,
  normalizeTransferMetadata,
  normalizeMigrationPayload,
  buildAgentMapping,
  remapMigrationData,
  findTransferMetadata,
  planStickerIdMapping,
  readAgentCatalog,
  hashBuffer,
  validateTransferManifest,
  EXPORT_CONFIG_FILE_NAME,
  writeLastExportDir,
} from '../lib/sticker-transfer.js';
// v0.34.35 - 图片内容指纹：导入时按图内容查重，重复图不入库也不进识图任务
import {
  syncFingerprintIndex,
  findDuplicateSticker,
  registerFingerprint,
  unregisterFingerprint,
  flushFingerprintIndex,
  fingerprintPairs,
} from '../lib/image-fingerprints.js';
// v0.34.37 - 批量识图：结果落盘规则与批量配置
import {
  readBatchConfig, writeBatchConfig, applyItemsToMeta,
} from '../lib/batch-apply.js';
import { registerBatchTasksRoutes } from './_batch-tasks.js';
import { safeStickerPath } from '../lib/ball-core.js';
// v0.8.0 - 改完语义描述就重建这张图的向量；场合锁的归一化与写入同源
import { rebuildStickerVector } from '../lib/sticker-vectors.js';
import { occasionSet, fillInferredOccasion, inferOccasions } from '../lib/occasion-gate.js';
import { appendBoundedLog } from '../lib/log-trim.js';
import { isCodexVisionProvider } from '../lib/vision-codex.js';
import { applyPreferenceFeedback, mutatePreferences, snapshotMapping, ensureUser } from '../lib/feedback.js';
import { removeStickerExposure } from '../lib/exposure.js';
import { syncInputButton, isInputButtonSyncPending, resolveInputButtonSwitches } from '../lib/input-button.js';
import { mergeDisplayConfig, displayConfigSwitchesDiffer } from '../lib/display-config-merge.js';

// 输入栏按钮显隐的最近一次同步结果。
// 保存接口改成「先回包、同步放后台」以后，页面要能问出同步到底成没成，
// 所以结果存在这里，由 GET /api/display-config 一并带出去。
let latestInputButtonSync = { ok: false, synced: 0, failed: 0, total: 0, reason: 'not-run', seq: 0 };
// 请求序号：两个保存请求交叠时，只有最后一次的结果算数。
// 没有它的话，旧的后台任务会在晚一步时把新结果盖掉，界面就会显示上一次的旧状态。
let inputButtonSyncSeq = 0;
import { removeStickerContextFeedback, readContextFeedback, removeContextFitEntry, applyContextFit, applyContextMisfit, readContextMisfits, removeContextMisfitEntry } from '../lib/context-feedback.js';
import { readAgentFitNotes, listAgentFitNotes, removeAgentFitEntry, removeStickerAgentFitNotes } from '../lib/agent-fit-notes.js';
import { removeStickerRecentMatches } from '../lib/recent-match.js';
import {
  startBall, stopBall, getBallState, checkBallDeps, readBallConfig, setBallPinned,
  getRecentBallMatch, submitBallFeedback, consumeBallDismissed,
  applyBallFeedbackEffects, feedbackMessage,
} from '../lib/ball.js';
import { readMessageCard, readMessageCardChat, saveMessageCardChat, setMessageCardFeedback, nextCardFeedbackState } from '../lib/ball-message-card.js';
// v0.1.30 - 「默认跟随当前模型」：读这位伙伴当前在用的对话模型
import { readAgentChatModel } from '../lib/agent-model.js';
import { callConfiguredTextModel, extractTextResponse } from '../lib/text-model.js';
import { analyzeConversation } from '../lib/text-analysis.js';
import { hostModelReady, callHostModel } from '../lib/model-host.js';
import { resolveFetcher } from '../lib/net.js';
import { readHiddenAgents, hideAgent, unhideAgent, filterHiddenAgents } from '../lib/hidden-agents.js';
import { listHostAgents, refreshHostAgents } from '../lib/agent-name.js';
// v0.1.46：下列几处导出/导入映射要用伙伴名单，宿主名单优先。
//   扫目录版（readAgentCatalog）在 App 子进程里必然读不到，静默返回 []，
//   导出的包就少了伙伴名、导入时的伙伴映射也全靠 id 猜。
function transferAgentCatalog() {
  const fromHost = listHostAgents();
  return fromHost.length ? fromHost : readAgentCatalog(path.join(HANA_HOME, 'agents'));
}
import { readSafeJevConfig, writeJevConfig, testJevConfig, evaluateJev } from '../lib/jev.js';
import { readJevShadowLog } from '../lib/jev-shadow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPORT_CONFIG_FILE = path.join(DATA_DIR, EXPORT_CONFIG_FILE_NAME);

function nextStickerId(meta) {
  let max = 0;
  for (const sticker of meta) {
    const value = parseInt(String(sticker.id || '').replace(/^stk_/, '').replace(/^sticker_/, ''), 10);
    if (!Number.isNaN(value) && value > max) max = value;
  }
  return 'stk_' + String(max + 1).padStart(3, '0');
}

function splitTags(value) {
  return value ? String(value).split(',').map(item => item.trim()).filter(Boolean) : [];
}

function normalizeEntryTags(fields) {
  const source = fields?.tags && typeof fields.tags === 'object' && !Array.isArray(fields.tags)
    ? fields.tags
    : fields || {};
  const values = (value) => Array.isArray(value)
    ? value.map((item) => String(item || '').trim()).filter(Boolean)
    : splitTags(value);
  const tags = {
    emotion: values(source.emotion),
    scene: values(source.scene),
    keywords: values(source.keywords),
  };
  const atmosphere = values(source.atmosphere);
  if (atmosphere.length > 0) tags.atmosphere = atmosphere;
  return tags;
}

function buildStickerEntry(id, destFile, sourceName, fields = {}) {
  const ext = sourceName.split('.').pop();
  const description = fields.description || fields.name || sourceName.slice(0, -(ext.length + 1));
  const entry = {
    id,
    file: destFile,
    description,
    tags: normalizeEntryTags(fields),
    added_at: new Date().toISOString(),
  };
  if (fields.name) entry.name = String(fields.name);
  if (fields.semantic_description) entry.semantic_description = String(fields.semantic_description);
  if (fields.added_at && Number.isFinite(Date.parse(String(fields.added_at)))) entry.added_at = String(fields.added_at);
  if (fields.tagged_at && Number.isFinite(Date.parse(String(fields.tagged_at)))) entry.tagged_at = String(fields.tagged_at);
  const groupIds = normalizeGroupIds(fields.groupIds);
  if (groupIds.length) entry.groupIds = groupIds;
  // v0.8.1 - 上传/导入没有识图 occasion，用标签 + 画面文字徽底推一次
  fillInferredOccasion(entry);
  return entry;
}

function writeImportedStickerFile(destPath, data, writtenFiles) {
  writeNewStickerFile(destPath, data);
  // 只有本轮已成功创建的文件才进入事务回滚清单。
  writtenFiles.push(destPath);
}

function normalizeOutputDir(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.includes(String.fromCharCode(0))) return null;
  if (!path.isAbsolute(raw) && !path.win32.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

function exportStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function chooseExportPath(directory, date = new Date()) {
  const base = `表情包_${exportStamp(date)}`;
  let candidate = path.join(directory, `${base}.zip`);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${base}_${index}.zip`);
    index += 1;
  }
  return candidate;
}

function readJsonFile(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function mergeAgentScopedData(current, incoming, field) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  const next = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {};
  return {
    ...base,
    ...next,
    [field]: {
      ...(base[field] && typeof base[field] === 'object' && !Array.isArray(base[field]) ? base[field] : {}),
      ...(next[field] && typeof next[field] === 'object' && !Array.isArray(next[field]) ? next[field] : {}),
    },
  };
}

function mergeMigrationData(key, incoming) {
  const fileMap = {
    preferences: 'preferences.json',
    teaching: 'teaching-samples.json',
    contextFeedback: 'context-feedback.json',
    agentFitNotes: 'agent-fit-notes.json',
    exposure: 'exposure-stats.json',
    agentFreq: 'agent-freq.json',
    displayConfig: 'display-config.json',
    ballConfig: 'ball-config.json',
    stickerGroups: GROUPS_FILE_NAME,
  };
  const fileName = fileMap[key];
  if (!fileName) return null;
  const filePath = path.join(DATA_DIR, fileName);
  const current = readJsonFile(filePath, null);
  if (key === 'preferences') {
    return mergeAgentScopedData(current, incoming, 'users');
  }
  if (key === 'contextFeedback' || key === 'exposure') {
    return mergeAgentScopedData(current, incoming, 'byAgent');
  }
  if (key === 'agentFitNotes') {
    return mergeAgentScopedData(current, { ...(incoming || {}), version: 1 }, 'byAgent');
  }
  if (key === 'teaching') {
    return {
      ...(current && typeof current === 'object' ? current : {}),
      ...(incoming && typeof incoming === 'object' ? incoming : {}),
      version: 1,
      // imported teaching samples intentionally have no vector; target model rebuilds them.
      samples: {
        ...(current?.samples && typeof current.samples === 'object' ? current.samples : {}),
        ...(incoming?.samples && typeof incoming.samples === 'object' ? incoming.samples : {}),
      },
    };
  }
  if (key === 'agentFreq') {
    const merged = mergeAgentScopedData(current, incoming, 'agents');
    // 本机已经主动关闭总闸时，导入旧备份/其他环境不能悄悄把它重新打开；
    // 其他频率字段仍按迁移包合并，用户之后可以在主页明确开启。
    if (current?.global_enabled === false) merged.global_enabled = false;
    return merged;
  }
  if (key === 'stickerGroups') return normalizeGroupStore(incoming);
  if (key === 'displayConfig') {
    // 显示/纸飞机配置是全局资产，迁移包作为来源机的快照覆盖大部分字段；
    // 但本机亲手拨过的两个总闸（输入栏表情按钮、伙伴配图自评）不随包走，
    // 整份覆盖会把它们静默重置回默认值。见 lib/display-config-merge.js。
    return mergeDisplayConfig(current, incoming);
  }
  // 模板、画像、修正反馈等其余全局资产，迁移包作为来源机的完整快照覆盖当前值。
  return incoming;
}

function commitJsonTransaction(updates) {
  const originals = new Map();
  for (const update of updates) {
    if (!update?.filePath || originals.has(update.filePath)) continue;
    try { originals.set(update.filePath, fs.readFileSync(update.filePath)); }
    catch { originals.set(update.filePath, null); }
  }
  try {
    for (const update of updates) {
      if (!update?.filePath) continue;
      atomicWriteJson(update.filePath, update.value);
    }
    return { ok: true };
  } catch (error) {
    // 失败时尽力恢复本轮涉及的每个文件；恢复失败也不能吞掉原始错误。
    for (const [filePath, original] of originals) {
      try {
        if (original === null) fs.unlinkSync(filePath);
        else {
          fs.mkdirSync(path.dirname(filePath), { recursive: true });
          fs.writeFileSync(filePath, original);
        }
      } catch {}
    }
    return { ok: false, error };
  }
}

function dedupeReportItems(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function queueTeachingVectorRebuild(samples) {
  const list = Object.entries(samples || {});
  if (!list.length) return 0;
  const cfg = readEmbeddingConfig();
  const api = resolveEmbeddingApi(cfg);
  if (!api?.baseUrl || !api?.model) return 0;
  // 迁移响应不等待模型请求；目标环境用当前 embedding 配置逐条重建，失败不影响已迁移的文字资料。
  setImmediate(async () => {
    for (const [stickerId, sample] of list) {
      try {
        await upsertTeachingSample(stickerId, {
          description: sample.description || '',
          keywords: sample.keywords || [],
          semanticDescription: sample.semanticDescription || '',
        });
      } catch {}
    }
  });
  return list.length;
}

function runFolderPicker(ps1, initialDir) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let output = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(String(value || '').trim());
    };

    let child;
    try {
      child = spawn(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', ps1, '-InitialDir', initialDir],
        { windowsHide: true },
      );
    } catch {
      finish('');
      return;
    }
    child.stdout.on('data', (data) => { output += String(data); });
    child.on('error', () => finish(''));
    child.on('close', () => finish(output));
    // 用户可能暂时不操作；5 分钟后结束子进程，避免请求永久挂起。
    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish('');
    }, 300000);
    timer.unref?.();
  });
}

export default async function registerRoutes(app, ctx) {
  ctx?.log?.info?.('[biaoqingbao] API 路由已注册');

  // 全局兜底：路由里没接住的异常，Hono 默认回一段纯文本 500，
  // 前端拿去当 JSON 解析，就变成「Unexpected token 'I', "Internal S"...」这种看不懂的报错。
  // 统一改成结构化 JSON，把真实原因带出去，页面才能说人话。
  app.onError((error) => {
    const message = error?.message || String(error);
    try {
      ctx?.log?.warn?.(`[biaoqingbao] 路由异常: ${message}`);
    } catch {}
    return new Response(JSON.stringify({ ok: false, error: message }), {
      status: error?.code === 'STICKER_META_UNREADABLE' ? 500 : 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  });

  // v0.25.1/v0.34.22 - API 的图库写操作与工具、纸飞机共用 shared 层队列，
  // 不能只在上传路由内部串行，否则跨入口读改写仍会丢元数据或分组关系。
  function enqueueUploadWrite(task) {
    return enqueueStickerDataWrite(task);
  }

  function groupStoreErrorResponse(store) {
    if (isGroupStoreReadable(store)) return null;
    return json({
      ok: false,
      error: '分组配置文件损坏或无法读取，请先恢复 sticker-groups.json 后重试',
      detail: getGroupStoreError(store),
    }, 500);
  }

  function recognitionContext() {
    const store = readGroupStore();
    return {
      store,
      recognitionHints: isGroupStoreReadable(store) ? buildRecognitionGroupHints(store) : '',
    };
  }

  function attachRecognitionGroupSuggestions(result, store) {
    if (!result?.ok || !result.data) return result;
    result.data.group_suggestions = suggestGroupsForTags(result.data, store);
    return result;
  }

  // ═══ 自定义分组：图库、伙伴白名单与偏爱 ═══
  app.get('/api/groups', async (c) => {
    // 读取时顺手规范化旧别名/失效引用，但必须和上传、分组写入共用队列，避免把并发新图覆盖掉。
    return await enqueueUploadWrite(async () => {
      const store = readGroupStore();
      const storeError = groupStoreErrorResponse(store);
      if (storeError) return storeError;
      const meta = readMeta();
      const cleaned = normalizeStickerGroupMemberships(meta, store);
      if (cleaned.changed > 0) {
        try { writeMeta(meta); } catch {}
      }
      const knownGroupIds = new Set(store.groups.map((group) => group.id));
      const counts = new Map(store.groups.map((group) => [group.id, 0]));
      let ungroupedCount = 0;
      for (const sticker of meta) {
        const groupIds = getStickerGroupIds(sticker, knownGroupIds);
        if (groupIds.length === 0) ungroupedCount += 1;
        for (const groupId of groupIds) counts.set(groupId, (counts.get(groupId) || 0) + 1);
      }
      const migrationStore = readNameMigrationStore();
      const activeMigration = isNameMigrationStoreReadable(migrationStore)
        ? migrationStore.migrations.find((item) => item.status === 'active') || null
        : null;
      return json({
        ok: true,
        data: {
          version: store.version,
          groups: store.groups.map((group) => ({ ...group, stickerCount: counts.get(group.id) || 0 })),
          agents: store.agents,
          ungroupedCount,
          lastNameMigration: activeMigration ? {
            id: activeMigration.id,
            groupId: activeMigration.groupId,
            fromName: activeMigration.fromName,
            toName: activeMigration.toName,
            count: activeMigration.changes.length,
            created_at: activeMigration.created_at,
          } : null,
        },
      });
    });
  });

  app.post('/api/groups', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const action = String(body?.action || '').trim();
    return await enqueueUploadWrite(async () => {
      if (action === 'undo-name-migration') {
        const migrationStore = readNameMigrationStore();
        if (!isNameMigrationStoreReadable(migrationStore)) {
          return json({ ok: false, error: '批量改名撤销记录损坏，请先恢复相关数据文件', detail: getNameMigrationStoreError(migrationStore) }, 500);
        }
        const migrationId = String(body?.migrationId || '').trim();
        const record = migrationStore.migrations.find((item) => item.id === migrationId && item.status === 'active');
        if (!record) return json({ ok: false, error: '找不到可撤销的批量改名记录，可能已经撤销或已过期' }, 404);
        const meta = readMeta();
        const undone = applyNameMigration(meta, record, 'reverse');
        record.status = 'undone';
        record.undone_at = new Date().toISOString();
        const committed = commitJsonTransaction([
          { filePath: path.join(DATA_DIR, 'stickers.json'), value: meta },
          { filePath: nameMigrationStorePath(), value: normalizeNameMigrationStore(migrationStore) },
        ]);
        if (!committed.ok) return json({ ok: false, error: committed.error?.message || '撤销批量改名失败' }, 500);
        return json({
          ok: true,
          data: { restored: undone.updated, skipped: undone.skipped, migrationId },
          message: `已撤销批量改名，恢复 ${undone.updated} 张${undone.skipped ? `，跳过 ${undone.skipped} 张已被改动的图片` : ''}`,
        });
      }

      const current = readGroupStore();
      const storeError = groupStoreErrorResponse(current);
      if (storeError) return storeError;
      let result;
      let migrationRecord = null;
      let migrationPlan = { changes: [], count: 0 };
      let migrationMeta = null;
      let migrationStore = null;
      let previousName = '';
      let namingMeta = null;
      let namingUpdated = 0;
      let namingSkipped = 0;
      let namingAffectedIds = [];
      if (action === 'create') {
        const aliases = body.recognitionAliases ?? body.recognition_aliases ?? body.aliases ?? [];
        result = createGroup(current, body.name, {
          recognitionAliases: aliases,
          recognitionEnabled: body.recognitionEnabled === true,
        });
      } else if (action === 'rename') {
        const beforeGroup = current.groups.find((group) => group.id === String(body.groupId || '').trim());
        previousName = beforeGroup?.name || '';
        const namingEnabledBefore = beforeGroup?.namingEnabled === true;
        result = renameGroup(current, body.groupId, body.name);
        if (result.ok && namingEnabledBefore && previousName && previousName !== result.group.name) {
          // 开了冠名的分组改名：组内图片描述里的名字前缀跟着换成新名字。
          namingMeta = readMeta();
          const renamed = renameGroupNaming(namingMeta, result.group.id, result.group.name);
          namingUpdated = renamed.updated;
          namingAffectedIds = renamed.changedIds;
          if (namingUpdated === 0) namingMeta = null;
        } else if (result.ok && body.migrateNames === true && previousName && previousName !== result.group.name) {
          migrationMeta = readMeta();
          migrationPlan = planGroupNameMigration(migrationMeta, body.groupId, previousName, result.group.name, current);
          if (migrationPlan.count > MAX_NAME_MIGRATION_ITEMS) {
            return json({ ok: false, error: `本次精确匹配到 ${migrationPlan.count} 张图片，超过单次撤销记录上限 ${MAX_NAME_MIGRATION_ITEMS} 张，请先分批整理` }, 400);
          }
          if (migrationPlan.count > 0) {
            migrationStore = readNameMigrationStore();
            if (!isNameMigrationStoreReadable(migrationStore)) {
              return json({ ok: false, error: '批量改名前无法读取撤销记录，请先恢复相关数据文件', detail: getNameMigrationStoreError(migrationStore) }, 500);
            }
            migrationRecord = createNameMigrationRecord({
              groupId: body.groupId,
              fromName: previousName,
              toName: result.group.name,
              changes: migrationPlan.changes,
            });
            if (!migrationRecord) return json({ ok: false, error: '无法建立批量改名撤销记录' }, 500);
            applyNameMigration(migrationMeta, migrationRecord, 'forward');
            migrationStore.migrations = [migrationRecord, ...migrationStore.migrations]
              .slice(0, MAX_NAME_MIGRATIONS);
          }
        }
      } else if (action === 'set-naming') {
        const targetGroup = current.groups.find((group) => group.id === String(body.groupId || '').trim());
        if (!targetGroup) return json({ ok: false, error: '分组不存在' }, 400);
        const wantNaming = body.enabled === true;
        result = renameGroup(current, body.groupId, targetGroup.name, { namingEnabled: wantNaming });
        if (result.ok) {
          namingMeta = readMeta();
          if (wantNaming) {
            const plan = planGroupNaming(namingMeta, result.store, result.group.id);
            namingSkipped = plan.conflict;
            const applied = applyGroupNaming(namingMeta, result.store, result.group.id, result.group.name);
            namingUpdated = applied.updated;
            namingAffectedIds = applied.changedIds;
          } else {
            const reverted = revertGroupNaming(namingMeta, result.group.id);
            namingUpdated = reverted.updated;
            namingAffectedIds = reverted.changedIds;
          }
          if (namingUpdated === 0) namingMeta = null;
        }
      } else if (action === 'update-recognition') {
        const aliases = body.recognitionAliases ?? body.recognition_aliases ?? body.aliases;
        result = updateGroupRecognition(current, body.groupId, {
          recognitionAliases: aliases,
          recognitionEnabled: typeof body.recognitionEnabled === 'boolean' ? body.recognitionEnabled : undefined,
        });
      } else if (action === 'delete') {
        result = deleteGroup(current, body.groupId);
      } else return json({ ok: false, error: '未知分组操作' }, 400);
      if (!result.ok) return json(result, 400);

      const updates = [{ filePath: groupStorePath(), value: result.store }];
      if (action === 'delete') {
        const oldGroupIds = new Set(current.groups.map((group) => group.id));
        const meta = readMeta();
        let changed = false;
        for (const sticker of meta) {
          const before = getStickerGroupIds(sticker, oldGroupIds);
          const next = before.filter((groupId) => groupId !== result.groupId);
          if (next.length === before.length) continue;
          changed = true;
          if (next.length) {
            sticker.groupIds = next;
            delete sticker.group_ids;
          } else {
            delete sticker.groupIds;
            delete sticker.group_ids;
          }
        }
        const namingCleared = clearGroupNaming(meta, result.groupId);
        if (namingCleared.updated > 0) changed = true;
        if (changed) updates.push({ filePath: path.join(DATA_DIR, 'stickers.json'), value: meta });
      }
      if (namingMeta) {
        updates.push({ filePath: path.join(DATA_DIR, 'stickers.json'), value: namingMeta });
      }
      if (migrationRecord && migrationMeta && migrationStore) {
        updates.push({ filePath: path.join(DATA_DIR, 'stickers.json'), value: migrationMeta });
        updates.push({ filePath: nameMigrationStorePath(), value: normalizeNameMigrationStore(migrationStore) });
      }
      const committed = commitJsonTransaction(updates);
      if (!committed.ok) return json({ ok: false, error: committed.error?.message || '分组保存失败' }, 500);
      if (namingAffectedIds.length && namingMeta) {
        // 冠名/还原改了图片描述，顺手把识图教学样本同步过去（异步，不阻塞响应）。
        const byId = new Map(namingMeta.map((sticker) => [String(sticker?.id || ''), sticker]));
        for (const id of namingAffectedIds) {
          const sticker = byId.get(String(id));
          if (!sticker) continue;
          upsertTeachingSample(id, {
            description: sticker.description || '',
            keywords: Array.isArray(sticker.tags?.keywords) ? sticker.tags.keywords : [],
            semanticDescription: sticker.semantic_description || '',
          }).catch(() => {});
        }
      }
      const message = action === 'create'
        ? '分组已创建'
        : action === 'rename'
          ? (namingUpdated > 0
            ? `分组已重命名，并同步更新了 ${namingUpdated} 张图片的描述`
            : (migrationRecord ? `分组已重命名，并同步改了 ${migrationRecord.changes.length} 张图片的描述` : '分组已重命名'))
          : action === 'set-naming'
            ? (body.enabled === true
              ? (namingSkipped > 0
                ? `已让 AI 记住「${result.group?.name || ''}」，改了 ${namingUpdated} 张；另有 ${namingSkipped} 张已被其他分组冠名，未改动`
                : `已让 AI 记住「${result.group?.name || ''}」，改了 ${namingUpdated} 张图片`)
              : `已关闭冠名，${namingUpdated} 张图片的描述已还原`)
            : action === 'update-recognition'
              ? '识图设置已保存'
              : '分组已删除，图片归属已清理';
      return json({
        ok: true,
        data: result.store,
        group: result.group || null,
        naming: action === 'set-naming'
          ? { enabled: body.enabled === true, updated: namingUpdated, skipped: namingSkipped }
          : null,
        migration: migrationRecord ? {
          id: migrationRecord.id,
          fromName: migrationRecord.fromName,
          toName: migrationRecord.toName,
          count: migrationRecord.changes.length,
        } : (action === 'rename' && body.migrateNames === true ? {
          id: null,
          fromName: previousName,
          toName: result.group?.name || '',
          count: migrationPlan.count,
        } : null),
        message,
      });
    });
  });

  app.post('/api/groups/membership', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const stickerIds = Array.isArray(body?.stickerIds) ? body.stickerIds : [];
    const addGroupIds = Array.isArray(body?.addGroupIds) ? body.addGroupIds : [];
    const removeGroupIds = Array.isArray(body?.removeGroupIds) ? body.removeGroupIds : [];
    if (stickerIds.length === 0 || stickerIds.length > 1000) return json({ ok: false, error: '图片数量必须在 1 到 1000 张之间' }, 400);
    return await enqueueUploadWrite(async () => {
      const store = readGroupStore();
      const storeError = groupStoreErrorResponse(store);
      if (storeError) return storeError;
      const known = new Set(store.groups.map((group) => group.id));
      const requestedGroups = [...new Set([...addGroupIds, ...removeGroupIds].map((id) => String(id || '').trim()).filter(Boolean))];
      if (requestedGroups.some((id) => !known.has(id))) return json({ ok: false, error: '包含不存在的分组，请刷新后重试' }, 400);
      const meta = readMeta();
      const result = updateStickerGroupMembership(meta, stickerIds, { addGroupIds, removeGroupIds }, store);
      if (result.ok === false) return json({ ok: false, error: result.error }, 400);
      let namingReverted = 0;
      if (result.updated > 0 && removeGroupIds.length) {
        // 图片被移出分组后，如果它本来被这个组冠名，冠名也一并撤掉，
        // 避免描述里挂着一个已经不属于它的名字。
        const targetIds = new Set(stickerIds.map((id) => String(id || '').trim()));
        const removing = new Set(removeGroupIds.map((id) => String(id || '').trim()));
        for (const sticker of meta) {
          if (!targetIds.has(String(sticker?.id || ''))) continue;
          const owner = String(sticker.namingGroupId || sticker.naming_group_id || '').trim();
          if (!owner || !removing.has(owner)) continue;
          if (getStickerGroupIds(sticker, known).includes(owner)) continue;
          namingReverted += revertGroupNaming([sticker], owner).updated;
        }
      }
      if (result.updated > 0 || namingReverted > 0) writeMeta(meta);
      return json({ ok: true, updated: result.updated, message: `已更新 ${result.updated} 张图片的分组` });
    });
  });

  app.get('/api/agent-groups', (c) => {
    const store = readGroupStore();
    const storeError = groupStoreErrorResponse(store);
    if (storeError) return storeError;
    return json({ ok: true, data: store });
  });

  app.post('/api/agent-groups', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (!body || typeof body.agents !== 'object' || Array.isArray(body.agents)) {
      return json({ ok: false, error: '伙伴分组配置格式不正确' }, 400);
    }
    if (readAgentFreqConfig().global_enabled === false) {
      return json({ ok: false, error: '自动配图已关闭，请先重新开启后再调整伙伴配图设置' }, 409);
    }
    return await enqueueUploadWrite(async () => {
      if (readAgentFreqConfig().global_enabled === false) {
        return json({ ok: false, error: '自动配图已关闭，请先重新开启后再调整伙伴配图设置' }, 409);
      }
      const current = readGroupStore();
      const groupStoreError = groupStoreErrorResponse(current);
      if (groupStoreError) return groupStoreError;
      // 该接口由伙伴配置页提交整张清单，采用全量替换；已隐藏/删除的伙伴不能靠旧配置继续留在白名单里。
      const submittedAgents = Object.fromEntries(Object.entries(body.agents).slice(0, 500));
      const next = normalizeGroupStore({ ...current, agents: submittedAgents });
      const committed = commitJsonTransaction([{ filePath: groupStorePath(), value: next }]);
      if (!committed.ok) return json({ ok: false, error: committed.error?.message || '伙伴分组保存失败' }, 500);
      return json({ ok: true, data: next, message: '伙伴分组设置已保存' });
    });
  });

  // ── 导出目录选择：由后端弹 Windows 原生 FolderBrowserDialog ──
  // 页面本身只能回显路径；选择成功后不立即写配置，真正导出时才记住最近目录。
  app.post('/api/export/pick-folder', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const initial = String(body.initial ?? '').trim();
    if (initial.length > 1024 || initial.includes(String.fromCharCode(0))) {
      return json({ ok: false, error: '初始路径无效' }, 400);
    }

    const ps1 = path.join(__dirname, '..', 'lib', 'pick-folder.ps1');
    if (!fs.existsSync(ps1)) {
      return json({ ok: false, error: '缺少文件夹选择脚本' }, 500);
    }

    const picked = await runFolderPicker(ps1, initial);
    if (!picked) return json({ ok: false, error: '没有选择文件夹' });

    const outputDir = normalizeOutputDir(picked);
    if (!outputDir) return json({ ok: false, error: '选择的路径无效' }, 400);
    let stat = null;
    try { stat = fs.statSync(outputDir); } catch {}
    if (!stat || !stat.isDirectory()) {
      return json({ ok: false, error: '选择的路径无效' }, 400);
    }
    return json({ ok: true, data: { directory: outputDir } });
  });

  // ═══ GET /api/list — 列表（可按情绪筛选） ═══
  app.get('/api/list', (c) => {
    const emotion = c.req.query('emotion') || '';
    const id = c.req.query('id') || '';
    const meta = readMeta();
    let result = meta;
    if (id) {
      result = meta.filter(s => s.id === id);
    } else if (emotion) {
      const emList = emotion.split(',').map(s => s.trim());
      result = meta.filter(s => emList.some(em =>
        (s.tags?.emotion || []).some(tag => tag.includes(em) || em.includes(tag))
      ));
    }
    return json({ ok: true, data: result, total: result.length });
  });

  // 图片路由的热路径：以前每张图都要 readMeta() 把 stickers.json 整份读+解析一遍。
  // 用 (mtime, size) 当指纹缓存 id→file 索引，图库一改就自动失效；只存文件名，不持有共享数组。
  const stickerMetaPath = path.join(DATA_DIR, 'stickers.json');
  let stickerFileIndexCache = null;
  function stickerFileIndex() {
    let stat = null;
    try { stat = fs.statSync(stickerMetaPath); } catch {}
    const stamp = stat ? stat.mtimeMs + ':' + stat.size : 'missing';
    if (stickerFileIndexCache && stickerFileIndexCache.stamp === stamp) return stickerFileIndexCache.map;
    const map = new Map();
    for (const s of readMeta()) {
      if (s && s.id && s.file) map.set(s.id, s.file);
    }
    stickerFileIndexCache = { stamp, map };
    return map;
  }

  // ═══ GET /api/image — 返回图片 ═══
  // id 带斜杠的是宿主表情包（<packId>/<file>）：那些图不在本应用目录里，
  // 裸 fs 读不到，只能走 sdk.resources 取字节。
  app.get('/api/image', async (c) => {
    const id = c.req.query('id');
    if (!id) { c.status(400); return c.text('missing id'); }
    if (isHostStickerId(id)) {
      const read = await readHostStickerBytes(ctx, id);
      if (!read.ok) { c.status(404); return c.text(read.error); }
      c.header('Content-Type', read.mimeType);
      c.header('Cache-Control', 'max-age=86400');
      return c.body(read.bytes);
    }
    const file = stickerFileIndex().get(id);
    if (!file) { c.status(404); return c.text('not found'); }
    try {
      const filePath = safeStickerPath(STICKERS_DIR, file);
      if (!filePath) { c.status(404); return c.text('file not found'); }
      const data = fs.readFileSync(filePath);
      const ext = file.split('.').pop().toLowerCase();
      c.header('Content-Type', MIME_MAP[ext] || 'application/octet-stream');
      c.header('Cache-Control', 'max-age=86400');
      return c.body(data);
    } catch { c.status(404); return c.text('file not found'); }
  });

  // ═══ POST /api — 上传/修改/删除 ═══
  app.post('/api', async (c) => {
    const body = await c.req.json();
    const action = body.action || '';

    // ── 上传 ──
    if (action === 'upload') {
      const { imageBase64, fileName, emotion, scene, keywords, description } = body;
      if (!imageBase64 || !fileName) return json({ ok: false, error: '缺少图片数据或文件名' });
      const ext = fileName.split('.').pop().toLowerCase();
      if (!['png','jpg','jpeg','gif','webp','bmp'].includes(ext))
        return json({ ok: false, error: '不支持的文件格式' });
      const imageData = Buffer.from(imageBase64.replace(/^data:image\/[\w.+-]+;base64,/, ''), 'base64');
      if (imageData.length === 0 || imageData.length > 20 * 1024 * 1024)
        return json({ ok: false, error: '图片为空或超过 20MB' });
      // v0.25.0 - 格式校验：先按扩展名查签名；不符时按真实签名识别格式入库（从群/聊天软件复制的动图常被存成 .jpg，
      // 内容其实是 GIF——识别出来按真实格式存，动图照常动；真识别不出才拒绝）
      let realExt = ext;
      if (!hasImageSignature(imageData, ext)) {
        const detected = detectImageFormat(imageData);
        if (!detected) return json({ ok: false, error: '图片内容与文件格式不符' });
        realExt = detected;
      }

      // 入库写操作进串行队列（校验在队列外，互不阻塞）
      return await enqueueUploadWrite(async () => {
        const meta = readMeta();
        // v0.34.35 - 按图片内容去重：重复的图不入库、不进识图队列，避免图库重复和识图 token 白烧
        let incomingHash = '';
        try {
          syncFingerprintIndex({ meta });
          incomingHash = hashBuffer(imageData);
          const dup = findDuplicateSticker(incomingHash, meta);
          if (dup) {
            return json({
              ok: true,
              duplicate: true,
              data: { existingId: dup.id, existingName: dup.name || dup.file || '' },
              message: '这张图和图库里已有的重复，已跳过',
            });
          }
        } catch (error) {
          // 指纹索引出问题不能拦住正常导入；退化成不去重，照旧入库。
          ctx?.log?.warn?.('[biaoqingbao] 图片查重失败，已按未重复处理:', error.message);
          incomingHash = '';
        }
        const id = genId(meta);
        const destFile = id + '.' + realExt;
        let createdPath = null;
        try {
          fs.mkdirSync(STICKERS_DIR, { recursive: true });
          const destPath = safeStickerPath(STICKERS_DIR, destFile);
          if (!destPath) return json({ ok: false, error: '图库目录路径不安全，无法写入图片' }, 500);
          writeNewStickerFile(destPath, imageData);
          createdPath = destPath;
          const entry = buildStickerEntry(id, destFile, fileName, { emotion, scene, keywords, description });
          meta.push(entry); writeMeta(meta);
          createdPath = null;
          if (incomingHash) {
            try { registerFingerprint(id, incomingHash); } catch {}
          }
          return json({ ok: true, data: entry, message: '已入库' });
        } catch (error) {
          try { if (createdPath) fs.unlinkSync(createdPath); } catch {}
          return json({ ok: false, error: error.message || '图片入库失败' }, 500);
        }
      });
    }

    // ── ZIP 导出：图片 + 名称/标签元数据 ──
    if (action === 'export_zip') {
      return await enqueueUploadWrite(async () => {
      const outputDir = normalizeOutputDir(body.outputDir);
      if (!outputDir) return json({ ok: false, error: '请输入有效的本机文件夹路径' }, 400);

      let outputPath = '';
      let tempPath = '';
      const rawGroupFilter = body.groupFilter;
      const requestedDataKeys = Array.isArray(body.dataGroups)
        ? resolveExportDataKeys(body.dataGroups)
        : null;
      const needsGroupStore = (rawGroupFilter && typeof rawGroupFilter === 'object' && rawGroupFilter.mode === 'groups')
        || requestedDataKeys === null
        || requestedDataKeys.includes('stickerGroups');
      const exportGroupStore = needsGroupStore ? readGroupStore() : null;
      if (exportGroupStore) {
        const groupStoreError = groupStoreErrorResponse(exportGroupStore);
        if (groupStoreError) return groupStoreError;
      }
      let groupFilter = null;
      if (rawGroupFilter && typeof rawGroupFilter === 'object' && rawGroupFilter.mode === 'groups') {
        const selectedGroupIds = Array.isArray(rawGroupFilter.groupIds) ? rawGroupFilter.groupIds.slice(0, 200) : [];
        const includeUngrouped = rawGroupFilter.includeUngrouped === true;
        const knownGroupIds = new Set(exportGroupStore.groups.map((group) => group.id));
        if (selectedGroupIds.some((id) => !knownGroupIds.has(String(id || '').trim()))) {
          return json({ ok: false, error: '导出范围里有不存在的分组，请刷新后重试' }, 400);
        }
        if (selectedGroupIds.length === 0 && !includeUngrouped) {
          return json({ ok: false, error: '至少选择一个分组，或勾选「未分组」' }, 400);
        }
        groupFilter = { mode: 'groups', groupIds: selectedGroupIds, includeUngrouped };
      }
      try {
        if (fs.existsSync(outputDir) && !fs.statSync(outputDir).isDirectory()) {
          return json({ ok: false, error: '保存位置不是文件夹' }, 400);
        }
        fs.mkdirSync(outputDir, { recursive: true });
        outputPath = chooseExportPath(outputDir);
        tempPath = `${outputPath}.${process.pid}.${Date.now()}.part`;
        // 导出内容勾选（v0.34.17+）：只带用户勾选的组；不传 = 全量搬家（老行为）。
        const includeDataKeys = requestedDataKeys;
        const meta = readMeta();
        const result = await exportStickerArchive({
          meta,
          stickersDir: STICKERS_DIR,
          outputPath: tempPath,
          dataDir: DATA_DIR,
          agentCatalog: transferAgentCatalog(),
          pluginVersion: readJsonFile(path.join(__dirname, '..', 'manifest.json'), {}).version || '',
          includeDataKeys,
          groupFilter,
          knownGroupIds: exportGroupStore ? new Set(exportGroupStore.groups.map((group) => group.id)) : null,
        });
        if (!result.ok) return json(result, 400);

        fs.renameSync(tempPath, outputPath);
        tempPath = '';
        try { writeLastExportDir(EXPORT_CONFIG_FILE, outputDir); } catch {}
        const skippedItems = result.skipped.slice(0, 30);
        const skippedText = result.skipped.length ? `，跳过 ${result.skipped.length} 个异常文件` : '';
        return json({
          ok: true,
          data: {
            fileName: path.basename(outputPath),
            outputPath,
            directory: outputDir,
            exported: result.exported,
            skipped: result.skipped.length,
            skippedItems,
            groupFiltered: Boolean(groupFilter),
          },
          message: `已导出 ${result.exported} 张表情包${groupFilter ? '（按分组去重）' : ''}${skippedText}`,
        });
      } catch (error) {
        return json({ ok: false, error: error.message || 'ZIP 导出失败' }, 500);
      } finally {
        if (tempPath) {
          try { fs.unlinkSync(tempPath); } catch {}
        }
      }
      });
    }

    // ── ZIP 批量导入：普通图片 ZIP / v1 图库包 / v2 一键搬家包 ──
    if (action === 'import_zip') {
      const { zipBase64, fileName } = body;
      const migrationMode = body.migrationMode === true;
      if (!zipBase64 || !fileName) return json({ ok: false, error: '缺少 ZIP 文件数据' });
      if (!fileName.toLowerCase().endsWith('.zip')) return json({ ok: false, error: '请选择 ZIP 文件' });

      const zipData = Buffer.from(zipBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (zipData.length === 0 || zipData.length > 50 * 1024 * 1024)
        return json({ ok: false, error: 'ZIP 文件为空或超过 50MB' });

      const writtenFiles = [];
      // 导入和单图/批量上传共用同一写入队列，避免 nextStickerId 与落盘互相踩踏。
      return await enqueueUploadWrite(async () => {
        try {
          const archive = await extractStickerArchive(zipData);
          const manifestCheck = validateTransferManifest(archive.manifest, { found: archive.manifestFound });
          if (!manifestCheck.ok) return json({ ok: false, error: manifestCheck.error }, 400);
          if (migrationMode && archive.migrationFound && !isAutoImageEnabled(readAgentFreqConfig())) {
            return json({ ok: false, error: '自动配图已关闭，请先重新开启后再导入含伙伴配置的搬家包' }, 409);
          }
          const { images, skipped } = archive;
          const transferIndex = archive.metadataFound ? normalizeTransferMetadata(archive.metadata) : null;
        if (archive.metadataFound && archive.metadata !== null && !transferIndex.ok) {
          skipped.push({ file: 'stickers.json', reason: transferIndex.error });
        }

        let migrationPayload = null;
        if (migrationMode && archive.migrationFound) {
          const normalized = archive.migration !== null
            ? normalizeMigrationPayload(archive.migration)
            : { ok: false, error: archive.migrationError || '迁移数据为空' };
          if (normalized.ok) migrationPayload = normalized;
          else if (normalized.fatal) return json({ ok: false, error: normalized.error }, 409);
          else skipped.push({ file: 'migration.json', reason: normalized.error });
        } else if (archive.migrationFound && !migrationMode) {
          skipped.push({ file: 'migration.json', reason: '这是完整搬家数据，请从「数据与迁移」页导入' });
        } else if (migrationMode && Number(archive.manifest?.formatVersion) >= 2) {
          skipped.push({ file: 'migration.json', reason: '迁移包缺少数据文件，按普通图库包导入图片' });
        }

        const currentGroupStore = readGroupStore();
        if (migrationPayload?.data?.stickerGroups) {
          const groupStoreError = groupStoreErrorResponse(currentGroupStore);
          if (groupStoreError) return groupStoreError;
        }
        let migrationAgentMapping = { map: new Map(), unmatched: [], ambiguous: [] };
        let groupIdMap = new Map();
        let previewGroupStore = currentGroupStore;
        if (migrationPayload) {
          const targetAgents = transferAgentCatalog();
          migrationAgentMapping = buildAgentMapping(migrationPayload.agents || [], targetAgents);
          if (migrationPayload.data?.stickerGroups) {
            const preview = mergeGroupStores(currentGroupStore, migrationPayload.data.stickerGroups);
            if (preview.skippedGroupIds?.length) {
              return json({
                ok: false,
                error: `当前已有 ${currentGroupStore.groups.length} 个分组，最多支持 ${MAX_GROUPS} 个；本次还有 ${preview.skippedGroupIds.length} 个分组无法导入，请先清理本机分组后重试`,
                skippedGroupIds: preview.skippedGroupIds,
              }, 409);
            }
            groupIdMap = preview.groupIdMap;
            previewGroupStore = preview.store;
          }
        }
        const knownGroupIds = new Set(previewGroupStore.groups.map((group) => group.id));
        const migrationGroupsIncluded = Boolean(migrationPayload?.data?.stickerGroups);
        const remapImportedGroupIds = (values) => {
          // 只有完整搬家流程且明确带了分组数据，才恢复图片分组；普通 ZIP 的旧元数据
          // 可能与本机分组 ID 偶合，不能仅凭 stickers.json 偷偷套进本机分组。
          if (!migrationPayload || !migrationGroupsIncluded) return [];
          return normalizeGroupIds(
            (Array.isArray(values) ? values : []).map((id) => groupIdMap.get(String(id)) || String(id || '')),
            knownGroupIds,
          );
        };

        const meta = readMeta();
        // v0.34.35 - 查重表改用统一的图片指纹索引：不再每次导入重算全库哈希（图库大时很慢），
        // 索引里没有的历史图会在这里补算一次，之后就是纯查询
        const knownHashes = new Map();
        try {
          syncFingerprintIndex({ meta });
          for (const [hash, id] of fingerprintPairs()) {
            if (!knownHashes.has(hash)) knownHashes.set(hash, id);
          }
        } catch (error) {
          ctx?.log?.warn?.('[biaoqingbao] 指纹索引不可用，本次 ZIP 导入按不去重处理:', error.message);
        }

        const allocationMeta = meta.slice();
        const occupiedStickerIds = new Set();
        try {
          for (const file of fs.readdirSync(STICKERS_DIR)) {
            const match = String(file).match(/^(.+)\.[^.]+$/);
            if (match?.[1]) occupiedStickerIds.add(match[1]);
          }
        } catch {}
        const idPlan = planStickerIdMapping({
          images,
          migrationPayload,
          existingMeta: meta,
          existingHashes: knownHashes,
          nextId: () => {
            let id = '';
            do {
              id = nextStickerId(allocationMeta);
              allocationMeta.push({ id });
            } while (occupiedStickerIds.has(id));
            occupiedStickerIds.add(id);
            return id;
          },
        });
        skipped.push(...idPlan.skipped);

        const imported = [];
        const needsTagIds = [];
        let metadataRestored = 0;
        const restoredAt = new Date().toISOString();
        const exportedAt = migrationPayload?.exportedAt || archive.manifest?.exportedAt;
        const metadataRestoreAt = Number.isFinite(Date.parse(String(exportedAt || '')))
          ? String(exportedAt)
          : restoredAt;
        fs.mkdirSync(STICKERS_DIR, { recursive: true });
        for (const item of idPlan.items) {
          const image = item.image;
          const destFile = item.targetId + '.' + image.ext;
          const destPath = safeStickerPath(STICKERS_DIR, destFile);
          if (!destPath) throw new Error('图库目录路径不安全，无法写入导入图片');
          writeImportedStickerFile(destPath, image.data, writtenFiles);

          const legacyTransfer = transferIndex?.ok ? findTransferMetadata(transferIndex, image) : null;
          const transfer = item.transfer || legacyTransfer;
          const fields = transfer ? {
            name: transfer.name,
            description: transfer.description,
            tags: transfer.tags,
            semantic_description: transfer.semantic_description,
            added_at: transfer.added_at,
            tagged_at: transfer.tagged_at || (transfer.hasMetadata ? metadataRestoreAt : undefined),
            groupIds: remapImportedGroupIds(transfer.groupIds),
          } : {};
          const entry = buildStickerEntry(item.targetId, destFile, image.fileName, fields);
          if (transfer?.hasMetadata) metadataRestored += 1;
          else needsTagIds.push(item.targetId);
          meta.push(entry);
          imported.push(entry);
        }

        // 同图复用旧 ID 时也要接上搬家包里的分组归属；本机原有归属保留，迁移归属取并集。
        if (migrationPayload) {
          for (const transfer of migrationPayload.stickers || []) {
            const targetId = transfer.sourceId ? idPlan.stickerIdMap.get(transfer.sourceId) : '';
            const target = targetId ? meta.find((sticker) => sticker.id === targetId) : null;
            if (!target) continue;
            const before = getStickerGroupIds(target, knownGroupIds);
            const incoming = remapImportedGroupIds(transfer.groupIds);
            const next = [...new Set([...before, ...incoming])];
            const hasLegacyGroups = Object.prototype.hasOwnProperty.call(target, 'group_ids');
            if (!hasLegacyGroups && next.length === before.length && next.every((id, index) => id === before[index])) continue;
            if (next.length) target.groupIds = next;
            else delete target.groupIds;
            delete target.group_ids;
          }
        }

        let migrationReport = null;
        let migrationData = null;
        let groupStoreUpdate = null;
        if (migrationPayload) {
          const remapped = remapMigrationData(migrationPayload.data, {
            stickerIdMap: idPlan.stickerIdMap,
            agentIdMap: migrationAgentMapping.map,
            groupIdMap,
          });
          migrationReport = {
            ...remapped.report,
            unmatchedAgents: dedupeReportItems([
              ...migrationAgentMapping.unmatched.map((item) => ({ ...item, reason: '目标环境找不到对应助手' })),
              ...migrationAgentMapping.ambiguous.map((item) => ({ ...item, reason: '目标环境存在同名助手，未自动匹配' })),
              ...remapped.report.unmatchedAgents,
            ]),
            unmatchedReferences: dedupeReportItems(remapped.report.unmatchedReferences),
          };
          migrationData = remapped.data;
          if (migrationData.stickerGroups) {
            groupStoreUpdate = mergeGroupStores(currentGroupStore, migrationData.stickerGroups).store;
          }
        }

        const updates = [{ filePath: path.join(DATA_DIR, 'stickers.json'), value: meta }];
        if (groupStoreUpdate) {
          updates.push({ filePath: groupStorePath(), value: groupStoreUpdate });
        }
        const migratedKeys = [];
        if (migrationData) {
          for (const key of Object.keys(migrationData)) {
            if (key === 'stickerGroups') {
              migratedKeys.push(key);
              continue;
            }
            const merged = mergeMigrationData(key, migrationData[key]);
            if (merged == null) continue;
            updates.push({
              filePath: path.join(DATA_DIR, {
                preferences: 'preferences.json',
                teaching: 'teaching-samples.json',
                contextFeedback: 'context-feedback.json',
                agentFitNotes: 'agent-fit-notes.json',
                exposure: 'exposure-stats.json',
                agentFreq: 'agent-freq.json',
                displayConfig: 'display-config.json',
                ballConfig: 'ball-config.json',
              }[key]),
              value: merged,
            });
            migratedKeys.push(key);
          }
        }
        // 导入可能动过显示配置。先记下本机导入前的值（要在提交之前读，提交后就读不到原值了）：
        // 用来判断包里带的总闸和本机是不是不一样。
        const displayConfigBefore = migrationData?.displayConfig
          ? readJsonFile(path.join(DATA_DIR, 'display-config.json'), null)
          : null;

        const committed = commitJsonTransaction(updates);
        if (!committed.ok) throw committed.error;

        // 导入后把输入栏按钮重新盖一遍，让会话里的实际状态和文件对得上。
        let inputButtonNote = '';
        if (migrationData?.displayConfig) {
          if (displayConfigSwitchesDiffer(displayConfigBefore, migrationData.displayConfig)) {
            inputButtonNote = '，包里的输入栏按钮 / 伙伴配图自评设置与本机不同，已保留本机的';
          }
          // 不 await：重盖一遍要几秒到几十秒，导入不该被它按住。
          // 接进序号仲裁：用户在导入后几秒内又改了开关时，这一轮就收手，
          // 不能拿「导入时那个旧值」把用户刚改回去的状态盖掉。
          const importSeq = inputButtonSyncSeq;
          try {
            const after = readJsonFile(path.join(DATA_DIR, 'display-config.json'), {});
            // 开跑前先置为「在跑」：不然这几秒里首页状态字显示的还是上一次的旧结论，
            // 那结论与本轮重盖无关。
            latestInputButtonSync = { ok: false, synced: 0, failed: 0, total: 0, reason: 'pending', seq: importSeq };
            void syncInputButton(ctx, resolveInputButtonSwitches(after), () => importSeq !== inputButtonSyncSeq)
              .then(result => {
                // 结果也写回最近一次同步状态：只落在日志里的话，首页状态字看不到。
                if (importSeq === inputButtonSyncSeq) {
                  latestInputButtonSync = { ...result, seq: inputButtonSyncSeq };
                }
                try { ctx?.log?.info?.(`[biaoqingbao] 导入后重盖输入栏按钮：${result.ok ? 'ok' : 'fail'} ${result.synced}/${result.total}${result.failed ? ' 失败 ' + result.failed : ''}${result.reason ? ' ' + result.reason : ''}`); } catch {}
              })
              .catch(error => {
                try { ctx?.log?.warn?.('[biaoqingbao] 导入后重盖输入栏按钮抛错:', error?.message || error); } catch {}
              });
            // 进行态的说法：同步是后台跑的，结果未知时说「已同步」就是撒谎。
            inputButtonNote += '，输入栏按钮已开始按本机设置重新同步，结果见首页状态字';
          } catch (error) {
            inputButtonNote += '，输入栏按钮重同步失败：' + (error?.message || error);
          }
        }

        // v0.34.35 - 导入成功的图登记进指纹索引，供后续导入查重（索引不在事务内，失败不影响入库）
        try {
          for (const item of idPlan.items) registerFingerprint(item.targetId, item.hash, { persistNow: false });
          flushFingerprintIndex();
        } catch (error) {
          ctx?.log?.warn?.('[biaoqingbao] 指纹索引登记失败:', error.message);
        }

        // 两个模块有进程内配置缓存，提交成功后刷新缓存；失败不影响已经完成的原子写。
        if (migrationData?.agentFreq) {
          try { writeAgentFreqConfig(readJsonFile(path.join(DATA_DIR, 'agent-freq.json'), migrationData.agentFreq)); } catch {}
        }
        const teachingVectorsQueued = migrationData?.teaching
          ? queueTeachingVectorRebuild(migrationData.teaching.samples)
          : 0;

        const skippedItems = skipped.slice(0, 30);
        const restoredText = metadataRestored ? `，恢复 ${metadataRestored} 张名称/标签` : '';
        const migrationText = migratedKeys.length ? `，同步 ${migratedKeys.length} 类设置` : '';
        return json({
          ok: true,
          data: {
            imported: imported.length,
            metadataRestored,
            needsTagging: needsTagIds.length,
            needsTagIds,
            skipped: skipped.length,
            skippedItems,
            importedIds: imported.map(e => e.id),
            migration: Boolean(migrationPayload),
            migratedKeys,
            migrationReport,
            teachingVectorsQueued,
            inputButtonNote,
          },
          message: `成功导入 ${imported.length} 张${restoredText}${migrationText}${inputButtonNote}，跳过 ${skipped.length} 个文件`,
        });
        } catch (error) {
          for (const file of writtenFiles) {
            try { fs.unlinkSync(file); } catch {}
          }
          return json({ ok: false, error: error.message || 'ZIP 导入失败' }, 500);
        }
      });
    }

    // ── 修改 ──
    if (action === 'update') {
      const { id, emotion, scene, keywords, description, semantic_description, atmosphere, occasion } = body;
      if (!id) return json({ ok: false, error: '缺少ID' });
      return await enqueueUploadWrite(async () => {
        const meta = readMeta();
        const idx = meta.findIndex(s => s.id === id);
        if (idx === -1) return json({ ok: false, error: '未找到' });
        // v0.26.0 教学样本：快照用户改标签前的名字/描述，改了就记教学（用户教一次，以后同类图识别更准）
        const before = {
          keywords: (meta[idx].tags?.keywords || []).slice(),
          description: meta[idx].description || '',
        };
        // v0.8.0 - 语义描述改之前的快照，用来判断要不要重建向量
        const semanticBefore = meta[idx].semantic_description || '';
        if (emotion !== undefined) meta[idx].tags.emotion = emotion.split(',').map(s => s.trim()).filter(Boolean);
        if (scene !== undefined) meta[idx].tags.scene = scene.split(',').map(s => s.trim()).filter(Boolean);
        if (keywords !== undefined) meta[idx].tags.keywords = keywords.split(',').map(s => s.trim()).filter(Boolean);
        if (description !== undefined) meta[idx].description = description;
        // v0.16.0：语义描述字段（用于向量检索）
        if (semantic_description !== undefined) meta[idx].semantic_description = semantic_description;
        // v0.11.0：氛围标签
        if (atmosphere !== undefined) meta[idx].tags.atmosphere = atmosphere.split(',').map(s => s.trim()).filter(Boolean);
        // v0.8.0 - 场合锁：只存词表内的组名，空值就摘掉锁；老图不带这个字段，行为不变。
        if (occasion !== undefined) {
          const list = Array.isArray(occasion) ? occasion : String(occasion || '').split(',');
          const locked = [...occasionSet(list.map(v => String(v || '').trim()).filter(Boolean))];
          if (locked.length) meta[idx].occasion = locked;
          else delete meta[idx].occasion;
        }
        // v0.10.0：记录「最后一次识图应用」的时间，方便用户记住什么时候识过
        meta[idx].tagged_at = new Date().toISOString();
        writeMeta(meta);
        // v0.8.0 - 语义描述变了，旧向量就过期了：它在替旧描述说话。
        // 实测过的坑：用户把「早安」从描述里删了，第二天照样被向量捞出来，因为向量没重算。
        // 异步重建，不阻塞保存响应（embedding 接口慢时会把保存拖成三十秒超时）。
        if ((meta[idx].semantic_description || '') !== semanticBefore) {
          const snapshot = { ...meta[idx], tags: { ...(meta[idx].tags || {}) } };
          void rebuildStickerVector(snapshot, { ctx }).then((r) => {
            if (!r?.ok) ctx?.log?.warn?.('[biaoqingbao] 改描述后重建向量失败:', r?.error || r?.skipped || '');
          }).catch(() => {});
        }
        // v0.26.0：用户改了名字/描述 → 记教学样本（异步，不影响保存响应）
        const afterKw = meta[idx].tags?.keywords || [];
        const afterDesc = meta[idx].description || '';
        if (JSON.stringify(before.keywords) !== JSON.stringify(afterKw) || before.description !== afterDesc) {
          upsertTeachingSample(id, { description: afterDesc, keywords: afterKw, semanticDescription: meta[idx].semantic_description || '' })
            .catch(() => {});
        }
        return json({ ok: true, message: '已更新', tagged_at: meta[idx].tagged_at, data: { occasion: meta[idx].occasion || [] } });
      });
    }

    // ── 按标签重判场合锁（v0.8.3）──
    // 只算不写：把结果交给前端填回表单，用户在同一个弹窗里点保存才落库。
    // 不调模型、不花额度，纯本地判定。
    if (action === 'infer_occasion') {
      const { id } = body;
      if (!id) return json({ ok: false, error: '缺少ID' });
      const meta = readMeta();
      const idx = meta.findIndex(s => s.id === id);
      if (idx === -1) return json({ ok: false, error: '未找到' });
      const inferred = inferOccasions(meta[idx]);
      return json({
        ok: true,
        data: { occasion: inferred },
        message: inferred.length ? `判到场合：${inferred.join('、')}` : '按标签没判到场合',
      });
    }

    // ── 批量应用（识图结果一键写入，一次读改写 meta）──
    if (action === 'batch_update') {
      const { items } = body;
      if (!Array.isArray(items) || items.length === 0) return json({ ok: false, error: '缺少 items' });
      if (items.length > 1000) return json({ ok: false, error: '单次最多 1000 条' });
      return await enqueueUploadWrite(async () => {
        const meta = readMeta();
        // v0.34.37 - 写入规则与「任务完成自动应用」共用 lib/batch-apply.js，避免两处口径走偏
        const updated = applyItemsToMeta(meta, items);
        if (updated === 0) return json({ ok: false, error: '没有找到可更新的表情包' });
        writeMeta(meta);
        return json({ ok: true, updated, message: `已应用 ${updated} 张` });
      });
    }

    // ── 删除 ──
    if (action === 'delete') {
      const { id } = body;
      if (!id) return json({ ok: false, error: '缺少ID' });
      return await enqueueUploadWrite(async () => {
      const meta = readMeta();
      const idx = meta.findIndex(s => s.id === id);
      if (idx === -1) return json({ ok: false, error: '未找到' });
      const filePath = safeStickerPath(STICKERS_DIR, meta[idx].file);
      let orphanFile = '';
      if (filePath) {
        try { fs.unlinkSync(filePath); } catch (error) {
          // 删不掉就留个痕：以前这里的空 catch 会让用户目录里多出一张看不见的孤儿图。
          orphanFile = filePath;
          try { appendBoundedLog(path.join(DATA_DIR, 'sticker-delete.log'), new Date().toISOString() + ' | 删除原图失败，留下孤儿文件：' + filePath + ' | ' + (error?.message || error) + '\n'); } catch {}
        }
      }
      meta.splice(idx, 1); writeMeta(meta);
      // v0.34.35 - 删图同步注销指纹，否则删掉的那张图会一直把新图误判成重复
      try { unregisterFingerprint(id); } catch {}

      // 同步清理偏好引用 + bad-matches.json
      let cleanedRefs = 0;
      try {
        const prefsFile = path.join(DATA_DIR, 'preferences.json');
        if (fs.existsSync(prefsFile)) {
          const prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf-8'));
          for (const uid in (prefs.users || {})) {
            const mappings = prefs.users[uid].mappings || [];
            for (const m of mappings) {
              const beforeP = (m.preferred_ids || []).length;
              const beforeV = (m.vetoed_ids || []).length;
              const beforeD = m.dislike_counts ? Object.keys(m.dislike_counts).length : 0;
              m.preferred_ids = (m.preferred_ids || []).filter(x => x !== id);
              m.vetoed_ids = (m.vetoed_ids || []).filter(x => x !== id);
              if (m.dislike_counts) delete m.dislike_counts[id];
              cleanedRefs += (beforeP - m.preferred_ids.length) + (beforeV - m.vetoed_ids.length)
                + (beforeD - (m.dislike_counts ? Object.keys(m.dislike_counts).length : 0));
            }
          }
          if (cleanedRefs > 0) atomicWriteJson(prefsFile, prefs);
        }
      } catch {}
      try {
        const bmFile = path.join(DATA_DIR, 'bad-matches.json');
        if (fs.existsSync(bmFile)) {
          const bm = JSON.parse(fs.readFileSync(bmFile, 'utf-8'));
          const before = (bm.records || []).length;
          bm.records = (bm.records || []).filter(r => r.sticker_id !== id);
          if (bm.records.length < before) atomicWriteJson(bmFile, bm);
        }
      } catch {}
      // v0.19.5 - 同步清理该图的向量，避免孤儿向量污染索引与状态页
      try {
        const vd = readVectors();
        if (vd.vectors && vd.vectors[id]) {
          delete vd.vectors[id];
          vd.generated_at = new Date().toISOString();
          writeVectors(vd);
        }
      } catch {}
      // v0.26.0 - 同步清理该图的教学样本（删图后不再参与后续识别参考）
      try { removeTeachingSample(id); } catch {}
      // v0.33.53 - 删除图片时同步清理曝光账本与场景正反馈，避免留下孤儿统计。
      try { await removeStickerExposure({ dataDir: DATA_DIR, stickerId: id }); } catch {}
      try { await removeStickerContextFeedback({ dataDir: DATA_DIR, stickerId: id }); } catch {}
      try { await removeStickerAgentFitNotes({ dataDir: DATA_DIR, stickerId: id }); } catch {}
      try { await removeStickerRecentMatches({ dataDir: DATA_DIR, stickerId: id }); } catch {}

      const msg = cleanedRefs > 0 ? `已删除（清理了 ${cleanedRefs} 条偏好引用）` : '已删除';
      return json({ ok: true, message: msg, cleanedReferences: cleanedRefs, ...(orphanFile ? { warning: '图库记录已删除，但原文件未能删掉，可能在贴图目录里留下一个孤儿文件（已记日志）' } : {}) });
      });
    }

    return json({ ok: false, error: '未知操作' });
  });

  // ═══ POST /api/smart-pick — 智能选图（HTTP 接口版，供 web_fetch 调用）═══
  app.post('/api/smart-pick', async (c) => {
    const body = await c.req.json();
    const { context, hint, agentId: requestedAgentId } = body;
    if (!context) return json({ ok: false, error: '缺少 context' });

    const agentId = resolveAgentId(requestedAgentId ? { agentId: requestedAgentId } : null, ctx);
    try {
      if (!isAutoImageEnabled(readAgentFreqConfig())) {
        return json({ ok: false, error: '自动配图已关闭，暂不发送表情包' }, 409);
      }
      if (!getAgentFreqSettings(agentId).enabled) {
        return json({ ok: false, error: '此伙伴已关闭表情包功能' }, 409);
      }
    } catch (error) {
      ctx?.log?.warn?.('[biaoqingbao] HTTP smart-pick 读取自动配图状态失败:', error?.message || error);
      return json({ ok: false, error: '自动配图状态读取失败，暂不发送表情包' }, 500);
    }

    ctx?.log?.info?.('[biaoqingbao] HTTP smart-pick 被调用');

    // 1. 分析上下文
    const ANALYSIS_PROMPT = '你是一个表情包选择助手。分析对话上下文，判断是否适合发表情包，并提取关键词。\n\n只返回纯JSON（不要markdown代码块，不要其他文字）：\n{"should_use": true/false, "emotion": "", "keywords": [], "intensity": "medium", "reason": ""}\n\n规则：\n- 正经问答、写代码、查资料、严肃讨论 → should_use=false\n- 聊天、吐槽、撒娇、玩梗、日常闲聊、安慰、恭喜 → should_use=true\n- emotion 只能选这6个之一：搞笑 / 开心 / 难过 / 无语 / 感谢 / 鼓励\n- keywords：从对话中提取2-5个具体词\n- intensity：light / medium / strong\n- reason：一句话说明为什么适合/不适合';

    let analysis;
    try {
      const result = await ctx.bus.request('utility:call-text', {
        messages: [
          { role: 'system', content: ANALYSIS_PROMPT },
          { role: 'user', content: `对话上下文：\n${context}\n${hint ? `\n额外提示：${hint}` : ''}` }
        ],
        maxTokens: 250,
        temperature: 0.3,
        operation: 'biaoqingbao-http-smart-pick'
      }, { timeoutMs: 15000 });

      const text = typeof result === 'string' ? result : (result.text || result.content || JSON.stringify(result));
      const cleaned = text.replace(/\`\`\`json?\s*/g, '').replace(/\`\`\`/g, '').trim();
      analysis = JSON.parse(cleaned);
    } catch (e) {
      ctx?.log?.warn?.('[biaoqingbao] HTTP smart-pick LLM 不可用:', e.message);
      return json({ ok: false, error: 'LLM 分析不可用', fallback: true });
    }

    if (!analysis.should_use) {
      return json({ ok: true, data: { action: 'skip', reason: analysis.reason || '不适合发表情包', analysis } });
    }

    // 2. 搜索匹配；即使是旧的 HTTP 入口，也要遵守当前伙伴的分组白名单。
    const groupStore = readGroupStore();
    const groupStoreError = groupStoreErrorResponse(groupStore);
    if (groupStoreError) return groupStoreError;
    const groupConfig = getAgentGroupConfig(groupStore, agentId);
    const knownGroupIds = getKnownGroupIds(groupStore);
    const stickers = filterStickersForAgent(readMeta(), agentId, groupStore);
    const emotion = analysis.emotion ? [analysis.emotion] : [];
    const kwList = analysis.keywords || [];

    const scored = stickers.map(s => {
      if (hasAdoptedUsage(s)) {
        const score = scoreUsageMeaning(s, { emotions: emotion, keywords: kwList });
        return { ...s, _score: score > 0 ? score + getGroupPreferenceBonus(s, groupConfig, knownGroupIds) : 0 };
      }
      let score = 0; const tags = s.tags || {};
      for (const kw of kwList) {
        for (const tag of (tags.keywords || [])) {
          if (tag === kw) score += 5;
          else if (tag.includes(kw) || kw.includes(tag)) score += 2;
        }
        if (s.description && s.description.includes(kw)) score += 2;
      }
      for (const em of emotion) {
        for (const tag of (tags.emotion || [])) {
          if (tag === em) score += 3;
          else if (tag.includes(em) || em.includes(tag)) score += 1;
        }
      }
      const groupBonus = score > 0 ? getGroupPreferenceBonus(s, groupConfig, knownGroupIds) : 0;
      return { ...s, _score: score + groupBonus };
    }).filter(s => s._score > 0).sort((a, b) => b._score - a._score);

    if (scored.length === 0) {
      return json({ ok: true, data: { action: 'skip', reason: '没有找到匹配的表情包' } });
    }

    const best = scored[0];
    ctx?.log?.info?.(`[biaoqingbao] HTTP smart-pick 选中: ${best.description} (score=${best._score})`);

    // 3. 返回结果（不含 data URL，客户端用 /api/image?id=xxx 加载图片）
    return json({
      ok: true,
      data: {
        action: 'send',
        sticker: {
          id: best.id,
          description: best.description,
          emotion: analysis.emotion,
          score: best._score
        }
      }
    });
  });

  // ═══ GET /api/vision-models — 返回可用视觉模型列表 ═══
  app.get('/api/vision-models', (c) => {
    return json({ ok: true, data: getAvailableVisionModels() });
  });

  // ═══ GET /api/vision-config — 返回当前视觉模型配置 ═══
  app.get('/api/vision-config', (c) => {
    const cfg = readVisionConfig();
    // 不返回 API key 明文，只返回是否有值
    return json({
      ok: true,
      data: {
        ...cfg,
        customApiKey: cfg.customApiKey ? '********' : '',
      },
    });
  });

  // ═══ POST /api/vision-config — 保存视觉模型配置 ═══
  app.post('/api/vision-config', async (c) => {
    const body = await c.req.json();
    const cfg = readVisionConfig();
    if (body.source !== undefined) cfg.source = body.source;
    if (body.providerId !== undefined) cfg.providerId = body.providerId;
    if (body.modelId !== undefined) cfg.modelId = body.modelId;
    if (body.customBaseUrl !== undefined) cfg.customBaseUrl = body.customBaseUrl;
    if (body.customModel !== undefined) cfg.customModel = body.customModel;
    // 只有前端传了非空值才覆盖密码（避免 ******** 覆盖）
    if (body.customApiKey !== undefined && body.customApiKey !== '' && body.customApiKey !== '********') {
      cfg.customApiKey = body.customApiKey;
    }
    writeVisionConfig(cfg);
    return json({ ok: true, message: '模型配置已保存' });
  });

  // ═══ POST /api/vision-test - 测试识图模型连通性 (v0.15.1) ═══
  app.post('/api/vision-test', async (c) => {
    try {
      const body = await c.req.json();

      // App 版：走宿主受管通道 —— 不用密钥、不用地址，也不需要那项读凭据的权限。
      // 自定义 API 是用户主动填的凭据，性质不同，仍旧走它自己的那条路。
      if (body.source !== 'custom' && hostModelReady(ctx)) {
        if (!body.providerId || !body.modelId) return json({ ok: false, error: '请先选择供应商和模型' }, 400);
        const hostedImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
        const hostedMatch = /^data:([^;,]+);base64,(.*)$/.exec(hostedImg);
        const hosted = await callHostModel(ctx, {
          provider: body.providerId,
          model: body.modelId,
          messages: [{ role: 'user', content: [
            { type: 'text', text: '这是什么颜色？一个词回答。' },
            { type: 'image', mimeType: hostedMatch[1], data: hostedMatch[2] },
          ] }],
          maxTokens: 50,
          timeoutMs: 30000,
        });
        if (!hosted.ok) return json({ ok: false, error: hosted.error }, 200);
        return json({ ok: true, data: { reply: String(hosted.text || '').substring(0, 100) } });
      }
      // 用表单配置（不写盘），发一张 1x1 测试图给模型
      let baseUrl, apiKey, model;
      if (body.source === 'custom') {
        baseUrl = body.customBaseUrl;
        apiKey = body.customApiKey;
        model = body.customModel;
      } else if (body.providerId) {
        const pc = getProviderApiConfig(body.providerId);
        baseUrl = pc.baseUrl;
        apiKey = pc.apiKey;
        model = body.modelId;
      } else {
        return json({ ok: false, error: '未选择模型' });
      }
      // Codex OAuth 没有传统 API Key，交给 Hana 凭据接口和 Responses 适配层。
      if (body.source !== 'custom' && isCodexVisionProvider(body.providerId)) {
        const testImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
        const reply = await callCodexVision(ctx, {
          source: 'hana', providerId: body.providerId, modelId: body.modelId,
        }, [{ role: 'user', content: [
          { type: 'text', text: '这是什么颜色？一个词回答。' },
          { type: 'image_url', image_url: { url: testImg } },
        ] }], 50, 30000);
        return json({ ok: true, data: { reply: reply.substring(0, 100) } });
      }
      if (!baseUrl || !apiKey || !model) {
        return json({ ok: false, error: '配置不完整，请填写所有字段' });
      }
      // 1x1 红色 PNG
      const testImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: [
            { type: 'text', text: '这是什么颜色？一个词回答。' },
            { type: 'image_url', image_url: { url: testImg } },
          ]}],
          max_tokens: 50,
          temperature: 0,
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return json({ ok: false, error: `HTTP ${resp.status}: ${text.substring(0, 200)}` });
      }
      const data = await resp.json();
      const reply = data.choices?.[0]?.message?.content || '';
      return json({ ok: true, data: { reply: reply.substring(0, 100) || '连接成功（空回复）' } });
    } catch (e) {
      return json({ ok: false, error: e.message });
    }
  });

  // ═══ POST /api/auto-tag - 识图自动打标签（单张） ═══
  app.post('/api/auto-tag', async (c) => {
    try {
      const { imageBase64, fileName } = await c.req.json();
      if (!imageBase64) return json({ ok: false, error: '缺少图片数据' });
      const context = recognitionContext();
      const result = await tagImage(imageBase64, fileName, { recognitionHints: context.recognitionHints, ctx });
      attachRecognitionGroupSuggestions(result, context.store);
      if (!result.ok) ctx?.log?.warn?.('[biaoqingbao] 单图识图失败:', result.error);
      return json(result);
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 识图失败:', e.message);
      return json({ ok: false, error: e.message });
    }
  });

  // ═══ POST /api/auto-tag-id — 按 id 单张识图（v0.25.1）═══
  // 卡片上的「识图」按钮走这个：当场识别、当场写入标签，不再绕后台任务。
  // preview=true 时只识别不落库（编辑器预览用，用户点保存才生效）。
  app.post('/api/auto-tag-id', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const id = body && body.id;
      if (!id) return json({ ok: false, error: '缺少 id' }, 400);
      const preview = body.preview === true;
      const meta = readMeta();
      const sticker = meta.find(s => s.id === id);
      if (!sticker) return json({ ok: false, error: '表情包不存在' }, 404);
      const filePath = safeStickerPath(STICKERS_DIR, sticker.file);
      if (!filePath || !fs.existsSync(filePath)) return json({ ok: false, error: '图片文件不存在或路径不安全' }, 404);
      const buf = fs.readFileSync(filePath);
      const context = recognitionContext();
      const result = await tagImage(buf.toString('base64'), sticker.file, { recognitionHints: context.recognitionHints, ctx });
      attachRecognitionGroupSuggestions(result, context.store);
      if (!result.ok) {
        ctx?.log?.warn?.('[biaoqingbao] 单张识图失败:', result.error);
        return json({ ok: false, error: result.error || '识图失败' });
      }
      const sug = result.data || {};
      const visionSucceededAt = new Date().toISOString();
      if (preview) {
        ctx?.log?.info?.('[biaoqingbao] 单张识图预览:', id);
        return json({ ok: true, data: sug, message: '识别完成（预览，点保存才生效）' });
      }
      // 写回前重新读最新快照再合并：识图期间其他写操作（上传/删除/改标签）不能丢（发布前审查修复）
      return await enqueueUploadWrite(async () => {
        const latest = readMeta();
        const idx = latest.findIndex(s => s.id === id);
        if (idx === -1) return json({ ok: false, error: '表情包不存在' }, 404);
        if (sug.description) latest[idx].description = sug.description;
        // v0.8.0 - 识图改了语义描述就重建向量，否则旧向量还按旧描述说话
        const semanticBefore = latest[idx].semantic_description || '';
        if (sug.semantic_description) latest[idx].semantic_description = sug.semantic_description;
        if (Array.isArray(sug.emotion)) latest[idx].tags.emotion = sug.emotion.filter(Boolean);
        if (Array.isArray(sug.scene)) latest[idx].tags.scene = sug.scene.filter(Boolean);
        if (Array.isArray(sug.keywords)) latest[idx].tags.keywords = sug.keywords.filter(Boolean);
        // v0.8.0 - 识图给的场合锁：只有真给了非空值才覆写。
        // 空数组表示「这轮没判出来」，不是「取消限制」。当成取消会把用户手动设的锁无声摘掉，
        // 这张图重新在任意场合出场，正好是这版要修的回归。取消只走用户的显式操作。
        if (Array.isArray(sug.occasion)) {
          const nextOccasions = sug.occasion.map(s => String(s).trim()).filter(Boolean);
          if (nextOccasions.length) latest[idx].occasion = nextOccasions;
        }
        fillInferredOccasion(latest[idx]);
        latest[idx].tagged_at = new Date().toISOString();
        latest[idx].vision_succeeded_at = visionSucceededAt;
        writeMeta(latest);
        if ((latest[idx].semantic_description || '') !== semanticBefore) {
          const snapshot = { ...latest[idx], tags: { ...(latest[idx].tags || {}) } };
          void rebuildStickerVector(snapshot, { ctx }).catch(() => {});
        }
        ctx?.log?.info?.('[biaoqingbao] 单张识图并应用:', id);
        return json({ ok: true, data: sug, message: '识图完成，标签已应用' });
      });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 单张识图应用失败:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ POST /api/batch-auto-tag — 异步批量识图任务（由 _batch-tasks.js 注册）═══
  // v0.12.0 重构：旧版同步版已迁移到 _batch-tasks.js 模块，支持异步后台 + 持久化 + 断点续跑
  // v0.14.12 修复：删除本地残留的旧同步版实现（之前某个版本回归，导致 Hono 按注册顺序先匹配此处，
  //   串行遍历每张图片调视觉模型，3 张最坏 180 秒，前端 fetch 永远 pending → 体验成批识图卡死）
  // 详见 routes/_batch-tasks.js

  // 文本模型配置从 lib/shared.js 导入（readTextConfig, writeTextConfig, getAvailableTextModels）

  // GET /api/text-models — 列出 Hana 可用文本模型
  app.get('/api/text-models', (c) => {
    return json({ ok: true, data: getAvailableTextModels() });
  });

  // GET /api/text-config — 读取当前配置（API Key 脱敏）
  app.get('/api/text-config', (c) => {
    const cfg = readTextConfig();
    return json({
      ok: true,
      data: {
        ...cfg,
        customApiKey: cfg.customApiKey ? '********' : '',
      },
    });
  });

  // POST /api/text-config — 保存配置
  app.post('/api/text-config', async (c) => {
    const body = await c.req.json();
    const cfg = readTextConfig();
    if (body.enabled !== undefined) cfg.enabled = !!body.enabled;
    if (body.source !== undefined) cfg.source = body.source;
    if (body.providerId !== undefined) cfg.providerId = body.providerId;
    if (body.modelId !== undefined) cfg.modelId = body.modelId;
    if (body.customBaseUrl !== undefined) cfg.customBaseUrl = body.customBaseUrl;
    if (body.customModel !== undefined) cfg.customModel = body.customModel;
    // 非空值才覆盖 key（避免 ******** 把真值覆盖掉）
    if (body.customApiKey !== undefined && body.customApiKey !== '' && body.customApiKey !== '********') {
      cfg.customApiKey = body.customApiKey;
    }
    writeTextConfig(cfg);
    return json({ ok: true, message: '内容分析模型配置已保存' });
  });

  // POST /api/text-test — 测试模型连接
  // 前端表单里改了想立刻测试时，会把当前表单 cfg 一起发过来；
  // 不带 body 时测的是磁盘上已保存的。
  app.post('/api/text-test', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const disk = readTextConfig();
      // 合并策略：表单 cfg 覆盖磁盘 cfg，customApiKey 特殊处理（占位符或空 → 用磁盘真值）
      const cfg = (body && Object.keys(body).length > 0) ? { ...disk, ...body } : disk;
      if (!cfg.customApiKey || cfg.customApiKey === '********') {
        cfg.customApiKey = disk.customApiKey || '';
      }
      const testPrompt = '你好，这是一条连接测试消息。请用一句话简短回应。';

      if (cfg.source === 'hana') {
        if (!cfg.providerId || !cfg.modelId) {
          return json({ ok: false, error: '请先选择供应商和模型' }, 400);
        }
        // 直接调用表单当前选定的 Hana 模型；utility:call-text 只认全局 utility，
        // 会把插件选择静默丢掉，测试按钮因此可能测到另一台模型。
        const result = await callConfiguredTextModel(ctx, cfg, [{ role: 'user', content: testPrompt }], {
          maxTokens: 100,
          temperature: 0.5,
          timeoutMs: 20000,
        });
        if (!result.ok) return json({ ok: false, error: result.error }, 200);
        return json({ ok: true, data: { reply: String(result.data || '').substring(0, 200), provider: cfg.providerId, model: cfg.modelId } });
      }

      if (cfg.source === 'custom') {
        if (!cfg.customBaseUrl || !cfg.customApiKey || !cfg.customModel) {
          return json({ ok: false, error: '请填写完整的自定义配置（API 地址 / Key / 模型名）' }, 400);
        }
        const resp = await fetch(`${cfg.customBaseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${cfg.customApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: cfg.customModel,
            messages: [{ role: 'user', content: testPrompt }],
            max_tokens: 100,
            temperature: 0.5,
          }),
          signal: AbortSignal.timeout(20000),
        });

        if (!resp.ok) {
          const text = await resp.text().catch(() => '');
          return json({ ok: false, error: `HTTP ${resp.status}: ${text.substring(0, 200)}` }, 200);
        }

        const data = await resp.json();
        const reply = extractTextResponse(data, 'openai-completions');
        if (!reply) return json({ ok: false, error: '模型返回空正文（仅思考）' }, 200);
        return json({ ok: true, data: { reply: reply.substring(0, 200), provider: 'custom', model: cfg.customModel } });
      }

      return json({ ok: false, error: '未知来源类型' }, 400);
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 内容分析模型测试失败:', e.message);
      return json({ ok: false, error: e.message }, 200);
    }
  });

  // ═══ Jev 决策模型配置与测试（独立于普通聊天模型）═══
  app.get('/api/jev-config', () => {
    return json({ ok: true, data: readSafeJevConfig() });
  });

  app.post('/api/jev-config', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const cfg = writeJevConfig(body || {});
      return json({
        ok: true,
        data: { ...readSafeJevConfig(), enabled: cfg.enabled, baseUrl: cfg.baseUrl, model: cfg.model },
        message: 'Jev 配置已保存',
      });
    } catch (e) {
      return json({ ok: false, error: e.message }, 400);
    }
  });

  app.post('/api/jev-test', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      return json(await testJevConfig(body || {}, ctx));
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] Jev 测试失败:', e.message);
      return json({ ok: false, error: e.message }, 200);
    }
  });

  // 供后续自动配图决策链使用；当前仅提供接口，不自动接管现有判断。
  app.post('/api/jev-evaluate', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const result = await evaluateJev({ state: body.state, questions: body.questions, ctx });
      return json(result, result.ok ? 200 : 400);
    } catch (e) {
      return json({ ok: false, error: e.message }, 400);
    }
  });

  // ════════════════════════════════════════════════════════════════
  //  v0.8 缺图统计和 bad match API
  // ════════════════════════════════════════════════════════════════

  const MISSING_CATS_FILE = path.join(DATA_DIR, 'missing-categories.json');

  function readMissingCategories() {
    try {
      const raw = JSON.parse(fs.readFileSync(MISSING_CATS_FILE, 'utf-8'));
      return raw.categories || {};
    } catch {
      return {};
    }
  }

  // GET /api/missing-categories — 读取缺图统计
  app.get('/api/missing-categories', (c) => {
    const cats = readMissingCategories();
    // 过滤出需要提醒的（miss_count >= 2 或 bad_match_count >= 1）
    const alerts = [];
    for (const [key, val] of Object.entries(cats)) {
      if (val.miss_count >= 2 || val.bad_match_count >= 1) {
        alerts.push({ key, ...val });
      }
    }
    // 按 last_occurrence 降序
    alerts.sort((a, b) => new Date(b.last_occurrence) - new Date(a.last_occurrence));
    return json({ ok: true, data: alerts });
  });

  // POST /api/missing-categories — 清除/重置缺图记录
  app.post('/api/missing-categories', async (c) => {
    const body = await c.req.json();
    const action = body.action || '';

    if (action === 'clear_all') {
      atomicWriteJson(MISSING_CATS_FILE, { categories: {} });
      return json({ ok: true, message: '已清空所有缺图提醒' });
    }

    if (action === 'clear_key') {
      const key = body.key;
      if (!key) return json({ ok: false, error: '缺少 key' });
      const cats = readMissingCategories();
      delete cats[key];
      atomicWriteJson(MISSING_CATS_FILE, { categories: cats });
      return json({ ok: true, message: '已清除该缺图提醒' });
    }

    return json({ ok: false, error: '未知操作' });
  });

  // POST /api/text-analysis — 实际调用辅助模型分析对话内容
  // observer 会调这个；手动触发测试也可以
  // 输入：{ messages: [...], context: '...' }
  // 输出：{ should_use, emotion, keywords, intensity, reason }
  app.post('/api/text-analysis', async (c) => {
    try {
      const body = await c.req.json();
      const { messages, context, prompt } = body;
      if (!messages && !context) {
        return json({ ok: false, error: '缺少 messages 或 context' }, 400);
      }

      // v0.1.9 - 分析链路抽到 lib/text-analysis.js：pre-step 情绪观察器（lib/observer.js）
      // 和这条手动测试路由从此共用一份实现，不再各留一份（避免改一处忘一处）。
      return json(await analyzeConversation({ ctx, messages, context, prompt }), 200);
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 内容分析失败:', e.message);
      return json({ ok: false, error: e.message, fallback: true }, 200);
    }
  });

  // v0.34.37 - 批量识图设置：识别完成后是否自动把标签/标题写进图库（默认开），
  // 以及并发数（同时识别几张图）
  app.get('/api/batch-config', () => {
    return json({ ok: true, data: readBatchConfig() });
  });

  app.post('/api/batch-config', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      if (body && typeof body.autoApply !== 'boolean' && body.autoApply !== undefined) {
        return json({ ok: false, error: 'autoApply 必须是布尔值' }, 400);
      }
      const patch = {};
      if (typeof body?.autoApply === 'boolean') patch.autoApply = body.autoApply;
      if (body?.concurrency !== undefined) patch.concurrency = body.concurrency;
      const next = writeBatchConfig(patch);
      return json({
        ok: true,
        data: next,
        message: next.autoApply ? '识别完会自动应用' : '识别完先预览，等你点「全部应用」',
      });
    } catch (error) {
      return json({ ok: false, error: error.message || '保存失败' }, 500);
    }
  });

  // ═══ GET /api/display-config — 读取配图卡片显示配置 ═══
// v0.2.12：图库排序档位。与 ui/assets/gallery-sort.js 的 SORT_MODES 一一对应，
// 两边不同步会被 tests/gallery-sort.test.mjs 的对齐断言挡住。
const GALLERY_SORT_MODES = ['added_desc', 'added_asc', 'tagged_desc', 'description', 'untagged_first', 'group'];
  // 用户显示名：只用于流内卡的标题称呼，读不到就让前端退回「你」。
  function ownerDisplayName() {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(HANA_HOME, 'users.json'), 'utf-8'));
      const users = Array.isArray(data?.users) ? data.users : [];
      const owner = users.find(u => u?.userId === data.defaultUserId) || users.find(u => u?.kind === 'legacy_owner') || users[0];
      const raw = typeof owner?.displayName === 'string' ? owner.displayName : (typeof owner?.username === 'string' ? owner.username : '');
      return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24);
    } catch { return ''; }
  }
  app.get('/api/display-config', (c) => {
    let cfg = { smallImageFit: true, sizeMode: 'auto', agentSelfNote: true, gallerySort: 'added_desc', inputButton: true, inputButtonChat: true, inputButtonCode: true };
    try {
      cfg = { ...cfg, ...JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'display-config.json'), 'utf-8')) };
    } catch {}
    // 输入栏按钮分两页：聊天页和 Code 页各一个开关。
    // 老配置里只有 inputButton，这里把它落到两页上，前端拿到的永远是分开的两个值。
    const inputButtonSwitches = resolveInputButtonSwitches(cfg);
    // ⚠ 在跑的状态必须带 pending:true。
    //   页面靠这个标记判断「还没完，再等等」；只给 reason:'pending' 的话，
    //   前端第一次轮询就会把「还在跑」当成最终结果，界面立刻说「没盖上」。
    const syncView = isInputButtonSyncPending(latestInputButtonSync)
      ? { ...latestInputButtonSync, pending: true }
      : latestInputButtonSync;
    return json({ ok: true, data: { ...cfg, inputButtonChat: inputButtonSwitches.chat, inputButtonCode: inputButtonSwitches.code, inputButton: inputButtonSwitches.chat && inputButtonSwitches.code }, userName: ownerDisplayName(), inputButtonSync: syncView });
  });

  // ═══ POST /api/display-config — 保存配图卡片显示配置 ═══
  // v0.28.0 - 合并式写入：前端只传改动的字段时保留其他配置，避免整体覆盖丢字段（坑 28）
  // v0.33.77 - 新增 sizeMode 图片尺寸档位（auto/small/medium/large），auto = 原智能自适应行为
  app.post('/api/display-config', async (c) => {
    try {
      const body = await c.req.json();
      let old = {};
      try { old = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'display-config.json'), 'utf-8')); } catch {}
      const threshold = Math.max(50, Math.min(500, Number(body.smallImageThreshold) || old.smallImageThreshold || 200));
      const validModes = ['auto', 'small', 'medium', 'large'];
      // 本机原来的两档（老配置只有 inputButton 时也要能落回来）
      const oldInputButtonSwitches = resolveInputButtonSwitches(old);
      const cfg = {
        smallImageFit: typeof body.smallImageFit === 'boolean' ? body.smallImageFit : (typeof old.smallImageFit === 'boolean' ? old.smallImageFit : true),
        smallImageThreshold: threshold,
        sizeMode: validModes.includes(body.sizeMode) ? body.sizeMode : (validModes.includes(old.sizeMode) ? old.sizeMode : 'auto'),
        // v0.34.57 - 伙伴配图自评总闸：默认开；关掉后自评既不产生也不生效，已记的账保留
        agentSelfNote: typeof body.agentSelfNote === 'boolean' ? body.agentSelfNote : (typeof old.agentSelfNote === 'boolean' ? old.agentSelfNote : true),
        // v0.2.12 - 图库排序档位：added_desc/added_asc/tagged_desc/description/untagged_first/group
        gallerySort: GALLERY_SORT_MODES.includes(body.gallerySort) ? body.gallerySort : (GALLERY_SORT_MODES.includes(old.gallerySort) ? old.gallerySort : 'added_desc'),
        // 输入栏表情按钮显隐：宿主只给按会话覆盖，改完得把已知会话同步一遍
        // 聊天页和 Code 页各一个开关；老键 inputButton 仍收，
        // 收到就同时改两页，免得老前端保存一次就把分开的两档拉平。
        inputButtonChat: typeof body.inputButtonChat === 'boolean'
          ? body.inputButtonChat
          : (typeof body.inputButton === 'boolean' ? body.inputButton : oldInputButtonSwitches.chat),
        inputButtonCode: typeof body.inputButtonCode === 'boolean'
          ? body.inputButtonCode
          : (typeof body.inputButton === 'boolean' ? body.inputButton : oldInputButtonSwitches.code),
        // 旧键只当镜像：两边都开才算开。降级到老版本时宁可两边都藏着。
        inputButton: (typeof body.inputButtonChat === 'boolean' ? body.inputButtonChat : (typeof body.inputButton === 'boolean' ? body.inputButton : oldInputButtonSwitches.chat))
          && (typeof body.inputButtonCode === 'boolean' ? body.inputButtonCode : (typeof body.inputButton === 'boolean' ? body.inputButton : oldInputButtonSwitches.code)),
      };
      atomicWriteJson(path.join(DATA_DIR, 'display-config.json'), cfg);
      // 同步失败不抹掉保存：偏好已经落盘，下次启动会再盖一遍。
      // ⚠ 这里必须传 ctx：registerRoutes 的第二个参数才是宿主给的 sdk 对象，
      //   2026-10-21 曾误写成 sdk（作用域里没有这个标识符），ReferenceError 被空 catch 吞掉，
      //   开关存进去了、按钮却一直不消失。
      //
      // 2026-10-21：同步不再挡回包。会话多的时候盖一遍要好几秒到几十秒，
      // 页面干等着只会卡在「处理中」。现在先回包（pending），同步在后台跑，
      // 结果写进 latestInputButtonSync，页面轮询 GET /api/display-config 取最终状态。
      latestInputButtonSync = { ok: false, synced: 0, failed: 0, total: 0, reason: 'pending', seq: ++inputButtonSyncSeq };
      const seq = latestInputButtonSync.seq;
      void (async () => {
        try {
          const result = await syncInputButton(ctx, { chat: cfg.inputButtonChat, code: cfg.inputButtonCode }, () => seq !== inputButtonSyncSeq);
          // 已经有更新的请求了，这次的结果作废：不许拿旧结果盖掉新状态。
          if (seq !== inputButtonSyncSeq) return;
          latestInputButtonSync = { ...result, seq };
          try {
            await ctx.logger?.info?.(`输入栏按钮显隐同步：${result.ok ? 'ok' : 'fail'} ${result.synced}/${result.total}${result.failed ? ` 失败 ${result.failed}` : ''}${result.truncated ? ` 截断 ${result.truncated}` : ''}${result.reason ? ' ' + result.reason : ''}`);
          } catch {}
        } catch (error) {
          if (seq !== inputButtonSyncSeq) return;
          latestInputButtonSync = { ok: false, synced: 0, failed: 0, total: 0, reason: 'sync-threw', error: String(error?.message || error), seq };
          try { await ctx.logger?.warn?.('输入栏按钮显隐同步抛错：' + (error?.message || error)); } catch {}
        }
      })();
      return json({ ok: true, data: cfg, inputButtonSync: { ...latestInputButtonSync, pending: true } });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ GET /api/preferences — 读取偏好 ═══
  app.get('/api/preferences', (c) => {
    const agent = c.req.query('agent') || '';
    const prefsFile = path.join(DATA_DIR, 'preferences.json');
    try {
      const raw = JSON.parse(fs.readFileSync(prefsFile, 'utf-8'));
      if (agent && raw.users[agent]) {
        return json({ ok: true, data: raw.users[agent] });
      }
      return json({ ok: true, data: raw });
    } catch {
      return json({ ok: true, data: { version: 1, users: {} } });
    }
  });

  // ═══ POST /api/preferences/correct — 纠正偏好 ═══
  // v0.33.63 - feedback_type 支持 context（记一次“这次很应景”）/ context_clear（撤销这次应景）
  app.post('/api/preferences/correct', async (c) => {
    try {
      const body = await c.req.json();
      const { agent, sticker_id, context_emotion, context_keywords, feedback_type } = body || {};
      if (!sticker_id || !feedback_type) {
        return json({ ok: false, error: '缺少必要参数' }, 400);
      }
      if (feedback_type === 'context' || feedback_type === 'context_clear') {
        const result = await applyContextFit({
          dataDir: DATA_DIR,
          stickerId: sticker_id,
          agentId: agent || 'default',
          contextEmotion: context_emotion || '',
          action: feedback_type === 'context' ? 'add' : 'clear',
        });
        if (!result.ok) return json({ ok: false, error: result.error }, result.status || 400);
        return json({ ok: true, message: feedback_type === 'context' ? '偏好已更新' : '已取消这次应景', count: result.count });
      }
      const result = await applyPreferenceFeedback({
        dataDir: DATA_DIR,
        stickerId: sticker_id,
        feedbackType: feedback_type,
        agentId: agent || 'default',
        contextEmotion: context_emotion || '',
        contextKeywords: context_keywords || '',
      });
      if (!result.ok) return json({ ok: false, error: result.error }, result.status || 400);
      return json({ ok: true, message: '偏好已更新', dislike_count: result.dislike_count });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ POST /api/preferences/update — 手动调整偏好映射 ═══
  // 支持：set_weight / remove_from_list / delete_mapping
  app.post('/api/preferences/update', async (c) => {
    try {
      const body = await c.req.json();
      const { action, agent, mapping_index, list, sticker_id, weight } = body || {};
      if (!action) return json({ ok: false, error: '缺少 action' }, 400);

      const result = await mutatePreferences({
        dataDir: DATA_DIR,
        mutator: (prefs) => {
          const agentId = agent || 'default';
          const user = prefs.users?.[agentId];
          if (!user || !Array.isArray(user.mappings) || !user.mappings[mapping_index]) {
            return { ok: false, status: 404, error: '未找到该映射' };
          }
          const mapping = user.mappings[mapping_index];

          if (action === 'set_weight') {
            const w = parseInt(weight, 10);
            if (Number.isNaN(w)) return { ok: false, status: 400, error: '权重必须是数字' };
            mapping.weight = Math.max(0, Math.min(10, w));
          } else if (action === 'remove_from_list') {
            if (!sticker_id || !list) return { ok: false, status: 400, error: '缺少 sticker_id 或 list' };
            if (list === 'preferred') {
              mapping.preferred_ids = (mapping.preferred_ids || []).filter(id => id !== sticker_id);
            } else if (list === 'vetoed') {
              mapping.vetoed_ids = (mapping.vetoed_ids || []).filter(id => id !== sticker_id);
            } else if (list === 'dislikes') {
              if (mapping.dislike_counts) delete mapping.dislike_counts[sticker_id];
            } else {
              return { ok: false, status: 400, error: 'list 必须是 preferred / vetoed / dislikes' };
            }
          } else if (action === 'delete_mapping') {
            user.mappings.splice(mapping_index, 1);
          } else {
            return { ok: false, status: 400, error: '未知 action: ' + action };
          }
          if (action !== 'delete_mapping') mapping.updated_at = new Date().toISOString();
          user.updated_at = new Date().toISOString();
          return { ok: true, message: '已更新' };
        },
      });
      return json(result, result.ok ? 200 : (result.status || 400));
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ POST /api/preferences/cleanup — 清理已删除 sticker 的偏好引用 ═══
  app.post('/api/preferences/cleanup', async (c) => {
    try {
      const meta = readMeta();
      const validIds = new Set(meta.map(s => s.id));

      const prefsFile = path.join(DATA_DIR, 'preferences.json');
      let prefs = { version: 1, users: {} };
      try { prefs = JSON.parse(fs.readFileSync(prefsFile, 'utf-8')); } catch {}

      let cleanedPrefs = 0;
      let cleanedMappings = 0;
      for (const uid in (prefs.users || {})) {
        const mappings = prefs.users[uid].mappings || [];
        const kept = [];
        for (const m of mappings) {
          const beforeP = (m.preferred_ids || []).length;
          const beforeV = (m.vetoed_ids || []).length;
          const beforeD = m.dislike_counts ? Object.keys(m.dislike_counts).length : 0;
          m.preferred_ids = (m.preferred_ids || []).filter(x => validIds.has(x));
          m.vetoed_ids = (m.vetoed_ids || []).filter(x => validIds.has(x));
          if (m.dislike_counts) {
            for (const k of Object.keys(m.dislike_counts)) {
              if (!validIds.has(k)) delete m.dislike_counts[k];
            }
          }
          cleanedPrefs += (beforeP - m.preferred_ids.length) + (beforeV - m.vetoed_ids.length)
            + (beforeD - (m.dislike_counts ? Object.keys(m.dislike_counts).length : 0));
          // 如果 mapping 偏好、排除、不喜欢计数都是空，删除整条
          const hasAny = m.preferred_ids.length > 0 || m.vetoed_ids.length > 0
            || (m.dislike_counts && Object.keys(m.dislike_counts).length > 0);
          if (!hasAny) {
            cleanedMappings += 1;
            continue;
          }
          kept.push(m);
        }
        prefs.users[uid].mappings = kept;
      }
      if (cleanedPrefs > 0 || cleanedMappings > 0) {
        atomicWriteJson(prefsFile, prefs);
      }
      // v0.33.63 - 应景账本里已删除表情包的引用一并清理
      let cleanedContext = 0;
      try {
        const ctxFile = path.join(DATA_DIR, 'context-feedback.json');
        const ctxData = JSON.parse(fs.readFileSync(ctxFile, 'utf-8'));
        for (const agentBuckets of Object.values(ctxData?.byAgent || {})) {
          if (!agentBuckets || typeof agentBuckets !== 'object') continue;
          for (const bucket of Object.values(agentBuckets)) {
            if (!bucket || typeof bucket !== 'object') continue;
            for (const k of Object.keys(bucket)) {
              if (!validIds.has(k)) {
                delete bucket[k];
                cleanedContext += 1;
              }
            }
          }
        }
        if (cleanedContext > 0) atomicWriteJson(ctxFile, ctxData);
      } catch {}
      // v0.34.57 - 伙伴自评账本里已删除表情包的引用一并清理
      let cleanedAgentFit = 0;
      try {
        const fitFile = path.join(DATA_DIR, 'agent-fit-notes.json');
        const fitData = JSON.parse(fs.readFileSync(fitFile, 'utf-8'));
        for (const contexts of Object.values(fitData?.byAgent || {})) {
          if (!contexts || typeof contexts !== 'object') continue;
          for (const [emotion, bucket] of Object.entries(contexts)) {
            if (!bucket || typeof bucket !== 'object') continue;
            for (const k of Object.keys(bucket)) {
              if (!validIds.has(k)) {
                delete bucket[k];
                cleanedAgentFit += 1;
              }
            }
            if (Object.keys(bucket).length === 0) delete contexts[emotion];
          }
        }
        if (cleanedAgentFit > 0) atomicWriteJson(fitFile, fitData);
      } catch {}
      return json({ ok: true, cleanedReferences: cleanedPrefs, cleanedMappings, cleanedContext, cleanedAgentFit, message: `已清理 ${cleanedPrefs} 条引用、${cleanedMappings} 条空映射` });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ GET /api/context-feedback — 读取应景账本（“这次很应景”记录，管理页展示） ═══
  // v0.33.63 - 结构：byAgent[agentId][contextEmotion][stickerId] = { count, lastAt }
  app.get('/api/context-feedback', (c) => {
    return json({ ok: true, data: readContextFeedback({ dataDir: DATA_DIR }) });
  });

  // ═══ POST /api/context-feedback/remove — 删除单条应景记录（管理页手动移除） ═══
  app.post('/api/context-feedback/remove', async (c) => {
    try {
      const body = await c.req.json();
      const result = await removeContextFitEntry({
        dataDir: DATA_DIR,
        agentId: body?.agentId || 'default',
        contextEmotion: body?.contextEmotion ?? body?.context ?? '',
        stickerId: body?.stickerId,
      });
      return json(result, result.ok ? 200 : (result.status || 400));
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ POST /api/context-feedback/misfit-remove — 删除单条「这次不应景」记录（管理页手动移除） ═══
  // v0.7.7 - 结构：misfits[agentId][contextEmotion][stickerId] = { count, lastAt }
  app.post('/api/context-feedback/misfit-remove', async (c) => {
    try {
      const body = await c.req.json();
      const result = await removeContextMisfitEntry({
        dataDir: DATA_DIR,
        agentId: body?.agentId || 'default',
        contextEmotion: body?.contextEmotion ?? body?.context ?? '',
        stickerId: body?.stickerId,
      });
      return json(result, result.ok ? 200 : (result.status || 400));
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ GET /api/agent-fit-notes — 读取伙伴配图自评记录（管理页只读展示） ═══
  // v0.34.57 - 结构：byAgent[agentId][contextEmotion][stickerId] = { off, on, lastAt, note }
  app.get('/api/agent-fit-notes', (c) => {
    return json({
      ok: true,
      data: {
        raw: readAgentFitNotes({ dataDir: DATA_DIR }),
        rows: listAgentFitNotes({ dataDir: DATA_DIR, limit: Number(c.req.query('limit')) || 200 }),
      },
    });
  });

  // ═══ POST /api/agent-fit-notes/remove — 删除单条自评记录（管理页手动移除） ═══
  app.post('/api/agent-fit-notes/remove', async (c) => {
    try {
      const body = await c.req.json();
      const result = await removeAgentFitEntry({
        dataDir: DATA_DIR,
        agentId: body?.agentId || 'default',
        emotion: body?.emotion ?? body?.contextEmotion ?? '',
        stickerId: body?.stickerId,
      });
      return json(result, result.ok ? 200 : (result.status || 400));
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ GET /api/jev-shadow-log — 读取 Jev 旁路实验结果 ═══
  app.get('/api/jev-shadow-log', (c) => {
    return json({ ok: true, data: readJevShadowLog(c.req.query('limit') || 50) });
  });

  // ═══ GET /api/decision-log — 读取决策日志 ═══
  app.get('/api/decision-log', (c) => {
    const agent = c.req.query('agent') || '';
    const limit = parseInt(c.req.query('limit') || '50', 10);
    const logFile = path.join(DATA_DIR, 'decision-log.json');
    try {
      const raw = JSON.parse(fs.readFileSync(logFile, 'utf-8'));
      let entries = raw.entries || [];
      if (agent) entries = entries.filter(e => e.agent === agent);
      entries = entries.slice(-limit).reverse();
      return json({ ok: true, data: { entries }, total: entries.length });
    } catch {
      return json({ ok: true, data: { entries: [] }, total: 0 });
    }
  });

  // ════════════════════════════════════════════════════════════════
  //  v0.18.0 聊天调整表情包标签（多轮对话 + AI 提议）
  // ════════════════════════════════════════════════════════════════

  const chatSessions = new Map();
  const CHAT_SESSION_TTL = 30 * 60 * 1000; // 30 分钟无活动则过期

  function genSessionId() {
    return 'chat_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
  }

  function cleanupChatSessions() {
    const now = Date.now();
    for (const [sid, s] of chatSessions) {
      if (now - s.lastActive > CHAT_SESSION_TTL) chatSessions.delete(sid);
    }
  }

  // 确认接口的重复请求需要按字段比较，不能依赖对象键顺序。
  const CHAT_PATCH_FIELDS = ['description', 'semantic_description', 'emotion', 'scene', 'keywords', 'occasion'];
  function sameChatTagPatch(a, b) {
    const fields = CHAT_PATCH_FIELDS;
    return fields.every((field) => {
      const aHas = Object.prototype.hasOwnProperty.call(a || {}, field);
      const bHas = Object.prototype.hasOwnProperty.call(b || {}, field);
      if (aHas !== bHas) return false;
      return !aHas || JSON.stringify(a[field]) === JSON.stringify(b[field]);
    });
  }

  function chatTagPatchMatchesSticker(sticker, patch) {
    const tags = sticker?.tags || {};
    const current = {
      description: sticker?.description || '',
      semantic_description: sticker?.semantic_description || '',
      emotion: tags.emotion || [],
      scene: tags.scene || [],
      keywords: tags.keywords || [],
      // v0.8.4 - 场合锁也参与幂等比对，否则带 occasion 的建议重试会永远对上
      occasion: sticker?.occasion || [],
    };
    const fields = CHAT_PATCH_FIELDS;
    const present = fields.filter((field) => Object.prototype.hasOwnProperty.call(patch || {}, field));
    return present.length > 0 && present.every((field) => JSON.stringify(current[field]) === JSON.stringify(patch[field]));
  }

  function scheduleConfirmedSessionExpiry(sessionId, session) {
    const expire = () => {
      if (chatSessions.get(sessionId) !== session) return;
      const remaining = CHAT_SESSION_TTL - (Date.now() - session.lastActive);
      if (remaining <= 0) {
        chatSessions.delete(sessionId);
        return;
      }
      const timer = setTimeout(expire, remaining + 10);
      timer.unref?.();
    };
    const timer = setTimeout(expire, CHAT_SESSION_TTL + 10);
    timer.unref?.();
  }

  // 调用 content analysis 模型（Hana 选定模型直连，fallback 自定义 API）
  async function callTextModel(messages, opts = {}) {
    const cfg = opts.config && typeof opts.config === 'object'
      ? { ...readTextConfig(), ...opts.config }
      : readTextConfig();
    if (!cfg.enabled) return { ok: false, error: '内容分析模型未启用，请在设置中启用' };

    if (cfg.source === 'hana') {
      if (!cfg.providerId || !cfg.modelId) {
        return { ok: false, error: '请先在设置中选择内容分析模型' };
      }
      // utility:call-text 只解析全局 utility 角色，会静默忽略 providerId/modelId。
      // 标签聊天必须实际调用插件配置的模型，并对思考型模型关闭思考，
      // 否则低 maxTokens 时宿主剥掉思考后会得到“无正文”。
      return callConfiguredTextModel(ctx, cfg, messages, {
        maxTokens: opts.maxTokens ?? 800,
        temperature: opts.temperature ?? 0.5,
        timeoutMs: opts.timeoutMs ?? 30000,
        reasoningEffort: opts.reasoningEffort,
        signal: opts.signal,
      });
    }

    if (cfg.source === 'custom') {
      if (!cfg.customBaseUrl || !cfg.customApiKey || !cfg.customModel) {
        return { ok: false, error: '请先在设置中配置自定义模型' };
      }
      try {
        const resp = await fetch(`${cfg.customBaseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${cfg.customApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: cfg.customModel,
            messages,
            max_tokens: opts.maxTokens ?? 800,
            temperature: opts.temperature ?? 0.5,
          }),
          signal: AbortSignal.timeout(opts.timeoutMs || 30000),
        });
        if (!resp.ok) {
          const t = await resp.text().catch(() => '');
          return { ok: false, error: `模型 HTTP ${resp.status}: ${t.substring(0, 200)}` };
        }
        const data = await resp.json();
        const text = extractTextResponse(data, 'openai-completions');
        if (!text) return { ok: false, error: '模型返回空正文（仅思考）' };
        return { ok: true, data: text };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }

    return { ok: false, error: '未知的模型来源' };
  }

  // v0.34.9 - 短聊天先用小预算，思考耗尽时只重试一次并放大正文预算。
  // 部分兼容网关不会真正关闭 DeepSeek 思考，单靠 thinking.disabled 不够。
  const CHAT_MAX_TOKENS = [900, 2400];
  async function callChatTextModel(messages, config) {
    let result;
    for (let i = 0; i < CHAT_MAX_TOKENS.length; i++) {
      result = await callTextModel(messages, {
        maxTokens: CHAT_MAX_TOKENS[i],
        temperature: 0.6,
        reasoningEffort: 'low',
        config,
      });
      if (result.ok) return result;
      if (i === CHAT_MAX_TOKENS.length - 1 || !isRetriableTextCallError(result.error)) break;
      ctx?.log?.warn?.('[biaoqingbao] 配图聊天正文为空，改用更大预算重试');
    }
    return result;
  }

  // 系统 prompt：指导 AI 怎么跟用户聊标签调整
  // v0.1.29 - 入口从「图库列表里的按钮」换到了聊天流卡片上（用户点完「不喜欢」后点「和小花聊聊」）：
  // 把场景说清楚，并明确「不喜欢」可能指两件事（标签认错了 / 这张图跟当时聊的话题不搭），先分清再动手。
  const STICKER_CHAT_PROMPT = `你是表情包使用反馈的伙伴。用户在聊天里对一张表情包点了「不喜欢」，现在想聊聊这张图哪里不合适。

你手上已经有三份材料，不用再问用户重讲：
- 【当前标签】：这张图现在被标成什么
- 【这次配图的现场】：谁配的这张图、配图时判断的情绪、落在哪一轮对话。情绪是配图那一方（也就是你）判断出来的，用户从没说过；所以说话时要写「我配这张图时判断的是……」，不能写成「你想表达的是……」。写着「就是这一次」的话，那就是用户刚看到的那一手
- 【这张图的账】：被喜欢过几次、被点过几次不喜欢、在哪些场景被夸过应景或被说过不应景

你的能力边界：
- 你看不到图片，不要凭空想象画面里有什么；但当时是什么情绪、用在哪句话后面，你是知道的
- 用户说的「不合适」有三种可能：标签认错了、这张图本身不行、只是这一手场合不对。先从现场和账判断是哪一种，实在判不出来再问一句
- 如果现场的情绪和标签里的场景对不上（比如这次是释然，标签里只有晚安），先把这个矛盾指出来，它通常就是问题本身
- 用户抱怨「不搭」时，先认清这是你自己那一次配得不对，不是用户发错了图，也不要把情绪归到用户头上
- 如果用户只是这一手场合不对，别建议改图，也别劝他拉黑；说清「这次不该用它」。但用户明确说「这张以后只在早上用」「别在中午拿这张出来」这类，那是要加限用场合（occasion），照做，别去改情绪/场景。
- 如果用户其实是不想再看到这张图，就直说这一点，告诉他不用改标签也能生效，不要硬改
- 用户说的不够清楚就直接问，别猜

对话节奏：
- 多轮对话很正常，用户可能解释、追问、否定你的建议
- 用自然语言跟用户聊，不要每轮都急着出修改方案
- 达成共识时才输出修改建议块（用 <suggestion> 标签包裹 JSON）
- 改动越小越好：拿不准的字段保持原样

输出格式：
1. 自然语言回复在前：表达理解、说你的看法、给建议或追问
2. 如果达成共识（用户认可你的调整方向），在回复末尾追加修改建议块：

<suggestion>
{"description":"新描述","semantic_description":"新语义描述","emotion":["新情绪"],"scene":["新场景"],"keywords":["新关键词"],"occasion":["新场合"]}
</suggestion>

字段要求：
- description: 一句话描述，10-25 字
- semantic_description: 30-50 字，描述这张图适合在什么场景回复什么内容
- emotion: 1-3 个具体情绪词（委屈、撒娇、得意、社死），不要行为描述
- scene: 每个不超过 4 个字（催回复、吐槽、早安、安慰）
- keywords: 6-10 个词，画面元素词 + 使用情境词（这张图适合在聊什么话题/情境时发，如 加班、早起、催回复）
- occasion: 限用场合，可选值只有 早安、晚安、生日、节日、恭喜。只有画面里写的字把这张图钉死在某个场合时才填（如画面写着「早安」「晚安」「生日快乐」）；填了它，这张图就只会在那个场合出现，别处一律不出。用户说「这张以后只在早上用」属于这一类。用户说「这张别的场合也能用」就给空数组。没聊到这件事时保持原样，不要自己加。
注意：
- 没变化的字段也要写，保持 JSON 完整
- 输出 <suggestion> 后用户点了确认就会写入，所以要谨慎，只在用户明确同意时输出
- 如果用户还在犹豫/追问/否定，只用自然语言回复，不要加 <suggestion>`;

  // v0.1.30 - 聊天用哪台模型。默认跟随这位伙伴当前在用的对话模型（用户定的：不要让用户先去配一台）。
  // 优先级：
  //   ① 跟随当前伙伴（agents/<id>/config.yaml 的 models.chat）——默认就该是这个
  //   ② 用户主动填的自定义 API（他自己填的凭据，尊重）
  //   ③ 设置里明确选过的内容分析模型（拿不到伙伴模型时才当兜底）
  //   ④ 模型目录里第一个可用的文本模型（再兜一层，总比聊不起来强）
  // 全拿不到才返回 null，由调用方给人话。
  function resolveChatModelConfig(agentId) {
    const cfg = readTextConfig();
    const own = readAgentChatModel(agentId);
    if (own) {
      return { ...cfg, source: 'hana', enabled: true, providerId: own.providerId, modelId: own.modelId };
    }
    if (cfg.source === 'custom' && cfg.customBaseUrl && cfg.customApiKey && cfg.customModel) {
      return { ...cfg, enabled: true };
    }
    if (cfg.enabled && cfg.providerId && cfg.modelId) {
      return { ...cfg, source: 'hana', enabled: true };
    }
    for (const group of getAvailableTextModels()) {
      const first = group?.models?.[0];
      if (group?.providerId && first?.id) {
        return { ...cfg, source: 'hana', enabled: true, providerId: group.providerId, modelId: first.id };
      }
    }
    return null;
  }

  // ── POST /api/sticker/chat ──
  // v0.7.7 - 把这张图的账摆给模型看：除了标签字面，它还得知道这张图被怎么用过、被夸过还是被嫌过。
  // 只读本地账本，不发请求；任何一项读不到就少说一项，不编。
  function buildStickerLedgerText({ dataDir, agentId, stickerId }) {
    // 图库页那个「和小花聊聊」入口没有卡片记录，agentId 会是空串；
    // 拿空 id 去查账只会得到“什么都没有”，写成“没有任何偏好记录”就是说了假话。宁可不说。
    if (!agentId) return '';
    const parts = [];
    try {
      const prefs = JSON.parse(fs.readFileSync(path.join(dataDir, 'preferences.json'), 'utf8'));
      const mappings = Array.isArray(prefs?.users?.[agentId]?.mappings) ? prefs.users[agentId].mappings : [];
      let liked = 0;
      let vetoed = 0;
      let disliked = 0;
      const dislikeCtx = [];
      for (const m of mappings) {
        const ctx = String(m?.context?.emotion || '') || '（未分场景）';
        if ((m.preferred_ids || []).includes(stickerId)) liked += 1;
        if ((m.vetoed_ids || []).includes(stickerId)) vetoed += 1;
        const dc = Number(m?.dislike_counts?.[stickerId] || 0);
        if (dc > 0) {
          disliked += dc;
          dislikeCtx.push(ctx + '×' + dc);
        }
      }
      const bits = [
        liked ? '被喜欢过 ' + liked + ' 次' : '',
        disliked ? '被点过不喜欢 ' + disliked + ' 次' + (dislikeCtx.length ? '（' + dislikeCtx.join('、') + '）' : '') : '',
        vetoed ? '已被拉黑' : '',
      ].filter(Boolean);
      parts.push('整体：' + (bits.length ? bits.join('，') : '没有任何整体偏好记录'));
    } catch {}
    try {
      const cf = JSON.parse(fs.readFileSync(path.join(dataDir, 'context-feedback.json'), 'utf8'));
      const fit = [];
      const misfit = [];
      for (const [ctx, bucket] of Object.entries(cf?.byAgent?.[agentId] || {})) {
        const count = Number(bucket?.[stickerId]?.count || 0);
        if (count > 0) fit.push(ctx + '×' + count);
      }
      for (const [ctx, bucket] of Object.entries(cf?.misfits?.[agentId] || {})) {
        const count = Number(bucket?.[stickerId]?.count || 0);
        if (count > 0) misfit.push(ctx + '×' + count);
      }
      if (fit.length) parts.push('场景里被夸过应景：' + fit.join('、'));
      if (misfit.length) parts.push('场景里被说过不应景：' + misfit.join('、'));
    } catch {}
    return parts.length ? '\n\n【这张图的账】\n' + parts.join('\n') : '';
  }

  app.post('/api/sticker/chat', async (c) => {
    try {
      cleanupChatSessions();

      const body = await c.req.json();
      const { sticker_id, message, session_id } = body || {};
      if (!sticker_id || !message) return json({ ok: false, error: '缺少 sticker_id 或 message' }, 400);

      const meta = readMeta();
      const sticker = meta.find(s => s.id === sticker_id);
      if (!sticker) return json({ ok: false, error: '表情包不存在' }, 404);

      // v0.1.29 - 卡片聊天会多带一个 card_id：这张卡对应的图必须就是它自己说的那张。
      // 前端带着 A 卡的编号跟 B 图聊（或者自己搞混），改错图比报错难查得多。
      const cardId = String(body?.card_id || '').trim();
      const cardRecord = cardId ? readMessageCard(DATA_DIR, cardId) : null;
      if (cardRecord && cardRecord.stickerId && cardRecord.stickerId !== sticker_id) {
        return json({ ok: false, error: '这张卡片跟图片对不上，收起聊天重开一次' }, 409);
      }
      const agentId = String(cardRecord?.agentId || '').trim();

      // v0.1.30 - 默认跟随这位伙伴当前在用的对话模型
      const modelConfig = resolveChatModelConfig(agentId);
      if (!modelConfig) {
        return json({ ok: false, error: '没找到能聊天的模型：先去设置里给这位伙伴选一个对话模型' }, 409);
      }

      // 获取或创建 session
      let sid = session_id;
      let session;
      if (sid && chatSessions.has(sid) && chatSessions.get(sid).sticker_id === sticker_id && !chatSessions.get(sid).confirmed_tags) {
        session = chatSessions.get(sid);
      } else {
        sid = genSessionId();
        // v0.1.30 - 会话只活在内存里，宿主重启或隔久了就没了；卡片记录里存着聊天记录，
        // 用最近几轮把上下文接回来，用户接着聊不会突然断片。
        const previousChat = readMessageCardChat(cardRecord);
        const history = (previousChat?.messages || [])
          .slice(-10)
          .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }));
        session = { sticker_id, history, lastActive: Date.now() };
        chatSessions.set(sid, session);
      }

      session.history.push({ role: 'user', content: message });
      session.lastActive = Date.now();

      // 构造当前标签的描述（系统消息里告诉 AI）
      const tags = sticker.tags || {};
      const currentTagsText = [
        '【当前标签】',
        '描述：' + (sticker.description || '（无）'),
        '语义描述：' + (sticker.semantic_description || '（无）'),
        '情绪：' + ((tags.emotion || []).join('、') || '（无）'),
        '场景：' + ((tags.scene || []).join('、') || '（无）'),
        '关键词：' + ((tags.keywords || []).join('、') || '（无）'),
        // v0.8.4 - 场合锁：模型得知道自己现在锁了什么，否则聊到「这张怎么别处也发」会摸不着
        '限用场合：' + ((sticker.occasion || []).join('、') || '（无，任何场合都能用）'),
      ].join('\n');

      // v0.18.0 - 历史定位：找这张图最近一次何时何地发的，拿当时那段对话作为参考
      // v0.7.7 - 补上「本次现场」与这张图的账。三段各自 try：任何一段读不到，
      // 只少说那一句，不能把已经拿到的现场一起打包丢掉。
      let usageContextText = '';
      const contextErrors = [];
      {
        const parts = [];

        try {
          const sceneLines = [];
          // v0.7.7 - 用第一人称写：这段是给「正在聊天的那个伙伴」看的，写「伙伴」容易被理解成对面的人。
          // 配图的情绪也是伙伴自己判的，不是用户说的，否则模型会把「恍然」按到用户头上。
          if (cardRecord?.sender === 'partner') {
            sceneLines.push('这张图是我在回复里自己配的，不是用户发来的；用户没提过要配图，也没说过下面这个情绪');
            if (cardRecord?.emotion) sceneLines.push('我配这张图时判断的情绪：' + String(cardRecord.emotion));
          } else if (cardRecord?.sender) {
            sceneLines.push('这张图是用户发来的，不是我自己挑的');
            if (cardRecord?.emotion) sceneLines.push('当时的情绪语境：' + String(cardRecord.emotion));
          } else if (cardRecord?.emotion) {
            sceneLines.push('当时的情绪语境：' + String(cardRecord.emotion));
          }
          if (cardRecord?.createdAt) sceneLines.push('发出时间：' + String(cardRecord.createdAt));
          if (sceneLines.length) parts.push('\n\n【这次配图的现场】\n' + sceneLines.join('\n'));
        } catch (error) {
          contextErrors.push('scene: ' + (error?.message || error));
        }

        try {
          const cardTs = Date.parse(String(cardRecord?.createdAt || '')) || 0;
          const logRaw = fs.readFileSync(path.join(DATA_DIR, 'decision-log.json'), 'utf-8');
          const logData = JSON.parse(logRaw);
          const entries = (logData.entries || [])
            .filter(e => e.sticker_id === sticker_id && e.session_path && e.context_ts)
            .sort((a, b) => (b.context_ts || 0) - (a.context_ts || 0));

          for (const entry of entries) {
            const sessionFile = resolveLoggedSessionPath(entry.session_path);
            // 宿主的 Node 权限模型下，读未授权的会话目录会抛 ERR_ACCESS_DENIED，
            // 而 fs.existsSync 也会跟着抛。包起来：读不了就跳过这一条，不能连累现场和账。
            let sessionReadable = false;
            try { sessionReadable = !!sessionFile && fs.existsSync(sessionFile); } catch { sessionReadable = false; }
            if (!sessionReadable) continue;
            const found = findMessageNearTs(sessionFile, entry.context_ts, 'assistant');
            if (!found) continue;

            const beforeText = found.before ? extractMessageText(found.before.content) : '';
            const targetText = extractMessageText(found.target.content);
            const afterText = found.after ? extractMessageText(found.after.content) : '';
            const trim = (s) => s.length > 200 ? s.slice(0, 200) + '…' : s;
            // 卡片发出前后 15 分钟内的记录，就是用户现在拿来说的这一张；更早的才算「上次」。
            const nearThisCard = cardTs > 0 && Math.abs(Number(entry.context_ts) - cardTs) < 15 * 60 * 1000;

            parts.push([
              nearThisCard ? '\n【就是这一次：用户刚看到的这一手】' : '\n【这张图上一次被使用的语境】',
              '时间：' + entry.ts,
              entry.emotion ? '当时选它的情绪：' + String(entry.emotion) : '',
              beforeText ? '上一轮用户说：' + trim(beforeText) : '',
              '这张图出现在助手回复里：' + trim(targetText),
              afterText ? '下一轮对话：' + trim(afterText) : '',
            ].filter(Boolean).join('\n'));
            break; // 只用最近的这一条
          }
        } catch (error) {
          contextErrors.push('log: ' + [error?.code, error?.path, error?.message || String(error)].filter(Boolean).join(' | '));
        }

        try {
          const ledgerText = buildStickerLedgerText({ dataDir: DATA_DIR, agentId, stickerId: sticker_id });
          if (ledgerText) parts.push(ledgerText);
        } catch (error) {
          contextErrors.push('ledger: ' + (error?.message || error));
        }

        usageContextText = parts.join('');

        // v0.7.7 - 排障用：只记段落名、长度和失败原因，不记聊天正文。
        try {
          appendBoundedLog(path.join(DATA_DIR, 'chat-context-debug.log'), JSON.stringify({
            at: new Date().toISOString(),
            sticker_id,
            agent: agentId,
            hasCard: !!cardRecord,
            emotion: String(cardRecord?.emotion || ''),
            segments: ['这次配图的现场', '就是这一次', '上一次', '这张图的账'].filter((name) => usageContextText.includes(name)),
            contextChars: usageContextText.length,
            errors: contextErrors,
            systemChars: (STICKER_CHAT_PROMPT + '\n\n' + currentTagsText + usageContextText).length,
          }) + '\n');
        } catch { /* 记不上不影响聊天 */ }
      }

      const messages = [
        { role: 'system', content: STICKER_CHAT_PROMPT + '\n\n' + currentTagsText + usageContextText },
        ...session.history,
      ];

      const result = await callChatTextModel(messages, modelConfig);
      if (!result.ok) {
        // 保留会话号，前端后续点“继续”时还能沿用本轮上下文。
        return json({ ok: false, session_id: sid, error: result.error }, 500);
      }

      const rawReply = result.data || '';
      session.history.push({ role: 'assistant', content: rawReply });

      // 截断历史，避免太长（保留最近 20 条 = 10 轮）
      if (session.history.length > 20) {
        session.history = session.history.slice(-20);
      }
      session.lastActive = Date.now();

      // 提取 <suggestion> 块
      let suggestion = null;
      const sugMatch = rawReply.match(/<suggestion>([\s\S]*?)<\/suggestion>/);
      if (sugMatch) {
        try {
          const parsed = JSON.parse(sugMatch[1].trim());
          if (parsed && typeof parsed === 'object') {
            suggestion = {
              description: String(parsed.description || sticker.description || '').trim(),
              semantic_description: String(parsed.semantic_description || sticker.semantic_description || '').trim(),
              emotion: Array.isArray(parsed.emotion) ? parsed.emotion.filter(Boolean).map(String) : (tags.emotion || []),
              scene: Array.isArray(parsed.scene) ? parsed.scene.filter(Boolean).map(String).map(s => s.slice(0, 4)) : (tags.scene || []),
              keywords: Array.isArray(parsed.keywords) ? parsed.keywords.filter(Boolean).map(String) : (tags.keywords || []),
              // v0.8.4 - 场合锁：模型给了就按词表归一，没给就沿用当前值。
              // 给了空数组是「取消限制」，不能当成「没说话」。
              occasion: Object.prototype.hasOwnProperty.call(parsed, 'occasion')
                ? [...occasionSet(Array.isArray(parsed.occasion) ? parsed.occasion.map(String) : [])]
                : [...occasionSet(sticker.occasion || [])],
            };
          }
        } catch (e) {
          ctx?.log?.warn?.('[biaoqingbao] suggestion JSON 解析失败:', e.message);
        }
      }

      // 清理回复中的 <suggestion> 标签，前端展示更干净
      const cleanReply = rawReply.replace(/<suggestion>[\s\S]*?<\/suggestion>/g, '').trim();

      const oldTagsSnapshot = {
        description: sticker.description || '',
        semantic_description: sticker.semantic_description || '',
        emotion: tags.emotion || [],
        scene: tags.scene || [],
        keywords: tags.keywords || [],
        // v0.8.4 - 前端拿它渲染「改前/改后」对照
        occasion: sticker.occasion || [],
      };

      // v0.1.30 - 聊天记录落进卡片记录：卡片被宿主重放（切窗口回来、App 重装）后还能接着看、接着聊。
      // 它只活到「确认修改」那一刻——标签写完就销案，不长期存。
      if (cardId) {
        try {
          const fresh = readMessageCard(DATA_DIR, cardId) || cardRecord;
          const previousChat = readMessageCardChat(fresh) || { messages: [], oldTags: null, dropped: [] };
          saveMessageCardChat(DATA_DIR, fresh, {
            messages: [...previousChat.messages, { role: 'user', text: message }, { role: 'bot', text: cleanReply }].slice(-40),
            suggestion: suggestion || null,
            oldTags: suggestion ? oldTagsSnapshot : previousChat.oldTags,
            dropped: suggestion ? [] : previousChat.dropped,
          });
        } catch (error) {
          // 记录写不上不影响这轮聊天，但要留痕（不然「有记录」会静默地不生效）
          ctx?.log?.warn?.('[biaoqingbao] 聊天记录写入失败：' + (error?.message || error));
        }
      }

      // v0.25.0 - 附带旧标签，前端（配图卡片内联聊天）可直接渲染修改前后对照
      return json({ ok: true, session_id: sid, reply: cleanReply, suggestion, old_tags: oldTagsSnapshot });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] chat error:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ── POST /api/sticker/chat/confirm ──
  app.post('/api/sticker/chat/confirm', async (c) => {
    try {
      const body = await c.req.json();
      const { session_id, sticker_id, new_tags } = body || {};
      if (!sticker_id || !new_tags) return json({ ok: false, error: '缺少 sticker_id 或 new_tags' }, 400);
      if (typeof new_tags !== 'object' || Array.isArray(new_tags)) return json({ ok: false, error: 'new_tags 必须是对象' }, 400);

      // 确认必须绑定仍在 TTL 内的聊天会话；不能把这个端点当成任意改标签接口。
      if (!session_id) return json({ ok: false, error: '缺少有效聊天会话，请重新聊聊这张图' }, 400);
      const session = chatSessions.get(session_id);
      if (!session) {
        return json({ ok: false, error: '聊天会话已过期，请重新聊聊这张图' }, 409);
      }
      if (session.sticker_id !== sticker_id) {
        return json({ ok: false, error: '会话与表情包不匹配' }, 400);
      }

      return await enqueueUploadWrite(async () => {
      const meta = readMeta();
      const idx = meta.findIndex(s => s.id === sticker_id);
      if (idx < 0) return json({ ok: false, error: '表情包不存在' }, 404);

      const sticker = meta[idx];

      // v0.26.0 教学样本：快照确认前的名字/描述（聊天式改标签也是用户显式教学）
      const before = {
        keywords: (sticker.tags?.keywords || []).slice(),
        description: sticker.description || '',
      };

      // v0.25.0 - new_tags 白名单严格校验：只接受已知字段，类型/长度全部收紧，防脏数据入库
      const cleanTags = {};
      if (new_tags.description !== undefined) {
        if (typeof new_tags.description !== 'string') return json({ ok: false, error: 'description 必须是字符串' }, 400);
        cleanTags.description = new_tags.description.trim().slice(0, 100);
      }
      if (new_tags.semantic_description !== undefined) {
        if (typeof new_tags.semantic_description !== 'string') return json({ ok: false, error: 'semantic_description 必须是字符串' }, 400);
        cleanTags.semantic_description = new_tags.semantic_description.trim().slice(0, 300);
      }
      const cleanTagList = (v, maxCount, itemMaxLen) => {
        if (!Array.isArray(v)) return null;
        return v.map(s => String(s).trim().slice(0, itemMaxLen)).filter(Boolean).slice(0, maxCount);
      };
      if (new_tags.emotion !== undefined) {
        const list = cleanTagList(new_tags.emotion, 5, 30);
        if (list === null) return json({ ok: false, error: 'emotion 必须是数组' }, 400);
        cleanTags.emotion = list;
      }
      if (new_tags.scene !== undefined) {
        const list = cleanTagList(new_tags.scene, 8, 4);
        if (list === null) return json({ ok: false, error: 'scene 必须是数组' }, 400);
        cleanTags.scene = list;
      }
      if (new_tags.keywords !== undefined) {
        const list = cleanTagList(new_tags.keywords, 12, 30);
        if (list === null) return json({ ok: false, error: 'keywords 必须是数组' }, 400);
        cleanTags.keywords = list;
      }
      if (new_tags.occasion !== undefined) {
        if (!Array.isArray(new_tags.occasion)) return json({ ok: false, error: 'occasion 必须是数组' }, 400);
        // v0.8.4 - 只收词表内的场合组名：模型编个「工作日」也进不了库，
        // 否则一个词表外的值等于把这张图锁死在不存在的场合里。
        cleanTags.occasion = [...occasionSet(new_tags.occasion.map(s => String(s).trim()).filter(Boolean))];
      }

      // 回包可能在写入后丢失，保留短期确认状态让同一建议安全重试。
      if (session.confirmed_tags) {
        if (sameChatTagPatch(session.confirmed_tags, cleanTags) && chatTagPatchMatchesSticker(sticker, cleanTags)) {
          session.lastActive = Date.now();
          return json({
            ok: true,
            message: '已修改',
            already_applied: true,
            vector_regenerated: false,
            vector_error: null,
            sticker: meta[idx],
          });
        }
        return json({ ok: false, error: '这个聊天会话已经确认过另一份修改，请重新聊聊这张图' }, 409);
      }

      // 更新标签（保留原有字段，只覆盖 new_tags 里提供的）
      if (cleanTags.description !== undefined) sticker.description = cleanTags.description;
      if (cleanTags.semantic_description !== undefined) sticker.semantic_description = cleanTags.semantic_description;
      sticker.tags = sticker.tags || {};
      if (cleanTags.emotion !== undefined) sticker.tags.emotion = cleanTags.emotion;
      if (cleanTags.scene !== undefined) sticker.tags.scene = cleanTags.scene;
      if (cleanTags.keywords !== undefined) sticker.tags.keywords = cleanTags.keywords;
      // v0.8.4 - 场合锁：空数组就是取消限制，把字段摘掉而不是留一个空数组
      if (cleanTags.occasion !== undefined) {
        if (cleanTags.occasion.length) sticker.occasion = cleanTags.occasion;
        else delete sticker.occasion;
      }
      sticker.tagged_at = new Date().toISOString();

      writeMeta(meta);
      // 不立即删除 session：确认回包丢失时，重复点击同一建议必须能返回 already_applied。
      session.confirmed_tags = cleanTags;
      session.lastActive = Date.now();
      scheduleConfirmedSessionExpiry(session_id, session);

      // v0.1.30 - 标签写完了，这次调整的聊天记录（聊了啥、给的建议、哪几条不要）就没用了，
      // 当场销案：卡片重放后回到干净的三键状态，不留旧账。
      const confirmCardId = String(body?.card_id || '').trim();
      if (confirmCardId) {
        try {
          const confirmCard = readMessageCard(DATA_DIR, confirmCardId);
          if (confirmCard && readMessageCardChat(confirmCard)) saveMessageCardChat(DATA_DIR, confirmCard, null);
        } catch (error) {
          ctx?.log?.warn?.('[biaoqingbao] 聊天记录清理失败：' + (error?.message || error));
        }
      }

      // v0.26.0：用户改了名字/描述 → 记教学样本（异步，不影响确认响应）
      const afterKw = sticker.tags?.keywords || [];
      const afterDesc = sticker.description || '';
      if (JSON.stringify(before.keywords) !== JSON.stringify(afterKw) || before.description !== afterDesc) {
        upsertTeachingSample(sticker_id, { description: afterDesc, keywords: afterKw, semanticDescription: sticker.semantic_description || '' })
          .catch(() => {});
      }

      // v0.34.6 - 单图重算 embedding 改为异步（不阻塞确认响应）：
      //   之前 embed API（siliconflow）慢或超时会卡住 confirm 端点 30s+，
      //   前端 fetch 无超时等不到响应，误报「网络开小差」（实际标签已改成功）。
      //   现在确认秒回成功，向量重算后台进行；重算结果只在日志里记录，
      //   不影响用户看到的确认结果。
      void (async () => {
        try {
          let vectorOk = false;
          let vectorError = null;
          if (sticker.semantic_description && sticker.semantic_description.trim()) {
            const embResult = await generateEmbeddings(sticker.semantic_description, ctx);
            if (embResult.ok && embResult.data[0]) {
              const { model: currentModel, dimensions: currentDims } = resolveEmbeddingApi();
              // 读改写进图库写队列：网络那一步在队列外，落盘那一步在队列内重读最新。
              // 否则重算期间别处（跨应用收图、批量识图）刚写进去的向量，会被这份旧快照整份盖掉。
              await enqueueStickerDataWrite(() => {
                const vectorsData = readVectors();
                if (vectorsData.model && currentModel && vectorsData.model !== currentModel) {
                  vectorError = `向量模型已更换（${vectorsData.model} → ${currentModel}），请到图库页「图库语义索引」里整体重算`;
                  ctx?.log?.warn?.('[biaoqingbao] 单条重算被跳过:', vectorError);
                  return;
                }
                if (!vectorsData.vectors) vectorsData.vectors = {};
                vectorsData.vectors[sticker_id] = embResult.data[0];
                vectorsData.generated_at = new Date().toISOString();
                if (!vectorsData.model) vectorsData.model = currentModel || '';
                if (!vectorsData.dimensions) vectorsData.dimensions = currentDims || 0;
                writeVectors(vectorsData);
                vectorOk = true;
              });
            } else {
              vectorError = embResult.error;
              ctx?.log?.warn?.('[biaoqingbao] 重算向量失败:', embResult.error);
            }
          } else {
            await enqueueStickerDataWrite(() => {
              const vectorsData = readVectors();
              if (vectorsData.vectors && vectorsData.vectors[sticker_id]) {
                delete vectorsData.vectors[sticker_id];
                vectorsData.generated_at = new Date().toISOString();
                writeVectors(vectorsData);
                vectorOk = true;
              }
            });
          }
          ctx?.log?.info?.(`[biaoqingbao] sticker ${sticker_id} 标签已修改（vector: ${vectorOk ? 'ok' : 'fail'}）`);
        } catch (e) {
          ctx?.log?.warn?.('[biaoqingbao] 异步向量重算异常:', e.message);
        }
      })();

      return json({
        ok: true,
        message: '已修改',
        vector_regenerated: false,
        vector_error: null,
        sticker: meta[idx],
      });
      });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] confirm error:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ── POST /api/sticker/chat/close — 手动清理会话 ──
  // v0.1.30 - 卡片侧不再调它了：收起面板要留着记录才能「接着聊」。
  // 口子留着给外部/将来用（会话本来也有 30 分钟 TTL，不清也会自己过期）。
  app.post('/api/sticker/chat/close', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const sid = body?.session_id;
      if (sid && chatSessions.has(sid)) {
        chatSessions.delete(sid);
        return json({ ok: true, message: 'session 已清理' });
      }
      return json({ ok: true, message: '无需清理' });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ════════════════════════════════════════════════════════════════
  //  v0.18.0 历史定位：根据 sticker_id 查找到那次发图所在的对话消息
  // 隐私安全：只返回拼接后的对话摘要，不返回原始字段
  // ════════════════════════════════════════════════════════════════

  // 新记录保存相对 HANA_HOME 的路径；旧版绝对路径继续兼容读取。
  function resolveLoggedSessionPath(storedPath) {
    if (!storedPath) return '';
    return path.isAbsolute(storedPath) ? storedPath : path.join(HANA_HOME, storedPath);
  }

  // 在 session jsonl 文件里按 context_ts 找最近的那条消息
  function findMessageNearTs(jsonlPath, targetTs, roleFilter = 'assistant') {
    try {
      if (!fs.existsSync(jsonlPath)) return null;
      const content = fs.readFileSync(jsonlPath, 'utf-8');
      const lines = content.split('\n').filter(Boolean);
      let best = null;
      let bestDiff = Infinity;
      const messages = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          // 尝试各种可能的时间戳字段
          const ts = obj.ts || obj.timestamp || obj.createdAt || obj.time;
          if (!ts) continue;
          const objTs = typeof ts === 'number' ? ts : new Date(ts).getTime();
          if (isNaN(objTs)) continue;
          messages.push({ ts: objTs, role: obj.role, content: obj.content });
        } catch {}
      }
      // 找时间最接近的、role 匹配的
      for (const m of messages) {
        if (m.role !== roleFilter) continue;
        const diff = Math.abs(m.ts - targetTs);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = m;
        }
      }
      if (!best) return null;

      // 找前后各 1 条作为上下文
      const idx = messages.findIndex(m => m.ts === best.ts && m.role === best.role);
      const before = idx > 0 ? messages[idx - 1] : null;
      const after = idx < messages.length - 1 ? messages[idx + 1] : null;

      return { before, target: best, after, diffMs: bestDiff };
    } catch (e) {
      return null;
    }
  }

  // 提取消息文本（处理 string / array content）
  function extractMessageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter(p => p?.type === 'text')
        .map(p => p.text || '')
        .join('\n')
        .trim();
    }
    return '';
  }

  // ── GET /api/sticker/context?sticker_id=xxx ──
  app.get('/api/sticker/context', (c) => {
    try {
      const stickerId = c.req.query('sticker_id');
      if (!stickerId) return json({ ok: false, error: '缺少 sticker_id' }, 400);

      // 读 decision-log，找最近的 entry
      let logData;
      try {
        logData = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'decision-log.json'), 'utf-8'));
      } catch {
        return json({ ok: false, error: 'decision-log 为空或不存在' }, 404);
      }

      const entries = (logData.entries || [])
        .filter(e => e.sticker_id === stickerId && e.session_path && e.context_ts)
        .sort((a, b) => (b.context_ts || 0) - (a.context_ts || 0));

      if (entries.length === 0) {
        return json({
          ok: true,
          data: {
            found: false,
            reason: '没找到带定位信息的发图记录（旧记录可能没有 session_path/context_ts）',
          },
        });
      }

      // 优先找最近的；如果文件不存在了再 fallback
      for (const entry of entries) {
        const sessionFile = resolveLoggedSessionPath(entry.session_path);
        if (!sessionFile || !fs.existsSync(sessionFile)) continue;
        const found = findMessageNearTs(sessionFile, entry.context_ts, 'assistant');
        if (!found) continue;

        const beforeText = found.before ? extractMessageText(found.before.content) : '';
        const targetText = extractMessageText(found.target.content);
        const afterText = found.after ? extractMessageText(found.after.content) : '';

        // 截断到合理长度（单条 200 字内）
        const trim = (s) => s.length > 200 ? s.slice(0, 200) + '…' : s;

        return json({
          ok: true,
          data: {
            found: true,
            sticker_id: stickerId,
            when: entry.ts,
            session_id: entry.session_id || null,
            context: {
              before: trim(beforeText),
              target: trim(targetText),
              after: trim(afterText),
            },
            diff_ms: found.diffMs,
          },
        });
      }

      return json({
        ok: true,
        data: {
          found: false,
          reason: 'session 文件已被清理或不可访问',
        },
      });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] context error:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ GET /api/agents — 伙伴清单 ═══
  // v0.1.45 - 改成走宿主名单。这条接口原来用 readdirSync 裸扫 <hana 主目录>/agents/，
  //   而 App 子进程开着 Node Permission Model，许可根只有「安装目录 + 自己的 app-data + locales」
  //   三条（见 hana 启动时给子进程传的 --allow-fs-read），agents 目录根本不在里面，
  //   扫目录被运行时拒掉。这一个接口一坏，「伙伴偏好」页面就白屏
  //   （全 App 只有它俩会碰这个目录，所以别的页面全都正常，很有迷惑性）。
  //   宿主名单走 app/agents.read（清单里本来就申请了），启动时拉一次存在 lib/agent-name.js。
  //   扫目录只留作宿主没给出名单时的兜底。
  //
  // 2026-11-05 - 读之前先向宿主重拉一次名单（内部有 1.5s 节流，?refresh=1 强制重拉）。
  //   原来这里只读启动时那份内存快照，用户在 Hana 里新建的伙伴永远刷不出来，
  //   「刷新列表」按钮形同虚设。拉失败就沿用旧名单，不把页面弄空。
  app.get('/api/agents', async (c) => {
    try {
      const refreshed = await refreshHostAgents(ctx, { force: c.req.query('refresh') === '1' });
      // 超时是设计内的兜底（宿主一时没回就用缓存），不打 warn 免得日志被正常情况刷满。
      if (refreshed && refreshed.ok === false && !refreshed.timedOut) {
        ctx?.log?.warn?.('[biaoqingbao] 刷新伙伴名单失败，沿用缓存:', refreshed.error);
      } else if (refreshed && refreshed.ok && !refreshed.skipped) {
        ctx?.log?.info?.(`[biaoqingbao] 伙伴名单已刷新 total=${refreshed.total} received=${refreshed.received}`);
      }
      const fromHost = listHostAgents();
      let agents;
      if (fromHost.length) {
        agents = fromHost;
      } else {
        ctx?.log?.warn?.('[biaoqingbao] 宿主名单为空，退回扫目录（可能被沙箱拒绝）');
        const agentsDir = path.join(HANA_HOME, 'agents');
        if (!fs.existsSync(agentsDir)) return json({ ok: true, data: [] });
        const dirs = fs.readdirSync(agentsDir, { withFileTypes: true });
        agents = [];
        for (const d of dirs) {
          if (!d.isDirectory()) continue;
          // 从 config.yaml 读助手名
          let name = d.name;
          const yamlPath = path.join(agentsDir, d.name, 'config.yaml');
          if (fs.existsSync(yamlPath)) {
            try {
              const yaml = fs.readFileSync(yamlPath, 'utf-8');
              // 简单解析 yaml，找 agent: 下的 name:
              const lines = yaml.split('\n');
              let inAgent = false;
              for (const line of lines) {
                if (line.trim() === 'agent:') { inAgent = true; continue; }
                if (inAgent) {
                  const m = line.match(/^\s+name:\s*['"]?([^'"\n]+)['"]?\s*$/);
                  if (m) { name = m[1].trim(); break; }
                  if (line.trim() !== '' && !line.startsWith('  ')) { inAgent = false; }
                }
              }
            } catch {}
          }
          agents.push({ id: d.name, name });
        }
      }
      // v0.34.33 - 隐藏名单里的伙伴不进列表；名单（带名字）一并返回，前端据此显示「已隐藏」入口。
      const hidden = readHiddenAgents();
      const hiddenSet = new Set(hidden);
      return json({
        ok: true,
        data: filterHiddenAgents(agents, hidden),
        hidden: agents.filter((a) => hiddenSet.has(a.id)),
      });
    } catch (e) {
      // 这条接口被「伙伴偏好」页面用着，挂了就是那个页面白屏。
      // 以前只把 error 塞进响应体、前端又吞成一句「加载失败」，现场什么都不剩，这里必须留痕。
      ctx?.log?.error?.('[biaoqingbao] 读取伙伴列表失败:', e.code || '', e.message || e);
      return json({ ok: false, error: e.message || String(e) });
    }
  });

  // ═══ POST /api/agents/remove — 移除伙伴（v0.25.2；v0.34.33 起进隐藏名单）═══
  // 清理该伙伴在插件里的数据（频率/偏好/图库分组），并写进隐藏名单：
  // 刷新列表和重启都不会再带出 ta；想找回来走 /api/agents/unhide。
  app.post('/api/agents/remove', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const agentId = body && String(body.agentId || '').trim();
      if (!agentId) return json({ ok: false, error: '缺少 agentId' }, 400);

      // 分组配置与其他上传类数据共用写队列，避免删除与图库分组保存互相覆盖。
      return await enqueueUploadWrite(async () => {
      // 删除是清理动作，即使自动配图总闸关闭也允许执行；关闭状态只阻止新增/修改配图配置。
      const groupStore = readGroupStore();
      const groupStoreError = groupStoreErrorResponse(groupStore);
      if (groupStoreError) return groupStoreError;
      // 1) 配图频率设置
      const freq = readAgentFreqConfig();
      if (freq.agents && freq.agents[agentId]) {
        delete freq.agents[agentId];
        writeAgentFreqConfig(freq);
      }

      // 2) 偏好记录（喜欢/不喜欢/累计次数）
      try {
        const prefs = JSON.parse(fs.readFileSync(PREFERENCES_FILE, 'utf-8'));
        if (prefs.users && prefs.users[agentId]) {
          delete prefs.users[agentId];
          atomicWriteJson(PREFERENCES_FILE, prefs);
        }
      } catch {}

      // 4) 图库分组配置；失败必须让接口失败，不能返回“已清理”的假成功。
      if (groupStore.agents && Object.prototype.hasOwnProperty.call(groupStore.agents, agentId)) {
        delete groupStore.agents[agentId];
        writeGroupStore(groupStore);
      }

      // 5) 历史屏蔽名单
      try {
        const blocked = JSON.parse(fs.readFileSync(BLOCKED_FILE, 'utf-8'));
        if (Array.isArray(blocked.blockedIds)) {
          const before = blocked.blockedIds.length;
          blocked.blockedIds = blocked.blockedIds.filter((x) => x !== agentId);
          if (blocked.blockedIds.length !== before) atomicWriteJson(BLOCKED_FILE, blocked);
        }
      } catch {}

      // 6) 隐藏名单：不记这一笔的话，刷新列表/重启后 ta 又会被扫回来。
      hideAgent(agentId);

      ctx?.log?.info?.('[biaoqingbao] 移除助手:', agentId);
      return json({ ok: true, message: `已移除助手「${agentId}」，插件数据已清理并从列表隐藏（可在「已隐藏」里恢复）` });
      });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 删除助手失败:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ═══ POST /api/agents/unhide — 恢复被隐藏的伙伴（v0.34.33）═══
  app.post('/api/agents/unhide', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const agentId = body && String(body.agentId || '').trim();
      if (!agentId) return json({ ok: false, error: '缺少 agentId' }, 400);
      const hidden = unhideAgent(agentId);
      ctx?.log?.info?.('[biaoqingbao] 恢复伙伴:', agentId);
      return json({ ok: true, message: `「${agentId}」已回到列表`, hidden });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 恢复伙伴失败:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ════════════════════════════════════════════════════════════════
  //  v0.17.0 助手配图频率控制（屏蔽助手的升级版）
  // ════════════════════════════════════════════════════════════════

  // 频率配置从 lib/shared.js 导入（readAgentFreqConfig, writeAgentFreqConfig）

  // ── GET /api/agent-freq - 读取配图频率配置 ──
  app.get('/api/agent-freq', (c) => {
    // 「伙伴偏好」页面的另一半请求。以前裸读，配置读取一出问题就整页 500，
    // 前端把原因吃掉只剩「加载失败，请稍后重试」，查起来跟玄学一样。
    try {
      const config = readAgentFreqConfig();
      return json({ ok: true, data: config });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 读取配图频率配置失败:', e.code || '', e.message || e);
      return json({ ok: false, error: e.message || String(e) });
    }
  });

  // ── POST /api/agent-freq - 校验并保存统一的 version 2 配置 ──
  app.post('/api/agent-freq', async (c) => {
    try {
      const body = await c.req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json({ ok: false, error: '配置格式不正确' }, 400);
      }
      if (body.agents != null && (typeof body.agents !== 'object' || Array.isArray(body.agents))) {
        return json({ ok: false, error: '助手频率配置格式不正确' }, 400);
      }
      // 总闸关闭期间拒绝旧页面/绕过前端的频率写入；总闸字段只能由下方专用接口修改。
      const current = readAgentFreqConfig();
      if (current.global_enabled === false) {
        return json({ ok: false, error: '自动配图已关闭，暂不能调整伙伴配图频率' }, 409);
      }
      const saved = writeAgentFreqConfig({ ...body, global_enabled: current.global_enabled });
      return json({ ok: true, message: '已保存', data: saved });
    } catch (e) {
      return json({ ok: false, error: e.message });
    }
  });

  // ── GET/POST /api/agent-freq/global - 自动配图总闸 ──
  app.get('/api/agent-freq/global', (c) => {
    const config = readAgentFreqConfig();
    return json({ ok: true, enabled: config.global_enabled !== false, data: config });
  });

  app.post('/api/agent-freq/global', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const enabled = typeof body?.enabled === 'boolean'
        ? body.enabled
        : (typeof body?.global_enabled === 'boolean' ? body.global_enabled : null);
      if (enabled === null) {
        return json({ ok: false, error: 'enabled 必须是布尔值' }, 400);
      }
      // 只改总闸，完整带回当前伙伴配置，关闭/恢复不会把 daily、task、enabled 清零或删除。
      const current = readAgentFreqConfig();
      const saved = writeAgentFreqConfig({ ...current, global_enabled: enabled });
      return json({ ok: true, message: enabled ? '自动配图已开启' : '自动配图已关闭', enabled, data: saved });
    } catch (e) {
      return json({ ok: false, error: e.message });
    }
  });

  // ── 兼容旧版 GET /api/blocked-agents（从全局开关读取）──
  app.get('/api/blocked-agents', (c) => {
    const config = readAgentFreqConfig();
    const blockedIds = Object.entries(config.agents || {})
      .filter(([_, settings]) => settings?.enabled === false)
      .map(([id]) => id);
    return json({ ok: true, data: blockedIds });
  });

  // 兼容旧版完整名单写法：{ blockedIds: ["agent-a", "agent-b"] }
  app.post('/api/blocked-agents', async (c) => {
    try {
      if (readAgentFreqConfig().global_enabled === false) {
        return json({ ok: false, error: '自动配图已关闭，请先重新开启后再调整伙伴配图设置' }, 409);
      }
      const body = await c.req.json();
      if (!body || !Array.isArray(body.blockedIds)) {
        return json({ ok: false, error: 'blockedIds 必须是数组' }, 400);
      }
      const blockedIds = [...new Set(body.blockedIds.filter(id =>
        typeof id === 'string' && id.trim() && !['__proto__', 'prototype', 'constructor'].includes(id)
      ))];
      const config = readAgentFreqConfig();
      for (const settings of Object.values(config.agents || {})) settings.enabled = true;
      for (const id of blockedIds) {
        const current = config.agents[id] || {
          enabled: true,
          daily: config.default_daily,
          task: config.default_task,
        };
        current.enabled = false;
        config.agents[id] = current;
      }
      const saved = writeAgentFreqConfig(config);
      return json({ ok: true, data: blockedIds.filter(id => saved.agents[id]?.enabled === false) });
    } catch (e) {
      return json({ ok: false, error: e.message });
    }
  });

  // ════════════════════════════════════════════════════════════════
  //  v0.16.0 Embedding 向量检索 API
  // ════════════════════════════════════════════════════════════════

  // ── GET /api/embedding-config - 读取 Embedding 配置 ──
  app.get('/api/embedding-config', (c) => {
    const cfg = readEmbeddingConfig();
    // 脱敏：不返回完整 API key
    const safe = { ...cfg };
    if (safe.customApiKey) safe.customApiKey = safe.customApiKey.substring(0, 8) + '***';
    return json({ ok: true, data: safe });
  });

  // ── POST /api/embedding-test - 测试 embedding 模型连通性 ──
  // v0.18.4 - 复用 vision/text 的「测试连通」模式
  app.post('/api/embedding-test', async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const disk = readEmbeddingConfig();
      const cfg = (body && Object.keys(body).length > 0) ? { ...disk, ...body } : disk;
      // customApiKey 占位符还原为磁盘真值
      if (cfg.source === 'custom' && (!cfg.customApiKey || cfg.customApiKey === '********')) {
        cfg.customApiKey = disk.customApiKey || '';
      }

      const { baseUrl, apiKey, model } = resolveEmbeddingApi(cfg);
      if (!apiKey || !baseUrl || !model) {
        return json({ ok: false, error: '未配置 Embedding 模型（请检查 provider/key/model 是否完整）' }, 400);
      }

      // 发一条测试文本，验证 API 可调用 + 返回向量维度合理
      // App 里全局 fetch 不通，得走宿主的受控出口（清单 network 白名单放行对应域名）
      const fetcher = resolveFetcher(ctx);
      const resp = await fetcher(`${baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model, input: ['连接测试'] }),
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) {
        const t = await resp.text().catch(() => '');
        return json({ ok: false, error: `HTTP ${resp.status}: ${t.substring(0, 200)}` });
      }
      const data = await resp.json();
      const vec = data.data?.[0]?.embedding;
      if (!vec || !Array.isArray(vec)) {
        return json({ ok: false, error: 'API 返回空向量或格式异常' });
      }
      return json({ ok: true, data: { dimensions: vec.length, model, source: cfg.source, provider: cfg.providerId || 'custom' } });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ── POST /api/embedding-config - 保存 Embedding 配置 ──
  // v0.18.0 - schema 对齐 vision/text：source='hana'/'custom'，modelId 而非 model
  app.post('/api/embedding-config', async (c) => {
    try {
      const body = await c.req.json();
      const oldCfg = readEmbeddingConfig();
      const cfg = {
        source: body.source || 'hana',
        providerId: body.providerId ?? oldCfg.providerId ?? '',
        modelId: body.modelId ?? body.model ?? oldCfg.modelId ?? '',
        dimensions: body.dimensions ?? oldCfg.dimensions ?? 1024,
        customBaseUrl: body.customBaseUrl ?? oldCfg.customBaseUrl ?? '',
        customApiKey: body.customApiKey ?? oldCfg.customApiKey ?? '',
        customModel: body.customModel ?? oldCfg.customModel ?? '',
        customDimensions: body.customDimensions ?? oldCfg.customDimensions ?? 1024,
        // v0.33.29 - 纸飞机识图入库自动向量开关（分享版默认关）
        autoVectorOnSave: typeof body.autoVectorOnSave === 'boolean' ? body.autoVectorOnSave : oldCfg.autoVectorOnSave === true,
      };
      writeEmbeddingConfig(cfg);
      return json({ ok: true, message: '配置已保存' });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ── POST /api/generate-embeddings - 批量生成向量 ──
  app.post('/api/generate-embeddings', async (c) => {
    try {
      const meta = readMeta();
      const body = await c.req.json().catch(() => ({}));
      const onlyMissing = body.onlyMissing !== false;
      const existing = readVectors();
      const existingVectors = existing.vectors || {};

      const { baseUrl, apiKey, model, dimensions } = resolveEmbeddingApi();
      if (!apiKey || !baseUrl || !model) {
        return json({ ok: false, error: '未配置 Embedding 模型' });
      }

      // 默认只处理有语义描述、但还没有当前模型向量的表情包
      // v0.19.5 - 无 model 字段的旧库视为「未知模型」，保守起见整体重算，避免新旧模型向量混库
      const hasVectors = Object.keys(existingVectors).length > 0;
      const modelChanged = Boolean(existing.model && existing.model !== model) || (hasVectors && !existing.model);
      const withDesc = meta.filter(s => s.semantic_description && s.semantic_description.trim())
        .filter(s => !onlyMissing || modelChanged || !existingVectors[s.id]);
      if (withDesc.length === 0) {
        return json({ ok: true, data: { total: 0, processed: 0, failed: 0, skipped: meta.length } });
      }

      // 分批调用（每批 20 条，避免单次请求太大）
      const BATCH_SIZE = 20;
      // 只收「本次实际算出来」的那些：合并时不能用开跑前的旧快照，
      // 否则重算期间被改标签重算过的新向量会被旧值盖回去，被删掉的图也会复活。
      const computed = {};
      let processed = 0;
      let failed = 0;
      const errors = [];

      for (let i = 0; i < withDesc.length; i += BATCH_SIZE) {
        const batch = withDesc.slice(i, i + BATCH_SIZE);
        const texts = batch.map(s => s.semantic_description);
        const result = await generateEmbeddings(texts, ctx);
        if (!result.ok) {
          failed += batch.length;
          errors.push(`批次 ${i / BATCH_SIZE + 1}: ${result.error}`);
          continue;
        }
        for (let j = 0; j < batch.length; j++) {
          if (result.data[j]) {
            computed[batch[j].id] = result.data[j];
            processed++;
          } else {
            failed++;
          }
        }
      }
      // 全部生成失败时保留原账本：不能只更新时间却不增加向量，否则会让“索引已更新”产生假象。
      if (processed === 0) {
        return json({
          ok: true,
          data: {
            total: withDesc.length,
            processed,
            failed,
            errors: errors.length > 0 ? errors : undefined,
            note: '本次没有生成任何向量，现有索引未改动，请检查错误后重试',
          },
        });
      }

      // 落盘进写队列，并在队列里重读最新：整体重算要跑几十秒，
      // 期间跨应用收图会自动写入单张向量，拿开跑前的旧快照整份写回会把它们吞掉。
      await enqueueStickerDataWrite(() => {
        const latest = readVectors();
        // 模型换了且库还停在旧模型：旧向量全部作废，从空集合重建；
        // 否则以最新快照为底，只叠本次真算出来的那些 id：
        //   期间新入库的（本次没算）保留；期间被删的不会复活；期间改标签重算的新值不会被旧值盖回。
        const base = (modelChanged && latest.model !== model) ? {} : (latest.vectors || {});
        writeVectors({
          version: 1,
          model,
          dimensions,
          generated_at: new Date().toISOString(),
          vectors: { ...base, ...computed },
        });
      });

      return json({
        ok: true,
        data: {
          total: withDesc.length,
          processed,
          failed,
          errors: errors.length > 0 ? errors : undefined,
        },
      });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 生成向量失败:', e.message);
      return json({ ok: false, error: e.message }, 500);
    }
  });

  // ── GET /api/vector-status - 查看向量状态 ──
  app.get('/api/vector-status', (c) => {
    const meta = readMeta();
    const withSemanticDesc = meta.filter(s => s.semantic_description && s.semantic_description.trim());
    const v = readVectors();
    const vectorMap = v.vectors || {};
    const { baseUrl, apiKey, model } = resolveEmbeddingApi();
    const configured = Boolean(apiKey && baseUrl && model);
    const modelChanged = Boolean(v.model && model && v.model !== model);
    const pending = withSemanticDesc.filter(s => modelChanged || !vectorMap[s.id]).length;
    return json({
      ok: true,
      data: {
        totalStickers: meta.length,
        withSemanticDesc: withSemanticDesc.length,
        vectorCount: Object.keys(vectorMap).length,
        pending,
        configured,
        model: v.model || '',
        generated_at: v.generated_at || '',
        dimensions: v.dimensions || 0,
      },
    });
  });

  // v0.12.0 - 注册异步批量识图任务路由（独立模块，try/catch 防止注册失败影响主路由）
  // 修复：v0.14.x 接力修复时误删，导致 /api/batch-tasks 整组端点不响应，角标不显示
  try {
    registerBatchTasksRoutes(app, ctx);
  } catch (e) {
    ctx?.log?.error?.('[biaoqingbao] 批量任务路由注册失败:', e.message);
  }

  // ═══ GET /api/check-update — 检查 GitHub 更新（v0.19.5 分享版）═══
  app.get('/api/check-update', async (c) => {
    try {
      const manifestPath = path.join(__dirname, '..', 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      const currentVersion = manifest.version || '0.1.0';
      const REPO = 'moononnn/hanako-biaoqingbao-app';

      // 获取最新 tag（只取一个，请求最小化）
      const resp = await fetch(`https://api.github.com/repos/${REPO}/tags?per_page=1`, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'biaoqingbao' },
        signal: AbortSignal.timeout(8000),
      });

      // 优雅降级：API 不可用不报错，提示暂时不可用，但仓库地址仍给出
      if (!resp.ok) {
        return json({
          ok: true, success: true, current: currentVersion, latest: null, hasUpdate: false,
          apiDown: true, // v0.19.5 - 标记：API 挂了，前端据此显示仓库地址
          message: 'GitHub API 暂时不可用（' + resp.status + '）',
          repoUrl: `https://github.com/${REPO}`,
        });
      }

      const tags = await resp.json();
      if (!tags || !Array.isArray(tags) || tags.length === 0) {
        return json({
          ok: true, success: true, current: currentVersion, latest: currentVersion, hasUpdate: false,
          message: '已是最新版本 ✨',
          repoUrl: `https://github.com/${REPO}`,
        });
      }

      const latestTag = tags[0].name.replace(/^v/, '');
      const hasUpdate = compareVersions(latestTag, currentVersion) > 0;

      // 有更新才拉 release 正文，失败不影响主流程
      let releaseBody = '';
      if (hasUpdate) {
        try {
          const releaseResp = await fetch(`https://api.github.com/repos/${REPO}/releases/tags/${tags[0].name}`, {
            headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'biaoqingbao' },
            signal: AbortSignal.timeout(5000),
          });
          if (releaseResp.ok) {
            const release = await releaseResp.json();
            releaseBody = release.body || '';
          }
        } catch { /* release body 获取失败不影响主流程 */ }
      }

      return json({
        ok: true, success: true,
        current: currentVersion,
        latest: latestTag,
        hasUpdate,
        updateUrl: hasUpdate ? `https://github.com/${REPO}/releases/tag/${tags[0].name}` : null,
        // 直连 Release 附件（不是源码 archive）：用 Hana 官方包名 app-biaoqingbao-app-<版本>.zip，
        // 见 PUBLISHING.md；旧名 biaoqingbao-app-v<版本>.zip 的兼容别名已停用。
        downloadUrl: hasUpdate ? `https://github.com/${REPO}/releases/download/${tags[0].name}/app-biaoqingbao-app-${latestTag}.zip` : null,
        repoUrl: `https://github.com/${REPO}`,
        releaseBody,
        message: hasUpdate
          ? `发现新版本 v${latestTag}！当前 v${currentVersion}`
          : '已是最新版本 ✨',
      });
    } catch (e) {
      ctx?.log?.error?.('[biaoqingbao] 检查更新失败:', e.message || e);
      return json({
        ok: false, success: false, error: e.message || '网络不可达',
        repoUrl: 'https://github.com/moononnn/hanako-biaoqingbao-app',
      });
    }
  });

  // ═══ 表情包纸飞机 — 管理端点 ═══
  app.post('/api/ball/start', async () => {
    const result = await startBall(ctx);
    return json(result, result.ok ? 200 : 400);
  });
  app.post('/api/ball/stop', async () => {
    // 诊断期：记录停止请求的到达（exitCode=null 是被强制终止的特征，需要分清是谁调的）
    try {
      const { ballRecord } = await import('../lib/ball.js');
      ballRecord(ctx, 'api /api/ball/stop 被请求');
    } catch {}
    const result = await stopBall();
    return json(result, result.ok ? 200 : 400);
  });
  app.get('/api/ball/status', async () => {
    const state = getBallState();
    const deps = await checkBallDeps();
    return json({
      ...state,
      python: deps.python,
      pyQtOk: !!deps.pyQtOk,
      dependencyError: deps.ok ? null : deps.error,
    });
  });
  // 半自动启动状态（消费式读取：dismissed 读一次即清除；Hana 重启内存重置）
  app.get('/api/ball/autoboot', async () => {
    const state = getBallState();
    const dismissed = consumeBallDismissed();
    const deps = await checkBallDeps();
    return json({ ok: true, running: state.running, dismissed, pyQtOk: !!deps.pyQtOk });
  });
  app.get('/api/ball/config', () => json({ ok: true, data: readBallConfig(ctx) }));
  app.post('/api/ball/pin', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.stickerId !== 'string' || typeof body?.pinned !== 'boolean') {
      return json({ ok: false, error: '参数不完整' }, 400);
    }
    const result = await setBallPinned(ctx, body.stickerId, body.pinned);
    return json(result, result.ok ? 200 : (result.status || 400));
  });
  app.get('/api/ball/recent-match', async (c) => {
    const sessionPath = c.req.query('sessionPath') || '';
    const result = await getRecentBallMatch(ctx, sessionPath, { exposeSessionPath: false });
    return json(result, result.ok ? 200 : (result.status || 400));
  });
  app.post('/api/ball/feedback', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await submitBallFeedback(ctx, body);
    return json(result, result.ok ? 200 : (result.status || 400));
  });

  // v0.7.8 - 卡片没存下情绪时（用户自己发的图常见），从决策日志里找这张图当时的情绪。
  // 找不到就空着，此时「不应景」会落到「未分场景」桶，不再直接拒绝。
  function guessStickerEmotionFromLog(stickerId, record) {
    try {
      const logData = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'decision-log.json'), 'utf-8'));
      const entries = (logData.entries || [])
        .filter((e) => e?.sticker_id === stickerId && e?.emotion && typeof e.emotion === 'string');
      if (!entries.length) return '';
      const cardTs = Date.parse(String(record?.createdAt || '')) || 0;
      if (cardTs > 0) {
        const near = entries
          .map((e) => ({ e, diff: Math.abs(Number(e.context_ts || 0) - cardTs) }))
          .filter((x) => x.diff < 30 * 60 * 1000)
          .sort((a, b) => a.diff - b.diff)[0];
        if (near) return String(near.e.emotion);
      }
      entries.sort((a, b) => (Number(b.context_ts) || 0) - (Number(a.context_ts) || 0));
      return String(entries[0].emotion);
    } catch {
      return '';
    }
  }

  // ═══ POST /api/message-card/feedback — 聊天流图片卡上的三键反馈 ═══
  // v0.1.17 / v0.1.18 - 卡片自成一个账本：按卡片记录里的 stickerId / agentId / emotion 直接落偏好，
  // 不依赖「最近配图」记录，所以伙伴配的图和用户自己发的图都能反馈。
  // 撤销策略（v0.1.18 修）：只在目标状态不再包含旧维度时才撤。
  // 从前是「先撤再写」，一旦中间那步失败（比如应景缺场景情绪），记录里的旧快照就指向已被删掉的 mapping，
  // 下一次点击直接报「无法安全撤销」。现在：喜欢→应景这种叠加不再先撤；快照失效时按当前偏好现场重造一份再撤。
  app.post('/api/message-card/feedback', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const id = String(body?.id || '').trim();
    const tapped = String(body?.feedbackKind || '').trim();
    // v0.7.7 - misfit：点「这次不应景」，把这一笔从整图不喜欢改成场景账。
    if (!['image', 'context', 'negative', 'misfit'].includes(tapped)) {
      return json({ ok: false, error: 'feedbackKind 必须是 image、context、negative 或 misfit' }, 400);
    }
    const record = readMessageCard(DATA_DIR, id);
    if (!record) return json({ ok: false, error: '这条图片记录已不可用' }, 404);
    const stickerId = String(record.stickerId || '');
    if (!stickerId) return json({ ok: false, error: '这条记录没有对应的表情包，没法反馈' }, 409);
    let stickerExists = false;
    try {
      const stickers = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'stickers.json'), 'utf8'));
      stickerExists = Array.isArray(stickers) && stickers.some((item) => item?.id === stickerId);
    } catch {}
    if (!stickerExists) return json({ ok: false, error: '表情包不存在: ' + stickerId }, 404);

    const agentId = record.agentId || 'default';
    let emotion = record.emotion || '';
    if (!emotion) emotion = guessStickerEmotionFromLog(stickerId, record);
    const prevFeedback = record.feedback || null;
    const prevKind = record.feedbackKind || 'image';
    // v0.7.7 - 四态：positive / negative（整图降权）/ misfit（只压这个场景）/ clear。
    // 规则收在 nextCardFeedbackState 里，和 UI 三键同一份；这里只负责按前后差异买卖账。
    const nextState = nextCardFeedbackState(prevFeedback, prevKind, tapped);
    const nextFeedback = nextState.feedback;
    const kind = nextState.kind;

    const hasPref = (feedback, k) => feedback === 'negative' || (feedback === 'positive' && (k === 'image' || k === 'both'));
    const hasCtx = (feedback, k) => feedback === 'positive' && (k === 'context' || k === 'both');
    const prevPref = hasPref(prevFeedback, prevKind);
    const prevCtx = hasCtx(prevFeedback, prevKind);
    const nextPref = hasPref(nextFeedback, kind || 'image');
    const nextCtx = hasCtx(nextFeedback, kind || 'image');
    const prevMisfit = prevFeedback === 'misfit';
    const nextMisfit = nextFeedback === 'misfit';
    const fbBase = record.feedbackBase && typeof record.feedbackBase === 'object' ? record.feedbackBase : {};

    // 记录里的快照可能因上一次失败重写而失效；失效就按当前偏好文件现场重造一份，撤销永远有据可依。
    const freshPreferenceSnapshot = () => {
      try {
        const prefs = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'preferences.json'), 'utf8'));
        const user = ensureUser(prefs, agentId);
        return snapshotMapping(user, agentId, emotion, '', stickerId);
      } catch { return null; }
    };

    if (prevPref && !nextPref) {
      const clearWith = (snapshot) => applyPreferenceFeedback({
        dataDir: DATA_DIR, stickerId, feedbackType: 'clear', agentId,
        contextEmotion: emotion, contextKeywords: '', restoreSnapshot: snapshot, originalFeedbackType: prevFeedback,
      });
      let cleared = fbBase.preference ? await clearWith(fbBase.preference) : { ok: false };
      if (!cleared.ok) {
        const fresh = freshPreferenceSnapshot();
        if (fresh) cleared = await clearWith(fresh);
      }
      if (!cleared.ok) ctx?.log?.warn?.('[biaoqingbao] 卡片反馈撤销偏好未成功：' + (cleared.error || ''));
    }
    if (prevCtx && !nextCtx && fbBase.context) {
      const cleared = await applyContextFit({
        dataDir: DATA_DIR, stickerId, agentId, contextEmotion: emotion,
        action: 'restore', restoreSnapshot: fbBase.context,
      }).catch((error) => ({ ok: false, error: error?.message || String(error) }));
      if (!cleared.ok) ctx?.log?.warn?.('[biaoqingbao] 卡片反馈撤销应景未成功：' + (cleared.error || ''));
    }
    // v0.7.7 - 从「这次不应景」撤回来（再点一次，或改点别的）
    if (prevMisfit && !nextMisfit) {
      const cleared = await applyContextMisfit({
        dataDir: DATA_DIR, stickerId, agentId, contextEmotion: emotion,
        action: 'restore', restoreSnapshot: fbBase.misfit,
      }).catch((error) => ({ ok: false, error: error?.message || String(error) }));
      if (!cleared.ok) ctx?.log?.warn?.('[biaoqingbao] 卡片反馈撤销场景负向未成功：' + (cleared.error || ''));
    }

    let applied = { ok: true, feedback: null, feedbackKind: null, dislike_count: 0, feedbackBase: null };
    if (nextMisfit) {
      applied = await applyContextMisfit({
        dataDir: DATA_DIR, stickerId, agentId, contextEmotion: emotion, action: 'add',
      });
      if (!applied.ok) {
        // 目标没写上：把刚撤掉的整图偏好尽力加回来，不让账本停在中间。
        if (prevPref && !nextPref) {
          await applyPreferenceFeedback({
            dataDir: DATA_DIR, stickerId, agentId, contextEmotion: emotion, contextKeywords: '',
            feedbackType: prevFeedback === 'negative' ? 'negative' : 'positive',
          }).catch(() => {});
        }
        return json({ ok: false, error: friendlyCardFeedbackError(applied.error) }, applied.status || 400);
      }
      applied = {
        ok: true, feedback: 'misfit', feedbackKind: null, dislike_count: 0,
        feedbackBase: { preference: null, context: null, misfit: applied.snapshot || null },
      };
    } else if (nextFeedback) {
      applied = await applyBallFeedbackEffects({ dataDir: DATA_DIR, stickerId, agentId, emotion, feedback: nextFeedback, feedbackKind: kind });
      if (!applied.ok) {
        // 目标没写上：把刚撤掉的旧偏好尽力加回来，不让账本停在中间。
        if (prevPref && !nextPref) {
          await applyPreferenceFeedback({
            dataDir: DATA_DIR, stickerId, agentId, contextEmotion: emotion, contextKeywords: '',
            feedbackType: prevFeedback === 'negative' ? 'negative' : 'positive',
          }).catch(() => {});
        }
        return json({ ok: false, error: friendlyCardFeedbackError(applied.error) }, applied.status || 400);
      }
    }
    const updated = setMessageCardFeedback(DATA_DIR, record, {
      feedback: nextFeedback || null,
      feedbackKind: nextFeedback === 'positive' ? (applied.feedbackKind || kind) : null,
      // 三个维度的快照各留一个键，未涉及的就是 null，不会拿着已失效的旧快照去撤回。
      feedbackBase: nextFeedback ? {
        preference: applied.feedbackBase?.preference ?? null,
        context: applied.feedbackBase?.context ?? null,
        misfit: nextMisfit ? (applied.feedbackBase?.misfit ?? null) : null,
      } : null,
    });
    return json({
      ok: true,
      feedback: updated.feedback,
      feedbackKind: updated.feedbackKind,
      dislike_count: Number(applied.dislike_count || 0),
      message: feedbackMessage(nextFeedback || 'clear', updated.feedbackKind),
    });
  });
  // ═══ GET /api/message-card-context — 流内卡认不出自己记录时的现场记录（排障用） ═══
  // 只管追加一行日志，不做任何别的读写；认不出记录时卡片才会碰到这里。
  app.get('/api/message-card-context', (c) => {
    try {
      const note = String(c.req.query('note') || '').slice(0, 600);
      // v0.1.42 - 封顶 5MB，超了只留最近 1MB。排障日志是用来查事的，不是记流水账。
      appendBoundedLog(path.join(DATA_DIR, 'card-context-debug.log'), new Date().toISOString() + ' | ' + note + '\n');
    } catch { /* 记不上就算了 */ }
    return json({ ok: true });
  });
}

// 卡片反馈的失败原因翻成人话；不认识的错误原样带出，方便报障。
function friendlyCardFeedbackError(raw) {
  const text = String(raw || '');
  // v0.7.9 - 0.7.8 起「不应景」缺情绪不再报错（落未分场景桶），这句只对应应景了。
  if (text.includes('缺少场景情绪')) return '这张图没记下当时配它的场景情绪，「应景」记不了；喜欢、不喜欢和「不应景」可以用';
  if (text.includes('无法安全撤销')) return '这张图的反馈状态已经变了，再点一次就好';
  return text || '反馈没记上';
}

// ─── 版本号比较（semver，兼容 2 段版本号） ───
function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}
