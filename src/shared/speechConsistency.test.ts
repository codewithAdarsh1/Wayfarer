import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeTransitSuggestion,
  enforceConciseSpeech,
  groupStopsIntoBlocks,
  hydrateSpeechPlaceholders,
  rehydrateSpeechWithRouteSummary,
  verifyAndSyncSpeechNumbers,
} from './speechConsistency.ts';
import type { LandmarkStop } from './types.ts';

function makeStop(overrides: Partial<LandmarkStop> & { id: string; name: string }): LandmarkStop {
  return {
    latitude: 26.4525,
    longitude: 87.2718,
    ...overrides,
  };
}

describe('speechConsistency number sync, placeholders, grouping, and transit hints', () => {
  it('hydrates {name}, {distance}, {minutes}, {rating}, {reviews} placeholders cleanly', () => {
    const speech = hydrateSpeechPlaceholders(
      'Walk to {name} ({distance}, about {minutes} min walk, rated {rating}★ across {reviews} reviews).',
      {
        name: 'Krishna Mandir',
        distanceMeters: 1410,
        minutes: 23,
        rating: 4.7,
        reviews: 320,
      }
    );
    assert.match(speech, /Krishna Mandir/);
    assert.match(speech, /1\.41 km/);
    assert.match(speech, /about 23 min walk/);
    assert.match(speech, /4\.7★/);
    assert.match(speech, /320/);
  });

  it('corrects hallucinated spoken distance and walking time to match computed card numbers', () => {
    const cardStop = makeStop({
      id: 'krishna',
      name: 'Krishna Mandir',
      legDistanceMeters: 1410,
      walkingMinutesFromPrev: 23,
    });

    const result = verifyAndSyncSpeechNumbers(
      'Closest temple is Krishna Mandir, 650 m away (about a 15-minute walk).',
      cardStop
    );
    assert.equal(result.hadMismatch, true);
    assert.match(result.speech, /1\.41 km/);
    assert.match(result.speech, /23-minute/);
    assert.doesNotMatch(result.speech, /650 m/);
    assert.doesNotMatch(result.speech, /15-minute/);
  });

  it('rehydrates speech once OSRM/Google street-level routing summary arrives', () => {
    const stops = [
      makeStop({
        id: 'temple-1',
        name: 'Kali Mandir',
        legDistanceMeters: 1410,
        walkingMinutesFromPrev: 23,
      }),
    ];
    const rehydrated = rehydrateSpeechWithRouteSummary(
      'Kali Mandir is 1.4 km away, around 23 minutes on foot.',
      stops,
      {
        distanceMeters: 2250,
        durationMillis: 36 * 60_000,
      }
    );
    assert.equal(rehydrated.updated, true);
    assert.match(rehydrated.speech, /2\.3 km|2\.25 km/);
    assert.match(rehydrated.speech, /36 minutes/);
  });

  it('caps overly verbose AI responses to 2 crisp sentences without splitting decimal numbers', () => {
    const concise = enforceConciseSpeech(
      'First sentence here. Second sentence is concise. Third extra rambling sentence! Fourth extra sentence.',
      2
    );
    assert.equal(concise, 'First sentence here. Second sentence is concise.');

    const decimalSafe = enforceConciseSpeech(
      'Krishna Pranami Mandir is the standout choice (4.6★ (342 reviews)) — 16.4 km (~215 min walk). Route shown. Extra third sentence.',
      2
    );
    assert.equal(
      decimalSafe,
      'Krishna Pranami Mandir is the standout choice (4.6★ (342 reviews)) — 16.4 km (~215 min walk). Route shown.'
    );
  });

  it('recommends rickshaw/taxi/bike when a leg exceeds 3 km or total exceeds 6 km', () => {
    const shortStops = [
      makeStop({ id: 's1', name: 'Stop 1', legDistanceMeters: 800 }),
      makeStop({ id: 's2', name: 'Stop 2', legDistanceMeters: 1200 }),
    ];
    assert.equal(computeTransitSuggestion(shortStops), undefined);

    const longLegStops = [
      makeStop({ id: 's1', name: 'Far Temple', legDistanceMeters: 4800 }),
    ];
    const suggestion = computeTransitSuggestion(longLegStops);
    assert.ok(suggestion);
    assert.equal(suggestion.recommended, true);
    assert.match(suggestion.reason, /rickshaw|taxi|bike/i);
  });

  it('groups 4+ stops into Morning / Midday or Morning / Evening blocks', () => {
    const stops = [
      makeStop({ id: '1', name: 'Spot 1', legDistanceMeters: 900, walkingMinutesFromPrev: 12 }),
      makeStop({ id: '2', name: 'Spot 2', legDistanceMeters: 1100, walkingMinutesFromPrev: 15 }),
      makeStop({ id: '3', name: 'Spot 3', legDistanceMeters: 1000, walkingMinutesFromPrev: 14 }),
      makeStop({ id: '4', name: 'Spot 4', legDistanceMeters: 1300, walkingMinutesFromPrev: 18 }),
    ];
    const grouped = groupStopsIntoBlocks(stops);
    assert.equal(grouped.groups.length, 2);
    assert.equal(grouped.groups[0].label, 'Morning');
    assert.equal(grouped.groups[1].label, 'Midday');
    assert.equal(grouped.stops[0].timeGroup, 'Morning');
    assert.equal(grouped.stops[3].timeGroup, 'Midday');
  });
});
