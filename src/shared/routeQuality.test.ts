import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeReportConfidence,
  createPathQualityReport,
  detectNaturalRouteFeedback,
  evaluateRouteQuality,
  generateHazardBypassWaypoints,
  isReportActive,
  mergeOrPrependReport,
  summarizeHazardHits,
} from './routeQuality.ts';
import { haversineDistanceMeters } from './tourLogic.ts';

describe('routeQuality path scoring, decay & natural language parsing', () => {
  it('boosts confidence for on-site verification and confirmations, decays with age', () => {
    const now = 1_700_000_000_000;
    const remote = createPathQualityReport({
      category: 'noisy',
      latitude: 37.775,
      longitude: -122.419,
      userLocation: { lat: 37.8, lng: -122.45 },
      userAccuracyMeters: 20,
      nowMs: now,
    });
    const onSite = createPathQualityReport({
      category: 'noisy',
      latitude: 37.775,
      longitude: -122.419,
      userLocation: { lat: 37.7752, lng: -122.4191 },
      userAccuracyMeters: 15,
      nowMs: now,
    });
    assert.equal(remote.verifiedOnSite, false);
    assert.equal(onSite.verifiedOnSite, true);
    assert.ok(computeReportConfidence(onSite, now) > computeReportConfidence(remote, now));

    const confirmed = { ...onSite, confirmations: 4 };
    assert.ok(computeReportConfidence(confirmed, now) > computeReportConfidence(onSite, now));

    // After 36 hours (3 half-lives for 12h noisy report), confidence drops significantly
    const agedConf = computeReportConfidence(onSite, now + 36 * 3600 * 1000);
    assert.ok(agedConf < computeReportConfidence(onSite, now) - 30);

    // Cleared majority deactivates report
    const cleared = { ...onSite, clearedVotes: 3, confirmations: 1 };
    assert.equal(isReportActive(cleared, now), false);
  });

  it('scores a quiet detour polyline higher than a noisy arterial route', () => {
    const now = Date.now();
    const noisyReport = createPathQualityReport({
      category: 'noisy',
      severity: 3,
      latitude: 37.775,
      longitude: -122.415,
      radiusMeters: 120,
      nowMs: now,
    });
    const quietReport = createPathQualityReport({
      category: 'quiet',
      severity: 2,
      latitude: 37.778,
      longitude: -122.415,
      radiusMeters: 120,
      nowMs: now,
    });

    const directNoisy = evaluateRouteQuality({
      path: [
        { lat: 37.775, lng: -122.42 },
        { lat: 37.775, lng: -122.415 },
        { lat: 37.775, lng: -122.41 },
      ],
      steps: [
        { instruction: 'Head east on Main Road Highway', distanceMeters: 450, durationMillis: 360000 },
        { instruction: 'Continue onto Market Blvd', distanceMeters: 450, durationMillis: 360000 },
      ],
      reports: [noisyReport, quietReport],
      profile: 'quiet',
      durationMillis: 720000,
      baselineDurationMillis: 720000,
      nowMs: now,
    });

    const silentDetour = evaluateRouteQuality({
      path: [
        { lat: 37.775, lng: -122.42 },
        { lat: 37.778, lng: -122.415 },
        { lat: 37.775, lng: -122.41 },
      ],
      steps: [
        { instruction: 'Walk along Cedar Park Path', distanceMeters: 520, durationMillis: 420000 },
        { instruction: 'Turn right onto Elm Garden Lane', distanceMeters: 500, durationMillis: 400000 },
      ],
      reports: [noisyReport, quietReport],
      profile: 'quiet',
      durationMillis: 820000,
      baselineDurationMillis: 720000,
      nowMs: now,
    });

    assert.equal(directNoisy.hazardHits.length, 1);
    assert.equal(silentDetour.hazardHits.length, 0);
    assert.ok(silentDetour.quietnessScore > directNoisy.quietnessScore + 25);
    assert.ok(silentDetour.comfortScore > directNoisy.comfortScore + 25);
  });

  it('penalizes stairs heavily in accessible routing mode', () => {
    const stepsWithStairs = [
      { instruction: 'Take the stairs up to footbridge', distanceMeters: 80, durationMillis: 90000 },
      { instruction: 'Go down the staircase into underpass', distanceMeters: 80, durationMillis: 90000 },
    ];
    const basePath = [
      { lat: 37.775, lng: -122.42 },
      { lat: 37.776, lng: -122.418 },
    ];
    const accessible = evaluateRouteQuality({
      path: basePath,
      steps: stepsWithStairs,
      reports: [],
      profile: 'accessible',
      durationMillis: 180000,
    });
    const fastest = evaluateRouteQuality({
      path: basePath,
      steps: stepsWithStairs,
      reports: [],
      profile: 'fastest',
      durationMillis: 180000,
    });
    assert.equal(accessible.stairsOrIndoorCount, 2);
    assert.ok(accessible.comfortScore < fastest.comfortScore - 20);
  });

  it('generates symmetric perpendicular bypass waypoints outside the hazard radius', () => {
    const hazard = createPathQualityReport({
      category: 'noisy',
      latitude: 37.775,
      longitude: -122.415,
      radiusMeters: 110,
    });
    const [left, right] = generateHazardBypassWaypoints({
      start: { lat: 37.775, lng: -122.42 },
      end: { lat: 37.775, lng: -122.41 },
      hazard,
      clearanceMeters: 130,
    });
    const dLeft = haversineDistanceMeters({ lat: hazard.latitude, lng: hazard.longitude }, left);
    const dRight = haversineDistanceMeters({ lat: hazard.latitude, lng: hazard.longitude }, right);
    assert.ok(dLeft > 220 && dLeft < 260, `Expected ~240m clearance, got ${dLeft}`);
    assert.ok(dRight > 220 && dRight < 260, `Expected ~240m clearance, got ${dRight}`);
    // Route runs east-west, so left/right bypasses should offset north & south
    assert.ok((left.lat - hazard.latitude) * (right.lat - hazard.latitude) < 0);
  });

  it('parses typo-tolerant natural complaints about noisy/crowded routes', () => {
    const res = detectNaturalRouteFeedback(
      'this route is soo noisy or crowdy i want slint route'
    );
    assert.equal(res.wantsProfile, 'quiet');
    assert.equal(res.routeAction, 'reroute_quiet');
    assert.equal(res.reportedCategory, 'noisy');
    assert.equal(res.isComplaintAboutCurrentRoute, true);

    const opt = detectNaturalRouteFeedback('please optimize order of my stops');
    assert.equal(opt.routeAction, 'optimize_order');

    const rev = detectNaturalRouteFeedback('reverse route');
    assert.equal(rev.routeAction, 'reverse_order');

    const crowdComplaint = detectNaturalRouteFeedback('this is crodudy i want slint route');
    assert.equal(crowdComplaint.wantsProfile, 'quiet');
    assert.equal(crowdComplaint.reportedCategory, 'crowded');
    assert.equal(crowdComplaint.isComplaintAboutCurrentRoute, true);

    const wantsCrowded = detectNaturalRouteFeedback('i want a crowded route');
    assert.equal(wantsCrowded.wantsProfile, 'lively');
    assert.equal(wantsCrowded.routeAction, 'reroute_lively');
    assert.equal(wantsCrowded.reportedCategory, undefined);
    assert.equal(wantsCrowded.isComplaintAboutCurrentRoute, false);

    const wantsLively = detectNaturalRouteFeedback('give me a lively busy street');
    assert.equal(wantsLively.wantsProfile, 'lively');
    assert.equal(wantsLively.routeAction, 'reroute_lively');
  });

  it('scores active main avenues higher than dim quiet lanes when profile is lively', () => {
    const now = Date.now();
    const crowdedZone = createPathQualityReport({
      category: 'crowded',
      severity: 2,
      latitude: 37.775,
      longitude: -122.415,
      nowMs: now,
    });
    const darkZone = createPathQualityReport({
      category: 'poor_lighting',
      severity: 2,
      latitude: 37.778,
      longitude: -122.415,
      nowMs: now,
    });
    const mainStreet = evaluateRouteQuality({
      path: [
        { lat: 37.775, lng: -122.42 },
        { lat: 37.775, lng: -122.415 },
        { lat: 37.775, lng: -122.41 },
      ],
      steps: [
        { instruction: 'Walk along Market Blvd', distanceMeters: 450, durationMillis: 360000 },
        { instruction: 'Continue on Main Road', distanceMeters: 450, durationMillis: 360000 },
      ],
      reports: [crowdedZone, darkZone],
      profile: 'lively',
      durationMillis: 720000,
      nowMs: now,
    });
    const darkAlley = evaluateRouteQuality({
      path: [
        { lat: 37.775, lng: -122.42 },
        { lat: 37.778, lng: -122.415 },
        { lat: 37.775, lng: -122.41 },
      ],
      steps: [
        { instruction: 'Turn onto Quiet Back Lane', distanceMeters: 900, durationMillis: 720000 },
      ],
      reports: [crowdedZone, darkZone],
      profile: 'lively',
      durationMillis: 720000,
      nowMs: now,
    });
    assert.ok(mainStreet.comfortScore > darkAlley.comfortScore + 15);
  });

  it('merges overlapping duplicate reports client-side and keeps distinct categories separate', () => {
    const now = 1_700_000_000_000;
    const first = createPathQualityReport({
      id: 'r1',
      category: 'noisy',
      severity: 2,
      latitude: 26.455,
      longitude: 87.272,
      nowMs: now,
    });
    const dup = createPathQualityReport({
      id: 'r2',
      category: 'noisy',
      severity: 3,
      latitude: 26.4551, // ~11m north
      longitude: 87.272,
      nowMs: now + 5000,
    });
    const merged = mergeOrPrependReport([first], dup, 32);
    assert.equal(merged.merged, true);
    assert.equal(merged.reports.length, 1);
    assert.equal(merged.reports[0].id, 'r1');
    assert.equal(merged.reports[0].confirmations, 2);
    assert.equal(merged.reports[0].severity, 3);

    const diffCat = createPathQualityReport({
      id: 'r3',
      category: 'crowded',
      latitude: 26.4551,
      longitude: 87.272,
      nowMs: now + 6000,
    });
    const kept = mergeOrPrependReport(merged.reports, diffCat, 32);
    assert.equal(kept.merged, false);
    assert.equal(kept.reports.length, 2);
  });

  it('groups duplicate hazard categories cleanly in route caution summaries', () => {
    const text = summarizeHazardHits([
      { reportId: 'a', category: 'noisy', severity: 2, confidence: 72, minDistanceMeters: 20 },
      { reportId: 'b', category: 'noisy', severity: 3, confidence: 84, minDistanceMeters: 50 },
      { reportId: 'c', category: 'crowded', severity: 2, confidence: 65, minDistanceMeters: 35 },
    ]);
    assert.equal(text, '2 noisy zones (up to 84% conf.), crowded (65% conf.)');
    assert.equal(summarizeHazardHits([]), '');
  });
});
