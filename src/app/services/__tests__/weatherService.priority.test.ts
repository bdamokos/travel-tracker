/** @jest-environment node */

import { weatherServiceTestUtils } from '@/app/services/weatherService';
import type { WeatherPriorityRef } from '@/app/services/weatherService';

describe('rateLimitedFetch priority', () => {
  const originalFetch = global.fetch;
  let order: string[];

  beforeEach(() => {
    jest.useFakeTimers();
    weatherServiceTestUtils.resetRateLimitStateForTests();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    order = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      order.push(String(input));
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    weatherServiceTestUtils.resetRateLimitStateForTests();
    jest.useRealTimers();
    jest.restoreAllMocks();
    global.fetch = originalFetch;
  });

  it('serves queued interactive requests before queued background requests', async () => {
    const requests = [
      weatherServiceTestUtils.rateLimitedFetch('bg-1', 'background'),
      weatherServiceTestUtils.rateLimitedFetch('bg-2', 'background'),
      weatherServiceTestUtils.rateLimitedFetch('bg-3', 'background'),
      weatherServiceTestUtils.rateLimitedFetch('int-1', 'interactive'),
      weatherServiceTestUtils.rateLimitedFetch('int-2'),
    ];
    await jest.advanceTimersByTimeAsync(10_000);
    await Promise.all(requests);
    // The pump picks only once a slot is free, so requests queued together compete by priority.
    expect(order).toEqual(['int-1', 'int-2', 'bg-1', 'bg-2', 'bg-3']);
  });

  it('keeps 1 request per second spacing across classes', async () => {
    const times: number[] = [];
    global.fetch = jest.fn(async () => {
      times.push(Date.now());
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const requests = [
      weatherServiceTestUtils.rateLimitedFetch('a', 'background'),
      weatherServiceTestUtils.rateLimitedFetch('b', 'interactive'),
      weatherServiceTestUtils.rateLimitedFetch('c', 'background'),
    ];
    await jest.advanceTimersByTimeAsync(10_000);
    await Promise.all(requests);
    expect(times).toHaveLength(3);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(1000);
  });

  it('promotes queued background work when its shared priority ref becomes interactive', async () => {
    const ref: WeatherPriorityRef = { priority: 'background' };
    const requests = [
      weatherServiceTestUtils.rateLimitedFetch('bg-1', 'background'),
      weatherServiceTestUtils.rateLimitedFetch('bg-2', 'background'),
      weatherServiceTestUtils.rateLimitedFetch('bg-3-shared', ref),
    ];
    ref.priority = 'interactive';
    await jest.advanceTimersByTimeAsync(10_000);
    await Promise.all(requests);
    expect(order).toEqual(['bg-3-shared', 'bg-1', 'bg-2']);
  });

  it('does not preempt a request that is already being served', async () => {
    const first = weatherServiceTestUtils.rateLimitedFetch('bg-1', 'background');
    await jest.advanceTimersByTimeAsync(0);
    const second = weatherServiceTestUtils.rateLimitedFetch('int-1', 'interactive');
    await jest.advanceTimersByTimeAsync(10_000);
    await Promise.all([first, second]);
    expect(order).toEqual(['bg-1', 'int-1']);
  });

  it('rejects a queued request when fetch throws and keeps serving the queue', async () => {
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'boom') throw new Error('network down');
      order.push(String(input));
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const failing = weatherServiceTestUtils.rateLimitedFetch('boom');
    const failingExpectation = expect(failing).rejects.toThrow('network down');
    const next = weatherServiceTestUtils.rateLimitedFetch('after');
    await jest.advanceTimersByTimeAsync(5_000);
    await failingExpectation;
    await expect(next).resolves.toBeInstanceOf(Response);
    expect(order).toEqual(['after']);
  });
});
