import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { randomUUID } from 'crypto'
import { basename, dirname, extname, join } from 'path'
import { rename, rm, writeFile } from 'fs/promises'

// Only the main process holds the path authorized by the native save dialog.
const speechDestinations = new WeakMap<WebContents, { token: string; path: string }>()

export function cancelSpeechSave(sender: WebContents): void {
  speechDestinations.delete(sender)
}

ipcMain.handle('speech:chooseMp3', async ({ sender, senderFrame }) => {
  const parent = BrowserWindow.fromWebContents(sender)
  if (!parent || senderFrame !== sender.mainFrame) return { error: '저장 창을 열 수 없습니다.' }
  const destination = { token: randomUUID(), path: '' }
  speechDestinations.set(sender, destination)
  const result = await dialog.showSaveDialog(parent, {
    title: '읽어주기 MP3 저장', defaultPath: '읽어주기.mp3',
    filters: [{ name: 'MP3 오디오', extensions: ['mp3'] }]
  })
  if (speechDestinations.get(sender) !== destination) return {}
  if (result.canceled || !result.filePath) {
    speechDestinations.delete(sender)
    return {}
  }
  if (extname(result.filePath).toLowerCase() !== '.mp3') {
    speechDestinations.delete(sender)
    return { error: '파일 이름 끝에 .mp3를 붙여 주세요.' }
  }
  destination.path = result.filePath
  return { token: destination.token }
})
ipcMain.handle('speech:saveMp3', async ({ sender, senderFrame }, token: string, audio: ArrayBuffer) => {
  const dest = speechDestinations.get(sender)
  if (senderFrame !== sender.mainFrame || !dest?.path || dest.token !== token ||
      !(audio instanceof ArrayBuffer) || audio.byteLength < 4 || new Uint8Array(audio)[0] !== 0xff) {
    return { error: '저장할 음성이나 위치를 다시 확인해 주세요.' }
  }
  const temp = join(dirname(dest.path), '.speech-' + randomUUID() + '.tmp')
  try {
    await writeFile(temp, new Uint8Array(audio), { flag: 'wx', mode: 0o600 })
    if (speechDestinations.get(sender) !== dest || sender.isDestroyed()) return {}
    await rename(temp, dest.path)
    return { name: basename(dest.path) }
  } catch {
    return { error: 'MP3 저장에 실패했습니다. 저장 위치와 여유 공간을 확인해 주세요.' }
  } finally {
    if (speechDestinations.get(sender) === dest) speechDestinations.delete(sender)
    await rm(temp, { force: true }).catch(() => {})
  }
})
