import { useEffect, useMemo, useRef, useState } from 'react'
import { buildCaseManagement, emptyCaseManagementUi, taskReasons } from '../../../shared/caseManagement'
import { formatNextTaskNotice, kstDateKey } from '../../../shared/todoSummary'
import { todoFolderDisplayName } from '../../../shared/todoFolder'
import type { JsTodo, TodoFolderInput, TodoFolderLink } from '../env'
import type { TodoSnapshot } from './useTodoSnapshot'
import type { CaseManagementUiController } from './useCaseManagementUi'
import type { TaskActionProps } from './CaseTaskPanel'
import { TodoSnapshotState } from './TodoSummary'
import TodoStatusButtons, {
  EXIT_ANIMATION_MS,
  RESTORE_ANIMATION_MS,
  applyTodoStatusChange,
  hasKnownOpenChildren,
  type TodoButtonStatus
} from './TodoStatusButtons'
import { ManualNextTodoDialog, TodoResolution } from './TodoDetails'
import { RecurrenceBadge } from './RecurrenceEditor'

export default function TodayTodos({
  snapshot,
  caseUi,
  todoFolderLinks = {},
  onPickTodoFolder,
  onSetTodoFolder,
  onChanged,
  onStartTask,
  onAskNextAction,
  onSendToWorkBoard,
  onOpenTodos,
  hideSnapshotState = false
}: TaskActionProps & {
  snapshot: TodoSnapshot
  caseUi?: CaseManagementUiController
  todoFolderLinks?: Record<string, TodoFolderLink>
  onPickTodoFolder?: (opts?: { title?: string; currentPath?: string }) => Promise<TodoFolderLink | null>
  onSetTodoFolder?: (todoId: string, folder: TodoFolderInput | null) => Promise<boolean> | void
  onChanged?: () => void
  onSendToWorkBoard?: (todo: JsTodo) => void
  onOpenTodos?: () => void
  hideSnapshotState?: boolean
}): JSX.Element {
  const [completing, setCompleting] = useState<JsTodo | null>(null)
  const [manualNext, setManualNext] = useState<JsTodo | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [localOptimistic, setLocalOptimistic] = useState<
    Record<string, { status: string; opId: number; settledSource?: JsTodo[] | null }>
  >({})
  const [exitingIds, setExitingIds] = useState<Record<string, { fromStatus: string; status: string; opId: number }>>({})
  const [restoringIds, setRestoringIds] = useState<Record<string, number>>({})
  const [pendingIds, setPendingIds] = useState<Record<string, true>>({})
  const opSeqRef = useRef(0)
  const pendingOpsRef = useRef<Map<string, number>>(new Map())
  const exitCancelersRef = useRef<Map<string, () => void>>(new Map())
  const restoreTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const mountedRef = useRef(true)
  const rawTodosRef = useRef(snapshot.todos)
  rawTodosRef.current = snapshot.todos

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const cancel of [...exitCancelersRef.current.values()]) cancel()
      for (const timer of restoreTimersRef.current.values()) clearTimeout(timer)
      exitCancelersRef.current.clear()
      restoreTimersRef.current.clear()
    }
  }, [])

  useEffect(() => {
    setLocalOptimistic((prev) => {
      let modified = false
      const next: typeof prev = {}
      for (const [id, entry] of Object.entries(prev)) {
        if (entry.settledSource !== undefined && entry.settledSource !== snapshot.todos) {
          modified = true
        } else {
          next[id] = entry
        }
      }
      return modified ? next : prev
    })
  }, [snapshot.todos])

  const changed = (): void => {
    snapshot.refresh()
    onChanged?.()
  }

  const clearExit = (id: string): void => {
    const cancel = exitCancelersRef.current.get(id)
    if (cancel) cancel()
  }

  const triggerRestore = (id: string): void => {
    const existing = restoreTimersRef.current.get(id)
    if (existing) clearTimeout(existing)
    setRestoringIds((prev) => ({ ...prev, [id]: Date.now() }))
    const timer = setTimeout(() => {
      restoreTimersRef.current.delete(id)
      if (!mountedRef.current) return
      setRestoringIds((prev) => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
    }, RESTORE_ANIMATION_MS)
    restoreTimersRef.current.set(id, timer)
  }

  const startExitAnimation = (
    id: string,
    fromStatus: string,
    nextStatus: string,
    opId: number,
    onExitComplete?: () => void
  ): { exitPromise: Promise<void>; cancelExit: () => void } => {
    clearExit(id)
    setExitingIds((prev) => ({ ...prev, [id]: { fromStatus, status: nextStatus, opId } }))
    let settled = false
    let resolveExit!: () => void
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const finish = (completed: boolean): void => {
      if (settled) return
      settled = true
      exitCancelersRef.current.delete(id)
      if (mountedRef.current) {
        setExitingIds((prev) => {
          if (prev[id]?.opId !== opId) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
      if (completed) onExitComplete?.()
      resolveExit()
    }
    const timer = setTimeout(() => finish(true), EXIT_ANIMATION_MS)
    const cancelExit = (): void => {
      clearTimeout(timer)
      finish(false)
    }
    exitCancelersRef.current.set(id, cancelExit)
    return { exitPromise, cancelExit }
  }

  const animateSavedComplete = (todo: JsTodo, nextTask?: JsTodo | null): void => {
    const opId = ++opSeqRef.current
    if (nextTask) setNotice(formatNextTaskNotice(nextTask))
    setLocalOptimistic((prev) => ({ ...prev, [todo.id]: { status: 'completed', opId } }))
    const { exitPromise } = startExitAnimation(todo.id, todo.status, 'completed', opId, () => {
      snapshot.setOptimisticStatus?.(todo.id, 'completed', opId)
    })
    void exitPromise.then(() => {
      if (!mountedRef.current) return
      snapshot.commitOptimisticStatus?.(todo.id, opId, { ...todo, status: 'completed' }, nextTask)
      if (snapshot.commitOptimisticStatus) {
        setLocalOptimistic((prev) => {
          if (prev[todo.id]?.opId !== opId) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
      } else {
        setLocalOptimistic((prev) =>
          prev[todo.id]?.opId === opId ? { ...prev, [todo.id]: { ...prev[todo.id], settledSource: rawTodosRef.current } } : prev
        )
      }
      changed()
    })
  }

  const selectStatus = (todo: JsTodo, status: TodoButtonStatus): void => {
    if (pendingOpsRef.current.has(todo.id)) return
    setError('')
    setNotice('')

    if (status === 'completed' && hasKnownOpenChildren(todo, snapshot.todos)) {
      setCompleting(todo)
      return
    }

    const opId = ++opSeqRef.current
    pendingOpsRef.current.set(todo.id, opId)
    setPendingIds((prev) => ({ ...prev, [todo.id]: true }))
    setRestoringIds((prev) => {
      if (!(todo.id in prev)) return prev
      const next = { ...prev }
      delete next[todo.id]
      return next
    })
    setLocalOptimistic((prev) => ({ ...prev, [todo.id]: { status, opId } }))

    const willLeave = status === 'completed'
    const { exitPromise, cancelExit } = willLeave
      ? startExitAnimation(todo.id, todo.status, status, opId, () => {
          snapshot.setOptimisticStatus?.(todo.id, status, opId)
        })
      : { exitPromise: Promise.resolve(), cancelExit: () => {} }
    if (!willLeave) {
      snapshot.setOptimisticStatus?.(todo.id, status, opId)
    }

    void (async () => {
      try {
        const result = await applyTodoStatusChange(todo, status, () => setCompleting(todo))
        if (!result.changed) {
          cancelExit()
          if (pendingOpsRef.current.get(todo.id) === opId) pendingOpsRef.current.delete(todo.id)
          snapshot.revertOptimisticStatus?.(todo.id, opId)
          if (!mountedRef.current) return
          setPendingIds((prev) => {
            if (!(todo.id in prev)) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
          setLocalOptimistic((prev) => {
            if (prev[todo.id]?.opId !== opId) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
          return
        }

        await exitPromise
        if (pendingOpsRef.current.get(todo.id) === opId) pendingOpsRef.current.delete(todo.id)
        const nextTask = result.nextTask ?? result.todo?.nextTask ?? null
        snapshot.commitOptimisticStatus?.(todo.id, opId, result.todo ?? { ...todo, status }, nextTask)
        if (!mountedRef.current) {
          snapshot.refresh()
          return
        }
        if (nextTask) setNotice(formatNextTaskNotice(nextTask))
        setPendingIds((prev) => {
          if (!(todo.id in prev)) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
        if (snapshot.commitOptimisticStatus) {
          setLocalOptimistic((prev) => {
            if (prev[todo.id]?.opId !== opId) return prev
            const next = { ...prev }
            delete next[todo.id]
            return next
          })
        } else {
          setLocalOptimistic((prev) =>
            prev[todo.id]?.opId === opId ? { ...prev, [todo.id]: { ...prev[todo.id], settledSource: rawTodosRef.current } } : prev
          )
        }
        changed()
      } catch (err) {
        cancelExit()
        if (pendingOpsRef.current.get(todo.id) === opId) pendingOpsRef.current.delete(todo.id)
        snapshot.revertOptimisticStatus?.(todo.id, opId)
        if (!mountedRef.current) return
        setPendingIds((prev) => {
          if (!(todo.id in prev)) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
        setLocalOptimistic((prev) => {
          if (prev[todo.id]?.opId !== opId) return prev
          const next = { ...prev }
          delete next[todo.id]
          return next
        })
        triggerRestore(todo.id)
        setError(err instanceof Error ? err.message : String(err))
      }
    })()
  }

  const effectiveTodos = useMemo(() => {
    const base = snapshot.todos ?? []
    if (Object.keys(localOptimistic).length === 0 && Object.keys(exitingIds).length === 0) return base
    return base.map((todo) => {
      const exiting = exitingIds[todo.id]
      if (exiting) return { ...todo, status: exiting.fromStatus }
      const override = localOptimistic[todo.id]
      return override ? { ...todo, status: override.status } : todo
    })
  }, [snapshot.todos, localOptimistic, exitingIds])

  const model = buildCaseManagement([], effectiveTodos, caseUi?.state?.ui ?? emptyCaseManagementUi())
  const focusIds = model.ui.focus?.taskIds ?? []
  const toggleFocus = (id: string): void => {
    if (!caseUi?.state) return
    void caseUi.update({ focus: { date: model.today, taskIds: focusIds.includes(id) ? focusIds.filter((value) => value !== id) : [...focusIds, id] }, previousFocus: model.ui.previousFocus })
  }
  const rows = (todos: JsTodo[]): JSX.Element => <ul className="agenda todo-agenda">{todos.map((todo) => {
    const exiting = exitingIds[todo.id]
    const isRestoring = !!restoringIds[todo.id]
    const displayTodo = exiting ? { ...todo, status: exiting.status } : todo
    const linkedFolder = todoFolderLinks[todo.id]
    const contextLabel = [todo.caseNumber, todo.caseName].filter(Boolean).join(' · ')
      || (linkedFolder ? `📁 ${todoFolderDisplayName(linkedFolder)}` : '사건·폴더 미연결')
    const linkFolder = (): void => {
      if (!onPickTodoFolder || !onSetTodoFolder) return
      setError('')
      void Promise.resolve()
        .then(() => onPickTodoFolder({ title: `「${todo.title || '할일'}」 관련 폴더 선택`, currentPath: linkedFolder?.path }))
        .then((picked) => {
          if (!picked) return
          return Promise.resolve(onSetTodoFolder(todo.id, picked)).then(() => {
            setNotice(`「${todo.title}」에 폴더(${todoFolderDisplayName(picked)})를 연결했습니다.`)
          })
        })
        .catch((e) => setError(String(e)))
    }
    return <li key={todo.id} className={`agenda-row todo-agenda-row${exiting ? ' is-exiting' : ''}${isRestoring ? ' is-restoring' : ''}`}>
    <span className="agenda-body"><span className="agenda-note">{todo.title} <RecurrenceBadge recurrence={todo.recurrence} occurrence={todo.recurrenceOccurrence} /></span><span className="agenda-case" title={linkedFolder?.path}>{contextLabel}</span><span className="agenda-court">{taskReasons(todo).join(' · ')}{todo.dueDate ? ` · 기한 ${kstDateKey(todo.dueDate) || '날짜 확인 필요'}` : ''}{todo.waitingFor ? ` · ${todo.waitingFor}` : ''}</span>
      <span className="todo-actions">
        <TodoStatusButtons todo={displayTodo} disabled={!!pendingIds[todo.id] || !!exiting} onChange={status => selectStatus(todo, status)} />
        {onStartTask && (todo.caseId || linkedFolder) && <button className="todo-small" onClick={() => { setError(''); void Promise.resolve().then(() => onStartTask(todo)).catch((e) => setError(String(e))) }}>지금 시작</button>}
        {!todo.caseId && !linkedFolder && onPickTodoFolder && onSetTodoFolder && (
          <button className="todo-small" onClick={linkFolder}>📁 폴더 연결</button>
        )}
        {!todo.caseId && !linkedFolder && (!onPickTodoFolder || !onSetTodoFolder) && onStartTask && (
          <button className="todo-small" onClick={() => { setError(''); void Promise.resolve().then(() => onStartTask(todo)).catch((e) => setError(String(e))) }}>지금 시작</button>
        )}
        {caseUi && <button className="todo-small" aria-pressed={focusIds.includes(todo.id)} disabled={caseUi.busy || !caseUi.state} onClick={() => toggleFocus(todo.id)}>{focusIds.includes(todo.id) ? '오늘 선택 해제' : '오늘 선택'}</button>}
        <button className="todo-small" onClick={() => setManualNext(todo)}>＋ 다음 할일</button>
        {onAskNextAction && <button className="todo-small" onClick={() => onAskNextAction(todo)}>AI 다음 행동</button>}
        {onSendToWorkBoard && <button className="todo-small" onClick={() => onSendToWorkBoard(todo)}>AI 세션 시작</button>}
      </span>
    </span>
  </li>})}</ul>
  const undated = model.openTasks.filter((todo) => !todo.dueDate)
  return <div className="today-management">
    {!hideSnapshotState && <TodoSnapshotState snapshot={snapshot} />}
    {notice && <p className="todo-notice" role="status">{notice}</p>}
    {(error || caseUi?.error) && <p className="dash-err" role="alert">{error || caseUi?.error}{caseUi?.error && <button className="todo-small" onClick={() => void caseUi.refresh()}>선택 다시 불러오기</button>}</p>}
    <section aria-label="먼저 확인"><h3>먼저 확인 · {snapshot.todos ? model.attentionTasks.length : '—'}건</h3><p className="muted small">선택 여부와 관계없이 모든 마감·재확인을 표시합니다. 기한 경고는 한국 날짜 기준입니다.</p>{rows(model.attentionTasks)}{snapshot.todos && !model.attentionTasks.length && !snapshot.error && <p className="muted small">먼저 확인할 기한·재확인이 없습니다.</p>}</section>
    <section aria-label="오늘 선택"><h3>오늘 선택 · {model.focusTasks.length}건</h3><p className="muted small">3개 정도를 권장합니다. 더 선택해도 됩니다.</p>{caseUi && <label className="case-focus-add">오늘 할 일 추가 <select aria-label="오늘 할 일 추가" value="" disabled={caseUi.busy || !caseUi.state || !!snapshot.error} onChange={(e) => { if (e.target.value) toggleFocus(e.target.value) }}><option value="">열린 할일에서 선택</option>{model.openTasks.filter((todo) => !focusIds.includes(todo.id)).map((todo) => <option key={todo.id} value={todo.id}>{todo.title} · {todo.caseNumber || todo.caseName || (todoFolderLinks[todo.id] ? `📁 ${todoFolderDisplayName(todoFolderLinks[todo.id])}` : '사건·폴더 미연결')}</option>)}</select></label>}{rows(model.focusTasks)}{!model.focusTasks.length && <p className="muted small">아직 선택한 할일이 없습니다.</p>}</section>
    {!!model.previousFocusTasks.length && <details><summary>직전 선택일 {model.ui.previousFocus?.date} · 미완료 {model.previousFocusTasks.length}건</summary>{rows(model.previousFocusTasks)}</details>}
    <details><summary>앞으로 7일 마감 · {model.upcomingTasks.length}건</summary>{rows(model.upcomingTasks)}</details>
    <details><summary>계획 미정 · {undated.length}건</summary>{rows(undated)}</details>
    {onOpenTodos && <button className="todo-small" onClick={onOpenTodos}>전체 할일 보기</button>}
    {completing && <TodoResolution todo={completing} action="complete" onClose={() => setCompleting(null)} onSaved={(_saved, nextTask) => { const done = completing; setCompleting(null); animateSavedComplete(done, nextTask) }} />}
    {manualNext && (
      <ManualNextTodoDialog
        sourceTodo={manualNext}
        sourceFolder={todoFolderLinks[manualNext.id]}
        canSelectAsNext={!!caseUi?.state}
        onClose={() => setManualNext(null)}
        onSaved={(created, opts) => {
          if (opts.selectAsNext && created.caseId && caseUi?.state) {
            void caseUi.update({ selectedTaskByCase: { ...caseUi.state.ui.selectedTaskByCase, [created.caseId]: created.id } })
          }
          const inheritedFolder = todoFolderLinks[manualNext.id]
          if (inheritedFolder && onSetTodoFolder && created.id) {
            void Promise.resolve(onSetTodoFolder(created.id, inheritedFolder)).catch(() => {})
          }
          setManualNext(null)
          changed()
        }}
      />
    )}
  </div>
}
