import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDecay, countDecayPeriods, getSettingsImpactPreview } from '../src/store/calculations/decay';
import * as facade from '../src/store/utils';
import { createEnrolledStudent } from '../src/studentEnrollment';
import type { AppData } from '../src/store/types';

const HOUR = 60 * 60 * 1000;
const now = new Date(2026, 10, 16, 12).getTime();
const fixture = (): AppData => ({
  currentClassId: 'A', lastOpened: now,
  settings: { decayAmount: 2, decayType: 'hourly', petCareMode: 'rest', pauseDecayOnWeekends: false },
  classes: ['A', 'B'].map(id => ({ id, name: id, students: [createEnrolledStudent({ id: '100', name: `Synthetic ${id}` })] })),
});

test('legacy utils exports remain the same calculation functions without a second implementation', () => {
  assert.equal(facade.applyDecay, applyDecay);
  assert.equal(facade.countDecayPeriods, countDecayPeriods);
  assert.equal(facade.getSettingsImpactPreview, getSettingsImpactPreview);
});

test('decay counting retains local calendar weekends and partial interval boundaries', () => {
  const friday = new Date(2026, 10, 13, 12).getTime();
  assert.equal(new Date(friday).getDay(), 5);
  const monday = new Date(2026, 10, 16, 12).getTime();
  assert.equal(countDecayPeriods(friday, monday, HOUR, true), 24);
  assert.equal(countDecayPeriods(friday, monday, HOUR, false), 72);
  assert.equal(countDecayPeriods(now, now + HOUR - 1, HOUR, false), 0);
  assert.equal(countDecayPeriods(now, now - HOUR, HOUR, true), 0);
});

test('no-op decay retains data identity, while rest-mode recovery changes only necessary student state', () => {
  const data = fixture();
  const before = structuredClone(data);
  assert.equal(applyDecay(data, now + HOUR - 1), data);
  assert.deepEqual(data, before);
  data.classes[0].students[0].pet.isDead = true;
  data.classes[1].archivedAt = now - HOUR;
  data.classes[1].students[0].pet.isDead = true;
  const recovered = applyDecay(data, now);
  assert.equal(recovered.classes[0].students[0].pet.isDead, false);
  assert.equal(data.classes[0].students[0].pet.isDead, true);
  assert.equal(recovered.classes[1], data.classes[1]);
  assert.equal(recovered.classes[1].students[0].pet.isDead, true);
});

test('elapsed decay preserves archived snapshots, progress clocks and class-local matching student IDs', () => {
  const data = fixture();
  data.classes[1].archivedAt = now - HOUR;
  const before = structuredClone(data);
  const result = applyDecay(data, now + 2 * HOUR + 123);
  assert.notEqual(result, data);
  assert.equal(result.lastOpened, now + 2 * HOUR);
  assert.equal(result.classes[0].lastPetDecayAt, now + 2 * HOUR);
  assert.equal(result.classes[0].students[0].pet.fullness, 76);
  assert.equal(result.classes[1], data.classes[1]);
  assert.equal(result.classes[1].students[0].pet.fullness, 80);
  assert.deepEqual(data, before);
});

test('class cursors prevent scoped teacher decay replay while an unseen legacy class catches up', () => {
  const data = fixture();
  const archived = { ...data.classes[1], id: 'archive', archivedAt: now - HOUR, lastPetDecayAt: now - HOUR };
  const teacherData = { ...data, classes: [data.classes[0]] };
  const teacherResult = applyDecay(teacherData, now + 2 * HOUR + 10 * 60_000);
  assert.equal(teacherResult.classes[0].students[0].pet.fullness, 76);
  assert.equal(teacherResult.classes[0].lastPetDecayAt, now + 2 * HOUR);

  // A scoped teacher save replaces A, while the server preserves the global
  // clock and the other classes that the teacher cannot read.
  const merged = { ...data, classes: [teacherResult.classes[0], data.classes[1], archived] };
  const ownerResult = applyDecay(merged, now + 2 * HOUR + 20 * 60_000);
  assert.equal(ownerResult.lastOpened, now + 2 * HOUR);
  assert.equal(ownerResult.classes[0], teacherResult.classes[0]);
  assert.equal(ownerResult.classes[0].students[0].pet.fullness, 76);
  assert.equal(ownerResult.classes[1].students[0].pet.fullness, 76);
  assert.equal(ownerResult.classes[1].lastPetDecayAt, now + 2 * HOUR);
  assert.equal(ownerResult.classes[2], archived);

  const nextHour = applyDecay(ownerResult, now + 3 * HOUR);
  assert.deepEqual(nextHour.classes.slice(0, 2).map(item => item.students[0].pet.fullness), [74, 74]);
  assert.equal(nextHour.classes[2], archived);
});

test('scoped teacher decay preserves the workspace clock and settled checks retain data identity', () => {
  const data = fixture();
  data.classes = [data.classes[0]];
  const options = { advanceWorkspaceClock: false };
  const result = applyDecay(data, now + 2 * HOUR + 10 * 60_000, options);
  assert.notEqual(result, data);
  assert.equal(result.lastOpened, data.lastOpened);
  assert.equal(result.classes[0].lastPetDecayAt, now + 2 * HOUR);
  assert.equal(result.classes[0].students[0].pet.fullness, 76);
  assert.equal(applyDecay(result, now + 2 * HOUR + 20 * 60_000, options), result);
  const nextHour = applyDecay(result, now + 3 * HOUR, options);
  assert.equal(nextHour.lastOpened, data.lastOpened);
  assert.equal(nextHour.classes[0].lastPetDecayAt, now + 3 * HOUR);
  assert.equal(nextHour.classes[0].students[0].pet.fullness, 74);
});

test('each class catches up independently of a newer workspace clock and a future class clock', () => {
  const data = fixture();
  data.lastOpened = now + 3 * HOUR;
  data.classes[0].lastPetDecayAt = now;
  data.classes[1].lastPetDecayAt = now + 4 * HOUR;
  const before = structuredClone(data);
  const result = applyDecay(data, now + 3 * HOUR + 30 * 60_000);
  assert.equal(result.lastOpened, data.lastOpened);
  assert.equal(result.classes[0].students[0].pet.fullness, 74);
  assert.equal(result.classes[0].lastPetDecayAt, now + 3 * HOUR);
  assert.equal(result.classes[1], data.classes[1]);
  assert.equal(result.classes[1].students[0].pet.fullness, 80);
  assert.equal(result.classes[1].lastPetDecayAt, now + 4 * HOUR);
  assert.deepEqual(data, before);
  assert.equal(applyDecay(result, now + 3 * HOUR + 45 * 60_000), result);
});

test('frequent checks retain class interval remainders and invalid cursors use the legacy clock', () => {
  const data = fixture();
  data.classes[0].lastPetDecayAt = Number.NaN;
  data.classes[1].lastPetDecayAt = Number.POSITIVE_INFINITY;
  let result = data;
  for (let minute = 1; minute <= 120; minute += 1) {
    const previous = result;
    result = applyDecay(result, now + minute * 60_000);
    if (minute % 60 !== 0) assert.equal(result, previous);
    const periods = Math.floor(minute / 60);
    assert.equal(result.lastOpened, now + periods * HOUR);
    assert.deepEqual(result.classes.map(item => item.students[0].pet.fullness), [80 - periods * 2, 80 - periods * 2]);
    if (periods > 0) {
      assert.deepEqual(result.classes.map(item => item.lastPetDecayAt), [now + periods * HOUR, now + periods * HOUR]);
    }
  }
});

test('weekend pause and zero decay consume class intervals without charging them later', () => {
  const saturday = new Date(2026, 10, 28, 9).getTime();
  for (const settings of [
    { decayAmount: 2, pauseDecayOnWeekends: true },
    { decayAmount: 0, pauseDecayOnWeekends: false },
  ]) {
    const data = fixture();
    data.lastOpened = saturday;
    data.settings = { ...data.settings!, ...settings };
    const result = applyDecay(data, saturday + 2 * HOUR + 15 * 60_000);
    assert.deepEqual(result.classes.map(item => item.students[0].pet.fullness), [80, 80]);
    assert.deepEqual(result.classes.map(item => item.lastPetDecayAt), [saturday + 2 * HOUR, saturday + 2 * HOUR]);
    const resumed = { ...result, settings: { ...result.settings!, decayAmount: 2, pauseDecayOnWeekends: false } };
    assert.equal(applyDecay(resumed, saturday + 2 * HOUR + 30 * 60_000), resumed);
    const nextHour = applyDecay(resumed, saturday + 3 * HOUR);
    assert.deepEqual(nextHour.classes.map(item => item.students[0].pet.fullness), [78, 78]);
  }
});

test('daily class cursors retain incomplete days and preserve archived clocks', () => {
  const data = fixture();
  data.settings = { ...data.settings!, decayType: 'daily' };
  data.classes[0].lastPetDecayAt = now;
  data.classes[1].lastPetDecayAt = now - 48 * HOUR;
  data.classes[1].archivedAt = now;
  const result = applyDecay(data, now + 25 * HOUR);
  assert.equal(result.lastOpened, now + 24 * HOUR);
  assert.equal(result.classes[0].lastPetDecayAt, now + 24 * HOUR);
  assert.equal(result.classes[0].students[0].pet.fullness, 78);
  assert.equal(result.classes[1], data.classes[1]);
  assert.equal(applyDecay(result, now + 47 * HOUR), result);
  const nextDay = applyDecay(result, now + 48 * HOUR);
  assert.equal(nextDay.classes[0].students[0].pet.fullness, 76);
  assert.equal(nextDay.classes[0].lastPetDecayAt, now + 48 * HOUR);
  assert.equal(nextDay.classes[1], data.classes[1]);
});

test('settings preview keeps existing upgrade economics and never mutates learner state', () => {
  const students = fixture().classes.map(item => item.students[0]);
  students[0] = { ...students[0], points: 0, pet: { ...students[0].pet, fullness: 20 } };
  students[1] = { ...students[1], pet: { ...students[1].pet, fullness: 100, level: 10 } };
  const before = structuredClone(students);
  assert.deepEqual(getSettingsImpactPreview(students, {
    decayAmount: 2, decayType: 'daily', pauseDecayOnWeekends: false, feedCost: 10, feedGain: 20,
  }, 14, now), {
    currentAverageFullness: 60, projectedAverageFullness: 46, sevenDayDecay: 14,
    estimatedUpgradeActions: 7, estimatedUpgradeDays: 7,
  });
  assert.deepEqual(students, before);
  assert.deepEqual(getSettingsImpactPreview([], {
    decayAmount: 2, decayType: 'daily', pauseDecayOnWeekends: false, feedCost: 10, feedGain: 20,
  }, 0, now), { currentAverageFullness: 0, projectedAverageFullness: 0, sevenDayDecay: 0, estimatedUpgradeActions: 0, estimatedUpgradeDays: 0 });
});
