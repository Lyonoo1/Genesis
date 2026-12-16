import { create } from "zustand";

export type ThemeMode = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";
export type DensityMode = "comfortable" | "compact";

export const THEME_STORAGE_KEY = "genesis_theme";
export const DENSITY_STORAGE_KEY = "genesis_density";

export type SettingsTab =
  | "general"
  | "bridge"
  | "models"
  | "history"
  | "appearance"
  | "profile"
  | "shortcuts"
  | "usage"
  | "plugins"
  | "database"
  | "archived";

export interface GeneralSettings {
  defaultFileOpener: "VS Code" | "Cursor" | "System";
  language: "zh-CN" | "en-US";
  showInMenuBar: boolean;
  showBottomPanel: boolean;
  defaultTerminalPosition: "bottom" | "right";
  preventSleep: boolean;
  defaultPermission: boolean;
  autoReview: boolean;
  fullAccess: boolean;
}

export interface ProfileSettings {
  name: string;
  email: string;
  avatarText: string;
  usagePercentage: number;
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "dark";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function resolveThemeMode(theme: ThemeMode): ResolvedTheme {
  if (theme === "system") {
    return getSystemTheme();
  }
  return theme;
}

export function applyThemeToDocument(theme: ThemeMode): ResolvedTheme {
  const resolved = resolveThemeMode(theme);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.setAttribute("data-theme", resolved);
    root.classList.toggle("dark", resolved === "dark");

    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="color-scheme"]'
    );
    if (meta) {
      meta.content = theme === "system" ? "light dark" : resolved;
    }
  }
  return resolved;
}

function readStoredTheme(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "dark" || raw === "light" || raw === "system") {
      return raw;
    }
  } catch {
    // storage blocked
  }
  return "dark";
}

function readStoredDensity(): DensityMode {
  if (typeof window === "undefined") return "comfortable";
  try {
    const raw = window.localStorage.getItem(DENSITY_STORAGE_KEY);
    if (raw === "comfortable" || raw === "compact") {
      return raw;
    }
  } catch {
    // storage blocked
  }
  return "comfortable";
}

interface SettingsState {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  systemTheme: ResolvedTheme;
  density: DensityMode;
  isSettingsModalOpen: boolean;
  activeSettingsTab: SettingsTab;

  general: GeneralSettings;
  profile: ProfileSettings;

  setTheme: (theme: ThemeMode) => void;
  hydrateTheme: () => void;
  syncSystemTheme: () => void;
  setDensity: (density: DensityMode) => void;
  openSettingsModal: (tab?: SettingsTab) => void;
  closeSettingsModal: () => void;
  setActiveSettingsTab: (tab: SettingsTab) => void;
  updateGeneralSettings: (partial: Partial<GeneralSettings>) => void;
  updateProfileSettings: (partial: Partial<ProfileSettings>) => void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  theme: "dark",
  resolvedTheme: "dark",
  systemTheme: "dark",
  density: "comfortable",
  isSettingsModalOpen: false,
  activeSettingsTab: "general",

  general: {
    defaultFileOpener: "VS Code",
    language: "zh-CN",
    showInMenuBar: true,
    showBottomPanel: true,
    defaultTerminalPosition: "bottom",
    preventSleep: true,
    defaultPermission: false,
    autoReview: true,
    fullAccess: true,
  },

  profile: {
    name: "李昂",
    email: "lyon@example.com",
    avatarText: "LY",
    usagePercentage: 12,
  },

  setTheme: (theme) => {
    const systemTheme = getSystemTheme();
    const resolvedTheme = applyThemeToDocument(theme);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, theme);
      } catch {
        // storage blocked; theme still applied in memory and DOM
      }
    }
    set({ theme, resolvedTheme, systemTheme });
  },

  hydrateTheme: () => {
    const theme = readStoredTheme();
    const density = readStoredDensity();
    const systemTheme = getSystemTheme();
    const resolvedTheme = applyThemeToDocument(theme);
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-density", density);
    }
    set({ theme, resolvedTheme, systemTheme, density });
  },

  syncSystemTheme: () => {
    const systemTheme = getSystemTheme();
    const current = get().theme;
    if (current === "system") {
      const resolvedTheme = applyThemeToDocument("system");
      set({ resolvedTheme, systemTheme });
    } else {
      set({ systemTheme });
    }
  },

  setDensity: (density) => {
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-density", density);
    }
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(DENSITY_STORAGE_KEY, density);
      } catch {
        // storage blocked
      }
    }
    set({ density });
  },

  openSettingsModal: (tab = "general") =>
    set({ isSettingsModalOpen: true, activeSettingsTab: tab }),
  closeSettingsModal: () => set({ isSettingsModalOpen: false }),
  setActiveSettingsTab: (activeSettingsTab) => set({ activeSettingsTab }),
  updateGeneralSettings: (partial) =>
    set((state) => ({ general: { ...state.general, ...partial } })),
  updateProfileSettings: (partial) =>
    set((state) => ({ profile: { ...state.profile, ...partial } })),
}));
