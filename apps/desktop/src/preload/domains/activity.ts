import { ipcRenderer, type IpcRendererEvent } from 'electron'
import { IpcChannel, type ActivityMessage, type SanjeevaniApi } from '@sanjeevani/desktop-contract'

export const activityApi: Pick<SanjeevaniApi, 'subscribeActivity'> = {
  subscribeActivity: (callback) => {
    const listener = (_event: IpcRendererEvent, message: ActivityMessage) => callback(message)
    ipcRenderer.on(IpcChannel.ActivityEvent, listener)
    ipcRenderer.send(IpcChannel.ActivitySubscribe)
    return () => {
      ipcRenderer.removeListener(IpcChannel.ActivityEvent, listener)
      ipcRenderer.send(IpcChannel.ActivityUnsubscribe)
    }
  },
}
