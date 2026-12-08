import { dateReviver } from '@/app/lib/jsonDateReviver';

export type EntityWithId = { id: string };

export type CollectionDelta<T extends EntityWithId> = {
  added?: T[];
  updated?: Array<Partial<T> & Pick<T, 'id'>>;
  removedIds?: string[];
  order?: string[];
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isValidId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

// Date#toJSON already yields toISOString(), so a plain stringify matches the old date replacer
// byte for byte without calling a function for every value.
export const serialize = (value: unknown): string => JSON.stringify(value) ?? 'null';

export const cloneSerializable = <T>(value: T): T => {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(serialize(value), dateReviver) as T;
};

/**
 * Large geometry arrays stored under these keys are shared, not copied, by
 * `snapshotSharingGeometry` and compared by reference first. Nothing edits
 * them in place: editors replace the whole array when geometry changes.
 */
const SHARED_ARRAY_KEYS = new Set(['routePoints']);
const SHARED_ARRAY_PLACEHOLDER = '\u0000shared-array';

const cloneValueSharingGeometry = (value: unknown, key: string): unknown => {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    if (SHARED_ARRAY_KEYS.has(key)) {
      return value;
    }
    return value.map((item, index) => cloneValueSharingGeometry(item, String(index)));
  }
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return cloneSerializable(value);
  }
  const copy: Record<string, unknown> = {};
  for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
    copy[childKey] = cloneValueSharingGeometry(child, childKey);
  }
  return copy;
};

/**
 * Deep copy for a last-saved snapshot: every object, array and Date is copied so
 * in-place edits of the live state cannot leak into the snapshot, except the
 * geometry arrays named in SHARED_ARRAY_KEYS, which are shared by reference.
 */
export const snapshotSharingGeometry = <T>(value: T): T =>
  cloneValueSharingGeometry(value, '') as T;

const serializeForComparison = (value: unknown): { text: string; shared: unknown[] } => {
  const shared: unknown[] = [];
  const text =
    JSON.stringify(value, (key, child: unknown) => {
      if (SHARED_ARRAY_KEYS.has(key) && Array.isArray(child)) {
        shared.push(child);
        return SHARED_ARRAY_PLACEHOLDER;
      }
      return child;
    }) ?? 'null';
  return { text, shared };
};

/**
 * Same answer as `serialize(a) === serialize(b)`, but geometry arrays that are
 * the same reference are not serialised at all.
 */
export const serializesEqual = (previous: unknown, current: unknown): boolean => {
  if (previous === current) return true;

  const left = serializeForComparison(previous);
  const right = serializeForComparison(current);
  if (left.text !== right.text || left.shared.length !== right.shared.length) {
    return false;
  }
  return left.shared.every(
    (array, index) => array === right.shared[index] || serialize(array) === serialize(right.shared[index])
  );
};

export const hasCollectionChanges = <T extends EntityWithId>(delta?: CollectionDelta<T>): boolean => {
  if (!delta) return false;

  const added = Array.isArray(delta.added) ? delta.added.length : 0;
  const updated = Array.isArray(delta.updated) ? delta.updated.length : 0;
  const removed = Array.isArray(delta.removedIds) ? delta.removedIds.length : 0;
  const order = Array.isArray(delta.order) ? delta.order.length : 0;

  return added > 0 || updated > 0 || removed > 0 || order > 0;
};

export const createCollectionDelta = <T extends EntityWithId>(
  previous: T[],
  current: T[]
): CollectionDelta<T> | undefined => {
  const previousMap = new Map(previous.map((item) => [item.id, item]));
  const currentMap = new Map(current.map((item) => [item.id, item]));

  const added = current.filter((item) => !previousMap.has(item.id));
  const updated = current.filter((item) => {
    const previousItem = previousMap.get(item.id);
    if (!previousItem) return false;
    return !serializesEqual(previousItem, item);
  });
  const removedIds = previous.filter((item) => !currentMap.has(item.id)).map((item) => item.id);

  const previousOrder = previous.map((item) => item.id);
  const currentOrder = current.map((item) => item.id);
  const orderChanged =
    previousOrder.length !== currentOrder.length ||
    previousOrder.some((id, index) => id !== currentOrder[index]);

  const delta: CollectionDelta<T> = {};
  if (added.length > 0) delta.added = cloneSerializable(added);
  if (updated.length > 0) {
    delta.updated = cloneSerializable(updated).map((item) => {
      const previousItem = previousMap.get(item.id) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...item };
      // JSON drops undefined, so a removed field is sent as null and deleted on apply
      for (const key of Object.keys(previousItem)) {
        if (previousItem[key] !== undefined && previousItem[key] !== null && next[key] === undefined) {
          next[key] = null;
        } else if (previousItem[key] === null && next[key] === null) {
          // An unchanged stored null is not a removal; omit it so apply keeps it.
          delete next[key];
        }
      }
      return next as typeof item;
    });
  }
  if (removedIds.length > 0) delta.removedIds = removedIds;
  if (orderChanged) delta.order = currentOrder;

  return hasCollectionChanges(delta) ? delta : undefined;
};

export const applyCollectionDelta = <T extends EntityWithId>(
  existing: T[],
  delta?: CollectionDelta<T>
): T[] => {
  const merged = existing.map((item) => cloneSerializable(item));

  if (!delta) {
    return merged;
  }

  const indexById = new Map(merged.map((item, index) => [item.id, index]));

  if (Array.isArray(delta.added)) {
    for (const candidate of delta.added) {
      if (!candidate || !isValidId(candidate.id)) {
        continue;
      }

      const id = candidate.id;
      const next = cloneSerializable(candidate);
      const existingIndex = indexById.get(id);

      if (existingIndex === undefined) {
        indexById.set(id, merged.push(next as T) - 1);
      } else {
        merged[existingIndex] = {
          ...merged[existingIndex],
          ...next
        } as T;
      }
    }
  }

  if (Array.isArray(delta.updated)) {
    for (const candidate of delta.updated) {
      if (!candidate || !isValidId(candidate.id)) {
        continue;
      }

      const id = candidate.id;
      const existingIndex = indexById.get(id);
      if (existingIndex === undefined) {
        continue;
      }

      const next = cloneSerializable(candidate);
      const combined: Record<string, unknown> = { ...merged[existingIndex], ...next };
      // Only a null sent in this delta clears a field; nulls already stored stay as they are.
      for (const [key, value] of Object.entries(next as Record<string, unknown>)) {
        if (key !== 'id' && value === null) {
          delete combined[key];
        }
      }
      merged[existingIndex] = combined as T;
    }
  }

  let filtered = merged;
  if (Array.isArray(delta.removedIds) && delta.removedIds.length > 0) {
    const removed = new Set(delta.removedIds.filter(isValidId));
    if (removed.size > 0) {
      filtered = merged.filter((item) => !removed.has(item.id));
    }
  }

  if (Array.isArray(delta.order) && delta.order.length > 0) {
    const byId = new Map(filtered.map((item) => [item.id, item]));
    const seen = new Set<string>();
    const reordered: T[] = [];

    for (const id of delta.order) {
      if (!isValidId(id)) continue;
      const item = byId.get(id);
      if (!item || seen.has(id)) continue;
      reordered.push(item);
      seen.add(id);
    }

    for (const item of filtered) {
      if (!seen.has(item.id)) {
        reordered.push(item);
      }
    }

    return reordered;
  }

  return filtered;
};

export const isCollectionDeltaShape = (value: unknown): value is CollectionDelta<EntityWithId> => {
  if (!isRecord(value)) return false;

  if (value.added !== undefined && !Array.isArray(value.added)) return false;
  if (value.updated !== undefined && !Array.isArray(value.updated)) return false;
  if (value.removedIds !== undefined && !Array.isArray(value.removedIds)) return false;
  if (value.order !== undefined && !Array.isArray(value.order)) return false;

  return true;
};
