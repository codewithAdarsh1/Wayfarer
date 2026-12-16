import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, PaddingOptions, StyleSpecification } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type {
  LandmarkStop,
  LatLngLiteral,
  PathQualityReport,
  RouteAlternativeSummary,
  RouteLegInfo,
  RouteProfile,
  RouteSummaryInfo,
  StabilizedLocationFix,
} from '../shared/types';
import {
  haversineDistanceMeters,
  normalizeCoordinates,
  quantizeRouteOrigin,
  sanitizeSlugId,
  shouldIncludeOriginInRoute,
} from '../shared/tourLogic';
import { classifyLocationAccuracy, type ViewportBoundsBox } from '../shared/locationFilter';
import {
  computeReportConfidence,
  evaluateRouteQuality,
  formatReportAge,
  generateCorridorDetourWaypoints,
  generateHazardBypassWaypoints,
  getPolylineMidpoint,
  isHazardCategory,
  isReportActive,
  PATH_REPORT_CATEGORIES,
  ROUTE_PROFILE_META,
} from '../shared/routeQuality';
import { fetchOpenWalkRoutes } from '../utils/clientApi';

export type SharedCameraApi = {
  centerOn: (target: LatLngLiteral, zoom?: number, compensateSidebar?: boolean) => void;
  fitPoints: (points: LatLngLiteral[]) => void;
  getCenter: () => LatLngLiteral;
  getVisualCenter: () => LatLngLiteral;
  getVisibleBounds: () => ViewportBoundsBox | null;
  getZoom: () => number;
};

type MobileSheetSnap = 'peek' | 'half' | 'full';

type FreeMapCanvasProps = {
  initialCenter: LatLngLiteral;
  initialZoom: number;
  apiRef: MutableRefObject<SharedCameraApi | null>;
  liveCenterRef: MutableRefObject<LatLngLiteral>;
  mobileSheetSnapRef: MutableRefObject<MobileSheetSnap>;
  mapClickMode: 'none' | 'pin_start' | 'add_stop';
  locationFix: StabilizedLocationFix | null;
  stops: LandmarkStop[];
  candidateOptions: LandmarkStop[];
  nearbyPlaces: LandmarkStop[];
  showNearbyPins: boolean;
  previewPlace: LandmarkStop | null;
  selectedStopId: string | null;
  hoveredOptionId: string | null;
  reports: PathQualityReport[];
  showReportsOnMap: boolean;
  selectedReportId: string | null;
  routeProfile: RouteProfile;
  isRoundTrip: boolean;
  selectedAlternativeId: string | null;
  fitTrigger: number;
  retryTrigger: number;
  mobileBottomPaddingPx: number;
  onUserDragStart: () => void;
  onIdle: () => void;
  onViewportChange: (bounds: ViewportBoundsBox | null, visualCenter: LatLngLiteral) => void;
  onMapClick: (latLng: LatLngLiteral) => void;
  onClickUserMarker: () => void;
  onDragManualPin: (nextPos: LatLngLiteral) => void;
  onSelectStop: (stop: LandmarkStop) => void;
  onSelectCandidateOption: (opt: LandmarkStop) => void;
  onSelectNearbyPlace: (place: LandmarkStop) => void;
  onSelectReport: (report: PathQualityReport) => void;
  onVerifyReport: (id: string, vote: 'confirm' | 'cleared') => void;
  onDeleteReport: (id: string) => void;
  onCloseReport: () => void;
  onRouteSummary: (summary: RouteSummaryInfo | null) => void;
  onSelectAlternative: (altId: string) => void;
  onRouteError: (message: string | null) => void;
  onRouteLoading: (loading: boolean) => void;
};

const DESKTOP_SIDEBAR_OCCLUDED_PX = 396;
const OPENFREEMAP_LIBERTY_STYLE = 'https://tiles.openfreemap.org/styles/liberty';
const OPENFREEMAP_BRIGHT_STYLE = 'https://tiles.openfreemap.org/styles/bright';

const VECTOR_POI_LAYER_IDS = ['poi_r20', 'poi_r7', 'poi_r1', 'poi_transit'] as const;

const SRC_ACC_CIRCLE = 'wf-acc-circle-src';
const LYR_ACC_FILL = 'wf-acc-fill';
const LYR_ACC_OUTLINE = 'wf-acc-outline';

const SRC_REPORTS = 'wf-reports-src';
const LYR_REPORTS_FILL = 'wf-reports-fill';
const LYR_REPORTS_OUTLINE = 'wf-reports-outline';

const SRC_PREVIEW_LINE = 'wf-preview-line-src';
const LYR_PREVIEW_LINE = 'wf-preview-line';

const SRC_ROUTES_ALT = 'wf-routes-alt-src';
const LYR_ROUTES_ALT = 'wf-routes-alt';

const SRC_ROUTE_MAIN = 'wf-route-main-src';
const LYR_ROUTE_CASING = 'wf-route-casing';
const LYR_ROUTE_MAIN = 'wf-route-main';

type GeoJsonFeature = {
  type: 'Feature';
  properties: Record<string, unknown>;
  geometry:
    | { type: 'Polygon'; coordinates: number[][][] }
    | { type: 'LineString'; coordinates: number[][] };
};

type GeoJsonCollection = {
  type: 'FeatureCollection';
  features: GeoJsonFeature[];
};

type GeoSourceData = Parameters<GeoJSONSource['setData']>[0];

const EMPTY_FC: GeoJsonCollection = { type: 'FeatureCollection', features: [] };

const RASTER_FALLBACK_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      attribution: '&copy; OpenStreetMap contributors',
    },
  },
  layers: [
    {
      id: 'osm-tiles',
      type: 'raster',
      source: 'osm',
      minzoom: 0,
      maxzoom: 19,
    },
  ],
};

type CachedOsrmCandidate = {
  id: string;
  label: string;
  isDetour: boolean;
  path: LatLngLiteral[];
  legs: RouteLegInfo[];
  distanceMeters: number;
  durationMillis: number;
};

function arePathsNearlyIdentical(a: LatLngLiteral[], b: LatLngLiteral[]): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const midA = a[Math.floor(a.length / 2)];
  const midB = b[Math.floor(b.length / 2)];
  const qA = a[Math.floor(a.length / 4)];
  const qB = b[Math.floor(b.length / 4)];
  const dMid = Math.hypot((midA.lat - midB.lat) * 111_320, (midA.lng - midB.lng) * 90_000);
  const dQ = Math.hypot((qA.lat - qB.lat) * 111_320, (qA.lng - qB.lng) * 90_000);
  return dMid < 35 && dQ < 35;
}

function getMapLibrePadding(mobileBottomPx: number): PaddingOptions {
  const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 768;
  return isDesktop
    ? { left: DESKTOP_SIDEBAR_OCCLUDED_PX + 52, top: 88, right: 64, bottom: 72 }
    : {
        left: 32,
        top: 84,
        right: 32,
        bottom: Math.max(140, Math.min(440, mobileBottomPx)),
      };
}

function createCircleRing(lat: number, lng: number, radiusMeters: number, steps = 36): number[][] {
  const ring: number[][] = [];
  const dLat = radiusMeters / 111_320;
  const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
  const dLng = radiusMeters / (111_320 * cosLat);
  for (let i = 0; i <= steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    ring.push([lng + Math.cos(theta) * dLng, lat + Math.sin(theta) * dLat]);
  }
  return ring;
}

function mapVectorPoiType(props: Record<string, unknown>): string | undefined {
  const cls = String(props.class || '').toLowerCase();
  const sub = String(props.subclass || '').toLowerCase();
  const combined = `${sub} ${cls}`;
  if (/pharmacy|chemist/.test(combined)) return 'pharmacy';
  if (/hospital|clinic|doctors/.test(combined)) return 'hospital';
  if (/cafe|coffee/.test(combined)) return 'cafe';
  if (/restaurant|fast_food/.test(combined)) return 'restaurant';
  if (/bakery/.test(combined)) return 'bakery';
  if (/park|garden/.test(combined)) return 'park';
  if (/museum|gallery/.test(combined)) return 'museum';
  if (/place_of_worship|temple|hindu|buddhist/.test(combined)) return 'hindu_temple';
  if (/atm|bank/.test(combined)) return 'bank';
  if (/hotel|lodging|guest_house|hostel/.test(combined)) return 'lodging';
  if (/supermarket|mall|convenience/.test(combined)) return 'shopping_mall';
  if (/bus|station|railway/.test(combined)) return 'transit_station';
  return sub || cls || 'point_of_interest';
}

export function FreeMapCanvas({
  initialCenter,
  initialZoom,
  apiRef,
  liveCenterRef,
  mobileSheetSnapRef,
  mapClickMode,
  locationFix,
  stops,
  candidateOptions,
  nearbyPlaces,
  showNearbyPins,
  previewPlace,
  selectedStopId,
  hoveredOptionId,
  reports,
  showReportsOnMap,
  selectedReportId,
  routeProfile,
  isRoundTrip,
  selectedAlternativeId,
  fitTrigger,
  retryTrigger,
  mobileBottomPaddingPx,
  onUserDragStart,
  onIdle,
  onViewportChange,
  onMapClick,
  onClickUserMarker,
  onDragManualPin,
  onSelectStop,
  onSelectCandidateOption,
  onSelectNearbyPlace,
  onSelectReport,
  onVerifyReport,
  onDeleteReport,
  onCloseReport,
  onRouteSummary,
  onSelectAlternative,
  onRouteError,
  onRouteLoading,
}: FreeMapCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const [styleRevision, setStyleRevision] = useState(0);

  const userMarkersRef = useRef<maplibregl.Marker[]>([]);
  const stopMarkersRef = useRef<maplibregl.Marker[]>([]);
  const optionMarkersRef = useRef<maplibregl.Marker[]>([]);
  const nearbyMarkersRef = useRef<maplibregl.Marker[]>([]);
  const previewMarkersRef = useRef<maplibregl.Marker[]>([]);
  const reportMarkersRef = useRef<maplibregl.Marker[]>([]);
  const reportPopupRef = useRef<maplibregl.Popup | null>(null);

  const accCircleDataRef = useRef<GeoJsonCollection>(EMPTY_FC);
  const reportsDataRef = useRef<GeoJsonCollection>(EMPTY_FC);
  const previewLineDataRef = useRef<GeoJsonCollection>(EMPTY_FC);
  const altRoutesDataRef = useRef<GeoJsonCollection>(EMPTY_FC);
  const mainRouteDataRef = useRef<GeoJsonCollection>(EMPTY_FC);

  const candidatesRef = useRef<CachedOsrmCandidate[]>([]);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const lastFittedStopsKeyRef = useRef<string>('');
  const activeCandidateIdRef = useRef<string | null>(null);
  const inFlightRef = useRef<{ key: string; promise: Promise<CachedOsrmCandidate[]> } | null>(null);

  const callbacksRef = useRef({
    onUserDragStart,
    onIdle,
    onViewportChange,
    onMapClick,
    onClickUserMarker,
    onDragManualPin,
    onSelectStop,
    onSelectCandidateOption,
    onSelectNearbyPlace,
    onSelectReport,
    onVerifyReport,
    onDeleteReport,
    onCloseReport,
    onRouteSummary,
    onSelectAlternative,
    onRouteError,
    onRouteLoading,
  });
  useEffect(() => {
    callbacksRef.current = {
      onUserDragStart,
      onIdle,
      onViewportChange,
      onMapClick,
      onClickUserMarker,
      onDragManualPin,
      onSelectStop,
      onSelectCandidateOption,
      onSelectNearbyPlace,
      onSelectReport,
      onVerifyReport,
      onDeleteReport,
      onCloseReport,
      onRouteSummary,
      onSelectAlternative,
      onRouteError,
      onRouteLoading,
    };
  });

  const stopsRef = useRef(stops);
  const originRef = useRef(locationFix?.position ?? null);
  const reportsRef = useRef(reports);
  const profileRef = useRef(routeProfile);
  const roundTripRef = useRef(isRoundTrip);
  const mobileBottomPadRef = useRef(mobileBottomPaddingPx);
  const mapClickModeRef = useRef(mapClickMode);

  useEffect(() => {
    stopsRef.current = stops;
    originRef.current = locationFix?.position ?? null;
    reportsRef.current = reports;
    profileRef.current = routeProfile;
    roundTripRef.current = isRoundTrip;
    mobileBottomPadRef.current = mobileBottomPaddingPx;
    mapClickModeRef.current = mapClickMode;
  });

  const ensureGeoJsonOverlayLayers = (map: maplibregl.Map) => {
    if (!map.isStyleLoaded()) return;

    if (!map.getSource(SRC_ACC_CIRCLE)) {
      map.addSource(SRC_ACC_CIRCLE, { type: 'geojson', data: accCircleDataRef.current as unknown as GeoSourceData });
      map.addLayer({
        id: LYR_ACC_FILL,
        type: 'fill',
        source: SRC_ACC_CIRCLE,
        paint: {
          'fill-color': ['coalesce', ['get', 'color'], '#0284C7'],
          'fill-opacity': ['coalesce', ['get', 'fillOpacity'], 0.14],
        },
      });
      map.addLayer({
        id: LYR_ACC_OUTLINE,
        type: 'line',
        source: SRC_ACC_CIRCLE,
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#0284C7'],
          'line-width': 1.2,
          'line-opacity': 0.55,
        },
      });
    } else {
      (map.getSource(SRC_ACC_CIRCLE) as GeoJSONSource | undefined)?.setData(
        accCircleDataRef.current as unknown as GeoSourceData
      );
    }

    if (!map.getSource(SRC_REPORTS)) {
      map.addSource(SRC_REPORTS, { type: 'geojson', data: reportsDataRef.current as unknown as GeoSourceData });
      map.addLayer({
        id: LYR_REPORTS_FILL,
        type: 'fill',
        source: SRC_REPORTS,
        paint: {
          'fill-color': ['coalesce', ['get', 'color'], '#F59E0B'],
          'fill-opacity': ['coalesce', ['get', 'fillOpacity'], 0.16],
        },
      });
      map.addLayer({
        id: LYR_REPORTS_OUTLINE,
        type: 'line',
        source: SRC_REPORTS,
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#F59E0B'],
          'line-width': ['coalesce', ['get', 'strokeWidth'], 1.2],
          'line-opacity': ['coalesce', ['get', 'strokeOpacity'], 0.5],
        },
      });
    } else {
      (map.getSource(SRC_REPORTS) as GeoJSONSource | undefined)?.setData(
        reportsDataRef.current as unknown as GeoSourceData
      );
    }

    if (!map.getSource(SRC_PREVIEW_LINE)) {
      map.addSource(SRC_PREVIEW_LINE, { type: 'geojson', data: previewLineDataRef.current as unknown as GeoSourceData });
      map.addLayer({
        id: LYR_PREVIEW_LINE,
        type: 'line',
        source: SRC_PREVIEW_LINE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#0F766E',
          'line-width': 3.5,
          'line-opacity': 0.78,
          'line-dasharray': [2, 2],
        },
      });
    } else {
      (map.getSource(SRC_PREVIEW_LINE) as GeoJSONSource | undefined)?.setData(
        previewLineDataRef.current as unknown as GeoSourceData
      );
    }

    if (!map.getSource(SRC_ROUTES_ALT)) {
      map.addSource(SRC_ROUTES_ALT, { type: 'geojson', data: altRoutesDataRef.current as unknown as GeoSourceData });
      map.addLayer({
        id: LYR_ROUTES_ALT,
        type: 'line',
        source: SRC_ROUTES_ALT,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#475569',
          'line-width': 4.5,
          'line-opacity': 0.65,
          'line-dasharray': [2, 2],
        },
      });
    } else {
      (map.getSource(SRC_ROUTES_ALT) as GeoJSONSource | undefined)?.setData(
        altRoutesDataRef.current as unknown as GeoSourceData
      );
    }

    if (!map.getSource(SRC_ROUTE_MAIN)) {
      map.addSource(SRC_ROUTE_MAIN, { type: 'geojson', data: mainRouteDataRef.current as unknown as GeoSourceData });
      map.addLayer({
        id: LYR_ROUTE_CASING,
        type: 'line',
        source: SRC_ROUTE_MAIN,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': '#FFFFFF',
          'line-width': 9,
          'line-opacity': 0.92,
        },
      });
      map.addLayer({
        id: LYR_ROUTE_MAIN,
        type: 'line',
        source: SRC_ROUTE_MAIN,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['coalesce', ['get', 'color'], '#0F766E'],
          'line-width': 5.5,
          'line-opacity': 0.96,
        },
      });
    } else {
      (map.getSource(SRC_ROUTE_MAIN) as GeoJSONSource | undefined)?.setData(
        mainRouteDataRef.current as unknown as GeoSourceData
      );
    }
  };

  // Initialize MapLibre GL map once with OpenFreeMap Liberty vector style + fallback
  useEffect(() => {
    const el = containerRef.current;
    if (!el || mapRef.current) return;

    let styleStage: 'liberty' | 'bright' | 'raster' = 'liberty';
    const map = new maplibregl.Map({
      container: el,
      style: OPENFREEMAP_LIBERTY_STYLE,
      center: [initialCenter.lng, initialCenter.lat],
      zoom: initialZoom,
      attributionControl: false,
      pitchWithRotate: false,
    });

    map.addControl(
      new maplibregl.AttributionControl({
        compact: true,
        customAttribution: '&copy; OpenStreetMap &middot; OpenFreeMap',
      }),
      'bottom-right'
    );

    const computeBoundsAndVisualCenter = (): {
      bounds: ViewportBoundsBox | null;
      visualCenter: LatLngLiteral;
    } => {
      const c = map.getCenter();
      const rawCenter = normalizeCoordinates(c.lat, c.lng);
      const b = map.getBounds();
      const north = b.getNorth();
      const south = b.getSouth();
      const east = b.getEast();
      const rawWest = b.getWest();
      const rect = map.getContainer().getBoundingClientRect();
      const mapWidth = rect.width || window.innerWidth || 1200;
      const mapHeight = rect.height || window.innerHeight || 800;
      const isDesktop =
        typeof window !== 'undefined' &&
        window.innerWidth >= 768 &&
        mapWidth > DESKTOP_SIDEBAR_OCCLUDED_PX + 120;

      if (!isDesktop) {
        const sheetPx =
          mobileSheetSnapRef.current === 'half'
            ? mapHeight * 0.5
            : mobileSheetSnapRef.current === 'full'
              ? mapHeight * 0.85
              : 155;
        const bottomFraction = Math.min(0.8, sheetPx / Math.max(1, mapHeight));
        const latSpan = north - south;
        const visibleSouth = south + latSpan * bottomFraction;
        const visualLat = rawCenter.lat + latSpan * (bottomFraction / 2);
        return {
          bounds: { north, south: visibleSouth, east, west: rawWest },
          visualCenter: normalizeCoordinates(visualLat, rawCenter.lng),
        };
      }

      const lngSpan = east >= rawWest ? east - rawWest : 360 - rawWest + east;
      if (lngSpan <= 0) {
        return { bounds: { north, south, east, west: rawWest }, visualCenter: rawCenter };
      }
      const sidebarFraction = Math.min(0.55, DESKTOP_SIDEBAR_OCCLUDED_PX / mapWidth);
      const visibleWest = normalizeCoordinates(0, rawWest + lngSpan * sidebarFraction).lng;
      const visualLng = normalizeCoordinates(0, rawCenter.lng + lngSpan * (sidebarFraction / 2)).lng;
      return {
        bounds: { north, south, east, west: visibleWest },
        visualCenter: normalizeCoordinates(rawCenter.lat, visualLng),
      };
    };

    apiRef.current = {
      centerOn: (target: LatLngLiteral, zoom?: number, compensateSidebar = true) => {
        const clean = normalizeCoordinates(target.lat, target.lng);
        const nextZoom = typeof zoom === 'number' ? zoom : map.getZoom();
        const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 768;
        const padding: PaddingOptions = !compensateSidebar
          ? { top: 0, bottom: 0, left: 0, right: 0 }
          : isDesktop
            ? { left: DESKTOP_SIDEBAR_OCCLUDED_PX, top: 40, right: 32, bottom: 40 }
            : {
                left: 16,
                right: 16,
                top: 40,
                bottom:
                  mobileSheetSnapRef.current === 'half'
                    ? Math.round((window.innerHeight || 720) * 0.45)
                    : 140,
              };
        map.easeTo({
          center: [clean.lng, clean.lat],
          zoom: nextZoom,
          padding,
          duration: 320,
        });
      },
      fitPoints: (points: LatLngLiteral[]) => {
        if (points.length === 0) return;
        if (points.length === 1) {
          apiRef.current?.centerOn(points[0], 15, true);
          return;
        }
        const bounds = new maplibregl.LngLatBounds();
        points.forEach((p) => bounds.extend([p.lng, p.lat]));
        map.fitBounds(bounds, {
          padding: getMapLibrePadding(mobileBottomPadRef.current),
          maxZoom: 17,
          duration: 380,
        });
      },
      getCenter: () => {
        const c = map.getCenter();
        return normalizeCoordinates(c.lat, c.lng);
      },
      getVisualCenter: () => computeBoundsAndVisualCenter().visualCenter,
      getVisibleBounds: () => computeBoundsAndVisualCenter().bounds,
      getZoom: () => map.getZoom(),
    };

    const syncViewport = () => {
      const { bounds, visualCenter } = computeBoundsAndVisualCenter();
      liveCenterRef.current = visualCenter;
      callbacksRef.current.onViewportChange(bounds, visualCenter);
    };

    map.on('style.load', () => {
      ensureGeoJsonOverlayLayers(map);
      setStyleRevision((n) => n + 1);
    });

    map.on('load', () => {
      ensureGeoJsonOverlayLayers(map);
      setStyleRevision((n) => n + 1);
      syncViewport();
    });

    map.on('error', () => {
      if (!map.isStyleLoaded()) {
        if (styleStage === 'liberty') {
          styleStage = 'bright';
          map.setStyle(OPENFREEMAP_BRIGHT_STYLE);
        } else if (styleStage === 'bright') {
          styleStage = 'raster';
          map.setStyle(RASTER_FALLBACK_STYLE);
        }
      }
    });

    map.on('dragstart', () => callbacksRef.current.onUserDragStart());
    map.on('moveend', () => {
      syncViewport();
      callbacksRef.current.onIdle();
    });
    map.on('zoomend', syncViewport);

    // Pointer feedback over clickable alternate routes and OpenFreeMap POI labels
    map.on('mousemove', (e) => {
      if (mapClickModeRef.current !== 'none') {
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      const queryLayers = [
        LYR_ROUTES_ALT,
        ...VECTOR_POI_LAYER_IDS,
      ].filter((id) => Boolean(map.getLayer(id)));
      if (queryLayers.length === 0) {
        map.getCanvas().style.cursor = '';
        return;
      }
      const hits = map.queryRenderedFeatures(e.point, { layers: queryLayers });
      map.getCanvas().style.cursor = hits.length > 0 ? 'pointer' : '';
    });

    // Click handler: alternate route selection, clickable vector POIs, or pin drop
    map.on('click', (e) => {
      const clickPos = normalizeCoordinates(e.lngLat.lat, e.lngLat.lng);
      if (mapClickModeRef.current !== 'none') {
        callbacksRef.current.onMapClick(clickPos);
        return;
      }

      if (map.getLayer(LYR_ROUTES_ALT)) {
        const altHits = map.queryRenderedFeatures(e.point, { layers: [LYR_ROUTES_ALT] });
        const altId = altHits[0]?.properties?.altId;
        if (typeof altId === 'string' && altId) {
          callbacksRef.current.onSelectAlternative(altId);
          return;
        }
      }

      const activePoiLayers = VECTOR_POI_LAYER_IDS.filter((id) => Boolean(map.getLayer(id)));
      if (activePoiLayers.length > 0) {
        const poiHits = map.queryRenderedFeatures(e.point, { layers: activePoiLayers });
        const hit = poiHits.find((f) => {
          const p = (f.properties ?? {}) as Record<string, unknown>;
          return Boolean(p['name:en'] || p.name);
        });
        if (hit) {
          const p = (hit.properties ?? {}) as Record<string, unknown>;
          const rawName = String(p['name:en'] || p.name || '').trim();
          if (rawName) {
            let lat = clickPos.lat;
            let lng = clickPos.lng;
            if (hit.geometry.type === 'Point' && Array.isArray(hit.geometry.coordinates)) {
              lng = Number(hit.geometry.coordinates[0]);
              lat = Number(hit.geometry.coordinates[1]);
            }
            const primaryType = mapVectorPoiType(p);
            const poiStop: LandmarkStop = {
              id: sanitizeSlugId(rawName, lat, lng),
              name: rawName,
              latitude: lat,
              longitude: lng,
              primaryType,
              types: primaryType ? [primaryType] : undefined,
              googleMapsUri: `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lng.toFixed(5)}#map=18/${lat.toFixed(5)}/${lng.toFixed(5)}`,
              summary: 'Tapped directly on OpenFreeMap live map layer.',
            };
            callbacksRef.current.onSelectNearbyPlace(poiStop);
            return;
          }
        }
      }

      callbacksRef.current.onMapClick(clickPos);
    });

    mapRef.current = map;

    return () => {
      userMarkersRef.current.forEach((m) => m.remove());
      stopMarkersRef.current.forEach((m) => m.remove());
      optionMarkersRef.current.forEach((m) => m.remove());
      nearbyMarkersRef.current.forEach((m) => m.remove());
      previewMarkersRef.current.forEach((m) => m.remove());
      reportMarkersRef.current.forEach((m) => m.remove());
      reportPopupRef.current?.remove();
      apiRef.current = null;
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-sync GeoJSON layers whenever style finishes reloading
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    ensureGeoJsonOverlayLayers(map);
  }, [styleRevision]);

  // Render User Location Marker + Accuracy Ring
  useEffect(() => {
    const map = mapRef.current;
    userMarkersRef.current.forEach((m) => m.remove());
    userMarkersRef.current = [];

    if (!map || !locationFix) {
      accCircleDataRef.current = EMPTY_FC;
      if (map?.getSource(SRC_ACC_CIRCLE)) {
        (map.getSource(SRC_ACC_CIRCLE) as GeoJSONSource).setData(EMPTY_FC as unknown as GeoSourceData);
      }
      return;
    }

    const isManual = locationFix.source === 'manual';
    const tier = isManual
      ? 'precise'
      : locationFix.tier ?? classifyLocationAccuracy(locationFix.accuracyMeters);
    const isCoarse = tier === 'coarse';
    const ringRadius = isManual ? 28 : Math.min(Math.max(locationFix.accuracyMeters, 20), 600);
    const color = isManual ? '#0F172A' : isCoarse ? '#D97706' : '#0284C7';

    accCircleDataRef.current = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            color,
            fillOpacity: isManual ? 0.08 : isCoarse ? 0.14 : 0.16,
          },
          geometry: {
            type: 'Polygon',
            coordinates: [createCircleRing(locationFix.position.lat, locationFix.position.lng, ringRadius)],
          },
        },
      ],
    };
    if (map.getSource(SRC_ACC_CIRCLE)) {
      (map.getSource(SRC_ACC_CIRCLE) as GeoJSONSource).setData(
        accCircleDataRef.current as unknown as GeoSourceData
      );
    }

    const el = document.createElement('div');
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-testid', 'user-location-marker');
    wrapper.style.display = 'flex';
    wrapper.style.flexDirection = 'column';
    wrapper.style.alignItems = 'center';
    wrapper.style.cursor = isManual ? 'grab' : 'pointer';
    wrapper.style.position = 'relative';

    const labelSpan = document.createElement('span');
    labelSpan.style.padding = '1px 6px';
    labelSpan.style.borderRadius = '9999px';
    labelSpan.style.fontSize = '10px';
    labelSpan.style.fontWeight = '700';
    labelSpan.style.color = '#fff';
    labelSpan.style.background = isManual ? '#0F172A' : isCoarse ? '#B45309' : '#0369A1';
    labelSpan.style.boxShadow = '0 2px 6px rgba(15,23,42,0.3)';
    labelSpan.style.marginBottom = '2px';
    labelSpan.style.whiteSpace = 'nowrap';
    labelSpan.textContent = isManual ? 'Start pin' : isCoarse ? 'Approx.' : 'You';

    const dotSpan = document.createElement('span');
    dotSpan.style.width = '16px';
    dotSpan.style.height = '16px';
    dotSpan.style.borderRadius = '9999px';
    dotSpan.style.border = '3px solid #fff';
    dotSpan.style.background = isManual ? '#0F172A' : isCoarse ? '#F59E0B' : '#0284C7';
    dotSpan.style.boxShadow = '0 2px 8px rgba(15,23,42,0.38)';

    wrapper.appendChild(labelSpan);
    wrapper.appendChild(dotSpan);
    el.appendChild(wrapper);

    const marker = new maplibregl.Marker({
      element: el,
      anchor: 'center',
      draggable: isManual,
    })
      .setLngLat([locationFix.position.lng, locationFix.position.lat])
      .addTo(map);
    marker.getElement().style.zIndex = '40';

    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacksRef.current.onClickUserMarker();
    });
    if (isManual) {
      marker.on('dragend', () => {
        const ll = marker.getLngLat();
        callbacksRef.current.onDragManualPin({ lat: ll.lat, lng: ll.lng });
      });
    }
    userMarkersRef.current.push(marker);
  }, [locationFix]);

  // Render Nearby Places Pins (visible around area unless Clean Map mode or hidden)
  useEffect(() => {
    const map = mapRef.current;
    nearbyMarkersRef.current.forEach((m) => m.remove());
    nearbyMarkersRef.current = [];
    if (!map || !showNearbyPins || candidateOptions.length > 0) return;

    const stopKeys = new Set(stops.map((s) => s.name.trim().toLowerCase()));
    const stopIds = new Set(stops.map((s) => s.id));

    nearbyPlaces.forEach((place) => {
      if (stopIds.has(place.id) || stopKeys.has(place.name.trim().toLowerCase())) return;
      if (previewPlace && previewPlace.id === place.id) return;

      const isSelected = selectedStopId === place.id;
      const el = document.createElement('div');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = place.name;
      btn.style.display = 'inline-flex';
      btn.style.alignItems = 'center';
      btn.style.gap = '4px';
      btn.style.height = '26px';
      btn.style.padding = '0 8px 0 6px';
      btn.style.borderRadius = '9999px';
      btn.style.border = `1.5px solid ${isSelected ? '#FFFFFF' : '#0F766E'}`;
      btn.style.background = isSelected ? '#0F766E' : '#FFFFFF';
      btn.style.color = isSelected ? '#FFFFFF' : '#0F172A';
      btn.style.boxShadow = '0 2px 8px rgba(15,23,42,0.22)';
      btn.style.fontSize = '11px';
      btn.style.fontWeight = '700';
      btn.style.cursor = 'pointer';
      btn.style.maxWidth = '140px';

      const plusSpan = document.createElement('span');
      plusSpan.style.color = isSelected ? '#99F6E4' : '#0F766E';
      plusSpan.style.flexShrink = '0';
      plusSpan.textContent = '+';

      const nameSpan = document.createElement('span');
      nameSpan.style.overflow = 'hidden';
      nameSpan.style.textOverflow = 'ellipsis';
      nameSpan.style.whiteSpace = 'nowrap';
      nameSpan.textContent = place.name;

      btn.appendChild(plusSpan);
      btn.appendChild(nameSpan);
      el.appendChild(btn);
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacksRef.current.onSelectNearbyPlace(place);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([place.longitude, place.latitude])
        .addTo(map);
      marker.getElement().style.zIndex = isSelected ? '35' : '15';
      nearbyMarkersRef.current.push(marker);
    });
  }, [nearbyPlaces, showNearbyPins, candidateOptions.length, stops, previewPlace, selectedStopId]);

  // Render Preview Place Marker + Dotted Preview Connector Line
  useEffect(() => {
    const map = mapRef.current;
    previewMarkersRef.current.forEach((m) => m.remove());
    previewMarkersRef.current = [];

    if (!map || !previewPlace || stops.some((s) => s.id === previewPlace.id)) {
      previewLineDataRef.current = EMPTY_FC;
      if (map?.getSource(SRC_PREVIEW_LINE)) {
        (map.getSource(SRC_PREVIEW_LINE) as GeoJSONSource).setData(EMPTY_FC as unknown as GeoSourceData);
      }
      return;
    }

    const anchorPt =
      stops.length > 0
        ? { lat: stops[stops.length - 1].latitude, lng: stops[stops.length - 1].longitude }
        : originRef.current;

    if (
      anchorPt &&
      haversineDistanceMeters(anchorPt, {
        lat: previewPlace.latitude,
        lng: previewPlace.longitude,
      }) <= 40_000
    ) {
      previewLineDataRef.current = {
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'LineString',
              coordinates: [
                [anchorPt.lng, anchorPt.lat],
                [previewPlace.longitude, previewPlace.latitude],
              ],
            },
          },
        ],
      };
    } else {
      previewLineDataRef.current = EMPTY_FC;
    }

    if (map.getSource(SRC_PREVIEW_LINE)) {
      (map.getSource(SRC_PREVIEW_LINE) as GeoJSONSource).setData(
        previewLineDataRef.current as unknown as GeoSourceData
      );
    }

    const el = document.createElement('div');
    const pill = document.createElement('div');
    pill.style.display = 'inline-flex';
    pill.style.alignItems = 'center';
    pill.style.gap = '6px';
    pill.style.padding = '4px 10px 4px 6px';
    pill.style.borderRadius = '9999px';
    pill.style.background = '#0F172A';
    pill.style.border = '2px solid #fff';
    pill.style.color = '#fff';
    pill.style.boxShadow = '0 4px 12px rgba(15,23,42,0.3)';
    pill.style.fontSize = '11px';
    pill.style.fontWeight = '600';
    pill.style.maxWidth = '180px';
    pill.style.cursor = 'pointer';

    const badge = document.createElement('span');
    badge.style.width = '20px';
    badge.style.height = '20px';
    badge.style.borderRadius = '9999px';
    badge.style.background = '#14B8A6';
    badge.style.color = '#0F172A';
    badge.style.display = 'flex';
    badge.style.alignItems = 'center';
    badge.style.justifyContent = 'center';
    badge.style.fontWeight = '800';
    badge.style.flexShrink = '0';
    badge.textContent = '★';

    const label = document.createElement('span');
    label.style.overflow = 'hidden';
    label.style.textOverflow = 'ellipsis';
    label.style.whiteSpace = 'nowrap';
    label.textContent = previewPlace.name;

    pill.appendChild(badge);
    pill.appendChild(label);
    el.appendChild(pill);
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      callbacksRef.current.onSelectNearbyPlace(previewPlace);
    });

    const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([previewPlace.longitude, previewPlace.latitude])
      .addTo(map);
    marker.getElement().style.zIndex = '36';
    previewMarkersRef.current.push(marker);
  }, [previewPlace, stops]);

  // Render Candidate Option Markers (A, B, C...)
  useEffect(() => {
    const map = mapRef.current;
    optionMarkersRef.current.forEach((m) => m.remove());
    optionMarkersRef.current = [];
    if (!map) return;

    candidateOptions.forEach((opt, idx) => {
      const letter = String.fromCharCode(65 + idx);
      const isHovered = hoveredOptionId === opt.id;
      const el = document.createElement('div');
      const card = document.createElement('div');
      card.setAttribute('data-testid', `candidate-marker-${idx}`);
      card.style.display = 'inline-flex';
      card.style.alignItems = 'center';
      card.style.gap = '6px';
      card.style.padding = '4px 10px 4px 6px';
      card.style.borderRadius = '9999px';
      card.style.border = `2px solid ${isHovered ? '#fff' : '#1E293B'}`;
      card.style.background = isHovered ? '#0F766E' : '#fff';
      card.style.color = isHovered ? '#fff' : '#0F172A';
      card.style.boxShadow = '0 3px 10px rgba(15,23,42,0.2)';
      card.style.fontSize = '11px';
      card.style.fontWeight = '600';
      card.style.maxWidth = '155px';
      card.style.cursor = 'pointer';

      const letterBadge = document.createElement('span');
      letterBadge.style.width = '20px';
      letterBadge.style.height = '20px';
      letterBadge.style.borderRadius = '9999px';
      letterBadge.style.background = isHovered ? '#fff' : '#0F172A';
      letterBadge.style.color = isHovered ? '#0F766E' : '#fff';
      letterBadge.style.display = 'flex';
      letterBadge.style.alignItems = 'center';
      letterBadge.style.justifyContent = 'center';
      letterBadge.style.fontWeight = '700';
      letterBadge.style.flexShrink = '0';
      letterBadge.textContent = letter;

      const nameEl = document.createElement('span');
      nameEl.style.overflow = 'hidden';
      nameEl.style.textOverflow = 'ellipsis';
      nameEl.style.whiteSpace = 'nowrap';
      nameEl.textContent = opt.name;

      card.appendChild(letterBadge);
      card.appendChild(nameEl);
      el.appendChild(card);
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacksRef.current.onSelectCandidateOption(opt);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([opt.longitude, opt.latitude])
        .addTo(map);
      marker.getElement().style.zIndex = isHovered ? '38' : '24';
      optionMarkersRef.current.push(marker);
    });
  }, [candidateOptions, hoveredOptionId]);

  // Render Main Route Stop Markers
  useEffect(() => {
    const map = mapRef.current;
    stopMarkersRef.current.forEach((m) => m.remove());
    stopMarkersRef.current = [];
    if (!map) return;

    const isSingleGoal = stops.length === 1;
    stops.forEach((stop, idx) => {
      const isSelected = selectedStopId === stop.id;
      const bg = stop.visited ? '#F1F5F9' : isSelected ? '#0F766E' : '#FFFFFF';
      const border = stop.visited ? '#94A3B8' : isSelected ? '#FFFFFF' : '#0F766E';
      const text = stop.visited ? '#475569' : isSelected ? '#FFFFFF' : '#0F172A';
      const badgeBg = stop.visited ? '#94A3B8' : isSelected ? '#FFFFFF' : '#0F766E';
      const badgeText = isSelected ? '#0F766E' : '#FFFFFF';

      const el = document.createElement('div');
      const pinDiv = document.createElement('div');
      pinDiv.setAttribute(
        'data-testid',
        isSingleGoal ? 'single-goal-marker' : `tour-stop-marker-${idx}`
      );
      pinDiv.style.display = 'inline-flex';
      pinDiv.style.alignItems = 'center';
      pinDiv.style.gap = isSingleGoal ? '6px' : '5px';
      pinDiv.style.padding = isSingleGoal ? '4px 10px 4px 6px' : '3px 8px 3px 4px';
      pinDiv.style.borderRadius = '9999px';
      pinDiv.style.border = `2px solid ${border}`;
      pinDiv.style.background = bg;
      pinDiv.style.color = text;
      pinDiv.style.boxShadow = isSingleGoal
        ? '0 4px 12px rgba(15,23,42,0.22)'
        : '0 3px 10px rgba(15,23,42,0.22)';
      pinDiv.style.fontSize = '11px';
      pinDiv.style.fontWeight = isSingleGoal ? '600' : '700';
      if (isSingleGoal) pinDiv.style.maxWidth = '170px';
      pinDiv.style.cursor = 'pointer';

      const idxBadge = document.createElement('span');
      idxBadge.style.width = '20px';
      idxBadge.style.height = '20px';
      idxBadge.style.borderRadius = '9999px';
      idxBadge.style.background = badgeBg;
      idxBadge.style.color = badgeText;
      idxBadge.style.display = 'flex';
      idxBadge.style.alignItems = 'center';
      idxBadge.style.justifyContent = 'center';
      if (isSingleGoal) idxBadge.style.fontWeight = '700';
      idxBadge.style.flexShrink = '0';
      idxBadge.textContent = isSingleGoal ? '●' : String(idx + 1);

      const stopLabel = document.createElement('span');
      stopLabel.style.overflow = 'hidden';
      stopLabel.style.textOverflow = 'ellipsis';
      stopLabel.style.whiteSpace = 'nowrap';
      if (!isSingleGoal) {
        stopLabel.style.maxWidth = '96px';
        stopLabel.style.fontWeight = '600';
      }
      stopLabel.textContent = stop.name;

      pinDiv.appendChild(idxBadge);
      pinDiv.appendChild(stopLabel);
      el.appendChild(pinDiv);
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacksRef.current.onSelectStop(stop);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([stop.longitude, stop.latitude])
        .addTo(map);
      marker.getElement().style.zIndex = isSelected ? '39' : '28';
      stopMarkersRef.current.push(marker);
    });
  }, [selectedStopId, stops]);

  // Render Path Quality Reports Layer + Selected Popup
  useEffect(() => {
    const map = mapRef.current;
    reportMarkersRef.current.forEach((m) => m.remove());
    reportMarkersRef.current = [];
    if (reportPopupRef.current) {
      reportPopupRef.current.remove();
      reportPopupRef.current = null;
    }

    if (!map || !showReportsOnMap) {
      reportsDataRef.current = EMPTY_FC;
      if (map?.getSource(SRC_REPORTS)) {
        (map.getSource(SRC_REPORTS) as GeoJSONSource).setData(EMPTY_FC as unknown as GeoSourceData);
      }
      return;
    }

    const active = reports.filter((r) => isReportActive(r));
    const circleFeatures: GeoJsonFeature[] = [];

    active.forEach((rep) => {
      const meta = PATH_REPORT_CATEGORIES[rep.category];
      const conf = computeReportConfidence(rep);
      const isSelected = rep.id === selectedReportId;
      const baseOpacity = meta.polarity === 'positive' ? 0.11 : 0.12 + rep.severity * 0.03;
      const fillOpacity = Math.min(0.28, baseOpacity * (0.45 + (conf / 100) * 0.55));

      circleFeatures.push({
        type: 'Feature',
        properties: {
          color: meta.colorHex,
          fillOpacity: isSelected ? Math.min(0.32, fillOpacity + 0.08) : fillOpacity,
          strokeWidth: isSelected ? 2 : 1,
          strokeOpacity: isSelected ? 0.85 : 0.45,
        },
        geometry: {
          type: 'Polygon',
          coordinates: [createCircleRing(rep.latitude, rep.longitude, rep.radiusMeters)],
        },
      });

      const el = document.createElement('div');
      const reportBadge = document.createElement('div');
      reportBadge.setAttribute('data-testid', `path-report-marker-${rep.id}`);
      reportBadge.style.width = '24px';
      reportBadge.style.height = '24px';
      reportBadge.style.borderRadius = '9999px';
      reportBadge.style.background = meta.colorHex;
      reportBadge.style.border = '2px solid #fff';
      reportBadge.style.boxShadow = '0 2px 6px rgba(0,0,0,0.28)';
      reportBadge.style.display = 'flex';
      reportBadge.style.alignItems = 'center';
      reportBadge.style.justifyContent = 'center';
      reportBadge.style.color = '#fff';
      reportBadge.style.fontSize = '11px';
      reportBadge.style.fontWeight = '800';
      reportBadge.style.cursor = 'pointer';
      reportBadge.textContent = '!';
      el.appendChild(reportBadge);
      el.addEventListener('click', (ev) => {
        ev.stopPropagation();
        callbacksRef.current.onSelectReport(rep);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([rep.longitude, rep.latitude])
        .addTo(map);
      marker.getElement().style.zIndex = isSelected ? '32' : '18';
      reportMarkersRef.current.push(marker);

      if (isSelected) {
        const container = document.createElement('div');
        container.style.fontFamily = 'var(--font-sans)';
        container.style.minWidth = '210px';

        const titleEl = document.createElement('div');
        titleEl.style.fontWeight = '700';
        titleEl.style.fontSize = '12px';
        titleEl.style.color = '#0F172A';
        titleEl.style.marginBottom = '2px';
        titleEl.textContent = meta.label;
        container.appendChild(titleEl);

        const metaEl = document.createElement('div');
        metaEl.style.fontSize = '11px';
        metaEl.style.color = '#475569';
        metaEl.style.marginBottom = '6px';
        metaEl.textContent = `Confidence ${conf}% · ${formatReportAge(rep.updatedAt)}`;
        container.appendChild(metaEl);

        if (rep.note) {
          const noteEl = document.createElement('p');
          noteEl.style.fontSize = '11px';
          noteEl.style.color = '#334155';
          noteEl.style.margin = '0 0 8px';
          noteEl.textContent = rep.note;
          container.appendChild(noteEl);
        }

        const actionsRow = document.createElement('div');
        actionsRow.style.display = 'flex';
        actionsRow.style.gap = '6px';
        actionsRow.style.flexWrap = 'wrap';

        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.style.padding = '4px 8px';
        confirmBtn.style.borderRadius = '8px';
        confirmBtn.style.background = '#f1f5f9';
        confirmBtn.style.fontSize = '11px';
        confirmBtn.style.fontWeight = '600';
        confirmBtn.style.cursor = 'pointer';
        confirmBtn.textContent = `Confirm (${rep.confirmations})`;
        confirmBtn.addEventListener('click', () => {
          callbacksRef.current.onVerifyReport(rep.id, 'confirm');
        });

        const clearedBtn = document.createElement('button');
        clearedBtn.type = 'button';
        clearedBtn.style.padding = '4px 8px';
        clearedBtn.style.borderRadius = '8px';
        clearedBtn.style.background = '#f1f5f9';
        clearedBtn.style.fontSize = '11px';
        clearedBtn.style.fontWeight = '600';
        clearedBtn.style.cursor = 'pointer';
        clearedBtn.textContent = 'Cleared';
        clearedBtn.addEventListener('click', () => {
          callbacksRef.current.onVerifyReport(rep.id, 'cleared');
          callbacksRef.current.onCloseReport();
        });

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.style.marginLeft = 'auto';
        deleteBtn.style.padding = '4px 8px';
        deleteBtn.style.borderRadius = '8px';
        deleteBtn.style.background = '#fff1f2';
        deleteBtn.style.color = '#be123c';
        deleteBtn.style.fontSize = '11px';
        deleteBtn.style.fontWeight = '600';
        deleteBtn.style.cursor = 'pointer';
        deleteBtn.textContent = 'Remove';
        deleteBtn.addEventListener('click', () => {
          callbacksRef.current.onDeleteReport(rep.id);
        });

        actionsRow.appendChild(confirmBtn);
        actionsRow.appendChild(clearedBtn);
        actionsRow.appendChild(deleteBtn);
        container.appendChild(actionsRow);
        const popup = new maplibregl.Popup({ offset: 14, closeButton: true })
          .setLngLat([rep.longitude, rep.latitude])
          .setDOMContent(container)
          .addTo(map);
        popup.on('close', () => callbacksRef.current.onCloseReport());
        reportPopupRef.current = popup;
      }
    });

    reportsDataRef.current = { type: 'FeatureCollection', features: circleFeatures };
    if (map.getSource(SRC_REPORTS)) {
      (map.getSource(SRC_REPORTS) as GeoJSONSource).setData(
        reportsDataRef.current as unknown as GeoSourceData
      );
    }
  }, [reports, selectedReportId, showReportsOnMap]);

  const setRouteGeoJson = (
    map: maplibregl.Map | null,
    mainFc: GeoJsonCollection,
    altFc: GeoJsonCollection
  ) => {
    mainRouteDataRef.current = mainFc;
    altRoutesDataRef.current = altFc;
    if (map?.getSource(SRC_ROUTE_MAIN)) {
      (map.getSource(SRC_ROUTE_MAIN) as GeoJSONSource).setData(mainFc as unknown as GeoSourceData);
    }
    if (map?.getSource(SRC_ROUTES_ALT)) {
      (map.getSource(SRC_ROUTES_ALT) as GeoJSONSource).setData(altFc as unknown as GeoSourceData);
    }
  };

  // Render scored OSRM candidates onto MapLibre route sources
  const renderScoredOsrm = (
    candidates: CachedOsrmCandidate[],
    profile: RouteProfile,
    activeReports: PathQualityReport[],
    useLiveOrigin: boolean,
    roundTrip: boolean,
    forcedAltId: string | null | undefined,
    shouldFitCamera: boolean
  ) => {
    const map = mapRef.current;
    if (!map || candidates.length === 0) {
      setRouteGeoJson(map, EMPTY_FC, EMPTY_FC);
      callbacksRef.current.onRouteSummary(null);
      return;
    }

    const baselineDuration = Math.min(...candidates.map((c) => c.durationMillis || Infinity));
    const scored = candidates.map((cand) => {
      const allSteps = cand.legs.flatMap((l) => l.steps);
      const quality = evaluateRouteQuality({
        path: cand.path,
        steps: allSteps,
        reports: activeReports,
        profile,
        durationMillis: cand.durationMillis,
        baselineDurationMillis: Number.isFinite(baselineDuration) ? baselineDuration : undefined,
      });
      const detourDeltaMinutes = Number.isFinite(baselineDuration)
        ? Math.max(0, Math.round((cand.durationMillis - baselineDuration) / 60000))
        : 0;
      return { cand, quality, detourDeltaMinutes };
    });

    scored.sort((a, b) => {
      if (profile === 'fastest') return a.cand.durationMillis - b.cand.durationMillis;
      const comfortDiff = b.quality.comfortScore - a.quality.comfortScore;
      if (Math.abs(comfortDiff) >= 3) return comfortDiff;
      if (profile === 'quiet') {
        const qDiff = b.quality.quietnessScore - a.quality.quietnessScore;
        if (Math.abs(qDiff) >= 2) return qDiff;
      }
      if (profile === 'lively') {
        const lDiff = a.quality.quietnessScore - b.quality.quietnessScore;
        if (Math.abs(lDiff) >= 2) return lDiff;
      }
      return a.cand.durationMillis - b.cand.durationMillis;
    });

    const alternatives: RouteAlternativeSummary[] = scored.map((entry, idx) => {
      let friendlyLabel = entry.cand.label;
      if (idx === 0) {
        if (profile === 'quiet' && entry.quality.hazardHits.length === 0 && scored.length > 1) {
          friendlyLabel = entry.cand.isDetour ? 'Silent detour' : 'Quietest route';
        } else if (profile === 'lively') friendlyLabel = 'Lively main street';
        else if (profile === 'accessible') friendlyLabel = 'Most accessible';
        else if (profile === 'scenic') friendlyLabel = entry.cand.isDetour ? 'Scenic detour' : 'Best scenic';
        else if (profile === 'fastest') friendlyLabel = 'Fastest direct';
        else if (entry.cand.isDetour && entry.quality.hazardHits.length === 0) friendlyLabel = 'Clear bypass';
        else friendlyLabel = 'Recommended';
      } else if (entry.cand.isDetour) {
        friendlyLabel = 'Alternate detour';
      } else {
        friendlyLabel = `Alternate ${idx}`;
      }

      return {
        id: entry.cand.id,
        label: friendlyLabel,
        distanceMeters: entry.cand.distanceMeters,
        durationMillis: entry.cand.durationMillis,
        isDetour: entry.cand.isDetour,
        detourDeltaMinutes: entry.detourDeltaMinutes,
        quality: entry.quality,
      };
    });

    const chosen =
      (forcedAltId ? scored.find((s) => s.cand.id === forcedAltId) : undefined) ?? scored[0];
    activeCandidateIdRef.current = chosen.cand.id;

    const profileColor = ROUTE_PROFILE_META[profile].strokeColor;
    const activeColor = chosen.quality.hazardHits.some((h) => h.category === 'construction')
      ? '#DC2626'
      : profileColor;

    const altFeatures: GeoJsonFeature[] = scored
      .filter((entry) => entry.cand.id !== chosen.cand.id)
      .map((entry) => ({
        type: 'Feature',
        properties: { altId: entry.cand.id },
        geometry: {
          type: 'LineString',
          coordinates: entry.cand.path.map((p) => [p.lng, p.lat]),
        },
      }));

    const mainFc: GeoJsonCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { color: activeColor },
          geometry: {
            type: 'LineString',
            coordinates: chosen.cand.path.map((p) => [p.lng, p.lat]),
          },
        },
      ],
    };

    setRouteGeoJson(map, mainFc, { type: 'FeatureCollection', features: altFeatures });

    if (shouldFitCamera) {
      const fitPts: LatLngLiteral[] = [
        ...chosen.cand.path,
        ...stopsRef.current.map((s) => ({ lat: s.latitude, lng: s.longitude })),
      ];
      if (originRef.current && useLiveOrigin) {
        fitPts.push(originRef.current);
      }
      if (fitPts.length >= 2) {
        const bounds = new maplibregl.LngLatBounds();
        fitPts.forEach((p) => bounds.extend([p.lng, p.lat]));
        map.fitBounds(bounds, {
          padding: getMapLibrePadding(mobileBottomPadRef.current),
          maxZoom: 17,
          duration: 380,
        });
      }
    }

    callbacksRef.current.onRouteSummary({
      distanceMeters: chosen.cand.distanceMeters,
      durationMillis: chosen.cand.durationMillis,
      includesOrigin: useLiveOrigin,
      isRoundTrip: roundTrip,
      profile,
      selectedAlternativeId: chosen.cand.id,
      alternatives,
      legs: chosen.cand.legs,
      quality: chosen.quality,
      routeMidpoint: getPolylineMidpoint(chosen.cand.path),
      computedAt: Date.now(),
    });
  };

  // Fit Route Trigger
  useEffect(() => {
    const map = mapRef.current;
    if (!map || fitTrigger === 0) return;
    const pts: LatLngLiteral[] = stopsRef.current.map((s) => ({
      lat: s.latitude,
      lng: s.longitude,
    }));
    if (originRef.current && shouldIncludeOriginInRoute(originRef.current, stopsRef.current, 40_000)) {
      pts.push(originRef.current);
    }
    if (pts.length === 1) {
      apiRef.current?.centerOn(pts[0], 16, true);
    } else if (pts.length >= 2) {
      apiRef.current?.fitPoints(pts);
    }
  }, [apiRef, fitTrigger]);

  // Switch active alternative without refetching
  useEffect(() => {
    if (candidatesRef.current.length === 0) return;
    if (selectedAlternativeId && selectedAlternativeId === activeCandidateIdRef.current) return;
    const useLiveOrigin = shouldIncludeOriginInRoute(originRef.current, stopsRef.current, 40_000);
    renderScoredOsrm(
      candidatesRef.current,
      profileRef.current,
      reportsRef.current,
      useLiveOrigin,
      roundTripRef.current,
      selectedAlternativeId,
      false
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAlternativeId]);

  const stopsKey = stops.map((s) => `${s.latitude.toFixed(5)},${s.longitude.toFixed(5)}`).join('|');
  const includeOrigin = shouldIncludeOriginInRoute(locationFix?.position, stops, 40_000);
  const originKey = includeOrigin ? quantizeRouteOrigin(locationFix?.position) : 'none';
  const reportsKey = reports
    .filter((r) => isReportActive(r))
    .slice(0, 30)
    .map((r) => `${r.id}:${r.category}:${r.severity}:${r.radiusMeters}:${r.confirmations}:${r.clearedVotes}`)
    .join('|');
  const wantsDetourSearch =
    routeProfile === 'quiet' ||
    routeProfile === 'lively' ||
    routeProfile === 'scenic' ||
    routeProfile === 'accessible';

  // Free OSRM Street-Level Walking Route Computation
  useEffect(() => {
    const map = mapRef.current;
    const list = stopsRef.current;
    const liveOrigin = originRef.current;
    const activeReports = reportsRef.current;
    const profile = profileRef.current;
    const roundTrip = roundTripRef.current;
    const useLiveOrigin = shouldIncludeOriginInRoute(liveOrigin, list, 40_000);

    if (list.length === 0 || (list.length === 1 && !useLiveOrigin)) {
      setRouteGeoJson(map, EMPTY_FC, EMPTY_FC);
      candidatesRef.current = [];
      lastFetchedKeyRef.current = null;
      lastFittedStopsKeyRef.current = '';
      inFlightRef.current = null;
      activeCandidateIdRef.current = null;
      callbacksRef.current.onRouteSummary(null);
      callbacksRef.current.onRouteError(null);
      callbacksRef.current.onRouteLoading(false);
      return;
    }

    const hazardFetchKey = activeReports
      .filter((r) => isReportActive(r) && isHazardCategory(r.category))
      .map((r) => `${r.id}:${r.radiusMeters}:${r.severity}`)
      .join(',');

    const requestKey = `FREE::${originKey}::${stopsKey}::${roundTrip ? 'loop' : 'oneway'}::${wantsDetourSearch ? 'detour' : 'direct'}::${hazardFetchKey}::r${retryTrigger}`;

    if (lastFetchedKeyRef.current === requestKey && candidatesRef.current.length > 0) {
      renderScoredOsrm(
        candidatesRef.current,
        profile,
        activeReports,
        useLiveOrigin,
        roundTrip,
        undefined,
        false
      );
      return;
    }

    let cancelled = false;
    let activePromise: Promise<CachedOsrmCandidate[]>;

    if (inFlightRef.current?.key === requestKey) {
      activePromise = inFlightRef.current.promise;
    } else {
      const origin: LatLngLiteral =
        useLiveOrigin && liveOrigin
          ? { lat: liveOrigin.lat, lng: liveOrigin.lng }
          : { lat: list[0].latitude, lng: list[0].longitude };
      const destination: LatLngLiteral = roundTrip
        ? origin
        : { lat: list[list.length - 1].latitude, lng: list[list.length - 1].longitude };
      const stopIntermediates = roundTrip
        ? useLiveOrigin
          ? list
          : list.slice(1)
        : useLiveOrigin
          ? list.slice(0, -1)
          : list.slice(1, -1);
      const allWaypoints: LatLngLiteral[] = [
        origin,
        ...stopIntermediates.map((s) => ({ lat: s.latitude, lng: s.longitude })),
        destination,
      ];

      activePromise = (async (): Promise<CachedOsrmCandidate[]> => {
        const osrmBase = await fetchOpenWalkRoutes(allWaypoints, stopIntermediates.length === 0);
        const collected: CachedOsrmCandidate[] = osrmBase
          .filter((r) => r.path.length >= 2)
          .map((r, idx) => ({
            id: r.id || `osrm-base-${idx}`,
            label: idx === 0 ? 'Direct route' : `Alternative ${idx}`,
            isDetour: false,
            path: r.path,
            legs: r.legs,
            distanceMeters: r.distanceMeters,
            durationMillis: r.durationMillis,
          }));

        if (collected.length === 0) return [];

        const firstQuality = evaluateRouteQuality({
          path: collected[0].path,
          steps: collected[0].legs.flatMap((l) => l.steps),
          reports: activeReports,
          profile,
          durationMillis: collected[0].durationMillis,
        });
        const worstHit = firstQuality.hazardHits[0];
        const hazardReport = worstHit
          ? activeReports.find((r) => r.id === worstHit.reportId)
          : undefined;
        const needsHazardBypass = Boolean(hazardReport) && profile !== 'fastest';
        const needsQuietAlternate =
          wantsDetourSearch && collected.length === 1 && !needsHazardBypass;

        if ((needsHazardBypass || needsQuietAlternate) && stopIntermediates.length <= 8) {
          const firstTarget: LatLngLiteral =
            stopIntermediates.length > 0
              ? { lat: stopIntermediates[0].latitude, lng: stopIntermediates[0].longitude }
              : destination;
          const bypassPoints: [LatLngLiteral, LatLngLiteral] = hazardReport
            ? generateHazardBypassWaypoints({
                start: origin,
                end: destination,
                hazard: hazardReport,
              })
            : generateCorridorDetourWaypoints(origin, firstTarget, 0.22);

          let insertIdx = 1;
          if (hazardReport && allWaypoints.length > 2) {
            let bestLegDist = Infinity;
            for (let i = 0; i < allWaypoints.length - 1; i++) {
              const midLat = (allWaypoints[i].lat + allWaypoints[i + 1].lat) / 2;
              const midLng = (allWaypoints[i].lng + allWaypoints[i + 1].lng) / 2;
              const d = Math.hypot(
                midLat - hazardReport.latitude,
                midLng - hazardReport.longitude
              );
              if (d < bestLegDist) {
                bestLegDist = d;
                insertIdx = i + 1;
              }
            }
          }

          const detourResults = await Promise.allSettled(
            bypassPoints.map((viaPt) => {
              const nextWaypoints = [...allWaypoints];
              nextWaypoints.splice(insertIdx, 0, viaPt);
              return fetchOpenWalkRoutes(nextWaypoints, false);
            })
          );

          detourResults.forEach((res, idx) => {
            if (res.status !== 'fulfilled') return;
            const alt = res.value[0];
            if (!alt || alt.path.length < 2) return;
            if (collected.some((c) => arePathsNearlyIdentical(c.path, alt.path))) return;
            if (
              collected[0].distanceMeters > 0 &&
              alt.distanceMeters > collected[0].distanceMeters * 2.4
            ) {
              return;
            }
            collected.push({
              id: `osrm-detour-${idx}`,
              label: hazardReport ? `Bypass detour ${idx + 1}` : `Quiet lane ${idx + 1}`,
              isDetour: true,
              path: alt.path,
              legs: alt.legs,
              distanceMeters: alt.distanceMeters,
              durationMillis: alt.durationMillis,
            });
          });
        }

        return collected;
      })();

      inFlightRef.current = { key: requestKey, promise: activePromise };
    }

    callbacksRef.current.onRouteError(null);
    callbacksRef.current.onRouteLoading(true);

    activePromise
      .then((candidates) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        candidatesRef.current = candidates;
        callbacksRef.current.onRouteLoading(false);

        if (candidates.length === 0) {
          const fallbackOrigin: LatLngLiteral =
            useLiveOrigin && liveOrigin
              ? { lat: liveOrigin.lat, lng: liveOrigin.lng }
              : { lat: list[0].latitude, lng: list[0].longitude };
          const fallbackDest: LatLngLiteral = roundTrip
            ? fallbackOrigin
            : { lat: list[list.length - 1].latitude, lng: list[list.length - 1].longitude };
          const fallbackMids = roundTrip
            ? useLiveOrigin
              ? list
              : list.slice(1)
            : useLiveOrigin
              ? list.slice(0, -1)
              : list.slice(1, -1);
          const waypoints: LatLngLiteral[] = [
            fallbackOrigin,
            ...fallbackMids.map((s) => ({ lat: s.latitude, lng: s.longitude })),
            fallbackDest,
          ];
          const legMeters = waypoints
            .slice(1)
            .map((pt, i) => haversineDistanceMeters(waypoints[i], pt));
          const maxLegKm = legMeters.length > 0 ? Math.max(...legMeters) / 1000 : 0;

          if (maxLegKm > 45) {
            setRouteGeoJson(mapRef.current, EMPTY_FC, EMPTY_FC);
            callbacksRef.current.onRouteSummary(null);
            callbacksRef.current.onRouteError(
              `Destination is ${Math.round(maxLegKm).toLocaleString()} km away — too far for a single walking route.`
            );
            return;
          }

          if (mapRef.current && waypoints.length >= 2) {
            const directFc: GeoJsonCollection = {
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  properties: { color: '#0F766E' },
                  geometry: {
                    type: 'LineString',
                    coordinates: waypoints.map((p) => [p.lng, p.lat]),
                  },
                },
              ],
            };
            setRouteGeoJson(mapRef.current, directFc, EMPTY_FC);
            apiRef.current?.fitPoints(waypoints);
            const totalMeters = Math.round(legMeters.reduce((sum, m) => sum + m, 0) * 1.2);
            const totalDurationMs = Math.round((totalMeters / 78) * 60_000);
            callbacksRef.current.onRouteSummary({
              distanceMeters: totalMeters,
              durationMillis: totalDurationMs,
              includesOrigin: useLiveOrigin,
              isRoundTrip: roundTrip,
              profile,
              selectedAlternativeId: 'direct-fallback',
              alternatives: [
                {
                  id: 'direct-fallback',
                  label: 'Estimated footpath',
                  distanceMeters: totalMeters,
                  durationMillis: totalDurationMs,
                  isDetour: false,
                  detourDeltaMinutes: 0,
                  quality: evaluateRouteQuality({
                    path: waypoints,
                    steps: [],
                    reports: activeReports,
                    profile,
                    durationMillis: totalDurationMs,
                  }),
                },
              ],
              legs: legMeters.map((m) => ({
                distanceMeters: Math.round(m * 1.2),
                durationMillis: Math.round(((m * 1.2) / 78) * 60_000),
                steps: [],
              })),
              quality: evaluateRouteQuality({
                path: waypoints,
                steps: [],
                reports: activeReports,
                profile,
                durationMillis: totalDurationMs,
              }),
              routeMidpoint: getPolylineMidpoint(waypoints),
              computedAt: Date.now(),
            });
            callbacksRef.current.onRouteError(
              'Street path unavailable for this segment — showing estimated direct walking line.'
            );
          } else {
            setRouteGeoJson(mapRef.current, EMPTY_FC, EMPTY_FC);
            callbacksRef.current.onRouteSummary(null);
          }
          return;
        }

        const fitSignature = `${stopsKey}::${roundTrip ? 'loop' : 'oneway'}`;
        const shouldFitCamera = lastFittedStopsKeyRef.current !== fitSignature;
        if (shouldFitCamera) {
          lastFittedStopsKeyRef.current = fitSignature;
        }

        renderScoredOsrm(
          candidates,
          profileRef.current,
          reportsRef.current,
          useLiveOrigin,
          roundTrip,
          undefined,
          shouldFitCamera
        );
      })
      .catch(() => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        callbacksRef.current.onRouteLoading(false);
        setRouteGeoJson(mapRef.current, EMPTY_FC, EMPTY_FC);
        callbacksRef.current.onRouteSummary(null);
        callbacksRef.current.onRouteError(
          'Unable to compute walking route for these stops. Try adjusting a stop or click Retry.'
        );
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopsKey, originKey, isRoundTrip, wantsDetourSearch, reportsKey, routeProfile, retryTrigger]);

  return (
    <div
      ref={containerRef}
      data-testid="free-osm-map"
      className={`w-full h-full z-0 ${mapClickMode !== 'none' ? 'cursor-crosshair' : ''}`}
    />
  );
}
