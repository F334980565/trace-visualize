import assert from "node:assert/strict";
import {mkdir, mkdtemp, rmdir, unlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {loadArchives} from "../src/archive-replay.mjs";
import {getEvent, getLogPage} from "../src/demo-data.mjs";

test("archive evidence keeps the trace and links only unique matching Runner log lines", async t => {
  const root = await mkdtemp(join(tmpdir(), "trace-evidence-"));
  const runId = "archive-evidence-test";
  const folder = join(root, runId);
  const logFolder = join(folder, "logs");
  const dataset = join(folder, "run.json");
  const logFile = join(logFolder, "log-1.txt");
  await mkdir(logFolder, {recursive: true});
  t.after(async () => {
    await Promise.all([unlink(dataset), unlink(logFile)]);
    for (const path of [logFolder, folder, root]) await rmdir(path);
  });

  const runner = "a".repeat(32);
  const ambiguous = "b".repeat(32);
  const timestamp = "2026-12-01T16:29:57.720Z";
  const event = (eventId, id, eventType, rawRef) => ({
    eventId, entityId: "runner:" + id, eventType, timestamp, rawRef, sourceSystem: "cloudscope",
  });
  const events = [
    event("loss", runner, "heartbeat_lost", "trace/events.jsonl:7"),
    event("ambiguous", ambiguous, "heartbeat_lost", "trace/events.jsonl:8"),
    event("start", runner, "job_start", "trace/events.jsonl:9"),
    event("snapshot", runner, "state", "pipeline/octopus_data.json#state"),
  ];
  const sourceRecord = {event: "heartbeat_lost", id: runner, ts: timestamp};
  const originalPath = "cls/cloudscope_data.json#/logs";
  const row = (time, id) => "2026-12-01T16:29:57." + time +
    "Z  INFO  OctopusScheduler  [Cleanup <em>runner</em> with empty heartbeat, runner_id: " + id + "]";
  const expectedLine = row("725", runner);
  await writeFile(logFile, [row("719", runner), expectedLine, row("723", ambiguous), row("724", ambiguous)].join("\r\n"));
  await writeFile(dataset, JSON.stringify({
    run: {runId, kind: "archive"}, events, evidence: {loss: sourceRecord},
    logs: [{logId: "log-1", originalPath}],
  }));

  assert.equal(loadArchives(root), 1);
  const result = getEvent(runId, "loss");
  assert.deepEqual(result.sourceRecord, sourceRecord);
  assert.equal(result.event.evidenceKind, "trace");
  assert.deepEqual(result.event.rawLog, {logId: "log-1", originalPath, lineNumber: 2});
  assert.deepEqual(getLogPage(runId, "log-1", result.event.rawLog.lineNumber - 1, 1).lines, [expectedLine]);
  assert.equal(getEvent(runId, "ambiguous").event.rawLog, undefined);
  assert.equal(getEvent(runId, "start").event.rawLog, undefined);
  assert.equal(getEvent(runId, "snapshot").event.evidenceKind, "snapshot");
});
