import type {
  LandmarkStop,
  LatLngLiteral,
  RouteSummaryInfo,
  StopGroupSummary,
  TransitSuggestion,
} from './types.ts';
import {
  estimateWalkingMinutes,
  formatDistance,
  haversineDistanceMeters,
} from './tourLogic.ts';

export interface SpeechNumberCheckResult {
  speech: string;
  hadMismatch: boolean;
  details?: string;
}

export function hydrateSpeechPlaceholders(
  template: string,
  params: {
    name?: string;
    distanceMeters?: number;
    minutes?: number;
    rating?: number;
    reviews?: number;
    count?: number;
    city?: string;
  }
): string {
  let out = template;
  if (params.name !== undefined) {
    out = out.replace(/\{name\}/gi, params.name);
  }
  if (typeof params.distanceMeters === 'number' && Number.isFinite(params.distanceMeters)) {
    out = out.replace(/\{distance\}/gi, formatDistance(params.distanceMeters));
  }
  if (typeof params.minutes === 'number' && Number.isFinite(params.minutes)) {
    out = out.replace(/\{minutes\}/gi, String(Math.max(1, Math.round(params.minutes))));
  }
  if (typeof params.rating === 'number' && Number.isFinite(params.rating)) {
    out = out.replace(/\{rating\}/gi, params.rating.toFixed(1));
  }
  if (typeof params.reviews === 'number' && Number.isFinite(params.reviews)) {
    out = out.replace(/\{reviews\}/gi, params.reviews.toLocaleString());
  }
  if (typeof params.count === 'number' && Number.isFinite(params.count)) {
    out = out.replace(/\{count\}/gi, String(params.count));
  }
  if (params.city !== undefined) {
    out = out.replace(/\{city\}/gi, params.city);
  }
  return out;
}

function parseDistanceMetersMatch(valueStr: string, unitStr: string): number | null {
  const num = Number(valueStr.replace(/,/g, ''));
  if (!Number.isFinite(num) || num <= 0) return null;
  const u = unitStr.toLowerCase();
  if (u.startsWith('km') || u.startsWith('kilom')) {
    return num * 1000;
  }
  return num;
}

/**
 * Ensures any spoken distance or walking duration matches the actual computed card/route values.
 * If an LLM spoke a stale or hallucinated number (e.g. "15-min walk" while card says "1.41 km · 23 min"),
 * rewrites the mismatched phrase cleanly so voice, chat, and card numbers stay 100% consistent.
 */
export function verifyAndSyncSpeechNumbers(
  speech: string,
  primaryStop: LandmarkStop | undefined,
  summary?: { distanceMeters?: number; minutes?: number }
): SpeechNumberCheckResult {
  const cleanSpeech = speech.trim();
  if (!cleanSpeech || !primaryStop) {
    return { speech: cleanSpeech, hadMismatch: false };
  }

  const cardMeters =
    typeof summary?.distanceMeters === 'number' && summary.distanceMeters > 0
      ? Math.round(summary.distanceMeters)
      : typeof primaryStop.legDistanceMeters === 'number' && primaryStop.legDistanceMeters > 0
        ? Math.round(primaryStop.legDistanceMeters)
        : undefined;

  const cardMinutes =
    typeof summary?.minutes === 'number' && summary.minutes > 0
      ? Math.round(summary.minutes)
      : typeof primaryStop.walkingMinutesFromPrev === 'number' && primaryStop.walkingMinutesFromPrev > 0
        ? Math.round(primaryStop.walkingMinutesFromPrev)
        : typeof cardMeters === 'number'
          ? estimateWalkingMinutes(cardMeters)
          : undefined;

  let nextSpeech = cleanSpeech;
  let hadMismatch = false;
  const reasons: string[] = [];

  // 1. Check any spoken distance numbers (e.g. "1.2 km", "650 m", "800 meters")
  if (typeof cardMeters === 'number' && cardMeters > 0) {
    const distRegex = /\b(\d+(?:[.,]\d+)?)\s*(km|kilometers?|kilometres?|meters?|metres?|m)\b/gi;
    nextSpeech = nextSpeech.replace(distRegex, (full, valStr, unitStr) => {
      const spokenMeters = parseDistanceMetersMatch(valStr, unitStr);
      if (!spokenMeters) return full;
      const diffRatio = Math.abs(spokenMeters - cardMeters) / Math.max(100, cardMeters);
      if (diffRatio > 0.15 && Math.abs(spokenMeters - cardMeters) > 80) {
        hadMismatch = true;
        reasons.push(`dist:${full}->${formatDistance(cardMeters)}`);
        return formatDistance(cardMeters);
      }
      return full;
    });
  }

  // 2. Check any spoken minute numbers (e.g. "15-minute walk", "about 15 min", "12 minutes")
  if (typeof cardMinutes === 'number' && cardMinutes > 0) {
    const minRegex = /\b(\d+)\s*[-\u2011]?\s*(minutes?|mins?|min)\b/gi;
    nextSpeech = nextSpeech.replace(minRegex, (full, valStr, unitWord) => {
      const spokenMins = Number(valStr);
      if (!Number.isFinite(spokenMins) || spokenMins <= 0) return full;
      const diffRatio = Math.abs(spokenMins - cardMinutes) / Math.max(1, cardMinutes);
      if (Math.abs(spokenMins - cardMinutes) > 2 && diffRatio > 0.15) {
        hadMismatch = true;
        reasons.push(`min:${full}->${cardMinutes}`);
        const hasHyphen = /[-\u2011]/.test(full);
        const normalizedUnit = /^mins?$/i.test(unitWord)
          ? unitWord
          : hasHyphen || cardMinutes === 1
            ? 'minute'
            : 'minutes';
        return hasHyphen ? `${cardMinutes}-${normalizedUnit}` : `${cardMinutes} ${normalizedUnit}`;
      }
      return full;
    });
  }

  return {
    speech: nextSpeech,
    hadMismatch,
    details: reasons.length > 0 ? reasons.join(', ') : undefined,
  };
}

/**
 * Rehydrates an assistant chat message once real OSRM / Google street-level routing completes.
 */
export function rehydrateSpeechWithRouteSummary(
  speech: string,
  stops: LandmarkStop[],
  summary: RouteSummaryInfo | null
): { speech: string; updated: boolean } {
  if (!summary || stops.length === 0 || !speech.trim()) {
    return { speech, updated: false };
  }

  const totalMinutes = Math.max(1, Math.round(summary.durationMillis / 60_000));
  const targetStop = stops[0];

  if (stops.length === 1) {
    const checked = verifyAndSyncSpeechNumbers(speech, targetStop, {
      distanceMeters: summary.distanceMeters,
      minutes: totalMinutes,
    });
    return { speech: checked.speech, updated: checked.hadMismatch };
  }

  const checked = verifyAndSyncSpeechNumbers(speech, targetStop, {
    distanceMeters: summary.distanceMeters,
    minutes: totalMinutes,
  });
  return { speech: checked.speech, updated: checked.hadMismatch };
}

/**
 * Caps spoken assistant output to at most 2 concise sentences when long multi-sentence prose appears,
 * preserving complete sentences cleanly.
 */
export function enforceConciseSpeech(speech: string, maxSentences = 2): string {
  const clean = speech.replace(/\s+/g, ' ').trim();
  if (!clean) return clean;
  const DECIMAL_DOT_TOKEN = '\u0000';
  const protectedText = clean.replace(/(\d)\.(?=\d)/g, `$1${DECIMAL_DOT_TOKEN}`);
  const sentences =
    protectedText
      .match(/[^.!?]+(?:[.!?]+|$)/g)
      ?.map((s) => s.replaceAll(DECIMAL_DOT_TOKEN, '.').trim())
      .filter(Boolean) ?? [clean];
  if (sentences.length <= maxSentences) return clean;
  return sentences.slice(0, maxSentences).join(' ').trim();
}

export function computeTransitSuggestion(
  stops: LandmarkStop[],
  origin?: LatLngLiteral | null
): TransitSuggestion | undefined {
  if (stops.length === 0) return undefined;

  let prev: LatLngLiteral | null = origin ?? null;
  let maxLegMeters = 0;
  let totalMeters = 0;

  for (const stop of stops) {
    const legMeters =
      typeof stop.legDistanceMeters === 'number' && stop.legDistanceMeters > 0
        ? stop.legDistanceMeters
        : prev
          ? Math.round(haversineDistanceMeters(prev, { lat: stop.latitude, lng: stop.longitude }))
          : 0;
    if (legMeters > maxLegMeters) maxLegMeters = legMeters;
    totalMeters += legMeters;
    prev = { lat: stop.latitude, lng: stop.longitude };
  }

  const maxLegKm = Number((maxLegMeters / 1000).toFixed(1));
  const totalKm = Number((totalMeters / 1000).toFixed(1));

  if (maxLegMeters <= 3000 && totalMeters <= 6000) {
    return undefined;
  }

  const rideMinutes = Math.max(5, Math.round((totalMeters / 1000 / 18) * 60));
  const reason =
    maxLegMeters > 3000
      ? `One leg is ${maxLegKm} km — taking an auto-rickshaw, taxi, or bike (~${rideMinutes} min total) will save energy.`
      : `Total distance is ${totalKm} km — consider an auto-rickshaw or bike between the farther clusters.`;

  return {
    recommended: true,
    reason,
    maxLegKm,
    totalKm,
  };
}

export function groupStopsIntoBlocks(
  stops: LandmarkStop[],
  origin?: LatLngLiteral | null
): { stops: LandmarkStop[]; groups: StopGroupSummary[] } {
  if (stops.length < 4) {
    return { stops, groups: [] };
  }

  const totalMeters = stops.reduce((sum, s, idx) => {
    if (typeof s.legDistanceMeters === 'number') return sum + s.legDistanceMeters;
    const prev = idx === 0 ? origin : { lat: stops[idx - 1].latitude, lng: stops[idx - 1].longitude };
    return sum + (prev ? haversineDistanceMeters(prev, { lat: s.latitude, lng: s.longitude }) : 0);
  }, 0);

  if (stops.length < 4 && totalMeters < 3500) {
    return { stops, groups: [] };
  }

  const splitIdx = Math.ceil(stops.length / 2);
  const firstHalf = stops.slice(0, splitIdx);
  const secondHalf = stops.slice(splitIdx);

  const calcStats = (slice: LandmarkStop[], initialAnchor?: LatLngLiteral | null) => {
    let dist = 0;
    let mins = 0;
    let prev = initialAnchor ?? null;
    for (const st of slice) {
      const d =
        typeof st.legDistanceMeters === 'number'
          ? st.legDistanceMeters
          : prev
            ? Math.round(haversineDistanceMeters(prev, { lat: st.latitude, lng: st.longitude }))
            : 0;
      const m =
        typeof st.walkingMinutesFromPrev === 'number'
          ? st.walkingMinutesFromPrev
          : estimateWalkingMinutes(d);
      dist += d;
      mins += m;
      prev = { lat: st.latitude, lng: st.longitude };
    }
    return { dist: Math.round(dist), mins: Math.max(1, Math.round(mins)) };
  };

  const firstStats = calcStats(firstHalf, origin);
  const lastOfFirst = firstHalf[firstHalf.length - 1];
  const secondStats = calcStats(
    secondHalf,
    lastOfFirst ? { lat: lastOfFirst.latitude, lng: lastOfFirst.longitude } : origin
  );

  const groups: StopGroupSummary[] = [
    {
      id: 'group-morning',
      label: 'Morning',
      stopIds: firstHalf.map((s) => s.id),
      totalDistanceMeters: firstStats.dist,
      totalMinutes: firstStats.mins,
    },
  ];
  if (secondHalf.length > 0) {
    groups.push({
      id: 'group-evening',
      label: stops.length >= 6 ? 'Evening' : 'Midday',
      stopIds: secondHalf.map((s) => s.id),
      totalDistanceMeters: secondStats.dist,
      totalMinutes: secondStats.mins,
    });
  }

  const secondLabel: 'Midday' | 'Evening' = stops.length >= 6 ? 'Evening' : 'Midday';
  const taggedStops = stops.map((s, idx) => ({
    ...s,
    timeGroup: (idx < splitIdx ? 'Morning' : secondLabel) as 'Morning' | 'Midday' | 'Evening',
  }));

  return { stops: taggedStops, groups };
}
