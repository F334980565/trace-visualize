"""Integration coverage for a CLI archive parser extension."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest
import zipfile


IMPORTER = Path(__file__).resolve().parents[1] / "scripts" / "import-archive.py"


class ArchiveRegistryTest(unittest.TestCase):
    def test_plugin_adds_dependency_track_and_exact_raw_marker(self):
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            archive = workspace / "sample.zip"
            runner = "00000000000000000000000000000001"
            trace = [
                {"id": "job-1", "kind": "job", "event": "state_change", "value": "running",
                 "ts": "2026-09-01T00:00:03Z"},
                {"id": "job-1", "kind": "job", "event": "state_change", "value": "success",
                 "ts": "2026-09-01T00:00:12Z"},
            ]
            octopus = {
                "pipeline_run_detail": {"id": "pipeline-1", "start_time": "2026-09-01T00:00:01Z",
                                        "end_time": "2026-09-01T00:00:15Z"},
                "jobs": [{"id": "job-1", "runner_id": runner}],
            }
            with zipfile.ZipFile(archive, "w") as container:
                container.writestr("pipeline/octopus_data.json", json.dumps(octopus))
                container.writestr("trace/events.jsonl", "\n\n".join(map(json.dumps, trace)))
                cache_events = [{"cache": "cache-1", "job": "job-1", "result": result,
                                 "time": "2026-09-01T00:00:" + second + "Z"}
                                for result, second in [("miss", "07"), ("miss", "08"), ("available", "10")]]
                container.writestr("cache/events.jsonl", "\n".join(map(json.dumps, cache_events)))
                container.writestr("cls/cloudscope_data.json", json.dumps({"logs": [
                    {"time": "2026-09-01T00:00:05Z",
                     "message": f"Received <em>heartbeat</em> for hosted runner, runner_id: {runner}"},
                    {"time": "2026-09-01T00:00:06Z",
                     "message": "Received heartbeat for hosted runner, runner_id: 00000000000000000000000000000002"},
                ]}))
            plugin = workspace / "cache_parser.py"
            plugin.write_text(textwrap.dedent("""\
                import json

                from archive_registry import Entity, Event, Record, Relation, State

                def read_cache(context):
                    path = "cache/events.jsonl"
                    for number, line in enumerate(context.archive.read(path).decode().splitlines(), 1):
                        if line:
                            yield Record(json.loads(line), f"{path}:{number}")

                def parse_entity(record, context):
                    yield Entity(record.raw["cache"], "cache", "Build cache", source="cache",
                                 attributes={"Storage": "Ephemeral"})

                def parse_event(record, context):
                    row = record.raw
                    yield Event(row["cache"], row["time"], "cache_" + row["result"],
                                "cache_" + row["result"], source="cache", marker=row["time"].endswith("07Z"))

                def parse_state(record, context):
                    row = record.raw
                    yield State(row["cache"], row["time"], context.registry.normalize_state(row["result"]),
                                row["result"], source="cache")

                def parse_relation(record, context):
                    yield Relation(record.raw["job"], record.raw["cache"], "USES_CACHE",
                                   "2026-09-01T00:00:07Z", "2026-09-01T00:00:10Z")

                def register(registry):
                    registry.register_entity_type("cache", "ArtifactCache", model={})
                    registry.register_state_alias("miss", "Busy")
                    registry.register_relation_type("USES_CACHE", model={"kind": "runtime", "paths": [
                        {"from": "Job", "to": "ArtifactCache", "direction": "forward"}
                    ]})
                    registry.register_source("cache", read_cache)
                    registry.register_entity_parser("cache", parse_entity)
                    registry.register_event_parser("cache", parse_event)
                    registry.register_state_parser("cache", parse_state)
                    registry.register_relation_parser("cache", parse_relation)
            """), encoding="utf-8")
            output = workspace / "out"
            subprocess.run([sys.executable, "-B", "-X", "utf8", str(IMPORTER), str(archive),
                            "--out", str(output), "--parser-plugin", str(plugin)], check=True, capture_output=True)
            fixture = json.loads((output / "archive-sample" / "run.json").read_text(encoding="utf-8"))
            cache = next(entity for entity in fixture["entities"] if entity["entityType"] == "ArtifactCache")
            self.assertEqual(cache["attributes"]["Storage"], "Ephemeral")
            intervals = fixture["slices"][cache["entityId"]]
            self.assertEqual([interval["sourceState"] for interval in intervals], ["miss"])
            self.assertEqual(intervals[0]["endAt"], "2026-09-01T00:00:10.000Z")
            self.assertEqual(fixture["dependencyModel"]["stateAliases"]["miss"], "Busy")
            relation = next(relation for relation in fixture["relations"] if relation["relationType"] == "USES_CACHE")
            self.assertEqual(relation["toEntityId"], cache["entityId"])
            self.assertEqual(relation["rawRef"], "cache/events.jsonl:1")
            self.assertIn("USES_CACHE", fixture["dependencyModel"]["relations"])
            reported = {event["eventType"]: event for event in fixture["events"]}
            self.assertEqual(reported["state_change"]["rawRef"], "trace/events.jsonl:3")
            self.assertEqual(reported["state_change"]["evidenceKind"], "trace")
            marker = next(e for e in fixture["events"] if e["eventType"] == "cache_miss" and e.get("marker", True))
            self.assertEqual(marker["evidenceKind"], "raw_log")
            self.assertEqual(fixture["evidence"][marker["eventId"]]["result"], "miss")
            self.assertFalse(reported["cache_available"]["marker"])
            heartbeat = [e for e in fixture["events"] if e["eventType"] == "heartbeat_received"]
            self.assertEqual([e["entityId"] for e in heartbeat], [f"runner:{runner}"])
            self.assertEqual(heartbeat[0]["rawRef"], "cls/cloudscope_data.json#logs/0")


if __name__ == "__main__":
    unittest.main()
