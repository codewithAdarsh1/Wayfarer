import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { ServiceCapabilities } from './shared/types';
import { sanitizeApiKey } from './shared/tourLogic';
import { fetchCapabilities } from './utils/clientApi';
import { TourMapWorkspace } from './components/TourMapWorkspace';

export default function App() {
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [quotaBannerDismissed, setQuotaBannerDismissed] = useState(false);
  const [googleAuthFailed, setGoogleAuthFailed] = useState(false);
  const [capabilities, setCapabilities] = useState<ServiceCapabilities | null>(null);

  const mapsApiKey = sanitizeApiKey(
    import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined
  );
  const autostart =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('autostart') === '1';

  useEffect(() => {
    const onQuotaExceeded = () => setQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);

    // If Google Maps JS SDK reports billing/auth failure, fall back seamlessly to free OSM map
    const w = window as unknown as { gm_authFailure?: () => void };
    const prevAuthFailure = w.gm_authFailure;
    w.gm_authFailure = () => {
      setGoogleAuthFailed(true);
      prevAuthFailure?.();
    };

    return () => {
      window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
      w.gm_authFailure = prevAuthFailure;
    };
  }, []);

  useEffect(() => {
    void fetchCapabilities()
      .then(setCapabilities)
      .catch(() => {
        // Fallback silently if capability check is unavailable during startup
      });
  }, []);

  const effectiveMapsKey = googleAuthFailed ? '' : mapsApiKey;

  return (
    <div className="h-[100dvh] w-full flex flex-col overflow-hidden bg-slate-50">
      {quotaExceeded && effectiveMapsKey && !quotaBannerDismissed && (
        <div
          data-testid="quota-banner"
          className="bg-amber-50 border-b border-amber-200 text-amber-900 px-3 py-1.5 text-xs flex items-center justify-center gap-2 shrink-0 z-50 shadow-sm"
        >
          <span className="text-center leading-snug">
            Google Maps quota reached — using free OpenStreetMap backup for search &amp; walking
            routes.
          </span>
          <button
            type="button"
            onClick={() => setQuotaBannerDismissed(true)}
            aria-label="Dismiss quota notice"
            className="p-1 rounded-md text-amber-800 hover:text-amber-950 hover:bg-amber-100 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className="relative flex-1 min-h-0 w-full overflow-hidden">
        <TourMapWorkspace
          mapsApiKey={effectiveMapsKey}
          capabilities={capabilities}
          autostart={autostart}
        />
      </div>
    </div>
  );
}
