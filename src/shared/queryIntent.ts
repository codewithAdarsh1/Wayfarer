import type { ResultDisplayMode, RouteMutationType, UiDirectives } from './types';

export type QueryIntentAnalysis = {
  /** Deterministic hint inferred directly from user phrasing (null = defer to AI model). */
  mode: ResultDisplayMode;
  /** True when user phrasing strongly prescribes this mode (overrides vague AI defaults). */
  isStrongSignal: boolean;
  /** True when distance to user should be the primary ranking factor (e.g. "nearest pharmacy"). */
  preferNearest: boolean;
  /** Suggested maximum number of places to return before optional backups. */
  targetCount: number;
};

const SUPERLATIVE_NEAREST_RE =
  /\b(nearest|nearnest|nerest|neares|closest|closets|clostest|closest one|nearest one|quickest|first nearby|closest nearby|immediate)\b/i;

const SUPERLATIVE_SINGLE_BEST_RE =
  /\b(the best|best single|top rated|most popular|one good|a good|best\s+(?:pharmacy|medical|chemist|hospital|clinic|atm|bank|cafe|coffee|restaurant|hotel|bakery|grocery|supermarket|store|shop|petrol|gas|gym|salon|barber|mall|cinema|park|temple|library|station))\b/i;

const EXPLICIT_MULTI_OPTIONS_RE =
  /\b(options?|choices?|alternatives?|other nearby|more nearby|another|different ones?|multiple|several|a few|few|some\s+\w+|list\s+(?:of|me|some|nearby|all)?|compare|which\s+(?:ones?|is better|are)|show\s+(?:me\s+)?(?:all|some|nearby|multiple|few|\d+)|give\s+me\s+(?:some|a few|multiple|options|choices|\d+)|top\s+[2-9]|best\s+[2-9]|[2-9]\s+(?:nearby\s+)?(?:pharmacies|chemists|hospitals|clinics|atms|banks|cafes|coffee shops|restaurants|hotels|bakeries|stores|shops|gyms|parks|places))\b/i;

const PLURAL_CATEGORY_RE =
  /\b(pharmacies|chemists|medical stores|drugstores|hospitals|clinics|atms|banks|cafes|coffee shops|restaurants|eateries|diners|hotels|hostels|bakeries|groceries|supermarkets|stores|shops|malls|gyms|bars|pubs|salons|libraries|gas stations|petrol pumps|bus stops|stations|bookstores|markets)\b/i;

const TOUR_OR_VISIT_RE =
  /\b(walking tour|tour|itinerary|plan a (?:walk|trip|day|route|morning|evening|afternoon)|quiet walk|silent walk|lively (?:street )?walk|scenic walk|heritage walk|food walk|history walk|architecture walk|cultural walk|neighborhood walk|local walk|explore|exploring|sightseeing|things to do|places to (?:visit|see|explore|check out)|famous places|must[- ]see|top sights|attractions|landmarks|tourist spots?|what to see|show me around|take me around|want to visit|like to visit|visiting|day out|evening stroll|morning walk|stroll around|round trip|loop walk)\b/i;

const MULTI_STOP_CHAIN_RE =
  /\b(and then|then go to|then visit|after that|followed by|on the way to|stop at .+ then|stops?)\b/i;

const SINGULAR_ERRAND_RE =
  /\b(pharmacy|pharmachy|pharamcy|pharmasy|phrmacy|pharmcy|farmacy|chemist|medical store|aushadhi|medicine|medicines|drugstore|hospital|clinic|doctor|dentist|emergency|atm|bank|cash|buy water|bottle of water|water bottle|need water|snacks?|grocery|supermarket|market|bazar|bazaar|mandi|haat|vegetable|vegetables|sabji|tarkari|mart|convenience store|petrol pump|gas station|fuel|toilet|restroom|washroom|bathroom|police station|post office|bus stop|metro station|train station|airport|taxi stand|hardware store|mobile shop|repair shop|laundry|barber|salon|gym|bakery|bookstore|library|cinema|theater|theatre|coffee shop|cafe|restaurant|hotel)\b/i;

const DIRECT_SINGLE_NAV_RE =
  /^\s*(take me to|navigate to|directions? to|route to|walk to|go to|how (?:do i |to )?get to|bring me to|lead me to|find (?:me )?(?:a|an|the))\b/i;

const VISIT_NAMED_CITY_OR_AREA_RE =
  /\b(i want to visit|i'd like to visit|i would like to visit|want to visit|wanna visit|visiting|explore|famous in|best of|places in)\s+[a-zA-Z]{2,}/i;

/**
 * Classifies whether a user query expects:
 * - `single`: 1 direct, focused destination (e.g. "nearest pharmacy", "buy water", "take me to Koshi Hospital").
 * - `choose_one`: Multiple unrouted options to pick 1 from (e.g. "nearby pharmacies", "show me cafe options").
 * - `tour`: A multi-stop sightseeing / walking route (e.g. "I want to visit Biratnagar", "famous places", "quiet walk").
 */
export function classifyQueryIntent(rawQuery: string): QueryIntentAnalysis {
  const query = rawQuery.trim();
  if (!query) {
    return { mode: 'tour', isStrongSignal: false, preferNearest: false, targetCount: 3 };
  }

  const wantsNearest = SUPERLATIVE_NEAREST_RE.test(query);
  const wantsBestSingle = SUPERLATIVE_SINGLE_BEST_RE.test(query);
  const wantsExplicitOptions = EXPLICIT_MULTI_OPTIONS_RE.test(query);
  const hasPluralCategory = PLURAL_CATEGORY_RE.test(query);
  const isTourOrVisit = TOUR_OR_VISIT_RE.test(query);
  const isMultiStopChain = MULTI_STOP_CHAIN_RE.test(query);
  const hasSingularErrand = SINGULAR_ERRAND_RE.test(query);
  const isDirectNav = DIRECT_SINGLE_NAV_RE.test(query);
  const wantsVisitCity = VISIT_NAMED_CITY_OR_AREA_RE.test(query);

  // Explicit multi-stop chain ("coffee and then a park", "Kali Mandir then Mahendra Chowk")
  if (isMultiStopChain) {
    return { mode: 'tour', isStrongSignal: true, preferNearest: false, targetCount: 3 };
  }

  // Explicit request for "nearest / closest" singular place — ALWAYS 1 focused destination
  // UNLESS the user also explicitly asked for multiple options (e.g. "3 nearest pharmacies" or "nearest pharmacies")
  if (wantsNearest) {
    if (wantsExplicitOptions || hasPluralCategory) {
      return { mode: 'choose_one', isStrongSignal: true, preferNearest: true, targetCount: 4 };
    }
    return { mode: 'single', isStrongSignal: true, preferNearest: true, targetCount: 1 };
  }

  // Explicit sightseeing / exploration / "I want to visit [place]" — multi-stop famous places
  // Guard: "I want to visit a pharmacy" or "I want to visit the hospital" is a singular errand, NOT a sightseeing tour!
  if ((isTourOrVisit || wantsVisitCity) && !wantsExplicitOptions) {
    const isVisitingSingleUtility =
      /\bvisit\s+(?:a|an|the|my|nearest|closest)\s+(?:pharmacy|chemist|medical|hospital|clinic|doctor|dentist|atm|bank|store|shop|office|salon|barber|gym|toilet|restroom|station|post office|police)\b/i.test(
        query
      );
    if (!isVisitingSingleUtility) {
      return { mode: 'tour', isStrongSignal: true, preferNearest: false, targetCount: 4 };
    }
  }

  // User explicitly asked for options / choices / plural list of a utility category
  if (wantsExplicitOptions || hasPluralCategory) {
    const asksNearby = /\b(near|nearby|around|close)\b/i.test(query);
    return { mode: 'choose_one', isStrongSignal: true, preferNearest: asksNearby, targetCount: 4 };
  }

  // "the best pharmacy", "best cafe near me" -> single top pick (with backups hidden unless requested)
  if (wantsBestSingle) {
    return { mode: 'single', isStrongSignal: true, preferNearest: false, targetCount: 1 };
  }

  // Singular practical errand or need ("pharmacy nearby", "where can I buy water", "I need an ATM", "find a cafe")
  if (hasSingularErrand) {
    return { mode: 'single', isStrongSignal: true, preferNearest: true, targetCount: 1 };
  }

  // Direct navigation to a single named destination ("take me to Mahendra Chowk", "go to City Cinema")
  if (isDirectNav && !/\band\b/i.test(query)) {
    return { mode: 'single', isStrongSignal: true, preferNearest: false, targetCount: 1 };
  }

  // Default gentle signal: let AI choose between single/choose_one/tour (bias toward tour for open exploration)
  return { mode: 'tour', isStrongSignal: false, preferNearest: false, targetCount: 3 };
}

const ALLOWED_RESULT_MODES: ResultDisplayMode[] = ['single', 'choose_one', 'tour'];

export function normalizeResultMode(raw: string | undefined): ResultDisplayMode | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase() as ResultDisplayMode;
  return ALLOWED_RESULT_MODES.includes(clean) ? clean : undefined;
}

/**
 * Combines our deterministic phrasing analysis with the AI model's semantic classification.
 * Strong user cues (like "nearest pharmacy", "show me options", or "places to visit") always win
 * over a generic multi-stop default, while ambiguous prompts respect the AI's semantic judgment.
 */
export function resolveFinalResultMode(
  heuristic: QueryIntentAnalysis,
  aiMode: ResultDisplayMode | undefined,
  candidateCount: number
): ResultDisplayMode {
  if (candidateCount <= 1) {
    return 'single';
  }
  if (heuristic.isStrongSignal) {
    return heuristic.mode;
  }
  return aiMode ?? heuristic.mode;
}

export type JourneyEndpoints = {
  startPlace?: string;
  endPlace?: string;
};

function cleanEndpointName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw
    .replace(/^[\s,.;:–—-]+|[\s,.;:–—-]+$/g, '')
    .replace(/^(?:the\s+)?(?:start(?:ing)?\s+(?:at|in|from)\s+)/i, '')
    .replace(
      /\s+(?:and\s+)?(?:i\s+)?(?:enjoy|like|love|prefer|want|focusing|focused|with|via|passing|avoiding|for\s+\d|in\s+about).*$/i,
      ''
    )
    .replace(/[.!?,;]+$/, '')
    .trim();
  if (trimmed.length < 2 || trimmed.length > 80) return undefined;
  if (/^(?:here|my location|current location|my spot|where i am|me)$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/**
 * Extracts user-defined Start and End anchors from conversational phrasing such as:
 * - "Start at Ferry Building and end at Fisherman's Wharf"
 * - "I arrived in the Ferry Building and I want to end my trip in Fisherman's Wharf"
 * - "Walk from Chinatown to Coit Tower focusing on architecture"
 * - "End at Fisherman's Wharf"
 */
export function parseJourneyEndpoints(rawQuery: string): JourneyEndpoints | null {
  const query = rawQuery.trim().replace(/\s+/g, ' ');
  if (!query) return null;

  // Pattern 1: "start/arrived/begin at X ... end/finish at Y"
  const startEndRe =
    /\b(?:start(?:ing)?|begin(?:ning)?|arriv(?:e|ed|ing))\s+(?:at|in|from)\s+([^.,;!?]+?)\s+(?:and\s+)?(?:i\s+)?(?:want\s+to\s+|would\s+like\s+to\s+|'d\s+like\s+to\s+)?(?:end|finish|wrap\s+up)(?:\s+(?:my|the|this)?\s*(?:trip|walk|tour|journey|route))?\s+(?:at|in|near)\s+([^.!?;]+)/i;
  const m1 = startEndRe.exec(query);
  if (m1) {
    const startPlace = cleanEndpointName(m1[1]);
    const endPlace = cleanEndpointName(m1[2]);
    if (startPlace || endPlace) {
      return { startPlace, endPlace };
    }
  }

  // Pattern 2: "from X to Y" (guarded against "from here to pharmacy" singular errands without a tour/walk verb unless both are named places)
  const fromToRe =
    /\b(?:walk|route|path|journey|tour|trip|go|plan(?:\s+a)?(?:\s+\w+){0,3})\s+from\s+([^.,;!?]+?)\s+to\s+([^.!?;]+)/i;
  const m2 = fromToRe.exec(query);
  if (m2) {
    const rawStart = m2[1].trim();
    const isFromCurrentLoc = /^(?:here|my location|current location|my current location|my spot|me)$/i.test(rawStart);
    const startPlace = isFromCurrentLoc ? undefined : cleanEndpointName(rawStart);
    const endPlace = cleanEndpointName(m2[2]);
    if ((startPlace && endPlace) || (isFromCurrentLoc && endPlace)) {
      return { startPlace, endPlace };
    }
  }

  // Pattern 3: bare "from [Place A] to [Place B]"
  const bareFromToRe = /^\s*from\s+([^.,;!?]{2,60}?)\s+to\s+([^.!?;]{2,60})/i;
  const m3 = bareFromToRe.exec(query);
  if (m3) {
    const startPlace = cleanEndpointName(m3[1]);
    const endPlace = cleanEndpointName(m3[2]);
    if (startPlace || endPlace) {
      return { startPlace, endPlace };
    }
  }

  // Pattern 4: explicit end-only ("end my walk at X", "finish at X")
  const endOnlyRe =
    /\b(?:end|finish)(?:\s+(?:my|the|this)?\s*(?:trip|walk|tour|journey|route))?\s+(?:at|in|near)\s+([^.!?;]+)/i;
  const m4 = endOnlyRe.exec(query);
  if (m4) {
    const endPlace = cleanEndpointName(m4[1]);
    if (endPlace) {
      return { endPlace };
    }
  }

  return null;
}

export type ReplaceStopRequest = {
  targetText: string;
  stopNumber?: number;
};

/**
 * Detects Hugo-style conversational single-stop swaps like:
 * - "find me a different cafe"
 * - "swap the museum for something else"
 * - "replace stop 2"
 * - "another coffee shop instead"
 */
export function parseReplaceStopRequest(rawQuery: string): ReplaceStopRequest | null {
  const query = rawQuery.trim().replace(/\s+/g, ' ');
  if (!query) return null;

  const stopNumRe = /\b(?:replace|swap|change|switch|skip)\s+(?:stop\s*#?\s*)(\d+)\b/i;
  const numMatch = stopNumRe.exec(query);
  if (numMatch) {
    const num = Number(numMatch[1]);
    if (Number.isInteger(num) && num >= 1 && num <= 15) {
      return { targetText: `stop ${num}`, stopNumber: num };
    }
  }

  const diffRe =
    /\b(?:find(?:\s+me)?|give(?:\s+me)?|pick|suggest|show(?:\s+me)?|try|want)\s+(?:a\s+)?(?:different|another|new|better|quieter)\s+([a-zA-Z0-9\s'-]{2,40}?)(?:\s+(?:instead|please|stop|along|on\s+the\s+route))?[.!?]*$/i;
  const diffMatch = diffRe.exec(query);
  if (diffMatch) {
    const target = diffMatch[1].trim();
    if (target && !/\b(route|path|walk|way|direction|street|tour)\b/i.test(target)) {
      return { targetText: target };
    }
  }

  const swapNamedRe =
    /\b(?:replace|swap(?:\s+out)?|change)\s+(?:the\s+)?([a-zA-Z0-9\s'-]{2,45}?)(?:\s+(?:for|with)\s+.+)?[.!?]*$/i;
  const swapMatch = swapNamedRe.exec(query);
  if (swapMatch) {
    const target = swapMatch[1].trim();
    if (target && !/\b(route|path|walk|order|profile|vibe|voice|language|location|pin)\b/i.test(target)) {
      return { targetText: target };
    }
  }

  return null;
}

/**
 * Detects a broad open-ended greeting asking for trip-planning help WITHOUT specific
 * interests, duration, or start/end anchors yet — e.g.:
 * "Hi, I want to visit San Francisco, can you help me plan my trip?"
 * Does NOT trigger on direct requests like "I want to visit Biratnagar" or "famous places near me".
 */
export function isOpenTripGreeting(rawQuery: string): { isOpen: boolean; destination?: string } {
  const query = rawQuery.trim().replace(/\s+/g, ' ');
  if (!query || query.length > 220) return { isOpen: false };

  const asksHelpToPlan =
    /\b(can you help me plan|could you help me plan|help me plan my (?:trip|visit|day)|help plan a trip|help me explore)\b/i.test(
      query
    );
  if (!asksHelpToPlan) return { isOpen: false };

  // If the user already specified interests, time, or start/end anchors, plan immediately!
  const hasSpecifics =
    /\b(hour|hrs?|mins?|minutes?|architecture|museum|art|food|cafe|coffee|park|nature|quiet|silent|lively|crowded|hidden|famous|shopping|history|culture|landmark|temple|from .+ to .+|start at|end at|budget)\b/i.test(
      query
    );
  if (hasSpecifics) return { isOpen: false };

  const cityMatch =
    /\b(?:visit(?:ing)?|in|explore|trip\s+to)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+){0,2})/.exec(
      query
    );
  return {
    isOpen: true,
    destination: cityMatch?.[1]?.trim(),
  };
}

export type RouteMutationIntent = {
  mutation: RouteMutationType;
  keepStopNames: string[];
  removeStopNames: string[];
  addQuery?: string;
};

function matchActiveStopByPhrase(phrase: string, activeStopNames: string[]): string[] {
  const clean = phrase.trim().toLowerCase();
  if (!clean) return [];
  const matched: string[] = [];

  // Match explicit "stop 2" / "stop #1"
  const numRe = /\bstop\s*#?\s*(\d+)\b/gi;
  let numMatch: RegExpExecArray | null;
  while ((numMatch = numRe.exec(clean)) !== null) {
    const idx = Number(numMatch[1]) - 1;
    if (idx >= 0 && idx < activeStopNames.length) {
      matched.push(activeStopNames[idx]);
    }
  }

  for (const name of activeStopNames) {
    const lower = name.toLowerCase();
    if (clean.includes(lower) || lower.includes(clean)) {
      if (!matched.includes(name)) matched.push(name);
      continue;
    }
    const tokens = clean.split(/\s+/).filter((t) => t.length >= 3);
    if (tokens.some((t) => lower.includes(t))) {
      if (!matched.includes(name)) matched.push(name);
    }
  }
  return matched;
}

/**
 * Understands unpredictable human trip-editing commands like:
 * - "add a cafe to my route" / "also visit Central Park"
 * - "keep Kali Mandir and remove the rest"
 * - "remove stop 2" / "drop the museum"
 */
export function parseRouteMutationIntent(
  rawQuery: string,
  activeStopNames: string[] = []
): RouteMutationIntent | null {
  const query = rawQuery.trim().replace(/\s+/g, ' ');
  if (!query || activeStopNames.length === 0) return null;

  // 1. "keep X (and ...)"
  const keepMatch = /\bkeep\s+(?:only\s+)?([^.,;!?]+?)(?:\s+(?:and|then|but)\s+(.+))?$/i.exec(
    query
  );
  if (keepMatch) {
    const kept = matchActiveStopByPhrase(keepMatch[1], activeStopNames);
    const tail = keepMatch[2]?.trim() || '';
    const wantsRemoveRest = /\b(remove|drop|clear|delete|replace|change)\b/i.test(tail) || /\bonly\b/i.test(query);
    if (kept.length > 0 || wantsRemoveRest) {
      return {
        mutation: 'keep_and_update',
        keepStopNames: kept,
        removeStopNames: activeStopNames.filter((n) => !kept.includes(n)),
        addQuery: !wantsRemoveRest && tail ? tail : undefined,
      };
    }
  }

  // 2. "remove / drop / delete / skip / don't want X"
  const removeMatch =
    /\b(?:remove|drop|delete|cut|skip|exclude|don'?t want|do not want|take out|hide)\s+(?:the\s+)?([^.!?;]+)$/i.exec(
      query
    );
  if (removeMatch && !/\b(zone|zones|report|reports|circle|circles|option|options|distraction|everything|all)\b/i.test(removeMatch[1])) {
    const removed = matchActiveStopByPhrase(removeMatch[1], activeStopNames);
    if (removed.length > 0) {
      return {
        mutation: 'remove_stops',
        keepStopNames: activeStopNames.filter((n) => !removed.includes(n)),
        removeStopNames: removed,
      };
    }
  }

  // 3. "add X" / "also visit X" / "include X on the way" / "stop by X too"
  const addPatterns = [
    /^(?:please\s+)?(?:add|include|append|insert)\s+(?:a\s+|an\s+|the\s+)?(.+?)(?:\s+(?:to\s+(?:my|the)\s+(?:route|tour|trip|walk|main route)|on the way|along the way|too|as well))?[.!?]*$/i,
    /\b(?:also\s+(?:visit|go to|stop at|add|include)|stop\s+by)\s+(?:a\s+|an\s+|the\s+)?(.+?)(?:\s+(?:too|as well|on the way|along the way))?[.!?]*$/i,
    /^(.+?)\s+(?:on the way|along the way|to my route|to the route)[.!?]*$/i,
  ];
  for (const re of addPatterns) {
    const m = re.exec(query);
    if (m?.[1]) {
      const target = m[1].trim();
      if (target.length >= 2 && !/\b(stop on map|more detail)\b/i.test(target)) {
        return {
          mutation: 'append_stops',
          keepStopNames: activeStopNames,
          removeStopNames: [],
          addQuery: target,
        };
      }
    }
  }

  return null;
}

/**
 * Parses distraction-free UI / screen-control requests from natural chat.
 */
export function parseUiDirectives(rawQuery: string): UiDirectives | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return null;
  const directives: UiDirectives = {};
  let hasAny = false;

  if (/\b(hide|remove|turn off|no)\b[^.!?]{0,20}\b(zones?|circles?|reports?|hazards?|clutter)\b/.test(q)) {
    directives.showZones = false;
    hasAny = true;
  } else if (/\b(show|turn on)\b[^.!?]{0,20}\b(zones?|circles?|reports?)\b/.test(q)) {
    directives.showZones = true;
    hasAny = true;
  }

  if (/\b(no distraction|distraction[- ]?free|clean map|focus mode|minimal view|just show (?:the )?map|hide (?:everything|panel|sidebar))\b/.test(q)) {
    directives.focusMode = true;
    directives.clearOptions = true;
    directives.showZones = false;
    hasAny = true;
  }

  if (/\b(clear options|hide options|dismiss options)\b/.test(q)) {
    directives.clearOptions = true;
    hasAny = true;
  }

  if (/\b(show|open|browse|see)\s+(?:the\s+)?nearby(?:\s+places)?\b/.test(q)) {
    directives.openTab = 'nearby';
    hasAny = true;
  }

  return hasAny ? directives : null;
}
