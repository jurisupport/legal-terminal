import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { BrowserWindow, type IpcMain, type IpcMainEvent } from 'electron'
import {
  DECK_BRIDGE_DEFAULT_PORT,
  type DeckActionCommand,
  type DeckStateSnapshot
} from '../shared/deckBridge'
import {
  answerAgentDialog,
  approveAgentPermission,
  interruptAgentSession
} from './agent/agent-service'

const MAX_BODY_BYTES = 256 * 1024

export interface DeckBridgeOptions {
  ipcMain: IpcMain
  appVersion: string
  port?: number
}

function resolvePort(explicit?: number): number {
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0 && explicit < 65536) {
    return explicit
  }
  const raw = process.env.LT_DECK_BRIDGE_PORT
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed
  }
  return DECK_BRIDGE_DEFAULT_PORT
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text ? JSON.parse(text) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function bringWindowToFront(win: BrowserWindow | null): void {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

export function startDeckBridge(opts: DeckBridgeOptions): () => void {
  const port = resolvePort(opts.port)
  // Track the last focused workspace, including while another app has focus.
  // Background refreshes must not steal the deck from that workspace.
  const states = new Map<BrowserWindow, DeckStateSnapshot>()
  const cleanups = new Map<BrowserWindow, () => void>()
  let owner: BrowserWindow | undefined
  const onState = (event: IpcMainEvent, snapshot: DeckStateSnapshot): void => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed() || !snapshot?.board) return
    if (!states.has(win)) {
      const focus = (): void => { owner = win }
      const close = (): void => {
        win.removeListener('focus', focus)
        win.removeListener('closed', close)
        cleanups.delete(win)
        states.delete(win)
        if (owner === win) owner = states.keys().next().value
      }
      cleanups.set(win, close)
      win.on('focus', focus)
      win.once('closed', close)
    }
    states.set(win, { ...snapshot, todoControls: true, windowId: win.id, appVersion: opts.appVersion })
    if (!owner || win.isFocused()) owner = win
  }
  opts.ipcMain.on('deck:state', onState)

  const dispatchAction = (action: DeckActionCommand): { ok: boolean; error?: string } => {
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
      return { ok: false, error: 'invalid action' }
    }

    const win = owner
    const latestState = win && states.get(win)
    if (!win || win.isDestroyed() || !latestState || win.webContents.isDestroyed()) {
      return { ok: false, error: 'workspace unavailable' }
    }
    if (action.type === 'todo_create' || action.type === 'todo_run_ai' ||
        action.type === 'todo_start' || action.type === 'todo_manual_next' ||
        action.type === 'todo_set_status' || action.type === 'open_todos') {
      const requireWindow = action.type === 'todo_run_ai' || action.type === 'todo_create'
      if ((requireWindow || action.windowId !== undefined) && action.windowId !== win.id) {
        return { ok: false, error: 'workspace changed' }
      }
      if (action.type !== 'open_todos' && action.type !== 'todo_create') {
        const { todoId } = action
        const todos = latestState.todos
        // A list refresh may time out while the selected card is still visible.
        // Only navigation can use the last snapshot, never AI or status changes.
        if (!todos || !todos.hasToken || (todos.error && action.type !== 'todo_start') ||
            !todos.items.some(t => t.id === todoId && t.status !== 'completed')) {
          return { ok: false, error: 'todo changed' }
        }
        // Focusing the window can start a refresh and clear the error before the renderer runs.
        if (action.type === 'todo_start' && todos.error) action = { ...action, showCard: true }
      }
    }
    if (action.type === 'open_cases' && (action.windowId !== win.id ||
        typeof action.requestId !== 'string' || !action.requestId || action.requestId.length > 128)) {
      return { ok: false, error: 'workspace changed' }
    }
    if (action.type === 'open_registered_case') {
      const list = latestState.allCases
      const { caseId } = action
      if (action.windowId !== win.id || !list || list.loading ||
          list.error || list.requestId !== action.requestId ||
          !list.items.some(item => item.id === caseId && item.status === 'active')) {
        return { ok: false, error: 'case list changed' }
      }
    }
    if (action.type === 'board_toggle_done') {
      const { overrideKey } = action
      const card = latestState.board.items.find(item => item.overrideKey === overrideKey)
      if (action.windowId !== undefined && action.windowId !== win.id) {
        return { ok: false, error: 'workspace changed' }
      }
      if (!card || card.lane !== (action.done ? 'review' : 'done') ||
          (action.lastTs != null && action.lastTs !== card.lastTs)) {
        return { ok: false, error: 'board card changed' }
      }
      if (action.activeOnly && (!action.done || !card.isLive || !card.tabId ||
          action.tabId !== card.tabId || card.tabId !== latestState.activeSessionId ||
          latestState.activeSessionStatus === 'working' || action.lastTs !== card.lastTs ||
          action.windowId !== win.id)) {
        return { ok: false, error: 'active agent changed' }
      }
      action = { type: 'board_toggle_done', done: action.done, overrideKey: card.overrideKey,
        ...(action.activeOnly ? { activeOnly: true } : {}),
        lastTs: card.lastTs, tabId: card.tabId, sessionId: card.sessionId }
    }

    if (action.type === 'approve_permission') {
      return approveAgentPermission({
        sessionId: action.sessionId,
        requestId: action.requestId,
        decision: action.decision,
        remember: action.remember
      })
    }

    if (action.type === 'answer_dialog') {
      return answerAgentDialog({
        sessionId: action.sessionId,
        dialogId: action.dialogId,
        answers: action.answers,
        response: action.response,
        cancelled: action.cancelled
      })
    }

    if (action.type === 'stop_session') {
      const targetId = action.sessionId || latestState?.activeSessionId || ''
      if (!targetId) return { ok: false, error: 'no active session' }
      return interruptAgentSession(targetId)
    }

    const shouldFocusWindow =
      action.type === 'focus_window' ||
      action.type === 'focus_case' ||
      action.type === 'open_cases' ||
      action.type === 'open_registered_case' ||
      action.type === 'focus_session' ||
      action.type === 'next_attention' ||
      action.type === 'new_task' ||
      action.type === 'general_chat' ||
      action.type === 'open_board' ||
      action.type === 'toggle_board' ||
      action.type === 'todo_start' ||
      action.type === 'todo_manual_next' ||
      action.type === 'todo_start_ai' ||
      action.type === 'todo_run_ai' ||
      action.type === 'todo_create' ||
      action.type === 'open_todos'

    if (shouldFocusWindow) {
      bringWindowToFront(win)
    }

    if (action.type !== 'focus_window') {
      win.webContents.send('deck:action', action)
    }
    return { ok: true }
  }

  let server: Server | null = createServer((req, res) => {
    const latestState = owner && states.get(owner)
    const method = req.method || 'GET'
    const url = (req.url || '/').split('?')[0]

    if (method === 'GET' && url === '/health') {
      sendJson(res, 200, {
        ok: true,
        app: 'legal-terminal',
        version: opts.appVersion,
        reviewSync: 3,
        port,
        hasState: Boolean(latestState),
        updatedAt: latestState?.updatedAt ?? null
      })
      return
    }

    if (method === 'GET' && url === '/state') {
      if (!latestState) {
        sendJson(res, 503, { ok: false, error: 'state not ready yet' })
        return
      }
      sendJson(res, 200, { ok: true, state: latestState })
      return
    }

    if (method === 'POST' && url === '/action') {
      // The hardware client posts JSON directly. Browser pages must not trigger agent runs.
      if (req.headers.origin || req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        sendJson(res, 403, { ok: false, error: 'invalid deck request' })
        return
      }
      void readJsonBody(req)
        .then((body) => {
          const result = dispatchAction(body as DeckActionCommand)
          sendJson(res, result.ok ? 200 : 400, result)
        })
        .catch((err) => {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        })
      return
    }

    sendJson(res, 404, { ok: false, error: 'not found' })
  })

  server.on('error', (err) => {
    console.warn(`[deck-bridge] loopback server disabled on 127.0.0.1:${port}:`, err.message)
  })

  try {
    server.listen(port, '127.0.0.1')
  } catch (err) {
    console.warn('[deck-bridge] failed to start:', err)
  }

  return () => {
    opts.ipcMain.removeListener('deck:state', onState)
    for (const cleanup of cleanups.values()) cleanup()
    if (server) {
      try {
        server.close()
      } catch {
        // ignore
      }
      server = null
    }
  }
}
