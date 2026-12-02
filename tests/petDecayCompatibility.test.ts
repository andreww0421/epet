import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppData } from '../src/store/types';
import { normalizeAppData, restartPetDecayClocks } from '../src/store/utils';
import { applyDecay } from '../src/store/calculations/decay';
import { resetStoreForSession, useStore } from '../src/store/useStore';
import { updateClassArchive } from '../shared/domain/classArchive';
import { assertWorkspaceData, WorkspaceValidationError } from '../shared/validation/workspaceValidation';
import { mergeTeacherWorkspaceData, scopeWorkspaceData } from '../server/workspaceScope';
import { handleWorkspaceRoutes } from '../server/routes/workspaceRoutes';
import type { WorkspaceRouteContext } from '../server/routes/types';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-11-17T08:00:00Z');
const fixture = (): AppData => normalizeAppData({
  lastOpened: NOW - 2 * HOUR,
  currentClassId: 'A',
  settings: { decayAmount: 2, decayType: 'hourly', pauseDecayOnWeekends: false },
  classes: ['A', 'B', 'archive'].map((id) => ({
    id, name: `Synthetic ${id}`,
    ...(id === 'archive' ? { archivedAt: NOW - HOUR } : {}),
    students: [{ id: 'student', name: `Synthetic learner ${id}`, points: 200,
      pet: { type: 'cat', level: 3, fullness: 80, happiness: 70 } }],
  })),
}, NOW);

test('optional class decay cursors preserve legacy absence and valid snapshot values through normalization', () => {
  const legacy = fixture();
  for (const classroom of normalizeAppData(legacy, NOW + HOUR).classes) {
    assert.equal(Object.hasOwn(classroom, 'lastPetDecayAt'), false);
  }
  for (const cursor of [0, NOW - HOUR, NOW + 0.5]) {
    const input = fixture();
    input.classes[0].lastPetDecayAt = cursor;
    input.classes[2].lastPetDecayAt = cursor;
    const normalized = normalizeAppData(JSON.parse(JSON.stringify(input)), NOW + HOUR);
    assert.equal(normalized.classes[0].lastPetDecayAt, cursor);
    assert.equal(normalized.classes[2].lastPetDecayAt, cursor);
    assert.equal(normalized.lastOpened, input.lastOpened);
  }
  for (const cursor of [-1, '123', null, true]) {
    const input = fixture();
    Object.assign(input.classes[0], { lastPetDecayAt: cursor });
    assert.equal(Object.hasOwn(normalizeAppData(input, NOW).classes[0], 'lastPetDecayAt'), false);
  }
});

test('runtime snapshot validation enforces numeric bounded class decay timestamps', () => {
  const valid = fixture();
  valid.classes[0].lastPetDecayAt = NOW;
  assert.doesNotThrow(() => assertWorkspaceData(valid));
  for (const cursor of [-1, '123', null, true, NaN, Infinity, 8_640_000_000_000_001]) {
    const invalid = fixture();
    Object.assign(invalid.classes[0], { lastPetDecayAt: cursor });
    assert.throws(() => assertWorkspaceData(invalid), WorkspaceValidationError);
  }
});

test('teacher class cursors survive scoped merge and reload without consuming unassigned class time', () => {
  const original = fixture();
  original.classes[0].lastPetDecayAt = NOW - HOUR;
  const scope = new Set(['A']);
  const teacherDraft = applyDecay(scopeWorkspaceData(original, scope), NOW, { advanceWorkspaceClock: false });
  assert.equal(teacherDraft.classes[0].students[0].pet.fullness, 78);
  assert.equal(teacherDraft.classes[0].lastPetDecayAt, NOW);
  assert.equal(teacherDraft.lastOpened, original.lastOpened);
  const saved = mergeTeacherWorkspaceData(original, teacherDraft, scope);
  assert.equal(saved.lastOpened, original.lastOpened, 'teacher cannot advance the workspace clock');
  assert.equal(saved.classes[1], original.classes[1]);
  assert.equal(saved.classes[2], original.classes[2]);
  const reloaded = normalizeAppData(scopeWorkspaceData(saved, scope), NOW);
  const reload = applyDecay(reloaded, NOW, { advanceWorkspaceClock: false });
  assert.equal(reload, reloaded, 'a teacher tick after reload must not create another save');
  assert.equal(reload.classes[0].students[0].pet.fullness, 78);
  const fullWorkspace = applyDecay(saved, NOW);
  assert.equal(fullWorkspace.classes[0].students[0].pet.fullness, 78);
  assert.equal(fullWorkspace.classes[1].students[0].pet.fullness, 76);
  assert.equal(fullWorkspace.classes[2], original.classes[2]);
});

test('backup clock restart resets all active class cursors and retains archived snapshots exactly', () => {
  const input = fixture();
  input.classes[0].lastPetDecayAt = NOW - 4 * HOUR;
  input.classes[2].lastPetDecayAt = NOW - 5 * HOUR;
  const before = structuredClone(input);
  const restarted = restartPetDecayClocks(input, NOW);
  assert.equal(restarted.lastOpened, NOW);
  assert.equal(restarted.classes[0].lastPetDecayAt, NOW);
  assert.equal(restarted.classes[1].lastPetDecayAt, NOW);
  assert.equal(restarted.classes[2], input.classes[2]);
  assert.deepEqual(input, before);
  assert.equal(applyDecay(restarted, NOW), restarted);
});

test('legacy scoped saves retain archived clocks but cannot alter archived student records', () => {
  const current = fixture();
  current.classes[0].lastPetDecayAt = NOW;
  current.classes[2].lastPetDecayAt = NOW - HOUR;
  const scope = new Set(['A', 'archive']);
  const incoming = structuredClone(scopeWorkspaceData(current, scope));
  for (const classroom of incoming.classes) delete classroom.lastPetDecayAt;
  const merged = mergeTeacherWorkspaceData(current, incoming, scope);
  assert.equal(merged.classes[0].lastPetDecayAt, NOW);
  assert.equal(merged.classes[2], current.classes[2]);
  incoming.classes.find(classroom => classroom.id === 'archive')!.students[0].points += 1;
  assert.throws(() => mergeTeacherWorkspaceData(current, incoming, scope), /CLASS_ARCHIVE_CHANGED/);
});

test('local backup import preserves pet values and an immediate decay tick is an exact store no-op', (t) => {
  t.mock.method(Date, 'now', () => NOW);
  resetStoreForSession(NOW);
  t.after(() => resetStoreForSession(NOW));
  const input = fixture();
  input.classes[0].lastPetDecayAt = NOW - 8 * HOUR;
  input.classes[2].lastPetDecayAt = NOW - 8 * HOUR;
  useStore.getState().importData(input, NOW);
  const imported = useStore.getState();
  assert.equal(imported.data.lastOpened, NOW);
  assert.equal(imported.data.classes[0].lastPetDecayAt, NOW);
  assert.equal(imported.data.classes[1].lastPetDecayAt, NOW);
  assert.equal(imported.data.classes[2].lastPetDecayAt, NOW - 8 * HOUR);
  assert.equal(imported.data.classes[0].students[0].pet.fullness, 80);
  let notifications = 0;
  const stop = useStore.subscribe(() => { notifications += 1; });
  t.after(stop);
  imported.triggerDecay();
  assert.equal(useStore.getState(), imported);
  assert.equal(notifications, 0);
});

test('reopening resets only the reopened class cursor so archived elapsed time is excluded', () => {
  const input = fixture();
  input.classes[2].lastPetDecayAt = NOW - 24 * HOUR;
  const before = structuredClone(input.classes[2]);
  const reopened = updateClassArchive(input, 'archive', 'reopen', NOW);
  assert.equal(reopened.classes[2].lastPetDecayAt, NOW);
  assert.equal(Object.hasOwn(reopened.classes[2], 'archivedAt'), false);
  assert.equal(reopened.classes[0], input.classes[0]);
  assert.deepEqual(input.classes[2], before);
  const immediate = applyDecay(reopened, NOW);
  assert.equal(immediate.classes[2].students[0].pet.fullness, 80);
  const later = applyDecay(immediate, NOW + HOUR);
  assert.equal(later.classes[2].students[0].pet.fullness, 78);
});

test('new classes start their own clock without inheriting an older workspace decay boundary', (t) => {
  t.mock.method(Date, 'now', () => NOW);
  resetStoreForSession(NOW);
  const originalShowToast = useStore.getState().showToast;
  t.after(() => {
    resetStoreForSession(NOW);
    useStore.setState({ showToast: originalShowToast });
  });
  useStore.setState({ data: fixture(), showToast: () => undefined });
  useStore.getState().addClass('Synthetic new class');
  const data = useStore.getState().data;
  const created = data.classes.find((classroom) => classroom.id === data.currentClassId);
  assert.ok(created);
  assert.equal(created.lastPetDecayAt, NOW);
  const immediate = applyDecay(data, NOW);
  assert.equal(immediate.classes.find((classroom) => classroom.id === created.id), created);
});

test('explicit server backup import restarts active clocks at the single snapshot restart time', async (t) => {
  t.mock.method(Date, 'now', () => NOW);
  const input = fixture();
  input.classes[0].lastPetDecayAt = NOW - 8 * HOUR;
  input.classes[2].lastPetDecayAt = NOW - 8 * HOUR;
  let persisted: AppData | undefined;
  const url = new URL('https://synthetic.example.test/api/v1/workspace/import');
  const context: WorkspaceRouteContext = {
    url,
    request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: input, expectedRevision: 3,
        confirmation: 'IMPORT WORKSPACE', acknowledgeReplacement: true }) }),
    headers: {}, workspaceId: 'synthetic-workspace', token: 'synthetic-token',
    authorized: { membership: { role: 'owner' }, user: { id: 'synthetic-owner' } } as WorkspaceRouteContext['authorized'],
    authService: {} as WorkspaceRouteContext['authService'],
    repository: { put: async (_workspaceId: string, data: AppData, revision?: number) => {
      persisted = data;
      return { data, revision: (revision ?? 0) + 1, updatedAt: NOW };
    } } as WorkspaceRouteContext['repository'],
    getClassScope: async () => null,
    requireClassAccess: async () => undefined,
  };
  const response = await handleWorkspaceRoutes(context);
  assert.equal(response?.status, 200);
  assert.ok(persisted);
  assert.equal(persisted.lastOpened, NOW);
  assert.equal(persisted.classes[0].lastPetDecayAt, NOW);
  assert.equal(persisted.classes[1].lastPetDecayAt, NOW);
  assert.equal(persisted.classes[2].lastPetDecayAt, NOW - 8 * HOUR);
  assert.equal(persisted.classes[0].students[0].pet.fullness, 80);
  assert.deepEqual(persisted.classes[2], input.classes[2]);
});
