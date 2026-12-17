import type { DictationTranscribeInput } from './dictation'

export interface DictationBackup {
  autoRecover?: boolean
  id: string
  recordId: string
  recordPath?: string
  caseKey: string
  recordJson: string
  selection: { value: string; start: number; end: number; message: string }
  startedAt: number
  input: DictationTranscribeInput
}

export interface DictationBackupQuery {
  caseKey: string
}

export interface DictationCheckpoint {
  id: string
  offset: number
  audio: Uint8Array
  // The first second carries the record snapshot. Subsequent writes contain only the new second.
  metadata?: Omit<DictationBackup, 'input'> & { input: Omit<DictationTranscribeInput, 'audio'> }
}
