import { TtlCache } from '../cache.ts';
import { haversineDistanceMeters } from '../../src/shared/tourLogic.ts';

const wikiCache = new TtlCache<string>(400, 60 * 60 * 1000); // 60 min TTL

const NON_PHOTO_PATTERNS =
  /\.(svg|gif)(\?|$)|flag_of|coat_of_arms|locator_map|blank_map|_map\.|pictogram|commons-logo|wiki|ambox|emblem|seal_of/i;

const GENERIC_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'near',
  'chowk',
  'road',
  'marg',
  'street',
  'lane',
  'plaza',
  'square',
  'center',
  'centre',
  'uttar',
  'dakshin',
  'purba',
  'paschim',
  'north',
  'south',
  'east',
  'west',
  'new',
  'old',
  'main',
  'city',
  'town',
  'park',
  'hotel',
  'cafe',
  'shop',
  'store',
  'temple',
  'mandir',
  'church',
  'mosque',
  'market',
  'bazar',
  'bazaar',
  'hospital',
  'pharmacy',
  'clinic',
  'medical',
  'bank',
  'station',
  'building',
]);

function significantTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !GENERIC_STOP_WORDS.has(w));
}

function isUsableWikiPhotoUrl(url: string | undefined): url is string {
  if (!url) return false;
  if (!url.startsWith('https://')) return false;
  return !NON_PHOTO_PATTERNS.test(url);
}

function titleMatchesPlace(placeName: string, articleTitle: string): boolean {
  const normPlace = placeName.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
  const normTitle = articleTitle.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
  if (!normPlace || !normTitle) return false;
  if (normTitle === normPlace || normPlace.includes(normTitle) || normTitle.includes(normPlace)) {
    return true;
  }
  const placeTokens = significantTokens(normPlace);
  const titleTokens = new Set(
    normTitle.split(/\s+/).filter((w) => w.length >= 3)
  );
  if (placeTokens.length === 0) return false;
  const overlap = placeTokens.filter((t) => titleTokens.has(t)).length;
  return overlap >= Math.min(2, placeTokens.length);
}

export async function getWikipediaSummary(
  query: string,
  coords?: { lat: number; lng: number }
): Promise<string> {
  const cleaned = query.trim();
  if (!cleaned) return '';

  const coordKey = coords
    ? `@${coords.lat.toFixed(2)},${coords.lng.toFixed(2)}`
    : '';
  const cacheKey = `${cleaned.toLowerCase()}${coordKey}`;

  return wikiCache.coalesce(cacheKey, async () => {
    try {
      const searchUrl = new URL('https://en.wikipedia.org/w/api.php');
      searchUrl.searchParams.set('action', 'query');
      searchUrl.searchParams.set('generator', 'search');
      searchUrl.searchParams.set('gsrsearch', cleaned);
      searchUrl.searchParams.set('gsrlimit', '3');
      searchUrl.searchParams.set('prop', 'extracts|coordinates');
      searchUrl.searchParams.set('exintro', 'true');
      searchUrl.searchParams.set('explaintext', 'true');
      searchUrl.searchParams.set('format', 'json');

      const res = await fetch(searchUrl.toString(), {
        headers: { 'User-Agent': 'WayfarerTourGuide/2.0 (aistudio-build)' },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return '';
      const data = (await res.json()) as {
        query?: {
          pages?: Record<
            string,
            {
              title?: string;
              index?: number;
              extract?: string;
              coordinates?: Array<{ lat?: number; lon?: number }>;
            }
          >;
        };
      };
      const pages = Object.values(data.query?.pages ?? {}).sort(
        (a, b) => (a.index ?? 99) - (b.index ?? 99)
      );

      for (const page of pages) {
        if (!page.extract) continue;
        const c = page.coordinates?.[0];
        // If both article and target have coordinates, reject summaries from > 35km away
        if (
          coords &&
          typeof c?.lat === 'number' &&
          typeof c?.lon === 'number' &&
          haversineDistanceMeters(coords, { lat: c.lat, lng: c.lon }) > 35_000
        ) {
          continue;
        }
        return page.extract.slice(0, 1400).trim();
      }
      return '';
    } catch {
      return '';
    }
  });
}

const wikiImageCache = new TtlCache<string | null>(400, 60 * 60 * 1000);

/**
 * Returns a Wikipedia thumbnail ONLY when strictly verified against the place's real
 * geographic coordinates (within 2.5 km) AND matching title tokens.
 * Prevents fuzzy cross-city mismatches (e.g. showing Varanasi ghats for a temple in Biratnagar).
 */
export async function getWikipediaThumbnailUrl(
  query: string,
  coords?: { lat: number; lng: number }
): Promise<string | null> {
  const cleaned = query.trim();
  if (!cleaned || !coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) {
    return null;
  }

  const cacheKey = `${cleaned.toLowerCase()}@${coords.lat.toFixed(3)},${coords.lng.toFixed(3)}`;
  return wikiImageCache.coalesce(cacheKey, async () => {
    try {
      // Query search candidates WITH their exact coordinates so we can strictly verify proximity
      const searchUrl = new URL('https://en.wikipedia.org/w/api.php');
      searchUrl.searchParams.set('action', 'query');
      searchUrl.searchParams.set('generator', 'search');
      searchUrl.searchParams.set('gsrsearch', cleaned);
      searchUrl.searchParams.set('gsrlimit', '5');
      searchUrl.searchParams.set('prop', 'pageimages|coordinates');
      searchUrl.searchParams.set('piprop', 'thumbnail');
      searchUrl.searchParams.set('pithumbsize', '640');
      searchUrl.searchParams.set('format', 'json');

      const searchRes = await fetch(searchUrl.toString(), {
        headers: { 'User-Agent': 'WayfarerTourGuide/2.0 (aistudio-build)' },
        signal: AbortSignal.timeout(3200),
      });
      if (searchRes.ok) {
        const data = (await searchRes.json()) as {
          query?: {
            pages?: Record<
              string,
              {
                title?: string;
                thumbnail?: { source?: string };
                coordinates?: Array<{ lat?: number; lon?: number }>;
              }
            >;
          };
        };
        const pages = Object.values(data.query?.pages ?? {});
        for (const page of pages) {
          const src = page.thumbnail?.source;
          const title = page.title ?? '';
          const c = page.coordinates?.[0];
          if (!isUsableWikiPhotoUrl(src) || typeof c?.lat !== 'number' || typeof c?.lon !== 'number') {
            continue;
          }
          const dist = haversineDistanceMeters(coords, { lat: c.lat, lng: c.lon });
          if (dist <= 2500 && titleMatchesPlace(cleaned, title)) {
            return src;
          }
        }
      }

      // Secondary check: Wikipedia geosearch within 1,200m with strict name match
      const geoUrl = new URL('https://en.wikipedia.org/w/api.php');
      geoUrl.searchParams.set('action', 'query');
      geoUrl.searchParams.set('generator', 'geosearch');
      geoUrl.searchParams.set('ggscoord', `${coords.lat}|${coords.lng}`);
      geoUrl.searchParams.set('ggsradius', '1200');
      geoUrl.searchParams.set('ggslimit', '8');
      geoUrl.searchParams.set('prop', 'pageimages');
      geoUrl.searchParams.set('piprop', 'thumbnail');
      geoUrl.searchParams.set('pithumbsize', '640');
      geoUrl.searchParams.set('format', 'json');

      const geoRes = await fetch(geoUrl.toString(), {
        headers: { 'User-Agent': 'WayfarerTourGuide/2.0 (aistudio-build)' },
        signal: AbortSignal.timeout(3200),
      });
      if (!geoRes.ok) return null;
      const geoData = (await geoRes.json()) as {
        query?: {
          pages?: Record<
            string,
            {
              title?: string;
              thumbnail?: { source?: string };
            }
          >;
        };
      };
      const geoPages = Object.values(geoData.query?.pages ?? {});
      for (const page of geoPages) {
        const src = page.thumbnail?.source;
        const title = page.title ?? '';
        if (isUsableWikiPhotoUrl(src) && titleMatchesPlace(cleaned, title)) {
          return src;
        }
      }
      return null;
    } catch {
      return null;
    }
  });
}
