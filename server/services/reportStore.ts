import type {
  PathQualityReport,
  PathReportCategory,
  PathReportSeverity,
} from '../../src/shared/types.ts';
import {
  computeReportConfidence,
  createPathQualityReport,
  isReportActive,
} from '../../src/shared/routeQuality.ts';
import { haversineDistanceMeters } from '../../src/shared/tourLogic.ts';

const MAX_REPORTS = 1500;
const MERGE_DISTANCE_METERS = 32;

type StoredReportRecord = {
  report: PathQualityReport;
  ownerSessionId?: string;
};

export class PathReportStore {
  private readonly records = new Map<string, StoredReportRecord>();

  listNearby(
    lat?: number,
    lng?: number,
    radiusMeters = 15_000,
    viewerSessionId?: string
  ): PathQualityReport[] {
    const now = Date.now();
    const out: PathQualityReport[] = [];
    for (const rec of this.records.values()) {
      const report = rec.report;
      if (!isReportActive(report, now)) continue;
      if (typeof lat === 'number' && typeof lng === 'number') {
        const d = haversineDistanceMeters(
          { lat, lng },
          { lat: report.latitude, lng: report.longitude }
        );
        if (d > radiusMeters) continue;
      }
      out.push({
        ...report,
        isUserOwned:
          Boolean(rec.ownerSessionId && viewerSessionId && rec.ownerSessionId === viewerSessionId) ||
          (!rec.ownerSessionId && report.isUserOwned),
      });
    }
    return out.sort((a, b) => {
      const confDiff = computeReportConfidence(b, now) - computeReportConfidence(a, now);
      if (Math.abs(confDiff) > 8) return confDiff;
      return b.updatedAt - a.updatedAt;
    });
  }

  /**
   * Adds a report or merges into an existing active report of the same category
   * within 32m to prevent duplicate pin spam and improve data accuracy.
   */
  addOrMerge(input: {
    id?: string;
    category: PathReportCategory;
    severity?: PathReportSeverity;
    latitude: number;
    longitude: number;
    radiusMeters?: number;
    note?: string;
    streetLabel?: string;
    verifiedOnSite?: boolean;
    ownerSessionId?: string;
  }): { report: PathQualityReport; merged: boolean } {
    const now = Date.now();
    this.pruneIfNeeded(now);

    for (const existingRec of this.records.values()) {
      const existing = existingRec.report;
      if (existing.category !== input.category || !isReportActive(existing, now)) continue;
      const d = haversineDistanceMeters(
        { lat: existing.latitude, lng: existing.longitude },
        { lat: input.latitude, lng: input.longitude }
      );
      if (d <= MERGE_DISTANCE_METERS) {
        const updated: PathQualityReport = {
          ...existing,
          confirmations: existing.confirmations + 1,
          severity: Math.max(
            existing.severity,
            input.severity ?? existing.severity
          ) as PathReportSeverity,
          radiusMeters: Math.max(
            existing.radiusMeters,
            Math.min(300, input.radiusMeters ?? existing.radiusMeters)
          ),
          verifiedOnSite: existing.verifiedOnSite || Boolean(input.verifiedOnSite),
          note: input.note?.trim() || existing.note,
          streetLabel: input.streetLabel?.trim() || existing.streetLabel,
          updatedAt: now,
        };
        this.records.set(existing.id, {
          report: updated,
          ownerSessionId: existingRec.ownerSessionId ?? input.ownerSessionId,
        });
        return { report: { ...updated }, merged: true };
      }
    }

    const fresh = createPathQualityReport({
      id: input.id,
      category: input.category,
      severity: input.severity,
      latitude: input.latitude,
      longitude: input.longitude,
      radiusMeters: input.radiusMeters,
      note: input.note,
      streetLabel: input.streetLabel,
      nowMs: now,
      isUserOwned: true,
    });
    if (typeof input.verifiedOnSite === 'boolean') {
      fresh.verifiedOnSite = input.verifiedOnSite;
    }

    this.records.set(fresh.id, {
      report: fresh,
      ownerSessionId: input.ownerSessionId,
    });
    return { report: { ...fresh }, merged: false };
  }

  verify(id: string, vote: 'confirm' | 'cleared'): PathQualityReport | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    const existing = rec.report;
    const now = Date.now();
    const updated: PathQualityReport = {
      ...existing,
      confirmations:
        vote === 'confirm' ? existing.confirmations + 1 : existing.confirmations,
      clearedVotes:
        vote === 'cleared' ? existing.clearedVotes + 1 : existing.clearedVotes,
      updatedAt: vote === 'confirm' ? now : existing.updatedAt,
    };
    if (!isReportActive(updated, now)) {
      this.records.delete(id);
      return updated;
    }
    this.records.set(id, { ...rec, report: updated });
    return { ...updated };
  }

  remove(
    id: string,
    ownerSessionId?: string
  ): { ok: true } | { ok: false; reason: 'not_found' | 'forbidden' } {
    const rec = this.records.get(id);
    if (!rec) {
      return { ok: false, reason: 'not_found' };
    }
    if (rec.ownerSessionId && rec.ownerSessionId !== ownerSessionId) {
      return { ok: false, reason: 'forbidden' };
    }
    this.records.delete(id);
    return { ok: true };
  }

  count(): number {
    return this.records.size;
  }

  private pruneIfNeeded(now: number): void {
    if (this.records.size < MAX_REPORTS) return;
    for (const [id, rec] of this.records) {
      if (!isReportActive(rec.report, now)) {
        this.records.delete(id);
      }
    }
    while (this.records.size >= MAX_REPORTS) {
      const oldestKey = this.records.keys().next().value;
      if (!oldestKey) break;
      this.records.delete(oldestKey);
    }
  }
}

export const pathReportStore = new PathReportStore();
