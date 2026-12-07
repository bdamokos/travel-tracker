/** @jest-environment node */

import { UPSTREAM_REQUEST_TIMEOUT_MS, weatherServiceTestUtils } from '@/app/services/weatherService';

function createJsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {})
    }
  });
}

describe('weatherService rate limit handling', () => {
  beforeEach(() => {
    weatherServiceTestUtils.resetRateLimitStateForTests();
    jest.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    weatherServiceTestUtils.resetRateLimitStateForTests();
    jest.restoreAllMocks();
  });

  it('retries on 429 using Retry-After when provided', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(createJsonResponse(429, { error: true }, { 'Retry-After': '5' }))
      .mockResolvedValueOnce(createJsonResponse(200, { ok: true }));
    global.fetch = fetchMock as typeof fetch;

    const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((handler: TimerHandler, ms?: number) => {
      // Fire waits at once, but never the per-request timeout (it would abort every request).
      if (typeof handler === 'function' && ms !== UPSTREAM_REQUEST_TIMEOUT_MS) {
        handler();
      }
      return 0 as unknown as NodeJS.Timeout;
    }) as typeof setTimeout);

    const response = await weatherServiceTestUtils.rateLimitedFetch('https://example.test/open-meteo');
    const waits = timeoutSpy.mock.calls
      .map(call => Number(call[1] ?? 0))
      .filter(ms => Number.isFinite(ms) && ms > 0 && ms !== UPSTREAM_REQUEST_TIMEOUT_MS);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Exceeds the 2 s fallback backoff, so it only passes when the header is honoured
    // (small slack: the wait is computed from elapsed wall-clock time).
    expect(waits.some(ms => ms >= 4500)).toBe(true);
  });

  it('uses RateLimit-Reset header when Retry-After is absent', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(createJsonResponse(429, { error: true }, { 'RateLimit-Reset': '3' }))
      .mockResolvedValueOnce(createJsonResponse(200, { ok: true }));
    global.fetch = fetchMock as typeof fetch;

    const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((handler: TimerHandler, ms?: number) => {
      // Fire waits at once, but never the per-request timeout (it would abort every request).
      if (typeof handler === 'function' && ms !== UPSTREAM_REQUEST_TIMEOUT_MS) {
        handler();
      }
      return 0 as unknown as NodeJS.Timeout;
    }) as typeof setTimeout);

    const response = await weatherServiceTestUtils.rateLimitedFetch('https://example.test/open-meteo');
    const waits = timeoutSpy.mock.calls
      .map(call => Number(call[1] ?? 0))
      .filter(ms => Number.isFinite(ms) && ms > 0 && ms !== UPSTREAM_REQUEST_TIMEOUT_MS);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 3 s header vs the 2 s fallback backoff: only passes when RateLimit-Reset is honoured.
    expect(waits.some(ms => ms >= 2500)).toBe(true);
  });
});
