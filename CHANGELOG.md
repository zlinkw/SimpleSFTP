# Changelog

## 0.2.133 试行版（2026-12-13）

- 当前分支工作区可在本人核对来源和去向后，将本机任务输出移入同一项目的隔离区。仅支持已绑定独立控制根的工作区，跨项目、远端分支移走和恢复仍受限。该审核不授权永久删除。

- 跨 Worker 同步在发送前检查实际需要的通道。确认暂存槽已满时，返回目标 Worker 和可复查的槽位信息。配套面板可先隔离最旧的已提交副本，隔离完成即可重试同步。永久删除需要另行审核。
- 排队传输保留原请求身份。修复多窗口传输登记互相覆盖和旧版只读清单退出后仍占用路径的问题。退出证据不足时继续保护原范围。
- 保存上传前重新核对目标和规则。下载范围可在同一目标的多个名称间复用，冲突时提示核对。
- 专属 Worker 的清理窗口继承项目内的 HOME 和临时目录，继续共用账户准入锁。独立 Agent 迁移支持凭原摘要复核已经关闭的窗口。
- 关闭未完成的永久删除审核会撤销本次确认。重新审核时独立登记，旧回执不会解除新审核的保护。

## 0.2.114

- 修复（真实功能缺陷，SimpleExperiment 0.5.416 审核查出）：0.2.113 的锁内 journal 复检末尾**无条件**要求年龄 ≥ 过期阈值（默认 1 天），使"用户已确认的提前释放旧槽占用"在用户点完确认后仍被拒——用户授权要做的动作实际做不成。现在绑定显式区分授权来源：新增布尔 `stagedJournal.requireExpired`，**缺省=true，0.2.113 全部既有调用方行为逐字节不变**；仅当恰为 `false`（用户一次确认释放）时锁内**只跳过最后那条年龄阈值**，其余检查（形状、identity、generation、committed、逐字段存在/格式、绑定 terminalAt 精确不回退、未来时间、createdAt 矛盾、journal 损坏/缺失）一条不少。`expiryMs` 两种模式都仍必填且 >0，不许用 0 隐式关年龄规则。
- 模式不可中途翻转：`requireExpired` 随预览进入冻结台账与 digest 前置（无绑定的既有预览 digest 逐字节不变），确认/执行只重放冻结值，预览仍 `{readOnly:true, zeroWrites:true}`。
- 能力真实：新引擎在**暂存槽 isolate inspect** 应答 `userConfirmedSlotRelease: 1`（仅暂存槽目标），插件照 `backgroundIsolatedDelete` 同款同源证明派生 preview safety 旗标——旧引擎、混批或非暂存目标一律静默不宣称；`files.cleanup.isolatedMaintenanceDelete` 描述符补 `userConfirmedSlotRelease: 1` 供 SimpleExperiment 在弹确认前门口判掉入口。自动过期回收路径不改行为、不发送该字段。

## 0.2.113

- 新增（用户裁定 2026-10-26）：Worker 同步 claim 前对本次 identity/lane 就地回收已过期的最旧 committed 暂存槽。默认开启（`simpleSftp.autoReclaimExpiredCommittedSlots`），阈值默认 1 天（`simpleSftp.stagedSlotCommittedExpiryMs`，下限即 1 天，不允许配置得更短）。自动回收仅限：journal 完整可读＋identity 匹配＋status=committed＋隔离瞬间槽锁可非阻塞取得＋在“当前两代＋待进入代”去重虚拟窗口中是唯一退出窗口的最旧代＋终态时间距今 ≥ 阈值＋预览到执行路径/根身份/device-inode 未变；时间不可得、格式错误、未来时间、时钟矛盾一律按未过期不回收。禁止后台/全局扫描；隔离、删除或回执 unknown 时不重放修改，保持 TRANSFER_STAGE_PENDING。
- 新增：journal 进入 committed 时写入 `terminalAt`（后续同终态重写不刷新，回到非终态即丢弃；旧 journal 无该字段时年龄回退 `updatedAt`，仅 journal 合法但时间字段缺失时允许读 manifest.json 非跟随链接 mtime；槽目录/锁文件/数据文件 mtime 一律不采信）。终审裁定补强：字段“缺失”（旧数据，允许合法回退）与“存在但畸形”（字符串/布尔/浮点/null/非正数）严格区分，后者直接判不可回收（`time-format`），绝不向更旧证据降级；manifest mtime 回退同样受 createdAt 矛盾校验。
- 新增：TRANSFER_STAGE_PENDING 错误只增不改——原文前缀逐字保留，JS 调用层补齐主机/profile/范围/通道后的结构化 `stageBlock`（error.stageBlock 与 error.apiData.stageBlock），错误文本追加白话卡点“卡在哪台、哪个范围”；Python 端仅报告槽事实并在 stderr 输出 `SIMPLE_STAGE_PENDING` 机器可读快照。释放入口由调用方按 capabilities＋releaseCandidate 决定，SFTP 端把自动过期与一次确认释放的授权来源分别记入冻结台账（`reclaimAuthorizationSource`）。
- 引擎扩展：isolate 动作对暂存槽布局在**实际 rename 瞬间**非阻塞核验 `<slot>.lock` 并跨改名持有；锁被持有/无法核验一律拒绝隔离（SLOT_LOCK_HELD / SLOT_LOCK_UNCERTAIN），fail closed。
- 能力描述符扩展：`files.cleanup.stagedSlots` 增 `expiredCommittedReclaim/defaultExpiryMs/virtualRetentionWindow/structuredBlockEvidence/releaseConfirmationCount`；`sync.serverToServerFpsync` 增 `claimScopedExpiredReclaim/stageBlockEvidence`。
- 终审裁定（2026-10-27，三条 P1）：①回收检查/回收/stageBlock 与接收端使用同一 `transferScope64` 归一化 generation，普通 run id（如 `run-1`）不再静默失效；槽锁能力探测与实际加锁符号同源（`fcntl.flock`，判据缺失仍 fail closed）。②过期回收授权绑定到被隔离 journal 本身：identity/generation/committed 终态/terminalAt/阈值作为 `stagedJournal` 绑定随冻结台账行进入引擎 isolate，并在**持有槽锁期间、rename 之前**对当前 journal 复检（STAGED_JOURNAL_MISMATCH 拒绝，非终态/换代/刚重新 commit 的槽都不被动）；畸形或缺失绑定一律拒绝。

## 0.2.112

- 修复：托管观察链（managed_tmux/filesystem 隔离）的完成结论此前只随应答返回、从不写入磁盘台账，导致台账永远停留在“执行中”，后台维护删除按持久状态判 NOT_ISOLATED_COMPLETE 而永不放行。现在 status/execute/check 观察到“完成”证明时先持久化再返回：completed 只能由完成证明推进，证据缺失或降级绝不擦除已落盘的 completed；对既有读者（SE、状态界面、status 返回结构）形状逐字不变。多目标 token 的“存在未完成目标整批不删”保护原样保留，:1163 判据与 isolatedMaintenanceDelete 未改动。
- 修复（审核阻断项）：观察轮次的持久化不再整副本回写——同一 token 的并发 check/execute/status 此前可各持读到的旧副本互相覆盖（慢一轮会擦掉另一目标刚落盘的 completed，甚至覆盖维护删除的生命周期字段）。现在同一 token 的全部相关持久化（观察合并、execute 的“执行中/等待回退”，以及后台维护删除 accepted/executing/completed/failed/unknown 全部生命周期写入）走同一条每 token 串行边界，步内以当前台账为基线仅推进本流事实，completed 只进不出、生命周期只在维护流自身权威；不引入跨进程锁，空队列条目自动释放。
- 测试：batchDeleteApi 新增 r108 四用例——status 一轮后重读台账必须为 completed 且后台删除放行；execute/check 复检已提交的改名即刻持久化、绝不重发；姊妹目标未完成时整批拒删且零变更。另新增 r110/r110b 四条：受控交错（两个并发 check 各证明一个目标完成，台账 JSON 文件与内存同时保留两个 completed 且后台删除一次放行）、降级免疫（completed 之后再收到 pending 应答或查询异常，返回形状如实、落盘 completed 绝不回退）、托管启动被拒的回退不得擦除窗口期间落盘的姊妹 completed、回退与进行中的后台删除竞争时生命周期与完成态在磁盘上均不消失不倒退。

## 0.2.111

- 隔离热路径只保留一次写前实时检查：改名前不再完整重读同一批固定清单名，改名后不再复查隔离副本顶层身份。完成依据如实表述为“原子不覆盖 rename 成功 + 移动当时源缺失确认 + 登记成功 + 持久完成回执”，回执不声称隔离副本内容被重新核验。唯一一次 renameat2(RENAME_NOREPLACE)（macOS renamex_np / Windows 无 REPLACE 移动）保持不变，跨设备与缺原语一律明确失败，绝不降级复制。
- 新增隔离完成回执（isolationCompletionProtocol=1）与能力上报 safety.backgroundIsolatedDelete=1（isolate 预览应答逐后端可检，SE 任一后端缺失即走旧降级链）：token/operationId、目标冻结身份、批次名、精确源相对路径与 destination、rename 成功、移动时 sourceMissing、登记成功与该节点移动阶段的执行者事实，随隔离登记、隔离窗口完成记录与 managed-observe 完成回显持久绑定；settle 修复登记不携带这些移动时字段（不得伪造）。登记或回执丢失仍按未知处理，沿用既有 settlement，不自动重发 rename。
- 新增 files.cleanup.isolatedMaintenanceDelete 后台删除入口：参数仅 { token, digest, targets:[{index, relativePath, destination}] }（targets 只做绑定校验），应答 state 仅 accepted/already_accepted/failed 并附可选 operationId，失败带可展示原因；accepted 只表示维护已受理，绝不表述为已删完。只接受已登记隔离 token+冻结摘要，删除集合完全由插件登记记录派生，不接受调用方提供或替换 destination；引擎逐条复核仅登记为 isolated 的 clean_dir/job-<48hex>/… 子树、路径逐条等值、入口身份绑定、安全根/父目录/链接/挂载防护，硬链接只解除隔离副本这一处名字，不删源路径、不碰 clean_dir/.operations 与 MANIFEST，不回滚已隔离产物。生命周期（受理/执行中/完成/失败/未知）持久记录，未知结果只用只读复检消解，绝不重复执行删除，重试不产生第二个删除执行器；引擎零变更事实的拒绝记 failed，其余记 unknown 交只读复检。本入口不带 consumerRoot：仅在插件进程台账内按冻结摘要等值定位，缺失明确报 PREVIEW_EXPIRED 不猜测归属，保留两次确认人工审核链。执行阶段不新增执行者查询，移动阶段的本节点事实即执行者证据。
- 后台维护删除不再长时间占用“传输忙”：经服务端路由登记的维护事实使其不计入阻断计数并走独立受限并发容量池；真实上传、下载、移动与隔离移动继续按写入计忙，隔离准入的保守失败关闭不变。维护行缺显式事实、客户端伪造参数一律无效。
- 兼容：旧 SE 在能力缺失时保持原链（两次确认人工审核、旧回执语义）不变；新 SE 按每个后端 isolate 应答的 safety.backgroundIsolatedDelete=1 逐一判定，任一后端缺失即整体走旧降级链并提示需更新插件。files.cleanup.* 既有请求/响应必填形状、token/journal 结构与确认流程语义未改动，新增字段均为附加，新入口参数不含任何新必填字段，旧 SE 与新插件共存不被打断。

## 0.2.85

- Read current path existence and immutable type without hashing file contents or reading old cleanup receipts. Query matching live tmux cleanup windows directly when requested; local executors use actual in-flight transfers.
- Preserve root, link and type validation. Absence, active execution and failed queries remain separate. Paired with SimpleExperiment 0.5.311; tests use temporary fixtures and isolated tmux only.

## 0.2.84

- File-tree and metadata reads no longer create durable transfer transactions or wait for historical uncertain read receipts. Keep existing writer and download settlement protections.
- Tree/stat probes use a bounded independent capacity pool, so empty directories do not wait behind large transfers or hashing. Provide sync.projectTreeState for a minimal existence/empty-directory check after a failed full read; never turn query or permission failures into absence.
- Enumerate genuine directory progress on stderr; stdout stays JSON. Report existing empty directories separately from missing paths. Include tmp/result while excluding other machine temporary state.
- Regressions use temporary directories, isolated tmux and synthetic endpoints only; no production cleanup, transfer or Agent deployment.

## 0.2.83

- Managed cleanup uses the complete, explicit host/user/port/project root across inspection, review, execution and active status queries. A second saved profile or active server selection no longer rejects a verified SSH alias/IP spelling.
- Retire Hub Agent deployment; keep Worker service ownership and exact tmux window management. Path double confirmation, canonical root/direct parent, fixed type and link protections remain.
- Regression uses synthetic endpoints only; no production transfers, deletion or Agent deployment.

## 0.2.67

- Canonicalize Windows drive and filename spelling aliases before freezing cleanup root/target identities. A lower-case VS Code workspace path no longer falsely reports ROOT_IDENTITY_CHANGED.
- Retain ancestor link/reparse, device, mount, type, fingerprint and direct-parent guards; no case relaxation on case-sensitive platforms. Read-only temporary fixtures only, no production cleanup.

## 0.2.66

- Add read-only frozen cleanup receipt checks and safe missing-target inspection for reconnect review. Checks do not acquire mutation leases, settle audit state or execute file operations.
- Advertise and bind the required readOnlyReceiptCheck safety capability. Changed roots, recreated sources and uncertain deletion receipts remain blocked; confirmed move settlement stays a separate operation.
- Validate temporary fixtures and mock nodes only; no production cleanup.

## 0.2.65

- Protect dirty tracked targets when the workspace is a subdirectory of a Git repository, including Git worktrees. Advertise and bind the required safety capability to cleanup previews.

## 0.2.64

- Add frozen cleanup previews and separate exact-path confirmations, no-overwrite moves to clean_dir, guarded restore and fixed file/directory deletion executors.
- Validate canonical root/parent identity, hashes, handles, dirty tracked targets, mount/link boundaries and manifests; persist receipts, settle interrupted moves and refuse uncertain deletion receipts. Always exclude clean_dir from synchronization.
- Validate only temporary local fixtures and mock Workers; no production cleanup or live installation.

## 0.2.63

- Scope abandoned-transfer exit checks to the original producer and its process descendants. A different live producer's verified child transports no longer block legacy inventory reconciliation. Check creation times to distinguish reused PIDs and collect bounded process ancestry without command lines.
- Retain guards for the live original producer, original descendants, ambiguous or cyclic ancestry, incomplete censuses, remote writers and unverified settlement receipts.
- Add regressions for an old inventory alongside another Worker read, actual Windows login ancestry, PID reuse, live descendants and invalid process evidence.

## 0.2.62

- Allow independent live projectInventory, projectTree and projectFileStats requests for the same Worker/root. Multiple Plan preflight checks and background result scans keep separate operation identities and wait for existing transfer capacity without cancelling each other.
- Keep unknown receipts, older service generations, cancellation settlement, local output downloads and remote writers guarded. Explicit cancellation affects only its operation; reconciliation retains the stable target identity.
- Add regressions for four concurrent Plan checks on two Workers, the inventory API/capacity boundary, isolated cancellation and protected writer/unknown outcomes.

## 0.2.61

- Support verified exit reconciliation for abandoned projectInventory, projectTree and projectFileStats reads. Request identity, persisted read-only status, local owner/transport exit, and durable exit receipts are required; live requests and remote writers remain blocked.
- Advertise the supported reconciliation methods so SimpleExperiment can retain protection when connected to an older plugin.

## 0.2.42

- Added `sync.downloadMappedPaths`: one uncompressed remote tar stream carries every selected source-to-local mapping, then extraction writes each file to its own final path.
- Unsafe paths, symlinks, duplicate destinations, directories, weight files in a metrics batch, and files over the per-file limit are rejected before transfer. `sync.downloadPaths` stays path-identical.

## 0.2.18

- Removed the legacy configurable ignore command, API, state migration, and settings.
- Upload and download selection now use only their dedicated range controls; fixed safety exclusions remain internal.

## 0.2.17

- Replaced the visible ignore-rule entry with separate upload and download ranges in SimpleExperiment. Download ranges browse the remote project and persist selected paths, file types, and size limits per target.
- Remote-to-local sync now downloads only the configured range when one exists; legacy ignore handling remains available internally for existing configurations.

## 0.2.16

- Managed uploads now honor the caller's explicit file-type and size policy. Nested configuration files such as `data/datasets/*/recipe.yaml` are no longer rejected by a second hard-coded allowlist; project-boundary and plugin-state protections remain.

## 0.2.8

- Upload preview and execution now resolve the same server and remote directory. An explicit remote path overrides a saved server root; conflicting explicit paths or a changed target stop the upload before transfer.
- Server names in API requests resolve to saved profiles; unknown names fail instead of falling back to the active server.

## 0.2.7

- Replaced the Windows tar subprocess for managed uploads with a Node UTF-8/PAX tar writer; Chinese and long workspace paths no longer fail with `Can't convert a path to a wchar_t string`.

## 0.2.6

- Replaced large command-line file lists with a NUL-delimited temporary manifest passed to tar, added bounded chunk checksums, nested repository exclusion, and upload statistics.
- Added automatic read-only migration from legacy `zlk_cluster` managed state to `simple_cluster`, including target ignore state; malformed legacy files no longer block uploads.
- Added structured transfer diagnostics for timeout, cancellation, DNS/TCP, SSH authentication, forwarding, permissions, root validation, and other transport failures.
- Refreshed the public user guide and removed personal connection defaults.
