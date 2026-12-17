// tests/chahuahui-usage-host-read.test.mjs
//
// 2026-12-16：偏好设置里「茶话会发过的表情包」一直显示“还没有发过表情包”。
// 根因：App 沙箱的 fs 读根只有安装目录、自己的 app-data 和语言包，
// 读 <HANA_HOME>/app-data/chahuahui 会 ERR_ACCESS_DENIED，再被 catch 成 []。
// 改成优先走宿主的 resources 通道（和应用读宿主表情包同一条路），通道不在再退回裸 fs。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readChahuahuiUsageAsync, summarizeChahuahuiUsage } from '../lib/chahuahui-usage.js';

const SAMPLE = {
  schemaVersion: 1,
  events: [
    { stickerId: 'stk_1', partnerId: 'hanako', sentAt: '2026-12-01T00:00:00.000Z' },
    { stickerId: 'stk_2', partnerId: 'partner-b', sentAt: '2026-12-02T00:00:00.000Z' },
    { stickerId: 'stk_1', partnerId: 'hanako', sentAt: '2026-12-03T00:00:00.000Z' },
  ],
};

test('茶话会账本：走 resources 通道读 app-data/chahuahui/v2/sticker-usage.json', async () => {
  const calls = [];
  const resources = {
    async read(input) {
      calls.push(input);
      return { content: JSON.stringify(SAMPLE) };
    },
  };
  const events = await readChahuahuiUsageAsync({
    resources,
    dataDir: 'D:/fake/.hanako/app-data/biaoqingbao-app',
    hanaHome: 'Z:/no-such-dir',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'local-file');
  assert.ok(calls[0].path.replace(/\\/g, '/').endsWith('/.hanako/app-data/chahuahui/v2/sticker-usage.json'), calls[0].path);
  assert.equal(events.length, 3);
  const rows = summarizeChahuahuiUsage(events);
  assert.equal(rows[0].stickerId, 'stk_1');
  assert.equal(rows[0].count, 2);
});

test('茶话会账本：resources 返回 Buffer 也能认', async () => {
  const resources = { async read() { return { content: Buffer.from(JSON.stringify(SAMPLE), 'utf8') }; } };
  const events = await readChahuahuiUsageAsync({ resources, dataDir: 'D:/fake/.hanako/app-data/biaoqingbao-app', hanaHome: 'Z:/no-such-dir' });
  assert.equal(events.length, 3);
});

test('茶话会账本：通道抛错时退回 fs，fs 也读不到就 []，不往外抛', async () => {
  const resources = { async read() { throw new Error('ERR_ACCESS_DENIED'); } };
  const events = await readChahuahuiUsageAsync({ resources, dataDir: 'D:/fake/.hanako/app-data/biaoqingbao-app', hanaHome: 'Z:/no-such-dir' });
  assert.deepEqual(events, []);
});

test('茶话会账本：schemaVersion 不对时丢弃', async () => {
  const resources = { async read() { return { content: JSON.stringify({ schemaVersion: 2, events: SAMPLE.events }) }; } };
  const events = await readChahuahuiUsageAsync({ resources, dataDir: 'D:/fake/.hanako/app-data/biaoqingbao-app', hanaHome: 'Z:/no-such-dir' });
  assert.deepEqual(events, []);
});
