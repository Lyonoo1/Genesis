"use client";

import { useEffect } from "react";
import {
  DENSITY_STORAGE_KEY,
  THEME_STORAGE_KEY,
  useSettingsStore,
} from "@/stores/useSettingsStore";

/**
 * Keeps document theme/color-scheme and density synchronized with:
 * 1. Persisted user preference on mount
 * 2. OS prefers-color-scheme live changes (when theme === "system")
 * 3. Cross-tab localStorage updates
 */
export function ThemeSynchronizer() {
  useEffect(() => {
    const store = useSettingsStore.getState();
    store.hydrateTheme();

    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;

    const handleMediaChange = () => {
      useSettingsStore.getState().syncSystemTheme();
    };

    const handleStorage = (e: StorageEvent) => {
      if (
        e.key === null ||
        e.key === THEME_STORAGE_KEY ||
        e.key === DENSITY_STORAGE_KEY
      ) {
        useSettingsStore.getState().hydrateTheme();
      }
    };

    if (mql) {
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", handleMediaChange);
      } else if (typeof mql.addListener === "function") {
        mql.addListener(handleMediaChange);
      }
    }
    window.addEventListener("storage", handleStorage);

    return () => {
      if (mql) {
        if (typeof mql.removeEventListener === "function") {
          mql.removeEventListener("change", handleMediaChange);
        } else if (typeof mql.removeListener === "function") {
          mql.removeListener(handleMediaChange);
        }
      }
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  return null;
}
