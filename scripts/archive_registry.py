"""Hooks for reading diagnostic records and projecting a CI archive."""

from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from runpy import run_path
from typing import Optional
import re


@dataclass(frozen=True)
class Record:
    raw: dict
    ref: str
    evidence_kind: str = "raw_log"


@dataclass(frozen=True)
class Entity:
    raw_id: str
    kind: str
    label: str
    meta: dict = field(default_factory=dict)
    source: str = "octopus"
    attributes: dict = field(default_factory=dict)


@dataclass(frozen=True)
class Event:
    entity: str
    at: object
    kind: str
    title: str
    detail: str = ""
    severity: str = "info"
    source: str = "archive-trace"
    marker: bool = True


@dataclass(frozen=True)
class State:
    entity: str
    at: object
    state: str
    source_state: Optional[str] = None
    until: Optional[object] = None
    previous: Optional[str] = None
    reason: Optional[str] = None
    source: str = "archive-trace"
    project_interval: bool = True


@dataclass(frozen=True)
class Relation:
    source: str
    target: str
    kind: str
    since: object
    until: Optional[object] = None


@dataclass
class ParseContext:
    archive: object
    registry: object
    root_id: str
    octopus: dict
    cloudscope: dict
    graph: dict
    nodes: dict = field(default_factory=dict)
    jobs: dict = field(default_factory=dict)
    data: dict = field(default_factory=dict)


class ArchiveRegistry:
    """Source readers yield Record objects and parsers yield typed projections."""

    def __init__(self, model):
        self.entity_types = {}
        self.sources = {}
        self._entity_parsers = defaultdict(list)
        self._event_parsers = defaultdict(list)
        self._state_parsers = defaultdict(list)
        self._relation_parsers = defaultdict(list)
        self._state_aliases = dict(model["stateAliases"])
        self.relation_types = {name for name in model["relations"]}
        self.dependency_model = {"entities": {}, "relations": {}, "stateAliases": {}}

    def register_entity_type(self, raw_kind, entity_type, *, model=None):
        previous = self.entity_types.get(raw_kind)
        if previous is not None and previous != entity_type:
            raise ValueError(f"实体类型 {raw_kind} 已映射到 {previous}")
        self.entity_types[raw_kind] = entity_type
        if model is not None:
            self.dependency_model["entities"][entity_type] = model

    def register_source(self, name, read, *, replace=False):
        if name in self.sources and not replace:
            raise ValueError(f"数据源 {name} 已注册")
        self.sources[name] = read

    def register_entity_parser(self, source, parser, *, replace=False):
        self._register(self._entity_parsers, source, parser, replace)

    def register_event_parser(self, source, parser, *, replace=False):
        self._register(self._event_parsers, source, parser, replace)

    def register_state_parser(self, source, parser, *, replace=False):
        self._register(self._state_parsers, source, parser, replace)

    def register_relation_type(self, kind, *, model=None):
        self.relation_types.add(kind)
        if model is not None:
            self.dependency_model["relations"][kind] = model

    def register_relation_parser(self, source, parser, *, replace=False):
        self._register(self._relation_parsers, source, parser, replace)

    def register_state_alias(self, source_state, state):
        key = self._state_key(source_state)
        self._state_aliases[key] = state
        self.dependency_model["stateAliases"][key] = state

    def normalize_state(self, value):
        label = str(value or "").strip()
        return self._state_aliases.get(self._state_key(label), label or "Unknown")

    def read(self, source, context):
        for record in self.sources[source](context):
            if not isinstance(record, Record) or not record.ref or not isinstance(record.raw, dict):
                raise ValueError(f"数据源 {source} 必须提供带引用位置的 Record")
            if record.evidence_kind not in {"raw_log", "trace", "snapshot"}:
                raise ValueError(f"数据源 {source} 的证据类型无效：{record.evidence_kind}")
            yield record

    def entities(self, source, record, context):
        return self._parse(self._entity_parsers, Entity, source, record, context)

    def events(self, source, record, context):
        return self._parse(self._event_parsers, Event, source, record, context)

    def states(self, source, record, context):
        return self._parse(self._state_parsers, State, source, record, context)

    def relations(self, source, record, context):
        return self._parse(self._relation_parsers, Relation, source, record, context)

    @staticmethod
    def _register(hooks, source, parser, replace):
        if replace:
            hooks[source].clear()
        hooks[source].append(parser)

    @staticmethod
    def _parse(hooks, model, source, record, context):
        for parser in hooks[source]:
            for item in parser(record, context):
                if not isinstance(item, model):
                    raise TypeError(f"{source} 的解析函数必须产出 {model.__name__}")
                yield item

    @staticmethod
    def _state_key(label):
        return re.sub(r"[\s_-]+", "", label.lower())


def load_parser_plugin(registry, path):
    """Load an explicitly supplied, trusted local Python file."""
    path = Path(path).expanduser().resolve(strict=True)
    register = run_path(str(path)).get("register")
    if not callable(register):
        raise ValueError(f"解析插件必须提供 register(registry)：{path}")
    register(registry)
