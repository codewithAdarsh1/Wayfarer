import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCloudProviderOrder,
  extractRetryDelaySeconds,
  formatGeminiHttpError,
  GeminiQuotaError,
  getGroqApiKey,
  getServiceCapabilities,
  GroqQuotaError,
  isModelNotFoundMessage,
  isQuotaErrorMessage,
} from './services/aiGateway.ts';
import { sanitizeApiKey } from '../src/shared/tourLogic.ts';
import { SessionManager } from './sessions.ts';
import { decodeEncodedPolyline } from './services/placesService.ts';

test('extractRetryDelaySeconds parses RetryInfo JSON and plain retry delays', () => {
  const raw =
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"10241s"}]}}';
  assert.equal(extractRetryDelaySeconds(raw), 10241);
  assert.equal(extractRetryDelaySeconds('Please retry in 42.3s.'), 43);
  assert.equal(extractRetryDelaySeconds('No delay info here'), undefined);
});

test('isQuotaErrorMessage and isModelNotFoundMessage classify Gemini errors accurately', () => {
  assert.equal(isQuotaErrorMessage('RESOURCE_EXHAUSTED: FreeTier quota limit 20'), true);
  assert.equal(isQuotaErrorMessage('{"error":{"code":429}}'), true);
  assert.equal(isQuotaErrorMessage('Network timeout'), false);

  assert.equal(isModelNotFoundMessage('404 NOT_FOUND model invalid'), true);
  assert.equal(isModelNotFoundMessage('200 OK'), false);
});

test('formatGeminiHttpError returns clean 429 JSON instead of raw upstream dump', () => {
  const raw429 = new Error(
    '{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"10241s"}]}}'
  );
  const formatted = formatGeminiHttpError(raw429, 'transcribe');
  assert.equal(formatted.status, 429);
  assert.equal(formatted.code, 'QUOTA_EXHAUSTED');
  assert.equal(formatted.isQuota, true);
  assert.equal(formatted.retryAfterSeconds, 10241);
  assert.equal(formatted.error.includes('Settings > Secrets'), true);
  assert.equal(formatted.error.startsWith('{'), false);

  const quotaErr = new GeminiQuotaError('Custom quota message', 90);
  const qFormatted = formatGeminiHttpError(quotaErr, 'guide');
  assert.equal(qFormatted.status, 429);
  assert.equal(qFormatted.retryAfterSeconds, 90);

  const authErr = formatGeminiHttpError(new Error('PERMISSION_DENIED'), 'transcribe');
  assert.equal(authErr.status, 403);
  assert.equal(authErr.code, 'API_KEY_ERROR');

  const groqAuth = formatGeminiHttpError(new Error('GROQ_API_KEY_INVALID'), 'guide');
  assert.equal(groqAuth.status, 401);
  assert.equal(groqAuth.code, 'API_KEY_ERROR');

  const groqQuota = formatGeminiHttpError(new GroqQuotaError('Groq limit'), 'guide');
  assert.equal(groqQuota.status, 429);
  assert.equal(groqQuota.isQuota, true);
});

test('sanitizeApiKey rejects template placeholders and getGroqApiKey reads sanitized server env', () => {
  assert.equal(sanitizeApiKey('MY_GEMINI_API_KEY'), '');
  assert.equal(sanitizeApiKey('MY_GOOGLE_MAPS_API_KEY'), '');
  assert.equal(sanitizeApiKey('YOUR_KEY_HERE'), '');
  assert.equal(sanitizeApiKey('  gsk_real_key_123  '), 'gsk_real_key_123');
  assert.equal(typeof getGroqApiKey(), 'string');

  const caps = getServiceCapabilities();
  assert.ok(caps.aiProviders.includes('local'));
  assert.ok(caps.ttsProviders.includes('browser'));
});

test('SessionManager.archiveRoute preserves unique tour snapshots for restore', () => {
  const mgr = new SessionManager();
  const s = mgr.getOrCreate('test-archive');
  const tourA = [
    { id: '1', name: 'Dream Garden Biratnagar', latitude: 26.46, longitude: 87.28 },
    { id: '2', name: 'Kanchanbari', latitude: 26.48, longitude: 87.27 },
  ];
  mgr.archiveRoute(s, tourA, 'Biratnagar Tourism');
  mgr.archiveRoute(s, [{ id: '3', name: 'Mithila Thali', latitude: 26.45, longitude: 87.28 }], 'Lunch');
  assert.equal(s.savedRoutes.length, 2);
  assert.equal(s.savedRoutes[1].label, 'Biratnagar Tourism');
  assert.equal(s.savedRoutes[1].stops.length, 2);
});

test('decodeEncodedPolyline decodes Google Routes encoded coordinates cleanly', () => {
  // Standard Google polyline example: (38.5, -120.2), (40.7, -120.95), (43.252, -126.453)
  const pts = decodeEncodedPolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.equal(pts.length, 3);
  assert.ok(Math.abs(pts[0].lat - 38.5) < 1e-4);
  assert.ok(Math.abs(pts[0].lng - -120.2) < 1e-4);
  assert.ok(Math.abs(pts[2].lat - 43.252) < 1e-4);
});

test('buildCloudProviderOrder auto-selects whichever ENV keys exist and cascades cleanly', () => {
  // Only OPENAI_API_KEY configured in .env -> automatically picks openai even if client defaulted to gemini
  assert.deepEqual(
    buildCloudProviderOrder('gemini', { groq: false, gemini: false, openai: true }),
    ['openai']
  );
  // Both Gemini & OpenAI configured -> tries preferred first, cascades to the other before local
  assert.deepEqual(
    buildCloudProviderOrder('gemini', { groq: false, gemini: true, openai: true }),
    ['gemini', 'openai']
  );
  // All configured -> prioritizes explicit preference, then remaining cloud providers
  assert.deepEqual(
    buildCloudProviderOrder('openai', { groq: true, gemini: true, openai: true }),
    ['openai', 'groq', 'gemini']
  );
  // User explicitly chose Free Local -> returns empty cloud queue
  assert.deepEqual(
    buildCloudProviderOrder('local', { groq: true, gemini: true, openai: true }),
    []
  );
});
