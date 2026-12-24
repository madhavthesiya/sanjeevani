import { ipcRenderer } from 'electron'
import { IpcChannel, type SanjeevaniApi } from '@sanjeevani/desktop-contract'

export const windowApi: Pick<SanjeevaniApi, 'setChromeColors'> = {
  // Copied field by field so nothing but the three values crosses the bridge.
  setChromeColors: (colors) =>
    ipcRenderer.invoke(IpcChannel.SetChromeColors, {
      color: colors.color,
      symbolColor: colors.symbolColor,
      themeSource: colors.themeSource,
    }) as Promise<void>,
}
