/**
 * Curated local traveler insights migrated from voice_view_backend/reddit_discussions
 * and expanded for instant context enrichment with zero network overhead.
 */
const CITY_INSIGHTS: Array<{ keywords: string[]; notes: string[] }> = [
  {
    keywords: ['new york', 'nyc', 'manhattan', 'brooklyn'],
    notes: [
      'The Statue of Liberty ferry delivers great skyline views; morning departures avoid peak lines.',
      'Times Square is energetic late at night when the billboards glow, though side streets in Midtown offer calmer dining.',
      'Central Park around Bethesda Fountain and The Mall is ideal for scenic walking and people-watching.',
      'Walk the High Line or Greenwich Village backstreets for quieter historic brownstones and indie coffee.',
    ],
  },
  {
    keywords: ['san francisco', 'sf', 'bay area'],
    notes: [
      'North Beach and Telegraph Hill offer steep stairways, Coit Tower murals, and classic espresso bars.',
      'Ferry Building along the Embarcadero connects waterfront promenades with local artisan food stalls.',
      'Golden Gate Park and Palace of Fine Arts provide sheltered architectural and botanical walking loops.',
    ],
  },
  {
    keywords: ['london', 'westminster', 'soho', 'southbank'],
    notes: [
      'Walking along the South Bank from Westminster to Borough Market links iconic riverside landmarks with food culture.',
      'Bloomsbury squares and Covent Garden alleys reward slower architectural wandering.',
    ],
  },
  {
    keywords: ['tokyo', 'shibuya', 'shinjuku', 'asakusa', 'ginza'],
    notes: [
      'Early mornings around Senso-ji in Asakusa reveal quiet temple courtyards before daytime crowds arrive.',
      'Yanaka and Daikanyama provide tranquil pedestrian lanes, bookshops, and craft coffee stops.',
    ],
  },
  {
    keywords: ['paris', 'seine', 'marais', 'montmartre'],
    notes: [
      'Le Marais courtyard gardens and covered passages like Galerie Vivienne make atmospheric walking detours.',
      'Strolling the Seine embankments at golden hour connects Notre-Dame, Louvre courtyards, and Pont Alexandre III.',
    ],
  },
];

export function getLocalInsightsForLocation(locationName: string): string[] {
  const normalized = locationName.toLowerCase();
  const matched: string[] = [];
  for (const entry of CITY_INSIGHTS) {
    if (entry.keywords.some((kw) => normalized.includes(kw))) {
      matched.push(...entry.notes);
    }
  }
  return matched;
}
