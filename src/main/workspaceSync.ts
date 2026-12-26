import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { getSettings, setSettings } from './settings'
import { onAgentMcpAccountChange, workspaceToken } from './jurisupport'

let child: ChildProcess | undefined
let generation = 0
let state = '꺼짐'
const messages: Record<string, string> = {
  synced: '동기화됨', offline: '오프라인 · 자동 재시도 중',
  auth: '인증 확인 필요', 'account-mismatch': '다른 계정의 로컬 기록입니다. 전송을 중단했습니다.',
  'not-enabled': '로컬 DB 연결 필요', 'http-404': '동기화 서버가 준비되지 않았습니다.',
  'sync-failed': '동기화 실패 · 로컬 환경을 확인하세요.'
}
const status = () => ({ running: !!child, state })

function stop() {
  generation++
  const previous = child
  child = undefined
  previous?.kill()
  state = '꺼짐'
}

async function start(enable: boolean) {
  stop()
  const epoch = generation
  const token = await workspaceToken()
  if (generation !== epoch) return
  if (!token) { state = '저장된 JuriSupport 토큰이 필요합니다.'; return }
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources')
  const win = process.platform === 'win32'
  const args = [...(win ? ['-3'] : []), '-I', '-B', join(root, 'workspace-sync', 'cloud.py'),
    'watch', '--token-stdin', ...(enable ? ['--enable'] : [])]
  const worker = spawn(win ? 'py.exe' : 'python3', args, {
    cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  })
  child = worker
  state = '연결 중'
  worker.stdin.on('error', () => {}) // early process exit is handled by close
  worker.stdin.end(token + '\n')
  worker.on('error', () => {
    if (epoch === generation) state = 'Python 3.9 이상을 확인하세요.'
  })
  worker.on('close', () => {
    if (epoch !== generation) return
    child = undefined
    if (state === '연결 중' || state === '동기화됨') state = '동기화 중단'
  })
  createInterface({ input: worker.stdout }).on('line', line => {
    if (epoch !== generation) return
    try {
      const response = JSON.parse(line)
      state = response.state === 'review'
        ? '검토 대기 ' + Number(response.pending) + '건 · 공동 작업 스킬에서 확인'
        : messages[response.state] ?? '동기화 오류'
    } catch { state = '응답 확인 필요' }
  })
}

export function registerWorkspaceSync() {
  onAgentMcpAccountChange(stop)
  app.on('will-quit', stop)
  ipcMain.handle('workspace:status', status)
  ipcMain.handle('workspace:set', async (event, enabled: boolean) => {
    if (event.senderFrame !== event.sender.mainFrame || typeof enabled !== 'boolean') throw new Error('invalid request')
    if (!enabled) {
      stop()
      await setSettings({ workspaceSync: false })
      return status()
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return status()
    const epoch = generation
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['취소', '내 계정에 동기화'], defaultId: 0, cancelId: 0,
      message: '이 컴퓨터의 공동 작업 기록을 내 JuriSupport 계정과 동기화할까요?',
      detail: '기존 메모리, 사건 인계와 공동 등록한 개인 스킬의 최신 내용이 서버로 전송됩니다. 다른 기기에서 받은 스킬 적용과 사무소 공유는 별도 승인합니다. 끄면 전송은 중단되며 기존 기록은 남습니다.'
    })
    if (response === 1 && epoch === generation) {
      await setSettings({ workspaceSync: true })
      if (epoch === generation) await start(true)
    }
    return status()
  })
  const initial = generation
  void getSettings().then(s => {
    if (s.workspaceSync && generation === initial) return start(false)
  }).catch(() => { state = '설정 확인 필요' })
}
