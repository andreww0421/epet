import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { Miniflare } from 'miniflare';
import { AuthService, type AuthSessionEnvelope } from '../server/auth';
import { createApiHandler } from '../server/api';
import { createCsrfToken } from '../server/middleware/csrf';
import { JsonWorkspaceRepository } from '../server/repository';
import { D1WorkspaceRepository } from '../worker/repository';
import { applyDecay } from '../src/store/calculations/decay';
import { normalizeAppData } from '../src/store/utils';
import type { AppData } from '../src/store/types';
import type { StoredWorkspace } from '../server/contracts';

const NOW = Date.parse('2026-11-30T04:00:00Z');
const HOUR = 3_600_000;
const ORIGIN = 'https://synthetic-decay.example.test';
const PASSWORD = 'synthetic decay password 2026';
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
type Client = AuthSessionEnvelope & { csrf: string };

const applyMigrations = async (db: D1Database) => {
  for (const file of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
    let statements: string[] = [];
    let trigger = false;
    for (const raw of (await readFile(join('migrations', file), 'utf8')).split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('--')) continue;
      if (/^CREATE\s+TRIGGER\b/i.test(line)) trigger = true;
      statements.push(raw);
      if (trigger ? /^END;$/i.test(line) : line.endsWith(';')) {
        await db.prepare(statements.join('\n')).run();
        statements = []; trigger = false;
      }
    }
    assert.equal(statements.length, 0, `Incomplete migration ${file}`);
  }
};

for (const adapter of ['node', 'd1'] as const) {
  test(`${adapter}: scoped decay survives persistence, projection, reload, conflict, export, import and revision restore`, async () => {
    let dispose: (() => Promise<void>) | undefined;
    let database: D1Database | undefined;
    let file: string | undefined;
    try {
      let repository: JsonWorkspaceRepository | D1WorkspaceRepository;
      if (adapter === 'd1') {
        const miniflare = new Miniflare({ modules: true,
          script: 'export default { fetch() { return new Response("synthetic"); } }', d1Databases: ['DB'] });
        dispose = () => miniflare.dispose();
        database = await miniflare.getD1Database('DB') as unknown as D1Database;
        await applyMigrations(database);
        repository = new D1WorkspaceRepository(database);
      } else {
        const directory = await mkdtemp(join(tmpdir(), 'epet-pet-decay-'));
        file = join(directory, 'data.json');
        dispose = () => rm(directory, { recursive: true, force: true });
        repository = new JsonWorkspaceRepository(file);
      }
      const auth = new AuthService(repository, { passwordIterations: 10 });
      const client = (envelope: AuthSessionEnvelope): Client => ({ ...envelope, csrf: createCsrfToken() });
      const data = normalizeAppData({ lastOpened: NOW - 2 * HOUR, currentClassId: 'A',
        settings: { inclusiveMode: false, pauseDecayOnWeekends: false, decayAmount: 2, decayType: 'hourly' },
        classes: ['A', 'B', 'archived'].map(id => ({ id, name: `Synthetic ${id}`,
          ...(id === 'archived' ? { archivedAt: NOW - HOUR, lastPetDecayAt: NOW - 3 * HOUR } : {}),
          students: [{ id: '100', name: id === 'B' ? 'PRIVATE_DECAY_B' : `Synthetic ${id}`,
            points: 100, pet: { type: 'cat', level: 2, fullness: 80, happiness: 80 } }],
          examRecords: [{ id: `exam-${id}`, title: 'Synthetic exam', examDate: '2026-11-30',
            items: [{ id: 'math', name: 'Math', maxScore: 100 }],
            results: [{ studentId: '100', scores: { math: 84 }, updatedAt: NOW }], createdAt: NOW, updatedAt: NOW }],
        })) }, NOW);
      const owner = client(await auth.register({ email: 'decay-owner@example.test', password: PASSWORD,
        displayName: 'Synthetic owner', workspaceName: 'Synthetic decay', initialWorkspaceData: data }));
      const workspaceId = owner.session.activeWorkspaceId!;
      const invitation = await auth.createWorkspaceInvitation(owner.sessionToken, workspaceId,
        'decay-teacher@example.test', 'teacher', ['A', 'archived']);
      const teacher = client(await auth.acceptWorkspaceInvitation(invitation.token, 'Synthetic teacher', PASSWORD));
      const handler = createApiHandler(repository, { auth: { passwordIterations: 10 } });
      const request = (who: Client, path: string, method = 'GET', body?: unknown) => handler(new Request(`${ORIGIN}/api/v1${path}`, {
        method, headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-epet-workspace': workspaceId,
          cookie: `__Host-epet_session=${who.sessionToken}; __Host-epet_csrf=${who.csrf}`, 'x-csrf-token': who.csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const parse = async (response: Response): Promise<StoredWorkspace> => {
        const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); return body;
      };
      const before = wire(await repository.get(workspaceId));
      const scoped = await parse(await request(teacher, '/state'));
      assert.ok(scoped.data);
      assert.equal(JSON.stringify(scoped).includes('PRIVATE_DECAY_B'), false);
      const draft = applyDecay(scoped.data, NOW, { advanceWorkspaceClock: false });
      const saved = await parse(await request(teacher, '/state', 'PUT', { data: draft, baseRevision: scoped.revision }));
      assert.equal(JSON.stringify(saved).includes('PRIVATE_DECAY_B'), false);
      assert.equal(saved.data?.classes[0].students[0].pet.fullness, 76);
      assert.equal(saved.data?.classes[0].lastPetDecayAt, NOW);
      assert.equal(saved.data?.lastOpened, before.data?.lastOpened);
      const legacyDraft = wire(saved.data!);
      for (const classroom of legacyDraft.classes) delete classroom.lastPetDecayAt;
      legacyDraft.classes[0].students[0].points += 1;
      const legacySaved = await parse(await request(teacher, '/state', 'PUT', {
        data: legacyDraft, baseRevision: saved.revision,
      }));
      assert.equal(legacySaved.data?.classes[0].lastPetDecayAt, NOW, 'old clients cannot erase a settled class clock');
      assert.equal(legacySaved.data?.classes[0].students[0].pet.fullness, 76);
      const current = wire(await repository.get(workspaceId));
      assert.deepEqual(current.data?.classes[1], before.data?.classes[1]);
      assert.deepEqual(current.data?.classes[2], before.data?.classes[2]);
      const reload = () => database ? new D1WorkspaceRepository(database, { readMode: 'normalized' })
        : new JsonWorkspaceRepository(file!);
      assert.deepEqual(wire(await reload().get(workspaceId)), current);
      const again = await parse(await request(teacher, '/state'));
      assert.ok(again.data);
      assert.equal(applyDecay(again.data, NOW, { advanceWorkspaceClock: false }), again.data);
      const conflict = await request(teacher, '/state', 'PUT', { data: draft, baseRevision: scoped.revision });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.text()).includes('PRIVATE_DECAY_B'), false);
      assert.deepEqual(wire(await repository.get(workspaceId)), current);
      const exported = await request(owner, '/privacy/export');
      assert.equal(exported.status, 200);
      assert.equal((await exported.json()).activeWorkspace.state.classes[0].lastPetDecayAt, NOW);

      const restoreStarted = Date.now();
      const restored = await parse(await request(owner, `/revisions/${saved.revision}/restore`, 'POST'));
      assert.ok(restored.data);
      assert.equal(restored.data.classes[0].students[0].pet.fullness, 76);
      assert.ok(restored.data.classes[0].lastPetDecayAt! >= restoreStarted);
      assert.equal(applyDecay(restored.data, restored.data.lastOpened), restored.data);
      assert.deepEqual(restored.data.classes[2], before.data?.classes[2]);
      assert.deepEqual(restored.data.classes[0].examRecords, before.data?.classes[0].examRecords);
      const imported = await parse(await request(owner, '/workspace/import', 'POST', { data: current.data,
        expectedRevision: restored.revision, confirmation: 'IMPORT WORKSPACE', acknowledgeReplacement: true }));
      assert.ok(imported.data);
      assert.equal(imported.data.classes[0].students[0].pet.fullness, 76);
      assert.equal(imported.data.classes[0].lastPetDecayAt, imported.data.lastOpened);
      assert.equal(applyDecay(imported.data, imported.data.lastOpened), imported.data);
      assert.deepEqual(imported.data.classes[2], before.data?.classes[2]);
      assert.deepEqual(wire(await reload().get(workspaceId)), wire(imported));
      const oldOwner = wire(imported.data);
      for (const classroom of oldOwner.classes) delete classroom.lastPetDecayAt;
      const ownerSaved = await parse(await request(owner, '/state', 'PUT', { data: oldOwner, baseRevision: imported.revision }));
      assert.equal(ownerSaved.data?.classes[0].lastPetDecayAt, imported.data.classes[0].lastPetDecayAt);
      assert.equal(ownerSaved.data?.classes[0].students[0].pet.fullness, 76);
      assert.deepEqual(ownerSaved.data?.classes[2], before.data?.classes[2]);
      const forgedArchive = wire(ownerSaved.data!);
      delete forgedArchive.classes[2].lastPetDecayAt;
      forgedArchive.classes[2].students[0].points += 1;
      const rejected = await request(owner, '/state', 'PUT', { data: forgedArchive, baseRevision: ownerSaved.revision });
      assert.equal(rejected.status, 403, 'omitting clock metadata must not permit changing archived student data');
      assert.deepEqual(wire(await repository.get(workspaceId)), wire(ownerSaved));
    } finally { await dispose?.(); }
  });
}
