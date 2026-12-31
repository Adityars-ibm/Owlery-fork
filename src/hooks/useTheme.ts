import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import {
  THEME_STORAGE_KEY,
  readInitialTheme,
  type ThemeMode,
} from '../utils/appHelpers';

export interface UseThemeResult {
  theme: ThemeMode;
  setTheme: Dispatch<SetStateAction<ThemeMode>>;
  cycleTheme: () => void;
}

export function useTheme(): UseThemeResult {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage errors.
    }
  }, [theme]);

  const cycleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'system' ? 'dark' : prev === 'dark' ? 'light' : 'system'));
  }, []);

  return { theme, setTheme, cycleTheme };
}
