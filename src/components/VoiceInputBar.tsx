import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { MessageSquare, Mic, Send, Square, VolumeX } from 'lucide-react';
import type { AiProviderId } from '../shared/types';
import { ApiRequestError, transcribeVoiceRecording } from '../utils/clientApi';
import { normalizeAudioMimeType, validatePromptInput } from '../shared/tourLogic';

type BrowserSpeechRecognition = {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const DEFAULT_CHAT_PROMPTS = [
  'Quiet walk',
  'Places to visit',
  'Nearest pharmacy',
];

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result);
    };
    reader.onerror = () => reject(new Error('Failed to read audio recording.'));
    reader.readAsDataURL(blob);
  });
}

export function useVoiceRecorder(params: {
  isBusy: boolean;
  preferredProvider?: AiProviderId;
  onSubmitPrompt: (text: string, meta?: { lowConfidence?: boolean }) => void;
}) {
  const { isBusy, preferredProvider, onSubmitPrompt } = params;
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [isQuotaError, setIsQuotaError] = useState(false);
  const [useBrowserMic, setUseBrowserMic] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);

  const isBrowserMicSupported = getSpeechRecognitionCtor() !== null;
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const transcriptBufferRef = useRef('');
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);

  const stopTracks = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // ignore cleanup abort errors
        }
        recognitionRef.current = null;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore cleanup stop errors
        }
      }
      stopTracks();
    };
  }, [stopTracks]);

  const startBrowserSpeech = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setRecordingError('Browser speech recognition is unavailable here. Switch to Chat to type.');
      return;
    }
    try {
      const recognition = new Ctor();
      recognition.lang = navigator.language || 'en-US';
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      recognition.continuous = false;
      transcriptBufferRef.current = '';
      setLiveTranscript('');

      recognition.onresult = (ev) => {
        let combined = '';
        for (let i = 0; i < ev.results.length; i += 1) {
          combined += ev.results[i]?.[0]?.transcript || '';
        }
        transcriptBufferRef.current = combined.trim();
        setLiveTranscript(transcriptBufferRef.current);
      };

      recognition.onerror = (ev) => {
        setIsRecording(false);
        recognitionRef.current = null;
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          setRecordingError('Microphone permission denied. Switch to Chat to type instead.');
        } else if (ev.error !== 'aborted' && ev.error !== 'no-speech') {
          setRecordingError('Browser speech recognition stopped. Tap the mic to retry.');
        }
      };

      recognition.onend = () => {
        setIsRecording(false);
        recognitionRef.current = null;
        const spoken = transcriptBufferRef.current.trim();
        transcriptBufferRef.current = '';
        setLiveTranscript('');
        if (!spoken) {
          setRecordingError('Could not hear clear speech. Tap the mic and try again.');
          return;
        }
        const check = validatePromptInput(spoken);
        if (check.valid) {
          setRecordingError(null);
          const words = check.cleaned.split(/\s+/).filter(Boolean);
          const lowConfidence = words.length <= 2 && check.cleaned.length < 10;
          onSubmitPrompt(check.cleaned, { lowConfidence });
        }
      };

      recognitionRef.current = recognition;
      setIsRecording(true);
      setRecordingError(null);
      setIsQuotaError(false);
      recognition.start();
    } catch {
      setIsRecording(false);
      setRecordingError('Could not start browser speech recognition. Switch to Chat to type.');
    }
  }, [onSubmitPrompt]);

  const startRecording = useCallback(async () => {
    if (isBusy || isTranscribing || isRecording) return;
    setRecordingError(null);
    setIsQuotaError(false);

    if (useBrowserMic && isBrowserMicSupported) {
      startBrowserSpeech();
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      if (isBrowserMicSupported) {
        setUseBrowserMic(true);
        startBrowserSpeech();
        return;
      }
      setRecordingError('Microphone recording is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const supportedType = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t));
      const recorder = supportedType
        ? new MediaRecorder(stream, { mimeType: supportedType })
        : new MediaRecorder(stream);
      chunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        stopTracks();
        const rawMime = recorder.mimeType || supportedType || 'audio/webm';
        const cleanMime = normalizeAudioMimeType(rawMime);
        const audioBlob = new Blob(chunksRef.current, { type: rawMime });
        chunksRef.current = [];

        if (audioBlob.size < 256) {
          setRecordingError('Recording was too short. Try speaking a bit longer.');
          return;
        }

        setIsTranscribing(true);
        try {
          const audioBase64 = await blobToBase64(audioBlob);
          const { text } = await transcribeVoiceRecording({
            audioBase64,
            mimeType: cleanMime,
            provider: preferredProvider,
          });
          const check = validatePromptInput(text);
          if (!check.valid) {
            setRecordingError('Could not hear clear speech. Tap the mic and try again.');
            return;
          }
          const words = check.cleaned.split(/\s+/).filter(Boolean);
          const lowConfidence = words.length <= 2 && check.cleaned.length < 10;
          onSubmitPrompt(check.cleaned, { lowConfidence });
        } catch (err) {
          const quotaHit =
            (err instanceof ApiRequestError &&
              (err.status === 429 || err.code === 'QUOTA_EXHAUSTED')) ||
            (err instanceof Error &&
              (err.message.includes('quota') || err.message.includes('RESOURCE_EXHAUSTED')));
          setIsQuotaError(quotaHit);
          setRecordingError(
            err instanceof Error ? err.message : 'Unable to transcribe audio.'
          );
        } finally {
          setIsTranscribing(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
    } catch (err) {
      stopTracks();
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setRecordingError('Microphone permission denied. Switch to Chat to type instead.');
      } else {
        setRecordingError('Could not access your microphone. Switch to Chat to type instead.');
      }
    }
  }, [
    isBrowserMicSupported,
    isBusy,
    isRecording,
    isTranscribing,
    onSubmitPrompt,
    preferredProvider,
    startBrowserSpeech,
    stopTracks,
    useBrowserMic,
  ]);

  const stopRecording = useCallback(() => {
    if (!isRecording) return;
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        setIsRecording(false);
      }
      return;
    }
    if (!mediaRecorderRef.current) return;
    setIsRecording(false);
    if (mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  }, [isRecording]);

  const toggleRecording = useCallback(() => {
    if (isRecording) {
      stopRecording();
    } else {
      void startRecording();
    }
  }, [isRecording, startRecording, stopRecording]);

  const enableBrowserMicAndListen = useCallback(() => {
    setUseBrowserMic(true);
    setRecordingError(null);
    setIsQuotaError(false);
    startBrowserSpeech();
  }, [startBrowserSpeech]);

  return {
    isRecording,
    isTranscribing,
    recordingError,
    isQuotaError,
    useBrowserMic,
    isBrowserMicSupported,
    liveTranscript,
    clearRecordingError: () => {
      setRecordingError(null);
      setIsQuotaError(false);
    },
    setUseBrowserMic,
    enableBrowserMicAndListen,
    startRecording,
    stopRecording,
    toggleRecording,
  };
}

type ChatComposerProps = {
  isBusy: boolean;
  hasStops: boolean;
  followUpSuggestions: string[];
  compact?: boolean;
  onFocusInput?: () => void;
  onSubmitPrompt: (text: string, meta?: { lowConfidence?: boolean }) => void;
  onEnterVoiceMode: () => void;
};

export function VoiceInputBar({
  isBusy,
  hasStops,
  followUpSuggestions,
  compact = false,
  onFocusInput,
  onSubmitPrompt,
  onEnterVoiceMode,
}: ChatComposerProps) {
  const [textInput, setTextInput] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    const check = validatePromptInput(textInput);
    if (!check.valid) {
      setValidationError(check.error || 'Please enter a message for Wayfarer.');
      return;
    }
    setValidationError(null);
    setTextInput('');
    onSubmitPrompt(check.cleaned);
  };

  const rawSuggestions =
    followUpSuggestions.length > 0
      ? followUpSuggestions
      : hasStops
        ? [
            'Too crowded, silent route',
            'Give me a lively route',
            'Optimize stop order',
          ]
        : DEFAULT_CHAT_PROMPTS;
  const seenChips = new Set<string>();
  const suggestions = rawSuggestions.filter((chip) => {
    const key = chip.trim().toLowerCase();
    if (!key || seenChips.has(key)) return false;
    seenChips.add(key);
    return true;
  });

  return (
    <div className={compact ? 'space-y-1.5' : 'space-y-2'}>
      {!compact && (
        <div className="flex flex-nowrap overflow-x-auto gap-1.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              disabled={isBusy}
              onClick={() => {
                setValidationError(null);
                onSubmitPrompt(suggestion);
              }}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-slate-100/90 hover:bg-teal-50 hover:text-teal-800 disabled:opacity-50 rounded-xl transition-colors whitespace-nowrap shrink-0"
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}

      {validationError && (
        <div role="alert" className="px-3 py-1.5 rounded-xl bg-rose-50 text-rose-800 text-xs">
          {validationError}
        </div>
      )}

      <form onSubmit={handleSubmit} className="flex items-center gap-2">
        <label htmlFor="wayfarer-prompt-input" className="sr-only">
          Ask Wayfarer
        </label>
        <input
          id="wayfarer-prompt-input"
          type="text"
          value={textInput}
          onFocus={onFocusInput}
          onChange={(e) => {
            setTextInput(e.target.value);
            if (validationError) setValidationError(null);
          }}
          disabled={isBusy}
          placeholder={
            hasStops
              ? 'Ask or say "too crowded, silent route"...'
              : 'Ask for places, quiet walks...'
          }
          className="flex-1 min-w-0 h-11 px-3.5 rounded-2xl bg-slate-100/90 border border-transparent text-sm text-slate-900 placeholder:text-slate-500 focus:bg-white focus:border-teal-600 focus:outline-none disabled:opacity-60 transition-colors"
        />

        <button
          type="button"
          onClick={onEnterVoiceMode}
          disabled={isBusy}
          title="Speak with Voice Mode"
          aria-label="Switch to Voice Mode"
          className="h-11 w-11 rounded-2xl bg-slate-100/90 text-slate-700 hover:bg-teal-50 hover:text-teal-800 disabled:opacity-50 inline-flex items-center justify-center transition-colors shrink-0"
        >
          <Mic className="w-4 h-4" aria-hidden="true" />
        </button>

        <button
          type="submit"
          disabled={isBusy}
          aria-label="Send message to Wayfarer"
          className="h-11 w-11 sm:w-auto sm:px-3.5 rounded-2xl bg-teal-700 text-white hover:bg-teal-800 active:scale-[0.98] disabled:opacity-50 inline-flex items-center justify-center gap-1.5 text-xs font-semibold transition-all whitespace-nowrap shrink-0"
        >
          <Send className="w-4 h-4" aria-hidden="true" />
          <span className="hidden sm:inline">Send</span>
        </button>
      </form>
    </div>
  );
}

type VoiceModeSurfaceProps = {
  currentArea: string;
  stopsCount: number;
  isBusy: boolean;
  isPlayingAudio: boolean;
  isRecording: boolean;
  isTranscribing: boolean;
  recordingError: string | null;
  isQuotaError?: boolean;
  useBrowserMic?: boolean;
  isBrowserMicSupported?: boolean;
  liveTranscript?: string;
  onUseBrowserMic?: () => void;
  onUseCloudMic?: () => void;
  onToggleRecording: () => void;
  onStopAudio: () => void;
  onSwitchToChat: () => void;
};

export function VoiceModeSurface({
  currentArea,
  stopsCount,
  isBusy,
  isPlayingAudio,
  isRecording,
  isTranscribing,
  recordingError,
  isQuotaError = false,
  useBrowserMic = false,
  isBrowserMicSupported = false,
  liveTranscript = '',
  onUseBrowserMic,
  onUseCloudMic,
  onToggleRecording,
  onStopAudio,
  onSwitchToChat,
}: VoiceModeSurfaceProps) {
  const statusTitle = isRecording
    ? 'Listening...'
    : isTranscribing
      ? 'Transcribing...'
      : isBusy
        ? 'Finding places...'
        : isPlayingAudio
          ? 'Wayfarer is speaking'
          : 'Voice Mode';

  const statusSubtitle = isRecording
    ? 'Tap the button below when finished speaking'
    : isTranscribing
      ? 'Turning your voice into a search'
      : isBusy
        ? `Checking nearby places around ${currentArea}`
        : isPlayingAudio
          ? 'Tap Stop Audio or interrupt by speaking'
          : 'Tap the microphone and ask for any store, water, office, or walk';

  return (
    <div
      aria-label="Voice mode interface"
      className="flex-1 flex flex-col items-center justify-between py-6 px-5 text-center"
    >
      <div className="space-y-1 max-w-[280px]">
        <h2 className="font-display text-base font-bold text-slate-900">
          {statusTitle}
        </h2>
        <p className="text-xs text-slate-500 leading-relaxed">{statusSubtitle}</p>
      </div>

      {/* Central Interactive Acoustic Mic Control */}
      <div className="my-6 flex flex-col items-center gap-4">
        <div className="relative flex items-center justify-center">
          {(isRecording || isPlayingAudio) && (
            <span
              className={`absolute w-28 h-28 rounded-full animate-ping ${
                isRecording ? 'bg-rose-400/25' : 'bg-teal-400/25'
              }`}
            />
          )}
          <button
            type="button"
            onClick={onToggleRecording}
            disabled={isBusy || isTranscribing}
            aria-label={isRecording ? 'Stop voice recording' : 'Start voice recording'}
            className={`relative w-20 h-20 rounded-full flex items-center justify-center shadow-lg transition-all disabled:opacity-50 ${
              isRecording
                ? 'bg-rose-600 hover:bg-rose-700 text-white scale-105'
                : 'bg-teal-700 hover:bg-teal-800 text-white'
            }`}
          >
            {isRecording ? (
              <Square className="w-7 h-7 fill-current" aria-hidden="true" />
            ) : (
              <Mic className="w-8 h-8" aria-hidden="true" />
            )}
          </button>
        </div>

        {(isRecording || isPlayingAudio || isBusy || isTranscribing) && (
          <div className="flex items-center gap-1.5 h-6" aria-hidden="true">
            {[0, 1, 2, 3, 4, 5, 6].map((bar) => (
              <span
                key={bar}
                className={`w-1.5 h-5 rounded-full wayfarer-wave-bar ${
                  isRecording ? 'bg-rose-600' : 'bg-teal-700'
                }`}
                style={{ animationDelay: `${bar * 0.1}s` }}
              />
            ))}
          </div>
        )}

        {isPlayingAudio && !isRecording && (
          <button
            type="button"
            onClick={onStopAudio}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-medium transition-colors"
          >
            <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
            Stop Audio
          </button>
        )}

        {liveTranscript && isRecording && (
          <p className="max-w-[290px] px-3 py-1.5 rounded-xl bg-slate-100 text-slate-800 text-xs italic">
            “{liveTranscript}”
          </p>
        )}

        {useBrowserMic && !recordingError && (
          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <span>Using browser speech mic</span>
            {onUseCloudMic && (
              <button
                type="button"
                onClick={onUseCloudMic}
                className="text-teal-700 hover:text-teal-900 font-medium underline"
              >
                Retry AI mic
              </button>
            )}
          </div>
        )}

        {recordingError && (
          <div
            role="alert"
            className={`max-w-[300px] px-3 py-2.5 rounded-xl border text-xs leading-relaxed space-y-2 ${
              isQuotaError
                ? 'bg-amber-50 border-amber-200 text-amber-950'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            <p>{recordingError}</p>
            {isQuotaError && isBrowserMicSupported && onUseBrowserMic && (
              <button
                type="button"
                data-testid="use-browser-mic-btn"
                onClick={onUseBrowserMic}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold transition-colors"
              >
                <Mic className="w-3.5 h-3.5" aria-hidden="true" />
                Use browser mic
              </button>
            )}
          </div>
        )}
      </div>

      {/* Bottom Footer in Voice Mode */}
      <div className="w-full flex items-center justify-between gap-2 pt-3 border-t border-slate-100">
        {stopsCount > 0 ? (
          <button
            type="button"
            onClick={onSwitchToChat}
            className="text-xs font-medium text-teal-700 hover:text-teal-900"
          >
            View {stopsCount} pinned stops
          </button>
        ) : (
          <span className="text-xs text-slate-400">Chat hidden in Voice Mode</span>
        )}

        <button
          type="button"
          onClick={onSwitchToChat}
          className="inline-flex items-center gap-1.5 h-9 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-medium transition-colors shrink-0"
        >
          <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
          Back to Chat
        </button>
      </div>
    </div>
  );
}
