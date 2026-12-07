/**
 * @jest-environment node
 */

import { weatherServiceTestUtils } from '@/app/services/weatherService';

const { rateLimitedFetch, resetRateLimitStateForTests } = weatherServiceTestUtils;
const originalFetch = global.fetch;

function jsonResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response('{}', { status, headers });
}

beforeEach(() => {
  jest.useFakeTimers();
  resetRateLimitStateForTests();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  resetRateLimitStateForTests();
  jest.useRealTimers();
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

describe('upstream queue 429 handling', () => {
  it('re-picks by priority after a 429 backoff instead of retrying a background request first', async () => {
    const calls: string[] = [];
    let backgroundCalls = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('background') && backgroundCalls++ === 0) {
        return jsonResponse(429, { 'retry-after': '5' });
      }
      return jsonResponse(200);
    }) as unknown as typeof fetch;

    const background = rateLimitedFetch('https://upstream.test/background', 'background');
    await jest.advanceTimersByTimeAsync(100);
    expect(calls).toEqual(['https://upstream.test/background']);
    const interactive = rateLimitedFetch('https://upstream.test/interactive', 'interactive');
    await jest.advanceTimersByTimeAsync(10_000);

    expect((await interactive).status).toBe(200);
    expect((await background).status).toBe(200);
    expect(calls).toEqual([
      'https://upstream.test/background',
      'https://upstream.test/interactive',
      'https://upstream.test/background'
    ]);
  });

  it('keeps the attempt count across requeues and returns the last 429 after the retry limit', async () => {
    const fetchMock = jest.fn(async (): Promise<Response> => jsonResponse(429, { 'retry-after': '1' }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const result = rateLimitedFetch('https://upstream.test/always-limited', 'interactive');
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect((await result).status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});

describe('upstream request timeout', () => {
  it('aborts a hung upstream call, rejects it and serves the next request', async () => {
    let hungAborted = false;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith('hung')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            hungAborted = true;
            reject(new Error('aborted'));
          });
        });
      }
      return Promise.resolve(jsonResponse(200));
    }) as unknown as typeof fetch;

    const hung = rateLimitedFetch('https://upstream.test/hung', 'interactive');
    const hungOutcome = hung.then(() => 'resolved', (error: Error) => error.message);
    const next = rateLimitedFetch('https://upstream.test/next', 'interactive');
    let nextStatus: number | null = null;
    void next.then(response => {
      nextStatus = response.status;
    });

    await jest.advanceTimersByTimeAsync(weatherModuleTimeout() + 2_000);
    await expect(hungOutcome).resolves.toMatch(/timed out/);
    expect(hungAborted).toBe(true);
    expect(nextStatus).toBe(200);
  });
});

function weatherModuleTimeout(): number {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const value = (require('@/app/services/weatherService') as { UPSTREAM_REQUEST_TIMEOUT_MS?: number }).UPSTREAM_REQUEST_TIMEOUT_MS;
  return value ?? 15_000;
}

describe('upstream body timeout', () => {
  it('keeps the timeout active while the response body is read', async () => {
    let bodyAborted = false;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (String(input).endsWith('hung-body')) {
        // Headers arrive at once; the body never finishes unless the request is aborted.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"partial":'));
            init?.signal?.addEventListener('abort', () => {
              bodyAborted = true;
              controller.error(new Error('aborted'));
            });
          }
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }
      return Promise.resolve(jsonResponse(200));
    }) as unknown as typeof fetch;

    const hung = rateLimitedFetch('https://upstream.test/hung-body', 'interactive')
      .then(response => response.json())
      .then(() => 'parsed', (error: Error) => `error: ${error.message}`);
    let settled: string | null = null;
    void hung.then(value => {
      settled = value;
    });

    await jest.advanceTimersByTimeAsync(weatherModuleTimeout() + 2_000);
    expect(settled).toMatch(/^error: .*timed out/);
    expect(bodyAborted).toBe(true);
  });
});
