import { ipcRenderer, type IpcRendererEvent } from 'electron'
import { IpcChannel, type SanjeevaniApi, type TrayCommand } from '@sanjeevani/desktop-contract'

export const trayApi: Pick<SanjeevaniApi, 'setTrayState' | 'onTrayCommand'> = {
  setTrayState: (state) => ipcRenderer.invoke(IpcChannel.TraySetState, state) as Promise<void>,
  onTrayCommand: (callback) => {
    const listener = (_event: IpcRendererEvent, command: TrayCommand) => callback(command)
    ipcRenderer.on(IpcChannel.TrayCommand, listener)
    // Tells main there is someone to hear a command now. A command chosen while the window was
    // still loading (or closed, on macOS) is held in main until this arrives.
    ipcRenderer.send(IpcChannel.TrayReady)
    return () => ipcRenderer.removeListener(IpcChannel.TrayCommand, listener)
  },
}
