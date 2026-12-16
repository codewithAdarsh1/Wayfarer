import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPhotoTip,
  buildWhyFamous,
  fameScore,
  hasGenericJunctionOrLocalAreaSignal,
  isTouristWorthy,
  rankCandidatesByProminence,
} from './prominence.ts';

describe('prominence fame scoring and tourist worthiness filters', () => {
  it('flags generic chowks, junctions, and street intersections while preserving famous sites', () => {
    assert.equal(hasGenericJunctionOrLocalAreaSignal({ name: 'Namuna Chouk' }), true);
    assert.equal(hasGenericJunctionOrLocalAreaSignal({ name: 'Mahendra Chowk' }), true);
    assert.equal(
      hasGenericJunctionOrLocalAreaSignal({ name: 'Traffic Crossing', primaryType: 'intersection' }),
      true
    );
    assert.equal(hasGenericJunctionOrLocalAreaSignal({ name: 'Kali Mandir' }), false);
    assert.equal(hasGenericJunctionOrLocalAreaSignal({ name: 'Bargachhi Temple' }), false);
  });

  it('filters out chowks and utilities from sightseeing queries unless explicitly requested', () => {
    assert.equal(
      isTouristWorthy(
        { name: 'Namuna Chouk', primaryType: 'intersection' },
        { query: 'famous tourist places in Biratnagar' }
      ),
      false
    );
    assert.equal(
      isTouristWorthy(
        { name: 'Namuna Chouk', primaryType: 'intersection' },
        { query: 'take me to Mahendra Chowk' }
      ),
      true
    );
    assert.equal(
      isTouristWorthy(
        { name: 'Nabil Bank ATM', primaryType: 'atm' },
        { query: 'famous places to visit' }
      ),
      false
    );
    assert.equal(
      isTouristWorthy(
        { name: 'Nabil Bank ATM', primaryType: 'atm' },
        { query: 'nearest ATM' }
      ),
      true
    );
  });

  it('respects photoFocus and user excludeCategories from feedback', () => {
    assert.equal(
      isTouristWorthy(
        { name: 'Generic Hardware Store', primaryType: 'shop' },
        { query: 'Instagram photo spots', photoFocus: true }
      ),
      false
    );
    assert.equal(
      isTouristWorthy(
        { name: 'Rani Pokhari Viewpoint', primaryType: 'viewpoint', scenicViewpoint: true },
        { query: 'Instagram photo spots', photoFocus: true }
      ),
      true
    );
    assert.equal(
      isTouristWorthy(
        { name: 'Local Bazaar', primaryType: 'market' },
        { query: 'explore', excludeCategories: ['market'] }
      ),
      false
    );
  });

  it('ranks prominent Wikipedia/high-review landmarks well above closer minor spots', () => {
    const minorClose = {
      name: 'Side Alley Shrine',
      rating: 4.1,
      userRatingCount: 8,
      primaryType: 'hindu_temple',
    };
    const famousLandmark = {
      name: 'Kali Mandir Biratnagar',
      rating: 4.8,
      userRatingCount: 1450,
      hasWikipedia: true,
      heritage: 'yes',
      primaryType: 'hindu_temple',
    };
    const chowk = {
      name: 'Namuna Chouk',
      rating: 4.9,
      userRatingCount: 12,
      primaryType: 'intersection',
    };

    assert.ok(fameScore(famousLandmark) > fameScore(minorClose));
    assert.ok(fameScore(minorClose) > fameScore(chowk));

    const ranked = rankCandidatesByProminence([chowk, minorClose, famousLandmark], {
      photoFocus: true,
    });
    assert.equal(ranked[0].name, 'Kali Mandir Biratnagar');
    assert.ok(ranked[0].whyFamous.includes('4.8★'));
    assert.ok(ranked[0].whyFamous.includes('Wikipedia'));
    assert.ok(ranked[0].photoTip && ranked[0].photoTip.length > 10);
  });

  it('builds grounded whyFamous strings and category-tailored photoTips without inventing data', () => {
    const why = buildWhyFamous(
      { name: 'Durga Temple', rating: 4.6, userRatingCount: 220, hasWikipedia: false },
      [
        { name: 'Durga Temple', rating: 4.6, userRatingCount: 220 },
        { name: 'Small Shrine', rating: 4.3, userRatingCount: 15 },
      ]
    );
    assert.match(why, /4\.6★/);
    assert.match(why, /most reviewed here/);

    const fallbackWhy = buildWhyFamous({ name: 'Ancient Gate', primaryType: 'monument' });
    assert.equal(fallbackWhy, 'Listed monument (no verified rating or Wikipedia record)');

    assert.match(buildPhotoTip({ name: 'Hilltop Viewpoint', primaryType: 'viewpoint' }) ?? '', /horizon/i);
    assert.match(buildPhotoTip({ name: 'Krishna Mandir', primaryType: 'hindu_temple' }) ?? '', /golden hour/i);
  });

  it('filters streets (Uttam marga), compound chowks (Ramchowk), refineries, polytechnics, bazaars, and locality centroids', () => {
    const opts = { query: 'Instagram photo spots', cityName: 'Tankisinuwari, Koshi Province' };
    assert.equal(isTouristWorthy({ name: 'Uttam marga', primaryType: 'route' }, opts), false);
    assert.equal(isTouristWorthy({ name: 'Ramchowk' }, opts), false);
    assert.equal(isTouristWorthy({ name: 'Kwality oil refinery' }, opts), false);
    assert.equal(isTouristWorthy({ name: 'Sailaja Acharya Memorial Polytechnic', primaryType: 'school' }, opts), false);
    assert.equal(isTouristWorthy({ name: 'NAYA BAZAR', primaryType: 'market' }, opts), false);
    assert.equal(isTouristWorthy({ name: 'Tankisinuwari', primaryType: 'locality', rating: 4.4, userRatingCount: 33 }, opts), false);
    assert.equal(isTouristWorthy({ name: 'Tankisinuwari', rating: 4.4, userRatingCount: 33 }, opts), false);

    // Still allow explicit utility/market requests
    assert.equal(isTouristWorthy({ name: 'NAYA BAZAR', primaryType: 'market' }, { query: 'local market bazaar' }), true);
  });

  it('prevents 5.0★ (1 review) from outranking well-reviewed landmarks and fixes singular "1 review" grammar', () => {
    const oneReviewSpot = {
      name: 'PANCHESHOR MANDIR (TEMPLE)',
      rating: 5.0,
      userRatingCount: 1,
      primaryType: 'hindu_temple',
    };
    const establishedTemple = {
      name: 'Krishna Pranami Mandir',
      rating: 4.6,
      userRatingCount: 342,
      primaryType: 'hindu_temple',
    };
    assert.ok(fameScore(establishedTemple) > fameScore(oneReviewSpot));
    assert.equal(buildWhyFamous(oneReviewSpot), '5.0★ (1 review)');
  });
});
