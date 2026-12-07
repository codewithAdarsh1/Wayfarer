import {
  Check,
  Compass,
  Eye,
  EyeOff,
  LocateFixed,
  MapPin,
  Navigation,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type { LandmarkStop, LatLngLiteral, NearbyPlaceCategory } from '../shared/types';
import {
  estimateWalkingMinutes,
  formatCategoryLabel,
  formatDistance,
  haversineDistanceMeters,
  walkingSpeedForPace,
} from '../shared/tourLogic';

const CATEGORY_PILLS: Array<{ id: NearbyPlaceCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'sights', label: 'Sights' },
  { id: 'food', label: 'Food & Cafe' },
  { id: 'parks', label: 'Parks' },
  { id: 'essentials', label: 'Essentials' },
  { id: 'culture', label: 'Culture' },
];

type NearbyPlacesPanelProps = {
  places: LandmarkStop[];
  category: NearbyPlaceCategory;
  isLoading: boolean;
  hasActiveLocation: boolean;
  currentArea: string;
  userLocation: LatLngLiteral | null;
  referenceCenter: LatLngLiteral | null;
  stops: LandmarkStop[];
  showNearbyPins: boolean;
  isLocating: boolean;
  canSearchMovedArea: boolean;
  onChangeCategory: (category: NearbyPlaceCategory) => void;
  onRefreshArea: () => void;
  onToggleShowNearbyPins: () => void;
  onAddToMainRoute: (place: LandmarkStop) => void;
  onFocusPlace: (place: LandmarkStop) => void;
  onRequestLocation: () => void;
};

export function NearbyPlacesPanel({
  places,
  category,
  isLoading,
  hasActiveLocation,
  currentArea,
  userLocation,
  referenceCenter,
  stops,
  showNearbyPins,
  isLocating,
  canSearchMovedArea,
  onChangeCategory,
  onRefreshArea,
  onToggleShowNearbyPins,
  onAddToMainRoute,
  onFocusPlace,
  onRequestLocation,
}: NearbyPlacesPanelProps) {
  const activeStopNames = new Set(stops.map((s) => s.name.trim().toLowerCase()));
  const activeStopIds = new Set(stops.map((s) => s.id));
  const originForDist = userLocation ?? referenceCenter;

  if (!hasActiveLocation && !userLocation) {
    return (
      <div className="py-5 px-1 space-y-3">
        <div className="space-y-1">
          <h3 className="font-display text-sm font-semibold text-slate-900">
            See places nearby
          </h3>
          <p className="text-xs text-slate-500 leading-relaxed">
            Share your live location or search any city above to discover free local sights, parks, cafes, and pharmacies you can add straight to your route.
          </p>
        </div>
        <button
          type="button"
          onClick={onRequestLocation}
          disabled={isLocating}
          className="inline-flex items-center gap-2 h-10 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-xs font-semibold transition-colors"
        >
          <LocateFixed className={`w-4 h-4 ${isLocating ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{isLocating ? 'Finding location...' : 'Use live location'}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3 pt-1">
      {/* Header row with area & map pins toggle */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-xs font-display font-bold text-slate-900 truncate">
            Near {currentArea || 'this area'}
          </div>
          <div className="text-[11px] text-slate-500">
            Tap + Add to include any spot in your route
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onToggleShowNearbyPins}
            aria-pressed={showNearbyPins}
            title={showNearbyPins ? 'Hide nearby pins on map' : 'Show nearby pins on map'}
            className={`h-8 px-2.5 rounded-xl text-xs font-medium inline-flex items-center gap-1 transition-colors ${
              showNearbyPins
                ? 'bg-teal-50 text-teal-800 border border-teal-200'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            {showNearbyPins ? (
              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>Pins</span>
          </button>
          <button
            type="button"
            onClick={onRefreshArea}
            disabled={isLoading}
            aria-label="Refresh nearby places"
            title="Refresh nearby places"
            className="h-8 w-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 inline-flex items-center justify-center disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Category Filter Pills */}
      <div className="flex flex-nowrap overflow-x-auto gap-1.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {CATEGORY_PILLS.map((pill) => {
          const active = category === pill.id;
          return (
            <button
              key={pill.id}
              type="button"
              onClick={() => onChangeCategory(pill.id)}
              aria-pressed={active}
              className={`px-2.5 py-1.5 rounded-xl text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                active
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
              }`}
            >
              {pill.label}
            </button>
          );
        })}
      </div>

      {canSearchMovedArea && (
        <button
          type="button"
          onClick={onRefreshArea}
          disabled={isLoading}
          className="w-full h-9 px-3 rounded-xl bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900 text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
        >
          <Compass className="w-3.5 h-3.5 text-sky-700" aria-hidden="true" />
          Search places in current map view
        </button>
      )}

      {/* Results List */}
      {isLoading && places.length === 0 ? (
        <div className="py-6 text-center text-xs text-slate-500">
          Finding real nearby places...
        </div>
      ) : places.length === 0 ? (
        <div className="py-5 px-2 text-center space-y-2">
          <p className="text-xs text-slate-500">
            No places found in this category right here. Try &ldquo;All&rdquo; or pan slightly and refresh.
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-slate-100">
          {places.map((place) => {
            const isAdded =
              activeStopIds.has(place.id) ||
              activeStopNames.has(place.name.trim().toLowerCase());
            const distMeters = originForDist
              ? Math.round(
                  haversineDistanceMeters(originForDist, {
                    lat: place.latitude,
                    lng: place.longitude,
                  })
                )
              : null;
            const walkMins =
              distMeters !== null && distMeters > 20
                ? estimateWalkingMinutes(distMeters * 1.2, walkingSpeedForPace('moderate'))
                : null;
            const catLabel = formatCategoryLabel(place.primaryType);

            return (
              <li
                key={place.id}
                className="py-2.5 flex items-center justify-between gap-2.5"
              >
                <button
                  type="button"
                  onClick={() => onFocusPlace(place)}
                  className="flex-1 min-w-0 text-left group"
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <MapPin
                      className="w-3.5 h-3.5 text-teal-700 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="text-xs font-semibold text-slate-900 truncate group-hover:text-teal-800">
                      {place.name}
                    </span>
                  </div>
                  <div className="pl-5 text-[11px] text-slate-500 truncate mt-0.5 flex items-center gap-1.5 font-mono-nums">
                    <span className="font-sans text-slate-600">{catLabel}</span>
                    {distMeters !== null && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatDistance(distMeters)}</span>
                      </>
                    )}
                    {walkMins !== null && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>~{walkMins}m</span>
                      </>
                    )}
                  </div>
                  {place.address && (
                    <div className="pl-5 text-[11px] text-slate-400 truncate mt-0.5">
                      {place.address}
                    </div>
                  )}
                </button>

                <div className="flex items-center gap-1 shrink-0">
                  {isAdded ? (
                    <span className="h-8 px-2.5 rounded-xl bg-teal-50 border border-teal-200 text-teal-800 text-[11px] font-semibold inline-flex items-center gap-1 whitespace-nowrap">
                      <Check className="w-3 h-3" aria-hidden="true" />
                      In route
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-testid={`nearby-add-${place.id}`}
                      onClick={() => onAddToMainRoute(place)}
                      className="h-8 px-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-[11px] font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap"
                    >
                      <Plus className="w-3 h-3" aria-hidden="true" />
                      Add
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onFocusPlace(place)}
                    aria-label={`View ${place.name}`}
                    title="Inspect on map"
                    className="h-8 w-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 inline-flex items-center justify-center transition-colors"
                  >
                    <Navigation className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
