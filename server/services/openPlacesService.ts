import { TtlCache } from '../cache.ts';
import type {
  LatLngLiteral,
  NearbyPlaceCategory,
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
  editorialSummary?: string;
  openingHours?: string;
  website?: string;
  phoneNumber?: string;
  source: 'osm' | 'wikipedia';
  hasWikipedia?: boolean;
  hasWikidata?: boolean;
  wikipediaTitle?: string;
  heritage?: string;
  historic?: string;
  tourism?: string;
  scenicViewpoint?: boolean;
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
 * Normalizes common user spelling typos for everyday POI categories and strips
 * conversational filler ("nearest", "find me a", "near me") so OpenStreetMap
 * keyword/category searches return real nearby POIs cleanly.
 */
export function cleanOsmSearchQuery(raw: string): string {
  return raw
    .trim()
    .replace(/\b(?:pharmachy|pharmcy|farmacy|pharamcy|pharmasy|phrmacy|aushadhi|medical\s+store)\b/gi, 'pharmacy')
    .replace(/\b(?:hostpital|hospitl|hosptial)\b/gi, 'hospital')
    .replace(/\b(?:restuarant|resturant|restrant|restaurent)\b/gi, 'restaurant')
    .replace(/\b(?:coffe|caffee|cofee)\b/gi, 'cafe')
    .replace(/\b(?:tempel)\b/gi, 'temple')
    .replace(/\b(?:supemarket|supermrket)\b/gi, 'supermarket')
    .replace(/\b(?:grocry)\b/gi, 'grocery')
    .replace(
      /^(?:please\s+)?(?:can you\s+)?(?:show|find|get|take|give|locate|search|look|take me)\s+(?:me\s+)?(?:to\s+)?(?:the\s+|a\s+|an\s+|some\s+)?/i,
      ''
    )
    .replace(
      /\b(?:nearnest|nearest|nerest|neares|closest|closets|nearby|near me|around me|around here|close to me|from here|right now|famous places to visit|places to visit)\b/gi,
      ' '
    )
    .replace(/\b(?:good|best|top|nice|quiet|silent|lively|crowded|popular|different|another|open)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,\s.?!-]+|[,\s.?!-]+$/g, '')
    .trim();
}

function buildOverpassCategoryClauses(cleanedQuery: string): string[] {
  const q = cleanedQuery.toLowerCase();
  const clauses: string[] = [];
  if (/\b(pharmacy|chemist|drugstore|medicine|medical)\b/.test(q)) {
    clauses.push(
      `nwr["amenity"="pharmacy"]`,
      `nwr["healthcare"="pharmacy"]`,
      `nwr["shop"="chemist"]`
    );
  }
  if (/\b(hospital|clinic|doctor|emergency)\b/.test(q)) {
    clauses.push(`nwr["amenity"~"hospital|clinic|doctors"]`);
  }
  if (/\b(atm|bank)\b/.test(q)) {
    clauses.push(`nwr["amenity"~"atm|bank"]`);
  }
  if (/\b(cafe|coffee)\b/.test(q)) {
    clauses.push(`nwr["amenity"~"cafe|coffee_shop"]`);
  }
  if (/\b(restaurant|food|eat|dinner|lunch|breakfast)\b/.test(q)) {
    clauses.push(`nwr["amenity"~"restaurant|fast_food|food_court"]`);
  }
  if (/\bbakery\b/.test(q)) {
    clauses.push(`nwr["shop"="bakery"]`, `nwr["amenity"="bakery"]`);
  }
  if (/\b(park|garden)\b/.test(q)) {
    clauses.push(`nwr["leisure"~"park|garden"]`);
  }
  if (/\b(temple|church|mosque|shrine|worship)\b/.test(q)) {
    clauses.push(`nwr["amenity"="place_of_worship"]`, `nwr["historic"="temple"]`);
  }
  if (/\b(supermarket|grocery|convenience|vegetable|vegetables|sabji|tarkari|market|bazar|bazaar|mandi|haat|mart|produce)\b/.test(q)) {
    clauses.push(
      `nwr["shop"~"supermarket|greengrocer|convenience|general|department_store"]`,
      `nwr["amenity"="marketplace"]`
    );
  }
  if (/\b(hotel|lodging|hostel)\b/.test(q)) {
    clauses.push(`nwr["tourism"~"hotel|guest_house|hostel"]`);
  }
  if (/\b(toilet|restroom|washroom|bathroom)\b/.test(q)) {
    clauses.push(`nwr["amenity"="toilets"]`);
  }
  if (/\b(bus\s*stop|bus\s*station|station)\b/.test(q)) {
    clauses.push(`nwr["amenity"="bus_station"]`, `nwr["highway"="bus_stop"]`);
  }
  if (/\b(petrol|gas|fuel)\b/.test(q)) {
    clauses.push(`nwr["amenity"="fuel"]`);
  }
  return clauses;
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
        hasWikipedia: true,
        wikipediaTitle: g.title,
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

const isCoordinateLabel = (val: string) =>
  /^-?\d+(?:\.\d+)?,\s*-?\d+(?:\.\d+)?$/.test(val.trim());

/**
 * Free reverse geocoding using OpenStreetMap Nominatim (with Photon fallback).
 * Never caches raw coordinate fallback strings so transient timeouts self-heal.
 */
export async function openReverseGeocode(lat: number, lng: number): Promise<string> {
  const cacheKey = `orev:${geoCacheKey(lat, lng, 3)}`;
  return reverseCache.coalesce(
    cacheKey,
    async () => {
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
    },
    30 * 60 * 1000,
    (val) => Boolean(val && !isCoordinateLabel(val))
  );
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
  const rawTrimmed = query.trim();
  const corrected = cleanOsmSearchQuery(rawTrimmed);
  const trimmed = corrected && corrected.length >= 2 ? corrected : rawTrimmed;
  if (trimmed.length < 2) return [];
  const hasBias = typeof biasLat === 'number' && typeof biasLng === 'number';
  const biasKey = hasBias ? geoCacheKey(biasLat!, biasLng!, 2) : 'global';
  const cacheKey = `oauto:${trimmed.toLowerCase()}:${biasKey}:${limit}`;

  return autocompleteCache.coalesce(
    cacheKey,
    async () => {
      const [photonLocal, nomLocal] = await Promise.all([
        fetchPhotonSearch({
          query: trimmed,
          biasLat,
          biasLng,
          bboxRadiusMeters: hasBias ? 30_000 : undefined,
          limit,
        }),
        hasBias
          ? fetchNominatimSearch({
              query: trimmed,
              biasLat,
              biasLng,
              radiusMeters: 25_000,
              bounded: true,
              limit: Math.min(4, limit),
            })
          : Promise.resolve([] as OpenPlaceCandidate[]),
      ]);
      const combinedLocal = dedupeAndSortPlaces(
        [...photonLocal, ...nomLocal],
        hasBias ? biasLat : undefined,
        hasBias ? biasLng : undefined
      );
      if (combinedLocal.length >= 2) {
        return combinedLocal.slice(0, limit);
      }

      // Global city/landmark autocomplete fallback if nothing matched locally
      const [photonGlobal, nomGlobal] = await Promise.all([
        fetchPhotonSearch({
          query: trimmed,
          biasLat,
          biasLng,
          limit,
        }),
        fetchNominatimSearch({
          query: trimmed,
          biasLat,
          biasLng,
          radiusMeters: 25_000,
          bounded: false,
          limit,
        }),
      ]);
      const merged: OpenPlaceCandidate[] = [...combinedLocal];
      const seen = new Set<string>(
        combinedLocal.map((item) => `${item.name.toLowerCase()}::${item.latitude.toFixed(2)},${item.longitude.toFixed(2)}`)
      );
      for (const item of [...photonGlobal, ...nomGlobal]) {
        const k = `${item.name.toLowerCase()}::${item.latitude.toFixed(2)},${item.longitude.toFixed(2)}`;
        if (!seen.has(k)) {
          seen.add(k);
          merged.push(item);
        }
      }
      return merged.slice(0, limit);
    },
    undefined,
    (items) => items.length > 0
  );
}

/**
 * Free place list search (strictly bounded near user when coords supplied;
 * combines Overpass category POIs + Nominatim + Photon so typos & local names resolve locally;
 * NEVER escapes across continents when bias coordinates are provided).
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

  return searchCache.coalesce(
    cacheKey,
    async () => {
      if (hasBias) {
        const categoryClauses = buildOverpassCategoryClauses(cleaned);
        // Strictly bounded local search first so "pharmacy" or typos never return a place in another country
        const [nomLocal, photonLocal, overpassLocal] = await Promise.all([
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
          categoryClauses.length > 0
            ? fetchOverpassClauses(biasLat!, biasLng!, 6000, categoryClauses)
            : Promise.resolve([] as OpenPlaceCandidate[]),
        ]);
        const localCombined = dedupeAndSortPlaces(
          [...overpassLocal, ...nomLocal, ...photonLocal],
          biasLat,
          biasLng,
          9000
        );
        if (localCombined.length > 0) {
          return localCombined.slice(0, maxResultCount);
        }

        // Widen bounded box to 25km for sparser towns / suburbs, still strictly local
        const [nomWide, photonWide, overpassWide] = await Promise.all([
          fetchNominatimSearch({
            query: cleaned,
            biasLat,
            biasLng,
            radiusMeters: 25_000,
            bounded: true,
            limit: maxResultCount,
          }),
          fetchPhotonSearch({
            query: cleaned,
            biasLat,
            biasLng,
            bboxRadiusMeters: 25_000,
            limit: maxResultCount,
          }),
          categoryClauses.length > 0
            ? fetchOverpassClauses(biasLat!, biasLng!, 18_000, categoryClauses)
            : Promise.resolve([] as OpenPlaceCandidate[]),
        ]);
        const wideCombined = dedupeAndSortPlaces(
          [...overpassWide, ...nomWide, ...photonWide],
          biasLat,
          biasLng,
          30_000
        );
        if (wideCombined.length > 0) {
          return wideCombined.slice(0, maxResultCount);
        }

        // CRITICAL: Never leak across continents when searching around user coordinates!
        return [];
      }

      // Global/unbounded search (ONLY when no bias coords passed, e.g. explicit remote city)
      const [nomGlobal, photonGlobal] = await Promise.all([
        fetchNominatimSearch({
          query: cleaned,
          bounded: false,
          limit: maxResultCount,
        }),
        fetchPhotonSearch({
          query: cleaned,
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
    },
    undefined,
    (items) => items.length > 0
  );
}

export type OverpassElement = {
  type?: 'node' | 'way' | 'relation';
  id?: number;
  lat?: number;
  lon?: number;
  center?: { lat?: number; lon?: number };
  tags?: Record<string, string>;
};

export function parseOverpassElement(el: OverpassElement): OpenPlaceCandidate | null {
  const tags = el.tags;
  if (!tags) return null;
  const name = (tags['name:en'] || tags.name || tags['official_name'] || '').trim();
  if (!name) return null;

  const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
  const lng = typeof el.lon === 'number' ? el.lon : el.center?.lon;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }

  const rawCategory =
    tags.tourism ? 'tourism'
      : tags.historic ? 'historic'
        : tags.leisure ? 'leisure'
          : tags.amenity ? 'amenity'
            : tags.shop ? 'shop'
              : tags.natural ? 'natural'
                : 'place';
  const rawType =
    tags.tourism || tags.historic || tags.leisure || tags.amenity || tags.shop || tags.natural || '';
  const primaryType = mapOsmTypeToPrimaryType(rawCategory, rawType);

  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ').trim();
  const area = tags['addr:suburb'] || tags['addr:neighbourhood'] || tags['addr:city'] || '';
  const address = [street, area].filter(Boolean).join(', ') || tags['addr:full'] || undefined;

  const phone = tags['contact:phone'] || tags.phone || '';
  const summaryParts = [
    tags['description:en'] || tags.description || '',
    tags.brand ? `Brand: ${tags.brand}` : '',
    tags.cuisine ? `Cuisine: ${tags.cuisine.replace(/;/g, ', ')}` : '',
    tags.dispensing === 'yes' ? 'Prescription dispensing' : '',
    tags.emergency === 'yes' ? 'Emergency care' : '',
    tags.wheelchair === 'yes' ? 'Wheelchair accessible' : '',
    phone ? `Phone: ${phone}` : '',
  ].filter(Boolean);

  const hasWikipedia = Boolean(tags.wikipedia || tags['wikipedia:en']);
  const hasWikidata = Boolean(tags.wikidata);
  const wikipediaTitle = tags.wikipedia || tags['wikipedia:en'] || undefined;

  return {
    id: `osm-${el.type || 'n'}-${el.id ?? `${lat.toFixed(4)}-${lng.toFixed(4)}`}`,
    name,
    latitude: lat,
    longitude: lng,
    address,
    primaryType,
    types: primaryType ? [primaryType] : undefined,
    editorialSummary: summaryParts.length > 0 ? summaryParts.join(' · ') : undefined,
    openingHours: tags.opening_hours,
    website: tags.website || tags['contact:website'],
    phoneNumber: phone || undefined,
    source: 'osm',
    ...(hasWikipedia ? { hasWikipedia: true } : {}),
    ...(hasWikidata ? { hasWikidata: true } : {}),
    ...(wikipediaTitle ? { wikipediaTitle } : {}),
    ...(tags.heritage ? { heritage: tags.heritage } : {}),
    ...(tags.historic ? { historic: tags.historic } : {}),
    ...(tags.tourism ? { tourism: tags.tourism } : {}),
    ...(tags.tourism === 'viewpoint' || tags.natural === 'peak' ? { scenicViewpoint: true } : {}),
  };
}

export function buildOverpassNearbyQuery(
  lat: number,
  lng: number,
  radiusMeters: number,
  category: NearbyPlaceCategory = 'all'
): string {
  const r = Math.min(16_000, Math.max(400, Math.round(radiusMeters)));
  const pt = `${r},${lat.toFixed(5)},${lng.toFixed(5)}`;
  const clauses: string[] = [];

  if (category === 'all' || category === 'sights') {
    clauses.push(
      `nwr["tourism"~"attraction|viewpoint|museum|gallery|artwork|monument"](around:${pt});`,
      `nwr["historic"~"monument|memorial|temple|palace|fort|ruins|castle|archaeological_site"](around:${pt});`,
      `nwr["amenity"="place_of_worship"]["name"](around:${pt});`
    );
  }
  if (category === 'all' || category === 'culture') {
    clauses.push(
      `nwr["tourism"~"museum|gallery"](around:${pt});`,
      `nwr["amenity"~"library|theatre|arts_centre|cinema"](around:${pt});`
    );
  }
  if (category === 'all' || category === 'parks') {
    clauses.push(
      `nwr["leisure"~"park|garden|nature_reserve|playground"](around:${pt});`,
      `nwr["natural"~"peak|water|beach|wood"](around:${pt});`
    );
  }
  if (category === 'all' || category === 'food') {
    clauses.push(
      `nwr["amenity"~"cafe|restaurant|bakery|fast_food|ice_cream"](around:${pt});`
    );
  }
  if (category === 'all' || category === 'essentials') {
    clauses.push(
      `nwr["amenity"~"pharmacy|hospital|clinic|atm|bank|drinking_water|toilets|bus_station"](around:${pt});`,
      `nwr["shop"~"supermarket|convenience|chemist|bakery|mall"](around:${pt});`
    );
  }

  return `[out:json][timeout:8];(\n${clauses.join('\n')}\n);out center 50;`;
}

async function fetchOverpassRaw(query: string): Promise<OpenPlaceCandidate[]> {
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'User-Agent': OSM_USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('text/html')) continue;
      const data = (await res.json()) as { elements?: OverpassElement[] };
      const parsed = (data.elements ?? [])
        .map(parseOverpassElement)
        .filter((item): item is OpenPlaceCandidate => item !== null);
      if (parsed.length > 0) {
        return parsed;
      }
    } catch {
      // Try next Overpass mirror
    }
  }
  return [];
}

async function fetchOverpassClauses(
  lat: number,
  lng: number,
  radiusMeters: number,
  prefixes: string[]
): Promise<OpenPlaceCandidate[]> {
  if (prefixes.length === 0) return [];
  const r = Math.min(18_000, Math.max(500, Math.round(radiusMeters)));
  const pt = `${r},${lat.toFixed(5)},${lng.toFixed(5)}`;
  const body = prefixes.map((p) => `${p}(around:${pt});`).join('\n');
  const query = `[out:json][timeout:8];(\n${body}\n);out center 25;`;
  return fetchOverpassRaw(query);
}

async function fetchOverpassNearby(
  lat: number,
  lng: number,
  radiusMeters: number,
  category: NearbyPlaceCategory
): Promise<OpenPlaceCandidate[]> {
  const query = buildOverpassNearbyQuery(lat, lng, radiusMeters, category);
  return fetchOverpassRaw(query);
}

/**
 * Free nearby POI & sightseeing discovery powered by OpenStreetMap Overpass API +
 * Wikipedia Geosearch + Nominatim/Photon fallback.
 */
export async function openExploreNearbyPlaces(
  lat: number,
  lng: number,
  radiusMeters = 3000,
  category: NearbyPlaceCategory = 'all'
): Promise<OpenPlaceCandidate[]> {
  const safeRadius = Math.min(16_000, Math.max(500, Math.round(radiusMeters)));
  const cacheKey = `oexplore:${category}:${geoCacheKey(lat, lng, 3)}:${Math.round(safeRadius / 500) * 500}`;

  return nearbyCache.coalesce(
    cacheKey,
    async () => {
      const includeWiki = category === 'all' || category === 'sights' || category === 'culture';
      const [overpassItems, wikiSpots] = await Promise.all([
        fetchOverpassNearby(lat, lng, safeRadius, category),
        includeWiki
          ? fetchWikipediaNearbyLandmarks(lat, lng, Math.max(3000, safeRadius), 10)
          : Promise.resolve([] as OpenPlaceCandidate[]),
      ]);

      let pool = [...overpassItems, ...wikiSpots];

      // Secondary fallback via Photon + bounded Nominatim if Overpass returned sparse/rate-limited data
      if (pool.length < 8) {
        const fallbackTerms =
          category === 'food'
            ? ['cafe', 'restaurant']
            : category === 'essentials'
              ? ['pharmacy', 'hospital', 'bank']
              : category === 'parks'
                ? ['park', 'garden']
                : category === 'culture'
                  ? ['museum', 'library']
                  : ['temple', 'park', 'pharmacy', 'cafe'];
        const extra = await Promise.all([
          ...fallbackTerms.slice(0, 3).map((term) =>
            fetchPhotonSearch({
              query: term,
              biasLat: lat,
              biasLng: lng,
              bboxRadiusMeters: safeRadius,
              limit: 6,
            })
          ),
          ...fallbackTerms.slice(0, 2).map((term) =>
            fetchNominatimSearch({
              query: term,
              biasLat: lat,
              biasLng: lng,
              radiusMeters: safeRadius,
              bounded: true,
              limit: 6,
            })
          ),
        ]);
        pool = [...pool, ...extra.flat()];
      }

      const combined = dedupeAndSortPlaces(pool, lat, lng, Math.max(5000, safeRadius * 1.35));
      return combined.slice(0, 24);
    },
    15 * 60 * 1000,
    (items) => items.length > 0
  );
}

/**
 * Free nearby sightseeing & POI discovery using Overpass + Wikipedia Geosearch.
 */
export async function openSearchNearbyLandmarks(
  lat: number,
  lng: number,
  radiusMeters = 4500
): Promise<OpenPlaceCandidate[]> {
  const items = await openExploreNearbyPlaces(lat, lng, radiusMeters, 'all');
  return items.slice(0, 20);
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

  return routeCache.coalesce(
    cacheKey,
    async () => {
      const query = `overview=full&geometries=geojson&steps=true&alternatives=${alternatives ? 'true' : 'false'}`;
      const endpoints = [
        `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coordStr}?${query}`,
        `https://router.project-osrm.org/route/v1/foot/${coordStr}?${query}`,
      ];

      for (const url of endpoints) {
        try {
          const res = await fetch(url, {
            headers: { 'User-Agent': OSM_USER_AGENT, Accept: 'application/json' },
            signal: AbortSignal.timeout(8000),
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
    },
    10 * 60 * 1000,
    (routes) => routes.length > 0
  );
}
