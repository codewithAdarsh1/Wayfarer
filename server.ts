import dotenv from 'dotenv';
dotenv.config({ override: true });
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  formatGeminiHttpError,
  getServiceCapabilities,
  handleGuideAnswer,
  synthesizeSpeech,
  transcribeAudio,
} from './server/services/aiGateway.ts';
import {
  exploreNearbyPlaces,
  fetchGooglePlaceDetailsById,
  fetchGoogleWalkingRoutes,
  findAlternativePlaces,
  getPlacesCacheStats,
  isGooglePlacesQuotaFallbackActive,
  MapsQuotaError,
  reverseGeocode,
} from './server/services/placesService.ts';
import {
  fetchOpenWalkingRoutes,
  openAutocompletePlaces,
} from './server/services/openPlacesService.ts';
import { pathReportStore } from './server/services/reportStore.ts';
import { sessionManager } from './server/sessions.ts';
import { validatePromptInput } from './src/shared/tourLogic.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const routeProfileEnum = z.enum(['balanced', 'quiet', 'lively', 'scenic', 'fastest', 'accessible']);
const reportCategoryEnum = z.enum([
  'noisy',
  'crowded',
  'construction',
  'poor_lighting',
  'uneven',
  'quiet',
  'shaded',
]);

const answerSchema = z.object({
  sessionId: z.string().optional(),
  query: z.string().min(1).max(1200),
  cityName: z.string().max(200).optional().default(''),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  userLatitude: z.number().min(-90).max(90).optional(),
  userLongitude: z.number().min(-180).max(180).optional(),
  routeProfile: routeProfileEnum.optional(),
  isFirstRequest: z.boolean().default(false),
  preferredProvider: z.enum(['groq', 'gemini', 'openai', 'local']).optional(),
  mode: z.enum(['tour', 'story']).optional(),
  targetStopName: z.string().max(200).optional(),
  stopContext: z
    .object({
      summary: z.string().max(400).optional(),
      reviewHighlights: z.array(z.string().max(220)).max(3).optional(),
      address: z.string().max(240).optional(),
      primaryType: z.string().max(80).optional(),
      openingHours: z.string().max(200).optional(),
      hasWikipedia: z.boolean().optional(),
    })
    .optional(),
  activeStopNames: z.array(z.string().max(160)).max(15).optional(),
  shownOptions: z
    .array(
      z.object({
        letter: z.string().max(4),
        id: z.string().max(160),
        name: z.string().max(200),
        latitude: z.number().min(-90).max(90).optional(),
        longitude: z.number().min(-180).max(180).optional(),
        distanceMeters: z.number().optional(),
        minutes: z.number().optional(),
        rating: z.number().optional(),
        userRatingCount: z.number().optional(),
        hasWikipedia: z.boolean().optional(),
        primaryType: z.string().max(80).optional(),
        address: z.string().max(240).optional(),
        fameScore: z.number().optional(),
      })
    )
    .max(8)
    .optional(),
  lastAddedStopNames: z.array(z.string().max(160)).max(15).optional(),
  lowConfidence: z.boolean().optional(),
  feedbackCorrection: z
    .object({
      type: z.enum(['wrong_type', 'too_far', 'too_local_junction', 'already_visited']),
      targetName: z.string().max(200).optional(),
      targetCategory: z.string().max(80).optional(),
      originalQuery: z.string().max(600).optional(),
    })
    .optional(),
  nearbyReports: z
    .array(
      z.object({
        category: reportCategoryEnum,
        severity: z.union([z.literal(1), z.literal(2), z.literal(3)]),
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        radiusMeters: z.number().min(20).max(500),
        note: z.string().max(180).optional(),
      })
    )
    .max(40)
    .optional(),
  preferences: z
    .object({
      likes: z.array(z.string().max(80)).max(12).optional(),
      dislikes: z.array(z.string().max(80)).max(12).optional(),
      interests: z.array(z.string().max(80)).max(12).optional(),
      visited: z.array(z.string().max(120)).max(25).optional(),
      excludeCategories: z.array(z.string().max(80)).max(15).optional(),
      pace: z.string().max(40).optional(),
      routeProfile: routeProfileEnum.optional(),
      duration: z.enum(['quick', 'classic', 'extended']).optional(),
      preferredLanguage: z.string().max(40).optional(),
    })
    .optional(),
});

const createReportSchema = z.object({
  id: z.string().max(80).optional(),
  sessionId: z.string().max(120).optional(),
  category: reportCategoryEnum,
  severity: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  radiusMeters: z.number().min(40).max(300).default(100),
  note: z.string().max(180).optional(),
  streetLabel: z.string().max(100).optional(),
  verifiedOnSite: z.boolean().optional(),
});

const verifyReportSchema = z.object({
  vote: z.enum(['confirm', 'cleared']),
});

const transcribeSchema = z.object({
  audioBase64: z.string().min(10),
  mimeType: z.string().default('audio/webm'),
  provider: z.enum(['groq', 'gemini', 'openai', 'local']).optional(),
});

const ttsSchema = z.object({
  text: z.string().min(1).max(1200),
  provider: z.enum(['gemini', 'elevenlabs']).optional(),
  voiceName: z.string().optional(),
});

const alternativesSchema = z.object({
  query: z.string().min(1).max(200),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  excludeNames: z.array(z.string().max(160)).max(20).default([]),
});

const walkRouteSchema = z.object({
  waypoints: z
    .array(
      z.object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
    )
    .min(2)
    .max(14),
  alternatives: z.boolean().optional().default(true),
});

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      activeSessions: sessionManager.activeCount(),
      activeReports: pathReportStore.count(),
      cache: getPlacesCacheStats(),
    });
  });

  app.get('/api/capabilities', (_req, res) => {
    res.json(getServiceCapabilities());
  });

  app.get('/api/geocode/reverse', async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: 'Valid lat and lng query parameters are required.' });
    }
    try {
      const address = await reverseGeocode(lat, lng);
      return res.json({ address });
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(err.status).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: 'Reverse geocoding failed.' });
    }
  });

  const nearbyCategoryEnum = z.enum(['all', 'sights', 'food', 'parks', 'essentials', 'culture']);

  app.get('/api/places/nearby', async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: 'Valid lat and lng query parameters are required.' });
    }
    const rawRadius = Number(req.query.radius);
    const radius = Number.isFinite(rawRadius) ? Math.min(8000, Math.max(500, rawRadius)) : 3000;
    const catParsed = nearbyCategoryEnum.safeParse(req.query.category);
    const category = catParsed.success ? catParsed.data : 'all';
    try {
      const places = await exploreNearbyPlaces(lat, lng, radius, category);
      return res.json({ places, usingOsmFallback: isGooglePlacesQuotaFallbackActive() });
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(err.status).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: 'Failed to load nearby places.' });
    }
  });

  // Free OpenStreetMap (Photon + Nominatim) autocomplete backup when Google Places Autocomplete hits quota
  app.get('/api/places/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length < 2 || q.length > 160) {
      return res.json({ places: [] });
    }
    const rawLat = req.query.lat !== undefined ? Number(req.query.lat) : undefined;
    const rawLng = req.query.lng !== undefined ? Number(req.query.lng) : undefined;
    const biasLat = rawLat !== undefined && Number.isFinite(rawLat) ? rawLat : undefined;
    const biasLng = rawLng !== undefined && Number.isFinite(rawLng) ? rawLng : undefined;
    try {
      const places = await openAutocompletePlaces(q, biasLat, biasLng, 6);
      return res.json({ places, source: 'osm' });
    } catch {
      return res.json({ places: [], source: 'osm' });
    }
  });

  app.get('/api/places/details', async (req, res) => {
    const placeId = typeof req.query.placeId === 'string' ? req.query.placeId.trim() : '';
    if (!placeId) {
      return res.status(400).json({ error: 'placeId is required.' });
    }
    try {
      const place = await fetchGooglePlaceDetailsById(placeId);
      if (!place) {
        return res.status(404).json({ error: 'Place details unavailable.' });
      }
      return res.json({ place });
    } catch {
      return res.status(500).json({ error: 'Failed to load place details.' });
    }
  });

  // Walking routing endpoint: uses Google Routes REST API when configured, with automatic OSRM fallback
  app.post('/api/routes/walk', async (req, res) => {
    const parsed = walkRouteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Valid waypoints array (2-14 points) required.' });
    }
    try {
      const googleRoutes = await fetchGoogleWalkingRoutes(
        parsed.data.waypoints,
        parsed.data.alternatives
      );
      if (googleRoutes.length > 0) {
        return res.json({ routes: googleRoutes, source: 'google' });
      }
      const routes = await fetchOpenWalkingRoutes(parsed.data.waypoints, parsed.data.alternatives);
      return res.json({ routes, source: 'osrm' });
    } catch {
      return res.json({ routes: [], source: 'osrm' });
    }
  });

  app.post('/api/places/alternatives', async (req, res) => {
    const parsed = alternativesSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid alternative lookup payload.' });
    }
    try {
      const alternatives = await findAlternativePlaces({
        query: parsed.data.query,
        latitude: parsed.data.latitude,
        longitude: parsed.data.longitude,
        excludeNames: parsed.data.excludeNames,
        maxResults: 3,
      });
      return res.json({ alternatives });
    } catch (err) {
      if (err instanceof MapsQuotaError) {
        return res.status(err.status).json({
          error: err.message,
          quotaExceeded: true,
        });
      }
      return res.status(500).json({ error: 'Failed to find alternative stops.' });
    }
  });

  // Community / user-reported path quality endpoints
  app.get('/api/reports', (req, res) => {
    const rawLat = req.query.lat;
    const rawLng = req.query.lng;
    const radius = Math.min(50_000, Math.max(500, Number(req.query.radius) || 20_000));
    const lat = rawLat !== undefined ? Number(rawLat) : undefined;
    const lng = rawLng !== undefined ? Number(rawLng) : undefined;
    if (
      (lat !== undefined && !Number.isFinite(lat)) ||
      (lng !== undefined && !Number.isFinite(lng))
    ) {
      return res.status(400).json({ error: 'Invalid lat/lng filter parameters.' });
    }
    const viewerSessionId =
      typeof req.query.sessionId === 'string'
        ? req.query.sessionId
        : typeof req.headers['x-wayfarer-session'] === 'string'
          ? req.headers['x-wayfarer-session']
          : undefined;
    const reports = pathReportStore.listNearby(lat, lng, radius, viewerSessionId);
    return res.json({ reports });
  });

  app.post('/api/reports', (req, res) => {
    const parsed = createReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid path quality report payload.' });
    }
    const headerSession =
      typeof req.headers['x-wayfarer-session'] === 'string'
        ? req.headers['x-wayfarer-session']
        : undefined;
    const { sessionId: bodySessionId, ...reportFields } = parsed.data;
    const result = pathReportStore.addOrMerge({
      ...reportFields,
      ownerSessionId: bodySessionId || headerSession,
    });
    return res.status(result.merged ? 200 : 201).json(result);
  });

  app.patch('/api/reports/:id/verify', (req, res) => {
    const parsed = verifyReportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Vote must be "confirm" or "cleared".' });
    }
    const updated = pathReportStore.verify(req.params.id, parsed.data.vote);
    if (!updated) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    return res.json({ report: updated });
  });

  app.delete('/api/reports/:id', (req, res) => {
    const callerSessionId =
      typeof req.headers['x-wayfarer-session'] === 'string'
        ? req.headers['x-wayfarer-session']
        : typeof req.query.sessionId === 'string'
          ? req.query.sessionId
          : typeof (req.body as { sessionId?: string } | undefined)?.sessionId === 'string'
            ? (req.body as { sessionId?: string }).sessionId
            : undefined;
    const outcome = pathReportStore.remove(req.params.id, callerSessionId);
    if (!outcome.ok) {
      if (outcome.reason === 'forbidden') {
        return res.status(403).json({ error: 'You can only delete path reports created in your session.' });
      }
      return res.status(404).json({ error: 'Report not found.' });
    }
    return res.json({ ok: true });
  });

  app.post('/api/guide/answer', async (req, res) => {
    const parsed = answerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid guide request payload.' });
    }
    const validation = validatePromptInput(parsed.data.query);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    try {
      const serverReports = pathReportStore.listNearby(
        parsed.data.latitude,
        parsed.data.longitude,
        5000
      );
      const result = await handleGuideAnswer({
        ...parsed.data,
        query: validation.cleaned,
        serverReports,
      });
      return res.json(result);
    } catch (err) {
      const formatted = formatGeminiHttpError(err, 'guide');
      if (formatted.isQuota) {
        console.warn('[/api/guide/answer] quota reached:', formatted.retryAfterSeconds ? `retry in ${formatted.retryAfterSeconds}s` : 'cooldown active');
        if (formatted.retryAfterSeconds) {
          res.setHeader('Retry-After', String(formatted.retryAfterSeconds));
        }
      } else {
        console.error('[/api/guide/answer] error:', formatted.error);
      }
      return res.status(formatted.status).json({
        error: formatted.error,
        code: formatted.code,
        ...(formatted.retryAfterSeconds ? { retryAfterSeconds: formatted.retryAfterSeconds } : {}),
      });
    }
  });

  app.post('/api/guide/reset', (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined;
    const session = sessionManager.reset(sessionId);
    res.json({ sessionId: session.id, preferences: session.preferences });
  });

  app.post('/api/transcribe', async (req, res) => {
    const parsed = transcribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid audio transcription payload.' });
    }
    try {
      const result = await transcribeAudio(parsed.data);
      return res.json(result);
    } catch (err) {
      const formatted = formatGeminiHttpError(err, 'transcribe');
      if (formatted.isQuota) {
        console.warn('[/api/transcribe] quota reached:', formatted.retryAfterSeconds ? `retry in ${formatted.retryAfterSeconds}s` : 'cooldown active');
        if (formatted.retryAfterSeconds) {
          res.setHeader('Retry-After', String(formatted.retryAfterSeconds));
        }
      } else {
        console.error('[/api/transcribe] error:', formatted.error);
      }
      return res.status(formatted.status).json({
        error: formatted.error,
        code: formatted.code,
        ...(formatted.retryAfterSeconds ? { retryAfterSeconds: formatted.retryAfterSeconds } : {}),
      });
    }
  });

  app.post('/api/tts', async (req, res) => {
    const parsed = ttsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid text-to-speech payload.' });
    }
    try {
      const result = await synthesizeSpeech(parsed.data);
      if (!('audioBuffer' in result)) {
        res.setHeader('X-TTS-Provider', 'browser');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(200).json({ fallback: 'browser' });
      }
      res.setHeader('Content-Type', result.mimeType);
      res.setHeader('X-TTS-Provider', result.providerUsed);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(result.audioBuffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Speech synthesis failed.';
      console.warn('[/api/tts] falling back to browser speech:', message);
      res.setHeader('X-TTS-Provider', 'browser');
      return res.status(200).json({ fallback: 'browser' });
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Wayfarer Tour Guide server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
