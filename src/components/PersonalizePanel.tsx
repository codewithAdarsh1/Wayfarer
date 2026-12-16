import { Check, Compass, Cpu, EyeOff, RotateCcw, Volume2 } from 'lucide-react';
import type {
  AiProviderId,
  GuideVoiceName,
  RouteProfile,
  ServiceCapabilities,
  TourDurationPreference,
  UserPreferences,
} from '../shared/types';
import { createEmptyPreferences } from '../shared/tourLogic';
import { ROUTE_PROFILE_META } from '../shared/routeQuality';

type PersonalizePanelProps = {
  preferences: UserPreferences;
  capabilities: ServiceCapabilities | null;
  preferredAiProvider: AiProviderId;
  isBusy: boolean;
  onChangePreferences: (next: UserPreferences) => void;
  onChangeAiProvider: (provider: AiProviderId) => void;
  onApplyAndPlan: () => void;
  onPreviewVoice: (voiceName: GuideVoiceName) => void;
};

const PACE_OPTIONS = [
  { value: 'relaxed', label: 'Relaxed' },
  { value: 'moderate', label: 'Moderate' },
  { value: 'brisk', label: 'Brisk' },
] as const;

const DURATION_OPTIONS: Array<{
  value: TourDurationPreference;
  label: string;
  sub: string;
}> = [
  { value: 'quick', label: 'Quick', sub: '~1 hr' },
  { value: 'classic', label: 'Classic', sub: '~2 hr' },
  { value: 'extended', label: 'Extended', sub: '~3 hr' },
];

const INTEREST_OPTIONS = [
  'Stores & Groceries',
  'Water & Essentials',
  'Coffee & Food',
  'Offices & Workspaces',
  'Parks & Views',
  'Architecture',
  'Art & Museums',
  'Hidden Gems',
];

const AVOID_OPTIONS = [
  'Noisy streets',
  'Heavy crowds',
  'Poor lighting',
  'Steep hills',
  'Long lines',
];

const PROFILE_OPTIONS: RouteProfile[] = ['balanced', 'quiet', 'lively', 'fastest'];

const VOICE_OPTIONS: Array<{ value: GuideVoiceName; label: string }> = [
  { value: 'Kore', label: 'Kore · Warm & clear (Female)' },
  { value: 'Zephyr', label: 'Zephyr · Bright & gentle (Female)' },
  { value: 'Puck', label: 'Puck · Friendly & steady (Male)' },
  { value: 'Charon', label: 'Charon · Deep & calm (Male)' },
];

const SPEED_OPTIONS = [
  { value: 0.9, label: '0.9x' },
  { value: 1.0, label: '1.0x' },
  { value: 1.15, label: '1.15x' },
];

const LANGUAGE_OPTIONS = [
  'Auto',
  'English',
  'Spanish',
  'French',
  'German',
  'Italian',
  'Japanese',
];

function toggleArrayItem(list: string[], item: string): string[] {
  const lower = item.toLowerCase();
  if (list.some((x) => x.toLowerCase() === lower)) {
    return list.filter((x) => x.toLowerCase() !== lower);
  }
  return [...list, item];
}

export function PersonalizePanel({
  preferences,
  capabilities,
  preferredAiProvider,
  isBusy,
  onChangePreferences,
  onChangeAiProvider,
  onApplyAndPlan,
  onPreviewVoice,
}: PersonalizePanelProps) {
  const activeRate = preferences.speechRate ?? 1.0;
  const activeVoice = preferences.voiceName ?? 'Kore';
  const activeDuration = preferences.duration ?? 'classic';
  const activeLang = preferences.preferredLanguage ?? 'Auto';
  const activeProfile = preferences.routeProfile ?? 'balanced';

  return (
    <div className="space-y-5 text-sm">
      {/* Preferred Route Style */}
      <div className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <span className="font-display text-xs font-semibold text-slate-800">
            Default Route Style
          </span>
          <span className="text-xs text-slate-500">
            {ROUTE_PROFILE_META[activeProfile].label}
          </span>
        </div>
        <div className="grid grid-cols-4 gap-1 p-1 bg-slate-100 rounded-xl">
          {PROFILE_OPTIONS.map((id) => {
            const active = activeProfile === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => onChangePreferences({ ...preferences, routeProfile: id })}
                className={`py-2 px-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? id === 'quiet'
                      ? 'bg-teal-700 text-white shadow-sm'
                      : id === 'lively'
                        ? 'bg-amber-600 text-white shadow-sm'
                        : 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {ROUTE_PROFILE_META[id].shortLabel}
              </button>
            );
          })}
        </div>
      </div>

      {/* Walking Pace */}
      <div className="space-y-2">
        <div className="flex items-baseline justify-between">
          <span className="font-display text-xs font-semibold text-slate-800">
            Walking Pace
          </span>
          <span className="text-xs text-slate-500 capitalize">{preferences.pace}</span>
        </div>
        <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
          {PACE_OPTIONS.map((opt) => {
            const active = preferences.pace.toLowerCase() === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  onChangePreferences({ ...preferences, pace: opt.value })
                }
                className={`py-2 px-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tour Length */}
      <div className="space-y-2">
        <span className="block font-display text-xs font-semibold text-slate-800">
          Tour Length
        </span>
        <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
          {DURATION_OPTIONS.map((opt) => {
            const active = activeDuration === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  onChangePreferences({ ...preferences, duration: opt.value })
                }
                className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors ${
                  active
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span className="block">{opt.label}</span>
                <span className="block text-[11px] font-mono-nums text-slate-500">
                  {opt.sub}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Interests */}
      <div className="space-y-2">
        <span className="block font-display text-xs font-semibold text-slate-800">
          Interests & Themes
        </span>
        <div className="grid grid-cols-2 gap-1.5">
          {INTEREST_OPTIONS.map((interest) => {
            const active = preferences.interests.some(
              (x) => x.toLowerCase() === interest.toLowerCase()
            );
            return (
              <button
                key={interest}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  onChangePreferences({
                    ...preferences,
                    interests: toggleArrayItem(preferences.interests, interest),
                  })
                }
                className={`flex items-center justify-between gap-1.5 px-3 py-2 min-h-[40px] rounded-xl border text-xs font-medium transition-colors text-left ${
                  active
                    ? 'bg-teal-50 border-teal-600 text-teal-900'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="truncate">{interest}</span>
                {active && <Check className="w-3.5 h-3.5 text-teal-700 shrink-0" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* Avoid Preferences */}
      <div className="space-y-2">
        <span className="block font-display text-xs font-semibold text-slate-800">
          Avoid Along Route
        </span>
        <div className="flex flex-wrap gap-1.5">
          {AVOID_OPTIONS.map((avoid) => {
            const active = preferences.dislikes.some(
              (x) => x.toLowerCase() === avoid.toLowerCase()
            );
            return (
              <button
                key={avoid}
                type="button"
                aria-pressed={active}
                onClick={() =>
                  onChangePreferences({
                    ...preferences,
                    dislikes: toggleArrayItem(preferences.dislikes, avoid),
                  })
                }
                className={`px-3 py-2 min-h-[38px] rounded-xl border text-xs font-medium transition-colors ${
                  active
                    ? 'bg-slate-900 border-slate-900 text-white'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {avoid}
              </button>
            );
          })}
        </div>
      </div>

      {/* Voice, Speed & Language */}
      <div className="pt-3 border-t border-slate-100 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-display text-xs font-semibold text-slate-800">
            Audio & Language
          </span>
          <button
            type="button"
            onClick={() => onPreviewVoice(activeVoice)}
            className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800"
          >
            <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
            Test Voice
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="space-y-1 block">
            <span className="text-xs text-slate-500">Guide Voice</span>
            <select
              value={activeVoice}
              onChange={(e) =>
                onChangePreferences({
                  ...preferences,
                  voiceName: e.target.value as GuideVoiceName,
                })
              }
              className="w-full h-10 px-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-medium text-slate-800 focus:outline-none focus:border-teal-600"
            >
              {VOICE_OPTIONS.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 block">
            <span className="text-xs text-slate-500">Language</span>
            <select
              value={activeLang}
              onChange={(e) =>
                onChangePreferences({
                  ...preferences,
                  preferredLanguage: e.target.value,
                })
              }
              className="w-full h-10 px-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-medium text-slate-800 focus:outline-none focus:border-teal-600"
            >
              {LANGUAGE_OPTIONS.map((lang) => (
                <option key={lang} value={lang}>
                  {lang === 'Auto' ? 'Auto-detect' : lang}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="space-y-1.5">
          <span className="block text-xs text-slate-500">Narration Speed</span>
          <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
            {SPEED_OPTIONS.map((s) => {
              const active = Math.abs(activeRate - s.value) < 0.02;
              return (
                <button
                  key={s.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onChangePreferences({ ...preferences, speechRate: s.value })
                  }
                  className={`py-1.5 rounded-lg text-xs font-mono-nums font-medium transition-colors ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {s.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Guide Engine & Clean Map Mode */}
        <div className="pt-3 border-t border-slate-100 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-display text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-teal-700" aria-hidden="true" />
              Guide Engine
            </span>
            {capabilities?.groq && (
              <span className="text-[11px] font-medium text-teal-700">Server engine ready</span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
            {(
              [
                ...(capabilities?.groq ? [{ id: 'groq', label: 'Fast Cloud' }] : []),
                ...(capabilities?.gemini ? [{ id: 'gemini', label: 'Gemini' }] : []),
                ...(capabilities?.openai ? [{ id: 'openai', label: 'GPT-4o' }] : []),
                { id: 'local', label: 'Free Local' },
              ] as Array<{ id: AiProviderId; label: string }>
            ).map((provider) => {
              const active = preferredAiProvider === provider.id;
              return (
                <button
                  key={provider.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onChangeAiProvider(provider.id)}
                  className={`py-1.5 px-2 rounded-lg text-xs font-medium transition-colors ${
                    active
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {provider.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            aria-pressed={Boolean(preferences.cleanMapMode)}
            onClick={() =>
              onChangePreferences({
                ...preferences,
                cleanMapMode: !preferences.cleanMapMode,
              })
            }
            className={`w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border text-xs font-medium transition-colors ${
              preferences.cleanMapMode
                ? 'bg-slate-900 border-slate-900 text-white'
                : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
              Clean Map Mode (hide extra clutter)
            </span>
            <span>{preferences.cleanMapMode ? 'On' : 'Off'}</span>
          </button>
        </div>
      </div>

      {/* Actions */}
      <div className="pt-3 border-t border-slate-100 flex items-center gap-2">
        <button
          type="button"
          disabled={isBusy}
          onClick={onApplyAndPlan}
          className="flex-1 h-10 px-3 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
        >
          <Compass className="w-3.5 h-3.5" aria-hidden="true" />
          Plan Walk with Preferences
        </button>

        <button
          type="button"
          onClick={() => onChangePreferences(createEmptyPreferences())}
          aria-label="Reset personalized settings"
          className="h-10 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium inline-flex items-center justify-center gap-1 transition-colors shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
          Reset
        </button>
      </div>
    </div>
  );
}
