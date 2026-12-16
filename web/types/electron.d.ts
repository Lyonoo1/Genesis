export interface ElectronSilentLoginUser {
  id: string;
  email?: string;
  name?: string;
  username?: string;
}

export interface ElectronSilentLoginResult {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  user?: ElectronSilentLoginUser;
}

export interface ElectronDirectorySelection {
  path: string;
  name: string;
}

export interface ElectronAPI {
  readonly isDesktop: boolean;
  readonly platform?: string;
  selectDirectory?: () => Promise<ElectronDirectorySelection | null>;
  silentLogin?: () => Promise<ElectronSilentLoginResult | null>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
