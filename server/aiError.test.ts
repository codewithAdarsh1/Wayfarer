import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractRetryDelaySeconds,
  formatGeminiHttpError,
  GeminiQuotaError,
  isModelNotFoundMessage,
  isQuotaErrorMessage,
} from './services/aiGateway.ts';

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
});
