export type TodoFilter = 'open' | 'today' | 'week' | 'overdue' | 'overdue30' | 'waiting' | 'high' | 'undated' | 'undated60' | 'stale30' | 'review'
export type TodoSortMode = 'due' | 'priority' | 'updated' | 'created'
export type TodoGroupMode = 'case' | 'timeline'
export type TodoTimelineBucket = 'overdue' | 'today' | 'week' | 'later' | 'undated'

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
