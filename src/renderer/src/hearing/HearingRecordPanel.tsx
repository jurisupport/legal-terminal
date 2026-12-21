import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent
} from 'react'
import type { DictationSegment, JsHearing, JsTodo } from '../env'
import { MAX_SPEAKERS, validSpeakerLimit, type DictationProvider } from '../../../shared/dictation'
import { applySpeakerChecks, SpeakerReview } from './speakerReview'
import type { DictationBackup } from '../../../shared/dictationRecovery'
import { TodoDialog } from '../dashboard/TodoDetails'
import { setTodoDate } from '../../../shared/todoSummary'
import { isCommittedEnter, isImeComposing } from '../ime'
import { insertDictationText, isDictationShortcut } from './dictationText'
import { shouldKeepPendingRecord } from './loadPolicy'
import { extractSpeakerReferences } from './speakerReferenceAudio'
import { createSegmentedRecorder, type SegmentedRecorder } from './segmentedRecorder'

type SpeakerRole = 'court' | 'plaintiff' | 'defendant' | 'preparation' | 'other'
type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'
type JsSyncStatus = 'idle' | 'syncing' | 'synced' | 'error'
type LoadState = 'idle' | 'loading' | 'error'
type DictationState = 'idle' | 'starting' | 'recording' | 'stopping'

const DICTATION_MAX_MS = 80 * 60_000
const DICTATION_SEGMENT_SECONDS = 120

interface DictationClip {
  captureId?: string
  onSaved?: (ok: boolean) => void
  provider: DictationProvider
  audio: Uint8Array
  mimeType: string
  diarize: boolean
  speakerLimit?: number
  review?: SpeakerReview
  startedAt: number
  selection: DictationBackup['selection']
}

export interface HearingRecordCase {
  jsId?: string
  court?: string
  division?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  memo?: string
  title?: string
}

interface HearingSpeaker {
  id: string
  label: string
  role: SpeakerRole
  shortcut?: string
  detected?: boolean
}

interface HearingRequest {
  id: string
  text: string
  spoken: boolean
  spokenAt?: string
  result?: string
}

interface HearingEntry {
  id: string
  recoveryId?: string
  transcriptionFallback?: boolean | 'gemini-4-hydrogen'
  speakerId: string
  text: string
  createdAt: string
  important?: boolean
  speakerReview?: 'uncertain' | 'conflict'
  suggestedSpeakerId?: string
  speakerConfirmed?: boolean
  recording?: { provider?: DictationProvider; speakerLimit?: number; id: string; start: number; end: number; speakerKey?: string }
  participantSource?: 'context'
  dictation?: { status: 'transcribing' | 'error'; message: string; retryable?: boolean }
}

interface HearingResult {
  status?: string
  nextDate?: string
  courtOrder?: string
  opponentSubmission?: string
  nextActions?: string[]
}

interface HearingRecordTemplate {
  id: string
  label: string
  hint: string
  speakers: HearingSpeaker[]
}

interface HearingFollowupLink {
  action: string
  source: string
  todoId?: string
}

interface HearingRecordData {
  version: 1
  id: string
  case: HearingRecordCase
  hearing?: JsHearing
  speakers: HearingSpeaker[]
  activeSpeakerId: string
  requests: HearingRequest[]
  entries: HearingEntry[]
  memo?: string
  result: HearingResult
  createdAt: string
  updatedAt: string
  jsSync?: {
    syncedAt?: string
    todoId?: string
    followups?: HearingFollowupLink[]
  }
}

interface SavedRecordSummary {
  path: string
  title: string
  subtitle: string
  updatedAt: string
  synced: boolean
  data: HearingRecordData
}

const withSequentialShortcuts = (speakers: HearingSpeaker[]): HearingSpeaker[] =>
  speakers.map((speaker, index) => ({ ...speaker, shortcut: index < 9 ? String(index + 1) : undefined }))

export interface HearingRecordPanelProps {
  dictationProvider: DictationProvider
  draftsDir?: string
  initialCase?: HearingRecordCase
  initialHearing?: JsHearing
  initialPath?: string
  visible?: boolean
  onTasksChanged?: () => void
  onSavedPath?: (path: string, title: string) => void
  onOpenReport?: (path: string, title: string) => void
  onSummarizeReport?: (path: string, title: string) => void
}

const CIVIL_TRIAL_SPEAKERS: HearingSpeaker[] = withSequentialShortcuts([
  { id: 'court', label: '재판부', role: 'court' },
  { id: 'plaintiff', label: '원고', role: 'plaintiff' },
  { id: 'defendant', label: '피고', role: 'defendant' }
])

const CRIMINAL_TRIAL_SPEAKERS: HearingSpeaker[] = withSequentialShortcuts([
  { id: 'court', label: '재판부', role: 'court' },
  { id: 'counsel', label: '변호인', role: 'defendant' },
  { id: 'prosecutor', label: '검사', role: 'plaintiff' },
  { id: 'accused', label: '피고인', role: 'defendant' }
])

const DEFAULT_SPEAKERS = CIVIL_TRIAL_SPEAKERS

const RESULT_OPTIONS = ['변론종결', '속행', '추후지정', '선고기일', '조정회부']

const RECORD_TEMPLATES: HearingRecordTemplate[] = [
  {
    id: 'civil-trial',
    label: '민사/행정/가사',
    hint: '재판부/원고/피고',
    speakers: CIVIL_TRIAL_SPEAKERS
  },
  {
    id: 'criminal-trial',
    label: '형사',
    hint: '재판부/변호인/검사/피고인',
    speakers: CRIMINAL_TRIAL_SPEAKERS
  },
  {
    id: 'investigation',
    label: '조사',
    hint: '수사관/피의자/변호인/고소인/고소대리인',
    speakers: withSequentialShortcuts([
      { id: 'investigator', label: '수사관', role: 'court' },
      { id: 'suspect', label: '피의자', role: 'defendant' },
      { id: 'counsel', label: '변호인', role: 'preparation' },
      { id: 'complainant', label: '고소인', role: 'plaintiff' },
      { id: 'complainant-counsel', label: '고소대리인', role: 'preparation' }
    ])
  },
  {
    id: 'meeting',
    label: '조정·면담',
    hint: '직접 입력',
    speakers: []
  }
]

const newId = (prefix: string): string =>
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? `${prefix}-${crypto.randomUUID()}`
    : `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const pad2 = (value: number): string => String(value).padStart(2, '0')

function pathJoin(base: string, child: string): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return `${base.replace(/[\\/]+$/, '')}${sep}${child}`
}

function dateFromHearing(hearing?: JsHearing): Date {
  const d = hearing?.dateTime ? new Date(hearing.dateTime) : new Date()
  return Number.isNaN(d.getTime()) ? new Date() : d
}

function ymd(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function hm(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function safeFilePart(value?: string | null): string {
  const cleaned = (value ?? '')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '')
    .trim()
  return cleaned || 'hearing'
}

function hearingDateLabel(hearing?: JsHearing): string {
  const d = dateFromHearing(hearing)
  return `${ymd(d)} ${hm(d)}`
}

export function buildHearingRecordDir(draftsDir: string): string {
  return pathJoin(draftsDir, '.hearings')
}

export function buildHearingRecordPath(
  draftsDir: string,
  caseContext?: HearingRecordCase,
  hearing?: JsHearing
): string {
  const dir = buildHearingRecordDir(draftsDir)
  const date = ymd(dateFromHearing(hearing))
  const caseNo = safeFilePart(caseContext?.caseNumber || caseContext?.title)
  return pathJoin(dir, `${date}_${caseNo}.hearing.json`)
}

// 열기 시점의 날짜로 만든 경로에 기록이 없으면, 같은 사건의 가장 최근 기록을 이어서 연다.
// (기록 파일명이 날짜 기준이라 다음 날 열면 빈 기록이 새로 만들어지던 문제 방지)
export async function resolveHearingRecordPath(
  draftsDir: string,
  caseContext?: HearingRecordCase,
  hearing?: JsHearing
): Promise<string> {
  const preferred = buildHearingRecordPath(draftsDir, caseContext, hearing)
  // ponytail: 원격 최근 기록 탐색은 탭 생성을 SSH 왕복만큼 막는다. 필요하면 탭을 연 뒤 비동기로 탐색한다.
  if (draftsDir.startsWith('ssh://')) return preferred
  const stat = await window.lt.fs
    .stat(preferred)
    .catch(() => ({ ok: false as const, error: 'stat failed', missing: false }))
  if (stat.ok && !stat.isDir) return preferred
  try {
    const suffix = `_${safeFilePart(caseContext?.caseNumber || caseContext?.title)}.hearing.json`
    const entries = await window.lt.fs.list(buildHearingRecordDir(draftsDir))
    const latest = entries
      .filter((entry) => !entry.isDir && entry.name.endsWith(suffix))
      .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0) || b.name.localeCompare(a.name))[0]
    if (latest) return latest.path
  } catch {
    // 기록 폴더가 없거나 목록을 못 읽으면 새 기록 경로로 진행한다.
  }
  return preferred
}

function buildHearingReportPath(
  draftsDir: string | undefined,
  record: HearingRecordData,
  recordPath?: string
): string {
  if (recordPath?.endsWith('.hearing.json')) {
    return recordPath.replace(/\.hearing\.json$/, '.report.md')
  }
  if (!draftsDir) throw new Error('사건 폴더가 없어 보고서 경로를 만들 수 없습니다.')
  const dir = buildHearingRecordDir(draftsDir)
  const date = ymd(dateFromHearing(record.hearing))
  const caseNo = safeFilePart(record.case.caseNumber || record.case.title)
  return pathJoin(dir, `${date}_${caseNo}.report.md`)
}

export function buildHearingRecordTitle(
  caseContext?: HearingRecordCase,
  hearing?: JsHearing
): string {
  const caseLabel = [caseContext?.caseNumber, caseContext?.caseName].filter(Boolean).join(' ')
  return `기일기록 · ${caseLabel || caseContext?.title || hearingDateLabel(hearing)}`
}

function caseSubtitle(caseContext?: HearingRecordCase, hearing?: JsHearing): string {
  return [
    caseContext?.court,
    caseContext?.division,
    hearingDateLabel(hearing),
    hearing?.location
  ]
    .filter(Boolean)
    .join(' · ')
}

function resolveSpeakerPreset(speakers: HearingSpeaker[] = DEFAULT_SPEAKERS): HearingSpeaker[] {
  return withSequentialShortcuts(speakers)
}

function createInitialRecord(
  initialCase?: HearingRecordCase,
  initialHearing?: JsHearing
): HearingRecordData {
  const now = new Date().toISOString()
  const hearing = initialHearing ?? { type: 'hearing', dateTime: now }
  const speakers = resolveSpeakerPreset(RECORD_TEMPLATES[0]?.speakers)
  return {
    version: 1,
    id: newId('hearing'),
    case: initialCase ?? {},
    hearing,
    speakers,
    activeSpeakerId: speakers[0]?.id ?? '',
    requests: [],
    entries: [],
    result: { nextActions: [] },
    createdAt: now,
    updatedAt: now
  }
}

function normalizeSpeakerId(id: string | undefined): string {
  return id === 'delegate' ? 'preparation' : (id ?? '')
}

function normalizeSpeakerRole(role: string | undefined): SpeakerRole {
  if (role === 'court' || role === 'plaintiff' || role === 'defendant' || role === 'preparation') {
    return role
  }
  return 'other'
}

function normalizeSpeakers(value: unknown): HearingSpeaker[] {
  if (!Array.isArray(value)) return resolveSpeakerPreset(RECORD_TEMPLATES[0]?.speakers)
  const seenIds = new Set<string>()
  const speakers = value
    .filter((item): item is Partial<HearingSpeaker> => !!item && typeof item === 'object')
    .flatMap((speaker): HearingSpeaker[] => {
      const id = normalizeSpeakerId(speaker.id)
      if (!id || !speaker.label || seenIds.has(id)) return []
      seenIds.add(id)
      return [{ id, label: speaker.label, role: normalizeSpeakerRole(speaker.role), detected: speaker.detected === true }]
    })
  return withSequentialShortcuts(speakers)
}

function sanitizeRecord(
  value: unknown,
  initialCase?: HearingRecordCase,
  initialHearing?: JsHearing,
  pendingDictations: ReadonlySet<string> = new Set()
): HearingRecordData {
  const base = createInitialRecord(initialCase, initialHearing)
  if (!value || typeof value !== 'object') return base
  const raw = value as Partial<HearingRecordData>
  const caseContext = { ...base.case, ...(raw.case && typeof raw.case === 'object' ? raw.case : {}) }
  const speakers = normalizeSpeakers(raw.speakers)
  const rawActiveSpeakerId = normalizeSpeakerId(raw.activeSpeakerId)
  const activeSpeakerId = speakers.some((speaker) => speaker.id === rawActiveSpeakerId)
    ? rawActiveSpeakerId
    : speakers[0]?.id || 'court'
  return normalizeRecordedSpeakers({
    version: 1,
    id: typeof raw.id === 'string' ? raw.id : base.id,
    case: caseContext,
    hearing: raw.hearing ?? base.hearing,
    speakers,
    activeSpeakerId,
    requests: Array.isArray(raw.requests) ? raw.requests : [],
    entries: Array.isArray(raw.entries)
      ? raw.entries.map((entry) => ({
          ...entry,
          speakerId: normalizeSpeakerId(entry.speakerId),
          dictation:
            entry.dictation?.status === 'transcribing' && !pendingDictations.has(entry.id)
              ? { status: 'error', message: entry.recoveryId
                ? '전사가 중단되었습니다. 저장된 음성으로 재시도할 수 있습니다.'
                : '전사가 중단되었습니다. 다시 녹음하거나 메모를 입력하세요.' }
              : entry.dictation
        }))
      : [],
    result: raw.result && typeof raw.result === 'object' ? raw.result : base.result,
    ...(typeof raw.memo === 'string' ? { memo: raw.memo } : {}),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : base.createdAt,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    jsSync: raw.jsSync
  })
}

function recordHasContent(record: HearingRecordData): boolean {
  return (
    record.entries.length > 0 ||
    record.requests.length > 0 ||
    !!record.memo?.trim() ||
    !!record.result.status ||
    !!record.result.courtOrder ||
    !!record.result.opponentSubmission ||
    !!record.result.nextDate ||
    !!record.result.nextActions?.length
  )
}

function mergePersonalMemo(loaded?: string, pending?: string): string | undefined {
  if (pending === undefined) return loaded
  const loadedTrim = loaded?.trim() ?? ''
  const pendingTrim = pending.trim()
  if (!loadedTrim) return pending
  if (!pendingTrim) return loaded
  if (loadedTrim === pendingTrim || pendingTrim.includes(loadedTrim)) return pending
  if (loadedTrim.includes(pendingTrim)) return loaded
  return `${loaded!.trimEnd()}\n\n${pending.trimStart()}`
}

function dictationBackupCaseKey(record: HearingRecordData, draftsDir?: string, path?: string): string {
  if (record.case.jsId) return `case:${record.case.jsId}`
  const folder = path?.replace(/[\\/][^\\/]+$/, '').replace(/[\\/]\.hearings$/, '')
  return draftsDir || folder || record.id
}

function mergePendingRecord(
  loaded: HearingRecordData,
  pending: HearingRecordData,
  removedSpeakerIds: ReadonlySet<string> = new Set(),
  renamedSpeakerLabels: ReadonlyMap<string, string> = new Map()
): HearingRecordData {
  const pendingSpeakerIds = new Set(pending.speakers.map((speaker) => speaker.id))
  const loadedSpeakers = loaded.speakers.filter((speaker) =>
    !removedSpeakerIds.has(speaker.id) || pendingSpeakerIds.has(speaker.id))
  const speakerIds = new Set(loadedSpeakers.map((speaker) => speaker.id))
  const speakers = withSequentialShortcuts([
    ...loadedSpeakers.map((speaker) => renamedSpeakerLabels.has(speaker.id)
      ? { ...speaker, label: renamedSpeakerLabels.get(speaker.id)! } : speaker),
    ...pending.speakers.filter((speaker) => !speakerIds.has(speaker.id))
  ])
  const mergeById = <T extends { id: string },>(saved: T[], added: T[]): T[] => {
    const savedIds = new Set(saved.map((item) => item.id))
    return [...saved, ...added.filter((item) => !savedIds.has(item.id))]
  }
  const pendingEntries = new Map(pending.entries.map((entry) => [entry.id, entry]))
  const recordingEntries = new Map<string, HearingEntry[]>()
  for (const entry of pending.entries) {
    if (!entry.recording) continue
    const group = recordingEntries.get(entry.recording.id) ?? []
    group.push(entry)
    recordingEntries.set(entry.recording.id, group)
  }
  const mergedMemo = mergePersonalMemo(loaded.memo, pending.memo)
  return {
    ...loaded,
    case: { ...pending.case, ...loaded.case },
    speakers,
    activeSpeakerId: speakers.some((speaker) => speaker.id === pending.activeSpeakerId)
      ? pending.activeSpeakerId
      : loaded.activeSpeakerId,
    requests: mergeById(loaded.requests, pending.requests),
    // 파일을 읽는 동안 완료된 전사문을 이전 전사 상태로 덮어쓰지 않는다.
    entries: mergeById(loaded.entries.flatMap((entry) => entry.dictation
      ? recordingEntries.get(entry.id) ?? [pendingEntries.get(entry.id) ?? entry]
      : [pendingEntries.get(entry.id) ?? entry]), pending.entries),
    ...(mergedMemo !== undefined ? { memo: mergedMemo } : {}),
    result: {
      status: pending.result.status || loaded.result.status,
      nextDate: pending.result.nextDate || loaded.result.nextDate,
      courtOrder: pending.result.courtOrder || loaded.result.courtOrder,
      opponentSubmission:
        pending.result.opponentSubmission || loaded.result.opponentSubmission,
      nextActions: [
        ...new Set([...(loaded.result.nextActions ?? []), ...(pending.result.nextActions ?? [])])
      ]
    },
    updatedAt: new Date().toISOString(),
    jsSync: loaded.jsSync
  }
}

function selectSpeakerReferences(
  record: HearingRecordData,
  samples: ReadonlyMap<string, Uint8Array>,
  includePending = false,
  provider?: DictationProvider,
  speakerLimit?: number
) {
  const entries = new Map(record.entries.map((entry) => [entry.id, entry]))
  const speakers = new Map(record.speakers.map((speaker) => [speaker.id, speaker]))
  const capacity = provider === 'gemini' ? speakerLimit ?? 4 : Math.min(4, speakerLimit ?? 4)
  const candidates = [...samples].flatMap(([entryId, audio]) => {
    const entry = entries.get(entryId)
    if (!entry || entry.speakerReview || (provider && entry.recording?.provider !== provider)) return []
    const speaker = speakers.get(entry.speakerId)
    const pending = !speaker || entry.participantSource === 'context'
    if (pending && (!includePending || !entry.recording?.speakerKey)) return []
    return [{ entryId, audio, groupId: pending ? entry.recording!.speakerKey! : speaker!.id,
      participantId: !pending && !speaker!.detected ? speaker!.id : undefined,
      priority: pending ? 2 : speaker!.detected ? 1 : 0 }]
  // Map insertion order keeps each voice's first clean sample stable across later chunks.
  }).sort((a, b) => a.priority - b.priority)
  const seen = new Set<string>()
  return candidates.filter(({ groupId }) => {
    if (seen.has(groupId)) return false
    seen.add(groupId)
    return true
  }).slice(0, capacity).map(({ entryId, audio, participantId }, index) => ({ entryId, audio, participantId, name: `speaker_${index}` }))
}

function alphabeticSpeakerLabel(index: number): string {
  let label = ''
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    label = String.fromCharCode(65 + (value - 1) % 26) + label
  }
  return label
}

function normalizeRecordedSpeakers(record: HearingRecordData): HearingRecordData {
  const speakers = [...record.speakers]
  const existingIds = new Set(speakers.map((speaker) => speaker.id))
  const labels = new Set(speakers.map((speaker) => speaker.label))
  let index = 0
  const entries = record.entries.map((entry) => {
    const key = entry.recording?.speakerKey
    if (!key || (existingIds.has(entry.speakerId) && entry.participantSource !== 'context')) return entry
    // Older provisional participant guesses must not collapse distinct voices into one person.
    if (!existingIds.has(key)) {
      while (labels.has(alphabeticSpeakerLabel(index))) index++
      const label = alphabeticSpeakerLabel(index++)
      speakers.push({ id: key, label, role: 'other', detected: true })
      existingIds.add(key)
      labels.add(label)
    }
    return { ...entry, speakerId: key, participantSource: undefined }
  })
  return { ...record, speakers: withSequentialShortcuts(speakers), entries }
}

function speakerAssignmentGroups(record: HearingRecordData) {
  return record.speakers.filter((speaker) => speaker.detected)
}

function renameRecordSpeaker(current: HearingRecordData, speakerId: string, label: string): HearingRecordData {
  const trimmed = label.trim()
  if (!trimmed || !current.speakers.some((speaker) => speaker.id === speakerId)) return current
  return { ...current, speakers: current.speakers.map((speaker) =>
    speaker.id === speakerId ? { ...speaker, label: trimmed } : speaker) }
}

function applyDiarizedTranscript(
  current: HearingRecordData,
  entryId: string,
  startedAt: number,
  segments: DictationSegment[],
  references: { name: string; entryId: string }[],
  provider?: DictationProvider,
  speakerLimit?: number
): HearingRecordData {
  if (!current.entries.some((item) => item.id === entryId)) return current
  const detectedIds = [...new Set(segments.map((segment) => segment.speaker))]
  const existingIds = new Set(current.speakers.map((speaker) => speaker.id))
  const byEntry = new Map(current.entries.map(item => [item.id, item]))
  // A template roster (judge, parties, etc.) is not evidence that anyone spoke.
  // Count actual voice groups, including ones that had no clean two-second sample.
  const used = new Set<string>()
  if (speakerLimit) {
    for (const entry of current.entries) {
      if (entry.recording?.speakerLimit === speakerLimit && entry.recording.provider === provider &&
        existingIds.has(entry.speakerId)) used.add(entry.speakerId)
    }
  }
  const matches = new Map<string, string>()
  for (const reference of references) {
    const source = byEntry.get(reference.entryId)
    if (!source || source.speakerReview || source.participantSource === 'context' || !existingIds.has(source.speakerId)) continue
    if (speakerLimit && !used.has(source.speakerId) && used.size >= speakerLimit) continue
    matches.set(reference.name, source.speakerId)
    used.add(source.speakerId)
  }
  const speakerKeys = new Map<string, string>()
  for (const [index, id] of detectedIds.entries()) {
    if (id === 'unknown') continue
    const key = `${entryId}-speaker-${index}`
    if (!matches.has(id)) {
      if (speakerLimit && (used.size >= speakerLimit || references.some(ref => ref.name === id))) continue
      matches.set(id, key)
      used.add(key)
    }
    speakerKeys.set(id, key)
  }
  const entries: HearingEntry[] = segments.map((segment, index) => ({
    id: index === 0 ? entryId : `${entryId}-segment-${index}`,
    recoveryId: index === 0 ? byEntry.get(entryId)?.recoveryId : undefined,
    speakerId: matches.get(segment.speaker) ?? '',
    speakerReview: matches.has(segment.speaker) ? undefined : 'uncertain',
    text: segment.text,
    createdAt: new Date(startedAt + segment.start * 1000).toISOString(),
    recording: { provider, speakerLimit, id: entryId, start: segment.start, end: segment.end, speakerKey: speakerKeys.get(segment.speaker) }
  }))
  return normalizeRecordedSpeakers({
    ...current,
    activeSpeakerId: current.activeSpeakerId || entries.find(item => item.speakerId)?.speakerId || '',
    entries: current.entries.flatMap((item) => item.id === entryId ? entries : [item])
  })
}

function assignRecordSpeaker(current: HearingRecordData, sourceId: string, targetId: string): HearingRecordData {
  if (sourceId === targetId || !current.speakers.some((speaker) => speaker.id === targetId)) return current
  const existingIds = new Set(current.speakers.map((speaker) => speaker.id))
  const matches = (entry: HearingEntry): boolean => entry.speakerId === sourceId ||
    (entry.recording?.speakerKey === sourceId && (!existingIds.has(entry.speakerId) || entry.participantSource === 'context'))
  if (!current.speakers.some((speaker) => speaker.id === sourceId) && !current.entries.some(matches)) return current
  return {
    ...current,
    speakers: withSequentialShortcuts(current.speakers.filter((speaker) => speaker.id !== sourceId || !speaker.detected)),
    activeSpeakerId: current.activeSpeakerId === sourceId ? targetId : current.activeSpeakerId,
    entries: current.entries.map((entry) => matches(entry)
      ? { ...entry, speakerId: targetId, participantSource: undefined, speakerReview: undefined, suggestedSpeakerId: undefined, speakerConfirmed: true }
      : entry.suggestedSpeakerId === sourceId ? { ...entry, suggestedSpeakerId: targetId } : entry)
  }
}

function roleClass(role?: SpeakerRole): string {
  return role ? `speaker-${role}` : 'speaker-other'
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return hm(d)
}

function formatDuration(seconds: number): string {
  return `${pad2(Math.floor(seconds / 60))}:${pad2(seconds % 60)}`
}

function buildReport(record: HearingRecordData): string {
  const speakerMap = new Map(record.speakers.map((speaker) => [speaker.id, speaker]))
  const caseLine = [record.case.court, record.case.division, record.case.caseNumber, record.case.caseName]
    .filter(Boolean)
    .join(' · ')
  const parties = [
    record.case.client && `의뢰인: ${record.case.client}`,
    record.case.opponent && `상대방: ${record.case.opponent}`,
    !record.case.client && !record.case.opponent && record.case.partyNames
      ? `당사자: ${record.case.partyNames}`
      : undefined
  ]
    .filter(Boolean)
    .join('\n')
  const caseMemo = record.case.memo?.trim()
  const requests = record.requests.length
    ? record.requests
        .map((request) => {
          const mark = request.spoken ? '완료' : '미완료'
          return `- [${mark}] ${request.text}${request.result ? `\n  - 결과: ${request.result}` : ''}`
        })
        .join('\n')
    : '- 기록 없음'
  const entries = record.entries.length
    ? record.entries
        .map((entry) => {
          const speaker = speakerMap.get(entry.speakerId)
          const label = entry.speakerReview ? '화자 확인 필요' : speaker?.label ?? (entry.transcriptionFallback ? '화자 미구분' : entry.recording?.speakerKey ? '참여자 확인 필요' : '사전준비')
          return `- ${formatTime(entry.createdAt)} ${label}${entry.participantSource === 'context' ? ' [맥락 추정·확인 필요]' : ''}: ${entry.text}${entry.transcriptionFallback === 'gemini-4-hydrogen' ? ' [화자·시간 정보 확인 필요]' : entry.transcriptionFallback ? ' [대체 전사로 복구됨]' : ''}${entry.dictation ? ` [${entry.dictation.message}]` : ''}`
        })
        .join('\n')
    : '- 기록 없음'
  const nextActions = record.result.nextActions?.length
    ? record.result.nextActions.map((item) => `- ${item}`).join('\n')
    : '- 없음'
  const personalMemo = record.memo?.trim()

  return [
    '# 기일 결과 보고',
    '',
    '## 1. 사건',
    caseLine || record.case.title || '사건 정보 없음',
    parties,
    caseMemo ? `메모:\n${caseMemo}` : undefined,
    '',
    '## 2. 기일',
    `- 일시: ${hearingDateLabel(record.hearing)}`,
    record.hearing?.location ? `- 장소: ${record.hearing.location}` : undefined,
    record.hearing?.note ? `- 기일: ${record.hearing.note}` : undefined,
    '',
    '## 3. 당일 요청사항',
    requests,
    '',
    '## 4. 진행 메모',
    entries,
    ...(personalMemo ? ['', '## 5. 별도 메모', personalMemo] : []),
    '',
    personalMemo ? '## 6. 결과' : '## 5. 결과',
    record.result.status ? `- 결과: ${record.result.status}` : '- 결과: 미입력',
    record.result.nextDate ? `- 다음 일정: ${record.result.nextDate}` : undefined,
    record.result.courtOrder ? `- 재판부 지시: ${record.result.courtOrder}` : undefined,
    record.result.opponentSubmission
      ? `- 상대방 제출/주장: ${record.result.opponentSubmission}`
      : undefined,
    '',
    personalMemo ? '## 7. 후속 조치' : '## 6. 후속 조치',
    nextActions,
    ''
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n')
}

function HearingFollowupDialog({ recordId, caseId, action, link, saveLink, onClose, onTasksChanged }: {
  recordId: string
  caseId: string
  action: string
  link?: HearingFollowupLink
  saveLink: (link: HearingFollowupLink) => Promise<string>
  onClose: () => void
  onTasksChanged?: () => void
}): JSX.Element {
  const source = link?.source || `기일기록 후속 출처: ${JSON.stringify({ recordId, action })}`
  const [title, setTitle] = useState(action)
  const [due, setDue] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [matches, setMatches] = useState<JsTodo[] | null>(null)
  const [reviewed, setReviewed] = useState(false)
  const [attempted, setAttempted] = useState(!!link)
  const [opened, setOpened] = useState<JsTodo | null>(null)
  const [assignees, setAssignees] = useState<{ id: string; name: string }[]>([])
  const [assigneeId, setAssigneeId] = useState('')
  const alive = useRef(true)
  const saving = useRef(false)
  const knownId = useRef(link?.todoId)
  useEffect(() => {
    alive.current = true
    const invalidate = (): void => { alive.current = false; onClose() }
    window.addEventListener('lt-js-token-updated', invalidate)
    return () => { alive.current = false; window.removeEventListener('lt-js-token-updated', invalidate) }
  }, [onClose])

  const lookup = async (): Promise<JsTodo[]> => {
    const response = await window.lt.todo.list({ caseId, fields: 'full', includeClosed: true, enrichCaseDetails: false })
    if (!response.ok || !Array.isArray(response.todos)) throw new Error(response.error || '원 기록의 후속 할일 조회 실패')
    return response.todos.filter((todo) => todo.caseId === caseId && todo.notes?.split('\n').includes(source))
  }
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (saving.current || !alive.current) return
    saving.current = true; setBusy(true); setMessage('')
    try { await work() } catch (error) {
      if (alive.current) setMessage(error instanceof Error ? error.message : String(error))
    } finally { saving.current = false; if (alive.current) setBusy(false) }
  }
  const openTask = async (id: string): Promise<void> => {
    const response = await window.lt.todo.get(id)
    if (!alive.current) return
    if (!response.ok || !response.todo || response.todo.id !== id || response.todo.caseId !== caseId || !response.todo.notes?.split('\n').includes(source)) {
      throw new Error(response.error || '원 기록과 같은 사건의 할일인지 확인할 수 없습니다. 다시 조회하세요.')
    }
    knownId.current = id
    setOpened(response.todo)
    await saveLink({ action, source, todoId: id })
    if (alive.current) onTasksChanged?.()
  }
  const review = (): void => { void run(async () => {
    const rows = await lookup()
    if (!alive.current) return
    setMatches(rows); setReviewed(false)
    setMessage(rows.length ? '원 기록에서 만든 할일을 확인하고 열어 주세요.' : '같은 원 기록의 할일이 조회되지 않았습니다. 다른 화면의 생성 결과도 확인한 뒤 재시도하세요.')
  }) }
  useEffect(() => {
    if (link?.todoId) void run(() => openTask(link.todoId!))
    else if (link) review()
    // This dialog is keyed by record and action; a saved link must not restart its request.
  }, [])

  const create = (): void => { void run(async () => {
    if (knownId.current) { await openTask(knownId.current); return }
    if (!title.trim() || (attempted && (matches === null || !reviewed || matches.length))) return
    const dueDate = due ? setTodoDate(null, due) : undefined
    // Recheck the source immediately before every POST, including explicit retries.
    const existing = await lookup()
    if (!alive.current) return
    if (existing.length) { setMatches(existing); setAttempted(true); setReviewed(false); return }
    const path = await saveLink({ action, source })
    if (!alive.current) return
    setAttempted(true); setMatches(null); setReviewed(false)
    try {
      const response = await window.lt.todo.create({
        type: 'todo', status: 'pending', title: title.trim(), caseId, dueDate,
        ...(assigneeId ? { assigneeId } : {}),
        notes: `${source}\n원 기록: ${path}\n원 조치: ${action}\n기일기록 저장은 이 후속 업무의 완료를 뜻하지 않습니다.`,
        evidence: [{ kind: 'file', uri: path, label: '기일기록', status: 'candidate', reason: '할일 생성 출처 · 완료 근거 아님' }]
      })
      if (!alive.current) return
      if (!response.ok || !response.todo?.id) throw new Error(response.error || '생성 결과를 확인할 수 없습니다.')
      knownId.current = response.todo.id
      await openTask(response.todo.id)
    } catch (error) {
      if (!alive.current) return
      // A timeout may follow a committed write. Never assume it is safe to POST again.
      const rows = await lookup()
      if (!alive.current) return
      setMatches(rows); setReviewed(false)
      setMessage(`생성 결과 확인 필요: ${error instanceof Error ? error.message : String(error)}. 원 기록으로 다시 조회했습니다.`)
      onTasksChanged?.()
    }
  }) }

  return <TodoDialog title="기일 후속 할일" onClose={onClose}>
    <p>기일기록 저장과 별도로, 선택한 다음 조치를 열린 할일로 등록합니다.</p>
    {opened ? <section aria-label="연결된 할일"><strong>{opened.title}</strong><p>상태: {opened.status} · 담당: {opened.assigneeName || '미지정'} · 기한: {opened.dueDate || '미정'}</p><p>할일 ID: {opened.id}</p><p>{opened.notes}</p></section> : <fieldset disabled={busy}>
      <legend>등록할 항목 확인</legend>
      <label>할일 제목 <input value={title} maxLength={300} onChange={(event) => setTitle(event.target.value)} /></label>
      <label>기한 (선택) <input type="date" value={due} onChange={(event) => setDue(event.target.value)} /></label>
      {!due && <p>기한 미정으로 등록합니다. 기일 내용에서 날짜를 추정하지 않습니다.</p>}
      <label>담당자 <select value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)}><option value="">기본 담당자</option>{assignees.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
      <button className="todo-small" onClick={() => void run(async () => { const response = await window.lt.todo.assignees({ caseId }); if (!alive.current) return; if (!response.ok || !response.assignees) throw new Error(response.error || '담당 후보 조회 실패'); setAssignees(response.assignees) })}>담당 후보 조회</button>
      {attempted && <div><button className="todo-small" onClick={review}>원 기록으로 다시 조회</button>{matches?.map((todo) => <p key={todo.id}><button className="todo-small" onClick={() => void run(() => openTask(todo.id))}>{todo.title} · {todo.status} · 기존 할일 열기</button></p>)}{matches?.length === 0 && <label><input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} />조회 결과와 다른 화면을 확인했으며 다시 생성합니다.</label>}</div>}
      <button className="todo-primary" disabled={!title.trim() || (attempted && !knownId.current && (matches === null || !!matches.length || !reviewed))} onClick={create}>{knownId.current ? '기존 할일 열기' : attempted ? '확인 후 다시 생성' : '열린 할일 생성'}</button>
    </fieldset>}
    {busy && <p role="status">확인 중…</p>}{message && <p role="alert">{message}</p>}
  </TodoDialog>
}

export default function HearingRecordPanel({
  dictationProvider,
  draftsDir,
  initialCase,
  initialHearing,
  initialPath,
  visible = true,
  onSavedPath,
  onOpenReport,
  onSummarizeReport,
  onTasksChanged
}: HearingRecordPanelProps): JSX.Element {
  const [record, setRecord] = useState<HearingRecordData>(() =>
    createInitialRecord(initialCase, initialHearing)
  )
  const [recordPath, setRecordPath] = useState(initialPath)
  const [followupAction, setFollowupAction] = useState<{ recordId: string; caseId: string; action: string } | null>(null)
  const closeFollowup = useCallback(() => setFollowupAction(null), [])
  const [draft, setDraft] = useState('')
  const [requestDraft, setRequestDraft] = useState('')
  const [speakerFormOpen, setSpeakerFormOpen] = useState(false)
  const [speakerLabelDraft, setSpeakerLabelDraft] = useState('')
  const [speakerFormMessage, setSpeakerFormMessage] = useState('')
  const [readerOpen, setReaderOpen] = useState(false)
  const [savedRecords, setSavedRecords] = useState<SavedRecordSummary[] | null>(null)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [saveMessage, setSaveMessage] = useState(
    !draftsDir && !initialPath ? '사건 정보 불러오는 중 · 바로 입력 가능' : ''
  )
  const [lastSavedAt, setLastSavedAt] = useState('')
  const jsGeneration = useRef(0)
  const jsSyncBusy = useRef(false)
  useEffect(() => {
    const invalidate = (): void => { jsGeneration.current++; setJsStatus('idle'); setJsMessage('') }
    invalidate()
    window.addEventListener('lt-js-token-updated', invalidate)
    return () => { jsGeneration.current++; window.removeEventListener('lt-js-token-updated', invalidate) }
  }, [record.id, record.case.jsId])
  const [jsStatus, setJsStatus] = useState<JsSyncStatus>('idle')
  const [jsMessage, setJsMessage] = useState('')
  const [dictationState, setDictationState] = useState<DictationState>('idle')
  const [recordingProvider, setRecordingProvider] = useState(dictationProvider)
  const service = (dictationState === 'idle' ? dictationProvider : recordingProvider) === 'gemini' ? 'Google Gemini' : 'OpenAI'
  const [dictationSeconds, setDictationSeconds] = useState(0)
  const [dictationMessage, setDictationMessage] = useState('')
  const [audioStatus, setAudioStatus] = useState('')
  const autoAttemptedRef = useRef(new Set<string>())
  const [dictationBackups, setDictationBackups] = useState<DictationBackup[]>([])
  const [diarize, setDiarize] = useState(false)
  const [countMode, setCountMode] = useState<'auto' | '2' | '3' | 'custom'>('auto')
  const [customCount, setCustomCount] = useState('4')
  const speakerLimit = !diarize || countMode === 'auto' ? undefined : Number(countMode === 'custom' ? customCount : countMode)
  const [reviewEnabled, setReviewEnabled] = useState(true)
  const [reviewMessage, setReviewMessage] = useState('')
  const [onlyReview, setOnlyReview] = useState(false)
  const [memoOpen, setMemoOpen] = useState(false)
  const memoToggledByUserRef = useRef(false)
  const loadStateRef = useRef<LoadState>(initialPath ? 'loading' : 'idle')
  const [loadState, setLoadState] = useState<LoadState>(loadStateRef.current)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const personalMemoRef = useRef<HTMLTextAreaElement>(null)
  const latestEntryRef = useRef<HTMLDivElement>(null)
  const saveTimer = useRef<number | null>(null)
  const pendingSaveRef = useRef(Promise.resolve())
  const loadedPathRef = useRef<string | undefined>(undefined)
  const latestRecordRef = useRef(record)
  const latestDraftRef = useRef(draft)
  const hasContentRef = useRef(false)
  const lastSavedSourceStampRef = useRef('')
  const recorderRef = useRef<SegmentedRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const dictationTimerRef = useRef<number | null>(null)
  const dictationMaxTimerRef = useRef<number | null>(null)
  const dictationSignalTimerRef = useRef<number | null>(null)
  const heardAudioRef = useRef(false)
  const dictationStartingRef = useRef(false)
  const dictationStoppingRef = useRef(false)
  const recordingGenerationRef = useRef(0)
  const pendingDictationsRef = useRef(new Set<string>())
  const diarizationQueueRef = useRef(Promise.resolve())
  const reviewsRef = useRef(new Set<SpeakerReview>())
  const finishReviewRef = useRef<(() => void) | null>(null)
  // Tie short voice references to source entries so manual corrections follow them.
  const speakerReferencesRef = useRef(new Map<string, Uint8Array>())
  const retryDictationsRef = useRef(new Map<string, () => Promise<void>>())
  const deletedEntryIdsRef = useRef(new Set<string>())
  const removedSpeakerIdsRef = useRef(new Set<string>())
  const renamedSpeakerLabelsRef = useRef(new Map<string, string>())
  const dictationSelectionRef = useRef({ value: '', start: 0, end: 0, message: '전사 중...' })
  // onSavedPath는 부모가 인라인으로 넘겨 렌더마다 바뀌므로 ref로 받아
  // saveRecord/flushAutoSave의 useCallback 재생성(→ 렌더마다 저장 루프)을 막는다.
  const onSavedPathRef = useRef(onSavedPath)
  onSavedPathRef.current = onSavedPath

  const updateLoadState = useCallback((state: LoadState): void => {
    loadStateRef.current = state
    setLoadState(state)
  }, [])

  const speakers = record.speakers
  const assignmentGroups = speakerAssignmentGroups(record)
  const activeSpeaker =
    speakers.find((speaker) => speaker.id === record.activeSpeakerId) ?? speakers[0]
  const recordTitle = buildHearingRecordTitle(record.case, record.hearing)
  const backupCaseKey = dictationBackupCaseKey(record, draftsDir, recordPath ?? initialPath)
  const subtitle = caseSubtitle(record.case, record.hearing)
  const hasContent = recordHasContent(record)
  const dictationBusy = dictationState !== 'idle' || record.entries.some(
    (entry) => entry.dictation?.status === 'transcribing'
  )

  useEffect(() => {
    latestRecordRef.current = record
    const entryIds = new Set(record.entries.map((entry) => entry.id))
    for (const id of retryDictationsRef.current.keys()) {
      if (!entryIds.has(id)) retryDictationsRef.current.delete(id)
    }
    for (const id of speakerReferencesRef.current.keys()) {
      if (!entryIds.has(id)) speakerReferencesRef.current.delete(id)
    }
  }, [record])

  useEffect(() => {
    setAudioStatus('')
    memoToggledByUserRef.current = false
    setMemoOpen(diarize || !!latestRecordRef.current.memo?.trim())
    const limit = [...latestRecordRef.current.entries].reverse().find(item => item.recording)?.recording?.speakerLimit
    setCountMode(limit === 2 ? '2' : limit === 3 ? '3' : validSpeakerLimit(limit) ? 'custom' : 'auto')
    setCustomCount(String(validSpeakerLimit(limit) ? limit : 4))
    setOnlyReview(false)
    setReviewMessage('')
    return () => {
      finishReviewRef.current = null
      for (const review of reviewsRef.current) review.cancel()
      reviewsRef.current.clear()
    }
  }, [record.id])

  useEffect(() => {
    if (record.memo?.trim() && !memoToggledByUserRef.current) setMemoOpen(true)
  }, [record.memo])

  useEffect(() => {
    latestDraftRef.current = draft
  }, [draft])

  useEffect(() => {
    hasContentRef.current = hasContent
  }, [hasContent])

  const focusInput = useCallback((): void => {
    if (!visible) return
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }, [visible])

  const clearDictationTimers = useCallback((): void => {
    for (const timer of [
      dictationTimerRef.current,
      dictationMaxTimerRef.current,
      dictationSignalTimerRef.current
    ]) {
      if (timer !== null) window.clearInterval(timer)
    }
    dictationTimerRef.current = null
    dictationMaxTimerRef.current = null
    dictationSignalTimerRef.current = null
  }, [])

  const releaseDictationMedia = useCallback((): void => {
    clearDictationTimers()
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    const audioContext = audioContextRef.current
    audioContextRef.current = null
    if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => {})
  }, [clearDictationTimers])

  const touch = useCallback((updater: (current: HearingRecordData) => HearingRecordData): void => {
    setRecord((current) => {
      const next = { ...updater(current), updatedAt: new Date().toISOString() }
      latestRecordRef.current = next
      return next
    })
  }, [])

  const transcribeDictation = useCallback(
    async (session: DictationClip, recovered?: DictationBackup): Promise<void> => {
      const { audio, mimeType, selection } = session
      const currentRecord = recovered ? sanitizeRecord(JSON.parse(recovered.recordJson)) : latestRecordRef.current
      // Keep cancellation marks even if the user switches records while this request is queued.
      const deletedEntryIds = deletedEntryIdsRef.current
      const entry: HearingEntry = recovered ? currentRecord.entries.find((item) => item.id === recovered.id)! : {
        id: session.captureId ?? newId('entry'),
        speakerId: currentRecord.activeSpeakerId,
        text: session.diarize ? '' : selection.value,
        createdAt: new Date(session.startedAt).toISOString(),
        dictation: { status: 'transcribing', message: session.diarize ? '화자 구분하여 전사 중...' : selection.message }
      }
      if (!entry) throw new Error('복구할 전사 기록을 찾을 수 없습니다.')
      entry.recoveryId = entry.id
      if (!recovered) {
        touch((current) => ({ ...current, entries: [...current.entries, entry] }))
        window.requestAnimationFrame(() => latestEntryRef.current?.scrollIntoView({ block: 'nearest' }))
      }
      const request = async (): Promise<void> => {
        if (pendingDictationsRef.current.has(entry.id)) return
        pendingDictationsRef.current.add(entry.id)
        const previousDiarization = diarizationQueueRef.current
        let finishDiarization: (() => void) | undefined
        if (session.diarize) {
          const finished = new Promise<void>((resolve) => { finishDiarization = resolve })
          diarizationQueueRef.current = Promise.all([previousDiarization, finished]).then(() => undefined)
        }
        touch((current) => ({
          ...current,
          entries: current.entries.map((item) => item.id === entry.id
            ? { ...item, dictation: { status: 'transcribing', message: session.diarize ? '화자 구분하여 전사 중...' : selection.message } }
            : item)
        }))
        try {
          // React may not have committed the new row yet; only an explicit deletion cancels it.
          if (deletedEntryIds.has(entry.id)) return
          if (audio.byteLength === 0) throw new Error('녹음된 음성이 없습니다.')
          // Persist before the diarization queue too; waiting recordings must survive an app exit.
          await window.lt.dictation.backup(recovered ?? {
            autoRecover: !!session.captureId,
            id: entry.id,
            recordId: currentRecord.id,
            recordPath: recordPath ?? (draftsDir ? buildHearingRecordPath(draftsDir, currentRecord.case, currentRecord.hearing) : undefined),
            caseKey: dictationBackupCaseKey(currentRecord, draftsDir, recordPath ?? initialPath),
            recordJson: JSON.stringify({ ...currentRecord, entries: [...currentRecord.entries, entry] }),
            selection, startedAt: session.startedAt,
            input: { provider: session.provider, audio, mimeType, diarize: session.diarize, speakerLimit: session.speakerLimit }
          }).catch(error => {
            session.onSaved?.(false)
            throw error
          })
          session.onSaved?.(true)
          if (session.diarize) await previousDiarization
          if (deletedEntryIds.has(entry.id)) {
            await window.lt.dictation.removeBackup(entry.id)
            return
          }
          const speaker = currentRecord.speakers.find(
            (item) => item.id === currentRecord.activeSpeakerId
          )?.label
          const contextRecord = session.diarize ? latestRecordRef.current : currentRecord
          // Recovered speaker labels belong to the original request, not the latest voice samples.
          const references = session.diarize && !recovered
            ? selectSpeakerReferences(latestRecordRef.current, speakerReferencesRef.current, false, session.provider, session.speakerLimit)
            : []
          const result = await window.lt.dictation.transcribe({
            backupId: entry.id,
            provider: session.provider,
            speakerLimit: session.speakerLimit,
            audio,
            mimeType: mimeType || 'audio/webm',
            diarize: session.diarize,
            knownSpeakers: session.diarize && !recovered ? references : undefined,
            context: {
              court: contextRecord.case.court,
              caseNumber: contextRecord.case.caseNumber,
              caseName: contextRecord.case.caseName,
              client: contextRecord.case.client,
              opponent: contextRecord.case.opponent,
              partyNames: contextRecord.case.partyNames,
              speaker: session.diarize ? undefined : speaker
            }
          })
          let retryableError = false
          try {
            if (!result.ok) {
              retryableError = result.retryable === true
              throw new Error(result.error || '전사 결과가 없습니다.')
            }
            if (session.diarize && !result.fallback) {
              const segments = result.segments
              if (!segments?.length) throw new Error('화자별 전사 결과가 없습니다.')
              const samples = await extractSpeakerReferences(audio, segments,
                session.provider === 'gemini' ? session.speakerLimit ?? 4 : 4)
              session.review?.collect(entry.id, audio, segments)
              const originalRefs = recovered?.input.knownSpeakers?.flatMap(({ name, entryId }) =>
                entryId ? [{ name, entryId }] : []) ?? references
              // Install entries and samples together before releasing the next queued recording.
              await new Promise<void>((resolve) => {
                touch((current) => {
                  const next = applyDiarizedTranscript(current, entry.id, session.startedAt, segments, originalRefs, session.provider, session.speakerLimit)
                  const entryIds = new Set(next.entries.map((item) => item.id))
                  for (const sample of samples) {
                    const sampleEntryId = sample.segmentIndex === 0 ? entry.id : `${entry.id}-segment-${sample.segmentIndex}`
                    if (entryIds.has(sampleEntryId)) speakerReferencesRef.current.set(sampleEntryId, sample.audio)
                  }
                  // Keep pending samples for manual confirmation, without sending them as known voices.
                  speakerReferencesRef.current = new Map(selectSpeakerReferences(next, speakerReferencesRef.current, true, session.provider, session.speakerLimit)
                    .map((reference) => [reference.entryId, reference.audio]))
                  resolve()
                  return next
                })
              })
              retryDictationsRef.current.delete(entry.id)
              return
            }
            if (!result.text?.trim()) throw new Error('전사 결과가 없습니다.')
            const text = session.diarize ? result.text :
              insertDictationText(selection.value, result.text, selection.start, selection.end).value
            touch((current) => ({
              ...current,
              entries: current.entries.map((item) => item.id === entry.id
                ? { ...item, text, important: text.startsWith('*'), dictation: undefined,
                    speakerId: session.diarize ? '' : item.speakerId,
                    transcriptionFallback: result.fallback === 'gemini-4-hydrogen' ? result.fallback : !!result.fallback }
                : item)
            }))
            retryDictationsRef.current.delete(entry.id)
          } catch (innerError) {
            throw Object.assign(innerError instanceof Error ? innerError : new Error(String(innerError)), { retryable: retryableError })
          }
        } catch (error) {
          const retryable =
            (typeof error === 'object' && error !== null && (error as { retryable?: boolean }).retryable === true) ||
            (typeof navigator !== 'undefined' && navigator.onLine === false)
          const message = `전사 실패: ${error instanceof Error ? error.message : String(error)}`
          touch((current) => ({
            ...current,
            entries: current.entries.map((item) => item.id === entry.id
              ? { ...item, dictation: { status: 'error', message, ...(retryable ? { retryable: true } : {}) } }
              : item)
          }))
        } finally {
          pendingDictationsRef.current.delete(entry.id)
          finishDiarization?.()
        }
      }
      retryDictationsRef.current.set(entry.id, request)
      await request()
    },
    [draftsDir, initialPath, recordPath, touch]
  )

  const runReview = useCallback(async (review: SpeakerReview, recordId: string, limit?: number) => {
    const isCurrent = () => reviewsRef.current.has(review) && latestRecordRef.current.id === recordId
    try {
      // The recorder has emitted its last chunk. Wait for every queued transcript and sample.
      await diarizationQueueRef.current
      if (!isCurrent()) return
      setReviewMessage('녹음 전체의 화자를 대조하고 있습니다…')
      const references = selectSpeakerReferences(latestRecordRef.current, speakerReferencesRef.current, false, 'gemini', limit)
      const result = await review.finish(references, () => latestRecordRef.current.entries,
        input => window.lt.dictation.reviewSpeakers(input))
      if (!isCurrent() || result.cancelled) return
      if (result.checks.size) {
        touch(current => current.id !== recordId ? current : {
          ...current, entries: applySpeakerChecks(current.entries, result.checks)
        })
      }
      setReviewMessage(result.error
        ? `화자 검토 중단 · ${result.error} 전사 원문은 유지됩니다.`
        : result.compared ? `발언 ${result.compared}건 화자 대조 완료` : '대조할 발언이 없습니다.')
    } finally {
      review.cancel()
      reviewsRef.current.delete(review)
    }
  }, [touch])

  const finishRecordingReview = useCallback(() => {
    const finish = finishReviewRef.current
    finishReviewRef.current = null
    finish?.()
  }, [])

  const stopDictation = useCallback(
    async (message = '전사 중...'): Promise<void> => {
      const recorder = recorderRef.current
      if (!recorder || dictationStoppingRef.current) return
      dictationStoppingRef.current = true
      const value = latestDraftRef.current
      const input = inputRef.current
      dictationSelectionRef.current = {
        value,
        start: input?.selectionStart ?? value.length,
        end: input?.selectionEnd ?? value.length,
        message
      }
      setDictationState('stopping')
      clearDictationTimers()
      try {
        const audioContext = audioContextRef.current
        if (audioContext && audioContext.state === 'suspended') {
          await Promise.race([
            audioContext.resume().catch(() => {}),
            new Promise<void>((resolve) => window.setTimeout(resolve, 1000))
          ])
        }
        let stopTimer: number | undefined
        try {
          await Promise.race([
            recorder.stop(),
            new Promise<never>((_, reject) => {
              stopTimer = window.setTimeout(
                () => reject(new Error('녹음 종료가 지연되어 마이크를 해제했습니다.')),
                3000
              )
            })
          ])
        } finally {
          if (stopTimer !== undefined) window.clearTimeout(stopTimer)
        }
      } catch (error) {
        setDictationMessage(`녹음 종료 오류: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        if (recorderRef.current === recorder) {
          recorder.dispose()
          recorderRef.current = null
          finishRecordingReview()
          dictationStoppingRef.current = false
          releaseDictationMedia()
          setDictationState('idle')
          const active = document.activeElement
          const typingElsewhere =
            active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement
          if (!typingElsewhere) focusInput()
        }
      }
    },
    [clearDictationTimers, finishRecordingReview, focusInput, releaseDictationMedia]
  )

  const startDictation = useCallback(async (): Promise<void> => {
    if (dictationState !== 'idle' || recorderRef.current || dictationStartingRef.current) return
    if (speakerLimit !== undefined && !validSpeakerLimit(speakerLimit)) {
      setDictationMessage(`대화 인원은 1~${MAX_SPEAKERS}명 사이의 정수로 입력하세요.`)
      return
    }
    if (!diarize && !latestRecordRef.current.speakers.length) {
      setSpeakerFormOpen(true)
      setSpeakerFormMessage('대화자를 먼저 추가하세요.')
      return
    }
    dictationStartingRef.current = true
    dictationStoppingRef.current = false
    const generation = ++recordingGenerationRef.current
    setRecordingProvider(dictationProvider)
    setDictationState('starting')
    setAudioStatus('')
    setDictationMessage('마이크 권한 확인 중…')
    try {
      const keyStatus = await window.lt.dictation.keyStatus(dictationProvider)
      if (keyStatus !== 'ok') {
        throw new Error(
          keyStatus === 'missing'
            ? `설정 → 연동 · 음성에서 ${dictationProvider === 'gemini' ? 'Gemini' : 'OpenAI'} API 키를 먼저 저장하세요.`
            : keyStatus === 'unavailable'
              ? '이 환경에서는 API 키를 안전하게 저장할 수 없습니다.'
              : '저장된 음성인식 API 키를 불러올 수 없습니다. 설정에서 다시 저장하세요.'
        )
      }
      if (generation !== recordingGenerationRef.current) return
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined') {
        throw new Error('이 환경에서는 마이크 녹음을 지원하지 않습니다.')
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      })
      if (generation !== recordingGenerationRef.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      streamRef.current = stream
      const audioContext = new AudioContext({ sampleRate: 16_000 })
      audioContextRef.current = audioContext
      if (audioContext.state === 'suspended') await audioContext.resume()
      const analyser = audioContext.createAnalyser()
      analyser.fftSize = 256
      const source = audioContext.createMediaStreamSource(stream)
      source.connect(analyser)
      const levels = new Uint8Array(analyser.fftSize)
      const startedAt = Date.now()
      let warned = false
      heardAudioRef.current = false
      setDictationSeconds(0)
      setDictationMessage('')
      setReviewMessage('')
      const review = diarize && reviewEnabled && dictationProvider === 'gemini' ? new SpeakerReview() : undefined
      const recordId = latestRecordRef.current.id
      let captureId = newId('capture')
      let lastSaved = -1
      const reportSaved = (seconds: number, complete: boolean) => {
        if (generation !== recordingGenerationRef.current || seconds < lastSaved) return
        lastSaved = seconds
        setAudioStatus(complete ? '음성 저장 완료' : `로컬 저장 ${formatDuration(Math.floor(seconds))}까지`)
      }
      const recorder = await createSegmentedRecorder(audioContext, source, DICTATION_SEGMENT_SECONDS, (segment) => {
        const selection = segment.final && dictationStoppingRef.current ? dictationSelectionRef.current :
          { value: '', start: 0, end: 0, message: '2분 구간 자동 전사 중...' }
        if (segment.final && !diarize && latestDraftRef.current === selection.value) {
          latestDraftRef.current = ''
          setDraft('')
        }
        const id = captureId
        captureId = newId('capture')
        const end = segment.startSeconds + Math.max(0, segment.audio.length - 44) / (audioContext.sampleRate * 2)
        if (segment.final) setAudioStatus('마지막 구간 저장 중…')
        void transcribeDictation({ captureId: id, onSaved: ok => {
          if (ok) reportSaved(end, segment.final)
          else if (generation === recordingGenerationRef.current) setAudioStatus('음성 저장 실패 · 전사 재시도를 눌러 주세요.')
        },
          provider: dictationProvider, audio: segment.audio, mimeType: 'audio/wav', diarize, speakerLimit, review,
          startedAt: startedAt + segment.startSeconds * 1000, selection })
      }, (error) => {
        recorderRef.current?.dispose()
        recorderRef.current = null
        finishRecordingReview()
        dictationStoppingRef.current = false
        releaseDictationMedia()
        setDictationState('idle')
        setDictationMessage(`마이크 녹음 오류: ${error.message}`)
      }, ({ audio, offset, startSeconds }) => {
        const id = captureId
        const current = latestRecordRef.current
        const start = startedAt + startSeconds * 1000
        const entry: HearingEntry = {
          id, recoveryId: id, speakerId: current.activeSpeakerId, text: '',
          createdAt: new Date(start).toISOString(),
          dictation: { status: 'transcribing', message: '중단된 녹음 복구 중…' }
        }
        void window.lt.dictation.checkpoint({
          id, audio, offset,
          metadata: offset === 0 ? {
            id, recordId: current.id, startedAt: start,
            recordPath: recordPath ?? (draftsDir ? buildHearingRecordPath(draftsDir, current.case, current.hearing) : undefined),
            caseKey: dictationBackupCaseKey(current, draftsDir, recordPath ?? initialPath),
            recordJson: JSON.stringify({ ...current, entries: [...current.entries, entry] }),
            selection: { value: '', start: 0, end: 0, message: '중단된 녹음 복구 중…' },
            input: { provider: dictationProvider, mimeType: 'audio/wav', diarize, speakerLimit }
          } : undefined
        }).then(() => reportSaved(startSeconds + offset + 1, false)).catch(() => {
          if (generation === recordingGenerationRef.current && captureId === id) {
            setAudioStatus('로컬 임시 저장 실패 · 녹음을 정지하고 저장 상태를 확인하세요.')
          }
        })
      })
      if (generation !== recordingGenerationRef.current) {
        recorder.dispose()
        releaseDictationMedia()
        return
      }
      recorderRef.current = recorder
      if (review) {
        reviewsRef.current.add(review)
        finishReviewRef.current = () => { void runReview(review, recordId, speakerLimit) }
      }
      setDictationState('recording')
      if (diarize && !memoToggledByUserRef.current) setMemoOpen(true)
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => { void stopDictation('마이크 연결이 종료되어 전사 중...') }, { once: true })
      }

      dictationTimerRef.current = window.setInterval(
        () => setDictationSeconds(Math.floor((Date.now() - startedAt) / 1000)),
        1000
      )
      dictationSignalTimerRef.current = window.setInterval(() => {
        analyser.getByteTimeDomainData(levels)
        if (levels.some((value) => Math.abs(value - 128) > 5)) {
          heardAudioRef.current = true
          if (warned) setDictationMessage('')
          return
        }
        if (!warned && Date.now() - startedAt >= 5000 && !heardAudioRef.current) {
          warned = true
          setDictationMessage('마이크 소리가 감지되지 않습니다.')
        }
      }, 250)
      dictationMaxTimerRef.current = window.setTimeout(
        () => { void stopDictation('최대 녹음 시간에 도달해 전사 중...') },
        DICTATION_MAX_MS
      )
      if (stream.getAudioTracks().some((track) => track.readyState === 'ended')) {
        void stopDictation('마이크 연결이 종료되어 전사 중...')
      }
    } catch (error) {
      recorderRef.current?.dispose()
      finishRecordingReview()
      releaseDictationMedia()
      recorderRef.current = null
      setDictationState('idle')
      setDictationMessage(error instanceof Error ? error.message : String(error))
    } finally {
      dictationStartingRef.current = false
    }
  }, [diarize, dictationProvider, dictationState, finishRecordingReview, releaseDictationMedia, reviewEnabled,
    draftsDir, initialPath, recordPath, runReview, speakerLimit, stopDictation, transcribeDictation])

  useEffect(() => {
    const toggleDictation = (event: globalThis.KeyboardEvent): void => {
      if (!visible || !isDictationShortcut(event) || dictationState === 'starting' || dictationState === 'stopping') return
      event.preventDefault()
      dictationState === 'recording' ? void stopDictation() : void startDictation()
    }
    window.addEventListener('keydown', toggleDictation)
    return () => window.removeEventListener('keydown', toggleDictation)
  }, [dictationState, startDictation, stopDictation, visible])

  useEffect(
    () => () => {
      recordingGenerationRef.current += 1
      const recorder = recorderRef.current
      if (recorder) void stopDictation()
      else releaseDictationMedia()
    },
    [releaseDictationMedia]
  )

  useEffect(() => {
    let retryTimer: number | null = null
    const scheduleAutoRetry = (delayMs: number): void => {
      const hasRetryable = latestRecordRef.current.entries.some(
        (entry) => entry.dictation?.status === 'error' && entry.dictation.retryable
      )
      if (!hasRetryable) return
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      retryTimer = window.setTimeout(() => {
        retryTimer = null
        const ids = latestRecordRef.current.entries
          .filter((entry) => entry.dictation?.status === 'error' && entry.dictation.retryable)
          .map((entry) => entry.id)
        void (async () => {
          for (const id of ids) {
            if (deletedEntryIdsRef.current.has(id) || pendingDictationsRef.current.has(id)) continue
            const entry = latestRecordRef.current.entries.find((item) => item.id === id)
            if (!entry || entry.dictation?.status !== 'error' || !entry.dictation.retryable) continue
            const retry = retryDictationsRef.current.get(id)
            if (retry) await retry()
          }
        })()
      }, delayMs)
    }
    const handlePowerSuspend = (): void => {
      if (recorderRef.current && !dictationStoppingRef.current) {
        void stopDictation('절전으로 녹음을 마무리하고 전사 중...')
      }
    }
    const handlePowerResume = (): void => {
      // A missed suspend event must not leave the microphone recording after wake.
      if (recorderRef.current && !dictationStoppingRef.current) {
        void stopDictation('절전 직전까지의 음성을 전사 중...')
      }
      scheduleAutoRetry(2000)
    }
    const handleOnline = (): void => {
      scheduleAutoRetry(1500)
    }
    const offSuspend = window.lt.dictation.onPowerSuspend?.(handlePowerSuspend)
    const offResume = window.lt.dictation.onPowerResume?.(handlePowerResume)
    window.addEventListener('online', handleOnline)
    return () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer)
      offSuspend?.()
      offResume?.()
      window.removeEventListener('online', handleOnline)
    }
  }, [stopDictation])

  const ensureRecordDir = useCallback(async (): Promise<string> => {
    if (!draftsDir) throw new Error('사건 폴더가 없어 저장할 수 없습니다.')
    const dir = buildHearingRecordDir(draftsDir)
    const stat = await window.lt.fs.stat(dir).catch(() => ({ ok: false as const, error: 'stat failed', missing: false }))
    if (stat.ok && stat.isDir) return dir
    const made = await window.lt.fs.mkdir(draftsDir, '.hearings')
    if (made.ok && made.path) return made.path
    const retry = await window.lt.fs.stat(dir).catch(() => ({ ok: false as const, error: 'stat failed', missing: false }))
    if (retry.ok && retry.isDir) return dir
    throw new Error(made.error || '기일 기록 폴더를 만들 수 없습니다.')
  }, [draftsDir])

  const saveRecord = useCallback(
    async (targetRecord = latestRecordRef.current): Promise<string> => {
      // 늦게 끝난 이전 저장이 최신 수정·삭제 내용을 덮어쓰지 않도록 순서대로 저장한다.
      const previousSave = pendingSaveRef.current
      let finishSave!: () => void
      pendingSaveRef.current = new Promise<void>((resolve) => { finishSave = resolve })
      await previousSave
      setSaveStatus('saving')
      setSaveMessage('자동저장 중')
      try {
        if (loadStateRef.current !== 'idle') {
          throw new Error(
            loadStateRef.current === 'loading'
              ? '기록을 불러오는 중입니다. 잠시 후 다시 시도하세요.'
              : "기록을 불러오지 못해 저장을 차단했습니다. '다시 불러오기' 또는 '새 기록'을 사용하세요."
          )
        }
        let nextPath = recordPath
        if (!nextPath) {
          await ensureRecordDir()
          nextPath = buildHearingRecordPath(draftsDir as string, targetRecord.case, targetRecord.hearing)
        } else if (draftsDir) {
          await ensureRecordDir()
        }
        const payload: HearingRecordData = {
          ...targetRecord,
          updatedAt: new Date().toISOString()
        }
        const result = await window.lt.fs.writeText(nextPath, JSON.stringify(payload, null, 2))
        if (!result.ok) throw new Error(result.error || '저장 실패')
        lastSavedSourceStampRef.current = targetRecord.updatedAt
        setRecordPath(nextPath)
        setSaveStatus('saved')
        setSaveMessage('자동저장됨')
        setLastSavedAt(new Date().toISOString())
        onSavedPathRef.current?.(nextPath, buildHearingRecordTitle(payload.case, payload.hearing))
        const completed = targetRecord.entries.filter((entry) => entry.recoveryId && !entry.dictation)
          .map((entry) => entry.recoveryId!)
        // A successful API response is not durable until the hearing file has been saved.
        await Promise.all(completed.map((id) => window.lt.dictation.removeBackup(id).catch(() => {})))
        setDictationBackups((backups) => backups.filter((backup) => !completed.includes(backup.id)))
        return nextPath
      } catch (error) {
        setSaveStatus('error')
        setSaveMessage(error instanceof Error ? error.message : String(error))
        throw error
      } finally {
        finishSave()
      }
    },
    [draftsDir, ensureRecordDir, recordPath]
  )

  const loadFromPath = useCallback(
    async (path: string): Promise<void> => {
      const previousPath = loadedPathRef.current
      const keepPending = shouldKeepPendingRecord(previousPath, path)
      if (!keepPending) {
        deletedEntryIdsRef.current = new Set()
        removedSpeakerIdsRef.current.clear()
        renamedSpeakerLabelsRef.current.clear()
        speakerReferencesRef.current.clear()
      }
      loadedPathRef.current = path
      updateLoadState('loading')
      const stat = await window.lt.fs
        .stat(path)
        .catch(() => ({ ok: false as const, error: 'stat failed', missing: false }))
      if (loadedPathRef.current !== path) return
      if (!stat.ok) {
        // Only an explicit absence from fs:stat permits initializing a blank record.
        if (!stat.missing) {
          setRecordPath(path)
          updateLoadState('error')
          setSaveStatus('error')
          setSaveMessage(path.startsWith('ssh://')
            ? '원격 기록 확인 실패 · 재연결 후 다시 불러옵니다.'
            : '기록 확인 실패 · 경로와 접근 권한을 확인해 주세요.')
          return
        }
        // 파일이 아직 없다 → 새 기록으로 시작
        const pending = latestRecordRef.current
        const base = createInitialRecord(initialCase, initialHearing)
        const hasPending = keepPending && (recordHasContent(pending) || pending.memo !== undefined || deletedEntryIdsRef.current.size > 0 || renamedSpeakerLabelsRef.current.size > 0)
        const next = hasPending
          ? {
              ...pending,
              case: { ...pending.case, ...base.case },
              hearing: pending.hearing ?? base.hearing,
              updatedAt: new Date().toISOString()
            }
          : base
        loadedPathRef.current = path
        lastSavedSourceStampRef.current = ''
        latestRecordRef.current = next
        setRecord(next)
        setRecordPath(path)
        updateLoadState('idle')
        setSaveStatus('idle')
        setSaveMessage(
          hasPending ? '현장 입력 유지 · 자동저장 대기' : '새 기록 · 입력하면 자동저장'
        )
        setLastSavedAt('')
        return
      }
      try {
        const read = await window.lt.fs.readText(path)
        if (loadedPathRef.current !== path) return
        const parsed = JSON.parse(read.text) as unknown
        const loaded = sanitizeRecord(parsed, initialCase, initialHearing, pendingDictationsRef.current)
        for (const entry of loaded.entries) {
          if (entry.recoveryId && !entry.dictation) void window.lt.dictation.removeBackup(entry.recoveryId).catch(() => {})
        }
        loaded.entries = loaded.entries.filter((entry) => !deletedEntryIdsRef.current.has(entry.id))
        const pending = latestRecordRef.current
        const hasPending = keepPending && (recordHasContent(pending) || pending.memo !== undefined || deletedEntryIdsRef.current.size > 0 || renamedSpeakerLabelsRef.current.size > 0)
        const next = hasPending ? mergePendingRecord(loaded, pending, removedSpeakerIdsRef.current, renamedSpeakerLabelsRef.current) : loaded
        lastSavedSourceStampRef.current = hasPending ? '' : next.updatedAt
        latestRecordRef.current = next
        setRecord(next)
        setRecordPath(path)
        loadedPathRef.current = path
        updateLoadState('idle')
        setSaveStatus(hasPending ? 'idle' : 'saved')
        setSaveMessage(hasPending ? '기존 기록 + 현장 입력 · 자동저장 대기' : '불러옴')
        setLastSavedAt(hasPending ? '' : next.updatedAt)
        onSavedPathRef.current?.(path, buildHearingRecordTitle(next.case, next.hearing))
      } catch (error) {
        if (loadedPathRef.current !== path) return
        // 파일은 있는데 읽기/파싱에 실패 — 빈 기록으로 덮어쓰지 않도록 저장을 막는다.
        loadedPathRef.current = path
        setRecordPath(path)
        updateLoadState('error')
        setSaveStatus('error')
        setSaveMessage(
          `기록을 불러오지 못했습니다: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    },
    [initialCase, initialHearing, updateLoadState]
  )

  useEffect(() => {
    if (!initialPath || loadedPathRef.current === initialPath) return
    void loadFromPath(initialPath)
  }, [initialPath, loadFromPath])

  useEffect(() => {
    if (initialPath || loadedPathRef.current) return
    speakerReferencesRef.current.clear()
    removedSpeakerIdsRef.current.clear()
    renamedSpeakerLabelsRef.current.clear()
    setRecord(createInitialRecord(initialCase, initialHearing))
    setRecordPath(undefined)
  }, [initialCase, initialHearing, initialPath])

  useEffect(() => {
    if (!visible) return
    focusInput()
    window.requestAnimationFrame(() => latestEntryRef.current?.scrollIntoView({ block: 'nearest' }))
  }, [focusInput, visible])

  useEffect(() => {
    if (loadState !== 'idle') return
    if ((!hasContent && record.memo === undefined && deletedEntryIdsRef.current.size === 0 && renamedSpeakerLabelsRef.current.size === 0) || (!draftsDir && !recordPath)) return
    if (lastSavedSourceStampRef.current === record.updatedAt) return
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    setSaveStatus('idle')
    setSaveMessage('자동저장 대기')
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null
      void saveRecord(latestRecordRef.current).catch(() => {})
    }, 900)
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
    }
  }, [draftsDir, hasContent, loadState, record, recordPath, saveRecord])

  const flushAutoSave = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    if (loadStateRef.current !== 'idle') {
      // Switching records must not discard input waiting for a failed or slow read.
      return !recordHasContent(latestRecordRef.current) && latestRecordRef.current.memo === undefined &&
        deletedEntryIdsRef.current.size === 0 && renamedSpeakerLabelsRef.current.size === 0
    }
    if ((!hasContentRef.current && latestRecordRef.current.memo === undefined && deletedEntryIdsRef.current.size === 0 && renamedSpeakerLabelsRef.current.size === 0) || (!draftsDir && !recordPath)) return true
    // 변경 없으면 다시 쓰지 않는다 (렌더마다 flush가 호출되어도 무해하도록)
    try {
      if (lastSavedSourceStampRef.current !== latestRecordRef.current.updatedAt) {
        await saveRecord(latestRecordRef.current)
      }
      await pendingSaveRef.current
      return true
    } catch {
      return false
    }
  }, [draftsDir, recordPath, saveRecord])

  useEffect(() => {
    if (loadState !== 'idle') return
    let cancelled = false
    const refresh = () => void window.lt.dictation.backups({ caseKey: backupCaseKey }).then((backups) => {
      if (!cancelled) setDictationBackups(backups)
    }).catch(() => {
      if (!cancelled) setDictationMessage('저장된 음성을 불러오지 못했습니다. 기록을 다시 열어 주세요.')
    })
    refresh()
    window.addEventListener('online', refresh)
    return () => {
      cancelled = true
      window.removeEventListener('online', refresh)
    }
  }, [backupCaseKey, loadState, recordPath, record.id])

  const recoverDictation = async (backup: DictationBackup, automatic = false): Promise<void> => {
    if (pendingDictationsRef.current.has(backup.id)) return
    try {
      if (!latestRecordRef.current.entries.some((entry) => entry.id === backup.id)) {
        if (dictationBusy || (!automatic && !await flushAutoSave())) return
        const snapshot = sanitizeRecord(JSON.parse(backup.recordJson))
        const targetPath = backup.recordPath ?? (draftsDir
          ? buildHearingRecordPath(draftsDir, snapshot.case, snapshot.hearing) : undefined)
        if (targetPath && targetPath !== recordPath) {
          if (automatic) return
          await loadFromPath(targetPath)
          if (loadStateRef.current !== 'idle') return
        }
        if (latestRecordRef.current.entries.some((entry) =>
          (entry.id === backup.id || entry.recording?.id === backup.id) && !entry.dictation)) return
        const target = latestRecordRef.current
        if (target.id !== backup.recordId && (lastSavedSourceStampRef.current || recordHasContent(target))) {
          throw new Error('원본 기록과 현재 기록이 달라 음성을 보존했습니다.')
        }
        const entry = snapshot.entries.find((item) => item.id === backup.id)
        if (!entry) throw new Error('복구할 전사 기록을 찾을 수 없습니다.')
        touch((current) => {
          if (current.entries.some((item) => item.id === backup.id)) return current
          if (current.id !== backup.recordId && !recordHasContent(current)) return snapshot
          const entries = [...current.entries]
          const next = entries.findIndex(item => Date.parse(item.createdAt) > backup.startedAt)
          entries.splice(next < 0 ? entries.length : next, 0, entry)
          return {
            ...current,
            speakers: [...current.speakers, ...snapshot.speakers.filter((speaker) =>
              !current.speakers.some((item) => item.id === speaker.id))],
            entries
          }
        })
      }
      await transcribeDictation({ ...backup.input, provider: backup.input.provider ?? 'openai', diarize: backup.input.diarize === true,
        startedAt: backup.startedAt, selection: backup.selection }, backup)
    } catch (error) {
      setDictationMessage(`전사 복구 실패: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Recover one clip at a time, only into its own hearing. Older backups without
  // a matching failed row remain available through the explicit recovery button.
  useEffect(() => {
    if (loadState !== 'idle' || dictationBusy || !navigator.onLine) return
    const backup = dictationBackups.find(item => {
      if (item.caseKey !== backupCaseKey || autoAttemptedRef.current.has(item.id) ||
          deletedEntryIdsRef.current.has(item.id) || retryDictationsRef.current.has(item.id) ||
          pendingDictationsRef.current.has(item.id)) return false
      const entry = record.entries.find(e => e.id === item.id || e.recording?.id === item.id)
      if (entry) return item.recordId === record.id && entry.recoveryId === item.id && entry.dictation?.status === 'error'
      if (!item.autoRecover || !recordPath || item.recordPath !== recordPath) return false
      return item.recordId === record.id || (!hasContent && !lastSavedSourceStampRef.current && !record.memo)
    })
    if (!backup) return
    autoAttemptedRef.current.add(backup.id)
    void recoverDictation(backup, true)
  })

  useEffect(() => {
    if (!recordPath?.startsWith('ssh://') || saveStatus !== 'error') return
    const retry = () => {
      if (loadStateRef.current === 'error') void loadFromPath(recordPath)
      else if (loadStateRef.current === 'idle') void flushAutoSave()
    }
    const timer = window.setInterval(retry, 15_000)
    window.addEventListener('online', retry)
    const offResume = window.lt.dictation.onPowerResume?.(retry)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('online', retry)
      offResume?.()
    }
  }, [recordPath, saveStatus, loadState, flushAutoSave, loadFromPath])

  useEffect(() => {
    const flushWhenHidden = (): void => {
      if (document.visibilityState === 'hidden') flushAutoSave()
    }
    window.addEventListener('beforeunload', flushAutoSave)
    document.addEventListener('visibilitychange', flushWhenHidden)
    return () => {
      window.removeEventListener('beforeunload', flushAutoSave)
      document.removeEventListener('visibilitychange', flushWhenHidden)
      flushAutoSave()
    }
  }, [flushAutoSave])

  // 이어서 열린 이전 기록 대신 오늘 날짜의 새 기록을 시작한다.
  // 같은 날짜의 기록이 이미 있으면 덮어쓰지 않도록 -2, -3… 순번을 붙인다.
  const startNewRecord = useCallback(async (): Promise<void> => {
    if (!await flushAutoSave()) return
    const next = createInitialRecord(initialCase, initialHearing)
    let nextPath: string | undefined
    if (draftsDir) {
      const dir = buildHearingRecordDir(draftsDir)
      const date = ymd(dateFromHearing(next.hearing))
      const caseNo = safeFilePart(next.case.caseNumber || next.case.title)
      nextPath = pathJoin(dir, `${date}_${caseNo}.hearing.json`)
      for (let seq = 2; ; seq += 1) {
        const stat = await window.lt.fs
          .stat(nextPath)
          .catch(() => ({ ok: false as const, error: 'stat failed', missing: false }))
        if (!stat.ok && stat.missing) break
        if (!stat.ok || seq > 99) {
          setSaveStatus('error')
          setSaveMessage(stat.ok ? '새 기록에 사용할 빈 파일명이 없습니다.' : '새 기록 경로 확인 실패 · 기존 기록을 유지합니다.')
          return
        }
        nextPath = pathJoin(dir, `${date}-${seq}_${caseNo}.hearing.json`)
      }
    }
    deletedEntryIdsRef.current = new Set()
    removedSpeakerIdsRef.current.clear()
    renamedSpeakerLabelsRef.current.clear()
    speakerReferencesRef.current.clear()
    lastSavedSourceStampRef.current = ''
    if (nextPath) loadedPathRef.current = nextPath
    setRecord(next)
    setRecordPath(nextPath)
    updateLoadState('idle')
    setSaveStatus('idle')
    setSaveMessage('새 기록 · 입력하면 자동저장')
    setLastSavedAt('')
    setJsStatus('idle')
    setJsMessage('')
    if (nextPath) {
      onSavedPathRef.current?.(nextPath, buildHearingRecordTitle(next.case, next.hearing))
    }
    focusInput()
  }, [draftsDir, flushAutoSave, focusInput, initialCase, initialHearing, updateLoadState])

  const setActiveSpeaker = (speakerId: string): void => {
    touch((current) => ({ ...current, activeSpeakerId: speakerId }))
    focusInput()
  }

  const cycleSpeaker = (direction: 1 | -1): void => {
    if (speakers.length === 0) return
    const currentIndex = Math.max(0, speakers.findIndex((speaker) => speaker.id === record.activeSpeakerId))
    const nextIndex = (currentIndex + direction + speakers.length) % speakers.length
    setActiveSpeaker(speakers[nextIndex].id)
  }

  const speakerByShortcut = (shortcut: string): HearingSpeaker | undefined =>
    speakers.find((speaker) => speaker.shortcut === shortcut)

  const applyTemplate = (template: HearingRecordTemplate): void => {
    if (dictationState === 'idle') setCountMode(template.id === 'meeting' ? '2' : 'auto')
    const presetSpeakers = resolveSpeakerPreset(template.speakers)
    touch((current) => {
      const presetIds = new Set(presetSpeakers.map((speaker) => speaker.id))
      const usedIds = new Set(current.entries.map((entry) => entry.speakerId))
      const speakers = withSequentialShortcuts([
        ...presetSpeakers,
        ...current.speakers.filter((speaker) => usedIds.has(speaker.id) && !presetIds.has(speaker.id))
      ])
      return {
        ...current,
        speakers,
        activeSpeakerId: speakers[0]?.id ?? ''
      }
    })
    setSpeakerFormOpen(presetSpeakers.length === 0)
    setSpeakerFormMessage('')
    setSaveMessage(`${template.label} 템플릿 추가됨`)
    focusInput()
  }

  const addCustomSpeaker = (): void => {
    const label = speakerLabelDraft.trim()
    if (!label) {
      setSpeakerFormMessage('대화자명을 입력하세요.')
      return
    }
    const speaker: HearingSpeaker = { id: newId('speaker'), label, role: 'other' }
    touch((current) => ({
      ...current,
      speakers: withSequentialShortcuts([...current.speakers, speaker]),
      activeSpeakerId: speaker.id
    }))
    setSpeakerLabelDraft('')
    setSpeakerFormMessage('')
    focusInput()
  }

  const moveSpeaker = (speakerId: string, direction: 1 | -1): void => {
    touch((current) => {
      const index = current.speakers.findIndex((speaker) => speaker.id === speakerId)
      const nextIndex = index + direction
      if (index < 0 || nextIndex < 0 || nextIndex >= current.speakers.length) return current
      const speakers = [...current.speakers]
      const currentSpeaker = speakers[index]
      speakers[index] = speakers[nextIndex]
      speakers[nextIndex] = currentSpeaker
      return { ...current, speakers: withSequentialShortcuts(speakers) }
    })
    focusInput()
  }

  const removeSpeaker = (speakerId: string): void => {
    removedSpeakerIdsRef.current.add(speakerId)
    touch((current) => {
      const index = current.speakers.findIndex((speaker) => speaker.id === speakerId)
      if (index < 0) return current
      const speakers = withSequentialShortcuts(current.speakers.filter((speaker) => speaker.id !== speakerId))
      const hasActiveSpeaker = speakers.some((speaker) => speaker.id === current.activeSpeakerId)
      const activeSpeakerId =
        current.activeSpeakerId === speakerId || !hasActiveSpeaker
          ? speakers[index]?.id ?? speakers[index - 1]?.id ?? speakers[0]?.id ?? ''
          : current.activeSpeakerId
      return { ...current, speakers, activeSpeakerId }
    })
    focusInput()
  }

  const updateEntry = (entryId: string, patch: Partial<HearingEntry>): void => {
    touch((current) => ({
      ...current,
      entries: current.entries.map((entry) =>
        entry.id === entryId ? { ...entry, ...patch } : entry
      )
    }))
  }

  const confirmTurnSpeaker = (entry: HearingEntry, speakerId: string): void => {
    if (!speakers.some(speaker => speaker.id === speakerId)) return
    updateEntry(entry.id, {
      speakerId, speakerConfirmed: true, speakerReview: undefined, suggestedSpeakerId: undefined,
      participantSource: undefined, recording: entry.recording && { ...entry.recording, speakerKey: undefined }
    })
  }

  const removeEntry = (entryId: string): void => {
    deletedEntryIdsRef.current.add(entryId)
    const entry = latestRecordRef.current.entries.find((item) => item.id === entryId)
    const recoveryId = entry?.recoveryId
    const remainingSegment = entry?.recording && latestRecordRef.current.entries.find((item) =>
      item.id !== entryId && item.recording?.id === entry.recording?.id)
    if (recoveryId && !remainingSegment) {
      void window.lt.dictation.removeBackup(recoveryId).catch(() => {})
      setDictationBackups((backups) => backups.filter((backup) => backup.id !== recoveryId))
    }
    touch((current) => ({
      ...current,
      entries: current.entries.filter((entry) => entry.id !== entryId).map((item) =>
        recoveryId && item.id === remainingSegment?.id ? { ...item, recoveryId } : item)
    }))
  }

  const renameSpeaker = (speakerId: string, label: string): void => {
    const trimmed = label.trim()
    if (!trimmed || !latestRecordRef.current.speakers.some((speaker) => speaker.id === speakerId && speaker.label !== trimmed)) return
    renamedSpeakerLabelsRef.current.set(speakerId, trimmed)
    touch((current) => renameRecordSpeaker(current, speakerId, trimmed))
  }

  const assignDetectedSpeaker = (sourceId: string, targetId: string): void => {
    if (sourceId === targetId) return
    if (!latestRecordRef.current.speakers.some((speaker) => speaker.id === targetId)) return
    if (latestRecordRef.current.speakers.find((speaker) => speaker.id === sourceId)?.detected) {
      removedSpeakerIdsRef.current.add(sourceId)
    }
    touch((current) => assignRecordSpeaker(current, sourceId, targetId))
  }

  const addRequest = (text: string): void => {
    const trimmed = text.trim()
    if (!trimmed) return
    touch((current) => ({
      ...current,
      requests: [
        ...current.requests,
        { id: newId('request'), text: trimmed, spoken: false }
      ]
    }))
    setRequestDraft('')
    focusInput()
  }

  const updateRequest = (id: string, patch: Partial<HearingRequest>): void => {
    touch((current) => ({
      ...current,
      requests: current.requests.map((request) =>
        request.id === id ? { ...request, ...patch } : request
      )
    }))
  }

  const toggleRequestSpoken = (id: string): void => {
    const request = record.requests.find((item) => item.id === id)
    if (!request) return
    updateRequest(id, {
      spoken: !request.spoken,
      spokenAt: request.spoken ? undefined : new Date().toISOString()
    })
    focusInput()
  }

  const markNextRequestSpoken = (): void => {
    const next = record.requests.find((request) => !request.spoken)
    if (next) toggleRequestSpoken(next.id)
  }

  const setResultPatch = (patch: Partial<HearingResult>): void => {
    touch((current) => ({ ...current, result: { ...current.result, ...patch } }))
  }

  const addNextAction = (text: string): void => {
    const trimmed = text.trim()
    if (!trimmed) return
    touch((current) => ({
      ...current,
      result: {
        ...current.result,
        nextActions: [...(current.result.nextActions ?? []), trimmed]
      }
    }))
  }

  const removeNextAction = (index: number): void => {
    touch((current) => ({
      ...current,
      result: {
        ...current.result,
        nextActions: (current.result.nextActions ?? []).filter((_, i) => i !== index)
      }
    }))
  }

  const submitDraft = (): void => {
    const raw = draft.trim()
    if (!raw) return
    const escaped = raw.startsWith('\\')
    const body = escaped ? raw.slice(1).trimStart() : raw
    const requestCommand = escaped ? null : body.match(/^!\s*(.+)$/)
    if (requestCommand) {
      addRequest(requestCommand[1])
      setDraft('')
      return
    }
    const resultCommand = escaped ? null : body.match(/^#\s*(.+)$/)
    if (resultCommand) {
      setResultPatch({ status: resultCommand[1].trim() })
      setDraft('')
      focusInput()
      return
    }
    const todoCommand = escaped ? null : body.match(/^todo\s+(.+)$/i)
    if (todoCommand) {
      addNextAction(todoCommand[1])
      setDraft('')
      focusInput()
      return
    }

    const prefix = escaped ? null : body.match(/^([1-9])\s+([\s\S]+)$/)
    const prefixedSpeaker = prefix ? speakerByShortcut(prefix[1]) : undefined
    if (!prefixedSpeaker && !record.activeSpeakerId && speakers.length === 0) {
      setSpeakerFormOpen(true)
      setSpeakerFormMessage('대화자를 먼저 추가하세요.')
      return
    }
    const speakerId = prefixedSpeaker?.id ?? record.activeSpeakerId
    const text = (prefix && prefixedSpeaker ? prefix[2] : body).trim()
    if (!text) return
    const entry: HearingEntry = {
      id: newId('entry'),
      speakerId,
      text,
      createdAt: new Date().toISOString(),
      important: text.startsWith('*')
    }
    touch((current) => ({
      ...current,
      activeSpeakerId: speakerId,
      entries: [...current.entries, entry]
    }))
    window.requestAnimationFrame(() => latestEntryRef.current?.scrollIntoView({ block: 'nearest' }))
    setDraft('')
    focusInput()
  }

  const editLastEntry = (): void => {
    const last = record.entries[record.entries.length - 1]
    if (!last || last.dictation?.status === 'transcribing' || retryDictationsRef.current.has(last.id)) return
    touch((current) => ({
      ...current,
      activeSpeakerId: last.speakerId,
      entries: current.entries.slice(0, -1)
    }))
    setDraft(last.text)
    focusInput()
  }

  const handleDraftKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (isImeComposing(event)) return
    const currentDraft = event.currentTarget.value
    const shortcut = /^[1-9]$/.test(event.key) ? event.key : ''
    if ((event.ctrlKey || event.metaKey) && shortcut) {
      const speaker = speakerByShortcut(shortcut)
      if (speaker) {
        event.preventDefault()
        setActiveSpeaker(speaker.id)
      }
      return
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && shortcut && currentDraft.length === 0) {
      const speaker = speakerByShortcut(shortcut)
      if (speaker) {
        event.preventDefault()
        setActiveSpeaker(speaker.id)
      }
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      cycleSpeaker(event.shiftKey ? -1 : 1)
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      markNextRequestSpoken()
      return
    }
    if (event.key === 'ArrowUp' && currentDraft.length === 0) {
      event.preventDefault()
      editLastEntry()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submitDraft()
    }
  }

  const loadSavedRecords = useCallback(async (): Promise<void> => {
    if (!draftsDir) {
      setSavedRecords([])
      return
    }
    try {
      const dir = buildHearingRecordDir(draftsDir)
      const stat = await window.lt.fs.stat(dir)
      if (!stat.ok || !stat.isDir) {
        setSavedRecords([])
        return
      }
      const entries = await window.lt.fs.list(dir)
      const records = await Promise.all(
        entries
          .filter((entry) => !entry.isDir && entry.name.endsWith('.hearing.json'))
          .map(async (entry): Promise<SavedRecordSummary | null> => {
            try {
              const read = await window.lt.fs.readText(entry.path)
              const data = sanitizeRecord(JSON.parse(read.text))
              return {
                path: entry.path,
                title: buildHearingRecordTitle(data.case, data.hearing),
                subtitle: caseSubtitle(data.case, data.hearing),
                updatedAt: data.updatedAt,
                synced: !!data.jsSync?.syncedAt,
                data
              }
            } catch {
              return null
            }
          })
      )
      setSavedRecords(
        records
          .filter((item): item is SavedRecordSummary => !!item)
          .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      )
    } catch {
      setSavedRecords([])
    }
  }, [draftsDir])

  const toggleReader = (): void => {
    const next = !readerOpen
    setReaderOpen(next)
    if (next) void loadSavedRecords()
  }

  const writeReport = async (): Promise<{ path: string; title: string }> => {
    const path = await saveRecord()
    const reportPath = buildHearingReportPath(draftsDir, record, path)
    const result = await window.lt.fs.writeText(reportPath, buildReport(record))
    if (!result.ok) throw new Error(result.error || '보고서 저장 실패')
    return {
      path: reportPath,
      title: reportPath.split(/[\\/]/).pop() || '기일 결과 보고.md'
    }
  }

  const generateReport = async (): Promise<void> => {
    try {
      const report = await writeReport()
      onOpenReport?.(report.path, report.title)
      setSaveStatus('saved')
      setSaveMessage('보고서 생성됨')
    } catch (error) {
      setSaveStatus('error')
      setSaveMessage(error instanceof Error ? error.message : String(error))
    }
  }

  const summarizeReport = async (): Promise<void> => {
    try {
      const report = await writeReport()
      onOpenReport?.(report.path, report.title)
      onSummarizeReport?.(report.path, report.title)
      setSaveStatus('saved')
      setSaveMessage('Claude에 정리 요청함')
    } catch (error) {
      setSaveStatus('error')
      setSaveMessage(error instanceof Error ? error.message : String(error))
    }
  }

  const syncToJuriSupport = async (): Promise<void> => {
    if (jsSyncBusy.current) return
    jsSyncBusy.current = true
    const generation = jsGeneration.current
    const current = (): boolean => generation === jsGeneration.current && latestRecordRef.current.id === record.id && latestRecordRef.current.case.jsId === record.case.jsId
    setJsStatus('syncing')
    setJsMessage('JuriSupport 할일 생성 중')
    try {
      await saveRecord()
      if (!current()) return
      const title = [
        '[기일기록]',
        ymd(dateFromHearing(record.hearing)),
        record.case.caseNumber,
        record.case.caseName
      ]
        .filter(Boolean)
        .join(' ')
      const result = await window.lt.todo.create({
        title,
        status: 'completed',
        caseId: record.case.jsId,
        court: record.case.court,
        caseNumber: record.case.caseNumber,
        caseName: record.case.caseName,
        client: record.case.client,
        opponent: record.case.opponent,
        partyNames: record.case.partyNames,
        notes: buildReport(record)
      })
      if (!current()) return
      if (!result.ok) throw new Error(result.error || 'JuriSupport 반영 실패')
      const syncedAt = new Date().toISOString()
      touch((current) => ({
        ...current,
        jsSync: { ...current.jsSync, syncedAt, todoId: result.todo?.id }
      }))
      onTasksChanged?.()
      setJsStatus('synced')
      setJsMessage(result.todo?.id ? `JuriSupport 할일 #${result.todo.id} 생성됨` : 'JuriSupport 할일로 반영됨')
    } catch (error) {
      if (current()) { setJsStatus('error'); setJsMessage(error instanceof Error ? error.message : String(error)) }
    } finally { jsSyncBusy.current = false }
  }

  const saveFollowupLink = async (link: HearingFollowupLink): Promise<string> => {
    const current = latestRecordRef.current
    if (current.id !== record.id || current.case.jsId !== record.case.jsId) throw new Error('사건이 변경되었습니다. 다시 열어 주세요.')
    const next: HearingRecordData = {
      ...current, updatedAt: new Date().toISOString(),
      jsSync: { ...current.jsSync, followups: [...(current.jsSync?.followups ?? []).filter((item) => item.action !== link.action), link] }
    }
    latestRecordRef.current = next
    setRecord(next)
    return saveRecord(next)
  }

  const pendingReview = useMemo(() => record.entries.filter(entry => entry.speakerReview), [record.entries])
  const sortedEntries = onlyReview && pendingReview.length ? pendingReview : record.entries
  useEffect(() => {
    if (!pendingReview.length) setOnlyReview(false)
  }, [pendingReview.length])
  const orphanedBackups = dictationBackups.filter((backup) =>
    !record.entries.some((entry) => entry.id === backup.id || entry.recording?.id === backup.id) &&
    !deletedEntryIdsRef.current.has(backup.id))
  const caseMemo = record.case.memo?.trim()

  return (
    <div className="hearing-panel">
      {followupAction !== null && followupAction.recordId === record.id && followupAction.caseId === record.case.jsId && record.case.jsId && <HearingFollowupDialog
        key={`${record.id}:${record.case.jsId}:${followupAction.action}`} recordId={record.id} caseId={record.case.jsId}
        action={followupAction.action} link={record.jsSync?.followups?.find((item) => item.action === followupAction.action)}
        saveLink={saveFollowupLink} onClose={closeFollowup} onTasksChanged={onTasksChanged}
      />}
      <div className="hearing-head">
        <div className="hearing-head-main">
          <div className="hearing-title">{recordTitle}</div>
          <div className="hearing-subtitle">{subtitle || '사건 정보를 불러오면 기일 메타가 표시됩니다.'}</div>
        </div>
        <div className="hearing-actions">
          <button
            className="hearing-small-btn"
            title="오늘 날짜로 새 기일 기록 시작"
            disabled={dictationBusy}
            onClick={() => void startNewRecord()}
          >
            새 기록
          </button>
          <button className="hearing-small-btn" onClick={toggleReader}>
            읽기
          </button>
          <button className="hearing-small-btn" onClick={() => void saveRecord().catch(() => {})}>
            저장
          </button>
          <button className="hearing-primary-btn" onClick={() => void generateReport()}>
            보고서
          </button>
          <button
            className="hearing-small-btn"
            title="보고서를 저장한 뒤 Claude Agent에 정리 요청"
            onClick={() => void summarizeReport()}
          >
            Claude 정리
          </button>
          <button
            className="hearing-small-btn"
            title="기일기록 전문을 완료된 기록으로 저장합니다. 다음 조치는 별도로 등록하세요."
            disabled={jsStatus === 'syncing'}
            onClick={() => void syncToJuriSupport()}
          >
            기록 JS 반영
          </button>
        </div>
      </div>

      {(saveMessage || jsMessage || recordPath) && (
        <div className="hearing-status-row">
          <span className={`hearing-save-status st-${saveStatus}`}>{saveMessage || '대기'}</span>
          {loadState === 'error' && recordPath && (
            <button className="hearing-small-btn" onClick={() => void loadFromPath(recordPath)}>
              다시 불러오기
            </button>
          )}
          {lastSavedAt && <span>{formatTime(lastSavedAt)} 저장</span>}
          {recordPath && <span className="hearing-path">{recordPath}</span>}
          {jsMessage && <span className={`hearing-js-status st-${jsStatus}`}>{jsMessage}</span>}
        </div>
      )}

      {orphanedBackups.length > 0 && (
        <div className="hearing-status-row" role="status">
          <span>저장된 전사 음성 {orphanedBackups.length}개</span>
          {orphanedBackups.map((backup) => (
            <button key={backup.id} className="hearing-small-btn" disabled={dictationBusy}
              onClick={() => void recoverDictation(backup)}>
              {new Date(backup.startedAt).toLocaleString('ko-KR')} 음성 복구 ({backup.input.provider === 'gemini' ? 'Gemini' : 'OpenAI'})
            </button>
          ))}
        </div>
      )}

      {readerOpen && (
        <div className="hearing-reader">
          <div className="hearing-reader-head">
            <strong>저장된 기일 기록</strong>
            <button className="hearing-small-btn" onClick={() => void loadSavedRecords()}>
              새로고침
            </button>
          </div>
          {savedRecords === null ? (
            <p className="muted small">불러오는 중...</p>
          ) : savedRecords.length === 0 ? (
            <p className="muted small">저장된 기록이 없습니다.</p>
          ) : (
            <div className="hearing-reader-list">
              {savedRecords.map((item) => (
                <button
                  key={item.path}
                  className="hearing-reader-item"
                  disabled={dictationBusy}
                  onClick={async () => {
                    if (!await flushAutoSave()) return
                    await loadFromPath(item.path)
                    setReaderOpen(false)
                    focusInput()
                  }}
                >
                  <span>{item.title}</span>
                  <small>
                    {item.subtitle || item.path}
                    {item.synced ? ' · JS 반영됨' : ''}
                  </small>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="hearing-body">
        {caseMemo && (
          <section className="hearing-section hearing-case-memo">
            <div className="hearing-section-head">
              <span>사건 메모</span>
            </div>
            <div className="hearing-case-memo-text">{caseMemo}</div>
          </section>
        )}

        <section className="hearing-section">
          <div className="hearing-section-head">
            <span>템플릿</span>
            <small>대상</small>
          </div>
          <div className="hearing-template-list">
            {RECORD_TEMPLATES.map((template) => (
              <button
                key={template.id}
                className="hearing-template-btn"
                onClick={() => applyTemplate(template)}
              >
                <span>{template.label}</span>
                <small>{template.hint}</small>
              </button>
            ))}
          </div>
        </section>

        <section className="hearing-section">
          <div className="hearing-section-head">
            <span>오늘 요청할 사항</span>
            <small>Ctrl+Enter: 다음 항목 말함</small>
          </div>
          <div className="hearing-request-add">
            <input
              value={requestDraft}
              onChange={(event) => setRequestDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isCommittedEnter(event)) {
                  event.preventDefault()
                  addRequest(requestDraft)
                }
              }}
              placeholder="요청사항 입력"
            />
            <button className="hearing-small-btn" onClick={() => addRequest(requestDraft)}>
              추가
            </button>
          </div>
          {record.requests.length === 0 ? (
            <p className="muted small hearing-empty-line">요청사항을 추가하거나 입력창에서 ! 요청사항을 입력하세요.</p>
          ) : (
            <div className="hearing-request-list">
              {record.requests.map((request) => (
                <div key={request.id} className={`hearing-request ${request.spoken ? 'done' : ''}`}>
                  <button className="hearing-check" onClick={() => toggleRequestSpoken(request.id)}>
                    {request.spoken ? '✓' : ''}
                  </button>
                  <input
                    value={request.text}
                    onChange={(event) => updateRequest(request.id, { text: event.target.value })}
                  />
                  <input
                    value={request.result ?? ''}
                    onChange={(event) => updateRequest(request.id, { result: event.target.value })}
                    placeholder="결과"
                  />
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="hearing-section hearing-log-section">
          <div className="hearing-section-head">
            <span>진행 메모</span>
            {pendingReview.length > 0 && (
              <button type="button" className="hearing-small-btn" aria-pressed={onlyReview}
                onClick={() => setOnlyReview(!onlyReview)}>
                {onlyReview ? '전체 발언 보기' : `화자 확인 필요 ${pendingReview.length}건만 보기`}
              </button>
            )}
            <small>Enter 저장 · Tab 화자 전환 · ↑ 직전 수정</small>
          </div>
          {reviewMessage && <small role="status">{reviewMessage}</small>}
          {assignmentGroups.length > 0 && (
            <div className="hearing-detected-speakers">
              <small>화자 이름을 바꾸거나 참여자를 선택하면 같은 화자의 모든 발언에 적용됩니다.</small>
              {assignmentGroups.map((group) => (
                <label key={group.id}>
                  <input
                    key={group.label}
                    aria-label="화자 이름 수정"
                    title="이름을 바꾸면 같은 화자의 모든 발언에 적용됩니다."
                    defaultValue={group.label}
                    onBlur={(event) => {
                      const label = event.currentTarget.value.trim() || group.label
                      event.currentTarget.value = label
                      renameSpeaker(group.id, label)
                    }}
                    onKeyDown={(event) => {
                      if (isCommittedEnter(event)) { event.preventDefault(); event.currentTarget.blur() }
                    }}
                  />
                  <select
                    aria-label={`${group.label} 일괄 지정`}
                    value={group.id}
                    onChange={(event) => assignDetectedSpeaker(group.id, event.currentTarget.value)}
                  >
                    <option value={group.id}>참여자 선택·화자 합치기</option>
                    {speakers.filter((target) => target.id !== group.id).map((target) => (
                      <option key={target.id} value={target.id}>{target.label}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          )}
          <div className="hearing-log">
            {sortedEntries.length === 0 ? (
              <p className="muted small hearing-empty-line">화자 버튼 또는 숫자키를 누르고 바로 입력하세요.</p>
            ) : (
              sortedEntries.map((entry, index) => {
                const speaker = speakers.find((item) => item.id === entry.speakerId)
                const suggested = speakers.find(item => item.id === entry.suggestedSpeakerId)
                const singleTurn = entry.speakerReview || (entry.speakerConfirmed && !entry.recording?.speakerKey)
                const backup = dictationBackups.find((item) => item.id === entry.recoveryId)
                const canRetry = retryDictationsRef.current.has(entry.id) || !!backup
                return (
                  <div
                    key={entry.id}
                    ref={index === sortedEntries.length - 1 ? latestEntryRef : undefined}
                    className={`hearing-message ${roleClass(speaker?.role)}`}
                  >
                    <div className="hearing-message-meta">
                      <span>{formatTime(entry.createdAt)}</span>
                      {entry.recording && (
                        <span title="녹음 시작 후 발언 구간">
                          {formatDuration(Math.floor(entry.recording.start))}–{formatDuration(Math.floor(entry.recording.end))}
                        </span>
                      )}
                      <select
                        aria-label="발화자 수정"
                        value={speaker?.id ?? ''}
                        title={entry.recording && speaker && !singleTurn ? '같은 화자의 모든 발언에 적용됩니다.' : '이 발언의 화자를 변경합니다.'}
                        onChange={(event) => {
                          if (singleTurn) {
                            confirmTurnSpeaker(entry, event.currentTarget.value)
                          } else if (entry.recording && speaker) {
                            assignDetectedSpeaker(speaker.id, event.currentTarget.value)
                          } else {
                            updateEntry(entry.id, { speakerId: event.currentTarget.value, participantSource: undefined })
                          }
                        }}
                        disabled={speakers.length === 0}
                      >
                        {!speaker && <option value="">{entry.speakerReview ? '화자 확인 필요' : entry.transcriptionFallback ? '화자 미구분' : entry.recording?.speakerKey ? '참여자 확인 필요' : '사전준비'}</option>}
                        {speakers.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                      {entry.participantSource === 'context' && <span title="대화 내용으로 추정한 참여자입니다. 위 참여자 확인에서 확정할 수 있습니다.">맥락 추정·확인 필요</span>}
                      <button
                        type="button"
                        className="hearing-small-btn"
                        aria-label="진행 메모 삭제"
                        onClick={() => removeEntry(entry.id)}
                      >
                        삭제
                      </button>
                    </div>
                    <textarea
                      className="hearing-message-bubble"
                      aria-label="진행 메모 수정"
                      value={entry.text}
                      disabled={entry.dictation?.status === 'transcribing' ||
                        (entry.dictation?.status === 'error' && canRetry)}
                      onChange={(event) =>
                        updateEntry(entry.id, {
                          text: event.currentTarget.value,
                          important: event.currentTarget.value.startsWith('*')
                        })
                      }
                    />
                    {entry.speakerReview && (
                      <div className="hearing-speaker-review">
                        <span>화자 확인 필요 · 이 발언에만 적용</span>
                        {suggested && suggested.id !== speaker?.id && (
                          <button type="button" className="hearing-small-btn"
                            onClick={() => confirmTurnSpeaker(entry, suggested.id)}>
                            추천 화자 {suggested.label}로 지정
                          </button>
                        )}
                        {speaker && (
                          <button type="button" className="hearing-small-btn"
                            onClick={() => confirmTurnSpeaker(entry, speaker.id)}>현재 화자 유지</button>
                        )}
                        {!speakers.length && (
                          <button type="button" className="hearing-small-btn"
                            onClick={() => setSpeakerFormOpen(true)}>화자 추가</button>
                        )}
                      </div>
                    )}
                    {entry.transcriptionFallback && (
                      <div className="hearing-dictation-status" role="status">
                        {entry.transcriptionFallback === 'gemini-4-hydrogen'
                          ? '화자 또는 발언 시각을 확인할 수 없어 본문만 저장했습니다.'
                          : entry.speakerId ? '대체 전사로 복구됨' : '화자 구분 없이 대체 전사로 복구됨 · 화자를 확인하세요.'}
                      </div>
                    )}
                    {entry.dictation && (
                      <div className="hearing-dictation-status" role="status" aria-live="polite">
                        {entry.dictation.message}
                        {entry.dictation.status === 'error' && canRetry && (
                          <button
                            type="button"
                            className="hearing-small-btn"
                            title="저장된 음성으로 재시도합니다. 이미 완료된 전사는 결과를 복구합니다."
                            onClick={() => {
                              const retry = retryDictationsRef.current.get(entry.id)
                              if (retry) void retry()
                              else if (backup) void recoverDictation(backup)
                            }}
                          >
                            전사 재시도
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </section>

        <section className="hearing-section">
          <div className="hearing-section-head">
            <span>결과</span>
          </div>
          <div className="hearing-result-grid">
            <div className="hearing-result-options">
              {RESULT_OPTIONS.map((option) => (
                <button
                  key={option}
                  className={`hearing-result-chip ${record.result.status === option ? 'on' : ''}`}
                  onClick={() => setResultPatch({ status: option })}
                >
                  {option}
                </button>
              ))}
            </div>
            <input
              value={record.result.nextDate ?? ''}
              onChange={(event) => setResultPatch({ nextDate: event.target.value })}
              placeholder="다음 일정"
            />
            <textarea
              value={record.result.courtOrder ?? ''}
              onChange={(event) => setResultPatch({ courtOrder: event.target.value })}
              placeholder="재판부 지시"
            />
            <textarea
              value={record.result.opponentSubmission ?? ''}
              onChange={(event) => setResultPatch({ opponentSubmission: event.target.value })}
              placeholder="상대방 제출/주장"
            />
            <div className="hearing-next-actions">
              {(record.result.nextActions ?? []).map((action, index) => (
                <span key={`${action}-${index}`} className="hearing-next-action">
                  {action}
                  <button className="hearing-small-btn" disabled={!record.case.jsId || loadState !== 'idle'} onClick={() => setFollowupAction({ recordId: record.id, caseId: record.case.jsId!, action })}>
                    {record.jsSync?.followups?.some((item) => item.action === action && item.todoId) ? '기존 할일 열기' : '후속 할일 확인'}
                  </button>
                  <button aria-label={`${action} 삭제`} onClick={() => removeNextAction(index)}>×</button>
                </span>
              ))}
            </div>
          </div>
        </section>
      </div>

      <section className={`hearing-memo-dock ${memoOpen ? 'open' : 'collapsed'}`} aria-label="별도 메모">
        <div className="hearing-memo-dock-head">
          <button
            type="button"
            className="hearing-memo-dock-toggle"
            aria-expanded={memoOpen}
            onClick={() => {
              const next = !memoOpen
              memoToggledByUserRef.current = true
              setMemoOpen(next)
              if (next) window.requestAnimationFrame(() => personalMemoRef.current?.focus())
            }}
          >
            <span className="hearing-memo-dock-title">별도 메모</span>
            <small>
              {memoOpen
                ? '대화 전사와 분리되어 저장 · 보고서 포함'
                : record.memo?.trim()
                  ? '작성됨 · 클릭해서 펼치기'
                  : '대화 전사와 별도로 내 메모 작성'}
            </small>
          </button>
          <div className="hearing-memo-dock-actions">
            {memoOpen && (
              <button
                type="button"
                className="hearing-small-btn"
                title="현재 시각을 메모에 삽입"
                onClick={() => {
                  const stamp = `[${hm(new Date())}] `
                  const input = personalMemoRef.current
                  const currentValue = latestRecordRef.current.memo ?? ''
                  const start = input?.selectionStart ?? currentValue.length
                  const end = input?.selectionEnd ?? currentValue.length
                  const prefix = start > 0 && currentValue[start - 1] !== '\n' ? '\n' : ''
                  const inserted = `${prefix}${stamp}`
                  const nextValue = `${currentValue.slice(0, start)}${inserted}${currentValue.slice(end)}`
                  const nextCaret = start + inserted.length
                  touch((current) => ({ ...current, memo: nextValue }))
                  window.requestAnimationFrame(() => {
                    if (!personalMemoRef.current) return
                    personalMemoRef.current.focus()
                    personalMemoRef.current.setSelectionRange(nextCaret, nextCaret)
                  })
                }}
              >
                시각 삽입
              </button>
            )}
            <button
              type="button"
              className="hearing-small-btn"
              onClick={() => {
                const next = !memoOpen
                memoToggledByUserRef.current = true
                setMemoOpen(next)
                if (next) window.requestAnimationFrame(() => personalMemoRef.current?.focus())
              }}
            >
              {memoOpen ? '접기' : '열기'}
            </button>
          </div>
        </div>
        {memoOpen && (
          <textarea
            ref={personalMemoRef}
            className="hearing-personal-memo-input"
            aria-label="별도 메모"
            value={record.memo ?? ''}
            onChange={(event) => touch((current) => ({ ...current, memo: event.target.value }))}
            placeholder="대화 전사 내용과 섞이지 않는 나만의 메모를 자유롭게 입력하세요. (Enter 줄바꿈 · 자동저장)"
          />
        )}
      </section>

      <div className="hearing-composer">
        <div className="hearing-speaker-pick">
          <label className={`hearing-current-speaker ${roleClass(activeSpeaker?.role)}`}>
            <span className="sr-only">화자</span>
            <select
              value={record.activeSpeakerId}
              title="화자 선택"
              disabled={speakers.length === 0}
              onChange={(event) => setActiveSpeaker(event.target.value)}
            >
              {speakers.length === 0 ? (
                <option value="">대화자 없음</option>
              ) : (
                speakers.map((speaker) => (
                  <option key={speaker.id} value={speaker.id}>
                    {speaker.shortcut ? `${speaker.shortcut}. ` : ''}
                    {speaker.label}
                  </option>
                ))
              )}
            </select>
          </label>
          <button
            className="hearing-small-btn"
            title="대화자 추가"
            onClick={() => {
              setSpeakerFormOpen((open) => !open)
              setSpeakerFormMessage('')
            }}
          >
            추가
          </button>
        </div>
        <textarea
          ref={inputRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleDraftKeyDown}
          placeholder="메모 입력 · 숫자만 누르면 화자 전환 · \\1 처럼 시작하면 숫자도 그대로 입력"
        />
        <button
          className={`hearing-dictation-btn ${dictationState === 'recording' ? 'recording' : ''}`}
          type="button"
          title={
            dictationState === 'recording'
              ? '녹음을 끝내고 받아쓰기 (Ctrl/Cmd+Shift+D)'
              : diarize ? '연속 녹음 후 화자별로 저장 (Ctrl/Cmd+Shift+D)' : '마이크로 받아쓰기 (Ctrl/Cmd+Shift+D)'
          }
          aria-label={dictationState === 'recording' ? '녹음 정지' : '음성 받아쓰기'}
          aria-pressed={dictationState === 'recording'}
          disabled={dictationState === 'starting' || dictationState === 'stopping'}
          onClick={() =>
            dictationState === 'recording' ? void stopDictation() : void startDictation()
          }
        >
          {dictationState === 'recording'
            ? `... ${formatDuration(dictationSeconds)}`
            : dictationState === 'stopping' ? '정지 중…' : dictationState === 'starting'
              ? '...'
              : diarize ? '🎙 대화 전사' : '🎙 받아쓰기'}
        </button>
        <button
          className="hearing-primary-btn"
          onClick={submitDraft}
        >
          입력
        </button>
        <div className="hearing-dictation-note">
          <label className="hearing-dictation-mode">
            <input
              type="checkbox"
              checked={diarize}
              disabled={dictationState !== 'idle'}
              onChange={(event) => {
                const checked = event.currentTarget.checked
                setDiarize(checked)
                if (checked && !memoToggledByUserRef.current) setMemoOpen(true)
              }}
            />
            화자 자동 분리
          </label>
          {diarize && (
            <div className="hearing-voice-options">
              <label className="hearing-dictation-mode">
                대화 인원
                <select aria-label="대화 인원" value={countMode} disabled={dictationState !== 'idle'}
                  onChange={event => setCountMode(event.currentTarget.value as typeof countMode)}>
                  <option value="auto">자동</option>
                  <option value="2">2명</option>
                  <option value="3">3명</option>
                  <option value="custom">직접 입력</option>
                </select>
              </label>
              {countMode === 'custom' && (
                <label className="hearing-dictation-mode">
                  <input type="number" aria-label="대화 인원 직접 입력" value={customCount}
                    min={1} max={MAX_SPEAKERS} step={1} aria-invalid={!validSpeakerLimit(speakerLimit)}
                    disabled={dictationState !== 'idle'} onChange={event => setCustomCount(event.currentTarget.value)} />
                  명
                </label>
              )}
              {service === 'Google Gemini' && (
                <>
                  <label className="hearing-dictation-mode">
                    <input type="checkbox" checked={reviewEnabled} disabled={dictationState !== 'idle'}
                      onChange={event => setReviewEnabled(event.currentTarget.checked)} />
                    종료 후 화자 재검토
                  </label>
                  {reviewEnabled && <span>발언당 최대 2초와 비교용 음성을 Gemini에 재전송 · 추가 요금 발생 가능</span>}
                </>
              )}
            </div>
          )}
          <details className="hearing-info-popover">
            <summary>전사 안내</summary>
            <div className="hearing-info-body">
              {diarize
                ? `대화 인원은 자동으로 생성할 화자 수의 상한입니다. 불확실한 발언은 개별 확인하세요. 이 기록을 열어 둔 동안 최대 ${validSpeakerLimit(speakerLimit) ? (service === 'Google Gemini' ? speakerLimit : Math.min(4, speakerLimit)) : 4}명의 목소리를 참고합니다. · `
                : 'Ctrl/Cmd+Shift+D: 시작·정지 · '}
              1초마다 로컬 저장 · 2분마다 자동 전사 · 정지·절전 시 남은 구간 전사 · 중단된 녹음은 재시작 후 복구 · 최대 80분 · 음성과 화자 비교용 표본은 {service} API로 전송 · 관련 법령·고지 절차 확인
            </div>
          </details>
          {audioStatus && <span>{audioStatus}</span>}
          {dictationState === 'idle' && record.entries.some(entry => entry.recoveryId) && (
            <span>{record.entries.some(entry => entry.dictation?.status === 'transcribing') ? '전사 중'
              : record.entries.some(entry => entry.dictation?.status === 'error') ? '미완료 전사 있음' : '전사 완료'}</span>
          )}
          {dictationMessage && (
            <strong role="status" aria-live="polite">
              {dictationMessage}
            </strong>
          )}
        </div>
        {speakerFormOpen && (
          <div className="hearing-speaker-form">
            <input
              value={speakerLabelDraft}
              onChange={(event) => setSpeakerLabelDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isCommittedEnter(event)) {
                  event.preventDefault()
                  addCustomSpeaker()
                }
              }}
              placeholder="대화자명"
            />
            <button className="hearing-primary-btn" onClick={addCustomSpeaker}>
              추가
            </button>
            {speakerFormMessage && <small>{speakerFormMessage}</small>}
            {speakers.length > 0 && (
              <div className="hearing-speaker-list">
                {speakers.map((speaker, index) => (
                  <div key={speaker.id} className="hearing-speaker-row">
                    <input
                      key={speaker.label}
                      aria-label="대화자 이름 수정"
                      title="이름을 바꾸면 같은 화자의 모든 발언에 적용됩니다."
                      defaultValue={speaker.label}
                      onBlur={(event) => {
                        const label = event.currentTarget.value.trim() || speaker.label
                        event.currentTarget.value = label
                        renameSpeaker(speaker.id, label)
                      }}
                      onKeyDown={(event) => {
                        if (isCommittedEnter(event)) { event.preventDefault(); event.currentTarget.blur() }
                      }}
                    />
                    <button disabled={index === 0} onClick={() => moveSpeaker(speaker.id, -1)}>
                      ↑
                    </button>
                    <button
                      disabled={index === speakers.length - 1}
                      onClick={() => moveSpeaker(speaker.id, 1)}
                    >
                      ↓
                    </button>
                    <button onClick={() => removeSpeaker(speaker.id)}>×</button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
