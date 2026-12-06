import { useEffect, useRef, useState } from 'react'
import { addDaysKst, filterTodos, kstDateKey, setTodoDate, summarizeTodos, type TodoFilter } from '../../../shared/todoSummary'
import { todoFolderDisplayName } from '../../../shared/todoFolder'
import type { JsCase, JsUpcomingHearing, TaskRecurrence, TodoCapabilities, TodoFolderLink } from '../env'
import { formatHearingLabel } from './hearings'
import type { TodoSnapshot } from './useTodoSnapshot'
import { QuickDateChips, TodoDialog } from './TodoDetails'
import RecurrenceEditor, { RecurrenceBadge } from './RecurrenceEditor'

function HearingPrepDialog({
  hearing,
  onClose,
  onCreated
}: {
  hearing: JsUpcomingHearing
  onClose: () => void
  onCreated: () => void
}): JSX.Element {
  const hearingDate = kstDateKey(hearing.dateTime) || addDaysKst(0)
  const today = addDaysKst(0)
  const clampDate = (offsetFromHearing: number): string => {
    const candidate = addDaysKst(offsetFromHearing, hearingDate)
    return candidate < today ? today : candidate
  }
  const hearingLabel = formatHearingLabel(hearing.case, hearing)
  const [title, setTitle] = useState(`[${hearingLabel}] 준비서면·자료 점검`)
  const [due, setDue] = useState(clampDate(-3))
  const [recurrence, setRecurrence] = useState<TaskRecurrence | null>(null)
  const [capabilities, setCapabilities] = useState<TodoCapabilities | null>(null)
  const [notes, setNotes] = useState(`기일 일시: ${new Date(hearing.dateTime).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} (${hearingLabel})`)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saving = useRef(false)

  useEffect(() => {
    let alive = true
    void window.lt.todo.capabilities?.().then((r) => {
      if (alive && r?.ok && r.capabilities) setCapabilities(r.capabilities)
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  const presets: { label: string; title: string; due: string }[] = [
    { label: '준비서면 제출 (D-3)', title: `[${hearingLabel}] 준비서면 제출`, due: clampDate(-3) },
    { label: '변론·출석 준비 (D-1)', title: `[${hearingLabel}] 출석·변론 자료 최종 점검`, due: clampDate(-1) },
    { label: '기일 결과 확인 (당일)', title: `[${hearingLabel}] 기일 결과 정리 및 후속 조치`, due: hearingDate }
  ]

  const submit = async (): Promise<void> => {
    if (!title.trim() || saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const r = await window.lt.todo.create({
        title: title.trim(),
        caseId: hearing.case.id || undefined,
        court: hearing.case.court ?? undefined,
        caseNumber: hearing.case.caseNumber ?? undefined,
        caseName: hearing.case.caseName ?? undefined,
        dueDate: due ? setTodoDate(null, due) : undefined,
        ...(capabilities?.createFields.includes('recurrence') && recurrence ? { recurrence } : {}),
        notes: notes.trim() || undefined
      })
      if (!r.ok || !r.todo) throw new Error(r.error || '기일 준비 할일을 추가하지 못했습니다.')
      onCreated()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  return (
    <TodoDialog title="기일 준비 할일 추가" onClose={onClose}>
      <p className="muted small">
        <strong>{hearing.case.court || '법원 미등록'} · {hearing.case.caseNumber || '사건번호 미등록'}</strong>
        {hearing.case.caseName ? ` · ${hearing.case.caseName}` : ''} — {new Date(hearing.dateTime).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} ({hearingLabel})
      </p>
      <div className="todo-quick-dates" role="group" aria-label="기일 준비 프리셋">
        {presets.map((preset) => (
          <button
            key={preset.label}
            type="button"
            className="todo-chip"
            disabled={busy}
            onClick={() => {
              setTitle(preset.title)
              setDue(preset.due)
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <form
        className="todo-edit-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <label>
          할일 제목
          <input autoFocus required maxLength={200} value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          마감 기한
          <input type="date" value={due} disabled={busy} onChange={(e) => setDue(e.target.value)} />
        </label>
        <QuickDateChips value={due} onChange={setDue} disabled={busy} />
        {capabilities?.createFields.includes('recurrence') && (
          <RecurrenceEditor value={recurrence} onChange={setRecurrence} dueDate={due} disabled={busy} />
        )}
        <label>
          메모
          <textarea rows={2} maxLength={2000} value={notes} disabled={busy} onChange={(e) => setNotes(e.target.value)} />
        </label>
        {error && <p className="dash-err" role="alert">{error}</p>}
        <div className="todo-actions">
          <button type="button" className="todo-small" disabled={busy} onClick={onClose}>취소</button>
          <button type="submit" className="todo-primary" disabled={busy || !title.trim()}>
            {busy ? '추가 중…' : '준비 할일 추가'}
          </button>
        </div>
      </form>
    </TodoDialog>
  )
}

export function TodoSnapshotState({ snapshot }: { snapshot: TodoSnapshot }): JSX.Element {
  return <div className="todo-snapshot-state" role="status">
    {snapshot.hasToken === false ? 'JuriSupport 연결 후 할일이 표시됩니다.' :
      snapshot.error ? `조회 실패: ${snapshot.error}${snapshot.todos ? ' · 이전 조회 결과입니다.' : ''}` :
        snapshot.loading ? '할일을 불러오는 중…' : null}
    {snapshot.fetchedAt && <span>조회 {new Date(snapshot.fetchedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} (한국 시간)</span>}
    <button className="todo-small" onClick={snapshot.refresh} disabled={snapshot.loading}>새로고침</button>
  </div>
}

export function TodoHeaderBadge({ snapshot, onOpen }: { snapshot: TodoSnapshot; onOpen: () => void }): JSX.Element {
  const count = snapshot.todos ? summarizeTodos(snapshot.todos).overdueCount : null
  return <button className="header-btn" onClick={onOpen} title={snapshot.error || '오늘 요약 열기'}>
    {count === null ? '오늘 요약' : `기한 도과 ${count} · 오늘 요약`}{snapshot.error ? ' · 갱신 실패' : ''}
  </button>
}

export default function TodoSummary({ snapshot, todoFolderLinks = {}, onFilter, hearingSummary, hearingsLoading, hearingsError, upcomingHearings, hearingsComplete, onOpenCase, onTodoCreated }: {
  snapshot: TodoSnapshot
  todoFolderLinks?: Record<string, TodoFolderLink>
  upcomingHearings?: JsUpcomingHearing[]
  hearingsComplete?: boolean
  onOpenCase?: (c: JsCase) => void
  onFilter?: (filter: TodoFilter) => void
  onTodoCreated?: () => void
  hearingSummary?: { todayCount: number; weekCount: number; fetchedAt: string } | null
  hearingsLoading?: boolean
  hearingsError?: string
}): JSX.Element {
  const [prepHearing, setPrepHearing] = useState<JsUpcomingHearing | null>(null)
  const counts = snapshot.todos ? summarizeTodos(snapshot.todos) : null
  const metrics: { label: string; value: number | null; filter?: TodoFilter }[] = [
    { label: '오늘 기일', value: hearingSummary?.todayCount ?? null },
    { label: '앞으로 7일 기일', value: hearingSummary?.weekCount ?? null },
    { label: '기한 도과', value: counts?.overdueCount ?? null, filter: 'overdue' },
    { label: '오늘 마감', value: counts?.todayCount ?? null, filter: 'today' },
    { label: '기한 없음', value: counts?.undatedCount ?? null, filter: 'undated' },
    { label: '재확인 필요', value: counts?.reviewCount ?? null, filter: 'review' }
  ]
  const overdue = snapshot.todos ? filterTodos(snapshot.todos, 'overdue') : []
  return <section className="todo-summary" aria-label="오늘 업무 요약">
    <div className="todo-summary-heading"><h2>오늘 요약</h2></div>
    <div className="todo-summary-grid">{metrics.map(({label, value, filter}) => <button key={label} className="todo-metric" disabled={!filter || !onFilter || value === null} onClick={() => filter && onFilter?.(filter)}><span>{label}</span><strong>{value ?? '—'}</strong></button>)}</div>
    {hearingsError && <p className="dash-err">기일 조회 실패: {hearingsError}{hearingSummary ? ' · 이전 조회 결과입니다.' : ''}</p>}
    {hearingSummary && <p className="muted small">기일 조회 {new Date(hearingSummary.fetchedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} (한국 시간)</p>}
    {hearingsLoading && <p className="muted small">기일을 불러오는 중…</p>}
    {hearingsComplete === false && <p className="todo-warning">기일 전체 조회를 확인하지 못했습니다. 표시된 목록 외에 추가 기일이 있을 수 있습니다.</p>}
    {upcomingHearings && <details className="today-hearings">
      <summary>앞으로 7일 기일 전체 보기 · {upcomingHearings.length}건{hearingsComplete === false ? ' (전체성 미확인)' : ''}</summary>
      <ul>{upcomingHearings.map((hearing) => <li key={hearing.id}>
        <div>{new Date(hearing.dateTime).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} · {formatHearingLabel(hearing.case, hearing)}</div>
        <div><strong>{hearing.case.court || '법원 미등록'} · {hearing.case.caseNumber || '사건번호 미등록'}</strong>{hearing.case.caseName && <> · {hearing.case.caseName}</>}</div>
        <div>당사자: {hearing.case.parties.map(({ party }) => party.name).join(', ') || '당사자 미등록'}</div>
        <div className="todo-actions">
          {onOpenCase && <button className="todo-small" onClick={() => onOpenCase(hearing.case)}>사건 열기</button>}
          {snapshot.hasToken !== false && <button className="todo-small" onClick={() => setPrepHearing(hearing)}>＋ 준비 할일</button>}
        </div>
      </li>)}</ul>
    </details>}
    <TodoSnapshotState snapshot={snapshot} />
    {counts && counts.openCount === 0 && !snapshot.error && !snapshot.loading && <p className="muted">처리할 할일이 없습니다.</p>}
    {overdue.length > 0 && <div className="todo-summary-overdue"><strong>오래된 도과 할일 · 전체 {counts?.overdueCount}건</strong><ul>{overdue.slice(0, 5).map((todo) => <li key={todo.id}><span>{kstDateKey(todo.dueDate)} · {todo.title} <RecurrenceBadge recurrence={todo.recurrence} occurrence={todo.recurrenceOccurrence} /></span><small>{todo.caseNumber || todo.caseName || (todoFolderLinks[todo.id] ? `📁 ${todoFolderDisplayName(todoFolderLinks[todo.id])}` : '사건·폴더 미연결')}</small></li>)}</ul><button className="todo-small" onClick={() => onFilter?.('overdue')} disabled={!onFilter}>전체 보기</button></div>}
    {prepHearing && (
      <HearingPrepDialog
        hearing={prepHearing}
        onClose={() => setPrepHearing(null)}
        onCreated={() => {
          snapshot.refresh()
          onTodoCreated?.()
        }}
      />
    )}
  </section>
}
