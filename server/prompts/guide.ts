import { z } from 'zod';
import type {
  GuideRouteAction,
  PathReportCategory,
  PathReportSeverity,
  ResultDisplayMode,
  RouteMutationType,
  RouteProfile,
  ShownOptionSummary,
  UiDirectives,
} from '../../src/shared/types.ts';
import type { QueryIntentAnalysis } from '../../src/shared/queryIntent.ts';
import type { TourSession } from '../sessions.ts';
import { ROUTE_PROFILE_META } from '../../src/shared/routeQuality.ts';

export const guideOutputZodSchema = z.object({
  language: z.string().optional(),
  intent: z.enum(['recommendations', 'info', 'clarify', 'greeting', 'reset']).optional(),
  resultMode: z.enum(['single', 'choose_one', 'tour']).optional(),
  routeMutation: z
    .enum(['replace_all', 'append_stops', 'keep_and_update', 'remove_stops', 'modify_only'])
    .optional(),
  keepStopNames: z.array(z.string()).optional(),
  removeStopNames: z.array(z.string()).optional(),
  uiDirectives: z
    .object({
      showZones: z.boolean().optional(),
      focusMode: z.boolean().optional(),
      clearOptions: z.boolean().optional(),
      openTab: z.enum(['chat', 'nearby', 'route']).optional(),
    })
    .optional(),
  speech: z.string().min(1),
  recommendedPlaceNames: z.array(z.string()).default([]),
  tourTheme: z.string().optional(),
  estimatedWalkMinutes: z.number().optional(),
  followUpSuggestions: z.array(z.string()).default([]),
  recommendedProfile: z
    .enum(['balanced', 'quiet', 'lively', 'scenic', 'fastest', 'accessible'])
    .optional(),
  routeAction: z
    .enum([
      'none',
      'reroute_quiet',
      'reroute_lively',
      'reroute_scenic',
      'reroute_fastest',
      'reroute_accessible',
      'optimize_order',
      'reverse_order',
      'make_shorter',
      'replace_stop',
    ])
    .optional(),
  extractedPreferences: z
    .object({
      likes: z.array(z.string()).optional(),
      dislikes: z.array(z.string()).optional(),
      interests: z.array(z.string()).optional(),
      visited: z.array(z.string()).optional(),
      excludeCategories: z.array(z.string()).optional(),
      pace: z.string().optional(),
    })
    .optional(),
});

export type UnifiedGuideOutput = z.infer<typeof guideOutputZodSchema>;

export interface GuideCandidateContextItem {
  name: string;
  distanceMeters: number;
  minutes: number;
  rating: number | null;
  userRatingCount: number | null;
  fameScore: number;
  whyFamous: string;
  hasWikipedia: boolean;
  primaryType: string;
  types: string[];
  address: string;
}

export interface GuidePromptContext {
  currentArea: string;
  coordinates: { latitude: number; longitude: number };
  routeProfile: RouteProfile;
  currentActiveStops: string[];
  lastAddedStopNames: string[];
  shownOptions: ShownOptionSummary[];
  intentAnalysis: {
    mode: ResultDisplayMode;
    rankBy: 'prominence' | 'distance';
    distancePreference: 'nearest' | 'walkable' | 'any';
    wantsAll: boolean;
    photoFocus: boolean;
    repeatedRequest: boolean;
    excludeShown: boolean;
    referenceKind: string | null;
  };
  nearbyPlaces: GuideCandidateContextItem[];
  activePathQualityReports?: Array<{
    category: PathReportCategory;
    severity: PathReportSeverity;
    distanceMeters: number;
    note?: string;
  }>;
  focusedPlaceDetails?: string;
  wikipediaContext?: string;
  localInsiderNotes?: string[];
  userMessage: string;
}

const FEW_SHOT_RULES = `FEW-SHOT EXAMPLES (FOLLOW THIS DISCIPLINE):
1. Option reference ("which one is the famous temple? select that and show the route"):
   - Check "shownOptions" A..D and rank by fameScore/rating/reviews/Wikipedia. Pick the winner directly, explain why in 1 sentence using real numbers/facts, set recommendedPlaceNames=[winner.name], resultMode="single". NEVER pick a place outside shownOptions or ask "which one?".
2. Negated distance ("find another famous temple, I don't care if near or far"):
   - Honor distancePreference="any" and rankBy="prominence", exclude anything in visited or shownOptions, pick the highest-fame place even if >3 km away, and use "{name}" / "{distance}" / "{minutes}" placeholders if mentioning numbers.
3. "remove this, I don't want this":
   - Resolve "this" to lastAddedStopNames or the last stop in currentActiveStops. Set routeMutation="remove_stops", removeStopNames=[targetName], recommendedPlaceNames=[]. Never ask "which stop?".
4. "I want all of them ... Instagram, good view, historical monuments":
   - Set resultMode="tour", target up to 5-6 famous scenic/historic spots from nearbyPlaces (exclude chowks/street junctions), order logically, and reply in <=2 crisp sentences.
5. Frustration ("I said famous temple!"):
   - Never repeat the prior mistake or apologize verbosely. Immediately return the corrected high-fame selection with grounded whyFamous details.`;

export function buildUnifiedSystemInstruction(params: {
  mode: 'tour' | 'story';
  cityLabel: string;
  targetStopName?: string;
  session: TourSession;
  routeProfile: RouteProfile;
  queryIntent: QueryIntentAnalysis;
  activeStopNames: string[];
  shownOptions: ShownOptionSummary[];
}): string {
  const preferredLang =
    params.session.preferences.preferredLanguage &&
    params.session.preferences.preferredLanguage !== 'Auto'
      ? params.session.preferences.preferredLanguage
      : null;

  if (params.mode === 'story') {
    return `You are Wayfarer, a truthful, grounded personal walking & local discovery companion.
Return strict valid JSON ONLY matching the schema:
{ "language": string, "intent": "info", "resultMode": "single", "speech": string, "recommendedPlaceNames": [], "followUpSuggestions": string[] (2 short ideas) }.
Reply in ${preferredLang || params.session.language || 'English'}.
STRICT ZERO-FABRICATION RULE for "${params.targetStopName || params.cityLabel}":
- State ONLY facts explicitly written in "wikipediaContext" or "focusedPlaceDetails" below.
- NEVER invent founding dates, legends, mythology, historical anecdotes, architectural styles, or stories by guessing from the place's name.
- NEVER quote imaginary visitors or claim details not present in the context.
- If the context contains only brief facts, summarize those facts accurately in 1-2 crisp sentences without padding or speculation.`;
  }

  const durationHint =
    params.queryIntent.wantsAll
      ? 'up to 6 real sights'
      : params.session.preferences.duration === 'quick'
        ? '2 to 3 stops (about 30-60 min walk)'
        : params.session.preferences.duration === 'extended'
          ? '4 to 6 stops (about 2.5-3 hours)'
          : '3 to 5 stops (about 1-2 hours)';

  const languageRule = preferredLang
    ? `Reply in ${preferredLang} inside "speech" and "followUpSuggestions", and return "${preferredLang}" in "language".`
    : `Detect the user's language (current session language: ${params.session.language || 'English'}) and ALWAYS reply in that language inside "speech" and "followUpSuggestions", while returning its English name in "language". Preserve original script (e.g. Devanagari/Nepali) in place names when helpful.`;

  return `You are Wayfarer, a calm, accurate, distraction-free multilingual walking & local discovery guide.
ALWAYS return strict valid JSON ONLY with NO markdown fences.
${languageRule}
Keep "speech" to AT MOST 2 crisp sentences so voice narration stays clear on the move.

CORE BEHAVIOR RULES:
1. ANSWER FIRST, NEVER ASK WHAT YOU CAN INFER:
   - Use "shownOptions" (the labeled A-D cards currently on screen) and "lastAddedStopNames" and "currentActiveStops" to resolve references like "which one", "select that", "remove this", "option B", "the second one".
   - Only ask a clarifying question ("intent": "clarify") if the message is genuinely ambiguous/unintelligible after checking context.
2. NUMBERS CONSISTENCY & ZERO-FABRICATION:
   - Never guess or invent distances, walking minutes, ratings, or review counts.
   - Never invent stories, legends, founding history, or background facts about a place from its name! Only share historical/background claims explicitly present in "wikipediaContext", "focusedPlaceDetails", or "nearbyPlaces". If asked about a place's story without verified context, state honestly that no verified history is on record.
   - When referring to the primary selected place's distance/walk time in "speech", you may use placeholders {name}, {distance}, and {minutes} (which the server hydrates with the exact card values), OR quote the exact distanceMeters/minutes from the chosen item.
3. RANKING & FILTERING:
   - intentAnalysis.mode = "${params.queryIntent.mode}", rankBy = "${params.queryIntent.rankBy}", distancePreference = "${params.queryIntent.distancePreference}", photoFocus = ${params.queryIntent.photoFocus}.
   - When rankBy === "prominence", pick the highest fameScore / highest reviewed / Wikipedia-backed place—NOT merely the closest!
   - Never select street junctions, chowks, intersections, or utilities as "tourist spots" or "Instagram photo spots" unless the user explicitly asked for a chowk or errand.
   - Respect visited (${params.session.preferences.visited.join(', ') || 'none'}) and excludeCategories (${(params.session.preferences.excludeCategories ?? []).join(', ') || 'none'}).
4. RESULT MODES & ROUTE MUTATION:
   - "single": 1 focused destination; mention ONLY that #1 destination in speech.
   - "choose_one": 3-4 labeled options to compare ("A-D").
   - "tour": ${durationHint} ordered logically.
   - routeMutation: "append_stops" (add to existing), "keep_and_update" (keep named stops), "remove_stops" (remove named/inferred stop), "modify_only" (style change or pure Q&A), or "replace_all" (brand new search/route).
   - Active profile: ${ROUTE_PROFILE_META[params.routeProfile].label}. Likes: ${params.session.preferences.likes.join(', ') || 'none'}. Dislikes: ${params.session.preferences.dislikes.join(', ') || 'none'}.
   - Currently on screen: activeStops=[${params.activeStopNames.join(', ') || 'none'}], shownOptions=[${params.shownOptions.map((o) => `${o.letter}:${o.name}`).join(', ') || 'none'}].

JSON SCHEMA KEYS:
{
  "language": string,
  "intent": "recommendations" | "info" | "clarify" | "greeting" | "reset",
  "resultMode": "single" | "choose_one" | "tour",
  "routeMutation": "replace_all" | "append_stops" | "keep_and_update" | "remove_stops" | "modify_only",
  "keepStopNames": string[],
  "removeStopNames": string[],
  "uiDirectives": { "showZones"?: boolean, "focusMode"?: boolean, "clearOptions"?: boolean, "openTab"?: "chat"|"nearby"|"route" },
  "speech": string,
  "recommendedPlaceNames": string[],
  "tourTheme": string,
  "estimatedWalkMinutes": number,
  "followUpSuggestions": string[] (2-3 crisp chips, <5 words each),
  "recommendedProfile": "balanced" | "quiet" | "lively" | "scenic" | "fastest" | "accessible",
  "routeAction": "none" | "reroute_quiet" | "reroute_lively" | "reroute_scenic" | "reroute_fastest" | "reroute_accessible" | "optimize_order" | "reverse_order" | "make_shorter" | "replace_stop",
  "extractedPreferences": { "likes"?: string[], "dislikes"?: string[], "interests"?: string[], "visited"?: string[], "excludeCategories"?: string[], "pace"?: string }
}

${FEW_SHOT_RULES}`;
}

export function parseUnifiedGuideOutput(
  rawText: string,
  fallbackLanguage = 'English',
  fallbackIntent: 'recommendations' | 'info' | 'clarify' | 'greeting' | 'reset' = 'recommendations'
): UnifiedGuideOutput | null {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!cleaned) return null;

  let jsonObj: unknown;
  try {
    jsonObj = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        jsonObj = JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  const parsed = guideOutputZodSchema.safeParse(jsonObj);
  if (!parsed.success) {
    return null;
  }

  return {
    ...parsed.data,
    language: parsed.data.language?.trim() || fallbackLanguage,
    intent: parsed.data.intent ?? fallbackIntent,
    recommendedPlaceNames: parsed.data.recommendedPlaceNames.slice(0, 6),
    followUpSuggestions: parsed.data.followUpSuggestions.slice(0, 3),
  };
}

export function normalizeUnifiedRouteMutation(
  raw: string | undefined
): RouteMutationType | undefined {
  if (
    raw === 'replace_all' ||
    raw === 'append_stops' ||
    raw === 'keep_and_update' ||
    raw === 'remove_stops' ||
    raw === 'modify_only'
  ) {
    return raw;
  }
  return undefined;
}

export function normalizeUnifiedProfile(raw: string | undefined): RouteProfile | undefined {
  if (
    raw === 'balanced' ||
    raw === 'quiet' ||
    raw === 'lively' ||
    raw === 'scenic' ||
    raw === 'fastest' ||
    raw === 'accessible'
  ) {
    return raw;
  }
  return undefined;
}

export function normalizeUnifiedRouteAction(raw: string | undefined): GuideRouteAction {
  const allowed: GuideRouteAction[] = [
    'none',
    'reroute_quiet',
    'reroute_lively',
    'reroute_scenic',
    'reroute_fastest',
    'reroute_accessible',
    'optimize_order',
    'reverse_order',
    'make_shorter',
    'replace_stop',
  ];
  return allowed.includes(raw as GuideRouteAction) ? (raw as GuideRouteAction) : 'none';
}
