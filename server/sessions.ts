import { randomUUID } from 'node:crypto';
import type { LandmarkStop, UserPreferences } from '../src/shared/types.ts';
import { createEmptyPreferences, mergePreferences } from '../src/shared/tourLogic.ts';

export type ConversationTurn = {
  role: 'user' | 'assistant';
  content: string;
};

export type TourSession = {
  id: string;
  language: string;
  conversation: ConversationTurn[];
  preferences: UserPreferences;
  activeStops: LandmarkStop[];
  updatedAt: number;
};

const MAX_SESSIONS = 2000;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_HISTORY_TURNS = 16;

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
      updatedAt: Date.now(),
    };
    this.sessions.set(id, session);
    return session;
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
