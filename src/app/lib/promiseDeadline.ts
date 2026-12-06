export type DeadlineOutcome<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'timeout' };

/**
 * Races `promise` against a timer. On timeout the original promise keeps running (its rejection is
 * swallowed so it cannot become unhandled) and the caller gets `{ status: 'timeout' }`.
 * Rejections that happen before the deadline propagate to the caller.
 */
export async function withDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<DeadlineOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<DeadlineOutcome<T>>(resolve => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), Math.max(0, deadlineMs));
  });
  const settled = promise.then((value): DeadlineOutcome<T> => ({ status: 'fulfilled', value }));
  try {
    const outcome = await Promise.race([settled, timeout]);
    if (outcome.status === 'timeout') {
      promise.catch(() => {});
    }
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
