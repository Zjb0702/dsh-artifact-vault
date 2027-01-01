# 更新日志 · Changelog

本文件记录 0.2.3 之后的版本变化。0.2.2 及更早版本只有 GitHub Release 说明。
Entries after 0.2.2; earlier versions only have GitHub Release notes.

---

## 0.3.3 — C 盘分析改为手动、移除页脚、清理子智能体空文件夹

### 中文
- **存储页不再自动扫描 `~/.dsh`**：进入页面不会触发 C 盘分析，只有点击「开始分析」才执行，重新分析时显示「分析中…」。
- **会话页移除冗长的「索引位置」页脚**，页面更清爽。
- **子智能体会话不再创建空工作区文件夹**；已存在的空壳（只有空的 `tools/` 与 `artifacts/`）会在下次扫描或调用 `POST /prune-subagent-folders` 时清理，非空文件夹保留并在结果中报告。

### English
- The Storage tab no longer scans `~/.dsh` on mount; C-drive analysis runs only when **Analyze** is clicked, with an analyzing state on re-run.
- The long managed-roots footer is gone from the sessions page.
- Subagent sessions no longer get an empty workspace folder; existing empty shells (`tools/` + `artifacts/` only) are pruned on the next scan or via `POST /prune-subagent-folders`, non-empty folders are kept and reported.

---

## 0.3.2 — 区分「会话已删除」与「会话仍在」

### 中文
- 每个会话行新增状态 `dsh: live | existing | deleted`（依据会话语料与 `persistence.stat` 判定），已删除的会话显示徽标与提示。
- **扫描时自动回收已删除会话文件夹改为可选**（`reconcileDeletedOnScan`，默认关闭），先让状态可见，再由用户决定。
- 新增统计 `deletedSessions` / `deletedBytes`、会话筛选（全部 / 会话还在 / 会话已删除），以及批量回收接口 `POST /session-reconcile-many`。

### English
- Every session row carries `dsh: live | existing | deleted`, computed from the corpus plus `persistence.stat`; deleted rows show a badge and a hint.
- Automatic recycling of a deleted session's folder on scan is now opt-in (`reconcileDeletedOnScan`, default `false`) so the state is visible first.
- New totals `deletedSessions` / `deletedBytes`, a sessions filter (all / exists / deleted) and `POST /session-reconcile-many` to recycle those folders in bulk.

---

## 0.3.1 — 界面修复与测试加固

### 中文
- 界面：行内复选框上的空格/回车不再误触打开会话；批量操作增加进行中状态；批量清理先预览；删除确认会统计将被跳过的运行中会话；「清理过期项」按钮与「清空回收站」在视觉上区分；归属选择器在重新加载后重置。
- 测试：`security-smoke` 遍历全部路由 × 两种方法 × 403/401；`features-smoke` 固定「清理只动已索引文件」的设计；新增 `client-behavior.mjs`，逐键校验中英文案一致与占位符一致，并渲染面板各标签页。

### English
- UI: keyboard Space/Enter on the row checkbox no longer opens the session; batch actions have a busy state; batch clean previews first; delete-confirm counts running sessions that will be skipped; the expired-items button is visually separated from empty-bin; the claim picker resets on reload.
- Tests: `security-smoke` walks every route × both methods × 403/401; `features-smoke` pins the cleanup-only-touches-indexed-files design; new `client-behavior.mjs` checks i18n parity per key, placeholder consistency, and renders the panel tabs.

---

## 0.3.0 — 批量操作、置顶、清理预览、回收站过期、在文件夹中显示、归属未归类文件

### 中文
- **会话页批量操作**：勾选多行，一次删除多个会话或清理它们的工具脚本；按分区（工具脚本 / 产物 / 散落文件 / 工作区外）筛选，并按该分区占用排序。
- **置顶产物**：`artifact_declare` 支持 `pinned: true`，`/pin` 切换；清理、回收、批量回收都会跳过置顶文件（清理会报告被跳过的数量）。
- **清理预览**：`/cleanup-preview` 返回干跑结果（数量、字节、前 50 个文件），确认对话框先列出再执行。
- **回收站过期**：`trashMaxAgeDays`（默认 30）在列表中标记过期项，并提供一键清理过期项。
- **在文件夹中显示**：`/reveal` 通过 `execFile` 调用 explorer / open / xdg-open，只接受受管路径，不经过 shell。
- **归属未归类文件**：`/claim` 把未归类文件归到内联选择器里选定的会话。
- 所有新增路由都经过 `requestRejection` 认证门。

### English
- Sessions page: select rows, delete many sessions or clean their tool scripts in one go; filter by compartment (tools / artifacts / loose / outside) and sort by that compartment's bytes.
- Pinned artifacts: `artifact_declare` accepts `pinned: true`, `/pin` toggles it; cleanup, trash and trash-many skip pinned paths (cleanup reports the count).
- Cleanup preview: `/cleanup-preview` returns a dry run (count, bytes, top 50 files) before any cleanup dialog.
- Recycle-bin expiry: `trashMaxAgeDays` (default 30) flags stale items and offers one-click purge.
- Reveal in folder: `/reveal` opens explorer / open / xdg-open via `execFile` on the managed path only (no shell).
- Claim untracked files: `/claim` attributes an untracked file to a session chosen from an inline picker.
- Every new route passes the `requestRejection` gate.

---

## 0.2.5 — 审计加固：C 盘清理护栏、回收站缓存、热重载修复

### 中文
- **安全**：`c-drive-clean` 校验 id 类型、强制 `dshHome` 路径边界、删除过期会话日志前重新确认会话确实已删除（期间被重新打开的会话会被跳过），并返回实际释放的字节数。
- **性能**：回收站列表按排序参数缓存，任何索引写入都会让它失效；300 条回收项的重复读取从约 180 ms 降到约 0.03 ms；只有清单缺少大小时才递归统计文件夹体积。
- **修复**：热重载后插件不再处于未挂载状态（DSH 先应用新实例再销毁旧实例，旧的布尔挂载标记会让新实例直接退出）；改为实例级守卫并共享卸载函数，`mount-smoke` 覆盖该场景。
- **界面与文案**：C 盘提示改为中性表述，修正空状态文案、刷新提示、选中计数，会话排序按真实字节数。
- **维护**：删除 21 个未被引用的文案键（中英文各 148 键），并在冒烟测试中断言中英一致；文档同步。

### English
- Safety: `c-drive-clean` validates ids, enforces the `dshHome` path boundary, re-checks session liveness before deleting a stale log (a session reopened between preview and clean is skipped), and reports the bytes actually freed.
- Performance: recycle-bin listing is cached per sort/order and invalidated on every index write (~180 ms → ~0.03 ms on repeat reads for a 300-entry bin); folder sizes are only recomputed when the manifest has none.
- Fixes: hot reload no longer leaves the plugin unmounted — the guard is now instance-level with a shared idempotent teardown, covered by `mount-smoke`.
- Client: neutral C-drive hint, correct empty-state text, typed `purgeAll` state, refresh toast wording, selection counter via i18n, session sort by real bytes.
- Maintenance: 21 unreferenced i18n keys removed (zh/en 148/148) with a parity assertion; docs updated.

---

## 0.2.4 — 修复删除会话时的 EPERM

### 中文
删除「工作区文件夹本身就是扫描根」的会话时报 `EPERM ... rename ... .dsh-artifact-vault-trash\<uuid>\<folder>`，原因是暂存目录被算进了正在移动的文件夹内部。

- `trashBaseFor` 不再把暂存目录放在源文件夹内部或任何会话工作区内；会话文件夹改为暂存在项目目录下。
- 移动失败时回滚暂存目录，不再留下空文件夹。
- 清理了旧代码留下的空暂存目录。

### English
Deleting a session whose workspace folder is a scan root failed with `EPERM ... rename ... .dsh-artifact-vault-trash\<uuid>\<folder>` because the staging dir was computed inside the folder being moved.

- `trashBaseFor` never stages inside the source folder or inside any session workspace; session folders stage under the project directory.
- Failed moves roll back the staging dir instead of leaving empty stray folders.
- The empty stray staging dirs left by the old code were removed.

---

## 0.2.3 — 在面板里删除会话

### 中文
- 会话行与会话详情页新增「删除会话」。
- 删除会把该会话的整个工作区文件夹（`tools/`、`artifacts/`、散落文件）作为一个整体移入同盘回收站，可整体还原。
- 已删除的会话 id 会被记住，扫描不会让文件夹「复活」；若会话在 DSH 中重新出现，会自动取消忽略并恢复跟踪。
- 运行中的会话拒绝删除（请先在 DSH 中删除）。DSH 的会话日志与记忆不会被触碰。
- 新增路由 `POST /api/dsh-artifact-vault/session-delete`，与其他路由共用同一套认证门。

### English
- New **Delete session** action on every session row and in the session detail header.
- Deleting stages the session's whole workspace folder (`tools/`, `artifacts/`, loose files) to the same-drive recycle bin as one unit; restore puts it back.
- Deleted session ids are remembered, so a rescan will not resurrect the folder while the session still exists in the DSH store; if the session goes live again it is un-ignored and tracked as before.
- Live sessions refuse deletion (delete the session in DSH first). DSH session logs and memory are never touched.
- New route `POST /api/dsh-artifact-vault/session-delete` behind the same `requestRejection` gate.
