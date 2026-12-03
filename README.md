# CI 执行观测 Demo

用于查看一次自研 CI Pipeline Run 的调度、执行和资源回收。页面通过同源 HTTP API 查询，可以切换 Kubernetes、池化 VM 模拟样例和本地导入的真实诊断归档。

## 启动

需要 Node.js 22 或更高版本，无需安装依赖。在此目录执行：

```powershell
npm start
```

打开 [http://127.0.0.1:4173](http://127.0.0.1:4173)。需要更换端口时，在启动前设置 `$env:PORT = '4174'`。`npm test` 运行 Demo 的契约检查。

## 排查路径

- 选择 `run-10826`，从失败的 `integration-tests` 找到 Pod 调度失败事件。用同一时间轴对比 Job 等待、资源申请、Pod 状态、失败回调和资源清理。另一个 Job 使用的 Node 缺少状态历史，显示为未知。
- 拖动 **横轴缩放** 滑条，向右放大，最窄显示 1 秒。也可以拖动横轴刻度选区，或在实体详情中选择要放大的区间。**适应全程** 将横轴恢复到整次运行。
- Runner 轨道用虚线显示 `job_start → job_end` 的占用记录。点 `heartbeat_lost` 标记可查看原始事件。收到明确的 `unregistered` 后，终态显示到归档观测截止。
- 在 Job 或扩展 Job 的详情中点 **查看依赖时序**，在同一横轴上看该 Job、Step、子流水线及通过已有关系关联的 Runner、Pod、VM 等。关系记录保留方向和有效期。
- 打开拓扑，移动时间游标查看关系何时建立或解除。使用全历史视图时，已删除 Pod 的关系仍可查询。
- 选择 `run-10825`，对照池化 VM 的 Runner 注册超时、隔离、重试和释放。成功重试使用的 VM 随后被下游 Job 再次租用。两套资源路径使用同一套 API 与页面组件。

## 导入真实归档

导入器需要 Python 3.9+，不需要第三方包。它读取诊断 ZIP（包含 `pipeline/octopus_data.json`），或读取 Git 树里的 `.zip.manifest.json` 及分片。导入前检查分片数量、每片大小和 ZIP CRC。整个过程不切换源仓库分支。

```powershell
# 已经拼好的诊断 ZIP
python -X utf8 scripts/import-archive.py 'C:/path/to/diagnose.zip'

# 从 langGraph-autotest 已 fetch 到本地的 Git 引用读取全部诊断包
$sourceRepo = 'F:/Projects/langGraph-autotest'
$importArgs = @('--git-repo', $sourceRepo, '--ref', 'origin/main')
git -C $sourceRepo ls-tree -r --name-only origin/main -- docs/samples/raw-archives |
  Where-Object { $_ -like '*.zip.manifest.json' } |
  ForEach-Object { $importArgs += @('--manifest', $_) }
python -X utf8 scripts/import-archive.py @importArgs
```

带 `raw/jobs/`、`raw/runners/` 的补充全量包用 `--supplement-manifest <Git 树内清单路径>`。导入器用 Octopus 或 GitCode 的流水线 ID 关联诊断包。缺任何分片都会报错。

默认结果在 Git 忽略的 `.local/archives/` 下。用 `--out` 可指定其他本地目录，启动服务时用 `TRACE_ARCHIVE_DIR` 指向它。导入后重启 `npm start`。在运行下拉框选真实归档，点 **归档日志** 查看后端 CLS、GitCode Job、Octopus Job 日志和原始状态 JSON。实体详情可按已证实的关联缩小日志范围。没有唯一关联的文件仍可从运行全程打开。

时间线优先读取 `trace/graph.json` 的区间和 `trace/events.jsonl` 的事件。缺 trace 的包只用实际存在的 Octopus 时间字段，不填补缺失区间。归档里的本地时间按 UTC+08:00 解析，API 响应统一为 UTC。Job 到 Runner 的实线关系使用已记录的 Runner ID 和运行区间。已有 Pod 事件可以作为证据，缺失的 Node 和 VM 租约不会自动补出。日志保存在项目本地，和公开的模拟数据分开。

## 数据模型

| 记录 | 主要字段 | 含义 |
| --- | --- | --- |
| `Entity` | `entityId`, `entityType`, `displayName`, `sourceSystem`, `attributes` | 表示 Pipeline、Job、ResourceRequest、ResourcePool、Cluster、Pod、KubernetesNode、Runner、VM 等。Job ID 包含执行尝试，Pod ID 保留集群、命名空间和 UID 的上下文。 |
| `StateTransition` | `transitionId`, `entityId`, `fromState`, `toState`, `timestamp`, `ingestedAt`, `source`, `reason`, `correlationId`, `rawRef` | 保存源系统的状态变更。按事件发生时间构建区间，接收时间保留作排障证据。 |
| `Relation` | `relationId`, `fromEntityId`, `toEntityId`, `relationType`, `validFrom`, `validTo`, `correlationId` | 有向边。逻辑依赖 `DEPENDS_ON` 与实际分配 `ALLOCATED_TO` 各有语义。 |
| `Event` | `eventId`, `eventType`, `timestamp`, `ingestedAt`, `sourceSystem`, `entityId`, `correlationId`, `rawRef`, `evidenceKind`, `rawLog?` | 调度拒绝、回调和清理等离散证据。一条事件无需触发状态变更。 |

响应时间使用 UTC，精度为毫秒。Run 的 `finishedAt` 是业务结束时间，`endAt` 是观测窗口右端，可以包含后续资源清理。查询窗口可以从一个状态的中间开始。时间线会返回裁剪后的 `slice`，并保留窗口内真实发生的状态变更。由观测或查询窗口截断右端的区间标记为 `open: true`。有实体存在的证据但没有状态记录时，返回 `Unknown`；实体还未出现的时段留空。

### 实体层级和状态归并

状态目录在 [src/ci-model.json](src/ci-model.json)，也可以请求 `GET /api/model`。目录分别列出样例已观察状态、平台回调解析器支持的状态和预留状态。典型路径仅用于说明，历史回放不会要求每次执行经过所有状态。

```text
Pipeline (root) → Stage → Job → Step
                       └→ ExtensionJob → Pipeline (child) → Stage → Job → Step
                              Job ── RUNS_ON ──→ Runner
```

- `CONTAINS` 表示执行结构，`DEPENDS_ON` 来自同一流水线中能明确映射到执行实例的 `needs`。`EXPANDS_TO` 按父侧 mapping 或子侧 `parent_job_run_id` 连接壳与子流水线。`RUNS_ON` 只关联普通 Job 和有实际绑定的 Runner，Runner 在不同时间可以服务不同 Job。
- Stage 内 `id` 可以是定义 ID，`job_id` 才是这次的执行 ID。Step 使用 Job 执行 ID 和 Step 执行 ID 组成实体键。若归档没有子流水线的 Stage 证据，保留 `Pipeline → Job` 的降级关系。
- 普通 Job、Stage 和 Pipeline 仍以各层自己的平台上报为准。下层结果会参与上层聚合；收尾、取消、`continue-on-error` 和阶段策略也会改变结果。缺平台结果时不重算一个假终态。
- 扩展 Job 采用关联子流水线的状态区间，响应的 `derivedFromEntityId` 指向该子流水线。壳的原始上报仍可在实体属性和事件里查看。子流水线没有观测的时段保留壳上报。
- Runner 的占用阶段与 Runner 自身生命周期分开。Job 占用区间显示为 `Busy`，注册、心跳丢失和注销作为独立证据。空档不自动标为 `Idle`。前端时序筛选中的「仅 Step」可以单独查看 Step。

归档回放优先显示 `Slice.sourceState` 和 `Run.sourceStatus` 的原始拼写。状态图例从当前可见轨道与时间窗口生成。只有时间字段的区间携带 `sourcePhase`，用虚线显示字段范围；`state` 仍用于配色和查询。

### 时间线事件与原始记录

时序图的菱形从 `Event` 渲染。靠得很近的事件共享一个标记，详细列表保留每条事件及其证据。竖直游标表示回看时刻。

| `evidenceKind` | 点开的内容 |
| --- | --- |
| `raw_log` | 归档内保存的那条服务日志记录，如 CloudScope 的一条日志。 |
| `trace` | 归档整理后的 trace 记录，如 `job_start`、`job_end`。记录的来源系统可能是 CloudScope。 |
| `snapshot` | 平台状态快照、回调提取记录或原始时间字段。 |
| `fixture` | 模拟数据的来源样例。 |

证据接口保留 `sourceRecord`。可唯一定位后端原始日志时，事件还给出 `rawLog.logId` 和从 1 开始的 `rawLog.lineNumber`，可按 `offset=lineNumber-1&limit=1` 打开。PyTorch 的 Runner 清理记录用完整 Runner ID、对应消息类型及同一个百分之一秒时间段匹配 CloudScope。未取得唯一匹配的记录仍可以打开归档 trace。正常心跳需用完整 Runner ID 关联到本次 Run。

## 扩展接口

[扩展接口与示例](docs/extension-api.md) 给出了事件、状态、实体和关系解析器的注册方式，以及右侧与底部面板的 JavaScript 注册接口。

## HTTP API

契约见 [OpenAPI 3.1](public/openapi.json)。服务启动后也可从 [本地 /openapi.json](http://127.0.0.1:4173/openapi.json) 读取。路径中的 ID 按不透明字符串处理；查询参数用 URL 编码。所有 API 支持 `GET` 和 `HEAD`，`HEAD` 使用相同状态码和响应头，返回空响应体。

| 路由 | 可选查询参数 | JSON 响应 |
| --- | --- | --- |
| `/api/model` | `runId` | 实体类型、状态目录、关系和状态名称映射。指定运行后合并该归档注册的扩展类型。 |
| `/api/runs` | — | `{ runs }` |
| `/api/runs/{runId}` | — | `{ run, entities }` |
| `/api/runs/{runId}/timeline` | `from`, `to`, `entityId` | `{ runId, startAt, endAt, tracks }`。每条轨道含 `entity`、`slices`、`events`、`transitions`。 |
| `/api/runs/{runId}/topology` | `at` | `{ runId, at, entities, relations }`。缺省 `at` 返回全程关系，`at` 为 `null`。 |
| `/api/runs/{runId}/dependencies` | `entityId`（必填） | `{ runId, entityId, entities, relations }`。响应保留依赖边本身的时间边界。 |
| `/api/runs/{runId}/events` | `entityId`, `severity`, `from`, `to`, `limit`, `offset` | `{ runId, events, nextOffset }`。事件带 `evidenceUrl`。 |
| `/api/runs/{runId}/events/{eventId}` | — | `{ runId, event, isMock, sourceRecord }`。通过 `event.evidenceKind` 识别来源，有原始日志定位时使用 `event.rawLog`。 |
| `/api/runs/{runId}/logs` | `entityId` | `{ runId, logs }`。按实体筛选可唯一关联的归档文件。 |
| `/api/runs/{runId}/logs/{logId}` | `offset`, `limit` | `{ runId, log, offset, lines, nextOffset }`。按行分页，默认 120 行，最多 300 行。 |

- **时间范围**使用带时区的 RFC 3339，例如 `2026-12-03T02:04:38Z`。毫秒支持 1 至 3 位小数。状态变更和事件按发生时间排序，筛选窗口为 `[from, to)`。时间线用 Run 观测边界填补省略的端点，并与观测窗口求交。返回中的 `startAt`、`endAt` 是实际窗口边界。事件列表可以省略任一端点。
- **历史拓扑**要求 `at` 位于 Run 观测窗口内，包含两个端点。只返回该时刻有效的边 `validFrom <= at < validTo`。当 `validTo: null` 时，关系尚无解除记录。选定时刻能看到已出现的 Pipeline、Job 和有效边所连接的资源。
- **分页**在过滤后的事件列表上按时间应用 `offset`，默认 `0`。`limit` 为 1 至 200，省略时返回偏移后的全部匹配项。`nextOffset: null` 表示读完。多次请求保持相同筛选条件，即可传回 `nextOffset` 继续读。Demo 的样例是固定快照；接入持续写入的事件库后，再为分页定义稳定快照或事件游标。
- **错误**用 `error` 给出人可读说明，`code` 给出稳定的机器可读类型，参数错误带 `parameter` 时可直接定位字段。错误包含非法参数或时间范围（`400`）、找不到 Run、实体、事件或路由（`404`）、不支持的方法（`405`）和查询失败（`500`）。未知参数和重复参数也返回 `400`。

下面的调用从同一故障窗口取状态、有效资源关系和 Pod 警告，再读取第一条警告的来源记录。

```powershell
$demoOrigin = 'http://127.0.0.1:4173'
$runPath = "$demoOrigin/api/runs/run-10826"
$podId = [uri]::EscapeDataString('pod:ci-ap-east-1:ci-runners:c91f-integration')
$from = '2026-12-03T02:04:00Z'
$to = '2026-12-03T02:09:10Z'

Invoke-RestMethod "${runPath}/timeline?from=$from&to=$to&entityId=$podId"
Invoke-RestMethod "${runPath}/topology?at=2026-12-03T02:04:38Z"
$warnings = Invoke-RestMethod "${runPath}/events?entityId=$podId&severity=warning&from=$from&to=$to&limit=1"
Invoke-RestMethod "$demoOrigin$($warnings.events[0].evidenceUrl)"
```

## 选型与参考

项目用原生 Web 组件和 Node.js HTTP 服务。浏览器从统一查询接口取数据，按同一时间坐标渲染多实体轨道，切换到拓扑时复用 Run、实体和游标。样例数据与查询投影位于 `src/`，因此可以用 CI 平台自己的查询实现替换数据层。

| 参考 | 对 Demo 的启发 |
| --- | --- |
| [Buildkite Waterfall 新版](https://buildkite.com/resources/changelog/449-a-redesigned-waterfall-view/) 和 [Canvas](https://buildkite.com/resources/blog/visualize-your-ci-cd-pipeline-on-a-canvas/) | 2026 年 12 月 1 日发布的新构建页展示运行中任务，并区分等待、派发和执行。Canvas 提供独立 DAG。 |
| [Perfetto Track Events](https://perfetto.dev/docs/instrumentation/track-events) | 用轨道、区间和瞬时事件表达执行历史。跨轨道因果可按需查看。 |
| [Grafana State Timeline](https://grafana.com/docs/grafana/latest/visualizations/panels-visualizations/visualizations/state-timeline/) 和 [Node Graph](https://grafana.com/docs/grafana/latest/visualizations/panels-visualizations/visualizations/node-graph/) | 为状态留出数据缺口，从另一份节点和边数据绘制拓扑。 |
| [Argo Workflow Archive](https://argo-workflows.readthedocs.io/en/latest/workflow-archive/) 和 [Tekton TaskRun](https://tekton.dev/docs/pipelines/taskruns/) | 可参考工作流、任务、Pod 的映射，以及把运行历史与原始日志留存分开。 |
| [Datadog 自定义 CI](https://docs.datadoghq.com/continuous_integration/pipelines/custom/) 和 [Komodor Kubernetes 事件历史](https://komodor.com/blog/a-software-developers-guide-to-getting-started-with-kubernetes-part-2/) | 前者参考跨系统执行事件和日志关联，后者参考 Kubernetes 资源历史和故障证据。 |

## 接入自研平台

| 来源 | 可映射的数据 |
| --- | --- |
| CI 控制面 | Run 和 Job attempt ID、声明的 Job 依赖、最终状态和回调。 |
| 调度服务 | 资源申请 ID、排队及分配事件、分配的集群或 VM 池、释放记录。 |
| Kubernetes Watch / Events | 集群 ID、namespace、Pod UID、Node UID、调度和删除事件。 |
| VM 池、Runner | VM 实例 ID、lease ID、Runner ID、认领和归还事件。 |
| 日志、Trace | 在事件上保存可解析的原始证据引用和关联 ID。Trace 可参考 [OpenTelemetry CI/CD 语义约定](https://opentelemetry.io/docs/specs/semconv/cicd/)。 |

当前支持模拟样例和本地真实归档回放。在线采集、权限、跨源时钟偏差和大规模查询尚未接入。

## 运维排障功能优先级

以下是后续功能。现有页面已经能从单次 Run 查看状态、历史关系和离散事件。

| 优先级 | 功能 | 值班时要解决的问题 |
| --- | --- | --- |
| P0 | 阻塞诊断和证据跳转 | 打开 Job 就看到卡住的阶段、持续时间、报告组件和支持判断的事件。点击证据定位时间线，或带相同时间窗打开对应日志。 |
| P0 | 运行中视图与采集新鲜度 | 显示最近收到事件的时间和各来源的采集状态，区分继续推进、阶段超时和数据未采集。Job 已结束但资源还没归还也能单独看到。 |
| P1 | 从资源反查影响范围 | 从集群、Node、VM 或池按时间回查关联 Run。分开标记已绑定的 Job 和还在等容量的 Job，并显示当时的容量、Node 条件或 VM 池在租与隔离数量。 |
| P1 | 和上次成功或同 Job 重试对比 | 对齐 Job 名和执行尝试，比较等待依赖、排队、资源准备、执行和回收耗时，再看镜像摘要、资源规格、Runner 版本的变化。 |
| P2 | 跨服务 Trace 或阶段告警 | Trace 串起调度、基础设施分配和 Runner 注册。采集稳定后，可按集群或 VM 池监测排队耗时、注册超时和回收积压。 |

**先做阻塞诊断。** 用两条现有样例做验收：

- `run-10826` 应显示 `integration-tests` 的 Pod 等待调度 4 分 57 秒。证据显示请求 8 CPU，调度器报告没有匹配节点可提供所需 CPU。下游 `publish` 被跳过属于影响。实际对接时，把调度器的资源请求与可分配量和运行中 CPU 利用率分别展示。 [Kubernetes Pod 排障](https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/) · [资源管理](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)
- `run-10825` 应显示第一次 VM lease 已分配，Runner 90 秒未注册并触发隔离，重试使用另一台 VM 后成功。再用 lease 关系验证复用和归还，避免把长期存在的 VM 等同于某次 Job 的租约。

第一批真实接入可以选一个 namespace 和一个 VM 池。Kubernetes 分开采集 `PodScheduled`、容器启动和 Runner 注册事件。使用 `clusterId + podUID`、Job attempt ID、lease ID 关联证据，保留发生和接收时间，并接入现有日志存储。Kubernetes Event 只有有限留存，Pod 删除后需要从已保存的证据回放。 [Kubernetes Event API](https://kubernetes.io/docs/reference/kubernetes-api/events/event-v1/) · [Kubernetes 日志架构](https://kubernetes.io/docs/concepts/cluster-administration/logging/)
