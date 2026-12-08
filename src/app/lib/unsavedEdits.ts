import { useEffect } from 'react';

/**
 * Admin editors publish whether they hold edits that are not yet saved (including an autosave in
 * flight) so service-worker driven reloads can wait instead of discarding them. The combined state
 * is mirrored to `window.__TRAVEL_TRACKER_IS_DIRTY__`.
 */

export const UNSAVED_EDITS_CHANGE_EVENT = 'travel-tracker-unsaved-edits-change';

type DirtyWindow = Window & {
  __TRAVEL_TRACKER_IS_DIRTY__?: boolean;
};

const dirtySources = new Set<symbol>();

const publish = (): void => {
  const dirty = dirtySources.size > 0;
  const target = window as DirtyWindow;
  if (Boolean(target.__TRAVEL_TRACKER_IS_DIRTY__) === dirty) {
    return;
  }

  target.__TRAVEL_TRACKER_IS_DIRTY__ = dirty;
  window.dispatchEvent(new CustomEvent(UNSAVED_EDITS_CHANGE_EVENT, { detail: { dirty } }));
};

/** Registers one editor's unsaved state; returns the function that releases it. */
export function holdUnsavedEdits(): () => void {
  const source = Symbol('unsaved-edits');
  dirtySources.add(source);
  publish();

  return () => {
    if (dirtySources.delete(source)) {
      publish();
    }
  };
}

export function hasUnsavedEdits(): boolean {
  return typeof window !== 'undefined' && Boolean((window as DirtyWindow).__TRAVEL_TRACKER_IS_DIRTY__);
}

/** Publishes `dirty` (unsaved changes or a save in flight) for as long as the calling editor is mounted. */
export function usePublishUnsavedEdits(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) {
      return undefined;
    }

    return holdUnsavedEdits();
  }, [dirty]);
}

/** Runs `callback` once no editor holds unsaved edits (at once when none does). Returns a cancel function. */
export function whenNoUnsavedEdits(callback: () => void): () => void {
  if (!hasUnsavedEdits()) {
    callback();
    return () => undefined;
  }

  const onChange = (): void => {
    if (hasUnsavedEdits()) {
      return;
    }

    window.removeEventListener(UNSAVED_EDITS_CHANGE_EVENT, onChange);
    callback();
  };

  window.addEventListener(UNSAVED_EDITS_CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener(UNSAVED_EDITS_CHANGE_EVENT, onChange);
  };
}
