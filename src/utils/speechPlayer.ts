import { fetchSynthesizedSpeech } from './clientApi';

let activeAudio: HTMLAudioElement | null = null;
let activeUrl: string | null = null;
let activeSpeechToken = 0;

// Cache one locked browser voice URI per (voicePersona + langPrefix) so fallback NEVER switches male/female randomly
const lockedBrowserVoiceCache = new Map<string, string>();

const FEMALE_PERSONAS = new Set(['Kore', 'Zephyr']);

const PREFERRED_FEMALE_VOICE_PATTERNS = [
  /google us english/i,
  /microsoft jenny|microsoft aria|microsoft zira|samantha|karen|victoria|ava|allison|serena|moira|tessa|fiona|veena/i,
  /female|woman|natural/i,
];

const PREFERRED_MALE_VOICE_PATTERNS = [
  /google uk english male/i,
  /microsoft guy|microsoft davis|microsoft david|daniel|alex|aaron|arthur|oliver|fred|rishi/i,
  /male|man/i,
];

const LANG_NAME_TO_BCP47: Record<string, string> = {
  english: 'en',
  spanish: 'es',
  french: 'fr',
  german: 'de',
  italian: 'it',
  japanese: 'ja',
  hindi: 'hi',
  nepali: 'ne',
  portuguese: 'pt',
  korean: 'ko',
  chinese: 'zh',
};

function resolveLangPrefix(language?: string): string {
  if (!language || language === 'Auto') return 'en';
  const clean = language.trim().toLowerCase();
  return LANG_NAME_TO_BCP47[clean] ?? clean.slice(0, 2);
}

function getAvailableVoices(): Promise<SpeechSynthesisVoice[]> {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return Promise.resolve([]);
  }
  const existing = window.speechSynthesis.getVoices();
  if (existing.length > 0) return Promise.resolve(existing);

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.speechSynthesis.removeEventListener('voiceschanged', finish);
      resolve(window.speechSynthesis.getVoices());
    };
    window.speechSynthesis.addEventListener('voiceschanged', finish);
    window.setTimeout(finish, 300);
  });
}

async function pickLockedBrowserVoice(
  voiceName: string | undefined,
  language: string | undefined
): Promise<SpeechSynthesisVoice | null> {
  const voices = await getAvailableVoices();
  if (voices.length === 0) return null;

  const persona = voiceName || 'Kore';
  const langPrefix = resolveLangPrefix(language);
  const cacheKey = `${persona}:${langPrefix}`;
  const cachedUri = lockedBrowserVoiceCache.get(cacheKey);
  if (cachedUri) {
    const match = voices.find((v) => v.voiceURI === cachedUri);
    if (match) return match;
  }

  const langMatches = voices.filter((v) =>
    v.lang.toLowerCase().startsWith(langPrefix)
  );
  const pool =
    langMatches.length > 0
      ? langMatches
      : voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
  const candidates = pool.length > 0 ? pool : voices;

  const isFemale = FEMALE_PERSONAS.has(persona);
  const patterns = isFemale
    ? PREFERRED_FEMALE_VOICE_PATTERNS
    : PREFERRED_MALE_VOICE_PATTERNS;
  const avoidPatterns = isFemale
    ? [/male|david|daniel|guy|davis|fred|alex|aaron|arthur|oliver|rishi/i]
    : [/female|zira|jenny|aria|samantha|karen|victoria|serena|moira|tessa|fiona|veena/i];

  let chosen: SpeechSynthesisVoice | null = null;
  for (const re of patterns) {
    const hit = candidates.find(
      (v) => re.test(v.name) && !avoidPatterns.some((av) => av.test(v.name))
    );
    if (hit) {
      chosen = hit;
      break;
    }
  }
  if (!chosen) {
    chosen =
      candidates.find((v) => !avoidPatterns.some((av) => av.test(v.name))) ??
      candidates[0] ??
      null;
  }

  if (chosen) {
    lockedBrowserVoiceCache.set(cacheKey, chosen.voiceURI);
  }
  return chosen;
}

export function stopActiveSpeech(): void {
  activeSpeechToken += 1;
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
  }
  if (activeUrl) {
    URL.revokeObjectURL(activeUrl);
    activeUrl = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

export async function playGuideSpeech(params: {
  text: string;
  muted: boolean;
  provider?: 'gemini' | 'elevenlabs';
  voiceName?: string;
  language?: string;
  speechRate?: number;
  onStart?: () => void;
  onEnd?: () => void;
}): Promise<void> {
  stopActiveSpeech();
  const token = activeSpeechToken;

  if (params.muted || !params.text.trim()) {
    params.onEnd?.();
    return;
  }

  const rate =
    typeof params.speechRate === 'number' &&
    params.speechRate >= 0.75 &&
    params.speechRate <= 1.5
      ? params.speechRate
      : 1.0;

  let shouldUseBrowserFallback = false;

  try {
    const blob = await fetchSynthesizedSpeech({
      text: params.text,
      provider: params.provider,
      voiceName: params.voiceName || 'Kore',
    });
    if (token !== activeSpeechToken) {
      params.onEnd?.();
      return;
    }
    if (!blob || blob.size < 48) {
      shouldUseBrowserFallback = true;
    } else {
      const url = URL.createObjectURL(blob);
      if (token !== activeSpeechToken) {
        URL.revokeObjectURL(url);
        params.onEnd?.();
        return;
      }
      activeUrl = url;
      const audio = new Audio(url);
      audio.playbackRate = rate;
      activeAudio = audio;

      audio.onplay = () => {
        if (token === activeSpeechToken) {
          params.onStart?.();
        }
      };
      audio.onended = () => {
        if (activeUrl === url) {
          URL.revokeObjectURL(url);
          activeUrl = null;
          activeAudio = null;
        }
        params.onEnd?.();
      };
      audio.onerror = () => {
        if (activeUrl === url) {
          URL.revokeObjectURL(url);
          activeUrl = null;
          activeAudio = null;
        }
        params.onEnd?.();
      };

      try {
        await audio.play();
      } catch (playErr) {
        // Clean up the object URL immediately on play failure
        if (activeUrl === url) {
          URL.revokeObjectURL(url);
          activeUrl = null;
          activeAudio = null;
        }
        const errName = playErr instanceof DOMException ? playErr.name : '';
        // If browser blocked autoplay (NotAllowedError) or playback was aborted by user,
        // do NOT drop into an inconsistent OS speechSynthesis voice — just let user tap Listen/Hear Story!
        if (errName === 'NotAllowedError' || errName === 'AbortError') {
          params.onEnd?.();
          return;
        }
        shouldUseBrowserFallback = true;
      }

      if (token !== activeSpeechToken && activeAudio === audio) {
        audio.pause();
        if (activeUrl === url) {
          URL.revokeObjectURL(url);
          activeUrl = null;
          activeAudio = null;
        }
        return;
      }
      if (!shouldUseBrowserFallback) {
        return;
      }
    }
  } catch {
    if (token !== activeSpeechToken) {
      params.onEnd?.();
      return;
    }
    shouldUseBrowserFallback = true;
  }

  // Only reached when server TTS explicitly unavailable — use ONE locked gender-matched voice
  if (
    shouldUseBrowserFallback &&
    token === activeSpeechToken &&
    typeof window !== 'undefined' &&
    'speechSynthesis' in window
  ) {
    try {
      const lockedVoice = await pickLockedBrowserVoice(
        params.voiceName,
        params.language
      );
      if (token !== activeSpeechToken) {
        params.onEnd?.();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(params.text);
      if (lockedVoice) {
        utterance.voice = lockedVoice;
        utterance.lang = lockedVoice.lang;
      }
      utterance.rate = rate;
      utterance.pitch = 1.0;
      utterance.onstart = () => {
        if (token === activeSpeechToken) params.onStart?.();
      };
      utterance.onend = () => params.onEnd?.();
      utterance.onerror = () => params.onEnd?.();
      window.speechSynthesis.speak(utterance);
      return;
    } catch {
      // Ignore browser speech failure
    }
  }
  params.onEnd?.();
}
