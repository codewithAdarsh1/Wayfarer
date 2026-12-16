import { useEffect, useRef } from 'react';
import { useMap, useMapsLibrary } from '@vis.gl/react-google-maps';
import type {
  LandmarkStop,
  LatLngLiteral,
  PathQualityReport,
  RouteAlternativeSummary,
  RouteLegInfo,
  RouteProfile,
  RouteStepInfo,
  RouteSummaryInfo,
} from '../shared/types';
import {
  haversineDistanceMeters,
  isQuotaExceededPayload,
  quantizeRouteOrigin,
  shouldIncludeOriginInRoute,
} from '../shared/tourLogic';
import {
  evaluateRouteQuality,
  generateCorridorDetourWaypoints,
  generateHazardBypassWaypoints,
  getPolylineMidpoint,
  isHazardCategory,
  isReportActive,
  PATH_REPORT_CATEGORIES,
  ROUTE_PROFILE_META,
} from '../shared/routeQuality';
import { fetchOpenWalkRoutes } from '../utils/clientApi';

type RouteLayerProps = {
  stops: LandmarkStop[];
  originLocation?: LatLngLiteral | null;
  routeProfile: RouteProfile;
  isRoundTrip: boolean;
  reports: PathQualityReport[];
  selectedAlternativeId?: string | null;
  fitTrigger?: number;
  retryTrigger?: number;
  mobileBottomPaddingPx?: number;
  onRouteSummary: (summary: RouteSummaryInfo | null) => void;
  onSelectAlternative?: (alternativeId: string) => void;
  onRouteError?: (message: string | null) => void;
  onRouteLoading?: (loading: boolean) => void;
};

type CachedCandidate = {
  id: string;
  label: string;
  description?: string;
  isDetour: boolean;
  route?: google.maps.routes.Route;
  path: LatLngLiteral[];
  legs: RouteLegInfo[];
  distanceMeters: number;
  durationMillis: number;
  viewport: google.maps.LatLngBounds | null;
};

function computeBoundsFromPath(path: LatLngLiteral[]): google.maps.LatLngBounds | null {
  if (path.length === 0 || typeof google === 'undefined' || !google.maps?.LatLngBounds) {
    return null;
  }
  const bounds = new google.maps.LatLngBounds();
  for (const pt of path) {
    bounds.extend(pt);
  }
  return bounds.isEmpty() ? null : bounds;
}

function serializeStopsKey(stops: LandmarkStop[]): string {
  return stops.map((s) => `${s.latitude.toFixed(5)},${s.longitude.toFixed(5)}`).join('|');
}

function serializeReportsKey(reports: PathQualityReport[]): string {
  return reports
    .filter((r) => isReportActive(r))
    .slice(0, 30)
    .map(
      (r) =>
        `${r.id}:${r.category}:${r.severity}:${r.radiusMeters}:${r.confirmations}:${r.clearedVotes}`
    )
    .join('|');
}

export function getResponsiveMapPadding(mobileBottomPx = 220) {
  const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 768;
  return isDesktop
    ? { top: 108, right: 64, bottom: 96, left: 436 }
    : { top: 84, right: 24, bottom: Math.max(120, Math.min(460, mobileBottomPx)), left: 24 };
}

function extractPathLiterals(route: google.maps.routes.Route): LatLngLiteral[] {
  const rawPath = route.path ?? [];
  const out: LatLngLiteral[] = [];
  for (const pt of rawPath) {
    const lat = typeof pt.lat === 'number' ? pt.lat : Number((pt as unknown as { lat: () => number }).lat?.());
    const lng = typeof pt.lng === 'number' ? pt.lng : Number((pt as unknown as { lng: () => number }).lng?.());
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      out.push({ lat, lng });
    }
  }
  return out;
}

function extractLegs(
  route: google.maps.routes.Route,
  reports: PathQualityReport[]
): RouteLegInfo[] {
  const activeHazards = reports.filter((r) => isReportActive(r) && isHazardCategory(r.category));
  return (route.legs ?? []).map((leg) => {
    const steps: RouteStepInfo[] = (leg.steps ?? []).map((step) => {
      const instruction = step.instructions?.trim() || 'Continue along path';
      let cautionLabel: string | undefined;

      // Check step start point proximity to active reported hazards
      const startLoc = step.startLocation;
      if (startLoc && activeHazards.length > 0) {
        const sLat = typeof startLoc.lat === 'number' ? startLoc.lat : 0;
        const sLng = typeof startLoc.lng === 'number' ? startLoc.lng : 0;
        for (const h of activeHazards) {
          const dLat = (h.latitude - sLat) * 111_320;
          const dLng = (h.longitude - sLng) * 111_320 * Math.cos((sLat * Math.PI) / 180);
          if (Math.hypot(dLat, dLng) <= h.radiusMeters * 1.15) {
            cautionLabel = PATH_REPORT_CATEGORIES[h.category].shortLabel;
            break;
          }
        }
      }

      return {
        instruction,
        distanceMeters: step.distanceMeters ?? 0,
        durationMillis: step.staticDurationMillis ?? 0,
        maneuver: step.maneuver ?? undefined,
        cautionLabel,
      };
    });

    return {
      distanceMeters: leg.distanceMeters ?? 0,
      durationMillis: leg.durationMillis ?? leg.staticDurationMillis ?? 0,
      steps,
    };
  });
}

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

/**
 * Stable, double-buffered Google Maps Routes API layer with:
 * - Zero polyline flicker during reroutes (keeps previous lines dimmed until swap)
 * - No unwanted camera steals on live GPS drift (only fits on new stop sets or explicit Fit Route)
 * - Alternative routes + real perpendicular `via: true` silent/hazard-bypass detour computation
 * - Clickable alternative polylines directly on the map
 * - Rate-limit / 4xx latching (no runaway auto-retries) + explicit manual retry trigger
 */
export function RouteLayer({
  stops,
  originLocation,
  routeProfile,
  isRoundTrip,
  reports,
  selectedAlternativeId,
  fitTrigger = 0,
  retryTrigger = 0,
  mobileBottomPaddingPx = 220,
  onRouteSummary,
  onSelectAlternative,
  onRouteError,
  onRouteLoading,
}: RouteLayerProps) {
  const map = useMap();
  const routesLib = useMapsLibrary('routes');

  const polylinesRef = useRef<google.maps.Polyline[]>([]);
  const listenersRef = useRef<google.maps.MapsEventListener[]>([]);
  const candidatesRef = useRef<CachedCandidate[]>([]);
  const lastViewportRef = useRef<google.maps.LatLngBounds | null>(null);
  const lastFetchedKeyRef = useRef<string | null>(null);
  const lastFittedStopsKeyRef = useRef<string>('');
  const inFlightRef = useRef<{ key: string; promise: Promise<CachedCandidate[]> } | null>(null);
  const activeCandidateIdRef = useRef<string | null>(null);
  const quotaTrippedRef = useRef(false);

  useEffect(() => {
    const onQuota = () => {
      quotaTrippedRef.current = true;
    };
    window.addEventListener('gmp-quota-exceeded', onQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuota);
  }, []);

  const stopsRef = useRef(stops);
  const originRef = useRef(originLocation);
  const reportsRef = useRef(reports);
  const profileRef = useRef(routeProfile);
  const roundTripRef = useRef(isRoundTrip);
  const onSummaryRef = useRef(onRouteSummary);
  const onSelectAltRef = useRef(onSelectAlternative);
  const onErrorRef = useRef(onRouteError);
  const onLoadingRef = useRef(onRouteLoading);
  const mobileBottomPadRef = useRef(mobileBottomPaddingPx);

  useEffect(() => {
    stopsRef.current = stops;
    originRef.current = originLocation;
    reportsRef.current = reports;
    profileRef.current = routeProfile;
    roundTripRef.current = isRoundTrip;
    onSummaryRef.current = onRouteSummary;
    onSelectAltRef.current = onSelectAlternative;
    onErrorRef.current = onRouteError;
    onLoadingRef.current = onRouteLoading;
    mobileBottomPadRef.current = mobileBottomPaddingPx;
  });

  const clearPolylines = () => {
    listenersRef.current.forEach((l) => l.remove());
    listenersRef.current = [];
    polylinesRef.current.forEach((p) => p.setMap(null));
    polylinesRef.current = [];
  };

  const renderScoredCandidates = (
    candidates: CachedCandidate[],
    profile: RouteProfile,
    activeReports: PathQualityReport[],
    useLiveOrigin: boolean,
    roundTrip: boolean,
    forcedAltId: string | null | undefined,
    shouldFitCamera: boolean
  ) => {
    if (!map || candidates.length === 0) {
      clearPolylines();
      onSummaryRef.current(null);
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

    // Rank candidates according to active profile
    scored.sort((a, b) => {
      if (profile === 'fastest') {
        return a.cand.durationMillis - b.cand.durationMillis;
      }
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

    // Label routes meaningfully for the user
    const alternatives: RouteAlternativeSummary[] = scored.map((entry, idx) => {
      let friendlyLabel = entry.cand.label;
      if (idx === 0) {
        if (profile === 'quiet' && entry.quality.hazardHits.length === 0 && scored.length > 1) {
          friendlyLabel = entry.cand.isDetour ? 'Silent detour' : 'Quietest route';
        } else if (profile === 'lively') {
          friendlyLabel = 'Lively main street';
        } else if (profile === 'accessible') {
          friendlyLabel = 'Most accessible';
        } else if (profile === 'scenic') {
          friendlyLabel = entry.cand.isDetour ? 'Scenic detour' : 'Best scenic';
        } else if (profile === 'fastest') {
          friendlyLabel = 'Fastest direct';
        } else if (entry.cand.isDetour && entry.quality.hazardHits.length === 0) {
          friendlyLabel = 'Clear bypass';
        } else {
          friendlyLabel = 'Recommended';
        }
      } else if (entry.cand.isDetour) {
        friendlyLabel = `Alternate detour`;
      } else {
        friendlyLabel = entry.cand.description
          ? `Via ${entry.cand.description.slice(0, 22)}`
          : `Alternate ${idx}`;
      }

      return {
        id: entry.cand.id,
        label: friendlyLabel,
        description: entry.cand.description,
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

    // Build new polylines first, then atomically swap out old ones (zero flicker!)
    const nextPolylines: google.maps.Polyline[] = [];
    const nextListeners: google.maps.MapsEventListener[] = [];
    const profileColor = ROUTE_PROFILE_META[profile].strokeColor;

    // Draw inactive alternatives first (dashed, clickable)
    for (const entry of scored) {
      if (entry.cand.id === chosen.cand.id) continue;
      const altPoly = new google.maps.Polyline({
        path: entry.cand.path,
        map,
        clickable: true,
        strokeColor: '#64748B',
        strokeOpacity: 0,
        strokeWeight: 4,
        zIndex: 40,
        icons: [
          {
            icon: {
              path: 'M 0,-1 0,1',
              strokeOpacity: 0.65,
              strokeColor: '#475569',
              scale: 3,
            },
            offset: '0',
            repeat: '12px',
          },
        ],
      });
      const clickListener = altPoly.addListener('click', () => {
        onSelectAltRef.current?.(entry.cand.id);
      });
      nextPolylines.push(altPoly);
      nextListeners.push(clickListener);
    }

    // Crisp outer casing for active route (high contrast over any map tile)
    const casingPoly = new google.maps.Polyline({
      path: chosen.cand.path,
      map,
      clickable: false,
      strokeColor: '#FFFFFF',
      strokeOpacity: 0.9,
      strokeWeight: 9,
      zIndex: 55,
    });
    nextPolylines.push(casingPoly);

    // Primary active route stroke
    const mainPoly = new google.maps.Polyline({
      path: chosen.cand.path,
      map,
      clickable: false,
      strokeColor:
        chosen.quality.hazardHits.some((h) => h.category === 'construction')
          ? '#DC2626'
          : profileColor,
      strokeOpacity: 0.96,
      strokeWeight: 5.5,
      zIndex: 60,
    });
    nextPolylines.push(mainPoly);

    // Swap out old polylines after new ones are attached
    clearPolylines();
    polylinesRef.current = nextPolylines;
    listenersRef.current = nextListeners;

    if (typeof google !== 'undefined' && google.maps?.LatLngBounds) {
      const bounds = new google.maps.LatLngBounds();
      if (chosen.cand.viewport) {
        bounds.union(chosen.cand.viewport);
      }
      stopsRef.current.forEach((s) => bounds.extend({ lat: s.latitude, lng: s.longitude }));
      // Always include user's origin in bounds when part of the route OR within 25m of Stop 1
      if (originRef.current && (useLiveOrigin || (stopsRef.current[0] && haversineDistanceMeters(originRef.current, { lat: stopsRef.current[0].latitude, lng: stopsRef.current[0].longitude }) <= 2500))) {
        bounds.extend(originRef.current);
      }
      if (!bounds.isEmpty()) {
        lastViewportRef.current = bounds;
        if (shouldFitCamera) {
          map.fitBounds(bounds, getResponsiveMapPadding(mobileBottomPadRef.current));
        }
      }
    } else if (chosen.cand.viewport) {
      lastViewportRef.current = chosen.cand.viewport;
      if (shouldFitCamera) {
        map.fitBounds(chosen.cand.viewport, getResponsiveMapPadding(mobileBottomPadRef.current));
      }
    }

    onSummaryRef.current({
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

  const stopsKey = serializeStopsKey(stops);
  const includeOrigin = shouldIncludeOriginInRoute(originLocation, stops, 40_000);
  const originKey = includeOrigin ? quantizeRouteOrigin(originLocation) : 'none';
  const reportsKey = serializeReportsKey(reports);
  const avoidIndoorKey = routeProfile === 'accessible' ? 'noindoor' : 'any';
  const wantsDetourSearch =
    routeProfile === 'quiet' ||
    routeProfile === 'lively' ||
    routeProfile === 'scenic' ||
    routeProfile === 'accessible';

  // Explicit "Fit Route" button handler
  useEffect(() => {
    if (!map || fitTrigger === 0) return;
    const pad = getResponsiveMapPadding(mobileBottomPadRef.current);
    if (lastViewportRef.current) {
      map.fitBounds(lastViewportRef.current, pad);
      return;
    }
    if (stopsRef.current.length > 0 && typeof google !== 'undefined') {
      const bounds = new google.maps.LatLngBounds();
      stopsRef.current.forEach((s) => bounds.extend({ lat: s.latitude, lng: s.longitude }));
      if (originRef.current && shouldIncludeOriginInRoute(originRef.current, stopsRef.current, 40_000)) {
        bounds.extend(originRef.current);
      }
      map.fitBounds(bounds, pad);
    }
  }, [fitTrigger, map]);

  // Fast client-side re-highlight when user clicks a different alternative route (0 API calls!)
  useEffect(() => {
    if (!map || candidatesRef.current.length === 0) return;
    if (selectedAlternativeId && selectedAlternativeId === activeCandidateIdRef.current) return;
    const useLiveOrigin = shouldIncludeOriginInRoute(originRef.current, stopsRef.current, 40_000);
    renderScoredCandidates(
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

  // Main Routes API compute effect (primitive dependencies only!)
  useEffect(() => {
    const list = stopsRef.current;
    const liveOrigin = originRef.current;
    const activeReports = reportsRef.current;
    const profile = profileRef.current;
    const roundTrip = roundTripRef.current;
    const useLiveOrigin = shouldIncludeOriginInRoute(liveOrigin, list, 40_000);

    if (list.length === 0 || (list.length === 1 && !useLiveOrigin)) {
      clearPolylines();
      candidatesRef.current = [];
      lastViewportRef.current = null;
      lastFetchedKeyRef.current = null;
      lastFittedStopsKeyRef.current = '';
      inFlightRef.current = null;
      activeCandidateIdRef.current = null;
      onSummaryRef.current(null);
      onErrorRef.current?.(null);
      onLoadingRef.current?.(false);
      return;
    }

    if (!map) return;

    // Only include hazard IDs in the fetch key so positive report tweaks don't burn API quota
    const hazardFetchKey = activeReports
      .filter((r) => isReportActive(r) && isHazardCategory(r.category))
      .map((r) => `${r.id}:${r.radiusMeters}:${r.severity}`)
      .join(',');

    const requestKey = `WALK::${originKey}::${stopsKey}::${roundTrip ? 'loop' : 'oneway'}::${avoidIndoorKey}::${wantsDetourSearch ? 'detour' : 'direct'}::${hazardFetchKey}::r${retryTrigger}`;

    // If same geometry was already fetched, just re-score with updated profile/reports (0 API calls!)
    if (lastFetchedKeyRef.current === requestKey && candidatesRef.current.length > 0) {
      renderScoredCandidates(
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
    let activePromise: Promise<CachedCandidate[]>;

    if (inFlightRef.current?.key === requestKey) {
      activePromise = inFlightRef.current.promise;
    } else {
      // Dim existing polyline instead of deleting it so route never disappears/blinks!
      polylinesRef.current.forEach((p) => {
        p.setOptions({ strokeOpacity: 0.35 });
      });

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

      const baseIntermediates: google.maps.routes.Waypoint[] = stopIntermediates.map((s) => ({
        location: { lat: s.latitude, lng: s.longitude },
      }));

      const fields = [
        'path',
        'distanceMeters',
        'durationMillis',
        'viewport',
        'description',
        'legs',
      ];

      const allWaypoints: LatLngLiteral[] = [
        origin,
        ...stopIntermediates.map((s) => ({ lat: s.latitude, lng: s.longitude })),
        destination,
      ];

      const computeOne = async (
        intermediates: google.maps.routes.Waypoint[],
        allowAlts: boolean
      ) => {
        if (!routesLib) {
          throw new Error('Google Routes library unavailable');
        }
        const req: google.maps.routes.ComputeRoutesRequest = {
          origin,
          destination,
          ...(intermediates.length > 0 ? { intermediates } : {}),
          travelMode: 'WALKING',
          computeAlternativeRoutes: allowAlts && intermediates.length === 0,
          ...(profile === 'accessible'
            ? { routeModifiers: { avoidIndoor: true } }
            : {}),
          fields,
        };
        return routesLib.Route.computeRoutes(req);
      };

      const computeViaOsrmFallback = async (): Promise<CachedCandidate[]> => {
        const osrmBase = await fetchOpenWalkRoutes(allWaypoints, stopIntermediates.length === 0);
        const osrmCollected: CachedCandidate[] = osrmBase
          .filter((r) => r.path.length >= 2)
          .map((r, idx) => ({
            id: r.id || `osrm-base-${idx}`,
            label: idx === 0 ? 'Direct route' : `Alternative ${idx}`,
            isDetour: false,
            path: r.path,
            legs: r.legs,
            distanceMeters: r.distanceMeters,
            durationMillis: r.durationMillis,
            viewport: computeBoundsFromPath(r.path),
          }));

        if (osrmCollected.length === 0) return [];

        const firstQuality = evaluateRouteQuality({
          path: osrmCollected[0].path,
          steps: osrmCollected[0].legs.flatMap((l) => l.steps),
          reports: activeReports,
          profile,
          durationMillis: osrmCollected[0].durationMillis,
        });
        const worstHit = firstQuality.hazardHits[0];
        const hazardReport = worstHit
          ? activeReports.find((r) => r.id === worstHit.reportId)
          : undefined;
        const needsHazardBypass = Boolean(hazardReport) && profile !== 'fastest';
        const needsQuietAlternate =
          wantsDetourSearch && osrmCollected.length === 1 && !needsHazardBypass;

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
            if (osrmCollected.some((c) => arePathsNearlyIdentical(c.path, alt.path))) return;
            if (
              osrmCollected[0].distanceMeters > 0 &&
              alt.distanceMeters > osrmCollected[0].distanceMeters * 2.4
            ) {
              return;
            }
            osrmCollected.push({
              id: `osrm-detour-${idx}`,
              label: hazardReport ? `Bypass detour ${idx + 1}` : `Quiet lane ${idx + 1}`,
              isDetour: true,
              path: alt.path,
              legs: alt.legs,
              distanceMeters: alt.distanceMeters,
              durationMillis: alt.durationMillis,
              viewport: computeBoundsFromPath(alt.path),
            });
          });
        }

        return osrmCollected;
      };

      activePromise = (async (): Promise<CachedCandidate[]> => {
        if (quotaTrippedRef.current || !routesLib?.Route?.computeRoutes) {
          return computeViaOsrmFallback();
        }

        let primaryRoutes: google.maps.routes.Route[] = [];
        try {
          const primaryRes = await computeOne(baseIntermediates, true);
          primaryRoutes = primaryRes.routes ?? [];
        } catch (googleErr: unknown) {
          const msg = googleErr instanceof Error ? googleErr.message : String(googleErr);
          if (isQuotaExceededPayload(0, msg)) {
            quotaTrippedRef.current = true;
            window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
          }
          // Fall back automatically to free OSRM street-level foot routing
          const fallbackRoutes = await computeViaOsrmFallback();
          if (fallbackRoutes.length > 0) {
            return fallbackRoutes;
          }
          throw googleErr;
        }

        if (primaryRoutes.length === 0) {
          const fallbackRoutes = await computeViaOsrmFallback();
          if (fallbackRoutes.length > 0) {
            return fallbackRoutes;
          }
        }

        const collected: CachedCandidate[] = [];

        primaryRoutes.forEach((route, idx) => {
          const path = extractPathLiterals(route);
          if (path.length === 0) return;
          collected.push({
            id: `base-${idx}`,
            label: idx === 0 ? 'Direct route' : `Alternative ${idx}`,
            description: route.description ?? undefined,
            isDetour: false,
            route,
            path,
            legs: extractLegs(route, activeReports),
            distanceMeters: route.distanceMeters ?? 0,
            durationMillis: route.durationMillis ?? 0,
            viewport: route.viewport ?? null,
          });
        });

        if (collected.length === 0) return collected;

        // Check whether the best base route hits any user-reported hazards (noisy, crowded, blocked, etc.)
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

        if ((needsHazardBypass || needsQuietAlternate) && baseIntermediates.length <= 8) {
          const firstTarget: LatLngLiteral =
            stopIntermediates.length > 0
              ? { lat: stopIntermediates[0].latitude, lng: stopIntermediates[0].longitude }
              : destination;

          // Build up to 2 real perpendicular pass-through (`via: true`) detour candidates
          const bypassPoints: [LatLngLiteral, LatLngLiteral] = hazardReport
            ? generateHazardBypassWaypoints({
                start: origin,
                end: destination,
                hazard: hazardReport,
              })
            : generateCorridorDetourWaypoints(origin, firstTarget, 0.22);

          // Find best leg index where the hazard lies so the via point doesn't backtrack
          let insertIdx = 0;
          if (hazardReport && stopIntermediates.length > 0) {
            const chain: LatLngLiteral[] = [
              origin,
              ...stopIntermediates.map((s) => ({ lat: s.latitude, lng: s.longitude })),
              destination,
            ];
            let bestLegDist = Infinity;
            for (let i = 0; i < chain.length - 1; i++) {
              const midLat = (chain[i].lat + chain[i + 1].lat) / 2;
              const midLng = (chain[i].lng + chain[i + 1].lng) / 2;
              const d = Math.hypot(midLat - hazardReport.latitude, midLng - hazardReport.longitude);
              if (d < bestLegDist) {
                bestLegDist = d;
                insertIdx = i;
              }
            }
          }

          const detourResults = await Promise.allSettled(
            bypassPoints.map((viaPt) => {
              const nextIntermediates = [...baseIntermediates];
              nextIntermediates.splice(insertIdx, 0, {
                location: { lat: viaPt.lat, lng: viaPt.lng },
                via: true,
              });
              return computeOne(nextIntermediates, false);
            })
          );

          detourResults.forEach((res, idx) => {
            if (res.status !== 'fulfilled') return;
            const detourRoute = res.value.routes?.[0];
            if (!detourRoute) return;
            const path = extractPathLiterals(detourRoute);
            if (path.length === 0) return;
            // Skip duplicate geometry or absurd > 2.4x detours
            if (collected.some((c) => arePathsNearlyIdentical(c.path, path))) return;
            if (
              collected[0].distanceMeters > 0 &&
              (detourRoute.distanceMeters ?? 0) > collected[0].distanceMeters * 2.4
            ) {
              return;
            }
            collected.push({
              id: `detour-${idx}`,
              label: hazardReport ? `Bypass detour ${idx + 1}` : `Quiet lane ${idx + 1}`,
              description: detourRoute.description ?? undefined,
              isDetour: true,
              route: detourRoute,
              path,
              legs: extractLegs(detourRoute, activeReports),
              distanceMeters: detourRoute.distanceMeters ?? 0,
              durationMillis: detourRoute.durationMillis ?? 0,
              viewport: detourRoute.viewport ?? null,
            });
          });
        }

        return collected;
      })();

      inFlightRef.current = { key: requestKey, promise: activePromise };
    }

    onErrorRef.current?.(null);
    onLoadingRef.current?.(true);

    const drawDirectFootpathFallback = (showUnavailableNote: boolean) => {
      const fbOrigin: LatLngLiteral =
        useLiveOrigin && liveOrigin
          ? { lat: liveOrigin.lat, lng: liveOrigin.lng }
          : { lat: list[0].latitude, lng: list[0].longitude };
      const fbDest: LatLngLiteral = roundTrip
        ? fbOrigin
        : { lat: list[list.length - 1].latitude, lng: list[list.length - 1].longitude };
      const fbMids = roundTrip
        ? useLiveOrigin
          ? list
          : list.slice(1)
        : useLiveOrigin
          ? list.slice(0, -1)
          : list.slice(1, -1);
      const waypoints: LatLngLiteral[] = [
        fbOrigin,
        ...fbMids.map((s) => ({ lat: s.latitude, lng: s.longitude })),
        fbDest,
      ];
      const legMeters = waypoints
        .slice(1)
        .map((pt, i) => haversineDistanceMeters(waypoints[i], pt));
      const maxLegKm = legMeters.length > 0 ? Math.max(...legMeters) / 1000 : 0;

      if (maxLegKm > 45 || waypoints.length < 2) {
        clearPolylines();
        onSummaryRef.current(null);
        if (maxLegKm > 45) {
          onErrorRef.current?.(
            `Destination is ${Math.round(maxLegKm).toLocaleString()} km apart — too far for a single walking route.`
          );
        }
        return;
      }

      const fallbackPoly = new google.maps.Polyline({
        path: waypoints,
        map,
        clickable: false,
        strokeColor: '#0F766E',
        strokeOpacity: 0,
        strokeWeight: 4.5,
        zIndex: 58,
        icons: [
          {
            icon: {
              path: 'M 0,-1 0,1',
              strokeOpacity: 0.88,
              scale: 3.5,
            },
            offset: '0',
            repeat: '12px',
          },
        ],
      });
      clearPolylines();
      polylinesRef.current = [fallbackPoly];

      if (typeof google !== 'undefined' && google.maps?.LatLngBounds) {
        const bounds = new google.maps.LatLngBounds();
        waypoints.forEach((pt) => bounds.extend(pt));
        lastViewportRef.current = bounds;
        map.fitBounds(bounds, getResponsiveMapPadding(mobileBottomPadRef.current));
      }

      const totalMeters = Math.round(legMeters.reduce((sum, m) => sum + m, 0) * 1.2);
      const totalDurationMs = Math.round((totalMeters / 78) * 60_000);
      const quality = evaluateRouteQuality({
        path: waypoints,
        steps: [],
        reports: activeReports,
        profile,
        durationMillis: totalDurationMs,
      });
      onSummaryRef.current({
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
            quality,
          },
        ],
        legs: legMeters.map((m) => ({
          distanceMeters: Math.round(m * 1.2),
          durationMillis: Math.round(((m * 1.2) / 78) * 60_000),
          steps: [],
        })),
        quality,
        routeMidpoint: getPolylineMidpoint(waypoints),
        computedAt: Date.now(),
      });
      onErrorRef.current?.(
        showUnavailableNote
          ? 'Street path unavailable for this segment — showing estimated direct walking line.'
          : null
      );
    };

    activePromise
      .then((candidates) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        lastFetchedKeyRef.current = requestKey;
        candidatesRef.current = candidates;
        onLoadingRef.current?.(false);

        if (candidates.length === 0) {
          drawDirectFootpathFallback(true);
          return;
        }
        onErrorRef.current?.(null);

        // Only auto-fit bounds when the user's stop list or loop mode changed —
        // NEVER yank the camera away on background GPS jitter!
        const fitSignature = `${stopsKey}::${roundTrip ? 'loop' : 'oneway'}`;
        const shouldFitCamera = lastFittedStopsKeyRef.current !== fitSignature;
        if (shouldFitCamera) {
          lastFittedStopsKeyRef.current = fitSignature;
        }

        renderScoredCandidates(
          candidates,
          profileRef.current,
          reportsRef.current,
          useLiveOrigin,
          roundTrip,
          undefined,
          shouldFitCamera
        );
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (inFlightRef.current?.key === requestKey) {
          inFlightRef.current = null;
        }
        // Latch failed key per GMP guardrails (no automatic retry loop)
        lastFetchedKeyRef.current = requestKey;
        onLoadingRef.current?.(false);
        const msg = err instanceof Error ? err.message : String(err);
        if (isQuotaExceededPayload(0, msg)) {
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        }
        drawDirectFootpathFallback(true);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    routesLib,
    map,
    stopsKey,
    originKey,
    isRoundTrip,
    avoidIndoorKey,
    wantsDetourSearch,
    reportsKey,
    routeProfile,
    retryTrigger,
  ]);

  useEffect(() => {
    return () => {
      clearPolylines();
    };
  }, []);

  return null;
}
