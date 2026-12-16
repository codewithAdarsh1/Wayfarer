import type {
  GuideRouteAction,
  LatLngLiteral,
  PathQualityReport,
  PathReportCategory,
  PathReportSeverity,
  RouteProfile,
  RouteQualityBreakdown,
  RouteStepInfo,
} from './types.ts';
import { haversineDistanceMeters, normalizeCoordinates } from './tourLogic.ts';

export type CategoryMeta = {
  id: PathReportCategory;
  label: string;
  shortLabel: string;
  polarity: 'hazard' | 'positive';
  defaultRadiusMeters: number;
  halfLifeHours: number;
  colorHex: string;
  bgClass: string;
  textClass: string;
  borderClass: string;
  description: string;
};

export const PATH_REPORT_CATEGORIES: Record<PathReportCategory, CategoryMeta> = {
  noisy: {
    id: 'noisy',
    label: 'Noisy street',
    shortLabel: 'Noisy',
    polarity: 'hazard',
    defaultRadiusMeters: 110,
    halfLifeHours: 12,
    colorHex: '#DC2626',
    bgClass: 'bg-rose-50',
    textClass: 'text-rose-800',
    borderClass: 'border-rose-200',
    description: 'Heavy traffic, honking, loud nightlife, or machinery',
  },
  crowded: {
    id: 'crowded',
    label: 'Crowded area',
    shortLabel: 'Crowded',
    polarity: 'hazard',
    defaultRadiusMeters: 100,
    halfLifeHours: 6,
    colorHex: '#D97706',
    bgClass: 'bg-amber-50',
    textClass: 'text-amber-800',
    borderClass: 'border-amber-200',
    description: 'Dense foot traffic, busy market rush, or long queues',
  },
  construction: {
    id: 'construction',
    label: 'Construction / blocked',
    shortLabel: 'Blocked',
    polarity: 'hazard',
    defaultRadiusMeters: 85,
    halfLifeHours: 120,
    colorHex: '#B91C1C',
    bgClass: 'bg-red-50',
    textClass: 'text-red-800',
    borderClass: 'border-red-200',
    description: 'Closed sidewalk, roadwork, scaffolding, or detour',
  },
  poor_lighting: {
    id: 'poor_lighting',
    label: 'Poorly lit',
    shortLabel: 'Dim light',
    polarity: 'hazard',
    defaultRadiusMeters: 95,
    halfLifeHours: 168,
    colorHex: '#475569',
    bgClass: 'bg-slate-100',
    textClass: 'text-slate-800',
    borderClass: 'border-slate-300',
    description: 'Broken streetlights or isolated dark stretch',
  },
  uneven: {
    id: 'uneven',
    label: 'Stairs / uneven',
    shortLabel: 'Uneven',
    polarity: 'hazard',
    defaultRadiusMeters: 70,
    halfLifeHours: 336,
    colorHex: '#9A3412',
    bgClass: 'bg-orange-50',
    textClass: 'text-orange-800',
    borderClass: 'border-orange-200',
    description: 'Steep steps, broken pavement, or curb barrier',
  },
  quiet: {
    id: 'quiet',
    label: 'Quiet & calm',
    shortLabel: 'Quiet',
    polarity: 'positive',
    defaultRadiusMeters: 120,
    halfLifeHours: 360,
    colorHex: '#0F766E',
    bgClass: 'bg-teal-50',
    textClass: 'text-teal-800',
    borderClass: 'border-teal-200',
    description: 'Peaceful side street, silent lane, or calm park path',
  },
  shaded: {
    id: 'shaded',
    label: 'Shaded / smooth',
    shortLabel: 'Shaded',
    polarity: 'positive',
    defaultRadiusMeters: 110,
    halfLifeHours: 480,
    colorHex: '#15803D',
    bgClass: 'bg-emerald-50',
    textClass: 'text-emerald-800',
    borderClass: 'border-emerald-200',
    description: 'Tree-lined canopy, wide sidewalk, or pleasant promenade',
  },
};

export const ROUTE_PROFILE_META: Record<
  RouteProfile,
  { id: RouteProfile; label: string; shortLabel: string; description: string; strokeColor: string }
> = {
  quiet: {
    id: 'quiet',
    label: 'Silent / Quiet',
    shortLabel: 'Silent',
    description: 'Calm side streets away from noise and crowds',
    strokeColor: '#0D9488',
  },
  lively: {
    id: 'lively',
    label: 'Lively / Crowded',
    shortLabel: 'Lively',
    description: 'Busy main roads, well-lit & active streets',
    strokeColor: '#D97706',
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    shortLabel: 'Balanced',
    description: 'Mix of direct walking time and comfort',
    strokeColor: '#0F766E',
  },
  scenic: {
    id: 'scenic',
    label: 'Scenic / Shaded',
    shortLabel: 'Scenic',
    description: 'Favors shaded paths, calm lanes, and parks',
    strokeColor: '#15803D',
  },
  fastest: {
    id: 'fastest',
    label: 'Fastest',
    shortLabel: 'Fast',
    description: 'Shortest distance and walking time',
    strokeColor: '#1E293B',
  },
  accessible: {
    id: 'accessible',
    label: 'Accessible',
    shortLabel: 'Easy',
    description: 'Avoids stairs, indoor steps, and uneven paths',
    strokeColor: '#0369A1',
  },
};

export function isHazardCategory(category: PathReportCategory): boolean {
  return PATH_REPORT_CATEGORIES[category].polarity === 'hazard';
}

/**
 * Computes a calibrated data-accuracy confidence score (0..100) for a user-reported
 * path quality observation based on:
 * - On-site GPS verification bonus (reported within 250m of actual GPS lock)
 * - Community confirmation ratio (Laplace-smoothed confirmations vs cleared votes)
 * - Exponential time-decay freshness tuned to category persistence
 */
export function computeReportConfidence(
  report: PathQualityReport,
  nowMs = Date.now()
): number {
  const meta = PATH_REPORT_CATEGORIES[report.category];
  const ageHours = Math.max(0, (nowMs - report.updatedAt) / (1000 * 60 * 60));
  const freshness = Math.pow(0.5, ageHours / meta.halfLifeHours);

  const confirmations = Math.max(1, report.confirmations);
  const cleared = Math.max(0, report.clearedVotes);

  // If multiple independent travelers marked it cleared, sharply drop confidence
  const consensus = (confirmations + 0.5) / (confirmations + cleared * 1.6 + 1.0);
  const supportBoost = Math.min(0.24, Math.log2(confirmations) * 0.08);
  const gpsBonus = report.verifiedOnSite ? 0.14 : 0;

  const raw = (0.48 * consensus + 0.28 * freshness + supportBoost + gpsBonus) * (0.35 + 0.65 * freshness);
  return Math.max(5, Math.min(99, Math.round(raw * 100)));
}

export function isReportActive(report: PathQualityReport, nowMs = Date.now()): boolean {
  const confidence = computeReportConfidence(report, nowMs);
  if (report.clearedVotes >= report.confirmations + 2) return false;
  return confidence >= 18;
}

export function formatReportAge(timestamp: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

/**
 * Downsamples or interpolates a polyline path so we check distance against reports
 * roughly every `stepMeters` (even across long straight street segments).
 */
export function samplePolylinePath(
  path: LatLngLiteral[],
  stepMeters = 28,
  maxSamples = 260
): LatLngLiteral[] {
  if (path.length <= 1) return path;
  const out: LatLngLiteral[] = [path[0]];

  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const segLen = haversineDistanceMeters(a, b);
    if (segLen > stepMeters) {
      const subdivisions = Math.min(20, Math.ceil(segLen / stepMeters));
      for (let k = 1; k < subdivisions; k++) {
        const t = k / subdivisions;
        out.push({
          lat: a.lat + (b.lat - a.lat) * t,
          lng: a.lng + (b.lng - a.lng) * t,
        });
      }
    }
    out.push(b);
  }

  if (out.length <= maxSamples) return out;
  const stride = Math.ceil(out.length / maxSamples);
  const reduced: LatLngLiteral[] = [];
  for (let i = 0; i < out.length; i += stride) {
    reduced.push(out[i]);
  }
  const last = out[out.length - 1];
  if (reduced[reduced.length - 1] !== last) {
    reduced.push(last);
  }
  return reduced;
}

const ARTERIAL_REGEX =
  /\b(highway|hwy|expressway|freeway|motorway|ring road|bypass|nh-?\d+|sh-?\d+|i-?\d+|us-?\d+|blvd|boulevard|arterial|flyover|overpass|main rd|main road|marg|ave|avenue|pkwy|parkway)\b/i;
const CALM_STREET_REGEX =
  /\b(park|trail|garden|promenade|walkway|footpath|alley|lane|ln\b|court|ct\b|mews|plaza|greenway|esplanade|path|pedestrian|gali|crescent|terrace)\b/i;
const STAIRS_INDOOR_REGEX =
  /\b(stairs|steps|staircase|footbridge|subway|underpass|elevator|escalator|indoor|through the station|ramp)\b/i;

function getCategoryWeightForProfile(
  category: PathReportCategory,
  profile: RouteProfile
): number {
  const weights: Record<RouteProfile, Record<PathReportCategory, number>> = {
    quiet: {
      noisy: 2.2,
      crowded: 1.9,
      construction: 1.8,
      poor_lighting: 1.1,
      uneven: 0.7,
      quiet: 1.7,
      shaded: 1.1,
    },
    lively: {
      noisy: 0.15,
      crowded: -0.9,
      construction: 1.9,
      poor_lighting: 1.8,
      uneven: 0.8,
      quiet: -0.35,
      shaded: 0.3,
    },
    balanced: {
      noisy: 1.0,
      crowded: 1.0,
      construction: 1.7,
      poor_lighting: 1.0,
      uneven: 0.9,
      quiet: 0.8,
      shaded: 0.7,
    },
    scenic: {
      noisy: 1.5,
      crowded: 1.2,
      construction: 1.6,
      poor_lighting: 1.0,
      uneven: 0.8,
      quiet: 1.3,
      shaded: 1.9,
    },
    fastest: {
      noisy: 0.25,
      crowded: 0.35,
      construction: 1.6,
      poor_lighting: 0.3,
      uneven: 0.3,
      quiet: 0.15,
      shaded: 0.15,
    },
    accessible: {
      noisy: 0.8,
      crowded: 1.2,
      construction: 2.3,
      poor_lighting: 1.4,
      uneven: 2.5,
      quiet: 0.6,
      shaded: 0.8,
    },
  };
  return weights[profile][category];
}

/**
 * Evaluates a real walking route's path geometry and maneuver instructions
 * against active user-reported path quality zones and road-class cues.
 */
export function evaluateRouteQuality(params: {
  path: LatLngLiteral[];
  steps?: RouteStepInfo[];
  reports: PathQualityReport[];
  profile: RouteProfile;
  durationMillis: number;
  baselineDurationMillis?: number;
  nowMs?: number;
}): RouteQualityBreakdown {
  const {
    path,
    steps = [],
    reports,
    profile,
    durationMillis,
    baselineDurationMillis,
    nowMs = Date.now(),
  } = params;

  const sampled = samplePolylinePath(path, 28, 220);
  const activeReports = reports.filter((r) => isReportActive(r, nowMs));

  let noisePenalty = 0;
  let comfortPenalty = 0;
  let calmBonusScore = 0;
  let calmBonuses = 0;
  const hazardHits: RouteQualityBreakdown['hazardHits'] = [];

  for (const report of activeReports) {
    const center = { lat: report.latitude, lng: report.longitude };
    let minDist = Infinity;
    let exposureCount = 0;
    const effectiveRadius = Math.max(35, report.radiusMeters);

    for (const pt of sampled) {
      const d = haversineDistanceMeters(pt, center);
      if (d < minDist) minDist = d;
      if (d <= effectiveRadius) exposureCount++;
    }

    // Include soft outer buffer (1.35x radius) for acoustic spillover
    const influenceRadius = effectiveRadius * 1.35;
    if (minDist > influenceRadius) continue;

    const confidence = computeReportConfidence(report, nowMs);
    const confFactor = confidence / 100;
    const proximityFactor = Math.max(0.15, 1 - minDist / influenceRadius);
    const exposureFactor = 1 + Math.min(0.9, exposureCount * 0.14);
    const sevFactor = report.severity === 3 ? 1.45 : report.severity === 2 ? 1.0 : 0.65;
    const profileWeight = getCategoryWeightForProfile(report.category, profile);

    if (isHazardCategory(report.category)) {
      const impact = 16 * proximityFactor * exposureFactor * sevFactor * confFactor;
      comfortPenalty += impact * profileWeight;
      if (report.category === 'noisy' || report.category === 'crowded' || report.category === 'construction') {
        const noiseMult = report.category === 'noisy' ? 1.35 : report.category === 'crowded' ? 1.05 : 0.9;
        noisePenalty += impact * noiseMult;
      }
      hazardHits.push({
        reportId: report.id,
        category: report.category,
        severity: report.severity,
        confidence,
        minDistanceMeters: Math.round(minDist),
        note: report.note,
      });
    } else {
      calmBonuses++;
      const gain = 10 * proximityFactor * confFactor * sevFactor;
      calmBonusScore += gain * profileWeight;
    }
  }

  // Analyze real Google Routes step instructions for arterial roads vs calm lanes vs stairs
  let arterialStepsCount = 0;
  let calmStepsCount = 0;
  let stairsOrIndoorCount = 0;
  for (const step of steps) {
    const text = step.instruction || '';
    if (ARTERIAL_REGEX.test(text)) arterialStepsCount++;
    if (CALM_STREET_REGEX.test(text)) calmStepsCount++;
    if (STAIRS_INDOOR_REGEX.test(text)) stairsOrIndoorCount++;
  }

  noisePenalty += arterialStepsCount * 4.5;
  comfortPenalty +=
    profile === 'lively'
      ? -Math.min(18, arterialStepsCount * 5.5) + calmStepsCount * 1.5
      : arterialStepsCount *
        (profile === 'quiet'
          ? 6.5
          : profile === 'scenic'
            ? 4.5
            : profile === 'fastest'
              ? 0.5
              : 2.5);
  comfortPenalty +=
    stairsOrIndoorCount * (profile === 'accessible' ? 16 : profile === 'balanced' ? 2 : 1);

  const calmStepBonus = profile === 'lively' ? 0 : Math.min(14, calmStepsCount * 3.5);

  // Small detour penalty so a slightly quieter 2-hour detour doesn't beat a 10-min walk
  let detourPenalty = 0;
  if (baselineDurationMillis && baselineDurationMillis > 0 && durationMillis > baselineDurationMillis) {
    const ratio = (durationMillis - baselineDurationMillis) / baselineDurationMillis;
    const detourWeight =
      profile === 'fastest'
        ? 95
        : profile === 'balanced'
          ? 32
          : profile === 'quiet'
            ? 16
            : profile === 'lively'
              ? 18
              : 20;
    detourPenalty = Math.min(40, ratio * detourWeight);
  }

  const quietnessScore = Math.max(
    8,
    Math.min(100, Math.round(88 - noisePenalty + Math.min(12, calmBonusScore * 0.45 + calmStepBonus * 0.4)))
  );
  const comfortScore = Math.max(
    5,
    Math.min(
      100,
      Math.round(88 - comfortPenalty - detourPenalty + Math.min(16, calmBonusScore * 0.6 + calmStepBonus * 0.5))
    )
  );

  hazardHits.sort((a, b) => a.minDistanceMeters - b.minDistanceMeters);

  let label = 'Calm path';
  if (hazardHits.some((h) => h.category === 'construction')) {
    label = 'Near roadwork';
  } else if (hazardHits.some((h) => h.category === 'noisy' && h.minDistanceMeters < 90)) {
    label = 'Noisy stretch';
  } else if (hazardHits.some((h) => h.category === 'crowded' && h.minDistanceMeters < 90)) {
    label = 'Crowded stretch';
  } else if (quietnessScore >= 84) {
    label = calmBonuses > 0 ? 'Verified quiet path' : 'Quiet corridor';
  } else if (quietnessScore >= 66) {
    label = 'Moderate street sound';
  } else {
    label = 'Busy streets';
  }

  return {
    quietnessScore,
    comfortScore,
    hazardHits,
    calmBonuses,
    arterialStepsCount,
    stairsOrIndoorCount,
    label,
  };
}

/**
 * Offsets a lat/lng coordinate by (eastMeters, northMeters) using local tangent plane projection.
 */
export function offsetLatLngMeters(
  origin: LatLngLiteral,
  eastMeters: number,
  northMeters: number
): LatLngLiteral {
  const latRad = (origin.lat * Math.PI) / 180;
  const dLat = northMeters / 111_320;
  const dLng = eastMeters / Math.max(1e-6, 111_320 * Math.cos(latRad));
  return normalizeCoordinates(origin.lat + dLat, origin.lng + dLng);
}

/**
 * Generates left & right perpendicular pass-through (`via`) waypoints around the worst
 * hazard intersecting a walking leg so Google Routes API can compute real street-following
 * silent detours avoiding noisy, crowded, or blocked areas.
 */
export function generateHazardBypassWaypoints(params: {
  start: LatLngLiteral;
  end: LatLngLiteral;
  hazard: PathQualityReport;
  clearanceMeters?: number;
}): [LatLngLiteral, LatLngLiteral] {
  const { start, end, hazard, clearanceMeters = 135 } = params;
  const latRad = (hazard.latitude * Math.PI) / 180;
  const dx = (end.lng - start.lng) * 111_320 * Math.cos(latRad);
  const dy = (end.lat - start.lat) * 111_320;
  const len = Math.hypot(dx, dy) || 1;

  // Unit perpendicular vector (-dy/len, dx/len)
  const px = -dy / len;
  const py = dx / len;
  const radiusOffset = Math.max(140, Math.min(550, hazard.radiusMeters + clearanceMeters));

  const center = { lat: hazard.latitude, lng: hazard.longitude };
  const left = offsetLatLngMeters(center, px * radiusOffset, py * radiusOffset);
  const right = offsetLatLngMeters(center, -px * radiusOffset, -py * radiusOffset);
  return [left, right];
}

/**
 * Generates perpendicular offset waypoints at the midpoint of a route segment
 * when a user requests a silent/alternate corridor with no specific hazard pinned yet.
 */
export function generateCorridorDetourWaypoints(
  start: LatLngLiteral,
  end: LatLngLiteral,
  offsetFraction = 0.24
): [LatLngLiteral, LatLngLiteral] {
  const mid: LatLngLiteral = {
    lat: (start.lat + end.lat) / 2,
    lng: (start.lng + end.lng) / 2,
  };
  const legDist = haversineDistanceMeters(start, end);
  const offsetMeters = Math.max(120, Math.min(450, legDist * offsetFraction));

  const latRad = (mid.lat * Math.PI) / 180;
  const dx = (end.lng - start.lng) * 111_320 * Math.cos(latRad);
  const dy = (end.lat - start.lat) * 111_320;
  const len = Math.hypot(dx, dy) || 1;
  const px = -dy / len;
  const py = dx / len;

  return [
    offsetLatLngMeters(mid, px * offsetMeters, py * offsetMeters),
    offsetLatLngMeters(mid, -px * offsetMeters, -py * offsetMeters),
  ];
}

export function getPolylineMidpoint(path: LatLngLiteral[]): LatLngLiteral | undefined {
  if (path.length === 0) return undefined;
  return path[Math.floor(path.length / 2)];
}

export type NaturalRouteFeedback = {
  wantsProfile?: RouteProfile;
  routeAction: GuideRouteAction;
  reportedCategory?: PathReportCategory;
  isComplaintAboutCurrentRoute: boolean;
  summaryNote?: string;
};

/**
 * Instant, deterministic parser for natural user complaints & route commands
 * (including typos like "slint", "crowdy", "sooo noisy", "avoid rush") so the
 * navigation engine responds accurately even before or alongside AI reasoning.
 */
export function detectNaturalRouteFeedback(rawQuery: string): NaturalRouteFeedback {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return { routeAction: 'none', isComplaintAboutCurrentRoute: false };
  }

  const mentionsCurrentRoute =
    /\b(this route|this road|this street|this path|this way|this is|here|current route|too loud|too noisy|so+ noisy|too crowd|so+ crowd|too busy|this area)\b/.test(
      q
    );

  const wantsSilentExplicit =
    /\b(slint|silent|quiet|quieter|peaceful|calm|serene|less noise|no traffic|soundless|less people|empty street|avoid people|avoid crowd|no crowd)\b/.test(
      q
    );
  const complainsNoisy =
    /\b(noisy|noise|loud|honk|horn|heavy traffic|too much traffic)\b/.test(q);
  const mentionsCrowdWord =
    /\b(crowd|crowded|crowdy|crowdt|crodudy|busy|rush|packed|congested|swarm|lively|bustling|vibrant|active street|people around|main road|populated)\b/.test(
      q
    );
  const wantsLivelyExplicit =
    !wantsSilentExplicit &&
    (/\b(lively|bustling|vibrant|active street|populated|main road|more people|people around|safe busy)\b/.test(
      q
    ) ||
      (/\b(want|give me|prefer|show|take|switch to|use|find|need)\b[^.!?]{0,24}\b(crowd|crowded|crowdy|crowdt|busy|lively|bustling)\b/.test(
        q
      ) &&
        !/\b(avoid|less|no|not|without|away from|too|so+)\s+(crowd|crowded|crowdy|crowdt|busy)\b/.test(
          q
        )));
  const mentionsBlocked =
    /\b(blocked|closed|construction|roadwork|digging|barricade|detour around|scaffold)\b/.test(q);
  const mentionsDark = /\b(dark|poorly lit|no light|dim|unsafe|well lit|brighter|lit street)\b/.test(
    q
  );
  const mentionsAccessible =
    /\b(stairs|steps|wheelchair|stroller|accessible|flat route|no hills|steep|uneven|broken sidewalk|smooth path)\b/.test(
      q
    );
  const mentionsScenic =
    /\b(scenic|shaded|shade|trees|greenery|park route|green route|pretty|waterfront|leafy)\b/.test(
      q
    );
  const mentionsFastest =
    /\b(fastest|quickest|shortest path|direct route|in a hurry|fast route)\b/.test(q);
  const mentionsOptimize =
    /\b(optimize order|reorder|best order|fix order|less backtrack)\b/.test(q);
  const mentionsReverse = /\b(reverse route|reverse order|go backwards|flip route)\b/.test(q);

  if (mentionsBlocked && mentionsCurrentRoute) {
    return {
      wantsProfile: 'quiet',
      routeAction: 'reroute_quiet',
      reportedCategory: 'construction',
      isComplaintAboutCurrentRoute: true,
      summaryNote: 'Flagged blocked road and rerouting around it.',
    };
  }

  if (wantsLivelyExplicit) {
    return {
      wantsProfile: 'lively',
      routeAction: 'reroute_lively',
      isComplaintAboutCurrentRoute: false,
      summaryNote: 'Switched to Lively / Crowded route along active main streets.',
    };
  }

  if (wantsSilentExplicit || complainsNoisy || mentionsCrowdWord) {
    const reportedCategory: PathReportCategory | undefined = mentionsCurrentRoute
      ? complainsNoisy
        ? 'noisy'
        : mentionsCrowdWord
          ? 'crowded'
          : undefined
      : undefined;
    return {
      wantsProfile: 'quiet',
      routeAction: 'reroute_quiet',
      reportedCategory,
      isComplaintAboutCurrentRoute: mentionsCurrentRoute,
      summaryNote: reportedCategory
        ? `Noted as ${reportedCategory} — switched to Silent route.`
        : 'Switched to Silent route.',
    };
  }

  if (mentionsDark && mentionsCurrentRoute) {
    return {
      wantsProfile: 'balanced',
      routeAction: 'reroute_scenic',
      reportedCategory: 'poor_lighting',
      isComplaintAboutCurrentRoute: true,
      summaryNote: 'Flagged dimly lit segment and looking for an alternate path.',
    };
  }

  if (mentionsAccessible) {
    return {
      wantsProfile: 'accessible',
      routeAction: 'reroute_accessible',
      reportedCategory: mentionsCurrentRoute ? 'uneven' : undefined,
      isComplaintAboutCurrentRoute: mentionsCurrentRoute,
      summaryNote: 'Switched to Accessible routing avoiding stairs and indoor steps.',
    };
  }

  if (mentionsScenic) {
    return {
      wantsProfile: 'scenic',
      routeAction: 'reroute_scenic',
      isComplaintAboutCurrentRoute: false,
      summaryNote: 'Switched to Scenic / Shaded routing.',
    };
  }

  if (mentionsFastest) {
    return {
      wantsProfile: 'fastest',
      routeAction: 'reroute_fastest',
      isComplaintAboutCurrentRoute: false,
      summaryNote: 'Switched to Fastest direct routing.',
    };
  }

  if (mentionsOptimize) {
    return {
      routeAction: 'optimize_order',
      isComplaintAboutCurrentRoute: false,
    };
  }

  if (mentionsReverse) {
    return {
      routeAction: 'reverse_order',
      isComplaintAboutCurrentRoute: false,
    };
  }

  return { routeAction: 'none', isComplaintAboutCurrentRoute: false };
}

export function createPathQualityReport(params: {
  id?: string;
  category: PathReportCategory;
  severity?: PathReportSeverity;
  latitude: number;
  longitude: number;
  radiusMeters?: number;
  note?: string;
  streetLabel?: string;
  userLocation?: LatLngLiteral | null;
  userAccuracyMeters?: number | null;
  nowMs?: number;
  isUserOwned?: boolean;
}): PathQualityReport {
  const now = params.nowMs ?? Date.now();
  const meta = PATH_REPORT_CATEGORIES[params.category];
  const clean = normalizeCoordinates(params.latitude, params.longitude);
  const distToUser = params.userLocation
    ? haversineDistanceMeters(params.userLocation, clean)
    : Infinity;
  const verifiedOnSite =
    distToUser <= 250 &&
    (params.userAccuracyMeters === null ||
      params.userAccuracyMeters === undefined ||
      params.userAccuracyMeters <= 250);

  return {
    id:
      params.id?.trim() ||
      `rep-${now}-${Math.random().toString(36).slice(2, 7)}`,
    category: params.category,
    severity: params.severity ?? 2,
    latitude: clean.lat,
    longitude: clean.lng,
    radiusMeters: Math.max(
      40,
      Math.min(300, Math.round(params.radiusMeters ?? meta.defaultRadiusMeters))
    ),
    note: params.note?.trim().slice(0, 180) || undefined,
    streetLabel: params.streetLabel?.trim().slice(0, 100) || undefined,
    createdAt: now,
    updatedAt: now,
    confirmations: 1,
    clearedVotes: 0,
    verifiedOnSite,
    isUserOwned: params.isUserOwned ?? true,
  };
}

/**
 * Merges a newly created report into an existing active report of the same category
 * within `mergeDistanceMeters` so duplicate complaints instantly bump confirmations
 * instead of flashing double pins on the map.
 */
export function mergeOrPrependReport(
  existing: PathQualityReport[],
  incoming: PathQualityReport,
  mergeDistanceMeters = 32
): { reports: PathQualityReport[]; merged: boolean; report: PathQualityReport } {
  const matchIdx = existing.findIndex(
    (r) =>
      r.id !== incoming.id &&
      r.category === incoming.category &&
      r.clearedVotes < r.confirmations + 2 &&
      haversineDistanceMeters(
        { lat: r.latitude, lng: r.longitude },
        { lat: incoming.latitude, lng: incoming.longitude }
      ) <= mergeDistanceMeters
  );

  if (matchIdx === -1) {
    return {
      reports: [incoming, ...existing.filter((r) => r.id !== incoming.id)],
      merged: false,
      report: incoming,
    };
  }

  const prev = existing[matchIdx];
  const mergedReport: PathQualityReport = {
    ...prev,
    severity: Math.max(prev.severity, incoming.severity) as PathReportSeverity,
    radiusMeters: Math.max(prev.radiusMeters, incoming.radiusMeters),
    confirmations: prev.confirmations + 1,
    updatedAt: Math.max(prev.updatedAt, incoming.updatedAt),
    verifiedOnSite: prev.verifiedOnSite || incoming.verifiedOnSite,
    note: incoming.note || prev.note,
    streetLabel: incoming.streetLabel || prev.streetLabel,
    isUserOwned: prev.isUserOwned || incoming.isUserOwned,
  };

  const next = [...existing];
  next[matchIdx] = mergedReport;
  return { reports: next, merged: true, report: mergedReport };
}

/**
 * Groups identical hazard categories cleanly so the route caution banner prints
 * "2 noisy zones (up to 78% conf.)" instead of "noisy (78% conf.), noisy (78% conf.)".
 */
export function summarizeHazardHits(
  hits: RouteQualityBreakdown['hazardHits'],
  maxGroups = 3
): string {
  if (!hits || hits.length === 0) return '';
  const groups = new Map<
    PathReportCategory,
    { count: number; maxConfidence: number; minDistance: number }
  >();

  for (const hit of hits) {
    const prev = groups.get(hit.category);
    if (prev) {
      prev.count += 1;
      prev.maxConfidence = Math.max(prev.maxConfidence, hit.confidence);
      prev.minDistance = Math.min(prev.minDistance, hit.minDistanceMeters);
    } else {
      groups.set(hit.category, {
        count: 1,
        maxConfidence: hit.confidence,
        minDistance: hit.minDistanceMeters,
      });
    }
  }

  const ordered = [...groups.entries()]
    .sort((a, b) => a[1].minDistance - b[1].minDistance)
    .slice(0, maxGroups);

  return ordered
    .map(([category, info]) => {
      const label = PATH_REPORT_CATEGORIES[category].shortLabel.toLowerCase();
      if (info.count === 1) {
        return `${label} (${info.maxConfidence}% conf.)`;
      }
      return `${info.count} ${label} zones (up to ${info.maxConfidence}% conf.)`;
    })
    .join(', ');
}

