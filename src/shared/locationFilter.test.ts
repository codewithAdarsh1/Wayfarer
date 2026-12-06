import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLocationAccuracy,
  computeBearingAndCompass,
  createManualPinFix,
  filterAndStabilizeLocation,
  isConsistentRelocation,
  isFixStale,
  isLatLngInBounds,
  recommendedZoomForAccuracy,
  selectBestWarmupSample,
  shouldHoldForWarmup,
} from './locationFilter.ts';

describe('locationFilter GPS stabilization & outlier rejection', () => {
  it('classifies accuracy tiers including coarse ISP/IP estimates', () => {
    assert.equal(classifyLocationAccuracy(12), 'precise');
    assert.equal(classifyLocationAccuracy(85), 'good');
    assert.equal(classifyLocationAccuracy(320), 'moderate');
    assert.equal(classifyLocationAccuracy(4200), 'coarse');
    assert.equal(classifyLocationAccuracy(null), 'coarse');
  });

  it('rejects out-of-order stale timestamps', () => {
    const t0 = 1_700_000_010_000;
    const first = filterAndStabilizeLocation(
      null,
      { latitude: 28.6139, longitude: 77.209, accuracy: 20, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(first.accepted, true);
    if (!first.accepted) return;

    const older = filterAndStabilizeLocation(
      first.fix,
      { latitude: 28.5067, longitude: 77.175, accuracy: 25, timestamp: t0 - 5000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(older.accepted, false);
    if (!older.accepted) {
      assert.equal(older.reason, 'stale_timestamp');
    }
  });

  it('rejects sudden degraded coarse ISP hub blips (Chhatarpur-style jump)', () => {
    const t0 = 1_700_000_000_000;
    const first = filterAndStabilizeLocation(
      null,
      { latitude: 28.6315, longitude: 77.2167, accuracy: 18, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(first.accepted, true);
    if (!first.accepted) return;

    // 14km jump to Chhatarpur with 4200m coarse ISP accuracy
    const ispBlip = filterAndStabilizeLocation(
      first.fix,
      { latitude: 28.5067, longitude: 77.175, accuracy: 4200, timestamp: t0 + 2000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(ispBlip.accepted, false);
    if (!ispBlip.accepted) {
      assert.equal(ispBlip.reason, 'degraded_accuracy');
    }
  });

  it('rejects impossible teleport spikes with similar accuracy', () => {
    const t0 = 1_700_000_000_000;
    const first = filterAndStabilizeLocation(
      null,
      { latitude: 37.7749, longitude: -122.4194, accuracy: 25, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(first.accepted, true);
    if (!first.accepted) return;

    // 12km teleport in 2 seconds (~6000 m/s)
    const teleport = filterAndStabilizeLocation(
      first.fix,
      { latitude: 37.882, longitude: -122.4194, accuracy: 25, timestamp: t0 + 2000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(teleport.accepted, false);
    if (!teleport.accepted) {
      assert.equal(teleport.reason, 'teleport_outlier');
    }
  });

  it('snaps cleanly when upgrading from coarse ISP hub to sharp GPS lock', () => {
    const t0 = 1_700_000_000_000;
    const coarse = filterAndStabilizeLocation(
      null,
      { latitude: 28.5067, longitude: 77.175, accuracy: 4200, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(coarse.accepted, true);
    if (!coarse.accepted) return;
    assert.equal(coarse.fix.tier, 'coarse');

    const sharp = filterAndStabilizeLocation(
      coarse.fix,
      { latitude: 28.6315, longitude: 77.2167, accuracy: 15, timestamp: t0 + 3000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(sharp.accepted, true);
    if (!sharp.accepted) return;
    assert.equal(sharp.reason, 'accuracy_upgrade');
    assert.equal(sharp.shouldAutoCenter, true);
    assert.equal(sharp.fix.tier, 'precise');
    assert.equal(sharp.fix.position.lat, 28.6315);
  });

  it('applies deadband jitter suppression when standing still', () => {
    const t0 = 1_700_000_000_000;
    const first = filterAndStabilizeLocation(
      null,
      { latitude: 37.7749, longitude: -122.4194, accuracy: 20, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(first.accepted, true);
    if (!first.accepted) return;

    // ~1.1m micro-jitter
    const jitter = filterAndStabilizeLocation(
      first.fix,
      { latitude: 37.77491, longitude: -122.4194, accuracy: 20, timestamp: t0 + 2000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(jitter.accepted, true);
    if (!jitter.accepted) return;
    assert.equal(jitter.reason, 'deadband_refresh');
    assert.equal(jitter.movedMeters, 0);
    assert.deepEqual(jitter.fix.position, first.fix.position);
  });

  it('never allows background GPS to overwrite a manual start pin', () => {
    const pin = createManualPinFix({ lat: 28.6315, lng: 77.2167 }, 1_700_000_000_000);
    const res = filterAndStabilizeLocation(
      pin,
      { latitude: 28.5067, longitude: 77.175, accuracy: 10, timestamp: 1_700_000_005_000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(res.accepted, false);
    if (!res.accepted) {
      assert.equal(res.reason, 'manual_pin_locked');
    }
    assert.equal(isFixStale(pin, 1_700_999_999_000), false);
    assert.equal(recommendedZoomForAccuracy(4500), 12);
    assert.equal(recommendedZoomForAccuracy(12), 17);
  });

  it('allows explicit forceAccept refresh to escape a stale Wi-Fi hub or release manual pin', () => {
    const t0 = 1_700_000_000_000;
    // Laptop initially reports bogus Chhatarpur router entry at 180m accuracy
    const staleHub = filterAndStabilizeLocation(
      null,
      { latitude: 28.5067, longitude: 77.175, accuracy: 180, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(staleHub.accepted, true);
    if (!staleHub.accepted) return;

    // Background update 15km away at similar 150m accuracy is rejected as teleport outlier
    const blockedBg = filterAndStabilizeLocation(
      staleHub.fix,
      { latitude: 28.6315, longitude: 77.2167, accuracy: 150, timestamp: t0 + 3000 },
      { allowAutoCenter: true, alreadyCentered: true }
    );
    assert.equal(blockedBg.accepted, false);
    if (!blockedBg.accepted) {
      assert.equal(blockedBg.reason, 'teleport_outlier');
    }

    // Explicit user refresh (forceAccept: true) snaps cleanly to the fresh reading
    const forced = filterAndStabilizeLocation(
      staleHub.fix,
      { latitude: 28.6315, longitude: 77.2167, accuracy: 150, timestamp: t0 + 4000 },
      { allowAutoCenter: true, alreadyCentered: true, forceAccept: true }
    );
    assert.equal(forced.accepted, true);
    if (!forced.accepted) return;
    assert.equal(forced.reason, 'forced_refresh');
    assert.equal(forced.shouldAutoCenter, true);
    assert.equal(forced.fix.position.lat, 28.6315);

    // Explicit user refresh can also release a manual pin only when a real GPS sample arrives
    const pin = createManualPinFix({ lat: 28.5, lng: 77.1 }, t0);
    const released = filterAndStabilizeLocation(
      pin,
      { latitude: 26.4525, longitude: 87.2718, accuracy: 22, timestamp: t0 + 5000 },
      { allowAutoCenter: true, alreadyCentered: true, forceAccept: true }
    );
    assert.equal(released.accepted, true);
    if (!released.accepted) return;
    assert.equal(released.fix.source, 'gps');
    assert.equal(released.reason, 'forced_refresh');
  });

  it('computes accurate compass direction and viewport bounds checks for off-screen indicator', () => {
    // From Biratnagar looking toward New Delhi (roughly WNW -> W)
    const biratnagar = { lat: 26.4525, lng: 87.2718 };
    const delhi = { lat: 28.6315, lng: 77.2167 };
    const compass = computeBearingAndCompass(biratnagar, delhi);
    assert.ok(compass.distanceMeters > 950_000 && compass.distanceMeters < 1_100_000);
    assert.ok(compass.cardinal === 'W' || compass.cardinal === 'NW');

    // Pure north check
    const north = computeBearingAndCompass({ lat: 26.0, lng: 87.0 }, { lat: 27.0, lng: 87.0 });
    assert.equal(north.cardinal, 'N');
    assert.equal(north.bearingDeg, 0);

    // Bounds check including antimeridian wrap
    assert.equal(
      isLatLngInBounds(biratnagar, { north: 26.5, south: 26.4, east: 87.35, west: 87.2 }),
      true
    );
    assert.equal(
      isLatLngInBounds(delhi, { north: 26.5, south: 26.4, east: 87.35, west: 87.2 }),
      false
    );
    assert.equal(
      isLatLngInBounds({ lat: 10, lng: 179.5 }, { north: 15, south: 5, east: -179, west: 179 }),
      true
    );
  });

  it('holds cached/instant Chhatarpur cold-start sample and picks real Biratnagar lock on first attempt', () => {
    const startMs = 1_700_000_010_000;
    // Instant cached ISP reading in Chhatarpur (220m accuracy, stale timestamp)
    const chhatarpur = {
      latitude: 24.9178,
      longitude: 79.591,
      accuracy: 220,
      timestamp: startMs - 15_000,
      receivedAtMs: startMs + 90,
    };
    assert.equal(shouldHoldForWarmup(chhatarpur, startMs, startMs + 90), true);

    // Fresh sharp GPS reading in Biratnagar commits immediately without waiting
    const sharpBiratnagar = {
      latitude: 26.469,
      longitude: 87.278,
      accuracy: 28,
      timestamp: startMs + 1400,
      receivedAtMs: startMs + 1450,
    };
    assert.equal(shouldHoldForWarmup(sharpBiratnagar, startMs, startMs + 1450), false);

    // Even if Biratnagar has similar moderate accuracy (240m), it beats the cached instant Chhatarpur hub
    const modBiratnagar = {
      latitude: 26.469,
      longitude: 87.278,
      accuracy: 240,
      timestamp: startMs + 1800,
      receivedAtMs: startMs + 1850,
    };
    const picked = selectBestWarmupSample([chhatarpur, modBiratnagar], startMs);
    assert.ok(picked);
    assert.equal(picked.latitude, 26.469);
  });

  it('auto-upgrades from first-attempt Chhatarpur fix during warm-up and via 2-sample confirmation without re-clicking', () => {
    const t0 = 1_700_000_000_000;
    const chhatarpur = filterAndStabilizeLocation(
      null,
      { latitude: 24.9178, longitude: 79.591, accuracy: 220, timestamp: t0 },
      { allowAutoCenter: true, alreadyCentered: false }
    );
    assert.equal(chhatarpur.accepted, true);
    if (!chhatarpur.accepted) return;

    // 3s later during warm-up window, real Biratnagar arrives at 190m accuracy — must NOT get trapped!
    const upgraded = filterAndStabilizeLocation(
      chhatarpur.fix,
      { latitude: 26.469, longitude: 87.278, accuracy: 190, timestamp: t0 + 3000 },
      { allowAutoCenter: true, alreadyCentered: true, inWarmup: true }
    );
    assert.equal(upgraded.accepted, true);
    if (!upgraded.accepted) return;
    assert.equal(upgraded.reason, 'accuracy_upgrade');
    assert.equal(upgraded.fix.position.lat, 26.469);

    // Steady-state (inWarmup: false): single glitch is rejected, 2 consistent readings relocate cleanly
    const cand1 = { latitude: 27.7172, longitude: 85.324, accuracy: 140, timestamp: t0 + 60_000 };
    const singleSpike = filterAndStabilizeLocation(upgraded.fix, cand1, {
      allowAutoCenter: true,
      alreadyCentered: true,
      inWarmup: false,
    });
    assert.equal(singleSpike.accepted, false);

    const cand2 = { latitude: 27.7174, longitude: 85.3242, accuracy: 135, timestamp: t0 + 62_000 };
    assert.equal(isConsistentRelocation(cand1, cand2), true);
    const confirmed = filterAndStabilizeLocation(upgraded.fix, cand2, {
      allowAutoCenter: true,
      alreadyCentered: true,
      inWarmup: false,
      pendingRelocation: cand1,
    });
    assert.equal(confirmed.accepted, true);
    if (!confirmed.accepted) return;
    assert.equal(confirmed.reason, 'confirmed_relocation');
    assert.equal(confirmed.fix.position.lat, 27.7174);
  });
});
