import type {
  LandmarkStop,
  LatLngLiteral,
  PathQualityReport,
  RouteLegInfo,
  RouteProfile,
  RouteSummaryInfo,
  SavedTourPlan,
  UserPreferences,
} from './types.ts';

const EARTH_RADIUS_METERS = 6371000;

export function sanitizeApiKey(raw: string | undefined | null): string {
  const val = (raw ?? '').trim();
  if (!val) return '';
  if (
    /^MY_/i.test(val) ||
    /^YOUR_/i.test(val) ||
    /^<.*>$/.test(val) ||
    /^(placeholder|changeme|none|null|undefined|test)$/i.test(val)
  ) {
    return '';
  }
  return val;
}

export function sanitizeExternalUrl(rawUrl: string | undefined | null): string | undefined {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function createEmptyPreferences(): UserPreferences {
  return {
    likes: [],
    dislikes: [],
    interests: [],
    visited: [],
    excludeCategories: [],
    pace: 'relaxed',
    routeProfile: 'balanced',
    duration: 'classic',
    voiceName: 'Kore',
    speechRate: 1.0,
    preferredLanguage: 'Auto',
    cleanMapMode: false,
  };
}

export function normalizeCoordinates(lat: number, lng: number): LatLngLiteral {
  const clampedLat = Math.max(-90, Math.min(90, Number.isFinite(lat) ? lat : 37.7749));
  let normalizedLng = Number.isFinite(lng) ? lng : -122.4194;
  if (normalizedLng > 180 || normalizedLng < -180) {
    normalizedLng = ((((normalizedLng + 180) % 360) + 360) % 360) - 180;
    if (normalizedLng === -180 && lng > 0) {
      normalizedLng = 180;
    }
  }
  return {
    lat: Number(clampedLat.toFixed(6)),
    lng: Number(normalizedLng.toFixed(6)),
  };
}

/**
 * Generates a quantized spatial cache key (~110m grid at precision=3, ~1.1km at 2)
 * so nearby concurrent travelers share landmark and reverse-geocode caches.
 */
export function geoCacheKey(lat: number, lng: number, precision = 3): string {
  const norm = normalizeCoordinates(lat, lng);
  return `${norm.lat.toFixed(precision)},${norm.lng.toFixed(precision)}`;
}

export function haversineDistanceMeters(a: LatLngLiteral, b: LatLngLiteral): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function walkingSpeedForPace(pace?: string): number {
  switch ((pace || '').toLowerCase()) {
    case 'brisk':
      return 96; // ~5.8 km/h
    case 'moderate':
      return 82; // ~4.9 km/h
    case 'relaxed':
    default:
      return 74; // ~4.4 km/h
  }
}

export function estimateWalkingMinutes(
  distanceMeters: number,
  metersPerMinute = 78
): number {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) return 0;
  return Math.max(1, Math.round(distanceMeters / metersPerMinute));
}

export function formatDistance(distanceMeters: number): string {
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0) return '0 m';
  if (distanceMeters < 1000) return `${Math.round(distanceMeters)} m`;
  return `${(distanceMeters / 1000).toFixed(2)} km`;
}

export function formatDuration(durationMillis: number): string {
  if (!Number.isFinite(durationMillis) || durationMillis <= 0) return '0 min';
  const totalMinutes = Math.max(1, Math.round(durationMillis / 60000));
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours} hr ${mins} min` : `${hours} hr`;
}

export function formatCategoryLabel(primaryType?: string): string {
  if (!primaryType) return 'Local stop';
  const clean = primaryType
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean === 'point of interest' || clean === 'establishment') {
    return 'Local landmark';
  }
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function segmentCost(
  a: LatLngLiteral,
  b: LatLngLiteral,
  hazards: PathQualityReport[] = [],
  profile: RouteProfile = 'balanced'
): number {
  const baseDist = haversineDistanceMeters(a, b);
  if (hazards.length === 0 || profile === 'fastest') return baseDist;

  const weight =
    profile === 'quiet'
      ? 1.8
      : profile === 'scenic'
        ? 1.3
        : profile === 'lively'
          ? 0.9
          : 0.7;
  let penalty = 0;
  const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };

  for (const h of hazards) {
    if (h.category === 'quiet' || h.category === 'shaded') continue;
    if (profile === 'lively' && (h.category === 'crowded' || h.category === 'noisy')) continue;
    const c = { lat: h.latitude, lng: h.longitude };
    const minD = Math.min(
      haversineDistanceMeters(mid, c),
      haversineDistanceMeters(b, c)
    );
    if (minD <= h.radiusMeters * 1.4) {
      const proximity = 1 - minD / (h.radiusMeters * 1.4);
      penalty += 320 * proximity * h.severity * weight;
    }
  }
  return baseDist + penalty;
}

function totalPathCost(
  origin: LatLngLiteral,
  ordered: LandmarkStop[],
  hazards: PathQualityReport[],
  profile: RouteProfile,
  roundTrip: boolean
): number {
  if (ordered.length === 0) return 0;
  let total = segmentCost(
    origin,
    { lat: ordered[0].latitude, lng: ordered[0].longitude },
    hazards,
    profile
  );
  for (let i = 1; i < ordered.length; i++) {
    total += segmentCost(
      { lat: ordered[i - 1].latitude, lng: ordered[i - 1].longitude },
      { lat: ordered[i].latitude, lng: ordered[i].longitude },
      hazards,
      profile
    );
  }
  if (roundTrip && ordered.length > 1) {
    const last = ordered[ordered.length - 1];
    total += segmentCost({ lat: last.latitude, lng: last.longitude }, origin, hazards, profile);
  }
  return total;
}

/**
 * Nearest-neighbor seeding followed by 2-opt local search so multi-stop walking routes
 * eliminate crossing paths, minimize backtracking, and penalize legs passing through
 * user-reported noisy, crowded, or blocked zones.
 */
export function optimizeWalkingOrder(
  origin: LatLngLiteral,
  stops: LandmarkStop[],
  options?: {
    reports?: PathQualityReport[];
    profile?: RouteProfile;
    roundTrip?: boolean;
    pace?: string;
    fixedStart?: boolean;
    fixedEnd?: boolean;
  }
): LandmarkStop[] {
  if (stops.length <= 1) {
    if (stops.length === 1) {
      const d = haversineDistanceMeters(origin, {
        lat: stops[0].latitude,
        lng: stops[0].longitude,
      });
      return [
        {
          ...stops[0],
          walkingMinutesFromPrev: d > 20 ? estimateWalkingMinutes(d, walkingSpeedForPace(options?.pace)) : 0,
        },
      ];
    }
    return stops;
  }

  const hazards = (options?.reports ?? []).filter(
    (r) =>
      r.clearedVotes < r.confirmations + 2 &&
      r.category !== 'quiet' &&
      r.category !== 'shaded'
  );
  const profile = options?.profile ?? 'balanced';
  const roundTrip = options?.roundTrip ?? false;
  const speed = walkingSpeedForPace(options?.pace);
  const fixedStart = Boolean(options?.fixedStart);
  const fixedEnd = Boolean(options?.fixedEnd) && !roundTrip && stops.length >= 2;

  const pinnedStart = fixedStart ? stops[0] : null;
  const pinnedEnd = fixedEnd ? stops[stops.length - 1] : null;
  const middleInput = stops.slice(
    pinnedStart ? 1 : 0,
    pinnedEnd ? stops.length - 1 : stops.length
  );

  // Step 1: Nearest-neighbor seed over movable stops
  const remaining = [...middleInput];
  let bestMiddle: LandmarkStop[] = [];
  let cursor: LatLngLiteral = pinnedStart
    ? { lat: pinnedStart.latitude, lng: pinnedStart.longitude }
    : origin;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i];
      const cost = segmentCost(
        cursor,
        { lat: candidate.latitude, lng: candidate.longitude },
        hazards,
        profile
      );
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    const [chosen] = remaining.splice(bestIdx, 1);
    bestMiddle.push(chosen);
    cursor = { lat: chosen.latitude, lng: chosen.longitude };
  }

  const assemble = (mid: LandmarkStop[]): LandmarkStop[] => {
    const out: LandmarkStop[] = [];
    if (pinnedStart) out.push(pinnedStart);
    out.push(...mid);
    if (pinnedEnd) out.push(pinnedEnd);
    return out;
  };

  // Step 2: 2-opt edge-swap refinement on movable stops (keeps pinned Start & End fixed!)
  let best = assemble(bestMiddle);
  let bestScore = totalPathCost(origin, best, hazards, profile, roundTrip);
  const minMovableForSwap = pinnedEnd ? 2 : 3;
  if (bestMiddle.length >= minMovableForSwap) {
    let improved = true;
    let passes = 0;
    while (improved && passes < 24) {
      improved = false;
      passes++;
      for (let i = 0; i < bestMiddle.length - 1; i++) {
        for (let k = i + 1; k < bestMiddle.length; k++) {
          const candidateMid = [
            ...bestMiddle.slice(0, i),
            ...bestMiddle.slice(i, k + 1).reverse(),
            ...bestMiddle.slice(k + 1),
          ];
          const candidateFull = assemble(candidateMid);
          const score = totalPathCost(origin, candidateFull, hazards, profile, roundTrip);
          if (score + 1 < bestScore) {
            bestMiddle = candidateMid;
            best = candidateFull;
            bestScore = score;
            improved = true;
          }
        }
      }
    }
  }

  // Step 3: Populate realistic walking minute estimates per leg
  let prev: LatLngLiteral = origin;
  return best.map((stop) => {
    const curr = { lat: stop.latitude, lng: stop.longitude };
    const dist = haversineDistanceMeters(prev, curr);
    prev = curr;
    return {
      ...stop,
      walkingMinutesFromPrev: dist > 20 ? estimateWalkingMinutes(dist, speed) : 0,
      legDistanceMeters: Math.round(dist),
    };
  });
}

/**
 * Applies exact Google Routes API leg distances & durations onto stops
 * (never leaving stale straight-line estimates when real sidewalk data exists).
 */
export function applyRealLegMetricsToStops(
  stops: LandmarkStop[],
  legs: RouteLegInfo[],
  includesOrigin: boolean,
  pace?: string
): LandmarkStop[] {
  if (stops.length === 0 || legs.length === 0) return stops;
  const paceMultiplier =
    pace === 'brisk' ? 0.85 : pace === 'relaxed' ? 1.08 : 1.0;

  return stops.map((stop, idx) => {
    const legIdx = includesOrigin ? idx : idx - 1;
    if (legIdx < 0 || legIdx >= legs.length) {
      return {
        ...stop,
        walkingMinutesFromPrev: idx === 0 && !includesOrigin ? 0 : stop.walkingMinutesFromPrev,
        legDistanceMeters: idx === 0 && !includesOrigin ? 0 : stop.legDistanceMeters,
      };
    }
    const leg = legs[legIdx];
    const adjustedMs = leg.durationMillis * paceMultiplier;
    return {
      ...stop,
      walkingMinutesFromPrev: Math.max(1, Math.round(adjustedMs / 60000)),
      legDistanceMeters: Math.round(leg.distanceMeters),
    };
  });
}

function dedupeStrings(items: string[], maxItems = 12): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export function mergePreferences(
  current: UserPreferences,
  incoming: Partial<UserPreferences>
): UserPreferences {
  const nextRate =
    typeof incoming.speechRate === 'number' &&
    Number.isFinite(incoming.speechRate) &&
    incoming.speechRate >= 0.75 &&
    incoming.speechRate <= 1.5
      ? incoming.speechRate
      : current.speechRate ?? 1.0;

  return {
    likes: dedupeStrings([...(current.likes ?? []), ...(incoming.likes ?? [])]),
    dislikes: dedupeStrings([...(current.dislikes ?? []), ...(incoming.dislikes ?? [])]),
    interests: dedupeStrings([...(current.interests ?? []), ...(incoming.interests ?? [])]),
    visited: dedupeStrings([...(current.visited ?? []), ...(incoming.visited ?? [])], 25),
    excludeCategories: dedupeStrings([
      ...(current.excludeCategories ?? []),
      ...(incoming.excludeCategories ?? []),
    ], 15),
    pace: incoming.pace?.trim() || current.pace || 'relaxed',
    routeProfile: incoming.routeProfile || current.routeProfile || 'balanced',
    duration: incoming.duration || current.duration || 'classic',
    voiceName: incoming.voiceName || current.voiceName || 'Kore',
    speechRate: nextRate,
    preferredLanguage:
      incoming.preferredLanguage?.trim() || current.preferredLanguage || 'Auto',
    cleanMapMode:
      typeof incoming.cleanMapMode === 'boolean'
        ? incoming.cleanMapMode
        : Boolean(current.cleanMapMode),
    age: incoming.age?.trim() || current.age,
    education: incoming.education?.trim() || current.education,
    profession: incoming.profession?.trim() || current.profession,
  };
}

export function validatePromptInput(query: string): { valid: boolean; cleaned: string; error?: string } {
  const cleaned = query.trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    return { valid: false, cleaned: '', error: 'Please enter or speak a question for Wayfarer.' };
  }
  if (cleaned.length > 1000) {
    return {
      valid: false,
      cleaned: cleaned.slice(0, 1000),
      error: 'Message is too long. Keep requests under 1,000 characters.',
    };
  }
  return { valid: true, cleaned };
}

export function isQuotaExceededPayload(status: number, bodyTextOrObj: unknown): boolean {
  if (status === 429) return true;
  if (!bodyTextOrObj) return false;
  const serialized =
    typeof bodyTextOrObj === 'string' ? bodyTextOrObj : JSON.stringify(bodyTextOrObj);
  return (
    serialized.includes('RESOURCE_EXHAUSTED') ||
    serialized.includes('OVER_QUERY_LIMIT') ||
    serialized.includes('OverQuotaMapError') ||
    serialized.includes('QuotaExceededError')
  );
}

export function sanitizeSlugId(name: string, lat: number, lng: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${slug || 'stop'}-${lat.toFixed(4)}-${lng.toFixed(4)}`;
}

export function normalizeAudioMimeType(mimeType?: string): string {
  const raw = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (!raw || !raw.startsWith('audio/')) {
    return 'audio/webm';
  }
  return raw;
}

export function extractBase64AudioPayload(
  dataUrlOrBase64: string,
  mimeType?: string
): { base64Data: string; mimeType: string } {
  const trimmed = dataUrlOrBase64.trim();
  const dataPrefixMatch = /^data:([^;,]+)(?:;[^,]*)?,(.*)$/s.exec(trimmed);
  if (dataPrefixMatch) {
    return {
      base64Data: dataPrefixMatch[2].replace(/\s+/g, ''),
      mimeType: normalizeAudioMimeType(mimeType || dataPrefixMatch[1]),
    };
  }
  return {
    base64Data: trimmed.replace(/\s+/g, ''),
    mimeType: normalizeAudioMimeType(mimeType),
  };
}

export function shouldIncludeOriginInRoute(
  origin: LatLngLiteral | null | undefined,
  stops: LandmarkStop[],
  maxDistanceMeters = 25000
): boolean {
  if (!origin || stops.length === 0) return false;
  if (!Number.isFinite(origin.lat) || !Number.isFinite(origin.lng)) return false;
  const dist = haversineDistanceMeters(origin, {
    lat: stops[0].latitude,
    lng: stops[0].longitude,
  });
  return dist > 25 && dist <= maxDistanceMeters;
}

export function distanceToNearestStopMeters(
  origin: LatLngLiteral | null | undefined,
  stops: LandmarkStop[]
): number | null {
  if (!origin || stops.length === 0) return null;
  if (!Number.isFinite(origin.lat) || !Number.isFinite(origin.lng)) return null;
  let min = Infinity;
  for (const stop of stops) {
    const d = haversineDistanceMeters(origin, {
      lat: stop.latitude,
      lng: stop.longitude,
    });
    if (d < min) min = d;
  }
  return Number.isFinite(min) ? min : null;
}

const GENERIC_THEME_WORDS = new Set([
  'quiet',
  'silent',
  'fast',
  'fastest',
  'balanced',
  'scenic',
  'easy',
  'accessible',
  'walk',
  'walking',
  'tour',
  'route',
  'places',
  'nearby',
  'custom',
  'general',
  'none',
  'null',
  'undefined',
]);

export function sanitizeTourTheme(
  raw: string | null | undefined,
  fallback?: string
): string | undefined {
  const cleaned = (raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  const lower = cleaned.toLowerCase();
  if (cleaned.length < 4 || GENERIC_THEME_WORDS.has(lower)) {
    return fallback;
  }
  // Reject 1-word all-lowercase filler labels like "noisy" or "cafes" by normalizing or falling back
  if (!cleaned.includes(' ') && cleaned.length < 7 && cleaned === lower) {
    return fallback;
  }
  // Ensure clean leading capitalization
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1, 80);
}

export function quantizeRouteOrigin(origin: LatLngLiteral | null | undefined): string {
  if (!origin || !Number.isFinite(origin.lat) || !Number.isFinite(origin.lng)) {
    return 'none';
  }
  return geoCacheKey(origin.lat, origin.lng, 3);
}

export function formatGeolocationError(code?: number): string {
  if (code === 1) {
    return 'Location permission was blocked. Allow location in your browser settings, search your street above, or click Pin Start on the map.';
  }
  if (code === 2) {
    return 'Unable to get a GPS signal right now. Try My Location again or click Pin Start on the map.';
  }
  if (code === 3) {
    return 'Location lookup timed out. Tap My Location to retry or click Pin Start to drop your exact spot.';
  }
  return 'Live location is unavailable on this device. Search above or click Pin Start to drop your starting point on the map.';
}

export function isCoarseLocationAccuracy(accuracyMeters: number | null | undefined): boolean {
  return (
    typeof accuracyMeters === 'number' &&
    Number.isFinite(accuracyMeters) &&
    accuracyMeters > 400
  );
}

export function shouldRefineLiveLocation(
  prevAccuracyMeters: number | null,
  nextAccuracyMeters: number,
  alreadyCentered: boolean
): boolean {
  if (!alreadyCentered) return true;
  if (!Number.isFinite(nextAccuracyMeters) || nextAccuracyMeters <= 0) return false;
  if (prevAccuracyMeters === null || !Number.isFinite(prevAccuracyMeters)) return false;
  if (prevAccuracyMeters > 300 && nextAccuracyMeters < prevAccuracyMeters * 0.65) {
    return true;
  }
  if (prevAccuracyMeters > 120 && nextAccuracyMeters <= 80) {
    return true;
  }
  return false;
}

export function formatLocationAccuracy(accuracyMeters: number | null | undefined): string | null {
  if (typeof accuracyMeters !== 'number' || !Number.isFinite(accuracyMeters) || accuracyMeters <= 0) {
    return null;
  }
  if (accuracyMeters >= 1000) {
    return `±${(accuracyMeters / 1000).toFixed(1)} km`;
  }
  return `±${Math.round(accuracyMeters)} m`;
}

export function recalculateStopLegTimes(
  stops: LandmarkStop[],
  origin?: LatLngLiteral | null,
  pace?: string
): LandmarkStop[] {
  const speed = walkingSpeedForPace(pace);
  let prev: LatLngLiteral | null = origin ?? null;
  return stops.map((stop, idx) => {
    const curr: LatLngLiteral = { lat: stop.latitude, lng: stop.longitude };
    let walkingMinutesFromPrev: number | undefined;
    let legDistanceMeters: number | undefined;
    if (prev) {
      const dist = haversineDistanceMeters(prev, curr);
      // Apply a realistic 1.24x street-grid detour factor for fallback estimates before Routes API updates
      const streetEst = dist * 1.24;
      walkingMinutesFromPrev = dist > 20 ? estimateWalkingMinutes(streetEst, speed) : 0;
      legDistanceMeters = dist > 20 ? Math.round(streetEst) : 0;
    } else if (idx === 0) {
      walkingMinutesFromPrev = 0;
      legDistanceMeters = 0;
    }
    prev = curr;
    return {
      ...stop,
      walkingMinutesFromPrev,
      legDistanceMeters,
    };
  });
}

export function moveStopInList(
  stops: LandmarkStop[],
  index: number,
  direction: 'up' | 'down',
  origin?: LatLngLiteral | null,
  pace?: string
): LandmarkStop[] {
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (index < 0 || index >= stops.length || targetIndex < 0 || targetIndex >= stops.length) {
    return stops;
  }
  const next = [...stops];
  const [moved] = next.splice(index, 1);
  next.splice(targetIndex, 0, moved);
  return recalculateStopLegTimes(next, origin, pace);
}

export function reverseStopList(
  stops: LandmarkStop[],
  origin?: LatLngLiteral | null,
  pace?: string
): LandmarkStop[] {
  if (stops.length <= 1) return stops;
  return recalculateStopLegTimes([...stops].reverse(), origin, pace);
}

export function buildGoogleMapsDirectionsUrl(
  stops: LandmarkStop[],
  origin?: LatLngLiteral | null,
  roundTrip = false
): string | null {
  if (stops.length === 0) return null;
  const useOrigin = shouldIncludeOriginInRoute(origin, stops) && origin;
  const originParam = useOrigin
    ? `${origin.lat},${origin.lng}`
    : `${stops[0].latitude},${stops[0].longitude}`;
  const destStop = roundTrip
    ? useOrigin
      ? `${origin.lat},${origin.lng}`
      : `${stops[0].latitude},${stops[0].longitude}`
    : `${stops[stops.length - 1].latitude},${stops[stops.length - 1].longitude}`;
  const midStops = roundTrip
    ? useOrigin
      ? stops
      : stops.slice(1)
    : useOrigin
      ? stops.slice(0, -1)
      : stops.slice(1, -1);

  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('travelmode', 'walking');
  url.searchParams.set('origin', originParam);
  url.searchParams.set('destination', destStop);
  if (midStops.length > 0) {
    url.searchParams.set(
      'waypoints',
      midStops.map((s) => `${s.latitude},${s.longitude}`).join('|')
    );
  }
  return url.toString();
}

export function createSavedTourPlan(params: {
  id?: string;
  title?: string;
  areaLabel: string;
  center: LatLngLiteral;
  stops: LandmarkStop[];
  routeSummary: RouteSummaryInfo | null;
  tourTheme?: string;
  routeProfile?: RouteProfile;
  isRoundTrip?: boolean;
  language?: string;
  savedAt?: number;
}): SavedTourPlan {
  const cleanArea = params.areaLabel.trim() || 'Custom Area';
  const cleanTitle =
    params.title?.trim() ||
    params.tourTheme?.trim() ||
    `${cleanArea} Walking Tour`;

  return {
    id: params.id?.trim() || `tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    title: cleanTitle.slice(0, 80),
    areaLabel: cleanArea,
    center: normalizeCoordinates(params.center.lat, params.center.lng),
    stops: params.stops.map((s) => ({ ...s })),
    routeSummary: params.routeSummary ? { ...params.routeSummary } : null,
    tourTheme: params.tourTheme,
    routeProfile: params.routeProfile ?? 'balanced',
    isRoundTrip: params.isRoundTrip ?? false,
    language: params.language || 'English',
    favorite: false,
    savedAt: params.savedAt ?? Date.now(),
  };
}

export function filterAndSortSavedTours(
  tours: SavedTourPlan[],
  searchQuery: string,
  filterMode: 'all' | 'favorites'
): SavedTourPlan[] {
  const q = searchQuery.trim().toLowerCase();
  return tours
    .filter((tour) => {
      if (filterMode === 'favorites' && !tour.favorite) return false;
      if (!q) return true;
      const haystack = [
        tour.title,
        tour.areaLabel,
        tour.tourTheme || '',
        tour.routeProfile || '',
        ...tour.stops.map((s) => s.name),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    })
    .sort((a, b) => {
      if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
      return b.savedAt - a.savedAt;
    });
}
