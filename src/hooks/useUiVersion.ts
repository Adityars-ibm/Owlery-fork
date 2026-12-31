import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import {
  UI_VERSION_STORAGE_KEY,
  readInitialUiVersion,
  type UiVersion,
} from '../utils/appHelpers';

export interface UseUiVersionResult {
  uiVersion: UiVersion;
  setUiVersion: Dispatch<SetStateAction<UiVersion>>;
  toggleUiVersion: () => void;
}

export function useUiVersion(): UseUiVersionResult {
  const [uiVersion, setUiVersion] = useState<UiVersion>(readInitialUiVersion);

  useEffect(() => {
    const root = document.documentElement;
    if (uiVersion === 'v2') {
      root.setAttribute('data-ui', 'v2');
    } else {
      root.removeAttribute('data-ui');
    }
    try {
      window.localStorage.setItem(UI_VERSION_STORAGE_KEY, uiVersion);
    } catch {
      // Ignore storage errors.
    }
  }, [uiVersion]);

  const toggleUiVersion = useCallback(() => {
    setUiVersion((prev) => (prev === 'v2' ? 'v1' : 'v2'));
  }, []);

  return { uiVersion, setUiVersion, toggleUiVersion };
}
