import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('omnihid', {
  probe: (handshake = false) => ipcRenderer.invoke('omnihid:probe', handshake),
  setPollingRate: (deviceId: string, rateHz: number) =>
    ipcRenderer.invoke('omnihid:set-polling', deviceId, rateHz),
  setDpi: (deviceId: string, dpi: number) =>
    ipcRenderer.invoke('omnihid:set-dpi', deviceId, dpi),
  getProfiles: () => ipcRenderer.invoke('omnihid:get-profiles'),
  saveProfiles: (cfg: unknown) => ipcRenderer.invoke('omnihid:save-profiles', cfg),
  saveYamlDraft: (filename: string, content: string) =>
    ipcRenderer.invoke('omnihid:save-yaml-draft', filename, content),
  setSnifferEnabled: (enabled: boolean) => ipcRenderer.invoke('omnihid:set-sniffer', enabled),
  getWebHidDirectory: () => ipcRenderer.invoke('omnihid:webhid-directory'),
  openWebHidView: (opts: unknown) => ipcRenderer.invoke('omnihid:open-webhid', opts),
  resizeWebHidView: (bounds: unknown) => ipcRenderer.invoke('omnihid:resize-webhid', bounds),
  closeWebHidView: () => ipcRenderer.invoke('omnihid:close-webhid'),
  onProbeUpdated: (cb: (report: unknown) => void) => {
    const listener = (_evt: unknown, report: unknown) => cb(report);
    ipcRenderer.on('omnihid:probe-updated', listener);
    return () => ipcRenderer.removeListener('omnihid:probe-updated', listener);
  },
  onSnifferPacket: (cb: (packet: unknown) => void) => {
    const listener = (_evt: unknown, packet: unknown) => cb(packet);
    ipcRenderer.on('omnihid:sniffer-packet', listener);
    return () => ipcRenderer.removeListener('omnihid:sniffer-packet', listener);
  },
  onForegroundApp: (cb: (exe: string | null) => void) => {
    const listener = (_evt: unknown, exe: string | null) => cb(exe);
    ipcRenderer.on('omnihid:foreground-app', listener);
    return () => ipcRenderer.removeListener('omnihid:foreground-app', listener);
  },
  onProfileApplied: (cb: (info: { ruleId: string; ruleName: string; exe: string }) => void) => {
    const listener = (_evt: unknown, info: { ruleId: string; ruleName: string; exe: string }) => cb(info);
    ipcRenderer.on('omnihid:profile-applied', listener);
    return () => ipcRenderer.removeListener('omnihid:profile-applied', listener);
  },
});
