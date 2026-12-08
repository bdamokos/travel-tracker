/** Reloads the page. A module of its own so tests can observe reloads (jsdom's `location.reload` cannot be replaced). */
export function reloadPage(): void {
  window.location.reload();
}
