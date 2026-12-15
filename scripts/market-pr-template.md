<!--
市场登记 PR 正文模板（表情包）。
用法：
1. 运行 `node scripts/market-pr-draft.mjs --tag vX.Y.Z --out <草稿路径>` 复制这份模板，把 {{...}} 全部换成真实值。
2. 不要删板块、不要压缩成几行 tag/sha 摘要；跨多个版本时每个版本各写一节，累计写。
3. 写完运行 `node scripts/check-market-pr.mjs --tag vX.Y.Z --title "<PR 标题>" --body-file <草稿路径> --entry <最终 entry.json> --zip <最终官方 ZIP>`。
4. 校验通过后才允许创建或更新市场 PR；把通过结果记进 PROJECT_LOG.md。
-->

## 投稿信息 / Submission

- 扩展名称 / Extension name: 表情包（biaoqingbao-app）
- 类型与 ID / Kind and ID: app / `biaoqingbao-app`
- 发布者 / Publisher: moononnn & 小花
- 用途与主要功能 / Purpose and main features: {{一句话说明应用用途与主要功能，别只写两个字}}
- 作者仓库 / Author repository: https://github.com/moononnn/hanako-biaoqingbao-app
- 正式 Release / Stable Release: https://github.com/moononnn/hanako-biaoqingbao-app/releases/tag/{{TAG}}
- 本次登记或变更说明 / Enrollment or registration change: {{OLD_TAG}} → {{TAG}}（本 PR 只改 `approvals.json` 中该应用的 `tag`、`sha256` 与 `readme`；README 是否变动照实写）。

### {{TAG}}：{{一句话说清这一版改了什么}}

{{这一版解决什么问题，两三句讲清楚。}}

- **{{改动一的小标题}}**：{{具体改了什么、对使用者意味着什么}}。
- **{{改动二的小标题}}**：{{具体改了什么、对使用者意味着什么}}。
- **验证/数据**：{{测试多少项、要不要迁移、有没有需要说明的边界}}。

<!-- 跨多个版本时，在这里按版本倒序再加 `### vX.Y.Z：...` 小节，旧版本的内容不要删。 -->

### 附件与校验

- `{{ZIP 附件名}}`（官方包）
- `{{ENTRY 附件名}}`
- `{{兼容别名附件名}}`（应用内更新器沿用的旧附件名，与官方包字节完全相同）

ZIP SHA-256：`{{ZIP_SHA256}}`
ZIP 大小：{{ZIP_SIZE}} 字节 / {{ZIP_ENTRIES}} 个条目
entry SHA-256：`{{ENTRY_SHA256}}`

### 验证

- Node 自动测试全量 {{N}} 项通过 / 0 失败；最终包解包副本上同一套 {{N}} 项通过；Python 三组纸飞机用例通过；语法检查 0 错。
- 本地候选包绑定到来源提交 `{{COMMIT}}`，该提交的 CI（run {{CI_RUN_ID}}）completed/success。
- 三个 Release 附件回下载实算 SHA-256，与冻结值一致；兼容别名与官方包字节相同。
- 独立伙伴审包结论：pass / fail，实测项与未验项照实写。
- 数据写入侧：{{本版数据格式/迁移情况}}。

### 已知问题

- {{已知问题一：写清楚现象、影响和打算怎么办}}
- 未做全新安装与卸载重装、旧版本升级路径的实测（做过就照实写做过）。

## 图标预览 / Icon preview

![表情包应用图标](https://raw.githubusercontent.com/moononnn/hanako-biaoqingbao-app/{{TAG}}/assets/icon.png)

## 截图或演示 / Screenshots or demo

主界面与关键操作截图放在作者仓库的 `assets/release-screenshots/` 下，随 Release 一并可见（不提交到市场仓库）：

- [表情包主页](https://raw.githubusercontent.com/moononnn/hanako-biaoqingbao-app/{{TAG}}/assets/release-screenshots/sticker-home.png)
- [输入栏表情包面板](https://raw.githubusercontent.com/moononnn/hanako-biaoqingbao-app/{{TAG}}/assets/release-screenshots/sticker-input-panel.jpg)
- [纸飞机识图入库](https://raw.githubusercontent.com/moononnn/hanako-biaoqingbao-app/{{TAG}}/assets/release-screenshots/paper-plane-recognize.png)

## 自测报告 / Author test report

- Hana 版本 / Hana version: {{本机运行版本}}
- 操作系统及版本 / OS and version: {{系统版本}}
- 安装测试使用的 Release / Release used for installation testing: {{照实写做过什么、没做什么}}
- 测试步骤与实际结果 / Test steps and actual results:
  - {{全量测试、副本测试、CI、回下载、审包的具体结果}}
  - {{实机验证了什么}}
- 已知问题或未测试部分 / Known issues or untested areas: 见上文「已知问题」；{{其余未验证的部分照实写}}。

## 权限与外部服务 / Permissions and external services

- 声明能力：{{列全 manifest 里的 capabilities 与用途}}。
- 外部服务：{{列出外部域名与用途}}。
- 本版{{有没有新增权限或外部服务，照实写}}。

## 投稿检查 / Enrollment checklist

- [x] 本 PR 仅修改登记数据；未提交源码、安装包或截图文件。
- [x] 作者仓库已有正式 Release，包含匹配的条目 JSON 和 ZIP。
- [x] 登记的 kind、id、publisher 与条目一致。
- [x] `approvals.json` 中的 tag 指向该 Release，sha256 照抄自条目 JSON 的 `archive.sha256`。
- [x] 未手动编辑生成的 `index.v2.json`。
- [x] 已填写审阅材料，不适用或未测试的部分已注明，图片已检查敏感信息。
