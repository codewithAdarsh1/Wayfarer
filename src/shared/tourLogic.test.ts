import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyRealLegMetricsToStops,
  buildGoogleMapsDirectionsUrl,
  createEmptyPreferences,
  createSavedTourPlan,
  distanceToNearestStopMeters,
  estimateWalkingMinutes,
  extractBase64AudioPayload,
  filterAndSortSavedTours,
  formatDistance,
  formatDuration,
  formatGeolocationError,
  formatLocationAccuracy,
  geoCacheKey,
  haversineDistanceMeters,
  isCoarseLocationAccuracy,
  isQuotaExceededPayload,
  mergePreferences,
  moveStopInList,
  normalizeCoordinates,
  optimizeWalkingOrder,
  quantizeRouteOrigin,
  recalculateStopLegTimes,
  reverseStopList,
  sanitizeTourTheme,
  shouldIncludeOriginInRoute,
  shouldRefineLiveLocation,
  validatePromptInput,
} from './tourLogic.ts';
import type { LandmarkStop, PathQualityReport } from './types.ts';

test('normalizeCoordinates clamps latitude and wraps longitudes into [-180, 180]', () => {
  const res = normalizeCoordinates(120, -280.42);
  assert.deepEqual(res, { lat: 90, lng: 79.58 });
  const wrappedEast = normalizeCoordinates(35, 200);
  assert.deepEqual(wrappedEast, { lat: 35, lng: -160 });
});

test('geoCacheKey quantizes nearby coordinates onto shared grid', () => {
  const a = geoCacheKey(37.77491, -122.41942, 3);
  const b = geoCacheKey(37.77489, -122.41944, 3);
  assert.equal(a, b);
});

test('haversineDistanceMeters and estimateWalkingMinutes compute realistic walking times', () => {
  const ferry = { lat: 37.7955, lng: -122.3937 };
  const coit = { lat: 37.8024, lng: -122.4058 };
  const dist = haversineDistanceMeters(ferry, coit);
  assert.ok(dist > 1100 && dist < 1600, `Expected ~1300m, got ${dist}`);
  const mins = estimateWalkingMinutes(dist);
  assert.ok(mins >= 14 && mins <= 22, `Expected ~17 mins, got ${mins}`);
});

test('optimizeWalkingOrder orders stops by nearest neighbor without backtracking', () => {
  const origin = { lat: 37.7749, lng: -122.4194 };
  const farStop: LandmarkStop = {
    id: 'far',
    name: 'Golden Gate Bridge',
    latitude: 37.8199,
    longitude: -122.4783,
  };
  const nearStop: LandmarkStop = {
    id: 'near',
    name: 'Civic Center Plaza',
    latitude: 37.7793,
    longitude: -122.4193,
  };
  const midStop: LandmarkStop = {
    id: 'mid',
    name: 'Palace of Fine Arts',
    latitude: 37.8029,
    longitude: -122.4484,
  };

  const ordered = optimizeWalkingOrder(origin, [farStop, midStop, nearStop]);
  assert.deepEqual(
    ordered.map((s) => s.id),
    ['near', 'mid', 'far']
  );
  assert.ok(ordered.every((s) => typeof s.walkingMinutesFromPrev === 'number' && s.walkingMinutesFromPrev > 0));
});

test('mergePreferences deduplicates case-insensitively and preserves existing values', () => {
  const initial = createEmptyPreferences();
  const step1 = mergePreferences(initial, {
    likes: ['Architecture', 'coffee'],
    dislikes: ['Crowded places'],
    pace: 'brisk',
    duration: 'extended',
    voiceName: 'Zephyr',
  });
  const step2 = mergePreferences(step1, {
    likes: ['architecture', 'Parks'],
    visited: ['Coit Tower'],
  });
  assert.deepEqual(step2.likes, ['Architecture', 'coffee', 'Parks']);
  assert.deepEqual(step2.dislikes, ['Crowded places']);
  assert.deepEqual(step2.visited, ['Coit Tower']);
  assert.equal(step2.pace, 'brisk');
  assert.equal(step2.duration, 'extended');
  assert.equal(step2.voiceName, 'Zephyr');
});

test('validatePromptInput rejects blank inputs and normalizes whitespace', () => {
  const empty = validatePromptInput('   \n  ');
  assert.equal(empty.valid, false);
  const ok = validatePromptInput('  Walk   around   North Beach  ');
  assert.equal(ok.valid, true);
  assert.equal(ok.cleaned, 'Walk around North Beach');
});

test('formatDistance and formatDuration produce human-readable strings', () => {
  assert.equal(formatDistance(450), '450 m');
  assert.equal(formatDistance(2350), '2.35 km');
  assert.equal(formatDuration(15 * 60000), '15 min');
  assert.equal(formatDuration(75 * 60000), '1 hr 15 min');
});

test('isQuotaExceededPayload detects 429 and Maps quota tokens', () => {
  assert.equal(isQuotaExceededPayload(429, {}), true);
  assert.equal(isQuotaExceededPayload(403, { error: { status: 'RESOURCE_EXHAUSTED' } }), true);
  assert.equal(isQuotaExceededPayload(200, { address: 'San Francisco' }), false);
});

test('extractBase64AudioPayload strips codec-tagged data URL prefixes and normalizes MIME type', () => {
  const webmOpus = extractBase64AudioPayload(
    'data:audio/webm;codecs=opus;base64,SGVsbG8=',
    'audio/webm;codecs=opus'
  );
  assert.deepEqual(webmOpus, {
    base64Data: 'SGVsbG8=',
    mimeType: 'audio/webm',
  });

  const mp4 = extractBase64AudioPayload('data:audio/mp4;base64, V29ybGQ= ');
  assert.deepEqual(mp4, {
    base64Data: 'V29ybGQ=',
    mimeType: 'audio/mp4',
  });
});

test('shouldIncludeOriginInRoute checks proximity and quantizeRouteOrigin dampens GPS jitter', () => {
  const timesSquare = { lat: 40.758, lng: -73.9855 };
  const bryantPark: LandmarkStop = {
    id: 'bryant',
    name: 'Bryant Park',
    latitude: 40.7536,
    longitude: -73.9832,
  };
  const goldenGate: LandmarkStop = {
    id: 'ggb',
    name: 'Golden Gate Bridge',
    latitude: 37.8199,
    longitude: -122.4783,
  };

  assert.equal(shouldIncludeOriginInRoute(timesSquare, [bryantPark]), true);
  assert.equal(shouldIncludeOriginInRoute(timesSquare, [goldenGate]), false);
  assert.equal(shouldIncludeOriginInRoute(timesSquare, []), false);
  assert.equal(
    shouldIncludeOriginInRoute({ lat: 40.75361, lng: -73.98321 }, [bryantPark]),
    false
  );

  assert.equal(
    quantizeRouteOrigin({ lat: 40.75802, lng: -73.98541 }),
    quantizeRouteOrigin({ lat: 40.75804, lng: -73.98539 })
  );
  assert.equal(quantizeRouteOrigin(null), 'none');
  assert.match(formatGeolocationError(1), /blocked/i);
  assert.match(formatGeolocationError(3), /timed out/i);
});

test('moveStopInList and recalculateStopLegTimes reorder stops cleanly', () => {
  const stops: LandmarkStop[] = [
    { id: 'a', name: 'Stop A', latitude: 40.758, longitude: -73.9855 },
    { id: 'b', name: 'Stop B', latitude: 40.7536, longitude: -73.9832 },
    { id: 'c', name: 'Stop C', latitude: 40.7587, longitude: -73.9787 },
  ];
  const moved = moveStopInList(stops, 2, 'up');
  assert.deepEqual(
    moved.map((s) => s.id),
    ['a', 'c', 'b']
  );
  assert.equal(moved[0].walkingMinutesFromPrev, 0);
  assert.ok((moved[1].walkingMinutesFromPrev ?? 0) > 0);
  const withOrigin = recalculateStopLegTimes(moved, { lat: 40.761, lng: -73.988 });
  assert.ok((withOrigin[0].walkingMinutesFromPrev ?? 0) > 0);
});

test('createSavedTourPlan and filterAndSortSavedTours manage saved itineraries', () => {
  const stop: LandmarkStop = {
    id: 'bryant',
    name: 'Bryant Park',
    latitude: 40.7536,
    longitude: -73.9832,
  };
  const planA = createSavedTourPlan({
    id: 't1',
    title: 'Midtown Landmarks',
    areaLabel: 'Manhattan, New York',
    center: { lat: 40.758, lng: -73.9855 },
    stops: [stop],
    routeSummary: { distanceMeters: 1200, durationMillis: 900000 },
    savedAt: 1000,
  });
  const planB = {
    ...createSavedTourPlan({
      id: 't2',
      areaLabel: 'Brooklyn, New York',
      center: { lat: 40.678, lng: -73.944 },
      stops: [stop],
      routeSummary: null,
      tourTheme: 'Bridge Promenade',
      savedAt: 2000,
    }),
    favorite: true,
  };

  assert.equal(planB.title, 'Bridge Promenade');
  const sorted = filterAndSortSavedTours([planA, planB], '', 'all');
  assert.deepEqual(sorted.map((t) => t.id), ['t2', 't1']);
  const favOnly = filterAndSortSavedTours([planA, planB], 'brooklyn', 'favorites');
  assert.deepEqual(favOnly.map((t) => t.id), ['t2']);
});

test('GPS accuracy helpers detect coarse IP estimates and refine when lock tightens', () => {
  assert.equal(isCoarseLocationAccuracy(2500), true);
  assert.equal(isCoarseLocationAccuracy(35), false);
  assert.equal(isCoarseLocationAccuracy(null), false);

  assert.equal(shouldRefineLiveLocation(null, 3500, false), true);
  assert.equal(shouldRefineLiveLocation(3500, 45, true), true);
  assert.equal(shouldRefineLiveLocation(250, 60, true), true);
  assert.equal(shouldRefineLiveLocation(25, 22, true), false);

  assert.equal(formatLocationAccuracy(3500), '±3.5 km');
  assert.equal(formatLocationAccuracy(42), '±42 m');
  assert.equal(formatLocationAccuracy(null), null);
});

test('optimizeWalkingOrder applies 2-opt refinement and avoids noisy hazard corridors in quiet mode', () => {
  const origin = { lat: 37.77, lng: -122.42 };
  const nw: LandmarkStop = { id: 'nw', name: 'NW', latitude: 37.78, longitude: -122.42 };
  const ne: LandmarkStop = { id: 'ne', name: 'NE', latitude: 37.78, longitude: -122.41 };
  const se: LandmarkStop = { id: 'se', name: 'SE', latitude: 37.77, longitude: -122.41 };

  const loop = optimizeWalkingOrder(origin, [ne, nw, se], { roundTrip: true });
  const ids = loop.map((s) => s.id);
  // Either perimeter clockwise or counter-clockwise — never crossing diagonally through the square
  assert.ok(
    (ids[0] === 'nw' && ids[1] === 'ne' && ids[2] === 'se') ||
      (ids[0] === 'se' && ids[1] === 'ne' && ids[2] === 'nw'),
    `Unexpected crossing loop order: ${ids.join(' -> ')}`
  );

  // Place a severe noisy hazard right between origin and NW so quiet mode visits SE first
  const hazard: PathQualityReport = {
    id: 'h1',
    category: 'noisy',
    severity: 3,
    latitude: 37.775,
    longitude: -122.42,
    radiusMeters: 250,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    confirmations: 3,
    clearedVotes: 0,
    verifiedOnSite: true,
  };
  const quietOrder = optimizeWalkingOrder(origin, [nw, ne, se], {
    reports: [hazard],
    profile: 'quiet',
  });
  assert.equal(quietOrder[0].id, 'se');
});

test('applyRealLegMetricsToStops, reverseStopList, and buildGoogleMapsDirectionsUrl behave accurately', () => {
  const stops: LandmarkStop[] = [
    { id: 'a', name: 'A', latitude: 37.775, longitude: -122.42 },
    { id: 'b', name: 'B', latitude: 37.779, longitude: -122.415 },
  ];
  const withLegs = applyRealLegMetricsToStops(
    stops,
    [
      { distanceMeters: 420, durationMillis: 300000, steps: [] },
      { distanceMeters: 860, durationMillis: 600000, steps: [] },
    ],
    true,
    'moderate'
  );
  assert.equal(withLegs[0].legDistanceMeters, 420);
  assert.equal(withLegs[0].walkingMinutesFromPrev, 5);
  assert.equal(withLegs[1].legDistanceMeters, 860);
  assert.equal(withLegs[1].walkingMinutesFromPrev, 10);

  const reversed = reverseStopList(stops);
  assert.deepEqual(
    reversed.map((s) => s.id),
    ['b', 'a']
  );

  const url = buildGoogleMapsDirectionsUrl(stops, { lat: 37.773, lng: -122.422 }, true);
  assert.ok(url && url.includes('travelmode=walking'));
  assert.ok(url && url.includes('origin=37.773%2C-122.422'));
  assert.ok(url && url.includes('destination=37.773%2C-122.422'));
});

test('distanceToNearestStopMeters and sanitizeTourTheme filter generic lowercase labels', () => {
  const stops: LandmarkStop[] = [
    { id: '1', name: 'Stop 1', latitude: 26.462, longitude: 87.272 },
    { id: '2', name: 'Stop 2', latitude: 26.452, longitude: 87.271 },
  ];
  const dist = distanceToNearestStopMeters({ lat: 26.4525, lng: 87.271 }, stops);
  assert.ok(dist !== null && dist < 100);
  assert.equal(distanceToNearestStopMeters(null, stops), null);

  assert.equal(sanitizeTourTheme('quiet'), undefined);
  assert.equal(sanitizeTourTheme('route', 'Fallback Walk'), 'Fallback Walk');
  assert.equal(sanitizeTourTheme('abc'), undefined);
  assert.equal(sanitizeTourTheme('cafes'), undefined);
  assert.equal(sanitizeTourTheme('hidden courtyards walk'), 'Hidden courtyards walk');
});

test('optimizeWalkingOrder respects fixedStart and fixedEnd anchors while optimizing intermediate stops', () => {
  const origin = { lat: 37.7955, lng: -122.3937 };
  const ferry: LandmarkStop = {
    id: 'start',
    name: 'Ferry Building',
    latitude: 37.7955,
    longitude: -122.3937,
    isAnchoredStart: true,
  };
  const midFar: LandmarkStop = {
    id: 'mid-far',
    name: 'Coit Tower',
    latitude: 37.8024,
    longitude: -122.4058,
  };
  const midNear: LandmarkStop = {
    id: 'mid-near',
    name: 'Transamerica Pyramid',
    latitude: 37.7952,
    longitude: -122.4028,
  };
  const wharf: LandmarkStop = {
    id: 'end',
    name: "Fisherman's Wharf",
    latitude: 37.808,
    longitude: -122.4177,
    isAnchoredEnd: true,
  };

  // Pass intentionally scrambled intermediate stops
  const ordered = optimizeWalkingOrder(origin, [ferry, midFar, midNear, wharf], {
    fixedStart: true,
    fixedEnd: true,
  });
  assert.deepEqual(
    ordered.map((s) => s.id),
    ['start', 'mid-near', 'mid-far', 'end']
  );
});


