import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { JsCase, JsTodo, TaskRecurrence, TodoCapabilities, TodoEvidence, TodoFolderInput, TodoFolderLink } from '../env'
import { addDaysKst, formatRecurrenceEndHint, kstDateKey, setTodoDate } from '../../../shared/todoSummary'
import { todoFolderDisplayName, todoFolderGroupKey } from '../../../shared/todoFolder'
import { caseWebUrl } from './caseUtils'
import RecurrenceEditor, { RecurrenceBadge } from './RecurrenceEditor'

function detailStatusKo(status: string): string {
  return (
    {
      open: '예정',
      pending: '예정',
      in_progress: '진행중',
      done: '완료',
      completed: '완료',
      archived: '종료',
      closed: '종료'
    }[status] ?? status
  )
}

export function QuickDateChips({
  value,
  onChange,
  disabled = false
}: {
  value: string
  onChange: (dateKey: string) => void
  disabled?: boolean
}): JSX.Element {
  const presets: [string, number][] = [
    ['오늘', 0],
    ['내일', 1]
  ]
  const increments = [1, 3, 7]
  const applyIncrement = (days: number): void => {
    const base = kstDateKey(value) ?? addDaysKst(0)
    onChange(addDaysKst(days, base))
  }
  return (
    <span className="todo-quick-dates" role="group" aria-label="빠른 날짜 선택">
      {presets.map(([label, offset]) => {
        const target = addDaysKst(offset)
        return (
          <button
            key={label}
            type="button"
            className={`todo-chip${value === target ? ' active' : ''}`}
            disabled={disabled}
            onClick={() => onChange(target)}
          >
            {label}
          </button>
        )
      })}
      {increments.map((days) => (
        <button
          key={`+${days}`}
          type="button"
          className="todo-chip"
          disabled={disabled}
          title={`현재 날짜에서 ${days}일 추가`}
          onClick={() => applyIncrement(days)}
        >
          +{days}
        </button>
      ))}
      {value && (
        <button type="button" className="todo-chip" disabled={disabled} onClick={() => onChange('')}>
          지우기
        </button>
      )}
    </span>
  )
}

export function ManualNextTodoDialog({
  sourceTodo,
  sourceFolder,
  capabilities,
  canSelectAsNext = false,
  onClose,
  onSaved
}: {
  sourceTodo: JsTodo
  sourceFolder?: TodoFolderLink
  capabilities?: TodoCapabilities | null
  canSelectAsNext?: boolean
  onClose: () => void
  onSaved: (created: JsTodo, opts: { selectAsNext: boolean }) => void
}): JSX.Element {
  const [title, setTitle] = useState('')
  const [due, setDue] = useState(() => addDaysKst(0))
  const [review, setReview] = useState('')
  const [priority, setPriority] = useState('medium')
  const [recurrence, setRecurrence] = useState<TaskRecurrence | null>(null)
  const [notes, setNotes] = useState('')
  const [completeSource, setCompleteSource] = useState(false)
  const [selectAsNext, setSelectAsNext] = useState(canSelectAsNext && !!sourceTodo.caseId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const saving = useRef(false)
  const sourceOpen = ['pending', 'in_progress', 'open'].includes(sourceTodo.status)
  const hasOpenChildren = !!sourceTodo.children?.some((c) => ['pending', 'in_progress', 'open'].includes(c.status))

  const submit = async (): Promise<void> => {
    const cleanTitle = title.trim()
    if (!cleanTitle || saving.current) return
    saving.current = true
    setBusy(true)
    setError('')
    try {
      const originLine = `후속 업무 · 원 할일: ${sourceTodo.title || '(제목 없음)'} (${sourceTodo.id})`
      const combinedNotes = notes.trim() ? `${notes.trim()}\n\n${originLine}` : originLine
      const result = await window.lt.todo.create({
        title: cleanTitle,
        caseId: sourceTodo.caseId || undefined,
        court: sourceTodo.court ?? undefined,
        caseNumber: sourceTodo.caseNumber ?? undefined,
        caseName: sourceTodo.caseName ?? undefined,
        client: sourceTodo.client ?? undefined,
        opponent: sourceTodo.opponent ?? undefined,
        partyNames: sourceTodo.partyNames ?? undefined,
        dueDate: due ? setTodoDate(null, due) : undefined,
        ...(capabilities?.createFields.includes('reviewAt') && review ? { reviewAt: setTodoDate(null, review) } : {}),
        ...(capabilities?.createFields.includes('priority') ? { priority } : {}),
        ...(capabilities?.createFields.includes('recurrence') && recurrence ? { recurrence } : {}),
        notes: combinedNotes
      })
      if (!result.ok || !result.todo) throw new Error(result.error || '다음 할일을 추가하지 못했습니다.')
      if (completeSource && sourceOpen && !hasOpenChildren) {
        const comp = await window.lt.todo.complete(sourceTodo.id, `다음 할일 등록: ${cleanTitle}`, undefined, { version: sourceTodo.version })
        if (!comp.ok) {
          onSaved(result.todo, { selectAsNext })
          throw new Error(`다음 할일은 추가했지만 원 할일 완료 처리에 실패했습니다: ${comp.error || '오류'}`)
        }
      }
      onSaved(result.todo, { selectAsNext })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  return (
    <TodoDialog title="다음 할일 직접 추가" onClose={onClose}>
      <p className="muted small">
        원 할일: <strong>{sourceTodo.title}</strong>
        {sourceTodo.caseNumber || sourceTodo.caseName ? ` · ${[sourceTodo.caseNumber, sourceTodo.caseName].filter(Boolean).join(' ')}` : ''}
        {sourceFolder ? ` · 📁 ${todoFolderDisplayName(sourceFolder)}` : ''}
      </p>
      <form
        className="todo-edit-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <label>
          다음 할일
          <input
            autoFocus
            required
            maxLength={200}
            value={title}
            disabled={busy}
            placeholder="예: 의뢰인 추가 자료 수령 후 준비서면 2차 초안 작성"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <div className="todo-edit-row">
          <label>
            기한
            <input type="date" value={due} disabled={busy} onChange={(e) => setDue(e.target.value)} />
          </label>
          {capabilities?.createFields.includes('reviewAt') && (
            <label>
              재확인일
              <input type="date" value={review} disabled={busy} onChange={(e) => setReview(e.target.value)} />
            </label>
          )}
          {capabilities?.createFields.includes('priority') && (
            <label>
              중요도
              <select value={priority} disabled={busy} onChange={(e) => setPriority(e.target.value)}>
                <option value="low">낮음</option>
                <option value="medium">보통</option>
                <option value="high">높음</option>
              </select>
            </label>
          )}
        </div>
        <QuickDateChips value={due} onChange={setDue} disabled={busy} />
        {capabilities?.createFields.includes('recurrence') && (
          <RecurrenceEditor value={recurrence} onChange={setRecurrence} dueDate={due} disabled={busy} />
        )}
        <label>
          메모 (선택)
          <textarea
            rows={3}
            maxLength={4000}
            value={notes}
            disabled={busy}
            placeholder="참고할 쟁점, 제출 방법, 확인할 자료 등"
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
        <div className="todo-edit-checks">
          {sourceOpen && !hasOpenChildren && (
            <label className="todo-check-label">
              <input type="checkbox" checked={completeSource} disabled={busy} onChange={(e) => setCompleteSource(e.target.checked)} />
              원 할일도 완료로 함께 처리
            </label>
          )}
          {canSelectAsNext && sourceTodo.caseId && (
            <label className="todo-check-label">
              <input type="checkbox" checked={selectAsNext} disabled={busy} onChange={(e) => setSelectAsNext(e.target.checked)} />
              이 사건의 대표 다음 할일로 바로 선택
            </label>
          )}
        </div>
        {error && <p className="dash-err" role="alert">{error}</p>}
        <div className="todo-actions">
          <button type="button" className="todo-small" disabled={busy} onClick={onClose}>취소</button>
          <button type="submit" className="todo-primary" disabled={busy || !title.trim()}>
            {busy ? '저장 중…' : '다음 할일 추가'}
          </button>
        </div>
      </form>
    </TodoDialog>
  )
}

function evidenceFilePath(uri: string): string {
  if (/[\u0000-\u001f\u007f]/.test(uri)) throw new Error('파일 경로에 제어 문자가 있습니다.')
  let path = uri
  if (/^file:\/\//i.test(uri)) {
    const url = new URL(uri)
    if (url.username || url.password || url.port) throw new Error('인증 정보가 포함된 파일 주소는 열 수 없습니다.')
    path = decodeURIComponent(url.pathname)
    if (url.hostname && url.hostname !== 'localhost') path = `\\\\${url.hostname}${path.replaceAll('/', '\\')}`
    else if (/^\/[a-z]:\//i.test(path)) path = path.slice(1)
  }
  if (/[\u0000-\u001f\u007f]/.test(path) || !/^(?:\/|[a-z]:[\\/]|\\\\|ssh:\/\/)/i.test(path)) throw new Error('현재 뷰어에서 열 수 있는 파일 경로가 없습니다.')
  return path
}

export function TodoDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  useEffect(() => { window.addEventListener('lt-js-token-updated', onClose); return () => window.removeEventListener('lt-js-token-updated', onClose) }, [onClose])
  return <dialog ref={ref} className="todo-dialog" aria-label={title} onCancel={onClose}><div className="todo-summary-heading"><h2>{title}</h2><button className="todo-small" onClick={onClose} aria-label="닫기">닫기</button></div>{children}</dialog>
}

export function TodoResolution({
  todo,
  action,
  progressText,
  stopRecurrenceSupported = false,
  initialStopRecurrence = false,
  onClose,
  onSaved
}: {
  todo: JsTodo
  action: 'complete' | 'close'
  progressText?: string
  stopRecurrenceSupported?: boolean
  initialStopRecurrence?: boolean
  onClose: () => void
  onSaved: (todo?: JsTodo | null, nextTask?: JsTodo | null) => void
}): JSX.Element {
  const [detail, setDetail] = useState<JsTodo | null>(null)
  const [choices, setChoices] = useState<Record<string, 'complete' | 'close' | 'keep'>>({})
  const [stopRecurrence, setStopRecurrence] = useState(initialStopRecurrence)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const load = (): void => { setError(''); void window.lt.todo.get(todo.id).then((r) => { if (r.ok && r.todo) setDetail(r.todo); else setError(r.error || '할일 조회 실패') }).catch((e) => setError(String(e))) }
  useEffect(load, [todo.id])
  const children = (detail?.children ?? []).filter((child) => ['pending', 'in_progress', 'open'].includes(child.status))
  const canStopRecurrence = action === 'complete' && stopRecurrenceSupported && !!(detail?.recurrence ?? todo.recurrence)
  const save = async (): Promise<void> => {
    if (!detail || busy || children.some((child) => !choices[child.id])) return
    setBusy(true); setError('')
    try {
      const options = {
        version: detail.version,
        ...(children.length ? { childDispositions: children.map((child) => ({ id: child.id, action: choices[child.id] })) } : {}),
        ...(canStopRecurrence && stopRecurrence ? { stopRecurrence: true } : {})
      }
      const r = action === 'complete' ? await window.lt.todo.complete(todo.id, progressText, undefined, options) : await window.lt.todo.archive(todo.id, options)
      if (!r.ok) throw new Error(r.error || '처리 실패')
      const nextTask = ('nextTask' in r ? (r.nextTask as JsTodo | null | undefined) : undefined) ?? r.todo?.nextTask ?? null
      onSaved(r.todo, nextTask)
    } catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  return <TodoDialog title={action === 'complete' ? '할일 완료 확인' : '할일 종료 확인'} onClose={onClose}><p>{todo.title}</p>
    {!detail && !error && <p role="status">자식 할일을 확인하는 중…</p>}
    {children.length > 0 && <p>연결된 열린 하위 할일의 처리 방법을 각각 선택하세요.</p>}
    {children.map((child) => <label className="todo-disposition" key={child.id}><span>{child.title}</span><select aria-label={`${child.title} 처리`} value={choices[child.id] || ''} disabled={busy} onChange={(e) => setChoices({ ...choices, [child.id]: e.target.value as 'complete' | 'close' | 'keep' })}><option value="">처리 선택</option><option value="complete">완료</option><option value="close">종료</option><option value="keep">유지</option></select></label>)}
    {canStopRecurrence && (
      <div className="todo-edit-checks">
        <RecurrenceBadge recurrence={detail?.recurrence ?? todo.recurrence} occurrence={detail?.recurrenceOccurrence ?? todo.recurrenceOccurrence} />
        <label className="todo-check-label">
          <input type="checkbox" checked={stopRecurrence} disabled={busy} onChange={(e) => setStopRecurrence(e.target.checked)} />
          이번 회차만 완료하고 반복 중단 (다음 회차 미생성)
        </label>
      </div>
    )}
    {error && <p className="dash-err" role="alert">{error} <button className="todo-small" onClick={load}>다시 조회</button></p>}
    <button className="todo-primary" onClick={() => void save()} disabled={!detail || busy || children.some((child) => !choices[child.id])}>{busy ? '처리 중…' : action === 'complete' ? '완료 확인' : '종료 확인'}</button>
  </TodoDialog>
}

export default function TodoDetails({
  todo,
  parentTitle,
  cases = [],
  linkedFolder,
  suggestedFolders = [],
  capabilities,
  onChanged,
  onComplete,
  onOpenEvidenceFile,
  onPickFolder,
  onSetFolder,
  onCreatedFollowup,
  onNotice
}: {
  onOpenEvidenceFile?: (path: string, label?: string) => void | Promise<void>
  onPickFolder?: (opts?: { title?: string; currentPath?: string }) => Promise<TodoFolderLink | null>
  onSetFolder?: (folder: TodoFolderInput | null) => void | Promise<unknown>
  onCreatedFollowup?: (created: JsTodo) => void | Promise<void>
  onNotice?: (message: string) => void
  parentTitle?: string
  cases?: JsCase[]
  linkedFolder?: TodoFolderLink
  suggestedFolders?: TodoFolderLink[]
  todo: JsTodo
  capabilities: TodoCapabilities | null
  onChanged: () => void
  onComplete: (opts?: { stopRecurrence?: boolean }) => void
}): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [contentEditing, setContentEditing] = useState(false)
  const [recurrenceEditing, setRecurrenceEditing] = useState(false)
  const [recurrenceDraft, setRecurrenceDraft] = useState<TaskRecurrence | null>(null)
  const [seriesHistory, setSeriesHistory] = useState<JsTodo[] | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [editPriority, setEditPriority] = useState('')
  const [editCaseId, setEditCaseId] = useState('')
  const [editFolder, setEditFolder] = useState<TodoFolderLink | null>(null)
  const [due, setDue] = useState('')
  const [review, setReview] = useState('')
  const [waitingEditing, setWaitingEditing] = useState(false)
  const [waitingFor, setWaitingFor] = useState('')
  const [waitingReview, setWaitingReview] = useState('')
  const waitingSupported = !!capabilities?.updateFields.includes('waitingFor') && !!capabilities?.updateFields.includes('reviewAt')
  const priorityEditable = !!capabilities?.updateFields.includes('priority')
  const caseEditable = !!capabilities?.updateFields.includes('caseId') && cases.length > 0
  const recurrenceEditable = !!capabilities?.updateFields.includes('recurrence')
  const stopRecurrenceSupported = !!capabilities?.statusFields.includes('stopRecurrence')
  const seriesHistorySupported = !!capabilities?.queryFields.includes('recurrenceSeriesId')
  const isOpen = ['pending', 'in_progress', 'open'].includes(todo.status)
  const [candidates, setCandidates] = useState<TodoEvidence[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<JsTodo | null>(null)
  const [followup, setFollowup] = useState('')
  const [followupDue, setFollowupDue] = useState(() => addDaysKst(0))
  const [confirmed, setConfirmed] = useState(false)
  const [assignees, setAssignees] = useState<{ id: string; name: string }[] | null>(null)
  const [assigneeId, setAssigneeId] = useState(todo.assigneeId || '')
  const saving = useRef(false)
  const run = async (fn: () => Promise<void>): Promise<void> => { if (saving.current) return; saving.current = true; setBusy(true); setError(''); try { await fn() } catch (e) { setError(String(e)) } finally { saving.current = false; setBusy(false) } }
  const saveRecurrence = (): void => {
    void run(async () => {
      const r = await window.lt.todo.update(todo.id, { recurrence: recurrenceDraft, version: todo.version })
      if (!r.ok) throw new Error(r.error || '반복 설정 저장 실패')
      setRecurrenceEditing(false)
      onNotice?.(recurrenceDraft ? '반복 설정을 저장했습니다.' : '반복 설정을 중단했습니다.')
      onChanged()
    })
  }
  const stopRecurrenceOnly = (): void => {
    void run(async () => {
      const r = await window.lt.todo.update(todo.id, { recurrence: null, version: todo.version })
      if (!r.ok) throw new Error(r.error || '반복 중단 실패')
      setRecurrenceEditing(false)
      onNotice?.('반복 설정을 중단했습니다. 완료해도 다음 회차가 생성되지 않습니다.')
      onChanged()
    })
  }
  const completeAndStopRecurrence = (): void => {
    void run(async () => {
      const live = await window.lt.todo.get(todo.id)
      if (!live.ok || !live.todo) throw new Error(live.error || '할일 조회 실패')
      if ((live.todo.children ?? []).some((child) => ['pending', 'in_progress', 'open'].includes(child.status))) {
        onComplete({ stopRecurrence: true })
        return
      }
      const r = await window.lt.todo.complete(todo.id, undefined, undefined, { version: live.todo.version, stopRecurrence: true })
      if (!r.ok) throw new Error(r.error || '반복 중단 완료 처리 실패')
      onNotice?.('완료 처리되었으며 반복이 중단되었습니다.')
      onChanged()
    })
  }
  const toggleSeriesHistory = (): void => {
    if (seriesHistory !== null) {
      setSeriesHistory(null)
      return
    }
    if (!todo.recurrenceSeriesId) return
    void run(async () => {
      const r = await window.lt.todo.list({
        recurrenceSeriesId: todo.recurrenceSeriesId!,
        includeClosed: true,
        enrichCaseDetails: false
      })
      if (!r.ok) throw new Error(r.error || '반복 이력 조회 실패')
      const sorted = [...(r.todos ?? [])].sort(
        (a, b) =>
          (a.recurrenceOccurrence ?? Number.MAX_SAFE_INTEGER) - (b.recurrenceOccurrence ?? Number.MAX_SAFE_INTEGER) ||
          (kstDateKey(a.dueDate) ?? '9999').localeCompare(kstDateKey(b.dueDate) ?? '9999')
      )
      setSeriesHistory(sorted)
    })
  }
  const openContentEdit = (): void => {
    setEditTitle(todo.title || '')
    setEditNotes(todo.notes || '')
    setEditPriority(todo.priority === 'normal' ? 'medium' : todo.priority || 'medium')
    setEditCaseId(todo.caseId || '')
    setEditFolder(linkedFolder ?? null)
    setContentEditing(!contentEditing)
  }
  const saveContent = (): void => {
    void run(async () => {
      const cleanTitle = editTitle.trim()
      if (!cleanTitle) throw new Error('할일 제목을 입력하세요.')
      const patch: Record<string, unknown> = {
        version: todo.version,
        title: cleanTitle,
        notes: editNotes.trim()
      }
      if (priorityEditable && editPriority) patch.priority = editPriority
      if (caseEditable && editCaseId && editCaseId !== todo.caseId) patch.caseId = editCaseId
      const r = await window.lt.todo.update(todo.id, patch)
      if (!r.ok) throw new Error(r.error || '할일 수정 실패')
      if (onSetFolder) {
        const prevPath = linkedFolder?.path ?? ''
        const nextPath = editFolder?.path ?? ''
        if (prevPath !== nextPath) {
          await onSetFolder(editFolder)
        }
      }
      setContentEditing(false)
      onChanged()
    })
  }
  const pickAndSaveFolder = (): void => {
    if (!onPickFolder || !onSetFolder) return
    void run(async () => {
      const picked = await onPickFolder({
        title: `「${todo.title || '할일'}」 관련 폴더 선택`,
        currentPath: linkedFolder?.path
      })
      if (!picked) return
      await onSetFolder(picked)
      onNotice?.(`「${todo.title}」에 폴더(${todoFolderDisplayName(picked)})를 연결했습니다.`)
    })
  }
  const clearLinkedFolder = (): void => {
    if (!onSetFolder) return
    void run(async () => {
      await onSetFolder(null)
      onNotice?.(`「${todo.title}」의 관련 폴더 연결을 해제했습니다.`)
    })
  }
  const saveWaiting = (resume = false): void => { void run(async () => {
    if (!waitingSupported) throw new Error('현재 연결은 대기 저장을 지원하지 않습니다.')
    if (!resume && (!waitingFor.trim() || waitingFor.trim().length > 500 || !kstDateKey(waitingReview))) throw new Error('대기 사유(500자 이내)와 재확인일을 입력하세요.')
    const r = await window.lt.todo.update(todo.id, { waitingFor: resume ? null : waitingFor.trim(), reviewAt: resume ? null : setTodoDate(todo.reviewAt, waitingReview), version: todo.version })
    if (!r.ok) throw new Error(r.error || '대기 저장 실패. 입력을 유지했습니다.')
    setWaitingEditing(false); onChanged()
  }) }
  const saveDates = (): void => { void run(async () => {
    if (todo.waitingFor?.trim() && capabilities?.updateFields.includes('reviewAt') && !review) throw new Error('대기 중에는 재확인일이 필요합니다. 대기를 끝내려면 다시 시작을 사용하세요.')
    const patch = { version: todo.version, dueDate: due ? setTodoDate(todo.dueDate, due) : null, ...(capabilities?.updateFields.includes('reviewAt') ? { reviewAt: review ? setTodoDate(todo.reviewAt, review) : null } : {}) }
    const r = await window.lt.todo.update(todo.id, patch)
    if (!r.ok) throw new Error(r.error || '날짜 저장 실패')
    setEditing(false); onChanged()
  }) }
  const loadEvidence = (): void => { void run(async () => {
    const [r, current] = await Promise.all([window.lt.todo.evidenceSuggestions(todo.id), window.lt.todo.get(todo.id)])
    if (!r.ok || !current.ok || !current.todo) throw new Error(r.error || current.error || '근거 조회 실패')
    setDetail(current.todo); setCandidates(r.candidates ?? []); setConfirmed(false); setError(r.error ?? '')
  }) }
  const markEvidence = (candidate: TodoEvidence, status: 'confirmed' | 'dismissed'): void => { void run(async () => {
    if (!detail) return
    const evidence = [...(detail.evidence ?? []).filter((item) => !(item.kind === candidate.kind && item.id === candidate.id && item.uri === candidate.uri)), { ...candidate, status }]
    const r = await window.lt.todo.update(todo.id, { evidence, version: detail.version })
    if (!r.ok) throw new Error(r.error || '근거 저장 실패')
    setDetail(r.todo ?? { ...detail, evidence }); setCandidates((rows) => rows?.filter((item) => item !== candidate) ?? []); setConfirmed(status === 'confirmed'); onChanged()
  }) }
  const createFollowup = (): void => { void run(async () => {
    const r = await window.lt.todo.create({ title: followup.trim(), caseId: todo.caseId || undefined, dueDate: followupDue ? setTodoDate(null, followupDue) : undefined, notes: `후속 업무 · 원 할일: ${todo.title} (${todo.id})` })
    if (!r.ok) throw new Error(r.error || '후속 할일 추가 실패')
    if (r.todo && onCreatedFollowup) await onCreatedFollowup(r.todo)
    setFollowup(''); setFollowupDue(addDaysKst(0)); onChanged()
  }) }
  return <div className="todo-details" onClick={(e) => e.stopPropagation()}>
    {todo.notes?.trim() && <div className="todo-notes-box">{todo.notes}</div>}
    <div className="todo-actions">
      <button className="todo-small" disabled={busy} onClick={openContentEdit}>내용 편집</button>
      {onPickFolder && onSetFolder && (
        <button className="todo-small" disabled={busy} onClick={pickAndSaveFolder}>
          {linkedFolder ? '관련 폴더 변경' : '관련 폴더 지정'}
        </button>
      )}
      {linkedFolder && onSetFolder && (
        <button className="todo-small" disabled={busy} onClick={clearLinkedFolder}>
          폴더 해제
        </button>
      )}
      <button className="todo-small" disabled={busy} onClick={() => { setDue(kstDateKey(todo.dueDate) || ''); setReview(kstDateKey(todo.reviewAt) || ''); setEditing(!editing) }}>기한·재확인 변경</button>
      {recurrenceEditable && (
        <button
          className="todo-small"
          disabled={busy}
          onClick={() => {
            setRecurrenceDraft(todo.recurrence ?? null)
            setRecurrenceEditing(!recurrenceEditing)
          }}
        >
          {todo.recurrence ? '반복 변경' : '반복 설정'}
        </button>
      )}
      {recurrenceEditable && todo.recurrence && (
        <button className="todo-small" disabled={busy} onClick={stopRecurrenceOnly}>
          반복 중단
        </button>
      )}
      {stopRecurrenceSupported && todo.recurrence && isOpen && (
        <button className="todo-small" disabled={busy} onClick={completeAndStopRecurrence}>
          이번 회차만 완료·반복 중단
        </button>
      )}
      {seriesHistorySupported && todo.recurrenceSeriesId && (
        <button className="todo-small" disabled={busy} onClick={toggleSeriesHistory}>
          {seriesHistory !== null ? '반복 이력 닫기' : '반복 이력'}
        </button>
      )}
      {capabilities?.evidenceSuggestions && <button className="todo-small" disabled={busy} onClick={loadEvidence}>완료 근거 확인</button>}
    </div>
    {(todo.recurrence || todo.recurrenceSeriesId) && (
      <div className="todo-recurrence-summary">
        {todo.recurrence ? (
          <>
            <RecurrenceBadge recurrence={todo.recurrence} occurrence={todo.recurrenceOccurrence} />
            {formatRecurrenceEndHint(todo.recurrence) && (
              <span className="muted small">{formatRecurrenceEndHint(todo.recurrence)}</span>
            )}
          </>
        ) : (
          <span className="muted small">
            반복 중단됨{todo.recurrenceOccurrence ? ` · ${todo.recurrenceOccurrence}회차` : ''}
          </span>
        )}
      </div>
    )}
    {recurrenceEditing && recurrenceEditable && (
      <fieldset className="todo-inline-editor" disabled={busy}>
        <legend>반복 설정</legend>
        <RecurrenceEditor
          value={recurrenceDraft}
          onChange={setRecurrenceDraft}
          dueDate={todo.dueDate}
          disabled={busy}
        />
        <div className="todo-actions">
          <button type="button" className="todo-primary" onClick={saveRecurrence}>반복 저장</button>
          <button type="button" className="todo-small" onClick={() => setRecurrenceEditing(false)}>취소</button>
        </div>
      </fieldset>
    )}
    {seriesHistory !== null && (
      <fieldset disabled={busy}>
        <legend>반복 회차 이력 · {seriesHistory.length}건</legend>
        {seriesHistory.length === 0 ? (
          <p className="muted small">조회된 회차 이력이 없습니다.</p>
        ) : (
          <ul className="todo-series-history">
            {seriesHistory.map((item) => (
              <li key={item.id} className={item.id === todo.id ? 'is-current' : undefined}>
                <span>
                  {item.recurrenceOccurrence ? `${item.recurrenceOccurrence}회차` : '회차 미상'} · {detailStatusKo(item.status)}
                  {item.id === todo.id ? ' (현재)' : ''}
                </span>
                <span className="muted small">
                  {item.dueDate ? `기한 ${kstDateKey(item.dueDate) || item.dueDate}` : '기한 없음'}
                  {item.completedAt ? ` · 완료 ${kstDateKey(item.completedAt) || item.completedAt}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
    )}
    {contentEditing && (
      <fieldset className="todo-inline-editor" disabled={busy}>
        <legend>할일 내용 편집</legend>
        <label>
          제목
          <input value={editTitle} maxLength={200} onChange={(e) => setEditTitle(e.target.value)} />
        </label>
        <label>
          메모
          <textarea rows={3} maxLength={4000} value={editNotes} placeholder="메모·참고 사항" onChange={(e) => setEditNotes(e.target.value)} />
        </label>
        <div className="todo-edit-row">
          {priorityEditable && (
            <label>
              중요도
              <select value={editPriority} onChange={(e) => setEditPriority(e.target.value)}>
                <option value="low">낮음</option>
                <option value="medium">보통</option>
                <option value="high">높음</option>
              </select>
            </label>
          )}
          {caseEditable && (
            <label>
              사건 연결
              <select value={editCaseId} onChange={(e) => setEditCaseId(e.target.value)}>
                <option value="">변경 안 함</option>
                {cases.map((c) => (
                  <option key={c.id} value={c.id}>
                    {[c.caseNumber, c.caseName].filter(Boolean).join(' · ') || c.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {onSetFolder && (
            <div className="todo-folder-edit-field">
              <span className="todo-folder-label">관련 폴더</span>
              <div className="todo-folder-edit-controls">
                {editFolder ? (
                  <span className="todo-folder-chip" title={editFolder.path}>
                    📁 {todoFolderDisplayName(editFolder)}
                    <button
                      type="button"
                      className="todo-folder-clear"
                      aria-label="관련 폴더 해제"
                      onClick={() => setEditFolder(null)}
                    >
                      ×
                    </button>
                  </span>
                ) : (
                  <span className="muted small">미지정</span>
                )}
                {suggestedFolders.length > 0 && (
                  <select
                    aria-label="관련 폴더 빠른 선택"
                    value={editFolder ? todoFolderGroupKey(editFolder.path) : ''}
                    onChange={(e) => {
                      if (!e.target.value) {
                        setEditFolder(null)
                        return
                      }
                      const found = suggestedFolders.find((f) => todoFolderGroupKey(f.path) === e.target.value)
                      if (found) setEditFolder(found)
                    }}
                  >
                    <option value="">폴더 미지정</option>
                    {editFolder && !suggestedFolders.some((f) => todoFolderGroupKey(f.path) === todoFolderGroupKey(editFolder.path)) && (
                      <option value={todoFolderGroupKey(editFolder.path)}>📁 {todoFolderDisplayName(editFolder)}</option>
                    )}
                    {suggestedFolders.map((f) => (
                      <option key={todoFolderGroupKey(f.path)} value={todoFolderGroupKey(f.path)}>
                        📁 {todoFolderDisplayName(f)}
                      </option>
                    ))}
                  </select>
                )}
                {onPickFolder && (
                  <button
                    type="button"
                    className="todo-small"
                    onClick={() => {
                      void onPickFolder({
                        title: `「${editTitle.trim() || todo.title || '할일'}」 관련 폴더 선택`,
                        currentPath: editFolder?.path
                      }).then((picked) => {
                        if (picked) setEditFolder(picked)
                      })
                    }}
                  >
                    {editFolder ? '찾아보기…' : '폴더 선택…'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="todo-actions">
          <button type="button" className="todo-primary" disabled={!editTitle.trim()} onClick={saveContent}>내용 저장</button>
          <button type="button" className="todo-small" onClick={() => setContentEditing(false)}>취소</button>
        </div>
      </fieldset>
    )}
    {todo.waitingFor?.trim() && <p className="todo-warning">기다리는 중 · {todo.waitingFor} · {todo.reviewAt ? `재확인 ${kstDateKey(todo.reviewAt) || '날짜 확인 필요'}` : '재확인일 확인 필요'}</p>}
    <div className="todo-actions"><button className="todo-small" disabled={busy || !waitingSupported} onClick={() => { setWaitingFor(todo.waitingFor || ''); setWaitingReview(kstDateKey(todo.reviewAt) || ''); setWaitingEditing(!waitingEditing) }}>기다리는 중</button>{todo.waitingFor?.trim() && <button className="todo-small" disabled={busy || !waitingSupported} onClick={() => saveWaiting(true)}>다시 시작</button>}{!waitingSupported && <span className="muted small">현재 연결은 대기 저장을 지원하지 않습니다.</span>}</div>
    {waitingEditing && <fieldset disabled={busy}><legend>기다리는 중 · 실제 기한은 유지됩니다</legend><label>대기 대상·사유 <input value={waitingFor} maxLength={500} onChange={(e) => setWaitingFor(e.target.value)} placeholder="의뢰인 계좌내역 회신" /></label><label>재확인일 <input type="date" value={waitingReview} onChange={(e) => setWaitingReview(e.target.value)} /></label><QuickDateChips value={waitingReview} onChange={setWaitingReview} disabled={busy} /><button className="todo-primary" disabled={!waitingFor.trim() || !waitingReview} onClick={() => saveWaiting()}>대기 저장</button> <button className="todo-small" onClick={() => setWaitingEditing(false)}>취소</button></fieldset>}
    {editing && <fieldset disabled={busy}><legend>날짜 변경 · 한국 시간</legend><label>기한 <input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label><QuickDateChips value={due} onChange={setDue} disabled={busy} /><label>재확인 <input type="date" value={review} disabled={!capabilities?.updateFields.includes('reviewAt')} onChange={(e) => setReview(e.target.value)} /></label><p className="muted small">기존 시각은 유지됩니다. {todo.dueDate && `기한: ${todo.dueDate.length === 10 ? kstDateKey(todo.dueDate) : new Date(todo.dueDate).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`}</p>{!capabilities?.updateFields.includes('reviewAt') && <p className="muted small">현재 연결은 재확인일 저장을 지원하지 않습니다.</p>}{!due && !review && <p className="todo-warning">기한·재확인일 없이 저장됩니다.</p>}<button className="todo-primary" onClick={saveDates}>저장</button> <button className="todo-small" onClick={() => setEditing(false)}>취소</button></fieldset>}
    <div className="todo-actions">{todo.assigneeName && <span className="muted small">담당 {todo.assigneeName}</span>}{capabilities?.taskAssignees && capabilities.updateFields.includes('assigneeId') && <button className="todo-small" disabled={busy} onClick={() => void run(async () => { const result = await window.lt.todo.assignees({ taskId: todo.id }); if (!result.ok || !result.assignees) throw new Error(result.error || '담당 후보 조회 실패'); setAssignees(result.assignees); setAssigneeId(todo.assigneeId || '') })}>담당 조정</button>}</div>
    {assignees && <fieldset disabled={busy}><legend>허용된 담당자로 변경</legend><label>담당자 <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}><option value="" disabled>담당자 선택</option>{todo.assigneeId && !assignees.some((person) => person.id === todo.assigneeId) && <option value={todo.assigneeId} disabled>{todo.assigneeName || '현재 담당자'}</option>}{assignees.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>{!assignees.length && <p className="muted small">변경 가능한 담당자가 없습니다.</p>}<button className="todo-primary" disabled={!assignees.some((person) => person.id === assigneeId) || assigneeId === todo.assigneeId} onClick={() => void run(async () => { const result = await window.lt.todo.update(todo.id, { assigneeId, version: todo.version }); if (!result.ok) throw new Error(result.error || '담당 변경 실패'); setAssignees(null); onChanged() })}>담당 저장</button> <button className="todo-small" onClick={() => setAssignees(null)}>취소</button></fieldset>}
    {todo.parentId && <p className="muted small">상위 할일: {parentTitle || '연결된 상위 할일'}</p>}
    {!!todo.children?.length && <p className="muted small">자식 할일 {todo.children.length}건 · {todo.children.map((child) => child.title).join(', ')}</p>}
    {candidates !== null && <fieldset disabled={busy}><legend>완료 근거 후보</legend><p className="muted small">원문을 확인한 뒤 완료 여부를 결정하세요. 초안·제출대기는 제출 확인이 필요합니다.</p>{!candidates.length && <p>추가 근거 없음 · 완료 여부 확인 불가</p>}{candidates.map((candidate, index) => <div className="todo-evidence" key={`${candidate.kind}-${candidate.id || index}`}><strong>{candidate.label}</strong><span>{candidate.occurredAt && kstDateKey(candidate.occurredAt)} · {candidate.reason || '직접 확인 필요'}</span><div className="todo-actions"><button className="todo-small" onClick={() => {
      if (candidate.kind === 'file') {
        if (!candidate.uri || !onOpenEvidenceFile) {
          setError('현재 뷰어에서 열 수 있는 파일 경로가 없습니다.')
          return
        }
        void Promise.resolve().then(() => onOpenEvidenceFile(evidenceFilePath(candidate.uri!), candidate.label)).catch((e) => setError(String(e)))
        return
      }
      const uri = candidate.uri && /^https?:\/\//i.test(candidate.uri) ? candidate.uri : candidate.uri?.startsWith('/') && !candidate.uri.startsWith('//') ? new URL(candidate.uri, 'https://jurisupport.com').href : todo.caseId ? caseWebUrl(todo.caseId) : null
      if (uri) void window.lt.app.openExternal(uri).catch((e) => setError(String(e)))
      else setError('열 수 있는 원본 주소가 없습니다. 근거 ID를 확인하세요.')
    }}>{candidate.uri ? '원본 열기' : '사건에서 원본 확인'}</button><button className="todo-small" onClick={() => markEvidence(candidate, 'confirmed')} disabled={!capabilities?.updateFields.includes('evidence')}>근거 확인</button><button className="todo-small" onClick={() => markEvidence(candidate, 'dismissed')} disabled={!capabilities?.updateFields.includes('evidence')}>후보 제외·할일 유지</button></div></div>)}{confirmed && <button className="todo-primary" onClick={() => onComplete()}>확인한 근거로 완료 확인</button>}<label>후속 할일 제안 <input value={followup} onChange={(e) => setFollowup(e.target.value)} placeholder="직접 확인 후 추가할 업무" /></label><label>후속 기한 <input type="date" value={followupDue} onChange={(e) => setFollowupDue(e.target.value)} /></label><QuickDateChips value={followupDue} onChange={setFollowupDue} disabled={busy} />{followup && !followupDue && <p className="todo-warning">후속 할일에 기한이 없습니다.</p>}<button className="todo-small" onClick={createFollowup} disabled={!followup.trim()}>후속 할일 추가</button><button className="todo-small" onClick={() => setCandidates(null)}>닫기·할일 유지</button></fieldset>}
    {error && <p className="dash-err" role="alert">{error}</p>}
  </div>
}
