/** localStorage that does nothing when the browser blocks it. */
export const browserStorage = {
  get(key: string): string | null {
    try {
      const { localStorage } = window;
      // Saved before the app was renamed.
      const oldKey = key.replace(/^deepfactory:/, "specfoundry:"); // old name
      return localStorage.getItem(key) ?? localStorage.getItem(oldKey);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Private windows and full storage only lose the convenience.
    }
  },
};
