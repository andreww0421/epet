import { expect, test, type Page, type Request } from '@playwright/test';
import type { AppData, ClassData } from '../../src/store/types';
import { createEnrolledStudent } from '../../src/studentEnrollment';
import {
  E2eApiSession, inviteAccount, openConsoleWithApiSession,
  switchWorkspaceViaUi, testAccount, waitForBackendSync, E2E_BASE_URL,
} from './support/fixtures';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// A Monday in the configured Asia/Taipei browser timezone. Weekend pausing
// therefore cannot hide the hourly regression this suite exercises.
const MONDAY = new Date('2026-11-30T12:00:00+08:00').getTime();
const LEARNER = 'Synthetic Decay Learner';
const PRIVATE_LEARNER = 'PRIVATE_DECAY_CLASS_B_STUDENT';

type ObservedWindow = Window & {
  __epetTestStore: { getData: () => AppData; changes: AppData[] };
  __epetDecayDomLeaks?: string[];
};

let owner: E2eApiSession;

const seed = async (
  name: string,
  elapsed = 0,
  { fullness = 80, privateClass = false, archivedClass = false } = {},
) => {
  const created = await owner.createWorkspace(`Synthetic pet decay ${name}`);
  const workspaceId = created.session.activeWorkspaceId!;
  const initial = await owner.loadState(workspaceId);
  const template = initial.data?.classes[0];
  if (!initial.data || !template) throw new Error('Synthetic class template is missing');
  const makeClass = (id: string, className: string, studentName: string, value: number): ClassData => ({
    ...structuredClone(template), id, name: className,
    // The same legacy student ID in each class must never broaden teacher scope.
    students: [{ ...createEnrolledStudent({ id: 'shared-decay-student', name: studentName }),
      pet: { type: 'cat', level: 3, fullness: value, happiness: 80 } }],
    classGoals: [], learningEvidenceRecords: [], examRecords: [], activeBoss: undefined,
    lastPetDecayAt: undefined,
  });
  const classA = makeClass(template.id, 'Synthetic Decay Class A', LEARNER, fullness);
  const classB = makeClass(`${workspaceId}-private-b`, 'PRIVATE_DECAY_CLASS_B', PRIVATE_LEARNER, 90);
  const archived = { ...makeClass(`${workspaceId}-archived`, 'Archived Decay Class', 'Archived Learner', 65),
    lastPetDecayAt: MONDAY - elapsed };
  let saved = await owner.saveState({
    ...initial.data,
    lastOpened: MONDAY - elapsed,
    currentClassId: classA.id,
    classes: [classA, ...(privateClass ? [classB] : []), ...(archivedClass ? [archived] : [])],
    settings: { ...initial.data.settings!, decayAmount: 2, decayType: 'hourly',
      inclusiveMode: false, publicNameMode: 'full', pauseDecayOnWeekends: true,
      gameFeatures: { pets: true, battles: true, bosses: true, leaderboards: true } },
  }, initial.revision, workspaceId);
  if (archivedClass) {
    const response = await owner.context.post(`/api/v1/classes/${encodeURIComponent(archived.id)}/privacy/archive`, {
      headers: { origin: E2E_BASE_URL, cookie: owner.cookie,
        'x-csrf-token': owner.csrfToken, 'x-epet-workspace': workspaceId },
      data: { expectedRevision: saved.revision, confirmation: 'ARCHIVE CLASS' },
    });
    expect(response.status()).toBe(200);
    saved = await owner.loadState(workspaceId);
  }
  return { workspaceId, classAId: classA.id, classBId: classB.id, archivedId: archived.id, saved };
};

type DecayFixture = Awaited<ReturnType<typeof seed>>;

const openWorkspace = async (page: Page, session: E2eApiSession, workspaceId: string) => {
  await openConsoleWithApiSession(page, session);
  const select = page.getByRole('combobox', { name: '工作區', exact: true });
  if (await select.count()) {
    if (await select.inputValue() !== workspaceId) await switchWorkspaceViaUi(page, workspaceId);
  } else {
    expect(session.session.activeWorkspaceId).toBe(workspaceId);
  }
};

const openPets = async (page: Page) => {
  await page.getByRole('button', { name: '寵物活動', exact: true }).click();
  await expect(page.getByRole('heading', { name: '寵物活動', exact: true })).toBeVisible();
};

const fullnessMeter = (page: Page) => page.getByRole('article', { name: LEARNER, exact: true })
  .getByRole('progressbar', { name: '寵物飽食度', exact: true });

const readStore = (page: Page) => page.evaluate(() =>
  (window as unknown as ObservedWindow).__epetTestStore.getData());

const observeWrites = (page: Page) => {
  const writes: Request[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/state' && request.method() === 'PUT') {
      writes.push(request);
    }
  });
  return writes;
};

const expectSavedFullness = async (setup: DecayFixture, fullness: number) => {
  await expect.poll(async () => {
    const snapshot = await owner.loadState(setup.workspaceId);
    return snapshot.data?.classes.find((item) => item.id === setup.classAId)?.students[0]?.pet.fullness;
  }).toBe(fullness);
  return owner.loadState(setup.workspaceId);
};

const resumeSignals = async (page: Page, conflicted = false) => {
  const reloaded = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/state' && response.request().method() === 'GET');
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await reloaded;
  // Focus intentionally revalidates auth and remounts the console. Wait for
  // its fresh scope, rather than assuming the private activity view survives.
  if (conflicted) await expect(page.getByRole('heading', { name: '資料版本衝突', exact: true })).toBeVisible();
  else await waitForBackendSync(page);
};

test.describe('Automatic pet fullness decay', () => {
  test.beforeAll(async () => { owner = await E2eApiSession.register(testAccount('pet-decay-owner')); });
  test.afterAll(async () => { await owner.dispose(); });

  test('owner catches up on hydration, renders the saved fullness, and reload does not replay it', async ({ page }) => {
    const setup = await seed('owner-catch-up', 3 * HOUR + 20 * MINUTE, { archivedClass: true });
    await page.clock.install({ time: MONDAY });
    const writes = observeWrites(page);
    await openWorkspace(page, owner, setup.workspaceId);
    await openPets(page);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '74');
    await expect(fullnessMeter(page)).toBeVisible();
    const saved = await expectSavedFullness(setup, 74);
    expect(saved.revision).toBe(setup.saved.revision + 1);
    expect(saved.data?.lastOpened).toBe(MONDAY - 20 * MINUTE);
    expect(saved.data?.classes[0].lastPetDecayAt).toBe(MONDAY - 20 * MINUTE);
    expect(saved.data?.classes.find((item) => item.id === setup.archivedId))
      .toEqual(setup.saved.data?.classes.find((item) => item.id === setup.archivedId));
    await waitForBackendSync(page);
    await page.reload();
    await waitForBackendSync(page);
    await openPets(page);
    await resumeSignals(page);
    await page.clock.fastForward(MINUTE);
    await openPets(page);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '74');
    expect(await owner.loadState(setup.workspaceId)).toEqual(saved);
    expect(writes).toHaveLength(1);
  });

  test('an idle open page consumes each full hour once and retains the partial-hour remainder', async ({ page }) => {
    const setup = await seed('idle-remainder', 30 * MINUTE);
    await page.clock.install({ time: MONDAY });
    const writes = observeWrites(page);
    await openWorkspace(page, owner, setup.workspaceId);
    await openPets(page);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '80');
    await page.clock.fastForward(29 * MINUTE);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '80');
    expect(writes).toHaveLength(0);
    await page.clock.fastForward(2 * MINUTE);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '78');
    const first = await expectSavedFullness(setup, 78);
    expect(first.data?.classes[0].lastPetDecayAt).toBe(MONDAY + 30 * MINUTE);
    expect(first.revision).toBe(setup.saved.revision + 1);
    await waitForBackendSync(page);
    await page.clock.fastForward(HOUR);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '76');
    const second = await expectSavedFullness(setup, 76);
    expect(second.data?.classes[0].lastPetDecayAt).toBe(MONDAY + 90 * MINUTE);
    expect(second.revision).toBe(first.revision + 1);
    await waitForBackendSync(page);
    await page.reload();
    await waitForBackendSync(page);
    await openPets(page);
    await resumeSignals(page);
    await openPets(page);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '76');
    expect(await owner.loadState(setup.workspaceId)).toEqual(second);
    expect(writes).toHaveLength(2);
  });

  test('a Class A teacher saves its own cursor without changing or exposing same-ID Class B', async ({ page }) => {
    const setup = await seed('teacher-scope', 2 * HOUR, { privateClass: true });
    const teacher = await inviteAccount(owner, setup.workspaceId, testAccount('pet-decay-class-a-teacher'),
      'teacher', [setup.classAId]);
    const forbidden = [setup.classBId, PRIVATE_LEARNER, 'PRIVATE_DECAY_CLASS_B'];
    const requests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) {
        requests.push(`${request.url()}\n${request.postData() ?? ''}`);
      }
    });
    await page.addInitScript((canaries) => {
      const observed = window as unknown as ObservedWindow;
      observed.__epetDecayDomLeaks = [];
      new MutationObserver(() => {
        for (const canary of canaries) {
          if (document.documentElement?.textContent?.includes(canary)) {
            observed.__epetDecayDomLeaks?.push(canary);
          }
        }
      }).observe(document, { childList: true, characterData: true, subtree: true });
    }, forbidden);
    try {
      await page.clock.install({ time: MONDAY });
      await openWorkspace(page, teacher, setup.workspaceId);
      await openPets(page);
      await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '76');
      const saved = await expectSavedFullness(setup, 76);
      expect(saved.data?.lastOpened).toBe(setup.saved.data?.lastOpened);
      expect(saved.data?.classes.find((item) => item.id === setup.classAId)?.lastPetDecayAt).toBe(MONDAY);
      expect(saved.data?.classes.find((item) => item.id === setup.classBId))
        .toEqual(setup.saved.data?.classes.find((item) => item.id === setup.classBId));
      await waitForBackendSync(page);
      await page.reload();
      await waitForBackendSync(page);
      await openPets(page);
      await resumeSignals(page);
      await page.clock.fastForward(MINUTE);
      await openPets(page);
      await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '76');
      expect(await owner.loadState(setup.workspaceId)).toEqual(saved);
      const projection = await teacher.loadState(setup.workspaceId);
      expect(projection.data?.classes.map((item) => item.id)).toEqual([setup.classAId]);
      const observed = await page.evaluate(() => {
        const target = window as unknown as ObservedWindow;
        return { data: target.__epetTestStore.getData(), changes: target.__epetTestStore.changes,
          leaks: target.__epetDecayDomLeaks, dom: document.documentElement.textContent };
      });
      for (const canary of forbidden) {
        expect(JSON.stringify(projection)).not.toContain(canary);
        expect(JSON.stringify(observed)).not.toContain(canary);
        expect(requests.join('\n')).not.toContain(canary);
      }
    } finally { await teacher.dispose(); }
  });

  test('a viewer never advances pet state or sends automatic writes on hydration or wake-up', async ({ page }) => {
    const setup = await seed('viewer-read-only', 3 * HOUR);
    const viewer = await inviteAccount(owner, setup.workspaceId, testAccount('pet-decay-viewer'),
      'viewer', [setup.classAId]);
    try {
      await page.clock.install({ time: MONDAY });
      const writes = observeWrites(page);
      await openWorkspace(page, viewer, setup.workspaceId);
      await expect(page.getByText('唯讀工作區')).toBeVisible();
      const before = await readStore(page);
      expect(before.classes[0].students[0].pet.fullness).toBe(80);
      await page.clock.fastForward(2 * HOUR);
      await resumeSignals(page);
      expect(await readStore(page)).toEqual(before);
      expect(await owner.loadState(setup.workspaceId)).toEqual(setup.saved);
      expect(writes).toHaveLength(0);
    } finally { await viewer.dispose(); }
  });

  test('a real revision conflict stops further automatic mutations and writes', async ({ page }) => {
    const setup = await seed('conflict-pauses-decay');
    await page.clock.install({ time: MONDAY });
    await openWorkspace(page, owner, setup.workspaceId);
    const writes = observeWrites(page);
    let releasePut = () => {};
    const gate = new Promise<void>((resolve) => { releasePut = resolve; });
    let observePut = () => {};
    const observedPut = new Promise<void>((resolve) => { observePut = resolve; });
    let intercepted = false;
    await page.route('**/api/v1/state', async (route) => {
      if (!intercepted && route.request().method() === 'PUT') {
        intercepted = true;
        observePut();
        await gate;
      }
      await route.continue();
    });
    try {
      await page.clock.fastForward(HOUR);
      await observedPut;
      const remoteData = structuredClone(setup.saved.data!);
      remoteData.classes[0].name = 'Synthetic remote conflict winner';
      const remote = await owner.saveState(remoteData, setup.saved.revision, setup.workspaceId);
      const rejected = page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/v1/state' && response.request().method() === 'PUT');
      releasePut();
      expect((await rejected).status()).toBe(409);
      await expect(page.getByRole('heading', { name: '資料版本衝突', exact: true })).toBeVisible();
      const conflicted = await readStore(page);
      expect(conflicted.classes[0].students[0].pet.fullness).toBe(78);
      await page.clock.fastForward(2 * HOUR);
      await resumeSignals(page, true);
      expect(await readStore(page)).toEqual(conflicted);
      expect(writes).toHaveLength(1);
      expect(await owner.loadState(setup.workspaceId)).toEqual(remote);
    } finally { releasePut(); }
  });

  test('workspace switching uses the loaded workspace clock and never reuses the previous pet state', async ({ page }) => {
    const source = await seed('switch-source', 2 * HOUR);
    const target = await seed('switch-target', 30 * MINUTE, { fullness: 90 });
    await page.clock.install({ time: MONDAY });
    await openWorkspace(page, owner, source.workspaceId);
    const sourceSaved = await expectSavedFullness(source, 76);
    await waitForBackendSync(page);
    await switchWorkspaceViaUi(page, target.workspaceId);
    await openPets(page);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '90');
    await page.clock.fastForward(31 * MINUTE);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '88');
    const targetSaved = await expectSavedFullness(target, 88);
    expect(targetSaved.data?.classes[0].lastPetDecayAt).toBe(MONDAY + 30 * MINUTE);
    expect(await owner.loadState(source.workspaceId)).toEqual(sourceSaved);
    await waitForBackendSync(page);
    await switchWorkspaceViaUi(page, source.workspaceId);
    await openPets(page);
    await expect(fullnessMeter(page)).toHaveAttribute('aria-valuenow', '76');
    await resumeSignals(page);
    expect(await owner.loadState(source.workspaceId)).toEqual(sourceSaved);
    expect(await owner.loadState(target.workspaceId)).toEqual(targetSaved);
  });
});
