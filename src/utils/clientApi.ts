import type {
  AiProviderId,
  GuideAnswerResponse,
  LandmarkStop,
  LatLngLiteral,
  NearbyPlaceCategory,
  PathQualityReport,
  PathReportCategory,
  PathReportSeverity,
  RouteLegInfo,
  RouteProfile,
  ServiceCapabilities,
  UserPreferences,
} from '../shared/types';
import { isQuotaExceededPayload } from '../shared/tourLogic';

function notifyQuotaIfNeeded(status: number, payload: unknown): void {
  if (isQuotaExceededPayload(status, payload)) {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }
}

export async function fetchCapabilities(): Promise<ServiceCapabilities> {
  const res = await fetch('/api/capabilities');
  if (!res.ok) {
    throw new Error('Failed to load service capabilities.');
  }
  return (await res.json()) as ServiceCapabilities;
}

export async function testGroqKey(
  groqApiKey?: string
): Promise<{ valid: boolean; source: 'browser' | 'env' | 'none'; error?: string }> {
  const res = await fetch('/api/ai/test-groq', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ groqApiKey: groqApiKey || undefined }),
  });
  if (!res.ok) {
    return { valid: false, source: 'none', error: 'Failed to check Groq key.' };
  }
  return (await res.json()) as { valid: boolean; source: 'browser' | 'env' | 'none'; error?: string };
}

export async function fetchReverseGeocode(
  lat: number,
  lng: number,
  signal?: AbortSignal
): Promise<string> {
  const res = await fetch(
    `/api/geocode/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    { signal }
  );
  const data = (await res.json()) as { address?: string; quotaExceeded?: boolean };
  if (!res.ok || data.quotaExceeded) {
    notifyQuotaIfNeeded(res.status, data);
    return `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
  }
  return data.address || `${lat.toFixed(3)}, ${lng.toFixed(3)}`;
}

export async function requestGuideAnswer(params: {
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
  preferences?: Partial<UserPreferences>;
}): Promise<GuideAnswerResponse> {
  const res = await fetch('/api/guide/answer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as GuideAnswerResponse & { error?: string };
  if (data.quotaExceeded) {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }
  if (!res.ok) {
    throw new Error(data.error || `Tour guide request failed (${res.status})`);
  }
  return data;
}

export async function resetGuideSession(sessionId?: string): Promise<string> {
  const res = await fetch('/api/guide/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  if (!res.ok) {
    throw new Error('Failed to reset session.');
  }
  const data = (await res.json()) as { sessionId: string };
  return data.sessionId;
}

export async function fetchPathReports(
  lat?: number,
  lng?: number,
  radiusMeters = 20_000
): Promise<PathQualityReport[]> {
  const qs = new URLSearchParams();
  if (typeof lat === 'number' && typeof lng === 'number') {
    qs.set('lat', String(lat));
    qs.set('lng', String(lng));
    qs.set('radius', String(radiusMeters));
  }
  const res = await fetch(`/api/reports${qs.toString() ? `?${qs.toString()}` : ''}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { reports?: PathQualityReport[] };
  return Array.isArray(data.reports) ? data.reports : [];
}

export async function submitPathReport(input: {
  id?: string;
  category: PathReportCategory;
  severity: PathReportSeverity;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  note?: string;
  streetLabel?: string;
  verifiedOnSite?: boolean;
}): Promise<{ report: PathQualityReport; merged: boolean } | null> {
  const res = await fetch('/api/reports', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) return null;
  return (await res.json()) as { report: PathQualityReport; merged: boolean };
}

export async function verifyPathReportApi(
  id: string,
  vote: 'confirm' | 'cleared'
): Promise<PathQualityReport | null> {
  const res = await fetch(`/api/reports/${encodeURIComponent(id)}/verify`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vote }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { report?: PathQualityReport };
  return data.report ?? null;
}

export async function deletePathReportApi(id: string): Promise<boolean> {
  const res = await fetch(`/api/reports/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return res.ok;
}

export class ApiRequestError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

export async function transcribeVoiceRecording(params: {
  audioBase64: string;
  mimeType: string;
  provider?: AiProviderId;
  groqApiKey?: string;
}): Promise<{ text: string; providerUsed: string }> {
  const res = await fetch('/api/transcribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    text?: string;
    providerUsed?: string;
    error?: string;
    code?: string;
  };
  if (!res.ok) {
    throw new ApiRequestError(
      data.error || 'Voice transcription failed.',
      res.status,
      data.code
    );
  }
  return {
    text: data.text || '',
    providerUsed: data.providerUsed || 'groq',
  };
}

export async function fetchNearbyPlaces(params: {
  lat: number;
  lng: number;
  category?: NearbyPlaceCategory;
  radius?: number;
  signal?: AbortSignal;
}): Promise<LandmarkStop[]> {
  const qs = new URLSearchParams({
    lat: params.lat.toFixed(5),
    lng: params.lng.toFixed(5),
    category: params.category ?? 'all',
    radius: String(params.radius ?? 3000),
  });
  const res = await fetch(`/api/places/nearby?${qs.toString()}`, {
    signal: params.signal,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { places?: LandmarkStop[] };
  return Array.isArray(data.places) ? data.places : [];
}

export async function fetchSynthesizedSpeech(params: {
  text: string;
  provider?: 'gemini' | 'elevenlabs';
  voiceName?: string;
}): Promise<Blob | null> {
  const res = await fetch('/api/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    return null;
  }
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return null;
  }
  return await res.blob();
}

export async function fetchAlternativeStops(params: {
  query: string;
  latitude: number;
  longitude: number;
  excludeNames: string[];
}): Promise<LandmarkStop[]> {
  const res = await fetch('/api/places/alternatives', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    alternatives?: LandmarkStop[];
    quotaExceeded?: boolean;
  };
  if (data.quotaExceeded) {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  }
  if (!res.ok) return [];
  return Array.isArray(data.alternatives) ? data.alternatives : [];
}

export type OpenPlaceSearchItem = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  address?: string;
  primaryType?: string;
  source: 'osm' | 'wikipedia';
};

export async function searchOpenPlaces(
  query: string,
  bias?: LatLngLiteral | null,
  signal?: AbortSignal
): Promise<OpenPlaceSearchItem[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const qs = new URLSearchParams({ q: trimmed });
  if (bias && Number.isFinite(bias.lat) && Number.isFinite(bias.lng)) {
    qs.set('lat', bias.lat.toFixed(5));
    qs.set('lng', bias.lng.toFixed(5));
  }
  const res = await fetch(`/api/places/search?${qs.toString()}`, { signal });
  if (!res.ok) return [];
  const data = (await res.json()) as { places?: OpenPlaceSearchItem[] };
  return Array.isArray(data.places) ? data.places : [];
}

export type OpenWalkRouteDto = {
  id: string;
  label: string;
  path: LatLngLiteral[];
  legs: RouteLegInfo[];
  distanceMeters: number;
  durationMillis: number;
  source: 'osrm' | 'google';
};

export async function fetchPlaceDetailsById(
  placeId: string,
  signal?: AbortSignal
): Promise<LandmarkStop | null> {
  const cleanId = placeId.trim();
  if (!cleanId) return null;
  const res = await fetch(
    `/api/places/details?placeId=${encodeURIComponent(cleanId)}`,
    { signal }
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { place?: LandmarkStop };
  return data.place ?? null;
}

export async function fetchOpenWalkRoutes(
  waypoints: LatLngLiteral[],
  alternatives = true,
  signal?: AbortSignal
): Promise<OpenWalkRouteDto[]> {
  if (waypoints.length < 2) return [];
  const res = await fetch('/api/routes/walk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ waypoints, alternatives }),
    signal,
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { routes?: OpenWalkRouteDto[] };
  return Array.isArray(data.routes) ? data.routes : [];
}

