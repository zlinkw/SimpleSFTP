# SimpleSFTP

## 快捷入口与快捷键设置

在资源管理器的 SimpleSFTP 列表中选择 **快捷入口与快捷键设置**，或从命令面板执行 **SimpleSFTP：快捷入口与快捷键设置**。标题、开关、按钮选项、说明和提示均为中文。

- **底部快捷按钮**默认开启；可一键关闭或重新开启。
- **选择显示的底部按钮**分别控制选择服务器、创建或打开项目、远端同步到本地、上传并标记交接、设置下载文件范围，默认全选，允许全部取消。
- **设置键盘快捷键**先选择对应操作，再在 VS Code 快捷键编辑器中录入、修改或移除按键；编辑器负责提示冲突。插件不预设会触发传输的按键，打开配置不会执行传输。
- **打开完整设置**可查看同样的中文设置。显示偏好按本机用户级保存，其他窗口同步生效；隐藏按钮不禁用命令或用户快捷键，也不关闭设置入口。

2026-11-03 用户确认 0.2.118 使用无误，现已提升为正式权威版。复用已验证的原安装包，不重复安装，不更新远端 Agent。

0.2.80：清理预览保留真实目标句柄阻断。同用户某个进程的 `/proc` 不可读只返回 `PROC_VISIBILITY_LIMIT`，不会当成所有目录都被占用。扫描仅覆盖可见同用户进程；不可读进程未被证明没有打开句柄，限制列入精确目标预览。目标权限、指纹、类型、直接父目录、两次永久删除确认和活动传输保护保持不变。

0.2.67 提供 `files.cleanup.inspect/check/verify/preview/confirm/execute/status/settle` 受限接口，供 SimpleExperiment 0.5.276 的 PLAN 清除协调器使用。默认只读预览，移动固定到项目 `clean_dir/<原相对路径>`，无覆盖、保留 SHA256 清单；永久删除必须同批完整路径两次确认，文件/目录固定类型、规范父 cwd 与 `./直接子名称` 门禁不可绕过。Git 检查覆盖祖先仓库和 worktree；预览绑定 `safety.gitRepositoryAncestors: true` 与 `safety.readOnlyReceiptCheck: true` 能力。`check` 仅观察冻结目标和回执，零写入；节点重连后必须由用户审核新的精确目标并确认才能续办。归档目录不参与上传或同步。离线、活动传输、脏受跟踪文件、链接、挂载、共享硬链接、指纹变化和权限错误均阻断；丢失的移动回执可核验结算，未知删除回执不能自动重删。依赖本机 Python/远端 Python 3；本次仅 Windows 临时夹具验证，没有生产清理。完整业务流程与 API 参数见 [SimpleExperiment PLAN 清除说明](https://github.com/zlinkw/SimpleExperiment/blob/master/docs/plan-cleanup.md)。

SimpleSFTP 是一个 Windows VS Code 扩展，用于在本地项目和远端 Linux 项目目录之间同步代码、轻量结果和 Agent runtime。本地与远端之间使用系统 `ssh` 和 `tar` 流传输，Worker 之间支持分区并行的 tar 流同步，也不会保存云凭据。

`sync.serverToServerFpsync` 按指定路径比较两端 SHA256，仅传变化文件。稳定文件先取 size/mtime，读完后核对身份；发现变化才退避等待，首次 0.25 秒、最多 1 秒，总时限 15 秒。普通批次同时限制为 80 文件、512 MiB 和命令元数据大小；显式合并传输可跨 Plan 合并文件，但仍受 512 MiB 与元数据界限约束。最多两路流；全局最多两个传输，每个 Worker 最多一个，不同 Worker 可以独立推进。归档内容持续流式处理，不在内存中缓存整个批次。进度中的 completedFiles/totalFiles 与 completedGroups/totalGroups 是整次请求成功完成的文件/分组数，独立于当前 child 的 processedFiles 阶段计数，后续解包不会清零。任一路失败后停止启动新组，等待已启动的资源结算，不报整批完成。`sync.serverToServerBatch` 与 `sync.serverToServer` 的非删除路径复用该实现。无需安装 fpsync，不落盘中间压缩包；目标端独有旧文件只提供精确清理预览，删除仍需单独两次确认。

SimpleSFTP 与 [SimpleExperiment](https://github.com/zlinkw/SimpleExperiment) 配套使用。SimpleExperiment 负责服务器状态和实验调度；SimpleSFTP 只负责真实文件传输。

## 主要能力

- 创建或打开远端项目对应的本地工作区。
- 远端到本地同步；可按服务器选择远端文件或文件夹，并限制文件类型和大小。
- 在资源管理器选择同一项目的一个或多个文件后，可右键预览每个项目相对路径及远端目的地并上传。
- 使用“浏览并下载所选内容”选择远端文件或文件夹，只下载本次选择且不改已保存范围；“预览当前下载范围”列出当前规则命中的路径、数量与字节数，不传输文件内容。
- 下载范围编辑可连续增删路径并调整类型和大小，选择保存后一次写入；取消保留原设置。移除末条路径时提示恢复整项目内置规则。
- 全量上传、指定文件上传、manifest 受控同步。
- 可选的保存后增量上传。
- “查看当前传输”显示本窗口的方向、目标、阶段与可用进度，可手动刷新。服务器选择器可编辑指定服务器的名称、本地与远端根目录及启停状态，取消不保存。
- 共享服务器配置可从 `~/.ssh/config` 及 Include 文件导入多个 SSH 别名；连接时由 SSH 应用该别名的配置，重导保留名称、停用状态和其他用户字段。导入不会执行外部命令，条件 Match 中的 Include 不自动枚举。`servers.list` 包含停用配置；选择列表只显示启用项，可刷新并显示当前项。保存、切换和导入保留其他配置，配置文件损坏或读取失败时显示错误。
- 创建项目和更新目标时，确认展示的目标与写入的配置一致；服务器 ID 优先于显示名。上传操作保留已有服务器 ID 供原传输的取消和对账使用。
- 创建项目遇到已有不同远端绑定时，需明确重绑或选择其他本地目录；API 创建不会隐式重绑。多根工作区的快捷命令使用当前编辑器所属项目，无法确定时提示选择项目。交接提示始终绑定原项目与原目标。
- 独立的远端下载范围；上传与下载范围分别配置。 范围文件损坏或无法读取时会报错，不会改为全量下载或覆盖其他目标。
- 上传时若本地目录无法遍历，会保留错误并停止更新上传基线；远端目录浏览失败会显示实际错误，空目录仍正常显示为空。
- 服务器配置的 `privateKeyPath` 是本机 OpenSSH 私钥文件路径；Worker 间传输需要该密钥时由本机转发，不复制私钥。
- `servers.save` 可保存停用配置；停用的配置不能设为活动服务器，停用当前服务器时活动项切换到其他已启用配置或留空。
- 上传前强制确认本机路径、服务器账号和远端目标路径。
- 本机 JSON-RPC API；自动化调用统一使用 `simpleex sftp ...`（`simple-sftp-api` 独立 CLI 已撤销）。

## 安装

1. 安装最新版 `simple-sftp-<version>.vsix`。
2. 如果使用 SimpleExperiment，也安装其配套版本。
3. 执行 **Developer: Reload Window**。

```powershell
npm run install:latest
```

## 快速开始

### 独立使用

1. 打开本地项目文件夹。
2. 运行命令 **SimpleSFTP: 创建或打开远端项目**。
3. 选择 SSH host 或共享服务器配置。
4. 填写远端项目目录。
5. 在强确认窗口核对本地目录、服务器账号和远端路径。
6. 使用 **远端同步到本地** 或 **上传工作区到目标**。

### 与 SimpleExperiment 配合

通常不需要手工填写 SimpleSFTP 目标。在 SimpleExperiment 中配置 Hub/Worker 后，“准备 Agent 并启动”和运行前同步会把最终解析出的远端项目路径写入共享服务器配置。

推荐顺序：

```text
配置 Xshell 会话
→ 在 SimpleExperiment 填写 Hub/Worker 项目父目录
→ 准备 Agent 并启动
→ 插件生成对应 SimpleSFTP 目标
→ 运行前自动同步代码
```

远端代码目录始终由用户配置计算：

```text
<项目父目录>/<当前工作区名称>
```

例如项目父目录为 `/data/experiments`，本地工作区名为 `my-project`，上传目标是 `/data/experiments/my-project`。不要把当前项目名填成父目录。

## 命令

| 命令 | 功能 |
| --- | --- |
| 创建或打开远端项目 | 选择远端目录并创建本地同步工作区。 |
| 远端同步到本地 | 已设置范围时仅下载所选远端文件；否则使用内置安全排除规则。 |
| 上传工作区到目标 | 上传全量文件或 manifest 指定的受管文件。 |
| 上传指定文件到目标 | 供 API/编排器上传明确文件；同批文件和生成清单不能映射到同一个远端路径。 |
| 上传并标记交接 | 上传后写入交接标记。 |
| 设置下载文件范围 | 浏览远端项目，选择允许下载的文件或文件夹，并设置文件类型与大小上限。 |
| 选择服务器 | 切换共享服务器配置。 |
| 导入 VS Code SSH 配置 | 从 `~/.ssh/config` 导入 host/user/port。 |
| 查看当前目标 | 显示当前本地路径、远端路径、host、user 和 port。 |

## 配置

普通用户优先使用面板和共享服务器配置。常用设置：

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `remoteBase` | 空 | 默认远端项目根目录；可为空，调用方显式传入时优先。 |
| `localBase` | 空 | 默认本地项目根目录。 |
| `sshHost` / `execHost` | 空 | 默认 SSH alias；不要填写私密信息。 |
| `userName` | 空 | 默认用户名。 |
| `sshPort` | `22` | 默认 SSH 端口。 |
| `uploadOnSave` | `true` | 保存时上传变更文件。实际上传前若服务器、账号、目录或忽略规则有变化，本次传输会停止。旧版路径确认需重新核对。若上次同步记录缺少目标身份或目标已变更，请核对后先完成一次整项目同步。 |
| `connectTimeoutSeconds` | `15` | SSH 建连超时。 |
| `uploadTimeoutSeconds` | `600` | 单次传输整体超时。 |
| `uploadCancellable` | `true` | 进度窗口显示取消按钮。 |
| `workspaceHostRoot` / `workspaceContainerRoot` | 空 | 仅 Dev Container 工作区映射需要。 |

共享服务器配置保存在：

```text
%APPDATA%\SimpleSFTP\server-profiles\servers.json
```

## 同步规则

默认排除 `.git`、IDE 目录、Python 缓存、虚拟环境、构建产物、`node_modules`、数据集、checkpoint、模型权重、日志、输出目录、压缩包和常见二进制数组文件。

旧的“设置跳过文件”和目标级 ignore 配置已移除，插件不再读取 `sftp-target-ignores.json`、调用参数或服务器配置中的自定义 ignore。未设置下载范围时使用内置安全排除规则；设置下载范围后，远端到本地同步只读取所选远端路径中符合扩展名和大小上限的文件。移除最后一条路径前会提示将使用整项目内置规则；已设置的文件类型与大小保留，重新选择路径后生效。远端名称按原样选择；Windows 不支持或会冲突的本机名称会报错，不会改名。范围按服务器保存到本机项目的 `simple_cluster/sftp-download-scopes.json`。`.git`、`.vscode`、`.codex` 和插件状态目录始终不会进入下载范围。

同一主机、账号、端口和远端目录可通过不同目标名称复用同一下载范围。若已保存的范围互相冲突，或原名称已经指向其他目标，请先核对下载范围。插件会停止本次操作，避免下载到错误的项目。

全量上传不会镜像删除远端文件。manifest 同步采用调用方已确认的文件类型与大小规则，不再根据 `data/` 子目录或文件名重复过滤，仍会阻止路径越界以及 `.git`、`.vscode`、`.codex`、旧插件状态目录。上一版 manifest 中的受管文件若已从本版移除且仍在远端，须逐路径预览并两次确认清理。即使新文件已经上传，旧文件尚待处理或清单更新未确认时，同步仍显示未完成。

新版本状态文件写入 `simple_cluster/`。旧版 `zlk_cluster/code_sync_state.json` 只作为只读兼容来源；发现旧目录时会提示人工核对后手动删除，插件不会自动删除它。

交接标记的新写入位置是远端项目根下的 `simple_cluster/state/simple-sftp/handoff/`（保留你自定义的标记文件名）。远端项目根目录下的旧标记文件只作为只读兼容来源：仅当新位置文件确实不存在时才会读取一次；新位置文件损坏、为空或类型异常时不会回读旧文件，也不会提示清理旧文件。旧标记文件不会被写入、改名或删除，也不会进入上传或下载传输内容。

## 文件位置确认

上传、下载、交接和下载范围配置前会显示：

- 本机宿主路径；
- 服务器 label/host/user/port；
- 完整远端目录；
- 文件范围和数量。

选择 **仅本次继续** 只放行当前操作。选择 **此后该路径不再提醒** 只记住完全相同的项目、账号、端口和路径组合；任一条件变化都会再次询问。

API 调用危险动作必须传 `confirm: true`。SFTP 路径动作还需要 `pathConfirmed: true`，或已有精确匹配的免提醒记录。缺少确认时返回 `CONFIRM_REQUIRED`，不会产生副作用。

## 本机 API

`agents.lifecycle` 的独立服务迁移只适用于项目内专用 tmux 套接字和回环监听。先用 `inspect` 核对 `isolatedTmuxSocket`、窗口和旧服务摘要，再以相同身份和 `migrationDigest` 确认 `migrate`。如果旧窗口已关而原套接字仍在，须先确认能力表中 `isolatedClosedWindow` 为 1。将原检查的 `tmuxWindow` 作为该参数，连同原摘要再次检查。核对通过后以相同参数确认迁移，只完成登记。窗口、监听或运行文件有变化时停止，不清理套接字。

0.2.120 增加同窗口编排入口 `simpleSftp.downloadPaths`。SimpleExperiment 的同步范围操作通过该入口调用同一下载处理函数，保留当前写锁和项目身份，避免经 HTTP 后与自己持有的写锁冲突。完整路径确认、文件校验、传输记录和跨窗口互斥仍有效；普通 CLI/MCP 下载继续使用原 API。

每个 VS Code 窗口拥有独立 API 实例，并在 `SimpleSFTP/instances/` 发布带项目根目录的发现记录。配套 SimpleExperiment 从同窗口扩展导出读取 API；全局 `api.json` 仅保留兼容提示用途。请求可携带 `X-Simple-Api-Instance` 和 URI 编码的 `X-Simple-Api-Workspace`，接收及实际出队时均核对归属。另一个窗口或切换项目后留下的旧请求会被拒绝，不自动改投新窗口。更新配套插件后，请重载所有已打开的 VS Code 窗口。

扩展启动后监听本机回环端口，默认首选：

```text
127.0.0.1:19766
```

实际地址、token、pid 和版本写入：

```text
%APPDATA%\SimpleSFTP\api.json
```

端点：

- `POST /api/v1/rpc`
- `GET /api/v1/health`
- `GET /api/v1/capabilities`
- `GET /api/v1/openapi.json`
- `GET /api/v1/events`

请求必须带：

```http
Authorization: Bearer <token>
```

CLI 示例（统一入口，旧 `simple-sftp-api` 已撤销）：

```powershell
simpleex sftp status --json
simpleex sftp server list --json
simpleex doctor
```

统一入口当前已提供 status/capabilities 与 server、config、target、confirmations 域；同步、上传下载、清理与传输控制域随统一 CLI 后续批次提供。方法与参数以 `/api/v1/capabilities` 实时返回为准。

公开方法以 `/api/v1/capabilities` 的实时返回为准。

`sync.serverToServerFpsync` 支持跨 Plan 的精确文件数组，最多 5000 个安全相对路径。`compression: "auto"` 在源端只读采样最多 8 个文件的分散内容窗口、累计最多 256 KiB，SSH 采样最多 5 秒；比较实测样本压缩字节、CPU/耗时及近期链路吞吐，低收益或 CPU 成本过高时选择 `none`。gzip 总是兼容；zstd 只有两端均检测成功才参与选择，未安装时无需新增依赖。`singleStream: true` 不按 Plan 分包，但仍遵守字节与元数据边界。采样失败安全回退 gzip。吞吐摘要只在内存保留最近 64 个端点组合、15 分钟有效；尚无实测吞吐时使用明确标注的估计，估计耗时不等于实际提速。直接传输和本机中继都遵循同一策略，传后逐文件核对 SHA256。

超过 512 MiB 的单文件独立传输，以 8 MiB SHA256 块连续流式接收，上限 64 GiB。重试先验证暂存槽中已完成的块，再从缺失位置继续。完整文件验证后才发布。普通 tar 批次也必须完整接收并验证所有文件后才替换最终路径。

### 暂存槽已满怎么办

目标 Worker 在 `simple_cluster/.simple-sftp-staging/` 下为每个同步范围（`retentionKey`）的每条通道保留两个槽。同一代（`generation`）重试可复用原槽。默认开启的 `simpleSftp.autoReclaimExpiredCommittedSlots` 只做只读检查，不会自动移走或删除旧槽。预查确认本次分组需要的通道已满时，返回 `TRANSFER_STAGE_PENDING`、`notStarted: true` 和 `stageBlock`。空闲通道上的旧槽不会阻止其他通道传输。

如果先前的传输显示 `outcomeUnknown`，请先核实原请求是否退出。仅凭事后查询到的槽位，不能认定传输未启动。请勿手工删除锁或重复发送写请求。

1. 在 SimpleExperiment 对应任务上选择 **释放旧文件占用**。插件会在目标 Worker 重新检查槽位。只有唯一可释放、已经提交且未被占用的最旧一代可供审核。
2. 核对 Worker、路径和代次后确认隔离。旧槽移入本项目的 `clean_dir/`，训练结果保持不变。
3. 确认隔离完成后即可重试产物同步，无需先永久删除。若要删除隔离副本，须另行审核同一批完整路径并确认两次。

API 调用方可使用 `files.cleanup.stagedSlots`，传入原目标节点、`stageBlock.identity` 和作为 `generation` 的 `stageBlock.incomingGeneration`，只读复查该通道。没有唯一候选时保留原槽。

### 传输取消与恢复

`transfers.cancel` 支持 `operationId`、`transferId`（或 `id`）及两者组合。指定 `consumerRoot` 时按实际传输归属核对；不匹配返回 `identityMismatch`，无法确认归属返回 `outcomeUnknown`，均不取消目标。未指定根目录时保留原有单 ID 用法。

`transfers.reconcile` 使用原 `operationId` 和 `operationInstanceId` 核实原请求是否退出。请从 `transfers.list` 取得原身份，并检查实时能力 `transferSettlementReconciliation`。跨 Worker 同步会核对本机和两端的实际传输进程、接收槽锁及原资源登记。独立的 `upload.files` 核实不接受重试参数。旧的代码同步清单读取可在重载后按原项目、端点及精确只读登记核实。证据不足时保留原范围。`settled: true` 表示原操作已结束，传输结果仍须核对 SHA256。

### 下载映射与目标核对

`sync.downloadMappedPaths` 一次接收多条源到目标映射。请求需要明确的 `server`、本机安全根 `localPath`，以及 `entries`：每项含远端项目相对路径 `remotePath` 和本机项目相对路径 `localRelativePath`。同一来源可跨 Plan 合并 tar 流，接收校验成功后按映射发布。`compression: "auto"` 在 gzip/none 中按样本选择，`"gzip"` 强制 gzip；省略或 `"none"` 保持无压缩兼容。它不扫描整个项目，也不对每个文件单独发起 SSH。`confirm: true` 和 `pathConfirmed: true` 都是必需的；预览里包含每条映射。`overwrite: true` 才覆盖已有普通文件。`maxFileBytes` 默认 128 MiB。`metricsOnly: true` 只接受 csv/json/md/txt/log，并拒绝权重和检查点。绝对路径、`..`、符号链接、越出项目根、重复目标、把目录当文件，都会在传输前拒绝。失败或取消不报整批成功，不删除已有目标。`sync.downloadPaths` 仍然要求远端相对路径与本机相对路径相同。

`sync.projectTreeState` 的 `empty` 只表示直接目录为空。可选 `recursiveEmpty: true` 另外核验完整子树；文件、符号链接或排除的目录使该证据为假，遍历错误仍会返回错误。

指定文件上传时，`remotePath` 是实际目标目录。若同时传入 `server.remotePath`，两者必须一致；不一致时插件会拒绝上传。`target.show`、API 确认预览和实际传输使用同一目标解析逻辑。用服务器名称指定目标时，该名称必须匹配已保存的服务器配置；未知名称不会回退到当前活动服务器。上传前请核对预览中的主机、端口与远端目录。

`memoryOnly: true` 仅返回逐项 SHA256 核验后的 Base64 内容，不创建原始文件、接收槽、结果表或暂存目录；单文件和批次均限 4 MiB，必须提供每项的大小和 SHA256。0.2.60 新增能力 `methodOptions["sync.downloadMappedPaths"].memoryWrapperResults`：配合 `metricsOnly: true, wrapperResults: true`，支持包装器声明的 TSV、JSONL、YAML 和轻量二进制结果在审核页临时展示。该选项只扩展内存接收，权重、检查点、代码、状态和受保护目录继续拒绝，不放宽磁盘下载范围；不支持该能力时客户端应明确报告并保留版本，禁止回退到落盘缓存。

明确指定 `memoryOnly: true, kind: "files"` 可按同一 4 MiB、长度和 SHA256 校验规则读取受支持的普通文件；服务端的项目路径和受保护目录边界仍然生效。

### 清单校验与进度

普通连接无需设置隔离变量。专属 Worker 若使用独立 HOME，请在受控 SSH 环境中将 `SIMPLE_EXPERIMENT_ISOLATED_PROJECT` 设为项目物理根目录，并核对[受管窗口和共享准入锁](docs/managed-cleanup.md#专属-worker-的隔离目录)。

隔离测试宿主可在启动前单独设置 `SIMPLE_SFTP_DISABLE_REMOTE_HASH_CACHE=1`。该宿主读取项目、批量文件及目录清单时逐文件计算哈希，不打开远端 SQLite 缓存。Worker 间传输经本机内存中继，避免源 Worker 向目标发起新的 SSH 连接。此设置不会改变其他宿主，也不会替代项目路径、传输准入和权限检查。

`sync.projectInventory` 的精确 `scopePaths` 通过 SSH stdin 发送，每次最多 5000 路径、1 MiB；能力 `projectInventoryStdinScopes` 由 live capabilities 公布，旧客户端参数仍兼容。目录遍历只进入请求范围的祖先和子树；SQLite 分批索引读取本次范围的缓存，不载入整个项目历史。复用 SHA256 前核对 dev/ino/size/mtime/ctime、打开的文件身份和最终路径身份；内容或身份变化时重新哈希，缺失与未验证文件不能冒充成功。

清单、哈希、打包、网络传输、解包、复核、发布分别上报进度。`transferredBytes` 只统计实际流字节，控制 JSON、心跳和读取校验字节不混入；本机中继两端共用一个流身份避免重复计数。压缩流在 EOF 前持续转发并报告字节，哈希进度最多每 250ms 更新及阶段结束时补最终计数。既有 gzip/pigz/zstd 自动协商、SHA256 差异同步、背压与断点恢复继续使用，不新增必须安装的工具包，不生成落盘压缩包。

## 故障排查

| 问题 | 处理 |
| --- | --- |
| 连接超时 | 核对 host、port、VPN、防火墙和本机网络。 |
| 认证失败 | 先用系统 `ssh <alias>` 登录测试。 |
| SFTP subsystem 不可用 | 确认服务器允许 SFTP 子系统。 |
| 权限不足 | 确认远端目录存在且当前用户可写。 |
| 上传卡住 | 在进度窗口取消，或用 transfers API 停止；调低大文件并发并检查网络。 |
| 参数过长 | 升级到 manifest/file list 打包版本，并把大型第三方仓库加入 ignore。 |

## 开发

```powershell
npm test
npm run package
```

按改动先执行并记录必要测试。`npm run package` 检查运行时并组装 VSIX，不自动运行测试、安装或发行。生成的 `.vsix` 位于仓库根目录，历史发布包不要覆盖。
