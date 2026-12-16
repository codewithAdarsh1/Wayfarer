import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import {
  APIProvider,
  CollisionBehavior,
  InfoWindow,
  Map as GoogleMapView,
  type MapMouseEvent,
  useMap,
} from '@vis.gl/react-google-maps';
import {
  CheckCircle2,
  Crosshair,
  LocateFixed,
  MapPin,
  Maximize2,
  MessageSquare,
  Navigation,
  Plus,
  ThumbsUp,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AiProviderId,
  GuideAnswerRequest,
  GuideMessage,
  GuideVoiceName,
  LandmarkStop,
  LatLngLiteral,
  NearbyPlaceCategory,
  PathQualityReport,
  PathReportCategory,
  RouteProfile,
  RouteSummaryInfo,
  SavedTourPlan,
  ServiceCapabilities,
  ShownOptionSummary,
  StabilizedLocationFix,
  UserPreferences,
  WrongResultFeedbackType,
} from '../shared/types';
import { rehydrateSpeechWithRouteSummary } from '../shared/speechConsistency';
import { isCasualGreeting } from '../shared/queryIntent';
import {
  applyRealLegMetricsToStops,
  createSavedTourPlan,
  estimateWalkingMinutes,
  formatCategoryLabel,
  formatDistance,
  formatDuration,
  formatGeolocationError,
  geoCacheKey,
  haversineDistanceMeters,
  moveStopInList,
  normalizeCoordinates,
  optimizeWalkingOrder,
  recalculateStopLegTimes,
  reverseStopList,
  sanitizeSlugId,
  shouldIncludeOriginInRoute,
  walkingSpeedForPace,
} from '../shared/tourLogic';
import {
  computeBearingAndCompass,
  createManualPinFix,
  filterAndStabilizeLocation,
  isFixStale,
  isLatLngInBounds,
  recommendedZoomForAccuracy,
  selectBestWarmupSample,
  shouldHoldForWarmup,
  type RawGeolocationSample,
  type ViewportBoundsBox,
} from '../shared/locationFilter';
import {
  computeReportConfidence,
  createPathQualityReport,
  detectNaturalRouteFeedback,
  formatReportAge,
  isHazardCategory,
  isReportActive,
  mergeOrPrependReport,
  offsetLatLngMeters,
  PATH_REPORT_CATEGORIES,
} from '../shared/routeQuality';
import {
  deletePathReportApi,
  fetchAlternativeStops,
  fetchNearbyPlaces,
  fetchPathReports,
  fetchPlaceDetailsById,
  fetchReverseGeocode,
  requestGuideAnswer,
  resetGuideSession,
  submitPathReport,
  verifyPathReportApi,
} from '../utils/clientApi';
import { playGuideSpeech, stopActiveSpeech } from '../utils/speechPlayer';
import {
  loadSavedTours,
  loadStoredPathReports,
  loadStoredPreferences,
  persistActiveDraft,
  persistManualPin,
  persistPathReports,
  persistSavedTours,
  persistStoredPreferences,
} from '../utils/storage';
import { AdvancedMarkerWithRef } from './AdvancedMarkerWithRef';
import { FreeMapCanvas } from './FreeMapCanvas';
import { LandmarkDetailCard } from './LandmarkDetailCard';
import { PathReportsLayer } from './PathReportsLayer';
import { PlaceSearchBar } from './PlaceSearchBar';
import { RouteLayer } from './RouteLayer';
import {
  TourSidebar,
  type MobileSheetSnap,
  type SidebarMainTab,
  type SidebarSubView,
} from './TourSidebar';
import { UserLocationLayer } from './UserLocationLayer';
import { WalkModeBanner } from './WalkModeBanner';

// Neutral world overview when no live GPS or user-chosen location is set (never pin a pre-fixed city)
const WORLD_OVERVIEW_CENTER: LatLngLiteral = { lat: 20, lng: 0 };
const WORLD_OVERVIEW_ZOOM = 2.4;

function hasExplicitPlaceInQuery(raw: string): boolean {
  const text = raw.trim();
  if (!text) return false;
  // Strip self-referential proximity phrases so "near me" / "around here" aren't treated as named cities
  const cleaned = text.replace(
    /\b(?:near me|near here|nearby|around me|around here|close to me|from here|from my location|from my current location|in my area|in the area|in this area|in this city|right here|right now)\b/gi,
    ' '
  );
  if (
    /\b(?:start(?:ing)?\s+(?:at|from)|from)\s+[a-z0-9][a-z0-9\s'.,-]{1,50}\s+(?:to|and\s+end(?:ing)?\s+at|until)\s+[a-z0-9]/i.test(
      cleaned
    )
  ) {
    return true;
  }
  const destMatch = cleaned.match(
    /\b(?:in|around|near|at|visit(?:ing)?|explore|tour(?:ing)?|go to|trip to|head to|walk(?:ing)? in)\s+([a-z][a-z0-9'’.-]+(?:\s+[a-z][a-z0-9'’.-]+){0,3})/i
  );
  if (!destMatch) return false;
  const candidate = destMatch[1].trim().toLowerCase();
  const nonPlaceWords = new Set([
    'me',
    'here',
    'there',
    'a',
    'an',
    'the',
    'my',
    'this',
    'that',
    'some',
    'any',
    'quiet',
    'silent',
    'slint',
    'lively',
    'crowded',
    'calm',
    'peaceful',
    'famous',
    'places',
    'place',
    'spots',
    'area',
    'city',
    'town',
    'neighborhood',
    'walking',
    'walk',
    'route',
    'hour',
    'hours',
    'minutes',
    'morning',
    'afternoon',
    'evening',
    'night',
    'today',
    'tomorrow',
  ]);
  const firstWord = candidate.split(/\s+/)[0] || '';
  return candidate.length >= 2 && !nonPlaceWords.has(candidate) && !nonPlaceWords.has(firstWord);
}

function extractAreaLabelFromAddress(address?: string): string {
  if (!address) return '';
  const parts = address
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !/^\d{4,}$/.test(p));
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return `${parts[0]}, ${parts[1]}`;
  return `${parts[parts.length - 3]}, ${parts[parts.length - 2]}`;
}

const Z_INDEX_SELECTED = 1000;
const Z_INDEX_HOVER = 999;

type MapClickMode = 'none' | 'pin_start' | 'add_stop';

type CameraApi = {
  centerOn: (target: LatLngLiteral, zoom?: number, compensateSidebar?: boolean) => void;
  fitPoints: (points: LatLngLiteral[]) => void;
  getCenter: () => LatLngLiteral;
  getVisualCenter: () => LatLngLiteral;
  getVisibleBounds: () => ViewportBoundsBox | null;
  getZoom: () => number;
};

const DESKTOP_SIDEBAR_OCCLUDED_PX = 396;

/**
 * Imperative camera controller inside `<GoogleMapView>`.
 * Keeps the map strictly UNCONTROLLED so user dragging/zooming never rubber-bands,
 * offsets centered targets on desktop right of the 400px sidebar, AND exposes
 * `getVisualCenter()` / `getVisibleBounds()` compensating for the sidebar so
 * reverse geocoding, searches, crosshair pin drops, and off-screen user location
 * detection reflect the actual visible map canvas.
 */
function MapCameraController({
  apiRef,
  liveCenterRef,
  mobileSheetSnapRef,
  onUserDragStart,
  onViewportChange,
}: {
  apiRef: MutableRefObject<CameraApi | null>;
  liveCenterRef: MutableRefObject<LatLngLiteral>;
  mobileSheetSnapRef: MutableRefObject<MobileSheetSnap>;
  onUserDragStart: () => void;
  onViewportChange: (bounds: ViewportBoundsBox | null, visualCenter: LatLngLiteral) => void;
}) {
  const map = useMap();
  const onDragRef = useRef(onUserDragStart);
  const onViewportRef = useRef(onViewportChange);
  useEffect(() => {
    onDragRef.current = onUserDragStart;
    onViewportRef.current = onViewportChange;
  });

  useEffect(() => {
    if (!map) return;

    const computeBoundsAndVisualCenter = (): {
      bounds: ViewportBoundsBox | null;
      visualCenter: LatLngLiteral;
    } => {
      const c = map.getCenter();
      const rawCenter = c ? normalizeCoordinates(c.lat(), c.lng()) : liveCenterRef.current;
      const gBounds = map.getBounds();
      if (!gBounds) {
        return { bounds: null, visualCenter: rawCenter };
      }

      const ne = gBounds.getNorthEast();
      const sw = gBounds.getSouthWest();
      const north = ne.lat();
      const south = sw.lat();
      const east = ne.lng();
      const rawWest = sw.lng();

      const lngSpan = east >= rawWest ? east - rawWest : 360 - rawWest + east;
      const latSpan = north - south;
      const mapDiv = map.getDiv();
      const mapWidth = mapDiv?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1200);
      const mapHeight = mapDiv?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 800);
      const isDesktop =
        typeof window !== 'undefined' &&
        window.innerWidth >= 768 &&
        mapWidth > DESKTOP_SIDEBAR_OCCLUDED_PX + 120;

      if (!isDesktop) {
        // Compensate south edge for the mobile bottom sheet so off-screen detection matches visible map
        const sheetPx =
          mobileSheetSnapRef.current === 'half'
            ? mapHeight * 0.5
            : mobileSheetSnapRef.current === 'full'
              ? mapHeight * 0.85
              : 155;
        const bottomFraction = Math.min(0.8, sheetPx / Math.max(1, mapHeight));
        const visibleSouth = south + latSpan * bottomFraction;
        const visualLat = rawCenter.lat + latSpan * (bottomFraction / 2);
        return {
          bounds: { north, south: visibleSouth, east, west: rawWest },
          visualCenter: normalizeCoordinates(visualLat, rawCenter.lng),
        };
      }

      if (lngSpan <= 0) {
        return {
          bounds: { north, south, east, west: rawWest },
          visualCenter: rawCenter,
        };
      }

      const sidebarFraction = Math.min(0.55, DESKTOP_SIDEBAR_OCCLUDED_PX / mapWidth);
      const visibleWest = normalizeCoordinates(0, rawWest + lngSpan * sidebarFraction).lng;
      const visualLng = normalizeCoordinates(0, rawCenter.lng + lngSpan * (sidebarFraction / 2)).lng;

      return {
        bounds: { north, south, east, west: visibleWest },
        visualCenter: normalizeCoordinates(rawCenter.lat, visualLng),
      };
    };

    const readRawCenter = (): LatLngLiteral => {
      const c = map.getCenter();
      if (!c) return liveCenterRef.current;
      return normalizeCoordinates(c.lat(), c.lng());
    };

    apiRef.current = {
      centerOn: (target: LatLngLiteral, zoom?: number, compensateSidebar = true) => {
        const clean = normalizeCoordinates(target.lat, target.lng);
        const currentZoom = map.getZoom() ?? 14;
        if (typeof zoom === 'number' && Math.abs(zoom - currentZoom) >= 0.25) {
          map.setZoom(zoom);
        }
        map.panTo(clean);
        if (compensateSidebar && typeof window !== 'undefined') {
          if (window.innerWidth >= 768) {
            window.requestAnimationFrame(() => {
              map.panBy(-Math.round(DESKTOP_SIDEBAR_OCCLUDED_PX / 2), 0);
            });
          } else {
            const offsetY =
              mobileSheetSnapRef.current === 'half'
                ? Math.round(window.innerHeight * 0.22)
                : 64;
            window.requestAnimationFrame(() => {
              map.panBy(0, offsetY);
            });
          }
        }
        liveCenterRef.current = clean;
      },
      fitPoints: (points: LatLngLiteral[]) => {
        if (points.length === 0 || typeof google === 'undefined' || !google.maps?.LatLngBounds) {
          return;
        }
        if (points.length === 1) {
          apiRef.current?.centerOn(points[0], 16, true);
          return;
        }
        const bounds = new google.maps.LatLngBounds();
        for (const p of points) {
          bounds.extend(normalizeCoordinates(p.lat, p.lng));
        }
        const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 768;
        const bottomMobile =
          mobileSheetSnapRef.current === 'half'
            ? Math.round((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.52)
            : 215;
        map.fitBounds(
          bounds,
          isDesktop
            ? { top: 88, right: 64, bottom: 72, left: DESKTOP_SIDEBAR_OCCLUDED_PX + 56 }
            : { top: 80, right: 44, bottom: bottomMobile, left: 44 }
        );
      },
      getCenter: readRawCenter,
      getVisualCenter: () => computeBoundsAndVisualCenter().visualCenter,
      getVisibleBounds: () => computeBoundsAndVisualCenter().bounds,
      getZoom: () => map.getZoom() ?? 14,
    };

    const dragListener = map.addListener('dragstart', () => {
      onDragRef.current();
    });
    const idleListener = map.addListener('idle', () => {
      const { bounds, visualCenter } = computeBoundsAndVisualCenter();
      liveCenterRef.current = visualCenter;
      onViewportRef.current(bounds, visualCenter);
    });

    return () => {
      dragListener.remove();
      idleListener.remove();
      apiRef.current = null;
    };
  }, [apiRef, liveCenterRef, map, mobileSheetSnapRef]);

  return null;
}

function mergeReportLists(
  local: PathQualityReport[],
  remote: PathQualityReport[]
): PathQualityReport[] {
  const byId = new Map<string, PathQualityReport>();
  for (const r of local) {
    byId.set(r.id, r);
  }
  for (const r of remote) {
    const existing = byId.get(r.id);
    if (!existing || r.updatedAt >= existing.updatedAt) {
      byId.set(r.id, { ...r, isUserOwned: existing?.isUserOwned ?? r.isUserOwned });
    }
  }
  return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

type TourMapWorkspaceProps = {
  mapsApiKey: string;
  capabilities: ServiceCapabilities | null;
  autostart: boolean;
};

export function TourMapWorkspace({
  mapsApiKey,
  capabilities,
  autostart,
}: TourMapWorkspaceProps) {
  const initialPreferences = useMemo(() => loadStoredPreferences(), []);

  // Always start fresh on neutral world view — never restore a stale cached or pre-fixed location
  const initialCenterRef = useRef<LatLngLiteral>(WORLD_OVERVIEW_CENTER);
  const initialZoomRef = useRef<number>(WORLD_OVERVIEW_ZOOM);
  const liveCenterRef = useRef<LatLngLiteral>(WORLD_OVERVIEW_CENTER);
  const cameraApiRef = useRef<CameraApi | null>(null);

  const [sessionId, setSessionId] = useState<string>(() => {
    try {
      const saved = window.sessionStorage.getItem('wayfarer_session_id');
      if (saved) return saved;
      const fresh = crypto.randomUUID();
      window.sessionStorage.setItem('wayfarer_session_id', fresh);
      return fresh;
    } catch {
      return `sess-${Date.now()}`;
    }
  });

  const [hasActiveLocation, setHasActiveLocation] = useState(false);
  const [biasCenter, setBiasCenter] = useState<LatLngLiteral | null>(null);
  const [currentArea, setCurrentArea] = useState('');
  const [stops, setStops] = useState<LandmarkStop[]>([]);
  const [lastAddedStopNames, setLastAddedStopNames] = useState<string[]>([]);
  const [candidateOptions, setCandidateOptions] = useState<LandmarkStop[]>([]);
  const [candidateSourceMsgId, setCandidateSourceMsgId] = useState<string | null>(null);
  const [hoveredOptionId, setHoveredOptionId] = useState<string | null>(null);
  const [selectedStop, setSelectedStop] = useState<LandmarkStop | null>(null);
  const [selectedMarkerEl, setSelectedMarkerEl] =
    useState<google.maps.marker.AdvancedMarkerElement | null>(null);
  const [hoveredStopId, setHoveredStopId] = useState<string | null>(null);
  const [stopStory, setStopStory] = useState<string | null>(null);
  const [stopStoryMeta, setStopStoryMeta] = useState<{
    verified: boolean;
    sourceLabel?: string;
    sourceUrl?: string;
  } | null>(null);
  const [isLoadingStory, setIsLoadingStory] = useState(false);

  const [messages, setMessages] = useState<GuideMessage[]>([]);
  const [preferences, setPreferences] = useState<UserPreferences>(initialPreferences);
  const [savedTours, setSavedTours] = useState<SavedTourPlan[]>(() => loadSavedTours());
  const [subView, setSubView] = useState<SidebarSubView>('main');
  const [activeTab, setActiveTab] = useState<SidebarMainTab>('chat');
  const [justSavedLabel, setJustSavedLabel] = useState<string | null>(null);

  const [followUpSuggestions, setFollowUpSuggestions] = useState<string[]>([]);
  const [tourTheme, setTourTheme] = useState<string | undefined>(undefined);
  const [language, setLanguage] = useState('English');

  const [routeProfile, setRouteProfile] = useState<RouteProfile>(
    initialPreferences.routeProfile ?? 'balanced'
  );
  const [isRoundTrip, setIsRoundTrip] = useState<boolean>(false);
  const [selectedAlternativeId, setSelectedAlternativeId] = useState<string | null>(null);
  const [routeSummary, setRouteSummary] = useState<RouteSummaryInfo | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [isRouting, setIsRouting] = useState(false);
  const [fitTrigger, setFitTrigger] = useState(0);
  const [routeRetryTrigger, setRouteRetryTrigger] = useState(0);

  const [reports, setReports] = useState<PathQualityReport[]>(() => loadStoredPathReports());
  const [showReportsOnMap, setShowReportsOnMap] = useState(true);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);

  const [mapClickMode, setMapClickMode] = useState<MapClickMode>('none');

  const [isBusy, setIsBusy] = useState(false);
  const [swappingStopId, setSwappingStopId] = useState<string | null>(null);
  const [failedPhotoStopIds, setFailedPhotoStopIds] = useState<Record<string, boolean>>({});
  const [isWalkMode, setIsWalkMode] = useState(false);
  const [autoNarrateNearby, setAutoNarrateNearby] = useState(true);
  const autoNarratedStopIdsRef = useRef<Set<string>>(new Set());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isFirstRequest, setIsFirstRequest] = useState(true);
  const [isMuted, setIsMuted] = useState(false);
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const [mobileSheetSnap, setMobileSheetSnap] = useState<MobileSheetSnap>('peek');
  const mobileSheetSnapRef = useRef<MobileSheetSnap>('peek');
  const [preferredAiProvider, setPreferredAiProvider] = useState<AiProviderId>('gemini');
  const userSelectedAiProviderRef = useRef(false);
  const [isDesktopSidebarCollapsed, setIsDesktopSidebarCollapsed] = useState(false);

  const [nearbyPlaces, setNearbyPlaces] = useState<LandmarkStop[]>([]);
  const [nearbyCategory, setNearbyCategory] = useState<NearbyPlaceCategory>('all');
  const [isLoadingNearby, setIsLoadingNearby] = useState(false);
  const [showNearbyPins, setShowNearbyPins] = useState(true);
  const [nearbyFetchedCenter, setNearbyFetchedCenter] = useState<LatLngLiteral | null>(null);
  const [nearbyRefreshNonce, setNearbyRefreshNonce] = useState(0);
  const [previewPlace, setPreviewPlace] = useState<LandmarkStop | null>(null);

  const [locationFix, setLocationFix] = useState<StabilizedLocationFix | null>(null);
  const [followMode, setFollowMode] = useState<'free' | 'follow'>('free');
  const [isLocating, setIsLocating] = useState(false);
  const [isRefiningGps, setIsRefiningGps] = useState(false);
  const [isTrackingLocation, setIsTrackingLocation] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [visibleBounds, setVisibleBounds] = useState<ViewportBoundsBox | null>(null);
  const [viewportVisualCenter, setViewportVisualCenter] = useState<LatLngLiteral>(
    WORLD_OVERVIEW_CENTER
  );

  const locationFixRef = useRef<StabilizedLocationFix | null>(locationFix);
  const followModeRef = useRef<'free' | 'follow'>(followMode);
  const hasActiveLocationRef = useRef<boolean>(false);
  const hasCenteredLiveRef = useRef<boolean>(false);
  const forceAcceptNextFixRef = useRef<boolean>(false);
  const isRefiningGpsRef = useRef<boolean>(false);
  const pendingRelocationRef = useRef<RawGeolocationSample | null>(null);
  const warmupActiveRef = useRef<boolean>(false);
  const warmupStartedAtRef = useRef<number>(0);
  const warmupCenterOnFixRef = useRef<boolean>(true);
  const warmupForceRef = useRef<boolean>(false);
  const warmupSamplesRef = useRef<Array<RawGeolocationSample & { receivedAtMs: number }>>([]);
  const warmupTimerRef = useRef<number | null>(null);
  const watchIdRef = useRef<number | null>(null);
  const refineTimerRef = useRef<number | null>(null);
  const geocodeTimerRef = useRef<number | null>(null);
  const geocodeAbortRef = useRef<AbortController | null>(null);
  const lastGeocodedKeyRef = useRef<string>('');
  const savedNoticeTimerRef = useRef<number | null>(null);
  const storySeqRef = useRef<number>(0);
  const autostartTriggeredRef = useRef(false);
  const stopMarkersRef = useRef<Record<string, google.maps.marker.AdvancedMarkerElement | null>>({});
  const stopsRef = useRef<LandmarkStop[]>(stops);

  useEffect(() => {
    stopsRef.current = stops;
  }, [stops]);

  useEffect(() => {
    locationFixRef.current = locationFix;
  }, [locationFix]);

  useEffect(() => {
    followModeRef.current = followMode;
  }, [followMode]);

  useEffect(() => {
    mobileSheetSnapRef.current = mobileSheetSnap;
  }, [mobileSheetSnap]);

  useEffect(() => {
    hasActiveLocationRef.current = hasActiveLocation;
  }, [hasActiveLocation]);

  const userLocation = locationFix?.position ?? null;
  const ttsProvider: 'gemini' | 'elevenlabs' = capabilities?.elevenlabs
    ? 'elevenlabs'
    : 'gemini';

  // Automatically align Guide Engine UI with whatever API key is configured in .env
  useEffect(() => {
    if (!capabilities || userSelectedAiProviderRef.current) return;
    const bestAvailable = capabilities.aiProviders[0] ?? 'local';
    if (bestAvailable !== preferredAiProvider) {
      setPreferredAiProvider(bestAvailable);
    }
  }, [capabilities, preferredAiProvider]);

  // Persist preferences, saved tours, and reports
  useEffect(() => {
    persistStoredPreferences(preferences);
  }, [preferences]);

  useEffect(() => {
    if (preferences.cleanMapMode) {
      setShowReportsOnMap(false);
    }
  }, [preferences.cleanMapMode]);

  useEffect(() => {
    persistSavedTours(savedTours);
  }, [savedTours]);

  useEffect(() => {
    persistPathReports(reports);
  }, [reports]);

  // Sync nearby server path quality reports once the user has an active location
  useEffect(() => {
    if (!hasActiveLocation || !biasCenter) return;
    let active = true;
    void fetchPathReports(biasCenter.lat, biasCenter.lng, 50_000, sessionId)
      .then((remote) => {
        if (!active || remote.length === 0) return;
        setReports((prev) => mergeReportLists(prev, remote));
      })
      .catch(() => {
        // Local reports remain available offline
      });
    return () => {
      active = false;
    };
  }, [hasActiveLocation, biasCenter?.lat, biasCenter?.lng, sessionId]);

  // Cancel active map click mode on Escape
  useEffect(() => {
    if (mapClickMode === 'none') return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMapClickMode('none');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mapClickMode]);

  const reverseGeocodeSafe = useCallback((lat: number, lng: number, force = false) => {
    const key = geoCacheKey(lat, lng, 3);
    if (!force && key === lastGeocodedKeyRef.current) return;

    if (geocodeAbortRef.current) {
      geocodeAbortRef.current.abort();
    }
    const controller = new AbortController();
    geocodeAbortRef.current = controller;

    void fetchReverseGeocode(lat, lng, controller.signal)
      .then((address) => {
        if (controller.signal.aborted || !address) return;
        const isCoordFallback = /^-?\d+(?:\.\d+)?,\s*-?\d+(?:\.\d+)?$/.test(address.trim());
        if (!isCoordFallback) {
          lastGeocodedKeyRef.current = key;
        }
        setCurrentArea(address);
      })
      .catch(() => {
        // Aborted or transient failure
      });
  }, []);

  // Clear any legacy cached location/draft keys on startup (explicitly saved tours remain untouched!)
  useEffect(() => {
    persistManualPin(null);
    persistActiveDraft(null);
  }, []);

  const speakText = useCallback(
    (text: string, overrideVoice?: GuideVoiceName) => {
      const targetLang =
        preferences.preferredLanguage && preferences.preferredLanguage !== 'Auto'
          ? preferences.preferredLanguage
          : language;
      void playGuideSpeech({
        text,
        muted: isMuted,
        provider: ttsProvider,
        voiceName: overrideVoice || preferences.voiceName || 'Kore',
        language: targetLang,
        speechRate: preferences.speechRate ?? 1.0,
        onStart: () => setIsPlayingAudio(true),
        onEnd: () => setIsPlayingAudio(false),
      });
    },
    [
      isMuted,
      language,
      preferences.preferredLanguage,
      preferences.speechRate,
      preferences.voiceName,
      ttsProvider,
    ]
  );

  const handleMapIdle = useCallback(() => {
    const center = cameraApiRef.current?.getVisualCenter() ?? liveCenterRef.current;
    liveCenterRef.current = center;
    // Never reverse-geocode or bias search during casual world-view panning
    if (!hasActiveLocationRef.current) return;
    setBiasCenter((prev) => {
      if (prev && geoCacheKey(prev.lat, prev.lng, 2) === geoCacheKey(center.lat, center.lng, 2)) {
        return prev;
      }
      return center;
    });

    // Gently keep area label synced if user pans far to explore another neighborhood
    if (stops.length === 0 && lastGeocodedKeyRef.current) {
      const [prevLatStr, prevLngStr] = lastGeocodedKeyRef.current.split(',');
      const prevLat = Number(prevLatStr);
      const prevLng = Number(prevLngStr);
      if (
        Number.isFinite(prevLat) &&
        Number.isFinite(prevLng) &&
        haversineDistanceMeters({ lat: prevLat, lng: prevLng }, center) > 1800
      ) {
        if (geocodeTimerRef.current) window.clearTimeout(geocodeTimerRef.current);
        geocodeTimerRef.current = window.setTimeout(() => {
          reverseGeocodeSafe(center.lat, center.lng);
        }, 550);
      }
    }
  }, [reverseGeocodeSafe, stops.length]);

  const clearWarmupBurst = useCallback(() => {
    if (warmupTimerRef.current) {
      window.clearTimeout(warmupTimerRef.current);
      warmupTimerRef.current = null;
    }
    warmupActiveRef.current = false;
    warmupSamplesRef.current = [];
  }, []);

  const stopRefineWindow = useCallback(() => {
    if (refineTimerRef.current) {
      window.clearTimeout(refineTimerRef.current);
      refineTimerRef.current = null;
    }
    isRefiningGpsRef.current = false;
    setIsRefiningGps(false);
  }, []);

  const beginRefineWindow = useCallback(() => {
    if (refineTimerRef.current) window.clearTimeout(refineTimerRef.current);
    isRefiningGpsRef.current = true;
    setIsRefiningGps(true);
    // Keep warm-up replacement open briefly so a sharper GPS/Wi-Fi lock can overtake an ISP estimate
    refineTimerRef.current = window.setTimeout(() => {
      isRefiningGpsRef.current = false;
      setIsRefiningGps(false);
      refineTimerRef.current = null;
    }, 4_500);
  }, []);

  const clearLocationWatch = useCallback(() => {
    clearWarmupBurst();
    if (
      watchIdRef.current !== null &&
      typeof navigator !== 'undefined' &&
      navigator.geolocation
    ) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
  }, [clearWarmupBurst]);

  const stopLiveLocation = useCallback(() => {
    clearLocationWatch();
    stopRefineWindow();
    forceAcceptNextFixRef.current = false;
    pendingRelocationRef.current = null;
    hasCenteredLiveRef.current = false;
    setIsTrackingLocation(false);
    setIsLocating(false);
    setFollowMode('free');
    if (locationFixRef.current?.source === 'gps') {
      locationFixRef.current = null;
      setLocationFix(null);
    }
  }, [clearLocationWatch, stopRefineWindow]);

  const applyLiveSample = useCallback(
    (sample: RawGeolocationSample, allowAutoCenter: boolean, explicitForce = false) => {
      const shouldForce = explicitForce || forceAcceptNextFixRef.current;
      const hadManualPin = locationFixRef.current?.source === 'manual';

      const decision = filterAndStabilizeLocation(locationFixRef.current, sample, {
        allowAutoCenter,
        alreadyCentered: hasCenteredLiveRef.current,
        forceAccept: shouldForce,
        inWarmup: isRefiningGpsRef.current,
        pendingRelocation: pendingRelocationRef.current,
      });

      setIsLocating(false);

      if (!decision.accepted) {
        // Remember a single rejected teleport candidate so if a 2nd consistent reading agrees
        // with it moments later, we relocate cleanly without requiring repeated user clicks.
        if (decision.reason === 'teleport_outlier') {
          pendingRelocationRef.current = sample;
        }
        return;
      }

      pendingRelocationRef.current = null;

      if (shouldForce) {
        forceAcceptNextFixRef.current = false;
      }
      // Only release a persisted manual pin AFTER a real GPS fix actually succeeded!
      if (hadManualPin) {
        persistManualPin(null);
      }
      if (decision.fix.accuracyMeters <= 35) {
        stopRefineWindow();
      }

      locationFixRef.current = decision.fix;
      setLocationFix(decision.fix);
      setHasActiveLocation(true);
      setIsTrackingLocation(true);
      setLocationError(null);

      const shouldFollowPan =
        followModeRef.current === 'follow' && decision.movedMeters >= 12;

      if (decision.shouldAutoCenter || shouldFollowPan) {
        hasCenteredLiveRef.current = true;
        const isSnapEvent =
          decision.reason === 'initial' ||
          decision.reason === 'accuracy_upgrade' ||
          decision.reason === 'confirmed_relocation' ||
          decision.reason === 'forced_refresh';
        const targetZoom = isSnapEvent
          ? recommendedZoomForAccuracy(decision.fix.accuracyMeters)
          : undefined;
        cameraApiRef.current?.centerOn(decision.fix.position, targetZoom, true);
        setBiasCenter(decision.fix.position);

        if (isSnapEvent) {
          setStops((prev) =>
            prev.length > 0
              ? recalculateStopLegTimes(prev, decision.fix.position, preferences.pace)
              : prev
          );
          reverseGeocodeSafe(decision.fix.position.lat, decision.fix.position.lng, true);
        }
      }
    },
    [preferences.pace, reverseGeocodeSafe, stopRefineWindow]
  );

  const flushWarmupBurst = useCallback(() => {
    const samples = warmupSamplesRef.current;
    const startedAt = warmupStartedAtRef.current;
    const centerOnFix = warmupCenterOnFixRef.current;
    const force = warmupForceRef.current;
    clearWarmupBurst();
    const best = selectBestWarmupSample(samples, startedAt);
    if (best) {
      applyLiveSample(best, centerOnFix, force);
    }
  }, [applyLiveSample, clearWarmupBurst]);

  const applyLiveFix = useCallback(
    (pos: GeolocationPosition, allowAutoCenter: boolean, explicitForce = false) => {
      const now = Date.now();
      const sample: RawGeolocationSample = {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        heading: pos.coords.heading,
        speed: pos.coords.speed,
        timestamp: pos.timestamp || now,
      };

      // During a fresh lock burst, briefly hold stale/cached or moderate ISP cold-start fixes
      // for up to 1.4s so a real GPS/Wi-Fi triangulation lock wins on attempt #1.
      if (warmupActiveRef.current) {
        warmupSamplesRef.current.push({ ...sample, receivedAtMs: now });
        if (!shouldHoldForWarmup(sample, warmupStartedAtRef.current, now)) {
          flushWarmupBurst();
          return;
        }
        if (warmupTimerRef.current === null) {
          const remaining = Math.max(
            350,
            1400 - (now - warmupStartedAtRef.current)
          );
          warmupTimerRef.current = window.setTimeout(() => {
            flushWarmupBurst();
          }, remaining);
        }
        return;
      }

      applyLiveSample(sample, allowAutoCenter, explicitForce);
    },
    [applyLiveSample, flushWarmupBurst]
  );

  const beginWarmupBurst = useCallback(
    (centerOnFix: boolean, force: boolean) => {
      clearWarmupBurst();
      warmupActiveRef.current = true;
      warmupStartedAtRef.current = Date.now();
      warmupCenterOnFixRef.current = centerOnFix;
      warmupForceRef.current = force;
      warmupSamplesRef.current = [];
    },
    [clearWarmupBurst]
  );

  /** Requests fresh high-accuracy GPS first (5.5s), falling back rapidly to network lock on indoor timeout. */
  const requestPositionWithFallback = useCallback(
    (
      onSuccess: (pos: GeolocationPosition) => void,
      onFinalError: (err: GeolocationPositionError) => void
    ) => {
      navigator.geolocation.getCurrentPosition(
        onSuccess,
        (err) => {
          if (err.code === 2 || err.code === 3) {
            navigator.geolocation.getCurrentPosition(
              onSuccess,
              onFinalError,
              { enableHighAccuracy: false, timeout: 7500, maximumAge: 30_000 }
            );
            return;
          }
          onFinalError(err);
        },
        { enableHighAccuracy: true, timeout: 5500, maximumAge: 15_000 }
      );
    },
    []
  );

  const startLiveLocation = useCallback(
    (centerOnFix = true, options?: { releaseManualPin?: boolean; forceAccept?: boolean }) => {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        setLocationError(formatGeolocationError());
        return;
      }

      const releaseManualPin = options?.releaseManualPin ?? true;
      const shouldForce = options?.forceAccept ?? releaseManualPin;

      // Never wipe a user's manual pin or current marker before a fresh GPS fix arrives!
      if (shouldForce) {
        forceAcceptNextFixRef.current = true;
      }
      pendingRelocationRef.current = null;

      clearLocationWatch();
      if (centerOnFix) {
        hasCenteredLiveRef.current = false;
        setFollowMode('follow');
      }
      setMapClickMode((m) => (m === 'pin_start' ? 'none' : m));
      setIsLocating(true);
      setLocationError(null);
      beginWarmupBurst(centerOnFix, shouldForce);
      beginRefineWindow();

      requestPositionWithFallback(
        (pos) => applyLiveFix(pos, centerOnFix, shouldForce),
        (err) => {
          if (warmupSamplesRef.current.length > 0) {
            flushWarmupBurst();
            return;
          }
          clearWarmupBurst();
          forceAcceptNextFixRef.current = false;
          setIsLocating(false);
          stopRefineWindow();
          if (err.code === 1) {
            clearLocationWatch();
            setIsTrackingLocation(false);
            setLocationError(formatGeolocationError(err.code));
          } else {
            setLocationError(formatGeolocationError(err.code));
          }
        }
      );

      watchIdRef.current = navigator.geolocation.watchPosition(
        (pos) => applyLiveFix(pos, centerOnFix),
        (err) => {
          if (err.code === 1) {
            clearWarmupBurst();
            forceAcceptNextFixRef.current = false;
            stopLiveLocation();
            setLocationError(formatGeolocationError(err.code));
          }
        },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
      );
    },
    [
      applyLiveFix,
      beginRefineWindow,
      beginWarmupBurst,
      clearLocationWatch,
      clearWarmupBurst,
      flushWarmupBurst,
      requestPositionWithFallback,
      stopLiveLocation,
      stopRefineWindow,
    ]
  );

  /** Non-destructive force GPS refresh: keeps current marker visible while requesting a sharper lock. */
  const refreshLiveGps = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setLocationError(formatGeolocationError());
      return;
    }
    if (locationFixRef.current?.source === 'manual' || watchIdRef.current === null) {
      startLiveLocation(true, { releaseManualPin: true, forceAccept: true });
      return;
    }
    forceAcceptNextFixRef.current = true;
    pendingRelocationRef.current = null;
    hasCenteredLiveRef.current = false;
    setFollowMode('follow');
    setIsLocating(true);
    setLocationError(null);
    beginWarmupBurst(true, true);
    beginRefineWindow();

    requestPositionWithFallback(
      (pos) => applyLiveFix(pos, true, true),
      (err) => {
        if (warmupSamplesRef.current.length > 0) {
          flushWarmupBurst();
          return;
        }
        clearWarmupBurst();
        forceAcceptNextFixRef.current = false;
        setIsLocating(false);
        stopRefineWindow();
        if (err.code === 1) {
          stopLiveLocation();
          setLocationError(formatGeolocationError(err.code));
        } else {
          setLocationError(formatGeolocationError(err.code));
        }
      }
    );
  }, [
    applyLiveFix,
    beginRefineWindow,
    beginWarmupBurst,
    clearWarmupBurst,
    flushWarmupBurst,
    requestPositionWithFallback,
    startLiveLocation,
    stopLiveLocation,
    stopRefineWindow,
  ]);
  const handleSelectCandidateOption = useCallback(
    (option: LandmarkStop, messageId?: string) => {
      const origin = locationFixRef.current?.position;
      const focusedStop = origin
        ? recalculateStopLegTimes([option], origin, preferences.pace)[0]
        : option;

      // Immediately remove all unselected candidate markers for a distraction-free focused goal
      setCandidateOptions([]);
      setHoveredOptionId(null);
      setCandidateSourceMsgId(null);
      setStops([focusedStop]);
      setLastAddedStopNames([focusedStop.name]);
      setSelectedStop(null);
      setSelectedMarkerEl(null);
      setStopStory(null);
      setSelectedAlternativeId(null);
      setIsRoundTrip(false);
      setTourTheme(focusedStop.name);

      const targetMsgId = messageId ?? candidateSourceMsgId;
      if (targetMsgId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetMsgId ? { ...m, selectedOptionId: option.id } : m
          )
        );
      }

      if (typeof window !== 'undefined' && window.innerWidth < 768 && mobileSheetSnapRef.current === 'full') {
        setMobileSheetSnap('half');
      }

      const targetPt = { lat: focusedStop.latitude, lng: focusedStop.longitude };
      if (origin && shouldIncludeOriginInRoute(origin, [focusedStop])) {
        cameraApiRef.current?.fitPoints([origin, targetPt]);
      } else {
        cameraApiRef.current?.centerOn(targetPt, 16, true);
      }
    },
    [candidateSourceMsgId, preferences.pace]
  );

  const handleShowAlternativeOptions = useCallback(
    (options: LandmarkStop[], messageId: string) => {
      if (options.length === 0) return;
      const deduped = new Map<string, LandmarkStop>();
      // Keep current single destination first if relevant so user can compare cleanly
      if (stops.length === 1) {
        deduped.set(stops[0].id, stops[0]);
      }
      for (const opt of options) {
        if (!deduped.has(opt.id) && deduped.size < 5) {
          deduped.set(opt.id, opt);
        }
      }
      const list = Array.from(deduped.values());
      setCandidateOptions(list);
      setCandidateSourceMsgId(messageId);
      setHoveredOptionId(null);
      setStops([]);
      setSelectedStop(null);
      setSelectedMarkerEl(null);
      setStopStory(null);
      setRouteSummary(null);
      setSelectedAlternativeId(null);

      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? { ...m, resultMode: 'choose_one', options: list, selectedOptionId: undefined }
            : m
        )
      );

      const pts = list.map((o) => ({ lat: o.latitude, lng: o.longitude }));
      if (locationFixRef.current?.position) {
        pts.push(locationFixRef.current.position);
      }
      cameraApiRef.current?.fitPoints(pts);
    },
    [stops]
  );

  const handleDismissCandidateOptions = useCallback(() => {
    setCandidateOptions([]);
    setHoveredOptionId(null);
    setCandidateSourceMsgId(null);
  }, []);

  const handleInspectCandidateOption = useCallback(
    (option: LandmarkStop) => {
      setFollowMode('free');
      setPreviewPlace(option);
      setSelectedStop(option);
      setSelectedMarkerEl(null);
      setStopStory(
        option.summary ||
          option.address ||
          `Previewing ${option.name}. Tap "Add to main route" to include it or "Go here" to switch.`
      );
      setIsLoadingStory(false);
      cameraApiRef.current?.centerOn(
        { lat: option.latitude, lng: option.longitude },
        Math.max(cameraApiRef.current?.getZoom() ?? 15, 15),
        true
      );
    },
    []
  );

  const handleAddAllCandidateOptions = useCallback(() => {
    if (candidateOptions.length === 0) return;
    const origin = locationFixRef.current?.position;
    setStops((prev) => {
      const existing = new Set(prev.map((s) => s.name.trim().toLowerCase()));
      const additions = candidateOptions.filter(
        (opt) => !existing.has(opt.name.trim().toLowerCase())
      );
      return recalculateStopLegTimes([...prev, ...additions], origin, preferences.pace);
    });
    setCandidateOptions([]);
    setCandidateSourceMsgId(null);
    setHoveredOptionId(null);
    setPreviewPlace(null);
    setSelectedStop(null);
    setActiveTab('route');
  }, [candidateOptions, preferences.pace]);

  const setManualStartPin = useCallback(
    (lat: number, lng: number, label?: string) => {
      clearLocationWatch();
      stopRefineWindow();
      forceAcceptNextFixRef.current = false;
      const fix = createManualPinFix({ lat, lng });
      locationFixRef.current = fix;
      hasCenteredLiveRef.current = true;
      setLocationFix(fix);
      setHasActiveLocation(true);
      setIsTrackingLocation(false);
      setIsLocating(false);
      setFollowMode('free');
      setLocationError(null);
      setMapClickMode('none');

      // Persist manual start pin across reloads (24h TTL) so ISP fallback never overwrites user's real spot
      persistManualPin({
        position: fix.position,
        areaLabel: label,
        savedAt: Date.now(),
      });
      const currentZoom = cameraApiRef.current?.getZoom() ?? 14;
      cameraApiRef.current?.centerOn(fix.position, Math.max(currentZoom, 16), true);
      setBiasCenter(fix.position);
      setStops((prev) =>
        prev.length > 0 ? recalculateStopLegTimes(prev, fix.position, preferences.pace) : prev
      );

      if (label) {
        setCurrentArea(label);
        lastGeocodedKeyRef.current = geoCacheKey(fix.position.lat, fix.position.lng, 3);
      } else {
        reverseGeocodeSafe(fix.position.lat, fix.position.lng, true);
      }
    },
    [clearLocationWatch, preferences.pace, reverseGeocodeSafe, stopRefineWindow]
  );

  const handleClearManualPin = useCallback(() => {
    locationFixRef.current = null;
    setLocationFix(null);
    persistManualPin(null);
    if (stops.length === 0) {
      setCurrentArea('');
      setHasActiveLocation(false);
      setBiasCenter(null);
    }
  }, [stops.length]);

  const handleMoveStartNearFirstStop = useCallback(() => {
    if (stops.length > 0) {
      // Offset ~65m south-west so the start pin doesn't overlap Stop 1's pill & connects into the walking route (>25m)
      const nearStart = offsetLatLngMeters(
        { lat: stops[0].latitude, lng: stops[0].longitude },
        -40,
        -55
      );
      setManualStartPin(nearStart.lat, nearStart.lng);
      setFitTrigger((n) => n + 1);
      return;
    }
    const center = cameraApiRef.current?.getVisualCenter() ?? liveCenterRef.current;
    setManualStartPin(center.lat, center.lng);
  }, [setManualStartPin, stops]);

  const handleRecenterUser = useCallback(() => {
    const fix = locationFixRef.current;
    if (!fix) {
      startLiveLocation(true);
      return;
    }

    const zoom =
      fix.source === 'manual'
        ? Math.max(cameraApiRef.current?.getZoom() ?? 15, 16)
        : recommendedZoomForAccuracy(fix.accuracyMeters);
    cameraApiRef.current?.centerOn(fix.position, zoom, true);
    setBiasCenter(fix.position);

    if (fix.source === 'gps') {
      setFollowMode('follow');
      // If current GPS lock is coarse (ISP hub) or stale (> 25s), try fetching a fresher lock
      // WITHOUT clearing the existing marker!
      if (fix.tier === 'coarse' || isFixStale(fix)) {
        refreshLiveGps();
      }
    }
    reverseGeocodeSafe(fix.position.lat, fix.position.lng);
  }, [refreshLiveGps, reverseGeocodeSafe, startLiveLocation]);

  // Add a custom stop by coordinate or search result
  const handleAddStopAt = useCallback(
    (lat: number, lng: number, label?: string, address?: string) => {
      const clean = normalizeCoordinates(lat, lng);
      const stopName = label?.trim() || `Pinned Stop ${stops.length + 1}`;
      const newStop: LandmarkStop = {
        id: sanitizeSlugId(stopName, clean.lat, clean.lng),
        name: stopName,
        latitude: clean.lat,
        longitude: clean.lng,
        address,
      };
      setCandidateOptions([]);
      setCandidateSourceMsgId(null);
      setHoveredOptionId(null);
      setStops((prev) => {
        if (prev.some((s) => s.id === newStop.id)) return prev;
        return recalculateStopLegTimes(
          [...prev, newStop],
          locationFixRef.current?.position,
          preferences.pace
        );
      });
      setLastAddedStopNames([newStop.name]);
      setSelectedAlternativeId(null);
      setMapClickMode('none');
      setHasActiveLocation(true);
      setBiasCenter(clean);
      if (label && !currentArea) {
        setCurrentArea(label);
      }
      cameraApiRef.current?.centerOn(clean, Math.max(cameraApiRef.current?.getZoom() ?? 15, 15), true);

      if (!label) {
        void fetchReverseGeocode(clean.lat, clean.lng)
          .then((resolved) => {
            if (!resolved) return;
            const baseName = resolved.split(',')[0]?.trim();
            if (!baseName) return;
            setStops((prev) => {
              const dupCount = prev.filter(
                (s) =>
                  s.id !== newStop.id &&
                  (s.name === baseName || s.name.startsWith(`${baseName} (`))
              ).length;
              const finalName = dupCount > 0 ? `${baseName} (Pin ${dupCount + 1})` : baseName;
              return prev.map((s) =>
                s.id === newStop.id ? { ...s, name: finalName, address: resolved } : s
              );
            });
          })
          .catch(() => {
            // Keep default label
          });
      }
    },
    [currentArea, preferences.pace, stops.length]
  );

  // Create & persist a path quality report (optimistic local + server merge)
  const createAndPersistReport = useCallback(
    (params: {
      category: PathReportCategory;
      severity?: 1 | 2 | 3;
      latitude: number;
      longitude: number;
      radiusMeters?: number;
      note?: string;
      autoSwitchSilent?: boolean;
    }) => {
      const fix = locationFixRef.current;
      const report = createPathQualityReport({
        category: params.category,
        severity: params.severity ?? 2,
        latitude: params.latitude,
        longitude: params.longitude,
        radiusMeters: params.radiusMeters ?? PATH_REPORT_CATEGORIES[params.category].defaultRadiusMeters,
        note: params.note,
        streetLabel: currentArea,
        userLocation: fix?.position ?? null,
        userAccuracyMeters: fix?.source === 'manual' ? 5 : fix?.accuracyMeters ?? null,
      });

      setReports((prev) => {
        const res = mergeOrPrependReport(prev, report, 32);
        return res.reports;
      });
      setShowReportsOnMap(true);
      setSelectedAlternativeId(null);

      if (params.autoSwitchSilent && isHazardCategory(params.category)) {
        setRouteProfile('quiet');
      }

      void submitPathReport({
        id: report.id,
        sessionId,
        category: report.category,
        severity: report.severity,
        latitude: report.latitude,
        longitude: report.longitude,
        radiusMeters: report.radiusMeters,
        note: report.note,
        streetLabel: report.streetLabel,
        verifiedOnSite: report.verifiedOnSite,
      })
        .then((res) => {
          if (!res?.report) return;
          setReports((prev) => {
            const withoutTemp = prev.filter((r) => r.id !== report.id && r.id !== res.report.id);
            return [{ ...res.report, isUserOwned: true }, ...withoutTemp];
          });
        })
        .catch(() => {
          // Persisted in localStorage
        });

      return report;
    },
    [currentArea, sessionId]
  );

  const handleVerifyReport = useCallback((id: string, vote: 'confirm' | 'cleared') => {
    const now = Date.now();
    setReports((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        return {
          ...r,
          confirmations: vote === 'confirm' ? r.confirmations + 1 : r.confirmations,
          clearedVotes: vote === 'cleared' ? r.clearedVotes + 1 : r.clearedVotes,
          // Only refresh freshness timestamp when someone confirms the condition is still active
          updatedAt: vote === 'confirm' ? now : r.updatedAt,
        };
      })
    );
    void verifyPathReportApi(id, vote)
      .then((updated) => {
        if (!updated) return;
        setReports((prev) =>
          prev.map((r) => (r.id === id ? { ...updated, isUserOwned: r.isUserOwned } : r))
        );
      })
      .catch(() => {
        // Already saved locally
      });
  }, []);

  const handleDeleteReport = useCallback(
    (id: string) => {
      setReports((prev) => prev.filter((r) => r.id !== id));
      setSelectedReportId((prev) => (prev === id ? null : prev));
      void deletePathReportApi(id, sessionId).catch(() => {
        // Local removal complete
      });
    },
    [sessionId]
  );

  const handleQuickFlagRoute = useCallback(
    (category: PathReportCategory) => {
      setRouteProfile('quiet');
      setSelectedAlternativeId(null);
      const target =
        routeSummary?.routeMidpoint ??
        (stops.length > 0
          ? { lat: stops[0].latitude, lng: stops[0].longitude }
          : locationFixRef.current?.position);
      if (target) {
        createAndPersistReport({
          category,
          severity: 2,
          latitude: target.lat,
          longitude: target.lng,
          radiusMeters: PATH_REPORT_CATEGORIES[category].defaultRadiusMeters,
          note:
            category === 'crowded'
              ? 'Marked crowded — rerouting silent'
              : 'Marked noisy — rerouting silent',
          autoSwitchSilent: true,
        });
      }
      setActiveTab('route');
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        setMobileSheetSnap('half');
      }
    },
    [createAndPersistReport, routeSummary?.routeMidpoint, stops]
  );

  const handleSelectStopRef = useRef<((stop: LandmarkStop) => Promise<void>) | null>(null);

  const handleMapClick = useCallback(
    (ev: MapMouseEvent) => {
      if (mapClickMode === 'none') {
        if (selectedReportId) setSelectedReportId(null);
        const clickedPlaceId = ev.detail.placeId;
        if (clickedPlaceId) {
          ev.stop?.();
          void fetchPlaceDetailsById(clickedPlaceId).then((place) => {
            if (place) {
              void handleSelectStopRef.current?.(place);
            }
          });
        }
        return;
      }
      const latLng = ev.detail.latLng;
      if (!latLng) return;

      if (mapClickMode === 'pin_start') {
        setManualStartPin(latLng.lat, latLng.lng);
      } else if (mapClickMode === 'add_stop') {
        handleAddStopAt(latLng.lat, latLng.lng);
      }
    },
    [handleAddStopAt, mapClickMode, selectedReportId, setManualStartPin]
  );

  // Auto-start live GPS on load if permission is already granted (never blocked by stale cached pins)
  useEffect(() => {
    let active = true;
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      navigator.permissions
        .query({ name: 'geolocation' as PermissionName })
        .then((status) => {
          if (active && status.state === 'granted' && locationFixRef.current?.source !== 'manual') {
            startLiveLocation(true, { releaseManualPin: false });
          }
        })
        .catch(() => {
          // Permissions API unavailable
        });
    }

    return () => {
      active = false;
      if (geocodeTimerRef.current) window.clearTimeout(geocodeTimerRef.current);
      if (geocodeAbortRef.current) geocodeAbortRef.current.abort();
      if (savedNoticeTimerRef.current) window.clearTimeout(savedNoticeTimerRef.current);
      if (refineTimerRef.current) window.clearTimeout(refineTimerRef.current);
      clearLocationWatch();
      stopActiveSpeech();
    };
  }, [clearLocationWatch, startLiveLocation]);

  // Apply real Google Routes / OSRM leg metrics onto stops and keep latest chat message numbers synced
  const handleRouteSummary = useCallback(
    (summary: RouteSummaryInfo | null) => {
      setRouteSummary(summary);
      if (!summary?.legs || summary.legs.length === 0) return;
      setStops((prev) => {
        const updated = applyRealLegMetricsToStops(
          prev,
          summary.legs ?? [],
          Boolean(summary.includesOrigin),
          preferences.pace
        );
        const changed = updated.some(
          (s, i) =>
            s.walkingMinutesFromPrev !== prev[i]?.walkingMinutesFromPrev ||
            s.legDistanceMeters !== prev[i]?.legDistanceMeters
        );
        return changed ? updated : prev;
      });
      if (stopsRef.current.length > 0) {
        setMessages((prev) => {
          if (prev.length === 0) return prev;
          const lastIdx = prev.length - 1;
          const last = prev[lastIdx];
          if (
            last.role !== 'assistant' ||
            last.intent !== 'recommendations' ||
            (last.resultMode === 'choose_one' && !last.selectedOptionId)
          ) {
            return prev;
          }
          const synced = rehydrateSpeechWithRouteSummary(last.text, stopsRef.current, summary);
          if (!synced.updated) return prev;
          const next = [...prev];
          next[lastIdx] = { ...last, text: synced.speech };
          return next;
        });
      }
    },
    [preferences.pace]
  );

  const handleOptimizeOrder = useCallback(() => {
    const origin =
      locationFixRef.current?.position ??
      (stops.length > 0
        ? { lat: stops[0].latitude, lng: stops[0].longitude }
        : liveCenterRef.current);
    setStops((prev) =>
      optimizeWalkingOrder(origin, prev, {
        reports,
        profile: routeProfile,
        roundTrip: isRoundTrip,
        pace: preferences.pace,
        fixedStart: Boolean(prev[0]?.isAnchoredStart),
        fixedEnd: Boolean(prev[prev.length - 1]?.isAnchoredEnd),
      })
    );
    setSelectedAlternativeId(null);
  }, [isRoundTrip, preferences.pace, reports, routeProfile, stops]);

  const handleReverseOrder = useCallback(() => {
    setStops((prev) =>
      reverseStopList(prev, locationFixRef.current?.position, preferences.pace)
    );
    setSelectedAlternativeId(null);
  }, [preferences.pace]);

  const handleToggleVisited = useCallback((stopId: string) => {
    setStops((prev) =>
      prev.map((s) => (s.id === stopId ? { ...s, visited: !s.visited } : s))
    );
    setSelectedStop((prev) =>
      prev && prev.id === stopId ? { ...prev, visited: !prev.visited } : prev
    );
  }, []);

  const handleSubmitPrompt = useCallback(
    async (
      queryText: string,
      submitMeta?: {
        lowConfidence?: boolean;
        feedbackCorrection?: GuideAnswerRequest['feedbackCorrection'];
      }
    ) => {
      setIsBusy(true);
      setErrorMessage(null);
      setSubView('main');
      stopActiveSpeech();

      if (!submitMeta?.feedbackCorrection) {
        const userMsg: GuideMessage = {
          id: `u-${Date.now()}`,
          role: 'user',
          text: queryText,
          timestamp: Date.now(),
        };
        setMessages((prev) => [...prev, userMsg]);
      }

      // Immediate deterministic parsing for route feedback & typos (e.g. "too noisy / crowdy i want slint route")
      const feedback = detectNaturalRouteFeedback(queryText);
      let appliedActionNote: string | undefined;

      // Handle explicit "add all of these" / "save all options" for visible candidate choices
      const wantsAllOptions =
        candidateOptions.length > 0 &&
        /\b(all of (?:this|these|them)|add all|keep all|select all)\b/i.test(queryText);
      const wantsSaveTomorrow =
        /\b(for tomorrow|visit (?:it |this |that )?(?:tomorrow|later)|save (?:this|these|that|my)(?: route| tour| plan)?)\b/i.test(
          queryText
        );

      let workingStops = stops;
      if (wantsAllOptions) {
        const existing = new Set(stops.map((s) => s.name.trim().toLowerCase()));
        const additions = candidateOptions.filter(
          (opt) => !existing.has(opt.name.trim().toLowerCase())
        );
        const merged = recalculateStopLegTimes(
          [...stops, ...additions],
          locationFixRef.current?.position,
          preferences.pace
        );
        workingStops = merged;
        setStops(merged);
        if (additions.length > 0) {
          setLastAddedStopNames(additions.map((a) => a.name));
        }
        setCandidateOptions([]);
        setCandidateSourceMsgId(null);
        setHoveredOptionId(null);
        appliedActionNote = `Added all ${merged.length} stops to your main route.`;
      }

      if (wantsSaveTomorrow && workingStops.length > 0) {
        const label =
          /\btomorrow\b/i.test(queryText)
            ? `Tomorrow — ${tourTheme || workingStops[0].name}`
            : tourTheme || `${currentArea || 'Saved'} Walk`;
        const plan = createSavedTourPlan({
          title: label,
          areaLabel: currentArea,
          center: cameraApiRef.current?.getVisualCenter() ?? liveCenterRef.current,
          stops: workingStops,
          routeSummary,
          tourTheme: label,
          routeProfile,
          isRoundTrip,
          language,
        });
        setSavedTours((prev) => [plan, ...prev.filter((t) => t.title !== plan.title)]);
        setJustSavedLabel(plan.title);
        if (savedNoticeTimerRef.current) window.clearTimeout(savedNoticeTimerRef.current);
        savedNoticeTimerRef.current = window.setTimeout(() => setJustSavedLabel(null), 5000);
        appliedActionNote = appliedActionNote
          ? `${appliedActionNote} Saved "${plan.title}" in Saved Walks.`
          : `Saved "${plan.title}" to Saved Walks.`;

        // If the user ONLY asked to add/save for tomorrow (no follow-up query "for today ..."), finish cleanly!
        if (!/\bfor today\b/i.test(queryText) && !/\b(show me|find|nearest|restaurant|cafe|pharmacy|hotel|park|temple)\b/i.test(queryText)) {
          const reply = `Saved "${plan.title}" (${workingStops.map((s) => s.name).join(' → ')}) in Saved Walks. Tap the bookmark icon anytime to reload it and continue chatting.`;
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              text: reply,
              timestamp: Date.now(),
              stopsCount: workingStops.length,
              routeActionApplied: appliedActionNote,
            },
          ]);
          speakText(reply);
          setIsBusy(false);
          return;
        }
      }

      if (feedback.routeAction === 'optimize_order' && stops.length >= 2) {
        handleOptimizeOrder();
        appliedActionNote = 'Optimized stop sequence with 2-opt quiet-aware ordering.';
        const reply =
          'Done — I reordered your stops to cut out backtracking and keep your walk smoother.';
        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            text: reply,
            timestamp: Date.now(),
            routeActionApplied: appliedActionNote,
          },
        ]);
        speakText(reply);
        setIsBusy(false);
        return;
      }

      if (feedback.routeAction === 'reverse_order' && stops.length >= 2) {
        handleReverseOrder();
        appliedActionNote = 'Reversed stop sequence.';
        const reply = 'Flipped your walking route order so you now walk it in reverse.';
        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            text: reply,
            timestamp: Date.now(),
            routeActionApplied: appliedActionNote,
          },
        ]);
        speakText(reply);
        setIsBusy(false);
        return;
      }

      let effectiveProfile = routeProfile;
      if (feedback.wantsProfile) {
        effectiveProfile = feedback.wantsProfile;
        setRouteProfile(feedback.wantsProfile);
        setSelectedAlternativeId(null);
        appliedActionNote = feedback.summaryNote;
      }

      if (feedback.reportedCategory && stops.length > 0 && routeSummary?.routeMidpoint) {
        createAndPersistReport({
          category: feedback.reportedCategory,
          severity: 2,
          latitude: routeSummary.routeMidpoint.lat,
          longitude: routeSummary.routeMidpoint.lng,
          note: queryText.slice(0, 120),
          autoSwitchSilent: feedback.wantsProfile === 'quiet',
        });
      }

      const visualCenter = cameraApiRef.current?.getVisualCenter() ?? liveCenterRef.current;
      const activeUserPos = locationFixRef.current?.position;
      const queryNamesPlace = hasExplicitPlaceInQuery(queryText);

      // If user has not shared live location, searched a city, or pinned a spot yet,
      // never guess a pre-fixed city for generic "near me" / "nearest pharmacy" queries!
      if (!hasActiveLocationRef.current && !activeUserPos && !queryNamesPlace && !isCasualGreeting(queryText)) {
        const reply =
          'I don’t have your location yet. Tap "Use live location" for GPS, search a city above, or include a place name like "nearest pharmacy in Biratnagar".';
        setMessages((prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: 'assistant',
            text: reply,
            timestamp: Date.now(),
          },
        ]);
        setIsBusy(false);
        return;
      }

      const asksNearMe =
        /\b(near me|nearby|around me|around here|close to me|closest|nearest|nearnest|nerest|from here|from my location|walk from here)\b/i.test(
          queryText
        );
      const userPannedFar =
        Boolean(activeUserPos) &&
        haversineDistanceMeters(activeUserPos!, visualCenter) > 2500;
      const activeCenter =
        activeUserPos && (asksNearMe || !userPannedFar) ? activeUserPos : visualCenter;
      const nearbyReportsPayload = reports
        .filter((r) => isReportActive(r))
        .slice(0, 20)
        .map((r) => ({
          category: r.category,
          severity: r.severity,
          latitude: r.latitude,
          longitude: r.longitude,
          radiusMeters: r.radiusMeters,
          note: r.note,
        }));

      const shownOptionsPayload: ShownOptionSummary[] = candidateOptions.map((opt, idx) => ({
        letter: String.fromCharCode(65 + idx),
        id: opt.id,
        name: opt.name,
        latitude: opt.latitude,
        longitude: opt.longitude,
        distanceMeters: opt.legDistanceMeters,
        minutes: opt.walkingMinutesFromPrev,
        rating: opt.rating,
        userRatingCount: opt.userRatingCount,
        hasWikipedia: opt.hasWikipedia,
        primaryType: opt.primaryType,
        address: opt.address,
        fameScore: opt.fameScore,
      }));

      try {
        const res = await requestGuideAnswer({
          sessionId,
          query: queryText,
          cityName: currentArea,
          latitude: activeCenter.lat,
          longitude: activeCenter.lng,
          userLatitude: activeUserPos?.lat,
          userLongitude: activeUserPos?.lng,
          routeProfile: effectiveProfile,
          isFirstRequest,
          preferredProvider: preferredAiProvider,
          activeStopNames: workingStops.map((s) => s.name),
          shownOptions: shownOptionsPayload.length > 0 ? shownOptionsPayload : undefined,
          lastAddedStopNames:
            lastAddedStopNames.length > 0 ? lastAddedStopNames : undefined,
          lowConfidence: submitMeta?.lowConfidence,
          feedbackCorrection: submitMeta?.feedbackCorrection,
          nearbyReports: nearbyReportsPayload,
          preferences: {
            likes: preferences.likes,
            dislikes: preferences.dislikes,
            interests: preferences.interests,
            visited: preferences.visited,
            excludeCategories: preferences.excludeCategories,
            pace: preferences.pace,
            routeProfile: effectiveProfile,
            duration: preferences.duration,
            preferredLanguage: preferences.preferredLanguage,
          },
        });

        setSessionId(res.sessionId);
        try {
          window.sessionStorage.setItem('wayfarer_session_id', res.sessionId);
        } catch {
          // Ignore storage error
        }

        if (res.recommendedProfile && res.recommendedProfile !== effectiveProfile) {
          setRouteProfile(res.recommendedProfile);
          setSelectedAlternativeId(null);
        }

        // Apply distraction-free screen / UI directives when requested by user
        if (res.uiDirectives) {
          if (typeof res.uiDirectives.showZones === 'boolean') {
            setShowReportsOnMap(res.uiDirectives.showZones);
          }
          if (res.uiDirectives.clearOptions) {
            setCandidateOptions([]);
            setCandidateSourceMsgId(null);
            setHoveredOptionId(null);
          }
          if (res.uiDirectives.focusMode) {
            setSelectedStop(null);
            setSelectedMarkerEl(null);
            setSelectedReportId(null);
            setPreviewPlace(null);
            setShowNearbyPins(false);
            if (typeof window !== 'undefined' && window.innerWidth < 768) {
              setMobileSheetSnap('peek');
            } else {
              setIsDesktopSidebarCollapsed(true);
            }
          }
          if (res.uiDirectives.openTab) {
            setActiveTab(res.uiDirectives.openTab);
          }
        }

        const assistantMsgId = `a-${Date.now()}`;
        const responseMode =
          res.resultMode ?? (res.locations.length === 1 ? 'single' : 'tour');
        let removedStopForUndo: LandmarkStop | undefined;

        if (res.intent === 'reset') {
          setStops([]);
          setLastAddedStopNames([]);
          setIsWalkMode(false);
          autoNarratedStopIdsRef.current.clear();
          setCandidateOptions([]);
          setCandidateSourceMsgId(null);
          setHoveredOptionId(null);
          setSelectedStop(null);
          setSelectedMarkerEl(null);
          setPreviewPlace(null);
          setStopStory(null);
          setRouteSummary(null);
          setTourTheme(undefined);
          setIsFirstRequest(true);
        } else if (res.autoSelectedOptionId && res.locations.length > 0) {
          setIsFirstRequest(false);
          const picked = res.locations[0];
          const pickedPt = { lat: picked.latitude, lng: picked.longitude };
          setCandidateOptions([]);
          setCandidateSourceMsgId(null);
          setHoveredOptionId(null);
          setStops([picked]);
          setLastAddedStopNames([picked.name]);
          setSelectedStop(null);
          setSelectedMarkerEl(null);
          setPreviewPlace(null);
          setStopStory(null);
          setSelectedAlternativeId(null);
          setIsRoundTrip(false);
          setTourTheme(picked.name);
          setHasActiveLocation(true);
          setBiasCenter(pickedPt);

          const targetMsgId = candidateSourceMsgId;
          setMessages((prev) =>
            prev.map((m) => {
              const matchesMsg = targetMsgId
                ? m.id === targetMsgId
                : Boolean(m.options?.some((o) => o.id === res.autoSelectedOptionId));
              if (!matchesMsg) return m;
              return {
                ...m,
                selectedOptionId: res.autoSelectedOptionId,
                options: res.updatedOptions ?? m.options,
              };
            })
          );

          if (activeUserPos && shouldIncludeOriginInRoute(activeUserPos, [picked])) {
            cameraApiRef.current?.fitPoints([activeUserPos, pickedPt]);
          } else {
            cameraApiRef.current?.centerOn(pickedPt, 16, true);
          }
          appliedActionNote = `Selected ${picked.name}.`;
        } else if (
          res.routeAction === 'replace_stop' &&
          res.locations.length === 1 &&
          stops.length > 0
        ) {
          setIsFirstRequest(false);
          const replacement = res.locations[0];
          const targetLower = (res.replaceTargetName || '').toLowerCase();
          setStops((prev) => {
            const idx = targetLower
              ? prev.findIndex((s) => s.name.toLowerCase() === targetLower)
              : prev.length - 1;
            const replaceIdx = idx >= 0 ? idx : prev.length - 1;
            const old = prev[replaceIdx];
            const next = [...prev];
            next[replaceIdx] = {
              ...replacement,
              isAnchoredStart: old?.isAnchoredStart,
              isAnchoredEnd: old?.isAnchoredEnd,
            };
            return recalculateStopLegTimes(
              next,
              locationFixRef.current?.position,
              preferences.pace
            );
          });
          setLastAddedStopNames([replacement.name]);
          setSelectedAlternativeId(null);
          appliedActionNote = `Swapped ${res.replaceTargetName || 'stop'} for ${replacement.name}.`;
        } else if (
          res.routeMutation === 'append_stops' &&
          res.locations.length > 0 &&
          stops.length > 0
        ) {
          setIsFirstRequest(false);
          const existingKeys = new Set(stops.map((s) => s.name.toLowerCase()));
          const additions = res.locations.filter((s) => !existingKeys.has(s.name.toLowerCase()));
          const merged = recalculateStopLegTimes(
            [...stops, ...additions],
            activeUserPos,
            preferences.pace
          );
          setCandidateOptions([]);
          setCandidateSourceMsgId(null);
          setStops(merged);
          if (additions.length > 0) {
            setLastAddedStopNames(additions.map((a) => a.name));
            appliedActionNote = `Added ${additions.map((a) => a.name).join(', ')} to your main route.`;
          }
          setSelectedAlternativeId(null);
          const pts = merged.map((o) => ({ lat: o.latitude, lng: o.longitude }));
          if (activeUserPos && shouldIncludeOriginInRoute(activeUserPos, merged)) {
            pts.push(activeUserPos);
          }
          cameraApiRef.current?.fitPoints(pts);
        } else if (
          (res.routeMutation === 'keep_and_update' || res.routeMutation === 'remove_stops') &&
          stops.length > 0
        ) {
          setIsFirstRequest(false);
          const keepSet = new Set((res.keepStopNames ?? []).map((n) => n.toLowerCase()));
          const removeSet = new Set((res.removeStopNames ?? []).map((n) => n.toLowerCase()));
          if (res.routeMutation === 'remove_stops' && removeSet.size > 0) {
            removedStopForUndo = stops.find((s) => removeSet.has(s.name.toLowerCase()));
          }
          let kept = stops.filter((s) => {
            const lower = s.name.toLowerCase();
            if (removeSet.size > 0 && removeSet.has(lower)) return false;
            if (res.routeMutation === 'keep_and_update' && keepSet.size > 0) {
              return Array.from(keepSet).some((k) => lower.includes(k) || k.includes(lower));
            }
            return true;
          });
          if (res.locations.length > 0) {
            const keptNames = new Set(kept.map((k) => k.name.toLowerCase()));
            const extra = res.locations.filter((s) => !keptNames.has(s.name.toLowerCase()));
            kept = [...kept, ...extra];
          }
          const nextStops = recalculateStopLegTimes(kept, activeUserPos, preferences.pace);
          setStops(nextStops);
          setLastAddedStopNames((prev) =>
            prev.filter((name) => !removeSet.has(name.toLowerCase()))
          );
          setSelectedAlternativeId(null);
          if (nextStops.length === 0) {
            setRouteSummary(null);
          }
          appliedActionNote =
            removedStopForUndo
              ? `Removed ${removedStopForUndo.name}.`
              : nextStops.length > 0
                ? `Updated main route (${nextStops.length} ${nextStops.length === 1 ? 'stop' : 'stops'}).`
                : 'Cleared stops from your route.';
        } else if (res.routeMutation === 'modify_only' || res.intent === 'greeting') {
          if (res.intent !== 'greeting') {
            setIsFirstRequest(false);
          }
        } else {
          setIsFirstRequest(false);
          const keepExistingStopsForQuietReroute =
            feedback.isComplaintAboutCurrentRoute &&
            stops.length > 0 &&
            res.locations.length === 0;

          if (res.locations.length > 0 && !keepExistingStopsForQuietReroute) {
            autoNarratedStopIdsRef.current.clear();
            setPreviewPlace(null);
            const firstStop = res.locations[0];
            const firstStopPt = { lat: firstStop.latitude, lng: firstStop.longitude };
            setHasActiveLocation(true);
            setBiasCenter(firstStopPt);
            if (!currentArea || queryNamesPlace) {
              const derivedArea = extractAreaLabelFromAddress(firstStop.address);
              if (derivedArea) {
                setCurrentArea(derivedArea);
                lastGeocodedKeyRef.current = geoCacheKey(firstStopPt.lat, firstStopPt.lng, 3);
              } else if (!currentArea) {
                reverseGeocodeSafe(firstStopPt.lat, firstStopPt.lng, true);
              }
            }
            if (
              responseMode === 'choose_one' &&
              (res.locations.length > 1 || (res.locations.length > 0 && workingStops.length > 0))
            ) {
              setCandidateOptions(res.locations);
              setCandidateSourceMsgId(assistantMsgId);
              setHoveredOptionId(null);
              // Keep existing route stops visible if user asked for "another" option alongside their current pin!
              if (workingStops.length === 0) {
                setStops([]);
                setIsWalkMode(false);
                setRouteSummary(null);
                setTourTheme(undefined);
              }
              setSelectedStop(null);
              setSelectedMarkerEl(null);
              setStopStory(null);
              const pts = [
                ...res.locations.map((o) => ({ lat: o.latitude, lng: o.longitude })),
                ...workingStops.map((s) => ({ lat: s.latitude, lng: s.longitude })),
              ];
              if (activeUserPos) pts.push(activeUserPos);
              cameraApiRef.current?.fitPoints(pts);
            } else {
              setCandidateOptions([]);
              setCandidateSourceMsgId(null);
              setHoveredOptionId(null);
              setStops(res.locations);
              setLastAddedStopNames(res.locations.map((s) => s.name));
              setSelectedStop(null);
              setSelectedMarkerEl(null);
              setStopStory(null);
              setSelectedAlternativeId(null);
              if (res.locations.length === 1) {
                setIsRoundTrip(false);
                if (activeUserPos && shouldIncludeOriginInRoute(activeUserPos, res.locations)) {
                  cameraApiRef.current?.fitPoints([activeUserPos, firstStopPt]);
                } else {
                  cameraApiRef.current?.centerOn(firstStopPt, 16, true);
                }
              } else {
                const pts = res.locations.map((o) => ({ lat: o.latitude, lng: o.longitude }));
                if (activeUserPos && shouldIncludeOriginInRoute(activeUserPos, res.locations)) {
                  pts.push(activeUserPos);
                }
                cameraApiRef.current?.fitPoints(pts);
              }
            }
          }
          if (res.tourTheme && responseMode !== 'choose_one') {
            setTourTheme(res.tourTheme);
          }
        }

        setLanguage(res.language);
        setPreferences((prev) => ({
          ...res.preferences,
          routeProfile: res.recommendedProfile ?? effectiveProfile,
          duration: prev.duration,
          voiceName: prev.voiceName,
          speechRate: prev.speechRate,
          preferredLanguage: prev.preferredLanguage,
        }));
        setFollowUpSuggestions(res.followUpSuggestions);

        const assistantMsg: GuideMessage = {
          id: assistantMsgId,
          role: 'assistant',
          text: res.speech,
          timestamp: Date.now(),
          stopsCount: res.locations.length,
          intent: res.intent,
          resultMode: res.locations.length > 0 ? responseMode : undefined,
          options:
            responseMode === 'choose_one' && res.locations.length > 1
              ? res.locations
              : undefined,
          alternativeOptions:
            responseMode === 'single' &&
            res.alternativeOptions &&
            res.alternativeOptions.length > 0
              ? res.alternativeOptions
              : undefined,
          routeActionApplied: appliedActionNote,
          providerNotice: res.providerNotice,
          undoRemoveStop: removedStopForUndo,
          transitSuggestion: res.transitSuggestion,
          groups: res.groups,
          originalQuery: queryText,
        };
        setMessages((prev) => [...prev, assistantMsg]);
        speakText(res.speech);
      } catch (err) {
        if (appliedActionNote) {
          const isLively = effectiveProfile === 'lively';
          setMessages((prev) => [
            ...prev,
            {
              id: `a-${Date.now()}`,
              role: 'assistant',
              text:
                stops.length > 0
                  ? isLively
                    ? 'Switched your walk to a livelier, more active main-street route.'
                    : 'Switched your walk to a calmer, silent route and updated the map.'
                  : isLively
                    ? 'Set your route vibe to Lively. Ask for a destination to plan a walk.'
                    : 'Set your route vibe to Silent. Ask for a destination to plan a walk.',
              timestamp: Date.now(),
              routeActionApplied: appliedActionNote,
            },
          ]);
        } else {
          setErrorMessage(
            err instanceof Error ? err.message : 'Unable to reach Wayfarer right now.'
          );
        }
      } finally {
        setIsBusy(false);
      }
    },
    [
      candidateOptions,
      candidateSourceMsgId,
      createAndPersistReport,
      currentArea,
      handleOptimizeOrder,
      handleReverseOrder,
      isFirstRequest,
      language,
      lastAddedStopNames,
      preferences,
      preferredAiProvider,
      reports,
      reverseGeocodeSafe,
      routeProfile,
      routeSummary,
      sessionId,
      speakText,
      stops,
      tourTheme,
    ]
  );

  const handleUndoRemoveStop = useCallback(
    (stopToRestore: LandmarkStop, messageId: string) => {
      const origin = locationFixRef.current?.position;
      setStops((prev) => {
        if (prev.some((s) => s.id === stopToRestore.id)) return prev;
        return recalculateStopLegTimes([...prev, stopToRestore], origin, preferences.pace);
      });
      setLastAddedStopNames([stopToRestore.name]);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId
            ? {
                ...m,
                undoRemoveStop: undefined,
                routeActionApplied: `Restored ${stopToRestore.name}.`,
              }
            : m
        )
      );
    },
    [preferences.pace]
  );

  const handleSubmitWrongResultFeedback = useCallback(
    (msg: GuideMessage, type: WrongResultFeedbackType) => {
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, wrongResultDismissed: true } : m))
      );
      const targetStop = stops[0] ?? msg.options?.[0] ?? candidateOptions[0];
      if (type === 'already_visited' && targetStop) {
        setPreferences((prev) => ({
          ...prev,
          visited: Array.from(new Set([...(prev.visited ?? []), targetStop.name])),
        }));
      } else if (type === 'too_local_junction') {
        setPreferences((prev) => ({
          ...prev,
          excludeCategories: Array.from(
            new Set([...(prev.excludeCategories ?? []), 'too_local_junction'])
          ),
        }));
      } else if (type === 'wrong_type' && targetStop?.primaryType) {
        setPreferences((prev) => ({
          ...prev,
          excludeCategories: Array.from(
            new Set([...(prev.excludeCategories ?? []), targetStop.primaryType!])
          ),
        }));
      }
      const queryToReplay = msg.originalQuery || 'places nearby';
      void handleSubmitPrompt(queryToReplay, {
        feedbackCorrection: {
          type,
          targetName: targetStop?.name,
          targetCategory: targetStop?.primaryType,
          originalQuery: msg.originalQuery,
        },
      });
    },
    [candidateOptions, handleSubmitPrompt, stops]
  );

  useEffect(() => {
    if (autostart && !autostartTriggeredRef.current) {
      autostartTriggeredRef.current = true;
      void handleSubmitPrompt('Plan a 2-hour hidden gems walking tour');
    }
  }, [autostart, handleSubmitPrompt]);

  const handleRegisterMarker = useCallback(
    (stopId: string, marker: google.maps.marker.AdvancedMarkerElement | null) => {
      stopMarkersRef.current[stopId] = marker;
    },
    []
  );

  const handleSelectStop = useCallback(
    async (
      stop: LandmarkStop,
      markerEl: google.maps.marker.AdvancedMarkerElement | null = null
    ) => {
      const seq = ++storySeqRef.current;
      const resolvedMarker = markerEl ?? stopMarkersRef.current[stop.id] ?? null;
      setSelectedStop(stop);
      setPreviewPlace((prev) =>
        stops.some((s) => s.id === stop.id) ? null : prev?.id === stop.id ? prev : stop
      );
      setSelectedMarkerEl(resolvedMarker);
      setSelectedReportId(null);
      setMobileSheetSnap('peek');
      setStopStory(null);
      setStopStoryMeta(null);
      setIsLoadingStory(true);
      setFollowMode('free');

      const currentZoom = cameraApiRef.current?.getZoom() ?? 14;
      cameraApiRef.current?.centerOn(
        { lat: stop.latitude, lng: stop.longitude },
        Math.max(currentZoom, 15),
        true
      );

      try {
        const res = await requestGuideAnswer({
          sessionId,
          query: `Summarize only verified Wikipedia, editorial, or visitor facts for ${stop.name} in ${currentArea}.`,
          cityName: currentArea,
          latitude: stop.latitude,
          longitude: stop.longitude,
          isFirstRequest: false,
          preferredProvider: preferredAiProvider,
          mode: 'story',
          targetStopName: stop.name,
          stopContext: {
            ...(stop.summary ? { summary: stop.summary } : {}),
            ...(stop.reviewHighlights && stop.reviewHighlights.length > 0
              ? { reviewHighlights: stop.reviewHighlights }
              : {}),
            ...(stop.address ? { address: stop.address } : {}),
            ...(stop.primaryType ? { primaryType: stop.primaryType } : {}),
            ...(stop.openingHours ? { openingHours: stop.openingHours } : {}),
            ...(typeof stop.hasWikipedia === 'boolean' ? { hasWikipedia: stop.hasWikipedia } : {}),
          },
          preferences: {
            preferredLanguage: preferences.preferredLanguage,
          },
        });
        if (storySeqRef.current !== seq) return;
        const verified = res.storyVerified !== false;
        setStopStory(res.speech);
        setStopStoryMeta({
          verified,
          sourceLabel: res.storySourceLabel,
          sourceUrl: res.storySourceUrl,
        });
        if (verified) {
          speakText(res.speech);
        }
      } catch {
        if (storySeqRef.current !== seq) return;
        setStopStory(
          stop.address
            ? `No verified background history is on record for ${stop.name} (${stop.address}).`
            : `No verified background history is on record for ${stop.name}.`
        );
        setStopStoryMeta({ verified: false });
      } finally {
        if (storySeqRef.current === seq) {
          setIsLoadingStory(false);
        }
      }
    },
    [currentArea, preferences.preferredLanguage, preferredAiProvider, sessionId, speakText]
  );

  useEffect(() => {
    handleSelectStopRef.current = handleSelectStop;
  }, [handleSelectStop]);

  const handleRemoveStop = useCallback(
    (stopId: string) => {
      setStops((prev) =>
        recalculateStopLegTimes(
          prev.filter((s) => s.id !== stopId),
          locationFixRef.current?.position,
          preferences.pace
        )
      );
      setSelectedAlternativeId(null);
      if (selectedStop?.id === stopId) {
        setSelectedStop(null);
        setSelectedMarkerEl(null);
        setStopStory(null);
      }
    },
    [preferences.pace, selectedStop]
  );

  const handleMoveStop = useCallback(
    (index: number, direction: 'up' | 'down') => {
      setStops((prev) =>
        moveStopInList(prev, index, direction, locationFixRef.current?.position, preferences.pace)
      );
      setSelectedAlternativeId(null);
    },
    [preferences.pace]
  );

  const handleSwapStop = useCallback(
    async (stopToSwap: LandmarkStop) => {
      if (swappingStopId) return;
      setSwappingStopId(stopToSwap.id);
      setErrorMessage(null);
      try {
        const typeLabel = stopToSwap.primaryType
          ? formatCategoryLabel(stopToSwap.primaryType)
          : stopToSwap.name;
        const query = `${typeLabel} near ${currentArea}`;
        const alternatives = await fetchAlternativeStops({
          query,
          latitude: stopToSwap.latitude,
          longitude: stopToSwap.longitude,
          excludeNames: stops.map((s) => s.name),
        });
        if (alternatives.length === 0) {
          setErrorMessage(`Couldn't find another ${typeLabel.toLowerCase()} right nearby.`);
          return;
        }
        const replacement: LandmarkStop = {
          ...alternatives[0],
          isAnchoredStart: stopToSwap.isAnchoredStart,
          isAnchoredEnd: stopToSwap.isAnchoredEnd,
        };
        setStops((prev) =>
          recalculateStopLegTimes(
            prev.map((s) => (s.id === stopToSwap.id ? replacement : s)),
            locationFixRef.current?.position,
            preferences.pace
          )
        );
        setSelectedAlternativeId(null);
        if (selectedStop?.id === stopToSwap.id) {
          setSelectedStop(replacement);
          setStopStory(replacement.summary || null);
        }
        cameraApiRef.current?.centerOn(
          { lat: replacement.latitude, lng: replacement.longitude },
          Math.max(cameraApiRef.current?.getZoom() ?? 15, 15),
          true
        );
      } catch {
        setErrorMessage('Could not swap stop right now. Please try again.');
      } finally {
        setSwappingStopId(null);
      }
    },
    [currentArea, preferences.pace, selectedStop?.id, stops, swappingStopId]
  );

  const handlePlanStartEndJourney = useCallback(
    (params: { startPlace: string; endPlace: string; vibeHint: string }) => {
      const startPart = params.startPlace
        ? `Start at ${params.startPlace}`
        : 'Start from my current location';
      const endPart = params.endPlace ? ` and end at ${params.endPlace}` : '';
      const vibePart = params.vibeHint ? ` focusing on ${params.vibeHint}` : '';
      const profilePart =
        routeProfile === 'quiet'
          ? ' using a quiet route'
          : routeProfile === 'lively'
            ? ' using lively streets'
            : '';
      const prompt = `${startPart}${endPart}${vibePart}${profilePart}.`;
      setIsRoundTrip(false);
      void handleSubmitPrompt(prompt);
    },
    [handleSubmitPrompt, routeProfile]
  );

  const handleResetTour = useCallback(async () => {
    storySeqRef.current += 1;
    stopActiveSpeech();
    setStops([]);
    setIsWalkMode(false);
    autoNarratedStopIdsRef.current.clear();
    setCandidateOptions([]);
    setCandidateSourceMsgId(null);
    setHoveredOptionId(null);
    setSelectedStop(null);
    setSelectedMarkerEl(null);
    setPreviewPlace(null);
    setStopStory(null);
    setStopStoryMeta(null);
    setIsLoadingStory(false);
    setLastAddedStopNames([]);
    setMessages([]);
    setFollowUpSuggestions([]);
    setTourTheme(undefined);
    setRouteSummary(null);
    setRouteError(null);
    setSelectedAlternativeId(null);
    setIsRoundTrip(false);
    setErrorMessage(null);
    setJustSavedLabel(null);
    setMapClickMode('none');
    setIsFirstRequest(true);
    setSubView('main');
    setActiveTab('chat');
    persistActiveDraft(null);
    try {
      const nextId = await resetGuideSession(sessionId);
      setSessionId(nextId);
      window.sessionStorage.setItem('wayfarer_session_id', nextId);
    } catch {
      // Local reset complete
    }
  }, [sessionId]);

  const handleJumpToPlace = useCallback(
    (lat: number, lng: number, label: string, address?: string) => {
      const origin = locationFixRef.current?.position;
      const distFromOrigin = origin
        ? haversineDistanceMeters(origin, { lat, lng })
        : Infinity;
      const isReachableWalk = distFromOrigin <= 40_000;

      setFollowMode('free');
      setHasActiveLocation(true);
      setBiasCenter({ lat, lng });
      setCurrentArea(label);
      lastGeocodedKeyRef.current = geoCacheKey(lat, lng, 3);
      const targetStop: LandmarkStop = {
        id: sanitizeSlugId(label, lat, lng),
        name: label,
        latitude: lat,
        longitude: lng,
        address,
      };

      // If no active tour yet and place is within 40 km (or no origin set yet), route straight there automatically!
      if (stops.length === 0 && (isReachableWalk || !origin)) {
        const routedStop = origin
          ? recalculateStopLegTimes([targetStop], origin, preferences.pace)[0]
          : targetStop;
        setPreviewPlace(null);
        setCandidateOptions([]);
        setCandidateSourceMsgId(null);
        setStops([routedStop]);
        setIsRoundTrip(false);
        setTourTheme(label);
        setSelectedAlternativeId(null);
        setSelectedStop(routedStop);
        setSelectedMarkerEl(null);
        if (origin && isReachableWalk) {
          cameraApiRef.current?.fitPoints([origin, { lat, lng }]);
        } else {
          cameraApiRef.current?.centerOn({ lat, lng }, 15, true);
        }
        setStopStory(address || `Routed to ${label}. Tap "Hear Story" or open the Route tab for steps.`);
        setIsLoadingStory(false);
        return;
      }

      cameraApiRef.current?.centerOn({ lat, lng }, 15, true);
      setPreviewPlace(targetStop);
      setSelectedStop(targetStop);
      setSelectedMarkerEl(null);
      setStopStory(
        address ||
          (stops.length > 0
            ? `Tap "Add to main route" to include ${label}, or "Go here" to walk directly.`
            : `${label} is ${Math.round(distFromOrigin / 1000).toLocaleString()} km away — jump here to explore local places.`)
      );
      setIsLoadingStory(false);
    },
    [preferences.pace, stops.length]
  );

  const handleAddPlaceToMainRoute = useCallback(
    (place: LandmarkStop) => {
      const origin = locationFixRef.current?.position;
      // Remove only the added place from candidateOptions so tourists can keep adding others cleanly
      setCandidateOptions((prev) => {
        const remaining = prev.filter(
          (o) =>
            o.id !== place.id &&
            o.name.trim().toLowerCase() !== place.name.trim().toLowerCase()
        );
        if (remaining.length === 0) {
          setCandidateSourceMsgId(null);
        }
        return remaining;
      });
      setHoveredOptionId(null);
      setPreviewPlace(null);
      setHasActiveLocation(true);
      setBiasCenter({ lat: place.latitude, lng: place.longitude });
      setStops((prev) => {
        if (
          prev.some(
            (s) =>
              s.id === place.id ||
              s.name.trim().toLowerCase() === place.name.trim().toLowerCase()
          )
        ) {
          return prev;
        }
        return recalculateStopLegTimes([...prev, place], origin, preferences.pace);
      });
      setLastAddedStopNames([place.name]);
      setSelectedAlternativeId(null);
      setSelectedStop(null);
      setSelectedMarkerEl(null);
      if (candidateOptions.length <= 1) {
        setActiveTab('route');
      }
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        setMobileSheetSnap('half');
      }
    },
    [candidateOptions.length, preferences.pace]
  );

  const handleSetPlaceAsDestination = useCallback(
    (place: LandmarkStop) => {
      const origin = locationFixRef.current?.position;
      const focused = origin
        ? recalculateStopLegTimes([place], origin, preferences.pace)[0]
        : place;
      setCandidateOptions([]);
      setCandidateSourceMsgId(null);
      setHoveredOptionId(null);
      setPreviewPlace(null);
      setStops([focused]);
      setLastAddedStopNames([focused.name]);
      setIsRoundTrip(false);
      setTourTheme(focused.name);
      setSelectedAlternativeId(null);
      setSelectedStop(null);
      setSelectedMarkerEl(null);
      const pt = { lat: focused.latitude, lng: focused.longitude };
      if (origin && shouldIncludeOriginInRoute(origin, [focused], 40_000)) {
        cameraApiRef.current?.fitPoints([origin, pt]);
      } else {
        cameraApiRef.current?.centerOn(pt, 16, true);
      }
    },
    [preferences.pace]
  );

  // Fetch free Nearby Places when user opens Nearby tab or enables Nearby Pins
  const nearbyTargetCenter = biasCenter ?? userLocation;
  const shouldLoadNearby =
    hasActiveLocation &&
    Boolean(nearbyTargetCenter) &&
    (activeTab === 'nearby' || (showNearbyPins && !preferences.cleanMapMode));

  useEffect(() => {
    if (!shouldLoadNearby || !nearbyTargetCenter) return;
    if (
      nearbyFetchedCenter &&
      nearbyRefreshNonce === 0 &&
      haversineDistanceMeters(nearbyFetchedCenter, nearbyTargetCenter) < 650 &&
      nearbyPlaces.length > 0
    ) {
      return;
    }

    const controller = new AbortController();
    setIsLoadingNearby(true);
    void fetchNearbyPlaces({
      lat: nearbyTargetCenter.lat,
      lng: nearbyTargetCenter.lng,
      category: nearbyCategory,
      radius: 3000,
      signal: controller.signal,
    })
      .then((items) => {
        if (controller.signal.aborted) return;
        setNearbyPlaces(items);
        setNearbyFetchedCenter(nearbyTargetCenter);
        setIsLoadingNearby(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setIsLoadingNearby(false);
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    shouldLoadNearby,
    nearbyCategory,
    nearbyRefreshNonce,
    nearbyTargetCenter?.lat,
    nearbyTargetCenter?.lng,
  ]);

  const handleSaveCurrentTour = useCallback(
    (title: string) => {
      if (stops.length === 0) return;
      const plan = createSavedTourPlan({
        title,
        areaLabel: currentArea,
        center: cameraApiRef.current?.getVisualCenter() ?? liveCenterRef.current,
        stops,
        routeSummary,
        tourTheme,
        routeProfile,
        isRoundTrip,
        language,
      });
      setSavedTours((prev) => [plan, ...prev]);
      setJustSavedLabel(plan.title);
      if (savedNoticeTimerRef.current) window.clearTimeout(savedNoticeTimerRef.current);
      savedNoticeTimerRef.current = window.setTimeout(() => {
        setJustSavedLabel(null);
      }, 4500);
    },
    [currentArea, isRoundTrip, language, routeProfile, routeSummary, stops, tourTheme]
  );

  const handleLoadTour = useCallback(
    (tour: SavedTourPlan, openTab: 'route' | 'chat' = 'chat') => {
      storySeqRef.current += 1;
      stopActiveSpeech();
      setFollowMode('free');
      setCandidateOptions([]);
      setCandidateSourceMsgId(null);
      setHoveredOptionId(null);
      setStops(tour.stops);
      setSelectedStop(null);
      setSelectedMarkerEl(null);
      setPreviewPlace(null);
      setStopStory(null);
      setIsLoadingStory(false);
      setSelectedAlternativeId(null);
      setTourTheme(tour.tourTheme || tour.title);
      setCurrentArea(tour.areaLabel);
      setHasActiveLocation(true);
      setBiasCenter(tour.center);
      setLanguage(tour.language || 'English');
      setRouteProfile(tour.routeProfile ?? 'balanced');
      setIsRoundTrip(Boolean(tour.isRoundTrip));
      const willAutoRoute =
        tour.stops.length >= 2 ||
        (tour.stops.length === 1 &&
          shouldIncludeOriginInRoute(locationFixRef.current?.position, tour.stops, 40_000));
      if (!willAutoRoute) {
        cameraApiRef.current?.centerOn(tour.center, 15, true);
      }
      setMessages((prev) => [
        ...prev,
        {
          id: `a-load-${Date.now()}`,
          role: 'assistant',
          text: `Loaded "${tour.title}" (${tour.stops.map((s) => s.name).join(' → ')}). Continue asking to add stops, swap a place, or tap Start Walk.`,
          timestamp: Date.now(),
          stopsCount: tour.stops.length,
          intent: 'recommendations',
          resultMode: tour.stops.length === 1 ? 'single' : 'tour',
        },
      ]);
      setFollowUpSuggestions(['Add a cafe on the way', 'Optimize stop order', 'Make route quiet']);
      setIsFirstRequest(false);
      setSubView('main');
      setActiveTab(openTab);
      setMobileSheetSnap('half');
      setFitTrigger((n) => n + 1);
    },
    []
  );

  const handleToggleFavoriteTour = useCallback((tourId: string) => {
    setSavedTours((prev) =>
      prev.map((t) => (t.id === tourId ? { ...t, favorite: !t.favorite } : t))
    );
  }, []);

  const handleRenameSavedTour = useCallback((tourId: string, title: string) => {
    setSavedTours((prev) =>
      prev.map((t) => (t.id === tourId ? { ...t, title } : t))
    );
  }, []);

  const handleDeleteSavedTour = useCallback((tourId: string) => {
    setSavedTours((prev) => prev.filter((t) => t.id !== tourId));
  }, []);

  const handleApplyAndPlanWithPreferences = useCallback(() => {
    const profile = preferences.routeProfile ?? routeProfile;
    setRouteProfile(profile);
    const interestsPart =
      preferences.interests.length > 0
        ? ` focused on ${preferences.interests.slice(0, 3).join(', ')}`
        : '';
    const avoidPart =
      preferences.dislikes.length > 0
        ? `, avoiding ${preferences.dislikes.join(', ')}`
        : '';
    const lengthLabel =
      preferences.duration === 'quick'
        ? '1-hour'
        : preferences.duration === 'extended'
          ? '3-hour'
          : '2-hour';
    const quietHint = profile === 'quiet' ? ' quiet, peaceful' : '';
    const prompt = `Plan a ${preferences.pace}${quietHint} ${lengthLabel} walking tour${interestsPart}${avoidPart}.`;
    void handleSubmitPrompt(prompt);
  }, [handleSubmitPrompt, preferences, routeProfile]);

  const handlePreviewVoice = useCallback(
    (voiceName: GuideVoiceName) => {
      const areaText = currentArea ? ` around ${currentArea}` : '';
      speakText(`Hello! I am Wayfarer, ready to guide your walk${areaText}.`, voiceName);
    },
    [currentArea, speakText]
  );

  const handleFlagStopArea = useCallback(
    (stop: LandmarkStop) => {
      createAndPersistReport({
        category: 'noisy',
        severity: 2,
        latitude: stop.latitude,
        longitude: stop.longitude,
        note: `Near ${stop.name}`,
        autoSwitchSilent: true,
      });
      setSelectedStop(null);
      setSelectedMarkerEl(null);
      setSubView('main');
      setActiveTab('route');
      if (typeof window !== 'undefined' && window.innerWidth < 768) {
        setMobileSheetSnap('half');
      }
    },
    [createAndPersistReport]
  );

  const handleSelectReportMarker = useCallback((report: PathQualityReport) => {
    setSelectedStop(null);
    setSelectedMarkerEl(null);
    setSelectedReportId(report.id);
  }, []);

  const activeReportsCount = useMemo(
    () => reports.filter((r) => isReportActive(r)).length,
    [reports]
  );

  const selectedReport = useMemo(
    () =>
      selectedReportId
        ? reports.find((r) => r.id === selectedReportId && isReportActive(r)) ?? null
        : null,
    [reports, selectedReportId]
  );

  const selectedStopIndex = useMemo(
    () => (selectedStop ? stops.findIndex((s) => s.id === selectedStop.id) : -1),
    [selectedStop, stops]
  );

  const selectedStopDistance = useMemo(() => {
    if (!selectedStop || !userLocation) return { meters: null, mins: null };
    const meters = haversineDistanceMeters(userLocation, {
      lat: selectedStop.latitude,
      lng: selectedStop.longitude,
    });
    const mins =
      meters > 20
        ? estimateWalkingMinutes(meters * 1.2, walkingSpeedForPace(preferences.pace))
        : 0;
    return { meters, mins };
  }, [preferences.pace, selectedStop, userLocation]);

  const walkProgress = useMemo(() => {
    if (stops.length === 0) return null;
    const completedCount = stops.filter((s) => s.visited).length;
    const nextIdx = stops.findIndex((s) => !s.visited);
    if (nextIdx === -1) return null;
    const nextStop = stops[nextIdx];
    const distMeters = userLocation
      ? haversineDistanceMeters(userLocation, {
          lat: nextStop.latitude,
          lng: nextStop.longitude,
        })
      : null;
    const legIdx = routeSummary?.includesOrigin ? nextIdx : nextIdx - 1;
    const activeLeg =
      legIdx >= 0 && routeSummary?.legs && legIdx < routeSummary.legs.length
        ? routeSummary.legs[legIdx]
        : routeSummary?.legs?.[0];
    const firstStep = activeLeg?.steps?.[0];
    return {
      nextStop,
      nextIdx,
      completedCount,
      distMeters,
      nextStepInstruction: firstStep?.instruction,
      nextStepDistanceMeters: firstStep?.distanceMeters,
    };
  }, [routeSummary?.includesOrigin, routeSummary?.legs, stops, userLocation]);

  // Proximity-triggered narration while Live Walk Mode is active (Hugo-style auto-story within 65m)
  useEffect(() => {
    if (!isWalkMode || !autoNarrateNearby || !walkProgress) return;
    if (
      typeof walkProgress.distMeters === 'number' &&
      walkProgress.distMeters <= 65 &&
      !autoNarratedStopIdsRef.current.has(walkProgress.nextStop.id)
    ) {
      autoNarratedStopIdsRef.current.add(walkProgress.nextStop.id);
      void handleSelectStop(walkProgress.nextStop);
    }
  }, [autoNarrateNearby, handleSelectStop, isWalkMode, walkProgress]);

  // Automatically turn off Walk Mode once the route is cleared
  useEffect(() => {
    if (isWalkMode && stops.length === 0) {
      setIsWalkMode(false);
    }
  }, [isWalkMode, stops.length]);

  const sortedStops = useMemo(() => {
    return [...stops]
      .map((stop, originalIndex) => ({ stop, originalIndex }))
      .sort((a, b) => b.stop.latitude - a.stop.latitude);
  }, [stops]);

  const offScreenLocationInfo = useMemo(() => {
    if (!locationFix || !visibleBounds) return null;
    if (isLatLngInBounds(locationFix.position, visibleBounds)) return null;
    const compass = computeBearingAndCompass(viewportVisualCenter, locationFix.position);
    if (compass.distanceMeters < 35) return null;
    return compass;
  }, [locationFix, viewportVisualCenter, visibleBounds]);

  const mobileBottomPaddingPx =
    mobileSheetSnap === 'half' ? 430 : mobileSheetSnap === 'full' ? 210 : 195;

  const bannerConfig =
    mapClickMode === 'pin_start'
      ? {
          icon: <MapPin className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />,
          text: 'Tap map or center crosshair for your location',
          showDropCenter: true,
        }
      : mapClickMode === 'add_stop'
        ? {
            icon: <Plus className="w-3.5 h-3.5 text-teal-400 shrink-0" aria-hidden="true" />,
            text: 'Tap anywhere on the map to add a stop',
            showDropCenter: false,
          }
        : null;

  const handlePrimaryLocationAction = useCallback(() => {
    const fix = locationFixRef.current;
    if (!fix) {
      startLiveLocation(true, { releaseManualPin: true, forceAccept: true });
      return;
    }
    const isOffScreen =
      visibleBounds !== null && !isLatLngInBounds(fix.position, visibleBounds);
    if (fix.source === 'manual') {
      if (isOffScreen) {
        handleRecenterUser();
      } else {
        // Already looking at manual pin: switch back to fresh GPS if user taps My Location
        startLiveLocation(true, { releaseManualPin: true, forceAccept: true });
      }
      return;
    }
    if (isOffScreen) {
      handleRecenterUser();
    } else {
      refreshLiveGps();
    }
  }, [handleRecenterUser, refreshLiveGps, startLiveLocation, visibleBounds]);

  const useGoogleMap = Boolean(mapsApiKey);
  const canSearchMovedArea =
    Boolean(nearbyFetchedCenter && biasCenter) &&
    haversineDistanceMeters(nearbyFetchedCenter!, biasCenter!) >= 650;
  const shouldShowNearbyPinsOnMap =
    showNearbyPins &&
    !preferences.cleanMapMode &&
    candidateOptions.length === 0 &&
    (activeTab === 'nearby' || stops.length === 0);

  const mapWorkspaceBody = (
    <div className="relative w-full h-full overflow-hidden bg-slate-100">
      {/* Floating Map Search Bar + Optional Reopen Companion Button */}
      <div
        className={`absolute top-3 left-3 right-3 ${
          isDesktopSidebarCollapsed ? 'md:left-4' : 'md:left-[416px]'
        } md:right-auto md:top-4 md:w-[390px] z-40 flex items-center gap-2 transition-all`}
      >
        {isDesktopSidebarCollapsed && (
          <button
            type="button"
            onClick={() => setIsDesktopSidebarCollapsed(false)}
            aria-label="Open Wayfarer companion panel"
            className="hidden md:inline-flex h-11 px-3.5 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold items-center gap-1.5 shadow-md shrink-0 whitespace-nowrap"
          >
            <MessageSquare className="w-4 h-4 text-teal-300" aria-hidden="true" />
            Wayfarer
          </button>
        )}
        <PlaceSearchBar
          currentArea={currentArea}
          biasCenter={userLocation ?? (hasActiveLocation ? biasCenter : null)}
          googleMapsEnabled={useGoogleMap}
          onSelectLocation={(lat, lng, label, address) =>
            handleJumpToPlace(lat, lng, label, address)
          }
          onSetStartLocation={(lat, lng, label) => setManualStartPin(lat, lng, label)}
          onAddStopLocation={(lat, lng, label, address) => {
            handleAddStopAt(lat, lng, label, address);
            setSubView('main');
            setActiveTab('route');
            if (typeof window !== 'undefined' && window.innerWidth < 768) {
              setMobileSheetSnap('half');
            }
          }}
        />
      </div>

        {/* Interactive Map Click Mode Banner */}
        {bannerConfig && (
          <div
            data-testid="map-mode-banner"
            className="absolute z-40 top-16 md:top-[68px] left-1/2 md:left-[calc(50%+198px)] -translate-x-1/2 max-w-[calc(100%-1.5rem)] flex items-center gap-2 px-3.5 py-2 rounded-full bg-slate-900 text-white text-xs font-medium shadow-lg"
          >
            {bannerConfig.icon}
            <span className="truncate">{bannerConfig.text}</span>
            {bannerConfig.showDropCenter && (
              <button
                type="button"
                data-testid="drop-pin-center-btn"
                onClick={() => {
                  const center =
                    cameraApiRef.current?.getVisualCenter() ?? liveCenterRef.current;
                  setManualStartPin(center.lat, center.lng);
                }}
                className="px-2.5 py-1 rounded-full bg-sky-400 hover:bg-sky-300 text-slate-950 text-[11px] font-bold whitespace-nowrap shrink-0 transition-colors"
              >
                Place here
              </button>
            )}
            <button
              type="button"
              onClick={() => setMapClickMode('none')}
              aria-label="Cancel placement"
              className="p-0.5 rounded-full hover:bg-white/15 text-slate-300 hover:text-white shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Precision Center Crosshair during Pin Adjust Mode */}
        {mapClickMode === 'pin_start' && (
          <div
            aria-hidden="true"
            data-testid="pin-start-crosshair"
            className="pointer-events-none absolute z-30 top-[calc(50%-68px)] md:top-1/2 left-1/2 md:left-[calc(50%+198px)] -translate-x-1/2 -translate-y-1/2 flex items-center justify-center"
          >
            <div className="w-11 h-11 rounded-full bg-white/80 backdrop-blur-[2px] border-2 border-slate-900 shadow-lg flex items-center justify-center">
              <Crosshair className="w-5 h-5 text-sky-600" />
            </div>
          </div>
        )}

        {/* Off-Screen User Location Chip (clean, unobtrusive, never overlaps Stop card or full mobile sheet) */}
        {offScreenLocationInfo &&
          locationFix &&
          mapClickMode === 'none' &&
          !selectedStop &&
          !selectedReport && (
            <div
              role="status"
              data-testid="offscreen-location-chip"
              className={`${
                mobileSheetSnap === 'full' || isWalkMode ? 'hidden md:flex' : 'flex'
              } absolute z-30 top-16 md:top-[68px] left-1/2 md:left-[calc(50%+198px)] -translate-x-1/2 max-w-[calc(100%-1.5rem)] items-center gap-2 px-3 py-1.5 rounded-full bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-md text-xs text-slate-800`}
            >
              <span className="inline-flex items-center gap-1.5 font-medium truncate">
                <Navigation
                  className={`w-3.5 h-3.5 shrink-0 ${
                    locationFix.source === 'manual'
                      ? 'text-slate-800'
                      : locationFix.tier === 'coarse'
                        ? 'text-amber-600'
                        : 'text-sky-600'
                  }`}
                  style={{ transform: `rotate(${offScreenLocationInfo.bearingDeg}deg)` }}
                  aria-hidden="true"
                />
                <span className="font-mono-nums font-semibold text-slate-900 truncate">
                  {formatDistance(offScreenLocationInfo.distanceMeters)}{' '}
                  {offScreenLocationInfo.cardinal}
                </span>
              </span>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <button
                type="button"
                data-testid="offscreen-jump-me-btn"
                onClick={handleRecenterUser}
                className="font-semibold text-sky-700 hover:text-sky-950 whitespace-nowrap shrink-0"
              >
                Center
              </button>
              {offScreenLocationInfo.distanceMeters >= 1000 && (
                <button
                  type="button"
                  data-testid="offscreen-move-start-btn"
                  onClick={handleMoveStartNearFirstStop}
                  className="hidden sm:inline-flex px-2 py-0.5 rounded-full bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-semibold whitespace-nowrap shrink-0 transition-colors"
                >
                  Start here
                </button>
              )}
            </div>
          )}

        {/* Full-Viewport Map (Google Maps when configured, or 100% Free Leaflet + OpenStreetMap) */}
        <main className={`w-full h-full ${mapClickMode !== 'none' ? 'cursor-crosshair' : ''}`}>
          {useGoogleMap ? (
            <GoogleMapView
              mapId="DEMO_MAP_ID"
              defaultCenter={initialCenterRef.current}
              defaultZoom={initialZoomRef.current}
              onIdle={handleMapIdle}
              onClick={handleMapClick}
              gestureHandling="greedy"
              disableDefaultUI
              clickableIcons={true}
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              style={{ width: '100%', height: '100%' }}
            >
              <MapCameraController
                apiRef={cameraApiRef}
                liveCenterRef={liveCenterRef}
                mobileSheetSnapRef={mobileSheetSnapRef}
                onUserDragStart={() => {
                  if (followModeRef.current === 'follow') {
                    setFollowMode('free');
                  }
                }}
                onViewportChange={(bounds, visualCenter) => {
                  setVisibleBounds(bounds);
                  setViewportVisualCenter(visualCenter);
                }}
              />

              {/* Flagged Street Condition Zones */}
              <PathReportsLayer
                reports={reports}
                visible={showReportsOnMap}
                selectedReportId={selectedReportId}
                onSelectReport={handleSelectReportMarker}
              />

              {/* Compact On-Map InfoWindow when tapping a flagged zone */}
              {selectedReport && (
                <InfoWindow
                  position={{ lat: selectedReport.latitude, lng: selectedReport.longitude }}
                  pixelOffset={[0, -18]}
                  onCloseClick={() => setSelectedReportId(null)}
                >
                  <div
                    data-testid="report-map-popover"
                    className="p-1 min-w-[190px] max-w-[230px] space-y-2 text-xs text-slate-800"
                  >
                    <div>
                      <div className="font-display font-bold text-slate-900">
                        {PATH_REPORT_CATEGORIES[selectedReport.category].label}
                      </div>
                      <div className="text-[11px] font-mono-nums text-slate-500">
                        {formatReportAge(selectedReport.updatedAt)} ·{' '}
                        {computeReportConfidence(selectedReport)}% conf.
                      </div>
                      {selectedReport.note && (
                        <p className="mt-1 text-[11px] text-slate-600 leading-snug">
                          {selectedReport.note}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 pt-1 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => handleVerifyReport(selectedReport.id, 'confirm')}
                        className="h-7 px-2 rounded-lg bg-slate-100 hover:bg-teal-50 hover:text-teal-800 text-[11px] font-medium inline-flex items-center gap-1"
                      >
                        <ThumbsUp className="w-3 h-3" aria-hidden="true" />
                        {selectedReport.confirmations}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          handleVerifyReport(selectedReport.id, 'cleared');
                          setSelectedReportId(null);
                        }}
                        className="h-7 px-2 rounded-lg bg-slate-100 hover:bg-emerald-50 hover:text-emerald-800 text-[11px] font-medium inline-flex items-center gap-1"
                      >
                        <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                        Cleared
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteReport(selectedReport.id)}
                        aria-label="Remove street note"
                        className="h-7 w-7 ml-auto rounded-lg text-slate-400 hover:text-rose-700 hover:bg-rose-50 inline-flex items-center justify-center"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </InfoWindow>
              )}

              {/* Preview Marker inside Google Maps view */}
              {previewPlace && !stops.some((s) => s.id === previewPlace.id) && (
                <AdvancedMarkerWithRef
                  key={`preview-${previewPlace.id}`}
                  stopId={`preview-${previewPlace.id}`}
                  onRegisterMarker={handleRegisterMarker}
                  position={{ lat: previewPlace.latitude, lng: previewPlace.longitude }}
                  zIndex={Z_INDEX_SELECTED}
                  title={previewPlace.name}
                  collisionBehavior={CollisionBehavior.REQUIRED}
                  onMarkerClick={(marker) => void handleSelectStop(previewPlace, marker)}
                >
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border-2 border-white bg-slate-900 text-white shadow-md text-[11px] font-semibold max-w-[170px] cursor-pointer">
                    <span className="w-4 h-4 rounded-full bg-teal-400 text-slate-950 flex items-center justify-center font-bold shrink-0">
                      ★
                    </span>
                    <span className="truncate">{previewPlace.name}</span>
                  </div>
                </AdvancedMarkerWithRef>
              )}

              {/* Nearby Exploration Pins */}
              {shouldShowNearbyPinsOnMap &&
                nearbyPlaces.slice(0, 16).map((place) => {
                  if (stops.some((s) => s.name.toLowerCase() === place.name.toLowerCase())) {
                    return null;
                  }
                  const isSelected = selectedStop?.id === place.id;
                  return (
                    <AdvancedMarkerWithRef
                      key={`nearby-${place.id}`}
                      stopId={`nearby-${place.id}`}
                      onRegisterMarker={handleRegisterMarker}
                      position={{ lat: place.latitude, lng: place.longitude }}
                      zIndex={isSelected ? Z_INDEX_SELECTED : 240}
                      title={`${place.name} (click to view or add to route)`}
                      collisionBehavior={CollisionBehavior.OPTIONAL_AND_HIDES_LOWER_PRIORITY}
                      onMarkerClick={(marker) => void handleSelectStop(place, marker)}
                    >
                      <div
                        className={`w-7 h-7 rounded-full border-2 shadow-md flex items-center justify-center text-xs font-bold cursor-pointer transition-transform ${
                          isSelected
                            ? 'bg-teal-700 border-white text-white scale-110'
                            : 'bg-white border-teal-700 text-teal-700 hover:scale-110'
                        }`}
                      >
                        +
                      </div>
                    </AdvancedMarkerWithRef>
                  );
                })}

              {/* Unrouted Pickable Candidate Markers */}
              {candidateOptions.map((opt, idx) => {
                const letter = String.fromCharCode(65 + idx);
                const isHovered = hoveredOptionId === opt.id;
                return (
                  <AdvancedMarkerWithRef
                    key={`opt-${opt.id}`}
                    stopId={`opt-${opt.id}`}
                    onRegisterMarker={handleRegisterMarker}
                    position={{ lat: opt.latitude, lng: opt.longitude }}
                    zIndex={isHovered ? Z_INDEX_SELECTED : 500 + idx}
                    title={`Select ${opt.name}`}
                    collisionBehavior={CollisionBehavior.REQUIRED}
                    onMarkerClick={() => handleInspectCandidateOption(opt)}
                    onMouseEnter={() => setHoveredOptionId(opt.id)}
                    onMouseLeave={() => setHoveredOptionId(null)}
                  >
                    <div
                      data-testid={`candidate-marker-${idx}`}
                      className={`flex items-center gap-1.5 pl-1.5 pr-2.5 py-1 rounded-full border-2 shadow-md transition-all cursor-pointer select-none ${
                        isHovered
                          ? 'bg-teal-700 border-white text-white scale-110'
                          : 'bg-white border-slate-800 text-slate-900 hover:border-teal-700 hover:scale-105'
                      }`}
                    >
                      <span
                        className={`w-5 h-5 rounded-full text-[11px] font-mono-nums font-bold flex items-center justify-center shrink-0 ${
                          isHovered ? 'bg-white text-teal-800' : 'bg-slate-900 text-white'
                        }`}
                      >
                        {letter}
                      </span>
                      <span className="text-[11px] font-semibold max-w-[120px] truncate">
                        {opt.name}
                      </span>
                    </div>
                  </AdvancedMarkerWithRef>
                );
              })}

              {/* Landmark Route Stop Markers */}
              {sortedStops.map(({ stop, originalIndex }, depthIdx) => {
                const isSelected = selectedStop?.id === stop.id;
                const isHovered = hoveredStopId === stop.id;
                const isSingleGoal = stops.length === 1;
                const zIndex = isSelected
                  ? Z_INDEX_SELECTED
                  : isHovered
                    ? Z_INDEX_HOVER
                    : depthIdx + 100;

                return (
                  <AdvancedMarkerWithRef
                    key={stop.id}
                    stopId={stop.id}
                    onRegisterMarker={handleRegisterMarker}
                    position={{ lat: stop.latitude, lng: stop.longitude }}
                    zIndex={zIndex}
                    title={stop.name}
                    collisionBehavior={CollisionBehavior.OPTIONAL_AND_HIDES_LOWER_PRIORITY}
                    onMarkerClick={(marker) => void handleSelectStop(stop, marker)}
                    onMouseEnter={() => setHoveredStopId(stop.id)}
                    onMouseLeave={() => setHoveredStopId(null)}
                  >
                    <div
                      data-testid={isSingleGoal ? 'single-goal-marker' : `tour-stop-marker-${originalIndex}`}
                      className={`group flex items-center gap-1.5 ${
                        isSingleGoal ? 'pl-1.5 pr-2.5 py-1' : 'px-2 py-1'
                      } rounded-full border-2 shadow-md transition-transform cursor-pointer ${
                        stop.visited
                          ? 'bg-slate-100 border-slate-400 text-slate-600 opacity-85'
                          : isSelected
                            ? 'bg-teal-700 border-white text-white scale-110'
                            : 'bg-white border-teal-700 text-slate-900 hover:scale-105'
                      }`}
                    >
                      <span
                        className={`w-5 h-5 rounded-full text-[11px] font-mono-nums font-bold flex items-center justify-center shrink-0 ${
                          stop.visited
                            ? 'bg-slate-400 text-white'
                            : isSelected
                              ? 'bg-white text-teal-800'
                              : 'bg-teal-700 text-white'
                        }`}
                      >
                        {isSingleGoal ? (
                          <MapPin className="w-3 h-3" aria-hidden="true" />
                        ) : (
                          originalIndex + 1
                        )}
                      </span>
                      {stop.photoUrl && !failedPhotoStopIds[stop.id] && (
                        <img
                          src={stop.photoUrl}
                          alt=""
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setFailedPhotoStopIds((prev) =>
                              prev[stop.id] ? prev : { ...prev, [stop.id]: true }
                            )
                          }
                          className="w-6 h-6 rounded-full object-cover shrink-0"
                        />
                      )}
                      {isSingleGoal && (
                        <span className="text-[11px] font-semibold max-w-[140px] truncate">
                          {stop.name}
                        </span>
                      )}
                    </div>
                  </AdvancedMarkerWithRef>
                );
              })}

              {selectedStop && selectedMarkerEl && (
                <InfoWindow
                  anchor={selectedMarkerEl}
                  pixelOffset={[0, -8]}
                  onCloseClick={() => {
                    setSelectedStop(null);
                    setSelectedMarkerEl(null);
                  }}
                >
                  <div className="text-xs font-display font-semibold text-slate-900 px-1">
                    {selectedStop.name}
                  </div>
                </InfoWindow>
              )}

              {/* Rock-Solid Always-Visible User Location Marker + Accuracy Ring */}
              <UserLocationLayer
                fix={locationFix}
                onClickMarker={handleRecenterUser}
                onDragManualPin={(nextPos) => setManualStartPin(nextPos.lat, nextPos.lng)}
              />

              {/* Double-Buffered Silent/Lively Google Routes API Layer */}
              <RouteLayer
                stops={stops}
                originLocation={userLocation}
                routeProfile={routeProfile}
                isRoundTrip={isRoundTrip}
                reports={reports}
                selectedAlternativeId={selectedAlternativeId}
                fitTrigger={fitTrigger}
                retryTrigger={routeRetryTrigger}
                mobileBottomPaddingPx={mobileBottomPaddingPx}
                onRouteSummary={handleRouteSummary}
                onSelectAlternative={(altId) => setSelectedAlternativeId(altId)}
                onRouteError={setRouteError}
                onRouteLoading={setIsRouting}
              />
            </GoogleMapView>
          ) : (
            <FreeMapCanvas
              initialCenter={initialCenterRef.current}
              initialZoom={initialZoomRef.current}
              apiRef={cameraApiRef}
              liveCenterRef={liveCenterRef}
              mobileSheetSnapRef={mobileSheetSnapRef}
              mapClickMode={mapClickMode}
              locationFix={locationFix}
              stops={stops}
              candidateOptions={candidateOptions}
              nearbyPlaces={nearbyPlaces}
              showNearbyPins={shouldShowNearbyPinsOnMap}
              previewPlace={previewPlace}
              selectedStopId={selectedStop?.id ?? null}
              hoveredOptionId={hoveredOptionId}
              reports={reports}
              showReportsOnMap={showReportsOnMap}
              selectedReportId={selectedReportId}
              routeProfile={routeProfile}
              isRoundTrip={isRoundTrip}
              selectedAlternativeId={selectedAlternativeId}
              fitTrigger={fitTrigger}
              retryTrigger={routeRetryTrigger}
              mobileBottomPaddingPx={mobileBottomPaddingPx}
              onUserDragStart={() => {
                if (followModeRef.current === 'follow') {
                  setFollowMode('free');
                }
              }}
              onIdle={handleMapIdle}
              onViewportChange={(bounds, visualCenter) => {
                setVisibleBounds(bounds);
                setViewportVisualCenter(visualCenter);
              }}
              onMapClick={(latLng) => {
                if (mapClickMode === 'none') {
                  if (selectedReportId) setSelectedReportId(null);
                  return;
                }
                if (mapClickMode === 'pin_start') {
                  setManualStartPin(latLng.lat, latLng.lng);
                } else if (mapClickMode === 'add_stop') {
                  handleAddStopAt(latLng.lat, latLng.lng);
                }
              }}
              onClickUserMarker={handleRecenterUser}
              onDragManualPin={(nextPos) => setManualStartPin(nextPos.lat, nextPos.lng)}
              onSelectStop={(stop) => void handleSelectStop(stop)}
              onSelectCandidateOption={(opt) => handleInspectCandidateOption(opt)}
              onSelectNearbyPlace={(place) => void handleSelectStop(place)}
              onSelectReport={handleSelectReportMarker}
              onVerifyReport={handleVerifyReport}
              onDeleteReport={handleDeleteReport}
              onCloseReport={() => setSelectedReportId(null)}
              onRouteSummary={handleRouteSummary}
              onSelectAlternative={(altId) => setSelectedAlternativeId(altId)}
              onRouteError={setRouteError}
              onRouteLoading={setIsRouting}
            />
          )}
        </main>

        {/* Mobile Floating Map Utility Buttons (grouped in thumb reach above the bottom sheet) */}
        {mobileSheetSnap !== 'full' && !selectedStop && (
          <div
            className={`md:hidden flex flex-col gap-2 absolute z-20 right-3 transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
              mobileSheetSnap === 'half' ? 'bottom-[calc(50dvh+12px)]' : 'bottom-[200px]'
            }`}
          >
            {stops.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setFollowMode('free');
                  setFitTrigger((n) => n + 1);
                }}
                aria-label="Fit full route on map"
                className="w-11 h-11 rounded-2xl bg-white/95 backdrop-blur-md border border-slate-200/90 shadow-md text-teal-700 inline-flex items-center justify-center active:scale-95 transition-transform"
              >
                <Maximize2 className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setMobileSheetSnap('peek');
                setMapClickMode((m) => (m === 'pin_start' ? 'none' : 'pin_start'));
              }}
              aria-label="Adjust my location pin on map"
              aria-pressed={mapClickMode === 'pin_start'}
              className={`w-11 h-11 rounded-2xl border shadow-md inline-flex items-center justify-center active:scale-95 transition-all ${
                mapClickMode === 'pin_start'
                  ? 'bg-slate-900 border-slate-900 text-sky-400'
                  : 'bg-white/95 backdrop-blur-md border-slate-200/90 text-slate-700'
              }`}
            >
              <MapPin className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="mobile-live-gps-btn"
              onClick={handlePrimaryLocationAction}
              disabled={isLocating}
              aria-label={userLocation ? 'Center or refresh your location' : 'Use my location'}
              className={`w-11 h-11 rounded-2xl border shadow-md inline-flex items-center justify-center active:scale-95 transition-all ${
                followMode === 'follow' && isTrackingLocation
                  ? 'bg-sky-600 border-sky-700 text-white'
                  : locationFix?.tier === 'coarse' && locationFix.source === 'gps'
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : isTrackingLocation || locationFix?.source === 'manual'
                      ? 'bg-white/95 backdrop-blur-md text-sky-600 border-slate-200/90'
                      : 'bg-white/95 backdrop-blur-md text-slate-700 border-slate-200/90'
              } disabled:opacity-60`}
            >
              <LocateFixed
                className={`w-4 h-4 ${isLocating || isRefiningGps ? 'animate-spin text-sky-600' : ''}`}
                aria-hidden="true"
              />
            </button>
          </div>
        )}

        {/* Minimal Desktop Map Controls (Bottom-Right) */}
        <div className="hidden md:flex items-center gap-2 absolute z-20 bottom-7 right-4">
          <button
            type="button"
            data-testid="live-gps-btn"
            onClick={handlePrimaryLocationAction}
            disabled={isLocating}
            aria-label={
              isTrackingLocation
                ? 'Center or refresh live location'
                : 'Use my current location'
            }
            title={
              isTrackingLocation
                ? 'Center on your location (click again to refresh GPS)'
                : 'Use my current GPS location'
            }
            className={`h-10 px-3.5 rounded-2xl border shadow-md text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
              followMode === 'follow' && isTrackingLocation
                ? 'bg-sky-600 border-sky-700 text-white hover:bg-sky-700'
                : isTrackingLocation && locationFix?.tier === 'coarse'
                  ? 'bg-amber-50 border-amber-200 text-amber-900 hover:bg-amber-100'
                  : 'bg-white/95 backdrop-blur-md border-slate-200/90 hover:bg-slate-50 text-slate-800'
            } disabled:opacity-60`}
          >
            <LocateFixed
              className={`w-4 h-4 ${
                isLocating
                  ? 'animate-spin'
                  : followMode === 'follow' && isTrackingLocation
                    ? 'text-white'
                    : isTrackingLocation && locationFix?.tier === 'coarse'
                      ? 'text-amber-600'
                      : 'text-sky-600'
              }`}
              aria-hidden="true"
            />
            {isLocating ? 'Locating...' : 'My location'}
          </button>

          <button
            type="button"
            data-testid="pin-start-btn"
            onClick={() =>
              setMapClickMode((m) => (m === 'pin_start' ? 'none' : 'pin_start'))
            }
            aria-pressed={mapClickMode === 'pin_start'}
            aria-label="Adjust location pin on map"
            title="Manually place or adjust your starting pin"
            className={`h-10 w-10 rounded-2xl border shadow-md inline-flex items-center justify-center transition-colors shrink-0 ${
              mapClickMode === 'pin_start'
                ? 'bg-slate-900 border-slate-900 text-sky-400'
                : 'bg-white/95 backdrop-blur-md border-slate-200/90 hover:bg-slate-50 text-slate-700'
            }`}
          >
            <MapPin className="w-4 h-4" aria-hidden="true" />
          </button>

          {stops.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setFollowMode('free');
                setFitTrigger((n) => n + 1);
              }}
              aria-label="Fit full route in view"
              title="Fit full route in view"
              className="h-10 px-3.5 rounded-2xl bg-white/95 backdrop-blur-md border border-slate-200/90 shadow-md hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              <Maximize2 className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
              Fit route
            </button>
          )}
        </div>

        {/* Desktop Floating Active Route Pill (instant distance, walk time, Steps, Start Walk) */}
        {!isWalkMode && stops.length > 0 && !selectedStop && mapClickMode === 'none' && (
          <div className="hidden md:flex pointer-events-none absolute z-20 left-[calc(50%+198px)] -translate-x-1/2 bottom-5 justify-center">
            <div className="pointer-events-auto flex items-center gap-2.5 px-3.5 py-2 rounded-2xl bg-slate-900/92 backdrop-blur-md text-white shadow-xl border border-white/10">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-2.5 h-2.5 rounded-full bg-teal-400 shrink-0" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="text-xs font-display font-bold truncate max-w-[190px]">
                    {stops.length === 1 ? stops[0].name : tourTheme || `${stops.length}-stop walk`}
                  </div>
                  <div className="text-[11px] font-mono-nums text-slate-300 truncate">
                    {isRouting
                      ? 'Calculating walking route...'
                      : routeSummary
                        ? `${formatDistance(routeSummary.distanceMeters)} · ${formatDuration(routeSummary.durationMillis)}`
                        : typeof stops[0]?.legDistanceMeters === 'number'
                          ? `${formatDistance(stops[0].legDistanceMeters)} · ~${stops[0].walkingMinutesFromPrev ?? 1} min walk`
                          : `${stops.length} ${stops.length === 1 ? 'destination' : 'stops'}`}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSubView('main');
                  setActiveTab('route');
                  setIsDesktopSidebarCollapsed(false);
                }}
                className="h-8 px-2.5 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-semibold whitespace-nowrap transition-colors"
              >
                Steps
              </button>
              <button
                type="button"
                onClick={() => setIsWalkMode(true)}
                className="h-8 px-3 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-bold whitespace-nowrap inline-flex items-center gap-1 transition-colors"
              >
                <Navigation className="w-3.5 h-3.5" aria-hidden="true" />
                Start Walk
              </button>
            </div>
          </div>
        )}

        {/* Active Live Walk Mode Guidance Strip */}
        {isWalkMode && walkProgress && !selectedStop && mapClickMode === 'none' && (
          <div className="pointer-events-none absolute z-20 left-3 right-3 sm:left-1/2 sm:right-auto md:left-[calc(50%+198px)] sm:-translate-x-1/2 top-16 md:top-auto md:bottom-[76px] xl:bottom-7 flex justify-center">
            <div className="pointer-events-auto w-full sm:w-[390px] md:w-[420px]">
              <WalkModeBanner
                nextStop={walkProgress.nextStop}
                nextStopIndex={walkProgress.nextIdx}
                totalStops={stops.length}
                completedCount={walkProgress.completedCount}
                distanceMeters={walkProgress.distMeters}
                pace={preferences.pace}
                nextStepInstruction={walkProgress.nextStepInstruction}
                nextStepDistanceMeters={walkProgress.nextStepDistanceMeters}
                autoNarrate={autoNarrateNearby}
                isPlayingAudio={isPlayingAudio}
                onToggleAutoNarrate={() => setAutoNarrateNearby((v) => !v)}
                onHearStory={(stop) => void handleSelectStop(stop)}
                onMarkArrived={(stopId) => {
                  handleToggleVisited(stopId);
                  const remaining = stops.filter((s) => s.id !== stopId && !s.visited);
                  if (remaining.length === 0) {
                    setIsWalkMode(false);
                    speakText(
                      `You've completed your ${tourTheme || 'walking'} journey! Hope you enjoyed exploring ${currentArea}.`
                    );
                  } else {
                    cameraApiRef.current?.centerOn(
                      { lat: remaining[0].latitude, lng: remaining[0].longitude },
                      16,
                      true
                    );
                  }
                }}
                onFocusStop={(stop) =>
                  cameraApiRef.current?.centerOn(
                    { lat: stop.latitude, lng: stop.longitude },
                    16,
                    true
                  )
                }
                onStopWalk={() => setIsWalkMode(false)}
              />
            </div>
          </div>
        )}

        {/* Selected Landmark Floating Detail Card (works for both route stops and previewed nearby/search places!) */}
        {selectedStop && (
          <div className="absolute z-30 top-16 md:top-[72px] xl:top-4 right-3 left-3 sm:left-auto sm:right-4 max-h-[calc(100%-14rem)] md:max-h-[calc(100%-5.5rem)] xl:max-h-[calc(100%-2rem)] overflow-y-auto wayfarer-scroll rounded-2xl">
            <LandmarkDetailCard
              key={selectedStop.id}
              stop={selectedStop}
              stopIndex={Math.max(0, selectedStopIndex)}
              totalStops={stops.length}
              isInRoute={selectedStopIndex >= 0}
              distanceFromUserMeters={selectedStopDistance.meters}
              walkMinutesFromUser={selectedStopDistance.mins}
              storyText={stopStory}
              storyVerified={stopStoryMeta?.verified}
              storySourceLabel={stopStoryMeta?.sourceLabel}
              storySourceUrl={stopStoryMeta?.sourceUrl}
              isLoadingStory={isLoadingStory}
              isSwapping={swappingStopId === selectedStop.id}
              onPlayStory={(text) => speakText(text)}
              onAddToRoute={handleAddPlaceToMainRoute}
              onSetAsDestination={handleSetPlaceAsDestination}
              onToggleVisited={handleToggleVisited}
              onSwapStop={(stop) => void handleSwapStop(stop)}
              onFlagArea={handleFlagStopArea}
              onPrevStop={
                selectedStopIndex > 0
                  ? () => void handleSelectStop(stops[selectedStopIndex - 1])
                  : undefined
              }
              onNextStop={
                selectedStopIndex >= 0 && selectedStopIndex < stops.length - 1
                  ? () => void handleSelectStop(stops[selectedStopIndex + 1])
                  : undefined
              }
              onRemoveStop={handleRemoveStop}
              onClose={() => {
                setSelectedStop(null);
                setSelectedMarkerEl(null);
                setPreviewPlace(null);
              }}
            />
          </div>
        )}

        {/* Wayfarer Companion (Desktop Sidebar + Mobile 3-Detent Draggable Sheet) */}
        {(!isDesktopSidebarCollapsed || (typeof window !== 'undefined' && window.innerWidth < 768)) && (
          <TourSidebar
            subView={subView}
            onChangeSubView={setSubView}
            activeTab={activeTab}
            onChangeActiveTab={setActiveTab}
            mobileSheetSnap={mobileSheetSnap}
            onChangeMobileSheetSnap={setMobileSheetSnap}
            currentArea={currentArea}
            hasActiveLocation={hasActiveLocation}
            onClearManualPin={handleClearManualPin}
            stops={stops}
            candidateOptions={candidateOptions}
            hoveredOptionId={hoveredOptionId}
            onHoverOption={setHoveredOptionId}
            onSelectCandidateOption={handleSelectCandidateOption}
            onInspectCandidateOption={handleInspectCandidateOption}
            onAddAllCandidateOptions={handleAddAllCandidateOptions}
            onShowAlternativeOptions={handleShowAlternativeOptions}
            onDismissCandidateOptions={handleDismissCandidateOptions}
            selectedStopId={selectedStop?.id ?? null}
            messages={messages}
            preferences={preferences}
            capabilities={capabilities}
            savedTours={savedTours}
            followUpSuggestions={followUpSuggestions}
            routeProfile={routeProfile}
            isRoundTrip={isRoundTrip}
            routeSummary={routeSummary}
            routeError={routeError}
            isRouting={isRouting}
            tourTheme={tourTheme}
            language={language}
            isBusy={isBusy}
            isPlayingAudio={isPlayingAudio}
            isMuted={isMuted}
            errorMessage={errorMessage}
            preferredAiProvider={preferredAiProvider}
            nearbyPlaces={nearbyPlaces}
            nearbyCategory={nearbyCategory}
            isLoadingNearby={isLoadingNearby}
            showNearbyPins={showNearbyPins}
            canSearchMovedArea={canSearchMovedArea}
            referenceCenter={biasCenter ?? userLocation}
            onChangeNearbyCategory={(cat) => {
              setNearbyCategory(cat);
              setNearbyRefreshNonce((n) => n + 1);
            }}
            onRefreshNearby={() => setNearbyRefreshNonce((n) => n + 1)}
            onToggleShowNearbyPins={() => setShowNearbyPins((v) => !v)}
            onAddPlaceToMainRoute={handleAddPlaceToMainRoute}
            onFocusNearbyPlace={(place) => void handleSelectStop(place)}
            onToggleDesktopCollapse={() => setIsDesktopSidebarCollapsed((v) => !v)}
            locationFix={locationFix}
            isPickingStartPin={mapClickMode === 'pin_start'}
            isAddingStopOnMap={mapClickMode === 'add_stop'}
            isLocating={isLocating}
            isRefiningGps={isRefiningGps}
            locationError={locationError}
            justSavedLabel={justSavedLabel}
            activeReportsCount={activeReportsCount}
            showReportsOnMap={showReportsOnMap}
            onToggleShowReportsOnMap={() => setShowReportsOnMap((v) => !v)}
            onRequestLocation={() =>
              startLiveLocation(true, { releaseManualPin: true, forceAccept: true })
            }
            onRefreshLocation={refreshLiveGps}
            onMoveStartNearFirstStop={handleMoveStartNearFirstStop}
            onTogglePickStartPin={() => {
              setMobileSheetSnap('peek');
              setMapClickMode((m) => (m === 'pin_start' ? 'none' : 'pin_start'));
            }}
            onToggleAddStopOnMap={() => {
              setMobileSheetSnap('peek');
              setMapClickMode((m) => (m === 'add_stop' ? 'none' : 'add_stop'));
            }}
            onRecenterUser={handleRecenterUser}
            onDismissLocationError={() => setLocationError(null)}
            onChangeRouteProfile={(next) => {
              setRouteProfile(next);
              setSelectedAlternativeId(null);
              setPreferences((prev) => ({ ...prev, routeProfile: next }));
            }}
            onToggleRoundTrip={() => {
              setIsRoundTrip((v) => !v);
              setSelectedAlternativeId(null);
            }}
            onSelectAlternative={(altId) => setSelectedAlternativeId(altId)}
            onOptimizeOrder={handleOptimizeOrder}
            onRetryRoute={() => setRouteRetryTrigger((n) => n + 1)}
            onQuickFlagRoute={handleQuickFlagRoute}
            isWalkMode={isWalkMode}
            swappingStopId={swappingStopId}
            onToggleWalkMode={() => {
              setIsWalkMode((prev) => {
                const next = !prev;
                if (next) {
                  setSelectedStop(null);
                  setSelectedMarkerEl(null);
                  if (typeof window !== 'undefined' && window.innerWidth < 768) {
                    setMobileSheetSnap('peek');
                  }
                  if (userLocation) {
                    setFollowMode('follow');
                    cameraApiRef.current?.centerOn(userLocation, 16, true);
                  } else {
                    setFitTrigger((n) => n + 1);
                  }
                }
                return next;
              });
            }}
            onPlanStartEndJourney={handlePlanStartEndJourney}
            onSwapStop={(stop) => void handleSwapStop(stop)}
            onSelectStop={(stop) => void handleSelectStop(stop)}
            onToggleVisited={handleToggleVisited}
            onMoveStop={handleMoveStop}
            onRemoveStop={handleRemoveStop}
            onReplayLastSpeech={(text) => speakText(text)}
            onStopSpeech={() => {
              stopActiveSpeech();
              setIsPlayingAudio(false);
            }}
            onToggleMute={() => {
              if (!isMuted) stopActiveSpeech();
              setIsMuted((m) => !m);
            }}
            onResetTour={() => void handleResetTour()}
            onSubmitPrompt={(text, meta) => void handleSubmitPrompt(text, meta)}
            onUndoRemoveStop={handleUndoRemoveStop}
            onSubmitWrongResultFeedback={handleSubmitWrongResultFeedback}
            onChangePreferences={(next) => {
              setPreferences(next);
              if (next.routeProfile && next.routeProfile !== routeProfile) {
                setRouteProfile(next.routeProfile);
                setSelectedAlternativeId(null);
              }
            }}
            onChangeAiProvider={(provider) => {
              userSelectedAiProviderRef.current = true;
              setPreferredAiProvider(provider);
            }}
            onApplyAndPlanWithPreferences={handleApplyAndPlanWithPreferences}
            onPreviewVoice={handlePreviewVoice}
            onSaveCurrentTour={handleSaveCurrentTour}
            onLoadTour={handleLoadTour}
            onToggleFavoriteTour={handleToggleFavoriteTour}
            onRenameSavedTour={handleRenameSavedTour}
            onDeleteSavedTour={handleDeleteSavedTour}
          />
        )}
    </div>
  );

  if (useGoogleMap) {
    return (
      <APIProvider apiKey={mapsApiKey} libraries={['places', 'routes', 'marker']}>
        {mapWorkspaceBody}
      </APIProvider>
    );
  }

  return mapWorkspaceBody;
}
