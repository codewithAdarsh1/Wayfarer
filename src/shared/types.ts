export type LatLngLiteral = {
  lat: number;
  lng: number;
};

export type PhotoAttribution = {
  displayName: string;
  uri?: string;
};

export type RouteProfile =
  | 'balanced'
  | 'quiet'
  | 'lively'
  | 'scenic'
  | 'fastest'
  | 'accessible';

export type PathReportCategory =
  | 'noisy'
  | 'crowded'
  | 'construction'
  | 'poor_lighting'
  | 'uneven'
  | 'quiet'
  | 'shaded';

export type PathReportSeverity = 1 | 2 | 3;

export type PathQualityReport = {
  id: string;
  category: PathReportCategory;
  severity: PathReportSeverity;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  note?: string;
  streetLabel?: string;
  createdAt: number;
  updatedAt: number;
  confirmations: number;
  clearedVotes: number;
  verifiedOnSite: boolean;
  isUserOwned?: boolean;
};

export type AiProviderId = 'groq' | 'gemini' | 'openai' | 'local';

export type NearbyPlaceCategory =
  | 'all'
  | 'sights'
  | 'food'
  | 'parks'
  | 'essentials'
  | 'culture';

export type RouteMutationType =
  | 'replace_all'
  | 'append_stops'
  | 'keep_and_update'
  | 'remove_stops'
  | 'modify_only';

export type UiDirectives = {
  showZones?: boolean;
  focusMode?: boolean;
  clearOptions?: boolean;
  openTab?: 'chat' | 'nearby' | 'route';
};

export type LandmarkStop = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  rating?: number;
  userRatingCount?: number;
  address?: string;
  primaryType?: string;
  types?: string[];
  photoUrl?: string | null;
  photoAttributions?: PhotoAttribution[];
  googleMapsUri?: string;
  summary?: string;
  reviewHighlights?: string[];
  openingHours?: string;
  website?: string;
  phoneNumber?: string;
  source?: 'google' | 'osm' | 'wikipedia' | 'manual';
  walkingMinutesFromPrev?: number;
  legDistanceMeters?: number;
  visited?: boolean;
  isAnchoredStart?: boolean;
  isAnchoredEnd?: boolean;
  fameScore?: number;
  whyFamous?: string;
  isMostFamous?: boolean;
  photoTip?: string;
  hasWikipedia?: boolean;
  timeGroup?: 'Morning' | 'Midday' | 'Evening';
};

export type ShownOptionSummary = {
  letter: string;
  id: string;
  name: string;
  latitude?: number;
  longitude?: number;
  distanceMeters?: number;
  minutes?: number;
  rating?: number;
  userRatingCount?: number;
  hasWikipedia?: boolean;
  primaryType?: string;
  address?: string;
  fameScore?: number;
};

export type StopGroupSummary = {
  id: string;
  label: 'Morning' | 'Midday' | 'Evening';
  stopIds: string[];
  totalDistanceMeters: number;
  totalMinutes: number;
};

export type TransitSuggestion = {
  recommended: boolean;
  reason: string;
  maxLegKm: number;
  totalKm: number;
};

export type WrongResultFeedbackType =
  | 'wrong_type'
  | 'too_far'
  | 'too_local_junction'
  | 'already_visited';

export type SessionQualityMetrics = {
  repeatedRequestCount: number;
  clarificationCount: number;
  wrongResultCount: number;
  mismatchCorrectedCount: number;
};

export type TourDurationPreference = 'quick' | 'classic' | 'extended';
export type GuideVoiceName = 'Puck' | 'Kore' | 'Zephyr' | 'Charon';

export type UserPreferences = {
  likes: string[];
  dislikes: string[];
  interests: string[];
  visited: string[];
  excludeCategories?: string[];
  pace: string;
  routeProfile?: RouteProfile;
  duration?: TourDurationPreference;
  voiceName?: GuideVoiceName;
  speechRate?: number;
  preferredLanguage?: string;
  cleanMapMode?: boolean;
  age?: string;
  education?: string;
  profession?: string;
};

export type GuideIntent = 'recommendations' | 'info' | 'clarify' | 'greeting' | 'reset';

export type GuideRouteAction =
  | 'none'
  | 'reroute_quiet'
  | 'reroute_lively'
  | 'reroute_scenic'
  | 'reroute_fastest'
  | 'reroute_accessible'
  | 'optimize_order'
  | 'reverse_order'
  | 'make_shorter'
  | 'replace_stop';

export type ResultDisplayMode = 'single' | 'choose_one' | 'tour';

export type GuideMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
  stopsCount?: number;
  intent?: GuideIntent;
  resultMode?: ResultDisplayMode;
  options?: LandmarkStop[];
  selectedOptionId?: string;
  alternativeOptions?: LandmarkStop[];
  routeActionApplied?: string;
  providerNotice?: string;
  undoRemoveStop?: LandmarkStop;
  transitSuggestion?: TransitSuggestion;
  groups?: StopGroupSummary[];
  originalQuery?: string;
  wrongResultDismissed?: boolean;
};

export type GuideAnswerRequest = {
  sessionId?: string;
  query: string;
  latitude: number;
  longitude: number;
  userLatitude?: number;
  userLongitude?: number;
  cityName: string;
  mode?: 'tour' | 'story';
  targetStopName?: string;
  routeProfile?: RouteProfile;
  activeStopNames?: string[];
  shownOptions?: ShownOptionSummary[];
  lastAddedStopNames?: string[];
  lowConfidence?: boolean;
  feedbackCorrection?: {
    type: WrongResultFeedbackType;
    targetName?: string;
    targetCategory?: string;
    originalQuery?: string;
  };
  nearbyReports?: Array<{
    category: PathReportCategory;
    severity: PathReportSeverity;
    latitude: number;
    longitude: number;
    radiusMeters: number;
    note?: string;
  }>;
  stopContext?: {
    summary?: string;
    reviewHighlights?: string[];
    address?: string;
    primaryType?: string;
    openingHours?: string;
    hasWikipedia?: boolean;
  };
  preferences?: Partial<UserPreferences>;
  preferredProvider?: AiProviderId;
};

export type GuideAnswerResponse = {
  sessionId: string;
  speech: string;
  locations: LandmarkStop[];
  alternativeOptions?: LandmarkStop[];
  resultMode?: ResultDisplayMode;
  autoSelectedOptionId?: string;
  updatedOptions?: LandmarkStop[];
  intent: GuideIntent;
  language: string;
  tourTheme?: string;
  estimatedWalkMinutes?: number;
  followUpSuggestions: string[];
  preferences: UserPreferences;
  providerUsed: AiProviderId;
  providerNotice?: string;
  latencyMs: number;
  quotaExceeded?: boolean;
  recommendedProfile?: RouteProfile;
  routeAction?: GuideRouteAction;
  routeMutation?: RouteMutationType;
  keepStopNames?: string[];
  removeStopNames?: string[];
  uiDirectives?: UiDirectives;
  replaceTargetName?: string;
  detectedReportCategory?: PathReportCategory;
  groups?: StopGroupSummary[];
  transitSuggestion?: TransitSuggestion;
  metrics?: SessionQualityMetrics;
  storyVerified?: boolean;
  storySourceLabel?: string;
  storySourceUrl?: string;
};

export type ServiceCapabilities = {
  groq: boolean;
  gemini: boolean;
  maps: boolean;
  openai: boolean;
  elevenlabs: boolean;
  ttsProviders: Array<'gemini' | 'elevenlabs' | 'browser'>;
  aiProviders: AiProviderId[];
};

export type RouteStepInfo = {
  instruction: string;
  distanceMeters: number;
  durationMillis: number;
  maneuver?: string;
  cautionLabel?: string;
};

export type RouteLegInfo = {
  distanceMeters: number;
  durationMillis: number;
  steps: RouteStepInfo[];
};

export type RouteQualityBreakdown = {
  quietnessScore: number; // 0..100 computed from real step road cues & user reports
  comfortScore: number; // 0..100 weighted by active routeProfile
  hazardHits: Array<{
    reportId: string;
    category: PathReportCategory;
    severity: PathReportSeverity;
    confidence: number;
    minDistanceMeters: number;
    note?: string;
  }>;
  calmBonuses: number;
  arterialStepsCount: number;
  stairsOrIndoorCount: number;
  label: string;
};

export type RouteAlternativeSummary = {
  id: string;
  label: string;
  description?: string;
  distanceMeters: number;
  durationMillis: number;
  isDetour: boolean;
  detourDeltaMinutes: number;
  quality: RouteQualityBreakdown;
};

export type RouteSummaryInfo = {
  distanceMeters: number;
  durationMillis: number;
  includesOrigin?: boolean;
  isRoundTrip?: boolean;
  profile?: RouteProfile;
  selectedAlternativeId?: string;
  alternatives?: RouteAlternativeSummary[];
  legs?: RouteLegInfo[];
  quality?: RouteQualityBreakdown;
  routeMidpoint?: LatLngLiteral;
  computedAt?: number;
};

export type LocationQualityTier = 'precise' | 'good' | 'moderate' | 'coarse';

export type LocationSource = 'gps' | 'manual';

export type StabilizedLocationFix = {
  position: LatLngLiteral;
  accuracyMeters: number;
  heading: number | null;
  speedMps: number | null;
  timestamp: number;
  tier: LocationQualityTier;
  source: LocationSource;
  fixCount: number;
};

export type SavedTourPlan = {
  id: string;
  title: string;
  areaLabel: string;
  center: LatLngLiteral;
  stops: LandmarkStop[];
  routeSummary: RouteSummaryInfo | null;
  tourTheme?: string;
  routeProfile?: RouteProfile;
  isRoundTrip?: boolean;
  language: string;
  favorite: boolean;
  savedAt: number;
};
