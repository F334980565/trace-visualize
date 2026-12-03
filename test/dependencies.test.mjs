import assert from "node:assert/strict";
import {test} from "node:test";
import {ApiError, queryApi} from "../src/api.mjs";
import {createDependencyRegistry, dependencyScope} from "../src/ci-model.mjs";
import {getRun, registerArchive} from "../src/demo-data.mjs";

const at = seconds => new Date(Date.UTC(2026, 11, 3, 2, 0, seconds)).toISOString();
const entity = (entityId, entityType) => ({entityId, entityType, displayName: entityId});
const relation = (relationId, fromEntityId, toEntityId, relationType, start, end) => ({
  relationId, fromEntityId, toEntityId, relationType, validFrom: at(start),
  validTo: end === null ? null : at(end),
});

test("scopes a Job to its explicit branches and concrete resources", () => {
  const runId = "run-10826";
  const {entityId} = getRun(runId).entities.find(item => item.displayName === "integration-tests");
  const path = ["api", "runs", runId, "dependencies"];
  const result = queryApi(path, new URLSearchParams({entityId}));
  assert.equal(result.entityId, entityId);
  assert.deepEqual(result.entities.filter(item => item.entityType === "Job").map(item => item.displayName),
    ["build", "integration-tests", "publish"]);
  assert.ok(result.entities.some(item => item.entityType === "VirtualMachine"));
  assert.ok(result.entities.some(item => item.displayName === "integration-tests-c91f"));
  assert.ok(result.entities.every(item => !["unit-tests-6ade", "ci-node-07"].includes(item.displayName)));
  assert.ok(result.relations.some(item => item.relationType === "RUNS_ON" && item.validTo));
  assert.throws(() => queryApi(path, new URLSearchParams()),
    error => error instanceof ApiError && error.status === 400 && error.parameter === "entityId");
});

test("follows a shared Runner only during the selected Job's binding", () => {
  const entities = [
    entity("job-a", "Job"), entity("job-b", "Job"), entity("step-a", "Step"),
    entity("runner", "Runner"), entity("pod-a", "Pod"), entity("pod-b", "Pod"),
  ];
  const relations = [
    relation("step", "job-a", "step-a", "CONTAINS", 0, null),
    relation("a", "job-a", "runner", "RUNS_ON", 1, 8),
    relation("b", "job-b", "runner", "RUNS_ON", 8, 10),
    relation("pa", "runner", "pod-a", "RUNS_ON_POD", 0, 8),
    relation("pb", "runner", "pod-b", "RUNS_ON_POD", 8, 11),
  ];
  const result = dependencyScope({runId: "r", entities, relations}, "job-a");
  assert.deepEqual(result.entities.map(item => item.entityId), ["job-a", "step-a", "runner", "pod-a"]);
  assert.deepEqual(result.relations.map(item => item.relationId), ["step", "a", "pa"]);
  assert.equal(result.relations[2].validFrom, at(0));
});

test("an archive can register a new typed resource and time-bounded edge", () => {
  const runId = "extension-dependency-example";
  const dependencyModel = {
    entities: {ArtifactCache: {label: "构建缓存"}},
    stateAliases: {cachewarm: "Ready"},
    relations: {USES_CACHE: {
      kind: "runtime",
      paths: [{from: "Job", to: "ArtifactCache", direction: "forward"}],
    }},
  };
  const registry = createDependencyRegistry();
  assert.throws(() => registry.registerDependencyType("USES_CACHE", dependencyModel.relations.USES_CACHE),
    /Invalid endpoint/);
  registry.registerEntityType("ArtifactCache", dependencyModel.entities.ArtifactCache);
  registry.registerDependencyType("USES_CACHE", dependencyModel.relations.USES_CACHE);
  assert.equal(registry.model().entities.ArtifactCache.label, "构建缓存");

  const entities = [entity("job", "Job"), entity("cache", "ArtifactCache")];
  const relations = [relation("lease", "job", "cache", "USES_CACHE", 1, 3)];
  registerArchive({run: {runId}, entities, relations, transitions: [], dependencyModel});
  const params = new URLSearchParams({entityId: "job"});
  const scoped = queryApi(["api", "runs", runId, "dependencies"], params);
  assert.deepEqual(scoped.entities, entities);
  assert.deepEqual(scoped.relations, relations);
  const model = queryApi(["api", "model"], new URLSearchParams({runId}));
  assert.deepEqual(model.relations.USES_CACHE, dependencyModel.relations.USES_CACHE);
  assert.equal(model.stateAliases.cachewarm, "Ready");
  const defaults = queryApi(["api", "model"], new URLSearchParams());
  assert.equal(defaults.entities.ArtifactCache, undefined);
  assert.equal(defaults.stateAliases.cachewarm, undefined);
});
