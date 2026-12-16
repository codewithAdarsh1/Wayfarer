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
  ShownOptionSummary,
  StopGroupSummary,
  TransitSuggestion,
  UiDirectives,
  UserPreferences,
  WrongResultFeedbackType,
} from '../../src/shared/types.ts';
import {
  estimateWalkingMinutes,
  extractBase64AudioPayload,
  formatDistance,
  haversineDistanceMeters,
  normalizeCoordinates,
  optimizeWalkingOrder,
  recalculateStopLegTimes,
  sanitizeApiKey,
  sanitizeSlugId,
  sanitizeTourTheme,
  walkingSpeedForPace,
} from '../../src/shared/tourLogic.ts';
import {
  classifyQueryIntent,
  isCasualGreeting,
  isLikelyEnglishInput as sharedIsLikelyEnglishInput,
  isOpenTripGreeting,
  isReplanOrOrderExistingRequest,
  isRestoreDiscussedStopsComplaint,
  normalizeResultMode,
  parseJourneyEndpoints,
  parseReplaceStopRequest,
  parseRouteMutationIntent,
  parseUiDirectives,
  resolveFinalResultMode,
  type QueryIntentAnalysis,
} from '../../src/shared/queryIntent.ts';
import {
  buildPhotoTip,
  buildWhyFamous,
  fameScore,
  isTouristWorthy,
  rankCandidatesByProminence,
} from '../../src/shared/prominence.ts';
import {
  computeTransitSuggestion,
  enforceConciseSpeech,
  groupStopsIntoBlocks,
  hydrateSpeechPlaceholders,
  verifyAndSyncSpeechNumbers,
} from '../../src/shared/speechConsistency.ts';
import {
  detectNaturalRouteFeedback,
  ROUTE_PROFILE_META,
} from '../../src/shared/routeQuality.ts';
import {
  buildUnifiedSystemInstruction,
  normalizeUnifiedProfile,
  normalizeUnifiedRouteAction,
  normalizeUnifiedRouteMutation,
  parseUnifiedGuideOutput,
  type GuidePromptContext,
} from '../prompts/guide.ts';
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
  type PlacesCandidate,
} from './placesService.ts';
import {
  getVerifiedWikipediaStory,
  getWikipediaSummary,
  type VerifiedWikipediaStory,
} from './wikipediaService.ts';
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
      error: 'The configured Groq server API key looks invalid or expired. Check Settings > Secrets.',
      isQuota: false,
    };
  }
  if (isQuotaErrorMessage(raw)) {
    const retryAfterSeconds = extractRetryDelaySeconds(raw);
    const error =
      feature === 'transcribe'
        ? 'AI voice quota reached. Use the free browser mic below, type in Chat, or check Settings > Secrets.'
        : 'AI free-tier quota reached. Please try again shortly, switch to Free Local mode, or check Settings > Secrets.';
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
      error: 'Please check your server API key configuration in Settings > Secrets.',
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

export function getGroqApiKey(): string {
  return sanitizeApiKey(process.env.GROQ_API_KEY);
}

export function buildCloudProviderOrder(
  preferred: AiProviderId | undefined,
  configured: { groq: boolean; gemini: boolean; openai: boolean }
): Array<'groq' | 'gemini' | 'openai'> {
  if (preferred === 'local') return [];
  const defaultOrder: Array<'groq' | 'gemini' | 'openai'> = ['groq', 'gemini', 'openai'];
  const ordered: Array<'groq' | 'gemini' | 'openai'> = [];
  if (preferred && configured[preferred]) {
    ordered.push(preferred);
  }
  for (const candidate of defaultOrder) {
    if (configured[candidate] && !ordered.includes(candidate)) {
      ordered.push(candidate);
    }
  }
  return ordered;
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
    excludeCategories?: string[];
    pace?: string;
  };
};

function buildPromptCandidateContext(
  nearbyLandmarks: PlacesCandidate[],
  originLat: number,
  originLng: number,
  metersPerMinute: number,
  queryIntent: QueryIntentAnalysis
) {
  const withDist = nearbyLandmarks.map((p) => {
    const dist = Math.round(
      haversineDistanceMeters({ lat: originLat, lng: originLng }, { lat: p.latitude, lng: p.longitude })
    );
    const score = fameScore(p, { photoFocus: queryIntent.photoFocus });
    return {
      name: p.name,
      distanceMeters: dist,
      minutes: estimateWalkingMinutes(dist, metersPerMinute),
      rating: p.rating ?? null,
      userRatingCount: p.userRatingCount ?? null,
      fameScore: score,
      whyFamous: buildWhyFamous(p, nearbyLandmarks),
      hasWikipedia: Boolean(p.hasWikipedia || p.wikipediaTitle),
      primaryType: p.primaryType ?? 'place',
      types: p.types?.slice(0, 4) ?? [],
      address: p.address ?? '',
    };
  });

  if (queryIntent.rankBy === 'prominence') {
    withDist.sort((a, b) => {
      if (b.fameScore !== a.fameScore) return b.fameScore - a.fameScore;
      return a.distanceMeters - b.distanceMeters;
    });
  } else if (queryIntent.preferNearest) {
    withDist.sort((a, b) => a.distanceMeters - b.distanceMeters);
  }
  return withDist.slice(0, 18);
}

function buildUnifiedPromptContext(params: {
  query: string;
  cityLabel: string;
  lat: number;
  lng: number;
  originLat: number;
  originLng: number;
  metersPerMinute: number;
  routeProfile: RouteProfile;
  queryIntent: QueryIntentAnalysis;
  activeStopNames: string[];
  lastAddedStopNames: string[];
  shownOptions: ShownOptionSummary[];
  nearbyLandmarks: PlacesCandidate[];
  activeReportsSummary: Array<{
    category: PathReportCategory;
    severity: PathReportSeverity;
    distanceMeters: number;
    note?: string;
  }>;
  focusedPlaceInfo: string;
  wikiSummary: string;
  localNotes: string[];
  mode: 'tour' | 'story';
}): GuidePromptContext {
  const isStory = params.mode === 'story';
  return {
    currentArea: params.cityLabel,
    coordinates: { latitude: params.lat, longitude: params.lng },
    routeProfile: params.routeProfile,
    currentActiveStops: params.activeStopNames,
    lastAddedStopNames: params.lastAddedStopNames,
    shownOptions: params.shownOptions,
    intentAnalysis: {
      mode: params.queryIntent.mode,
      rankBy: params.queryIntent.rankBy,
      distancePreference: params.queryIntent.distancePreference,
      wantsAll: params.queryIntent.wantsAll,
      photoFocus: params.queryIntent.photoFocus,
      repeatedRequest: params.queryIntent.repeatedRequest,
      excludeShown: params.queryIntent.excludeShown,
      referenceKind: params.queryIntent.referenceResolution.kind,
    },
    nearbyPlaces: isStory
      ? []
      : buildPromptCandidateContext(
          params.nearbyLandmarks,
          params.originLat,
          params.originLng,
          params.metersPerMinute,
          params.queryIntent
        ),
    activePathQualityReports:
      !isStory && params.activeReportsSummary.length > 0
        ? params.activeReportsSummary.slice(0, 10)
        : undefined,
    focusedPlaceDetails: params.focusedPlaceInfo || undefined,
    wikipediaContext: params.wikiSummary || undefined,
    localInsiderNotes: !isStory && params.localNotes.length > 0 ? params.localNotes : undefined,
    userMessage: params.query,
  };
}

function isStoryGroundedInContext(
  speech: string,
  wikiSummary: string,
  focusedPlaceInfo: string
): boolean {
  const combinedSource = `${wikiSummary} ${focusedPlaceInfo}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
  const sourceTokens = Array.from(
    new Set(combinedSource.split(/\s+/).filter((w) => w.length >= 5))
  );
  if (sourceTokens.length === 0) return false;
  const speechLower = speech.toLowerCase();
  const matches = sourceTokens.filter((tok) => speechLower.includes(tok));
  return matches.length >= Math.min(2, sourceTokens.length);
}

async function generateGuidePlanWithGemini(params: {
  query: string;
  cityLabel: string;
  lat: number;
  lng: number;
  originLat: number;
  originLng: number;
  metersPerMinute: number;
  queryIntent: QueryIntentAnalysis;
  session: TourSession;
  mode: 'tour' | 'story';
  routeProfile: RouteProfile;
  targetStopName?: string;
  nearbyLandmarks: PlacesCandidate[];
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
  lastAddedStopNames: string[];
  shownOptions: ShownOptionSummary[];
}): Promise<RawGuideOutput> {
  const ai = getGeminiClient();
  const isStory = params.mode === 'story';
  const systemInstruction = buildUnifiedSystemInstruction({
    mode: params.mode,
    cityLabel: params.cityLabel,
    targetStopName: params.targetStopName,
    session: params.session,
    routeProfile: params.routeProfile,
    queryIntent: params.queryIntent,
    activeStopNames: params.activeStopNames,
    shownOptions: params.shownOptions,
  });

  const historyText = params.session.conversation
    .slice(-8)
    .map((t) => `${t.role.toUpperCase()}: ${t.content}`)
    .join('\n');

  const promptCtx = buildUnifiedPromptContext(params);
  const userPayload = JSON.stringify({
    ...promptCtx,
    conversationHistory: isStory ? undefined : historyText || undefined,
  });

  const runWithModel = (model: 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite', extraRepairNote?: string) =>
    retryWithBackoff(() =>
      ai.models.generateContent({
        model,
        contents: extraRepairNote
          ? `${userPayload}\n\nREPAIR_NOTE: ${extraRepairNote}`
          : userPayload,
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
              routeMutation: { type: Type.STRING },
              keepStopNames: { type: Type.ARRAY, items: { type: Type.STRING } },
              removeStopNames: { type: Type.ARRAY, items: { type: Type.STRING } },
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
                  excludeCategories: { type: Type.ARRAY, items: { type: Type.STRING } },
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
      const parsedTry = parseUnifiedGuideOutput(
        response.text || '',
        params.session.language || 'English',
        isStory ? 'info' : 'recommendations'
      );
      if (!parsedTry) {
        response = await runWithModel(
          model,
          'Previous response was not valid JSON matching the schema. Return valid JSON ONLY.'
        );
      }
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

  const parsed = parseUnifiedGuideOutput(
    response.text || '',
    params.session.language || 'English',
    isStory ? 'info' : 'recommendations'
  );
  if (!parsed) {
    throw new Error('Gemini returned malformed JSON.');
  }
  return {
    language: parsed.language || params.session.language || 'English',
    intent: normalizeIntent(parsed.intent, isStory ? 'info' : 'recommendations'),
    resultMode: normalizeResultMode(parsed.resultMode),
    routeMutation: normalizeUnifiedRouteMutation(parsed.routeMutation),
    keepStopNames: parsed.keepStopNames,
    removeStopNames: parsed.removeStopNames,
    uiDirectives: parsed.uiDirectives,
    speech: parsed.speech,
    recommendedPlaceNames: isStory ? [] : parsed.recommendedPlaceNames.slice(0, 6),
    tourTheme: parsed.tourTheme,
    estimatedWalkMinutes: parsed.estimatedWalkMinutes,
    followUpSuggestions: parsed.followUpSuggestions.slice(0, 3),
    recommendedProfile: normalizeUnifiedProfile(parsed.recommendedProfile),
    routeAction: normalizeUnifiedRouteAction(parsed.routeAction),
    extractedPreferences: parsed.extractedPreferences,
  };
}

async function generateGuidePlanWithOpenAI(params: {
  query: string;
  cityLabel: string;
  lat: number;
  lng: number;
  originLat: number;
  originLng: number;
  metersPerMinute: number;
  queryIntent: QueryIntentAnalysis;
  session: TourSession;
  mode: 'tour' | 'story';
  routeProfile: RouteProfile;
  targetStopName?: string;
  nearbyLandmarks: PlacesCandidate[];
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
  lastAddedStopNames: string[];
  shownOptions: ShownOptionSummary[];
}): Promise<RawGuideOutput> {
  const apiKey = sanitizeApiKey(process.env.OPENAI_API_KEY);
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured.');
  }

  const isStory = params.mode === 'story';
  const systemPrompt = buildUnifiedSystemInstruction({
    mode: params.mode,
    cityLabel: params.cityLabel,
    targetStopName: params.targetStopName,
    session: params.session,
    routeProfile: params.routeProfile,
    queryIntent: params.queryIntent,
    activeStopNames: params.activeStopNames,
    shownOptions: params.shownOptions,
  });

  // Preserve full multilingual UTF-8 history (never strip Devanagari or punctuation!)
  const historyMessages = isStory
    ? []
    : params.session.conversation.slice(-8).map((t) => ({ role: t.role, content: t.content }));

  const promptCtx = buildUnifiedPromptContext(params);

  const callOpenAiOnce = async (repairNote?: string) => {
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
          { role: 'system', content: systemPrompt },
          ...historyMessages,
          {
            role: 'user',
            content: repairNote
              ? `${JSON.stringify(promptCtx)}\n\nREPAIR_NOTE: ${repairNote}`
              : JSON.stringify(promptCtx),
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
    return data.choices?.[0]?.message?.content || '';
  };

  let rawContent = await callOpenAiOnce();
  let parsed = parseUnifiedGuideOutput(
    rawContent,
    params.session.language || 'English',
    isStory ? 'info' : 'recommendations'
  );
  if (!parsed) {
    rawContent = await callOpenAiOnce(
      'Previous response failed JSON schema validation. Return strict JSON ONLY.'
    );
    parsed = parseUnifiedGuideOutput(
      rawContent,
      params.session.language || 'English',
      isStory ? 'info' : 'recommendations'
    );
  }
  if (!parsed) {
    throw new Error('OpenAI returned malformed JSON.');
  }

  return {
    language: parsed.language || params.session.language || 'English',
    intent: normalizeIntent(parsed.intent, isStory ? 'info' : 'recommendations'),
    resultMode: normalizeResultMode(parsed.resultMode),
    routeMutation: normalizeUnifiedRouteMutation(parsed.routeMutation),
    keepStopNames: parsed.keepStopNames,
    removeStopNames: parsed.removeStopNames,
    uiDirectives: parsed.uiDirectives,
    speech: parsed.speech,
    recommendedPlaceNames: isStory ? [] : parsed.recommendedPlaceNames.slice(0, 6),
    tourTheme: parsed.tourTheme,
    estimatedWalkMinutes: parsed.estimatedWalkMinutes,
    followUpSuggestions: parsed.followUpSuggestions.slice(0, 3),
    recommendedProfile: normalizeUnifiedProfile(parsed.recommendedProfile),
    routeAction: normalizeUnifiedRouteAction(parsed.routeAction),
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
  metersPerMinute: number;
  queryIntent: QueryIntentAnalysis;
  session: TourSession;
  mode: 'tour' | 'story';
  routeProfile: RouteProfile;
  targetStopName?: string;
  nearbyLandmarks: PlacesCandidate[];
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
  lastAddedStopNames: string[];
  shownOptions: ShownOptionSummary[];
  mutationHint: ReturnType<typeof parseRouteMutationIntent>;
}): Promise<RawGuideOutput> {
  const isStory = params.mode === 'story';
  const systemPrompt = buildUnifiedSystemInstruction({
    mode: params.mode,
    cityLabel: params.cityLabel,
    targetStopName: params.targetStopName,
    session: params.session,
    routeProfile: params.routeProfile,
    queryIntent: params.queryIntent,
    activeStopNames: params.activeStopNames,
    shownOptions: params.shownOptions,
  });

  // Preserve ALL UTF-8 characters (Devanagari, Nepali, em-dashes, quotes) in conversation memory!
  const historyMessages = isStory
    ? []
    : params.session.conversation.slice(-8).map((t) => ({ role: t.role, content: t.content }));

  const promptCtx = buildUnifiedPromptContext(params);
  const userPayload = JSON.stringify({
    ...promptCtx,
    detectedMutationHint: params.mutationHint ?? undefined,
  });

  const activeModels = GROQ_CHAT_MODELS.filter((m) => !isModelOnCooldown(`groq:${m}`));
  const modelsToTry = activeModels.length > 0 ? activeModels : [...GROQ_CHAT_MODELS];

  let lastErr: unknown;
  let sawQuota = false;

  for (const model of modelsToTry) {
    try {
      const invokeGroq = async (repairNote?: string) => {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${params.apiKey}`,
          },
          body: JSON.stringify({
            model,
            temperature: 0.3,
            max_tokens: 950,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              ...historyMessages,
              {
                role: 'user',
                content: repairNote ? `${userPayload}\n\nREPAIR_NOTE: ${repairNote}` : userPayload,
              },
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
          throw new Error(`Groq ${model} error (${res.status})`);
        }
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new Error(`Groq request failed (${res.status}): ${errText.slice(0, 140)}`);
        }

        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        return data.choices?.[0]?.message?.content || '';
      };

      let rawContent = await invokeGroq();
      let parsed = parseUnifiedGuideOutput(
        rawContent,
        params.session.language || 'English',
        isStory ? 'info' : 'recommendations'
      );
      if (!parsed) {
        rawContent = await invokeGroq(
          'Previous response failed JSON schema validation. Return strict JSON ONLY with required keys.'
        );
        parsed = parseUnifiedGuideOutput(
          rawContent,
          params.session.language || 'English',
          isStory ? 'info' : 'recommendations'
        );
      }
      if (!parsed) {
        lastErr = new Error(`Groq ${model} returned malformed JSON`);
        continue;
      }

      return {
        language: parsed.language || params.session.language || 'English',
        intent: normalizeIntent(parsed.intent, isStory ? 'info' : 'recommendations'),
        resultMode: normalizeResultMode(parsed.resultMode),
        routeMutation: normalizeUnifiedRouteMutation(parsed.routeMutation),
        keepStopNames: parsed.keepStopNames,
        removeStopNames: parsed.removeStopNames,
        uiDirectives: parsed.uiDirectives,
        speech: parsed.speech,
        recommendedPlaceNames: isStory ? [] : parsed.recommendedPlaceNames.slice(0, 6),
        tourTheme: parsed.tourTheme,
        estimatedWalkMinutes: parsed.estimatedWalkMinutes,
        followUpSuggestions: parsed.followUpSuggestions.slice(0, 3),
        recommendedProfile: normalizeUnifiedProfile(parsed.recommendedProfile),
        routeAction: normalizeUnifiedRouteAction(parsed.routeAction),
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


/**
 * 100% Free zero-API-key deterministic guide fallback using OpenStreetMap + Wikipedia + intent rules.
 * Ensures the app NEVER crashes even if no AI key is configured or rate limits hit.
 */
function generateLocalFreeGuidePlan(params: {
  query: string;
  cityLabel: string;
  mode: 'tour' | 'story';
  targetStopName?: string;
  queryIntent: QueryIntentAnalysis;
  detectedFeedback: ReturnType<typeof detectNaturalRouteFeedback>;
  mutationHint: ReturnType<typeof parseRouteMutationIntent>;
  uiDirectives: UiDirectives | null;
  nearbyLandmarks: PlacesCandidate[];
  wikiSummary: string;
  focusedPlaceInfo: string;
  activeStopNames: string[];
  lastAddedStopNames: string[];
  shownOptions: ShownOptionSummary[];
  visitedNames: string[];
  excludeCategories: string[];
  metersPerMinute: number;
  originLat: number;
  originLng: number;
}): RawGuideOutput {
  if (params.mode === 'tour' && isCasualGreeting(params.query)) {
    return {
      language: 'English',
      intent: 'greeting',
      routeMutation: 'modify_only',
      speech:
        "Hi! I'm doing well and ready to help you explore. Tell me what you'd like to find nearby—famous landmarks, photo spots, cafes, or temples.",
      recommendedPlaceNames: [],
      followUpSuggestions: ['Famous places nearby', 'Photo spots for Instagram', 'Temples nearby'],
    };
  }

  if (params.mode === 'story') {
    const cleanFocus = params.focusedPlaceInfo
      .replace(/^Editorial overview:\s*/i, '')
      .replace(/\nReal visitor review highlights:\s*/i, ' Visitor notes: ')
      .trim();
    const story =
      params.wikiSummary ||
      cleanFocus ||
      `No verified history or background details are on record for ${params.targetStopName || params.cityLabel}.`;
    return {
      language: 'English',
      intent: 'info',
      resultMode: 'single',
      speech: enforceConciseSpeech(story, 2),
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
    const removedList = params.mutationHint.removeStopNames;
    return {
      language: 'English',
      intent: 'recommendations',
      routeMutation: 'remove_stops',
      keepStopNames: params.mutationHint.keepStopNames,
      removeStopNames: removedList,
      speech:
        removedList.length > 0
          ? `Removed ${removedList.join(', ')} from your route.`
          : 'Removed the last stop from your route.',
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

  const visitedSet = new Set(params.visitedNames.map((n) => n.trim().toLowerCase()));
  const shownSet = new Set(params.shownOptions.map((o) => o.name.trim().toLowerCase()));

  let pool = params.nearbyLandmarks.filter((p) => {
    const lower = p.name.trim().toLowerCase();
    if (visitedSet.has(lower)) return false;
    if (params.queryIntent.excludeShown && shownSet.has(lower)) return false;
    return isTouristWorthy(p, {
      query: params.query,
      cityName: params.cityLabel,
      photoFocus: params.queryIntent.photoFocus,
      excludeCategories: params.excludeCategories,
    });
  });

  if (pool.length === 0) {
    // Relax only excludeShown if needed, never re-include visited or generic chowks for sightseeing
    pool = params.nearbyLandmarks.filter(
      (p) =>
        !visitedSet.has(p.name.trim().toLowerCase()) &&
        isTouristWorthy(p, {
          query: params.query,
          cityName: params.cityLabel,
          photoFocus: params.queryIntent.photoFocus,
          excludeCategories: params.excludeCategories,
        })
    );
  }
  if (pool.length === 0) {
    pool = params.nearbyLandmarks.filter((p) => !visitedSet.has(p.name.trim().toLowerCase()));
  }

  const ordered =
    params.queryIntent.rankBy === 'prominence'
      ? rankCandidatesByProminence(pool, { photoFocus: params.queryIntent.photoFocus })
      : [...pool].sort((a, b) => {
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

  if (params.mutationHint?.mutation === 'append_stops' && ordered.length > 0) {
    const existingSet = new Set(params.activeStopNames.map((n) => n.toLowerCase()));
    const fresh = ordered.find((p) => !existingSet.has(p.name.toLowerCase())) ?? ordered[0];
    const dist = Math.round(
      haversineDistanceMeters(
        { lat: params.originLat, lng: params.originLng },
        { lat: fresh.latitude, lng: fresh.longitude }
      )
    );
    const mins = estimateWalkingMinutes(dist, params.metersPerMinute);
    return {
      language: 'English',
      intent: 'recommendations',
      resultMode: 'tour',
      routeMutation: 'append_stops',
      keepStopNames: params.activeStopNames,
      recommendedPlaceNames: [fresh.name],
      speech: `Added ${fresh.name} (${formatDistance(dist)}, ~${mins} min) to your walking route.`,
      followUpSuggestions: ['Optimize order', 'Add another stop', 'Start walk'],
    };
  }

  const cap =
    params.queryIntent.mode === 'single'
      ? 1
      : params.queryIntent.mode === 'choose_one'
        ? 4
        : params.queryIntent.wantsAll
          ? 6
          : Math.min(6, Math.max(3, params.queryIntent.targetCount || 4));
  const picks = ordered.slice(0, cap);

  if (picks.length === 0) {
    return {
      language: 'English',
      intent: 'clarify',
      speech: `I couldn't find an unvisited match near ${params.cityLabel}. Try browsing the Nearby tab or widening your search.`,
      recommendedPlaceNames: [],
      followUpSuggestions: ['Open Nearby places', 'Widen search', 'Famous landmarks'],
      uiDirectives: { openTab: 'nearby' },
    };
  }

  const firstDist = Math.round(
    haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: picks[0].latitude, lng: picks[0].longitude }
    )
  );
  const firstMins = estimateWalkingMinutes(firstDist, params.metersPerMinute);
  const closestByDist = [...picks].sort((a, b) => {
    const da = haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: a.latitude, lng: a.longitude }
    );
    const db = haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: b.latitude, lng: b.longitude }
    );
    return da - db;
  })[0];
  const closestDist = Math.round(
    haversineDistanceMeters(
      { lat: params.originLat, lng: params.originLng },
      { lat: closestByDist.latitude, lng: closestByDist.longitude }
    )
  );
  const closestMins = estimateWalkingMinutes(closestDist, params.metersPerMinute);

  let speech: string;
  if (params.queryIntent.mode === 'single') {
    const why = buildWhyFamous(picks[0], picks);
    speech =
      params.queryIntent.rankBy === 'prominence'
        ? `${picks[0].name} is the standout choice (${why}) — ${formatDistance(firstDist)} (~${firstMins} min walk). Route shown.`
        : `Closest match is ${picks[0].name}, ${formatDistance(firstDist)} (~${firstMins} min walk). Route shown.`;
  } else if (params.queryIntent.mode === 'choose_one') {
    speech = `Found ${picks.length} places near ${params.cityLabel}; closest is ${closestByDist.name} (${formatDistance(closestDist)}, ~${closestMins} min). Pick one below to start your route.`;
  } else {
    const themeHint = params.queryIntent.photoFocus
      ? 'scenic photo route'
      : params.queryIntent.rankBy === 'prominence'
        ? 'famous highlights route'
        : 'walking route';
    speech = `Planned a ${picks.length}-stop ${themeHint} around ${params.cityLabel} starting with ${picks[0].name}.`;
  }

  return {
    language: 'English',
    intent: 'recommendations',
    resultMode: params.queryIntent.mode,
    routeMutation: 'replace_all',
    speech: enforceConciseSpeech(speech, 2),
    recommendedPlaceNames: picks.map((p) => p.name),
    tourTheme: params.queryIntent.photoFocus
      ? `${params.cityLabel} Photo Sights`
      : `${params.cityLabel} Highlights`,
    followUpSuggestions: ['Which one is famous?', 'Add a cafe', 'Optimize order'],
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
  if (/\b(temple|mandir|temples|mandirs|shrine|stupa|pagoda)\b|मन्दिर/i.test(q)) {
    return ['hindu_temple', 'place_of_worship', 'tourist_attraction', 'historical_landmark'];
  }
  if (/\b(monument|historic|historical|tourism|tourist|sightseeing|landmarks?|attractions?|must[- ]see|instagram|photo\s*spots?|viewpoint|views?|scenic)\b/i.test(q)) {
    return ['tourist_attraction', 'historical_landmark', 'monument', 'museum', 'park', 'hindu_temple'];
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
  const q = rawQuery.toLowerCase();
  if (/\b(instagram|photo\s*spots?|photogenic|nice\s+views?|good\s+views?|viewpoint|historical|monument|tourism|tourist|attraction|roam)\b/i.test(q)) {
    return 'tourist attraction monument viewpoint park';
  }
  if (/\b(temple|mandir|temples|mandirs)\b|मन्दिर/i.test(q)) {
    return 'temple';
  }
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length <= 5 && cleaned.length >= 2) return cleaned;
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

export interface GuideGatewayDeps {
  searchNearbyLandmarks?: typeof searchNearbyLandmarks;
  searchPlacesListByText?: typeof searchPlacesListByText;
  searchPlaceByText?: typeof searchPlaceByText;
  getWikipediaSummary?: typeof getWikipediaSummary;
  findAlternativePlaces?: typeof findAlternativePlaces;
  hydrateStopPhotos?: typeof hydrateStopPhotos;
  customAiPlanner?: (ctx: GuidePromptContext) => Promise<RawGuideOutput>;
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = tmp;
    }
  }
  return dp[n];
}

function stringSimilarity(a: string, b: string): number {
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const y = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!x || !y) return 0;
  if (x === y) return 1;
  const maxLen = Math.max(x.length, y.length);
  return 1 - levenshteinDistance(x, y) / maxLen;
}

const COMPLAINT_STOPWORDS = new Set([
  'oh', 'bro', 'why', 'you', 'did', 'add', 'added', 'that', 'other', 'new', 'things', 'thing',
  'places', 'place', 'we', 'have', 'already', 'talked', 'about', 'and', 'okay', 'ok', 'so',
  'the', 'this', 'those', 'these', 'for', 'my', 'route', 'our', 'what', 'only', 'just', 'with',
  'dont', 'don', 'not', 'want', 'show', 'put', 'are', 'were', 'had', 'told', 'discussed',
]);

function extractMentionedWordsAndBigrams(rawQuery: string): string[] {
  const words = rawQuery
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !COMPLAINT_STOPWORDS.has(w));
  const phrases: string[] = [...words];
  for (let i = 0; i < words.length - 1; i++) {
    phrases.push(`${words[i]} ${words[i + 1]}`);
  }
  return phrases;
}

function doesComplaintMentionStop(stop: LandmarkStop, rawQuery: string, queryPhrases: string[]): boolean {
  const nameLower = stop.name.toLowerCase();
  const qLower = rawQuery.toLowerCase();
  if (nameLower.length >= 4 && qLower.includes(nameLower)) return true;

  const stopTokens = nameLower
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 4 && !/^(temple|mandir|park|road|chowk|biratnagar|place)$/.test(t));

  for (const phrase of queryPhrases) {
    if (phrase.includes(' ') && nameLower.includes(phrase)) {
      return true;
    }
    for (const sTok of stopTokens) {
      if (sTok === phrase || (phrase.length >= 5 && stringSimilarity(sTok, phrase) >= 0.74)) {
        return true;
      }
    }
  }
  return false;
}

function appendToRecentDiscussedStops(session: TourSession, stops: LandmarkStop[]): void {
  if (stops.length === 0) return;
  const existing = session.conversationState.recentDiscussedStops ?? [];
  const merged = [...existing];
  for (const s of stops) {
    if (!Number.isFinite(s.latitude) || !Number.isFinite(s.longitude)) continue;
    const key = s.name.trim().toLowerCase();
    const idx = merged.findIndex((e) => e.name.trim().toLowerCase() === key);
    if (idx >= 0) {
      merged[idx] = s;
    } else {
      merged.push(s);
    }
  }
  sessionManager.updateConversationState(session, {
    recentDiscussedStops: merged.slice(-28),
  });
}

function placesCandidateToLandmarkStop(
  p: PlacesCandidate,
  options?: { photoFocus?: boolean; peers?: PlacesCandidate[] }
): LandmarkStop {
  const score = fameScore(p, { photoFocus: options?.photoFocus });
  return {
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
    reviewHighlights: p.reviewHighlights,
    openingHours: p.openingHours,
    website: p.website,
    phoneNumber: p.phoneNumber,
    photoAttributions: p.photoAttributions,
    source: p.source,
    hasWikipedia: Boolean(p.hasWikipedia || p.wikipediaTitle),
    fameScore: score,
    whyFamous: buildWhyFamous(p, options?.peers ?? [p]),
    photoTip: options?.photoFocus ? buildPhotoTip(p) : undefined,
  };
}

export async function handleGuideAnswer(
  input: {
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
    mode?: 'tour' | 'story';
    targetStopName?: string;
    stopContext?: {
      summary?: string;
      reviewHighlights?: string[];
      address?: string;
      primaryType?: string;
      openingHours?: string;
      hasWikipedia?: boolean;
    };
    activeStopNames?: string[];
    shownOptions?: ShownOptionSummary[];
    lastAddedStopNames?: string[];
    lowConfidence?: boolean;
    feedbackCorrection?: {
      type: WrongResultFeedbackType;
      targetName?: string;
      targetCategory?: string;
      originalQuery?: string;
    };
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
  },
  deps?: GuideGatewayDeps
): Promise<GuideAnswerResponse> {
  const startedAt = Date.now();
  const doSearchNearby = deps?.searchNearbyLandmarks ?? searchNearbyLandmarks;
  const doSearchPlacesList = deps?.searchPlacesListByText ?? searchPlacesListByText;
  const doSearchPlaceByText = deps?.searchPlaceByText ?? searchPlaceByText;
  const doGetWikiSummary = deps?.getWikipediaSummary ?? getWikipediaSummary;
  const doFindAlternatives = deps?.findAlternativePlaces ?? findAlternativePlaces;
  const doHydratePhotos = deps?.hydrateStopPhotos ?? hydrateStopPhotos;

  const mode = input.mode ?? 'tour';
  const mapCoords = normalizeCoordinates(input.latitude, input.longitude);
  const userOrigin =
    typeof input.userLatitude === 'number' && typeof input.userLongitude === 'number'
      ? normalizeCoordinates(input.userLatitude, input.userLongitude)
      : null;

  let session = sessionManager.getOrCreate(input.sessionId);
  if (input.isFirstRequest && mode === 'tour' && !input.feedbackCorrection) {
    session = sessionManager.reset(session.id);
  }

  // Handle structured "Wrong result? Tell me" feedback loop immediately
  let rawQueryInput = input.query.trim();
  let forceCloserRadius = false;
  if (input.feedbackCorrection && mode === 'tour') {
    session.metrics.wrongResultCount += 1;
    const fc = input.feedbackCorrection;
    if (fc.type === 'already_visited' && fc.targetName) {
      sessionManager.updatePreferences(session, { visited: [fc.targetName] });
    } else if (fc.type === 'too_local_junction') {
      sessionManager.updatePreferences(session, { excludeCategories: ['too_local_junction'] });
    } else if (fc.type === 'wrong_type') {
      if (fc.targetCategory) {
        sessionManager.updatePreferences(session, { excludeCategories: [fc.targetCategory] });
      }
      if (fc.targetName) {
        sessionManager.updatePreferences(session, { visited: [fc.targetName] });
      }
    } else if (fc.type === 'too_far') {
      forceCloserRadius = true;
    }
    const baseQuery = fc.originalQuery?.trim() || session.conversationState.lastQuery || rawQueryInput;
    if (baseQuery) {
      rawQueryInput = baseQuery;
    }
  }

  const effectiveShownOptions: ShownOptionSummary[] =
    input.shownOptions && input.shownOptions.length > 0
      ? input.shownOptions
      : session.conversationState.shownOptions;

  const effectiveLastAddedNames: string[] =
    input.lastAddedStopNames && input.lastAddedStopNames.length > 0
      ? input.lastAddedStopNames
      : session.conversationState.lastAddedStopNames.length > 0
        ? session.conversationState.lastAddedStopNames
        : session.activeStops.map((s) => s.name);

  if (input.preferences) {
    sessionManager.updatePreferences(session, input.preferences);
  }

  const incomingSavedFlag = mode === 'tour' ? detectSaveForTomorrow(rawQueryInput) : false;
  const tooFarComplaint = forceCloserRadius || (mode === 'tour' ? isTooFarComplaint(rawQueryInput) : false);

  let effectiveQuery = rawQueryInput;
  if (incomingSavedFlag && /\bfor today\b/i.test(effectiveQuery)) {
    const afterToday = effectiveQuery.split(/\bfor today\b/i).slice(1).join(' ').trim();
    if (afterToday.length >= 4) {
      effectiveQuery = afterToday;
    }
  }
  if (tooFarComplaint && !input.feedbackCorrection) {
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

  const queryIntent =
    mode === 'tour'
      ? classifyQueryIntent(effectiveQuery)
      : {
          mode: 'single' as ResultDisplayMode,
          isStrongSignal: false,
          preferNearest: false,
          targetCount: 1,
          rankBy: 'prominence' as const,
          distancePreference: 'walkable' as const,
          wantsAll: false,
          excludeShown: false,
          photoFocus: false,
          repeatedRequest: false,
          excludeCategories: [],
          interests: [],
          referenceResolution: { kind: null },
        };

  if (queryIntent.repeatedRequest) {
    session.metrics.repeatedRequestCount += 1;
  }
  if (queryIntent.excludeCategories.length > 0 || queryIntent.interests.length > 0) {
    sessionManager.updatePreferences(session, {
      ...(queryIntent.excludeCategories.length > 0
        ? { excludeCategories: queryIntent.excludeCategories }
        : {}),
      ...(queryIntent.interests.length > 0 ? { interests: queryIntent.interests } : {}),
    });
  }

  // Track user-stated "visited X" in natural phrasing ("I visited it", "already visited Kali Mandir")
  if (mode === 'tour' && /\b(i\s+(?:already\s+)?visited|already\s+been\s+to|visited\s+it)\b/i.test(rawQueryInput)) {
    const visitedTargets: string[] = [];
    for (const sName of input.activeStopNames ?? []) {
      if (rawQueryInput.toLowerCase().includes(sName.toLowerCase())) {
        visitedTargets.push(sName);
      }
    }
    if (/\bvisited\s+(?:it|that|this|the\s+temple)\b/i.test(rawQueryInput)) {
      if (effectiveLastAddedNames.length > 0) {
        visitedTargets.push(effectiveLastAddedNames[effectiveLastAddedNames.length - 1]);
      } else if (session.activeStops.length > 0) {
        visitedTargets.push(session.activeStops[session.activeStops.length - 1].name);
      }
    }
    if (visitedTargets.length > 0) {
      sessionManager.updatePreferences(session, { visited: visitedTargets });
    }
  }

  const paceStr = (session.preferences.pace || '').toLowerCase();
  const metersPerMinute = walkingSpeedForPace(paceStr);

  // Respect distance negation ("don't care if near or far") -> do NOT snap to "near me"
  const asksNearMe =
    tooFarComplaint ||
    (queryIntent.distancePreference !== 'any' &&
      /\b(near me|nearby|around me|around here|close to me|closest|nearest|nearnest|nerest|from here|from my location|walk from here)\b/i.test(
        effectiveQuery
      ));

  const explicitDestination = extractExplicitDestination(effectiveQuery);
  const explicitlyNamesRemotePlace = Boolean(
    explicitDestination &&
      (!input.cityName ||
        input.cityName === 'No location set' ||
        !input.cityName.toLowerCase().includes(explicitDestination.toLowerCase()))
  );

  let coords = asksNearMe && userOrigin && !explicitlyNamesRemotePlace ? userOrigin : mapCoords;
  let effectiveCityName =
    input.cityName && input.cityName !== 'No location set' ? input.cityName : '';
  if (explicitlyNamesRemotePlace && explicitDestination && mode === 'tour') {
    const destPlace = await doSearchPlaceByText(explicitDestination).catch(() => null);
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

  const detectedFeedback =
    mode === 'tour'
      ? detectNaturalRouteFeedback(effectiveQuery)
      : { routeAction: 'none' as GuideRouteAction, isComplaintAboutCurrentRoute: false };

  if (
    (!session.preferences.preferredLanguage ||
      session.preferences.preferredLanguage === 'Auto' ||
      session.preferences.preferredLanguage === 'English') &&
    sharedIsLikelyEnglishInput(rawQueryInput)
  ) {
    session.language = 'English';
  }

  // Fast path: respond warmly to casual greetings without inventing a 4-stop route!
  if (mode === 'tour' && isCasualGreeting(rawQueryInput) && !input.feedbackCorrection) {
    const greetSpeech =
      "Hi! I'm doing well and ready to help you explore. Tell me what you'd like to find nearby—famous landmarks, photo spots, cafes, or temples.";
    sessionManager.appendTurn(session, rawQueryInput, greetSpeech, {
      userLowConfidence: input.lowConfidence,
    });
    return {
      sessionId: session.id,
      speech: greetSpeech,
      locations: [],
      intent: 'greeting',
      language: session.language || 'English',
      routeMutation: 'modify_only',
      followUpSuggestions: ['Famous places nearby', 'Photo spots for Instagram', 'Temples nearby'],
      preferences: session.preferences,
      providerUsed: 'local',
      latencyMs: Date.now() - startedAt,
      metrics: session.metrics,
    };
  }

  const activeProfile: RouteProfile =
    detectedFeedback.wantsProfile ||
    input.routeProfile ||
    input.preferences?.routeProfile ||
    session.preferences.routeProfile ||
    'balanced';
  session.preferences.routeProfile = activeProfile;

  const priorSavedRoutesBeforeSync = [...session.savedRoutes];
  const priorActiveStopsBeforeSync = [...session.activeStops];

  if (input.activeStopNames && input.activeStopNames.length > 0) {
    const existingByName = new Map(
      [
        ...session.activeStops,
        ...(session.conversationState.lastShownStops ?? []),
        ...(session.conversationState.recentDiscussedStops ?? []),
        ...session.savedRoutes.flatMap((r) => r.stops),
        ...effectiveShownOptions.map((o) => ({
          id: o.id,
          name: o.name,
          latitude: typeof o.latitude === 'number' ? o.latitude : coords.lat,
          longitude: typeof o.longitude === 'number' ? o.longitude : coords.lng,
          rating: o.rating,
          userRatingCount: o.userRatingCount,
          primaryType: o.primaryType,
          address: o.address,
          hasWikipedia: o.hasWikipedia,
          fameScore: o.fameScore,
        })),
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

  // Merge client & server path quality reports early so replan/restore handlers optimize around them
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

  // Handle user frustration over unexpected new places:
  // ("why you add that other new things? We have already talked about dream garden, Kanchanwari and that temple.")
  if (mode === 'tour' && isRestoreDiscussedStopsComplaint(rawQueryInput) && !input.feedbackCorrection) {
    const earlierRouteStops = priorSavedRoutesBeforeSync.slice(1).flatMap((r) => r.stops);
    const lastShownStops = session.conversationState.lastShownStops ?? [];
    const olderDiscussedSet = new Set(
      [...earlierRouteStops, ...lastShownStops].map((s) => s.name.trim().toLowerCase())
    );
    const currentBadSet = new Set(
      priorActiveStopsBeforeSync
        .map((s) => s.name.trim().toLowerCase())
        .filter((n) => !olderDiscussedSet.has(n))
    );

    const candidateHistoryPool: LandmarkStop[] = [];
    const seenHistoryKeys = new Set<string>();
    for (const s of [
      ...earlierRouteStops,
      ...lastShownStops,
      ...(session.conversationState.recentDiscussedStops ?? []),
      ...priorSavedRoutesBeforeSync.flatMap((r) => r.stops),
    ]) {
      const k = s.name.trim().toLowerCase();
      if (seenHistoryKeys.has(k) || currentBadSet.has(k)) continue;
      seenHistoryKeys.add(k);
      candidateHistoryPool.push(s);
    }

    if (candidateHistoryPool.length > 0) {
      const queryPhrases = extractMentionedWordsAndBigrams(rawQueryInput);
      const matched: LandmarkStop[] = [];
      const matchedKeys = new Set<string>();

      for (const stop of candidateHistoryPool) {
        if (doesComplaintMentionStop(stop, rawQueryInput, queryPhrases)) {
          matched.push(stop);
          matchedKeys.add(stop.name.trim().toLowerCase());
        }
      }

      // Include discussed temples if user mentioned "that temple" / "temples" / "mandir"
      if (/\b(temple|temples|mandir|mandirs|shrine)\b/i.test(rawQueryInput)) {
        const templeMatches = candidateHistoryPool
          .filter(
            (s) =>
              !matchedKeys.has(s.name.trim().toLowerCase()) &&
              (s.primaryType === 'hindu_temple' ||
                s.primaryType === 'place_of_worship' ||
                /\b(temple|mandir|shrine)\b/i.test(s.name))
          )
          .sort((a, b) => (b.fameScore ?? 0) - (a.fameScore ?? 0));
        for (const t of templeMatches.slice(0, 2)) {
          matched.push(t);
          matchedKeys.add(t.name.trim().toLowerCase());
        }
      }

      const fallbackEarlier =
        priorSavedRoutesBeforeSync.find((r) =>
          r.stops.some((s) => !currentBadSet.has(s.name.trim().toLowerCase()))
        )?.stops ?? candidateHistoryPool.slice(0, 6);

      const finalPool = (matched.length > 0 ? matched : fallbackEarlier).slice(0, 6);
      const ordered = optimizeWalkingOrder(routingOrigin, finalPool, {
        reports: mergedReports,
        profile: activeProfile,
        pace: session.preferences.pace,
      });

      const grouped =
        ordered.length >= 4
          ? groupStopsIntoBlocks(ordered, routingOrigin)
          : { stops: ordered, groups: [] as StopGroupSummary[] };
      const finalStops = grouped.stops;
      const transitSuggestion = computeTransitSuggestion(finalStops, routingOrigin);

      session.activeStops = finalStops;
      const restoredTheme =
        finalStops.length === 1 ? finalStops[0].name : 'Discussed Stops Route';
      session.activeTourTheme = restoredTheme;
      sessionManager.updateConversationState(session, {
        lastAddedStopNames: finalStops.map((s) => s.name),
        lastQuery: rawQueryInput,
        lastIntent: queryIntent,
      });

      const speech = enforceConciseSpeech(
        `Sorry about adding unrelated places. Back to the stops we discussed: ${finalStops.map((s) => s.name).join(' → ')}.`,
        2
      );
      sessionManager.appendTurn(session, rawQueryInput, speech, {
        userLowConfidence: input.lowConfidence,
      });

      return {
        sessionId: session.id,
        speech,
        locations: finalStops,
        resultMode: finalStops.length === 1 ? 'single' : 'tour',
        intent: 'recommendations',
        language: session.language || 'English',
        tourTheme: restoredTheme,
        routeMutation: 'replace_all',
        uiDirectives: { clearOptions: true },
        followUpSuggestions: ['Optimize order', 'Start walk', 'Remove a stop'],
        preferences: session.preferences,
        providerUsed: 'local',
        latencyMs: Date.now() - startedAt,
        groups: grouped.groups.length > 0 ? grouped.groups : undefined,
        transitSuggestion,
        metrics: session.metrics,
      };
    }
  }

  // Handle "replan my route so I can visit every place one by one" /
  // "show me all of them at once in my map so I can know in which order should I go"
  if (mode === 'tour' && isReplanOrOrderExistingRequest(rawQueryInput) && !input.feedbackCorrection) {
    const lastShownByKey = new Map(
      (session.conversationState.lastShownStops ?? []).map((s) => [s.name.trim().toLowerCase(), s])
    );
    const resolvedOptionStops: LandmarkStop[] = effectiveShownOptions
      .map((o) => {
        const stored = lastShownByKey.get(o.name.trim().toLowerCase());
        if (stored) return stored;
        if (typeof o.latitude === 'number' && typeof o.longitude === 'number') {
          return {
            id: o.id,
            name: o.name,
            latitude: o.latitude,
            longitude: o.longitude,
            rating: o.rating,
            userRatingCount: o.userRatingCount,
            primaryType: o.primaryType,
            address: o.address,
            hasWikipedia: o.hasWikipedia,
            fameScore: o.fameScore,
          } satisfies LandmarkStop;
        }
        return null;
      })
      .filter((s): s is LandmarkStop => Boolean(s))
      .filter((s) =>
        isTouristWorthy(s, {
          query: rawQueryInput,
          cityName: effectiveCityName || input.cityName,
          excludeCategories: session.preferences.excludeCategories,
        })
      );

    const candidateCombined: LandmarkStop[] = [];
    const seenKeys = new Set<string>();
    const activeClean = session.activeStops.filter((s) =>
      isTouristWorthy(s, {
        query: rawQueryInput,
        cityName: effectiveCityName || input.cityName,
        excludeCategories: session.preferences.excludeCategories,
      })
    );
    const baseActive = activeClean.length > 0 ? activeClean : session.activeStops;

    for (const s of [...baseActive, ...resolvedOptionStops]) {
      const k = s.name.trim().toLowerCase();
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      candidateCombined.push(s);
    }

    if (candidateCombined.length > 0) {
      const capped = candidateCombined.slice(0, 8);
      const ordered = optimizeWalkingOrder(routingOrigin, capped, {
        reports: mergedReports,
        profile: activeProfile,
        pace: session.preferences.pace,
      });

      const grouped =
        ordered.length >= 4
          ? groupStopsIntoBlocks(ordered, routingOrigin)
          : { stops: ordered, groups: [] as StopGroupSummary[] };
      const finalStops = grouped.stops;
      const transitSuggestion = computeTransitSuggestion(finalStops, routingOrigin);

      if (session.activeStops.length > 0) {
        sessionManager.archiveRoute(session, session.activeStops, session.activeTourTheme);
      }
      session.activeStops = finalStops;
      const theme = `${effectiveCityName || input.cityName || 'Area'} Combined Route`;
      session.activeTourTheme = theme;
      sessionManager.archiveRoute(session, finalStops, theme);
      appendToRecentDiscussedStops(session, finalStops);
      sessionManager.updateConversationState(session, {
        shownOptions: [],
        lastAddedStopNames: finalStops.map((s) => s.name),
        lastQuery: rawQueryInput,
        lastIntent: queryIntent,
      });

      const speech = enforceConciseSpeech(
        `Ordered all ${finalStops.length} discussed places on your map: ${finalStops.map((s) => s.name).join(' → ')}.`,
        2
      );
      sessionManager.appendTurn(session, rawQueryInput, speech, {
        userLowConfidence: input.lowConfidence,
      });

      return {
        sessionId: session.id,
        speech,
        locations: finalStops,
        resultMode: finalStops.length === 1 ? 'single' : 'tour',
        intent: 'recommendations',
        language: session.language || 'English',
        tourTheme: theme,
        routeMutation: 'replace_all',
        uiDirectives: { clearOptions: true },
        followUpSuggestions: ['Start walk', 'Make route quieter', 'Remove a stop'],
        preferences: session.preferences,
        providerUsed: 'local',
        latencyMs: Date.now() - startedAt,
        groups: grouped.groups.length > 0 ? grouped.groups : undefined,
        transitSuggestion,
        metrics: session.metrics,
      };
    }
  }

  // Handle direct "Call" voice/chat command honestly using verified phone numbers
  if (
    mode === 'tour' &&
    /^\s*(?:call|phone|ring|dial)(?:\s+(?:them|it|now|please|this place|the (?:pharmacy|restaurant|hotel|shop)))?\s*[.!?]*$/i.test(
      rawQueryInput
    )
  ) {
    const targetStop = session.activeStops[0];
    const speech = targetStop
      ? targetStop.phoneNumber
        ? `You can call ${targetStop.name} at ${targetStop.phoneNumber} using the Call button on its card.`
        : `No phone number is listed for ${targetStop.name} here. Tap Photos & Reviews on its card to check contact details on Google Maps.`
      : 'Select a place first, then tap the Call button on its card if a phone number is available.';
    sessionManager.appendTurn(session, rawQueryInput, speech, {
      userLowConfidence: input.lowConfidence,
    });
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
      metrics: session.metrics,
    };
  }

  // Handle restoring an earlier or saved route
  const restoredRoute =
    mode === 'tour' ? detectRouteRestoreIntent(rawQueryInput, session.savedRoutes) : null;
  if (restoredRoute && restoredRoute.stops.length > 0) {
    if (session.activeStops.length > 0) {
      sessionManager.archiveRoute(session, session.activeStops, session.activeTourTheme);
    }
    session.activeStops = restoredRoute.stops;
    session.activeTourTheme = restoredRoute.label;
    const speech = `Restored your saved route "${restoredRoute.label}" (${restoredRoute.stops.map((s) => s.name).join(' → ')}).`;
    sessionManager.appendTurn(session, rawQueryInput, speech, {
      userLowConfidence: input.lowConfidence,
    });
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
      metrics: session.metrics,
    };
  }

  // Handle UX-2/UX-5 Option Reference Resolution against shown A-D cards!
  // ("which one is the famous temple? select that and show me the route", "option B", "the second one")
  const refKind = queryIntent.referenceResolution.kind;
  if (
    mode === 'tour' &&
    effectiveShownOptions.length > 0 &&
    (refKind === 'best_famous' || refKind === 'option_letter' || refKind === 'option_index')
  ) {
    const scoredShown = rankCandidatesByProminence(
      effectiveShownOptions.map((o) => ({
        ...o,
        hasWikipedia: o.hasWikipedia,
      })),
      { photoFocus: queryIntent.photoFocus }
    );
    const highestFameId = scoredShown[0]?.id;

    let chosenSummary: ShownOptionSummary | undefined;
    if (refKind === 'option_letter' && queryIntent.referenceResolution.letter) {
      chosenSummary = effectiveShownOptions.find(
        (o) => o.letter.toUpperCase() === queryIntent.referenceResolution.letter
      );
    } else if (
      refKind === 'option_index' &&
      typeof queryIntent.referenceResolution.index === 'number'
    ) {
      chosenSummary = effectiveShownOptions[queryIntent.referenceResolution.index];
    } else {
      chosenSummary = scoredShown[0];
    }

    if (chosenSummary) {
      // Look up full candidate details in session saved/active or fetch by text to preserve exact coords
      const storedMatch = [
        ...session.activeStops,
        ...session.savedRoutes.flatMap((r) => r.stops),
      ].find((s) => s.id === chosenSummary!.id || s.name.toLowerCase() === chosenSummary!.name.toLowerCase());

      let resolvedOptionStop: LandmarkStop | null = storedMatch ?? null;
      if (!resolvedOptionStop) {
        const fetched = await doSearchPlaceByText(
          `${chosenSummary.name} ${effectiveCityName}`.trim(),
          coords.lat,
          coords.lng
        ).catch(() => null);
        if (fetched) {
          resolvedOptionStop = placesCandidateToLandmarkStop(fetched, {
            photoFocus: queryIntent.photoFocus,
          });
        }
      }

      if (resolvedOptionStop) {
        const distMeters =
          typeof chosenSummary.distanceMeters === 'number' && chosenSummary.distanceMeters > 0
            ? chosenSummary.distanceMeters
            : Math.round(
                haversineDistanceMeters(routingOrigin, {
                  lat: resolvedOptionStop.latitude,
                  lng: resolvedOptionStop.longitude,
                })
              );
        const walkMinutes =
          typeof chosenSummary.minutes === 'number' && chosenSummary.minutes > 0
            ? chosenSummary.minutes
            : estimateWalkingMinutes(distMeters, metersPerMinute);

        const scoredEntry = scoredShown.find((s) => s.id === chosenSummary!.id) ?? scoredShown[0];
        const finalChosen: LandmarkStop = {
          ...resolvedOptionStop,
          id: chosenSummary.id || resolvedOptionStop.id,
          name: chosenSummary.name || resolvedOptionStop.name,
          legDistanceMeters: distMeters,
          walkingMinutesFromPrev: walkMinutes,
          fameScore: scoredEntry?.fameScore ?? chosenSummary.fameScore,
          whyFamous: scoredEntry?.whyFamous ?? buildWhyFamous(chosenSummary, effectiveShownOptions),
          isMostFamous: chosenSummary.id === highestFameId,
          hasWikipedia: Boolean(chosenSummary.hasWikipedia || resolvedOptionStop.hasWikipedia),
        };

        const updatedOptions: LandmarkStop[] = effectiveShownOptions.map((o) => {
          const sMatch = scoredShown.find((x) => x.id === o.id);
          return {
            id: o.id,
            name: o.name,
            latitude: o.id === finalChosen.id ? finalChosen.latitude : coords.lat,
            longitude: o.id === finalChosen.id ? finalChosen.longitude : coords.lng,
            rating: o.rating,
            userRatingCount: o.userRatingCount,
            primaryType: o.primaryType,
            address: o.address,
            hasWikipedia: o.hasWikipedia,
            legDistanceMeters: o.distanceMeters,
            walkingMinutesFromPrev: o.minutes,
            fameScore: sMatch?.fameScore ?? o.fameScore,
            whyFamous: sMatch?.whyFamous ?? buildWhyFamous(o, effectiveShownOptions),
            isMostFamous: o.id === highestFameId,
          };
        });

        const whyStr = finalChosen.whyFamous ? ` (${finalChosen.whyFamous})` : '';
        const speech = enforceConciseSpeech(
          `${finalChosen.name} (${chosenSummary.letter}) is the standout pick${whyStr} — ${formatDistance(distMeters)}, ~${walkMinutes} min walk. Route shown.`,
          2
        );

        sessionManager.appendTurn(session, rawQueryInput, speech, {
          userLowConfidence: input.lowConfidence,
        });
        session.activeStops = [finalChosen];
        session.activeTourTheme = finalChosen.name;
        sessionManager.updateConversationState(session, {
          lastAddedStopNames: [finalChosen.name],
          lastQuery: rawQueryInput,
          lastIntent: queryIntent,
        });

        return {
          sessionId: session.id,
          speech,
          locations: [finalChosen],
          resultMode: 'single',
          autoSelectedOptionId: finalChosen.id,
          updatedOptions,
          intent: 'recommendations',
          language: session.language || 'English',
          tourTheme: finalChosen.name,
          estimatedWalkMinutes: walkMinutes,
          routeMutation: 'replace_all',
          followUpSuggestions: ['Tell me its story', 'Find another famous spot', 'Add a cafe nearby'],
          preferences: session.preferences,
          providerUsed: 'local',
          latencyMs: Date.now() - startedAt,
          metrics: session.metrics,
        };
      }
    }
  }

  const activeReportsSummary = mergedReports.slice(0, 15).map((r) => ({
    category: r.category,
    severity: r.severity,
    distanceMeters: Math.round(
      haversineDistanceMeters(routingOrigin, { lat: r.latitude, lng: r.longitude })
    ),
    note: r.note,
  }));

  let quotaExceeded = false;

  const openGreeting = mode === 'tour' ? isOpenTripGreeting(rawQueryInput) : { isOpen: false };
  if (openGreeting.isOpen && session.activeStops.length === 0) {
    const place = openGreeting.destination || input.cityName;
    const prefLang =
      session.preferences.preferredLanguage && session.preferences.preferredLanguage !== 'Auto'
        ? session.preferences.preferredLanguage
        : session.language || 'English';
    if (prefLang === 'English') {
      const speech = `I'd love to help you explore ${place}! What kinds of spots are you in the mood for—temples, local food, photo viewpoints, or famous landmarks?`;
      sessionManager.appendTurn(session, rawQueryInput, speech, {
        userLowConfidence: input.lowConfidence,
      });
      return {
        sessionId: session.id,
        speech,
        locations: [],
        intent: 'clarify',
        language: 'English',
        followUpSuggestions: [
          `Famous landmarks in ${place}`,
          'Instagram photo spots',
          'Famous temples nearby',
        ],
        preferences: session.preferences,
        providerUsed: 'local',
        latencyMs: Date.now() - startedAt,
        metrics: session.metrics,
      };
    }
  }

  // Deterministic mutation hint (includes UX-2 "remove this" resolution via lastAddedStopNames!)
  const uiDirectivesHint = mode === 'tour' ? parseUiDirectives(effectiveQuery) : null;
  const mutationHint =
    mode === 'tour'
      ? parseRouteMutationIntent(effectiveQuery, input.activeStopNames ?? [], {
          lastAddedStopNames: effectiveLastAddedNames,
          shownOptions: effectiveShownOptions,
        })
      : null;

  // Instant zero-question removal when user says "remove this, I don't want this" or "remove Stop X"
  if (mode === 'tour' && mutationHint?.mutation === 'remove_stops') {
    const removedNames = mutationHint.removeStopNames;
    const keptNames = mutationHint.keepStopNames;
    session.activeStops = session.activeStops.filter(
      (s) => !removedNames.some((r) => r.toLowerCase() === s.name.toLowerCase())
    );
    const remainingLastAdded = effectiveLastAddedNames.filter(
      (n) => !removedNames.some((r) => r.toLowerCase() === n.toLowerCase())
    );
    sessionManager.updateConversationState(session, {
      lastAddedStopNames: remainingLastAdded,
      lastRemovedStopName: removedNames[0],
      lastQuery: rawQueryInput,
      lastIntent: queryIntent,
    });
    const speech = enforceConciseSpeech(
      removedNames.length === 1
        ? `Removed ${removedNames[0]} from your route. Tap Undo if you want it back.`
        : `Removed ${removedNames.join(', ')} from your route.`,
      2
    );
    sessionManager.appendTurn(session, rawQueryInput, speech, {
      userLowConfidence: input.lowConfidence,
    });
    return {
      sessionId: session.id,
      speech,
      locations: [],
      intent: 'recommendations',
      language: session.language || 'English',
      routeMutation: 'remove_stops',
      keepStopNames: keptNames,
      removeStopNames: removedNames,
      followUpSuggestions: ['Optimize order', 'Find another spot', 'Quiet route'],
      preferences: session.preferences,
      providerUsed: 'local',
      latencyMs: Date.now() - startedAt,
      metrics: session.metrics,
    };
  }

  // In-place single-stop swap: "find me a different cafe", "replace stop 2"
  const explicitSwapPhrase = /\b(replace|swap|change|switch|skip|different|instead)\b/i.test(
    rawQueryInput
  );
  const asksMoreOptions =
    mode === 'tour' &&
    (input.activeStopNames?.length ?? 0) > 0 &&
    !explicitSwapPhrase &&
    queryIntent.distancePreference !== 'any' &&
    /\b(another|other|more|else|options?|alternatives?)\b/i.test(rawQueryInput) &&
    !/\b(add|append|include)\b/i.test(rawQueryInput);
  const replaceReq =
    mode === 'tour' && (input.activeStopNames?.length ?? 0) > 0 && !asksMoreOptions
      ? parseReplaceStopRequest(rawQueryInput)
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
            .some((w: string) => w.length >= 3 && n.toLowerCase().includes(w))
        ) ??
        input.activeStopNames[input.activeStopNames.length - 1];

    if (targetName) {
      const searchLabel = replaceReq.stopNumber
        ? `${targetName} alternative near ${input.cityName}`
        : `${replaceReq.targetText} near ${input.cityName}`;
      try {
        const alternatives = await doFindAlternatives({
          query: searchLabel,
          latitude: routingOrigin.lat,
          longitude: routingOrigin.lng,
          excludeNames: [...input.activeStopNames, ...session.preferences.visited],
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
          const mins = estimateWalkingMinutes(distM, metersPerMinute);
          const speech = enforceConciseSpeech(
            `Swapped ${targetName} for ${replacement.name}, ${formatDistance(distM)} (~${mins} min walk)${replacement.rating ? `, rated ${replacement.rating.toFixed(1)}★` : ''}.`,
            2
          );
          sessionManager.appendTurn(session, rawQueryInput, speech, {
            userLowConfidence: input.lowConfidence,
          });
          sessionManager.updateConversationState(session, {
            lastAddedStopNames: [replacement.name],
            lastRemovedStopName: targetName,
          });
          return {
            sessionId: session.id,
            speech,
            locations: [{ ...replacement, legDistanceMeters: distM, walkingMinutesFromPrev: mins }],
            resultMode: 'single',
            intent: 'recommendations',
            language: session.language || 'English',
            routeAction: 'replace_stop',
            replaceTargetName: targetName,
            followUpSuggestions: ['Swap another stop', 'Make route quieter', 'Optimize order'],
            preferences: session.preferences,
            providerUsed: 'local',
            latencyMs: Date.now() - startedAt,
            metrics: session.metrics,
          };
        }
      } catch (err) {
        if (err instanceof MapsQuotaError) {
          quotaExceeded = true;
        }
      }
    }
  }

  // Parse explicit pre-defined Start -> End journey endpoints
  const journeyEndpoints = mode === 'tour' ? parseJourneyEndpoints(rawQueryInput) : null;
  let anchoredStartStop: LandmarkStop | null = null;
  let anchoredEndStop: LandmarkStop | null = null;

  if (journeyEndpoints && !quotaExceeded) {
    const [startRes, endRes] = await Promise.allSettled([
      journeyEndpoints.startPlace
        ? doSearchPlaceByText(
            `${journeyEndpoints.startPlace} ${explicitlyNamesRemotePlace ? '' : input.cityName}`.trim(),
            explicitlyNamesRemotePlace ? undefined : coords.lat,
            explicitlyNamesRemotePlace ? undefined : coords.lng
          )
        : Promise.resolve(null),
      journeyEndpoints.endPlace
        ? doSearchPlaceByText(
            `${journeyEndpoints.endPlace} ${explicitlyNamesRemotePlace ? '' : input.cityName}`.trim(),
            explicitlyNamesRemotePlace ? undefined : coords.lat,
            explicitlyNamesRemotePlace ? undefined : coords.lng
          )
        : Promise.resolve(null),
    ]);

    if (startRes.status === 'fulfilled' && startRes.value) {
      anchoredStartStop = {
        ...placesCandidateToLandmarkStop(startRes.value),
        isAnchoredStart: true,
      };
    }
    if (endRes.status === 'fulfilled' && endRes.value) {
      anchoredEndStop = {
        ...placesCandidateToLandmarkStop(endRes.value),
        isAnchoredEnd: true,
      };
    }
  }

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
          15_000,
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
      : queryIntent.distancePreference === 'any'
        ? 15_000
        : 4500;

  const wikiTarget = input.targetStopName || effectiveCityName || input.cityName;
  const shouldSearchText = mode === 'tour' && effectiveQuery.trim().length > 2;
  const isBroadSightseeingQuery =
    /\b(visit|explore|sightseeing|famous|landmarks|attractions|places to visit|things to do|walking tour|plan (?:a|my) walk|hidden gems|quiet walk|lively walk|tourism|tourist|roam|instagram|photo\s*spots?|good\s+views?|nice\s+views?|monuments?)\b/i.test(
      effectiveQuery
    ) && !/\b(pharmacy|pharmachy|pharmcy|farmacy|pharamcy|pharmasy|phrmacy|aushadhi|chemist|hospital|clinic|cafe|coffee|restaurant|dinner|lunch|eat|food|hotel|atm|bank|water|toilet|park|museum|temple|mandir|church|mosque|grocery|supermarket|bakery|bar|school|college|mall|shop|store|cinema|gym|library)\b/i.test(
      effectiveQuery
    );

  let rawTextQuery =
    mutationHint?.addQuery
      ? mutationHint.addQuery
      : activeProfile === 'quiet' &&
          detectedFeedback.isComplaintAboutCurrentRoute &&
          session.activeStops.length > 0
        ? `quiet park garden pedestrian lane ${effectiveCityName}`.trim()
        : effectiveQuery;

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

  const excludeLowerSet = new Set<string>([
    ...session.preferences.visited.map((v) => v.trim().toLowerCase()),
    ...(asksMoreOptions || queryIntent.excludeShown
      ? [
          ...(input.activeStopNames ?? []).map((n) => n.trim().toLowerCase()),
          ...effectiveShownOptions.map((o) => o.name.trim().toLowerCase()),
        ]
      : []),
  ]);

  let enrichedSearchQuery = textSearchQuery;
  if (
    (asksMoreOptions || queryIntent.excludeShown) &&
    enrichedSearchQuery.split(/\s+/).filter(Boolean).length <= 1 &&
    /\b(one|option|options|place|places|else|more|temple)\b/i.test(enrichedSearchQuery)
  ) {
    const priorTopic = [...session.conversation]
      .reverse()
      .find(
        (t) =>
          t.role === 'user' &&
          !/\b(another|other|more|else|call|remove|which)\b/i.test(t.content) &&
          t.content.trim().length > 3
      )?.content;
    if (priorTopic) {
      enrichedSearchQuery = extractCoreSearchTopic(priorTopic);
    }
  }
  const effectiveCategoryTypes =
    categoryGoogleTypes ??
    (asksMoreOptions || queryIntent.excludeShown
      ? matchCategoryGoogleTypes(enrichedSearchQuery)
      : undefined);

  const skipPlaceSearch =
    mode === 'tour' &&
    Boolean(
      (uiDirectivesHint && !mutationHint?.addQuery && effectiveQuery.trim().split(/\s+/).length <= 8) ||
        (mutationHint?.mutation === 'keep_and_update' && !mutationHint.addQuery)
    );
  const needNearbyUpfront =
    mode === 'tour' && !skipPlaceSearch && (isBroadSightseeingQuery || !shouldSearchText);
  const effectiveCorridorRadius = tooFarComplaint
    ? 3000
    : queryIntent.distancePreference === 'any'
      ? 15_000
      : corridorRadius;

  const [textListResult, initialNearbyResult, wikiResult] = await Promise.allSettled([
    !skipPlaceSearch && shouldSearchText && (!isBroadSightseeingQuery || Boolean(mutationHint?.addQuery))
      ? doSearchPlacesList(
          enrichedSearchQuery,
          searchCoords.lat,
          searchCoords.lng,
          12,
          effectiveCorridorRadius
        )
      : Promise.resolve([] as PlacesCandidate[]),
    needNearbyUpfront
      ? doSearchNearby(
          searchCoords.lat,
          searchCoords.lng,
          effectiveCorridorRadius,
          effectiveCategoryTypes
        )
      : Promise.resolve([] as PlacesCandidate[]),
    wikiTarget && wikiTarget !== 'No location set'
      ? deps?.getWikipediaSummary
        ? doGetWikiSummary(wikiTarget, mode === 'story' ? mapCoords : searchCoords).then((extract) =>
            extract
              ? ({
                  title: wikiTarget,
                  extract,
                  url: `https://en.wikipedia.org/wiki/${encodeURIComponent(wikiTarget.replace(/\s+/g, '_'))}`,
                } satisfies VerifiedWikipediaStory)
              : null
          )
        : getVerifiedWikipediaStory(wikiTarget, mode === 'story' ? mapCoords : searchCoords, {
            cityName: effectiveCityName || input.cityName,
          })
      : Promise.resolve(null as VerifiedWikipediaStory | null),
  ]);

  const combinedPlacesMap = new Map<string, PlacesCandidate>();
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

  if (mode === 'tour' && !needNearbyUpfront && combinedPlacesMap.size < 2) {
    try {
      const extraNearby = await doSearchNearby(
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

  // Filter & rank candidate pool consistently (never let chowks/junctions sneak into sightseeing/famous/photo pools)
  const rawCombined = Array.from(combinedPlacesMap.values());
  const excludeCats = [
    ...(session.preferences.excludeCategories ?? []),
    ...queryIntent.excludeCategories,
  ];
  const filteredPlaces = rawCombined.filter((p) =>
    isTouristWorthy(p, {
      query: effectiveQuery,
      cityName: effectiveCityName || input.cityName,
      requestedTypes: effectiveCategoryTypes,
      photoFocus: queryIntent.photoFocus,
      excludeCategories: excludeCats,
    })
  );
  const poolAfterFilter = filteredPlaces.length > 0 ? filteredPlaces : rawCombined;

  const anchorOrigin = anchoredStartStop
    ? { lat: anchoredStartStop.latitude, lng: anchoredStartStop.longitude }
    : routingOrigin;

  const orderedNearby =
    queryIntent.rankBy === 'prominence'
      ? rankCandidatesByProminence(poolAfterFilter, { photoFocus: queryIntent.photoFocus })
      : [...poolAfterFilter].sort(
          (a, b) =>
            haversineDistanceMeters(anchorOrigin, { lat: a.latitude, lng: a.longitude }) -
            haversineDistanceMeters(anchorOrigin, { lat: b.latitude, lng: b.longitude })
        );

  const nearbyLandmarks = orderedNearby.slice(0, 20);
  const verifiedWiki = wikiResult.status === 'fulfilled' ? wikiResult.value : null;
  const wikiSummary = verifiedWiki?.extract ?? '';
  const localNotes =
    mode === 'story' ? [] : getLocalInsightsForLocation(effectiveCityName || input.cityName);

  // Strict zero-fabrication story gate:
  // If mode === 'story' and we have NO verified Wikipedia extract, NO editorial overview,
  // and NO verified visitor reviews, NEVER call an LLM (which would invent fake stories by name).
  if (mode === 'story' && !wikiSummary.trim() && !focusedPlaceInfo.trim()) {
    const targetLabel = input.targetStopName || effectiveCityName || input.cityName || 'this place';
    const typePart = input.stopContext?.primaryType
      ? ` (${input.stopContext.primaryType.replace(/_/g, ' ')})`
      : '';
    const addrPart = input.stopContext?.address ? ` at ${input.stopContext.address}` : '';
    const hoursPart = input.stopContext?.openingHours
      ? ` Listed hours: ${input.stopContext.openingHours}.`
      : '';
    const honestSpeech = `No verified history or background story is on record for ${targetLabel}${typePart}${addrPart}.${hoursPart} Tap Photos & Reviews to check live details on Maps.`;
    return {
      sessionId: session.id,
      speech: honestSpeech,
      locations: [],
      resultMode: 'single',
      intent: 'info',
      language: session.language || 'English',
      followUpSuggestions: ['Find nearby spots', 'Add to route'],
      preferences: session.preferences,
      providerUsed: 'local',
      latencyMs: Date.now() - startedAt,
      metrics: session.metrics,
      storyVerified: false,
    };
  }

  const resolvedCityLabel = effectiveCityName || input.cityName || 'the selected area';
  const groqKey = getGroqApiKey();
  const geminiKey = sanitizeApiKey(process.env.GEMINI_API_KEY);
  const openaiKey = sanitizeApiKey(process.env.OPENAI_API_KEY);

  let providerUsed: AiProviderId = 'local';
  let providerNotice: string | undefined;
  let plan: RawGuideOutput;

  const commonParams = {
    query: rawQueryInput,
    cityLabel: resolvedCityLabel,
    lat: searchCoords.lat,
    lng: searchCoords.lng,
    originLat: anchorOrigin.lat,
    originLng: anchorOrigin.lng,
    metersPerMinute,
    queryIntent,
    session,
    mode,
    routeProfile: activeProfile,
    targetStopName: input.targetStopName,
    nearbyLandmarks,
    activeReportsSummary,
    focusedPlaceInfo,
    wikiSummary,
    localNotes,
    activeStopNames: input.activeStopNames ?? [],
    lastAddedStopNames: effectiveLastAddedNames,
    shownOptions: effectiveShownOptions,
  };

  const runLocalFallback = () =>
    generateLocalFreeGuidePlan({
      query: rawQueryInput,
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
      lastAddedStopNames: effectiveLastAddedNames,
      shownOptions: effectiveShownOptions,
      visitedNames: session.preferences.visited,
      excludeCategories: excludeCats,
      metersPerMinute,
      originLat: anchorOrigin.lat,
      originLng: anchorOrigin.lng,
    });

  const runGroq = () =>
    generateGuidePlanWithGroq({
      ...commonParams,
      apiKey: groqKey,
      mutationHint,
    });

  const runGemini = () => generateGuidePlanWithGemini(commonParams);
  const runOpenAI = () => generateGuidePlanWithOpenAI(commonParams);

  if (deps?.customAiPlanner) {
    try {
      providerUsed = 'gemini';
      plan = await deps.customAiPlanner(buildUnifiedPromptContext(commonParams));
    } catch {
      providerUsed = 'local';
      plan = runLocalFallback();
    }
  } else {
    const cloudQueue = buildCloudProviderOrder(input.preferredProvider, {
      groq: Boolean(groqKey),
      gemini: Boolean(geminiKey),
      openai: Boolean(openaiKey),
    });

    let succeeded = false;
    let lastNotice: string | undefined;
    let fallbackPlan: RawGuideOutput | undefined;

    for (const candidate of cloudQueue) {
      try {
        if (candidate === 'groq') {
          fallbackPlan = await runGroq();
          providerUsed = 'groq';
        } else if (candidate === 'gemini') {
          fallbackPlan = await runGemini();
          providerUsed = 'gemini';
        } else {
          fallbackPlan = await runOpenAI();
          providerUsed = 'openai';
        }
        succeeded = true;
        providerNotice = undefined;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (candidate === 'groq') {
          if (msg === 'GROQ_API_KEY_INVALID') {
            lastNotice =
              'The configured Groq server API key was rejected (Invalid API Key). Using fallback mode for now.';
          } else if (err instanceof GroqQuotaError) {
            lastNotice =
              'Groq free-tier rate limit reached briefly. Using fallback mode for this request.';
          } else {
            lastNotice =
              'Could not reach Groq right now. Using fallback mode for this request.';
          }
        } else if (isQuotaErrorMessage(msg)) {
          lastNotice = `${candidate === 'openai' ? 'OpenAI' : 'Gemini'} quota reached briefly. Using fallback mode for this request.`;
        }
      }
    }

    if (succeeded && fallbackPlan) {
      plan = fallbackPlan;
    } else {
      providerUsed = 'local';
      providerNotice = lastNotice;
      plan = runLocalFallback();
    }
  }

  const resolvedLanguage =
    (!session.preferences.preferredLanguage || session.preferences.preferredLanguage === 'Auto') &&
    sharedIsLikelyEnglishInput(rawQueryInput)
      ? 'English'
      : plan.language || session.language || 'English';
  let resolvedIntent = normalizeIntent(plan.intent, mode === 'story' ? 'info' : 'recommendations');
  session.language = resolvedLanguage;

  if (resolvedIntent === 'clarify') {
    session.metrics.clarificationCount += 1;
  }

  if (resolvedIntent === 'reset' && mode === 'tour') {
    session = sessionManager.reset(session.id);
    return {
      sessionId: session.id,
      speech:
        plan.speech ||
        "Sure! Let's start fresh. Tell me what you'd like to explore next.",
      locations: [],
      intent: 'reset',
      language: session.language,
      followUpSuggestions: [
        'Famous landmarks nearby',
        'Instagram photo spots',
        'Plan a local walk',
      ],
      preferences: session.preferences,
      providerUsed,
      latencyMs: Date.now() - startedAt,
      metrics: session.metrics,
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

  const finalMutation: RouteMutationType | undefined =
    asksMoreOptions && !mutationHint?.mutation
      ? 'replace_all'
      : plan.routeMutation === 'modify_only' && (asksMoreOptions || namesMentionedInSpeech.length > 0)
        ? 'replace_all'
        : plan.routeMutation ?? mutationHint?.mutation;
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

  let resolvedStops: LandmarkStop[] = [];
  let alternativeOptions: LandmarkStop[] = [];
  let finalResultMode: ResultDisplayMode = queryIntent.mode;
  let finalSpeech = plan.speech;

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
    mode === 'tour' && asksMoreOptions && nearbyLandmarks.length > 0;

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
          p.name.toLowerCase().includes(lower) || lower.includes(p.name.toLowerCase())
      );
    };

    const draftStops = await Promise.all(
      effectiveRecommendedNames.map(async (rawName): Promise<LandmarkStop | null> => {
        const directMatch = findLocalMatch(rawName);
        if (directMatch) {
          return placesCandidateToLandmarkStop(directMatch, {
            photoFocus: queryIntent.photoFocus,
            peers: nearbyLandmarks,
          });
        }

        try {
          const queryStr = explicitlyNamesRemotePlace
            ? rawName
            : `${rawName} near ${input.cityName}`;
          const textMatch = await doSearchPlaceByText(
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
          if (excludeLowerSet.has(textMatch.name.trim().toLowerCase())) {
            return null;
          }
          return placesCandidateToLandmarkStop(textMatch, {
            photoFocus: queryIntent.photoFocus,
            peers: nearbyLandmarks,
          });
        } catch (err) {
          if (err instanceof MapsQuotaError) quotaExceeded = true;
          return null;
        }
      })
    );

    const deduped = new Map<string, LandmarkStop>();
    for (const s of draftStops) {
      if (s && !deduped.has(s.name.toLowerCase())) {
        // Filter out generic chowks/junctions if AI picked one in sightseeing/photo/famous mode
        if (
          !isTouristWorthy(s, {
            query: effectiveQuery,
            cityName: effectiveCityName || input.cityName,
            requestedTypes: effectiveCategoryTypes,
            photoFocus: queryIntent.photoFocus,
            excludeCategories: excludeCats,
          })
        ) {
          continue;
        }
        deduped.set(s.name.toLowerCase(), s);
      }
    }

    const maxWalkRadiusMeters =
      anchoredStartStop || anchoredEndStop
        ? 25_000
        : queryIntent.distancePreference === 'any'
          ? 16_000
          : 8_000;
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

    const localFallbackPool = nearbyLandmarks.filter(
      (p, idx, arr) =>
        !excludeLowerSet.has(p.name.trim().toLowerCase()) &&
        arr.findIndex((x) => x.name.toLowerCase() === p.name.toLowerCase()) === idx &&
        haversineDistanceMeters(searchCoords, { lat: p.latitude, lng: p.longitude }) <=
          (queryIntent.distancePreference === 'any' ? 16_000 : 7_500)
    );

    const targetTourCap = queryIntent.wantsAll ? 6 : Math.max(4, queryIntent.targetCount || 4);

    if (
      (candidateStops.length === 0 ||
        (finalResultMode === 'tour' &&
          !anchoredStartStop &&
          !anchoredEndStop &&
          candidateStops.length < (queryIntent.wantsAll ? 5 : 2))) &&
      localFallbackPool.length > 0 &&
      (resolvedIntent === 'recommendations' || asksMoreOptions)
    ) {
      const cap =
        finalResultMode === 'single'
          ? 1
          : finalResultMode === 'choose_one'
            ? 4
            : targetTourCap;
      const existingLower = new Set(candidateStops.map((s) => s.name.toLowerCase()));
      const additions = localFallbackPool
        .filter((p) => !existingLower.has(p.name.toLowerCase()))
        .slice(0, Math.max(0, cap - candidateStops.length))
        .map((p) =>
          placesCandidateToLandmarkStop(p, {
            photoFocus: queryIntent.photoFocus,
            peers: localFallbackPool,
          })
        );
      if (candidateStops.length === 0 && additions.length > 0) {
        backfilledLocalWalk = true;
      }
      candidateStops = [...candidateStops, ...additions];
    }

    if (anchoredStartStop || anchoredEndStop) {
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
      if (candidateStops.length > 1 && queryIntent.distancePreference !== 'any') {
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

      finalResultMode =
        asksMoreOptions && candidateStops.length >= 1
          ? 'choose_one'
          : resolveFinalResultMode(queryIntent, plan.resultMode, candidateStops.length);

      if (finalResultMode === 'single') {
        const withDistances = candidateStops.map((s) => toDirectStop(s, clusterAnchor));
        if (queryIntent.rankBy === 'prominence') {
          withDistances.sort((a, b) => (b.fameScore ?? 0) - (a.fameScore ?? 0));
        } else if (queryIntent.preferNearest) {
          withDistances.sort(
            (a, b) => (a.legDistanceMeters ?? Infinity) - (b.legDistanceMeters ?? Infinity)
          );
          const walkableMatches = withDistances.filter(
            (s) => (s.legDistanceMeters ?? Infinity) <= 6000
          );
          if (walkableMatches.length > 0) {
            withDistances.splice(0, withDistances.length, ...walkableMatches);
          }
        }

        const primary = withDistances[0];
        const backupsMap = new Map<string, LandmarkStop>();
        for (const extra of withDistances.slice(1)) {
          if (primary && extra.name.toLowerCase() !== primary.name.toLowerCase()) {
            backupsMap.set(extra.name.toLowerCase(), extra);
          }
        }

        if (primary) {
          resolvedStops = [{ ...primary, isMostFamous: queryIntent.rankBy === 'prominence' }];
          alternativeOptions = Array.from(backupsMap.values()).slice(0, 3);
        } else {
          resolvedStops = [];
          alternativeOptions = [];
          finalSpeech = `I couldn't find a mapped local match near ${resolvedCityLabel}. Try switching to the Nearby tab or zooming in and dropping a pin.`;
        }
      } else if (finalResultMode === 'choose_one') {
        const directOptions = candidateStops.map((s) => toDirectStop(s, clusterAnchor));
        if (queryIntent.rankBy === 'prominence') {
          directOptions.sort((a, b) => (b.fameScore ?? 0) - (a.fameScore ?? 0));
        } else if (queryIntent.preferNearest) {
          directOptions.sort(
            (a, b) => (a.legDistanceMeters ?? Infinity) - (b.legDistanceMeters ?? Infinity)
          );
        }
        const topFameId = [...directOptions].sort(
          (a, b) => (b.fameScore ?? 0) - (a.fameScore ?? 0)
        )[0]?.id;
        resolvedStops = directOptions.slice(0, 5).map((opt) => ({
          ...opt,
          isMostFamous: Boolean(topFameId && opt.id === topFameId && (opt.fameScore ?? 0) > 20),
        }));
      } else {
        const cappedTourStops = candidateStops.slice(0, queryIntent.wantsAll ? 6 : 5);
        resolvedStops = optimizeWalkingOrder(clusterAnchor, cappedTourStops, {
          reports: mergedReports,
          profile: activeProfile,
          pace: session.preferences.pace,
        });
        if (backfilledLocalWalk && resolvedStops.length > 0) {
          finalSpeech = `Planned a ${resolvedStops.length}-stop route around ${resolvedCityLabel}: ${resolvedStops.map((s) => s.name).join(' → ')}.`;
        }
      }
    }

    if (resolvedStops.length > 0 && !quotaExceeded) {
      resolvedStops = await doHydratePhotos(resolvedStops, searchCoords.lat, searchCoords.lng);
    }
  }

  // UX-4: Hydrate speech placeholders & verify spoken/card numeric consistency!
  if (resolvedStops.length > 0) {
    const primaryForSpeech =
      finalResultMode === 'choose_one'
        ? [...resolvedStops].sort(
            (a, b) => (a.legDistanceMeters ?? Infinity) - (b.legDistanceMeters ?? Infinity)
          )[0]
        : resolvedStops[0];

    finalSpeech = hydrateSpeechPlaceholders(finalSpeech, {
      name: primaryForSpeech.name,
      distanceMeters: primaryForSpeech.legDistanceMeters,
      minutes: primaryForSpeech.walkingMinutesFromPrev,
      rating: primaryForSpeech.rating,
      reviews: primaryForSpeech.userRatingCount,
      count: resolvedStops.length,
      city: resolvedCityLabel,
    });

    const consistency = verifyAndSyncSpeechNumbers(finalSpeech, primaryForSpeech);
    if (consistency.hadMismatch) {
      session.metrics.mismatchCorrectedCount += 1;
      finalSpeech = consistency.speech;
    }
  }
  if (mode === 'story') {
    // Ensure even LLM-rewritten stories stay strictly grounded in verified Wikipedia / Maps facts
    if (!isStoryGroundedInContext(finalSpeech, wikiSummary, focusedPlaceInfo)) {
      const cleanFallbackFocus = focusedPlaceInfo
        .replace(/^Editorial overview:\s*/i, '')
        .replace(/\nReal visitor review highlights:\s*/i, ' Visitor notes: ')
        .trim();
      finalSpeech = enforceConciseSpeech(wikiSummary || cleanFallbackFocus, 2);
    } else {
      finalSpeech = enforceConciseSpeech(finalSpeech, 2);
    }
  } else {
    finalSpeech = enforceConciseSpeech(finalSpeech, 2);
  }

  // UX-6: Morning/Midday/Evening grouping & transit nudge for distant/long walks
  const groupingResult =
    finalResultMode === 'tour' && resolvedStops.length >= 4
      ? groupStopsIntoBlocks(resolvedStops, routingOrigin)
      : { stops: resolvedStops, groups: [] as StopGroupSummary[] };
  resolvedStops = groupingResult.stops;
  const transitSuggestion: TransitSuggestion | undefined =
    finalResultMode !== 'choose_one' && resolvedStops.length > 0
      ? computeTransitSuggestion(resolvedStops, routingOrigin)
      : undefined;

  const finalProfile: RouteProfile | undefined =
    detectedFeedback.wantsProfile || plan.recommendedProfile || undefined;
  const finalAction: GuideRouteAction =
    detectedFeedback.routeAction !== 'none' ? detectedFeedback.routeAction : plan.routeAction || 'none';

  const resolvedTheme =
    anchoredStartStop && anchoredEndStop
      ? `${anchoredStartStop.name} → ${anchoredEndStop.name}`
      : anchoredEndStop
        ? `Walk to ${anchoredEndStop.name}`
        : finalResultMode === 'single' && resolvedStops[0]
          ? resolvedStops[0].name
          : sanitizeTourTheme(plan.tourTheme);

  if (mode === 'tour') {
    sessionManager.appendTurn(session, rawQueryInput, finalSpeech, {
      userLowConfidence: input.lowConfidence,
    });
    if (resolvedStops.length > 0 && finalResultMode === 'choose_one') {
      const optionSummaries: ShownOptionSummary[] = resolvedStops.map((s, idx) => ({
        letter: String.fromCharCode(65 + idx),
        id: s.id,
        name: s.name,
        latitude: s.latitude,
        longitude: s.longitude,
        distanceMeters: s.legDistanceMeters,
        minutes: s.walkingMinutesFromPrev,
        rating: s.rating,
        userRatingCount: s.userRatingCount,
        hasWikipedia: s.hasWikipedia,
        primaryType: s.primaryType,
        address: s.address,
        fameScore: s.fameScore,
      }));
      appendToRecentDiscussedStops(session, resolvedStops);
      sessionManager.updateConversationState(session, {
        shownOptions: optionSummaries,
        lastShownStops: resolvedStops,
        lastQuery: rawQueryInput,
        lastIntent: queryIntent,
        radiusMeters: effectiveCorridorRadius,
      });
    } else if (resolvedStops.length > 0) {
      if (session.activeStops.length > 0 && finalMutation === 'replace_all') {
        sessionManager.archiveRoute(session, session.activeStops, session.activeTourTheme);
      }
      if (finalMutation === 'append_stops') {
        const merged = [...session.activeStops];
        for (const s of resolvedStops) {
          if (!merged.some((e) => e.name.toLowerCase() === s.name.toLowerCase())) {
            merged.push(s);
          }
        }
        session.activeStops = merged;
      } else {
        session.activeStops = resolvedStops;
      }
      session.activeTourTheme = resolvedTheme;
      sessionManager.archiveRoute(session, session.activeStops, resolvedTheme);
      appendToRecentDiscussedStops(session, session.activeStops);
      sessionManager.updateConversationState(session, {
        lastAddedStopNames: resolvedStops.map((s) => s.name),
        lastQuery: rawQueryInput,
        lastIntent: queryIntent,
        radiusMeters: effectiveCorridorRadius,
      });
    } else {
      sessionManager.updateConversationState(session, {
        lastQuery: rawQueryInput,
        lastIntent: queryIntent,
      });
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
    groups: groupingResult.groups.length > 0 ? groupingResult.groups : undefined,
    transitSuggestion,
    metrics: session.metrics,
    ...(mode === 'story'
      ? {
          storyVerified: true,
          storySourceLabel: verifiedWiki
            ? `Wikipedia · ${verifiedWiki.title}`
            : input.stopContext?.summary
              ? 'Google Maps overview'
              : 'Visitor reviews',
          storySourceUrl: verifiedWiki?.url,
        }
      : {}),
  };
}

export async function transcribeAudio(params: {
  audioBase64: string;
  mimeType: string;
  provider?: AiProviderId;
}): Promise<{ text: string; providerUsed: AiProviderId }> {
  const { base64Data, mimeType } = extractBase64AudioPayload(
    params.audioBase64,
    params.mimeType
  );
  if (!base64Data) {
    throw new Error('Empty audio payload.');
  }

  const groqKey = getGroqApiKey();
  const openaiKey = sanitizeApiKey(process.env.OPENAI_API_KEY);
  const geminiKey = sanitizeApiKey(process.env.GEMINI_API_KEY);

  const voiceQueue = buildCloudProviderOrder(
    params.provider === 'local' ? undefined : params.provider,
    {
      groq: Boolean(groqKey),
      gemini: Boolean(geminiKey),
      openai: Boolean(openaiKey),
    }
  );

  if (voiceQueue.length === 0) {
    throw new Error('No cloud voice key configured. Use the free browser mic below or configure an AI key.');
  }

  let lastVoiceErr: unknown;

  for (const voiceProvider of voiceQueue) {
    if (voiceProvider === 'groq' && groqKey) {
      try {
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
      } catch (err) {
        lastVoiceErr = err;
        continue;
      }
    }

    if (voiceProvider === 'openai' && openaiKey) {
      try {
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
      } catch (err) {
        lastVoiceErr = err;
        continue;
      }
    }

    if (voiceProvider === 'gemini' && geminiKey) {
      try {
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
      } catch (err) {
        lastVoiceErr = err;
        continue;
      }
    }
  }

  throw lastVoiceErr instanceof Error ? lastVoiceErr : new Error('Audio transcription failed.');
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
