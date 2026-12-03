# CI 看板扩展接口

导入时将平台记录转换为 Entity、Event、StateTransition 和 Relation。看板从 HTTP API 读取这些记录，依赖范围和信息栏分别有自己的注册接口。

## 注册归档解析器

通过本地 Python 文件注册解析器。命令可以重复传入多个 --parser-plugin。插件由导入进程执行，应使用可信的本地文件。

~~~powershell
python -X utf8 scripts/import-archive.py 'C:/path/to/diagnose.zip' --parser-plugin 'C:/path/to/cache_plugin.py'
~~~

插件导出 register(registry)。所有 source reader 和 parser 都返回可迭代对象，遇到无关记录时可不产出结果。回调得到当前归档上下文，source reader 可读取归档条目，parser 可读取同一条 Record 并产出不同类别的数据。

| 注册函数 | 数据契约 |
| --- | --- |
| register_source(name, read) | read(context) 产出 Record(raw, ref, evidence_kind)。ref 应定位到原文件的行或 JSON 记录。 |
| register_entity_type(raw_kind, entity_type, model=…) | 声明源侧类型、API 中的实体类型及展示或生命周期元数据。 |
| register_entity_parser(source, parser) | 产出 Entity(raw_id, kind, label, …)。raw_id 使用源侧稳定 ID。 |
| register_event_parser(source, parser) | 产出 Event(entity, at, kind, title, …)。默认同时进入事件列表和时序打点。设 marker=False 时只保留事件和证据。 |
| register_state_parser(source, parser) | 产出 State(entity, at, state, source_state=…, until=…)。state 用于归一化和配色，source_state 保留日志原词。until 用于有证据的结束时间。自定义来源的连续回调可画到下一次状态变更。只保留状态点时用 project_interval=False。 |
| register_state_alias(source_state, state) | 注册源状态和归一化状态之间的映射。 |
| register_relation_type(kind, model=…) | 声明边的类别、可连接的端点类型及依赖视图遍历方向。 |
| register_relation_parser(source, parser) | 产出 Relation(source, target, kind, since, until=…)。端点使用 raw_id，since 和 until 分别为生效和失效时刻。 |

默认解析器在 scripts/import-archive.py 的 register_defaults 中注册。多个解析器可订阅同一来源。替换某一来源或某类既有解析器时传入 replace=True。Event 和 State 可以由同一条记录各自生成；单次心跳适合生成 Event，观测到状态变更时再产出 State。Event 的证据直接取自对应的 Record，源词、时间和实体关联都可以独立核对。

下面的例子从归档中的 cache/records.json 读取缓存绑定记录。数组元素包含 job_id、cache_id、ts、released_at 和 state，job_id 对应本次归档已有的 Job。

~~~python
from archive_registry import Entity, Event, Record, Relation, State


def read_cache(context):
    for index, row in enumerate(context.archive.json("cache/records.json", [])):
        yield Record(row, f"cache/records.json#/{index}", "raw_log")


def cache_entity(record, context):
    cache_id = record.raw["cache_id"]
    yield Entity(cache_id, "cache", cache_id, source="cache")


def cache_event(record, context):
    row = record.raw
    yield Event(row["cache_id"], row["ts"], "cache_attached",
                "cache_attached", source="cache")


def cache_state(record, context):
    row = record.raw
    source_state = row["state"]
    yield State(row["cache_id"], row["ts"], context.registry.normalize_state(source_state),
                source_state=source_state, until=row.get("released_at"), source="cache")


def cache_relation(record, context):
    row = record.raw
    yield Relation(row["job_id"], row["cache_id"], "USES_CACHE", row["ts"],
                   row.get("released_at"))


def register(registry):
    registry.register_entity_type("cache", "CacheVolume", model={
        "lifecycle": {"signalsFromSource": ["Ready"]}
    })
    registry.register_relation_type("USES_CACHE", model={
        "kind": "runtime",
        "paths": [{"from": "Job", "to": "CacheVolume", "direction": "forward"}],
    })
    registry.register_state_alias("cache_ready", "Ready")
    registry.register_source("cache", read_cache)
    registry.register_entity_parser("cache", cache_entity)
    registry.register_event_parser("cache", cache_event)
    registry.register_state_parser("cache", cache_state)
    registry.register_relation_parser("cache", cache_relation)
~~~

## 注册实体与依赖目录

内置目录在 src/ci-model.json。归档注册的新实体、关系和状态别名随归档写入 dependencyModel，HTTP 服务以运行维度加载，通过 GET /api/model?runId=… 查看。自定义的 JS 数据接入可以用 src/ci-model.mjs 的 createDependencyRegistry() 独立建表，或调用服务的 registerEntityType(type, definition) 与 registerDependencyType(type, definition) 扩展默认目录。

每种边的 kind 为 structural、job 或 runtime。paths 指定 from、to 和 direction，端点可写单个类型或类型数组，direction 可为 forward、reverse 或 both。direction 只影响依赖范围搜索，HTTP 响应中的原始边方向保持不变。

- structural 用于包含、展开等结构，例如 Job 到 Step、扩展 Job 到子流水线。
- job 用于显式 Job 关系。依赖查询沿上游或下游各自展开。一条路径经过共享前置 Job 时保持原方向，因此不会把兄弟 Job 附带进来。
- runtime 用于分配、执行和绑定等运行时关系。链上的时间窗口需有交集，边使用左闭右开区间。同一 Runner 在不同时间服务不同 Job 时，按实际绑定时间选择关联资源。

GET /api/runs/{runId}/dependencies?entityId=… 返回起点、可到达实体及实际使用的关系。时间线用这些实体筛选轨道，资源的生命周期仍可延续到解绑之后，关系明细单独显示绑定有效期。

## 注册前端信息栏

public/ci-panels.mjs 提供 createPanelRegistry() 和默认 panelRegistry。当前页面使用默认实例。扩展脚本可以在 index.html 的模块入口调用 mountConsole 之前注册，也可以通过 mountConsole(root, request, {panels}) 传入自己的 registry。自建 registry 可以用 app.mjs 的 installDefaultPanels(panels) 添加内置面板，再调用 remove(id) 下线指定面板。

~~~js
import { panelRegistry } from '/ci-panels.mjs';

const removePanel = panelRegistry.register({
  id: 'cache-inspection',
  slot: 'right',
  order: 60,
  render({ entity, escape }) {
    return entity?.entityType === 'CacheVolume'
      ? '<p>缓存卷 ' + escape(entity.displayName) + '</p>'
      : '';
  },
});

// 动态关闭时调用 removePanel()。
~~~

slot 可用 right 或 bottom。order 控制同一位置中的顺序。render(context) 返回可信扩展生成的 HTML，可用 escape 处理日志和实体文本。可选的 onEvent(event, context) 接收面板内的 click、change、input 和 keydown。需要接管原有点击行为时，调用 event.preventDefault()。

context 提供 run、entity、track、slice、event、events、markerEvents、playhead、window 和 dependencyFocus。可调用 actions.selectEntity、selectEvent、setPlayhead 和 openLogs。右侧详情卡和底部关系面板按当前选择和时间窗口重新渲染。
