export interface ProminenceCandidate {
  id?: string;
  name: string;
  rating?: number;
  userRatingCount?: number;
  primaryType?: string;
  types?: string[];
  editorialSummary?: string;
  summary?: string;
  photoAttributions?: Array<{ displayName: string; uri?: string }>;
  hasWikipedia?: boolean;
  hasWikidata?: boolean;
  wikipediaTitle?: string;
  heritage?: string;
  historic?: string;
  tourism?: string;
  amenity?: string;
  scenicViewpoint?: boolean;
  photoTip?: string;
}

const GENERIC_CHOWK_OR_JUNCTION_RE =
  /(?:chowk|chouk|chok|marga?)\b|\b(?:intersection|crossing|junction|roundabout|turning|circle|more|mod|gully|lane|road|street|avenue|highway|bus\s*stop|bus\s*park|tempo\s*stand|taxi\s*stand|ward\s*\d+|tole)\b/i;

const NON_TOURIST_UTILITY_RE =
  /\b(atm|bank|petrol|fuel|gas\s*station|parking|pharmacy|medical\s*store|clinic|hospital|grocery|supermarket|office|school|college|campus|university|polytechnic|institute|academy|refinery|oil\s*refinery|factory|factories|industry|industries|industrial|depot|warehouse|plant|mill|cold\s*storage|brick\s*kiln|bazar|bazaar|municipality|metropolitan|province|district|hardware|tyre|tire|repair|workshop|garage|telecom)\b/i;

const FAMOUS_SITE_WORDS_RE =
  /\b(temple|mandir|stupa|pagoda|monument|memorial|palace|durbar|fort|museum|heritage|gallery|lake|ghat|tower|park|garden|botanical|viewpoint|gate|shrine|cathedral|mosque|masjid|gumba|bihar)\b/i;

const PHOTOGENIC_WORDS_RE =
  /\b(viewpoint|vista|overlook|monument|memorial|gate|arch|tower|lake|pond|pokhari|temple|mandir|palace|durbar|heritage|historic|garden|botanical|park|bridge|ghat|fountain|square|plaza|mural|museum)\b/i;

const HERITAGE_PRIMARY_TYPES = new Set([
  'tourist_attraction',
  'historical_landmark',
  'monument',
  'museum',
  'hindu_temple',
  'buddhist_temple',
  'place_of_worship',
  'park',
  'botanical_garden',
  'scenic_spot',
  'viewpoint',
  'art_gallery',
  'cultural_landmark',
  'landmark',
]);

const UTILITY_PRIMARY_TYPES = new Set([
  'atm',
  'bank',
  'pharmacy',
  'hospital',
  'doctor',
  'supermarket',
  'grocery_store',
  'gas_station',
  'parking',
  'bus_station',
  'bus_stop',
  'local_government_office',
  'post_office',
  'school',
  'university',
  'industrial',
  'intersection',
  'route',
  'neighborhood',
  'locality',
  'sublocality',
  'political',
]);

const LOCAL_AREA_TYPES = new Set([
  'intersection',
  'route',
  'locality',
  'sublocality',
  'sublocality_level_1',
  'sublocality_level_2',
  'neighborhood',
  'political',
  'administrative_area_level_1',
  'administrative_area_level_2',
  'administrative_area_level_3',
]);

export function hasGenericJunctionOrLocalAreaSignal(candidate: ProminenceCandidate): boolean {
  const primary = (candidate.primaryType ?? '').toLowerCase();
  const typesLower = (candidate.types ?? []).map((t) => t.toLowerCase());
  const isRoadOrWardName = /\b(road|street|lane|marg|marga|highway|ward)\b/i.test(candidate.name);
  const isHeritageEntity =
    (FAMOUS_SITE_WORDS_RE.test(candidate.name) && !isRoadOrWardName) ||
    HERITAGE_PRIMARY_TYPES.has(primary) ||
    typesLower.some((t) => HERITAGE_PRIMARY_TYPES.has(t));

  if (GENERIC_CHOWK_OR_JUNCTION_RE.test(candidate.name) && !isHeritageEntity) {
    return true;
  }
  if (LOCAL_AREA_TYPES.has(primary) && !HERITAGE_PRIMARY_TYPES.has(primary)) {
    return true;
  }
  if (
    typesLower.length > 0 &&
    typesLower.every((t) => LOCAL_AREA_TYPES.has(t)) &&
    !isHeritageEntity
  ) {
    return true;
  }
  return false;
}

export function fameScore(
  candidate: ProminenceCandidate,
  options?: { photoFocus?: boolean }
): number {
  let score = 15;

  const count =
    typeof candidate.userRatingCount === 'number' && Number.isFinite(candidate.userRatingCount)
      ? Math.max(0, candidate.userRatingCount)
      : 0;
  const ratingConfidence =
    count >= 25 ? 1.0 : count >= 10 ? 0.72 : count >= 3 ? 0.45 : count >= 1 ? 0.22 : 0.3;

  if (typeof candidate.rating === 'number' && Number.isFinite(candidate.rating) && candidate.rating > 0) {
    const rawRatingPts =
      candidate.rating >= 4.0
        ? (candidate.rating - 3.3) * 15
        : candidate.rating * 3.0;
    score += Math.round(rawRatingPts * ratingConfidence);
  }

  if (count > 0) {
    score += Math.min(34, Math.round(Math.log10(count + 1) * 10.5));
  }

  if (candidate.hasWikipedia || candidate.wikipediaTitle) {
    score += 22;
  }
  if (candidate.hasWikidata) {
    score += 7;
  }
  if (candidate.heritage || candidate.historic) {
    score += 14;
  }

  const primary = (candidate.primaryType ?? '').toLowerCase();
  const typesLower = (candidate.types ?? []).map((t) => t.toLowerCase());
  const allText = `${candidate.name} ${primary} ${typesLower.join(' ')} ${candidate.tourism ?? ''}`;

  if (HERITAGE_PRIMARY_TYPES.has(primary) || typesLower.some((t) => HERITAGE_PRIMARY_TYPES.has(t))) {
    score += 12;
  }

  if (FAMOUS_SITE_WORDS_RE.test(candidate.name)) {
    score += 10;
  }

  if (candidate.editorialSummary || candidate.summary || (candidate.photoAttributions?.length ?? 0) > 0) {
    score += 4;
  }

  if (options?.photoFocus) {
    if (candidate.scenicViewpoint || PHOTOGENIC_WORDS_RE.test(allText)) {
      score += 18;
    } else if (/restaurant|cafe|office|shop/i.test(primary)) {
      score -= 10;
    }
  }

  if (hasGenericJunctionOrLocalAreaSignal(candidate)) {
    score -= 48;
  } else if (UTILITY_PRIMARY_TYPES.has(primary) || NON_TOURIST_UTILITY_RE.test(candidate.name)) {
    score -= 32;
  }

  return Math.max(0, Math.min(100, score));
}

export function isTouristWorthy(
  candidate: ProminenceCandidate,
  options?: {
    query?: string;
    cityName?: string;
    requestedTypes?: string[];
    photoFocus?: boolean;
    excludeCategories?: string[];
  }
): boolean {
  const queryLower = (options?.query ?? '').toLowerCase();
  const nameLower = candidate.name.trim().toLowerCase();
  const primary = (candidate.primaryType ?? '').toLowerCase();
  const typesLower = (candidate.types ?? []).map((t) => t.toLowerCase());

  // Respect user's explicit category exclusions from "Wrong result? Tell me"
  if (options?.excludeCategories && options.excludeCategories.length > 0) {
    for (const ex of options.excludeCategories) {
      const exLower = ex.trim().toLowerCase();
      if (!exLower) continue;
      if (
        exLower === 'too_local_junction' &&
        hasGenericJunctionOrLocalAreaSignal(candidate)
      ) {
        return false;
      }
      if (
        primary === exLower ||
        typesLower.includes(exLower) ||
        nameLower.includes(exLower)
      ) {
        return false;
      }
    }
  }

  // If user explicitly asked for a utility/errand or named a chowk, allow matching items
  const explicitUtilityRequest =
    options?.requestedTypes?.some((t) => UTILITY_PRIMARY_TYPES.has(t.toLowerCase())) ||
    /\b(chowk|chouk|chok|junction|atm|bank|pharmacy|hospital|clinic|medicine|water|grocery|market|bazar|bazaar|school|college|polytechnic|university|refinery|factory|bus|petrol|fuel)\b/i.test(
      queryLower
    );

  if (explicitUtilityRequest) {
    return true;
  }

  // Reject pins that represent the active municipality/locality centroid itself (e.g. "Tankisinuwari")
  if (options?.cityName) {
    const coreCity = options.cityName.split(',')[0].trim().toLowerCase();
    const fullCity = options.cityName.trim().toLowerCase();
    const isCitySelfPin =
      coreCity.length >= 3 &&
      (nameLower === coreCity || nameLower === fullCity) &&
      !FAMOUS_SITE_WORDS_RE.test(nameLower) &&
      !HERITAGE_PRIMARY_TYPES.has(primary);
    if (isCitySelfPin) {
      return false;
    }
  }

  if (hasGenericJunctionOrLocalAreaSignal(candidate)) {
    return false;
  }

  if (UTILITY_PRIMARY_TYPES.has(primary) && !HERITAGE_PRIMARY_TYPES.has(primary)) {
    return false;
  }

  if (
    NON_TOURIST_UTILITY_RE.test(nameLower) &&
    !(FAMOUS_SITE_WORDS_RE.test(nameLower) && !/\b(polytechnic|institute|academy|refinery|factory|school|college)\b/i.test(nameLower))
  ) {
    return false;
  }

  if (options?.photoFocus) {
    // For photo/Instagram requests, avoid plain generic storefronts/offices/utilities
    const isPhotogenic =
      Boolean(candidate.scenicViewpoint) ||
      Boolean(candidate.hasWikipedia) ||
      Boolean(candidate.historic) ||
      Boolean(candidate.heritage) ||
      PHOTOGENIC_WORDS_RE.test(`${candidate.name} ${primary} ${typesLower.join(' ')}`);
    if (!isPhotogenic && fameScore(candidate, { photoFocus: true }) < 35) {
      return false;
    }
  }

  return true;
}

export function buildWhyFamous(
  candidate: ProminenceCandidate,
  peerCandidates: ProminenceCandidate[] = []
): string {
  const parts: string[] = [];

  if (typeof candidate.rating === 'number' && candidate.rating > 0) {
    if (typeof candidate.userRatingCount === 'number' && candidate.userRatingCount > 0) {
      parts.push(
        `${candidate.rating.toFixed(1)}★ (${candidate.userRatingCount.toLocaleString()} ${
          candidate.userRatingCount === 1 ? 'review' : 'reviews'
        })`
      );
    } else {
      parts.push(`${candidate.rating.toFixed(1)}★ rated`);
    }
  } else if (typeof candidate.userRatingCount === 'number' && candidate.userRatingCount > 0) {
    parts.push(
      `${candidate.userRatingCount.toLocaleString()} ${
        candidate.userRatingCount === 1 ? 'review' : 'reviews'
      }`
    );
  }

  const maxPeerReviews = peerCandidates.reduce(
    (max, p) => Math.max(max, p.userRatingCount ?? 0),
    0
  );
  if (
    typeof candidate.userRatingCount === 'number' &&
    candidate.userRatingCount >= 20 &&
    candidate.userRatingCount === maxPeerReviews &&
    peerCandidates.length > 1
  ) {
    parts.push('most reviewed here');
  }

  if (candidate.hasWikipedia || candidate.wikipediaTitle) {
    parts.push('has a Wikipedia page');
  } else if (candidate.heritage) {
    parts.push('listed heritage site');
  } else if (candidate.historic) {
    parts.push(`historic ${candidate.historic.replace(/_/g, ' ')}`);
  }

  if (parts.length > 0) {
    return parts.join(' · ');
  }

  const cleanType = candidate.primaryType
    ? candidate.primaryType.replace(/_/g, ' ')
    : 'local spot';
  return `Listed ${cleanType} (no verified rating or Wikipedia record)`;
}

export function buildPhotoTip(candidate: ProminenceCandidate): string | undefined {
  if (candidate.photoTip) return candidate.photoTip;
  const text = `${candidate.name} ${candidate.primaryType ?? ''} ${(candidate.types ?? []).join(' ')} ${candidate.historic ?? ''}`.toLowerCase();
  if (/temple|mandir|shrine|stupa|pagoda|cathedral|mosque/.test(text)) {
    return 'Best light at golden hour; frame the courtyard & entrance roofline.';
  }
  if (/park|garden|botanical|lake|pond|pokhari|ghat|river/.test(text)) {
    return 'Early morning or sunset gives soft reflections along open pathways.';
  }
  if (/viewpoint|tower|overlook|hill|bridge/.test(text)) {
    return 'Clear horizon views around late afternoon; step back for wide framing.';
  }
  if (/monument|memorial|gate|palace|durbar|museum|historic/.test(text)) {
    return 'Stand slightly off-axis from the main facade to capture depth & detail.';
  }
  return 'Use open natural light near the main entrance for a clean shot.';
}

export function rankCandidatesByProminence<T extends ProminenceCandidate>(
  candidates: T[],
  options?: { photoFocus?: boolean }
): Array<T & { fameScore: number; whyFamous: string; photoTip?: string }> {
  const scored = candidates.map((c) => {
    const score = fameScore(c, options);
    return {
      ...c,
      fameScore: score,
      whyFamous: buildWhyFamous(c, candidates),
      photoTip: options?.photoFocus ? buildPhotoTip(c) : c.photoTip,
    };
  });

  scored.sort((a, b) => {
    if (b.fameScore !== a.fameScore) return b.fameScore - a.fameScore;
    const ra = a.userRatingCount ?? 0;
    const rb = b.userRatingCount ?? 0;
    if (rb !== ra) return rb - ra;
    return (b.rating ?? 0) - (a.rating ?? 0);
  });

  return scored;
}
