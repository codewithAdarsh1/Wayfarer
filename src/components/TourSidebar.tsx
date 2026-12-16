import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  Compass,
  LocateFixed,
  Map as MapIcon,
  MapPin,
  MessageSquare,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Route as RouteIcon,
  Settings,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AiProviderId,
  GuideMessage,
  GuideVoiceName,
  LandmarkStop,
  LatLngLiteral,
  NearbyPlaceCategory,
  PathReportCategory,
  RouteProfile,
  RouteSummaryInfo,
  SavedTourPlan,
  ServiceCapabilities,
  StabilizedLocationFix,
  UserPreferences,
  WrongResultFeedbackType,
} from '../shared/types';
import {
  formatDistance,
  formatDuration,
  formatLocationAccuracy,
} from '../shared/tourLogic';
import { ROUTE_PROFILE_META } from '../shared/routeQuality';
import { NearbyPlacesPanel } from './NearbyPlacesPanel';
import { PersonalizePanel } from './PersonalizePanel';
import { SavedToursPanel } from './SavedToursPanel';
import { RouteManagerPanel } from './RouteManagerPanel';
import {
  VoiceInputBar,
  VoiceModeSurface,
  useVoiceRecorder,
} from './VoiceInputBar';

const WAYFARER_EMBLEM = '/src/assets/images/wayfarer_brand_emblem_1796485708933.jpg';

export type SidebarSubView = 'main' | 'settings' | 'saved';
export type SidebarMainTab = 'chat' | 'nearby' | 'route' | 'voice';
export type MobileSheetSnap = 'peek' | 'half' | 'full';

type TourSidebarProps = {
  subView: SidebarSubView;
  onChangeSubView: (view: SidebarSubView) => void;
  activeTab: SidebarMainTab;
  onChangeActiveTab: (tab: SidebarMainTab) => void;
  mobileSheetSnap: MobileSheetSnap;
  onChangeMobileSheetSnap: (snap: MobileSheetSnap) => void;
  currentArea: string;
  hasActiveLocation?: boolean;
  onClearManualPin?: () => void;
  stops: LandmarkStop[];
  candidateOptions: LandmarkStop[];
  hoveredOptionId: string | null;
  onHoverOption: (optionId: string | null) => void;
  onSelectCandidateOption: (option: LandmarkStop, messageId?: string) => void;
  onInspectCandidateOption?: (option: LandmarkStop) => void;
  onAddAllCandidateOptions?: () => void;
  onShowAlternativeOptions: (options: LandmarkStop[], messageId: string) => void;
  onDismissCandidateOptions: () => void;
  selectedStopId: string | null;
  messages: GuideMessage[];
  preferences: UserPreferences;
  capabilities: ServiceCapabilities | null;
  savedTours: SavedTourPlan[];
  followUpSuggestions: string[];
  routeProfile: RouteProfile;
  isRoundTrip: boolean;
  routeSummary: RouteSummaryInfo | null;
  routeError: string | null;
  isRouting: boolean;
  tourTheme?: string;
  language: string;
  isBusy: boolean;
  isPlayingAudio: boolean;
  isMuted: boolean;
  errorMessage: string | null;
  preferredAiProvider: AiProviderId;
  nearbyPlaces: LandmarkStop[];
  nearbyCategory: NearbyPlaceCategory;
  isLoadingNearby: boolean;
  showNearbyPins: boolean;
  canSearchMovedArea: boolean;
  referenceCenter: LatLngLiteral | null;
  onChangeNearbyCategory: (cat: NearbyPlaceCategory) => void;
  onRefreshNearby: () => void;
  onToggleShowNearbyPins: () => void;
  onAddPlaceToMainRoute: (place: LandmarkStop) => void;
  onFocusNearbyPlace: (place: LandmarkStop) => void;
  onToggleDesktopCollapse?: () => void;
  locationFix: StabilizedLocationFix | null;
  isPickingStartPin: boolean;
  isAddingStopOnMap: boolean;
  isLocating: boolean;
  isRefiningGps: boolean;
  locationError: string | null;
  justSavedLabel: string | null;
  activeReportsCount: number;
  showReportsOnMap: boolean;
  onToggleShowReportsOnMap: () => void;
  onRequestLocation: () => void;
  onRefreshLocation: () => void;
  onTogglePickStartPin: () => void;
  onToggleAddStopOnMap: () => void;
  onRecenterUser: () => void;
  onMoveStartNearFirstStop: () => void;
  onDismissLocationError: () => void;
  onChangeRouteProfile: (profile: RouteProfile) => void;
  onToggleRoundTrip: () => void;
  onSelectAlternative: (altId: string) => void;
  onOptimizeOrder: () => void;
  onRetryRoute: () => void;
  onQuickFlagRoute: (category: PathReportCategory) => void;
  isWalkMode?: boolean;
  swappingStopId?: string | null;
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
  onReplayLastSpeech: (text: string) => void;
  onStopSpeech: () => void;
  onToggleMute: () => void;
  onResetTour: () => void;
  onSubmitPrompt: (text: string, meta?: { lowConfidence?: boolean }) => void;
  onUndoRemoveStop?: (stop: LandmarkStop, messageId: string) => void;
  onSubmitWrongResultFeedback?: (
    message: GuideMessage,
    type: WrongResultFeedbackType
  ) => void;
  onChangePreferences: (next: UserPreferences) => void;
  onChangeAiProvider: (provider: AiProviderId) => void;
  onApplyAndPlanWithPreferences: () => void;
  onPreviewVoice: (voiceName: GuideVoiceName) => void;
  onSaveCurrentTour: (title: string) => void;
  onLoadTour: (tour: SavedTourPlan, openTab?: 'route' | 'chat') => void;
  onToggleFavoriteTour: (tourId: string) => void;
  onRenameSavedTour: (tourId: string, title: string) => void;
  onDeleteSavedTour: (tourId: string) => void;
};

function snapToHeightPx(snap: MobileSheetSnap, viewportH: number): number {
  if (snap === 'peek') return 148;
  if (snap === 'half') return Math.round(Math.max(360, viewportH * 0.5));
  return Math.round(Math.max(480, viewportH * 0.86));
}

export function TourSidebar({
  subView,
  onChangeSubView,
  activeTab,
  onChangeActiveTab,
  mobileSheetSnap,
  onChangeMobileSheetSnap,
  currentArea,
  hasActiveLocation,
  onClearManualPin,
  stops,
  candidateOptions,
  hoveredOptionId,
  onHoverOption,
  onSelectCandidateOption,
  onInspectCandidateOption,
  onAddAllCandidateOptions,
  onShowAlternativeOptions,
  onDismissCandidateOptions,
  selectedStopId,
  messages,
  preferences,
  capabilities,
  savedTours,
  followUpSuggestions,
  routeProfile,
  isRoundTrip,
  routeSummary,
  routeError,
  isRouting,
  tourTheme,
  language,
  isBusy,
  isPlayingAudio,
  isMuted,
  errorMessage,
  preferredAiProvider,
  nearbyPlaces,
  nearbyCategory,
  isLoadingNearby,
  showNearbyPins,
  canSearchMovedArea,
  referenceCenter,
  onChangeNearbyCategory,
  onRefreshNearby,
  onToggleShowNearbyPins,
  onAddPlaceToMainRoute,
  onFocusNearbyPlace,
  onToggleDesktopCollapse,
  locationFix,
  isPickingStartPin,
  isAddingStopOnMap,
  isLocating,
  isRefiningGps,
  locationError,
  justSavedLabel,
  activeReportsCount,
  showReportsOnMap,
  onToggleShowReportsOnMap,
  onRequestLocation,
  onRefreshLocation,
  onTogglePickStartPin,
  onToggleAddStopOnMap,
  onRecenterUser,
  onMoveStartNearFirstStop,
  onDismissLocationError,
  onChangeRouteProfile,
  onToggleRoundTrip,
  onSelectAlternative,
  onOptimizeOrder,
  onRetryRoute,
  onQuickFlagRoute,
  isWalkMode,
  swappingStopId,
  onToggleWalkMode,
  onPlanStartEndJourney,
  onSwapStop,
  onSelectStop,
  onToggleVisited,
  onMoveStop,
  onRemoveStop,
  onReplayLastSpeech,
  onStopSpeech,
  onToggleMute,
  onResetTour,
  onSubmitPrompt,
  onUndoRemoveStop,
  onSubmitWrongResultFeedback,
  onChangePreferences,
  onChangeAiProvider,
  onApplyAndPlanWithPreferences,
  onPreviewVoice,
  onSaveCurrentTour,
  onLoadTour,
  onToggleFavoriteTour,
  onRenameSavedTour,
  onDeleteSavedTour,
}: TourSidebarProps) {
  const [dismissedCoarseKey, setDismissedCoarseKey] = useState<string | null>(null);
  const [dismissedProviderNotice, setDismissedProviderNotice] = useState(false);
  const [openFeedbackMsgId, setOpenFeedbackMsgId] = useState<string | null>(null);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  const [dragHeightPx, setDragHeightPx] = useState<number | null>(null);
  const dragStateRef = useRef<{
    startY: number;
    startHeight: number;
    lastY: number;
    lastTime: number;
    moved: boolean;
  } | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 767px)');
    const sync = () => setIsMobileViewport(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  const userLocation = locationFix?.position ?? null;
  const locationSource = locationFix?.source ?? null;
  const coarseKey =
    locationFix?.source === 'gps' &&
    (locationFix.tier === 'coarse' || locationFix.accuracyMeters > 80)
      ? `${locationFix.position.lat.toFixed(2)},${locationFix.position.lng.toFixed(2)}`
      : null;
  const showCoarseNotice = Boolean(coarseKey && coarseKey !== dismissedCoarseKey);
  const accText =
    locationFix?.source === 'gps' ? formatLocationAccuracy(locationFix.accuracyMeters) : null;

  const {
    isRecording,
    isTranscribing,
    recordingError,
    isQuotaError,
    useBrowserMic,
    isBrowserMicSupported,
    liveTranscript,
    clearRecordingError,
    setUseBrowserMic,
    enableBrowserMicAndListen,
    startRecording,
    toggleRecording,
  } = useVoiceRecorder({
    isBusy,
    preferredProvider: preferredAiProvider,
    onSubmitPrompt,
  });

  useEffect(() => {
    if (subView === 'main' && activeTab === 'chat' && (!isMobileViewport || mobileSheetSnap !== 'peek')) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [activeTab, isBusy, isMobileViewport, messages.length, mobileSheetSnap, subView]);

  const handleEnterVoiceAndListen = () => {
    clearRecordingError();
    onChangeSubView('main');
    onChangeActiveTab('voice');
    if (isMobileViewport && mobileSheetSnap === 'peek') onChangeMobileSheetSnap('half');
    void startRecording();
  };

  // Draggable mobile bottom sheet pointer handlers (1:1 finger tracking + velocity snap)
  const handleSheetPointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (window.innerWidth >= 768) return;
    const vh = window.innerHeight;
    const startH = snapToHeightPx(mobileSheetSnap, vh);
    dragStateRef.current = {
      startY: ev.clientY,
      startHeight: startH,
      lastY: ev.clientY,
      lastTime: performance.now(),
      moved: false,
    };
    ev.currentTarget.setPointerCapture(ev.pointerId);
  };

  const handleSheetPointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state) return;
    const deltaY = state.startY - ev.clientY;
    if (Math.abs(deltaY) > 6) {
      state.moved = true;
    }
    if (!state.moved) return;
    const vh = window.innerHeight;
    const minH = 128;
    const maxH = Math.round(vh * 0.9);
    const nextH = Math.max(minH, Math.min(maxH, state.startHeight + deltaY));
    state.lastY = ev.clientY;
    state.lastTime = performance.now();
    setDragHeightPx(nextH);
  };

  const handleSheetPointerEnd = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state) return;
    dragStateRef.current = null;
    try {
      ev.currentTarget.releasePointerCapture(ev.pointerId);
    } catch {
      // ignore if already released
    }

    const vh = window.innerHeight;
    if (!state.moved) {
      // Quick tap on handle cycles: peek -> half -> full -> peek
      const next: MobileSheetSnap =
        mobileSheetSnap === 'peek'
          ? 'half'
          : mobileSheetSnap === 'half'
            ? 'full'
            : 'peek';
      setDragHeightPx(null);
      onChangeMobileSheetSnap(next);
      return;
    }

    const finalH = dragHeightPx ?? state.startHeight;
    const dt = Math.max(16, performance.now() - state.lastTime);
    const velocityUp = (state.startY - ev.clientY) / dt;

    const peekH = snapToHeightPx('peek', vh);
    const halfH = snapToHeightPx('half', vh);
    const fullH = snapToHeightPx('full', vh);

    let target: MobileSheetSnap;
    if (velocityUp > 0.65) {
      target = mobileSheetSnap === 'peek' ? 'half' : 'full';
    } else if (velocityUp < -0.65) {
      target = mobileSheetSnap === 'full' ? 'half' : 'peek';
    } else {
      const distPeek = Math.abs(finalH - peekH);
      const distHalf = Math.abs(finalH - halfH);
      const distFull = Math.abs(finalH - fullH);
      if (distPeek <= distHalf && distPeek <= distFull) target = 'peek';
      else if (distHalf <= distFull) target = 'half';
      else target = 'full';
    }

    setDragHeightPx(null);
    onChangeMobileSheetSnap(target);
  };

  const isPeekMobile = isMobileViewport && mobileSheetSnap === 'peek' && dragHeightPx === null;
  const mobileHeightClass =
    mobileSheetSnap === 'peek'
      ? 'h-auto'
      : mobileSheetSnap === 'half'
        ? 'h-[50dvh]'
        : 'h-[86dvh]';

  const quickRouteSwapProfile: RouteProfile =
    routeProfile === 'quiet' ? 'lively' : 'quiet';

  return (
    <section
      aria-label="Wayfarer companion"
      data-testid="wayfarer-panel"
      data-mobile-snap={mobileSheetSnap}
      style={dragHeightPx !== null ? { height: `${dragHeightPx}px` } : undefined}
      className={`absolute z-30 left-0 right-0 bottom-0 md:left-4 md:right-auto md:top-4 md:bottom-4 md:w-[384px] md:h-auto flex flex-col bg-white/96 backdrop-blur-xl border-t md:border border-slate-200/85 rounded-t-3xl md:rounded-3xl shadow-[0_-8px_32px_-8px_rgba(15,23,42,0.14)] md:shadow-[0_16px_48px_-16px_rgba(15,23,42,0.18)] overflow-hidden ${
        dragHeightPx === null
          ? 'transition-[height] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]'
          : ''
      } ${mobileHeightClass}`}
    >
      {/* Mobile Draggable Grab Handle */}
      <div
        role="button"
        tabIndex={0}
        data-testid="mobile-sheet-handle"
        aria-label={
          mobileSheetSnap === 'peek'
            ? 'Expand companion panel'
            : mobileSheetSnap === 'half'
              ? 'Expand to full height'
              : 'Collapse to map view'
        }
        onPointerDown={handleSheetPointerDown}
        onPointerMove={handleSheetPointerMove}
        onPointerUp={handleSheetPointerEnd}
        onPointerCancel={handleSheetPointerEnd}
        onKeyDown={(ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            onChangeMobileSheetSnap(
              mobileSheetSnap === 'peek'
                ? 'half'
                : mobileSheetSnap === 'half'
                  ? 'full'
                  : 'peek'
            );
          }
        }}
        className="md:hidden pt-2.5 pb-1.5 flex items-center justify-center touch-none cursor-grab active:cursor-grabbing shrink-0 select-none"
      >
        <span className="w-10 h-1 rounded-full bg-slate-300" aria-hidden="true" />
      </div>

      {/* Compact, Clean Header */}
      <div className="px-4 py-2 md:py-3.5 flex items-center justify-between gap-2 shrink-0">
        {subView !== 'main' ? (
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => onChangeSubView('main')}
              aria-label="Back to Wayfarer"
              className="w-9 h-9 -ml-1.5 rounded-xl inline-flex items-center justify-center text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <h2 className="font-display text-sm font-bold text-slate-900 truncate">
              {subView === 'settings' ? 'Preferences' : 'Saved Walks'}
            </h2>
          </div>
        ) : (
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src={WAYFARER_EMBLEM}
              alt="Wayfarer"
              referrerPolicy="no-referrer"
              className="w-8 h-8 md:w-9 md:h-9 rounded-xl object-cover shrink-0"
            />
            <div className="min-w-0">
              <div className="font-display text-sm font-bold text-slate-900 leading-tight truncate">
                Wayfarer
              </div>
              <div className="text-xs text-slate-500 leading-tight truncate flex items-center gap-1 mt-0.5">
                <span data-testid="header-area-label" className="truncate">
                  {currentArea || 'No location set'}
                </span>
                {locationSource === 'manual' && onClearManualPin && (
                  <button
                    type="button"
                    data-testid="clear-manual-pin-btn"
                    onClick={onClearManualPin}
                    className="text-[11px] font-medium text-sky-700 hover:text-sky-900 underline shrink-0 ml-0.5"
                  >
                    Clear pin
                  </button>
                )}
                {isRefiningGps && (
                  <span className="text-sky-600 shrink-0">· Refining GPS</span>
                )}
                {!isRefiningGps && language && language !== 'English' && (
                  <span className="shrink-0">· {language}</span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Right Header Controls */}
        <div className="flex items-center gap-0.5 shrink-0">
          {!isPeekMobile && (
            <button
              type="button"
              data-testid="mobile-view-map-btn"
              onClick={() => {
                onChangeSubView('main');
                onChangeMobileSheetSnap('peek');
              }}
              aria-label="Show full map"
              className="md:hidden h-9 px-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold inline-flex items-center gap-1 transition-colors mr-0.5 whitespace-nowrap"
            >
              <MapIcon className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
              Map
            </button>
          )}

          <button
            type="button"
            onClick={onToggleMute}
            aria-label={isMuted ? 'Unmute voice' : 'Mute voice'}
            title={isMuted ? 'Sound muted' : 'Sound on'}
            className="h-9 w-9 md:h-8 md:w-8 rounded-xl inline-flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
          >
            {isMuted ? (
              <VolumeX className="w-4 h-4 text-slate-400" aria-hidden="true" />
            ) : (
              <Volume2 className="w-4 h-4 text-teal-700" aria-hidden="true" />
            )}
          </button>

          {(stops.length > 0 || messages.length > 0) && (
            <button
              type="button"
              onClick={onResetTour}
              aria-label="Start new walk"
              title="Clear chat & route"
              className="hidden md:inline-flex h-8 w-8 rounded-xl items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const next = subView === 'saved' ? 'main' : 'saved';
              onChangeSubView(next);
              if (next === 'saved' && mobileSheetSnap === 'peek') {
                onChangeMobileSheetSnap('half');
              }
            }}
            aria-label="Saved walks"
            aria-pressed={subView === 'saved'}
            title="Saved walks"
            className={`h-9 md:h-8 px-2 rounded-xl inline-flex items-center gap-1 text-xs font-medium transition-colors ${
              subView === 'saved'
                ? 'bg-slate-900 text-white'
                : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Bookmark className="w-4 h-4" aria-hidden="true" />
            {savedTours.length > 0 && (
              <span className="font-mono-nums text-[11px]">{savedTours.length}</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              const next = subView === 'settings' ? 'main' : 'settings';
              onChangeSubView(next);
              if (next === 'settings' && mobileSheetSnap === 'peek') {
                onChangeMobileSheetSnap('half');
              }
            }}
            aria-label="Preferences"
            aria-pressed={subView === 'settings'}
            title="Preferences"
            className={`h-9 w-9 md:h-8 md:w-8 rounded-xl inline-flex items-center justify-center transition-colors ${
              subView === 'settings'
                ? 'bg-slate-900 text-white'
                : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Settings className="w-4 h-4" aria-hidden="true" />
          </button>

          {onToggleDesktopCollapse && (
            <button
              type="button"
              onClick={onToggleDesktopCollapse}
              aria-label="Hide panel to focus on map"
              title="Focus on map"
              className="hidden md:inline-flex h-8 w-8 rounded-xl items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition-colors"
            >
              <MapIcon className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* Clean 4-Tab Switcher: Chat | Nearby | Route | Voice */}
      {subView === 'main' && (
        <div className="px-4 pb-2.5 shrink-0">
          <div
            role="tablist"
            aria-label="Workspace sections"
            className="grid grid-cols-4 gap-1 p-1 bg-slate-100 rounded-2xl"
          >
            <button
              type="button"
              role="tab"
              data-testid="tab-chat"
              aria-selected={activeTab === 'chat'}
              onClick={() => {
                onChangeActiveTab('chat');
                if (isMobileViewport && mobileSheetSnap === 'peek') onChangeMobileSheetSnap('half');
              }}
              className={`py-2 px-1.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 transition-all whitespace-nowrap shrink-0 ${
                activeTab === 'chat'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <MessageSquare className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Chat</span>
            </button>

            <button
              type="button"
              role="tab"
              data-testid="tab-nearby"
              aria-selected={activeTab === 'nearby'}
              onClick={() => {
                onChangeActiveTab('nearby');
                if (isMobileViewport && mobileSheetSnap === 'peek') onChangeMobileSheetSnap('half');
              }}
              className={`py-2 px-1.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 transition-all whitespace-nowrap shrink-0 ${
                activeTab === 'nearby'
                  ? 'bg-white text-teal-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <Compass className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Nearby</span>
            </button>

            <button
              type="button"
              role="tab"
              data-testid="tab-route"
              aria-selected={activeTab === 'route'}
              onClick={() => {
                onChangeActiveTab('route');
                if (isMobileViewport && mobileSheetSnap === 'peek') onChangeMobileSheetSnap('half');
              }}
              className={`py-2 px-1.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 transition-all whitespace-nowrap shrink-0 ${
                activeTab === 'route'
                  ? 'bg-white text-teal-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <RouteIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>
                Route{stops.length > 0 ? ` · ${stops.length}` : ''}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              data-testid="tab-voice"
              aria-selected={activeTab === 'voice'}
              onClick={() => {
                clearRecordingError();
                onChangeActiveTab('voice');
                if (isMobileViewport && mobileSheetSnap === 'peek') onChangeMobileSheetSnap('half');
              }}
              className={`py-2 px-1.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 transition-all whitespace-nowrap shrink-0 ${
                activeTab === 'voice'
                  ? 'bg-white text-teal-800 shadow-sm'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              <Mic className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Voice</span>
            </button>
          </div>
        </div>
      )}

      {/* Scrollable Body (Hidden in mobile peek so map gets ~80% of screen!) */}
      <div
        className={`flex-1 flex-col min-h-0 overflow-y-auto wayfarer-scroll px-4 pb-3 pt-1 space-y-3 border-t border-slate-100 ${
          isPeekMobile ? 'hidden md:flex' : 'flex'
        }`}
      >
        {errorMessage && (
          <div
            role="alert"
            className="px-3 py-2.5 rounded-2xl bg-rose-50 text-xs text-rose-800 shrink-0"
          >
            {errorMessage}
          </div>
        )}

        {locationError && (
          <div
            role="status"
            className="flex items-start justify-between gap-2 px-3 py-2.5 rounded-2xl bg-amber-50 text-xs text-amber-900 shrink-0"
          >
            <div className="space-y-1">
              <span className="block leading-snug">{locationError}</span>
              <button
                type="button"
                onClick={onTogglePickStartPin}
                className="inline-flex items-center gap-1 font-semibold text-amber-950 underline"
              >
                <MapPin className="w-3 h-3" aria-hidden="true" />
                Place my location on map
              </button>
            </div>
            <button
              type="button"
              onClick={onDismissLocationError}
              aria-label="Dismiss location notice"
              className="p-0.5 rounded text-amber-700 hover:text-amber-950 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Slim Coarse ISP / Wi-Fi Notice */}
        {showCoarseNotice && (
          <div
            role="status"
            data-testid="coarse-location-banner"
            className="px-3 py-2.5 rounded-2xl bg-amber-50/90 text-xs text-amber-950 space-y-1.5 shrink-0"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="leading-snug">
                Approximate Wi-Fi/ISP location ({accText}). Wrong city or spot? Search above or adjust your pin.
              </span>
              <button
                type="button"
                onClick={() => setDismissedCoarseKey(coarseKey)}
                aria-label="Dismiss approximate location notice"
                className="p-0.5 text-amber-700 hover:text-amber-950 shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex items-center gap-3 text-[11px]">
              <button
                type="button"
                onClick={onTogglePickStartPin}
                className="font-semibold text-amber-950 underline"
              >
                {isPickingStartPin ? 'Tap map...' : 'Adjust my pin'}
              </button>
              <button
                type="button"
                disabled={isLocating}
                onClick={onRefreshLocation}
                className="inline-flex items-center gap-1 font-medium text-amber-800 hover:text-amber-950 disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 ${isLocating || isRefiningGps ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                Retry GPS
              </button>
            </div>
          </div>
        )}

        {justSavedLabel && subView === 'main' && (
          <div
            role="status"
            className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-teal-50 text-xs text-teal-900 shrink-0"
          >
            <span className="inline-flex items-center gap-1.5 font-medium truncate">
              <Check className="w-3.5 h-3.5 text-teal-700 shrink-0" />
              Saved &ldquo;{justSavedLabel}&rdquo;
            </span>
            <button
              type="button"
              onClick={() => onChangeSubView('saved')}
              className="font-semibold text-teal-800 underline shrink-0"
            >
              View
            </button>
          </div>
        )}

        {/* Sub-view 1: Settings */}
        {subView === 'settings' && (
          <PersonalizePanel
            preferences={preferences}
            capabilities={capabilities}
            preferredAiProvider={preferredAiProvider}
            isBusy={isBusy}
            onChangePreferences={onChangePreferences}
            onChangeAiProvider={onChangeAiProvider}
            onApplyAndPlan={() => {
              onChangeSubView('main');
              onChangeActiveTab('chat');
              onApplyAndPlanWithPreferences();
            }}
            onPreviewVoice={onPreviewVoice}
          />
        )}

        {/* Main Tab: Nearby Places */}
        {subView === 'main' && activeTab === 'nearby' && (
          <NearbyPlacesPanel
            places={nearbyPlaces}
            category={nearbyCategory}
            isLoading={isLoadingNearby}
            hasActiveLocation={Boolean(hasActiveLocation)}
            currentArea={currentArea}
            userLocation={userLocation}
            referenceCenter={referenceCenter}
            stops={stops}
            showNearbyPins={showNearbyPins}
            isLocating={isLocating}
            canSearchMovedArea={canSearchMovedArea}
            onChangeCategory={onChangeNearbyCategory}
            onRefreshArea={onRefreshNearby}
            onToggleShowNearbyPins={onToggleShowNearbyPins}
            onAddToMainRoute={onAddPlaceToMainRoute}
            onFocusPlace={onFocusNearbyPlace}
            onRequestLocation={onRequestLocation}
          />
        )}

        {/* Sub-view 2: Saved Walks */}
        {subView === 'saved' && (
          <SavedToursPanel
            savedTours={savedTours}
            currentStops={stops}
            currentArea={currentArea}
            tourTheme={tourTheme}
            onSaveCurrentTour={onSaveCurrentTour}
            onLoadTour={onLoadTour}
            onToggleFavorite={onToggleFavoriteTour}
            onRenameTour={onRenameSavedTour}
            onDeleteTour={onDeleteSavedTour}
            onGoToRouteTab={() => {
              onChangeSubView('main');
              onChangeActiveTab('route');
            }}
          />
        )}

        {/* Main Tab: Route */}
        {subView === 'main' && activeTab === 'route' && (
          <RouteManagerPanel
            stops={stops}
            selectedStopId={selectedStopId}
            currentArea={currentArea}
            tourTheme={tourTheme}
            routeProfile={routeProfile}
            isRoundTrip={isRoundTrip}
            routeSummary={routeSummary}
            routeError={routeError}
            isRouting={isRouting}
            userLocation={userLocation}
            locationSource={locationSource}
            isAddingStopOnMap={isAddingStopOnMap}
            isBusy={isBusy}
            isWalkMode={isWalkMode}
            swappingStopId={swappingStopId}
            activeReportsCount={activeReportsCount}
            showReportsOnMap={showReportsOnMap}
            onToggleShowReportsOnMap={onToggleShowReportsOnMap}
            onChangeProfile={onChangeRouteProfile}
            onToggleRoundTrip={onToggleRoundTrip}
            onSelectAlternative={onSelectAlternative}
            onOptimizeOrder={onOptimizeOrder}
            onToggleAddStopOnMap={onToggleAddStopOnMap}
            onToggleWalkMode={onToggleWalkMode}
            onPlanStartEndJourney={onPlanStartEndJourney}
            onSwapStop={onSwapStop}
            onSelectStop={onSelectStop}
            onToggleVisited={onToggleVisited}
            onMoveStop={onMoveStop}
            onRemoveStop={onRemoveStop}
            onSaveTour={onSaveCurrentTour}
            onRetryRoute={onRetryRoute}
            onQuickFlagRoute={onQuickFlagRoute}
            onReadDirectionsAloud={onReplayLastSpeech}
            onTogglePickStartPin={onTogglePickStartPin}
            onRequestLocation={onRequestLocation}
            onRecenterUser={onRecenterUser}
            onMoveStartNearFirstStop={onMoveStartNearFirstStop}
          />
        )}

        {/* Main Tab: Voice */}
        {subView === 'main' && activeTab === 'voice' && (
          <VoiceModeSurface
            currentArea={currentArea}
            stopsCount={stops.length}
            isBusy={isBusy}
            isPlayingAudio={isPlayingAudio}
            isRecording={isRecording}
            isTranscribing={isTranscribing}
            recordingError={recordingError}
            isQuotaError={isQuotaError}
            useBrowserMic={useBrowserMic}
            isBrowserMicSupported={isBrowserMicSupported}
            liveTranscript={liveTranscript}
            onUseBrowserMic={enableBrowserMicAndListen}
            onUseCloudMic={() => {
              setUseBrowserMic(false);
              clearRecordingError();
            }}
            onToggleRecording={toggleRecording}
            onStopAudio={onStopSpeech}
            onSwitchToChat={() => onChangeActiveTab('chat')}
          />
        )}

        {/* Main Tab: Chat */}
        {subView === 'main' && activeTab === 'chat' && (
          <div className="flex-1 flex flex-col min-h-0 space-y-3 pt-1">
            {routeError && (
              <div
                role="status"
                className="flex items-start justify-between gap-2 px-3 py-2 rounded-2xl bg-amber-50 text-xs text-amber-900 shrink-0"
              >
                <span>{routeError}</span>
                <button
                  type="button"
                  onClick={onRetryRoute}
                  className="font-semibold underline shrink-0"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Slim 1-Row Active Route Bar inside Chat */}
            {stops.length > 0 && (
              <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-slate-50 shrink-0">
                <button
                  type="button"
                  onClick={() => onChangeActiveTab('route')}
                  className="flex items-center gap-2.5 min-w-0 text-left flex-1"
                >
                  <span className="w-6 h-6 rounded-full bg-teal-700 text-white text-xs font-mono-nums font-semibold flex items-center justify-center shrink-0">
                    {stops.length === 1 ? (
                      <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      stops.length
                    )}
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-display font-bold text-slate-900 truncate">
                      {stops.length === 1 ? stops[0].name : tourTheme || 'Active walk'}
                    </div>
                    <div className="text-[11px] font-mono-nums text-slate-500 truncate">
                      {routeSummary
                        ? `${formatDistance(routeSummary.distanceMeters)} · ${formatDuration(routeSummary.durationMillis)} · ${ROUTE_PROFILE_META[routeProfile].shortLabel}`
                        : stops.length === 1 && typeof stops[0].legDistanceMeters === 'number'
                          ? `${formatDistance(stops[0].legDistanceMeters)} · ~${stops[0].walkingMinutesFromPrev ?? 1} min · ${ROUTE_PROFILE_META[routeProfile].shortLabel}`
                          : `${ROUTE_PROFILE_META[routeProfile].shortLabel} · ${stops.length === 1 ? 'Direct route' : `${stops.length} stops`}`}
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={onToggleWalkMode}
                  className={`h-7 px-2.5 rounded-xl text-[11px] font-semibold shadow-xs transition-colors whitespace-nowrap shrink-0 ${
                    isWalkMode
                      ? 'bg-slate-900 text-white hover:bg-slate-800'
                      : 'bg-teal-700 text-white hover:bg-teal-800'
                  }`}
                >
                  {isWalkMode ? 'Walking' : 'Start Walk'}
                </button>
                <button
                  type="button"
                  onClick={() => onChangeRouteProfile(quickRouteSwapProfile)}
                  className="h-7 px-2 rounded-xl bg-white text-[11px] font-semibold text-teal-800 hover:bg-teal-50 shadow-xs transition-colors whitespace-nowrap shrink-0"
                >
                  {routeProfile === 'quiet' ? 'Lively' : 'Silent'}
                </button>
              </div>
            )}

            {/* Slim choosing-destination notice when comparing options (non-destructive for multi-stop tourists!) */}
            {candidateOptions.length > 0 && (
              <div
                data-testid="choose-option-banner"
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-slate-900 text-white text-xs shrink-0"
              >
                <span className="truncate font-medium">
                  {candidateOptions.length} {candidateOptions.length === 1 ? 'option' : 'options'} on map
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {onAddAllCandidateOptions && candidateOptions.length > 1 && (
                    <button
                      type="button"
                      onClick={onAddAllCandidateOptions}
                      className="px-2 py-0.5 rounded-lg bg-teal-500 hover:bg-teal-400 text-slate-950 text-[11px] font-bold whitespace-nowrap transition-colors"
                    >
                      + Add all
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onDismissCandidateOptions}
                    aria-label="Clear unselected options"
                    className="px-2 py-0.5 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    Clear
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {/* Conversation */}
            <div className="flex-1 space-y-2.5">
              {messages.length === 0 ? (
                <div className="py-4 px-1 space-y-3">
                  {hasActiveLocation && currentArea ? (
                    <p className="text-sm text-slate-600 leading-relaxed">
                      Where would you like to walk around{' '}
                      <span className="font-semibold text-slate-900">{currentArea}</span>? Ask for
                      a direct spot like{' '}
                      <span className="text-slate-900">&ldquo;nearest pharmacy&rdquo;</span>,
                      explore places to visit, or say{' '}
                      <span className="text-slate-900">&ldquo;silent&rdquo;</span> or{' '}
                      <span className="text-slate-900">&ldquo;crowded route&rdquo;</span>.
                    </p>
                  ) : (
                    <p className="text-sm text-slate-600 leading-relaxed">
                      Choose where to walk — share your live location, search any place above, or
                      name a city in chat.
                    </p>
                  )}
                  {!userLocation && (
                    <button
                      type="button"
                      data-testid="empty-use-live-location-btn"
                      onClick={onRequestLocation}
                      disabled={isLocating}
                      className="inline-flex items-center gap-2 h-10 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-xs font-semibold transition-colors whitespace-nowrap"
                    >
                      <LocateFixed
                        className={`w-4 h-4 ${isLocating ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{isLocating ? 'Finding location...' : 'Use live location'}</span>
                    </button>
                  )}
                  <div className="pt-1 flex flex-wrap gap-1.5">
                    {[
                      'Nearest pharmacy',
                      'Cafes nearby',
                      'Temples & sights',
                      'Parks nearby',
                      'Must-see walk',
                    ].map((quickPrompt) => (
                      <button
                        key={quickPrompt}
                        type="button"
                        disabled={isBusy}
                        onClick={() => onSubmitPrompt(quickPrompt)}
                        className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-teal-50 text-slate-700 hover:text-teal-900 text-xs font-medium transition-colors"
                      >
                        {quickPrompt}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {messages.map((msg) => {
                    const isUser = msg.role === 'user';
                    const hasActiveOptions =
                      !isUser && msg.options && msg.options.length > 0 && !msg.selectedOptionId;
                    const selectedOpt =
                      !isUser && msg.options && msg.selectedOptionId
                        ? msg.options.find((o) => o.id === msg.selectedOptionId) ?? null
                        : null;
                    const hasAltBackups =
                      !isUser &&
                      msg.resultMode === 'single' &&
                      msg.alternativeOptions &&
                      msg.alternativeOptions.length > 0 &&
                      !msg.options;

                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${isUser ? 'items-end' : 'items-start'} gap-1.5`}
                      >
                        <div
                          className={`max-w-[90%] px-3.5 py-2.5 rounded-2xl text-[13px] leading-relaxed ${
                            isUser
                              ? 'bg-teal-700 text-white rounded-br-md'
                              : 'bg-slate-100 text-slate-800 rounded-bl-md'
                          }`}
                        >
                          <p>{msg.text}</p>
                          {!isUser && msg.transitSuggestion?.recommended && (
                            <p
                              data-testid="chat-transit-suggestion"
                              className="mt-1.5 pt-1.5 border-t border-amber-200/70 text-[11px] text-amber-900 leading-snug"
                            >
                              {msg.transitSuggestion.reason}
                            </p>
                          )}
                          {!isUser && msg.groups && msg.groups.length > 0 && (
                            <div className="mt-1.5 pt-1.5 border-t border-slate-200/70 space-y-0.5 text-[11px] text-slate-600">
                              {msg.groups.map((grp) => (
                                <div key={grp.id} className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-slate-800">{grp.label}</span>
                                  <span className="font-mono-nums">
                                    {grp.stopIds.length} stops · {formatDistance(grp.totalDistanceMeters)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                          {!isUser && msg.routeActionApplied && (
                            <div className="mt-1.5 pt-1.5 border-t border-slate-200/70 flex items-center justify-between gap-2 text-[11px] font-medium text-teal-800">
                              <span>{msg.routeActionApplied}</span>
                              {msg.undoRemoveStop && onUndoRemoveStop && (
                                <button
                                  type="button"
                                  data-testid="undo-remove-stop-btn"
                                  onClick={() => onUndoRemoveStop(msg.undoRemoveStop!, msg.id)}
                                  className="px-2 py-0.5 rounded-lg bg-white border border-teal-200 text-teal-900 font-semibold hover:bg-teal-50 shrink-0"
                                >
                                  Undo
                                </button>
                              )}
                            </div>
                          )}
                          {!isUser && !msg.routeActionApplied && msg.undoRemoveStop && onUndoRemoveStop && (
                            <div className="mt-1.5 pt-1.5 border-t border-slate-200/70 flex items-center justify-end">
                              <button
                                type="button"
                                data-testid="undo-remove-stop-btn"
                                onClick={() => onUndoRemoveStop(msg.undoRemoveStop!, msg.id)}
                                className="px-2 py-0.5 rounded-lg bg-white border border-teal-200 text-[11px] text-teal-900 font-semibold hover:bg-teal-50"
                              >
                                Undo remove {msg.undoRemoveStop.name}
                              </button>
                            </div>
                          )}
                          {!isUser && msg.providerNotice && !dismissedProviderNotice && (
                            <div className="mt-1.5 pt-1.5 border-t border-amber-200/80 flex items-center justify-between gap-2 text-[11px] text-amber-900">
                              <span className="truncate">
                                Free Local AI active —{' '}
                                <button
                                  type="button"
                                  onClick={() => onChangeSubView('settings')}
                                  className="font-semibold underline hover:text-amber-950"
                                >
                                  Update Groq key
                                </button>
                              </span>
                              <button
                                type="button"
                                onClick={() => setDismissedProviderNotice(true)}
                                aria-label="Dismiss AI notice"
                                className="p-0.5 text-amber-700 hover:text-amber-950 shrink-0"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                          {!isUser && selectedOpt && msg.options && msg.options.length > 1 && (
                            <div className="mt-2 pt-2 border-t border-slate-200/80 flex items-center justify-between gap-2 text-[11px]">
                              <span className="inline-flex items-center gap-1 font-semibold text-teal-800 truncate">
                                <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
                                <span className="truncate">Focused on {selectedOpt.name}</span>
                              </span>
                              <button
                                type="button"
                                data-testid="change-option-btn"
                                onClick={() => onShowAlternativeOptions(msg.options!, msg.id)}
                                className="font-semibold text-slate-500 hover:text-slate-900 underline whitespace-nowrap shrink-0"
                              >
                                Change
                              </button>
                            </div>
                          )}
                          {!isUser && (
                            <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-2.5">
                                {hasAltBackups && (
                                  <button
                                    type="button"
                                    data-testid="show-other-nearby-btn"
                                    onClick={() =>
                                      onShowAlternativeOptions(msg.alternativeOptions!, msg.id)
                                    }
                                    className="text-[11px] font-medium text-slate-500 hover:text-teal-700 underline underline-offset-2 whitespace-nowrap"
                                  >
                                    Show {msg.alternativeOptions!.length} other nearby
                                  </button>
                                )}
                                {!msg.wrongResultDismissed &&
                                  msg.intent === 'recommendations' &&
                                  msg.originalQuery &&
                                  onSubmitWrongResultFeedback && (
                                    <button
                                      type="button"
                                      data-testid="wrong-result-toggle-btn"
                                      onClick={() =>
                                        setOpenFeedbackMsgId((prev) =>
                                          prev === msg.id ? null : msg.id
                                        )
                                      }
                                      className="text-[11px] font-medium text-slate-500 hover:text-rose-700 underline underline-offset-2 whitespace-nowrap"
                                    >
                                      Wrong result? Tell me
                                    </button>
                                  )}
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  isPlayingAudio
                                    ? onStopSpeech()
                                    : onReplayLastSpeech(msg.text)
                                }
                                aria-label={
                                  isPlayingAudio ? 'Stop audio' : 'Play message aloud'
                                }
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-teal-700 ml-auto"
                              >
                                {isPlayingAudio ? (
                                  <>
                                    <VolumeX className="w-3 h-3" />
                                    <span>Stop</span>
                                  </>
                                ) : (
                                  <>
                                    <Volume2 className="w-3 h-3" />
                                    <span>Listen</span>
                                  </>
                                )}
                              </button>
                            </div>
                          )}
                          {!isUser &&
                            openFeedbackMsgId === msg.id &&
                            !msg.wrongResultDismissed &&
                            onSubmitWrongResultFeedback && (
                              <div
                                data-testid="wrong-result-options"
                                className="mt-2 pt-2 border-t border-slate-200/80 flex flex-wrap gap-1.5"
                              >
                                {(
                                  [
                                    ['wrong_type', 'Wrong type'],
                                    ['too_far', 'Too far'],
                                    ['too_local_junction', 'Too local / junction'],
                                    ['already_visited', 'Already visited'],
                                  ] as Array<[WrongResultFeedbackType, string]>
                                ).map(([fType, label]) => (
                                  <button
                                    key={fType}
                                    type="button"
                                    disabled={isBusy}
                                    data-testid={`wrong-result-${fType}`}
                                    onClick={() => {
                                      setOpenFeedbackMsgId(null);
                                      onSubmitWrongResultFeedback(msg, fType);
                                    }}
                                    className="px-2 py-1 rounded-lg bg-white border border-slate-200 hover:border-teal-600 hover:text-teal-800 text-[11px] font-medium text-slate-700 transition-colors"
                                  >
                                    {label}
                                  </button>
                                ))}
                              </div>
                            )}
                        </div>

                        {/* Unrouted Pickable Options List (auto-clears when user selects one!) */}
                        {hasActiveOptions && (
                          <div
                            data-testid="candidate-options-list"
                            className="w-full divide-y divide-slate-100 rounded-2xl border border-slate-200/80 bg-white overflow-hidden"
                          >
                            {msg.options!.map((opt, idx) => {
                              const letter = String.fromCharCode(65 + idx);
                              const isHovered = hoveredOptionId === opt.id;
                              return (
                                <div
                                  key={opt.id}
                                  onMouseEnter={() => onHoverOption(opt.id)}
                                  onMouseLeave={() => onHoverOption(null)}
                                  className={`w-full flex items-center gap-2 px-3 py-2 text-left transition-colors ${
                                    isHovered ? 'bg-teal-50/70' : 'hover:bg-slate-50'
                                  }`}
                                >
                                  <button
                                    type="button"
                                    data-testid={`candidate-option-${idx}`}
                                    onClick={() =>
                                      onInspectCandidateOption
                                        ? onInspectCandidateOption(opt)
                                        : onSelectCandidateOption(opt, msg.id)
                                    }
                                    className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
                                  >
                                    <span
                                      className={`w-6 h-6 rounded-full text-[11px] font-mono-nums font-bold flex items-center justify-center shrink-0 transition-colors ${
                                        isHovered
                                          ? 'bg-teal-700 text-white'
                                          : 'bg-slate-900 text-white'
                                      }`}
                                    >
                                      {letter}
                                    </span>
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span className="text-xs font-semibold text-slate-900 truncate">
                                          {opt.name}
                                        </span>
                                        {opt.isMostFamous && (
                                          <span className="text-[10px] font-semibold text-amber-800 whitespace-nowrap shrink-0">
                                            · Most famous
                                          </span>
                                        )}
                                      </div>
                                      <div className="text-[11px] font-mono-nums text-slate-500 truncate">
                                        {typeof opt.legDistanceMeters === 'number'
                                          ? `${formatDistance(opt.legDistanceMeters)} · ~${opt.walkingMinutesFromPrev ?? 1} min`
                                          : opt.address || 'Nearby option'}
                                        {typeof opt.rating === 'number'
                                          ? ` · ★ ${opt.rating.toFixed(1)}`
                                          : ''}
                                      </div>
                                      {opt.whyFamous && (
                                        <div className="text-[11px] text-teal-800 truncate">
                                          {opt.whyFamous}
                                        </div>
                                      )}
                                      {opt.photoTip && (
                                        <div className="text-[10px] text-slate-500 truncate">
                                          {opt.photoTip}
                                        </div>
                                      )}
                                    </div>
                                  </button>
                                  <button
                                    type="button"
                                    title="Switch destination to only this place (clears others)"
                                    aria-label={`Walk only to ${opt.name}`}
                                    onClick={() => onSelectCandidateOption(opt, msg.id)}
                                    className="px-2 py-1 rounded-lg bg-teal-50 hover:bg-teal-600 hover:text-white text-teal-800 text-[11px] font-semibold whitespace-nowrap shrink-0 transition-colors"
                                  >
                                    Go
                                  </button>
                                  <button
                                    type="button"
                                    title="Add to main walking route and keep browsing others"
                                    aria-label={`Add ${opt.name} to main route`}
                                    onClick={() => onAddPlaceToMainRoute(opt)}
                                    className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-teal-700 hover:text-white text-slate-700 text-[11px] font-semibold inline-flex items-center gap-0.5 whitespace-nowrap shrink-0 transition-colors"
                                  >
                                    <Plus className="w-3 h-3" aria-hidden="true" />
                                    Route
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {isBusy && (
                    <div className="flex justify-start">
                      <div className="px-3.5 py-2.5 rounded-2xl rounded-bl-md bg-slate-100 text-xs text-slate-500">
                        Updating route...
                      </div>
                    </div>
                  )}
                  {!hasActiveLocation && !userLocation && !isBusy && (
                    <div className="pt-1">
                      <button
                        type="button"
                        data-testid="chat-use-live-location-btn"
                        onClick={onRequestLocation}
                        disabled={isLocating}
                        className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-xs font-semibold transition-colors whitespace-nowrap"
                      >
                        <LocateFixed
                          className={`w-3.5 h-3.5 ${isLocating ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        <span>{isLocating ? 'Finding location...' : 'Use live location'}</span>
                      </button>
                    </div>
                  )}
                  <div ref={chatEndRef} />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Chat Composer (Always visible on Chat tab — including slim thumb bar in mobile peek!) */}
      {subView === 'main' && (activeTab === 'chat' || isPeekMobile) && (
        <div
          className={`px-4 pt-2 pb-safe md:py-3 bg-white shrink-0 ${
            isPeekMobile ? 'border-t-0' : 'border-t border-slate-100'
          }`}
        >
          <VoiceInputBar
            isBusy={isBusy}
            hasStops={stops.length > 0}
            followUpSuggestions={followUpSuggestions}
            compact={isPeekMobile}
            onFocusInput={() => {
              if (window.innerWidth < 768 && mobileSheetSnap === 'peek') {
                onChangeActiveTab('chat');
                onChangeMobileSheetSnap('half');
              }
            }}
            onSubmitPrompt={(text, meta) => {
              onChangeSubView('main');
              onChangeActiveTab('chat');
              if (window.innerWidth < 768 && mobileSheetSnap === 'peek') {
                onChangeMobileSheetSnap('half');
              }
              onSubmitPrompt(text, meta);
            }}
            onEnterVoiceMode={handleEnterVoiceAndListen}
          />
        </div>
      )}
    </section>
  );
}
