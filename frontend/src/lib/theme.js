export const THEME_STORAGE_KEY = 'vidyut_theme';

export function normalizeThemePreference(value) {
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'system';
}

export function getStoredThemePreference() {
  if (typeof window === 'undefined') return 'system';
  try {
    return normalizeThemePreference(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function resolveEffectiveTheme(preference) {
  const normalized = normalizeThemePreference(preference);
  if (normalized === 'dark' || normalized === 'light') return normalized;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function applyThemePreference(preference, { persist = true } = {}) {
  const normalized = normalizeThemePreference(preference);
  const resolved = resolveEffectiveTheme(normalized);
  if (typeof window !== 'undefined') {
    if (persist) {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, normalized);
      } catch {
        // Ignore storage write restrictions.
      }
    }
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.themePref = normalized;
    root.classList.toggle('dark', resolved === 'dark');
    root.style.colorScheme = resolved;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', resolved === 'dark' ? '#0B1220' : '#FFFFFF');
    }
    window.dispatchEvent(new CustomEvent('vidyut-theme-change', {
      detail: { preference: normalized, resolved },
    }));
  }
  return { preference: normalized, resolved };
}
