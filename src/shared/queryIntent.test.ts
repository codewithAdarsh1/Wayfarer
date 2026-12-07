import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyQueryIntent,
  isOpenTripGreeting,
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

    // Direct city visit still generates an immediate tour (Turn 5 requirement)
    assert.equal(isOpenTripGreeting('I want to visit Biratnagar').isOpen, false);
    assert.equal(
      isOpenTripGreeting('Can you help me plan a 2-hour architecture walk in San Francisco?')
        .isOpen,
      false
    );
  });

  it('parses unpredictable route keep/add/remove mutations and UI distraction controls', () => {
    const active = ['Kali Mandir', 'Central Park', 'City Cafe'];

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
});
