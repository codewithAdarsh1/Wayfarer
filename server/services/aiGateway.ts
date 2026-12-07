import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  AiProviderId,
  GuideAnswerResponse,
  GuideRouteAction,
  LandmarkStop,
  PathQualityReport,
  PathReportCategory,
  PathReportSeverity,
  ResultDisplayMode,
  RouteMutationType,
  RouteProfile,
  ServiceCapabilities,
  UiDirectives,
  UserPreferences,
} from '../../src/shared/types.ts';
import {
  estimateWalkingMinutes,
  extractBase64AudioPayload,
  formatDistance,
  haversineDistanceMeters,
  normalizeCoordinates,
  optimizeWalkingOrder,
  sanitizeApiKey,
  sanitizeSlugId,
  sanitizeTourTheme,
} from '../../src/shared/tourLogic.ts';
import {
  classifyQueryIntent,
  isOpenTripGreeting,
  normalizeResultMode,
  parseJourneyEndpoints,
  parseReplaceStopRequest,
  parseRouteMutationIntent,
  parseUiDirectives,
  resolveFinalResultMode,
} from '../../src/shared/queryIntent.ts';
import {
  detectNaturalRouteFeedback,
  ROUTE_PROFILE_META,
} from '../../src/shared/routeQuality.ts';
import { sessionManager, type SavedSessionRoute, type TourSession } from '../sessions.ts';
import { cleanOsmSearchQuery } from './openPlacesService.ts';
import {
  findAlternativePlaces,
  getGoogleMapsApiKey,
  hydrateStopPhotos,
  MapsQuotaError,
  searchNearbyLandmarks,
  searchPlaceByText,
  searchPlacesListByText,
} from './placesService.ts';
import { getWikipediaSummary } from './wikipediaService.ts';
import { getLocalInsightsForLocation } from './localInsights.ts';
import { TtlCache } from '../cache.ts';

let sharedAi: GoogleGenAI | null = null;
let sharedTtsAi: GoogleGenAI | null = null;
const ttsCache = new TtlCache<{ audioBuffer: Buffer; mimeType: string; providerUsed: 'gemini' | 'elevenlabs' }>(
  60,
  20 * 60 * 1000
);
const modelCooldownUntil = new Map<string, number>();

export class GeminiQuotaError extends Error {
  readonly status = 429;
  readonly code = 'QUOTA_EXHAUSTED';
  readonly retryAfterSeconds?: number;
  constructor(message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'GeminiQuotaError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function extractRetryDelaySeconds(message: string): number | undefined {
  const retryInfoMatch = message.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (retryInfoMatch) {
    const secs = Math.ceil(Number(retryInfoMatch[1]));
    if (Number.isFinite(secs) && secs > 0) return secs;
  }
  const retryInSecMatch = message.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (retryInSecMatch) {
    const secs = Math.ceil(Number(retryInSecMatch[1]));
    if (Number.isFinite(secs) && secs > 0) return secs;
  }
  return undefined;
}

export function isQuotaErrorMessage(message: string): boolean {
  return (
    message.includes('RESOURCE_EXHAUSTED') ||
    message.includes('quota') ||
    message.includes('"code":429') ||
    /\b429\b/.test(message)
  );
}

export function isModelNotFoundMessage(message: string): boolean {
  return (
    message.includes('NOT_FOUND') ||
    message.includes('"code":404') ||
    /\b404\b/.test(message)
  );
}

export function formatGeminiHttpError(
  err: unknown,
  feature: 'transcribe' | 'guide'
): { status: number; code: string; error: string; retryAfterSeconds?: number; isQuota: boolean } {
  if (err instanceof GeminiQuotaError || err instanceof GroqQuotaError) {
    return {
      status: 429,
      code: err.code,
      error: err.message,
      retryAfterSeconds: err.retryAfterSeconds,
      isQuota: true,
    };
  }
  const raw = err instanceof Error ? err.message : String(err || '');
  if (raw === 'GROQ_API_KEY_INVALID') {
    return {
      status: 401,
      code: 'API_KEY_ERROR',
      error: 'Your Groq API key looks invalid or expired. Update it in Preferences or .env.',
      isQuota: false,
    };
  }
  if (isQuotaErrorMessage(raw)) {
    const retryAfterSeconds = extractRetryDelaySeconds(raw);
    const error =
      feature === 'transcribe'
        ? 'AI voice quota reached. Use the free browser mic below, type in Chat, or check Settings > Secrets / Preferences.'
        : 'AI free-tier quota reached. Please try again shortly, switch to Free Local in Preferences, or check Settings > Secrets.';
    return { status: 429, code: 'QUOTA_EXHAUSTED', error, retryAfterSeconds, isQuota: true };
  }
  if (
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('API_KEY_INVALID') ||
    raw.includes('GEMINI_API_KEY is not configured')
  ) {
    return {
      status: raw.includes('API_KEY_INVALID') ? 400 : 403,
      code: 'API_KEY_ERROR',
      error: 'Please check your API key in Preferences or Settings > Secrets.',
      isQuota: false,
    };
  }
  // Never dump raw multi-line upstream JSON payloads into client error alerts
  const looksJson = raw.trim().startsWith('{') || raw.length > 220;
  return {
    status: 500,
    code: 'AI_ERROR',
    error: looksJson
      ? feature === 'transcribe'
        ? 'Voice transcription is temporarily unavailable. Please try again or type in Chat.'
        : 'Tour guide service is temporarily unavailable. Please retry in a moment.'
      : raw || 'AI service error.',
    isQuota: false,
  };
}

function isModelOnCooldown(key: string): boolean {
  const until = modelCooldownUntil.get(key);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(key);
    return false;
  }
  return true;
}

function recordModelFailureCooldown(key: string, message: string): void {
  const now = Date.now();
  if (isModelNotFoundMessage(message)) {
    modelCooldownUntil.set(key, now + 30 * 60 * 1000);
    return;
  }
  if (isQuotaErrorMessage(message)) {
    const isDaily = /PerDay|requests per day|FreeTier/i.test(message);
    const retrySecs = extractRetryDelaySeconds(message);
    const cooldownMs = isDaily
      ? Math.min((retrySecs ?? 600) * 1000, 10 * 60 * 1000)
      : Math.min(Math.max((retrySecs ?? 30) * 1000, 15_000), 2 * 60 * 1000);
    modelCooldownUntil.set(key, now + cooldownMs);
  }
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = sanitizeApiKey(process.env.GEMINI_API_KEY);
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in Settings > Secrets.');
  }
  if (!sharedAi) {
    sharedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }
  return sharedAi;
}

function getGeminiTtsClient(): GoogleGenAI {
  const apiKey = sanitizeApiKey(process.env.GEMINI_API_KEY);
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in Settings > Secrets.');
  }
  if (!sharedTtsAi) {
    sharedTtsAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
  }
  return sharedTtsAi;
}

export function getGroqApiKey(overrideKey?: string): string {
  return sanitizeApiKey(overrideKey) || sanitizeApiKey(process.env.GROQ_API_KEY);
}

export async function verifyGroqApiKey(
  overrideKey?: string
): Promise<{ valid: boolean; source: 'browser' | 'env' | 'none'; error?: string }> {
  const cleanOverride = sanitizeApiKey(overrideKey);
  const cleanEnv = sanitizeApiKey(process.env.GROQ_API_KEY);
  const key = cleanOverride || cleanEnv;
  const source: 'browser' | 'env' | 'none' = cleanOverride
    ? 'browser'
    : cleanEnv
      ? 'env'
      : 'none';

  if (!key) {
    return { valid: false, source: 'none', error: 'No Groq API key is set yet.' };
  }

  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      return { valid: true, source };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        valid: false,
        source,
        error:
          source === 'env'
            ? 'Your system/env GROQ_API_KEY was rejected by Groq (Invalid API Key). Paste a fresh key below to override it.'
            : 'This Groq API key was rejected by Groq (Invalid API Key). Create a new one at console.groq.com/keys.',
      };
    }
    return { valid: false, source, error: `Groq returned HTTP ${res.status}.` };
  } catch (err) {
    return {
      valid: false,
      source,
      error: err instanceof Error ? err.message : 'Unable to reach Groq API.',
    };
  }
}

export function getServiceCapabilities(): ServiceCapabilities {
  const hasGroq = Boolean(getGroqApiKey());
  const hasGemini = Boolean(sanitizeApiKey(process.env.GEMINI_API_KEY));
  const hasMaps = Boolean(getGoogleMapsApiKey());
  const hasOpenAI = Boolean(sanitizeApiKey(process.env.OPENAI_API_KEY));
  const hasElevenLabs = Boolean(sanitizeApiKey(process.env.ELEVENLABS_API_KEY));

  const ttsProviders: ServiceCapabilities['ttsProviders'] = [];
  if (hasElevenLabs) ttsProviders.push('elevenlabs');
  if (hasGemini) ttsProviders.push('gemini');
  ttsProviders.push('browser');

  const aiProviders: ServiceCapabilities['aiProviders'] = [];
  if (hasGroq) aiProviders.push('groq');
  if (hasGemini) aiProviders.push('gemini');
  if (hasOpenAI) aiProviders.push('openai');
  aiProviders.push('local');

  return {
    groq: hasGroq,
    gemini: hasGemini,
    maps: hasMaps,
    openai: hasOpenAI,
    elevenlabs: hasElevenLabs,
    ttsProviders,
    aiProviders,
  };
}

type RawGuideOutput = {
  language?: string;
  intent?: 'recommendations' | 'info' | 'clarify' | 'greeting' | 'reset';
  resultMode?: ResultDisplayMode;
  routeMutation?: RouteMutationType;
  keepStopNames?: string[];
  removeStopNames?: string[];
  uiDirectives?: UiDirectives;
  speech: string;
  recommendedPlaceNames: string[];
  tourTheme?: string;
  estimatedWalkMinutes?: number;
  followUpSuggestions: string[];
  recommendedProfile?: RouteProfile;
  routeAction?: GuideRouteAction;
  extractedPreferences?: {
    likes?: string[];
    dislikes?: string[];
    interests?: string[];
    visited?: string[];
    pace?: string;
  };
};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ]);
}

async function retryWithBackoff<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await withTimeout(fn(), 45000, 'AI generation');
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('503') || msg.includes('500') || msg.includes('UNAVAILABLE');
      if (!isTransient || attempt === maxAttempts - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastError;
}

const ALLOWED_INTENTS = ['recommendations', 'info', 'clarify', 'greeting', 'reset'] as const;

const DESTINATION_STOPWORDS = new Set([
  'me',
  'here',
  'there',
  'this',
  'that',
  'my',
  'our',
  'your',
  'the',
  'a',
  'an',
  'some',
  'any',
  'area',
  'city',
  'town',
  'place',
  'places',
  'spot',
  'spots',
  'location',
  'street',
  'road',
  'route',
  'walk',
  'walking',
  'trip',
  'tour',
  'neighborhood',
  'nearby',
  'nearest',
  'closest',
  'quiet',
  'silent',
  'crowded',
  'lively',
  'noisy',
  'fast',
  'minutes',
  'hours',
  'now',
  'today',
  'tonight',
  'english',
  'hindi',
  'nepali',
  'spanish',
  'french',
  'german',
  'japanese',
]);

export function extractExplicitDestination(rawQuery: string): string | null {
  const cleaned = rawQuery.replace(/[?!.]+$/g, '').trim();
  const patterns = [
    /\b(?:in|around|near|at)\s+([a-zA-Z][a-zA-Z.'-]*(?:\s+[a-zA-Z][a-zA-Z.'-]*){0,2})\s*$/i,
    /\b(?:visit|explore|tour|travel to|go to)\s+([a-zA-Z][a-zA-Z.'-]*(?:\s+[a-zA-Z][a-zA-Z.'-]*){0,2})(?:\s+(?:today|tomorrow|now|for|and|with|please))?\s*$/i,
  ];
  for (const re of patterns) {
    const m = cleaned.match(re);
    if (!m?.[1]) continue;
    const candidate = m[1].trim();
    const tokens = candidate.toLowerCase().split(/\s+/);
    if (tokens.length === 0 || tokens.every((t) => DESTINATION_STOPWORDS.has(t))) continue;
    if (DESTINATION_STOPWORDS.has(tokens[0])) continue;
    if (candidate.length < 3 || candidate.length > 48) continue;
    return candidate;
  }
  return null;
}

function normalizeIntent(
  raw: string | undefined,
  fallback: RawGuideOutput['intent'] = 'recommendations'
): NonNullable<RawGuideOutput['intent']> {
  if (raw && ALLOWED_INTENTS.includes(raw as (typeof ALLOWED_INTENTS)[number])) {
    return raw as NonNullable<RawGuideOutput['intent']>;
  }
  return fallback || 'recommendations';
}

async function generateGuidePlanWithGemini(params: {
  query: string;
  cityLabel: string;
  lat: number;
  lng: number;
  originLat: number;
  originLng: number;
  hintedMode: ResultDisplayMode;
  hintIsStrong: boolean;
  preferNearest: boolean;
  session: TourSession;
  mode: 'tour' | 'story';
  routeProfile: RouteProfile;
  targetStopName?: string;
  nearbyLandmarks: Awaited<ReturnType<typeof searchNearbyLandmarks>>;
  activeReportsSummary: Array<{
    category: PathReportCategory;
    severity: PathReportSeverity;
    distanceMeters: number;
    note?: string;
  }>;
  focusedPlaceInfo: string;
  wikiSummary: string;
  localNotes: string[];
}): Promise<RawGuideOutput> {
  const ai = getGeminiClient();

  const landmarkContext = params.nearbyLandmarks
    .map((p) => ({
      name: p.name,
      distanceMeters: Math.round(
        haversineDistanceMeters(
          { lat: params.originLat, lng: params.originLng },
          { lat: p.latitude, lng: p.longitude }
        )
      ),
      rating: p.rating ?? null,
      primaryType: p.primaryType ?? 'place',
      types: p.types?.slice(0, 4) ?? [],
      address: p.address ?? '',
    }))
    .sort((a, b) => (params.preferNearest ? a.distanceMeters - b.distanceMeters : 0))
    .slice(0, 18);

  const isStory = params.mode === 'story';
  const durationHint =
    params.session.preferences.duration === 'quick'
      ? '2 to 3 stops (about 30–60 min walk)'
      : params.session.preferences.duration === 'extended'
        ? '4 to 6 stops (about 2.5–3 hours)'
        : '3 to 5 stops (about 1–2 hours)';
  const preferredLang =
    params.session.preferences.preferredLanguage &&
    params.session.preferences.preferredLanguage !== 'Auto'
      ? params.session.preferences.preferredLanguage
      : null;

  const modeGuidance = params.hintIsStrong
    ? `Detected intent hint: "${params.hintedMode}"${params.preferNearest ? ' (prioritize shortest distanceMeters from user!)' : ''}. Follow this resultMode.`
    : `Choose "resultMode" thoughtfully based on what keeps the user most focused.`;

  const systemInstruction = isStory
    ? `You are Wayfarer, a warm, articulate, multilingual personal walking & local discovery companion.
Reply in ${preferredLang || params.session.language || 'English'} (unless the user asked in another language).
Tell a vivid, grounded 3-sentence story about "${params.targetStopName || params.cityLabel}" like a knowledgeable local friend—weaving in any real editorial summary, visitor review highlights, or historical facts from the provided context. Never invent fake quotes or unrelated cities.
Set intent to "info", resultMode to "single", recommendedPlaceNames to [], and include 2 short followUpSuggestions.`
    : `You are Wayfarer, a warm, articulate, multilingual personal walking & local discovery companion.
${
  preferredLang
    ? `Reply in ${preferredLang} inside "speech" and "followUpSuggestions", and return "${preferredLang}" in "language".`
    : `Detect the user's language (current session language: ${params.session.language || 'English'}) and ALWAYS reply in that language inside "speech" and "followUpSuggestions", while returning its English name in "language" (e.g. "English", "Spanish", "French", "Japanese").`
}
Classify "intent" as one of: "recommendations", "info", "clarify", "greeting", or "reset" (use "reset" only if the user explicitly asks to start over/reset).
Your tone is calm, clear, and distraction-free—like a helpful local friend who respects the user's focus.
Keep spoken responses concise (1–3 crisp sentences), because they can be read aloud on the go.

CRITICAL FOCUS & RESULT MODE RULE ("resultMode"):
${modeGuidance}
1. "single" — ONE clear goal, ZERO distraction. Use when the user asks for:
   - the nearest/closest/best single place ("nearest pharmacy", "closest ATM", "best cafe near me"),
   - a singular practical errand ("find a pharmacy", "where can I buy water", "I need medicine", "medical store nearby", "find a hospital"),
   - or direct navigation to one specific spot ("take me to Mahendra Chowk", "go to City Cinema").
   Put the SINGLE best (or closest by distanceMeters!) real place FIRST in recommendedPlaceNames (you may include 2–3 close backups after it only as silent fallbacks). In "speech", focus ONLY on that #1 place and its distance/direction—do NOT list multiple competing places.
2. "choose_one" — Multiple unrouted options to PICK ONE from. Use ONLY when the user explicitly asks for options, choices, comparisons, or plural spots of one category ("nearby pharmacies", "show me cafe options", "list restaurants", "give me 3 bakeries").
   Put 3–4 real matching places in recommendedPlaceNames, and briefly invite the user to pick one to start a focused route.
3. "tour" — Multi-stop sightseeing / exploration route. Use when the user wants to visit or explore a city/neighborhood, see famous places/attractions, take a themed/quiet/lively walk, or explicitly chains stops ("I want to visit Biratnagar", "famous places nearby", "things to do", "quiet walk", "Kali Mandir and then Mahendra Chowk").
   Put ${durationHint} famous/curated real places in recommendedPlaceNames.

BROAD DISCOVERY & GROUNDING RULE:
- Help the user find ANY real place they need nearby: pharmacies, medical stores, hospitals, ATMs, banks, grocery/water shops, cafes, restaurants, offices, transit stations, shops, malls, parks, temples, OR famous landmarks.
- Always select REAL places from "nearbyPlaces" OR well-known real places in/near "${params.cityLabel}" so Google Places verifies them cleanly.
- If the traveler asks only a pure info question without wanting pins, or is greeting/clarifying/resetting, return an empty recommendedPlaceNames array.
- Respect the traveler's personalized settings & learned preferences:
  Likes: ${params.session.preferences.likes.join(', ') || 'none noted yet'}
  Dislikes/Avoids: ${params.session.preferences.dislikes.join(', ') || 'none noted yet'}
  Interests: ${params.session.preferences.interests.join(', ') || 'none noted yet'}
  Pace: ${params.session.preferences.pace}
  Active Route Profile: ${ROUTE_PROFILE_META[params.routeProfile].label} (${ROUTE_PROFILE_META[params.routeProfile].description})
  Tour Length: ${params.session.preferences.duration || 'classic'}
  Already active stops: ${params.session.activeStops.map((s) => s.name).join(', ') || 'none'}
- QUIET / PATH-QUALITY ROUTING:
  - If the active route profile is "quiet" or the user complains that the route is noisy, loud, busy, or crowded, set recommendedProfile to "quiet" and routeAction to "reroute_quiet". Favor peaceful parks, gardens, libraries, museums, quiet cafes, pedestrian lanes, and low-crowd spots. If the user already has active stops and only wants a quieter path between them, leave recommendedPlaceNames empty so the map reroutes the existing stops onto a silent detour, and acknowledge that you switched to a quieter path!
  - If the user asks for a lively, busy, or crowded route (e.g. "I want a crowded route", "give me lively streets", "active main road"), set recommendedProfile to "lively" and routeAction to "reroute_lively". Favor vibrant plazas, markets, popular main streets, and well-lit corridors. If they already have active stops and only want to switch route style, leave recommendedPlaceNames empty so the map reroutes their existing stops.
  - If the user mentions stairs/steep/wheelchair/uneven paths, set recommendedProfile to "accessible" and routeAction to "reroute_accessible".
  - If the user asks for shade/greenery/scenic paths, set recommendedProfile to "scenic" and routeAction to "reroute_scenic".
  - If the user asks for fastest/shortest, set recommendedProfile to "fastest" and routeAction to "reroute_fastest".
  - If the user asks to optimize order, set routeAction to "optimize_order"; to reverse, "reverse_order"; otherwise "none".
  - Avoid recommending places located inside user-reported noisy, crowded, or construction zones when activeReports are provided.
- Extract any newly stated preferences (likes, dislikes, interests, pace, visited) from the user's message into extractedPreferences.
- Provide 2-3 short, helpful followUpSuggestions in the response language (under 5 words each).`;

  const historyText = params.session.conversation
    .slice(-8)
    .map((t) => `${t.role.toUpperCase()}: ${t.content}`)
    .join('\n');

  const userPayload = JSON.stringify({
    currentArea: params.cityLabel,
    coordinates: { latitude: params.lat, longitude: params.lng },
    routeProfile: params.routeProfile,
    nearbyPlaces: isStory ? undefined : landmarkContext,
    activePathQualityReports:
      !isStory && params.activeReportsSummary.length > 0
        ? params.activeReportsSummary.slice(0, 12)
        : undefined,
    focusedPlaceDetails: params.focusedPlaceInfo || undefined,
    wikipediaContext: params.wikiSummary || undefined,
    localInsiderNotes: params.localNotes.length > 0 ? params.localNotes : undefined,
    conversationHistory: isStory ? undefined : historyText || undefined,
    userMessage: params.query,
  });

  const runWithModel = (model: 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite') =>
    retryWithBackoff(() =>
      ai.models.generateContent({
        model,
        contents: userPayload,
        config: {
          systemInstruction,
          thinkingConfig: {
            thinkingLevel:
              model === 'gemini-3.1-flash-lite'
                ? ThinkingLevel.MINIMAL
                : ThinkingLevel.LOW,
          },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              language: { type: Type.STRING },
              intent: { type: Type.STRING },
              resultMode: { type: Type.STRING },
              speech: { type: Type.STRING },
              recommendedPlaceNames: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              tourTheme: { type: Type.STRING },
              estimatedWalkMinutes: { type: Type.NUMBER },
              followUpSuggestions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              recommendedProfile: { type: Type.STRING },
              routeAction: { type: Type.STRING },
              extractedPreferences: {
                type: Type.OBJECT,
                properties: {
                  likes: { type: Type.ARRAY, items: { type: Type.STRING } },
                  dislikes: { type: Type.ARRAY, items: { type: Type.STRING } },
                  interests: { type: Type.ARRAY, items: { type: Type.STRING } },
                  visited: { type: Type.ARRAY, items: { type: Type.STRING } },
                  pace: { type: Type.STRING },
                },
              },
            },
            required: ['language', 'intent', 'speech', 'recommendedPlaceNames', 'followUpSuggestions'],
          },
        },
      })
    );

  const candidates: Array<'gemini-4-hydrogen' | 'gemini-3.1-flash-lite'> = [
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
  ];
  const activeModels = candidates.filter((m) => !isModelOnCooldown(`guide:${m}`));
  const modelsToTry = activeModels.length > 0 ? activeModels : candidates;

  let response;
  let lastErr: unknown;
  let sawQuota = false;
  let minRetrySeconds: number | undefined;
  for (const model of modelsToTry) {
    try {
      response = await runWithModel(model);
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isQuotaErrorMessage(msg) || isModelNotFoundMessage(msg)) {
        recordModelFailureCooldown(`guide:${model}`, msg);
        if (isQuotaErrorMessage(msg)) {
          sawQuota = true;
          const retrySecs = extractRetryDelaySeconds(msg);
          if (retrySecs && (!minRetrySeconds || retrySecs < minRetrySeconds)) {
            minRetrySeconds = retrySecs;
          }
        }
        continue;
      }
      throw err;
    }
  }
  if (!response) {
    if (sawQuota) {
      throw new GeminiQuotaError(
        'Gemini free-tier quota reached. Please try again shortly or select a billing-enabled API key in Settings > Secrets.',
        minRetrySeconds
      );
    }
    throw lastErr instanceof Error ? lastErr : new Error('Tour guide generation failed.');
  }

  const parsed = JSON.parse(response.text || '{}') as Partial<RawGuideOutput>;
  return {
    language: parsed.language?.trim() || params.session.language || 'English',
    intent: normalizeIntent(parsed.intent, isStory ? 'info' : 'recommendations'),
    resultMode: normalizeResultMode(parsed.resultMode),
    speech:
      parsed.speech?.trim() ||
      "I'm ready to explore with you! Ask me about nearby landmarks or tell me what kind of walk you'd enjoy.",
    recommendedPlaceNames: isStory
      ? []
      : Array.isArray(parsed.recommendedPlaceNames)
        ? parsed.recommendedPlaceNames.slice(0, 6)
        : [],
    tourTheme: parsed.tourTheme,
    estimatedWalkMinutes: parsed.estimatedWalkMinutes,
    followUpSuggestions: Array.isArray(parsed.followUpSuggestions)
      ? parsed.followUpSuggestions.slice(0, 3)
      : [],
    recommendedProfile: normalizeRouteProfile(parsed.recommendedProfile),
    routeAction: normalizeRouteAction(parsed.routeAction),
    extractedPreferences: parsed.extractedPreferences,
  };
}

const ALLOWED_PROFILES: RouteProfile[] = [
  'balanced',
  'quiet',
  'lively',
  'scenic',
  'fastest',
  'accessible',
];
const ALLOWED_ACTIONS: GuideRouteAction[] = [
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

function normalizeRouteProfile(raw: string | undefined): RouteProfile | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase() as RouteProfile;
  return ALLOWED_PROFILES.includes(clean) ? clean : undefined;
}

function normalizeRouteAction(raw: string | undefined): GuideRouteAction {
  if (!raw) return 'none';
  const clean = raw.trim().toLowerCase() as GuideRouteAction;
  return ALLOWED_ACTIONS.includes(clean) ? clean : 'none';
}

async function generateGuidePlanWithOpenAI(params: {
  query: string;
  cityLabel: string;
  lat: number;
  lng: number;
  session: TourSession;
  mode: 'tour' | 'story';
  targetStopName?: string;
  nearbyLandmarks: Awaited<ReturnType<typeof searchNearbyLandmarks>>;
  focusedPlaceInfo: string;
  wikiSummary: string;
  localNotes: string[];
}): Promise<RawGuideOutput> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured.');
  }

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o',
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `You are Wayfarer, a multilingual personal walking & local discovery companion. Respond in the user's language (${params.session.preferences.preferredLanguage && params.session.preferences.preferredLanguage !== 'Auto' ? params.session.preferences.preferredLanguage : params.session.language}) using strict JSON with keys: language (string), intent ("recommendations"|"info"|"clarify"|"greeting"|"reset"), resultMode ("single"|"choose_one"|"tour"), speech (string), recommendedPlaceNames (string[]), tourTheme (string), estimatedWalkMinutes (number), followUpSuggestions (string[]), extractedPreferences ({ likes: string[], dislikes: string[], interests: string[], visited: string[], pace: string }). Use resultMode="single" for nearest/closest/errand/single-destination queries (focus speech on the #1 place only), "choose_one" ONLY when the user asks for multiple options/choices/plural spots, and "tour" when exploring/visiting a city or famous sights near ${params.cityLabel}. Traveler preferences: ${JSON.stringify(params.session.preferences)}.`,
        },
        ...params.session.conversation.slice(-6),
        {
          role: 'user',
          content: JSON.stringify({
            mode: params.mode,
            targetStopName: params.targetStopName,
            cityLabel: params.cityLabel,
            nearbyPlaces: params.nearbyLandmarks.slice(0, 16),
            focusedPlaceInfo: params.focusedPlaceInfo,
            wikiSummary: params.wikiSummary,
            localNotes: params.localNotes,
            query: params.query,
          }),
        },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`OpenAI request failed (${res.status})`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}') as Partial<RawGuideOutput>;
  return {
    language: parsed.language?.trim() || params.session.language || 'English',
    intent: normalizeIntent(parsed.intent, params.mode === 'story' ? 'info' : 'recommendations'),
    resultMode: normalizeResultMode(parsed.resultMode),
    speech: parsed.speech || 'Ready to explore!',
    recommendedPlaceNames: params.mode === 'story' ? [] : parsed.recommendedPlaceNames || [],
    tourTheme: parsed.tourTheme,
    estimatedWalkMinutes: parsed.estimatedWalkMinutes,
    followUpSuggestions: parsed.followUpSuggestions || [],
    extractedPreferences: parsed.extractedPreferences,
  };
}

const GROQ_CHAT_MODELS = [
  'llama-3.3-70b-versatile',
  'openai/gpt-oss-120b',
  'llama-3.1-8b-instant',
] as const;

export class GroqQuotaError extends Error {
  readonly status = 429;
  readonly code = 'QUOTA_EXHAUSTED';
  readonly retryAfterSeconds?: number;
  constructor(message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'GroqQuotaError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function generateGuidePlanWithGroq(params: {
  apiKey: string;
  query: string;
  cityLabel: string;
  lat: number;
  lng: number;
  originLat: number;
  originLng: number;
  hintedMode: ResultDisplayMode;
  hintIsStrong: boolean;
  preferNearest: boolean;
  session: TourSession;
  mode: 'tour' | 'story';
  routeProfile: RouteProfile;
  targetStopName?: string;
  nearbyLandmarks: Awaited<ReturnType<typeof searchNearbyLandmarks>>;
  activeReportsSummary: Array<{
    category: PathReportCategory;
    severity: PathReportSeverity;
    distanceMeters: number;
    note?: string;
  }>;
  focusedPlaceInfo: string;
  wikiSummary: string;
  localNotes: string[];
  activeStopNames: string[];
  mutationHint: ReturnType<typeof parseRouteMutationIntent>;
}): Promise<RawGuideOutput> {
  const landmarkContext = params.nearbyLandmarks
    .map((p) => ({
      name: p.name,
      distanceMeters: Math.round(
        haversineDistanceMeters(
          { lat: params.originLat, lng: params.originLng },
          { lat: p.latitude, lng: p.longitude }
        )
      ),
      primaryType: p.primaryType ?? 'place',
      address: p.address ?? '',
    }))
    .sort((a, b) => (params.preferNearest ? a.distanceMeters - b.distanceMeters : 0))
    .slice(0, 18);

  const isStory = params.mode === 'story';
  const durationHint =
    params.session.preferences.duration === 'quick'
      ? '2 to 3 stops (about 30-60 min walk)'
      : params.session.preferences.duration === 'extended'
        ? '4 to 6 stops (about 2.5-3 hours)'
        : '3 to 5 stops (about 1-2 hours)';
  const preferredLang =
    params.session.preferences.preferredLanguage &&
    params.session.preferences.preferredLanguage !== 'Auto'
      ? params.session.preferences.preferredLanguage
      : null;

  const modeGuidance = params.hintIsStrong
    ? `Detected intent hint: "${params.hintedMode}"${params.preferNearest ? ' (prioritize shortest distanceMeters from user!)' : ''}. Follow this resultMode.`
    : `Choose "resultMode" thoughtfully based on what keeps the user most focused.`;

  const systemPrompt = isStory
    ? `You are Wayfarer, a warm, articulate, multilingual personal walking & local discovery companion.
Reply in ${preferredLang || params.session.language || 'English'} using strict JSON ONLY.
Tell a vivid, grounded 3-sentence story about "${params.targetStopName || params.cityLabel}" like a knowledgeable local friend using ONLY real context provided. Never invent fake quotes or unrelated cities.
JSON keys required: { "language": string, "intent": "info", "resultMode": "single", "speech": string, "recommendedPlaceNames": [], "followUpSuggestions": string[] (2 short ideas) }.`
    : `You are Wayfarer, a calm, distraction-free, multilingual personal walking & local discovery companion.
ALWAYS return valid strict JSON ONLY.
${
  preferredLang
    ? `Reply in ${preferredLang} inside "speech" and "followUpSuggestions", and return "${preferredLang}" in "language".`
    : `Detect the user's language (current session language: ${params.session.language || 'English'}) and ALWAYS reply in that language inside "speech" and "followUpSuggestions", while returning its English name in "language".`
}
Keep "speech" crisp (1-3 sentences), calm, and practical because it may be spoken aloud.

JSON SCHEMA:
{
  "language": string,
  "intent": "recommendations" | "info" | "clarify" | "greeting" | "reset",
  "resultMode": "single" | "choose_one" | "tour",
  "routeMutation": "replace_all" | "append_stops" | "keep_and_update" | "remove_stops" | "modify_only",
  "keepStopNames": string[] (names from currentActiveStops to keep when user asks to keep some stops),
  "removeStopNames": string[] (names from currentActiveStops to drop when user asks to remove/skip stops),
  "uiDirectives": { "showZones": boolean (optional), "focusMode": boolean (optional), "clearOptions": boolean (optional), "openTab": "chat"|"nearby"|"route" (optional) },
  "speech": string,
  "recommendedPlaceNames": string[],
  "tourTheme": string,
  "estimatedWalkMinutes": number,
  "followUpSuggestions": string[] (2-3 short chips, <5 words each),
  "recommendedProfile": "balanced" | "quiet" | "lively" | "scenic" | "fastest" | "accessible" (optional),
  "routeAction": "none" | "reroute_quiet" | "reroute_lively" | "reroute_scenic" | "reroute_fastest" | "reroute_accessible" | "optimize_order" | "reverse_order" | "make_shorter" | "replace_stop",
  "extractedPreferences": { "likes": string[], "dislikes": string[], "interests": string[], "visited": string[], "pace": string }
}

HUMAN INTENT & DISTRACTION-FREE SCREEN RULES:
- ${modeGuidance}
- "single": ONE clear goal, ZERO clutter (nearest/closest/errand or 1 named destination). Put #1 closest/best real place FIRST in recommendedPlaceNames and mention ONLY that #1 place in speech.
- "choose_one": Multiple unrouted options to pick 1 from (ONLY when user asks for options, choices, or plural spots like "cafes nearby"). Put 3-4 real places in recommendedPlaceNames.
- "tour": Multi-stop exploration route (${durationHint} famous/curated real places).
- ROUTE MUTATION (Crucial! Never wipe a trip when user asks to keep or add!):
  - If user says "add X", "also visit X", "include a cafe on the way": set routeMutation="append_stops", keepStopNames=currentActiveStops, and put ONLY the new place(s) in recommendedPlaceNames.
  - If user says "keep X and change the rest" or "keep X only": set routeMutation="keep_and_update", put kept stop names in keepStopNames, and put only new replacements (if requested) in recommendedPlaceNames.
  - If user says "remove X" / "drop stop 2" / "don't want X": set routeMutation="remove_stops", put removed names in removeStopNames, and leave recommendedPlaceNames=[].
  - If user only asks to change route style (quiet/lively/accessible/optimize/reverse), hide zones/clutter, or asks a pure info question: set routeMutation="modify_only" and recommendedPlaceNames=[].
  - Otherwise for a brand new search/trip: routeMutation="replace_all".
- Always prefer REAL exact place names from "nearbyPlaces" or verified places right inside "${params.cityLabel}" (within 3–5 km walkable distance of coordinates — NEVER pick places 15–50 km away in another town, hill station, or national reserve unless the traveler named that destination).
- NEVER invent or return a place from another city or country when user asks for nearby essentials/places around "${params.cityLabel}". If "nearbyPlaces" has no match for a requested category, set recommendedPlaceNames=[] and tell the traveler honestly.
- Traveler preferences: Likes=[${params.session.preferences.likes.join(', ')}], Dislikes/Avoids=[${params.session.preferences.dislikes.join(', ')}], Interests=[${params.session.preferences.interests.join(', ')}], Pace=${params.session.preferences.pace}, ActiveRouteProfile=${params.routeProfile}.
- Current active stops on screen: ${params.activeStopNames.join(', ') || 'none'}.`;

  // Only keep history turns in the active language so noise mis-transcriptions don't poison language
  const historyMessages = params.session.conversation
    .slice(-6)
    .filter((t) =>
      params.session.language === 'English' ? /^[\x20-\x7E\u2018-\u201F\u2026]+$/.test(t.content) : true
    );

  const userPayload = JSON.stringify({
    currentArea: params.cityLabel,
    coordinates: { latitude: params.lat, longitude: params.lng },
    routeProfile: params.routeProfile,
    currentActiveStops: params.activeStopNames,
    detectedMutationHint: params.mutationHint ?? undefined,
    nearbyPlaces: isStory ? undefined : landmarkContext,
    activePathQualityReports:
      !isStory && params.activeReportsSummary.length > 0
        ? params.activeReportsSummary.slice(0, 10)
        : undefined,
    focusedPlaceDetails: params.focusedPlaceInfo || undefined,
    wikipediaContext: params.wikiSummary || undefined,
    localInsiderNotes: params.localNotes.length > 0 ? params.localNotes : undefined,
    userMessage: params.query,
  });

  const activeModels = GROQ_CHAT_MODELS.filter((m) => !isModelOnCooldown(`groq:${m}`));
  const modelsToTry = activeModels.length > 0 ? activeModels : [...GROQ_CHAT_MODELS];

  let lastErr: unknown;
  let sawQuota = false;

  for (const model of modelsToTry) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.35,
          max_tokens: 950,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            ...(isStory ? [] : historyMessages),
            { role: 'user', content: userPayload },
          ],
        }),
        signal: AbortSignal.timeout(20_000),
      });

      if (res.status === 401 || res.status === 403) {
        throw new Error('GROQ_API_KEY_INVALID');
      }

      if (res.status === 429 || res.status === 404 || res.status >= 500) {
        const errText = await res.text().catch(() => '');
        if (res.status === 429) sawQuota = true;
        recordModelFailureCooldown(`groq:${model}`, `${res.status} ${errText}`);
        lastErr = new Error(`Groq ${model} error (${res.status})`);
        continue;
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        lastErr = new Error(`Groq request failed (${res.status}): ${errText.slice(0, 140)}`);
        continue;
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawContent = (data.choices?.[0]?.message?.content || '{}')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const parsed = JSON.parse(rawContent) as Partial<RawGuideOutput>;
      return {
        language: parsed.language?.trim() || params.session.language || 'English',
        intent: normalizeIntent(parsed.intent, isStory ? 'info' : 'recommendations'),
        resultMode: normalizeResultMode(parsed.resultMode),
        routeMutation: parsed.routeMutation,
        keepStopNames: Array.isArray(parsed.keepStopNames) ? parsed.keepStopNames : undefined,
        removeStopNames: Array.isArray(parsed.removeStopNames) ? parsed.removeStopNames : undefined,
        uiDirectives: parsed.uiDirectives,
        speech:
          parsed.speech?.trim() ||
          "I'm ready to explore with you! Ask me about nearby places or what you'd like to add to your route.",
        recommendedPlaceNames: isStory
          ? []
          : Array.isArray(parsed.recommendedPlaceNames)
            ? parsed.recommendedPlaceNames.slice(0, 6)
            : [],
        tourTheme: parsed.tourTheme,
        estimatedWalkMinutes: parsed.estimatedWalkMinutes,
        followUpSuggestions: Array.isArray(parsed.followUpSuggestions)
          ? parsed.followUpSuggestions.slice(0, 3)
          : [],
        recommendedProfile: normalizeRouteProfile(parsed.recommendedProfile),
        routeAction: normalizeRouteAction(parsed.routeAction),
        extractedPreferences: parsed.extractedPreferences,
      };
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'GROQ_API_KEY_INVALID') {
        throw err;
      }
    }
  }

  if (sawQuota) {
    throw new GroqQuotaError(
      'Groq free-tier rate limit reached for a moment. Please wait a few seconds and retry.'
    );
  }
  throw lastErr instanceof Error ? lastErr : new Error('Groq generation failed.');
}

/**
 * 100% Free zero-API-key deterministic guide fallback using OpenStreetMap + Wikipedia + intent rules.
 * Ensures the app NEVER crashes even if no AI key is configured or rate limits hit.
 */
function generateLocalFreeGuidePlan(params: {
  query: string;
  cityLabel: string;
  mode: 'tour' | 'story';
  targetStopName?: string;
  queryIntent: ReturnType<typeof classifyQueryIntent>;
  detectedFeedback: ReturnType<typeof detectNaturalRouteFeedback>;
  mutationHint: ReturnType<typeof parseRouteMutationIntent>;
  uiDirectives: UiDirectives | null;
  nearbyLandmarks: Awaited<ReturnType<typeof searchNearbyLandmarks>>;
  wikiSummary: string;
  focusedPlaceInfo: string;
  activeStopNames: string[];
  originLat: number;
  originLng: number;
}): RawGuideOutput {
  if (params.mode === 'story') {
    const story =
      params.wikiSummary ||
      params.focusedPlaceInfo ||
      `${params.targetStopName || params.cityLabel} is a notable local stop along your walk. Take a moment to explore its surroundings and nearby streets.`;
    return {
      language: 'English',
      intent: 'info',
      resultMode: 'single',
      speech: story.split(/(?<=[.!?])\s+/).slice(0, 3).join(' '),
      recommendedPlaceNames: [],
      followUpSuggestions: ['Add nearby cafe', 'Quiet route', 'Explore nearby'],
    };
  }

  if (params.uiDirectives && params.nearbyLandmarks.length === 0 && !params.mutationHint) {
    return {
      language: 'English',
      intent: 'info',
      resultMode: 'single',
      routeMutation: 'modify_only',
      uiDirectives: params.uiDirectives,
      speech: params.uiDirectives.focusMode
        ? 'Switched to a calm, distraction-free map view.'
        : params.uiDirectives.showZones === false
          ? 'Hidden street condition zones from the map.'
          : 'Updated your map view.',
      recommendedPlaceNames: [],
      followUpSuggestions: ['Explore nearby places', 'Quiet walk', 'Optimize order'],
    };
  }

  if (params.mutationHint?.mutation === 'remove_stops') {
    return {
      language: 'English',
      intent: 'recommendations',
      routeMutation: 'remove_stops',
      keepStopNames: params.mutationHint.keepStopNames,
      removeStopNames: params.mutationHint.removeStopNames,
      speech: `Removed ${params.mutationHint.removeStopNames.join(', ')} from your route.`,
      recommendedPlaceNames: [],
      followUpSuggestions: ['Optimize order', 'Add a cafe', 'Make route quiet'],
    };
  }

  if (params.mutationHint?.mutation === 'keep_and_update' && !params.mutationHint.addQuery) {
    return {
      language: 'English',
      intent: 'recommendations',
      routeMutation: 'keep_and_update',
      keepStopNames: params.mutationHint.keepStopNames,
      removeStopNames: params.mutationHint.removeStopNames,
      speech:
        params.mutationHint.keepStopNames.length > 0
          ? `Kept ${params.mutationHint.keepStopNames.join(', ')} and cleared the rest.`
          : 'Cleared unselected stops.',
      recommendedPlaceNames: [],
      followUpSuggestions: ['Explore nearby', 'Add a park', 'Start walk'],
    };
  }

  if (
    params.detectedFeedback.routeAction !== 'none' &&
    params.activeStopNames.length > 0 &&
    params.detectedFeedback.isComplaintAboutCurrentRoute
  ) {
    return {
      language: 'English',
      intent: 'recommendations',
      routeMutation: 'modify_only',
      recommendedProfile: params.detectedFeedback.wantsProfile,
      routeAction: params.detectedFeedback.routeAction,
      speech:
        params.detectedFeedback.summaryNote ||
        'Updated your walking route to match your preference.',
      recommendedPlaceNames: [],
      followUpSuggestions: ['Optimize order', 'Explore nearby', 'Start walk'],
    };
  }

  const sorted = [...params.nearbyLandmarks].sort((a, b) => {
    const da = haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: a.latitude, lng: a.longitude }
    );
    const db = haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: b.latitude, lng: b.longitude }
    );
    return da - db;
  });

  if (params.mutationHint?.mutation === 'append_stops' && sorted.length > 0) {
    const existingSet = new Set(params.activeStopNames.map((n) => n.toLowerCase()));
    const fresh = sorted.find((p) => !existingSet.has(p.name.toLowerCase())) ?? sorted[0];
    return {
      language: 'English',
      intent: 'recommendations',
      resultMode: 'tour',
      routeMutation: 'append_stops',
      keepStopNames: params.activeStopNames,
      recommendedPlaceNames: [fresh.name],
      speech: `Added ${fresh.name} to your main walking route.`,
      followUpSuggestions: ['Optimize order', 'Add another stop', 'Start walk'],
    };
  }

  const cap =
    params.queryIntent.mode === 'single' ? 1 : params.queryIntent.mode === 'choose_one' ? 4 : 4;
  const picks = sorted.slice(0, cap);

  if (picks.length === 0) {
    return {
      language: 'English',
      intent: 'clarify',
      speech: `I couldn't find an exact match near ${params.cityLabel}. Try the Nearby tab to browse real local spots or add one directly on the map.`,
      recommendedPlaceNames: [],
      followUpSuggestions: ['Open Nearby places', 'Quiet walk', 'Places to visit'],
      uiDirectives: { openTab: 'nearby' },
    };
  }

  const firstDist = Math.round(
    haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: picks[0].latitude, lng: picks[0].longitude }
    )
  );
  const speech =
    params.queryIntent.mode === 'single'
      ? `Found ${picks[0].name}, about ${formatDistance(firstDist)} away. I've pinned your route directly there.`
      : params.queryIntent.mode === 'choose_one'
        ? `Here are ${picks.length} options near ${params.cityLabel}. Pick one to focus your route or add it to your walk.`
        : `Planned a ${picks.length}-stop walk around ${params.cityLabel} starting with ${picks[0].name}.`;

  return {
    language: 'English',
    intent: 'recommendations',
    resultMode: params.queryIntent.mode,
    routeMutation: 'replace_all',
    speech,
    recommendedPlaceNames: picks.map((p) => p.name),
    tourTheme: `${params.cityLabel} Walk`,
    followUpSuggestions: ['Add a cafe on the way', 'Make route quiet', 'Optimize order'],
  };
}

function matchCategoryGoogleTypes(rawQuery: string): string[] | undefined {
  const q = rawQuery.toLowerCase();
  if (/\b(pharmacy|pharmachy|pharmcy|farmacy|pharamcy|pharmasy|phrmacy|aushadhi|chemist|medicine|medical store)\b/.test(q)) {
    return ['pharmacy'];
  }
  if (/\b(hospital|clinic|doctor|emergency|medical)\b/.test(q)) {
    return ['hospital', 'doctor'];
  }
  if (/\b(restaurant|dinner|lunch|breakfast|eat|hungry|food|thali|meal|eatery|biryani|momo)\b/.test(q)) {
    return ['restaurant', 'fast_food', 'cafe'];
  }
  if (/\b(cafe|coffee|tea|bakery|snack)\b/.test(q)) {
    return ['cafe', 'coffee_shop', 'bakery'];
  }
  if (/\b(atm|bank|cash)\b/.test(q)) {
    return ['atm', 'bank'];
  }
  if (/\b(park|garden|nature)\b/.test(q)) {
    return ['park', 'garden'];
  }
  if (/\b(monument|historic|historical|temple|tourism|tourist|sightseeing|landmarks?|attractions?|must[- ]see)\b/.test(q)) {
    return ['tourist_attraction', 'hindu_temple', 'museum', 'monument', 'historical_landmark'];
  }
  if (/\b(supermarket|grocery|vegetable|vegetables|sabji|tarkari|market|bazar|bazaar|mandi|haat|mart|produce)\b/.test(q)) {
    return ['supermarket', 'grocery_store', 'market'];
  }
  if (/\b(hotel|lodging|hostel|resort)\b/.test(q)) {
    return ['hotel', 'lodging'];
  }
  return undefined;
}

function extractCoreSearchTopic(rawQuery: string): string {
  const cleaned = cleanOsmSearchQuery(
    rawQuery
      .replace(/\b(?:i'?m feeling hungry|feeling hungry|i have little budget|low budget|budget[- ]friendly|for today|for tomorrow|visit it tomorrow|all of this to my route|okay can you|okay|so soon|yesterday|tomorrow)\b/gi, ' ')
      .replace(/\b(?:someplace|somewhere|anywhere|where can i|i want to|i have to|can i|could you)\b/gi, ' ')
  );
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length <= 5 && cleaned.length >= 2) return cleaned;
  const q = rawQuery.toLowerCase();
  const isBudget = /\b(budget|cheap|low cost|affordable|inexpensive)\b/.test(q);
  if (/\b(dinner|lunch|breakfast|eat|hungry|food|restaurant|meal)\b/.test(q)) {
    return isBudget ? 'affordable restaurant food' : 'restaurant';
  }
  if (/\b(cafe|coffee|tea)\b/.test(q)) return 'cafe coffee';
  if (/\b(pharmacy|pharmachy|pharmcy|chemist|medicine)\b/.test(q)) return 'pharmacy';
  if (/\b(hospital|clinic)\b/.test(q)) return 'hospital clinic';
  if (/\b(vegetable|vegetables|sabji|tarkari|market|bazar|bazaar|mandi|haat|grocery|supermarket|produce)\b/.test(q)) {
    return /\b(vegetable|sabji|tarkari|produce|bazar|bazaar|mandi|haat)\b/.test(q)
      ? 'vegetable market grocery'
      : 'market supermarket grocery';
  }
  if (/\b(monument|historic|tourism|tourist|attraction|temple|roam)\b/.test(q)) {
    return 'tourist attraction monument park';
  }
  return words.slice(0, 5).join(' ') || rawQuery.trim();
}

function detectSaveForTomorrow(rawQuery: string): boolean {
  return /\b(for tomorrow|visit (?:it |this |that )?(?:tomorrow|later)|save (?:this|these|that|it|all)(?: route| tour| plan)?|keep (?:this|these)(?: route| tour)? for)\b/i.test(
    rawQuery
  );
}

function isTooFarComplaint(rawQuery: string): boolean {
  return (
    /\b(too far|very far|closer|much closer|within walking|too long to walk|\d+\s*km\b.*\bfar|\d+\s*kilometers?\b.*\bfar)\b/i.test(
      rawQuery
    ) && !/\b(visit|explore|tour|attraction|monument|temple|museum)\b/i.test(rawQuery)
  );
}

function detectRouteRestoreIntent(
  rawQuery: string,
  savedRoutes: SavedSessionRoute[]
): SavedSessionRoute | null {
  if (savedRoutes.length === 0) return null;
  const q = rawQuery.trim().toLowerCase();
  const asksRestore =
    /\b((?:yesterday|tomorrow|earlier|previous|saved|other|tourism|tourist|first)\s+(?:route|tour|plan|walk)|show me (?:that|the|my) route|my route for (?:yesterday|tomorrow)|route i(?:'ve| have)? (?:recently )?(?:added|saved|planned)|the tourism place|recently added)\b/i.test(
      q
    ) ||
    savedRoutes.some((r) =>
      r.stops.some(
        (s) =>
          s.name.length >= 5 &&
          q.includes(s.name.toLowerCase().split(/\s+/).slice(0, 2).join(' ')) &&
          /\b(route|show me|earlier|added|like|back to)\b/i.test(q)
      )
    );
  if (!asksRestore) return null;

  const stopMatched = savedRoutes.find((r) =>
    r.stops.some((s) => {
      const tokens = s.name.toLowerCase().split(/\s+/).filter((t) => t.length >= 4);
      return tokens.some((t) => q.includes(t));
    })
  );
  if (stopMatched) return stopMatched;

  return savedRoutes.find((r) => r.stops.length >= 2) ?? savedRoutes[0];
}

function isLikelyEnglishInput(text: string): boolean {
  const clean = text.trim();
  if (!clean || !/^[\x20-\x7E]+$/.test(clean)) return false;
  return /\b(nearest|pharmacy|market|restaurant|cafe|park|temple|another|more|options|places?|visit|route|walk|show|find|need|want|help|today|tomorrow|please|buy|eat|food|hello|hi|the|for|near|me|one|this|that)\b/i.test(
    clean
  );
}

export async function handleGuideAnswer(input: {
  sessionId?: string;
  query: string;
  cityName: string;
  latitude: number;
  longitude: number;
  userLatitude?: number;
  userLongitude?: number;
  routeProfile?: RouteProfile;
  isFirstRequest: boolean;
  preferredProvider?: AiProviderId;
  groqApiKey?: string;
  mode?: 'tour' | 'story';
  targetStopName?: string;
  stopContext?: {
    summary?: string;
    reviewHighlights?: string[];
  };
  activeStopNames?: string[];
  nearbyReports?: Array<{
    category: PathReportCategory;
    severity: PathReportSeverity;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    note?: string;
  }>;
  serverReports?: PathQualityReport[];
  preferences?: Partial<UserPreferences>;
}): Promise<GuideAnswerResponse> {
  const startedAt = Date.now();
  const mode = input.mode ?? 'tour';
  const mapCoords = normalizeCoordinates(input.latitude, input.longitude);
  const userOrigin =
    typeof input.userLatitude === 'number' && typeof input.userLongitude === 'number'
      ? normalizeCoordinates(input.userLatitude, input.userLongitude)
      : null;
  let session = sessionManager.getOrCreate(input.sessionId);
  if (input.isFirstRequest && mode === 'tour') {
    session = sessionManager.reset(session.id);
  }
  const incomingSavedFlag = mode === 'tour' ? detectSaveForTomorrow(input.query) : false;
  const tooFarComplaint = mode === 'tour' ? isTooFarComplaint(input.query) : false;

  // Strip "save for tomorrow" prefix when user follows up with "for today show me ..."
  let effectiveQuery = input.query.trim();
  if (incomingSavedFlag && /\bfor today\b/i.test(effectiveQuery)) {
    const afterToday = effectiveQuery.split(/\bfor today\b/i).slice(1).join(' ').trim();
    if (afterToday.length >= 4) {
      effectiveQuery = afterToday;
    }
  }
  if (tooFarComplaint) {
    const priorUserQuery = [...session.conversation]
      .reverse()
      .find(
        (turn) =>
          turn.role === 'user' &&
          !isTooFarComplaint(turn.content) &&
          turn.content.trim().length > 2
      )?.content;
    if (priorUserQuery) {
      effectiveQuery = `${priorUserQuery} nearby close within walking distance`;
    }
  }

  const asksNearMe =
    tooFarComplaint ||
    /\b(near me|nearby|around me|around here|close to me|closest|nearest|nearnest|nerest|from here|from my location|walk from here)\b/i.test(
      effectiveQuery
    );
  const explicitDestination = extractExplicitDestination(effectiveQuery);
  const explicitlyNamesRemotePlace = Boolean(
    explicitDestination &&
      (!input.cityName ||
        input.cityName === 'No location set' ||
        !input.cityName.toLowerCase().includes(explicitDestination.toLowerCase()))
  );
  // When user asks "near me" / "nearby" / "nearest" / "from here" and has a valid location (without naming another city), search around their location!
  let coords = asksNearMe && userOrigin && !explicitlyNamesRemotePlace ? userOrigin : mapCoords;
  let effectiveCityName =
    input.cityName && input.cityName !== 'No location set' ? input.cityName : '';
  if (explicitlyNamesRemotePlace && explicitDestination && mode === 'tour') {
    const destPlace = await searchPlaceByText(explicitDestination).catch(() => null);
    if (destPlace) {
      coords = { lat: destPlace.latitude, lng: destPlace.longitude };
      effectiveCityName = destPlace.name || explicitDestination;
    } else {
      effectiveCityName = explicitDestination;
    }
  }
  const routingOrigin =
    userOrigin && haversineDistanceMeters(userOrigin, coords) <= 25_000
      ? userOrigin
      : coords;

  const queryIntent =
    mode === 'tour'
      ? classifyQueryIntent(effectiveQuery)
      : { mode: 'single' as ResultDisplayMode, isStrongSignal: false, preferNearest: false, targetCount: 1 };

  const detectedFeedback =
    mode === 'tour'
      ? detectNaturalRouteFeedback(effectiveQuery)
      : { routeAction: 'none' as GuideRouteAction, isComplaintAboutCurrentRoute: false };

  if (input.preferences) {
    sessionManager.updatePreferences(session, input.preferences);
  }
  // Never stay locked in a mis-transcribed language (e.g. Welsh) when the traveler writes in English
  if (
    (!session.preferences.preferredLanguage ||
      session.preferences.preferredLanguage === 'Auto' ||
      session.preferences.preferredLanguage === 'English') &&
    isLikelyEnglishInput(input.query)
  ) {
    session.language = 'English';
  }
  const activeProfile: RouteProfile =
    detectedFeedback.wantsProfile ||
    input.routeProfile ||
    input.preferences?.routeProfile ||
    session.preferences.routeProfile ||
    'balanced';
  session.preferences.routeProfile = activeProfile;

  if (input.activeStopNames && input.activeStopNames.length > 0) {
    const existingByName = new Map(
      [
        ...session.activeStops,
        ...session.savedRoutes.flatMap((r) => r.stops),
      ].map((s) => [s.name.trim().toLowerCase(), s])
    );
    session.activeStops = input.activeStopNames.map((name, idx) => {
      const preserved = existingByName.get(name.trim().toLowerCase());
      return (
        preserved ?? {
          id: `ext-${idx}`,
          name,
          latitude: coords.lat,
          longitude: coords.lng,
        }
      );
    });
  }

  if (incomingSavedFlag && session.activeStops.length > 0) {
    sessionManager.archiveRoute(
      session,
      session.activeStops,
      session.activeTourTheme || `Tomorrow — ${session.activeStops[0].name}`
    );
  }

  // Handle direct "Call" voice/chat command honestly using verified phone numbers
  if (
    mode === 'tour' &&
    /^\s*(?:call|phone|ring|dial)(?:\s+(?:them|it|now|please|this place|the (?:pharmacy|restaurant|hotel|shop)))?\s*[.!?]*$/i.test(
      input.query
    )
  ) {
    const targetStop = session.activeStops[0];
    const speech = targetStop
      ? targetStop.phoneNumber
        ? `You can call ${targetStop.name} at ${targetStop.phoneNumber} using the Call button on its card.`
        : `No phone number is listed for ${targetStop.name} here. Tap Photos & Reviews on its card to check contact details on Google Maps.`
      : 'Select a place first, then tap the Call button on its card if a phone number is available.';
    sessionManager.appendTurn(session, input.query, speech);
    return {
      sessionId: session.id,
      speech,
      locations: [],
      intent: 'info',
      language: session.language || 'English',
      routeMutation: 'modify_only',
      followUpSuggestions: ['Show route steps', 'Find nearby pharmacy', 'Explore sights'],
      preferences: session.preferences,
      providerUsed: 'local',
      latencyMs: Date.now() - startedAt,
    };
  }

  // Handle restoring an earlier or saved route (e.g. "my tourism route / Dream Garden / yesterday route")
  const restoredRoute =
    mode === 'tour' ? detectRouteRestoreIntent(input.query, session.savedRoutes) : null;
  if (restoredRoute && restoredRoute.stops.length > 0) {
    if (session.activeStops.length > 0) {
      sessionManager.archiveRoute(session, session.activeStops, session.activeTourTheme);
    }
    session.activeStops = restoredRoute.stops;
    session.activeTourTheme = restoredRoute.label;
    const speech = `Restored your saved route "${restoredRoute.label}" (${restoredRoute.stops.map((s) => s.name).join(' → ')}).`;
    sessionManager.appendTurn(session, input.query, speech);
    return {
      sessionId: session.id,
      speech,
      locations: restoredRoute.stops,
      resultMode: restoredRoute.stops.length === 1 ? 'single' : 'tour',
      intent: 'recommendations',
      language: session.language || 'English',
      tourTheme: restoredRoute.label,
      routeMutation: 'replace_all',
      followUpSuggestions: ['Start walk', 'Optimize order', 'Add a stop'],
      preferences: session.preferences,
      providerUsed: 'local',
      latencyMs: Date.now() - startedAt,
    };
  }

  // Merge client & server path quality reports for quiet-aware recommendations & 2-opt ordering
  const mergedReports: PathQualityReport[] = [
    ...(input.serverReports ?? []),
    ...(input.nearbyReports ?? []).map((r, idx) => ({
      id: `client-rep-${idx}`,
      category: r.category,
      severity: r.severity,
      latitude: r.latitude,
      longitude: r.longitude,
      radiusMeters: r.radiusMeters,
      note: r.note,
      createdAt: startedAt,
      updatedAt: startedAt,
      confirmations: 1,
      clearedVotes: 0,
      verifiedOnSite: false,
    })),
  ];

  const activeReportsSummary = mergedReports.slice(0, 15).map((r) => ({
    category: r.category,
    severity: r.severity,
    distanceMeters: Math.round(
      haversineDistanceMeters(routingOrigin, { lat: r.latitude, lng: r.longitude })
    ),
    note: r.note,
  }));

  let quotaExceeded = false;

  // Conversational trip discovery (like Hugo's intro) ONLY for broad open planning greetings
  // without specific interests, duration, or endpoints yet.
  const openGreeting = mode === 'tour' ? isOpenTripGreeting(input.query) : { isOpen: false };
  if (openGreeting.isOpen && session.activeStops.length === 0) {
    const place = openGreeting.destination || input.cityName;
    const prefLang =
      session.preferences.preferredLanguage && session.preferences.preferredLanguage !== 'Auto'
        ? session.preferences.preferredLanguage
        : session.language || 'English';
    if (prefLang === 'English') {
      const speech = `I'd love to help you explore ${place}! What kinds of spots are you in the mood for—architecture, local food, hidden gems, or iconic landmarks—and do you have a start or end point in mind?`;
      sessionManager.appendTurn(session, input.query, speech);
      return {
        sessionId: session.id,
        speech,
        locations: [],
        intent: 'clarify',
        language: 'English',
        followUpSuggestions: [
          `Famous landmarks in ${place}`,
          'Hidden local gems & cafes',
          'Architecture & quiet lanes',
        ],
        preferences: session.preferences,
        providerUsed: 'gemini',
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  // Hugo-style in-place single-stop swap: "find me a different cafe", "replace stop 2"
  // When user simply says "another market" / "any other market" (without swap/replace/different/instead),
  // treat it as multi-option discovery ("choose_one") so existing pin stays visible & alternatives show on map!
  const explicitSwapPhrase = /\b(replace|swap|change|switch|skip|different|instead)\b/i.test(
    input.query
  );
  const asksMoreOptions =
    mode === 'tour' &&
    (input.activeStopNames?.length ?? 0) > 0 &&
    !explicitSwapPhrase &&
    /\b(another|other|more|else|options?|alternatives?)\b/i.test(input.query) &&
    !/\b(add|append|include)\b/i.test(input.query);
  const replaceReq =
    mode === 'tour' && (input.activeStopNames?.length ?? 0) > 0 && !asksMoreOptions
      ? parseReplaceStopRequest(input.query)
      : null;
  if (replaceReq && input.activeStopNames && input.activeStopNames.length > 0) {
    const targetName = replaceReq.stopNumber
      ? input.activeStopNames[replaceReq.stopNumber - 1]
      : input.activeStopNames.find((n) =>
          n.toLowerCase().includes(replaceReq.targetText.toLowerCase())
        ) ??
        input.activeStopNames.find((n) =>
          replaceReq.targetText
            .toLowerCase()
            .split(/\s+/)
            .some((w) => w.length >= 3 && n.toLowerCase().includes(w))
        ) ??
        input.activeStopNames[input.activeStopNames.length - 1];

    if (targetName) {
      const searchLabel = replaceReq.stopNumber
        ? `${targetName} alternative near ${input.cityName}`
        : `${replaceReq.targetText} near ${input.cityName}`;
      try {
        const alternatives = await findAlternativePlaces({
          query: searchLabel,
          latitude: routingOrigin.lat,
          longitude: routingOrigin.lng,
          excludeNames: input.activeStopNames,
          maxResults: 1,
        });
        if (alternatives.length > 0) {
          const replacement = alternatives[0];
          const distM = Math.round(
            haversineDistanceMeters(routingOrigin, {
              lat: replacement.latitude,
              lng: replacement.longitude,
            })
          );
          const speech = `Swapped ${targetName} for ${replacement.name}, about ${formatDistance(distM)} from your starting area${replacement.rating ? ` and rated ${replacement.rating.toFixed(1)}` : ''}.`;
          sessionManager.appendTurn(session, input.query, speech);
          return {
            sessionId: session.id,
            speech,
            locations: [replacement],
            resultMode: 'single',
            intent: 'recommendations',
            language: session.language || 'English',
            routeAction: 'replace_stop',
            replaceTargetName: targetName,
            followUpSuggestions: ['Swap another stop', 'Make route quieter', 'Optimize order'],
            preferences: session.preferences,
            providerUsed: 'gemini',
            latencyMs: Date.now() - startedAt,
          };
        }
      } catch (err) {
        if (err instanceof MapsQuotaError) {
          quotaExceeded = true;
        }
      }
    }
  }

  // Parse explicit pre-defined Start -> End journey endpoints if the user provided them
  const journeyEndpoints = mode === 'tour' ? parseJourneyEndpoints(input.query) : null;
  let anchoredStartStop: LandmarkStop | null = null;
  let anchoredEndStop: LandmarkStop | null = null;

  if (journeyEndpoints && !quotaExceeded) {
    const [startRes, endRes] = await Promise.allSettled([
      journeyEndpoints.startPlace
        ? searchPlaceByText(
            `${journeyEndpoints.startPlace} ${explicitlyNamesRemotePlace ? '' : input.cityName}`.trim(),
            explicitlyNamesRemotePlace ? undefined : coords.lat,
            explicitlyNamesRemotePlace ? undefined : coords.lng
          )
        : Promise.resolve(null),
      journeyEndpoints.endPlace
        ? searchPlaceByText(
            `${journeyEndpoints.endPlace} ${explicitlyNamesRemotePlace ? '' : input.cityName}`.trim(),
            explicitlyNamesRemotePlace ? undefined : coords.lat,
            explicitlyNamesRemotePlace ? undefined : coords.lng
          )
        : Promise.resolve(null),
    ]);

    if (startRes.status === 'fulfilled' && startRes.value) {
      const p = startRes.value;
      anchoredStartStop = {
        id: p.id,
        name: p.name,
        latitude: p.latitude,
        longitude: p.longitude,
        rating: p.rating,
        userRatingCount: p.userRatingCount,
        address: p.address,
        primaryType: p.primaryType,
        types: p.types,
        googleMapsUri: p.googleMapsUri,
        summary: p.editorialSummary,
        isAnchoredStart: true,
      };
    }
    if (endRes.status === 'fulfilled' && endRes.value) {
      const p = endRes.value;
      anchoredEndStop = {
        id: p.id,
        name: p.name,
        latitude: p.latitude,
        longitude: p.longitude,
        rating: p.rating,
        userRatingCount: p.userRatingCount,
        address: p.address,
        primaryType: p.primaryType,
        types: p.types,
        googleMapsUri: p.googleMapsUri,
        summary: p.editorialSummary,
        isAnchoredEnd: true,
      };
    }
  }

  // When both Start & End are resolved, search midpoint along the corridor so intermediate stops fit naturally!
  const searchCoords =
    anchoredStartStop && anchoredEndStop
      ? {
          lat: (anchoredStartStop.latitude + anchoredEndStop.latitude) / 2,
          lng: (anchoredStartStop.longitude + anchoredEndStop.longitude) / 2,
        }
      : anchoredStartStop
        ? { lat: anchoredStartStop.latitude, lng: anchoredStartStop.longitude }
        : anchoredEndStop
          ? {
              lat: (routingOrigin.lat + anchoredEndStop.latitude) / 2,
              lng: (routingOrigin.lng + anchoredEndStop.longitude) / 2,
            }
          : coords;

  const corridorRadius =
    anchoredStartStop && anchoredEndStop
      ? Math.min(
          10_000,
          Math.max(
            2000,
            Math.round(
              haversineDistanceMeters(
                { lat: anchoredStartStop.latitude, lng: anchoredStartStop.longitude },
                { lat: anchoredEndStop.latitude, lng: anchoredEndStop.longitude }
              ) * 0.75
            )
          )
        )
      : 3500;

  // Step 1: Fetch query-matched Places + Wikipedia context; only add broad searchNearby when needed (saves ~50% Places quota!)
  const wikiTarget = input.targetStopName || effectiveCityName || input.cityName;
  const shouldSearchText = mode === 'tour' && effectiveQuery.trim().length > 2;
  const isBroadSightseeingQuery =
    /\b(visit|explore|sightseeing|famous|landmarks|attractions|places to visit|things to do|walking tour|plan (?:a|my) walk|hidden gems|quiet walk|lively walk|tourism|tourist|roam)\b/i.test(
      effectiveQuery
    ) && !/\b(pharmacy|pharmachy|pharmcy|farmacy|pharamcy|pharmasy|phrmacy|aushadhi|chemist|hospital|clinic|cafe|coffee|restaurant|dinner|lunch|eat|food|hotel|atm|bank|water|toilet|park|museum|temple|church|mosque|grocery|supermarket|bakery|bar|school|college|mall|shop|store|cinema|gym|library)\b/i.test(
      effectiveQuery
    );

  const uiDirectivesHint = mode === 'tour' ? parseUiDirectives(effectiveQuery) : null;
  const mutationHint =
    mode === 'tour'
      ? parseRouteMutationIntent(effectiveQuery, input.activeStopNames ?? [])
      : null;

  let rawTextQuery =
    mutationHint?.addQuery
      ? mutationHint.addQuery
      : activeProfile === 'quiet' &&
          detectedFeedback.isComplaintAboutCurrentRoute &&
          session.activeStops.length > 0
        ? `quiet park garden pedestrian lane ${effectiveCityName}`.trim()
        : effectiveQuery;
  // When we already geocoded an explicit city into searchCoords, strip trailing "in <city>" so local POI queries (e.g. "pharmacy") match strictly inside that city
  if (explicitlyNamesRemotePlace && explicitDestination && !isBroadSightseeingQuery) {
    const escaped = explicitDestination.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const stripped = rawTextQuery
      .replace(new RegExp(`\\b(?:in|around|near|at)\\s+${escaped}\\b`, 'i'), '')
      .trim();
    if (stripped.length >= 3) {
      rawTextQuery = stripped;
    }
  }
  const textSearchQuery = extractCoreSearchTopic(rawTextQuery);
  const categoryGoogleTypes = matchCategoryGoogleTypes(rawTextQuery);

  const focusedPlaceParts: string[] = [];
  if (input.stopContext?.summary) {
    focusedPlaceParts.push(`Editorial overview: ${input.stopContext.summary}`);
  }
  if (input.stopContext?.reviewHighlights && input.stopContext.reviewHighlights.length > 0) {
    focusedPlaceParts.push(
      `Real visitor review highlights: ${input.stopContext.reviewHighlights.map((r) => `"${r}"`).join(' | ')}`
    );
  }
  const focusedPlaceInfo = focusedPlaceParts.join('\n');

  // Only skip text/nearby search for pure UI directives or non-add stop removals.
  const excludeLowerSet = new Set(
    asksMoreOptions ? (input.activeStopNames ?? []).map((n) => n.trim().toLowerCase()) : []
  );

  // If user asks "another market" cleanly after "vegetables", preserve context if bare ("another one" / "other options")
  let enrichedSearchQuery = textSearchQuery;
  if (
    asksMoreOptions &&
    enrichedSearchQuery.split(/\s+/).filter(Boolean).length <= 1 &&
    /\b(one|option|options|place|places|else|more)\b/i.test(enrichedSearchQuery)
  ) {
    const priorTopic = [...session.conversation]
      .reverse()
      .find(
        (t) =>
          t.role === 'user' &&
          !/\b(another|other|more|else|call)\b/i.test(t.content) &&
          t.content.trim().length > 3
      )?.content;
    if (priorTopic) {
      enrichedSearchQuery = extractCoreSearchTopic(priorTopic);
    }
  }
  const effectiveCategoryTypes =
    categoryGoogleTypes ??
    (asksMoreOptions ? matchCategoryGoogleTypes(enrichedSearchQuery) : undefined);

  const skipPlaceSearch =
    mode === 'tour' &&
    Boolean(
      (uiDirectivesHint && !mutationHint?.addQuery && effectiveQuery.trim().split(/\s+/).length <= 8) ||
        mutationHint?.mutation === 'remove_stops' ||
        (mutationHint?.mutation === 'keep_and_update' && !mutationHint.addQuery)
    );
  const needNearbyUpfront =
    mode === 'tour' && !skipPlaceSearch && (isBroadSightseeingQuery || !shouldSearchText);
  const effectiveCorridorRadius = tooFarComplaint ? 3000 : corridorRadius;
  const [textListResult, initialNearbyResult, wikiResult] = await Promise.allSettled([
    !skipPlaceSearch && shouldSearchText && (!isBroadSightseeingQuery || Boolean(mutationHint?.addQuery))
      ? searchPlacesListByText(enrichedSearchQuery, searchCoords.lat, searchCoords.lng, 10)
      : Promise.resolve([] as Awaited<ReturnType<typeof searchPlacesListByText>>),
    needNearbyUpfront
      ? searchNearbyLandmarks(
          searchCoords.lat,
          searchCoords.lng,
          effectiveCorridorRadius,
          effectiveCategoryTypes
        )
      : Promise.resolve([] as Awaited<ReturnType<typeof searchNearbyLandmarks>>),
    wikiTarget && wikiTarget !== 'No location set'
      ? getWikipediaSummary(wikiTarget, mode === 'story' ? mapCoords : searchCoords)
      : Promise.resolve(''),
  ]);

  const combinedPlacesMap = new Map<
    string,
    Awaited<ReturnType<typeof searchNearbyLandmarks>>[number]
  >();
  if (textListResult.status === 'fulfilled') {
    for (const p of textListResult.value) {
      if (excludeLowerSet.has(p.name.trim().toLowerCase())) continue;
      combinedPlacesMap.set(p.name.toLowerCase(), p);
    }
  } else if (textListResult.reason instanceof MapsQuotaError) {
    quotaExceeded = true;
  }

  if (initialNearbyResult.status === 'fulfilled') {
    for (const p of initialNearbyResult.value) {
      if (excludeLowerSet.has(p.name.trim().toLowerCase())) continue;
      if (!combinedPlacesMap.has(p.name.toLowerCase())) {
        combinedPlacesMap.set(p.name.toLowerCase(), p);
      }
    }
  } else if (initialNearbyResult.reason instanceof MapsQuotaError) {
    quotaExceeded = true;
  }

  // Only call searchNearby as secondary pass if a specific text query returned fewer than 2 hits
  if (mode === 'tour' && !needNearbyUpfront && combinedPlacesMap.size < 2) {
    try {
      const extraNearby = await searchNearbyLandmarks(
        searchCoords.lat,
        searchCoords.lng,
        effectiveCorridorRadius,
        effectiveCategoryTypes
      );
      for (const p of extraNearby) {
        if (excludeLowerSet.has(p.name.trim().toLowerCase())) continue;
        if (!combinedPlacesMap.has(p.name.toLowerCase())) {
          combinedPlacesMap.set(p.name.toLowerCase(), p);
        }
      }
    } catch (err) {
      if (err instanceof MapsQuotaError) quotaExceeded = true;
    }
  }

  const nearbyLandmarks = Array.from(combinedPlacesMap.values()).slice(0, 20);
  const wikiSummary = wikiResult.status === 'fulfilled' ? wikiResult.value : '';
  const localNotes = getLocalInsightsForLocation(effectiveCityName || input.cityName);

  // Step 2: Smart AI routing: Groq (free) -> Gemini -> OpenAI -> Free Local Deterministic Guide
  const resolvedCityLabel = effectiveCityName || input.cityName || 'the selected area';
  const groqKey = getGroqApiKey(input.groqApiKey);
  const geminiKey = sanitizeApiKey(process.env.GEMINI_API_KEY);
  const openaiKey = sanitizeApiKey(process.env.OPENAI_API_KEY);

  let providerUsed: AiProviderId = 'local';
  let providerNotice: string | undefined;
  let plan: RawGuideOutput;

  const runLocalFallback = () =>
    generateLocalFreeGuidePlan({
      query: input.query,
      cityLabel: resolvedCityLabel,
      mode,
      targetStopName: input.targetStopName,
      queryIntent,
      detectedFeedback,
      mutationHint,
      uiDirectives: uiDirectivesHint,
      nearbyLandmarks,
      wikiSummary,
      focusedPlaceInfo,
      activeStopNames: input.activeStopNames ?? [],
      originLat: anchoredStartStop ? anchoredStartStop.latitude : routingOrigin.lat,
      originLng: anchoredStartStop ? anchoredStartStop.longitude : routingOrigin.lng,
    });

  const runGroq = () =>
    generateGuidePlanWithGroq({
      apiKey: groqKey,
      query: input.query,
      cityLabel: resolvedCityLabel,
      lat: searchCoords.lat,
      lng: searchCoords.lng,
      originLat: anchoredStartStop ? anchoredStartStop.latitude : routingOrigin.lat,
      originLng: anchoredStartStop ? anchoredStartStop.longitude : routingOrigin.lng,
      hintedMode: anchoredStartStop || anchoredEndStop ? 'tour' : queryIntent.mode,
      hintIsStrong: Boolean(anchoredStartStop || anchoredEndStop) || queryIntent.isStrongSignal,
      preferNearest: anchoredStartStop || anchoredEndStop ? false : queryIntent.preferNearest,
      session,
      mode,
      targetStopName: input.targetStopName,
      nearbyLandmarks,
      focusedPlaceInfo,
      wikiSummary,
      localNotes,
      routeProfile: activeProfile,
      activeReportsSummary,
      activeStopNames: input.activeStopNames ?? [],
      mutationHint,
    });

  const runGemini = () =>
    generateGuidePlanWithGemini({
      query: input.query,
      cityLabel: resolvedCityLabel,
      lat: searchCoords.lat,
      lng: searchCoords.lng,
      originLat: anchoredStartStop ? anchoredStartStop.latitude : routingOrigin.lat,
      originLng: anchoredStartStop ? anchoredStartStop.longitude : routingOrigin.lng,
      hintedMode: anchoredStartStop || anchoredEndStop ? 'tour' : queryIntent.mode,
      hintIsStrong: Boolean(anchoredStartStop || anchoredEndStop) || queryIntent.isStrongSignal,
      preferNearest: anchoredStartStop || anchoredEndStop ? false : queryIntent.preferNearest,
      session,
      mode,
      targetStopName: input.targetStopName,
      nearbyLandmarks,
      focusedPlaceInfo,
      wikiSummary,
      localNotes,
      routeProfile: activeProfile,
      activeReportsSummary,
    });

  const runOpenAI = () =>
    generateGuidePlanWithOpenAI({
      query: input.query,
      cityLabel: resolvedCityLabel,
      lat: coords.lat,
      lng: coords.lng,
      session,
      mode,
      targetStopName: input.targetStopName,
      nearbyLandmarks,
      focusedPlaceInfo,
      wikiSummary,
      localNotes,
    });

  if (input.preferredProvider === 'local') {
    providerUsed = 'local';
    plan = runLocalFallback();
  } else if (input.preferredProvider === 'openai' && openaiKey) {
    try {
      providerUsed = 'openai';
      plan = await runOpenAI();
    } catch {
      providerUsed = 'local';
      plan = runLocalFallback();
    }
  } else if (input.preferredProvider === 'gemini' && geminiKey) {
    try {
      providerUsed = 'gemini';
      plan = await runGemini();
    } catch {
      if (groqKey) {
        try {
          providerUsed = 'groq';
          plan = await runGroq();
        } catch {
          providerUsed = 'local';
          plan = runLocalFallback();
        }
      } else {
        providerUsed = 'local';
        plan = runLocalFallback();
      }
    }
  } else if (groqKey) {
    try {
      providerUsed = 'groq';
      plan = await runGroq();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'GROQ_API_KEY_INVALID') {
        providerNotice =
          'Your configured Groq API key was rejected by Groq (Invalid API Key). Using Free Local mode for now — paste a fresh key from console.groq.com/keys in Preferences.';
      } else if (err instanceof GroqQuotaError) {
        providerNotice =
          'Groq free-tier rate limit reached briefly. Using Free Local mode for this request.';
      } else {
        providerNotice =
          'Could not reach Groq right now. Using Free Local mode for this request.';
      }
      if (geminiKey) {
        try {
          providerUsed = 'gemini';
          plan = await runGemini();
          providerNotice = undefined;
        } catch {
          providerUsed = 'local';
          plan = runLocalFallback();
        }
      } else {
        providerUsed = 'local';
        plan = runLocalFallback();
      }
    }
  } else if (geminiKey) {
    try {
      providerUsed = 'gemini';
      plan = await runGemini();
    } catch {
      providerUsed = 'local';
      plan = runLocalFallback();
    }
  } else if (openaiKey) {
    try {
      providerUsed = 'openai';
      plan = await runOpenAI();
    } catch {
      providerUsed = 'local';
      plan = runLocalFallback();
    }
  } else {
    providerUsed = 'local';
    plan = runLocalFallback();
  }

  const resolvedLanguage =
    (!session.preferences.preferredLanguage || session.preferences.preferredLanguage === 'Auto') &&
    isLikelyEnglishInput(input.query)
      ? 'English'
      : plan.language || session.language || 'English';
  let resolvedIntent = normalizeIntent(plan.intent, mode === 'story' ? 'info' : 'recommendations');
  session.language = resolvedLanguage;

  if (resolvedIntent === 'reset' && mode === 'tour') {
    session = sessionManager.reset(session.id);
    return {
      sessionId: session.id,
      speech:
        plan.speech ||
        "Sure! Let's start fresh. Tell me if you need a nearby store, office, cafe, or a neighborhood walk.",
      locations: [],
      intent: 'reset',
      language: session.language,
      followUpSuggestions: [
        'Nearby stores, water & essentials',
        'Coffee shops & offices nearby',
        'Plan a 2-hour local walk',
      ],
      preferences: session.preferences,
      providerUsed,
      latencyMs: Date.now() - startedAt,
    };
  }

  const rawSpeechLower = (plan.speech || '').toLowerCase();
  const namesMentionedInSpeech =
    mode === 'tour' && plan.recommendedPlaceNames.length === 0 && nearbyLandmarks.length > 0
      ? nearbyLandmarks
          .filter(
            (p) =>
              p.name.length >= 4 &&
              !excludeLowerSet.has(p.name.trim().toLowerCase()) &&
              rawSpeechLower.includes(p.name.toLowerCase())
          )
          .map((p) => p.name)
      : [];

  if (asksMoreOptions || namesMentionedInSpeech.length > 0) {
    resolvedIntent = 'recommendations';
  }

  // Merge deterministic & AI routeMutation / uiDirectives so unpredictable user commands always work
  const finalMutation: RouteMutationType | undefined =
    asksMoreOptions && !mutationHint?.mutation
      ? 'replace_all'
      : (plan.routeMutation === 'modify_only' && (asksMoreOptions || namesMentionedInSpeech.length > 0)
          ? 'replace_all'
          : plan.routeMutation ?? mutationHint?.mutation);
  const finalKeepNames =
    plan.keepStopNames && plan.keepStopNames.length > 0
      ? plan.keepStopNames
      : mutationHint?.keepStopNames;
  const finalRemoveNames =
    plan.removeStopNames && plan.removeStopNames.length > 0
      ? plan.removeStopNames
      : mutationHint?.removeStopNames;
  const finalUiDirectives: UiDirectives | undefined =
    uiDirectivesHint || plan.uiDirectives
      ? { ...(plan.uiDirectives ?? {}), ...(uiDirectivesHint ?? {}) }
      : undefined;

  // Step 3: Ground recommended places strictly via Google Places API (New)
  let resolvedStops: LandmarkStop[] = [];
  let alternativeOptions: LandmarkStop[] = [];
  let finalResultMode: ResultDisplayMode = queryIntent.mode;
  let finalSpeech = plan.speech;

  const paceStr = (session.preferences.pace || '').toLowerCase();
  const metersPerMinute =
    paceStr.includes('slow') || paceStr.includes('relaxed')
      ? 62
      : paceStr.includes('fast') || paceStr.includes('brisk')
        ? 92
        : 78;

  const toDirectStop = (
    stop: LandmarkStop,
    anchor: { lat: number; lng: number }
  ): LandmarkStop => {
    const dist = Math.round(
      haversineDistanceMeters(anchor, { lat: stop.latitude, lng: stop.longitude })
    );
    return {
      ...stop,
      legDistanceMeters: dist,
      walkingMinutesFromPrev: estimateWalkingMinutes(dist, metersPerMinute),
    };
  };

  const effectiveRecommendedNames =
    plan.recommendedPlaceNames.length > 0 ? plan.recommendedPlaceNames : namesMentionedInSpeech;

  const forcePlaceDiscovery =
    mode === 'tour' &&
    asksMoreOptions &&
    nearbyLandmarks.length > 0;

  if (
    mode === 'tour' &&
    finalMutation !== 'remove_stops' &&
    finalMutation !== 'modify_only' &&
    (effectiveRecommendedNames.length > 0 ||
      anchoredStartStop ||
      anchoredEndStop ||
      forcePlaceDiscovery) &&
    !quotaExceeded
  ) {
    const byName = new Map(nearbyLandmarks.map((p) => [p.name.toLowerCase(), p]));
    const findLocalMatch = (nameQuery: string) => {
      const lower = nameQuery.trim().toLowerCase();
      const exact = byName.get(lower);
      if (exact) return exact;
      if (lower.length < 4) return undefined;
      return nearbyLandmarks.find(
        (p) =>
          p.name.toLowerCase().includes(lower) ||
          lower.includes(p.name.toLowerCase())
      );
    };

    const draftStops = await Promise.all(
      effectiveRecommendedNames.map(async (rawName): Promise<LandmarkStop | null> => {
        const directMatch = findLocalMatch(rawName);
        if (directMatch) {
          return {
            id: directMatch.id,
            name: directMatch.name,
            latitude: directMatch.latitude,
            longitude: directMatch.longitude,
            rating: directMatch.rating,
            userRatingCount: directMatch.userRatingCount,
            address: directMatch.address,
            primaryType: directMatch.primaryType,
            types: directMatch.types,
            googleMapsUri: directMatch.googleMapsUri,
            summary: directMatch.editorialSummary,
            openingHours: directMatch.openingHours,
            website: directMatch.website,
            phoneNumber: directMatch.phoneNumber,
            photoAttributions: directMatch.photoAttributions,
          };
        }

        try {
          const queryStr = explicitlyNamesRemotePlace
            ? rawName
            : `${rawName} near ${input.cityName}`;
          const textMatch = await searchPlaceByText(
            queryStr,
            explicitlyNamesRemotePlace ? undefined : searchCoords.lat,
            explicitlyNamesRemotePlace ? undefined : searchCoords.lng
          );
          if (!textMatch) return null;
          if (
            !explicitlyNamesRemotePlace &&
            haversineDistanceMeters(searchCoords, {
              lat: textMatch.latitude,
              lng: textMatch.longitude,
            }) > 35_000
          ) {
            return null;
          }
          return {
            id: textMatch.id,
            name: textMatch.name,
            latitude: textMatch.latitude,
            longitude: textMatch.longitude,
            rating: textMatch.rating,
            userRatingCount: textMatch.userRatingCount,
            address: textMatch.address,
            primaryType: textMatch.primaryType,
            types: textMatch.types,
            googleMapsUri: textMatch.googleMapsUri,
            summary: textMatch.editorialSummary,
            openingHours: textMatch.openingHours,
            website: textMatch.website,
            phoneNumber: textMatch.phoneNumber,
            photoAttributions: textMatch.photoAttributions,
          };
        } catch (err) {
          if (err instanceof MapsQuotaError) {
            quotaExceeded = true;
          }
          return null;
        }
      })
    );

    const deduped = new Map<string, LandmarkStop>();
    for (const s of draftStops) {
      if (s && !deduped.has(s.name.toLowerCase())) {
        deduped.set(s.name.toLowerCase(), {
          ...s,
          id: s.id || sanitizeSlugId(s.name, s.latitude, s.longitude),
        });
      }
    }

    const maxWalkRadiusMeters = anchoredStartStop || anchoredEndStop ? 25_000 : 8_000;
    let candidateStops = Array.from(deduped.values());
    const preRadiusCount = candidateStops.length;
    if (!explicitlyNamesRemotePlace) {
      candidateStops = candidateStops.filter(
        (s) =>
          haversineDistanceMeters(searchCoords, { lat: s.latitude, lng: s.longitude }) <=
          maxWalkRadiusMeters
      );
    }
    let backfilledLocalWalk = candidateStops.length < preRadiusCount;

    // Guarantee grounded walkable local map pins if verified nearby/text results exist (and never suggest 40-80km highway treks!)
    const fallbackPool =
      textListResult.status === 'fulfilled' && textListResult.value.length > 0
        ? textListResult.value
        : nearbyLandmarks;
    const localFallbackPool = !explicitlyNamesRemotePlace
      ? [...fallbackPool, ...nearbyLandmarks].filter(
          (p, idx, arr) =>
            !excludeLowerSet.has(p.name.trim().toLowerCase()) &&
            arr.findIndex((x) => x.name.toLowerCase() === p.name.toLowerCase()) === idx &&
            haversineDistanceMeters(searchCoords, { lat: p.latitude, lng: p.longitude }) <= 7_000
        )
      : fallbackPool;

    if (
      (candidateStops.length === 0 ||
        (finalResultMode === 'tour' &&
          !anchoredStartStop &&
          !anchoredEndStop &&
          candidateStops.length < 2)) &&
      localFallbackPool.length > 0 &&
      (resolvedIntent === 'recommendations' || asksMoreOptions)
    ) {
      const cap =
        finalResultMode === 'single' ? 1 : finalResultMode === 'choose_one' ? 4 : 4;
      const existingLower = new Set(candidateStops.map((s) => s.name.toLowerCase()));
      const additions = localFallbackPool
        .filter((p) => !existingLower.has(p.name.toLowerCase()))
        .slice(0, Math.max(0, cap - candidateStops.length))
        .map((p) => ({
          id: p.id || sanitizeSlugId(p.name, p.latitude, p.longitude),
          name: p.name,
          latitude: p.latitude,
          longitude: p.longitude,
          rating: p.rating,
          userRatingCount: p.userRatingCount,
          address: p.address,
          primaryType: p.primaryType,
          types: p.types,
          googleMapsUri: p.googleMapsUri,
          summary: p.editorialSummary,
          openingHours: p.openingHours,
          website: p.website,
          phoneNumber: p.phoneNumber,
          photoAttributions: p.photoAttributions,
        }));
      if (candidateStops.length === 0 && additions.length > 0) {
        backfilledLocalWalk = true;
      }
      candidateStops = [...candidateStops, ...additions];
    }
    if (anchoredStartStop || anchoredEndStop) {
      // Remove duplicates of anchored start/end before stitching cleanly
      const startKey = anchoredStartStop?.name.toLowerCase();
      const endKey = anchoredEndStop?.name.toLowerCase();
      const anchorRef = anchoredStartStop
        ? { lat: anchoredStartStop.latitude, lng: anchoredStartStop.longitude }
        : anchoredEndStop
          ? { lat: anchoredEndStop.latitude, lng: anchoredEndStop.longitude }
          : searchCoords;
      const middleStops = candidateStops
        .filter((s) => {
          const k = s.name.toLowerCase();
          if (k === startKey || k === endKey) return false;
          return (
            haversineDistanceMeters(anchorRef, { lat: s.latitude, lng: s.longitude }) <= 25_000
          );
        })
        .slice(0, 4);

      const assembled: LandmarkStop[] = [];
      if (anchoredStartStop) assembled.push(anchoredStartStop);
      assembled.push(...middleStops);
      if (
        anchoredEndStop &&
        (!anchoredStartStop ||
          anchoredEndStop.name.toLowerCase() !== anchoredStartStop.name.toLowerCase())
      ) {
        assembled.push(anchoredEndStop);
      }

      const routeAnchor = anchoredStartStop
        ? { lat: anchoredStartStop.latitude, lng: anchoredStartStop.longitude }
        : routingOrigin;

      finalResultMode = assembled.length === 1 ? 'single' : 'tour';
      resolvedStops = optimizeWalkingOrder(routeAnchor, assembled, {
        reports: mergedReports,
        profile: activeProfile,
        pace: session.preferences.pace,
        fixedStart: Boolean(anchoredStartStop),
        fixedEnd: Boolean(anchoredEndStop) && assembled.length >= 2,
      });
    } else {
      if (candidateStops.length > 1) {
        const localCluster = candidateStops.filter(
          (s) =>
            haversineDistanceMeters(coords, { lat: s.latitude, lng: s.longitude }) <= 8_000
        );
        if (localCluster.length > 0 && !explicitlyNamesRemotePlace) {
          candidateStops = localCluster;
        } else {
          let bestCluster = [candidateStops[0]];
          for (const pivot of candidateStops) {
            const cluster = candidateStops.filter(
              (other) =>
                haversineDistanceMeters(
                  { lat: pivot.latitude, lng: pivot.longitude },
                  { lat: other.latitude, lng: other.longitude }
                ) <= 6_000
            );
            if (cluster.length > bestCluster.length) {
              bestCluster = cluster;
            }
          }
          candidateStops = bestCluster;
        }
      }

      const clusterAnchor =
        candidateStops.length > 0 &&
        haversineDistanceMeters(routingOrigin, {
          lat: candidateStops[0].latitude,
          lng: candidateStops[0].longitude,
        }) > 25_000
          ? { lat: candidateStops[0].latitude, lng: candidateStops[0].longitude }
          : routingOrigin;

      finalResultMode = asksMoreOptions && candidateStops.length >= 1
        ? 'choose_one'
        : resolveFinalResultMode(
            queryIntent,
            plan.resultMode,
            candidateStops.length
          );

      if (finalResultMode === 'single') {
        const mergedCandidates = [...candidateStops];
        if (
          queryIntent.preferNearest &&
          textListResult.status === 'fulfilled' &&
          textListResult.value.length > 0
        ) {
          for (const p of textListResult.value.slice(0, 5)) {
            if (
              !mergedCandidates.some(
                (c) => c.name.toLowerCase() === p.name.toLowerCase()
              ) &&
              haversineDistanceMeters(clusterAnchor, { lat: p.latitude, lng: p.longitude }) <= 25_000
            ) {
              mergedCandidates.push({
                id: p.id || sanitizeSlugId(p.name, p.latitude, p.longitude),
                name: p.name,
                latitude: p.latitude,
                longitude: p.longitude,
                rating: p.rating,
                userRatingCount: p.userRatingCount,
                address: p.address,
                primaryType: p.primaryType,
                types: p.types,
                googleMapsUri: p.googleMapsUri,
                summary: p.editorialSummary,
                openingHours: p.openingHours,
                website: p.website,
                photoAttributions: p.photoAttributions,
              });
            }
          }
        }
        const withDistances = mergedCandidates.map((s) => toDirectStop(s, clusterAnchor));
        if (queryIntent.preferNearest) {
          withDistances.sort((a, b) => {
            const da = a.legDistanceMeters ?? Infinity;
            const db = b.legDistanceMeters ?? Infinity;
            return da - db;
          });
          // Never return a >6km outlier as "nearest" if any verified local match <=6km exists
          const walkableMatches = withDistances.filter((s) => (s.legDistanceMeters ?? Infinity) <= 6000);
          if (walkableMatches.length > 0) {
            withDistances.splice(0, withDistances.length, ...walkableMatches);
          }
        }

        const backupsMap = new Map<string, LandmarkStop>();
        const primary = withDistances[0];
        for (const extra of withDistances.slice(1)) {
          if (primary && extra.name.toLowerCase() !== primary.name.toLowerCase()) {
            backupsMap.set(extra.name.toLowerCase(), extra);
          }
        }
        if (backupsMap.size < 3 && textListResult.status === 'fulfilled') {
          const textSorted = textListResult.value
            .filter(
              (p) =>
                (!primary || p.name.toLowerCase() !== primary.name.toLowerCase()) &&
                haversineDistanceMeters(clusterAnchor, { lat: p.latitude, lng: p.longitude }) <= 15_000
            )
            .map((p) =>
              toDirectStop(
                {
                  id: p.id || sanitizeSlugId(p.name, p.latitude, p.longitude),
                  name: p.name,
                  latitude: p.latitude,
                  longitude: p.longitude,
                  rating: p.rating,
                  userRatingCount: p.userRatingCount,
                  address: p.address,
                  primaryType: p.primaryType,
                  types: p.types,
                  googleMapsUri: p.googleMapsUri,
                  summary: p.editorialSummary,
                  openingHours: p.openingHours,
                  website: p.website,
                  photoAttributions: p.photoAttributions,
                },
                clusterAnchor
              )
            )
            .sort((a, b) => (a.legDistanceMeters ?? Infinity) - (b.legDistanceMeters ?? Infinity));
          for (const t of textSorted) {
            if (backupsMap.size >= 3) break;
            if (!backupsMap.has(t.name.toLowerCase())) {
              backupsMap.set(t.name.toLowerCase(), t);
            }
          }
        }

        if (primary) {
          resolvedStops = [primary];
          alternativeOptions = Array.from(backupsMap.values()).slice(0, 3);

          if (!finalSpeech.toLowerCase().includes(primary.name.toLowerCase().slice(0, 12))) {
            const distStr =
              typeof primary.legDistanceMeters === 'number'
                ? `${formatDistance(primary.legDistanceMeters)} away (~${primary.walkingMinutesFromPrev ?? 1} min walk)`
                : 'nearby';
            finalSpeech = `The closest match is ${primary.name}, about ${distStr}. I've routed you straight there.`;
          }
        } else {
          resolvedStops = [];
          alternativeOptions = [];
          finalSpeech = `I couldn't find a mapped local match near ${resolvedCityLabel}. Try switching to the Nearby tab or zooming in and dropping a pin.`;
        }
      } else if (finalResultMode === 'choose_one') {
        const directOptions = candidateStops.map((s) => toDirectStop(s, clusterAnchor));
        if (queryIntent.preferNearest) {
          directOptions.sort(
            (a, b) => (a.legDistanceMeters ?? Infinity) - (b.legDistanceMeters ?? Infinity)
          );
        }
        resolvedStops = directOptions.slice(0, 5);
      } else {
        resolvedStops = optimizeWalkingOrder(clusterAnchor, candidateStops, {
          reports: mergedReports,
          profile: activeProfile,
          pace: session.preferences.pace,
        });
        if (backfilledLocalWalk && resolvedStops.length > 0) {
          finalSpeech = `Planned a walkable ${resolvedStops.length}-stop route around ${resolvedCityLabel}: ${resolvedStops.map((s) => s.name).join(' → ')}.`;
        }
      }
    }

    if (resolvedStops.length > 0 && !quotaExceeded) {
      resolvedStops = await hydrateStopPhotos(
        resolvedStops,
        searchCoords.lat,
        searchCoords.lng
      );
    }
  }

  const finalProfile: RouteProfile | undefined =
    detectedFeedback.wantsProfile || plan.recommendedProfile || undefined;
  const finalAction: GuideRouteAction =
    detectedFeedback.routeAction !== 'none'
      ? detectedFeedback.routeAction
      : plan.routeAction || 'none';

  // Step 4: Update session memory & preferences (archive previous tour before switching!)
  const resolvedTheme =
    anchoredStartStop && anchoredEndStop
      ? `${anchoredStartStop.name} → ${anchoredEndStop.name}`
      : anchoredEndStop
        ? `Walk to ${anchoredEndStop.name}`
        : finalResultMode === 'single' && resolvedStops[0]
          ? resolvedStops[0].name
          : sanitizeTourTheme(plan.tourTheme);

  if (mode === 'tour') {
    sessionManager.appendTurn(session, input.query, finalSpeech);
    if (resolvedStops.length > 0 && finalResultMode !== 'choose_one') {
      if (session.activeStops.length > 0 && finalMutation === 'replace_all') {
        sessionManager.archiveRoute(session, session.activeStops, session.activeTourTheme);
      }
      session.activeStops = resolvedStops;
      session.activeTourTheme = resolvedTheme;
      sessionManager.archiveRoute(session, resolvedStops, resolvedTheme);
    }
  }
  const mergedDelta: Partial<UserPreferences> = {
    ...(plan.extractedPreferences ?? {}),
    ...(finalProfile ? { routeProfile: finalProfile } : {}),
  };
  const updatedPreferences: UserPreferences =
    Object.keys(mergedDelta).length > 0
      ? sessionManager.updatePreferences(session, mergedDelta)
      : session.preferences;

  return {
    sessionId: session.id,
    speech: finalSpeech,
    locations: resolvedStops,
    alternativeOptions: alternativeOptions.length > 0 ? alternativeOptions : undefined,
    resultMode: resolvedStops.length > 0 ? finalResultMode : undefined,
    intent: resolvedIntent,
    language: session.language,
    tourTheme: resolvedTheme,
    estimatedWalkMinutes:
      finalResultMode === 'single' && resolvedStops[0]?.walkingMinutesFromPrev
        ? resolvedStops[0].walkingMinutesFromPrev
        : plan.estimatedWalkMinutes,
    followUpSuggestions: plan.followUpSuggestions,
    preferences: updatedPreferences,
    providerUsed,
    ...(providerNotice ? { providerNotice } : {}),
    latencyMs: Date.now() - startedAt,
    quotaExceeded: quotaExceeded || undefined,
    recommendedProfile: finalProfile,
    routeAction: finalAction !== 'none' ? finalAction : undefined,
    routeMutation: finalMutation,
    keepStopNames: finalKeepNames && finalKeepNames.length > 0 ? finalKeepNames : undefined,
    removeStopNames: finalRemoveNames && finalRemoveNames.length > 0 ? finalRemoveNames : undefined,
    uiDirectives: finalUiDirectives,
    detectedReportCategory: detectedFeedback.reportedCategory,
  };
}

export async function transcribeAudio(params: {
  audioBase64: string;
  mimeType: string;
  provider?: AiProviderId;
  groqApiKey?: string;
}): Promise<{ text: string; providerUsed: AiProviderId }> {
  const { base64Data, mimeType } = extractBase64AudioPayload(
    params.audioBase64,
    params.mimeType
  );
  if (!base64Data) {
    throw new Error('Empty audio payload.');
  }

  const groqKey = getGroqApiKey(params.groqApiKey);
  if (
    groqKey &&
    params.provider !== 'openai' &&
    params.provider !== 'gemini'
  ) {
    const buffer = Buffer.from(base64Data, 'base64');
    const ext = mimeType.includes('mp4')
      ? 'mp4'
      : mimeType.includes('wav')
        ? 'wav'
        : mimeType.includes('ogg')
          ? 'ogg'
          : 'webm';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType }), `audio.${ext}`);
    form.append('model', 'whisper-large-v3-turbo');

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqKey}`,
      },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const data = (await res.json()) as { text?: string };
      return { text: data.text?.trim() || '', providerUsed: 'groq' };
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('GROQ_API_KEY_INVALID');
    }
    if (res.status === 429) {
      throw new GroqQuotaError('Groq voice transcription rate limit reached. Use the browser mic below.');
    }
    throw new Error(`Groq transcription failed (${res.status})`);
  }

  const openaiKey = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (params.provider === 'openai' && openaiKey) {
    const buffer = Buffer.from(base64Data, 'base64');
    const ext = mimeType.includes('mp4')
      ? 'mp4'
      : mimeType.includes('wav')
        ? 'wav'
        : mimeType.includes('ogg')
          ? 'ogg'
          : 'webm';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType }), `audio.${ext}`);
    form.append('model', 'whisper-1');

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openaiKey}`,
      },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`OpenAI transcription failed (${res.status})`);
    }
    const data = (await res.json()) as { text?: string };
    return { text: data.text?.trim() || '', providerUsed: 'openai' };
  }

  if (!sanitizeApiKey(process.env.GEMINI_API_KEY)) {
    throw new Error('No cloud voice key configured. Use the free browser mic below or add a free Groq API key.');
  }

  const audioContents = {
    parts: [
      {
        inlineData: {
          mimeType,
          data: base64Data,
        },
      },
      { text: 'Transcribe the spoken words accurately without commentary. If silent or no speech is detected, return an empty string.' },
    ],
  };

  // Prefer dedicated audio transcription model first, then high-quota flash-lite
  // before falling back to gemini-4-hydrogen (which has a tight free-tier daily cap).
  const transcribeChain: Array<{ version: 'v1beta' | 'v1'; model: string }> = [
    { version: 'v1beta', model: 'gemini-3.5-transcribe' },
    { version: 'v1', model: 'gemini-3.5-transcribe' },
    { version: 'v1', model: 'gemini-3.1-flash-lite' },
    { version: 'v1', model: 'gemini-4-hydrogen' },
  ];
  const readyChain = transcribeChain.filter(
    ({ version, model }) => !isModelOnCooldown(`transcribe:${version}:${model}`)
  );

  let response;
  let lastErr: unknown;
  let sawQuota = readyChain.length === 0;
  let minRetrySeconds: number | undefined;

  for (const { version, model } of readyChain) {
    const client = version === 'v1beta' ? getGeminiTtsClient() : getGeminiClient();
    const cooldownKey = `transcribe:${version}:${model}`;
    try {
      response = await retryWithBackoff(() =>
        client.models.generateContent({
          model,
          contents: audioContents,
        })
      );
      break;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isModelNotFoundMessage(msg) || isQuotaErrorMessage(msg)) {
        recordModelFailureCooldown(cooldownKey, msg);
        if (isQuotaErrorMessage(msg)) {
          sawQuota = true;
          const retrySecs = extractRetryDelaySeconds(msg);
          if (retrySecs && (!minRetrySeconds || retrySecs < minRetrySeconds)) {
            minRetrySeconds = retrySecs;
          }
        }
        continue;
      }
      throw err;
    }
  }

  if (!response) {
    if (sawQuota) {
      throw new GeminiQuotaError(
        'Gemini free-tier voice quota reached. Use browser mic below, type in Chat, or select a billing-enabled API key in Settings > Secrets.',
        minRetrySeconds
      );
    }
    throw lastErr instanceof Error ? lastErr : new Error('Audio transcription failed.');
  }

  return {
    text: (response.text || '').trim(),
    providerUsed: 'gemini',
  };
}

const VOICE_STYLE_PROFILES: Record<string, string> = {
  Kore: 'Steady, warm, articulate female narrator speaking clearly in a single consistent voice at an even pace',
  Zephyr: 'Steady, bright, gentle female narrator speaking clearly in a single consistent voice at an even pace',
  Puck: 'Steady, friendly, crisp male narrator speaking clearly in a single consistent voice at an even pace',
  Charon: 'Steady, calm, deep male narrator speaking clearly in a single consistent voice at an even pace',
};

function normalizeVoiceName(raw?: string): keyof typeof VOICE_STYLE_PROFILES {
  if (raw && raw in VOICE_STYLE_PROFILES) {
    return raw as keyof typeof VOICE_STYLE_PROFILES;
  }
  return 'Kore';
}

export async function synthesizeSpeech(params: {
  text: string;
  provider?: 'gemini' | 'elevenlabs';
  voiceName?: string;
}): Promise<
  | { audioBuffer: Buffer; mimeType: string; providerUsed: 'gemini' | 'elevenlabs' }
  | { fallback: 'browser' }
> {
  const cleanText = params.text
    .replace(/\s+/g, ' ')
    .replace(/[•*#_`~]/g, '')
    .trim()
    .slice(0, 1200);
  if (!cleanText) {
    throw new Error('Cannot synthesize empty text.');
  }

  const resolvedVoice = normalizeVoiceName(params.voiceName);
  const voiceStyle = VOICE_STYLE_PROFILES[resolvedVoice];
  const cacheKey = `${params.provider || 'gemini'}:${resolvedVoice}:${cleanText}`;
  const cached = ttsCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const elevenLabsKey = sanitizeApiKey(process.env.ELEVENLABS_API_KEY);
  if (
    (params.provider === 'elevenlabs' || !sanitizeApiKey(process.env.GEMINI_API_KEY)) &&
    elevenLabsKey
  ) {
    try {
      const voiceId =
        process.env.ELEVENLABS_VOICE_ID?.trim() || 'EXAVITQu4vr4xnSDxMaL';
      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
        {
          method: 'POST',
          headers: {
            Accept: 'audio/mpeg',
            'Content-Type': 'application/json',
            'xi-api-key': elevenLabsKey,
          },
          body: JSON.stringify({
            text: cleanText,
            model_id: 'eleven_multilingual_v2',
            voice_settings: {
              stability: 0.72,
              similarity_boost: 0.85,
            },
          }),
          signal: AbortSignal.timeout(15000),
        }
      );

      if (res.ok) {
        const arrayBuf = await res.arrayBuffer();
        const result = {
          audioBuffer: Buffer.from(arrayBuf),
          mimeType: 'audio/mpeg',
          providerUsed: 'elevenlabs' as const,
        };
        ttsCache.set(cacheKey, result);
        return result;
      }
    } catch {
      // Seamless fallback to Gemini TTS
    }
  }

  const ttsCooldownKey = 'tts:v1beta:gemini-3.8-flash-lite-tts';
  if (!sanitizeApiKey(process.env.GEMINI_API_KEY) || isModelOnCooldown(ttsCooldownKey)) {
    return { fallback: 'browser' };
  }

  const ttsAi = getGeminiTtsClient();
  let lastErr: unknown;
  // Retry once on transient blip so audio never flickers unexpectedly to browser voice
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await withTimeout(
        ttsAi.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: cleanText,
                  speechMetadata: {
                    style: voiceStyle,
                  },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: resolvedVoice },
              },
            },
          },
        }),
        14000,
        'Gemini TTS'
      );

      const inline = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const base64Audio = inline?.data;
      if (!base64Audio) {
        lastErr = new Error('Empty audio payload from Gemini TTS');
        continue;
      }

      const audioBuffer = Buffer.from(base64Audio, 'base64');
      if (audioBuffer.length < 48) {
        lastErr = new Error('Truncated WAV payload from Gemini TTS');
        continue;
      }

      const result = {
        audioBuffer,
        mimeType: inline?.mimeType?.startsWith('audio/') ? inline.mimeType : 'audio/wav',
        providerUsed: 'gemini' as const,
      };
      ttsCache.set(cacheKey, result);
      return result;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isQuotaErrorMessage(msg) || isModelNotFoundMessage(msg)) {
        recordModelFailureCooldown(ttsCooldownKey, msg);
        break;
      }
      if (msg.includes('400')) {
        break;
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }

  const lastMsg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  console.warn(
    '[tts] Gemini TTS fallback to locked browser voice:',
    isQuotaErrorMessage(lastMsg) ? 'quota reached (cooldown active)' : lastMsg.slice(0, 180)
  );
  return { fallback: 'browser' };
}
