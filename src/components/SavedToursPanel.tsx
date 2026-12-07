import { useMemo, useState, type FormEvent } from 'react';
import { Bookmark, MapPin, MessageSquare, Pencil, Search, Star, Trash2, Check, X } from 'lucide-react';
import type { LandmarkStop, SavedTourPlan } from '../shared/types';
import {
  filterAndSortSavedTours,
  formatDistance,
  formatDuration,
} from '../shared/tourLogic';

type SavedToursPanelProps = {
  savedTours: SavedTourPlan[];
  currentStops: LandmarkStop[];
  currentArea: string;
  tourTheme?: string;
  onSaveCurrentTour: (title: string) => void;
  onLoadTour: (tour: SavedTourPlan, openTab?: 'route' | 'chat') => void;
  onToggleFavorite: (tourId: string) => void;
  onRenameTour: (tourId: string, title: string) => void;
  onDeleteTour: (tourId: string) => void;
  onGoToRouteTab: () => void;
};

export function SavedToursPanel({
  savedTours,
  currentStops,
  currentArea,
  tourTheme,
  onSaveCurrentTour,
  onLoadTour,
  onToggleFavorite,
  onRenameTour,
  onDeleteTour,
  onGoToRouteTab,
}: SavedToursPanelProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'favorites'>('all');
  const [draftTitle, setDraftTitle] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');

  const visibleTours = useMemo(
    () => filterAndSortSavedTours(savedTours, searchQuery, filterMode),
    [savedTours, searchQuery, filterMode]
  );

  const handleSaveSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (currentStops.length === 0) return;
    onSaveCurrentTour(draftTitle.trim() || tourTheme || `${currentArea} Walk`);
    setDraftTitle('');
  };

  return (
    <div className="space-y-4">
      {currentStops.length > 0 && (
        <form
          onSubmit={handleSaveSubmit}
          className="p-3 rounded-xl bg-teal-50/70 border border-teal-200 space-y-2"
        >
          <div className="flex items-center justify-between gap-2 text-xs font-display font-semibold text-teal-950">
            <span>Save Active Itinerary</span>
            <span className="font-mono-nums text-teal-700 font-normal">
              {currentStops.length} stops
            </span>
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="save-tour-title-input" className="sr-only">
              Name your saved tour plan
            </label>
            <input
              id="save-tour-title-input"
              type="text"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              placeholder={tourTheme || `${currentArea} Walk`}
              className="flex-1 min-w-0 h-9 px-2.5 rounded-lg bg-white border border-teal-200 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-teal-600"
            />
            <button
              type="submit"
              className="h-9 px-3 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
            >
              <Bookmark className="w-3.5 h-3.5" aria-hidden="true" />
              Save Plan
            </button>
          </div>
        </form>
      )}

      {savedTours.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search
                className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <label htmlFor="saved-tours-search" className="sr-only">
                Filter saved tours
              </label>
              <input
                id="saved-tours-search"
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter saved walks..."
                className="w-full h-9 pl-8 pr-2.5 rounded-lg bg-slate-100 border border-slate-200 text-xs text-slate-900 placeholder:text-slate-500 focus:bg-white focus:border-teal-600 focus:outline-none"
              />
            </div>

            <div className="flex items-center p-0.5 bg-slate-100 rounded-lg shrink-0">
              <button
                type="button"
                aria-pressed={filterMode === 'all'}
                onClick={() => setFilterMode('all')}
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  filterMode === 'all'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                All
              </button>
              <button
                type="button"
                aria-pressed={filterMode === 'favorites'}
                onClick={() => setFilterMode('favorites')}
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  filterMode === 'favorites'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Starred
              </button>
            </div>
          </div>
        </div>
      )}

      {visibleTours.length > 0 ? (
        <ul className="space-y-2.5">
          {visibleTours.map((tour) => {
            const isEditing = editingId === tour.id;
            const dateStr = new Date(tour.savedAt).toLocaleDateString(undefined, {
              month: 'short',
              day: 'numeric',
            });

            return (
              <li
                key={tour.id}
                className="p-3 rounded-xl border border-slate-200 bg-white space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    {isEditing ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          value={editingTitle}
                          onChange={(e) => setEditingTitle(e.target.value)}
                          onKeyDown={(ev) => {
                            if (ev.key === 'Enter') {
                              ev.preventDefault();
                              if (editingTitle.trim()) {
                                onRenameTour(tour.id, editingTitle.trim());
                              }
                              setEditingId(null);
                            } else if (ev.key === 'Escape') {
                              ev.preventDefault();
                              setEditingId(null);
                            }
                          }}
                          autoFocus
                          aria-label="Edit tour title"
                          className="flex-1 min-w-0 h-8 px-2 rounded-lg border border-teal-600 text-xs text-slate-900 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            if (editingTitle.trim()) {
                              onRenameTour(tour.id, editingTitle.trim());
                            }
                            setEditingId(null);
                          }}
                          aria-label="Confirm rename"
                          className="p-1.5 rounded-lg bg-teal-700 text-white"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          aria-label="Cancel rename"
                          className="p-1.5 rounded-lg bg-slate-100 text-slate-600"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <h3 className="font-display text-sm font-semibold text-slate-900 truncate">
                        {tour.title}
                      </h3>
                    )}

                    <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500 font-mono-nums">
                      <span className="font-sans truncate max-w-[160px]">{tour.areaLabel}</span>
                      <span aria-hidden="true">·</span>
                      <span>{tour.stops.length} stops</span>
                      {tour.routeSummary && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{formatDistance(tour.routeSummary.distanceMeters)}</span>
                          <span aria-hidden="true">·</span>
                          <span>{formatDuration(tour.routeSummary.durationMillis)}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{dateStr}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => onToggleFavorite(tour.id)}
                      aria-label={
                        tour.favorite
                          ? `Remove ${tour.title} from starred`
                          : `Star ${tour.title}`
                      }
                      className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 transition-colors"
                    >
                      <Star
                        className={`w-4 h-4 ${
                          tour.favorite ? 'fill-amber-400 text-amber-500' : 'text-slate-400'
                        }`}
                      />
                    </button>
                    {!isEditing && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(tour.id);
                          setEditingTitle(tour.title);
                        }}
                        aria-label={`Rename ${tour.title}`}
                        className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 transition-colors"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDeleteTour(tour.id)}
                      aria-label={`Delete ${tour.title}`}
                      className="p-1.5 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-700 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <p className="text-xs text-slate-600 truncate">
                  {tour.stops.map((s) => s.name).join(' -> ')}
                </p>

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => onLoadTour(tour, 'chat')}
                    className="h-9 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
                    Continue in Chat
                  </button>
                  <button
                    type="button"
                    onClick={() => onLoadTour(tour, 'route')}
                    className="h-9 rounded-lg bg-teal-50 hover:bg-teal-100 text-teal-900 border border-teal-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                    Route Steps
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="py-6 px-3 text-center border border-dashed border-slate-200 rounded-xl bg-slate-50/70 space-y-2">
          <Bookmark className="w-6 h-6 text-slate-400 mx-auto" aria-hidden="true" />
          <p className="text-sm font-medium text-slate-800">
            {savedTours.length === 0 ? 'No saved tour plans yet' : 'No matching saved walks'}
          </p>
          <p className="text-xs text-slate-500">
            {savedTours.length === 0
              ? 'Generate a walking tour and click Save Plan to keep your favorite routes for later.'
              : 'Clear your search filter or switch to All to see your saved plans.'}
          </p>
          {savedTours.length === 0 && currentStops.length === 0 && (
            <button
              type="button"
              onClick={onGoToRouteTab}
              className="mt-1 inline-flex items-center justify-center h-9 px-3.5 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-medium transition-colors"
            >
              Plan Your First Walk
            </button>
          )}
        </div>
      )}
    </div>
  );
}
