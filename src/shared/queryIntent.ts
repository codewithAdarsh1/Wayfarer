import type { ResultDisplayMode, RouteMutationType, ShownOptionSummary } from './types.ts';

export interface QueryReferenceResolution {
  kind: 'last_added' | 'option_letter' | 'option_index' | 'best_famous' | 'current_stop' | null;
  letter?: string;
  index?: number;
  ordinal?: 'first' | 'last';
}

export interface QueryIntentAnalysis {
  mode: ResultDisplayMode;
  isStrongSignal: boolean;
  preferNearest: boolean;
  targetCount: number;
  rankBy: 'prominence' | 'distance';
  distancePreference: 'nearest' | 'walkable' | 'any';
  wantsAll: boolean;
  excludeShown: boolean;
  photoFocus: boolean;
  repeatedRequest: boolean;
  excludeCategories: string[];
  interests: string[];
  referenceResolution: QueryReferenceResolution;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
};

const NEGATED_DISTANCE_PATTERNS: RegExp[] = [
  /\b(?:don'?t|do not|doesn'?t|no)\s+care\s+(?:if|whether)?\s*(?:it'?s|it is)?\s*(?:near|close|far|distance)/i,
  /\b(?:near|close)\s+or\s+far\b/i,
  /\bfar\s+or\s+near\b/i,
  /\bnot\s+(?:only|just)\s+(?:near|nearby|close)\b/i,
  /\b(?:no matter|regardless of)\s+(?:how\s+)?(?:far|distance)\b/i,
  /\bfar\s+is\s+(?:ok|okay|fine|good)\b/i,
  /\banywhere\s+(?:around|in|near)\b/i,
  /\bwiden\s+(?:the\s+)?search\b/i,
];

const FAME_PATTERNS =
  /\b(famous|most famous|well[- ]known|best[- ]known|popular|most popular|iconic|renowned|top[- ]rated|highest[- ]rated|must[- ]see|major|celebrated|prasiddha)\b|प्रसिद्ध/i;

const PHOTO_PATTERNS =
  /\b(instagram|insta|photo\s*spots?|photogenic|photos?|pictures?|selfie|aesthetic|scenic|good\s+views?|nice\s+views?|best\s+views?|viewpoint|sunset|sunrise|photography)\b/i;

const FRUSTRATION_PATTERNS =
  /\b(i\s+(?:already\s+)?said|i\s+told\s+you|as\s+i\s+said|not\s+that|not\s+what\s+i|why\s+did\s+you|same\s+thing\s+again|still\s+showing|listen\s+to\s+me)\b/i;

const WANTS_ALL_PATTERNS =
  /\b(all\s+of\s+(?:them|these|those)|want\s+to\s+(?:see|visit|go\s+to)\s+all|every\s+single|see\s+all|visit\s+all|show\s+all|add\s+all)\b|\b(?:sabai)\b|सबै/i;

const EXCLUDE_SHOWN_PATTERNS =
  /\b(another|other\s+one|else|different|already\s+visited|already\s+been|visited\s+it|seen\s+that|i\s+visited)\b/i;

const NEAREST_POSITIVE_PATTERNS =
  /\b(nearest|closest|closest\s+to\s+me|right\s+near|walkable|nearby|near\s+me|close\s+to\s+me)\b|\b(?:najik)\b|नजिक/i;

function stripNegatedDistancePhrases(raw: string): string {
  let out = raw;
  for (const re of NEGATED_DISTANCE_PATTERNS) {
    out = out.replace(new RegExp(re.source, 'gi'), ' ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

function detectReferenceResolution(q: string): QueryReferenceResolution {
  const letterMatch = q.match(/\b(?:option|choice|pick|select)\s*([a-e])\b/i) ??
    q.match(/\b([a-e])\s+(?:one|option|please)\b/i);
  if (letterMatch) {
    return {
      kind: 'option_letter',
      letter: letterMatch[1].toUpperCase(),
      index: letterMatch[1].toUpperCase().charCodeAt(0) - 65,
    };
  }

  const ordinalMap: Record<string, number> = {
    first: 0,
    '1st': 0,
    second: 1,
    '2nd': 1,
    third: 2,
    '3rd': 2,
    fourth: 3,
    '4th': 3,
    fifth: 4,
    '5th': 4,
  };
  const ordMatch = q.match(/\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\s*(?:one|option|stop|temple|place)?\b/i);
  if (ordMatch) {
    const idx = ordinalMap[ordMatch[1].toLowerCase()];
    if (typeof idx === 'number') {
      return { kind: 'option_index', index: idx };
    }
  }

  if (
    /\bwhich\s+(?:one|of\s+(?:these|them))?\s*(?:is|are)?\s*(?:the\s+)?(?:most\s+)?(?:famous|best|popular|top|iconic|well[- ]known)\b/i.test(q) ||
    /\b(?:choose|pick|select)\s+(?:the\s+)?(?:most\s+)?(?:famous|best|popular|iconic)\b/i.test(q)
  ) {
    return { kind: 'best_famous' };
  }

  if (
    /\b(remove|delete|drop|skip|don'?t\s+want|do\s+not\s+want|clear|undo)\s+(?:this|that|it|the\s+last\s+one)\b/i.test(q) ||
    /\b(?:hataunu|hatao)\b|हटाउनु/i.test(q)
  ) {
    return { kind: 'last_added', ordinal: 'last' };
  }

  if (/\b(?:select|pick|take|route(?:\s+to)?|go\s+to)\s+(?:that|it|this)\b/i.test(q)) {
    return { kind: 'current_stop' };
  }

  return { kind: null };
}

/**
 * Deterministic human-intent classifier that mirrors UX-2 rules:
 * - Honors negations ("don't care if near or far" -> distancePreference: 'any', preferNearest: false)
 * - Understands fame/prominence ranking, photo/Instagram intent, "all of them", and Nepali/Hindi phrasing
 * - Resolves references ("which is famous", "remove this", "option B")
 */
export function classifyQueryIntent(rawQuery: string): QueryIntentAnalysis {
  const q = rawQuery.trim();
  const hasDistanceNegation = NEGATED_DISTANCE_PATTERNS.some((re) => re.test(q));
  const sanitizedForDistance = stripNegatedDistancePhrases(q);

  const asksFamous = FAME_PATTERNS.test(q);
  const photoFocus = PHOTO_PATTERNS.test(q);
  const repeatedRequest = FRUSTRATION_PATTERNS.test(q);
  const wantsAll = WANTS_ALL_PATTERNS.test(q);
  const excludeShown = EXCLUDE_SHOWN_PATTERNS.test(q);
  const referenceResolution = detectReferenceResolution(q);

  const interests: string[] = [];
  if (photoFocus) interests.push('photography', 'views');
  if (/\b(historic|historical|heritage|monument|ancient|old)\b/i.test(q)) {
    interests.push('history', 'landmarks');
  }
  if (/\b(temple|mandir|shrine|spiritual)\b|मन्दिर/i.test(q)) {
    interests.push('temples');
  }

  const excludeCategories: string[] = [];
  if (/\bno\s+(?:chowks?|junctions?|intersections?|streets?|roads?)\b/i.test(q)) {
    excludeCategories.push('too_local_junction');
  }

  let explicitTargetCount: number | null = null;
  const digitMatch = q.match(
    /\b(\d+)\s+(?:[a-z]+\s+){0,2}(?:places|stops|options|spots|temples|cafes|pharmacies|hospitals|restaurants|sights|parks)\b/i
  );
  if (digitMatch) {
    const parsed = Number(digitMatch[1]);
    if (Number.isFinite(parsed) && parsed >= 1) {
      explicitTargetCount = Math.min(6, parsed);
    }
  } else {
    const wordMatch = q.match(
      /\b(one|two|three|four|five|six)\s+(?:[a-z]+\s+){0,2}(?:places|stops|options|spots|temples|cafes|pharmacies|hospitals|restaurants|sights|parks)\b/i
    );
    if (wordMatch) {
      explicitTargetCount = NUMBER_WORDS[wordMatch[1].toLowerCase()] ?? null;
    }
  }

  const distancePreference: 'nearest' | 'walkable' | 'any' = hasDistanceNegation
    ? 'any'
    : /\b(nearest|closest|closest\s+to\s+me|right\s+near)\b|\b(?:najik)\b|नजिक/i.test(
          sanitizedForDistance
        )
      ? 'nearest'
      : NEAREST_POSITIVE_PATTERNS.test(sanitizedForDistance)
        ? 'walkable'
        : 'walkable';

  const rankBy: 'prominence' | 'distance' =
    asksFamous ||
    photoFocus ||
    referenceResolution.kind === 'best_famous' ||
    hasDistanceNegation
      ? 'prominence'
      : distancePreference === 'nearest'
        ? 'distance'
        : 'prominence';

  const isNearestErrand =
    !hasDistanceNegation &&
    !(explicitTargetCount && explicitTargetCount > 1) &&
    /\b(nearest|closest|closest to me)\b/i.test(sanitizedForDistance) &&
    !asksFamous &&
    !wantsAll;

  const isExplicitSingleErrand =
    !hasDistanceNegation &&
    /\b(a|an|one|find me a|where can i buy|where is a|need a|take me to|navigate to|directions to|go to|route to|show me the route)\b/i.test(
      sanitizedForDistance
    ) &&
    !/\b(tour|walk|places|spots|options|alternatives|choices|several|multiple|all of|things to do|famous|cafes|restaurants|pharmacies|atms|temples|markets|parks|shops|hotels|bakeries)\b/i.test(
      q
    );

  // Explicit multi-stop tour / sightseeing / "all of them" / photo tour
  const isTourQuery =
    wantsAll ||
    photoFocus ||
    /\b(walk|walking\s+tour|tour|itinerary|explore|visit|trip|sightseeing|must[- ]see|things\s+to\s+do|day\s+out|half[- ]day|full[- ]day|evening\s+walk|morning\s+walk|quiet\s+walk|lively\s+walk|famous\s+places|tourist\s+places|points\s+of\s+interest|hidden\s+gems|historic\s+route|monuments|all\s+of\s+them)\b/i.test(
      q
    ) ||
    /\b(and\s+then|then\s+go\s+to|followed\s+by|after\s+that)\b/i.test(q) ||
    /\b(start(?:ing)?\s+(?:at|from)\s+.+\s+(?:to|until|end(?:ing)?\s+at))\b/i.test(q);

  if (wantsAll) {
    return {
      mode: 'tour',
      isStrongSignal: true,
      preferNearest: false,
      targetCount: explicitTargetCount ?? 6,
      rankBy,
      distancePreference,
      wantsAll: true,
      excludeShown,
      photoFocus,
      repeatedRequest,
      excludeCategories,
      interests,
      referenceResolution,
    };
  }

  // "which one is famous? select that and show me the route" -> resolves selection to single focus
  if (
    referenceResolution.kind === 'best_famous' ||
    referenceResolution.kind === 'option_letter' ||
    referenceResolution.kind === 'option_index'
  ) {
    return {
      mode: 'single',
      isStrongSignal: true,
      preferNearest: false,
      targetCount: 1,
      rankBy: 'prominence',
      distancePreference,
      wantsAll: false,
      excludeShown,
      photoFocus,
      repeatedRequest,
      excludeCategories,
      interests,
      referenceResolution,
    };
  }

  if (isNearestErrand || isExplicitSingleErrand) {
    return {
      mode: 'single',
      isStrongSignal: true,
      preferNearest: !hasDistanceNegation && !asksFamous,
      targetCount: 1,
      rankBy,
      distancePreference,
      wantsAll: false,
      excludeShown,
      photoFocus,
      repeatedRequest,
      excludeCategories,
      interests,
      referenceResolution,
    };
  }

  if (isTourQuery) {
    return {
      mode: 'tour',
      isStrongSignal: true,
      preferNearest: false,
      targetCount: explicitTargetCount ?? 5,
      rankBy,
      distancePreference,
      wantsAll: false,
      excludeShown,
      photoFocus,
      repeatedRequest,
      excludeCategories,
      interests,
      referenceResolution,
    };
  }

  // Plural category / options requests -> choose_one cards (e.g. "temples near me", "3 nearest pharmacies")
  const isPluralOptions =
    /\b(options|alternatives|choices|list|compare)\b/i.test(q) ||
    /\b(pharmacies|medical\s+stores|hospitals|clinics|cafes|coffee\s+shops|restaurants|eateries|atms|banks|parks|temples|mandirs|museums|markets|bazaars|shops|stores|bakeries|hotels|bars|malls|gyms|libraries|spots)\b/i.test(
      q
    ) ||
    /मन्दिर/.test(q);

  if (isPluralOptions) {
    return {
      mode: 'choose_one',
      isStrongSignal: true,
      preferNearest: !hasDistanceNegation && !asksFamous,
      targetCount: explicitTargetCount ?? 4,
      rankBy,
      distancePreference,
      wantsAll: false,
      excludeShown,
      photoFocus,
      repeatedRequest,
      excludeCategories,
      interests,
      referenceResolution,
    };
  }

  // Singular category ("pharmacy near me", "cafe", "famous temple")
  const hasSingularCategory =
    /\b(pharmacy|chemist|medicine|medical\s+store|hospital|clinic|doctor|cafe|coffee|restaurant|food|dinner|lunch|breakfast|atm|bank|cash|water|toilet|restroom|grocery|supermarket|market|bazar|bazaar|temple|mandir|park|museum|hotel|station|bus\s+stop|bakery|mall|cinema|gym|library)\b/i.test(
      q
    );

  if (hasSingularCategory) {
    return {
      mode: 'single',
      isStrongSignal: true,
      preferNearest: !hasDistanceNegation && !asksFamous,
      targetCount: 1,
      rankBy,
      distancePreference,
      wantsAll: false,
      excludeShown,
      photoFocus,
      repeatedRequest,
      excludeCategories,
      interests,
      referenceResolution,
    };
  }

  return {
    mode: 'tour',
    isStrongSignal: false,
    preferNearest: false,
    targetCount: explicitTargetCount ?? 4,
    rankBy,
    distancePreference,
    wantsAll: false,
    excludeShown,
    photoFocus,
    repeatedRequest,
    excludeCategories,
    interests,
    referenceResolution,
  };
}

export function resolveFinalResultMode(
  intent: QueryIntentAnalysis,
  aiMode: ResultDisplayMode | undefined,
  resolvedStopCount: number
): ResultDisplayMode {
  if (resolvedStopCount <= 0) return intent.mode;
  if (intent.isStrongSignal) {
    if (intent.mode === 'choose_one' && resolvedStopCount === 1) return 'single';
    return intent.mode;
  }
  if (aiMode === 'single' || aiMode === 'choose_one' || aiMode === 'tour') {
    if ((aiMode === 'choose_one' || aiMode === 'tour') && resolvedStopCount === 1) return 'single';
    return aiMode;
  }
  return resolvedStopCount === 1 ? 'single' : 'tour';
}

export function isLikelyEnglishInput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/[^\x00-\x7F\u2013\u2014\u2018-\u201F\u2026]/.test(trimmed)) return false;
  return /[a-zA-Z]/.test(trimmed);
}

export interface ParsedRouteMutation {
  mutation: RouteMutationType;
  keepStopNames: string[];
  removeStopNames: string[];
  addQuery?: string;
}

export interface MutationContext {
  lastAddedStopNames?: string[];
  shownOptions?: ShownOptionSummary[];
}

function matchStopNamesInText(clause: string, activeStops: string[]): string[] {
  const lower = clause.toLowerCase();
  const matched: string[] = [];
  for (const stop of activeStops) {
    const sLower = stop.toLowerCase();
    if (lower.includes(sLower)) {
      matched.push(stop);
      continue;
    }
    const words = sLower
      .split(/[\s,.'-]+/)
      .filter((w) => w.length >= 4 && !/^(chowk|road|lane|street|temple|mandir|market|park|near|bazar|bazaar|nagar)$/.test(w));
    if (words.some((w) => lower.includes(w))) {
      matched.push(stop);
    }
  }
  return matched;
}

function resolveImplicitRemoveTarget(
  clause: string,
  activeStops: string[],
  context?: MutationContext
): string[] {
  const numbered = clause.match(/\bstop\s*#?\s*(\d+)\b/i);
  if (numbered) {
    const idx = Number(numbered[1]) - 1;
    if (idx >= 0 && idx < activeStops.length) {
      return [activeStops[idx]];
    }
  }

  const ordMatch = clause.match(/\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last)\s*(?:one|stop|place)?\b/i);
  if (ordMatch) {
    const word = ordMatch[1].toLowerCase();
    const map: Record<string, number> = {
      first: 0,
      '1st': 0,
      second: 1,
      '2nd': 1,
      third: 2,
      '3rd': 2,
      fourth: 3,
      '4th': 3,
      fifth: 4,
      '5th': 4,
      last: activeStops.length - 1,
    };
    const idx = map[word];
    if (typeof idx === 'number' && idx >= 0 && idx < activeStops.length) {
      return [activeStops[idx]];
    }
  }

  // Resolve "remove this / drop it / don't want this / remove that" to last added stop (or active stop)
  if (
    /\b(this|that|it|the\s+last\s+one)\b/i.test(clause) ||
    /\b(don'?t\s+want|do\s+not\s+want|skip|remove|drop|delete|clear|hataunu|hatao)\b|हटाउनु/i.test(
      clause
    )
  ) {
    const lastAdded = context?.lastAddedStopNames ?? [];
    for (let i = lastAdded.length - 1; i >= 0; i--) {
      const candidate = lastAdded[i];
      const match = activeStops.find(
        (s) => s.toLowerCase() === candidate.trim().toLowerCase()
      );
      if (match) return [match];
    }
    if (activeStops.length > 0) {
      return [activeStops[activeStops.length - 1]];
    }
  }

  return [];
}

/**
 * Deterministic route-mutation parser so follow-up commands like
 * "keep Pashupati and add a cafe", "remove stop 2", "remove this, I don't want this",
 * or "add a pharmacy" NEVER erase the user's current route unless intended.
 */
export function parseRouteMutationIntent(
  rawQuery: string,
  activeStopNames: string[],
  context?: MutationContext
): ParsedRouteMutation | null {
  const q = rawQuery.trim();
  if (!q || activeStopNames.length === 0) return null;

  // 1. "keep X (only / and ...)"
  const keepMatch = q.match(
    /\b(?:keep|save|hold\s+onto)\s+([^,.!?]+?)(?:\s+(?:and|only|but|then)\s*(.*))?$/i
  );
  if (keepMatch) {
    const kept = matchStopNamesInText(keepMatch[1], activeStopNames);
    if (kept.length > 0) {
      const rest = (keepMatch[2] || '').trim();
      const removed = activeStopNames.filter((s) => !kept.includes(s));
      const addPartMatch = rest.match(
        /\b(?:add|include|find|visit|show|get|put)\s+(.+)$/i
      );
      return {
        mutation: 'keep_and_update',
        keepStopNames: kept,
        removeStopNames: removed,
        addQuery: addPartMatch ? addPartMatch[1].trim() : undefined,
      };
    }
  }

  // 2. "remove/drop/skip/don't want X" or "remove this / I don't want it"
  const removeIntentMatch =
    q.match(/\b(?:remove|delete|drop|skip|exclude)\s+(.+)$/i) ??
    q.match(/\b(?:don'?t|do\s+not)\s+want\s+(.+)$/i) ??
    (/\b(?:hataunu|hatao)\b|हटाउनु/i.test(q) ? [q, q] : null);

  if (removeIntentMatch) {
    const targetPhrase = (removeIntentMatch[1] || q).trim();
    // "remove this and add ..." -> let add flow replace/append after removing target
    const explicit = matchStopNamesInText(targetPhrase, activeStopNames);
    const toRemove =
      explicit.length > 0
        ? explicit
        : resolveImplicitRemoveTarget(targetPhrase, activeStopNames, context);

    if (toRemove.length > 0) {
      const kept = activeStopNames.filter((s) => !toRemove.includes(s));
      return {
        mutation: 'remove_stops',
        keepStopNames: kept,
        removeStopNames: toRemove,
      };
    }
  }

  // 3. "add / also visit / include / append X" (preserving all current stops!)
  const appendMatch = q.match(
    /^\s*(?:please\s+)?(?:also\s+)?(?:add|include|append|put)\s+(.+?)(?:\s+to\s+(?:the\s+|my\s+)?(?:route|walk|tour|trip|list))?\s*[.!?]*$/i
  );
  const alsoVisitMatch = q.match(
    /^\s*(?:i\s+(?:also\s+)?want\s+to\s+(?:visit|see|stop\s+at|go\s+to)|can\s+we\s+(?:also\s+)?(?:add|visit|stop\s+at))\s+(.+?)\s*[.!?]*$/i
  );
  const rawAdd = appendMatch?.[1] || alsoVisitMatch?.[1];
  if (rawAdd && !/\b(?:all|new route|different route|another route)\b/i.test(rawAdd)) {
    const cleanedAdd = rawAdd.trim().replace(/^(?:a|an|the|some)\s+/i, '').trim();
    return {
      mutation: 'append_stops',
      keepStopNames: [...activeStopNames],
      removeStopNames: [],
      addQuery: cleanedAdd || rawAdd.trim(),
    };
  }

  return null;
}

export interface UiDirectives {
  showZones?: boolean;
  focusMode?: boolean;
  clearOptions?: boolean;
  openTab?: 'chat' | 'nearby' | 'route';
}

export function parseUiDirectives(rawQuery: string): UiDirectives | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return null;

  const directives: UiDirectives = {};
  let hasAny = false;

  if (
    /\b(hide|clear|remove|turn off|clean)\s+(?:the\s+)?(?:all\s+)?(?:zones?|alerts?|reports?|circles?|overlays?|clutter|warnings?|red|colors?)\b/i.test(
      q
    ) ||
    /\bclean\s+map\b/i.test(q)
  ) {
    directives.showZones = false;
    directives.focusMode = true;
    directives.clearOptions = true;
    hasAny = true;
  } else if (/\b(show|display|turn on)\s+(?:the\s+)?(?:zones?|reports?|alerts?)\b/i.test(q)) {
    directives.showZones = true;
    hasAny = true;
  }

  if (/\b(focus\s+mode|distraction[- ]?free|less\s+clutter|minimal\s+map|clean\s+view)\b/i.test(q)) {
    directives.focusMode = true;
    hasAny = true;
  }

  if (/\b(hide|clear|dismiss)\s+(?:options|choices|pins|markers)\b/i.test(q)) {
    directives.clearOptions = true;
    hasAny = true;
  }

  if (/\b(open|show|go\s+to)\s+(?:the\s+)?nearby\b/i.test(q)) {
    directives.openTab = 'nearby';
    hasAny = true;
  } else if (/\b(open|show|go\s+to)\s+(?:the\s+)?route(?:\s+tab|\s+list)?\b/i.test(q)) {
    directives.openTab = 'route';
    hasAny = true;
  }

  return hasAny ? directives : null;
}

export function normalizeResultMode(raw: string | undefined): ResultDisplayMode | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'single' || lower === 'choose_one' || lower === 'tour') {
    return lower;
  }
  return undefined;
}

export function parseJourneyEndpoints(rawQuery: string): {
  startPlace?: string;
  endPlace?: string;
} | null {
  const q = rawQuery.trim();
  if (!q) return null;

  const arrivedEnd = q.match(
    /\b(?:i\s+)?arrived\s+(?:in|at)\s+(.+?)\s+and\s+(?:i\s+)?(?:want\s+to\s+)?end\s+(?:my\s+)?(?:trip|walk|tour|journey)\s+(?:in|at)\s+([^.!?]+)/i
  );
  if (arrivedEnd) {
    return {
      startPlace: arrivedEnd[1].trim(),
      endPlace: arrivedEnd[2].trim(),
    };
  }

  const fromTo = q.match(
    /\b(?:walk|start|go|route|trip|tour)\s+from\s+(.+?)\s+to\s+([^,.!?]+?)(?:\s+(?:focusing|avoiding|via|through|with|near)\b|[.!?]|$)/i
  );
  if (fromTo) {
    const rawStart = fromTo[1].trim();
    const rawEnd = fromTo[2].trim();
    const isCurrentLoc = /^(?:my\s+current\s+location|here|current\s+location|my\s+location)$/i.test(
      rawStart
    );
    return {
      startPlace: isCurrentLoc ? undefined : rawStart,
      endPlace: rawEnd,
    };
  }

  const endOnly = q.match(
    /\bend\s+(?:my\s+)?(?:walk|trip|tour|route)\s+(?:at|in)\s+([^,.!?]+)/i
  );
  if (endOnly) {
    return {
      endPlace: endOnly[1].trim(),
    };
  }

  return null;
}

export function parseReplaceStopRequest(rawQuery: string): {
  targetText: string;
  stopNumber?: number;
} | null {
  const q = rawQuery.trim();
  if (!q) return null;
  if (/\b(?:different\s+route|new\s+route|another\s+route|change\s+(?:the\s+)?voice|change\s+language)\b/i.test(q)) {
    return null;
  }

  const stopNumMatch = q.match(/\b(?:replace|swap|change|switch)\s+stop\s*#?\s*(\d+)\b/i);
  if (stopNumMatch) {
    const num = Number(stopNumMatch[1]);
    if (Number.isFinite(num) && num >= 1) {
      return {
        targetText: `stop ${num}`,
        stopNumber: num,
      };
    }
  }

  const swapMatch = q.match(
    /\b(?:replace|swap|switch)\s+(?:the\s+)?(.+?)(?:\s+(?:for|with)\s+(?:something\s+else|another\b.*))?$/i
  );
  if (swapMatch) {
    const target = swapMatch[1].replace(/\b(stop|place)\b/gi, '').trim();
    if (target) {
      return { targetText: target };
    }
  }

  const diffMatch = q.match(/\bfind\s+(?:me\s+)?a\s+different\s+([a-z0-9\s-]+)$/i);
  if (diffMatch) {
    return { targetText: diffMatch[1].trim() };
  }

  return null;
}

export function isOpenTripGreeting(rawQuery: string): {
  isOpen: boolean;
  destination?: string;
} {
  const q = rawQuery.trim();
  if (!q) return { isOpen: false };

  const hasSpecificTopic =
    /\b(\d+\s*[- ]?hour|architecture|food|cafe|temples?|museums?|parks?|instagram|photo|pharmacy|hospital|quiet|lively|famous\s+places|tourist\s+places|all\s+of\s+them)\b/i.test(
      q
    );
  if (hasSpecificTopic) {
    return { isOpen: false };
  }

  const openMatch = q.match(
    /\b(?:hi|hello|hey)[,!]?\s*(?:i\s+want\s+to\s+visit\s+([^,.!?]+)[,.]?\s*)?(?:can\s+you\s+help\s+me\s+plan\s+(?:my|a)\s+(?:trip|visit|tour))\b/i
  );
  if (openMatch) {
    return {
      isOpen: true,
      destination: openMatch[1]?.trim() || undefined,
    };
  }

  return { isOpen: false };
}

const NON_GREETING_TOPIC_RE =
  /\b(temple|mandir|park|museum|monument|cafe|coffee|restaurant|food|dinner|lunch|breakfast|pharmacy|hospital|clinic|atm|bank|hotel|spot|spots|place|places|stop|stops|route|tour|walk|walking|map|trip|plan|visit|find|show|explore|near|nearest|closest|instagram|photo|view)\b/i;

export function isCasualGreeting(rawQuery: string): boolean {
  const q = rawQuery.trim();
  if (!q) return false;
  if (NON_GREETING_TOPIC_RE.test(q)) return false;
  const wordCount = q.split(/\s+/).filter(Boolean).length;
  if (wordCount > 10) return false;
  return /^(?:(?:hi+|hello+|hey+|helo+|namaste|namaskar|greetings|good\s+(?:morning|afternoon|evening|night)|how\s+(?:are|r)\s+(?:you|u)(?:\s+(?:doing|today))?|what'?s\s+up|wassup|how'?s\s+it\s+going|thank\s+you|thanks|ok\s+thanks|bro|friend|mate)[,!.\s?]*)+$/i.test(
    q
  );
}

export function isRestoreDiscussedStopsComplaint(rawQuery: string): boolean {
  const q = rawQuery.trim();
  if (!q) return false;
  return (
    /\b(?:why\s+(?:did\s+|do\s+|are\s+)?you\s+(?:add|show|put|give|include|bring)(?:ing)?\s+(?:that\s+|those\s+|these\s+|other\s+)?(?:new|random|different|unrelated)|don'?t\s+add\s+new|no\s+new\s+(?:places|things|stops)|already\s+talked\s+about|we\s+(?:already\s+)?(?:talked|discussed)|places\s+we\s+(?:talked|discussed)|only\s+what\s+we\s+(?:discussed|talked))\b/i.test(
      q
    ) ||
    (/\bwhy\s+new\s+things\b/i.test(q) && /\b(?:talked|discussed|already|old|before|route)\b/i.test(q))
  );
}

export function isReplanOrOrderExistingRequest(rawQuery: string): boolean {
  const q = rawQuery.trim();
  if (!q) return false;
  if (isRestoreDiscussedStopsComplaint(q)) return false;

  // Do not intercept queries asking to discover brand-new external categories/locations
  const asksToFindNewCategory =
    /\b(find|search|discover|looking for)\b.*\b(places|tourist|famous|temples?|mandirs?|restaurants?|cafes?|pharmacies|hospitals?|atms?|banks?|parks?|museums?|monuments?|instagram|photo|views?)\b/i.test(
      q
    ) ||
    /\b(good\s+views?|instagram|photo\s*spots?|historical\s+monuments?|tourist\s+places|famous\s+places)\b/i.test(
      q
    );
  if (asksToFindNewCategory) return false;

  return /\b(?:re-?plan(?:\s+my)?\s+(?:route|tour|walk|trip)|every\s+place\s+one\s+by\s+one|which\s+order\s+(?:should\s+i|to)\s+(?:go|visit|follow)|(?:put|show|add|plot|display)\s+(?:me\s+)?all\s+(?:of\s+)?(?:them|those|these)\s+(?:at\s+once\s+)?(?:on|in|to)\s+(?:my|the)\s+(?:map|route)|(?:show|display)\s+(?:me\s+)?all\s+(?:of\s+)?(?:them|those|these)\s+at\s+once|(?:combine|merge|include)\s+(?:all\s+of\s+)?(?:them|those|these|that)\s+(?:in|into|for)\s+(?:my|the)\s+(?:route|map|walk|tour)|re-?order\s+(?:all|them|my\s+(?:route|stops)))\b/i.test(
    q
  );
}


