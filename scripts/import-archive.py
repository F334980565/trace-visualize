#!/usr/bin/env python3
"""Convert a diagnostic ZIP (or a Git-hosted split ZIP) to a local replay dataset."""
import argparse
import collections
from datetime import datetime, timedelta, timezone
import io
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import zipfile

from archive_registry import ArchiveRegistry, Entity, Event, ParseContext, Record, Relation, State, load_parser_plugin

UTC = timezone.utc
PLATFORM_TIME = timezone(timedelta(hours=8))
MODEL = json.loads((Path(__file__).resolve().parents[1] / "src" / "ci-model.json").read_text(encoding="utf-8"))
TYPES = {"pipeline": "Pipeline", "parent": "Pipeline", "stage": "Stage", "job": "Job",
         "extension": "ExtensionJob", "step": "Step", "runner": "Runner", "runnerSet": "RunnerSet", "pod": "Pod"}
LABELS = {
    "create": "创建", "queue": "进入队列", "assign": "分配", "ack": "Runner 确认",
    "start": "开始", "complete": "执行结束", "end": "结束", "state_change": "状态变更",
    "state": "状态快照", "job_start": "Runner 开始执行", "job_end": "Runner 执行结束",
    "pod_created": "Pod 创建", "pod_deleted": "Pod 删除", "heartbeat_lost": "Runner 心跳丢失",
}
MAX_ARCHIVE_BYTES = 128 * 1024 * 1024


def timestamp(value):
    if value in (None, "", 0, "0"):
        return None
    try:
        text = str(value).strip("[] ")
        if re.fullmatch(r"\d{10}|\d{13}", text):
            scale = 1000 if len(text) == 13 else 1
            dt = datetime.fromtimestamp(int(text) / scale, UTC)
        else:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                if not re.search(r"\d{2}:\d{2}", text):
                    return None
                dt = dt.replace(tzinfo=PLATFORM_TIME)
        return dt.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def split_archive(repo, ref, manifest_path):
    def read(path):
        try:
            return subprocess.check_output(["git", "-C", str(repo), "show", f"{ref}:{path}"],
                                           stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as exc:
            raise ValueError(f"Git 中缺少归档文件 {path}") from exc

    if not manifest_path.endswith(".zip.manifest.json"):
        raise ValueError("分片清单路径必须以 .zip.manifest.json 结尾")
    manifest = json.loads(read(manifest_path))
    stem = manifest_path.removesuffix(".manifest.json")
    size, chunk_size, count = (manifest[key] for key in ("size", "chunkSize", "count"))
    if not (0 < size <= MAX_ARCHIVE_BYTES and chunk_size > 0 and count == (size + chunk_size - 1) // chunk_size):
        raise ValueError("归档分片清单的大小或计数无效")
    data = io.BytesIO()
    for index in range(count):
        part = read(f"{stem}.part-{index:03}")
        if len(part) != min(chunk_size, size - index * chunk_size):
            raise ValueError(f"分片 {index:03} 的字节数与清单不符")
        data.write(part)
    data.seek(0)
    return data, PurePosixPath(stem).name


def checked_zip(data):
    z = zipfile.ZipFile(data)
    try:
        if sum(item.file_size for item in z.infolist()) > MAX_ARCHIVE_BYTES:
            raise ValueError("解压后的归档超过 128 MiB")
        if bad := z.testzip():
            raise ValueError(f"ZIP CRC 校验失败：{bad}")
        return z
    except Exception:
        z.close()
        raise


class DiagnosticArchive:
    def __init__(self, data):
        self.zip = checked_zip(data)
        files = [item for item in self.zip.infolist() if not item.is_dir()]
        roots = [item.filename.removesuffix("pipeline/octopus_data.json") for item in files
                 if item.filename.endswith("pipeline/octopus_data.json")]
        if len(roots) != 1:
            self.zip.close()
            raise ValueError("需要一个含 pipeline/octopus_data.json 的诊断包")
        prefix = roots[0]
        self.entries = {item.filename[len(prefix):]: item for item in files if item.filename.startswith(prefix)}

    def read(self, name):
        return self.zip.read(self.entries[name])

    def json(self, name, default):
        return json.loads(self.read(name)) if name in self.entries else default

    def trace_records(self):
        path = "trace/events.jsonl"
        if path not in self.entries:
            return []
        return [Record(json.loads(line), f"{path}:{number}", "trace")
                for number, line in enumerate(self.read(path).decode("utf-8-sig").splitlines(), 1)
                if line.strip()]


def observed_intervals(node, job, state):
    meta = node.get("meta") or {}
    candidates = []
    for segment in meta.get("segments", []):
        start, end = timestamp(segment.get("from")), timestamp(segment.get("to"))
        if start and end and end > start:
            raw = str(segment.get("state") or segment.get("phase") or "")
            label = state(raw)
            occupied = node["kind"] == "runner" and label == "Running"
            fields = {
                "fallback": {"waiting": "queue_time → ack_time", "running": "ack_time → complete_time"},
            }
            phase = fields.get(segment.get("src"), {}).get(raw.lower(), "")
            if occupied:
                phase = "job_start → job_end"
            elif segment.get("phase") and not segment.get("state"):
                phase = {"queued": "queue_time → start_time", "running": "start_time → end_time"}.get(raw, phase)
            reason = ("Job 的 Runner 占用记录" if occupied else "归档 trace 使用 create_time 补出 initial"
                      if segment.get("src") == "db" and raw.lower() == "initial" else
                      (meta.get("seg_source") or "归档 trace 区间"))
            candidates.append((start, end, "Busy" if occupied else label, reason,
                               raw if not phase else "", phase))
    if not candidates and job:
        queued, ack, complete = (timestamp(job.get(key)) for key in ("queue_time", "ack_time", "complete_time"))
        for start, end, label, phase in (
            (queued, ack, "Waiting", "queue_time → ack_time"),
            (ack, complete, "Running", "ack_time → complete_time"),
        ):
            if start and end and end > start:
                candidates.append((start, end, label, "Octopus 运行详情时间字段", "", phase))
    # The inspector needs disjoint intervals. Runner occupancy can overlap, so
    # retain the earliest recorded interval and trim any overlapping display.
    out = []
    for start, end, label, reason, raw, phase in sorted(set(candidates)):
        if out:
            start = max(start, out[-1]["endAt"])
        if start < end:
            out.append(dict(state=label, sourceState=raw or None, sourcePhase=phase or None,
                            startAt=start, endAt=end, reason=str(reason), open=False))
    return out


def as_object(value):
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def build_hierarchy(nodes, root_id, root, octopus):
    pipelines = {root_id: root}
    for sub in octopus.get("sub_pipelines", []):
        if sub.get("pipeline_run_id"):
            pipelines[str(sub["pipeline_run_id"])] = sub.get("run_detail") or {}
    stage_parent, job_stage, shell_candidates, snapshots = {}, {}, collections.defaultdict(set), {}
    dependencies = set()
    for pid, detail in pipelines.items():
        nodes.setdefault(pid, dict(id=pid, kind="pipeline", label=detail.get("name") or pid[:8], meta={}))
        snapshots[pid] = detail
        corr = as_object(detail.get("correlation_info"))
        mapping = as_object(corr.get("extension_job_mapping") or corr.get("extensionJobMapping"))
        for job, child in mapping.items():
            if job and child:
                shell_candidates[str(job)].add(str(child))
        if pid != root_id and corr.get("parent_job_run_id"):
            shell_candidates[str(corr["parent_job_run_id"])].add(pid)
        declared_jobs = collections.defaultdict(set)
        pending_needs = []
        for entry in detail.get("stages") or []:
            stage_key = str(entry.get("stage_run_id") or entry.get("id") or "")
            if not stage_key:
                continue
            sid = f"{pid}/{stage_key}"
            stage_parent[sid] = pid
            snapshots[sid] = entry
            nodes[sid] = dict(id=sid, kind="stage", label=entry.get("name") or sid[:8],
                              meta={"state": entry.get("state")})
            for job in entry.get("jobs") or []:
                if not isinstance(job, dict):
                    continue
                run_key = str(job.get("job_id") or job.get("job_run_id") or job.get("id") or "")
                if run_key not in nodes:
                    continue
                job_stage[run_key] = sid
                if job.get("type") in ("workflow_call", "extension_job"):
                    shell_candidates[run_key]
                if job.get("id"):
                    declared_jobs[str(job["id"])].add(run_key)
                needs = job.get("needs")
                if isinstance(needs, str):
                    needs = [needs]
                if isinstance(needs, list):
                    pending_needs.extend((run_key, item) for item in needs if isinstance(item, str))
        for dependent, definition in pending_needs:
            matches = declared_jobs.get(definition, set())
            if len(matches) == 1:
                dependencies.add((dependent, next(iter(matches))))
    shells = {}
    for job, children in shell_candidates.items():
        if job in nodes and nodes[job]["kind"] == "job":
            nodes[job] = {**nodes[job], "kind": "extension"}
            if len(children) == 1 and (child := next(iter(children))) in pipelines:
                shells[job] = child
    for raw in [raw for raw, node in nodes.items() if node["kind"] == "stage" and raw not in stage_parent]:
        # Graph snapshots can include rendered synthetic stages without an Octopus ID.
        del nodes[raw]
    return stage_parent, job_stage, shells, snapshots, dependencies


def collect_steps(nodes, records, state):
    groups = collections.defaultdict(list)
    parents = {}
    for record in records:
        row = record.raw
        job = str(row.get("job_run_id") or "")
        sid = str(row.get("step_run_id") or row.get("step_id") or "")
        if row.get("kind") != "step" or not sid or job not in nodes or nodes[job]["kind"] != "job":
            continue
        status = state(row.get("state"))
        terminal = status in MODEL["entities"]["Step"]["lifecycle"]["terminal"]
        when = ((timestamp(row.get("end_time")) if terminal else None) or
                (timestamp(row.get("start_time")) if not terminal else None) or timestamp(row.get("log_ts")))
        if when is None or status == "Unknown":
            continue
        raw = f"{job}/{sid}"
        groups[raw].append((when, status, record))
        parents[raw] = job
    for raw, records in groups.items():
        records.sort(key=lambda row: row[0])
        steps = []
        for when, status, record in records:
            if not steps or steps[-1][1] != status:
                steps.append((when, status, str(record.raw["state"])))
        nodes[raw] = dict(id=raw, kind="step", label=f"Step {raw.rsplit('/', 1)[1]}", meta={
            "state": steps[-1][1],
            "segments": [{"from": left[0], "to": right[0], "state": left[2]}
                         for left, right in zip(steps, steps[1:])],
            "seg_source": "StepStateChange",
        })
    return parents, groups


def array_records(rows, ref, evidence_kind="snapshot"):
    for index, row in enumerate(rows):
        if isinstance(row, dict):
            yield Record(row, f"{ref}/{index}", evidence_kind)


def graph_entity(record, context):
    node = record.raw
    raw_id, kind = str(node.get("id") or ""), node.get("kind")
    if raw_id and kind in context.registry.entity_types:
        yield Entity(raw_id, kind, str(node.get("label") or raw_id[:8]), node.get("meta") or {})


def trace_entity(record, context):
    row = record.raw
    raw_id, kind = str(row.get("id") or ""), row.get("kind")
    if raw_id and raw_id not in context.nodes and kind in context.registry.entity_types:
        yield Entity(raw_id, kind, raw_id[:8])


def register_entities(context, source, records):
    for record in records:
        for entity in context.registry.entities(source, record, context):
            if not entity.raw_id or entity.kind not in context.registry.entity_types:
                raise ValueError(f"实体缺少 ID 或类型未注册：{record.ref}")
            previous = context.nodes.get(entity.raw_id)
            if previous and previous["kind"] != entity.kind:
                raise ValueError(f"实体 {entity.raw_id} 的类型冲突：{record.ref}")
            context.nodes[entity.raw_id] = dict(id=entity.raw_id, kind=entity.kind,
                                                label=entity.label, meta=entity.meta,
                                                source=entity.source, attributes=entity.attributes)


def trace_status(record, context):
    row = record.raw
    if row.get("event") in ("state", "state_change"):
        return context.registry.normalize_state(row.get("value"))
    return ""


def trace_event(record, context):
    row = record.raw
    raw = str(row.get("id") or "")
    kind = str(row.get("event") or "")
    status = trace_status(record, context)
    level = "error" if status in ("Failed", "TimedOut") else "warning" if kind == "heartbeat_lost" else "info"
    source_status = str(row.get("value") or "") if status else ""
    title = LABELS.get(kind, kind) + (f" · {source_status}" if source_status else "")
    meta = row.get("meta") or {}
    if kind:
        yield Event(raw, row.get("ts"), kind, title, meta.get("error") or meta.get("log") or "",
                    level, row.get("source") or "archive-trace")


def trace_state(record, context):
    row = record.raw
    raw = str(row.get("id") or "")
    kind = row.get("event")
    lifecycle = {"heartbeat_lost": "HeartbeatLost", "unregistered": "Unregistered", "registered": "Registered"}
    runner_status = lifecycle.get(kind) if context.nodes.get(raw, {}).get("kind") == "runner" else None
    status = trace_status(record, context)
    if runner_status or (kind == "state_change" and status and status != "Unknown"):
        yield State(raw, row.get("ts"), runner_status or status,
                    kind if runner_status else str(row.get("value") or "") or None, project_interval=False)


def step_event(record, context):
    raw, when, status, _ = context.data["step_observations"][record.ref]
    yield Event(raw, when, "StepStateChange", f"Step · {record.raw['state']}",
                severity="error" if status == "Failed" else "info", source="octopus")


def step_state(record, context):
    raw, when, status, previous = context.data["step_observations"][record.ref]
    yield State(raw, when, status, str(record.raw["state"]), previous=previous, source="octopus",
                project_interval=False)


def cloudscope_identity(record, context):
    row = record.raw
    anchor = row.get("anchor") or {}
    if isinstance(anchor, dict):
        for key in ("job_run_id", "runner_id", "pipeline_run_id"):
            if str(anchor.get(key)) in context.nodes:
                return str(anchor[key])
    message = str(row.get("message") or row.get("msg") or "")
    matches = {value for value in re.findall(r"(?i)\b[0-9a-f]{32}(?:_\d+)?\b", message)
               if value in context.nodes}
    return matches.pop() if len(matches) == 1 else None


def cloudscope_event(record, context):
    row = record.raw
    message = str(row.get("message") or row.get("msg") or "")
    when = timestamp(row.get("ts_ms")) or timestamp(row.get("time"))
    plain = re.sub(r"</?em>", "", message, flags=re.I)
    receipt = re.search(r"(received heartbeat for (?:hosted )?runner),\s*runner_id:\s*([a-f0-9]+)\b", plain, re.I)
    if receipt and context.nodes.get(receipt.group(2), {}).get("kind") == "runner":
        yield Event(receipt.group(2), when, "heartbeat_received", receipt.group(1), message, source="cloudscope")
        return
    component = str(row.get("component") or "CloudScope")
    raw_level = str(row.get("level") or "").lower()
    if raw_level in ("error", "fatal", "warn", "warning"):
        raw = cloudscope_identity(record, context) or context.root_id
        level = "error" if raw_level in ("error", "fatal") else "warning"
        yield Event(raw, when, "service_log", f"{component} · {raw_level.upper()}", message, level, "cloudscope")


def graph_relation(record, context):
    edge = record.raw
    source, target, kind = str(edge.get("from")), str(edge.get("to")), edge.get("kind")
    if kind == "has_job" and target in context.data["job_stage"]:
        return
    if kind in ("spawned", "parent_of") and target in context.data["shells"].values():
        return
    if kind in ("has_job", "parent_of", "spawned", "depends_on"):
        if kind == "has_job":
            context.data["graph_has_job"].add(target)
        yield Relation(source, target, "DEPENDS_ON" if kind == "depends_on" else "CONTAINS",
                       context.data["start_at"])


def trace_relation(record, context):
    # A Pod name is only used for the explicit Pod identity in the trace.
    row = record.raw
    pod = (row.get("meta") or {}).get("pod")
    if row.get("event") == "pod_created" and pod:
        yield Relation(str(row.get("id") or ""), str(pod), "RUNS_ON_POD",
                       row.get("ts"), context.data["pod_ends"].get(str(pod)))


def job_snapshot_event(record, context):
    if context.data["has_trace"]:
        return
    raw, job = str(record.raw["id"]), record.raw
    for key, kind in (("create_time", "create"), ("queue_time", "queue"),
                      ("assign_time", "assign"), ("ack_time", "ack"), ("complete_time", "complete")):
        if not job.get(key):
            continue
        status = context.registry.normalize_state(job.get("state")) if kind == "complete" else ""
        level = "error" if status in ("Failed", "TimedOut") else "info"
        raw_status = str(job.get("state") or "") if status else ""
        title = LABELS[kind] + (f" · {raw_status}" if raw_status else "")
        yield Event(raw, job[key], kind, title, severity=level, source="octopus")


def job_snapshot_relation(record, context):
    raw = str(record.raw["id"])
    data = context.data
    if data["job_relation_refs"].get(raw) != record.ref:
        return
    if raw not in data["graph_has_job"] and raw not in data["job_stage"]:
        yield Relation(data["job_parents"][raw], raw, "CONTAINS", data["start_at"])
    node = context.nodes[raw]
    if node["kind"] != "job":
        return
    meta = node.get("meta") or {}
    runner = str(context.jobs[raw].get("runner_id") or meta.get("runner_id") or "")
    if runner:
        for segment in data["slices"][data["ids"][raw]]:
            if segment["state"] == "Running":
                yield Relation(raw, runner, "RUNS_ON", segment["startAt"], segment["endAt"])


def register_defaults():
    registry = ArchiveRegistry(MODEL)
    for kind, entity_type in TYPES.items():
        registry.register_entity_type(kind, entity_type)
    registry.register_source("graph_nodes", lambda ctx: array_records(ctx.graph.get("nodes") or [], "trace/graph.json#nodes"))
    registry.register_source("graph_edges", lambda ctx: array_records(ctx.graph.get("edges") or [], "trace/graph.json#edges"))
    registry.register_source("trace", lambda ctx: ctx.archive.trace_records())
    registry.register_source("cloudscope", lambda ctx: array_records(ctx.cloudscope.get("logs") or [],
                                                                    "cls/cloudscope_data.json#logs", "raw_log"))
    registry.register_source("step", lambda ctx: ctx.data["step_records"])
    registry.register_source("job_snapshot", lambda ctx: ctx.data["job_snapshots"])
    registry.register_entity_parser("graph_nodes", graph_entity)
    registry.register_entity_parser("trace", trace_entity)
    registry.register_event_parser("trace", trace_event)
    registry.register_event_parser("cloudscope", cloudscope_event)
    registry.register_event_parser("step", step_event)
    registry.register_event_parser("job_snapshot", job_snapshot_event)
    registry.register_state_parser("trace", trace_state)
    registry.register_state_parser("step", step_state)
    registry.register_relation_parser("graph_edges", graph_relation)
    registry.register_relation_parser("trace", trace_relation)
    registry.register_relation_parser("job_snapshot", job_snapshot_relation)
    return registry


def parsed_interval(record, status, when, until):
    return dict(state=status.state, sourceState=status.source_state, startAt=when, endAt=until,
                open=False, reason=status.reason, rawRef=record.ref, evidenceKind=record.evidence_kind)


def intervals_between_callbacks(points):
    previous = None
    for when, record, status in sorted(points, key=lambda point: point[0]):
        if previous is not None:
            started, previous_record, previous_state = previous
            if status.state == previous_state.state:
                continue
            if previous_state.until is None and started < when:
                yield parsed_interval(previous_record, previous_state, started, when)
        previous = when, record, status


def convert(archive, archive_name, supplements, registry=None):
    registry = registry or register_defaults()
    state = registry.normalize_state
    types = registry.entity_types
    octopus = archive.json("pipeline/octopus_data.json", {})
    ci = archive.json("pipeline/gitcode_data.json", {})
    cls = archive.json("cls/cloudscope_data.json", {})
    graph = archive.json("trace/graph.json", {})
    root = octopus.get("pipeline_run_detail") or {}
    gitcode = ci.get("run_detail") or {}
    root_id = str(root.get("id") or root.get("job_id") or "")
    if not root_id:
        raise ValueError("Octopus 归档缺少流水线 ID")
    run_id = "archive-" + re.sub(r"[^a-zA-Z0-9_-]", "-", archive_name.removesuffix(".zip"))
    context = ParseContext(archive, registry, root_id, octopus, cls, graph)
    nodes, jobs = context.nodes, context.jobs
    graph_records = list(registry.read("graph_nodes", context))
    register_entities(context, "graph_nodes", graph_records)
    nodes.setdefault(root_id, dict(id=root_id, kind="pipeline", label=root.get("name") or "流水线", meta={}))
    parent, job_snapshots, job_relation_refs = {}, [], {}
    for pipeline_id, job_list, path in [(root_id, octopus.get("jobs") or [], "jobs")] + [
        (str(sub.get("pipeline_run_id") or root_id), sub.get("jobs") or [], f"sub_pipelines/{index}/jobs")
        for index, sub in enumerate(octopus.get("sub_pipelines") or [])
    ]:
        for record in array_records(job_list, f"pipeline/octopus_data.json#{path}"):
            job = record.raw
            key = str(job.get("id") or "")
            if not key:
                continue
            previous = jobs.setdefault(key, {})
            previous.update({k: v for k, v in job.items() if v not in (None, "")})
            job_snapshots.append(record)
            if key not in job_relation_refs or job.get("runner_id"):
                job_relation_refs[key] = record.ref
            parent.setdefault(key, pipeline_id)
            nodes.setdefault(key, dict(id=key, kind="job", label=job.get("name") or key[:8], meta={}))
            if runner := job.get("runner_id"):
                nodes.setdefault(str(runner), dict(id=str(runner), kind="runner",
                                                   label=f"Runner {str(runner)[:8]}", meta={}))
    trace_records = []
    full_trace = list(registry.read("trace", context))
    observed_trace_times = []
    seen = set()
    for record in full_trace:
        row = record.raw
        when = timestamp(row.get("ts"))
        if when:
            observed_trace_times.append(when)
        key = (str(row.get("id") or ""), when, str(row.get("event") or ""), str(row.get("value")))
        if key not in seen:
            seen.add(key)
            trace_records.append(record)
    register_entities(context, "trace", full_trace)
    stage_parent, job_stage, shells, snapshots, dependencies = build_hierarchy(nodes, root_id, root, octopus)
    step_path = "cls/state_events.json"
    rows = archive.json(step_path, cls.get("state_events") or [])
    step_ref = step_path + "#" if step_path in archive.entries else "cls/cloudscope_data.json#state_events"
    step_parent, step_points = collect_steps(nodes, array_records(rows, step_ref), state)
    step_records, step_observations = [], {}
    for raw, records in step_points.items():
        last = None
        for when, status, record in records:
            if status != last:
                step_records.append(record)
                step_observations[record.ref] = (raw, when, status, last)
                last = status
    context.data.update(step_records=step_records, step_observations=step_observations,
                        job_snapshots=job_snapshots, graph_has_job=set(), has_trace=bool(trace_records),
                        job_stage=job_stage, job_parents=parent, job_relation_refs=job_relation_refs,
                        shells=shells, pod_ends={})
    input_records = {"graph_nodes": graph_records, "trace": trace_records}
    for source in ("graph_edges", "step", "job_snapshot", "cloudscope", *registry.sources):
        if source not in input_records:
            records = list(registry.read(source, context))
            input_records[source] = records
            register_entities(context, source, records)
    ids = {key: f"{types[node['kind']].lower()}:{key}" for key, node in nodes.items()}
    entities, slices = [], {}
    for raw, node in nodes.items():
        job = jobs.get(raw, {})
        meta = node.get("meta") or {}
        detail = snapshots.get(raw, {})
        attributes = {k: v for k, v in {"归档状态": job.get("state") or detail.get("state") or meta.get("state"),
                      "Runner ID": job.get("runner_id") or meta.get("runner_id"),
                      "Octopus ID": raw,
                      "Octopus Pipeline Run ID": detail.get("job_id") if node["kind"] in ("parent", "pipeline") else None,
                      "流水线层级": ("根流水线" if raw == root_id else "子流水线") if node["kind"] in ("parent", "pipeline") else None}.items() if v}
        attributes.update(node.get("attributes") or {})
        entities.append(dict(entityId=ids[raw], entityType=types[node["kind"]],
                             displayName=str(node.get("label") or raw[:8]),
                             sourceSystem=node.get("source", "octopus"), attributes=attributes))
        slices[ids[raw]] = observed_intervals(node, job, state)
        if detail and not slices[ids[raw]]:
            phases = (("queue_time", "start_time", "Queued"), ("start_time", "end_time", "Running"))
            for left, right, label in phases:
                begin, end = timestamp(detail.get(left)), timestamp(detail.get(right))
                if begin and end and begin < end:
                    slices[ids[raw]].append(dict(state=label, startAt=begin, endAt=end,
                                                 sourceState=None, sourcePhase=f"{left} → {right}",
                                                 reason=f"Octopus {left} → {right}", open=False))

    evidence, events, transitions = {}, [], []
    projected_events, projected_states = [], []
    for source, records in input_records.items():
        for record in records:
            projected_events.extend((source, record, event) for event in registry.events(source, record, context))
            projected_states.extend((source, record, status) for status in registry.states(source, record, context))
    observed = observed_trace_times + [t for intervals in slices.values() for s in intervals for t in (s["startAt"], s["endAt"])]
    observed += [t for source, _, event in projected_events
                 if source != "cloudscope" and event.entity in ids and (t := timestamp(event.at))]
    observed += [t for _, _, status in projected_states if status.entity in ids
                 for raw_time in (status.at, status.until) if (t := timestamp(raw_time))]
    observed += [t for k in ("queue_time", "start_time", "end_time") if (t := timestamp(root.get(k)))]
    observed += [when for records in step_points.values() for when, _, _ in records]
    if len(set(observed)) < 2:
        raise ValueError("归档没有足够的有效时间戳用于回放")
    start_at, end_at = min(observed), max(observed)
    # The query window is half-open. Keep its last observed event inside it.
    end_at = (datetime.fromisoformat(end_at.replace("Z", "+00:00")) + timedelta(milliseconds=1)).isoformat(
        timespec="milliseconds").replace("+00:00", "Z")
    for raw, detail in snapshots.items():
        status, ended = state(detail.get("state")), timestamp(detail.get("end_time"))
        kind = types[nodes[raw]["kind"]]
        terminal = MODEL["entities"][kind]["lifecycle"]["terminal"]
        if status in terminal and ended and start_at <= ended < end_at:
            intervals = slices[ids[raw]]
            if not intervals or intervals[-1]["endAt"] <= ended:
                intervals.append(dict(state=status, startAt=ended, endAt=end_at,
                                      sourceState=str(detail["state"]),
                                      reason="平台终态快照（持续显示至观测截止）", open=True))

    for raw, records in step_points.items():
        when, status, last = records[-1]
        terminal = MODEL["entities"]["Step"]["lifecycle"]["terminal"]
        parent_end = timestamp(jobs.get(step_parent[raw], {}).get("complete_time"))
        if status in terminal and parent_end and when < parent_end <= end_at:
            slices[ids[raw]].append(dict(state=status, sourceState=str(last.raw["state"]),
                                         startAt=when, endAt=parent_end, reason="StepStateChange 终态",
                                         open=False))

    seen_events = set()
    for _, record, event in projected_events:
        when = timestamp(event.at)
        if event.entity not in ids or not when or not start_at <= when < end_at:
            continue
        key = (event.entity, when, event.kind, event.title, event.source, record.ref)
        if key in seen_events:
            continue
        seen_events.add(key)
        index = f"event-{len(events) + 1}"
        item = dict(eventId=index, eventType=event.kind, entityId=ids[event.entity], timestamp=when,
                    ingestedAt=None, sourceSystem=event.source, correlationId=run_id, severity=event.severity,
                    title=event.title, detail=str(event.detail or "")[:700], rawRef=record.ref,
                    evidenceKind=record.evidence_kind, evidenceUrl=f"/api/runs/{run_id}/events/{index}")
        if not event.marker:
            item["marker"] = False
        events.append(item)
        evidence[index] = record.raw

    explicit_intervals = collections.defaultdict(list)
    state_points = collections.defaultdict(list)
    transition_ids = set()
    for source, record, status in projected_states:
        when = timestamp(status.at)
        if status.entity not in ids or not when or not start_at <= when < end_at:
            continue
        entity_id = ids[status.entity]
        trace_line = re.fullmatch(r"trace/events\.jsonl:(\d+)", record.ref)
        index = len(transitions) + 1
        transition_id = f"step-{index}" if source == "step" else f"parsed-transition-{index}"
        if source == "trace" and trace_line:
            candidate = f"transition-{trace_line.group(1)}"
            if candidate not in transition_ids:
                transition_id = candidate
        transition_ids.add(transition_id)
        transitions.append(dict(transitionId=transition_id, entityId=entity_id,
                                fromState=status.previous, toState=status.state, timestamp=when, ingestedAt=None,
                                sourceState=status.source_state, source=status.source, reason=status.reason,
                                correlationId=run_id, rawRef=record.ref, evidenceKind=record.evidence_kind))
        if status.project_interval:
            state_points[entity_id].append((when, record, status))
        if status.until is not None:
            until = timestamp(status.until)
            if not until or until <= when:
                raise ValueError(f"状态区间无效：{record.ref}")
            explicit_intervals[entity_id].append(parsed_interval(record, status, when, until))
    for entity_id, intervals in explicit_intervals.items():
        combined = sorted(slices[entity_id] + intervals, key=lambda interval: interval["startAt"])
        if any(left["endAt"] > right["startAt"] for left, right in zip(combined, combined[1:])):
            raise ValueError(f"实体 {entity_id} 的状态区间重复覆盖")
        slices[entity_id] = combined
    for entity_id, points in state_points.items():
        recorded = slices[entity_id]
        inferred = intervals_between_callbacks(points)
        uncovered = [interval for interval in inferred if not any(
            item["startAt"] < interval["endAt"] and interval["startAt"] < item["endAt"] for item in recorded)]
        slices[entity_id] = sorted(recorded + uncovered, key=lambda interval: interval["startAt"])

    relation_pairs = set()
    relations = []
    def relation(source, target, kind, since, until=None, record=None):
        if kind not in registry.relation_types:
            raise ValueError(f"关系类型未注册：{kind}")
        if source not in ids or target not in ids or source == target or not since or (until and until <= since):
            return
        key = (source, target, kind, since, until)
        if key not in relation_pairs:
            relation_pairs.add(key)
            entry = dict(relationId=f"relation-{len(relations) + 1}", fromEntityId=ids[source],
                         toEntityId=ids[target], relationType=kind, validFrom=since,
                         validTo=until, correlationId=run_id)
            if record is not None:
                entry.update(rawRef=record.ref, evidenceKind=record.evidence_kind)
            relations.append(entry)

    context.data.update(start_at=start_at, end_at=end_at, slices=slices, ids=ids)
    context.data["pod_ends"] = {str((row.get("meta") or {}).get("pod")): timestamp(row.get("ts"))
                                for record in full_trace if (row := record.raw).get("event") == "pod_deleted"}
    def project_relations(source):
        records = full_trace if source == "trace" else input_records[source]
        for record in records:
            for edge in registry.relations(source, record, context):
                relation(edge.source, edge.target, edge.kind, timestamp(edge.since), timestamp(edge.until), record)

    project_relations("graph_edges")
    for sid, pid in stage_parent.items():
        relation(pid, sid, "CONTAINS", start_at)
    for job, sid in job_stage.items():
        relation(sid, job, "CONTAINS", start_at)
    for step, job in step_parent.items():
        relation(job, step, "CONTAINS", start_at)
    for job, child in shells.items():
        relation(job, child, "EXPANDS_TO", start_at)
    for dependent, required in sorted(dependencies):
        relation(dependent, required, "DEPENDS_ON", start_at)
    project_relations("job_snapshot")
    for source in input_records:
        if source not in ("graph_edges", "job_snapshot"):
            project_relations(source)

    logs = []
    def log(title, source, original, contents, raw_id=None):
        text = contents if isinstance(contents, str) else contents.decode("utf-8-sig", errors="replace")
        lines = text.splitlines()
        entry = dict(logId=f"log-{len(logs) + 1}", title=title, source=source, originalPath=original,
                     entityId=ids.get(raw_id), lineCount=len(lines), empty=not bool(text.strip()))
        logs.append((entry, text))

    cls_rows = cls.get("logs") or []
    if cls_rows:
        lines = []
        by_entity = collections.defaultdict(list)
        for entry in array_records(cls_rows, "cls/cloudscope_data.json#logs", "raw_log"):
            record = entry.raw
            when = timestamp(record.get("ts_ms")) or timestamp(record.get("time"))
            message = str(record.get("message") or record.get("msg") or "")
            component = str(record.get("component") or "CloudScope")
            raw_level = str(record.get("level") or "").lower()
            line = f"{when or '未记录时间'}  {raw_level.upper() or '-'}  {component}  {message}"
            lines.append(line)
            raw_id = cloudscope_identity(entry, context)
            if raw_id:
                by_entity[raw_id].append(line)
        log("CloudScope 后端日志（归档窗口）", "backend", "cls/cloudscope_data.json#/logs", "\n".join(lines))
        for raw_id, selected in by_entity.items():
            log("CloudScope 关联日志", "backend", "cls/cloudscope_data.json#/logs", "\n".join(selected), raw_id)
    for name in sorted(archive.entries):
        if name.startswith("cls/") and name.endswith("/cloudscope_data.json"):
            log("CloudScope 补充查询（JSON）", "backend", name, archive.read(name))

    unique_jobs = collections.defaultdict(set)
    octopus_paths = collections.defaultdict(set)
    for key, job in jobs.items():
        unique_jobs[str(job.get("name") or "").casefold()].add(key)
    for item in octopus.get("job_logs", []):
        name = str(item.get("path") or "").replace("\\", "/").rsplit("/", 1)[-1]
        octopus_paths[name].update(unique_jobs[str(item.get("job") or "").casefold()])
    gitcode_paths = collections.defaultdict(set)
    gitcode_jobs = {str(j.get("id")): str(j.get("last_dispatch_id"))
                    for j in gitcode.get("jobs", []) if j.get("id") and j.get("last_dispatch_id")}
    for item in ci.get("step_logs", []):
        saved = str(item.get("savedPath") or "").replace("\\", "/")
        if "pipeline/gitcode-logs/" in saved:
            part = "pipeline/gitcode-logs/" + saved.split("pipeline/gitcode-logs/", 1)[1]
            dispatch = gitcode_jobs.get(str(item.get("job_id")))
            if dispatch in ids:
                gitcode_paths[part].add(dispatch)
            else:
                gitcode_paths[part].update(unique_jobs[str(item.get("job") or "").casefold()])
    for name in sorted(archive.entries):
        if name.startswith("pipeline/gitcode-logs/"):
            hits = gitcode_paths[name]
            log(PurePosixPath(name).name, "gitcode", name, archive.read(name), next(iter(hits)) if len(hits) == 1 else None)
        elif name.startswith("pipeline/octopus-logs/"):
            hits = octopus_paths[PurePosixPath(name).name]
            log(PurePosixPath(name).name, "octopus", name, archive.read(name), next(iter(hits)) if len(hits) == 1 else None)
    for core in ("pipeline/octopus_data.json", "pipeline/gitcode_data.json", "cls/state_events.json", "gaps.json"):
        if core in archive.entries:
            log(PurePosixPath(core).name, "metadata", core, archive.read(core))

    used_supplements = []
    for supplemental, supplemental_name in supplements:
        with checked_zip(supplemental) as source:
            manifest = json.loads(source.read("manifest.json"))
            gitcode_id = gitcode.get("workflow_run_id")
            if manifest.get("root_pipeline_run_id") != root_id and (
                    not gitcode_id or manifest.get("gitcode_run_id") != gitcode_id):
                continue
            used_supplements.append(supplemental_name)
            for name in sorted(source.namelist()):
                if not name.startswith("raw/") or not name.endswith((".jsonl", ".json")):
                    continue
                basename = PurePosixPath(name).name
                raw_id = basename.split(".", 1)[0]
                label = "全量 CLS " if name.endswith(".jsonl") else "全量状态/详情 "
                log(label + basename, "backend" if name.endswith(".jsonl") else "metadata",
                    supplemental_name + ":" + name, source.read(name), raw_id)

    counts = collections.Counter(meta["source"] for meta, _ in logs if not meta["empty"])
    run = dict(runId=run_id, pipelineName=str(gitcode.get("workflow_name") or root.get("name") or "归档回放"),
               repository="", branch=str(gitcode.get("head_branch") or ""), commitSha="", status=state(root.get("state") or gitcode.get("status")),
               sourceStatus=str(root.get("state") or gitcode.get("status") or "") or None,
               startAt=start_at, finishedAt=timestamp(root.get("end_time")), endAt=end_at, kind="archive",
               description=f"真实归档 · {len(full_trace)} 条 trace 记录 · {len(cls_rows)} 条后端日志 · "
                           f"{counts['gitcode'] + counts['octopus']} 份有内容的 Job 日志")
    fixture = dict(run=run, entities=entities, slices=slices, transitions=transitions, relations=relations,
                   events=events, evidence=evidence, logs=[meta for meta, _ in logs])
    if any(registry.dependency_model.values()):
        fixture["dependencyModel"] = registry.dependency_model
    return fixture, logs, used_supplements


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip_path", nargs="?", type=Path, help="本地诊断 ZIP")
    parser.add_argument("--git-repo", type=Path)
    parser.add_argument("--ref", default="origin/main")
    parser.add_argument("--manifest", action="append", default=[], help="Git 树内的清单路径，可多次指定")
    parser.add_argument("--supplement-manifest", action="append", default=[],
                        help="同一 Git 树内的全量 CLS 归档，按流水线 ID 关联")
    parser.add_argument("--parser-plugin", action="append", type=Path, default=[],
                        help="加载提供 register(registry) 的本地可信 Python 文件，可多次指定")
    parser.add_argument("--out", type=Path,
                        default=Path(__file__).resolve().parents[1] / ".local" / "archives")
    args = parser.parse_args()
    if bool(args.zip_path) == bool(args.manifest) or (args.manifest and not args.git_repo):
        parser.error("指定本地 ZIP，或指定 --git-repo 与 --manifest")
    if args.supplement_manifest and not args.git_repo:
        parser.error("--supplement-manifest 需要 --git-repo")
    registry = register_defaults()
    for plugin in args.parser_plugin:
        load_parser_plugin(registry, plugin)
    supplements = [split_archive(args.git_repo, args.ref, manifest) for manifest in args.supplement_manifest]
    matched = set()
    paths = [(args.zip_path, args.zip_path.name)] if args.zip_path else [
        split_archive(args.git_repo, args.ref, manifest) for manifest in args.manifest]
    for data, name in paths:
        archive = DiagnosticArchive(data)
        try:
            fixture, logs, used_supplements = convert(archive, name, supplements, registry)
        finally:
            archive.zip.close()
        out = args.out / fixture["run"]["runId"]
        log_folder = out / "logs"
        log_folder.mkdir(parents=True, exist_ok=True)
        for meta, content in logs:
            (log_folder / (meta["logId"] + ".txt")).write_text(content, encoding="utf-8")
        target = out / "run.json"
        partial = target.with_suffix(".tmp")
        partial.write_bytes(json_bytes(fixture))
        partial.replace(target)
        matched.update(used_supplements)
        print(json.dumps(dict(runId=fixture["run"]["runId"], entities=len(fixture["entities"]),
                              events=len(fixture["events"]), relations=len(fixture["relations"]),
                              logs=len(logs), supplemental=used_supplements), ensure_ascii=False))
    if unmatched := {name for _, name in supplements} - matched:
        parser.error("以下全量包找不到对应的诊断归档：" + ", ".join(sorted(unmatched)))


if __name__ == "__main__":
    main()
