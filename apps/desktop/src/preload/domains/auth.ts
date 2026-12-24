import { ipcRenderer, type IpcRendererEvent } from 'electron'
import { IpcChannel, type SanjeevaniApi, type AuthStatus } from '@sanjeevani/desktop-contract'

export const authApi: Pick<
  SanjeevaniApi,
  | 'getAuthStatus'
  | 'startGithubSignIn'
  | 'cancelSignIn'
  | 'signOut'
  | 'deleteAccount'
  | 'onAuthChanged'
  | 'getAvatar'
> = {
  getAuthStatus: () => ipcRenderer.invoke(IpcChannel.AuthStatus) as Promise<AuthStatus>,
  startGithubSignIn: () => ipcRenderer.invoke(IpcChannel.AuthStartGithub) as Promise<AuthStatus>,
  cancelSignIn: () => ipcRenderer.invoke(IpcChannel.AuthCancel) as Promise<AuthStatus>,
  signOut: () => ipcRenderer.invoke(IpcChannel.AuthSignOut) as Promise<AuthStatus>,
  deleteAccount: (githubLogin) =>
    ipcRenderer.invoke(IpcChannel.AuthDeleteAccount, githubLogin) as Promise<AuthStatus>,
  onAuthChanged: (callback) => {
    const listener = (_event: IpcRendererEvent, status: AuthStatus) => callback(status)
    ipcRenderer.on(IpcChannel.AuthChanged, listener)
    return () => ipcRenderer.removeListener(IpcChannel.AuthChanged, listener)
  },
  getAvatar: () => ipcRenderer.invoke(IpcChannel.AuthAvatar) as Promise<string | null>,
}
