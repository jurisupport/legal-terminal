import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { JsTodo } from '../env'
import { kstDateKey } from '../../../shared/todoSummary'

export interface TodoSnapshot {
  todos: JsTodo[] | null
  loading: boolean
  error: string
  fetchedAt: string | null
  hasToken: boolean | null
  refresh: () => void
  /** Applies an in-flight optimistic status override keyed by opId across all views sharing this snapshot. */
  setOptimisticStatus?: (id: string, status: string, opId: number) => void
  /** Marks an optimistic status override as committed on the server; cleared once a fresh list load settles. */
  commitOptimisticStatus?: (id: string, opId: number, updated?: JsTodo | null, nextTask?: JsTodo | null) => void
  /** Reverts a failed or cancelled optimistic status override immediately. */
  revertOptimisticStatus?: (id: string, opId: number) => void
}
type SnapshotState = Omit<
  TodoSnapshot,
  'refresh' | 'setOptimisticStatus' | 'commitOptimisticStatus' | 'revertOptimisticStatus'
>
type OptimisticEntry = {
  status: string
  opId: number
  /** Refresh load sequence number that must finish before this committed override is pruned. */
  clearAfterSeq?: number
}
const emptyState: SnapshotState = { todos: null, loading: false, error: '', fetchedAt: null, hasToken: null }

/** App owns one instance so summaries, sidebar and the open list share the same result. */
export function useTodoSnapshot(nonce = 0): TodoSnapshot {
  const [state, setState] = useState<SnapshotState>(emptyState)
  const [optimistic, setOptimistic] = useState<Record<string, OptimisticEntry>>({})
  const generation = useRef(0)
  const loadSeq = useRef(0)
  const inflight = useRef<Promise<void> | null>(null)
  const refreshPending = useRef(false)
  const mounted = useRef(false)
  const load = useCallback((afterMutation = false): void => {
    if (inflight.current) { if (afterMutation) refreshPending.current = true; return }
    const expected = generation.current
    const seq = ++loadSeq.current
    const current = (): boolean => mounted.current && expected === generation.current
    setState((old) => ({ ...old, loading: true, error: '' }))
    const request = Promise.resolve().then(async () => {
      try {
        const hasToken = await window.lt.js.hasToken()
        if (!current()) return
        if (!hasToken) { setState({ ...emptyState, hasToken: false }); setOptimistic({}); return }
        setState((old) => ({ ...old, hasToken: true }))
        const result = await window.lt.todo.list({ openOnly: true, enrichCaseDetails: false, fields: 'compact' })
        if (!current()) return
        if (!result.ok || !Array.isArray(result.todos)) throw new Error(result.error || '할일을 불러오지 못했습니다.')
        setState({ todos: result.todos, hasToken: true, fetchedAt: new Date().toISOString(), error: '', loading: false })
        setOptimistic((prev) => {
          let changed = false
          const next: Record<string, OptimisticEntry> = {}
          for (const [id, entry] of Object.entries(prev)) {
            if (entry.clearAfterSeq !== undefined && seq >= entry.clearAfterSeq) {
              changed = true
            } else {
              next[id] = entry
            }
          }
          return changed ? next : prev
        })
      } catch (error) {
        if (current()) setState((old) => ({ ...old, loading: false, error: error instanceof Error ? error.message : String(error) }))
      } finally {
        if (inflight.current === request) {
          inflight.current = null
          if (refreshPending.current && mounted.current) { refreshPending.current = false; load() }
        }
      }
    })
    inflight.current = request
  }, [])
  useEffect(() => {
    mounted.current = true
    let timer: ReturnType<typeof setTimeout>
    const scheduleDateRefresh = (): void => {
      const today = kstDateKey(new Date())!
      const nextMidnight = Date.parse(`${today}T00:00:00+09:00`) + 86_400_000
      timer = setTimeout(() => { load(); scheduleDateRefresh() }, Math.max(1000, nextMidnight - Date.now() + 100))
    }
    const accountChanged = (): void => {
      generation.current++
      inflight.current = null
      refreshPending.current = false
      setState(emptyState)
      setOptimistic({})
      load()
    }
    const focus = (): void => { clearTimeout(timer); scheduleDateRefresh(); load() }
    window.addEventListener('lt-js-token-updated', accountChanged)
    window.addEventListener('focus', focus)
    scheduleDateRefresh()
    return () => {
      mounted.current = false
      generation.current++
      inflight.current = null
      refreshPending.current = false
      clearTimeout(timer)
      window.removeEventListener('lt-js-token-updated', accountChanged)
      window.removeEventListener('focus', focus)
    }
  }, [load])
  useEffect(() => { load(true) }, [nonce, load])
  const refresh = useCallback(() => load(true), [load])
  const setOptimisticStatus = useCallback((id: string, status: string, opId: number): void => {
    setOptimistic((prev) => {
      const existing = prev[id]
      if (existing && existing.opId > opId) return prev
      return { ...prev, [id]: { status, opId } }
    })
  }, [])
  const commitOptimisticStatus = useCallback((id: string, opId: number, updated?: JsTodo | null, nextTask?: JsTodo | null): void => {
    const clearAfterSeq = loadSeq.current + 1
    setOptimistic((prev) => {
      const existing = prev[id]
      if (existing && existing.opId > opId) return prev
      const status = updated?.status ?? existing?.status
      if (!status) return prev
      return { ...prev, [id]: { status, opId, clearAfterSeq } }
    })
    const createdNext = nextTask ?? updated?.nextTask ?? null
    if (updated || createdNext) {
      setState((old) => {
        if (!old.todos) return old
        let nextTodos = old.todos.slice()
        if (updated) {
          const { nextTask: _ignored, ...cleanUpdated } = updated
          const idx = nextTodos.findIndex((t) => t.id === id)
          if (idx !== -1) nextTodos[idx] = { ...nextTodos[idx], ...cleanUpdated }
        }
        if (createdNext && !nextTodos.some((t) => t.id === createdNext.id)) {
          nextTodos = [createdNext, ...nextTodos]
        }
        return { ...old, todos: nextTodos }
      })
    }
  }, [])
  const revertOptimisticStatus = useCallback((id: string, opId: number): void => {
    setOptimistic((prev) => {
      const existing = prev[id]
      if (!existing || existing.opId !== opId) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])
  const todos = useMemo(() => {
    if (!state.todos) return null
    if (Object.keys(optimistic).length === 0) return state.todos
    return state.todos.map((todo) => {
      const override = optimistic[todo.id]
      return override ? { ...todo, status: override.status } : todo
    })
  }, [state.todos, optimistic])
  return {
    ...state,
    todos,
    refresh,
    setOptimisticStatus,
    commitOptimisticStatus,
    revertOptimisticStatus
  }
}
