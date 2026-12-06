import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { ServiceCapabilities } from './shared/types';
import { fetchCapabilities } from './utils/clientApi';
import { TourMapWorkspace } from './components/TourMapWorkspace';

export default function App() {
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [quotaBannerDismissed, setQuotaBannerDismissed] = useState(false);
  const [capabilities, setCapabilities] = useState<ServiceCapabilities | null>(null);

  const mapsApiKey = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined)?.trim() || '';
  const autostart =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('autostart') === '1';

  useEffect(() => {
    const onQuotaExceeded = () => setQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => {
      window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
    };
  }, []);

  useEffect(() => {
    void fetchCapabilities()
      .then(setCapabilities)
      .catch(() => {
        // Fallback silently if capability check is unavailable during startup
      });
  }, []);

  return (
    <div className="h-[100dvh] w-full flex flex-col overflow-hidden bg-slate-50">
      {quotaExceeded && !quotaBannerDismissed && (
        <div
          data-testid="quota-banner"
          className="bg-amber-50 border-b border-amber-200 text-amber-900 px-3 py-1.5 text-xs flex items-center justify-center gap-2 shrink-0 z-50 shadow-sm"
        >
          <span className="text-center leading-snug">
            Google Maps quota reached — using free OpenStreetMap backup for search &amp; walking
            routes. App owner? See{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>
            .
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

      {mapsApiKey ? (
        <div className="relative flex-1 min-h-0 w-full overflow-hidden">
          <TourMapWorkspace
            mapsApiKey={mapsApiKey}
            capabilities={capabilities}
            autostart={autostart}
          />
        </div>
      ) : (
        <main className="flex-1 flex items-center justify-center p-6 bg-slate-50">
          <div className="max-w-md w-full bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-2 text-center">
            <h1 className="font-display text-xl font-bold text-slate-900">
              Wayfarer
            </h1>
            <p className="text-sm text-slate-600">
              Google Maps Platform configuration is pending. Enable Google Maps in the project setup to load the interactive walking map.
            </p>
          </div>
        </main>
      )}
    </div>
  );
}
