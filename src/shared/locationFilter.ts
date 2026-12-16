import type {
  LatLngLiteral,
  LocationQualityTier,
  StabilizedLocationFix,
} from './types.ts';
import { haversineDistanceMeters, normalizeCoordinates } from './tourLogic.ts';

export type RawGeolocationSample = {
  latitude: number;
  longitude: number;
  accuracy: number;
  heading?: number | null;
  speed?: number | null;
  timestamp: number;
};

export type LocationFilterDecision =
  | {
      accepted: true;
      fix: StabilizedLocationFix;
      shouldAutoCenter: boolean;
      movedMeters: number;
      reason:
        | 'initial'
        | 'accuracy_upgrade'
        | 'confirmed_relocation'
        | 'smoothed_move'
        | 'deadband_refresh'
        | 'forced_refresh';
    }
  | {
      accepted: false;
      reason:
        | 'invalid_coords'
        | 'manual_pin_locked'
        | 'stale_timestamp'
        | 'degraded_accuracy'
        | 'teleport_outlier';
    };

/**
 * Classifies browser geolocation accuracy into transparent quality tiers.
 * Desktop / Wi-Fi browsers without GPS chips frequently return coarse IP/ISP-hub
 * estimates (> 500m, often 2-20km away at a telecom POP such as Chhatarpur, Delhi).
 */
export function classifyLocationAccuracy(
  accuracyMeters: number | null | undefined
): LocationQualityTier {
  if (typeof accuracyMeters !== 'number' || !Number.isFinite(accuracyMeters) || accuracyMeters <= 0) {
    return 'coarse';
  }
  if (accuracyMeters <= 35) return 'precise';
  if (accuracyMeters <= 150) return 'good';
  if (accuracyMeters <= 500) return 'moderate';
  return 'coarse';
}

export function isFixStale(
  fix: StabilizedLocationFix | null | undefined,
  nowMs = Date.now(),
  maxAgeMs = 25_000
): boolean {
  if (!fix) return true;
  if (fix.source === 'manual') return false;
  return nowMs - fix.timestamp > maxAgeMs;
}

export function recommendedZoomForAccuracy(accuracyMeters: number | null | undefined): number {
  const tier = classifyLocationAccuracy(accuracyMeters);
  if (tier === 'precise') return 17;
  if (tier === 'good') return 16;
  if (tier === 'moderate') return 15;
  if (typeof accuracyMeters === 'number' && accuracyMeters > 4000) return 12;
  return 13;
}

export function formatLocationQualityLabel(
  source: 'gps' | 'manual' | null,
  accuracyMeters: number | null | undefined
): string {
  if (source === 'manual') return 'Exact pinned start';
  if (source !== 'gps') return 'No location';
  const tier = classifyLocationAccuracy(accuracyMeters);
  switch (tier) {
    case 'precise':
      return 'High-accuracy GPS';
    case 'good':
      return 'Good GPS lock';
    case 'moderate':
      return 'Moderate signal';
    case 'coarse':
      return 'Network/IP estimate';
  }
}

/**
 * Pure inverse-variance location stabilizer and outlier rejector.
 *
 * Solves three classic browser geolocation bugs:
 * 1. Out-of-order `getCurrentPosition` + `watchPosition` callbacks snapping backwards.
 * 2. Stray cell-tower / Wi-Fi triangulation spikes making the user marker jump away
 *    ("disappear and reappear") during live tracking.
 * 3. Micro-jitter while standing still that triggers constant re-renders and route refreshes.
 */
export function shouldHoldForWarmup(
  sample: RawGeolocationSample,
  requestStartedAtMs: number,
  nowMs = Date.now()
): boolean {
  const acc =
    typeof sample.accuracy === 'number' && Number.isFinite(sample.accuracy) && sample.accuracy > 0
      ? sample.accuracy
      : 1500;
  const elapsedMs = Math.max(0, nowMs - requestStartedAtMs);
  const sampleAgeMs =
    typeof sample.timestamp === 'number' && Number.isFinite(sample.timestamp) && sample.timestamp > 0
      ? Math.max(0, nowMs - sample.timestamp)
      : 0;
  // OS-cached reading returned from before the user clicked "My location"
  const isCachedReading = sampleAgeMs > 8000 || (sample.timestamp > 0 && sample.timestamp + 4000 < requestStartedAtMs);
  // Already have a fresh, sharp GPS lock — commit immediately with zero delay
  if (!isCachedReading && acc <= 45) {
    return false;
  }
  // Instant (<350ms) moderate reading on cold-start is frequently a cached ISP/Wi-Fi hub (e.g. Chhatarpur)
  if (elapsedMs < 350 && acc > 45) {
    return true;
  }
  // Hold moderate/coarse or cached samples briefly so real GPS/Wi-Fi triangulation can overtake them
  return isCachedReading || acc > 65;
}

export function selectBestWarmupSample(
  samples: Array<RawGeolocationSample & { receivedAtMs: number }>,
  requestStartedAtMs: number
): RawGeolocationSample | null {
  if (samples.length === 0) return null;
  if (samples.length === 1) return samples[0];

  let best = samples[0];
  let bestScore = Infinity;

  for (const s of samples) {
    const acc =
      typeof s.accuracy === 'number' && Number.isFinite(s.accuracy) && s.accuracy > 0
        ? Math.max(3, s.accuracy)
        : 2000;
    const isCached = s.timestamp > 0 && s.timestamp + 4000 < requestStartedAtMs;
    const isInstantColdBurst = s.receivedAtMs - requestStartedAtMs < 350 && acc > 60;
    // Lower score is better: accuracy dominates, cached/instant cold-start ISP fixes pay a heavy penalty,
    // and fresher follow-up readings win ties cleanly.
    const cachePenalty = isCached ? 600 : 0;
    const coldPenalty = isInstantColdBurst ? 220 : 0;
    const freshnessBonus = Math.min(80, Math.max(0, (s.receivedAtMs - requestStartedAtMs) / 40));
    const score = acc + cachePenalty + coldPenalty - freshnessBonus;

    if (score < bestScore) {
      bestScore = score;
      best = s;
    }
  }

  return best;
}

export function isConsistentRelocation(
  pending: RawGeolocationSample | null | undefined,
  current: RawGeolocationSample
): boolean {
  if (!pending) return false;
  const dtMs = current.timestamp - pending.timestamp;
  if (dtMs < 400 || dtMs > 25_000) return false;
  const dist = haversineDistanceMeters(
    normalizeCoordinates(pending.latitude, pending.longitude),
    normalizeCoordinates(current.latitude, current.longitude)
  );
  const maxAcc = Math.max(pending.accuracy || 150, current.accuracy || 150);
  const clusterRadius = Math.max(250, Math.min(2500, maxAcc * 2.2));
  return dist <= clusterRadius;
}

export function filterAndStabilizeLocation(
  prev: StabilizedLocationFix | null,
  sample: RawGeolocationSample,
  options: {
    allowAutoCenter: boolean;
    alreadyCentered: boolean;
    forceAccept?: boolean;
    inWarmup?: boolean;
    pendingRelocation?: RawGeolocationSample | null;
    deadbandMeters?: number;
    maxPlausibleSpeedMps?: number;
  }
): LocationFilterDecision {
  const {
    allowAutoCenter,
    alreadyCentered,
    forceAccept = false,
    inWarmup = false,
    pendingRelocation = null,
    deadbandMeters = 3.0,
    maxPlausibleSpeedMps = 45, // ~162 km/h: catches instant ISP/tower jumps while allowing transit
  } = options;

  if (
    !Number.isFinite(sample.latitude) ||
    !Number.isFinite(sample.longitude) ||
    sample.latitude < -90 ||
    sample.latitude > 90 ||
    sample.longitude < -180 ||
    sample.longitude > 180
  ) {
    return { accepted: false, reason: 'invalid_coords' };
  }

  // Never let a background GPS callback overwrite a user's manually pinned start location,
  // unless the user explicitly clicked Refresh/Use Live GPS (forceAccept: true).
  if (prev?.source === 'manual' && !forceAccept) {
    return { accepted: false, reason: 'manual_pin_locked' };
  }

  const cleanPos = normalizeCoordinates(sample.latitude, sample.longitude);
  const acc =
    typeof sample.accuracy === 'number' && Number.isFinite(sample.accuracy) && sample.accuracy > 0
      ? Math.max(3, sample.accuracy)
      : 1500;
  const heading =
    typeof sample.heading === 'number' && Number.isFinite(sample.heading) && sample.heading >= 0
      ? ((sample.heading % 360) + 360) % 360
      : prev?.heading ?? null;
  const speedMps =
    typeof sample.speed === 'number' && Number.isFinite(sample.speed) && sample.speed >= 0
      ? sample.speed
      : null;
  const ts =
    typeof sample.timestamp === 'number' && Number.isFinite(sample.timestamp) && sample.timestamp > 0
      ? sample.timestamp
      : Date.now();

  if (!prev || forceAccept) {
    const movedMeters = prev ? haversineDistanceMeters(prev.position, cleanPos) : 0;
    return {
      accepted: true,
      fix: {
        position: cleanPos,
        accuracyMeters: acc,
        heading,
        speedMps,
        timestamp: ts,
        tier: classifyLocationAccuracy(acc),
        source: 'gps',
        fixCount: prev && prev.source === 'gps' ? prev.fixCount + 1 : 1,
      },
      shouldAutoCenter: allowAutoCenter,
      movedMeters,
      reason: prev && forceAccept ? 'forced_refresh' : 'initial',
    };
  }

  // Drop older out-of-order cached fixes (allow 250ms clock tolerance)
  if (ts + 250 < prev.timestamp) {
    return { accepted: false, reason: 'stale_timestamp' };
  }

  const distMeters = haversineDistanceMeters(prev.position, cleanPos);
  const dtSeconds = Math.max(0.5, (ts - prev.timestamp) / 1000);

  // Sharp accuracy upgrade (e.g. from 4200m IP hub like Chhatarpur -> 18m real GPS lock):
  // Snap cleanly to the new position and recenter if allowed.
  const isMajorAccuracyUpgrade =
    (prev.accuracyMeters > 300 && acc < prev.accuracyMeters * 0.55) ||
    (prev.accuracyMeters > 120 && acc <= 55);

  if (isMajorAccuracyUpgrade) {
    return {
      accepted: true,
      fix: {
        position: cleanPos,
        accuracyMeters: acc,
        heading,
        speedMps,
        timestamp: ts,
        tier: classifyLocationAccuracy(acc),
        source: 'gps',
        fixCount: prev.fixCount + 1,
      },
      shouldAutoCenter: allowAutoCenter,
      movedMeters: distMeters,
      reason: 'accuracy_upgrade',
    };
  }

  // During an active initial lock/refresh warm-up window, if our previous fix was an unverified
  // moderate/coarse first reading (e.g. cached ISP hub like Chhatarpur at ~180–400m),
  // allow a newer, comparable-or-sharper reading to overtake it automatically so the user
  // never has to tap "My location" multiple times!
  const isWarmupReplacement =
    inWarmup &&
    prev.fixCount <= 2 &&
    prev.accuracyMeters > 45 &&
    acc <= Math.min(450, prev.accuracyMeters * 1.15) &&
    ts > prev.timestamp;

  if (isWarmupReplacement && distMeters > Math.max(150, acc * 1.15)) {
    return {
      accepted: true,
      fix: {
        position: cleanPos,
        accuracyMeters: acc,
        heading,
        speedMps,
        timestamp: ts,
        tier: classifyLocationAccuracy(acc),
        source: 'gps',
        fixCount: prev.fixCount + 1,
      },
      shouldAutoCenter: allowAutoCenter,
      movedMeters: distMeters,
      reason: 'accuracy_upgrade',
    };
  }

  // Reject sudden degraded coarse network blips once we hold a sharper lock
  // (e.g. had 20m GPS, suddenly got a 1800m Wi-Fi/ISP glitch)
  if (prev.accuracyMeters <= 250 && acc > Math.max(500, prev.accuracyMeters * 3.5)) {
    return { accepted: false, reason: 'degraded_accuracy' };
  }
  if (prev.accuracyMeters > 250 && acc > Math.max(1500, prev.accuracyMeters * 2.5)) {
    return { accepted: false, reason: 'degraded_accuracy' };
  }

  // Reject single-sample impossible teleport spikes (disappear/reappear glitch),
  // UNLESS 2 consecutive independent readings agree on the new position (confirmed relocation)
  // or the new fix is dramatically sharper.
  const impliedSpeedMps = distMeters / dtSeconds;
  const accuracyAllowanceMeters = Math.max(80, acc * 1.15);
  if (
    distMeters > accuracyAllowanceMeters &&
    impliedSpeedMps > maxPlausibleSpeedMps &&
    acc >= prev.accuracyMeters * 0.65
  ) {
    if (acc <= 500 && isConsistentRelocation(pendingRelocation, { ...sample, accuracy: acc, timestamp: ts })) {
      return {
        accepted: true,
        fix: {
          position: cleanPos,
          accuracyMeters: acc,
          heading,
          speedMps,
          timestamp: ts,
          tier: classifyLocationAccuracy(acc),
          source: 'gps',
          fixCount: prev.fixCount + 1,
        },
        shouldAutoCenter: allowAutoCenter,
        movedMeters: distMeters,
        reason: 'confirmed_relocation',
      };
    }
    return { accepted: false, reason: 'teleport_outlier' };
  }

  // Deadband filter: keep exact prior coordinate when movement is pure micro-jitter
  // while still updating timestamp, accuracy, and heading.
  const effectiveDeadband = Math.max(deadbandMeters, Math.min(18, acc * 0.12));
  if (distMeters < effectiveDeadband) {
    const nextAcc = acc < prev.accuracyMeters ? acc : prev.accuracyMeters * 0.8 + acc * 0.2;
    return {
      accepted: true,
      fix: {
        position: prev.position,
        accuracyMeters: Number(nextAcc.toFixed(1)),
        heading,
        speedMps,
        timestamp: ts,
        tier: classifyLocationAccuracy(nextAcc),
        source: 'gps',
        fixCount: prev.fixCount + 1,
      },
      shouldAutoCenter: allowAutoCenter && !alreadyCentered,
      movedMeters: 0,
      reason: 'deadband_refresh',
    };
  }

  // Inverse-variance smoothing (1D Kalman gain) weighted by accuracy and elapsed time
  // Process noise grows as time passes so genuine walking responds promptly without lag.
  const processNoiseMeters = Math.min(60, dtSeconds * 2.2);
  const prevVar = prev.accuracyMeters * prev.accuracyMeters + processNoiseMeters * processNoiseMeters;
  const newVar = acc * acc;
  let weight = prevVar / (prevVar + newVar);
  // Ensure walking fixes with large real movement don't lag awkwardly behind
  if (distMeters > Math.max(25, acc * 0.85) && acc <= 80) {
    weight = Math.max(weight, 0.78);
  } else {
    weight = Math.max(0.2, Math.min(0.92, weight));
  }

  const smoothed: LatLngLiteral = normalizeCoordinates(
    prev.position.lat + (cleanPos.lat - prev.position.lat) * weight,
    prev.position.lng + (cleanPos.lng - prev.position.lng) * weight
  );
  const blendedAcc = Math.sqrt(1 / (1 / prevVar + 1 / newVar));
  const finalAcc = Math.max(Math.min(acc, prev.accuracyMeters), Math.min(acc, blendedAcc * 1.15));

  return {
    accepted: true,
    fix: {
      position: smoothed,
      accuracyMeters: Number(finalAcc.toFixed(1)),
      heading,
      speedMps,
      timestamp: ts,
      tier: classifyLocationAccuracy(finalAcc),
      source: 'gps',
      fixCount: prev.fixCount + 1,
    },
    shouldAutoCenter: allowAutoCenter && !alreadyCentered,
    movedMeters: haversineDistanceMeters(prev.position, smoothed),
    reason: 'smoothed_move',
  };
}

export function createManualPinFix(position: LatLngLiteral, nowMs = Date.now()): StabilizedLocationFix {
  return {
    position: normalizeCoordinates(position.lat, position.lng),
    accuracyMeters: 5,
    heading: null,
    speedMps: null,
    timestamp: nowMs,
    tier: 'precise',
    source: 'manual',
    fixCount: 1,
  };
}

export type CardinalDirection = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

const CARDINALS: CardinalDirection[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/**
 * Computes distance, initial bearing (0=North clockwise), and 8-point cardinal compass
 * from `from` (e.g. visible map center) toward `to` (e.g. off-screen user location).
 */
export function computeBearingAndCompass(
  from: LatLngLiteral,
  to: LatLngLiteral
): { distanceMeters: number; bearingDeg: number; cardinal: CardinalDirection } {
  const distanceMeters = haversineDistanceMeters(from, to);
  const lat1 = (from.lat * Math.PI) / 180;
  const lat2 = (to.lat * Math.PI) / 180;
  const dLng = ((to.lng - from.lng) * Math.PI) / 180;

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const rawDeg = (Math.atan2(y, x) * 180) / Math.PI;
  const bearingDeg = ((rawDeg % 360) + 360) % 360;
  const cardinalIdx = Math.round(bearingDeg / 45) % 8;

  return {
    distanceMeters,
    bearingDeg: Math.round(bearingDeg),
    cardinal: CARDINALS[cardinalIdx],
  };
}

export type ViewportBoundsBox = {
  north: number;
  south: number;
  east: number;
  west: number;
};

/**
 * Checks whether a point lies inside a visible map bounding box (handling antimeridian wrap).
 */
export function isLatLngInBounds(
  point: LatLngLiteral,
  bounds: ViewportBoundsBox
): boolean {
  if (point.lat < bounds.south || point.lat > bounds.north) return false;
  if (bounds.west <= bounds.east) {
    return point.lng >= bounds.west && point.lng <= bounds.east;
  }
  // Crosses 180° antimeridian
  return point.lng >= bounds.west || point.lng <= bounds.east;
}
