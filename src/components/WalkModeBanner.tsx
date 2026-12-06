import {
  CheckCircle2,
  Navigation,
  Radio,
  Volume2,
  X,
} from 'lucide-react';
import type { LandmarkStop } from '../shared/types';
import {
  estimateWalkingMinutes,
  formatDistance,
  walkingSpeedForPace,
} from '../shared/tourLogic';

type WalkModeBannerProps = {
  nextStop: LandmarkStop;
  nextStopIndex: number;
  totalStops: number;
  completedCount: number;
  distanceMeters: number | null;
  pace?: string;
  nextStepInstruction?: string;
  nextStepDistanceMeters?: number;
  autoNarrate: boolean;
  isPlayingAudio: boolean;
  onToggleAutoNarrate: () => void;
  onHearStory: (stop: LandmarkStop) => void;
  onMarkArrived: (stopId: string) => void;
  onFocusStop: (stop: LandmarkStop) => void;
  onStopWalk: () => void;
};

export function WalkModeBanner({
  nextStop,
  nextStopIndex,
  totalStops,
  completedCount,
  distanceMeters,
  pace,
  nextStepInstruction,
  nextStepDistanceMeters,
  autoNarrate,
  isPlayingAudio,
  onToggleAutoNarrate,
  onHearStory,
  onMarkArrived,
  onFocusStop,
  onStopWalk,
}: WalkModeBannerProps) {
  const walkMins =
    typeof distanceMeters === 'number' && distanceMeters > 0
      ? estimateWalkingMinutes(distanceMeters * 1.2, walkingSpeedForPace(pace))
      : null;
  const isVeryClose = typeof distanceMeters === 'number' && distanceMeters <= 65;

  return (
    <div
      role="region"
      aria-label="Live walking guidance"
      data-testid="walk-mode-banner"
      className="bg-slate-950/94 backdrop-blur-xl text-white border border-white/10 rounded-2xl shadow-[0_18px_48px_-14px_rgba(15,23,42,0.55)] px-3.5 py-3 w-full max-w-[440px] space-y-2.5"
    >
      <div className="flex items-start justify-between gap-2.5">
        <button
          type="button"
          onClick={() => onFocusStop(nextStop)}
          className="flex items-start gap-2.5 min-w-0 text-left flex-1 group"
        >
          <span
            className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 ${
              isVeryClose ? 'bg-emerald-500 text-slate-950' : 'bg-teal-600 text-white'
            }`}
          >
            <Navigation className="w-4 h-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11px] font-mono-nums text-teal-300">
              <span>
                {isVeryClose
                  ? 'Arriving'
                  : `Next · Stop ${nextStopIndex + 1}/${totalStops}`}
              </span>
              {completedCount > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-500">
                    ·
                  </span>
                  <span className="text-slate-300">{completedCount} done</span>
                </>
              )}
            </div>
            <div className="font-display text-sm font-bold text-white truncate group-hover:text-teal-200 transition-colors">
              {nextStop.name}
            </div>
            <div className="text-xs font-mono-nums text-slate-300 mt-0.5 flex items-center gap-1.5 flex-wrap">
              {typeof distanceMeters === 'number' ? (
                <>
                  <span className="font-semibold text-white">
                    {formatDistance(distanceMeters)} from you
                  </span>
                  {walkMins !== null && (
                    <>
                      <span aria-hidden="true" className="text-slate-500">
                        ·
                      </span>
                      <span>~{walkMins} min walk</span>
                    </>
                  )}
                </>
              ) : (
                <span className="font-sans text-slate-400">
                  Enable My location for live distance
                </span>
              )}
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={onStopWalk}
          aria-label="End live walk mode"
          className="w-8 h-8 rounded-xl text-slate-400 hover:text-white hover:bg-white/10 inline-flex items-center justify-center shrink-0 transition-colors"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>

      {nextStepInstruction && (
        <div className="px-2.5 py-1.5 rounded-xl bg-white/8 text-[11px] text-slate-200 leading-snug flex items-center justify-between gap-2">
          <span className="truncate">{nextStepInstruction}</span>
          {typeof nextStepDistanceMeters === 'number' && nextStepDistanceMeters > 0 && (
            <span className="font-mono-nums text-teal-300 font-semibold shrink-0">
              {formatDistance(nextStepDistanceMeters)}
            </span>
          )}
        </div>
      )}

      <div className="flex items-center gap-1.5 flex-wrap">
        <button
          type="button"
          onClick={() => onHearStory(nextStop)}
          className="h-8 px-2.5 rounded-xl bg-teal-600 hover:bg-teal-500 text-white text-[11.5px] font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap"
        >
          <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
          {isPlayingAudio ? 'Replay' : 'Hear story'}
        </button>
        <button
          type="button"
          onClick={() => onMarkArrived(nextStop.id)}
          data-testid="walk-mode-arrived-btn"
          className="h-8 px-2.5 rounded-xl bg-white text-slate-950 hover:bg-slate-100 text-[11.5px] font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap"
        >
          <CheckCircle2 className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
          {nextStopIndex === totalStops - 1 ? 'Finish' : 'Arrived · Next'}
        </button>
        <button
          type="button"
          onClick={onToggleAutoNarrate}
          aria-pressed={autoNarrate}
          title="Automatically narrate stop story when within 65 meters"
          className={`h-8 px-2.5 rounded-xl text-[11px] font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap ml-auto ${
            autoNarrate
              ? 'bg-teal-500/20 text-teal-200 ring-1 ring-teal-400/40'
              : 'bg-white/8 text-slate-400 hover:text-white'
          }`}
        >
          <Radio className="w-3 h-3" aria-hidden="true" />
          Auto {autoNarrate ? 'on' : 'off'}
        </button>
      </div>
    </div>
  );
}
