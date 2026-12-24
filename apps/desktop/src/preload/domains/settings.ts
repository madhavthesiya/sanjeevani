import { ipcRenderer } from 'electron'
import { IpcChannel, type SanjeevaniApi, type UserSettings } from '@sanjeevani/desktop-contract'

export const settingsApi: Pick<SanjeevaniApi, 'getSettings' | 'setAutoMerge'> = {
  getSettings: () => ipcRenderer.invoke(IpcChannel.SettingsGet) as Promise<UserSettings>,
  setAutoMerge: (autoMerge) =>
    ipcRenderer.invoke(IpcChannel.SettingsSetAutoMerge, autoMerge) as Promise<UserSettings>,
}
