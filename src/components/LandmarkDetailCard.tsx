import { useState } from 'react';
import {
  ArrowLeftRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  ExternalLink,
  Flag,
  MapPin,
  Navigation,
  Phone,
  Plus,
  Quote,
  Star,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import type { LandmarkStop } from '../shared/types';
import {
  formatCategoryLabel,
  formatDistance,
  sanitizeExternalUrl,
} from '../shared/tourLogic';

type LandmarkDetailCardProps = {
  stop: LandmarkStop;
  stopIndex: number;
  totalStops: number;
  isInRoute?: boolean;
  distanceFromUserMeters?: number | null;
  walkMinutesFromUser?: number | null;
  storyText: string | null;
  storyVerified?: boolean;
  storySourceLabel?: string;
  storySourceUrl?: string;
  isLoadingStory: boolean;
  isSwapping?: boolean;
  onPlayStory: (text: string) => void;
  onAddToRoute?: (stop: LandmarkStop) => void;
  onSetAsDestination?: (stop: LandmarkStop) => void;
  onToggleVisited?: (stopId: string) => void;
  onSwapStop?: (stop: LandmarkStop) => void;
  onFlagArea?: (stop: LandmarkStop) => void;
  onPrevStop?: () => void;
  onNextStop?: () => void;
  onRemoveStop: (stopId: string) => void;
  onClose: () => void;
};

function getHeaderGradientForType(primaryType?: string): string {
  const t = (primaryType || '').toLowerCase();
  if (/(park|garden|nature|trail|forest|beach)/.test(t)) {
    return 'from-emerald-900 via-teal-900 to-slate-900';
  }
  if (/(cafe|coffee|bakery|restaurant|food|bar)/.test(t)) {
    return 'from-amber-900 via-stone-800 to-slate-900';
  }
  if (/(temple|church|mosque|worship|hindu|shrine|synagogue)/.test(t)) {
    return 'from-orange-950 via-amber-900 to-slate-900';
  }
  if (/(museum|gallery|art|landmark|monument|historic|library)/.test(t)) {
    return 'from-slate-800 via-teal-950 to-slate-950';
  }
  if (/(pharmacy|hospital|clinic|doctor|medical|health)/.test(t)) {
    return 'from-sky-900 via-teal-900 to-slate-900';
  }
  return 'from-teal-900 via-slate-800 to-slate-950';
}

export function LandmarkDetailCard({
  stop,
  stopIndex,
  totalStops,
  isInRoute = true,
  distanceFromUserMeters,
  walkMinutesFromUser,
  storyText,
  storyVerified,
  storySourceLabel,
  storySourceUrl,
  isLoadingStory,
  isSwapping = false,
  onPlayStory,
  onAddToRoute,
  onSetAsDestination,
  onToggleVisited,
  onSwapStop,
  onFlagArea,
  onPrevStop,
  onNextStop,
  onRemoveStop,
  onClose,
}: LandmarkDetailCardProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const hasVerifiedPhoto = Boolean(!imgFailed && stop.photoUrl);
  const attributions = hasVerifiedPhoto ? stop.photoAttributions ?? [] : [];
  const categoryLabel = formatCategoryLabel(stop.primaryType);
  const topReview = stop.reviewHighlights?.[0];
  const safeExternalUrl = sanitizeExternalUrl(stop.googleMapsUri);
  const safeStorySourceUrl = sanitizeExternalUrl(storySourceUrl);

  const stopBadgeLabel = !isInRoute
    ? categoryLabel
    : stop.isAnchoredStart
      ? 'Start'
      : stop.isAnchoredEnd
        ? 'Finish'
        : totalStops === 1
          ? 'Destination'
          : `Stop ${String(stopIndex + 1).padStart(2, '0')}`;

  return (
    <aside
      aria-label={`Details for ${stop.name}`}
      data-testid="landmark-detail-card"
      className="bg-white/96 backdrop-blur-md border border-slate-200 rounded-2xl shadow-lg overflow-hidden w-full sm:w-[380px] max-w-full"
    >
      <div
        className={`relative w-full overflow-hidden ${
          hasVerifiedPhoto
            ? 'h-44 bg-slate-900'
            : `h-32 bg-gradient-to-br ${getHeaderGradientForType(stop.primaryType)}`
        }`}
      >
        {hasVerifiedPhoto ? (
          <>
            <img
              src={stop.photoUrl!}
              alt={stop.name}
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover"
            />
            <div
              className="absolute inset-0 bg-gradient-to-t from-slate-950/88 via-slate-950/25 to-slate-950/20"
              aria-hidden="true"
            />
          </>
        ) : (
          <div
            data-testid="landmark-no-photo-header"
            className="absolute inset-0 flex items-center justify-end pr-6 opacity-15 pointer-events-none"
            aria-hidden="true"
          >
            <MapPin className="w-24 h-24 text-white stroke-[1.25]" />
          </div>
        )}

        <div className="absolute top-3 left-3 right-3 flex items-center justify-between gap-2">
          {totalStops > 1 ? (
            <div className="inline-flex items-center gap-1 rounded-xl bg-slate-950/60 backdrop-blur-sm p-1 text-white">
              <button
                type="button"
                onClick={onPrevStop}
                disabled={stopIndex <= 0}
                aria-label="Previous stop"
                className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-white/15 disabled:opacity-40 transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="px-1.5 text-xs font-mono-nums">
                {stopIndex + 1}/{totalStops}
              </span>
              <button
                type="button"
                onClick={onNextStop}
                disabled={stopIndex >= totalStops - 1}
                aria-label="Next stop"
                className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-white/15 disabled:opacity-40 transition-colors"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <span className="text-[11px] font-medium text-white/80 bg-slate-950/45 px-2.5 py-1 rounded-lg backdrop-blur-sm">
              {categoryLabel}
            </span>
          )}

          <button
            type="button"
            onClick={onClose}
            aria-label={`Close details for ${stop.name}`}
            className="w-9 h-9 rounded-full bg-slate-950/60 hover:bg-slate-950/85 text-white flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="absolute bottom-3 left-4 right-4 text-white">
          <div className="flex items-center gap-2 text-xs text-slate-200 font-mono-nums flex-wrap">
            <span className="font-sans font-medium text-teal-200">{stopBadgeLabel}</span>
            {typeof stop.rating === 'number' && stop.rating > 0 ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1">
                  <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" aria-hidden="true" />
                  {stop.rating.toFixed(1)}
                  {stop.userRatingCount ? ` (${stop.userRatingCount.toLocaleString()})` : ''}
                </span>
              </>
            ) : (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-sans text-[11px] text-slate-200">
                  OpenStreetMap
                </span>
              </>
            )}
            {stop.visited && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-sans text-emerald-200 font-medium">Visited</span>
              </>
            )}
          </div>
          <h3 className="font-display text-lg font-bold leading-snug truncate mt-0.5">
            {stop.name}
          </h3>
        </div>
      </div>

      {attributions.length > 0 && (
        <div className="px-4 py-1.5 bg-slate-50 border-b border-slate-100 text-[11px] text-slate-500 truncate">
          Photo:{' '}
          {attributions.map((attr, idx) => {
            const safeAttrUri = sanitizeExternalUrl(attr.uri);
            return (
              <span key={attr.displayName}>
                {idx > 0 ? ', ' : ''}
                {safeAttrUri ? (
                  <a
                    href={safeAttrUri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline hover:text-slate-800"
                  >
                    {attr.displayName}
                  </a>
                ) : (
                  attr.displayName
                )}
              </span>
            );
          })}
        </div>
      )}

      <div className="p-4 space-y-3">
        {/* Distance from user + address row */}
        <div className="space-y-1">
          {typeof distanceFromUserMeters === 'number' && Number.isFinite(distanceFromUserMeters) && (
            <div
              data-testid="landmark-distance-from-user"
              className="inline-flex items-center gap-1.5 text-xs font-mono-nums font-semibold text-teal-800"
            >
              <Navigation className="w-3.5 h-3.5 text-teal-700 shrink-0" aria-hidden="true" />
              <span>{formatDistance(distanceFromUserMeters)} from you</span>
              {typeof walkMinutesFromUser === 'number' && walkMinutesFromUser > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-300 font-normal">
                    ·
                  </span>
                  <span className="font-sans font-medium text-slate-600">
                    ~{walkMinutesFromUser} min walk
                  </span>
                </>
              )}
            </div>
          )}
          {stop.isMostFamous && (
            <div className="text-[11px] font-semibold text-amber-800">
              Most famous
            </div>
          )}
          {stop.whyFamous && (
            <p className="text-xs font-medium text-teal-800 leading-snug">
              {stop.whyFamous}
            </p>
          )}
          {stop.photoTip && (
            <p className="text-[11px] text-slate-600 leading-snug">
              Photo tip: {stop.photoTip}
            </p>
          )}
          {stop.address && (
            <p className="text-xs text-slate-500 leading-relaxed">{stop.address}</p>
          )}
          {stop.openingHours && (
            <p className="text-[11px] text-teal-700 font-medium leading-snug">
              Hours: {stop.openingHours}
            </p>
          )}
        </div>

        <div className="text-sm text-slate-800 leading-relaxed min-h-[48px] space-y-1.5">
          {isLoadingStory ? (
            <p className="text-slate-500">Checking verified sources for {stop.name}...</p>
          ) : (
            <>
              <p className={storyVerified === false ? 'text-slate-600 text-xs' : 'text-slate-800'}>
                {storyText ||
                  stop.summary ||
                  'No verified history or background record is on file for this listing.'}
              </p>
              {storyVerified && storySourceLabel && (
                <p className="text-[11px] font-medium text-teal-800">
                  Source:{' '}
                  {safeStorySourceUrl ? (
                    <a
                      href={safeStorySourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline hover:text-teal-900"
                    >
                      {storySourceLabel}
                    </a>
                  ) : (
                    storySourceLabel
                  )}
                </p>
              )}
              {storyVerified === false && (
                <p
                  data-testid="story-unverified-note"
                  className="text-[11px] text-slate-500"
                >
                  Unverified background — details shown are from map listing only (no invented history).
                </p>
              )}
            </>
          )}
        </div>

        {topReview && (
          <blockquote className="px-3 py-2 rounded-xl bg-slate-50 border border-slate-100 text-xs text-slate-600 leading-relaxed flex items-start gap-2">
            <Quote className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <span>&ldquo;{topReview}&rdquo;</span>
              <span className="block text-[10px] text-slate-400 mt-0.5">
                Visitor highlight · Google Maps
              </span>
            </div>
          </blockquote>
        )}

        <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!isInRoute && onAddToRoute && (
              <button
                type="button"
                data-testid="detail-add-to-route-btn"
                onClick={() => onAddToRoute(stop)}
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] rounded-xl bg-teal-700 text-white text-xs font-semibold hover:bg-teal-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Add to main route
              </button>
            )}
            {!isInRoute && onSetAsDestination && (
              <button
                type="button"
                onClick={() => onSetAsDestination(stop)}
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Navigation className="w-3.5 h-3.5" aria-hidden="true" />
                Go here
              </button>
            )}
            {storyText && !isLoadingStory && storyVerified !== false && (
              <button
                type="button"
                onClick={() => onPlayStory(storyText)}
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] rounded-xl bg-teal-700 text-white text-xs font-medium hover:bg-teal-800 transition-colors whitespace-nowrap shrink-0"
              >
                <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                Hear Story
              </button>
            )}
            {isInRoute && onToggleVisited && (
              <button
                type="button"
                onClick={() => onToggleVisited(stop.id)}
                className={`inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  stop.visited
                    ? 'bg-teal-50 text-teal-800 border border-teal-200'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {stop.visited ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
                ) : (
                  <Circle className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                {stop.visited ? 'Visited' : 'Check off'}
              </button>
            )}
            {isInRoute && onSwapStop && (
              <button
                type="button"
                disabled={isSwapping}
                onClick={() => onSwapStop(stop)}
                title="Swap this stop for a nearby alternative"
                className="inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl bg-slate-100 text-slate-700 text-xs font-medium hover:bg-teal-50 hover:text-teal-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
              >
                <ArrowLeftRight
                  className={`w-3.5 h-3.5 ${isSwapping ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                {isSwapping ? 'Swapping...' : 'Swap'}
              </button>
            )}
            {isInRoute && onFlagArea && (
              <button
                type="button"
                onClick={() => onFlagArea(stop)}
                title="Mark this spot noisy and reroute around it"
                className="inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl bg-slate-100 text-slate-700 text-xs font-medium hover:bg-amber-50 hover:text-amber-900 transition-colors whitespace-nowrap shrink-0"
              >
                <Flag className="w-3.5 h-3.5" aria-hidden="true" />
                Avoid noise
              </button>
            )}
            {stop.phoneNumber && (
              <a
                href={`tel:${stop.phoneNumber.replace(/\s+/g, '')}`}
                title={`Call ${stop.phoneNumber}`}
                className="inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl bg-emerald-50 text-emerald-800 border border-emerald-200 text-xs font-semibold hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0"
              >
                <Phone className="w-3.5 h-3.5" aria-hidden="true" />
                Call
              </a>
            )}
            {safeExternalUrl && (
              <a
                href={safeExternalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl bg-slate-100 text-slate-700 text-xs font-medium hover:bg-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                {safeExternalUrl.includes('google.') ? 'Maps' : safeExternalUrl.includes('openstreetmap.') ? 'OSM Map' : 'Website'}
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            )}
            {(!safeExternalUrl || !safeExternalUrl.includes('google.')) && (
              <a
                href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
                  stop.address ? `${stop.name}, ${stop.address}` : `${stop.name} ${stop.latitude.toFixed(5)},${stop.longitude.toFixed(5)}`
                )}`}
                target="_blank"
                rel="noopener noreferrer"
                title="Open photos, user reviews, and live status on Google Maps (free external link)"
                className="inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl bg-amber-50 text-amber-900 border border-amber-200/80 text-xs font-medium hover:bg-amber-100 transition-colors whitespace-nowrap shrink-0"
              >
                Photos &amp; Reviews
                <ExternalLink className="w-3 h-3" aria-hidden="true" />
              </a>
            )}
          </div>

          {isInRoute && (
            <button
              type="button"
              onClick={() => onRemoveStop(stop.id)}
              aria-label={`Remove ${stop.name} from tour`}
              className="inline-flex items-center gap-1 px-2.5 py-2 min-h-[38px] rounded-xl bg-rose-50 text-rose-700 text-xs font-medium hover:bg-rose-100 transition-colors whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              Remove
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
