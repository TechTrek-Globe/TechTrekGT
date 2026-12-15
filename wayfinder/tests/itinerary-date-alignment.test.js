import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { polandJourney } from '../src/data/poland-2026.js';
import {
  getTripTodayIso,
  resolveActiveTripDay,
  resolveActiveStopForDate
} from '../src/utils/itineraryTimeline.js';

describe('Wayfinder itinerary current trip-date alignment', () => {
  const days = polandJourney.itinerary;
  const route = polandJourney.route;

  it('formats YYYY-MM-DD in Europe/Warsaw timezone across UTC midnight boundaries', () => {
    // 2026-12-04 23:30 UTC is already 2026-12-05 00:30 CET in Poland
    assert.equal(getTripTodayIso(new Date('2026-12-04T23:30:00Z')), '2026-12-05');
    // 2026-12-04 01:30 UTC is 2026-12-04 02:30 CET in Poland (even though Dec 3 evening in US Eastern)
    assert.equal(getTripTodayIso(new Date('2026-12-04T01:30:00Z')), '2026-12-04');
  });

  it('resolves pre-trip dates to upcoming Day 1 with zero past days', () => {
    const state = resolveActiveTripDay(days, new Date('2026-11-20T12:00:00Z'));
    assert.equal(state.status, 'upcoming');
    assert.equal(state.targetDay, 1);
    assert.equal(state.todayDay, null);
    assert.deepEqual(state.pastDayNumbers, []);

    const stopState = resolveActiveStopForDate(route, days, new Date('2026-11-20T12:00:00Z'));
    assert.equal(stopState.activeStopId, 'krakow');
    assert.equal(stopState.pastStopIds.size, 0);
  });

  it('aligns to the exact active trip day mid-trip and marks earlier days and stops as past', () => {
    // Dec 8, 2026 is Day 5 in Wroclaw (Days 1-4 are past; Krakow Days 1-3 are completely past)
    const state = resolveActiveTripDay(days, new Date('2026-12-08T12:00:00Z'));
    assert.equal(state.status, 'active');
    assert.equal(state.targetDay, 5);
    assert.equal(state.todayDay, 5);
    assert.equal(state.todayIso, '2026-12-08');
    assert.deepEqual(state.pastDayNumbers, [1, 2, 3, 4]);

    const stopState = resolveActiveStopForDate(route, days, new Date('2026-12-08T12:00:00Z'));
    assert.equal(stopState.activeStopId, 'wroclaw');
    assert.equal(stopState.pastStopIds.has('krakow'), true);
    assert.equal(stopState.pastStopIds.has('wroclaw'), false);
    assert.equal(stopState.pastStopIds.has('gdansk'), false);
  });

  it('aligns to final Day 10 and Gdansk stop after the trip window has completed', () => {
    const state = resolveActiveTripDay(days, new Date('2026-12-14T12:00:00Z'));
    assert.equal(state.status, 'completed');
    assert.equal(state.targetDay, 10);
    assert.equal(state.todayDay, null);
    assert.equal(state.pastDayNumbers.length, 10);

    const stopState = resolveActiveStopForDate(route, days, new Date('2026-12-14T12:00:00Z'));
    assert.equal(stopState.activeStopId, 'gdansk');
    assert.equal(stopState.pastStopIds.has('gdansk'), true);
  });
});
