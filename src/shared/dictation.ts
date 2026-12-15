export type DictationProvider = 'gemini' | 'openai'
export type DictationKeyStatus = 'ok' | 'missing' | 'locked' | 'unavailable'

export interface DictationContext {
  court?: string
  caseNumber?: string
  caseName?: string
  client?: string
  opponent?: string
  partyNames?: string
  speaker?: string
  participants?: { id: string; label: string }[]
  recentDialogue?: { speakerId: string; text: string }[]
}

export interface DictationTranscribeInput {
  provider?: DictationProvider
  backupId?: string
  audio: Uint8Array
  mimeType: string
  context?: DictationContext
  diarize?: boolean
  speakerLimit?: number
  knownSpeakers?: { entryId?: string; name: string; audio: Uint8Array; participantId?: string }[]
}

export interface DictationSegment {
  speaker: string
  text: string
  start: number
  end: number
  participantId?: string
  participantSource?: 'voice' | 'context'
}

export interface DictationTranscribeResult {
  ok: boolean
  text?: string
  corrected?: boolean
  segments?: DictationSegment[]
  error?: string
  fallback?: 'whisper-1' | 'gemini-4-hydrogen'
  retryable?: boolean
}

export const MAX_SPEAKERS = 12
export const REVIEW_BATCH_SIZE = 48

export function validSpeakerLimit(limit: unknown): limit is number {
  return typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= MAX_SPEAKERS
}

export interface SpeakerReviewInput {
  references: Uint8Array[]
  clips: Uint8Array[]
}

export type SpeakerReviewResult =
  | { ok: true; matches: (number | null)[] }
  | { ok: false; error: string }
