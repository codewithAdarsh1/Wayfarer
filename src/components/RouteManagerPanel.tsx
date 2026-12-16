import { useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  ExternalLink,
  Eye,
  EyeOff,
  MapPin,
  Navigation,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Route as RouteIcon,
  Shuffle,
  Square,
  Star,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  LandmarkStop,
  LatLngLiteral,
  PathReportCategory,
  RouteProfile,
  RouteSummaryInfo,
} from '../shared/types';
import {
  buildGoogleMapsDirectionsUrl,
  formatDistance,
  formatDuration,
  haversineDistanceMeters,
  sanitizeExternalUrl,
} from '../shared/tourLogic';
import { computeTransitSuggestion } from '../shared/speechConsistency';
import { ROUTE_PROFILE_META, summarizeHazardHits } from '../shared/routeQuality';

const PROFILE_ORDER: RouteProfile[] = ['balanced', 'quiet', 'lively', 'fastest'];

type RouteManagerPanelProps = {
  stops: LandmarkStop[];
  selectedStopId: string | null;
  currentArea: string;
  tourTheme?: string;
  routeProfile: RouteProfile;
  isRoundTrip: boolean;
  routeSummary: RouteSummaryInfo | null;
  routeError: string | null;
  isRouting: boolean;
  userLocation: LatLngLiteral | null;
  locationSource: 'gps' | 'manual' | null;
  isAddingStopOnMap: boolean;
  isBusy?: boolean;
  isWalkMode?: boolean;
  swappingStopId?: string | null;
  activeReportsCount: number;
  showReportsOnMap: boolean;
  onToggleShowReportsOnMap: () => void;
  onChangeProfile: (profile: RouteProfile) => void;
  onToggleRoundTrip: () => void;
  onSelectAlternative: (altId: string) => void;
  onOptimizeOrder: () => void;
  onToggleAddStopOnMap: () => void;
  onToggleWalkMode?: () => void;
  onPlanStartEndJourney?: (params: {
    startPlace: string;
    endPlace: string;
    vibeHint: string;
  }) => void;
  onSwapStop?: (stop: LandmarkStop) => void;
  onSelectStop: (stop: LandmarkStop) => void;
  onToggleVisited: (stopId: string) => void;
  onMoveStop: (index: number, direction: 'up' | 'down') => void;
  onRemoveStop: (stopId: string) => void;
  onSaveTour: (title: string) => void;
  onRetryRoute: () => void;
  onQuickFlagRoute: (category: PathReportCategory) => void;
  onReadDirectionsAloud: (text: string) => void;
  onTogglePickStartPin: () => void;
  onRequestLocation: () => void;
  onRecenterUser: () => void;
  onMoveStartNearFirstStop: () => void;
};

export function RouteManagerPanel({
  stops,
  selectedStopId,
  currentArea,
  tourTheme,
  routeProfile,
  isRoundTrip,
  routeSummary,
  routeError,
  isRouting,
  userLocation,
  locationSource,
  isAddingStopOnMap,
  isBusy = false,
  isWalkMode = false,
  swappingStopId = null,
  activeReportsCount,
  showReportsOnMap,
  onToggleShowReportsOnMap,
  onChangeProfile,
  onToggleRoundTrip,
  onSelectAlternative,
  onOptimizeOrder,
  onToggleAddStopOnMap,
  onToggleWalkMode,
  onPlanStartEndJourney,
  onSwapStop,
  onSelectStop,
  onToggleVisited,
  onMoveStop,
  onRemoveStop,
  onSaveTour,
  onRetryRoute,
  onQuickFlagRoute,
  onReadDirectionsAloud,
  onTogglePickStartPin,
  onRequestLocation,
  onRecenterUser,
  onMoveStartNearFirstStop,
}: RouteManagerPanelProps) {
  const [showSaveForm, setShowSaveForm] = useState(false);
  const [saveTitle, setSaveTitle] = useState('');
  const [showSteps, setShowSteps] = useState(false);
  const [showPathBuilder, setShowPathBuilder] = useState(false);
  const [startInput, setStartInput] = useState('');
  const [endInput, setEndInput] = useState('');
  const [vibeInput, setVibeInput] = useState('');

  const handleBuildStartEnd = (e: FormEvent) => {
    e.preventDefault();
    const endClean = endInput.trim();
    const startClean = startInput.trim();
    if (!endClean && !startClean) return;
    onPlanStartEndJourney?.({
      startPlace: startClean,
      endPlace: endClean,
      vibeHint: vibeInput.trim(),
    });
    setShowPathBuilder(false);
  };

  const profileMeta = ROUTE_PROFILE_META[routeProfile];
  const quality = routeSummary?.quality;
  const alternatives = routeSummary?.alternatives ?? [];
  const allSteps = (routeSummary?.legs ?? []).flatMap((leg, legIdx) =>
    leg.steps.map((step, stepIdx) => ({ ...step, legIdx, stepIdx }))
  );
  const visitedCount = stops.filter((s) => s.visited).length;
  const externalMapsUrl = sanitizeExternalUrl(
    buildGoogleMapsDirectionsUrl(stops, userLocation, isRoundTrip)
  );
  const transitSuggestion = computeTransitSuggestion(stops, userLocation);
  const distToFirstStopMeters =
    userLocation && stops.length > 0
      ? haversineDistanceMeters(userLocation, {
          lat: stops[0].latitude,
          lng: stops[0].longitude,
        })
      : null;
  const isUserFarFromRoute =
    distToFirstStopMeters !== null && distToFirstStopMeters > 25_000;
  const isUserAtFirstStop =
    distToFirstStopMeters !== null && distToFirstStopMeters <= 25;
  const hazardSummaryText = quality ? summarizeHazardHits(quality.hazardHits, 2) : '';

  const handleOpenSave = () => {
    setSaveTitle(tourTheme || `${currentArea} Walk`);
    setShowSaveForm(true);
  };

  const handleSaveSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (stops.length === 0) return;
    onSaveTour(saveTitle.trim() || tourTheme || `${currentArea} Walk`);
    setShowSaveForm(false);
    setSaveTitle('');
  };

  const handleSpeakDirections = () => {
    if (allSteps.length === 0) return;
    const summaryText = `Here are your first ${Math.min(6, allSteps.length)} walking steps. ${allSteps
      .slice(0, 6)
      .map((s, idx) => {
        const dist = s.distanceMeters > 0 ? ` for ${formatDistance(s.distanceMeters)}` : '';
        const caution = s.cautionLabel ? ` Caution: ${s.cautionLabel} nearby.` : '';
        return `Step ${idx + 1}: ${s.instruction}${dist}.${caution}`;
      })
      .join(' ')}`;
    onReadDirectionsAloud(summaryText);
  };

  return (
    <div className="space-y-4 text-sm">
      {/* Clean 4-Way Route Style Selector */}
      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="font-display text-xs font-semibold text-slate-900">
            Route vibe
          </span>
          <span className="text-[11px] text-slate-500 truncate">
            {profileMeta.description}
          </span>
        </div>
        <div
          role="radiogroup"
          aria-label="Walking route vibe"
          className="grid grid-cols-4 gap-1 p-1 bg-slate-100 rounded-2xl"
        >
          {PROFILE_ORDER.map((id) => {
            const meta = ROUTE_PROFILE_META[id];
            const active = routeProfile === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`route-profile-${id}`}
                onClick={() => onChangeProfile(id)}
                className={`py-2 px-1 rounded-xl text-xs font-semibold transition-all whitespace-nowrap shrink-0 text-center ${
                  active
                    ? id === 'quiet'
                      ? 'bg-teal-700 text-white shadow-sm'
                      : id === 'lively'
                        ? 'bg-amber-600 text-white shadow-sm'
                        : 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {meta.shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      {/* Route Error */}
      {routeError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 px-3 py-2.5 rounded-2xl bg-amber-50 text-xs text-amber-900"
        >
          <span>{routeError}</span>
          <button
            type="button"
            onClick={onRetryRoute}
            className="inline-flex items-center gap-1 font-semibold text-amber-950 underline whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3 h-3" aria-hidden="true" />
            Retry
          </button>
        </div>
      )}

      {/* Pre-define Start → End Journey Path (collapsible so UI stays calm) */}
      {onPlanStartEndJourney && (
        <div className="pt-2 border-t border-slate-100">
          <button
            type="button"
            data-testid="toggle-path-builder-btn"
            aria-expanded={showPathBuilder}
            onClick={() => setShowPathBuilder((v) => !v)}
            className="w-full flex items-center justify-between gap-2 py-1.5 text-left text-xs font-display font-semibold text-slate-800 hover:text-teal-800 transition-colors"
          >
            <span className="inline-flex items-center gap-1.5">
              <Compass className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
              <span>Pre-define Start → End path</span>
            </span>
            {showPathBuilder ? (
              <ChevronUp className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
            )}
          </button>

          {showPathBuilder && (
            <form
              onSubmit={handleBuildStartEnd}
              data-testid="path-builder-form"
              className="mt-2 p-3 rounded-2xl bg-slate-50 border border-slate-200/70 space-y-2"
            >
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-slate-500">Start</span>
                <input
                  type="text"
                  value={startInput}
                  onChange={(e) => setStartInput(e.target.value)}
                  placeholder={
                    userLocation
                      ? 'Your current location (leave blank)'
                      : `e.g. landmark in ${currentArea}`
                  }
                  className="w-full h-9 px-3 rounded-xl bg-white border border-slate-200 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-slate-500">Finish destination</span>
                <input
                  type="text"
                  value={endInput}
                  onChange={(e) => setEndInput(e.target.value)}
                  placeholder="Where should the walk end?"
                  className="w-full h-9 px-3 rounded-xl bg-white border border-slate-200 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[11px] font-medium text-slate-500">
                  Interests along the way (optional)
                </span>
                <input
                  type="text"
                  value={vibeInput}
                  onChange={(e) => setVibeInput(e.target.value)}
                  placeholder="e.g. architecture, cafes, quiet lanes"
                  className="w-full h-9 px-3 rounded-xl bg-white border border-slate-200 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
                />
              </label>
              <div className="flex items-center gap-2 pt-0.5">
                <button
                  type="submit"
                  disabled={isBusy || (!startInput.trim() && !endInput.trim())}
                  className="flex-1 h-9 px-3 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold transition-colors"
                >
                  {isBusy ? 'Building journey...' : 'Build journey'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowPathBuilder(false)}
                  className="h-9 px-2.5 rounded-xl text-xs font-medium text-slate-500 hover:text-slate-900 hover:bg-slate-200/60"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Empty State */}
      {stops.length === 0 ? (
        <div className="py-5 px-1 space-y-3 border-t border-slate-100">
          <div className="space-y-1">
            <h3 className="font-display text-sm font-semibold text-slate-900">
              No route stops yet
            </h3>
            <p className="text-xs text-slate-500 leading-relaxed">
              Ask in Chat, set a Start → End path above, or drop stops right on the map.
            </p>
          </div>
          <button
            type="button"
            onClick={onToggleAddStopOnMap}
            className={`inline-flex items-center gap-1.5 h-10 px-4 rounded-xl text-xs font-semibold transition-colors whitespace-nowrap ${
              isAddingStopOnMap
                ? 'bg-slate-900 text-white'
                : 'bg-teal-700 hover:bg-teal-800 text-white'
            }`}
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            {isAddingStopOnMap ? 'Tap map to drop stop...' : 'Add stop on map'}
          </button>
        </div>
      ) : (
        <>
          {/* Clean Unboxed Route Summary + 1-Tap Feedback */}
          <div className="pt-3 border-t border-slate-100 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-display font-bold text-slate-900 truncate">
                  {tourTheme || `${currentArea} Walk`}
                </div>
                {routeSummary ? (
                  <div className="text-xs font-mono-nums text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="font-semibold text-slate-900">
                      {formatDistance(routeSummary.distanceMeters)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-slate-900">
                      {formatDuration(routeSummary.durationMillis)}
                    </span>
                    {quality && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span
                          className={
                            routeProfile === 'lively'
                              ? 'text-amber-700 font-medium font-sans'
                              : quality.quietnessScore >= 80
                                ? 'text-teal-700 font-semibold'
                                : quality.quietnessScore >= 60
                                  ? 'text-slate-600'
                                  : 'text-amber-700 font-semibold'
                          }
                        >
                          {routeProfile === 'lively'
                            ? 'Active streets'
                            : `Quiet ${quality.quietnessScore}%`}
                        </span>
                      </>
                    )}
                    {visitedCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-teal-700">
                          {visitedCount}/{stops.length} done
                        </span>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="text-xs text-slate-500 mt-0.5">
                    {isRouting
                      ? 'Calculating walking path...'
                      : stops.length === 1 && !userLocation
                        ? 'Turn on location or add one more stop'
                        : `${stops.length} stops`}
                  </div>
                )}
              </div>
              {isRouting && (
                <RefreshCw
                  className="w-4 h-4 text-teal-700 animate-spin shrink-0 mt-0.5"
                  aria-label="Updating route"
                />
              )}
            </div>

            {/* Active hazard line (only when route passes near a flagged street) */}
            {quality && quality.hazardHits.length > 0 && routeProfile !== 'lively' && (
              <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50/90 text-xs text-amber-900">
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-hidden="true" />
                  <span className="truncate">Passes near {hazardSummaryText}</span>
                </span>
                {routeProfile !== 'quiet' && (
                  <button
                    type="button"
                    onClick={() => onChangeProfile('quiet')}
                    className="font-semibold text-teal-800 hover:text-teal-950 whitespace-nowrap shrink-0 underline"
                  >
                    Go silent
                  </button>
                )}
              </div>
            )}

            {/* Simple 1-Tap Feel Adjustments (replaces complex Reports form) */}
            {routeSummary?.routeMidpoint && (
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  type="button"
                  data-testid="quick-flag-noisy-btn"
                  onClick={() => onQuickFlagRoute('noisy')}
                  className="h-8 px-2.5 rounded-xl bg-slate-100 hover:bg-teal-50 hover:text-teal-800 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <VolumeX className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
                  Too noisy
                </button>
                <button
                  type="button"
                  data-testid="quick-flag-crowded-btn"
                  onClick={() => onQuickFlagRoute('crowded')}
                  className="h-8 px-2.5 rounded-xl bg-slate-100 hover:bg-teal-50 hover:text-teal-800 text-slate-700 text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Users className="w-3.5 h-3.5 text-amber-600" aria-hidden="true" />
                  Too crowded
                </button>
                {activeReportsCount > 0 && (
                  <button
                    type="button"
                    onClick={onToggleShowReportsOnMap}
                    aria-pressed={showReportsOnMap}
                    className="h-8 px-2.5 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-slate-100 text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap ml-auto"
                  >
                    {showReportsOnMap ? (
                      <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    {showReportsOnMap ? `Zones (${activeReportsCount})` : 'Zones off'}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Alternative Routes (when > 1 option) */}
          {alternatives.length > 1 && (
            <div className="pt-3 border-t border-slate-100 space-y-1.5">
              <div className="flex items-baseline justify-between">
                <span className="font-display text-xs font-semibold text-slate-900">
                  Paths
                </span>
                <span className="text-[11px] text-slate-400">Tap to switch</span>
              </div>
              <div className="space-y-1">
                {alternatives.map((alt) => {
                  const selected = alt.id === routeSummary?.selectedAlternativeId;
                  const hazards = alt.quality.hazardHits.length;
                  return (
                    <button
                      key={alt.id}
                      type="button"
                      onClick={() => onSelectAlternative(alt.id)}
                      aria-pressed={selected}
                      className={`w-full text-left px-3 py-2 rounded-xl transition-colors flex items-center justify-between gap-2 ${
                        selected
                          ? routeProfile === 'lively'
                            ? 'bg-amber-50 text-slate-900 ring-1 ring-amber-400/70'
                            : 'bg-teal-50/90 text-slate-900 ring-1 ring-teal-600/40'
                          : 'hover:bg-slate-50 text-slate-700'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold flex items-center gap-1.5 truncate">
                          {selected && (
                            <Check
                              className={`w-3.5 h-3.5 shrink-0 ${
                                routeProfile === 'lively' ? 'text-amber-700' : 'text-teal-700'
                              }`}
                              aria-hidden="true"
                            />
                          )}
                          <span className="truncate">{alt.label}</span>
                        </div>
                        <div className="text-[11px] font-mono-nums text-slate-500 mt-0.5">
                          {formatDistance(alt.distanceMeters)} · Quiet {alt.quality.quietnessScore}%
                          {routeProfile !== 'lively' && (
                            <>
                              {' '}
                              ·{' '}
                              <span
                                className={
                                  hazards > 0 ? 'text-amber-700 font-sans' : 'text-teal-700 font-sans'
                                }
                              >
                                {hazards > 0
                                  ? `${hazards} ${hazards === 1 ? 'note' : 'notes'}`
                                  : 'Clear'}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                      <span className="text-xs font-mono-nums font-semibold text-slate-900 shrink-0">
                        {formatDuration(alt.durationMillis)}
                        {alt.detourDeltaMinutes > 0 && (
                          <span className="text-slate-400 font-normal">
                            {' '}
                            +{alt.detourDeltaMinutes}m
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Clean Wrapped Actions Strip */}
          <div className="flex items-center flex-wrap gap-1.5">
            {onToggleWalkMode && (
              <button
                type="button"
                data-testid="start-walk-mode-btn"
                onClick={onToggleWalkMode}
                aria-pressed={isWalkMode}
                className={`h-8 px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                  isWalkMode
                    ? 'bg-slate-900 text-white'
                    : 'bg-teal-700 hover:bg-teal-800 text-white'
                }`}
              >
                {isWalkMode ? (
                  <>
                    <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                    End walk
                  </>
                ) : (
                  <>
                    <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                    Start walk
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={onToggleAddStopOnMap}
              aria-pressed={isAddingStopOnMap}
              className={`h-8 px-2.5 rounded-xl text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                isAddingStopOnMap
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700'
              }`}
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              {isAddingStopOnMap ? 'Tap map' : 'Add stop'}
            </button>
            {stops.length >= 2 && (
              <button
                type="button"
                onClick={onOptimizeOrder}
                title="Reorder stops for shortest, smoothest walk"
                className="h-8 px-2.5 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-slate-700 text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
              >
                <Shuffle className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
                Optimize
              </button>
            )}
            <button
              type="button"
              onClick={onToggleRoundTrip}
              aria-pressed={isRoundTrip}
              className={`h-8 px-2.5 rounded-xl text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 ${
                isRoundTrip
                  ? 'bg-teal-700 text-white'
                  : 'bg-slate-100 hover:bg-slate-200/80 text-slate-700'
              }`}
            >
              <Repeat className="w-3.5 h-3.5" aria-hidden="true" />
              Loop
            </button>
            <button
              type="button"
              onClick={handleOpenSave}
              className="h-8 px-2.5 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-slate-700 text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
            >
              <Bookmark className="w-3.5 h-3.5" aria-hidden="true" />
              Save
            </button>
            {externalMapsUrl && (
              <a
                href={externalMapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="h-8 px-2.5 rounded-xl bg-slate-100 hover:bg-slate-200/80 text-slate-700 text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap shrink-0"
              >
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                Maps
              </a>
            )}
          </div>

          {showSaveForm && (
            <form
              onSubmit={handleSaveSubmit}
              className="flex items-center gap-1.5 p-2 rounded-2xl bg-slate-100"
            >
              <label htmlFor="route-panel-save-title" className="sr-only">
                Route name
              </label>
              <input
                id="route-panel-save-title"
                type="text"
                value={saveTitle}
                onChange={(e) => setSaveTitle(e.target.value)}
                placeholder="Name this walk..."
                autoFocus
                className="flex-1 min-w-0 h-9 px-3 rounded-xl bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-600/30"
              />
              <button
                type="submit"
                className="h-9 px-3 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold shrink-0"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => setShowSaveForm(false)}
                aria-label="Cancel saving"
                className="h-9 w-8 rounded-xl inline-flex items-center justify-center text-slate-500 hover:text-slate-900"
              >
                <X className="w-4 h-4" />
              </button>
            </form>
          )}

          {/* Stops List — hairline dividers, no nested box clutter */}
          <div className="pt-2 border-t border-slate-100">
            {/* Natural Starting Point Row */}
            {routeSummary?.includesOrigin && userLocation ? (
              <div className="flex items-center justify-between gap-2 py-2 px-1 text-xs text-sky-800">
                <button
                  type="button"
                  onClick={onRecenterUser}
                  className="inline-flex items-center gap-2 font-medium truncate hover:text-sky-950"
                >
                  <span className="w-5 h-5 rounded-full bg-sky-100 text-sky-700 flex items-center justify-center shrink-0">
                    <Navigation className="w-3 h-3" aria-hidden="true" />
                  </span>
                  <span className="truncate">
                    {locationSource === 'manual' ? 'Start location (adjusted)' : 'Your current location'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={onTogglePickStartPin}
                  className="text-[11px] font-medium text-slate-500 hover:text-slate-900 shrink-0"
                >
                  Move
                </button>
              </div>
            ) : isUserFarFromRoute && distToFirstStopMeters !== null ? (
              <div
                data-testid="route-distant-origin-notice"
                className="px-3 py-2 mb-1.5 rounded-xl bg-amber-50/80 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  You&apos;re{' '}
                  <span className="font-mono-nums font-semibold">
                    {formatDistance(distToFirstStopMeters)}
                  </span>{' '}
                  away from Stop 1
                </span>
                <div className="flex items-center gap-3 text-[11px]">
                  <button
                    type="button"
                    onClick={onMoveStartNearFirstStop}
                    className="font-semibold underline hover:text-teal-800"
                  >
                    Start here
                  </button>
                  <button
                    type="button"
                    onClick={onRecenterUser}
                    className="text-amber-800 hover:text-amber-950"
                  >
                    Jump to me
                  </button>
                </div>
              </div>
            ) : isUserAtFirstStop ? (
              <div className="flex items-center justify-between gap-2 py-1.5 px-1 text-xs text-teal-800">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Navigation className="w-3.5 h-3.5 text-teal-700 shrink-0" aria-hidden="true" />
                  Starting right at Stop 1
                </span>
              </div>
            ) : !userLocation ? (
              <div className="flex items-center justify-between gap-2 py-2 px-1 text-xs text-slate-500">
                <span>Starting at Stop 1</span>
                <button
                  type="button"
                  onClick={onRequestLocation}
                  className="font-semibold text-sky-700 hover:text-sky-900 shrink-0"
                >
                  Use my location
                </button>
              </div>
            ) : null}

            {transitSuggestion?.recommended && (
              <div
                data-testid="route-transit-suggestion"
                className="mb-2 px-3 py-2 rounded-xl bg-amber-50/90 border border-amber-200/70 text-[11px] text-amber-950 leading-snug"
              >
                {transitSuggestion.reason}
              </div>
            )}

            <ol className="divide-y divide-slate-100">
              {stops.map((stop, idx) => {
                const isSelected = stop.id === selectedStopId;
                const isSwapping = swappingStopId === stop.id;
                const prevGroup = idx > 0 ? stops[idx - 1]?.timeGroup : undefined;
                const showGroupHeader = Boolean(stop.timeGroup && stop.timeGroup !== prevGroup);
                const distFromUser = userLocation
                  ? haversineDistanceMeters(userLocation, {
                      lat: stop.latitude,
                      lng: stop.longitude,
                    })
                  : null;
                const hasLegDist =
                  typeof stop.legDistanceMeters === 'number' && stop.legDistanceMeters > 0;
                const isOriginWalkLeg = idx === 0 && Boolean(routeSummary?.includesOrigin) && hasLegDist;
                const showDistinctFromYou =
                  distFromUser !== null && !isOriginWalkLeg && (idx > 0 || !hasLegDist);

                return (
                  <li
                    key={stop.id}
                    className={`py-2 px-1 rounded-xl transition-colors ${
                      isSelected ? 'bg-teal-50/70 px-2' : 'hover:bg-slate-50/80'
                    }`}
                  >
                    {showGroupHeader && (
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-teal-800 pb-1.5">
                        {stop.timeGroup}
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onToggleVisited(stop.id)}
                      aria-label={
                        stop.visited
                          ? `Mark ${stop.name} unvisited`
                          : `Mark ${stop.name} visited`
                      }
                      className="p-1 text-slate-300 hover:text-teal-700 shrink-0"
                    >
                      {stop.visited ? (
                        <CheckCircle2 className="w-4 h-4 text-teal-600" aria-hidden="true" />
                      ) : (
                        <Circle className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => onSelectStop(stop)}
                      className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
                    >
                      <span
                        className={`w-6 h-6 rounded-full text-[11px] font-mono-nums font-semibold flex items-center justify-center shrink-0 ${
                          stop.visited
                            ? 'bg-slate-200 text-slate-500'
                            : isSelected
                              ? 'bg-teal-700 text-white'
                              : stop.isAnchoredStart
                                ? 'bg-sky-700 text-white'
                                : stop.isAnchoredEnd
                                  ? 'bg-teal-800 text-white'
                                  : 'bg-slate-900 text-white'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`text-[13px] font-semibold truncate ${
                              stop.visited ? 'line-through text-slate-400' : 'text-slate-900'
                            }`}
                          >
                            {stop.name}
                          </span>
                          {(stop.isAnchoredStart || stop.isAnchoredEnd) && (
                            <span className="text-[10px] font-semibold text-teal-700 shrink-0">
                              {stop.isAnchoredStart ? 'Start' : 'End'}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 font-mono-nums flex-wrap">
                          {typeof stop.rating === 'number' && stop.rating > 0 && (
                            <span className="inline-flex items-center gap-0.5">
                              <Star
                                className="w-2.5 h-2.5 fill-amber-400 text-amber-400"
                                aria-hidden="true"
                              />
                              {stop.rating.toFixed(1)}
                            </span>
                          )}
                          {hasLegDist && (
                            <span className={isOriginWalkLeg ? 'text-teal-700 font-medium' : undefined}>
                              {typeof stop.rating === 'number' && stop.rating > 0 ? '· ' : ''}
                              {idx === 0 && routeSummary?.includesOrigin
                                ? `${formatDistance(stop.legDistanceMeters!)} walk`
                                : formatDistance(stop.legDistanceMeters!)}
                            </span>
                          )}
                          {typeof stop.walkingMinutesFromPrev === 'number' &&
                            stop.walkingMinutesFromPrev > 0 && (
                              <span>· {stop.walkingMinutesFromPrev} min</span>
                            )}
                          {showDistinctFromYou && distFromUser !== null && (
                            <span className="text-teal-700 font-medium">
                              {(typeof stop.rating === 'number' && stop.rating > 0) || hasLegDist
                                ? '· '
                                : ''}
                              {formatDistance(distFromUser)} away
                            </span>
                          )}
                        </div>
                      </div>
                    </button>

                    <div className="flex items-center shrink-0">
                      {onSwapStop && (
                        <button
                          type="button"
                          disabled={isSwapping}
                          onClick={() => onSwapStop(stop)}
                          aria-label={`Swap ${stop.name} for another stop`}
                          title="Swap for a nearby alternative"
                          className="p-1.5 rounded-lg text-slate-400 hover:text-teal-700 hover:bg-teal-50 disabled:opacity-40 transition-colors"
                        >
                          <ArrowLeftRight
                            className={`w-3.5 h-3.5 ${isSwapping ? 'animate-spin' : ''}`}
                          />
                        </button>
                      )}
                      {stops.length > 1 && (
                        <>
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => onMoveStop(idx, 'up')}
                            aria-label={`Move ${stop.name} up`}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 disabled:opacity-20"
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === stops.length - 1}
                            onClick={() => onMoveStop(idx, 'down')}
                            aria-label={`Move ${stop.name} down`}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 disabled:opacity-20"
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemoveStop(stop.id)}
                        aria-label={`Remove ${stop.name}`}
                        className="p-1.5 rounded-lg text-slate-400 hover:text-rose-700 hover:bg-rose-50 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    </div>
                  </li>
                );
              })}
            </ol>

            {isRoundTrip && stops.length > 0 && (
              <div className="flex items-center gap-2 py-2 px-1 border-t border-slate-100 text-xs text-slate-500">
                <MapPin className="w-3.5 h-3.5 text-teal-700 shrink-0" aria-hidden="true" />
                <span>
                  Loop back to{' '}
                  {routeSummary?.includesOrigin ? 'your location' : stops[0].name}
                </span>
              </div>
            )}
          </div>

          {/* Expandable Turn-by-Turn Directions */}
          {allSteps.length > 0 && (
            <div className="pt-3 border-t border-slate-100">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowSteps((v) => !v)}
                  className="flex items-center gap-1.5 text-xs font-display font-semibold text-slate-800 hover:text-slate-950 py-1"
                >
                  <RouteIcon className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
                  <span>Directions ({allSteps.length} steps)</span>
                  {showSteps ? (
                    <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleSpeakDirections}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-900 py-1"
                >
                  <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                  Read
                </button>
              </div>

              {showSteps && (
                <ol className="mt-2 divide-y divide-slate-100 text-xs">
                  {allSteps.map((step, i) => (
                    <li
                      key={`${step.legIdx}-${step.stepIdx}`}
                      className="py-2 flex items-start gap-2.5"
                    >
                      <span className="font-mono-nums text-[11px] text-slate-400 w-5 shrink-0 pt-0.5">
                        {i + 1}.
                      </span>
                      <div className="flex-1 min-w-0">
                        <p className="text-slate-800 leading-snug">{step.instruction}</p>
                        <div className="mt-0.5 text-[11px] font-mono-nums text-slate-400 flex items-center gap-1.5 flex-wrap">
                          {step.distanceMeters > 0 && (
                            <span>{formatDistance(step.distanceMeters)}</span>
                          )}
                          {step.durationMillis > 0 && (
                            <span>· {formatDuration(step.durationMillis)}</span>
                          )}
                          {step.cautionLabel && (
                            <span className="font-sans font-medium text-amber-700">
                              · {step.cautionLabel} nearby
                            </span>
                          )}
                        </div>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
