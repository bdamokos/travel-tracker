import { withDeadline } from '@/app/lib/promiseDeadline';

describe('withDeadline', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns the value when the promise settles first', async () => {
    await expect(withDeadline(Promise.resolve(42), 1_000)).resolves.toEqual({ status: 'fulfilled', value: 42 });
  });

  it('propagates rejections that happen before the deadline', async () => {
    await expect(withDeadline(Promise.reject(new Error('boom')), 1_000)).rejects.toThrow('boom');
  });

  it('times out without cancelling or leaking a later rejection', async () => {
    jest.useFakeTimers();
    let rejectLater: (error: Error) => void = () => {};
    const slow = new Promise<number>((_resolve, reject) => {
      rejectLater = reject;
    });
    const outcomePromise = withDeadline(slow, 500);
    await jest.advanceTimersByTimeAsync(500);
    await expect(outcomePromise).resolves.toEqual({ status: 'timeout' });

    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    rejectLater(new Error('late failure'));
    await Promise.resolve();
    await new Promise(resolve => jest.requireActual<typeof import('timers')>('timers').setImmediate(resolve));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
