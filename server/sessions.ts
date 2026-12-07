import { randomUUID } from 'node:crypto';
import type { LandmarkStop, UserPreferences } from '../src/shared/types.ts';
import { createEmptyPreferences, mergePreferences } from '../src/shared/tourLogic.ts';

export type ConversationTurn = {
  role: 'user' | 'assistant';
  content: string;
};

export type SavedSessionRoute = {
  id: string;
  label: string;
  createdAt: number;
  stops: LandmarkStop[];
};

export type TourSession = {
  id: string;
  language: string;
  conversation: ConversationTurn[];
  preferences: UserPreferences;
  activeStops: LandmarkStop[];
  activeTourTheme?: string;
  savedRoutes: SavedSessionRoute[];
  updatedAt: number;
};

const MAX_SESSIONS = 2000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_HISTORY_TURNS = 16;
const MAX_SAVED_SESSION_ROUTES = 10;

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
      updatedAt: Date.now(),
    };
    this.sessions.set(id, session);
    return session;
  }

  archiveRoute(session: TourSession, stops: LandmarkStop[], label?: string): void {
    const cleanStops = stops.filter((s) => Number.isFinite(s.latitude) && Number.isFinite(s.longitude));
    if (cleanStops.length === 0) return;
    const signature = cleanStops.map((s) => s.name.trim().toLowerCase()).join('|');
    const cleanLabel =
      label?.trim() ||
      (cleanStops.length === 1
        ? cleanStops[0].name
        : `${cleanStops[0].name} + ${cleanStops.length - 1} stops`);
    // Remove identical duplicate snapshot so latest label moves to top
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

  appendTurn(session: TourSession, userContent: string, assistantContent: string): void {
    session.conversation.push(
      { role: 'user', content: userContent },
      { role: 'assistant', content: assistantContent }
    );
    if (session.conversation.length > MAX_HISTORY_TURNS) {
      session.conversation = session.conversation.slice(-MAX_HISTORY_TURNS);
    }
    session.updatedAt = Date.now();
  }

  updatePreferences(session: TourSession, delta: Partial<UserPreferences>): UserPreferences {
    session.preferences = mergePreferences(session.preferences, delta);
    session.updatedAt = Date.now();
    return session.preferences;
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
