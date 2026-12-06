import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanOsmSearchQuery,
  computeBoundingBox,
  formatNominatimAddress,
  formatNominatimAreaLabel,
  formatOsrmStepInstruction,
  parseNominatimItem,
  parsePhotonFeature,
} from './services/openPlacesService.ts';
import { extractExplicitDestination } from './services/aiGateway.ts';

describe('openPlacesService pure helpers', () => {
  it('computes clamped geographic bounding boxes', () => {
    const box = computeBoundingBox(26.4525, 87.2718, 5000);
    assert.ok(box.minLat < 26.4525 && box.maxLat > 26.4525);
    assert.ok(box.minLon < 87.2718 && box.maxLon > 87.2718);
    // ~5km is roughly 0.045 deg latitude
    const latSpan = box.maxLat - box.minLat;
    assert.ok(latSpan > 0.07 && latSpan < 0.12);

    const poleBox = computeBoundingBox(84.9, 179.9, 50_000);
    assert.equal(poleBox.maxLat, 85);
    assert.equal(poleBox.maxLon, 180);
  });

  it('strips conversational filler and typos in cleanOsmSearchQuery', () => {
    assert.equal(cleanOsmSearchQuery('find me the nearest pharmacy'), 'pharmacy');
    assert.equal(cleanOsmSearchQuery('Please show me nearnest cafe near me!'), 'cafe');
    assert.equal(cleanOsmSearchQuery('take me to a quiet park around here'), 'park');
    assert.equal(cleanOsmSearchQuery('Kali Mandir'), 'Kali Mandir');
  });

  it('parses Nominatim place items and formats concise addresses', () => {
    const parsed = parseNominatimItem({
      osm_type: 'node',
      osm_id: 987654,
      lat: '26.458608',
      lon: '87.287322',
      name: 'Eastern Regional Medical Store',
      category: 'amenity',
      type: 'pharmacy',
      address: {
        road: 'Main Road',
        suburb: 'Tinpaini',
        city: 'Biratnagar',
        state: 'Koshi Province',
        country: 'Nepal',
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.id, 'osm-node-987654');
    assert.equal(parsed.name, 'Eastern Regional Medical Store');
    assert.equal(parsed.primaryType, 'pharmacy');
    assert.equal(parsed.source, 'osm');
    assert.equal(parsed.address, 'Main Road, Tinpaini, Biratnagar');

    assert.equal(parseNominatimItem({ lat: 'bad', lon: '87.2', name: 'X' }), null);
  });

  it('formats Nominatim area labels cleanly with coordinate fallback', () => {
    assert.equal(
      formatNominatimAreaLabel(
        {
          address: { suburb: 'Tinpaini', city: 'Biratnagar', state: 'Koshi' },
        },
        26.45,
        87.27
      ),
      'Tinpaini, Biratnagar'
    );
    assert.equal(
      formatNominatimAreaLabel(
        {
          address: { city: 'Pokhara', state: 'Gandaki' },
        },
        28.2,
        83.98
      ),
      'Pokhara, Gandaki'
    );
    assert.equal(
      formatNominatimAddress({ display_name: 'Koshi Hospital, Hospital Chowk, Biratnagar, Nepal' }),
      'Koshi Hospital, Hospital Chowk, Biratnagar'
    );
    assert.equal(formatNominatimAreaLabel({}, 26.4525, 87.2718), '26.4525, 87.2718');
  });

  it('parses Photon GeoJSON features (lon, lat ordering)', () => {
    const parsed = parsePhotonFeature({
      geometry: { coordinates: [87.2718, 26.4525] },
      properties: {
        osm_type: 'N',
        osm_id: 12345,
        osm_key: 'amenity',
        osm_value: 'cafe',
        name: 'Himalayan Java',
        street: 'Traffic Chowk',
        city: 'Biratnagar',
        country: 'Nepal',
      },
    });
    assert.ok(parsed);
    assert.equal(parsed.id, 'osm-n-12345');
    assert.equal(parsed.latitude, 26.4525);
    assert.equal(parsed.longitude, 87.2718);
    assert.equal(parsed.primaryType, 'cafe');
    assert.equal(parsed.address, 'Traffic Chowk, Biratnagar, Nepal');
    assert.equal(parsePhotonFeature({ geometry: { coordinates: undefined } }), null);
  });

  it('formats OSRM turn-by-turn foot instructions clearly', () => {
    assert.equal(
      formatOsrmStepInstruction({
        name: 'Main Road',
        maneuver: { type: 'depart', modifier: 'north' },
      }),
      'Head north on Main Road'
    );
    assert.equal(
      formatOsrmStepInstruction({
        name: 'Hanuman Das Marg',
        maneuver: { type: 'turn', modifier: 'left' },
      }),
      'Turn left onto Hanuman Das Marg'
    );
    assert.equal(
      formatOsrmStepInstruction({
        name: 'Traffic Chowk',
        maneuver: { type: 'roundabout' },
      }),
      'Take the roundabout onto Traffic Chowk'
    );
    assert.equal(
      formatOsrmStepInstruction({
        maneuver: { type: 'arrive' },
      }),
      'Arrive at stop'
    );
  });
});

describe('extractExplicitDestination', () => {
  it('extracts lowercase and multi-word remote destinations even with nearest', () => {
    assert.equal(extractExplicitDestination('nearest pharmacy in biratnagar'), 'biratnagar');
    assert.equal(extractExplicitDestination('I want to visit Pokhara!'), 'Pokhara');
    assert.equal(extractExplicitDestination('famous places to visit in New Delhi'), 'New Delhi');
    assert.equal(extractExplicitDestination('coffee shops around Kathmandu?'), 'Kathmandu');
  });

  it('ignores self-referential phrases like near me / around here', () => {
    assert.equal(extractExplicitDestination('nearest pharmacy near me'), null);
    assert.equal(extractExplicitDestination('quiet walk around here'), null);
    assert.equal(extractExplicitDestination('find a cafe in this area'), null);
  });
});
