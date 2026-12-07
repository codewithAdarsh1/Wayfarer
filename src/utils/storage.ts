import type {
  LandmarkStop,
  LatLngLiteral,
  PathQualityReport,
  RouteProfile,
  SavedTourPlan,
  UserPreferences,
} from '../shared/types';
import { createEmptyPreferences, mergePreferences, normalizeCoordinates } from '../shared/tourLogic';

const SAVED_TOURS_KEY = 'wayfarer_saved_tours_v1';
const PREFERENCES_KEY = 'wayfarer_preferences_v1';
const DRAFT_TOUR_KEY = 'wayfarer_active_draft_v1';
const PATH_REPORTS_KEY = 'wayfarer_path_reports_v1';
const MANUAL_PIN_KEY = 'wayfarer_manual_start_pin_v1';
const GROQ_KEY_STORAGE = 'wayfarer_groq_api_key_v1';

export function loadStoredGroqApiKey(): string {
  if (typeof window === 'undefined') return '';
  try {
    return (window.localStorage.getItem(GROQ_KEY_STORAGE) || '').trim();
  } catch {
    return '';
  }
}

export function persistStoredGroqApiKey(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = key.trim();
    if (!clean) {
      window.localStorage.removeItem(GROQ_KEY_STORAGE);
    } else {
      window.localStorage.setItem(GROQ_KEY_STORAGE, clean);
    }
  } catch {
    // Ignore storage errors
  }
}

export type ActiveTourDraft = {
  areaLabel: string;
  center: LatLngLiteral;
  stops: LandmarkStop[];
  tourTheme?: string;
  routeProfile?: RouteProfile;
  isRoundTrip?: boolean;
  language: string;
};

export type StoredManualPin = {
  position: LatLngLiteral;
  areaLabel?: string;
  savedAt: number;
};

export function loadSavedTours(): SavedTourPlan[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SAVED_TOURS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SavedTourPlan[]) : [];
  } catch {
    return [];
  }
}

export function persistSavedTours(tours: SavedTourPlan[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SAVED_TOURS_KEY, JSON.stringify(tours));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadStoredPreferences(): UserPreferences {
  if (typeof window === 'undefined') return createEmptyPreferences();
  try {
    const raw = window.localStorage.getItem(PREFERENCES_KEY);
    if (!raw) return createEmptyPreferences();
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return mergePreferences(createEmptyPreferences(), parsed);
  } catch {
    return createEmptyPreferences();
  }
}

export function persistStoredPreferences(preferences: UserPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadActiveDraft(): ActiveTourDraft | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_TOUR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ActiveTourDraft>;
    if (!Array.isArray(parsed.stops) || !parsed.center) {
      return null;
    }
    const validStops = parsed.stops.filter(
      (s): s is LandmarkStop =>
        Boolean(s) &&
        typeof s === 'object' &&
        typeof s.id === 'string' &&
        typeof s.name === 'string' &&
        typeof s.latitude === 'number' &&
        Number.isFinite(s.latitude) &&
        typeof s.longitude === 'number' &&
        Number.isFinite(s.longitude)
    );
    if (validStops.length === 0) {
      return null;
    }
    return {
      areaLabel: parsed.areaLabel || 'Saved Route',
      center: normalizeCoordinates(parsed.center.lat, parsed.center.lng),
      stops: validStops,
      tourTheme: parsed.tourTheme,
      routeProfile: parsed.routeProfile ?? 'balanced',
      isRoundTrip: Boolean(parsed.isRoundTrip),
      language: parsed.language || 'English',
    };
  } catch {
    return null;
  }
}

export function persistActiveDraft(draft: ActiveTourDraft | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!draft || draft.stops.length === 0) {
      window.localStorage.removeItem(DRAFT_TOUR_KEY);
      return;
    }
    window.localStorage.setItem(DRAFT_TOUR_KEY, JSON.stringify(draft));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadStoredPathReports(): PathQualityReport[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(PATH_REPORTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is PathQualityReport =>
        Boolean(r) &&
        typeof r === 'object' &&
        typeof (r as PathQualityReport).id === 'string' &&
        typeof (r as PathQualityReport).latitude === 'number' &&
        Number.isFinite((r as PathQualityReport).latitude) &&
        typeof (r as PathQualityReport).longitude === 'number' &&
        Number.isFinite((r as PathQualityReport).longitude)
    );
  } catch {
    return [];
  }
}

export function persistPathReports(reports: PathQualityReport[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PATH_REPORTS_KEY, JSON.stringify(reports.slice(0, 200)));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadStoredManualPin(): StoredManualPin | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(MANUAL_PIN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredManualPin>;
    if (
      !parsed.position ||
      typeof parsed.position.lat !== 'number' ||
      typeof parsed.position.lng !== 'number'
    ) {
      return null;
    }
    return {
      position: normalizeCoordinates(parsed.position.lat, parsed.position.lng),
      areaLabel: typeof parsed.areaLabel === 'string' ? parsed.areaLabel : undefined,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function persistManualPin(pin: StoredManualPin | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!pin) {
      window.localStorage.removeItem(MANUAL_PIN_KEY);
      return;
    }
    window.localStorage.setItem(MANUAL_PIN_KEY, JSON.stringify(pin));
  } catch {
    // Ignore storage quota errors
  }
}
