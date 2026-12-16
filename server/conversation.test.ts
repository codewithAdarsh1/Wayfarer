import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleGuideAnswer, type GuideGatewayDeps } from './services/aiGateway.ts';
import type { PlacesCandidate } from './services/placesService.ts';
import { sessionManager } from './sessions.ts';
import { parseUnifiedGuideOutput } from './prompts/guide.ts';
import { verifyAndSyncSpeechNumbers } from '../src/shared/speechConsistency.ts';
import { pathReportStore } from './services/reportStore.ts';
import { titleMatchesPlace } from './services/wikipediaService.ts';

const ORIGIN = { lat: 26.4525, lng: 87.2718 }; // Biratnagar central

function makeBiratnagarFixtures(): PlacesCandidate[] {
  return [
    {
      id: 'osm-durga-close',
      name: 'Durga Devi Temple',
      latitude: 26.4578,
      longitude: 87.2722, // ~590m
      rating: 4.1,
      userRatingCount: 18,
      primaryType: 'hindu_temple',
      types: ['hindu_temple', 'place_of_worship'],
      address: 'Tinpaini, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-krishna',
      name: 'Krishna Mandir',
      latitude: 26.4651,
      longitude: 87.2740, // ~1.42km
      rating: 4.5,
      userRatingCount: 165,
      primaryType: 'hindu_temple',
      types: ['hindu_temple', 'place_of_worship'],
      address: 'Main Road, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-astha',
      name: 'Asthachiranjivi Temple — अष्टचीरन्जीवी मन्दिर',
      latitude: 26.4712,
      longitude: 87.2768, // ~2.14km
      rating: 4.8,
      userRatingCount: 890,
      hasWikipedia: true,
      wikipediaTitle: 'Asthachiranjivi Temple',
      heritage: 'yes',
      primaryType: 'hindu_temple',
      types: ['hindu_temple', 'historical_landmark'],
      editorialSummary: 'Renowned historic shrine in Biratnagar known for annual festivals.',
      address: 'Bargachhi, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-kali-local',
      name: 'Shree Kali Mandir',
      latitude: 26.4590,
      longitude: 87.2810, // ~1.16km
      rating: 4.6,
      userRatingCount: 310,
      primaryType: 'hindu_temple',
      types: ['hindu_temple', 'place_of_worship'],
      address: 'Kali Mandir Road, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-pashupati-south',
      name: 'Pancheshwar Mahadev Temple',
      latitude: 26.4395,
      longitude: 87.2705, // ~1.45km
      rating: 4.4,
      userRatingCount: 95,
      primaryType: 'hindu_temple',
      types: ['hindu_temple', 'place_of_worship'],
      address: 'Rani, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-distant-famous-temple',
      name: 'Budha Subba Heritage Temple',
      latitude: 26.5015,
      longitude: 87.2850, // ~5.6km away — outside 4.5km, inside 15km!
      rating: 4.9,
      userRatingCount: 2600,
      hasWikipedia: true,
      wikipediaTitle: 'Budha Subba Temple',
      heritage: 'yes',
      primaryType: 'hindu_temple',
      types: ['hindu_temple', 'tourist_attraction'],
      editorialSummary: 'Major pilgrimage temple north of the city.',
      address: 'Dharan Road Corridor',
      source: 'osm',
    },
    {
      id: 'osm-namuna-chowk',
      name: 'Namuna Chouk',
      latitude: 26.4540,
      longitude: 87.2735, // generic junction — MUST be filtered out!
      rating: 4.7,
      userRatingCount: 40,
      primaryType: 'intersection',
      types: ['intersection', 'route'],
      address: 'Ward 5, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-birat-palace',
      name: 'Birat Raja Durbar Ruins',
      latitude: 26.4250,
      longitude: 87.2890,
      rating: 4.7,
      userRatingCount: 640,
      hasWikipedia: true,
      wikipediaTitle: 'Biratnagar',
      historic: 'archaeological_site',
      primaryType: 'historical_landmark',
      types: ['historical_landmark', 'monument', 'tourist_attraction'],
      editorialSummary: 'Ancient archaeological heritage mound with panoramic views.',
      scenicViewpoint: true,
      address: 'Bhediyari, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-sahid-park',
      name: 'Sahid Maidan Park & Memorial',
      latitude: 26.4555,
      longitude: 87.2795,
      rating: 4.5,
      userRatingCount: 520,
      historic: 'memorial',
      primaryType: 'park',
      types: ['park', 'monument', 'tourist_attraction'],
      editorialSummary: 'Historic civic memorial and tree-lined park.',
      scenicViewpoint: true,
      address: 'Central Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-koshitappu-gate',
      name: 'Biratnagar Heritage Gate',
      latitude: 26.4620,
      longitude: 87.2715,
      rating: 4.4,
      userRatingCount: 380,
      historic: 'monument',
      primaryType: 'monument',
      types: ['monument', 'tourist_attraction'],
      address: 'Koshi Highway, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-science-museum',
      name: 'Purbanchal Heritage Museum',
      latitude: 26.4675,
      longitude: 87.2830,
      rating: 4.6,
      userRatingCount: 410,
      hasWikipedia: true,
      primaryType: 'museum',
      types: ['museum', 'tourist_attraction'],
      address: 'Tintolia, Biratnagar',
      source: 'osm',
    },
    {
      id: 'osm-singhiya-view',
      name: 'Singhiya River Scenic Overlook',
      latitude: 26.4595,
      longitude: 87.2915,
      rating: 4.5,
      userRatingCount: 290,
      primaryType: 'viewpoint',
      types: ['viewpoint', 'scenic_spot', 'tourist_attraction'],
      scenicViewpoint: true,
      address: 'Singhiya Ghat, Biratnagar',
      source: 'osm',
    },
  ];
}

function createMockDeps(capturedRadii: number[]): GuideGatewayDeps {
  const all = makeBiratnagarFixtures();
  const distanceFrom = (lat1: number, lng1: number, lat2: number, lng2: number) => {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };

  return {
    searchPlacesListByText: async (query, lat, lng, radiusMeters = 4500) => {
      capturedRadii.push(radiusMeters);
      const qLower = query.toLowerCase();
      return all.filter((p) => {
        const d =
          typeof lat === 'number' && typeof lng === 'number'
            ? distanceFrom(lat, lng, p.latitude, p.longitude)
            : 0;
        if (d > radiusMeters) return false;
        if (/temple|mandir/.test(qLower)) {
          return p.primaryType === 'hindu_temple';
        }
        return true;
      });
    },
    searchNearbyLandmarks: async (lat, lng, radiusMeters = 4500) => {
      capturedRadii.push(radiusMeters);
      return all.filter((p) => distanceFrom(lat, lng, p.latitude, p.longitude) <= radiusMeters);
    },
    searchPlaceByText: async (query) => {
      const match = all.find((p) =>
        p.name.toLowerCase().includes(query.toLowerCase().trim())
      );
      return match ?? {
        id: 'city-biratnagar',
        name: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        primaryType: 'locality',
        types: ['locality'],
        source: 'osm',
      };
    },
    getWikipediaSummary: async () => '',
    hydrateStopPhotos: async (stops) => stops,
  };
}

describe('multi-turn real user conversation replay & schema checks', () => {
  it('validates unified LLM JSON parsing & strips markdown code fences', () => {
    const parsed = parseUnifiedGuideOutput(
      '```json\n{"language":"English","intent":"recommendations","resultMode":"choose_one","speech":"Here are four temples near you.","recommendedPlaceNames":["Krishna Mandir","Shree Kali Mandir"],"followUpSuggestions":["Which is famous?"]}\n```'
    );
    assert.ok(parsed);
    assert.equal(parsed.resultMode, 'choose_one');
    assert.deepEqual(parsed.recommendedPlaceNames, ['Krishna Mandir', 'Shree Kali Mandir']);
    assert.equal(parseUnifiedGuideOutput('not valid json {'), null);
  });

  it('syncs mismatched LLM spoken distance/minutes to match computed card numbers', async () => {
    const radii: number[] = [];
    const deps: GuideGatewayDeps = {
      ...createMockDeps(radii),
      customAiPlanner: async () => ({
        language: 'English',
        intent: 'recommendations',
        resultMode: 'single',
        routeMutation: 'replace_all',
        speech: 'Head to Krishna Mandir, about 400 m (a 15-minute walk away).',
        recommendedPlaceNames: ['Krishna Mandir'],
        followUpSuggestions: ['Tell me its story'],
      }),
    };

    const res = await handleGuideAnswer(
      {
        sessionId: 'test-mismatch-session',
        query: 'take me to Krishna Mandir',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: true,
      },
      deps
    );

    assert.equal(res.locations.length, 1);
    const stop = res.locations[0];
    assert.ok((stop.legDistanceMeters ?? 0) > 1200);
    // LLM hallucinated "400 m" and "15-minute" -> verify server corrected both to match the card
    assert.doesNotMatch(res.speech, /400 m/);
    assert.doesNotMatch(res.speech, /15-minute/);
    const recheck = verifyAndSyncSpeechNumbers(res.speech, stop);
    assert.equal(recheck.hadMismatch, false);
  });

  it('replays the complete Biratnagar transcript end-to-end without any of the 9 historical bugs', async () => {
    const capturedRadii: number[] = [];
    const deps = createMockDeps(capturedRadii);
    const sessionId = 'test-biratnagar-replay';

    // Turn 1: "find me the temples near me"
    const t1 = await handleGuideAnswer(
      {
        sessionId,
        query: 'find me the temples near me',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: true,
        preferredProvider: 'local',
      },
      deps
    );
    assert.equal(t1.resultMode, 'choose_one');
    assert.ok(t1.locations.length >= 3 && t1.locations.length <= 4);
    const shownOptions = t1.locations.map((s, idx) => ({
      letter: String.fromCharCode(65 + idx),
      id: s.id,
      name: s.name,
      rating: s.rating,
      userRatingCount: s.userRatingCount,
      primaryType: s.primaryType,
      distanceMeters: s.legDistanceMeters,
      minutes: s.walkingMinutesFromPrev,
      hasWikipedia: s.hasWikipedia,
      fameScore: s.fameScore,
    }));

    // Verify Turn 1 speech matches the closest option card it cites
    const closestCard = [...t1.locations].sort(
      (a, b) => (a.legDistanceMeters ?? Infinity) - (b.legDistanceMeters ?? Infinity)
    )[0];
    assert.ok(t1.speech.includes(closestCard.name));
    assert.equal(verifyAndSyncSpeechNumbers(t1.speech, closestCard).hadMismatch, false);

    // Turn 2: "Which one is the famous temple? Select that and show me the route."
    const t2 = await handleGuideAnswer(
      {
        sessionId,
        query: 'Which one is the famous temple? Select that and show me the route.',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        shownOptions,
      },
      deps
    );
    assert.equal(t2.resultMode, 'single');
    assert.equal(t2.locations.length, 1);
    // Must pick ONLY from shownOptions and pick highest-fame option (Asthachiranjivi / Kali)
    assert.ok(shownOptions.some((o) => o.id === t2.autoSelectedOptionId));
    assert.equal(t2.locations[0].isMostFamous, true);
    // Specifically Asthachiranjivi has Wikipedia + 4.8★ + 890 reviews so if in A-D, it wins; definitely NOT Durga Devi (18 reviews)
    assert.notEqual(t2.locations[0].name, 'Durga Devi Temple');

    // Check UTF-8 & Devanagari turn retention in server session history (UX-1)
    const sessionAfterT2 = sessionManager.getOrCreate(sessionId);
    assert.ok(sessionAfterT2.conversation.length >= 4);
    assert.ok(
      sessionAfterT2.conversation.some((turn) =>
        turn.content.includes('—') || turn.content.includes('अष्टचीरन्जीवी')
      ),
      'Expected UTF-8 em-dash / Devanagari turns to be preserved in session conversation'
    );

    // Turn 3: "find another famous temple, I don't care if it is near or far"
    const t3 = await handleGuideAnswer(
      {
        sessionId,
        query: "find another famous temple, I don't care if it is near or far",
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        activeStopNames: [t2.locations[0].name],
        shownOptions,
      },
      deps
    );
    assert.ok(capturedRadii.some((r) => r >= 15_000), 'Expected negated distance to widen search to 15 km');
    assert.equal(t3.locations[0].name, 'Budha Subba Heritage Temple');
    assert.ok(t3.transitSuggestion?.recommended, 'Expected rickshaw/taxi suggestion for 5.6 km distant temple');

    // Turn 4: "I visited the temple, find famous tourist places in Biratnagar, I want to go to all of them"
    const t4 = await handleGuideAnswer(
      {
        sessionId,
        query: 'I visited the temple, find famous tourist places in Biratnagar, I want to go to all of them',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        activeStopNames: [t3.locations[0].name],
      },
      deps
    );
    assert.equal(t4.resultMode, 'tour');
    assert.ok(t4.locations.length >= 4, `Expected multi-stop tour (>=4), got ${t4.locations.length}`);
    assert.ok(
      !t4.locations.some((s) => s.name === 'Namuna Chouk'),
      'Expected Namuna Chouk street junction to be filtered out'
    );
    assert.ok(t4.groups && t4.groups.length >= 2, 'Expected Morning/Midday stop grouping for 4+ stops');

    // Turn 5: "remove this, I don't want this"
    const activeNamesAfterT4 = t4.locations.map((s) => s.name);
    const lastAdded = activeNamesAfterT4[activeNamesAfterT4.length - 1];
    const t5 = await handleGuideAnswer(
      {
        sessionId,
        query: "remove this, I don't want this",
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        activeStopNames: activeNamesAfterT4,
        lastAddedStopNames: [lastAdded],
      },
      deps
    );
    assert.equal(t5.routeMutation, 'remove_stops');
    assert.deepEqual(t5.removeStopNames, [lastAdded]);
    assert.notEqual(t5.intent, 'clarify');

    // Turn 6: "I want all of them, good views for Instagram, historical monuments"
    const t6 = await handleGuideAnswer(
      {
        sessionId,
        query: 'I want all of them, good views for Instagram, historical monuments',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
      },
      deps
    );
    assert.equal(t6.resultMode, 'tour');
    assert.ok(t6.locations.length >= 4);
    assert.ok(t6.locations.every((s) => typeof s.photoTip === 'string' && s.photoTip.length > 5));
    assert.ok(!t6.locations.some((s) => s.name === 'Namuna Chouk'));

    // Turn 7: "Wrong result? Tell me" feedback loop increments metric & applies preference
    const t7 = await handleGuideAnswer(
      {
        sessionId,
        query: 'Wrong result: too_far',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        userLatitude: ORIGIN.lat,
        userLongitude: ORIGIN.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        feedbackCorrection: {
          type: 'too_far',
          targetName: t3.locations[0].name,
          originalQuery: 'famous temples near me',
        },
      },
      deps
    );
    assert.ok(t7.metrics && t7.metrics.wrongResultCount >= 1);
    assert.ok(t7.locations.length >= 1);
    // Closer radius (3000m) enforced when user clicks "Too far away"
    assert.ok(t7.locations.every((s) => (s.legDistanceMeters ?? 0) <= 3200));
  });

  it('enforces session ownership on community path report deletion', () => {
    const created = pathReportStore.addOrMerge({
      category: 'construction',
      severity: 2,
      latitude: ORIGIN.lat,
      longitude: ORIGIN.lng,
      note: 'Road works',
      ownerSessionId: 'session-owner-A',
    });
    assert.ok(pathReportStore.listNearby(ORIGIN.lat, ORIGIN.lng, 5000).some((r) => r.id === created.report.id));

    const wrongOwner = pathReportStore.remove(created.report.id, 'session-other-B');
    assert.equal(wrongOwner.ok, false);
    if (!wrongOwner.ok) {
      assert.equal(wrongOwner.reason, 'forbidden');
    }
    assert.ok(pathReportStore.listNearby(ORIGIN.lat, ORIGIN.lng, 5000).some((r) => r.id === created.report.id));

    const rightOwner = pathReportStore.remove(created.report.id, 'session-owner-A');
    assert.equal(rightOwner.ok, true);
    assert.ok(!pathReportStore.listNearby(ORIGIN.lat, ORIGIN.lng, 5000).some((r) => r.id === created.report.id));
  });

  it('rejects unrelated Wikipedia title matches while keeping exact landmark matches', () => {
    assert.equal(titleMatchesPlace('Krishna Pharmacy', 'Krishna'), false);
    assert.equal(titleMatchesPlace('Krishna Pharmacy', 'Krishna University'), false);
    assert.equal(titleMatchesPlace('Durga Devi Temple', 'Biratnagar'), false);
    assert.equal(titleMatchesPlace('Shiva Mandir', 'Shiva'), false);
    assert.equal(titleMatchesPlace('Asthachiranjivi Temple', 'Asthachiranjivi Temple'), true);
    assert.equal(titleMatchesPlace('Pashupatinath Temple', 'Pashupatinath Temple'), true);
  });

  it('never fabricates stories by place name when no verified Wikipedia or Maps proof exists', async () => {
    let aiWasCalled = false;
    const deps: GuideGatewayDeps = {
      ...createMockDeps([]),
      getWikipediaSummary: async () => '',
      customAiPlanner: async () => {
        aiWasCalled = true;
        return {
          language: 'English',
          intent: 'info',
          resultMode: 'single',
          speech: 'Built by ancient kings in 1400, this legendary pharmacy cures everything.',
          recommendedPlaceNames: [],
          followUpSuggestions: [],
        };
      },
    };

    const unverified = await handleGuideAnswer(
      {
        sessionId: 'test-story-no-proof',
        query: 'Summarize only verified facts for Krishna Pharmacy.',
        cityName: 'Biratnagar',
        latitude: ORIGIN.lat,
        longitude: ORIGIN.lng,
        isFirstRequest: false,
        mode: 'story',
        targetStopName: 'Krishna Pharmacy',
        stopContext: {
          address: 'Main Road, Biratnagar',
          primaryType: 'pharmacy',
        },
      },
      deps
    );

    assert.equal(aiWasCalled, false, 'LLM must NOT be called for story when zero verified facts exist');
    assert.equal(unverified.storyVerified, false);
    assert.equal(unverified.storySourceLabel, undefined);
    assert.match(unverified.speech, /No verified history or background story is on record/);
    assert.match(unverified.speech, /Main Road, Biratnagar/);
  });

  it('rejects ungrounded LLM story hallucinations and falls back to verified source with citation', async () => {
    const deps: GuideGatewayDeps = {
      ...createMockDeps([]),
      getWikipediaSummary: async () =>
        'Budha Subba Temple sits on a hilltop near Dharan and is visited for bamboo shrine offerings.',
      customAiPlanner: async () => ({
        language: 'English',
        intent: 'info',
        resultMode: 'single',
        speech: 'In 1892 an explorer sailed across oceans and discovered golden diamonds here.',
        recommendedPlaceNames: [],
        followUpSuggestions: [],
      }),
    };

    const verified = await handleGuideAnswer(
      {
        sessionId: 'test-story-verified-proof',
        query: 'Summarize verified facts for Budha Subba Temple.',
        cityName: 'Dharan',
        latitude: 26.81,
        longitude: 87.28,
        isFirstRequest: false,
        mode: 'story',
        targetStopName: 'Budha Subba Temple',
      },
      deps
    );

    assert.equal(verified.storyVerified, true);
    assert.match(verified.storySourceLabel ?? '', /Wikipedia/);
    assert.doesNotMatch(verified.speech, /diamonds|1892/);
    assert.match(verified.speech, /hilltop|bamboo/i);
  });

  it('replays the Tankisinuwari transcript cleanly: casual greeting, filtered photo options, map ordering, and complaint rollback', async () => {
    const tankiOrigin = { lat: 26.525, lng: 87.274 };
    const fixtures: PlacesCandidate[] = [
      {
        id: 't-dream',
        name: 'Dream Garden Biratnagar',
        latitude: 26.512,
        longitude: 87.272,
        rating: 4.5,
        userRatingCount: 410,
        primaryType: 'park',
        types: ['park', 'tourist_attraction'],
        source: 'google',
      },
      {
        id: 't-kanchan',
        name: 'Kanchanbari',
        latitude: 26.498,
        longitude: 87.274,
        rating: 4.4,
        userRatingCount: 280,
        primaryType: 'tourist_attraction',
        types: ['tourist_attraction', 'park'],
        source: 'google',
      },
      {
        id: 't-radha',
        name: 'Radha Krishna Mandir',
        latitude: 26.521,
        longitude: 87.277,
        rating: 4.6,
        userRatingCount: 342,
        primaryType: 'hindu_temple',
        types: ['hindu_temple', 'place_of_worship'],
        source: 'google',
      },
      {
        id: 't-pancheshor',
        name: 'PANCHESHOR MANDIR (TEMPLE)',
        latitude: 26.523,
        longitude: 87.275,
        rating: 5.0,
        userRatingCount: 1,
        primaryType: 'hindu_temple',
        types: ['hindu_temple'],
        source: 'google',
      },
      {
        id: 't-uttam',
        name: 'Uttam marga',
        latitude: 26.520,
        longitude: 87.270,
        rating: 5.0,
        userRatingCount: 2,
        primaryType: 'route',
        types: ['route'],
        source: 'google',
      },
      {
        id: 't-locality',
        name: 'Tankisinuwari',
        latitude: 26.525,
        longitude: 87.274,
        rating: 4.4,
        userRatingCount: 33,
        primaryType: 'locality',
        types: ['locality', 'political'],
        source: 'google',
      },
      {
        id: 't-refinery',
        name: 'Kwality oil refinery',
        latitude: 26.54,
        longitude: 87.28,
        rating: 4.2,
        userRatingCount: 55,
        primaryType: 'point_of_interest',
        source: 'google',
      },
      {
        id: 't-polytechnic',
        name: 'Sailaja Acharya Memorial Polytechnic',
        latitude: 26.535,
        longitude: 87.279,
        rating: 4.3,
        userRatingCount: 80,
        primaryType: 'school',
        types: ['school'],
        source: 'google',
      },
      {
        id: 't-ramchowk',
        name: 'Ramchowk',
        latitude: 26.53,
        longitude: 87.276,
        rating: 4.1,
        userRatingCount: 20,
        primaryType: 'intersection',
        source: 'google',
      },
    ];

    const deps: GuideGatewayDeps = {
      searchPlacesListByText: async () => fixtures,
      searchNearbyLandmarks: async () => fixtures,
      searchPlaceByText: async (q) =>
        fixtures.find((f) => f.name.toLowerCase().includes(q.toLowerCase())) ?? fixtures[0],
      getWikipediaSummary: async () => '',
      hydrateStopPhotos: async (stops) => stops,
    };

    const sid = 'test-tanki-replay';

    // 1. Casual greeting must NOT generate a 4-stop route
    const g1 = await handleGuideAnswer(
      {
        sessionId: sid,
        query: 'Hello, how are you?',
        cityName: 'Tankisinuwari, Koshi Province',
        latitude: tankiOrigin.lat,
        longitude: tankiOrigin.lng,
        isFirstRequest: true,
        preferredProvider: 'local',
      },
      deps
    );
    assert.equal(g1.intent, 'greeting');
    assert.equal(g1.locations.length, 0);

    // 2. Ask for photo spots -> Uttam marga, Tankisinuwari locality, refinery, polytechnic, Ramchowk all filtered out,
    // and Radha Krishna Mandir (342 reviews) outranks PANCHESHOR MANDIR (1 review)
    const p2 = await handleGuideAnswer(
      {
        sessionId: sid,
        query: 'Is there any other place where I can click some photos and upload in Instagram? Good place.',
        cityName: 'Tankisinuwari, Koshi Province',
        latitude: tankiOrigin.lat,
        longitude: tankiOrigin.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
      },
      deps
    );
    const names2 = p2.locations.map((s) => s.name);
    assert.ok(!names2.includes('Uttam marga'));
    assert.ok(!names2.includes('Tankisinuwari'));
    assert.ok(!names2.includes('Kwality oil refinery'));
    assert.ok(!names2.includes('Sailaja Acharya Memorial Polytechnic'));
    assert.ok(!names2.includes('Ramchowk'));
    assert.ok(names2.includes('Dream Garden Biratnagar'));
    assert.ok(names2.includes('Radha Krishna Mandir'));
    if (names2.includes('PANCHESHOR MANDIR (TEMPLE)')) {
      const rRadha = p2.locations.find((s) => s.name === 'Radha Krishna Mandir')!;
      const rPanch = p2.locations.find((s) => s.name === 'PANCHESHOR MANDIR (TEMPLE)')!;
      assert.ok((rRadha.fameScore ?? 0) > (rPanch.fameScore ?? 0));
      assert.doesNotMatch(rPanch.whyFamous ?? '', /1 reviews/);
    }

    // 3. Replan & order existing discussed spots onto map ("show me all of them at once in my map...")
    const r3 = await handleGuideAnswer(
      {
        sessionId: sid,
        query: 'Can you show me all of them at once in my map so I can know in which order should I go?',
        cityName: 'Tankisinuwari, Koshi Province',
        latitude: tankiOrigin.lat,
        longitude: tankiOrigin.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        activeStopNames: names2,
      },
      deps
    );
    assert.equal(r3.resultMode, 'tour');
    assert.equal(r3.routeMutation, 'replace_all');
    assert.ok(r3.locations.some((s) => s.name === 'Dream Garden Biratnagar'));
    assert.ok(r3.locations.some((s) => s.name === 'Kanchanbari'));

    // 4. Simulate an unwanted turn introducing new unrelated spots, then user complains naming Dream Garden, Kanchanwari, temple
    const session = sessionManager.getOrCreate(sid);
    sessionManager.archiveRoute(session, r3.locations, 'Discussed Spots');
    const badStops = [
      { id: 'bad-1', name: 'Kwality oil refinery', latitude: 26.54, longitude: 87.28 },
      { id: 'bad-2', name: 'Futani chowk temple', latitude: 26.55, longitude: 87.29 },
    ];
    session.activeStops = badStops;
    sessionManager.archiveRoute(session, badStops, 'Bad Route');

    const c4 = await handleGuideAnswer(
      {
        sessionId: sid,
        query:
          'Oh bro, why you add that other new things? We have already talked about dream garden, Kanchanwari and that temple. Okay, so why new things?',
        cityName: 'Tankisinuwari, Koshi Province',
        latitude: tankiOrigin.lat,
        longitude: tankiOrigin.lng,
        isFirstRequest: false,
        preferredProvider: 'local',
        activeStopNames: badStops.map((s) => s.name),
      },
      deps
    );
    assert.equal(c4.routeMutation, 'replace_all');
    const restoredNames = c4.locations.map((s) => s.name);
    assert.ok(restoredNames.includes('Dream Garden Biratnagar'));
    assert.ok(restoredNames.includes('Kanchanbari'), 'Expected fuzzy match Kanchanwari -> Kanchanbari');
    assert.ok(
      restoredNames.some((n) => n === 'Radha Krishna Mandir' || n === 'PANCHESHOR MANDIR (TEMPLE)')
    );
    assert.ok(!restoredNames.includes('Kwality oil refinery'));
    assert.ok(!restoredNames.includes('Futani chowk temple'));
  });
});
