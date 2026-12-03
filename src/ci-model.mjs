import catalog from "./ci-model.json" with {type: "json"};

export const ciModel = catalog;

function registerDefinitions(registry, {entities = {}, relations = {}}) {
  for (const [type, definition] of Object.entries(entities)) registry.registerEntityType(type, definition);
  for (const [type, definition] of Object.entries(relations)) registry.registerDependencyType(type, definition);
}

export function createDependencyRegistry(model = catalog) {
  const entities = new Map();
  const relations = new Map();
  const definitions = new Map();
  const types = value => typeof value === "string" ? [value] : value;
  const registry = {
    registerEntityType(type, definition = {}) {
      if (typeof type !== "string" || !type.trim() || entities.has(type) ||
          !definition || typeof definition !== "object" || Array.isArray(definition)) {
        throw new TypeError(`Invalid or duplicate entity type: ${type}`);
      }
      entities.set(type, structuredClone(definition));
    },
    registerDependencyType(type, definition) {
      if (typeof type !== "string" || !type.trim() || relations.has(type) ||
          !["structural", "job", "runtime"].includes(definition?.kind) ||
          !Array.isArray(definition?.paths) || definition.paths.length === 0) {
        throw new TypeError(`Invalid or duplicate dependency type: ${type}`);
      }
      const paths = definition.paths.map(path => {
        const from = types(path?.from);
        const to = types(path?.to);
        if (![from, to].every(set => Array.isArray(set) && set.length && set.every(item => entities.has(item))) ||
            !["forward", "reverse", "both"].includes(path?.direction)) {
          throw new TypeError(`Invalid endpoint or traversal direction for dependency type: ${type}`);
        }
        return {from: new Set(from), to: new Set(to), direction: path.direction};
      });
      relations.set(type, {kind: definition.kind, paths});
      definitions.set(type, structuredClone(definition));
    },
    dependencyType(type) {
      return relations.get(type);
    },
    model() {
      return structuredClone({...model, entities: Object.fromEntries(entities),
        relations: Object.fromEntries(definitions)});
    },
  };
  registerDefinitions(registry, model);
  return registry;
}

const sharedRegistry = createDependencyRegistry();
export const {registerEntityType, registerDependencyType} = sharedRegistry;

export function dependencyRegistry(model) {
  if (!model) return sharedRegistry;
  const baseModel = sharedRegistry.model();
  const registry = createDependencyRegistry({...baseModel,
    stateAliases: {...baseModel.stateAliases, ...model.stateAliases}});
  registerDefinitions(registry, model);
  return registry;
}

export function getCiModel(extension) {
  return dependencyRegistry(extension).model();
}

export function dependencyScope(topology, entityId, registry = sharedRegistry) {
  const {runId, entities, relations} = topology;
  const byId = new Map(entities.map(entity => [entity.entityId, entity]));
  if (!byId.has(entityId)) return null;

  const adjacency = new Map();
  function addEdge(source, next, relation, kind, direction) {
    if (!adjacency.has(source)) adjacency.set(source, []);
    adjacency.get(source).push({next, relation, kind, direction});
  }
  for (const relation of relations) {
    const rule = registry.dependencyType(relation.relationType);
    if (!rule) continue;
    const {fromEntityId: fromId, toEntityId: toId} = relation;
    const source = byId.get(fromId)?.entityType;
    const target = byId.get(toId)?.entityType;
    for (const {from, to, direction} of rule.paths) {
      if (!from.has(source) || !to.has(target)) continue;
      if (direction !== "reverse") addEdge(fromId, toId, relation, rule.kind, "forward");
      if (direction !== "forward") addEdge(toId, fromId, relation, rule.kind, "reverse");
    }
  }

  const selected = new Set();
  const connected = new Set();
  const windows = new Map();
  const pending = [];
  function enqueue(id, direction, from, to) {
    if (!windows.has(id)) windows.set(id, []);
    const visited = windows.get(id);
    if (visited.some(window => window.direction === direction && window.from <= from && window.to >= to)) return;
    visited.push({direction, from, to});
    selected.add(id);
    pending.push({id, direction, from, to});
  }
  enqueue(entityId, null, -Infinity, Infinity);
  for (let index = 0; index < pending.length; index++) {
    const current = pending[index];
    for (const {next, relation, kind, direction} of adjacency.get(current.id) ?? []) {
      // An upstream branch can never turn around through a shared prerequisite.
      if (kind === "job" && current.direction && direction !== current.direction) continue;
      const from = kind === "runtime" ? Math.max(current.from, Date.parse(relation.validFrom)) : current.from;
      const to = kind === "runtime" && relation.validTo != null
        ? Math.min(current.to, Date.parse(relation.validTo)) : current.to;
      if (!(from < to)) continue;
      connected.add(relation);
      enqueue(next, kind === "job" ? direction : current.direction, from, to);
    }
  }
  return {runId, entityId, entities: entities.filter(entity => selected.has(entity.entityId)),
    relations: relations.filter(relation => connected.has(relation))};
}

export function extensionJobSlices(fixture, entityId, reported) {
  const childIds = new Set(fixture.relations
    .filter(edge => edge.relationType === "EXPANDS_TO" && edge.fromEntityId === entityId)
    .map(edge => edge.toEntityId));
  if (childIds.size !== 1) return reported;

  const childId = [...childIds][0];
  const child = fixture.slices?.[childId]?.filter(slice => slice.state !== "Unknown") ?? [];
  if (!child.length) return reported;
  const bounds = [...new Set([...reported, ...child].flatMap(slice => [slice.startAt, slice.endAt]))].sort();
  const result = [];
  for (let index = 0; index < bounds.length - 1; index++) {
    const startAt = bounds[index];
    const endAt = bounds[index + 1];
    const active = list => list.find(slice => slice.startAt <= startAt && slice.endAt > startAt);
    const derived = active(child);
    const original = derived ?? active(reported);
    if (!original) continue;
    const reason = derived ? "子流水线状态 · " + (derived.reason ?? "Octopus") : original.reason;
    const open = original.open && original.endAt === endAt;
    const previous = result.at(-1);
    const derivedFrom = derived ? childId : undefined;
    if (previous?.endAt === startAt && previous.state === original.state &&
        previous.reason === reason && previous.derivedFromEntityId === derivedFrom &&
        previous.sourceState === original.sourceState && previous.sourcePhase === original.sourcePhase) {
      previous.endAt = endAt;
      previous.open = open;
    } else {
      result.push({...original, startAt, endAt, reason, open, derivedFromEntityId: derivedFrom});
    }
  }
  return result;
}
