export type TodoFilter = 'open' | 'today' | 'week' | 'overdue' | 'overdue30' | 'waiting' | 'high' | 'undated' | 'undated60' | 'stale30' | 'review'
export type TodoSortMode = 'due' | 'priority' | 'updated' | 'created'
export type TodoGroupMode = 'case' | 'timeline'
export type TodoTimelineBucket = 'overdue' | 'today' | 'week' | 'later' | 'undated'
export type TaskRecurrenceFrequency = 'daily' | 'weekly' | 'monthly' | 'yearly'

export interface TaskRecurrence {
  frequency: TaskRecurrenceFrequency
  interval?: number
  daysOfWeek?: number[]
  dayOfMonth?: number
  endDate?: string | null
  count?: number | null
}

export interface RecurringTasksNotice {
  action?: string
  stoppedCount: number
  stoppedTaskIds: string[]
  transferredCount: number
  transferredTaskIds: string[]
  message: string
}

export interface SummaryTodo {
  id: string
  title: string
  status: string
  type?: string
  priority?: string | null
  waitingFor?: string | null
  dueDate?: string | null
  reviewAt?: string | null
  createdAt?: string
  updatedAt?: string
  recurrence?: TaskRecurrence | null
  recurrenceOccurrence?: number | null
}
const DAY = 86_400_000
const KST = 9 * 3_600_000

/** Calendar dates are KST even on computers configured for another timezone. */
export function kstDateKey(value: string | Date | number | null | undefined): string | null {
  if (value == null || value === '') return null
  if (typeof value === 'string') {
    const datePart = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/)?.[1]
    if (!datePart) return null
    const midnight = new Date(`${datePart}T00:00:00Z`)
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== datePart) return null
    if (value.length === 10) return datePart
    // Offsetless API datetimes are interpreted in KST rather than the host timezone.
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) value += '+09:00'
  }
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? new Date(time + KST).toISOString().slice(0, 10) : null
}

/** Returns a YYYY-MM-DD calendar date in KST offset by `days` from `base` (default: today). */
export function addDaysKst(days: number, base: Date | string | number = new Date()): string {
  const key = kstDateKey(base)
  if (!key) throw new Error('기준 날짜를 확인해 주세요.')
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10)
}

export function todoDDay(
  dueDate: string | null | undefined,
  now: Date | string | number = new Date()
): { text: string; tone: 'overdue' | 'today' | 'soon' | 'normal' | 'none' } {
  const today = kstDateKey(now)
  const due = kstDateKey(dueDate)
  if (!today || !due) return { text: '', tone: 'none' }
  const diff = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY)
  if (diff < 0) return { text: `D+${Math.abs(diff)}`, tone: 'overdue' }
  if (diff === 0) return { text: '오늘 마감', tone: 'today' }
  if (diff <= 3) return { text: `D-${diff}`, tone: 'soon' }
  return { text: `D-${diff}`, tone: 'normal' }
}

export function todoTimelineBucket(
  dueDate: string | null | undefined,
  now: Date | string | number = new Date()
): TodoTimelineBucket {
  const today = kstDateKey(now)
  const due = kstDateKey(dueDate)
  if (!today || !due) return 'undated'
  const diff = Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY)
  if (diff < 0) return 'overdue'
  if (diff === 0) return 'today'
  if (diff <= 7) return 'week'
  return 'later'
}

export function setTodoDate(original: string | null | undefined, dateKey: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || kstDateKey(dateKey) !== dateKey) throw new Error('날짜를 확인해 주세요.')
  let clock = '23:59:00.000'
  if (original && original.length > 10 && kstDateKey(original)) {
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(original) ? original : `${original}+09:00`
    clock = new Date(new Date(zoned).getTime() + KST).toISOString().slice(11, 23)
  }
  return new Date(`${dateKey}T${clock}+09:00`).toISOString()
}

function age(value: string | null | undefined, today: string): number | null {
  const key = kstDateKey(value)
  return key ? (Date.parse(today) - Date.parse(key)) / DAY : null
}
function priorityRank(priority?: string | null): number {
  if (priority === 'high') return 0
  if (priority === 'medium' || priority === 'normal') return 1
  if (priority === 'low') return 2
  return 3
}
export function compareTodos(a: SummaryTodo, b: SummaryTodo): number {
  const aDue = kstDateKey(a.dueDate)
  const bDue = kstDateKey(b.dueDate)
  if (!!aDue !== !!bDue) return aDue ? -1 : 1
  return (aDue ?? kstDateKey(a.createdAt) ?? '9999').localeCompare(bDue ?? kstDateKey(b.createdAt) ?? '9999') || a.id.localeCompare(b.id)
}
export function compareTodosBy(a: SummaryTodo, b: SummaryTodo, mode: TodoSortMode): number {
  if (mode === 'priority') {
    return priorityRank(a.priority) - priorityRank(b.priority) || compareTodos(a, b)
  }
  if (mode === 'updated') {
    return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || compareTodos(a, b)
  }
  if (mode === 'created') {
    return (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || compareTodos(a, b)
  }
  return compareTodos(a, b)
}
export function filterTodos<T extends SummaryTodo>(todos: T[], filter: TodoFilter, now: Date | string | number = new Date()): T[] {
  const today = kstDateKey(now)
  if (!today) throw new Error('기준 날짜를 확인해 주세요.')
  return [...new Map(todos.filter((t) => (!t.type || t.type === 'todo') && ['pending', 'in_progress', 'open'].includes(t.status)).map((t) => [t.id, t])).values()]
    .filter((todo) => {
      const dueAge = age(todo.dueDate, today)
      switch (filter) {
        case 'today': return dueAge === 0
        case 'week': return dueAge !== null && dueAge <= 0 && dueAge >= -7
        case 'overdue': return dueAge !== null && dueAge > 0
        case 'overdue30': return dueAge !== null && dueAge >= 30
        case 'waiting': return !!todo.waitingFor?.trim()
        case 'high': return todo.priority === 'high'
        case 'undated': return !todo.dueDate
        case 'undated60': return !todo.dueDate && (age(todo.createdAt, today) ?? -1) >= 60
        case 'stale30': return todo.status === 'in_progress' && (age(todo.updatedAt, today) ?? -1) >= 30
        case 'review': return (age(todo.reviewAt, today) ?? -1) >= 0
        default: return true
      }
    }).sort(compareTodos)
}
export function summarizeTodos(todos: SummaryTodo[], now: Date | string | number = new Date()): {
  openCount: number
  todayCount: number
  weekCount: number
  overdueCount: number
  waitingCount: number
  highPriorityCount: number
  undatedCount: number
  staleCount: number
  reviewCount: number
} {
  return {
    openCount: filterTodos(todos, 'open', now).length,
    todayCount: filterTodos(todos, 'today', now).length,
    weekCount: filterTodos(todos, 'week', now).length,
    overdueCount: filterTodos(todos, 'overdue', now).length,
    waitingCount: filterTodos(todos, 'waiting', now).length,
    highPriorityCount: filterTodos(todos, 'high', now).length,
    undatedCount: filterTodos(todos, 'undated', now).length,
    staleCount: filterTodos(todos, 'stale30', now).length,
    reviewCount: filterTodos(todos, 'review', now).length
  }
}
export function todoTags(todo: SummaryTodo, now: Date | string | number = new Date()): string[] {
  const labels: [TodoFilter, string][] = [['overdue', '기한 도과'], ['overdue30', '30일 이상 도과'], ['undated', '기한 없음'], ['undated60', '기한 없음·60일 이상'], ['stale30', '30일 이상 미갱신'], ['review', '재확인 필요']]
  const tags = labels.filter(([filter]) => filterTodos([todo], filter, now).length).map(([, label]) => label)
  if ([todo.dueDate, todo.reviewAt, todo.createdAt, todo.updatedAt].some((date) => date && !kstDateKey(date))) tags.push('날짜 확인 필요')
  return tags
}

const RECURRENCE_FREQUENCIES = new Set<TaskRecurrenceFrequency>(['daily', 'weekly', 'monthly', 'yearly'])
export const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'] as const

export function normalizeTaskRecurrence(value: unknown): TaskRecurrence | null {
  if (!value || typeof value !== 'object') return null
  const obj = value as Record<string, unknown>
  const frequency = typeof obj.frequency === 'string' && RECURRENCE_FREQUENCIES.has(obj.frequency as TaskRecurrenceFrequency)
    ? (obj.frequency as TaskRecurrenceFrequency)
    : null
  if (!frequency) return null

  const out: TaskRecurrence = { frequency }
  if (typeof obj.interval === 'number' && Number.isSafeInteger(obj.interval) && obj.interval >= 1 && obj.interval <= 366) {
    out.interval = obj.interval
  }
  if (frequency === 'weekly' && Array.isArray(obj.daysOfWeek)) {
    const days = [...new Set(
      obj.daysOfWeek.filter((d): d is number => typeof d === 'number' && Number.isSafeInteger(d) && d >= 0 && d <= 6)
    )].sort((a, b) => a - b)
    if (days.length > 0) out.daysOfWeek = days
  }
  if (frequency === 'monthly' && typeof obj.dayOfMonth === 'number' && Number.isSafeInteger(obj.dayOfMonth) && obj.dayOfMonth >= 1 && obj.dayOfMonth <= 31) {
    out.dayOfMonth = obj.dayOfMonth
  }
  if (typeof obj.endDate === 'string' && obj.endDate.trim()) {
    out.endDate = obj.endDate.trim()
  }
  if (typeof obj.count === 'number' && Number.isSafeInteger(obj.count) && obj.count >= 1 && obj.count <= 1000) {
    out.count = obj.count
  }
  return out
}

export function validateTaskRecurrence(value: TaskRecurrence): TaskRecurrence {
  if (!value || typeof value !== 'object' || !RECURRENCE_FREQUENCIES.has(value.frequency)) {
    throw new Error('반복 주기를 확인해 주세요.')
  }
  const out: TaskRecurrence = { frequency: value.frequency }
  if (value.interval !== undefined) {
    if (!Number.isSafeInteger(value.interval) || value.interval < 1 || value.interval > 366) {
      throw new Error('반복 간격은 1~366 사이의 정수여야 합니다.')
    }
    out.interval = value.interval
  }
  if (value.frequency === 'weekly' && value.daysOfWeek !== undefined) {
    if (!Array.isArray(value.daysOfWeek) || value.daysOfWeek.some((d) => !Number.isSafeInteger(d) || d < 0 || d > 6)) {
      throw new Error('반복 요일을 확인해 주세요.')
    }
    const days = [...new Set(value.daysOfWeek)].sort((a, b) => a - b)
    if (days.length > 0) out.daysOfWeek = days
  }
  if (value.frequency === 'monthly' && value.dayOfMonth !== undefined) {
    if (!Number.isSafeInteger(value.dayOfMonth) || value.dayOfMonth < 1 || value.dayOfMonth > 31) {
      throw new Error('반복 일자는 1~31 사이의 정수여야 합니다.')
    }
    out.dayOfMonth = value.dayOfMonth
  }
  if (value.endDate !== undefined && value.endDate !== null && value.endDate !== '') {
    const trimmed = String(value.endDate).trim()
    if (!kstDateKey(trimmed)) throw new Error('반복 종료일을 확인해 주세요.')
    out.endDate = trimmed
  }
  if (value.count !== undefined && value.count !== null) {
    if (!Number.isSafeInteger(value.count) || value.count < 1 || value.count > 1000) {
      throw new Error('총 반복 횟수는 1~1000 사이의 정수여야 합니다.')
    }
    out.count = value.count
  }
  return out
}

export function normalizeRecurringTasksNotice(value: unknown): RecurringTasksNotice | null {
  if (!value || typeof value !== 'object') return null
  const obj = value as Record<string, unknown>
  const toIds = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && !!id.trim()) : []
  const stoppedTaskIds = toIds(obj.stoppedTaskIds)
  const transferredTaskIds = toIds(obj.transferredTaskIds)
  const stoppedCount = typeof obj.stoppedCount === 'number' && Number.isSafeInteger(obj.stoppedCount) && obj.stoppedCount >= 0
    ? obj.stoppedCount
    : stoppedTaskIds.length
  const transferredCount = typeof obj.transferredCount === 'number' && Number.isSafeInteger(obj.transferredCount) && obj.transferredCount >= 0
    ? obj.transferredCount
    : transferredTaskIds.length
  const rawMessage = typeof obj.message === 'string' ? obj.message.trim() : ''
  const parts: string[] = []
  if (stoppedCount > 0) parts.push(`열린 반복 할일 ${stoppedCount}건의 반복 설정이 중단되었습니다.`)
  if (transferredCount > 0) parts.push(`이관된 반복 할일 ${transferredCount}건은 반복 설정이 유지됩니다.`)
  const message = rawMessage || parts.join(' ')
  if (!message && stoppedCount === 0 && transferredCount === 0) return null
  return {
    action: typeof obj.action === 'string' && obj.action.trim() ? obj.action.trim() : undefined,
    stoppedCount,
    stoppedTaskIds,
    transferredCount,
    transferredTaskIds,
    message
  }
}

export function kstDayOfWeek(value: string | Date | number | null | undefined): number | null {
  const key = kstDateKey(value)
  if (!key) return null
  return new Date(`${key}T00:00:00Z`).getUTCDay()
}

export function kstDayOfMonth(value: string | Date | number | null | undefined): number | null {
  const key = kstDateKey(value)
  if (!key) return null
  return Number(key.slice(8, 10))
}

export function formatTaskRecurrence(
  recurrence: TaskRecurrence | null | undefined,
  occurrence?: number | null
): string {
  if (!recurrence) return ''
  const interval = recurrence.interval && recurrence.interval > 1 ? recurrence.interval : 1
  let base = ''
  switch (recurrence.frequency) {
    case 'daily':
      base = interval === 1 ? '매일' : `${interval}일마다`
      break
    case 'weekly': {
      const prefix = interval === 1 ? '매주' : `${interval}주마다`
      const days = (recurrence.daysOfWeek ?? [])
        .filter((d) => Number.isSafeInteger(d) && d >= 0 && d <= 6)
        .sort((a, b) => a - b)
      if (days.length === 1) base = `${prefix} ${WEEKDAY_KO[days[0]]}요일`
      else if (days.length > 1) base = `${prefix} ${days.map((d) => WEEKDAY_KO[d]).join('·')}`
      else base = prefix
      break
    }
    case 'monthly': {
      const prefix =
        interval === 1 ? '매월'
          : interval === 3 ? '분기마다'
            : interval === 6 ? '반기마다'
              : `${interval}개월마다`
      base = recurrence.dayOfMonth ? `${prefix} ${recurrence.dayOfMonth}일` : prefix
      break
    }
    case 'yearly':
      base = interval === 1 ? '매년' : `${interval}년마다`
      break
  }
  if (typeof occurrence === 'number' && Number.isFinite(occurrence) && occurrence > 0) {
    const occLabel = recurrence.count ? `${occurrence}/${recurrence.count}회차` : `${occurrence}회차`
    return `${base} · ${occLabel}`
  }
  return base
}

export function formatRecurrenceEndHint(recurrence: TaskRecurrence | null | undefined): string {
  if (!recurrence) return ''
  const parts: string[] = []
  if (recurrence.count) parts.push(`총 ${recurrence.count}회`)
  if (recurrence.endDate) parts.push(`${kstDateKey(recurrence.endDate) || recurrence.endDate}까지`)
  return parts.join(' · ')
}

export function formatNextTaskNotice(nextTask: {
  dueDate?: string | null
  recurrenceOccurrence?: number | null
}): string {
  const due = kstDateKey(nextTask.dueDate)
  const occ =
    typeof nextTask.recurrenceOccurrence === 'number' && Number.isFinite(nextTask.recurrenceOccurrence) && nextTask.recurrenceOccurrence > 0
      ? `${nextTask.recurrenceOccurrence}회차`
      : ''
  if (due) {
    return occ
      ? `완료 처리되었습니다. 다음 회차(${due} · ${occ}) 할일이 생성되었습니다.`
      : `완료 처리되었습니다. 다음 회차(${due}) 할일이 생성되었습니다.`
  }
  return occ
    ? `완료 처리되었습니다. 다음 회차(${occ}) 할일이 생성되었습니다.`
    : '완료 처리되었습니다. 다음 회차 할일이 생성되었습니다.'
}
