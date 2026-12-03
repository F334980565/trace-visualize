import { panelRegistry } from './ci-panels.mjs';

const timeFormat = new Intl.DateTimeFormat('zh-HK', {
  timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
});
const typeInfo = {
  Pipeline: ['PL', '流水线'],
  Stage: ['ST', 'Stage'],
  Job: ['JB', 'Job'],
  ExtensionJob: ['EX', '扩展 Job'],
  Step: ['SP', 'Step'],
  ResourceRequest: ['RQ', '资源申请'],
  ResourcePool: ['RP', '资源池'],
  VirtualMachine: ['VM', '池化 VM'],
  CloudNode: ['VM', '云节点'],
  Runner: ['RN', 'Runner'],
  RunnerSet: ['RS', 'RunnerSet'],
  Cluster: ['CL', 'K8s 集群'],
  Pod: ['PD', 'Pod'],
  KubernetesNode: ['ND', 'K8s 节点'],
  Volume: ['VL', 'Volume'],
  PVC: ['PV', 'PVC'],
  Scheduler: ['SC', '调度器'],
};

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const ms = (instant) => instant == null ? Number.NaN : new Date(instant).getTime();
const iso = (instant) => new Date(instant).toISOString();
const clock = (instant) => Number.isFinite(ms(instant)) ? timeFormat.format(ms(instant)) : '—';
const milliseconds = (duration) => String(Math.floor(duration % 1000)).padStart(3, '0');
const elapsed = (duration, fractional = false) => {
  if (!Number.isFinite(duration)) return '—';
  const seconds = Math.max(0, Math.floor(duration / 1000));
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${mm}:${ss}${fractional ? `.${milliseconds(Math.max(0, duration))}` : ''}`;
};
const timeLabel = (offset, fractional) => `+${elapsed(offset, fractional)}`;
const clamp = (number, min, max) => Math.max(min, Math.min(max, number));
const isJob = type => type === 'Job' || type === 'ExtensionJob';
const minZoomSpan = 1000;
const runnerOccupancyPhase = 'job_start → job_end';

function intervalTimeLabel(start, end) {
  const showMilliseconds = start % 1000 !== 0 || end % 1000 !== 0;
  const format = (time) => showMilliseconds ? `${clock(time)}.${milliseconds(time)}` : clock(time);
  return `${format(start)}–${format(end)} · ${elapsed(end - start, showMilliseconds)}`;
}

function stateTone(state) {
  const key = String(state ?? '').toLowerCase();
  if (key === 'initial' || key === 'created') return 'initial';
  if (key === 'queued') return 'queued';
  if (key === 'unregistered') return 'inactive';
  if (/failed|error|rejected|expired|timeout|timedout|notready|unreachable|lost|unhealthy/.test(key)) return 'failure';
  if (/succeeded|passed|success|released|completed|finished/.test(key)) return 'success';
  if (/running|ready|available|connected|registered|online|leased|active|bound|busy/.test(key)) return 'running';
  if (/pending|queued|waiting|blocked|requested/.test(key)) return 'waiting';
  if (/applying|scheduling|allocating|allocated|assigned|prepar|creating|created|starting|terminating|releasing|initial|provision/.test(key)) return 'preparing';
  if (/deleted|skipped|cancel|offline|stopped|drained|cordoned/.test(key)) return 'inactive';
  return 'unknown';
}

function stateLabel(state, sourceState, sourcePhase) {
  return sourceState ?? sourcePhase ?? (state === 'Unknown' || !state ? '—' : state);
}

function badge(state, sourceState, sourcePhase) {
  return `<span class="state-badge ${stateTone(state)}">${escape(stateLabel(state, sourceState, sourcePhase))}</span>`;
}

function mark(type) {
  const [short, label] = typeInfo[type] ?? ['EN', type];
  return { short, label };
}

function typeMark(entity, relationship = '') {
  const { short, label } = mark(entity.entityType);
  return `<span class="typemark" aria-hidden="true">${short}</span><span class="track-names"><strong>${escape(entity.displayName)}</strong><small>${escape(relationship ? label + ' · ' + relationship : label)}</small></span>`;
}

function hasIssue(track) {
  return track.slices.some((slice) => stateTone(slice.state) === 'failure')
    || track.events.some((event) => event.severity === 'error' || event.severity === 'warning');
}

function sliceAt(track, time) {
  return track?.slices.find((slice, index, slices) => {
    const start = ms(slice.startAt);
    const end = ms(slice.endAt);
    return start <= time && (time < end || (time === end && index === slices.length - 1 && slice.open));
  });
}

function severity(event) {
  return { error: 2, warning: 1, info: 0 }[event?.severity] ?? 0;
}

function defaultFocus(timeline) {
  const important = timeline.tracks.flatMap((track) => track.events)
    .filter((event) => severity(event) > 0)
    .sort((left, right) => severity(right) - severity(left) || ms(left.timestamp) - ms(right.timestamp));
  const rootCause = important.find((event) => /failed.?scheduling/i.test([event.eventType, event.title].join(' ')));
  const event = rootCause ?? important[0];
  const fallbackTrack = timeline.tracks.find((track) => isJob(track.entity.entityType))
    ?? timeline.tracks[0];
  const suggested = fallbackTrack?.slices.find((slice) => slice.state === 'Running');
  return {
    selectedId: event?.entityId ?? fallbackTrack?.entity.entityId,
    selectedEventId: event?.eventId,
    playhead: ms(event?.timestamp ?? suggested?.startAt ?? timeline.startAt),
  };
}

async function fetchJson(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`请求返回 HTTP ${response.status}`);
  return response.json();
}

function sameOriginApi(path) {
  return typeof path === 'string' && /^\/api\/[a-z0-9_/:.-]+$/i.test(path) ? path : null;
}

function evidenceKindLabel(event) {
  const kind = event.evidenceKind ?? (event.rawLog ? 'raw_log' : event.rawRef?.startsWith('fixture://') ? 'fixture' : '');
  return ({
    raw_log: '原始日志',
    trace: '结构化 trace',
    snapshot: '平台状态快照',
    fixture: '模拟数据',
  })[kind] ?? '归档记录';
}

function rawLogLink(event, runId) {
  const log = event.rawLog;
  if (!log || !/^log-\d+$/.test(log.logId) || !Number.isSafeInteger(log.lineNumber) || log.lineNumber < 1) return '';
  const href = `/api/runs/${encodeURIComponent(runId)}/logs/${log.logId}?offset=${log.lineNumber - 1}&limit=1`;
  return `<a class="evidence-link" href="${escape(href)}" target="_blank" rel="noopener">查看原始日志第 ${log.lineNumber} 行</a>
    <div class="event-source">${escape(log.originalPath)}</div>`;
}

function recordReference(rawRef) {
  return rawRef ? `<details class="ref-line"><summary>原始记录引用</summary><code>${escape(rawRef)}</code></details>` : '';
}

function eventSummary(event, runId) {
  const evidence = sameOriginApi(event.evidenceUrl);
  const meta = [clock(event.timestamp), event.sourceSystem, evidenceKindLabel(event)].filter(Boolean).join(' · ');
  const received = Number.isFinite(ms(event.ingestedAt))
    ? `<div class="event-source">平台接收 · ${clock(event.ingestedAt)}</div>` : '';
  return `<article class="event-focus ${severity(event) === 2 ? 'error' : severity(event) === 1 ? 'warning' : ''}">
    <h4>${escape(event.title ?? event.eventType)}</h4>
    ${event.detail ? `<p>${escape(event.detail)}</p>` : ''}
    <div class="event-source">${escape(meta)}</div>
    ${received}
    ${rawLogLink(event, runId)}
    ${evidence ? `<a class="evidence-link" href="${escape(evidence)}" target="_blank" rel="noopener">查看原始事件 JSON</a>` : ''}
    ${recordReference(event.rawRef)}
  </article>`;
}

function eventListMarkup(events, activeId, showSource = false) {
  return `<div class="event-list">${events.map(event => {
    const title = event.title ?? event.eventType;
    const tone = severity(event) === 2 ? 'error' : severity(event) === 1 ? 'warning' : '';
    return `<button class="event-entry ${tone}" type="button" data-event="${escape(event.eventId)}" data-entity="${escape(event.entityId)}" aria-pressed="${activeId === event.eventId}" title="${escape(title)}"><span class="event-pip" aria-hidden="true"></span><span>${escape(title)}</span><time datetime="${escape(event.timestamp)}">${clock(event.timestamp)}</time>${showSource ? `<small class="marker-event-source">${escape(evidenceKindLabel(event))}</small>` : ''}</button>`;
  }).join('')}</div>`;
}

function detailsSection(label, content) {
  return `<section class="details-section"><h3 class="detail-section-label">${escape(label)}</h3>${content}</section>`;
}

function relationTimeLabel({ validFrom, validTo }) {
  return `${validFrom ? clock(validFrom) : '起点未记录'} – ${validTo ? clock(validTo) : '结束未记录'}`;
}

function dependencyRelationPanel({ screen, dependencyFocus, entity }) {
  if (screen !== 'timeline' || !dependencyFocus) return '';
  const { relations, entityNames } = dependencyFocus;
  const selectedId = entity?.entityId;
  const related = ({ fromEntityId, toEntityId }) => fromEntityId === selectedId || toEntityId === selectedId;
  const rows = [...relations].sort((left, right) => Number(related(right)) - Number(related(left))).map(relation => {
    const { fromEntityId, toEntityId, relationType, validFrom, validTo, rawRef } = relation;
    const entityButton = id => `<button type="button" data-entity="${escape(id)}" title="${escape(entityNames.get(id) ?? id)}">${escape(entityNames.get(id) ?? id)}</button>`;
    const label = relationTimeLabel(relation);
    const anchor = ms(validFrom);
    const time = Number.isFinite(anchor)
      ? `<button class="relation-validity" type="button" data-entity="${escape(toEntityId)}" data-time="${anchor}" title="${escape([validFrom, validTo, rawRef].filter(Boolean).join(' · '))}">${escape(label)}</button>`
      : `<span class="relation-validity">${escape(label)}</span>`;
    return `<div class="relation-row">${entityButton(fromEntityId)}<span class="relation-kind">${escape(relationType)} →</span>${entityButton(toEntityId)}${time}</div>`;
  }).join('');
  return `<section class="relations-list" aria-label="依赖关系有效时间"><h3>依赖关系有效时间 · ${relations.length} 条</h3>${rows || '<p class="quiet-message">没有已归档的依赖关系。</p>'}</section>`;
}

export function installDefaultPanels(panels) {
  panels.register({ id: 'dependency-focus', slot: 'right', order: 10, render({ entity, dependencyFocus }) {
    if (!isJob(entity?.entityType) || dependencyFocus?.entityId === entity.entityId) return '';
    return '<button type="button" class="control detail-action dependency-action" data-action="focus-dependencies">查看依赖时序</button>';
  } });
  panels.register({ id: 'current-state', slot: 'right', order: 20, render({ screen, entity, track, slice }) {
    if (!track) return '';
    const runnerNote = entity.entityType === 'Runner' &&
      !track.slices.some(item => item.state !== 'Unknown' && item.sourcePhase !== runnerOccupancyPhase)
      ? '<p class="quiet-message">归档只有离散事件或 Job 占用记录时，Runner 的状态区间留空。</p>' : '';
    const picker = screen === 'timeline' && track.slices.length ? `<div class="slice-zoom">
      <label class="control-with-select"><span>状态区间</span><select data-slice-zoom>${track.slices.map((item, index) => {
        const label = stateLabel(item.state, item.sourceState, item.sourcePhase);
        const times = intervalTimeLabel(ms(item.startAt), ms(item.endAt));
        return `<option value="${index}"${item === slice ? ' selected' : ''}>${escape(`${label} · ${times}`)}</option>`;
      }).join('')}</select></label>
      <button type="button" class="control" data-action="zoom-slice">放大此区间</button>
    </div>` : '';
    const reason = slice?.reason ? `<p class="quiet-message">${escape(slice.reason)}</p>` : '';
    const evidence = reason + recordReference(slice?.rawRef);
    return picker + runnerNote + (evidence ? detailsSection('状态证据', evidence) : '');
  } });
  panels.register({ id: 'event-evidence', slot: 'right', order: 30, render({ run, event, activeEventId, markerEvents }) {
    if (!event) return '';
    const markerList = markerEvents.length > 1
      ? `<div class="marker-events"><p class="detail-section-label">此标记聚合 ${markerEvents.length} 条事件</p>${eventListMarkup(markerEvents, activeEventId, true)}</div>` : '';
    return detailsSection('事件证据', markerList + eventSummary(event, run.runId));
  } });
  panels.register({ id: 'event-list', slot: 'right', order: 40, render({ entity, events, activeEventId }) {
    if (!entity) return '';
    return detailsSection(`事件（${events.length}）`, events.length ? eventListMarkup(events, activeEventId) : '<p class="quiet-message">此实体暂无离散事件。</p>');
  } });
  panels.register({ id: 'entity-attributes', slot: 'right', order: 50, render({ entity }) {
    const descriptions = Object.entries(entity?.attributes ?? {}).map(([key, value]) =>
      `<dt>${escape(key)}</dt><dd>${escape(typeof value === 'object' ? JSON.stringify(value) : value)}</dd>`);
    return descriptions.length ? detailsSection('资源属性', `<dl class="entity-attributes">${descriptions.join('')}</dl>`) : '';
  } });
  panels.register({ id: 'entity-actions', slot: 'right', order: 60, render({ run, screen, entity }) {
    if (!entity) return '';
    return (run.kind === 'archive' ? '<button type="button" class="control detail-action" data-log-open>查看此实体的归档日志</button>' : '') +
      `<button type="button" class="control detail-action" data-action="related-view">${screen === 'timeline' ? '在依赖拓扑中查看' : '定位到状态时序'}</button>`;
  } });
  panels.register({ id: 'dependency-relations', slot: 'bottom', order: 10, render: dependencyRelationPanel });
}

installDefaultPanels(panelRegistry);

export function mountConsole(root, request = fetchJson, { panels = panelRegistry } = {}) {
  const ui = Object.fromEntries([...root.querySelectorAll('[data-ci]')].map((element) => [element.dataset.ci, element]));
  const view = {
    screen: 'timeline', filter: 'all', topologyMode: 'moment', run: null, timeline: null,
    selectedId: null, selectedEventId: null, playhead: 0, from: 0, to: 0,
    markerEventIds: [], dependencyFocus: null, pendingDependency: null, dependencyError: '',
  };
  const eventsByEntity = new Map();
  const topologyCache = new Map();
  const logPageSize = 120;
  const logView = {items: [], offset: 0, next: null, sequence: 0};
  let loadSequence = 0;
  let dependencySequence = 0;
  let graphSequence = 0;
  let graphSchedule;
  let axisDrag;
  let zoomFrame;
  let bottomMarkup = '';

  const api = (path = '') => `/api/runs/${encodeURIComponent(view.run.runId)}${path}`;
  const selectedTrack = () => view.timeline?.tracks.find((track) => track.entity.entityId === view.selectedId);
  const getBounds = () => [ms(view.timeline.startAt), ms(view.timeline.endAt)];
  const timing = () => ({
    from: view.from, to: view.to, playhead: view.playhead,
    percent: (time) => 100 * (time - view.from) / (view.to - view.from),
  });

  function panelContext() {
    const track = selectedTrack();
    const entity = track?.entity;
    const eventsById = new Map(track?.events.map(event => [event.eventId, event]));
    for (const event of eventsByEntity.get(entity?.entityId) ?? []) eventsById.set(event.eventId, event);
    const events = [...eventsById.values()].sort((left, right) => ms(left.timestamp) - ms(right.timestamp));
    const activeEvent = events.find(event => event.eventId === view.selectedEventId);
    const earlierIssue = events.findLast(event => severity(event) > 0 && ms(event.timestamp) <= view.playhead);
    return {
      run: view.run, screen: view.screen, entity, track, events,
      slice: sliceAt(track, view.playhead), event: activeEvent ?? earlierIssue,
      activeEventId: view.selectedEventId, markerEvents: events.filter(event => view.markerEventIds.includes(event.eventId)),
      playhead: view.playhead, window: { from: view.from, to: view.to },
      dependencyFocus: view.dependencyFocus, escape, clock,
      actions: { selectEntity, selectEvent, setPlayhead, openLogs },
    };
  }

  function renderBottomPanels() {
    if (!view.run) return;
    const markup = panels.render('bottom', panelContext());
    if (bottomMarkup !== markup) {
      ui['bottom-panels'].innerHTML = markup;
      bottomMarkup = markup;
    }
  }

  function showError(error) {
    ui.error.hidden = false;
    ui.error.textContent = `读取运行数据失败。${error.message}`;
  }
  function clearError() {
    ui.error.hidden = true;
  }

  function renderRun() {
    const { run, timeline } = view;
    ui.breadcrumb.textContent = run.pipelineName;
    ui['run-title'].textContent = run.pipelineName;
    ui['run-status'].innerHTML = badge(run.status, run.sourceStatus);
    ui['run-meta'].innerHTML = [run.runId, run.repository, run.branch, run.commitSha?.slice(0, 7), dateFormat.format(ms(run.startAt))]
      .filter(Boolean).map((part) => `<span>${escape(part)}</span>`).join('');
    ui['run-description'].textContent = run.description ?? '';
    ui['data-origin'].textContent = run.kind === 'archive' ? '真实归档' : '模拟数据';
    ui['archive-logs'].hidden = run.kind !== 'archive';
    const jobs = timeline.tracks.filter(({ entity }) => isJob(entity.entityType));
    const resources = timeline.tracks.filter(({ entity }) =>
      !isJob(entity.entityType) && !['Pipeline', 'Stage', 'Step'].includes(entity.entityType)).length;
    ui.metrics.innerHTML = [
      ['流水线耗时', elapsed(ms(run.finishedAt ?? run.endAt) - ms(run.startAt))],
      ['Job 数', jobs.length], ['关联资源', resources],
    ].map(([label, value]) => `<div class="metric"><span>${label}</span><strong>${value}</strong></div>`).join('');
    for (const input of [ui['time-range'], ui['topology-range']]) {
      input.disabled = false;
      input.max = (ms(timeline.endAt) - ms(timeline.startAt)) / 1000;
    }
  }

  function renderTime() {
    if (!view.timeline) return;
    const [start] = getBounds();
    const seconds = (view.playhead - start) / 1000;
    const label = `${clock(view.playhead)} · ${timeLabel(view.playhead - start)}`;
    for (const [input, output] of [[ui['time-range'], ui['time-readout']], [ui['topology-range'], ui['topology-readout']]]) {
      input.value = seconds;
      input.setAttribute('aria-valuetext', label);
      output.textContent = label;
    }
    ui['topology-time-control'].hidden = view.topologyMode === 'all';
    ui['topology-time'].textContent = view.topologyMode === 'all' ? '全程记录（含已结束关系）' : `${clock(view.playhead)} 的关系快照`;
  }

  function renderTimeline() {
    if (!view.timeline) return;
    const scrollTop = ui.timeline.scrollTop;
    const scrollLeft = ui.timeline.scrollLeft;
    const { markup, legend } = timelineMarkup(view.timeline, timing(), view.filter, view.selectedId, view.selectedEventId, view.dependencyFocus);
    ui.timeline.innerHTML = markup;
    ui.legend.innerHTML = legend;
    ui.timeline.scrollTop = scrollTop;
    ui.timeline.scrollLeft = scrollLeft;
    const [start, end] = getBounds();
    const fullWidth = end - start;
    const minWidth = Math.min(minZoomSpan, fullWidth);
    const width = view.to - view.from;
    const slider = ui['zoom-slider'];
    slider.disabled = fullWidth <= minWidth;
    slider.value = slider.disabled ? 0 : Math.round(Number(slider.max) *
      Math.log(fullWidth / width) / Math.log(fullWidth / minWidth));
    ui['zoom-fit'].disabled = width >= fullWidth;
    const spanLabel = `可见 ${elapsed(width, width < 10000 && width % 1000 !== 0)}`;
    slider.setAttribute('aria-valuetext', spanLabel);
    if (ui['zoom-readout'].textContent !== spanLabel) ui['zoom-readout'].textContent = spanLabel;
    renderBottomPanels();
  }

  function renderDetails() {
    const context = panelContext();
    const { track, entity, slice } = context;
    if (!track) {
      const extensions = panels.render('right', context);
      ui.details.innerHTML = extensions ? `<div class="details-body">${extensions}</div>` :
        '<div class="empty-message">选择轨道或节点查看详情</div>';
      return;
    }
    const timeInfo = slice ? `${intervalTimeLabel(ms(slice.startAt), ms(slice.endAt))}${slice.open ? ' · 窗口截止' : ''}` : '此刻没有已采集的状态';
    ui.details.innerHTML = `<div class="details-head">
      <p class="details-kicker">实体详情 · ${escape(mark(entity.entityType).label)}</p>
      <div class="details-title"><h2>${escape(entity.displayName)}</h2>${badge(slice?.state, slice?.sourceState, slice?.sourcePhase)}</div>
      <p class="details-sub">${escape(entity.sourceSystem)} · ${timeInfo}</p>
    </div><div class="details-body">${panels.render('right', context)}</div>`;
  }

  function logMessage(text) {
    ui['log-content'].textContent = text;
    ui['log-range'].textContent = '';
    ui['log-prev'].disabled = true;
    ui['log-next'].disabled = true;
  }

  async function loadLogPage(offset = 0) {
    const selected = ui['log-stream'].value;
    const seq = ++logView.sequence;
    if (!selected) {
      logMessage('当前筛选没有日志。');
      return;
    }
    logMessage('正在读取日志…');
    try {
      const page = await request(api(`/logs/${encodeURIComponent(selected)}?offset=${offset}&limit=${logPageSize}`));
      if (seq !== logView.sequence) return;
      logView.offset = page.offset;
      logView.next = page.nextOffset;
      ui['log-content'].textContent = page.lines.length ? page.lines
        .map((line, index) => `${String(page.offset + index + 1).padStart(5)}  ${line}`).join('\n') : '归档文件没有内容。';
      ui['log-content'].scrollTop = 0;
      const span = page.lines.length ? `${page.offset + 1}–${page.offset + page.lines.length} / ${page.log.lineCount} 行` : '0 行';
      ui['log-range'].textContent = `${span} · ${page.log.originalPath}`;
      ui['log-prev'].disabled = page.offset === 0;
      ui['log-next'].disabled = page.nextOffset === null;
    } catch (error) {
      if (seq === logView.sequence) logMessage(`无法读取日志。${error.message}`);
    }
  }

  function renderLogChoices() {
    const source = ui['log-source'].value;
    const filtered = logView.items.filter(item => source === 'all' || source === item.source);
    ui['log-stream'].replaceChildren(...filtered.map(item => new Option(
      `${item.title} · ${item.lineCount} 行${item.empty ? ' · 无可用内容' : ''}`, item.logId)));
    ui['log-stream'].disabled = filtered.length === 0;
    void loadLogPage();
  }

  async function openLogs(entity = null) {
    const seq = ++logView.sequence;
    ui['log-scope'].textContent = entity ? entity.displayName : `${view.run.pipelineName} · 运行全程`;
    ui['log-source'].value = 'all';
    ui['log-all'].hidden = !entity;
    ui['log-stream'].replaceChildren();
    ui['log-stream'].disabled = true;
    logMessage('正在读取归档日志目录…');
    if (!ui['log-dialog'].open) ui['log-dialog'].showModal();
    try {
      const query = entity ? `?entityId=${encodeURIComponent(entity.entityId)}` : '';
      const { logs } = await request(api('/logs' + query));
      if (seq !== logView.sequence) return;
      logView.items = logs;
      renderLogChoices();
    } catch (error) {
      if (seq === logView.sequence) logMessage(`无法读取归档日志目录。${error.message}`);
    }
  }

  ui['archive-logs'].addEventListener('click', () => void openLogs());
  ui.details.addEventListener('click', event => {
    if (event.target.closest('[data-log-open]')) void openLogs(selectedTrack()?.entity);
  });
  ui['log-all'].addEventListener('click', () => void openLogs());
  ui['log-source'].addEventListener('change', renderLogChoices);
  ui['log-stream'].addEventListener('change', () => void loadLogPage());
  ui['log-prev'].addEventListener('click', () => void loadLogPage(Math.max(0, logView.offset - logPageSize)));
  ui['log-next'].addEventListener('click', () => {
    if (logView.next !== null) void loadLogPage(logView.next);
  });
  ui['log-dialog'].addEventListener('close', () => { logView.sequence++; });

  async function hydrateEvents() {
    const entityId = view.selectedId;
    if (!view.run || !entityId || eventsByEntity.has(entityId)) return;
    const generation = loadSequence;
    const runId = view.run.runId;
    try {
      const response = await request(api(`/events?entityId=${encodeURIComponent(entityId)}`));
      if (generation !== loadSequence || runId !== view.run.runId) return;
      eventsByEntity.set(entityId, response.events);
    } catch {
      // The timeline projection already includes the events for this entity.
    }
  }

  function drawGraph(graph) {
    const box = ui.topology.querySelector('.topology-scroll');
    const table = ui.topology.querySelector('.relations-list');
    const focused = root.ownerDocument.activeElement;
    const focusedEntity = ui.topology.contains(focused) ? focused.dataset.entity : null;
    const focusInTable = !!focused?.closest('.relations-list');
    ui.topology.innerHTML = topologyMarkup(graph, view.timeline, view.playhead, view.selectedId);
    const nextBox = ui.topology.querySelector('.topology-scroll');
    const nextTable = ui.topology.querySelector('.relations-list');
    if (box && nextBox) {
      nextBox.scrollTop = box.scrollTop;
      nextBox.scrollLeft = box.scrollLeft;
    }
    if (table && nextTable) nextTable.scrollTop = table.scrollTop;
    if (focusedEntity) {
      const area = focusInTable ? nextTable : nextBox;
      const button = [...area?.querySelectorAll('button[data-entity]') ?? []].find((item) => item.dataset.entity === focusedEntity);
      button?.focus({ preventScroll: true });
    }
  }

  async function renderTopology() {
    if (!view.run || view.screen !== 'topology') return;
    const at = view.topologyMode === 'all' ? '' : `?at=${encodeURIComponent(iso(view.playhead))}`;
    const seq = ++graphSequence;
    const runSequence = loadSequence;
    const runId = view.run.runId;
    ui.topology.setAttribute('aria-busy', 'true');
    try {
      const graph = topologyCache.get(at) ?? await request(api(`/topology${at}`));
      if (runSequence !== loadSequence || seq !== graphSequence || runId !== view.run.runId || view.screen !== 'topology') return;
      if (topologyCache.size > 60) topologyCache.clear();
      topologyCache.set(at, graph);
      drawGraph(graph);
    } catch (error) {
      if (runSequence !== loadSequence || seq !== graphSequence || runId !== view.run.runId) return;
      ui.topology.innerHTML = `<div class="empty-message" role="alert">无法读取关系。${escape(error.message)}</div>`;
    } finally {
      if (seq === graphSequence) ui.topology.setAttribute('aria-busy', 'false');
    }
  }

  function queueTopology() {
    clearTimeout(graphSchedule);
    if (view.screen === 'topology') {
      ++graphSequence;
      graphSchedule = setTimeout(renderTopology, 100);
    }
  }

  function renderSelection() {
    renderTimeline();
    renderTime();
    renderDetails();
    queueTopology();
    void hydrateEvents();
  }

  function renderDependencyFocus() {
    const { dependencyFocus, pendingDependency, dependencyError } = view;
    const label = pendingDependency ? `正在读取 ${pendingDependency.displayName} 的依赖时序…` : '';
    const summary = dependencyFocus
      ? `依赖时序 · ${dependencyFocus.root.displayName} · ${dependencyFocus.entityIds.size} 条轨道 · ${dependencyFocus.relations.length} 条关系` : '';
    ui['dependency-focus'].hidden = !(summary || label || dependencyError);
    const message = [label || summary, dependencyError].filter(Boolean).join(' · ');
    if (ui['dependency-status'].textContent !== message) ui['dependency-status'].textContent = message;
    ui.filter.disabled = !!dependencyFocus;
  }

  async function focusDependencies() {
    const entity = selectedTrack()?.entity;
    if (!isJob(entity?.entityType)) return;
    const sequence = ++dependencySequence;
    const run = view.run;
    view.pendingDependency = entity;
    view.dependencyError = '';
    renderDependencyFocus();
    try {
      const query = `?entityId=${encodeURIComponent(entity.entityId)}`;
      const { entities, relations } = await request(api('/dependencies' + query));
      if (sequence !== dependencySequence || run !== view.run) return;
      view.pendingDependency = null;
      const entityNames = new Map(entities.map(item => [item.entityId, item.displayName]));
      const byEntity = new Map(entities.map(item => [item.entityId, []]));
      for (const relation of relations) {
        byEntity.get(relation.fromEntityId)?.push(relation);
        byEntity.get(relation.toEntityId)?.push(relation);
      }
      view.dependencyFocus = {
        entityId: entity.entityId, root: entity, relations, entityNames, byEntity,
        entityIds: new Set(entityNames.keys()),
      };
      if (!view.dependencyFocus.entityIds.has(view.selectedId)) {
        view.selectedId = entity.entityId;
        view.selectedEventId = null;
        view.markerEventIds = [];
      }
      switchView('timeline');
      ui.timeline.scrollTop = 0;
      renderDependencyFocus();
      renderSelection();
      focusTimelineRow();
    } catch (error) {
      if (sequence !== dependencySequence || run !== view.run) return;
      view.pendingDependency = null;
      view.dependencyError = `无法读取依赖时序。${error.message}`;
      renderDependencyFocus();
      if (view.screen !== 'timeline') showError(error);
    }
  }

  function exitDependencyFocus() {
    ++dependencySequence;
    view.pendingDependency = null;
    view.dependencyFocus = null;
    view.dependencyError = '';
    renderDependencyFocus();
    renderSelection();
  }

  function loadWindow(from, to) {
    view.from = from;
    view.to = to;
  }

  function revealTime(time) {
    if (time >= view.from && time <= view.to) return;
    const [start, end] = getBounds();
    const width = view.to - view.from;
    const left = clamp(time - width / 2, start, end - width);
    loadWindow(left, left + width);
  }

  function setPlayhead(time, eventId) {
    if (!view.timeline) return;
    const [start, end] = getBounds();
    view.playhead = clamp(time, start, end);
    if (eventId !== undefined) {
      view.selectedEventId = eventId;
      if (!view.markerEventIds.includes(eventId)) view.markerEventIds = [];
    }
    revealTime(view.playhead);
    renderSelection();
  }

  function updateZoomWindow(anchor, requestedWidth, fraction = 0.5) {
    if (!view.timeline) return;
    const [start, end] = getBounds();
    const width = clamp(Math.round(requestedWidth), Math.min(minZoomSpan, end - start), end - start);
    const left = clamp(Math.round(anchor - width * fraction), start, end - width);
    loadWindow(left, left + width);
  }

  function applySliderZoom() {
    zoomFrame = undefined;
    if (!view.timeline) return;
    const [start, end] = getBounds();
    const fullWidth = end - start;
    const minWidth = Math.min(minZoomSpan, fullWidth);
    const slider = ui['zoom-slider'];
    const position = slider.valueAsNumber / Number(slider.max);
    const requestedWidth = fullWidth * (minWidth / fullWidth) ** position;
    const width = view.to - view.from;
    const fraction = (view.playhead - view.from) / width;
    const anchor = fraction >= 0 && fraction <= 1 ? fraction : 0.5;
    updateZoomWindow(view.from + width * anchor, requestedWidth, anchor);
    renderTimeline();
  }

  function zoomToSlice(index) {
    const slice = selectedTrack()?.slices[index];
    if (!slice) return;
    const start = ms(slice.startAt);
    const end = ms(slice.endAt);
    const center = Math.floor((start + end) / 2);
    updateZoomWindow(center, (end - start) * 1.3);
    setPlayhead(center, null);
    ui.details.querySelector('[data-action="zoom-slice"]')?.focus({ preventScroll: true });
  }

  function selectEntity(id) {
    if (view.selectedId === id) return;
    view.selectedId = id;
    view.selectedEventId = null;
    view.markerEventIds = [];
    renderSelection();
  }

  function selectEvent(id, entityId, markerIds) {
    const track = view.timeline?.tracks.find(({ entity }) => entity.entityId === entityId);
    const event = eventsByEntity.get(entityId)?.find(item => item.eventId === id) ??
      track?.events.find(item => item.eventId === id);
    if (!event) return;
    if (markerIds) view.markerEventIds = markerIds;
    view.selectedId = event.entityId;
    setPlayhead(ms(event.timestamp), event.eventId);
  }

  function switchView(screen) {
    view.screen = screen;
    for (const tab of root.querySelectorAll('[data-view]')) {
      const active = tab.dataset.view === screen;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active);
      tab.tabIndex = active ? 0 : -1;
      const panel = root.querySelector(`#${tab.getAttribute('aria-controls')}`);
      panel.hidden = !active;
    }
    renderTime();
    renderDetails();
    renderBottomPanels();
    if (screen === 'topology') void renderTopology();
  }

  function focusTimelineRow() {
    const match = [...ui.timeline.querySelectorAll('.track-label')].find((button) => button.dataset.entity === view.selectedId);
    if (!match) return;
    match.focus({ preventScroll: true });
    const row = match.closest('.track-row');
    const rowTop = row.getBoundingClientRect().top - ui.timeline.getBoundingClientRect().top + ui.timeline.scrollTop;
    const axisHeight = ui.timeline.querySelector('.time-axis')?.offsetHeight ?? 0;
    if (rowTop < ui.timeline.scrollTop + axisHeight || rowTop + row.offsetHeight > ui.timeline.scrollTop + ui.timeline.clientHeight) {
      ui.timeline.scrollTop = Math.max(0, rowTop - axisHeight);
    }
  }

  async function loadRun(runId) {
    const current = ++loadSequence;
    ++dependencySequence;
    view.pendingDependency = null;
    view.dependencyError = '';
    renderDependencyFocus();
    ++graphSequence;
    clearTimeout(graphSchedule);
    clearError();
    ui.topology.innerHTML = '<div class="empty-message">正在读取关系…</div>';
    try {
      const path = `/api/runs/${encodeURIComponent(runId)}`;
      const [{ run }, timeline] = await Promise.all([request(path), request(`${path}/timeline`)]);
      if (current !== loadSequence) return;
      view.run = run;
      view.timeline = timeline;
      view.filter = 'all';
      view.dependencyFocus = null;
      view.markerEventIds = [];
      eventsByEntity.clear();
      topologyCache.clear();
      ui.filter.value = 'all';
      Object.assign(view, defaultFocus(timeline));
      loadWindow(...getBounds());
      ui.timeline.scrollTop = 0;
      ui.timeline.scrollLeft = 0;
      renderRun();
      renderDependencyFocus();
      renderSelection();
    } catch (error) {
      if (current === loadSequence) {
        if (view.run) ui['run-select'].value = view.run.runId;
        showError(error);
        void renderTopology();
      }
    }
  }

  root.addEventListener('click', (click) => {
    if (click.target.closest('[data-ci-panel]')) {
      panels.dispatch(click, panelContext());
      if (click.defaultPrevented) return;
    }
    const button = click.target.closest('button');
    const data = button?.dataset;
    if (data?.view) {
      switchView(data.view);
    } else if (data?.event) {
      const markerIds = data.markerEvents ? JSON.parse(data.markerEvents) : undefined;
      selectEvent(data.event, data.entity, markerIds);
    } else if (data?.entity && data.time) {
      view.selectedId = data.entity;
      setPlayhead(Number(data.time), null);
    } else if (data?.entity) {
      selectEntity(data.entity);
    } else if (data?.action === 'focus-dependencies') {
      void focusDependencies();
    } else if (data?.action === 'exit-dependencies') {
      exitDependencyFocus();
      ui.filter.focus({ preventScroll: true });
    } else if (data?.action === 'related-view') {
      const target = view.screen === 'timeline' ? 'topology' : 'timeline';
      if (target === 'timeline' && view.dependencyFocus && !view.dependencyFocus.entityIds.has(view.selectedId)) {
        exitDependencyFocus();
      }
      if (target === 'timeline' && view.filter !== 'all') {
        view.filter = 'all';
        ui.filter.value = 'all';
        renderTimeline();
      }
      switchView(target);
      if (target === 'timeline') focusTimelineRow();
    } else if (data?.action === 'zoom-slice') {
      zoomToSlice(Number(ui.details.querySelector('[data-slice-zoom]').value));
    } else if (data?.action === 'fit' && view.timeline) {
      const [start, end] = getBounds();
      updateZoomWindow(start, end - start, 0);
      renderTimeline();
    } else {
      const chart = click.target.closest('.track-chart');
      if (!chart) return;
      const rect = chart.getBoundingClientRect();
      const fraction = clamp((click.clientX - rect.left) / rect.width, 0, 1);
      view.selectedId = chart.dataset.chartEntity;
      setPlayhead(Math.round(view.from + (view.to - view.from) * fraction), null);
    }
    if (data?.entity) {
      const sourcePanel = button.closest('[data-ci-panel]')?.dataset.ciPanel;
      const focusTarget = [...root.querySelectorAll('button[data-entity]')].find((candidate) =>
        candidate.classList[0] === button.classList[0]
        && candidate.dataset.entity === data.entity
        && candidate.dataset.event === data.event
        && candidate.dataset.time === data.time
        && candidate.closest('[data-ci-panel]')?.dataset.ciPanel === sourcePanel
        && candidate.getClientRects().length);
      focusTarget?.focus({ preventScroll: true });
    }
  });
  for (const type of ['change', 'input', 'keydown']) {
    root.addEventListener(type, event => {
      if (event.target.closest('[data-ci-panel]')) panels.dispatch(event, panelContext());
    });
  }

  function axisFraction(event) {
    const { left, width } = axisDrag.axis.getBoundingClientRect();
    return clamp((event.clientX - left) / width, 0, 1);
  }

  ui.timeline.addEventListener('pointerdown', (event) => {
    const axis = event.target.closest('.axis-content');
    if (!axis || !event.isPrimary || event.button !== 0) return;
    axisDrag = { axis, pointerId: event.pointerId, selection: axis.querySelector('.axis-selection') };
    axisDrag.from = axisFraction(event);
    ui.timeline.setPointerCapture(event.pointerId);
  });
  ui.timeline.addEventListener('pointermove', (event) => {
    if (event.pointerId !== axisDrag?.pointerId) return;
    const to = axisFraction(event);
    const { from, selection } = axisDrag;
    selection.hidden = false;
    selection.style.left = `${Math.min(from, to) * 100}%`;
    selection.style.width = `${Math.abs(to - from) * 100}%`;
  });
  function finishAxisDrag(event) {
    if (event.pointerId !== axisDrag?.pointerId) return;
    const to = axisFraction(event);
    const { from, axis, selection } = axisDrag;
    axisDrag = null;
    selection.hidden = true;
    if (event.type !== 'pointerup' || Math.abs(to - from) * axis.clientWidth < 6) return;
    const width = view.to - view.from;
    updateZoomWindow(view.from + width * (from + to) / 2, width * Math.abs(to - from));
    renderTimeline();
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    ui.timeline.addEventListener(type, finishAxisDrag);
  }

  root.querySelector('[role="tablist"]').addEventListener('keydown', (key) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key.key)) return;
    key.preventDefault();
    const screen = key.key === 'Home' ? 'timeline' : key.key === 'End' ? 'topology' : view.screen === 'timeline' ? 'topology' : 'timeline';
    switchView(screen);
    root.querySelector(`[data-view="${screen}"]`).focus();
  });
  ui['run-select'].addEventListener('change', (event) => void loadRun(event.target.value));
  ui['zoom-slider'].addEventListener('input', () => {
    if (zoomFrame === undefined) zoomFrame = requestAnimationFrame(applySliderZoom);
  });
  ui.filter.addEventListener('change', (event) => {
    view.filter = event.target.value;
    ui.timeline.scrollTop = 0;
    renderTimeline();
  });
  ui['topology-mode'].addEventListener('change', (event) => {
    view.topologyMode = event.target.value;
    renderTime();
    void renderTopology();
  });
  for (const input of [ui['time-range'], ui['topology-range']]) {
    input.addEventListener('input', () => {
      if (view.timeline) setPlayhead(ms(view.timeline.startAt) + Math.round(Number(input.value) * 1000), null);
    });
  }

  async function start() {
    try {
      const { runs } = await request('/api/runs');
      if (!runs.length) {
        ui.timeline.innerHTML = '<div class="empty-message">暂无可显示的流水线运行。</div>';
        return;
      }
      ui['run-select'].innerHTML = runs.map((run) =>
        `<option value="${escape(run.runId)}">${escape(run.kind === 'archive' ? run.pipelineName + ' · ' + run.runId.slice(17, 25) : run.runId)} · ${escape(run.sourceStatus ?? run.status)}</option>`).join('');
      ui['run-select'].disabled = false;
      const requested = new URLSearchParams(location.search).get('run');
      const selected = runs.find(run => run.runId === requested) ?? runs[0];
      ui['run-select'].value = selected.runId;
      await loadRun(selected.runId);
    } catch (error) {
      ui.timeline.innerHTML = '<div class="empty-message">运行列表暂时不可用。</div>';
      showError(error);
    }
  }
  return start();
}

const stateOrder = ['Initial', 'Created', 'Applying', 'Scheduling', 'Queued', 'Pending',
  'Waiting', 'Assigned', 'Running', 'Cancelling', 'Succeeded', 'Failed', 'Cancelled', 'Skipped', 'Unselected', 'TimedOut'];

function stateLegend(groups, scale) {
  const labels = new Map();
  let eventsInView = false;
  let phasesInView = false;
  let runnerOccupancyInView = false;
  let heartbeatLossInView = false;
  for (const { tracks } of Object.values(groups)) {
    for (const { slices, events } of tracks) {
      for (const event of events) {
        if (event.marker === false || ms(event.timestamp) < scale.from || ms(event.timestamp) > scale.to) continue;
        if (event.eventType === 'heartbeat_lost') heartbeatLossInView = true;
        else eventsInView = true;
      }
      for (const slice of slices) {
        if (ms(slice.endAt) <= scale.from || ms(slice.startAt) >= scale.to) continue;
        if (slice.sourcePhase === runnerOccupancyPhase) {
          runnerOccupancyInView = true;
          continue;
        } else if (slice.sourcePhase) {
          phasesInView = true;
          continue;
        }
        const label = stateLabel(slice.state, slice.sourceState);
        if (label !== '—') labels.set(label, slice.state);
      }
    }
  }
  const order = state => stateOrder.includes(state) ? stateOrder.indexOf(state) : stateOrder.length;
  const states = [...labels].sort(([labelA, a], [labelB, b]) => order(a) - order(b) || labelA.localeCompare(labelB));
  return states.map(([label, state]) =>
    `<span class="legend-state"><i class="legend-swatch ${stateTone(state)}" aria-hidden="true"></i>${escape(label)}</span>`).join('') +
    (phasesInView ? '<span><i class="legend-swatch source-phase unknown" aria-hidden="true"></i>时间字段区间</span>' : '') +
    (runnerOccupancyInView ? '<span><i class="legend-swatch source-phase running" aria-hidden="true"></i>Runner 占用</span>' : '') +
    (heartbeatLossInView ? '<span class="legend-state"><i class="legend-dot warning" aria-hidden="true"></i>heartbeat_lost</span>' : '') +
    (eventsInView ? '<span><i class="legend-dot" aria-hidden="true"></i>事件</span>' : '');
}

function timelineMarkup(timeline, scale, filter, selectedId, selectedEventId, dependencyFocus) {
  const actualStart = ms(timeline.startAt);
  const fractionalTicks = scale.to - scale.from < 10000;
  const tickCount = fractionalTicks ? 3 : 5;
  const ticks = Array.from({ length: tickCount + 1 }, (_, index) => ({
    position: 100 * index / tickCount,
    offset: scale.from + (scale.to - scale.from) * index / tickCount - actualStart,
  }));
  const grid = ticks.map(({ position }) => `<i class="grid-tick" style="left:${position}%" aria-hidden="true"></i>`).join('');
  const cursor = scale.playhead >= scale.from && scale.playhead <= scale.to
    ? `<i class="time-cursor" style="left:${scale.percent(scale.playhead)}%" aria-hidden="true"></i>` : '';
  const axis = `<div class="time-axis"><div class="axis-label">执行实体</div><div class="axis-content">
    ${ticks.map(({ position, offset }) => `<span class="tick" style="left:${position}%">${timeLabel(offset, fractionalTicks)}</span>`).join('')}
    ${cursor}<i class="axis-selection" aria-hidden="true" hidden></i>
  </div></div>`;
  const groups = {
    pipeline: { title: 'Pipeline', tracks: [] },
    stage: { title: 'Stages', tracks: [] },
    job: { title: 'Jobs', tracks: [] },
    step: { title: 'Steps', tracks: [] },
    resource: { title: '资源和执行环境', tracks: [] },
  };
  for (const track of timeline.tracks) {
    if (dependencyFocus && !dependencyFocus.entityIds.has(track.entity.entityId)) continue;
    const group = { Pipeline: 'pipeline', Stage: 'stage', Job: 'job', ExtensionJob: 'job', Step: 'step' }[track.entity.entityType] ?? 'resource';
    if (!dependencyFocus) {
      if (['job', 'resource', 'step'].includes(filter) && group !== filter) continue;
      if (filter === 'all' && group === 'step' && track.entity.entityId !== selectedId) continue;
      if (filter === 'issue' && !hasIssue(track)) continue;
    }
    groups[group].tracks.push(track);
  }
  if (dependencyFocus) {
    groups.job.tracks.sort((left, right) => Number(right.entity.entityId === dependencyFocus.entityId)
      - Number(left.entity.entityId === dependencyFocus.entityId));
  }
  groups.resource.tracks.sort((a, b) => Number(hasIssue(b)) - Number(hasIssue(a)));
  const rows = Object.values(groups).filter(({ tracks }) => tracks.length).map(({ title, tracks }) => {
    const groupHead = `<div class="track-group"><div class="group-label">${title} · ${tracks.length}</div><div class="group-chart">${grid}${cursor}</div></div>`;
    return groupHead + tracks.map((track) => {
      const { entity } = track;
      const id = escape(entity.entityId);
      const selected = selectedId === entity.entityId;
      const isRoot = dependencyFocus?.entityId === entity.entityId;
      const edges = dependencyFocus?.byEntity.get(entity.entityId) ?? [];
      const rowLabel = isRoot ? '聚焦起点' : [...new Set(edges.map(relation => relation.relationType))].join(' · ');
      const names = dependencyFocus?.entityNames;
      const relationshipTitle = edges.map(relation => {
        const source = names.get(relation.fromEntityId) ?? relation.fromEntityId;
        const target = names.get(relation.toEntityId) ?? relation.toEntityId;
        return `${source} — ${relation.relationType} → ${target} · ${relationTimeLabel(relation)}`;
      });
      const title = [entity.displayName, ...relationshipTitle].join('\n');
      const displaySlices = track.slices.length
        ? track.slices
        : [{ state: 'Unknown', startAt: timeline.startAt, endAt: timeline.endAt, reason: '此实体没有已采集的状态区间' }];
      const intervals = displaySlices.map((slice) => intervalMarkup(slice, scale, id)).join('');
      const points = eventMarkers(track.events, scale, id, selectedEventId);
      return `<div class="track-row${selected ? ' selected' : ''}${isRoot ? ' focus-root' : ''}">
        <button type="button" class="track-label" data-entity="${id}" aria-pressed="${selected}" title="${escape(title)}">${typeMark(entity, rowLabel)}${hasIssue(track) ? '<span class="failure-pip" title="有异常" aria-label="有异常"></span>' : ''}</button>
        <div class="track-chart" data-chart-entity="${id}">${grid}${intervals}${cursor}${points}</div>
      </div>`;
    }).join('');
  }).join('');

  const markup = rows ? `<div class="timeline-grid" role="group" aria-label="运行状态与事件时间线">${axis}${rows}</div>`
    : '<div class="empty-message">没有符合当前筛选条件的轨道。</div>';
  return { markup, legend: stateLegend(groups, scale) };
}

function intervalMarkup(slice, scale, id) {
  const start = ms(slice.startAt);
  const end = ms(slice.endAt);
  if (start >= scale.to || end <= scale.from) return '';
  const left = clamp(scale.percent(start), 0, 100);
  const width = Math.max(0, clamp(scale.percent(end), 0, 100) - left);
  const label = stateLabel(slice.state, slice.sourceState, slice.sourcePhase);
  const observedThrough = slice.open ? '（截至观测结束）' : '';
  const title = `${label} · ${intervalTimeLabel(start, end)}${observedThrough}${slice.reason ? ` · ${slice.reason}` : ''}`;
  const time = Math.floor((Math.max(start, scale.from) + Math.min(end, scale.to)) / 2);
  const tiny = width < 5;
  const size = width === 0 ? '2px' : `${width}%`;
  return `<button type="button" class="state-slice ${stateTone(slice.state)}${slice.sourcePhase ? ' source-phase' : ''}${slice.open ? ' open' : ''}${tiny ? ' compact' : ''}" style="left:${left}%;width:${size}" data-entity="${id}" data-time="${time}" title="${escape(title)}" aria-label="${escape(title)}">${tiny ? '' : `<span>${escape(label)}</span>`}</button>`;
}

function eventMarkers(items, scale, id, selectedEventId) {
  const visible = items.filter((event) => {
    const time = ms(event.timestamp);
    return event.marker !== false && time >= scale.from && time <= scale.to;
  }).sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
  const groups = [];
  for (const event of visible) {
    const group = groups.at(-1);
    const position = scale.percent(ms(event.timestamp));
    if (group && position - group.position < 2.4) group.events.push(event);
    else groups.push({ position, events: [event] });
  }
  return groups.map(({ events }) => {
    const active = events.find((event) => event.eventId === selectedEventId);
    const first = active ?? [...events].sort((left, right) => severity(right) - severity(left))[0];
    const label = events.map((event) => event.title ?? event.eventType).join(' / ');
    const title = `${clock(first.timestamp)} · ${label}${events.length > 1 ? ' · 点击查看事件列表' : ''}`;
    const tone = severity(first) === 2 ? 'error' : severity(first) === 1 ? 'warning' : '';
    const position = clamp(scale.percent(ms(first.timestamp)), 0, 100);
    const markerIds = escape(JSON.stringify(events.map(event => event.eventId)));
    return `<button type="button" class="event-mark ${tone}${active ? ' chosen' : ''}" style="left:${position}%" data-entity="${id}" data-event="${escape(first.eventId)}" data-marker-events="${markerIds}" title="${escape(title)}" aria-label="${escape(title)}"></button>`;
  }).join('');
}

function graphLane(type) {
  if (type === 'Pipeline') return 0;
  if (type === 'Stage') return 1;
  if (isJob(type)) return 2;
  if (type === 'ResourceRequest' || type === 'Step') return 3;
  if (type === 'Pod' || type === 'VirtualMachine' || type === 'CloudNode') return 4;
  return 5;
}

function topologyMarkup(graph, timeline, playhead, selectedId) {
  const logicalTypes = new Set(['CONTAINS', 'DEPENDS_ON', 'REQUIRES', 'EXPANDS_TO']);
  const labels = ['流水线', 'Stages', 'Jobs', 'Step / 资源申请', 'Pod / VM', '集群、节点和执行器'];
  const graphEntities = graph.entities.filter(entity => entity.entityType !== 'Step' || entity.entityId === selectedId);
  const graphIds = new Set(graphEntities.map(entity => entity.entityId));
  graph = { ...graph, entities: graphEntities, relations: graph.relations.filter(
    edge => graphIds.has(edge.fromEntityId) && graphIds.has(edge.toEntityId)) };
  const graphNodes = new Map(graph.entities.map((entity) => [entity.entityId, entity]));
  const tracks = new Map(timeline.tracks.map((track) => [track.entity.entityId, track]));
  const visibleIds = new Set(graph.relations.flatMap(({ fromEntityId, toEntityId }) => [fromEntityId, toEntityId]));
  if (selectedId) visibleIds.add(selectedId);
  const entities = graph.entities.filter((entity) => graph.at === null || visibleIds.has(entity.entityId) || entity.entityType === 'Pipeline');
  const layers = labels.map(() => []);
  for (const entity of entities) layers[graphLane(entity.entityType)].push(entity);
  const lanes = layers.map((nodes, index) => ({ nodes, label: labels[index] })).filter((layer) => layer.nodes.length);
  const card = { width: 134, height: 47, xGap: 24, yGap: 11, insetX: 22, insetY: 38 };
  const positions = new Map();
  let height = 170;
  lanes.forEach(({ nodes }, column) => {
    nodes.forEach((entity, row) => {
      const x = card.insetX + column * (card.width + card.xGap);
      const y = card.insetY + row * (card.height + card.yGap);
      height = Math.max(height, y + card.height + 19);
      positions.set(entity.entityId, { entity, x, y });
    });
  });

  const width = lanes.length
    ? card.insetX * 2 + lanes.length * card.width + (lanes.length - 1) * card.xGap
    : 232;
  const arrow = '<defs><marker id="relation-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0 L8 4 L0 8 Z"></path></marker></defs>';
  const edges = graph.relations.map((relation, index) => {
    const a = positions.get(relation.fromEntityId);
    const b = positions.get(relation.toEntityId);
    if (!a || !b || a === b) return '';
    const y1 = a.y + card.height / 2;
    const y2 = b.y + card.height / 2;
    let d;
    if (a.x === b.x) {
      const edgeX = a.x + card.width;
      const handle = edgeX + 12 + (index % 3) * 3;
      d = `M ${edgeX} ${y1} H ${handle} V ${y2} H ${edgeX + 1}`;
    } else {
      const fromRight = a.x < b.x;
      const x1 = fromRight ? a.x + card.width : a.x;
      const x2 = fromRight ? b.x - 1 : b.x + card.width + 1;
      const span = Math.abs(x2 - x1);
      const direction = fromRight ? 1 : -1;
      const handle = Math.min(65, span / 2);
      d = `M ${x1} ${y1} C ${x1 + direction * handle} ${y1}, ${x2 - direction * handle} ${y2}, ${x2} ${y2}`;
    }
    const kind = logicalTypes.has(relation.relationType) ? 'logical' : 'runtime';
    const focus = selectedId && [relation.fromEntityId, relation.toEntityId].includes(selectedId) ? 'related' : 'unrelated';
    return `<path d="${d}" class="${kind} ${focus}" marker-end="url(#relation-arrow)"></path>`;
  }).join('');
  const nodes = [...positions.values()].map(({ entity, x, y }) => {
    const id = entity.entityId;
    const track = tracks.get(id);
    const slice = sliceAt(track, playhead);
    const current = stateLabel(slice?.state, slice?.sourceState, slice?.sourcePhase);
    return `<button type="button" class="graph-node" style="left:${x}px;top:${y}px;width:${card.width}px;height:${card.height}px" data-entity="${escape(id)}" aria-pressed="${id === selectedId}" title="${escape(`${entity.displayName} · ${current}`)}">${typeMark(entity)}${stateTone(slice?.state) === 'failure' ? '<span class="failure-pip" title="异常" aria-label="异常"></span>' : ''}</button>`;
  }).join('');
  const laneLabels = lanes.map(({ label }, index) => `<div class="graph-lane" style="left:${card.insetX + index * (card.width + card.xGap)}px">${label}</div>`).join('');
  const table = [...graph.relations].sort((left, right) => Number(related(right)) - Number(related(left))).map((relation) => {
    const { fromEntityId, toEntityId, relationType, validFrom, validTo } = relation;
    const entityLink = (id) => `<button type="button" data-entity="${escape(id)}" title="${escape(graphNodes.get(id)?.displayName ?? id)}">${escape(graphNodes.get(id)?.displayName ?? id)}</button>`;
    const time = `${validFrom ? clock(validFrom) : '未记录'} – ${validTo ? clock(validTo) : '未记录结束'}`;
    return `<div class="relation-row">${entityLink(fromEntityId)}<span class="relation-kind">${escape(relationType)} →</span>${entityLink(toEntityId)}<span class="relation-validity">${time}</span></div>`;
  }).join('');
  return `<div class="topology-scroll"><div class="graph-canvas" role="group" aria-label="实体关系图" style="width:${width}px;height:${height}px">
    <svg class="graph-edges" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">${arrow}${edges}</svg>
    ${laneLabels}${nodes}
  </div></div><div class="relations-list"><h3>方向与有效时间 · ${graph.relations.length} 条关系</h3>${table || '<p class="quiet-message">此时没有已记录的关系。</p>'}</div>`;

  function related(relation) {
    return relation.fromEntityId === selectedId || relation.toEntityId === selectedId;
  }
}
