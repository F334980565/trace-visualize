import {extensionJobSlices} from "./ci-model.mjs";

/**
 * The fixtures contain source records in receipt order. HTTP queries and the
 * browser clients can share the same projections of event time.
 */
function buildFixture(run, populate) {
  const entities = [];
  const transitions = [];
  const relations = [];
  const events = [];
  const at = (seconds) => new Date(Date.parse(run.startAt) + seconds * 1000).toISOString();
  const entity = (entityId, entityType, displayName, sourceSystem, attributes = {}) => {
    entities.push({entityId, entityType, displayName, sourceSystem, attributes});
    return entityId;
  };
  const states = (entityId, source, steps) => {
    let fromState = null;
    for (const [seconds, toState, reason, deliveryDelay = 1, repeated = false] of steps) {
      const transitionId = "transition-" + (transitions.length + 1);
      const record = {
        transitionId, entityId, fromState, toState, timestamp: at(seconds),
        ingestedAt: at(seconds + deliveryDelay), source, reason: reason ?? null,
        correlationId: run.runId,
        rawRef: "fixture://" + run.runId + "/transitions/" + transitionId,
      };
      transitions.push(record);
      if (repeated) transitions.push({...record, ingestedAt: at(seconds + deliveryDelay + 8)});
      fromState = toState;
    }
  };
  const link = (fromEntityId, relationType, toEntityId, start, end = null) => {
    relations.push({
      relationId: "relation-" + (relations.length + 1), fromEntityId, toEntityId, relationType,
      validFrom: at(start), validTo: end === null ? null : at(end), correlationId: run.runId,
    });
  };
  const event = (entityId, sourceSystem, seconds, eventType, severity, title, detail, delay = 1) => {
    const eventId = "event-" + (events.length + 1);
    events.push({
      eventId, eventType, timestamp: at(seconds), ingestedAt: at(seconds + delay),
      sourceSystem, entityId, correlationId: run.runId, severity, title, detail,
      evidenceKind: "fixture",
      rawRef: "fixture://" + run.runId + "/events/" + eventId,
      evidenceUrl: "/api/runs/" + run.runId + "/events/" + eventId,
    });
  };
  populate({entity, states, link, event});
  transitions.sort((a, b) => a.ingestedAt.localeCompare(b.ingestedAt));
  events.sort((a, b) => a.ingestedAt.localeCompare(b.ingestedAt));
  return {run, entities, transitions, relations, events};
}

const failed = buildFixture({
  runId: "run-10826", pipelineName: "release-validation", repository: "platform/payment-api",
  branch: "main", commitSha: "a3f9c2d981be", status: "Failed",
  startAt: "2026-12-03T02:00:00.000Z", finishedAt: "2026-12-03T02:09:08.000Z",
  endAt: "2026-12-03T02:10:52.000Z", description: "Linux VM build and Kubernetes tests",
}, ({entity, states, link, event}) => {
  const ci = "ci-control-plane";
  const scheduler = "resource-scheduler";
  const kube = "kubernetes";
  const vmPool = "vm-pool";
  const agent = "runner-agent";
  const runKey = "platform/payment-api:run-10826";
  const pipeline = entity("pipeline:" + runKey, "Pipeline", "release-validation", ci);
  const job = (name, executor, labels) => entity("job:" + runKey + ":" + name + ":1", "Job", name, ci,
    {attempt: 1, executor, "runs-on": labels});
  const request = (id, jobName, executor, requestedCpu) => entity("resource-request:" + id, "ResourceRequest",
    id + " · " + jobName, scheduler, {executor, requestedCpu});
  const pod = (name, uid) => entity("pod:ci-ap-east-1:ci-runners:" + uid, "Pod", name, kube,
    {cluster: "ci-ap-east-1", namespace: "ci-runners", uid});

  const build = job("build", "vm", ["linux-x64"]);
  const unit = job("unit-tests", kube, ["k8s-general"]);
  const integration = job("integration-tests", kube, ["k8s-general", "high-cpu"]);
  const publish = job("publish", "vm", ["linux-x64"]);
  const vmRequest = request("req-71a", "build", "vm", 4);
  const unitRequest = request("req-71b", "unit-tests", kube, 2);
  const integrationRequest = request("req-71c", "integration", kube, 8);
  const cluster = entity("cluster:ci-ap-east-1", "Cluster", "ci-ap-east-1", scheduler,
    {provider: kube, region: "ap-east-1"});
  const unitPod = pod("unit-tests-6ade", "6ade-unit");
  const integrationPod = pod("integration-tests-c91f", "c91f-integration");
  const node = entity("node:ci-ap-east-1:ci-node-07", "KubernetesNode", "ci-node-07", kube,
    {cluster: "ci-ap-east-1", stateCollection: "unavailable"});
  const pool = entity("resource-pool:linux-x64", "ResourcePool", "linux-x64", vmPool,
    {provider: "vm", region: "ap-east-1"});
  const vm = entity("vm:linux-x64:vm-074", "VirtualMachine", "vm-074", vmPool,
    {pool: "linux-x64", image: "ubuntu-24.04", vCpu: 4});
  const runner = entity("runner:linux-x64:runner-74", "Runner", "runner-74", agent,
    {executor: "vm", image: "ubuntu-24.04"});

  states(pipeline, ci, [[0, "Created"], [4, "Running"], [548, "Failed", "required_job_failed"]]);
  states(build, ci, [[3, "Queued"], [46, "Scheduling"], [62, "Assigned"],
    [79, "Running", "runner_started", 15, true], [215, "Succeeded", "exit_code_0"]]);
  states(unit, ci, [[3, "Queued"], [11, "Scheduling"], [23, "Assigned"], [38, "Running"],
    [192, "Succeeded", "exit_code_0"]]);
  states(integration, ci, [[3, "Waiting", "waiting_for_build"], [215, "Queued", "dependency_completed"],
    [225, "Scheduling"], [245, "Assigned", "cluster_selected"], [548, "Failed", "pod_scheduling_timeout"]]);
  states(publish, ci, [[3, "Waiting", "waiting_for_integration"], [548, "Skipped", "dependency_failed"]]);
  states(vmRequest, scheduler, [[47, "Created"], [48, "Waiting", "awaiting_vm_lease"],
    [62, "Allocated"], [216, "Releasing"], [230, "Released"]]);
  states(unitRequest, scheduler, [[11, "Created"], [12, "Waiting"], [23, "Allocated"],
    [193, "Releasing"], [206, "Released"]]);
  states(integrationRequest, scheduler, [[226, "Created"], [229, "Waiting"], [245, "Allocated"],
    [550, "Releasing"], [633, "Released"]]);
  states(cluster, scheduler, [[0, "Ready"]]);
  states(unitPod, kube, [[24, "Pending"], [29, "ContainerCreating"], [37, "Running"], [192, "Succeeded"],
    [195, "Terminating"], [203, "Deleted"]]);
  states(integrationPod, kube, [[249, "Pending"], [546, "Failed", "lease_deadline_exceeded"],
    [553, "Terminating"], [616, "Deleted"]]);
  states(pool, vmPool, [[0, "Ready"]]);
  states(vm, vmPool, [[0, "Available"], [61, "Leased"], [216, "Releasing"], [230, "Available"]]);
  states(runner, agent, [[68, "Starting"], [75, "Ready", "runner_registered", 21, true],
    [79, "Busy"], [214, "Offline"]]);

  for (const item of [build, unit, integration, publish]) link(pipeline, "CONTAINS", item, 3);
  link(integration, "DEPENDS_ON", build, 3);
  link(publish, "DEPENDS_ON", integration, 3);
  link(publish, "DEPENDS_ON", unit, 3);
  link(build, "REQUESTED", vmRequest, 47, 230);
  link(vmRequest, "ALLOCATED_TO", pool, 62, 230);
  link(pool, "CONTAINS", vm, 0);
  link(vmRequest, "LEASED", vm, 62, 230);
  link(build, "RUNS_ON", runner, 79, 215);
  link(runner, "RUNS_ON", vm, 68, 214);
  link(unit, "REQUESTED", unitRequest, 11, 206);
  link(unitRequest, "ALLOCATED_TO", cluster, 23, 206);
  link(unitRequest, "CREATED", unitPod, 24, 203);
  link(unit, "RUNS_ON", unitPod, 38, 192);
  link(unitPod, "RUNS_ON", node, 29, 203);
  link(cluster, "CONTAINS", node, 29);
  link(integration, "REQUESTED", integrationRequest, 226, 633);
  link(integrationRequest, "ALLOCATED_TO", cluster, 245, 633);
  link(integrationRequest, "CREATED", integrationPod, 249, 616);

  event(pipeline, ci, 4, "PipelineStarted", "info", "流水线已启动", "main 分支提交触发了四个 Job。");
  event(unitPod, kube, 29, "Scheduled", "info", "测试 Pod 已绑定节点", "ci-runners/unit-tests-6ade → ci-node-07。");
  event(vmRequest, vmPool, 62, "LeaseGranted", "info", "VM 租约已授予", "资源池 linux-x64 为 req-71a 分配 vm-074。");
  event(runner, agent, 75, "RunnerRegistered", "info", "VM Runner 已注册", "runner-74 已在 vm-074 上注册。", 21);
  event(unitPod, kube, 203, "PodDeleted", "info", "单测 Pod 已删除", "已完成 Pod 清理，节点绑定关系仍可回查。");
  event(build, ci, 215, "StatusCallback", "info", "构建成功回调", "Runner 上报退出码 0，产物镜像已构建。");
  event(vm, vmPool, 230, "LeaseReleased", "info", "VM 已归还资源池", "vm-074 恢复 Available。");
  event(integrationRequest, scheduler, 245, "ClusterSelected", "info", "已选择执行集群", "req-71c 选择 ci-ap-east-1，具体 Node 尚待分配。");
  event(integrationPod, kube, 249, "PodCreated", "info", "集成测试 Pod 已创建", "ci-runners/integration-tests-c91f 请求 8 CPU。");
  event(integrationPod, kube, 278, "FailedScheduling", "warning", "Pod 调度失败", "0/3 nodes are available: 3 Insufficient cpu.", 8);
  event(integrationPod, kube, 431, "FailedScheduling", "warning", "Pod 调度再次失败", "0/3 nodes are available: 3 Insufficient cpu. No preemption victims found.");
  event(integrationPod, kube, 546, "SchedulingTimeout", "error", "Pod 等待调度超时", "Pod 一直处于 Pending，未分配到任何节点。");
  event(integration, ci, 548, "StatusCallback", "error", "集成测试未启动", "Pod 调度超时后，调度服务回报 Job 失败。Runner 尚未启动。");
  event(publish, ci, 548, "DependencyFailed", "warning", "下游发布已跳过", "publish 所依赖的 integration-tests 失败。");
  event(integrationPod, kube, 616, "PodDeleted", "info", "失败 Pod 已删除", "收到了 Kubernetes 删除事件。");
  event(integrationRequest, scheduler, 633, "ResourceReleased", "info", "资源申请已关闭", "req-71c 已关闭，释放预留资源。");
});

const recovered = buildFixture({
  runId: "run-10825", pipelineName: "package-verification", repository: "platform/payment-api",
  branch: "release/2026.12", commitSha: "e4b67191c2dd", status: "Succeeded",
  startAt: "2026-12-03T01:34:00.000Z", finishedAt: "2026-12-03T01:40:48.000Z",
  endAt: "2026-12-03T01:41:12.000Z", description: "Pooled VM lease with runner retry",
}, ({entity, states, link, event}) => {
  const ci = "ci-control-plane";
  const scheduler = "resource-scheduler";
  const vmPool = "vm-pool";
  const agent = "runner-agent";
  const runKey = "platform/payment-api:run-10825";
  const pipeline = entity("pipeline:" + runKey, "Pipeline", "package-verification", ci);
  const job = (id, name, attempt) => entity("job:" + runKey + ":" + id, "Job", name, ci,
    {attempt, executor: "vm", "runs-on": ["linux-x64"]});
  const request = (id, name) => entity("resource-request:" + id, "ResourceRequest",
    id + " · " + name, scheduler, {executor: "vm", requestedCpu: 4});
  const machine = (name) => entity("vm:linux-x64:" + name, "VirtualMachine", name, vmPool,
    {pool: "linux-x64", image: "ubuntu-24.04", vCpu: 4});
  const firstBuild = job("build:1", "build · attempt 1", 1);
  const build = job("build:2", "build · attempt 2", 2);
  const verify = job("verify:1", "verify", 1);
  const firstRequest = request("req-68a", "build");
  const retryRequest = request("req-68b", "build retry");
  const verifyRequest = request("req-68c", "verify");
  const pool = entity("resource-pool:linux-x64", "ResourcePool", "linux-x64", vmPool,
    {provider: "vm", region: "ap-east-1"});
  const brokenVm = machine("vm-071");
  const vm = machine("vm-072");
  const runner = entity("runner:linux-x64:runner-72", "Runner", "runner-72", agent, {executor: "vm"});

  states(pipeline, ci, [[0, "Created"], [2, "Running"], [408, "Succeeded"]]);
  states(firstBuild, ci, [[2, "Queued"], [8, "Scheduling"], [30, "Assigned"],
    [120, "Failed", "runner_registration_timeout"]]);
  states(build, ci, [[128, "Queued"], [133, "Scheduling"], [153, "Assigned"], [174, "Running"],
    [298, "Succeeded", "exit_code_0"]]);
  states(verify, ci, [[2, "Waiting", "waiting_for_build"], [298, "Queued"], [303, "Scheduling"],
    [322, "Assigned"], [336, "Running"], [407, "Succeeded"]]);
  states(firstRequest, scheduler, [[8, "Created"], [9, "Waiting"], [30, "Allocated"],
    [120, "Releasing"], [142, "Released"]]);
  states(retryRequest, scheduler, [[133, "Created"], [134, "Waiting"], [153, "Allocated"],
    [299, "Releasing"], [315, "Released"]]);
  states(verifyRequest, scheduler, [[303, "Created"], [304, "Waiting"], [322, "Allocated"],
    [408, "Releasing"], [424, "Released"]]);
  states(pool, vmPool, [[0, "Ready"]]);
  states(brokenVm, vmPool, [[0, "Available"], [30, "Leased"], [120, "Releasing"],
    [142, "Quarantined", "runner_registration_failed"]]);
  states(vm, vmPool, [[0, "Available"], [153, "Leased"], [299, "Releasing"], [315, "Available"],
    [322, "Leased"], [408, "Releasing"], [424, "Available"]]);
  states(runner, agent, [[161, "Starting"], [172, "Ready"], [174, "Busy"], [298, "Offline"],
    [325, "Starting"], [333, "Ready"], [336, "Busy"], [407, "Offline"]]);

  link(pipeline, "CONTAINS", firstBuild, 2);
  link(pipeline, "CONTAINS", verify, 2);
  link(pipeline, "CONTAINS", build, 128);
  link(verify, "DEPENDS_ON", firstBuild, 2, 128);
  link(verify, "DEPENDS_ON", build, 128);
  link(build, "RETRY_OF", firstBuild, 128);
  link(pool, "CONTAINS", brokenVm, 0);
  link(pool, "CONTAINS", vm, 0);
  link(firstBuild, "REQUESTED", firstRequest, 8, 142);
  link(firstRequest, "ALLOCATED_TO", pool, 30, 142);
  link(firstRequest, "LEASED", brokenVm, 30, 142);
  link(build, "REQUESTED", retryRequest, 133, 315);
  link(retryRequest, "ALLOCATED_TO", pool, 153, 315);
  link(retryRequest, "LEASED", vm, 153, 315);
  link(build, "RUNS_ON", runner, 174, 298);
  link(runner, "RUNS_ON", vm, 161, 298);
  link(verify, "REQUESTED", verifyRequest, 303, 424);
  link(verifyRequest, "ALLOCATED_TO", pool, 322, 424);
  link(verifyRequest, "LEASED", vm, 322, 424);
  link(verify, "RUNS_ON", runner, 336, 407);
  link(runner, "RUNS_ON", vm, 325, 407);

  event(firstBuild, scheduler, 120, "RunnerTimeout", "error", "Runner 注册超时", "vm-071 未在 90 秒内注册 Runner。");
  event(build, ci, 128, "JobRetried", "info", "已创建第二次尝试", "调度器创建新的执行尝试和资源申请。");
  event(brokenVm, vmPool, 142, "VmQuarantined", "warning", "VM 已隔离", "vm-071 已暂停参与资源池分配。");
  event(vm, vmPool, 153, "LeaseGranted", "info", "重试取得 VM 租约", "req-68b 绑定 vm-072。");
  event(build, ci, 298, "StatusCallback", "info", "重试成功", "第二次构建成功并释放下游依赖。");
  event(vm, vmPool, 322, "LeaseGranted", "info", "同一 VM 被重新分配", "req-68c 取得新租约，供 verify 使用。");
  event(verify, ci, 407, "StatusCallback", "info", "验证成功", "verify 上报退出码 0。");
  event(vm, vmPool, 424, "LeaseReleased", "info", "VM 归还资源池", "vm-072 恢复 Available。");
});

const fixtures = new Map([failed, recovered].map((fixture) => [fixture.run.runId, fixture]));

export function registerArchive(fixture, readLog) {
  fixtures.set(fixture.run.runId, {...fixture, readLog});
}

function orderedRecords(records, key) {
  const byId = new Map();
  // Keep the first receipt. The fixture arrays are in ingestion order.
  for (const record of records) {
    if (!byId.has(record[key])) byId.set(record[key], record);
  }
  return [...byId.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)
    || (a.ingestedAt ?? "").localeCompare(b.ingestedAt ?? "") || a[key].localeCompare(b[key]));
}

function earliestObservation(fixture, entityId, transitions, events) {
  const observed = [transitions[0]?.timestamp, events[0]?.timestamp];
  for (const relation of fixture.relations) {
    if (relation.fromEntityId === entityId || relation.toEntityId === entityId) {
      observed.push(relation.validFrom);
    }
  }
  const earliest = observed.filter(Boolean).sort()[0] ?? fixture.run.startAt;
  return earliest < fixture.run.startAt ? fixture.run.startAt : earliest;
}

function makeSlices(transitions, startAt, endAt, observedFrom) {
  const slices = [];
  let previous = {state: "Unknown", startAt: observedFrom, reason: "state_not_collected"};
  for (const {toState, timestamp, reason} of transitions) {
    if (timestamp > endAt) break;
    if (timestamp > startAt && previous.startAt < timestamp) {
      slices.push({...previous, endAt: timestamp, open: false});
    }
    previous = {state: toState, startAt: timestamp < startAt ? startAt : timestamp, reason};
  }
  if (previous.startAt < endAt) slices.push({...previous, endAt, open: true});
  return slices;
}

export function listRuns() {
  const runs = [...fixtures.values()].map(({run}) => run);
  const archives = runs.filter(run => run.kind === "archive").sort((a, b) => b.startAt.localeCompare(a.startAt));
  return {runs: [...archives, ...runs.filter(run => run.kind !== "archive")]};
}

export function getRun(runId) {
  const fixture = fixtures.get(runId);
  return fixture ? {run: fixture.run, entities: fixture.entities} : null;
}

export function getDependencyModel(runId) {
  return fixtures.get(runId)?.dependencyModel;
}

function timestampInWindow({timestamp}, from, to) {
  return (from === null || timestamp >= from) && (to === null || timestamp < to);
}

function sliceInWindow(slice, from, to) {
  return {
    ...slice,
    startAt: slice.startAt < from ? from : slice.startAt,
    endAt: slice.endAt > to ? to : slice.endAt,
    open: slice.open || slice.endAt > to,
  };
}

function runnerTerminalSlice(slices, transitions, observedUntil) {
  const terminal = transitions.at(-1);
  if (terminal?.toState !== "Unregistered" || terminal.timestamp >= observedUntil ||
      slices.at(-1)?.endAt > terminal.timestamp) return slices;
  return [...slices, {
    state: terminal.toState,
    sourceState: terminal.sourceState,
    startAt: terminal.timestamp,
    endAt: observedUntil,
    reason: "归档注销事件（持续显示至观测截止）",
    open: true,
  }];
}

export function getTimeline(runId, {startAt, endAt, entityId = null} = {}) {
  const fixture = fixtures.get(runId);
  if (!fixture) return null;

  const bounds = fixture.run;
  const from = startAt ?? bounds.startAt;
  const to = endAt ?? bounds.endAt;
  const transitions = orderedRecords(fixture.transitions, "transitionId");
  const events = orderedRecords(fixture.events, "eventId");
  const entities = entityId === null
    ? fixture.entities
    : fixture.entities.filter((entity) => entity.entityId === entityId);
  const tracks = entities.map((entity) => {
    const entityTransitions = transitions.filter((record) => record.entityId === entity.entityId);
    const entityEvents = events.filter((record) => record.entityId === entity.entityId);
    const observedFrom = earliestObservation(fixture, entity.entityId, entityTransitions, entityEvents);
    const reported = fixture.slices?.[entity.entityId] ??
      makeSlices(entityTransitions, bounds.startAt, bounds.endAt, observedFrom);
    let recordedSlices = reported;
    if (entity.entityType === "ExtensionJob") {
      recordedSlices = extensionJobSlices(fixture, entity.entityId, reported);
    } else if (entity.entityType === "Runner" && fixture.run.kind === "archive") {
      recordedSlices = runnerTerminalSlice(reported, entityTransitions, bounds.endAt);
    }
    const slices = recordedSlices
      .filter((slice) => slice.endAt > from && slice.startAt < to)
      .map((slice) => sliceInWindow(slice, from, to));
    return {
      entity,
      slices,
      events: entityEvents.filter((record) => timestampInWindow(record, from, to)),
      transitions: entityTransitions.filter((record) => timestampInWindow(record, from, to)),
    };
  });
  return {runId, startAt: from, endAt: to, tracks};
}

export function getTopology(runId, at = null) {
  const fixture = fixtures.get(runId);
  if (!fixture) return null;
  if (at === null) return {runId, at: null, entities: fixture.entities, relations: fixture.relations};

  const time = new Date(at).toISOString();
  const relations = fixture.relations.filter(({validFrom, validTo}) => validFrom <= time && (validTo === null || time < validTo));
  const visible = new Set(relations.flatMap(({fromEntityId, toEntityId}) => [fromEntityId, toEntityId]));
  const initialized = new Set(fixture.transitions.filter((record) => record.timestamp <= time).map((record) => record.entityId));
  const entities = fixture.entities.filter(({entityId, entityType}) => visible.has(entityId)
    || (initialized.has(entityId) && ["Pipeline", "Stage", "Job", "ExtensionJob", "Step"].includes(entityType)));
  return {runId, at: time, entities, relations};
}

export function getEvents(runId, {
  entityId = null, severity = null, from = null, to = null, limit = null, offset = 0,
} = {}) {
  const fixture = fixtures.get(runId);
  if (!fixture || (entityId !== null && !fixture.entities.some((entity) => entity.entityId === entityId))) return null;
  const matching = orderedRecords(fixture.events, "eventId").filter((event) =>
    (entityId === null || event.entityId === entityId)
    && (severity === null || event.severity === severity)
    && timestampInWindow(event, from, to));
  const events = limit === null ? matching.slice(offset) : matching.slice(offset, offset + limit);
  const nextOffset = offset + events.length;
  return {runId, events, nextOffset: nextOffset < matching.length ? nextOffset : null};
}

function mockSourceRecord(event, entity) {
  if (event.sourceSystem !== "kubernetes") {
    return {
      timestamp: event.timestamp, service: event.sourceSystem, level: event.severity,
      action: event.eventType, message: event.detail, correlation_id: event.correlationId,
      resource_id: event.entityId,
    };
  }

  const {namespace, uid} = entity.attributes;
  if (event.eventType === "PodCreated" || event.eventType === "PodDeleted") {
    return {
      type: event.eventType === "PodCreated" ? "ADDED" : "DELETED",
      object: {apiVersion: "v1", kind: "Pod", metadata: {name: entity.displayName, namespace, uid}},
    };
  }

  return {
    apiVersion: "v1", kind: "Event", lastTimestamp: event.timestamp,
    type: event.severity === "info" ? "Normal" : "Warning",
    reason: event.eventType, message: event.detail,
    involvedObject: {apiVersion: "v1", kind: "Pod", name: entity.displayName, namespace, uid},
  };
}

export function getEvent(runId, eventId) {
  const event = getEvents(runId)?.events.find((candidate) => candidate.eventId === eventId);
  if (!event) return null;
  const fixture = fixtures.get(runId);
  if (fixture.run.kind === "archive") {
    return {runId, event, isMock: false, sourceRecord: fixture.evidence[eventId]};
  }
  const entity = fixture.entities.find((candidate) => candidate.entityId === event.entityId);
  return {runId, event, isMock: true, sourceRecord: mockSourceRecord(event, entity)};
}

export function getLogs(runId, entityId = null) {
  const logs = fixtures.get(runId)?.logs ?? [];
  return {runId, logs: entityId === null ? logs : logs.filter(log => log.entityId === entityId)};
}

export function getLogPage(runId, logId, offset, limit) {
  const fixture = fixtures.get(runId);
  const log = fixture?.logs?.find(item => item.logId === logId);
  if (!log) return null;
  const text = fixture.readLog(logId);
  const allLines = text ? text.split(/\r\n|[\r\n]/) : [];
  if (allLines.at(-1) === "") allLines.pop();
  const lines = allLines.slice(offset, offset + limit);
  const nextOffset = offset + lines.length;
  return {runId, log, offset, lines, nextOffset: nextOffset < allLines.length ? nextOffset : null};
}
