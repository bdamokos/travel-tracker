// Browser-safe Wikipedia reference helpers (no Node imports).

/**
 * Parse Wikipedia reference from Location data
 * Supports both article titles and Wikidata identifiers
 */
export function parseWikipediaReference(wikipediaRef?: string): {
  type: 'article' | 'wikidata' | null;
  value: string | null;
  isValid: boolean;
} {
  if (!wikipediaRef) {
    return { type: null, value: null, isValid: false };
  }

  const trimmed = wikipediaRef.trim();

  // Check for Wikidata identifier pattern (Q followed by digits)
  if (/^Q\d+$/.test(trimmed)) {
    return { type: 'wikidata', value: trimmed, isValid: true };
  }

  // Otherwise treat as Wikipedia article title
  if (trimmed.length > 0) {
    return { type: 'article', value: trimmed, isValid: true };
  }

  return { type: null, value: null, isValid: false };
}

/**
 * Build a canonical URL for a parsed Wikipedia reference.
 */
export function buildWikipediaReferenceUrl(reference: {
  type: 'article' | 'wikidata' | null;
  value: string | null;
  isValid: boolean;
}): string | null {
  if (!reference.isValid || !reference.value) {
    return null;
  }

  if (reference.type === 'wikidata') {
    return `https://www.wikidata.org/wiki/${reference.value}`;
  }

  return `https://en.wikipedia.org/wiki/${encodeURIComponent(reference.value).replace(/%20/g, '_')}`;
}
