import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import ServiceWorkerRegistration from '@/app/components/ServiceWorkerRegistration';
import { reloadPage } from '@/app/lib/pageReload';
import {
  UNSAVED_EDITS_CHANGE_EVENT,
  hasUnsavedEdits,
  holdUnsavedEdits,
  usePublishUnsavedEdits,
  whenNoUnsavedEdits,
} from '@/app/lib/unsavedEdits';

jest.mock('@/app/lib/pageReload', () => ({
  __esModule: true,
  reloadPage: jest.fn(),
}));

jest.mock('@/app/lib/offlineDeltaSync', () => ({
  __esModule: true,
  syncOfflineDeltaQueue: jest.fn(() => Promise.resolve()),
  formatOfflineConflictMessage: jest.fn(() => ''),
}));

const mockReload = reloadPage as jest.MockedFunction<typeof reloadPage>;

const CURRENT_VERSION = 'v16';
const LEGACY_CACHE = 'app-shell-v15';

type Mocks = {
  unregister: jest.Mock;
  register: jest.Mock;
  deleteCache: jest.Mock;
};

const installBrowserMocks = (): Mocks => {
  const unregister = jest.fn(() => Promise.resolve(true));
  const register = jest.fn(() =>
    Promise.resolve({
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      update: jest.fn(() => Promise.resolve()),
      waiting: null,
      installing: null,
    })
  );
  const deleteCache = jest.fn(() => Promise.resolve(true));

  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      controller: null,
      register,
      getRegistrations: jest.fn(() => Promise.resolve([{ unregister }])),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    },
  });
  Object.defineProperty(window, 'caches', {
    configurable: true,
    value: {
      keys: jest.fn(() => Promise.resolve([LEGACY_CACHE, `app-shell-${CURRENT_VERSION}`])),
      delete: deleteCache,
    },
  });
  global.fetch = jest.fn(() =>
    Promise.resolve({
      ok: true,
      text: () => Promise.resolve(`const CACHE_VERSION = '${CURRENT_VERSION}';`),
    })
  ) as unknown as typeof fetch;

  return { unregister, register, deleteCache };
};

describe('legacy service worker reset reload', () => {
  let releaseHolds: Array<() => void> = [];
  const hold = (): (() => void) => {
    const release = holdUnsavedEdits();
    releaseHolds.push(release);
    return release;
  };

  beforeEach(() => {
    mockReload.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    releaseHolds.forEach(release => release());
    releaseHolds = [];
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    delete (window as { caches?: unknown }).caches;
  });

  it('reloads right after the reset when no editor holds unsaved edits', async () => {
    const mocks = installBrowserMocks();
    render(<ServiceWorkerRegistration />);

    await waitFor(() => expect(mockReload).toHaveBeenCalledTimes(1));
    expect(mocks.deleteCache).toHaveBeenCalledWith(LEGACY_CACHE);
    expect(mocks.unregister).toHaveBeenCalled();
  });

  it('waits for unsaved edits to be saved before reloading', async () => {
    const mocks = installBrowserMocks();
    const release = hold();
    render(<ServiceWorkerRegistration />);

    await waitFor(() => expect(mocks.deleteCache).toHaveBeenCalledWith(LEGACY_CACHE));
    await waitFor(() =>
      expect(window.localStorage.getItem(`travel-tracker-sw-legacy-reset-${CURRENT_VERSION}`)).toBe('done')
    );
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(mockReload).not.toHaveBeenCalled();

    act(() => release());
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it('does not reload after unmounting while edits were pending', async () => {
    const mocks = installBrowserMocks();
    const release = hold();
    const { unmount } = render(<ServiceWorkerRegistration />);

    await waitFor(() => expect(mocks.deleteCache).toHaveBeenCalledWith(LEGACY_CACHE));
    await waitFor(() =>
      expect(window.localStorage.getItem(`travel-tracker-sw-legacy-reset-${CURRENT_VERSION}`)).toBe('done')
    );
    unmount();
    act(() => release());
    expect(mockReload).not.toHaveBeenCalled();
  });
});

describe('unsaved edits state', () => {
  it('stays dirty until every editor is clean and announces changes', () => {
    const changes: boolean[] = [];
    const onChange = (event: Event): void => {
      changes.push((event as CustomEvent<{ dirty: boolean }>).detail.dirty);
    };
    window.addEventListener(UNSAVED_EDITS_CHANGE_EVENT, onChange);

    const first = holdUnsavedEdits();
    const second = holdUnsavedEdits();
    expect(hasUnsavedEdits()).toBe(true);

    const callback = jest.fn();
    whenNoUnsavedEdits(callback);
    first();
    first();
    expect(hasUnsavedEdits()).toBe(true);
    expect(callback).not.toHaveBeenCalled();

    second();
    expect(hasUnsavedEdits()).toBe(false);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([true, false]);

    window.removeEventListener(UNSAVED_EDITS_CHANGE_EVENT, onChange);
  });

  it('runs the callback at once when nothing is dirty', () => {
    const callback = jest.fn();
    whenNoUnsavedEdits(callback);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('publishes an editor state from the hook and releases it on unmount', () => {
    const { rerender, unmount } = renderHook(({ dirty }) => usePublishUnsavedEdits(dirty), {
      initialProps: { dirty: false },
    });
    expect(hasUnsavedEdits()).toBe(false);

    rerender({ dirty: true });
    expect(hasUnsavedEdits()).toBe(true);

    rerender({ dirty: false });
    expect(hasUnsavedEdits()).toBe(false);

    rerender({ dirty: true });
    unmount();
    expect(hasUnsavedEdits()).toBe(false);
  });
});
