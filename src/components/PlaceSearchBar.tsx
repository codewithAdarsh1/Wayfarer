import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useMapsLibrary } from '@vis.gl/react-google-maps';
import { MapPin, Navigation, Plus, Search, X } from 'lucide-react';
import type { LatLngLiteral } from '../shared/types';
import { useAutocompleteSuggestions } from '../hooks/useAutocompleteSuggestions';
import { isQuotaExceededPayload } from '../shared/tourLogic';
import { searchOpenPlaces, type OpenPlaceSearchItem } from '../utils/clientApi';

type PlaceSearchAction = 'jump' | 'set_start' | 'add_stop';

type GoogleBridgeState = {
  placesLib: ReturnType<typeof useMapsLibrary>;
  suggestions: google.maps.places.AutocompleteSuggestion[];
  isLoading: boolean;
  error: Error | null;
  retry: () => void;
  resetSession: () => void;
};

function GoogleAutocompleteBridge({
  query,
  requestOptions,
  onSync,
}: {
  query: string;
  requestOptions: Partial<google.maps.places.AutocompleteRequest>;
  onSync: (state: GoogleBridgeState) => void;
}) {
  const placesLib = useMapsLibrary('places');
  const { suggestions, isLoading, error, retry, resetSession } = useAutocompleteSuggestions(
    query,
    requestOptions
  );

  useEffect(() => {
    onSync({ placesLib, suggestions, isLoading, error, retry, resetSession });
  }, [placesLib, suggestions, isLoading, error, retry, resetSession, onSync]);

  return null;
}

type PlaceSearchBarProps = {
  currentArea: string;
  biasCenter?: LatLngLiteral | null;
  googleMapsEnabled?: boolean;
  onSelectLocation: (lat: number, lng: number, label: string, address?: string) => void;
  onSetStartLocation?: (lat: number, lng: number, label: string) => void;
  onAddStopLocation?: (lat: number, lng: number, label: string, address?: string) => void;
};

export function PlaceSearchBar({
  currentArea,
  biasCenter,
  googleMapsEnabled = false,
  onSelectLocation,
  onSetStartLocation,
  onAddStopLocation,
}: PlaceSearchBarProps) {
  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [forceOsmFallback, setForceOsmFallback] = useState(false);
  const [osmResults, setOsmResults] = useState<OpenPlaceSearchItem[]>([]);
  const [osmLoading, setOsmLoading] = useState(false);
  const [osmFailed, setOsmFailed] = useState(false);
  const [osmRetryNonce, setOsmRetryNonce] = useState(0);
  const [googleState, setGoogleState] = useState<GoogleBridgeState>({
    placesLib: null,
    suggestions: [],
    isLoading: false,
    error: null,
    retry: () => {},
    resetSession: () => {},
  });
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onQuota = () => setForceOsmFallback(true);
    window.addEventListener('gmp-quota-exceeded', onQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuota);
  }, []);

  const biasLat = biasCenter ? Number(biasCenter.lat.toFixed(2)) : null;
  const biasLng = biasCenter ? Number(biasCenter.lng.toFixed(2)) : null;

  const requestOptions = useMemo<Partial<google.maps.places.AutocompleteRequest>>(() => {
    if (biasLat === null || biasLng === null) return {};
    return {
      locationBias: {
        center: { lat: biasLat, lng: biasLng },
        radius: 8000,
      },
    };
  }, [biasLat, biasLng]);

  const trimmedQuery = query.trim();
  const useGoogle = googleMapsEnabled && !forceOsmFallback;
  const shouldUseOsm = !useGoogle || Boolean(googleState.error) || !googleState.placesLib;

  useEffect(() => {
    if (!shouldUseOsm || trimmedQuery.length < 2) {
      setOsmResults((prev) => (prev.length > 0 ? [] : prev));
      setOsmLoading(false);
      setOsmFailed(false);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setOsmLoading(true);
      setOsmFailed(false);
      const bias =
        biasLat !== null && biasLng !== null ? { lat: biasLat, lng: biasLng } : null;
      void searchOpenPlaces(trimmedQuery, bias, controller.signal)
        .then((items) => {
          if (controller.signal.aborted) return;
          setOsmResults(items);
          setOsmLoading(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setOsmResults([]);
          setOsmLoading(false);
          setOsmFailed(true);
        });
    }, 240);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [shouldUseOsm, trimmedQuery, biasLat, biasLng, osmRetryNonce]);

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  const dispatchAction = useCallback(
    (lat: number, lng: number, label: string, address: string | undefined, action: PlaceSearchAction) => {
      if (action === 'set_start' && onSetStartLocation) {
        onSetStartLocation(lat, lng, label);
      } else if (action === 'add_stop' && onAddStopLocation) {
        onAddStopLocation(lat, lng, label, address);
      } else {
        onSelectLocation(lat, lng, label, address);
      }
      setQuery('');
      setOsmResults([]);
      setIsOpen(false);
      googleState.resetSession();
    },
    [googleState, onAddStopLocation, onSelectLocation, onSetStartLocation]
  );

  const handleInput = useCallback((event: FormEvent<HTMLInputElement>) => {
    setQuery(event.currentTarget.value);
    setIsOpen(true);
  }, []);

  const handleSelectSuggestion = useCallback(
    async (
      suggestion: google.maps.places.AutocompleteSuggestion,
      action: PlaceSearchAction = 'jump'
    ) => {
      if (!googleState.placesLib || !suggestion.placePrediction) return;
      const fallbackText = suggestion.placePrediction.text.text;
      const place = suggestion.placePrediction.toPlace();
      try {
        await place.fetchFields({
          fields: ['displayName', 'formattedAddress', 'location'],
        });
        const loc = place.location;
        if (loc) {
          const lat =
            typeof loc.lat === 'function'
              ? loc.lat()
              : (loc as unknown as { lat: number }).lat;
          const lng =
            typeof loc.lng === 'function'
              ? loc.lng()
              : (loc as unknown as { lng: number }).lng;
          const label = place.displayName || place.formattedAddress || fallbackText;
          const address = place.formattedAddress || undefined;
          dispatchAction(lat, lng, label, address, action);
          return;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isQuotaExceededPayload(0, msg)) {
          setForceOsmFallback(true);
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        }
        try {
          const bias =
            biasLat !== null && biasLng !== null ? { lat: biasLat, lng: biasLng } : null;
          const matches = await searchOpenPlaces(fallbackText, bias);
          if (matches[0]) {
            dispatchAction(
              matches[0].latitude,
              matches[0].longitude,
              matches[0].name,
              matches[0].address,
              action
            );
            return;
          }
        } catch {
          // Ignore secondary error
        }
      }
      setQuery('');
      setIsOpen(false);
      googleState.resetSession();
    },
    [googleState, biasLat, biasLng, dispatchAction]
  );

  const handleSelectOsmItem = useCallback(
    (item: OpenPlaceSearchItem, action: PlaceSearchAction = 'jump') => {
      dispatchAction(item.latitude, item.longitude, item.name, item.address, action);
    },
    [dispatchAction]
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key !== 'Enter') return;
      if (trimmedQuery.length < 2) return;
      event.preventDefault();
      if (!shouldUseOsm && googleState.suggestions[0]) {
        void handleSelectSuggestion(googleState.suggestions[0], 'jump');
        return;
      }
      if (osmResults[0]) {
        handleSelectOsmItem(osmResults[0], 'jump');
        return;
      }
      setOsmLoading(true);
      setIsOpen(true);
      const bias =
        biasLat !== null && biasLng !== null ? { lat: biasLat, lng: biasLng } : null;
      void searchOpenPlaces(trimmedQuery, bias)
        .then((items) => {
          setOsmLoading(false);
          if (items[0]) {
            handleSelectOsmItem(items[0], 'jump');
          } else {
            setOsmResults([]);
          }
        })
        .catch(() => {
          setOsmLoading(false);
          setOsmFailed(true);
        });
    },
    [
      trimmedQuery,
      shouldUseOsm,
      googleState.suggestions,
      osmResults,
      biasLat,
      biasLng,
      handleSelectSuggestion,
      handleSelectOsmItem,
    ]
  );

  const hasArea = Boolean(currentArea && currentArea.trim() && currentArea !== 'No location set');
  const activeGoogle = !shouldUseOsm && googleState.suggestions.length > 0;
  const activeOsm = shouldUseOsm && osmResults.length > 0;
  const showingLoader =
    (shouldUseOsm ? osmLoading : googleState.isLoading) && !activeGoogle && !activeOsm;
  const showingError = shouldUseOsm && osmFailed && !osmLoading && trimmedQuery.length >= 2;
  const showingEmpty =
    shouldUseOsm && !osmLoading && !osmFailed && osmResults.length === 0 && trimmedQuery.length >= 2;

  return (
    <div ref={containerRef} className="relative flex-1 min-w-0">
      {useGoogle && (
        <GoogleAutocompleteBridge
          query={query}
          requestOptions={requestOptions}
          onSync={setGoogleState}
        />
      )}

      <div className="flex items-center gap-2 h-11 px-3.5 rounded-2xl bg-white/95 backdrop-blur-md border border-slate-200/90 shadow-md focus-within:bg-white focus-within:border-teal-600 transition-colors">
        <Search className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
        <label htmlFor="place-jump-input" className="sr-only">
          Search a city, street, or place
        </label>
        <input
          id="place-jump-input"
          type="text"
          value={query}
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onFocus={() => setIsOpen(true)}
          placeholder={
            hasArea ? `Search place near ${currentArea}...` : 'Search any city, cafe, temple, pharmacy...'
          }
          className="w-full min-w-0 bg-transparent text-sm text-slate-900 placeholder:text-slate-500 focus:outline-none truncate"
          autoComplete="off"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery('');
              setOsmResults([]);
              setIsOpen(false);
              googleState.resetSession();
            }}
            aria-label="Clear search"
            className="p-1 text-slate-500 hover:text-slate-900 rounded-md"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {isOpen && (activeGoogle || activeOsm || showingLoader || showingError || showingEmpty) && (
        <div
          data-testid="place-search-dropdown"
          className="absolute left-0 right-0 top-12 z-50 rounded-xl bg-white border border-slate-200 shadow-lg overflow-hidden"
        >
          {showingLoader && (
            <div className="px-3.5 py-2.5 text-xs text-slate-500">Searching places...</div>
          )}

          {showingError && (
            <div className="px-3.5 py-2.5 text-xs text-rose-700 flex items-center justify-between gap-2">
              <span>Search unavailable right now.</span>
              <button
                type="button"
                onClick={() => {
                  setOsmRetryNonce((n) => n + 1);
                  if (useGoogle) googleState.retry();
                }}
                className="font-medium underline hover:text-rose-900"
              >
                Retry
              </button>
            </div>
          )}

          {showingEmpty && (
            <div className="px-3.5 py-2.5 text-xs text-slate-500">
              No places found for &ldquo;{trimmedQuery}&rdquo;. Try a city or street name.
            </div>
          )}

          {activeGoogle && (
            <ul role="listbox" aria-label="Suggested locations" className="divide-y divide-slate-100">
              {googleState.suggestions.map((suggestion) => {
                const pred = suggestion.placePrediction;
                if (!pred) return null;
                return (
                  <li
                    key={pred.placeId || pred.text.text}
                    className="flex items-center gap-1 pr-2 hover:bg-slate-50 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        void handleSelectSuggestion(suggestion, 'jump');
                      }}
                      className="flex-1 min-w-0 text-left px-3.5 py-2.5 min-h-[44px] flex items-center gap-2.5 text-sm text-slate-800"
                    >
                      <MapPin className="w-4 h-4 text-teal-700 shrink-0" aria-hidden="true" />
                      <span className="truncate">{pred.text.text}</span>
                    </button>
                    {onSetStartLocation && (
                      <button
                        type="button"
                        title="Set as starting pin"
                        aria-label={`Set ${pred.text.text} as starting pin`}
                        onClick={() => {
                          void handleSelectSuggestion(suggestion, 'set_start');
                        }}
                        className="h-7 px-2 rounded-lg text-[11px] font-medium text-sky-700 hover:bg-sky-50 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                      >
                        <Navigation className="w-3 h-3" aria-hidden="true" />
                        Start
                      </button>
                    )}
                    {onAddStopLocation && (
                      <button
                        type="button"
                        title="Add to main walking route"
                        aria-label={`Add ${pred.text.text} to route`}
                        onClick={() => {
                          void handleSelectSuggestion(suggestion, 'add_stop');
                        }}
                        className="h-7 px-2 rounded-lg text-[11px] font-semibold bg-teal-50 text-teal-800 hover:bg-teal-100 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                      >
                        <Plus className="w-3 h-3" aria-hidden="true" />
                        Add
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {activeOsm && (
            <>
              <ul role="listbox" aria-label="Suggested locations" className="divide-y divide-slate-100">
                {osmResults.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-center gap-1 pr-2 hover:bg-slate-50 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectOsmItem(item, 'jump')}
                      className="flex-1 min-w-0 text-left px-3.5 py-2 min-h-[44px] flex items-center gap-2.5 text-sm text-slate-800"
                    >
                      <MapPin className="w-4 h-4 text-teal-700 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex flex-col">
                        <span className="truncate font-medium text-slate-900">{item.name}</span>
                        {item.address && item.address !== item.name && (
                          <span className="truncate text-[11px] text-slate-500">{item.address}</span>
                        )}
                      </span>
                    </button>
                    {onSetStartLocation && (
                      <button
                        type="button"
                        title="Set as starting pin"
                        aria-label={`Set ${item.name} as starting pin`}
                        onClick={() => handleSelectOsmItem(item, 'set_start')}
                        className="h-7 px-2 rounded-lg text-[11px] font-medium text-sky-700 hover:bg-sky-50 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                      >
                        <Navigation className="w-3 h-3" aria-hidden="true" />
                        Start
                      </button>
                    )}
                    {onAddStopLocation && (
                      <button
                        type="button"
                        title="Add to main walking route"
                        aria-label={`Add ${item.name} to route`}
                        onClick={() => handleSelectOsmItem(item, 'add_stop')}
                        className="h-7 px-2 rounded-lg text-[11px] font-semibold bg-teal-50 text-teal-800 hover:bg-teal-100 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                      >
                        <Plus className="w-3 h-3" aria-hidden="true" />
                        Add
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <div className="px-3.5 py-1.5 bg-slate-50 border-t border-slate-100 text-[10px] text-slate-500 flex items-center justify-between">
                <span>OpenStreetMap (Free)</span>
                <span>Click place to walk there or + Add</span>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
