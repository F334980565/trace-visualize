import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from '../server.mjs';

const server = createServer();
async function request(path, method = 'GET') {
  // Exercise the real Node request listener without requiring a loopback socket.
  const headers = new Headers();
  let status;
  return new Promise((resolve) => {
    server.emit('request', { method, url: path }, {
      setHeader: (key, value) => headers.set(key, value),
      writeHead(code, entries) {
        status = code;
        for (const [key, value] of Object.entries(entries)) headers.set(key, value);
      },
      end: body => resolve(new Response(body, { status, headers })),
    });
  });
}

async function readJson(path, status = 200) {
  const response = await request(path);
  assert.equal(response.status, status, path);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/);
  return response.json();
}

const runPath = '/api/runs/run-10826';
const podId = 'pod:ci-ap-east-1:ci-runners:c91f-integration';

test('serves the web console and both demo runs', async () => {
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await page.text(), /id="ci-console"/);

  const { runs } = await readJson('/api/runs');
  assert.equal(runs.length, 2);
  assert.deepEqual(new Set(runs.map(run => run.runId)), new Set(['run-10826', 'run-10825']));
  for (const run of runs) {
    const result = await readJson(`/api/runs/${run.runId}`);
    assert.equal(result.run.runId, run.runId);
    assert.ok(result.entities.some(entity => entity.entityType === 'Pipeline'));
    assert.ok(result.entities.some(entity => entity.entityType === 'Job'));
  }
});

test('projects sorted and deduplicated state changes into bounded intervals', async () => {
  const { startAt, endAt, tracks } = await readJson(`${runPath}/timeline`);
  assert.ok(Date.parse(endAt) > Date.parse(startAt));
  assert.ok(tracks.some(track => track.slices.some(slice => slice.state === 'Unknown')));

  // The Runner's Ready transition arrived after Busy, but occurred first.
  const runner = tracks.find(track => track.entity.entityType === 'Runner');
  const ready = runner.transitions.find(transition => transition.toState === 'Ready');
  const busy = runner.transitions.find(transition => transition.toState === 'Busy');
  assert.ok(Date.parse(ready.timestamp) < Date.parse(busy.timestamp));
  assert.ok(Date.parse(ready.ingestedAt) > Date.parse(busy.ingestedAt));
  assert.equal(runner.transitions.filter(transition => transition.toState === 'Ready').length, 1);

  for (const track of tracks) {
    const { slices, transitions } = track;
    const eventTimes = transitions.map(transition => transition.timestamp);
    assert.deepEqual(eventTimes, [...eventTimes].sort());
    assert.equal(transitions.length, new Set(transitions.map(entry => entry.transitionId)).size);
    for (const [index, slice] of slices.entries()) {
      assert.ok(Date.parse(slice.startAt) >= Date.parse(startAt));
      assert.ok(Date.parse(slice.endAt) >= Date.parse(slice.startAt));
      assert.ok(Date.parse(slice.endAt) <= Date.parse(endAt));
      if (index) assert.ok(Date.parse(slice.startAt) >= Date.parse(slices[index - 1].endAt));
    }
  }
});

test('retains historical Pod edges and uses an exclusive relation end', async () => {
  const history = await readJson(`${runPath}/topology`);
  const byId = new Map(history.entities.map(entity => [entity.entityId, entity]));
  assert.ok(history.relations.length > 0);
  for (const { fromEntityId, toEntityId } of history.relations) {
    assert.ok(byId.has(fromEntityId));
    assert.ok(byId.has(toEntityId));
  }

  const closedPodEdge = history.relations.find(relation =>
    relation.validTo && byId.get(relation.toEntityId)?.entityType === 'Pod'
  );
  assert.ok(closedPodEdge);
  const at = timestamp => readJson(`${runPath}/topology?at=${encodeURIComponent(timestamp)}`);
  const open = await at(closedPodEdge.validFrom);
  const closed = await at(closedPodEdge.validTo);
  assert.ok(open.relations.some(edge => edge.relationId === closedPodEdge.relationId));
  assert.ok(!closed.relations.some(edge => edge.relationId === closedPodEdge.relationId));

  const vmHistory = await readJson('/api/runs/run-10825/topology');
  const vmIds = new Set(vmHistory.entities.filter(entity => /^(VM|VirtualMachine|CloudNode)$/i.test(entity.entityType))
    .map(entity => entity.entityId));
  assert.ok(vmHistory.relations.some(relation => relation.validTo &&
    (vmIds.has(relation.toEntityId) || vmIds.has(relation.fromEntityId))));
});

test('filters evidence by entity and reports invalid run or timestamp', async () => {
  const { events } = await readJson(`${runPath}/events`);
  const sample = events.find(event => event.rawRef && event.entityId);
  assert.ok(sample);
  const filtered = await readJson(`${runPath}/events?entityId=${encodeURIComponent(sample.entityId)}`);
  assert.ok(filtered.events.length > 0);
  assert.ok(filtered.events.every(event => event.entityId === sample.entityId));
  assert.ok(sample.evidenceUrl?.startsWith(`${runPath}/events/`));
  const evidence = await readJson(sample.evidenceUrl);
  assert.equal(evidence.event.eventId, sample.eventId);
  assert.equal(evidence.isMock, true);
  assert.ok(evidence.sourceRecord);
  await readJson('/api/runs/missing/timeline', 404);
  await readJson(`${runPath}/topology?at=not-a-timestamp`, 400);
});

test('clips a timeline window without adding synthetic transitions', async () => {
  const from = '2026-12-03T10:04:38+08:00';
  const to = '2026-12-03T02:07:11Z';
  const query = new URLSearchParams({ from, to, entityId: podId });
  const { startAt, endAt, tracks } = await readJson(`${runPath}/timeline?${query}`);
  assert.equal(startAt, '2026-12-03T02:04:38.000Z');
  assert.equal(endAt, '2026-12-03T02:07:11.000Z');
  assert.equal(tracks.length, 1);
  const [track] = tracks;
  assert.equal(track.entity.entityId, podId);
  assert.deepEqual(track.slices.map(({ state, startAt, endAt, open }) => ({ state, startAt, endAt, open })), [{
    state: 'Pending', startAt, endAt, open: true,
  }]);
  assert.deepEqual(track.transitions, []);
  assert.deepEqual(track.events.map(event => event.eventType), ['FailedScheduling']);

  query.set('from', '2026-12-03T02:00:00Z');
  query.set('to', '2026-12-03T02:01:00Z');
  const beforeCreation = await readJson(`${runPath}/timeline?${query}`);
  assert.equal(beforeCreation.tracks.length, 1);
  assert.deepEqual(beforeCreation.tracks[0].slices, []);
});

test('filters and pages warnings without skipping events', async () => {
  const query = new URLSearchParams({ entityId: podId, severity: 'warning', limit: '1' });
  const first = await readJson(`${runPath}/events?${query}`);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].timestamp, '2026-12-03T02:04:38.000Z');
  assert.equal(first.nextOffset, 1);
  query.set('offset', String(first.nextOffset));
  const second = await readJson(`${runPath}/events?${query}`);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].timestamp, '2026-12-03T02:07:11.000Z');
  assert.equal(second.nextOffset, null);

  query.delete('offset');
  query.set('from', '2026-12-03T02:04:38Z');
  query.set('to', '2026-12-03T02:07:11Z');
  const bounded = await readJson(`${runPath}/events?${query}`);
  assert.deepEqual(bounded.events, first.events);
  assert.equal(bounded.nextOffset, null);
});

test('reports stable API errors for query mistakes and missing IDs', async () => {
  const cases = [
    [runPath + '/events?limit=1e1', 400, 'INVALID_QUERY'],
    [runPath + '/events?offset=-1', 400, 'INVALID_QUERY'],
    [runPath + '/events?severity=urgent', 400, 'INVALID_QUERY'],
    [runPath + '/events?severity=info&severity=error', 400, 'INVALID_QUERY'],
    [runPath + '/events?severtiy=info', 400, 'INVALID_QUERY'],
    [runPath + '/events?from=2026-02-30T10:00:00Z', 400, 'INVALID_QUERY'],
    [runPath + '/timeline?from=2026-12-03T02:10:53Z', 400, 'INVALID_TIME_RANGE'],
    [runPath + '/topology?at=2026-12-03T01:59:59Z', 400, 'INVALID_TIME_RANGE'],
    [runPath + '/timeline?entityId=missing', 404, 'ENTITY_NOT_FOUND'],
    [runPath + '/events/missing', 404, 'EVENT_NOT_FOUND'],
    ['/api/runs/missing', 404, 'RUN_NOT_FOUND'],
  ];
  for (const [path, status, code] of cases) {
    const result = await readJson(path, status);
    assert.equal(result.code, code, path);
    assert.ok(result.error);
  }
});

test('serves the machine-readable contract and handles HEAD and 405', async () => {
  const spec = await readJson('/openapi.json');
  assert.match(spec.openapi, /^3\.1\./);
  assert.ok(spec.paths['/api/runs/{runId}/timeline'].get);
  assert.ok(spec.paths['/api/runs/{runId}/events/{eventId}'].get);

  const head = await request(runPath + '/timeline', 'HEAD');
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type') ?? '', /^application\/json\b/);
  assert.equal(await head.text(), '');

  const unsupported = await request(runPath, 'POST');
  assert.equal(unsupported.status, 405);
  assert.match(unsupported.headers.get('allow') ?? '', /GET.*HEAD/);
  assert.equal((await unsupported.json()).code, 'METHOD_NOT_ALLOWED');
});
