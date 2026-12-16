import { randomUUID } from 'node:crypto';
import type {
  LandmarkStop,
  SessionQualityMetrics,
  ShownOptionSummary,
  UserPreferences,
} from '../src/shared/types.ts';
import type { QueryIntentAnalysis } from '../src/shared/queryIntent.ts';
import { createEmptyPreferences, mergePreferences } from '../src/shared/tourLogic.ts';

export type ConversationTurn = {
  role: 'user' | 'assistant';
  content: string;
  lowConfidence?: boolean;
};

export type SavedSessionRoute = {
  id: string;
  label: string;
  createdAt: number;
  stops: LandmarkStop[];
};

export type SessionConversationState = {
  shownOptions: ShownOptionSummary[];
  lastShownStops?: LandmarkStop[];
  recentDiscussedStops?: LandmarkStop[];
  lastAddedStopNames: string[];
  lastRemovedStopName?: string;
  activeCategory?: string;
  radiusMeters?: number;
  lastQuery?: string;
  lastIntent?: QueryIntentAnalysis;
  askedClarificationForQuery?: string;
};

export type TourSession = {
  id: string;
  language: string;
  conversation: ConversationTurn[];
  preferences: UserPreferences;
  activeStops: LandmarkStop[];
  activeTourTheme?: string;
  savedRoutes: SavedSessionRoute[];
  conversationState: SessionConversationState;
  metrics: SessionQualityMetrics;
  updatedAt: number;
};

const MAX_SESSIONS = 2000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_HISTORY_TURNS = 20;
const MAX_SAVED_SESSION_ROUTES = 10;

function createEmptyConversationState(): SessionConversationState {
  return {
    shownOptions: [],
    lastAddedStopNames: [],
  };
}

function createEmptyMetrics(): SessionQualityMetrics {
  return {
    repeatedRequestCount: 0,
    clarificationCount: 0,
    wrongResultCount: 0,
    mismatchCorrectedCount: 0,
  };
}

export class SessionManager {
  private readonly sessions = new Map<string, TourSession>();

  getOrCreate(sessionId?: string): TourSession {
    this.pruneExpired();

    if (sessionId && this.sessions.has(sessionId)) {
      const existing = this.sessions.get(sessionId)!;
      existing.updatedAt = Date.now();
      // Refresh LRU order
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, existing);
      return existing;
    }

    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) {
        this.sessions.delete(oldest);
      }
    }

    const id = sessionId && sessionId.trim() ? sessionId.trim() : randomUUID();
    const session: TourSession = {
      id,
      language: 'English',
      conversation: [],
      preferences: createEmptyPreferences(),
      activeStops: [],
      savedRoutes: [],
      conversationState: createEmptyConversationState(),
      metrics: createEmptyMetrics(),
      updatedAt: Date.now(),
    };
    this.sessions.set(id, session);
    return session;
  }

  archiveRoute(session: TourSession, stops: LandmarkStop[], label?: string): void {
    const cleanStops = stops.filter(
      (s) => Number.isFinite(s.latitude) && Number.isFinite(s.longitude)
    );
    if (cleanStops.length === 0) return;
    const signature = cleanStops.map((s) => s.name.trim().toLowerCase()).join('|');
    const cleanLabel =
      label?.trim() ||
      (cleanStops.length === 1
        ? cleanStops[0].name
        : `${cleanStops[0].name} + ${cleanStops.length - 1} stops`);
    session.savedRoutes = session.savedRoutes.filter(
      (r) => r.stops.map((s) => s.name.trim().toLowerCase()).join('|') !== signature
    );
    session.savedRoutes.unshift({
      id: `route-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label: cleanLabel,
      createdAt: Date.now(),
      stops: cleanStops.map((s) => ({ ...s })),
    });
    if (session.savedRoutes.length > MAX_SAVED_SESSION_ROUTES) {
      session.savedRoutes = session.savedRoutes.slice(0, MAX_SAVED_SESSION_ROUTES);
    }
    session.updatedAt = Date.now();
  }

  reset(sessionId?: string): TourSession {
    if (sessionId) {
      this.sessions.delete(sessionId);
    }
    return this.getOrCreate(sessionId);
  }

  /**
   * Preserves full multilingual UTF-8 text (Devanagari, Nepali, Hindi, punctuation, em-dashes)
   * and maintains strictly alternating user/assistant turns.
   */
  appendTurn(
    session: TourSession,
    userContent: string,
    assistantContent: string,
    options?: { userLowConfidence?: boolean }
  ): void {
    const cleanUser = userContent.trim();
    const cleanAssistant = assistantContent.trim();
    if (!cleanUser && !cleanAssistant) return;

    const lastTurn = session.conversation[session.conversation.length - 1];
    if (lastTurn && lastTurn.role === 'user') {
      // Collapse consecutive user turn cleanly so alternation is preserved
      lastTurn.content = cleanUser || lastTurn.content;
      lastTurn.lowConfidence = options?.userLowConfidence || lastTurn.lowConfidence;
      if (cleanAssistant) {
        session.conversation.push({ role: 'assistant', content: cleanAssistant });
      }
    } else {
      if (cleanUser) {
        session.conversation.push({
          role: 'user',
          content: cleanUser,
          ...(options?.userLowConfidence ? { lowConfidence: true } : {}),
        });
      }
      if (cleanAssistant) {
        session.conversation.push({ role: 'assistant', content: cleanAssistant });
      }
    }

    if (session.conversation.length > MAX_HISTORY_TURNS) {
      session.conversation = session.conversation.slice(-MAX_HISTORY_TURNS);
      // Ensure slice starts on a user turn for clean LLM conversation framing
      if (session.conversation[0]?.role === 'assistant') {
        session.conversation.shift();
      }
    }
    session.updatedAt = Date.now();
  }

  updatePreferences(session: TourSession, delta: Partial<UserPreferences>): UserPreferences {
    session.preferences = mergePreferences(session.preferences, delta);
    session.updatedAt = Date.now();
    return session.preferences;
  }

  updateConversationState(
    session: TourSession,
    patch: Partial<SessionConversationState>
  ): SessionConversationState {
    session.conversationState = {
      ...session.conversationState,
      ...patch,
    };
    session.updatedAt = Date.now();
    return session.conversationState;
  }

  private pruneExpired(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, session] of this.sessions) {
      if (session.updatedAt < cutoff) {
        this.sessions.delete(id);
      } else {
        break;
      }
    }
  }

  activeCount(): number {
    return this.sessions.size;
  }
}

export const sessionManager = new SessionManager();
