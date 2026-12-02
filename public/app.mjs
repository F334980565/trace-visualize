const timeFormat = new Intl.DateTimeFormat('zh-HK', {
  timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
});
const typeInfo = {
  Pipeline: ['PL', '流水线'],
  Job: ['JB', 'Job'],
  ResourceRequest: ['RQ', '资源申请'],
  ResourcePool: ['RP', '资源池'],
  VirtualMachine: ['VM', '池化 VM'],
  CloudNode: ['VM', '云节点'],
  Runner: ['RN', 'Runner'],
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
const elapsed = (duration) => {
  if (!Number.isFinite(duration)) return '—';
  const seconds = Math.max(0, Math.floor(duration / 1000));
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
  const ss = String(seconds % 60).padStart(2, '0');
  return `${mm}:${ss}`;
};
const timeLabel = (offset) => `+${elapsed(offset)}`;
const clamp = (number, min, max) => Math.max(min, Math.min(max, number));

function stateTone(state) {
  const key = String(state ?? '').toLowerCase();
  if (/failed|error|rejected|expired|timeout|timedout|notready|unreachable|lost|unhealthy/.test(key)) return 'failure';
  if (/succeeded|passed|success|released|completed|finished/.test(key)) return 'success';
  if (/running|ready|available|connected|registered|online|leased|active|bound|busy/.test(key)) return 'running';
  if (/pending|queued|waiting|blocked|requested/.test(key)) return 'waiting';
  if (/scheduling|allocating|allocated|assigned|prepar|creating|created|starting|terminating|releasing|initializ|provision/.test(key)) return 'preparing';
  if (/deleted|skipped|cancel|offline|stopped|drained|cordoned/.test(key)) return 'inactive';
  return 'unknown';
}

function displayState(state) {
  return state === 'Unknown' ? '未采集' : (state || '未知');
}

function badge(state) {
  return `<span class="state-badge ${stateTone(state)}">${escape(displayState(state))}</span>`;
}

function mark(type) {
  const [short, label] = typeInfo[type] ?? ['EN', type];
  return { short, label };
}

function typeMark(entity) {
  const { short, label } = mark(entity.entityType);
  return `<span class="typemark" aria-hidden="true">${short}</span><span class="track-names"><strong>${escape(entity.displayName)}</strong><small>${escape(label)}</small></span>`;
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

function stateAt(track, time) {
  return sliceAt(track, time)?.state ?? '未知';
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
  const fallbackTrack = timeline.tracks.find((track) => track.entity.entityType === 'Job')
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

function eventSummary(event) {
  const evidence = sameOriginApi(event.evidenceUrl);
  const reference = event.rawRef ? `<details class="ref-line"><summary>原始事件引用</summary><code>${escape(event.rawRef)}</code></details>` : '';
  const meta = [clock(event.timestamp), event.sourceSystem].filter(Boolean).join(' · ');
  const received = Number.isFinite(ms(event.ingestedAt))
    ? `<div class="event-source">平台接收 · ${clock(event.ingestedAt)}</div>` : '';
  return `<article class="event-focus ${severity(event) === 2 ? 'error' : severity(event) === 1 ? 'warning' : ''}">
    <h4>${escape(event.title ?? event.eventType)}</h4>
    ${event.detail ? `<p>${escape(event.detail)}</p>` : ''}
    <div class="event-source">${escape(meta)}</div>
    ${received}
    ${evidence ? `<a class="evidence-link" href="${escape(evidence)}" target="_blank" rel="noopener">查看原始事件 JSON</a>` : ''}
    ${reference}
  </article>`;
}

export function mountConsole(root, request = fetchJson) {
  const ui = Object.fromEntries([...root.querySelectorAll('[data-ci]')].map((element) => [element.dataset.ci, element]));
  const view = {
    screen: 'timeline', filter: 'all', topologyMode: 'moment', run: null, timeline: null,
    selectedId: null, selectedEventId: null, playhead: 0, from: 0, to: 0,
  };
  const eventsByEntity = new Map();
  const topologyCache = new Map();
  let loadSequence = 0;
  let graphSequence = 0;
  let graphSchedule;

  const api = (path = '') => `/api/runs/${encodeURIComponent(view.run.runId)}${path}`;
  const selectedTrack = () => view.timeline?.tracks.find((track) => track.entity.entityId === view.selectedId);
  const getBounds = () => [ms(view.timeline.startAt), ms(view.timeline.endAt)];
  const timing = () => ({
    from: view.from, to: view.to, playhead: view.playhead,
    percent: (time) => 100 * (time - view.from) / (view.to - view.from),
  });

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
    ui['run-status'].innerHTML = badge(run.status);
    ui['run-meta'].innerHTML = [run.runId, run.repository, run.branch, run.commitSha?.slice(0, 7), dateFormat.format(ms(run.startAt))]
      .filter(Boolean).map((part) => `<span>${escape(part)}</span>`).join('');
    ui['run-description'].textContent = run.description ?? '';
    const jobs = timeline.tracks.filter(({ entity }) => entity.entityType === 'Job');
    const resources = timeline.tracks.length - jobs.length - timeline.tracks.filter(({ entity }) => entity.entityType === 'Pipeline').length;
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
    ui.timeline.innerHTML = timelineMarkup(view.timeline, timing(), view.filter, view.selectedId, view.selectedEventId);
    ui.timeline.scrollTop = scrollTop;
    ui.timeline.scrollLeft = scrollLeft;
    const [start, end] = getBounds();
    root.querySelector('[data-action="zoom-out"]').disabled = view.to - view.from >= end - start;
    root.querySelector('[data-action="zoom-in"]').disabled = view.to - view.from <= 15000;
  }

  function renderDetails() {
    const track = selectedTrack();
    if (!track) {
      ui.details.innerHTML = '<div class="empty-message">选择轨道或节点查看详情</div>';
      return;
    }
    const { entity } = track;
    const events = [...(eventsByEntity.get(entity.entityId) ?? track.events)].sort((a, b) => ms(a.timestamp) - ms(b.timestamp));
    const atSlice = sliceAt(track, view.playhead);
    const activeEvent = events.find((event) => event.eventId === view.selectedEventId);
    const nearestError = [...events].reverse().find((event) => severity(event) > 0 && ms(event.timestamp) <= view.playhead);
    const focusEvent = activeEvent ?? nearestError;
    const descriptions = Object.entries(entity.attributes ?? {}).map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(typeof value === 'object' ? JSON.stringify(value) : value)}</dd>`);
    const reason = atSlice?.reason ? `<p class="quiet-message">${escape(atSlice.reason)}</p>` : '';
    const timeInfo = atSlice ? `${clock(atSlice.startAt)} – ${clock(atSlice.endAt)} · ${elapsed(ms(atSlice.endAt) - ms(atSlice.startAt))}${atSlice.open ? ' · 窗口截止' : ''}` : '此刻没有已采集的状态';
    const rows = events.map((event) => `<button class="event-entry ${severity(event) === 2 ? 'error' : severity(event) === 1 ? 'warning' : ''}" type="button" data-event="${escape(event.eventId)}" data-entity="${escape(entity.entityId)}" aria-pressed="${activeEvent?.eventId === event.eventId}" title="${escape(event.title ?? event.eventType)}"><span class="event-pip" aria-hidden="true"></span><span>${escape(event.title ?? event.eventType)}</span><time datetime="${escape(event.timestamp)}">${clock(event.timestamp)}</time></button>`).join('');
    const section = (label, content) => `<section class="details-section"><h3 class="detail-section-label">${label}</h3>${content}</section>`;
    ui.details.innerHTML = `<div class="details-head">
      <p class="details-kicker">实体详情 · ${escape(mark(entity.entityType).label)}</p>
      <div class="details-title"><h2>${escape(entity.displayName)}</h2>${badge(atSlice?.state)}</div>
      <p class="details-sub">${escape(entity.sourceSystem)} · ${timeInfo}</p>
    </div><div class="details-body">
      ${focusEvent ? section('事件证据', eventSummary(focusEvent)) : ''}
      ${reason ? section('状态原因', reason) : ''}
      ${section(`事件（${events.length}）`, rows ? `<div class="event-list">${rows}</div>` : '<p class="quiet-message">此实体暂无离散事件。</p>')}
      ${descriptions.length ? section('资源属性', `<dl class="entity-attributes">${descriptions.join('')}</dl>`) : ''}
      <button type="button" class="control detail-action" data-action="related-view">${view.screen === 'timeline' ? '在依赖拓扑中查看' : '定位到状态时序'}</button>
    </div>`;
  }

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
    if (eventId !== undefined) view.selectedEventId = eventId;
    revealTime(view.playhead);
    renderSelection();
  }

  function zoom(multiplier) {
    if (!view.timeline) return;
    const [start, end] = getBounds();
    const oldWidth = view.to - view.from;
    const width = clamp(oldWidth * multiplier, Math.min(15000, end - start), end - start);
    const ratio = clamp((view.playhead - view.from) / oldWidth, 0, 1);
    const left = clamp(view.playhead - width * ratio, start, end - width);
    loadWindow(left, left + width);
    renderTimeline();
  }

  function selectEntity(id) {
    if (view.selectedId === id) return;
    view.selectedId = id;
    view.selectedEventId = null;
    renderSelection();
  }

  function selectEvent(id, entityId) {
    const track = view.timeline?.tracks.find(({ entity }) => entity.entityId === entityId);
    const event = (eventsByEntity.get(entityId) ?? track?.events)?.find((item) => item.eventId === id);
    if (!event) return;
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
      eventsByEntity.clear();
      topologyCache.clear();
      ui.filter.value = 'all';
      Object.assign(view, defaultFocus(timeline));
      loadWindow(...getBounds());
      ui.timeline.scrollTop = 0;
      ui.timeline.scrollLeft = 0;
      renderRun();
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
    const button = click.target.closest('button');
    const data = button?.dataset;
    if (data?.view) {
      switchView(data.view);
    } else if (data?.event) {
      selectEvent(data.event, data.entity);
    } else if (data?.entity && data.time) {
      view.selectedId = data.entity;
      setPlayhead(Number(data.time), null);
    } else if (data?.entity) {
      selectEntity(data.entity);
    } else if (data?.action === 'related-view') {
      const target = view.screen === 'timeline' ? 'topology' : 'timeline';
      if (target === 'timeline' && view.filter !== 'all') {
        view.filter = 'all';
        ui.filter.value = 'all';
        renderTimeline();
      }
      switchView(target);
      if (target === 'timeline') focusTimelineRow();
    } else if (data?.action === 'zoom-in') {
      zoom(0.63);
    } else if (data?.action === 'zoom-out') {
      zoom(1 / 0.63);
    } else if (data?.action === 'fit' && view.timeline) {
      loadWindow(...getBounds());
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
      const focusTarget = [...root.querySelectorAll('button[data-entity]')].find((candidate) =>
        candidate.classList[0] === button.classList[0]
        && candidate.dataset.entity === data.entity
        && candidate.dataset.event === data.event
        && candidate.dataset.time === data.time
        && candidate.getClientRects().length);
      focusTarget?.focus({ preventScroll: true });
    }
  });

  root.querySelector('[role="tablist"]').addEventListener('keydown', (key) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key.key)) return;
    key.preventDefault();
    const screen = key.key === 'Home' ? 'timeline' : key.key === 'End' ? 'topology' : view.screen === 'timeline' ? 'topology' : 'timeline';
    switchView(screen);
    root.querySelector(`[data-view="${screen}"]`).focus();
  });
  ui['run-select'].addEventListener('change', (event) => void loadRun(event.target.value));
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
        `<option value="${escape(run.runId)}">${escape(run.runId)} · ${escape(run.status)}</option>`).join('');
      ui['run-select'].disabled = false;
      await loadRun(runs[0].runId);
    } catch (error) {
      ui.timeline.innerHTML = '<div class="empty-message">运行列表暂时不可用。</div>';
      showError(error);
    }
  }
  return start();
}

function timelineMarkup(timeline, scale, filter, selectedId, selectedEventId) {
  const actualStart = ms(timeline.startAt);
  const tickCount = 5;
  const ticks = Array.from({ length: tickCount + 1 }, (_, index) => ({
    position: 100 * index / tickCount,
    offset: scale.from + (scale.to - scale.from) * index / tickCount - actualStart,
  }));
  const grid = ticks.map(({ position }) => `<i class="grid-tick" style="left:${position}%" aria-hidden="true"></i>`).join('');
  const cursor = `<i class="time-cursor" style="left:${clamp(scale.percent(scale.playhead), 0, 100)}%" aria-hidden="true"></i>`;
  const axis = `<div class="time-axis"><div class="axis-label">执行实体</div><div class="axis-content">
    ${ticks.map(({ position, offset }) => `<span class="tick" style="left:${position}%">${timeLabel(offset)}</span>`).join('')}
    ${cursor}
  </div></div>`;
  const groups = {
    pipeline: { title: 'Pipeline', tracks: [] },
    job: { title: 'Jobs', tracks: [] },
    resource: { title: '资源和执行环境', tracks: [] },
  };
  for (const track of timeline.tracks) {
    const group = { Pipeline: 'pipeline', Job: 'job' }[track.entity.entityType] ?? 'resource';
    if ((filter === 'job' || filter === 'resource') && group !== filter) continue;
    if (filter === 'issue' && !hasIssue(track)) continue;
    groups[group].tracks.push(track);
  }
  groups.resource.tracks.sort((a, b) => Number(hasIssue(b)) - Number(hasIssue(a)));
  const rows = Object.values(groups).filter(({ tracks }) => tracks.length).map(({ title, tracks }) => {
    const groupHead = `<div class="track-group"><div class="group-label">${title} · ${tracks.length}</div><div class="group-chart">${grid}${cursor}</div></div>`;
    return groupHead + tracks.map((track) => {
      const { entity } = track;
      const id = escape(entity.entityId);
      const selected = selectedId === entity.entityId;
      const displaySlices = track.slices.length
        ? track.slices
        : [{ state: '未采集', startAt: timeline.startAt, endAt: timeline.endAt }];
      const intervals = displaySlices.map((slice) => intervalMarkup(slice, scale, id)).join('');
      const points = eventMarkers(track.events, scale, id, selectedEventId);
      return `<div class="track-row ${selected ? 'selected' : ''}">
        <button type="button" class="track-label" data-entity="${id}" aria-pressed="${selected}" title="${escape(entity.displayName)}">${typeMark(entity)}${hasIssue(track) ? '<span class="failure-pip" title="有异常" aria-label="有异常"></span>' : ''}</button>
        <div class="track-chart" data-chart-entity="${id}">${grid}${intervals}${cursor}${points}</div>
      </div>`;
    }).join('');
  }).join('');

  if (!rows) return '<div class="empty-message">没有符合当前筛选条件的轨道。</div>';
  return `<div class="timeline-grid" role="group" aria-label="运行状态与事件时间线">${axis}${rows}</div>`;
}

function intervalMarkup(slice, scale, id) {
  const start = ms(slice.startAt);
  const end = ms(slice.endAt);
  if (start >= scale.to || end <= scale.from) return '';
  const left = clamp(scale.percent(start), 0, 100);
  const width = Math.max(0, clamp(scale.percent(end), 0, 100) - left);
  const label = displayState(slice.state);
  const observedThrough = slice.open ? '（截至观测结束）' : '';
  const title = `${label} · ${clock(start)}–${clock(end)} · ${elapsed(end - start)}${observedThrough}${slice.reason ? ` · ${slice.reason}` : ''}`;
  const time = Math.round(Math.max(start, scale.from) + Math.max(0, (Math.min(end, scale.to) - Math.max(start, scale.from)) / 2));
  const tiny = width < 5;
  const size = width === 0 ? '2px' : `${width}%`;
  return `<button type="button" class="state-slice ${stateTone(slice.state)}${slice.open ? ' open' : ''}${tiny ? ' compact' : ''}" style="left:${left}%;width:${size}" data-entity="${id}" data-time="${time}" title="${escape(title)}" aria-label="${escape(title)}">${tiny ? '' : `<span>${escape(label)}</span>`}</button>`;
}

function eventMarkers(items, scale, id, selectedEventId) {
  const visible = items.filter((event) => {
    const time = ms(event.timestamp);
    return time >= scale.from && time <= scale.to;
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
    return `<button type="button" class="event-mark ${tone}${active ? ' chosen' : ''}" style="left:${position}%" data-entity="${id}" data-event="${escape(first.eventId)}" title="${escape(title)}" aria-label="${escape(title)}"></button>`;
  }).join('');
}

function graphLane(type) {
  if (type === 'Pipeline') return 0;
  if (type === 'Job') return 1;
  if (type === 'ResourceRequest') return 2;
  if (type === 'Pod' || type === 'VirtualMachine' || type === 'CloudNode') return 3;
  return 4;
}

function topologyMarkup(graph, timeline, playhead, selectedId) {
  const logicalTypes = new Set(['CONTAINS', 'DEPENDS_ON', 'REQUIRES']);
  const labels = ['流水线', 'Jobs', '资源申请', 'Pod / VM', '集群、节点和执行器'];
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
    const current = stateAt(track, playhead);
    return `<button type="button" class="graph-node" style="left:${x}px;top:${y}px;width:${card.width}px;height:${card.height}px" data-entity="${escape(id)}" aria-pressed="${id === selectedId}" title="${escape(`${entity.displayName} · ${current}`)}">${typeMark(entity)}${stateTone(current) === 'failure' ? '<span class="failure-pip" title="异常" aria-label="异常"></span>' : ''}</button>`;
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
