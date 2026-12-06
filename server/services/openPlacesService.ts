import { TtlCache } from '../cache.ts';
import type {
  LatLngLiteral,
  RouteLegInfo,
  RouteStepInfo,
} from '../../src/shared/types.ts';
import {
  geoCacheKey,
  haversineDistanceMeters,
} from '../../src/shared/tourLogic.ts';

export type OpenPlaceCandidate = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  address?: string;
  primaryType?: string;
  types?: string[];
  source: 'osm' | 'wikipedia';
};

export type OpenWalkRoute = {
  id: string;
  label: string;
  path: LatLngLiteral[];
  legs: RouteLegInfo[];
  distanceMeters: number;
  durationMillis: number;
  source: 'osrm';
};

const OSM_USER_AGENT = 'WayfarerWalkingGuide/1.0 (+https://wayfarer.local)';

const searchCache = new TtlCache<OpenPlaceCandidate[]>(400, 15 * 60 * 1000);
const nearbyCache = new TtlCache<OpenPlaceCandidate[]>(300, 15 * 60 * 1000);
const autocompleteCache = new TtlCache<OpenPlaceCandidate[]>(400, 15 * 60 * 1000);
const reverseCache = new TtlCache<string>(400, 30 * 60 * 1000);
const routeCache = new TtlCache<OpenWalkRoute[]>(200, 10 * 60 * 1000);

// Polite pacing for public Nominatim API (max ~1 req/sec per policy, concurrent requests queued)
let nominatimQueue: Promise<void> = Promise.resolve();
let lastNominatimAt = 0;

async function scheduleNominatim<T>(fn: () => Promise<T>): Promise<T> {
  const run = async () => {
    const elapsed = Date.now() - lastNominatimAt;
    if (elapsed < 450) {
      await new Promise((r) => setTimeout(r, 450 - elapsed));
    }
    lastNominatimAt = Date.now();
    return fn();
  };
  const next = nominatimQueue.then(run, run);
  nominatimQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Computes an approximate bounding box around (lat, lng) for a given radius in meters.
 * Returns { minLat, maxLat, minLon, maxLon } clamped to valid geographic bounds.
 */
export function computeBoundingBox(
  lat: number,
  lng: number,
  radiusMeters: number
): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
  const safeRadius = Math.max(250, Math.min(80_000, radiusMeters));
  const dLat = safeRadius / 111_320;
  const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
  const dLon = safeRadius / (111_320 * cosLat);
  return {
    minLat: Math.max(-85, lat - dLat),
    maxLat: Math.min(85, lat + dLat),
    minLon: Math.max(-180, lng - dLon),
    maxLon: Math.min(180, lng + dLon),
  };
}

/**
 * Strips conversational filler ("nearest", "find me a", "near me") so OpenStreetMap
 * keyword/category searches return real nearby POIs cleanly.
 */
export function cleanOsmSearchQuery(raw: string): string {
  return raw
    .trim()
    .replace(
      /^(?:please\s+)?(?:can you\s+)?(?:show|find|get|take|give|locate|search|look)\s+(?:me\s+)?(?:to\s+)?(?:the\s+|a\s+|an\s+|some\s+)?/i,
      ''
    )
    .replace(
      /\b(?:nearnest|nearest|nerest|closest|nearby|near me|around me|around here|close to me|from here|right now|famous places to visit|places to visit)\b/gi,
      ' '
    )
    .replace(/\b(?:good|best|top|nice|quiet|silent|lively|crowded|popular|different|another|open)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,\s.?!-]+|[,\s.?!-]+$/g, '')
    .trim();
}

type NominatimItem = {
  place_id?: number;
  osm_type?: string;
  osm_id?: number;
  lat?: string;
  lon?: string;
  name?: string;
  display_name?: string;
  category?: string;
  class?: string;
  type?: string;
  addresstype?: string;
  address?: {
    road?: string;
    neighbourhood?: string;
    suburb?: string;
    quarter?: string;
    city_district?: string;
    city?: string;
    town?: string;
    village?: string;
    county?: string;
    state?: string;
    country?: string;
  };
};

type PhotonFeature = {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_type?: string;
    osm_id?: number;
    osm_key?: string;
    osm_value?: string;
    name?: string;
    street?: string;
    housenumber?: string;
    locality?: string;
    district?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
  };
};

function mapOsmTypeToPrimaryType(category?: string, type?: string): string | undefined {
  const c = (category || '').toLowerCase();
  const t = (type || '').toLowerCase();
  if (t === 'pharmacy' || t === 'chemist') return 'pharmacy';
  if (t === 'cafe' || t === 'coffee_shop') return 'cafe';
  if (t === 'restaurant' || t === 'fast_food' || t === 'food_court') return 'restaurant';
  if (t === 'bakery') return 'bakery';
  if (t === 'hospital' || t === 'clinic' || t === 'doctors') return 'hospital';
  if (t === 'park' || t === 'garden') return 'park';
  if (t === 'museum' || t === 'gallery') return 'museum';
  if (t === 'place_of_worship' || t === 'temple') return 'hindu_temple';
  if (t === 'attraction' || t === 'monument' || t === 'memorial' || t === 'viewpoint') {
    return 'tourist_attraction';
  }
  if (t === 'atm' || t === 'bank') return 'bank';
  if (t === 'supermarket' || t === 'convenience' || t === 'mall') return 'shopping_mall';
  if (t === 'hotel' || t === 'guest_house' || t === 'hostel') return 'lodging';
  if (t === 'library') return 'library';
  if (t === 'university' || t === 'college' || t === 'school') return 'school';
  if (t === 'bus_station' || t === 'station') return 'transit_station';
  if (c === 'historic') return 'historical_landmark';
  if (t && t !== 'yes') return t;
  return c || undefined;
}

export function formatNominatimAddress(item: NominatimItem): string {
  const a = item.address;
  if (a) {
    const locality = a.city || a.town || a.village || a.county;
    const neighborhood = a.neighbourhood || a.suburb || a.quarter || a.city_district;
    const parts = [a.road, neighborhood, locality].filter(Boolean);
    if (parts.length > 0) {
      return Array.from(new Set(parts)).join(', ');
    }
    if (locality && a.state) return `${locality}, ${a.state}`;
    if (a.state && a.country) return `${a.state}, ${a.country}`;
  }
  if (item.display_name) {
    return item.display_name
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
  }
  return '';
}

export function formatNominatimAreaLabel(item: NominatimItem, lat: number, lng: number): string {
  const a = item.address;
  if (a) {
    const locality = a.city || a.town || a.village || a.county;
    const neighborhood = a.neighbourhood || a.suburb || a.quarter || a.city_district;
    if (neighborhood && locality && neighborhood.toLowerCase() !== locality.toLowerCase()) {
      return `${neighborhood}, ${locality}`;
    }
    if (locality && a.state && locality.toLowerCase() !== a.state.toLowerCase()) {
      return `${locality}, ${a.state}`;
    }
    if (locality) return locality;
    if (a.state && a.country) return `${a.state}, ${a.country}`;
  }
  if (item.display_name) {
    const chunks = item.display_name
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (chunks.length >= 2) return `${chunks[0]}, ${chunks[1]}`;
    if (chunks[0]) return chunks[0];
  }
  return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
}

export function parseNominatimItem(item: NominatimItem): OpenPlaceCandidate | null {
  const lat = Number(item.lat);
  const lng = Number(item.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const fallbackName = item.display_name?.split(',')[0]?.trim();
  const name = (item.name || fallbackName || '').trim();
  if (!name) return null;
  const primaryType = mapOsmTypeToPrimaryType(item.category || item.class, item.type);
  const address = formatNominatimAddress(item);
  const idPart = item.osm_id ? `${item.osm_type || 'x'}-${item.osm_id}` : String(item.place_id || `${lat.toFixed(4)}-${lng.toFixed(4)}`);
  return {
    id: `osm-${idPart}`,
    name,
    latitude: lat,
    longitude: lng,
    address: address || undefined,
    primaryType,
    types: primaryType ? [primaryType] : undefined,
    source: 'osm',
  };
}

export function parsePhotonFeature(feature: PhotonFeature): OpenPlaceCandidate | null {
  const coords = feature.geometry?.coordinates;
  if (!coords || coords.length < 2) return null;
  const lng = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const p = feature.properties;
  if (!p) return null;
  const streetLine = [p.housenumber, p.street].filter(Boolean).join(' ').trim();
  const name = (p.name || streetLine || p.city || p.locality || '').trim();
  if (!name) return null;
  const addrParts = [
    streetLine && streetLine !== name ? streetLine : undefined,
    p.district || p.locality,
    p.city && p.city !== name ? p.city : undefined,
    p.state && p.state !== name ? p.state : undefined,
    p.country && p.country !== name ? p.country : undefined,
  ].filter(Boolean) as string[];
  const address = Array.from(new Set(addrParts)).slice(0, 3).join(', ');
  const primaryType = mapOsmTypeToPrimaryType(p.osm_key, p.osm_value);
  const idPart = p.osm_id
    ? `${(p.osm_type || 'n').toLowerCase()}-${p.osm_id}`
    : `${lat.toFixed(4)}-${lng.toFixed(4)}`;
  return {
    id: `osm-${idPart}`,
    name,
    latitude: lat,
    longitude: lng,
    address: address || undefined,
    primaryType,
    types: primaryType ? [primaryType] : undefined,
    source: 'osm',
  };
}

async function fetchNominatimSearch(params: {
  query: string;
  biasLat?: number;
  biasLng?: number;
  radiusMeters?: number;
  bounded?: boolean;
  limit?: number;
}): Promise<OpenPlaceCandidate[]> {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('q', params.query);
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('accept-language', 'en');
  url.searchParams.set('limit', String(Math.min(15, Math.max(1, params.limit ?? 8))));

  if (typeof params.biasLat === 'number' && typeof params.biasLng === 'number') {
    const box = computeBoundingBox(params.biasLat, params.biasLng, params.radiusMeters ?? 7000);
    // Nominatim viewbox order: left(minLon), top(maxLat), right(maxLon), bottom(minLat)
    url.searchParams.set(
      'viewbox',
      `${box.minLon.toFixed(5)},${box.maxLat.toFixed(5)},${box.maxLon.toFixed(5)},${box.minLat.toFixed(5)}`
    );
    if (params.bounded) {
      url.searchParams.set('bounded', '1');
    }
  }

  return scheduleNominatim(async () => {
    try {
      const res = await fetch(url.toString(), {
        headers: {
          'User-Agent': OSM_USER_AGENT,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(5500),
      });
      if (!res.ok) return [];
      const data = (await res.json()) as NominatimItem[];
      if (!Array.isArray(data)) return [];
      return data
        .map(parseNominatimItem)
        .filter((item): item is OpenPlaceCandidate => item !== null);
    } catch {
      return [];
    }
  });
}

async function fetchPhotonSearch(params: {
  query: string;
  biasLat?: number;
  biasLng?: number;
  bboxRadiusMeters?: number;
  limit?: number;
}): Promise<OpenPlaceCandidate[]> {
  const url = new URL('https://photon.komoot.io/api/');
  url.searchParams.set('q', params.query);
  url.searchParams.set('limit', String(Math.min(12, Math.max(1, params.limit ?? 6))));
  url.searchParams.set('lang', 'en');
  if (typeof params.biasLat === 'number' && typeof params.biasLng === 'number') {
    url.searchParams.set('lat', params.biasLat.toFixed(5));
    url.searchParams.set('lon', params.biasLng.toFixed(5));
    if (params.bboxRadiusMeters) {
      const box = computeBoundingBox(params.biasLat, params.biasLng, params.bboxRadiusMeters);
      url.searchParams.set(
        'bbox',
        `${box.minLon.toFixed(5)},${box.minLat.toFixed(5)},${box.maxLon.toFixed(5)},${box.maxLat.toFixed(5)}`
      );
    }
  }

  try {
    const res = await fetch(url.toString(), {
      headers: {
        'User-Agent': OSM_USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { features?: PhotonFeature[] };
    return (data.features ?? [])
      .map(parsePhotonFeature)
      .filter((item): item is OpenPlaceCandidate => item !== null);
  } catch {
    return [];
  }
}

async function fetchWikipediaNearbyLandmarks(
  lat: number,
  lng: number,
  radiusMeters = 5000,
  limit = 10
): Promise<OpenPlaceCandidate[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'geosearch');
  url.searchParams.set('gscoord', `${lat.toFixed(5)}|${lng.toFixed(5)}`);
  url.searchParams.set('gsradius', String(Math.min(10000, Math.max(500, Math.round(radiusMeters)))));
  url.searchParams.set('gslimit', String(Math.min(15, Math.max(1, limit))));
  url.searchParams.set('format', 'json');
  url.searchParams.set('origin', '*');

  try {
    const res = await fetch(url.toString(), {
      headers: { 'User-Agent': OSM_USER_AGENT },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      query?: {
        geosearch?: Array<{ pageid: number; title: string; lat: number; lon: number }>;
      };
    };
    const items = data.query?.geosearch ?? [];
    return items
      .filter((g) => g.title && Number.isFinite(g.lat) && Number.isFinite(g.lon))
      .map((g) => ({
        id: `wiki-${g.pageid}`,
        name: g.title,
        latitude: g.lat,
        longitude: g.lon,
        primaryType: 'tourist_attraction',
        types: ['tourist_attraction'],
        source: 'wikipedia' as const,
      }));
  } catch {
    return [];
  }
}

function dedupeAndSortPlaces(
  items: OpenPlaceCandidate[],
  biasLat?: number,
  biasLng?: number,
  maxDistanceMeters?: number
): OpenPlaceCandidate[] {
  const seen = new Map<string, OpenPlaceCandidate>();
  for (const item of items) {
    if (
      typeof maxDistanceMeters === 'number' &&
      typeof biasLat === 'number' &&
      typeof biasLng === 'number'
    ) {
      const dist = haversineDistanceMeters(
        { lat: biasLat, lng: biasLng },
        { lat: item.latitude, lng: item.longitude }
      );
      if (dist > maxDistanceMeters) continue;
    }
    const key = `${item.name.toLowerCase()}::${item.latitude.toFixed(3)},${item.longitude.toFixed(3)}`;
    if (!seen.has(key)) {
      seen.set(key, item);
    }
  }
  const out = Array.from(seen.values());
  if (typeof biasLat === 'number' && typeof biasLng === 'number') {
    out.sort((a, b) => {
      const da = haversineDistanceMeters(
        { lat: biasLat, lng: biasLng },
        { lat: a.latitude, lng: a.longitude }
      );
      const db = haversineDistanceMeters(
        { lat: biasLat, lng: biasLng },
        { lat: b.latitude, lng: b.longitude }
      );
      return da - db;
    });
  }
  return out;
}

/**
 * Free reverse geocoding using OpenStreetMap Nominatim (with Photon fallback).
 */
export async function openReverseGeocode(lat: number, lng: number): Promise<string> {
  const cacheKey = `orev:${geoCacheKey(lat, lng, 2)}`;
  return reverseCache.coalesce(cacheKey, async () => {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', lat.toFixed(5));
    url.searchParams.set('lon', lng.toFixed(5));
    url.searchParams.set('zoom', '15');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', 'en');

    const nom = await scheduleNominatim(async () => {
      try {
        const res = await fetch(url.toString(), {
          headers: { 'User-Agent': OSM_USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        return (await res.json()) as NominatimItem;
      } catch {
        return null;
      }
    });

    if (nom && (nom.address || nom.display_name)) {
      return formatNominatimAreaLabel(nom, lat, lng);
    }

    // Photon reverse fallback
    try {
      const pUrl = `https://photon.komoot.io/reverse?lat=${lat.toFixed(5)}&lon=${lng.toFixed(5)}&lang=en`;
      const pRes = await fetch(pUrl, {
        headers: { 'User-Agent': OSM_USER_AGENT },
        signal: AbortSignal.timeout(4000),
      });
      if (pRes.ok) {
        const pData = (await pRes.json()) as { features?: PhotonFeature[] };
        const first = pData.features?.[0]?.properties;
        if (first) {
          const area = first.district || first.locality;
          const city = first.city || first.county;
          if (area && city && area !== city) return `${area}, ${city}`;
          if (city && first.state) return `${city}, ${first.state}`;
          if (first.name) return first.name;
        }
      }
    } catch {
      // Fall through to coordinates
    }

    return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
  });
}

/**
 * Free autocomplete search for the floating search bar (Photon primary + Nominatim fallback).
 */
export async function openAutocompletePlaces(
  query: string,
  biasLat?: number,
  biasLng?: number,
  limit = 6
): Promise<OpenPlaceCandidate[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const biasKey =
    typeof biasLat === 'number' && typeof biasLng === 'number'
      ? geoCacheKey(biasLat, biasLng, 1)
      : 'global';
  const cacheKey = `oauto:${trimmed.toLowerCase()}:${biasKey}:${limit}`;

  return autocompleteCache.coalesce(cacheKey, async () => {
    const photon = await fetchPhotonSearch({
      query: trimmed,
      biasLat,
      biasLng,
      limit,
    });
    if (photon.length >= 3) {
      return dedupeAndSortPlaces(photon).slice(0, limit);
    }
    const nom = await fetchNominatimSearch({
      query: trimmed,
      biasLat,
      biasLng,
      radiusMeters: 25_000,
      bounded: false,
      limit,
    });
    // Preserve relevance order from autocomplete (don't force-sort global city searches by distance)
    const merged: OpenPlaceCandidate[] = [];
    const seen = new Set<string>();
    for (const item of [...photon, ...nom]) {
      const k = `${item.name.toLowerCase()}::${item.latitude.toFixed(2)},${item.longitude.toFixed(2)}`;
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(item);
      }
    }
    return merged.slice(0, limit);
  });
}

/**
 * Free place list search (bounded near user when coords supplied; expands radius if sparse;
 * supports explicit global city/landmark lookup when no bias is passed).
 */
export async function openSearchPlacesByText(
  rawQuery: string,
  biasLat?: number,
  biasLng?: number,
  maxResultCount = 10
): Promise<OpenPlaceCandidate[]> {
  const cleaned = cleanOsmSearchQuery(rawQuery) || rawQuery.trim();
  if (!cleaned) return [];
  const hasBias = typeof biasLat === 'number' && typeof biasLng === 'number';
  const biasKey = hasBias ? geoCacheKey(biasLat!, biasLng!, 2) : 'global';
  const cacheKey = `otext:${cleaned.toLowerCase()}:${biasKey}:${maxResultCount}`;

  return searchCache.coalesce(cacheKey, async () => {
    if (hasBias) {
      // Strictly bounded local search first so "pharmacy" never returns a street in another country
      const [nomLocal, photonLocal] = await Promise.all([
        fetchNominatimSearch({
          query: cleaned,
          biasLat,
          biasLng,
          radiusMeters: 6000,
          bounded: true,
          limit: maxResultCount,
        }),
        fetchPhotonSearch({
          query: cleaned,
          biasLat,
          biasLng,
          bboxRadiusMeters: 6000,
          limit: maxResultCount,
        }),
      ]);
      const localCombined = dedupeAndSortPlaces(
        [...nomLocal, ...photonLocal],
        biasLat,
        biasLng,
        9000
      );
      if (localCombined.length > 0) {
        return localCombined.slice(0, maxResultCount);
      }

      // Widen bounded box to 18km for sparser towns / suburbs
      const nomWide = await fetchNominatimSearch({
        query: cleaned,
        biasLat,
        biasLng,
        radiusMeters: 18_000,
        bounded: true,
        limit: maxResultCount,
      });
      if (nomWide.length > 0) {
        return dedupeAndSortPlaces(nomWide, biasLat, biasLng, 22_000).slice(0, maxResultCount);
      }
    }

    // Global/unbounded search (e.g. "Kali Mandir Biratnagar" or "San Francisco")
    const [nomGlobal, photonGlobal] = await Promise.all([
      fetchNominatimSearch({
        query: cleaned,
        biasLat,
        biasLng,
        bounded: false,
        limit: maxResultCount,
      }),
      fetchPhotonSearch({
        query: cleaned,
        biasLat,
        biasLng,
        limit: Math.min(6, maxResultCount),
      }),
    ]);

    const merged: OpenPlaceCandidate[] = [];
    const seen = new Set<string>();
    for (const item of [...nomGlobal, ...photonGlobal]) {
      const k = `${item.name.toLowerCase()}::${item.latitude.toFixed(3)},${item.longitude.toFixed(3)}`;
      if (!seen.has(k)) {
        seen.add(k);
        merged.push(item);
      }
    }
    return merged.slice(0, maxResultCount);
  });
}

/**
 * Free nearby sightseeing & POI discovery using Wikipedia Geosearch + bounded Nominatim landmarks.
 */
export async function openSearchNearbyLandmarks(
  lat: number,
  lng: number,
  radiusMeters = 4500
): Promise<OpenPlaceCandidate[]> {
  const cacheKey = `onearby:${geoCacheKey(lat, lng, 2)}:${Math.round(radiusMeters / 500) * 500}`;
  return nearbyCache.coalesce(cacheKey, async () => {
    const [wikiSpots, attractions, parks, cafes] = await Promise.all([
      fetchWikipediaNearbyLandmarks(lat, lng, Math.max(3500, radiusMeters), 10),
      fetchNominatimSearch({
        query: 'temple',
        biasLat: lat,
        biasLng: lng,
        radiusMeters,
        bounded: true,
        limit: 5,
      }),
      fetchNominatimSearch({
        query: 'park',
        biasLat: lat,
        biasLng: lng,
        radiusMeters,
        bounded: true,
        limit: 5,
      }),
      fetchNominatimSearch({
        query: 'cafe',
        biasLat: lat,
        biasLng: lng,
        radiusMeters,
        bounded: true,
        limit: 4,
      }),
    ]);

    const combined = dedupeAndSortPlaces(
      [...wikiSpots, ...attractions, ...parks, ...cafes],
      lat,
      lng,
      Math.max(6000, radiusMeters * 1.4)
    );
    return combined.slice(0, 18);
  });
}

type OsrmStep = {
  distance?: number;
  duration?: number;
  name?: string;
  maneuver?: {
    type?: string;
    modifier?: string;
  };
};

type OsrmRoute = {
  distance?: number;
  duration?: number;
  geometry?: { coordinates?: Array<[number, number]> };
  legs?: Array<{
    distance?: number;
    duration?: number;
    steps?: OsrmStep[];
  }>;
};

export function formatOsrmStepInstruction(step: OsrmStep): string {
  const mType = (step.maneuver?.type || 'continue').toLowerCase();
  const mod = (step.maneuver?.modifier || '').toLowerCase();
  const street = step.name?.trim();
  const onStreet = street ? ` onto ${street}` : '';

  if (mType === 'depart') {
    return street ? `Head ${mod || 'straight'} on ${street}` : `Head ${mod || 'straight'}`;
  }
  if (mType === 'arrive') {
    return street ? `Arrive at destination on ${street}` : 'Arrive at stop';
  }
  if (mType === 'roundabout' || mType === 'rotary') {
    return street ? `Take the roundabout onto ${street}` : 'Continue through roundabout';
  }
  if (mType === 'turn' || mType === 'end of road' || mType === 'fork') {
    if (mod.includes('left')) return `Turn ${mod}${onStreet}`;
    if (mod.includes('right')) return `Turn ${mod}${onStreet}`;
    if (mod === 'uturn') return `Make a U-turn${onStreet}`;
  }
  return street ? `Continue on ${street}` : 'Continue walking';
}

/**
 * Free street-level walking directions powered by OpenStreetMap OSRM public foot routing.
 */
export async function fetchOpenWalkingRoutes(
  waypoints: LatLngLiteral[],
  alternatives = true
): Promise<OpenWalkRoute[]> {
  if (waypoints.length < 2) return [];
  const cleanPts = waypoints.slice(0, 14);
  const coordStr = cleanPts.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
  const cacheKey = `owalk:${coordStr}:${alternatives ? 'alt' : 'one'}`;

  return routeCache.coalesce(cacheKey, async () => {
    const query = `overview=full&geometries=geojson&steps=true&alternatives=${alternatives ? 'true' : 'false'}`;
    const endpoints = [
      `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coordStr}?${query}`,
      `https://router.project-osrm.org/route/v1/foot/${coordStr}?${query}`,
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': OSM_USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(6500),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as { code?: string; routes?: OsrmRoute[] };
        if (data.code !== 'Ok' || !Array.isArray(data.routes) || data.routes.length === 0) {
          continue;
        }
        const mapped: OpenWalkRoute[] = data.routes
          .map((r, idx): OpenWalkRoute | null => {
            const coords = r.geometry?.coordinates ?? [];
            const path: LatLngLiteral[] = coords
              .filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))
              .map(([lng, lat]) => ({ lat, lng }));
            if (path.length < 2) return null;

            const legs: RouteLegInfo[] = (r.legs ?? []).map((leg) => {
              const steps: RouteStepInfo[] = (leg.steps ?? [])
                .filter((st) => (st.distance ?? 0) > 0 || st.maneuver?.type === 'arrive')
                .map((st) => ({
                  instruction: formatOsrmStepInstruction(st),
                  distanceMeters: Math.round(st.distance ?? 0),
                  durationMillis: Math.round((st.duration ?? 0) * 1000),
                  maneuver: st.maneuver?.modifier || st.maneuver?.type,
                }));
              return {
                distanceMeters: Math.round(leg.distance ?? 0),
                durationMillis: Math.round((leg.duration ?? 0) * 1000),
                steps,
              };
            });

            return {
              id: `osm-route-${idx}`,
              label: idx === 0 ? 'Walking route' : `Alternative ${idx + 1}`,
              path,
              legs,
              distanceMeters: Math.round(r.distance ?? 0),
              durationMillis: Math.round((r.duration ?? 0) * 1000),
              source: 'osrm',
            };
          })
          .filter((r): r is OpenWalkRoute => r !== null);

        if (mapped.length > 0) return mapped;
      } catch {
        // Try next OSRM endpoint
      }
    }

    return [];
  });
}
