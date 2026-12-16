import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyQueryIntent,
  isCasualGreeting,
  isLikelyEnglishInput,
  isOpenTripGreeting,
  isReplanOrOrderExistingRequest,
  isRestoreDiscussedStopsComplaint,
  normalizeResultMode,
  parseJourneyEndpoints,
  parseReplaceStopRequest,
  parseRouteMutationIntent,
  parseUiDirectives,
  resolveFinalResultMode,
} from './queryIntent.ts';

describe('queryIntent single vs choose_one vs tour classification', () => {
  it('classifies nearest/closest/errand prompts (including typos) as focused single goals', () => {
    for (const q of [
      'nearest pharmacy',
      'nearnest pharmacy near me',
      'closest ATM',
      'where can I buy water',
      'I need a medical store',
      'find a hospital nearby',
      'take me to Mahendra Chowk',
      'the best cafe near me',
      'I want to visit the nearest pharmacy',
    ]) {
      const res = classifyQueryIntent(q);
      assert.equal(res.mode, 'single', `Expected single for "${q}", got ${res.mode}`);
      assert.equal(res.isStrongSignal, true, `Expected strong signal for "${q}"`);
    }
    assert.equal(classifyQueryIntent('nearest pharmacy').preferNearest, true);
  });

  it('classifies explicit options, comparisons, and plural categories as choose_one', () => {
    for (const q of [
      'show me nearby pharmacies',
      'give me options for cafes',
      '3 nearest pharmacies',
      'list hospitals near me',
      'compare bakeries nearby',
      'coffee shops nearby',
      'some restaurants near me',
      'find me the temples near me',
    ]) {
      const res = classifyQueryIntent(q);
      assert.equal(res.mode, 'choose_one', `Expected choose_one for "${q}", got ${res.mode}`);
      assert.equal(res.isStrongSignal, true, `Expected strong signal for "${q}"`);
    }
  });

  it('classifies sightseeing, visiting a place, themed walks, and chained stops as multi-stop tours', () => {
    for (const q of [
      'I want to visit Biratnagar',
      'famous places to visit near me',
      'things to do around here',
      'plan a quiet walk',
      'lively street walk',
      'Kali Mandir and then Mahendra Chowk',
      'explore Pokhara',
      '2-hour walking tour',
    ]) {
      const res = classifyQueryIntent(q);
      assert.equal(res.mode, 'tour', `Expected tour for "${q}", got ${res.mode}`);
      assert.equal(res.isStrongSignal, true, `Expected strong signal for "${q}"`);
    }
  });

  it('respects distance negations like "I don\'t care if it is near or far" without preferNearest', () => {
    const res = classifyQueryIntent(
      "find another famous temple, I don't care if it is near or far"
    );
    assert.equal(res.distancePreference, 'any');
    assert.equal(res.preferNearest, false);
    assert.equal(res.rankBy, 'prominence');
    assert.equal(res.excludeShown, true);
  });

  it('resolves fame, frustration, "which one is famous", "all of them", and photo/Instagram intent', () => {
    const famousChoice = classifyQueryIntent(
      'Which one is the famous temple? Select that and show me the route.'
    );
    assert.equal(famousChoice.mode, 'single');
    assert.equal(famousChoice.rankBy, 'prominence');
    assert.equal(famousChoice.referenceResolution.kind, 'best_famous');

    const repeated = classifyQueryIntent('I said famous temple. Choose the famous temple.');
    assert.equal(repeated.repeatedRequest, true);
    assert.equal(repeated.rankBy, 'prominence');
    assert.equal(repeated.preferNearest, false);

    const allTour = classifyQueryIntent(
      'I visited the temple, find famous tourist places in Biratnagar, I want to go to all of them'
    );
    assert.equal(allTour.mode, 'tour');
    assert.equal(allTour.wantsAll, true);
    assert.equal(allTour.targetCount, 6);
    assert.equal(allTour.rankBy, 'prominence');
    assert.equal(allTour.excludeShown, true);

    const instaTour = classifyQueryIntent(
      'I want all of them, good views for Instagram, historical monuments'
    );
    assert.equal(instaTour.mode, 'tour');
    assert.equal(instaTour.wantsAll, true);
    assert.equal(instaTour.photoFocus, true);
    assert.ok(instaTour.interests.includes('photography'));
    assert.ok(instaTour.interests.includes('history'));
  });

  it('supports Nepali / Devanagari / Romanized Nepali terms and UTF-8 English detection', () => {
    const nepaliNearby = classifyQueryIntent('नजिकको मन्दिर');
    assert.equal(nepaliNearby.distancePreference, 'nearest');
    assert.equal(nepaliNearby.mode, 'choose_one');

    const romanSabai = classifyQueryIntent('sabai famous places dekhaunu');
    assert.equal(romanSabai.wantsAll, true);
    assert.equal(romanSabai.rankBy, 'prominence');

    assert.equal(isLikelyEnglishInput('Krishna Mandir — ~23 min walk (good view…)'), true);
    assert.equal(isLikelyEnglishInput('अष्टचीरन्जीवी मन्दिर'), false);
  });

  it('respects strong user phrasing over generic AI multi-stop defaults', () => {
    const nearest = classifyQueryIntent('nearest pharmacy');
    assert.equal(resolveFinalResultMode(nearest, 'tour', 3), 'single');

    const options = classifyQueryIntent('show me pharmacy options');
    assert.equal(resolveFinalResultMode(options, 'tour', 3), 'choose_one');

    const ambiguous = classifyQueryIntent('something interesting');
    assert.equal(ambiguous.isStrongSignal, false);
    assert.equal(resolveFinalResultMode(ambiguous, 'choose_one', 3), 'choose_one');
    assert.equal(resolveFinalResultMode(ambiguous, 'tour', 1), 'single');
    assert.equal(normalizeResultMode('CHOOSE_ONE'), 'choose_one');
    assert.equal(normalizeResultMode('invalid'), undefined);
  });

  it('extracts pre-defined Start and End journey endpoints cleanly', () => {
    const hugoPrompt = parseJourneyEndpoints(
      "I arrived in the Ferry Building and I want to end my trip in Fisherman's Wharf. I enjoy architecture."
    );
    assert.deepEqual(hugoPrompt, {
      startPlace: 'the Ferry Building',
      endPlace: "Fisherman's Wharf",
    });

    const fromTo = parseJourneyEndpoints(
      'Walk from Chinatown to Coit Tower focusing on quiet lanes'
    );
    assert.deepEqual(fromTo, {
      startPlace: 'Chinatown',
      endPlace: 'Coit Tower',
    });

    const fromMe = parseJourneyEndpoints('Walk from my current location to Mahendra Chowk');
    assert.deepEqual(fromMe, {
      startPlace: undefined,
      endPlace: 'Mahendra Chowk',
    });

    const endOnly = parseJourneyEndpoints('End my walk at Koshi Hospital');
    assert.deepEqual(endOnly, { endPlace: 'Koshi Hospital' });

    assert.equal(parseJourneyEndpoints('nearest pharmacy'), null);
  });

  it('detects single-stop replacement prompts without hijacking route vibe commands', () => {
    assert.deepEqual(parseReplaceStopRequest('find me a different cafe'), {
      targetText: 'cafe',
    });
    assert.deepEqual(parseReplaceStopRequest('replace stop 2'), {
      targetText: 'stop 2',
      stopNumber: 2,
    });
    assert.deepEqual(parseReplaceStopRequest('swap the museum for something else'), {
      targetText: 'museum',
    });
    assert.equal(parseReplaceStopRequest('find me a different route'), null);
    assert.equal(parseReplaceStopRequest('change the voice'), null);
  });

  it('triggers conversational intake ONLY for open planning greetings without specifics', () => {
    const open = isOpenTripGreeting(
      'Hi, I want to visit San Francisco, can you help me plan my trip?'
    );
    assert.equal(open.isOpen, true);
    assert.equal(open.destination, 'San Francisco');

    assert.equal(isOpenTripGreeting('I want to visit Biratnagar').isOpen, false);
    assert.equal(
      isOpenTripGreeting('Can you help me plan a 2-hour architecture walk in San Francisco?')
        .isOpen,
      false
    );
  });

  it('parses route keep/add/remove mutations including "remove this, I don\'t want this"', () => {
    const active = ['Kali Mandir', 'Central Park', 'Namuna Chouk'];

    const removeThis = parseRouteMutationIntent("remove this, I don't want this", active, {
      lastAddedStopNames: ['Namuna Chouk'],
    });
    assert.ok(removeThis);
    assert.equal(removeThis.mutation, 'remove_stops');
    assert.deepEqual(removeThis.removeStopNames, ['Namuna Chouk']);
    assert.deepEqual(removeThis.keepStopNames, ['Kali Mandir', 'Central Park']);

    const addMut = parseRouteMutationIntent('add a pharmacy to my route', active);
    assert.ok(addMut);
    assert.equal(addMut.mutation, 'append_stops');
    assert.equal(addMut.addQuery, 'pharmacy');

    const keepMut = parseRouteMutationIntent('keep Kali Mandir and remove the rest', active);
    assert.ok(keepMut);
    assert.equal(keepMut.mutation, 'keep_and_update');
    assert.deepEqual(keepMut.keepStopNames, ['Kali Mandir']);

    const remMut = parseRouteMutationIntent('remove stop 2', active);
    assert.ok(remMut);
    assert.equal(remMut.mutation, 'remove_stops');
    assert.deepEqual(remMut.removeStopNames, ['Central Park']);

    const uiHide = parseUiDirectives('hide those noisy zones and give me a clean map');
    assert.ok(uiHide);
    assert.equal(uiHide.showZones, false);
    assert.equal(uiHide.focusMode, true);
    assert.equal(uiHide.clearOptions, true);

    const uiNearby = parseUiDirectives('show nearby places');
    assert.ok(uiNearby);
    assert.equal(uiNearby.openTab, 'nearby');
  });

  it('detects casual greetings, replan/order-existing-on-map requests, and restore-discussed complaints without false positives', () => {
    assert.equal(isCasualGreeting('Hello, how are you?'), true);
    assert.equal(isCasualGreeting('Namaste!'), true);
    assert.equal(isCasualGreeting('Hi, I want to visit Biratnagar, can you help me plan my trip?'), false);
    assert.equal(isCasualGreeting('Hello, find temples near me'), false);

    assert.equal(
      isReplanOrOrderExistingRequest(
        'Okay, I have also that for my route. Now, replan my route so I can visit every place one by one.'
      ),
      true
    );
    assert.equal(
      isReplanOrOrderExistingRequest(
        'Can you show me all of them at once in my map so I can know in which order should I go?'
      ),
      true
    );
    assert.equal(
      isReplanOrOrderExistingRequest('I want all of them, good views for Instagram, historical monuments'),
      false
    );

    assert.equal(
      isRestoreDiscussedStopsComplaint(
        'Oh bro, why you add that other new things? We have already talked about dream garden, Kanchanwari and that temple. Okay, so why new things?'
      ),
      true
    );
    assert.equal(isRestoreDiscussedStopsComplaint('find another famous temple'), false);
  });
});
