# Wayfarer — Smart Walking Navigation & AI City Companion

**Wayfarer** is a full-stack walking navigation and local discovery web application built with React, Vite, TypeScript, Express, Google Maps Platform, MapLibre GL + OpenStreetMap, and multi-provider AI/voice routing.

It acts like a knowledgeable local walking friend: ask by text or voice for the nearest essential stop, famous landmarks to visit, photography spots, or a quiet vs. lively walking route in any city worldwide—and get verified street-level routes, live GPS stabilization, and distraction-free map pins.

---

## Core Features

### 1. Intent-Aware Discovery & Clean Pin Focus
- **Single vs. Multi-Option Intent (`src/shared/queryIntent.ts`)**:
  - **Essential / Nearest Queries** (*"nearest pharmacy"*, *"closest ATM"*): automatically selects and routes to the **single best grounded match** rather than cluttering the map with extra pins.
  - **Famous / Sightseeing Queries** (*"places to visit"*, *"photo spots"*, *"must-see walk"*): filters out generic street junctions, local wards, or low-signal venues using `src/shared/prominence.ts` (`fameScore`, Wikipedia/heritage presence, rating/review weight) and displays curated candidate options or a multi-stop walking tour.
  - **Clean Option Selection**: Picking an option clears competing suggestion markers to keep the map focused, while offering one-tap route mutations (*append*, *swap*, *remove*, *reorder*, *keep & update*).
- **Route Profiles (`src/shared/routeQuality.ts`)**:
  - Switch between **Balanced**, **Silent** (avoids noisy/crowded hazard corridors), **Lively**, **Scenic**, **Fast**, and **Accessible** (penalizes stairs).
  - Real-time street condition reporting (`noisy`, `crowded`, `construction`, `poor_lighting`, `uneven`, `quiet`, `shaded`) with automatic proximity merging, time-decay confidence scoring, and owner-scoped deletion.

### 2. Clean Startup & Live GPS Stabilization
- **No Pre-Fixed / Cached Location**: Starts on a neutral world view with `"No location set"`—never forces a hardcoded city or restores stale cached coordinates from `localStorage`. Users set their anchor naturally via live GPS, place search, map pin drop, or naming a destination in chat.
- **Anti-Jitter GPS Filtering (`src/shared/tourLogic.ts`, `src/shared/locationFilter.ts`)**: Distinguishes coarse IP-based estimates from high-accuracy GPS locks, dampens micro-jitter via coordinate quantization, and lets users override or manually pin their start location on the map.

### 3. Nearby Explorer Tab (`src/components/NearbyPlacesPanel.tsx`)
- Dedicated **Nearby** tab alongside **Chat**, **Route**, and **Voice** with instant category filters:
  - `All`, `Sights`, `Food & Cafe`, `Parks`, `Essentials`, and `Culture`
- Interactive green `+` map markers, **Pins** visibility toggle, **"Search here"** trigger when panning the map, and one-tap **`+ Add`** to insert any spot into the active walking route.

### 4. Verified Stories & Number-Synced Guidance
- **Zero-Fabrication Stories (`server/services/wikipediaService.ts`)**: Stop details (`LandmarkDetailCard.tsx`) verify place-name and coordinate alignment against Wikipedia / editorial sources, display source attribution links when verified, and clearly label listing-only fallback notes instead of inventing history.
- **Speech-to-Card Consistency (`src/shared/speechConsistency.ts`)**: Rehydrates and synchronizes spoken distances, walking minutes, ratings, and review counts with computed street-level route metrics, groups 4+ stops into **Morning / Midday / Evening** blocks, and recommends transit (rickshaw/taxi/bike) when legs exceed comfortable walking range.

### 5. Automatic Zero-Quota & Free Fallbacks
Wayfarer continues working seamlessly even if paid cloud APIs are unconfigured or hit quota limits:

| Capability | Primary Provider | Automatic Free / Open Fallback |
| --- | --- | --- |
| **Interactive Map** | Google Maps JS SDK (`@vis.gl/react-google-maps`) | MapLibre GL (`FreeMapCanvas.tsx`) with OpenFreeMap / OSM tiles (`gm_authFailure` & key-missing fallback) |
| **Places & Geocoding** | Google Places API (New) | Overpass API + Nominatim + Photon + Wikipedia Geosearch (`server/services/openPlacesService.ts`) |
| **Walking Routing** | Google Routes REST API | Open Source Routing Machine (OSRM foot profile) + hazard scoring |
| **Guide AI Planner** | `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` | Deterministic Local Planner (`generateLocalFreeGuidePlan`) |
| **Voice Input / TTS** | Groq Whisper / Gemini Audio & TTS / ElevenLabs | Browser `SpeechRecognition` & `window.speechSynthesis` |

> **Security Note**: All LLM, transcription, and TTS credentials (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`) live strictly server-side in `process.env`. No secret API keys are stored in browser `localStorage` or exposed in client settings.

---

## Architecture & Project Structure

```text
.
├── server.ts                         # Express + Vite middleware (dev) / static dist SPA (prod)
├── metadata.json                     # App metadata & browser permissions (geolocation, microphone)
├── vite.config.ts                    # Vite React + Tailwind v4 config (excludes maplibre-gl from prebundle)
├── .env.example                      # Documented environment variables template
│
├── server/
│   ├── cache.ts                      # Generic TTL + in-flight request coalescing cache
│   ├── sessions.ts                   # Session state, preference memory & saved route snapshots
│   ├── prompts/
│   │   └── guide.ts                  # Unified Zod-validated guide prompt schema & parser
│   ├── services/
│   │   ├── aiGateway.ts              # Multi-provider AI orchestrator, Whisper/Gemini voice & local planner
│   │   ├── localInsights.ts          # Curated regional city notes for grounded context
│   │   ├── openPlacesService.ts      # Free OSM (Nominatim, Photon, Overpass) + OSRM foot routing
│   │   ├── placesService.ts          # Google Places/Routes client with quota cooldown & OSM fallback
│   │   ├── reportStore.ts            # Community street-quality report store with merge & session auth
│   │   └── wikipediaService.ts       # Geotagged/title-verified Wikipedia stories & thumbnails
│   └── *.test.ts                     # Server unit & multi-turn conversation replay tests
│
└── src/
    ├── App.tsx                       # Root shell, quota/auth-failure fallback handling
    ├── main.tsx                      # React entry point
    ├── index.css                     # Tailwind CSS v4 + MapLibre/sheet styling
    ├── shared/                       # Isomorphic TypeScript logic shared by client & Node.js v22 backend
    │   ├── types.ts                  # Shared API, route, stop, report, preference & UI types
    │   ├── tourLogic.ts              # Coordinate math, 2-opt route ordering, GPS & preference helpers
    │   ├── queryIntent.ts            # Multilingual & typo-tolerant intent/mutation/UI-directive parser
    │   ├── prominence.ts             # Tourist fame scoring & generic junction filtering
    │   ├── routeQuality.ts           # Route comfort scoring, hazard bypasses & natural complaint parser
    │   ├── locationFilter.ts         # Geo bounding & result filtering utilities
    │   ├── speechConsistency.ts      # Placeholder hydration, number sync & transit suggestions
    │   └── *.test.ts                 # Shared unit test suites
    ├── components/
    │   ├── TourMapWorkspace.tsx      # Main map + sidebar coordinator, GPS stabilization & route state
    │   ├── TourSidebar.tsx           # Responsive desktop sidebar & draggable mobile bottom sheet
    │   ├── FreeMapCanvas.tsx         # MapLibre GL map renderer for zero-key / auth-failure fallback
    │   ├── RouteLayer.tsx            # Google Maps street polyline & alternative route renderer
    │   ├── NearbyPlacesPanel.tsx     # Categorized nearby POI discovery panel
    │   ├── LandmarkDetailCard.tsx    # Stop card with verified story attribution & quick actions
    │   ├── RouteManagerPanel.tsx     # Interactive stop list, route vibes, loop toggle & Maps export
    │   ├── PlaceSearchBar.tsx        # Google Places + OSM autocomplete search bar
    │   ├── PersonalizePanel.tsx      # Preferences, voice settings, engine selection & Clean Map Mode
    │   ├── SavedToursPanel.tsx       # Saved itinerary manager
    │   ├── VoiceInputBar.tsx         # Mic recorder, Whisper/Gemini/browser speech input & prompt chips
    │   ├── UserLocationLayer.tsx     # Live user location beacon & accuracy ring
    │   ├── PathReportsLayer.tsx      # Community path-quality markers & zone circles
    │   ├── AdvancedMarkerWithRef.tsx # Google AdvancedMarker wrapper
    │   └── WalkModeBanner.tsx        # Active turn-by-turn walk HUD banner
    ├── hooks/
    │   └── useAutocompleteSuggestions.ts # Google Places Autocomplete hook
    └── utils/
        ├── clientApi.ts              # Typed frontend API client for /api/* routes
        ├── speechPlayer.ts           # Server audio + Web Speech API playback queue
        └── storage.ts                # Non-secret localStorage persistence (preferences, saved tours, reports)
```

---

## API Reference

All endpoints are served from `server.ts`:

| Method & Path | Description |
| --- | --- |
| `GET /api/health` | Returns server uptime, active session count, report count, and places cache metrics. |
| `GET /api/capabilities` | Reports which server-side AI, TTS, and Maps providers are currently configured. |
| `GET /api/geocode/reverse?lat=&lng=` | Reverse-geocodes coordinates to a concise neighborhood/city label (Google -> Nominatim fallback). |
| `GET /api/places/nearby?lat=&lng=&category=&radius=` | Returns categorized nearby POIs (`all`, `sights`, `food`, `parks`, `essentials`, `culture`). |
| `GET /api/places/search?q=&lat=&lng=` | Text place search with optional coordinate bias. |
| `GET /api/places/details?placeId=` | Fetches detailed place metadata (hours, phone, editorial summary, Google/OSM fallback). |
| `POST /api/routes/walk` | Computes street-level walking legs and alternatives (Google Routes REST -> OSRM foot fallback). |
| `POST /api/places/alternatives` | Finds up to 3 alternative stops near a coordinate excluding already-shown names. |
| `GET /api/reports` | Lists active nearby street condition reports with session ownership flags. |
| `POST /api/reports` | Creates or merges a street-quality report (`32 m` spatial deduplication). |
| `PATCH /api/reports/:id/verify` | Upvotes (`confirm`) or clears (`cleared`) an existing community report. |
| `DELETE /api/reports/:id` | Deletes a report (verified against creating `sessionId`). |
| `POST /api/guide/answer` | Main tour/story planning endpoint handling intent parsing, prominence ranking, route mutations, and synced responses. |
| `POST /api/guide/reset` | Resets conversation memory for a session. |
| `POST /api/transcribe` | Transcribes recorded mic audio via Groq Whisper, Gemini, or OpenAI. |
| `POST /api/tts` | Synthesizes spoken audio via Gemini TTS or ElevenLabs, falling back cleanly to `{ fallback: 'browser' }`. |

---

## Environment Configuration

Copy `.env.example` to `.env` (or configure secrets in AI Studio **Settings > Secrets**). All keys are optional—Wayfarer operates using free OpenStreetMap, OSRM, MapLibre, browser speech, and its local planner even when no keys are supplied:

```dotenv
# Optional server-side AI / voice keys (kept strictly on the server)
GEMINI_API_KEY=""
GROQ_API_KEY=""
OPENAI_API_KEY=""
ELEVENLABS_API_KEY=""
ELEVENLABS_VOICE_ID=""

# Optional Google Maps Platform keys (blank uses MapLibre + OSM automatically)
VITE_GOOGLE_MAPS_API_KEY=""
GOOGLE_MAPS_API_KEY=""

APP_URL=""
```

---

## Running Locally (Step-by-Step)

### Prerequisites
- **Node.js `>= 22.6`** (Node v22+ is required so `node server.ts` runs native TypeScript directly)
- **npm** (comes with Node.js)

Check your Node version:
```bash
node -v
```

### 1. Clone / Open the Project Folder
```bash
cd wayfarer
```

### 2. Install Dependencies
```bash
npm install
```

### 3. Create `.env` (Optional — Works with Zero Keys!)
You can run Wayfarer **100% free with zero API keys** (it automatically uses MapLibre + OpenStreetMap + OSRM + Free Local guide planner + browser voice). If you want to add Gemini, Groq, OpenAI, ElevenLabs, or Google Maps keys, copy the template:

```bash
# macOS / Linux
cp .env.example .env

# Windows PowerShell
Copy-Item .env.example .env
```

Leave `.env` keys blank for the free local stack, or fill in any optional keys you want to use.

### 4. Start the Local Dev Server & Open in Browser
```bash
npm run dev
```
Wait until you see:
```text
Wayfarer Tour Guide server listening on http://0.0.0.0:3000
```
Then open in your browser:
- **App URL**: [http://localhost:3000](http://localhost:3000)

> **Browser Permissions Note**: `http://localhost:3000` is treated as a secure context by Chrome, Edge, Firefox, and Safari, so **live GPS ("My location")** and **microphone voice input** work locally when allowed in the browser prompt.

### 5. Run the Built Production Version Locally (Optional)
To test the exact production build locally:
```bash
npm run build
NODE_ENV=production npm start
```
On Windows PowerShell:
```powershell
npm run build
$env:NODE_ENV="production"; npm start
```
Then open [http://localhost:3000](http://localhost:3000).

### Troubleshooting Local Startup
- **Port 3000 already in use**: Stop the conflicting process, or override the port:
  ```bash
  PORT=3001 npm run dev
  ```
- **Google Maps shows blank / watermark**: Remove or leave `VITE_GOOGLE_MAPS_API_KEY=""` empty in `.env` so Wayfarer automatically switches to the free MapLibre + OpenStreetMap view.

---

## Scripts & Verification

### Development & Production
- **Install dependencies**: `npm install`
- **Run dev server** (Express + Vite on port `3000`): `npm run dev`
- **Type-check**: `npm run lint` (`tsc --noEmit`)
- **Build production bundle**: `npm run build` (`vite build` -> `dist/`)
- **Run production server**: `NODE_ENV=production npm start` (`node server.ts`)

> **Node.js v22 Strip-Only TypeScript Compatibility**: All server and shared TypeScript modules (`server.ts`, `server/**/*.ts`, `src/shared/**/*.ts`) use explicit `.ts` relative import extensions and avoid constructor parameter properties and TypeScript `enum`s so `node server.ts` executes directly without a separate backend compile step.

### Unit & Integration Tests
Run all 9 shared & server test suites (87 assertions covering coordinate math, query intent, prominence ranking, route quality, speech consistency, caching, AI error handling, OpenStreetMap parsing, and multi-turn conversation replay) directly with Node:

```bash
node --test src/shared/*.test.ts server/*.test.ts
```

