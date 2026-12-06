import type { TaskRecurrence, TaskRecurrenceFrequency } from '../env'
import {
  WEEKDAY_KO,
  addDaysKst,
  formatRecurrenceEndHint,
  formatTaskRecurrence,
  kstDateKey,
  kstDayOfMonth,
  kstDayOfWeek
} from '../../../shared/todoSummary'

const FREQUENCY_UNIT: Record<TaskRecurrenceFrequency, string> = {
  daily: '일마다',
  weekly: '주마다',
  monthly: '개월마다',
  yearly: '년마다'
}

export function RecurrenceBadge({
  recurrence,
  occurrence
}: {
  recurrence?: TaskRecurrence | null
  occurrence?: number | null
}): JSX.Element | null {
  const label = formatTaskRecurrence(recurrence, occurrence)
  if (!label) return null
  const endHint = formatRecurrenceEndHint(recurrence)
  return (
    <span
      className="todo-recurrence-badge"
      title={endHint ? `반복: ${label} (${endHint})` : `반복: ${label}`}
    >
      ↻ {label}
    </span>
  )
}

export default function RecurrenceEditor({
  value,
  onChange,
  dueDate,
  disabled = false,
  compact = false
}: {
  value: TaskRecurrence | null
  onChange: (next: TaskRecurrence | null) => void
  dueDate?: string | null
  disabled?: boolean
  compact?: boolean
}): JSX.Element {
  const baseDate = kstDateKey(dueDate) || addDaysKst(0)
  const defaultDow = kstDayOfWeek(baseDate) ?? 1
  const defaultDom = kstDayOfMonth(baseDate) ?? 1

  const endMode: 'never' | 'count' | 'endDate' =
    value?.count ? 'count' : value?.endDate ? 'endDate' : 'never'

  const setFrequency = (raw: string): void => {
    if (!raw) {
      onChange(null)
      return
    }
    const frequency = raw as TaskRecurrenceFrequency
    const next: TaskRecurrence = {
      frequency,
      interval: value?.interval && value.interval >= 1 ? value.interval : 1,
      ...(value?.count ? { count: value.count } : {}),
      ...(value?.endDate ? { endDate: value.endDate } : {})
    }
    if (frequency === 'weekly') {
      next.daysOfWeek = value?.daysOfWeek?.length ? value.daysOfWeek : [defaultDow]
    }
    if (frequency === 'monthly') {
      next.dayOfMonth = value?.dayOfMonth ?? defaultDom
    }
    onChange(next)
  }

  const update = (patch: Partial<TaskRecurrence>): void => {
    if (!value) return
    onChange({ ...value, ...patch })
  }

  const toggleDay = (day: number): void => {
    if (!value || value.frequency !== 'weekly') return
    const current = value.daysOfWeek ?? []
    const exists = current.includes(day)
    const next = exists ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b)
    const copy: TaskRecurrence = { ...value }
    if (next.length > 0) copy.daysOfWeek = next
    else delete copy.daysOfWeek
    onChange(copy)
  }

  const setEndMode = (mode: 'never' | 'count' | 'endDate'): void => {
    if (!value) return
    const copy: TaskRecurrence = { ...value }
    delete copy.count
    delete copy.endDate
    if (mode === 'count') copy.count = value.count ?? 5
    if (mode === 'endDate') copy.endDate = kstDateKey(value.endDate) || addDaysKst(30, baseDate)
    onChange(copy)
  }

  const summary = value ? formatTaskRecurrence(value) : ''
  const endHint = value ? formatRecurrenceEndHint(value) : ''

  return (
    <div className={`todo-recurrence-editor${compact ? ' compact' : ''}`}>
      <label>
        반복
        <select
          aria-label="반복 주기"
          value={value?.frequency ?? ''}
          disabled={disabled}
          onChange={(e) => setFrequency(e.target.value)}
        >
          <option value="">반복 안 함</option>
          <option value="daily">매일</option>
          <option value="weekly">매주</option>
          <option value="monthly">매월</option>
          <option value="yearly">매년</option>
        </select>
      </label>

      {value && (
        <div className="todo-recurrence-options">
          <label className="todo-recurrence-interval">
            간격
            <input
              type="number"
              aria-label="반복 간격"
              min={1}
              max={366}
              value={value.interval ?? 1}
              disabled={disabled}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10)
                if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 366) {
                  update({ interval: parsed })
                }
              }}
            />
            <span>{FREQUENCY_UNIT[value.frequency]}</span>
          </label>

          {value.frequency === 'monthly' && (
            <span className="todo-recurrence-presets" role="group" aria-label="월간 간격 빠른 선택">
              {[
                [1, '매월'],
                [3, '분기'],
                [6, '반기']
              ].map(([iv, label]) => (
                <button
                  key={iv}
                  type="button"
                  className={`todo-chip${(value.interval ?? 1) === iv ? ' active' : ''}`}
                  disabled={disabled}
                  onClick={() => update({ interval: iv as number })}
                >
                  {label}
                </button>
              ))}
            </span>
          )}

          {value.frequency === 'weekly' && (
            <span className="todo-recurrence-weekdays" role="group" aria-label="반복 요일">
              {WEEKDAY_KO.map((label, idx) => {
                const active = (value.daysOfWeek ?? []).includes(idx)
                return (
                  <button
                    key={label}
                    type="button"
                    className={`todo-chip${active ? ' active' : ''}`}
                    aria-pressed={active}
                    disabled={disabled}
                    onClick={() => toggleDay(idx)}
                  >
                    {label}
                  </button>
                )
              })}
            </span>
          )}

          {value.frequency === 'monthly' && (
            <label className="todo-recurrence-dom">
              일자
              <input
                type="number"
                aria-label="반복 일자"
                min={1}
                max={31}
                value={value.dayOfMonth ?? defaultDom}
                disabled={disabled}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10)
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 31) {
                    update({ dayOfMonth: parsed })
                  }
                }}
              />
              <span>일</span>
            </label>
          )}

          <label>
            종료
            <select
              aria-label="반복 종료 조건"
              value={endMode}
              disabled={disabled}
              onChange={(e) => setEndMode(e.target.value as 'never' | 'count' | 'endDate')}
            >
              <option value="never">계속 반복</option>
              <option value="count">횟수 제한</option>
              <option value="endDate">종료일</option>
            </select>
          </label>

          {endMode === 'count' && (
            <label className="todo-recurrence-count">
              총
              <input
                type="number"
                aria-label="총 반복 횟수"
                min={1}
                max={1000}
                value={value.count ?? 5}
                disabled={disabled}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10)
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 1000) {
                    update({ count: parsed })
                  }
                }}
              />
              <span>회</span>
            </label>
          )}

          {endMode === 'endDate' && (
            <label>
              종료일
              <input
                type="date"
                aria-label="반복 종료일"
                value={kstDateKey(value.endDate) || ''}
                disabled={disabled}
                onChange={(e) => update({ endDate: e.target.value || null })}
              />
            </label>
          )}

          {summary && (
            <span className="muted small todo-recurrence-preview">
              {summary}{endHint ? ` · ${endHint}` : ''}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
