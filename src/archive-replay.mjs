import {existsSync, readFileSync, readdirSync} from "node:fs";
import {join} from "node:path";
import {registerArchive} from "./demo-data.mjs";

const cloudScopeLogPath = "cls/cloudscope_data.json#/logs";
const runnerLogPatterns = [
  ["heartbeat_lost", /\bCleanup runner with empty heartbeat\b/i],
  ["unregistered", /\bCleaned up runner registration info\b/i],
  ["cache_cleaned", /\bCleanup runner information from cache completely\b/i],
  ["pods_released", /\bCleanup runner registration info for released pods\b/i],
];
const runnerLogKinds = new Set(runnerLogPatterns.map(([kind]) => kind));

function inferEvidenceKind(rawRef = "") {
  if (rawRef.startsWith("trace/")) return "trace";
  if (rawRef.startsWith("cls/cloudscope_data.json#logs/")) return "raw_log";
  if (rawRef.startsWith("fixture://")) return "fixture";
  return "snapshot";
}

function runnerLogKey(kind, runnerId, timestamp) {
  // Octopus trace uses hundredths of a second. CloudScope keeps milliseconds.
  return JSON.stringify([kind, runnerId.toLowerCase(), Math.floor(Date.parse(timestamp) / 10)]);
}

function indexRunnerLogLines(text, log) {
  const byKey = new Map();
  for (const [index, line] of text.split(/\r\n|[\r\n]/).entries()) {
    const [timestamp, level, component, ...messageParts] = line.split("  ");
    if (!level || component !== "OctopusScheduler" || !Number.isFinite(Date.parse(timestamp))) continue;
    const message = messageParts.join("  ").replace(/<\/?em>/gi, "");
    const kind = runnerLogPatterns.find(([, pattern]) => pattern.test(message))?.[0];
    if (!kind) continue;
    const singleId = message.match(/\brunner_id:\s*([a-f0-9]{32})\b/i)?.[1];
    const releasedIds = message.match(/\brunner_ids:\s*\[([a-f0-9,\s]+)\b/i)?.[1].match(/\b[a-f0-9]{32}\b/gi);
    const runnerIds = singleId ? [singleId] : kind === "pods_released" ? releasedIds ?? [] : [];
    for (const runnerId of new Set(runnerIds)) {
      const key = runnerLogKey(kind, runnerId, timestamp);
      byKey.set(key, byKey.has(key) ? null : {
        logId: log.logId, lineNumber: index + 1, originalPath: log.originalPath,
      });
    }
  }
  return byKey;
}

function attachEvidenceMetadata(fixture, readLog) {
  const backend = fixture.logs?.find(log => !log.entityId && log.originalPath === cloudScopeLogPath);
  let runnerLogLines;
  for (const event of fixture.events) {
    event.evidenceKind ??= inferEvidenceKind(event.rawRef);
    if (event.rawLog || !backend || event.evidenceKind !== "trace" || event.sourceSystem !== "cloudscope" ||
        !runnerLogKinds.has(event.eventType) || !event.entityId.startsWith("runner:")) continue;
    runnerLogLines ??= safeRunnerLogIndex(backend, readLog);
    const rawLog = runnerLogLines.get(runnerLogKey(event.eventType, event.entityId.slice(7), event.timestamp));
    if (rawLog) event.rawLog = rawLog;
  }
}

function safeRunnerLogIndex(log, readLog) {
  try {
    return indexRunnerLogLines(readLog(log.logId), log);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return new Map();
  }
}

export function loadArchives(directory) {
  if (!existsSync(directory)) return 0;
  let count = 0;
  for (const folder of readdirSync(directory, {withFileTypes: true})) {
    if (!folder.isDirectory()) continue;
    const source = join(directory, folder.name, "run.json");
    if (!existsSync(source)) continue;
    const fixture = JSON.parse(readFileSync(source, "utf8"));
    if (fixture.run?.kind !== "archive" || fixture.run.runId !== folder.name) {
      throw new Error(`Invalid archive dataset: ${folder.name}`);
    }
    const readLog = logId => {
      if (!/^log-\d+$/.test(logId)) throw new Error("Invalid archive log ID.");
      return readFileSync(join(directory, folder.name, "logs", logId + ".txt"), "utf8");
    };
    attachEvidenceMetadata(fixture, readLog);
    registerArchive(fixture, readLog);
    count++;
  }
  return count;
}
