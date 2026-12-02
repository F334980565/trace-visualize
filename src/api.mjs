import {getEvent, getEvents, getRun, getTimeline, getTopology, listRuns} from "./demo-data.mjs";

export class ApiError extends Error {
  constructor(status, code, message, parameter) {
    super(message);
    this.status = status;
    this.code = code;
    this.parameter = parameter;
  }
}

const queryParameters = {
  timeline: ["from", "to", "entityId"],
  topology: ["at"],
  events: ["entityId", "severity", "from", "to", "limit", "offset"],
};
const severities = new Set(["info", "warning", "error"]);
const timestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;

function validateQuery(params, allowed) {
  const seen = new Set();
  for (const parameter of params.keys()) {
    if (!allowed.includes(parameter)) {
      throw new ApiError(400, "INVALID_QUERY", "Unsupported query parameter.", parameter);
    }
    if (seen.has(parameter)) {
      throw new ApiError(400, "INVALID_QUERY", "Query parameter must appear once.", parameter);
    }
    seen.add(parameter);
  }
}

function readTimestamp(params, parameter) {
  const value = params.get(parameter);
  if (value === null) return null;

  const match = timestampPattern.exec(value);
  if (match) {
    const [year, month, day] = match.slice(1).map(Number);
    const calendar = new Date(0);
    calendar.setUTCFullYear(year, month - 1, day);
    if (calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day) {
      const timestamp = Date.parse(value);
      if (Number.isFinite(timestamp)) {
        const normalized = new Date(timestamp).toISOString();
        if (/^\d{4}-/.test(normalized)) return normalized;
      }
    }
  }
  throw new ApiError(400, "INVALID_QUERY", "Expected a valid RFC 3339 timestamp with a timezone and at most three fractional digits.", parameter);
}

function readWindow(params) {
  const from = readTimestamp(params, "from");
  const to = readTimestamp(params, "to");
  if (from !== null && to !== null && from >= to) {
    throw new ApiError(400, "INVALID_TIME_RANGE", "from must be earlier than to.");
  }
  return {from, to};
}

function readInteger(params, parameter, minimum, maximum, fallback) {
  const value = params.get(parameter);
  if (value === null) return fallback;

  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new ApiError(400, "INVALID_QUERY", "Expected an integer in the supported range.", parameter);
  }
  return number;
}

function readEntity(params, runDetail) {
  const entityId = params.get("entityId");
  if (entityId !== null && !runDetail.entities.some((entity) => entity.entityId === entityId)) {
    throw new ApiError(404, "ENTITY_NOT_FOUND", "Entity not found in this run.", "entityId");
  }
  return entityId;
}

function timeline(params, runDetail) {
  const {from, to} = readWindow(params);
  const run = runDetail.run;
  const startAt = from !== null && from > run.startAt ? from : run.startAt;
  const endAt = to !== null && to < run.endAt ? to : run.endAt;
  if (startAt >= endAt) {
    throw new ApiError(400, "INVALID_TIME_RANGE", "Requested time range does not overlap the run observation window.");
  }
  return getTimeline(run.runId, {startAt, endAt, entityId: readEntity(params, runDetail)});
}

function topology(params, run) {
  const at = readTimestamp(params, "at");
  if (at !== null && (at < run.startAt || at > run.endAt)) {
    throw new ApiError(400, "INVALID_TIME_RANGE", "at must be within the run observation window.", "at");
  }
  return getTopology(run.runId, at);
}

function events(params, runDetail) {
  const {from, to} = readWindow(params);
  const severity = params.get("severity");
  if (severity !== null && !severities.has(severity)) {
    throw new ApiError(400, "INVALID_QUERY", "Expected severity info, warning, or error.", "severity");
  }
  const limit = readInteger(params, "limit", 1, 200, null);
  const offset = readInteger(params, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
  const entityId = readEntity(params, runDetail);

  return getEvents(runDetail.run.runId, {entityId, severity, from, to, limit, offset});
}

export function queryApi(path, params) {
  const [prefix, collection, runId, resource, eventId] = path;
  const eventDetail = path.length === 5 && resource === "events" && Boolean(eventId);
  const validRunRoute = Boolean(runId) && (path.length === 3
    || (path.length === 4 && Object.hasOwn(queryParameters, resource)) || eventDetail);
  if (prefix !== "api" || collection !== "runs" || (path.length !== 2 && !validRunRoute)) {
    throw new ApiError(404, "ENDPOINT_NOT_FOUND", "Endpoint not found.");
  }

  validateQuery(params, eventDetail || resource === undefined ? [] : queryParameters[resource]);
  if (path.length === 2) return listRuns();

  const detail = getRun(runId);
  if (!detail) throw new ApiError(404, "RUN_NOT_FOUND", "Run not found.");
  if (resource === undefined) return detail;
  if (eventDetail) {
    const result = getEvent(runId, eventId);
    if (!result) throw new ApiError(404, "EVENT_NOT_FOUND", "Event not found.");
    return result;
  }
  if (resource === "timeline") return timeline(params, detail);
  if (resource === "topology") return topology(params, detail.run);
  return events(params, detail);
}
