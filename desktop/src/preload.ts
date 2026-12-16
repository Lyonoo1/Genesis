import { contextBridge, ipcRenderer } from "electron";

export interface SilentLoginResult {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  user?: {
    id: string;
    email?: string;
    name?: string;
    username?: string;
  };
}

contextBridge.exposeInMainWorld("electronAPI", {
  isDesktop: true,
  platform: process.platform,
  selectDirectory: async (): Promise<{ path: string; name: string } | null> => {
    return ipcRenderer.invoke("dialog:openDirectory");
  },
  silentLogin: async (): Promise<SilentLoginResult | null> => {
    return ipcRenderer.invoke("auth:silentLogin");
  },
});
