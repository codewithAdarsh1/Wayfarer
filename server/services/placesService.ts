import { TtlCache } from '../cache.ts';
import type {
  LandmarkStop,
  LatLngLiteral,
  NearbyPlaceCategory,
  PhotoAttribution,
  RouteLegInfo,
  RouteStepInfo,
} from '../../src/shared/types.ts';
import {
  geoCacheKey,
  haversineDistanceMeters,
  isQuotaExceededPayload,
  sanitizeApiKey,
} from '../../src/shared/tourLogic.ts';
import { getWikipediaThumbnailUrl } from './wikipediaService.ts';
import {
  openExploreNearbyPlaces,
  openReverseGeocode,
  openSearchNearbyLandmarks,
  openSearchPlacesByText,
  type OpenPlaceCandidate,
  type OpenWalkRoute,
} from './openPlacesService.ts';

const SOLUTION_ID = 'gmp_mcp_codeassist_v1_aistudio';
const GOOGLE_QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
let googleQuotaCooldownUntil = 0;

function isGoogleOnQuotaCooldown(): boolean {
  if (googleQuotaCooldownUntil === 0) return false;
  if (Date.now() >= googleQuotaCooldownUntil) {
    googleQuotaCooldownUntil = 0;
    return false;
  }
  return true;
}

function markGoogleQuotaCooldown(reason: string): void {
  if (!isGoogleOnQuotaCooldown()) {
    console.warn(
      `[placesService] Google Maps quota reached (${reason}); switching temporarily to free OpenStreetMap backup.`
    );
  }
  googleQuotaCooldownUntil = Date.now() + GOOGLE_QUOTA_COOLDOWN_MS;
}

export function isGooglePlacesQuotaFallbackActive(): boolean {
  return isGoogleOnQuotaCooldown();
}

function fromOpenCandidate(item: OpenPlaceCandidate): PlacesCandidate {
  const osmUrl = `https://www.openstreetmap.org/?mlat=${item.latitude.toFixed(5)}&mlon=${item.longitude.toFixed(5)}#map=17/${item.latitude.toFixed(5)}/${item.longitude.toFixed(5)}`;
  return {
    id: item.id,
    name: item.name,
    latitude: item.latitude,
    longitude: item.longitude,
    address: item.address,
    primaryType: item.primaryType,
    types: item.types,
    editorialSummary: item.editorialSummary,
    googleMapsUri: item.website || osmUrl,
    openingHours: item.openingHours,
    website: item.website,
    phoneNumber: item.phoneNumber,
    source: item.source,
    hasWikipedia: item.hasWikipedia,
    hasWikidata: item.hasWikidata,
    wikipediaTitle: item.wikipediaTitle,
    heritage: item.heritage,
    historic: item.historic,
    tourism: item.tourism,
    scenicViewpoint: item.scenicViewpoint,
  };
}

export type PlacesCandidate = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  rating?: number;
  userRatingCount?: number;
  address?: string;
  primaryType?: string;
  types?: string[];
  googleMapsUri?: string;
  editorialSummary?: string;
  reviewHighlights?: string[];
  openingHours?: string;
  website?: string;
  phoneNumber?: string;
  source?: 'google' | 'osm' | 'wikipedia';
  photoName?: string;
  photoNames?: string[];
  photoAttributions?: PhotoAttribution[];
  photoAttributionsList?: PhotoAttribution[][];
  hasWikipedia?: boolean;
  hasWikidata?: boolean;
  wikipediaTitle?: string;
  heritage?: string;
  historic?: string;
  tourism?: string;
  scenicViewpoint?: boolean;
};

const nearbyCache = new TtlCache<PlacesCandidate[]>(300, 10 * 60 * 1000);
const textSearchCache = new TtlCache<PlacesCandidate | null>(300, 10 * 60 * 1000);
const textSearchListCache = new TtlCache<PlacesCandidate[]>(300, 10 * 60 * 1000);
const geocodeCache = new TtlCache<string>(400, 15 * 60 * 1000);

export class MapsQuotaError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'MapsQuotaError';
    this.status = status;
  }
}

export function getGoogleMapsApiKey(): string {
  return sanitizeApiKey(
    process.env.GOOGLE_MAPS_API_KEY ||
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_API_KEY
  );
}

type RawPlace = {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  shortFormattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  rating?: number;
  userRatingCount?: number;
  primaryType?: string;
  types?: string[];
  googleMapsUri?: string;
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  generativeSummary?: { overview?: { text?: string } };
  editorialSummary?: { text?: string };
  photos?: Array<{
    name?: string;
    widthPx?: number;
    heightPx?: number;
    authorAttributions?: Array<{ displayName?: string; uri?: string }>;
  }>;
  reviews?: Array<{
    rating?: number;
    text?: { text?: string };
    originalText?: { text?: string };
  }>;
};

function mapAttributions(
  raw?: Array<{ displayName?: string; uri?: string }>
): PhotoAttribution[] {
  return (raw ?? [])
    .filter((a) => Boolean(a.displayName))
    .map((a) => ({
      displayName: a.displayName!,
      uri: a.uri ? (a.uri.startsWith('//') ? `https:${a.uri}` : a.uri) : undefined,
    }));
}

function extractReviewHighlights(reviews?: RawPlace['reviews']): string[] {
  if (!Array.isArray(reviews) || reviews.length === 0) return [];
  const snippets: string[] = [];
  for (const rev of reviews) {
    const rawText = (rev.text?.text || rev.originalText?.text || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (rawText.length < 24) continue;
    // Prefer helpful, concise 1-sentence highlights
    const firstSentence = rawText.split(/(?<=[.!?])\s+/)[0] || rawText;
    const clipped =
      firstSentence.length > 150
        ? `${firstSentence.slice(0, 147).trimEnd()}…`
        : firstSentence;
    snippets.push(clipped);
    if (snippets.length >= 2) break;
  }
  return snippets;
}

function mapRawPlace(place: RawPlace): PlacesCandidate | null {
  const name = place.displayName?.text;
  const lat = place.location?.latitude;
  const lng = place.location?.longitude;
  if (!name || typeof lat !== 'number' || typeof lng !== 'number') {
    return null;
  }
  // Prefer crisp landscape photos for wide card headers, keeping original order as tiebreaker
  const sortedPhotos = [...(place.photos ?? [])]
    .filter((p) => Boolean(p.name))
    .sort((a, b) => {
      const aLand = (a.widthPx ?? 0) >= (a.heightPx ?? 0) ? 1 : 0;
      const bLand = (b.widthPx ?? 0) >= (b.heightPx ?? 0) ? 1 : 0;
      return bLand - aLand;
    })
    .slice(0, 3);
  const firstPhoto = sortedPhotos[0];
  const photoNames = sortedPhotos.map((p) => p.name!).filter(Boolean);
  const photoAttributionsList = sortedPhotos.map((p) =>
    mapAttributions(p.authorAttributions)
  );
  const attributions = photoAttributionsList[0] ?? [];
  const reviewHighlights = extractReviewHighlights(place.reviews);

  return {
    id: place.id || `${name}-${lat.toFixed(4)}-${lng.toFixed(4)}`,
    name,
    latitude: lat,
    longitude: lng,
    rating: place.rating,
    userRatingCount: place.userRatingCount,
    address: place.shortFormattedAddress || place.formattedAddress,
    primaryType: place.primaryType,
    types: place.types,
    googleMapsUri: place.googleMapsUri,
    phoneNumber: place.nationalPhoneNumber || place.internationalPhoneNumber || undefined,
    editorialSummary:
      place.generativeSummary?.overview?.text || place.editorialSummary?.text,
    reviewHighlights: reviewHighlights.length > 0 ? reviewHighlights : undefined,
    photoName: firstPhoto?.name,
    photoNames: photoNames.length > 0 ? photoNames : undefined,
    photoAttributions: attributions,
    photoAttributionsList:
      photoAttributionsList.length > 0 ? photoAttributionsList : undefined,
  };
}

/**
 * Resolves a Places API (New) photo resource name to a temporary photoUri.
 * Note: Per Google Maps Platform ToS §3.2.3(b), photo resource names are never cached long-term.
 */
async function resolvePlacePhotoUri(
  photoName: string | undefined,
  apiKey: string
): Promise<string | null> {
  if (!photoName || !apiKey) return null;
  try {
    const url = `https://places.googleapis.com/v1/${photoName}/media?maxHeightPx=640&maxWidthPx=800&skipHttpRedirect=true`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-Maps-Solution-ID': SOLUTION_ID,
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) {
      console.warn('[placesService] photo media non-ok:', res.status);
      return null;
    }
    const data = (await res.json()) as { photoUri?: string };
    return data.photoUri ?? null;
  } catch (err) {
    console.warn('[placesService] photo media error:', err instanceof Error ? err.message : err);
    return null;
  }
}

export async function searchNearbyLandmarks(
  lat: number,
  lng: number,
  radiusMeters = 3500,
  includedTypes?: string[]
): Promise<PlacesCandidate[]> {
  const apiKey = getGoogleMapsApiKey();
  const useOsmDirect = !apiKey || isGoogleOnQuotaCooldown();
  const typeKey = includedTypes && includedTypes.length > 0 ? includedTypes.join(',') : 'all';
  const cacheKey = `nearby:${useOsmDirect ? 'osm' : 'g'}:${geoCacheKey(lat, lng, 3)}:${radiusMeters}:${typeKey}`;

  return nearbyCache.coalesce(
    cacheKey,
    async () => {
      if (!useOsmDirect && apiKey) {
        try {
          const requestBody: Record<string, unknown> = {
            maxResultCount: 20,
            rankPreference: includedTypes && includedTypes.length > 0 ? 'DISTANCE' : 'POPULARITY',
            locationRestriction: {
              circle: {
                center: { latitude: lat, longitude: lng },
                radius: Math.min(50000, Math.max(500, radiusMeters)),
              },
            },
          };
          if (includedTypes && includedTypes.length > 0) {
            requestBody.includedTypes = includedTypes;
          } else {
            requestBody.excludedTypes = ['locality'];
          }

          const res = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
              'X-Goog-FieldMask':
                'places.id,places.displayName,places.location,places.rating,places.userRatingCount,places.shortFormattedAddress,places.primaryType,places.types,places.googleMapsUri,places.nationalPhoneNumber,places.photos',
              'X-Goog-Maps-Solution-ID': SOLUTION_ID,
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(5000),
          });

          if (res.ok) {
            const data = (await res.json()) as { places?: RawPlace[] };
            const mapped = (data.places ?? [])
              .map(mapRawPlace)
              .filter((item): item is PlacesCandidate => item !== null);
            if (mapped.length > 0) {
              // Strip photo resource names before storing in cache (ToS §3.2.3(b))
              return mapped.map(
                ({ photoName: _omit, photoNames: _omitList, photoAttributionsList: _omitAttr, ...rest }) =>
                  rest
              );
            }
          } else {
            const text = await res.text();
            if (
              res.status === 429 ||
              res.status === 403 ||
              res.status === 401 ||
              isQuotaExceededPayload(res.status, text)
            ) {
              markGoogleQuotaCooldown(`searchNearby ${res.status}`);
            }
          }
        } catch (err) {
          console.warn('[placesService] searchNearby fallback to OSM:', err instanceof Error ? err.message : err);
        }
      }

      const openItems = await openSearchNearbyLandmarks(lat, lng, radiusMeters);
      return openItems.map(fromOpenCandidate);
    },
    10 * 60 * 1000,
    (items) => items.length > 0
  );
}

const GOOGLE_CATEGORY_TYPES: Record<NearbyPlaceCategory, string[] | undefined> = {
  all: undefined,
  sights: ['tourist_attraction', 'hindu_temple', 'museum', 'monument', 'historical_landmark'],
  food: ['cafe', 'restaurant', 'bakery'],
  parks: ['park', 'garden'],
  essentials: ['pharmacy', 'hospital', 'bank', 'atm', 'supermarket'],
  culture: ['museum', 'art_gallery', 'library'],
};

export async function exploreNearbyPlaces(
  lat: number,
  lng: number,
  radiusMeters = 3000,
  category: NearbyPlaceCategory = 'all'
): Promise<LandmarkStop[]> {
  const apiKey = getGoogleMapsApiKey();
  const useOsmDirect = !apiKey || isGoogleOnQuotaCooldown();
  let candidates: PlacesCandidate[] = [];

  if (!useOsmDirect) {
    candidates = await searchNearbyLandmarks(
      lat,
      lng,
      radiusMeters,
      GOOGLE_CATEGORY_TYPES[category]
    );
  }

  if (candidates.length === 0) {
    const openItems = await openExploreNearbyPlaces(lat, lng, radiusMeters, category);
    candidates = openItems.map(fromOpenCandidate);
  }

  return candidates.map((p) => ({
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
    openingHours: p.openingHours,
    website: p.website,
    phoneNumber: p.phoneNumber,
    hasWikipedia: p.hasWikipedia,
    source: p.source ?? (p.id.startsWith('osm-') ? 'osm' : p.id.startsWith('wiki-') ? 'wikipedia' : 'google'),
  }));
}

export async function searchPlacesListByText(
  textQuery: string,
  biasLat?: number,
  biasLng?: number,
  maxResultCount = 10,
  radiusMeters = 4000
): Promise<PlacesCandidate[]> {
  const apiKey = getGoogleMapsApiKey();
  const cleanQuery = textQuery.trim();
  if (!cleanQuery) return [];

  const useOsmDirect = !apiKey || isGoogleOnQuotaCooldown();
  const biasKey =
    typeof biasLat === 'number' && typeof biasLng === 'number'
      ? geoCacheKey(biasLat, biasLng, 2)
      : 'global';
  const cacheKey = `textlist:${useOsmDirect ? 'osm' : 'g'}:${cleanQuery.toLowerCase()}:${biasKey}:${maxResultCount}:${Math.round(radiusMeters / 1000)}`;

  return textSearchListCache.coalesce(
    cacheKey,
    async () => {
    if (!useOsmDirect && apiKey) {
      try {
        const body: Record<string, unknown> = {
          textQuery: cleanQuery,
          maxResultCount: Math.max(1, Math.min(20, maxResultCount)),
        };
        if (typeof biasLat === 'number' && typeof biasLng === 'number') {
          body.locationBias = {
            circle: {
              center: { latitude: biasLat, longitude: biasLng },
              radius: Math.min(25000, Math.max(1000, radiusMeters)),
            },
          };
        }

        const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask':
              'places.id,places.displayName,places.shortFormattedAddress,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.primaryType,places.types,places.googleMapsUri,places.nationalPhoneNumber,places.editorialSummary,places.generativeSummary',
            'X-Goog-Maps-Solution-ID': SOLUTION_ID,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });

        if (res.ok) {
          const data = (await res.json()) as { places?: RawPlace[] };
          const mapped = (data.places ?? [])
            .map(mapRawPlace)
            .filter((item): item is PlacesCandidate => item !== null);
          return mapped.map(
            ({ photoName: _omit, photoNames: _omitList, photoAttributionsList: _omitAttr, ...rest }) =>
              rest
          );
        }

        const text = await res.text();
        if (
          res.status === 429 ||
          res.status === 403 ||
          res.status === 401 ||
          isQuotaExceededPayload(res.status, text)
        ) {
          markGoogleQuotaCooldown(`searchText list ${res.status}`);
        }
      } catch (err) {
        console.warn('[placesService] searchPlacesListByText fallback to OSM:', err instanceof Error ? err.message : err);
      }
    }

    const openItems = await openSearchPlacesByText(cleanQuery, biasLat, biasLng, maxResultCount);
    return openItems.map(fromOpenCandidate);
    },
    10 * 60 * 1000,
    (items) => items.length > 0
  );
}

export async function searchPlaceByText(
  textQuery: string,
  biasLat?: number,
  biasLng?: number
): Promise<PlacesCandidate | null> {
  const apiKey = getGoogleMapsApiKey();
  const cleanQuery = textQuery.trim();
  if (!cleanQuery) return null;

  const useOsmDirect = !apiKey || isGoogleOnQuotaCooldown();
  const biasKey =
    typeof biasLat === 'number' && typeof biasLng === 'number'
      ? geoCacheKey(biasLat, biasLng, 2)
      : 'global';
  const cacheKey = `text:${useOsmDirect ? 'osm' : 'g'}:${cleanQuery.toLowerCase()}:${biasKey}`;

  return textSearchCache.coalesce(
    cacheKey,
    async () => {
    if (!useOsmDirect && apiKey) {
      try {
        const body: Record<string, unknown> = {
          textQuery: cleanQuery,
          maxResultCount: 1,
        };
        if (typeof biasLat === 'number' && typeof biasLng === 'number') {
          body.locationBias = {
            circle: {
              center: { latitude: biasLat, longitude: biasLng },
              radius: 15000.0,
            },
          };
        }

        const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask':
              'places.id,places.displayName,places.shortFormattedAddress,places.formattedAddress,places.location,places.rating,places.userRatingCount,places.primaryType,places.types,places.googleMapsUri,places.editorialSummary,places.generativeSummary',
            'X-Goog-Maps-Solution-ID': SOLUTION_ID,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });

        if (res.ok) {
          const data = (await res.json()) as { places?: RawPlace[] };
          const first = data.places?.[0];
          if (!first) return null;
          const mapped = mapRawPlace(first);
          if (!mapped) return null;
          const {
            photoName: _omit,
            photoNames: _omitList,
            photoAttributionsList: _omitAttr,
            ...rest
          } = mapped;
          return rest;
        }

        const text = await res.text();
        if (
          res.status === 429 ||
          res.status === 403 ||
          res.status === 401 ||
          isQuotaExceededPayload(res.status, text)
        ) {
          markGoogleQuotaCooldown(`searchText ${res.status}`);
        }
      } catch (err) {
        console.warn('[placesService] searchPlaceByText fallback to OSM:', err instanceof Error ? err.message : err);
      }
    }

    const openItems = await openSearchPlacesByText(cleanQuery, biasLat, biasLng, 1);
    return openItems[0] ? fromOpenCandidate(openItems[0]) : null;
    },
    10 * 60 * 1000,
    (item) => item !== null
  );
}

/**
 * Fetches fresh Place photos + metadata on-demand for selected tour stops
 * via Place Details (New) without caching photo resource names.
 */
export async function hydrateStopPhotos(
  stops: LandmarkStop[],
  biasLat: number,
  biasLng: number
): Promise<LandmarkStop[]> {
  const apiKey = getGoogleMapsApiKey();
  if (stops.length === 0) return stops;

  return Promise.all(
    stops.map(async (stop) => {
      try {
        const isOpenId = stop.id.startsWith('osm-') || stop.id.startsWith('wiki-');
        if (!apiKey || isOpenId || isGoogleOnQuotaCooldown()) {
          // Strict coordinate-verified Wikipedia thumbnail ONLY (never burns Google quota)
          const wikiThumb = await getWikipediaThumbnailUrl(stop.name, {
            lat: stop.latitude,
            lng: stop.longitude,
          });
          return { ...stop, photoUrl: wikiThumb ?? stop.photoUrl ?? null };
        }

        let raw: RawPlace | undefined;
        let matchedViaDetails = false;
        const isSyntheticId =
          !stop.id ||
          stop.id.startsWith('stop-') ||
          stop.id.startsWith('ext-') ||
          /-\-?\d+\.\d{4}-\-?\d+\.\d{4}$/.test(stop.id);
        if (!isSyntheticId) {
          const detailsRes = await fetch(
            `https://places.googleapis.com/v1/places/${encodeURIComponent(stop.id)}`,
            {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
                'X-Goog-FieldMask':
                  'id,displayName,shortFormattedAddress,location,rating,userRatingCount,primaryType,googleMapsUri,nationalPhoneNumber,editorialSummary,reviews,photos',
                'X-Goog-Maps-Solution-ID': SOLUTION_ID,
              },
              signal: AbortSignal.timeout(4500),
            }
          );
          if (detailsRes.ok) {
            raw = (await detailsRes.json()) as RawPlace;
            matchedViaDetails = true;
          } else if (detailsRes.status === 429 || detailsRes.status === 403) {
            markGoogleQuotaCooldown(`place details ${detailsRes.status}`);
          } else {
            // Retry without reviews/editorialSummary in case key tier restricts them
            const basicRes = await fetch(
              `https://places.googleapis.com/v1/places/${encodeURIComponent(stop.id)}`,
              {
                method: 'GET',
                headers: {
                  'Content-Type': 'application/json',
                  'X-Goog-Api-Key': apiKey,
                  'X-Goog-FieldMask':
                    'id,displayName,shortFormattedAddress,location,rating,userRatingCount,primaryType,googleMapsUri,nationalPhoneNumber,photos',
                  'X-Goog-Maps-Solution-ID': SOLUTION_ID,
                },
                signal: AbortSignal.timeout(4000),
              }
            );
            if (basicRes.ok) {
              raw = (await basicRes.json()) as RawPlace;
              matchedViaDetails = true;
            } else if (basicRes.status === 429 || basicRes.status === 403) {
              markGoogleQuotaCooldown(`place details basic ${basicRes.status}`);
            }
          }
        }

        if (!raw && !isGoogleOnQuotaCooldown()) {
          const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
              'X-Goog-FieldMask':
                'places.id,places.displayName,places.shortFormattedAddress,places.location,places.rating,places.userRatingCount,places.primaryType,places.googleMapsUri,places.nationalPhoneNumber,places.editorialSummary,places.photos',
              'X-Goog-Maps-Solution-ID': SOLUTION_ID,
            },
            body: JSON.stringify({
              textQuery: stop.address ? `${stop.name} ${stop.address}` : stop.name,
              maxResultCount: 1,
              locationBias: {
                circle: {
                  center: {
                    latitude: Number.isFinite(stop.latitude) ? stop.latitude : biasLat,
                    longitude: Number.isFinite(stop.longitude) ? stop.longitude : biasLng,
                  },
                  radius: 2500.0,
                },
              },
            }),
            signal: AbortSignal.timeout(4000),
          });
          if (res.ok) {
            const data = (await res.json()) as { places?: RawPlace[] };
            raw = data.places?.[0];
          } else {
            console.warn('[placesService] searchText photo lookup status:', res.status);
          }
        }

        const candidate = raw ? mapRawPlace(raw) : null;
        // Guard against cross-city teleport: only trust fallback searchText metadata/coords
        // if it is within 450m of the already-grounded stop location.
        const isSafeMatch =
          candidate !== null &&
          (matchedViaDetails ||
            haversineDistanceMeters(
              { lat: stop.latitude, lng: stop.longitude },
              { lat: candidate.latitude, lng: candidate.longitude }
            ) <= 450);
        const mapped = isSafeMatch ? candidate : null;

        let googlePhotoUrl: string | null = null;
        let resolvedAttributions: PhotoAttribution[] | undefined;
        if (mapped?.photoNames && mapped.photoNames.length > 0) {
          for (let i = 0; i < Math.min(2, mapped.photoNames.length); i++) {
            const uri = await resolvePlacePhotoUri(mapped.photoNames[i], apiKey);
            if (uri) {
              googlePhotoUrl = uri;
              resolvedAttributions = mapped.photoAttributionsList?.[i] ?? mapped.photoAttributions;
              break;
            }
          }
        }

        const stopCoords = {
          lat: matchedViaDetails && mapped ? mapped.latitude : stop.latitude,
          lng: matchedViaDetails && mapped ? mapped.longitude : stop.longitude,
        };
        // Strict coordinate-verified Wikipedia fallback ONLY (within 2.5km + matching title)
        const photoUrl =
          googlePhotoUrl ?? (await getWikipediaThumbnailUrl(stop.name, stopCoords));

        return {
          ...stop,
          id: mapped?.id || stop.id,
          name: mapped?.name || stop.name,
          latitude: stopCoords.lat,
          longitude: stopCoords.lng,
          rating: mapped?.rating ?? stop.rating,
          userRatingCount: mapped?.userRatingCount ?? stop.userRatingCount,
          address: mapped?.address ?? stop.address,
          primaryType: mapped?.primaryType ?? stop.primaryType,
          googleMapsUri: mapped?.googleMapsUri ?? stop.googleMapsUri,
          phoneNumber: mapped?.phoneNumber ?? stop.phoneNumber,
          summary: mapped?.editorialSummary ?? stop.summary,
          reviewHighlights: mapped?.reviewHighlights ?? stop.reviewHighlights,
          photoUrl,
          photoAttributions: googlePhotoUrl ? resolvedAttributions : undefined,
        };
      } catch (err) {
        console.warn('[placesService] hydrateStopPhotos error:', err instanceof Error ? err.message : err);
        const fallbackThumb = await getWikipediaThumbnailUrl(stop.name, {
          lat: stop.latitude,
          lng: stop.longitude,
        });
        return { ...stop, photoUrl: fallbackThumb ?? stop.photoUrl ?? null };
      }
    })
  );
}

/**
 * Finds nearby verified alternative places to swap a single stop in-place
 * (e.g. "find me a different cafe" or 1-tap Swap button).
 */
export async function findAlternativePlaces(params: {
  query: string;
  latitude: number;
  longitude: number;
  excludeNames: string[];
  maxResults?: number;
}): Promise<LandmarkStop[]> {
  const excluded = new Set(params.excludeNames.map((n) => n.trim().toLowerCase()));
  const candidates = await searchPlacesListByText(
    params.query,
    params.latitude,
    params.longitude,
    12
  );
  const filtered = candidates
    .filter((p) => {
      if (excluded.has(p.name.trim().toLowerCase())) return false;
      const dist = haversineDistanceMeters(
        { lat: params.latitude, lng: params.longitude },
        { lat: p.latitude, lng: p.longitude }
      );
      return dist <= 8000;
    })
    .sort((a, b) => {
      const da = haversineDistanceMeters(
        { lat: params.latitude, lng: params.longitude },
        { lat: a.latitude, lng: a.longitude }
      );
      const db = haversineDistanceMeters(
        { lat: params.latitude, lng: params.longitude },
        { lat: b.latitude, lng: b.longitude }
      );
      // Blend proximity with rating quality so swaps feel local & worthwhile
      const scoreA = da - (a.rating ?? 3.8) * 140;
      const scoreB = db - (b.rating ?? 3.8) * 140;
      return scoreA - scoreB;
    })
    .slice(0, params.maxResults ?? 3);

  if (filtered.length === 0) return [];

  const draft: LandmarkStop[] = filtered.map((p) => ({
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
  }));

  return hydrateStopPhotos(draft, params.latitude, params.longitude);
}

function formatAddressFromComponents(
  components?: Array<{ longText?: string; types?: string[] }>,
  fallbackAddress?: string,
  lat?: number,
  lng?: number
): string {
  const locality = components?.find((c) => c.types?.includes('locality'))?.longText;
  const neighborhood = components?.find(
    (c) => c.types?.includes('neighborhood') || c.types?.includes('sublocality')
  )?.longText;
  const area = components?.find((c) =>
    c.types?.includes('administrative_area_level_1')
  )?.longText;

  if (neighborhood && locality) return `${neighborhood}, ${locality}`;
  if (locality && area) return `${locality}, ${area}`;
  if (fallbackAddress) return fallbackAddress;
  if (typeof lat === 'number' && typeof lng === 'number') {
    return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  }
  return 'Current Area';
}

const isRawCoordLabel = (val: string) =>
  /^-?\d+(?:\.\d+)?,\s*-?\d+(?:\.\d+)?$/.test(val.trim());

export async function reverseGeocode(lat: number, lng: number): Promise<string> {
  const apiKey = getGoogleMapsApiKey();
  const useOsmDirect = !apiKey || isGoogleOnQuotaCooldown();
  const key = `geo:${useOsmDirect ? 'osm' : 'g'}:${geoCacheKey(lat, lng, 3)}`;

  return geocodeCache.coalesce(
    key,
    async () => {
      if (!useOsmDirect && apiKey) {
        try {
          const url = new URL('https://geocode.googleapis.com/v4/geocode/location');
          url.searchParams.set('location.latitude', String(lat));
          url.searchParams.set('location.longitude', String(lng));
          url.searchParams.set('languageCode', 'en');

          const res = await fetch(url.toString(), {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
              'X-Goog-FieldMask': 'results.formattedAddress,results.addressComponents',
              'X-Goog-Maps-Solution-ID': SOLUTION_ID,
            },
            signal: AbortSignal.timeout(4000),
          });

          if (res.ok) {
            const data = (await res.json()) as {
              results?: Array<{
                formattedAddress?: string;
                addressComponents?: Array<{
                  longText?: string;
                  types?: string[];
                }>;
              }>;
            };
            const first = data.results?.[0];
            if (first) {
              return formatAddressFromComponents(
                first.addressComponents,
                first.formattedAddress,
                lat,
                lng
              );
            }
          } else if (
            res.status === 429 ||
            res.status === 403 ||
            res.status === 401
          ) {
            markGoogleQuotaCooldown(`geocode v4 ${res.status}`);
          }
        } catch {
          // Fall through to free OpenStreetMap Nominatim reverse geocoding
        }
      }

      return openReverseGeocode(lat, lng);
    },
    15 * 60 * 1000,
    (val) => Boolean(val && !isRawCoordLabel(val))
  );
}

export function decodeEncodedPolyline(encoded: string): LatLngLiteral[] {
  const poly: LatLngLiteral[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    poly.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return poly;
}

function parseGoogleDurationMillis(durationStr?: string): number {
  if (!durationStr) return 0;
  const m = /^(\d+(?:\.\d+)?)s$/i.exec(durationStr.trim());
  return m ? Math.round(Number(m[1]) * 1000) : 0;
}

/**
 * Computes street-level walking directions via Google Routes REST API (`routes:computeRoutes`),
 * returning the same OpenWalkRoute structure as OSRM so frontend & backend share one fallback pipeline.
 */
export async function fetchGoogleWalkingRoutes(
  waypoints: LatLngLiteral[],
  alternatives = true
): Promise<Array<Omit<OpenWalkRoute, 'source'> & { source: 'google' }>> {
  const apiKey = getGoogleMapsApiKey();
  if (!apiKey || isGoogleOnQuotaCooldown() || waypoints.length < 2) {
    return [];
  }

  const origin = waypoints[0];
  const destination = waypoints[waypoints.length - 1];
  const intermediates = waypoints.slice(1, -1).map((pt) => ({
    location: { latLng: { latitude: pt.lat, longitude: pt.lng } },
  }));

  try {
    const res = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask':
          'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.distanceMeters,routes.legs.duration,routes.legs.steps.distanceMeters,routes.legs.steps.staticDuration,routes.legs.steps.navigationInstruction',
        'X-Goog-Maps-Solution-ID': SOLUTION_ID,
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lng } } },
        destination: {
          location: { latLng: { latitude: destination.lat, longitude: destination.lng } },
        },
        ...(intermediates.length > 0 ? { intermediates } : {}),
        travelMode: 'WALK',
        computeAlternativeRoutes: alternatives && intermediates.length === 0,
        polylineQuality: 'OVERVIEW',
        polylineEncoding: 'ENCODED_POLYLINE',
      }),
      signal: AbortSignal.timeout(6500),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 429 || res.status === 403 || res.status === 401 || isQuotaExceededPayload(res.status, text)) {
        markGoogleQuotaCooldown(`routes ${res.status}`);
      }
      return [];
    }

    const data = (await res.json()) as {
      routes?: Array<{
        distanceMeters?: number;
        duration?: string;
        polyline?: { encodedPolyline?: string };
        legs?: Array<{
          distanceMeters?: number;
          duration?: string;
          steps?: Array<{
            distanceMeters?: number;
            staticDuration?: string;
            navigationInstruction?: { instructions?: string; maneuver?: string };
          }>;
        }>;
      }>;
    };

    const mapped: Array<Omit<OpenWalkRoute, 'source'> & { source: 'google' }> = [];
    for (const [idx, r] of (data.routes ?? []).entries()) {
      const encoded = r.polyline?.encodedPolyline;
      if (!encoded) continue;
      const path = decodeEncodedPolyline(encoded);
      if (path.length < 2) continue;

      const legs: RouteLegInfo[] = (r.legs ?? []).map((leg) => {
        const steps: RouteStepInfo[] = (leg.steps ?? []).map((st) => ({
          instruction: st.navigationInstruction?.instructions?.trim() || 'Continue along path',
          distanceMeters: Math.round(st.distanceMeters ?? 0),
          durationMillis: parseGoogleDurationMillis(st.staticDuration),
          maneuver: st.navigationInstruction?.maneuver,
        }));
        return {
          distanceMeters: Math.round(leg.distanceMeters ?? 0),
          durationMillis: parseGoogleDurationMillis(leg.duration),
          steps,
        };
      });

      mapped.push({
        id: `google-rest-${idx}`,
        label: idx === 0 ? 'Google walking route' : `Alternative ${idx + 1}`,
        path,
        legs,
        distanceMeters: Math.round(r.distanceMeters ?? 0),
        durationMillis: parseGoogleDurationMillis(r.duration),
        source: 'google',
      });
    }
    return mapped;
  } catch {
    return [];
  }
}

/**
 * Fetches rich details (rating, reviews, hours, photo) for a clicked Google Maps native POI ID.
 */
export async function fetchGooglePlaceDetailsById(
  placeId: string
): Promise<LandmarkStop | null> {
  const apiKey = getGoogleMapsApiKey();
  const cleanId = placeId.trim();
  if (!apiKey || !cleanId || isGoogleOnQuotaCooldown()) return null;

  try {
    const res = await fetch(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(cleanId)}`,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask':
            'id,displayName,shortFormattedAddress,formattedAddress,location,rating,userRatingCount,primaryType,types,googleMapsUri,nationalPhoneNumber,editorialSummary,generativeSummary,reviews,photos',
          'X-Goog-Maps-Solution-ID': SOLUTION_ID,
        },
        signal: AbortSignal.timeout(4500),
      }
    );

    if (!res.ok) {
      if (res.status === 429 || res.status === 403) {
        markGoogleQuotaCooldown(`place details id ${res.status}`);
      }
      return null;
    }

    const raw = (await res.json()) as RawPlace;
    const mapped = mapRawPlace(raw);
    if (!mapped) return null;

    const photoUrl = mapped.photoName
      ? `https://places.googleapis.com/v1/${mapped.photoName}/media?maxHeightPx=560&key=${encodeURIComponent(apiKey)}`
      : null;

    return {
      id: mapped.id,
      name: mapped.name,
      latitude: mapped.latitude,
      longitude: mapped.longitude,
      rating: mapped.rating,
      userRatingCount: mapped.userRatingCount,
      address: mapped.address,
      primaryType: mapped.primaryType,
      types: mapped.types,
      googleMapsUri: mapped.googleMapsUri,
      summary: mapped.editorialSummary,
      reviewHighlights: mapped.reviewHighlights,
      phoneNumber: mapped.phoneNumber,
      photoUrl,
      photoAttributions: mapped.photoAttributions,
    };
  } catch {
    return null;
  }
}

export function getPlacesCacheStats() {
  return {
    nearby: nearbyCache.stats(),
    textSearch: textSearchCache.stats(),
    geocode: geocodeCache.stats(),
  };
}
