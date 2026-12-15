import { REVIEW_BATCH_SIZE, type DictationSegment, type SpeakerReviewInput, type SpeakerReviewResult } from '../../../shared/dictation.ts'

type Reference = { entryId: string; audio: Uint8Array }
type Turn = {
  id: string
  speakerId: string
  speakerConfirmed?: boolean
  speakerReview?: 'uncertain' | 'conflict'
  suggestedSpeakerId?: string
}
type Check = { original: string; referenceId?: string; suggested?: string }
export type SpeakerChecks = Map<string, Check>

// Only the centre of each turn is kept for comparison. Never retain a view of the full WAV.
function excerpt(audio: Uint8Array, start: number, end: number): Uint8Array | undefined {
  const first = Math.ceil(start * 16_000)
  const last = Math.floor(end * 16_000)
  const frames = Math.min(32_000, last - first)
  if (!Number.isSafeInteger(frames) || frames < 4000 || first < 0 || 44 + last * 2 > audio.length) return
  const offset = 44 + 2 * (first + Math.floor((last - first - frames) / 2))
  const pcm = audio.subarray(offset, offset + frames * 2)
  if (!pcm.some(byte => byte !== 0)) return
  const wav = new Uint8Array(44 + frames * 2)
  wav.set(audio.subarray(0, 44))
  wav.set(pcm, 44)
  const header = new DataView(wav.buffer)
  header.setUint32(4, wav.length - 8, true)
  header.setUint32(40, frames * 2, true)
  return wav
}

// A late review may flag a turn, but cannot overwrite text, timestamps, or a user's choice.
export function applySpeakerChecks<T extends Turn>(entries: T[], checks: SpeakerChecks): T[] {
  const byId = new Map(entries.map(item => [item.id, item]))
  return entries.map(entry => {
    const check = checks.get(entry.id)
    if (!check || entry.speakerConfirmed || entry.speakerId !== check.original) return entry
    if (check.referenceId && byId.get(check.referenceId)?.speakerId !== check.suggested) return entry
    if (check.suggested && check.suggested === entry.speakerId) return entry
    return {
      ...entry, speakerReview: check.suggested ? 'conflict' : 'uncertain',
      suggestedSpeakerId: check.suggested
    }
  })
}

// One instance per press of Record. All data is transient, even when a request fails.
export class SpeakerReview {
  private clips = new Map<string, Uint8Array | undefined>()
  private closed = false
  private cancelled = false

  collect(id: string, audio: Uint8Array, segments: DictationSegment[]): void {
    if (this.closed || audio.length < 44) return
    const header = new DataView(audio.buffer, audio.byteOffset, audio.byteLength)
    if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645 ||
      header.getUint16(20, true) !== 1 || header.getUint16(22, true) !== 1 ||
      header.getUint32(24, true) !== 16_000 || header.getUint16(34, true) !== 16 ||
      header.getUint32(40, true) !== audio.length - 44) return
    let previousEnd = 0
    segments.forEach((turn, index) => {
      // Avoid comparing a mixture of voices in overlapping intervals.
      const start = Math.max(turn.start, previousEnd)
      const end = Math.min(turn.end, segments[index + 1]?.start ?? turn.end)
      previousEnd = Math.max(previousEnd, turn.end)
      this.clips.set(index ? `${id}-segment-${index}` : id, excerpt(audio, start, end))
    })
  }

  cancel(): void {
    this.cancelled = this.closed = true
    this.clips.clear()
  }

  async finish(
    references: Reference[],
    current: () => readonly Turn[],
    compare: (input: SpeakerReviewInput) => Promise<SpeakerReviewResult>
  ) {
    this.closed = true
    const checks: SpeakerChecks = new Map()
    const ids = [...this.clips.keys()]
    let compared = 0
    let error = ''
    try {
      for (let i = 0; !this.cancelled && i < ids.length; i += REVIEW_BATCH_SIZE) {
        const byId = new Map(current().map(entry => [entry.id, entry]))
        const anchors = references.flatMap(ref => {
          const source = byId.get(ref.entryId)
          return source?.speakerId && !source.speakerReview ? [{ ...ref, speakerId: source.speakerId }] : []
        })
        const batch = ids.slice(i, i + REVIEW_BATCH_SIZE).flatMap(id => {
          const entry = byId.get(id)
          const audio = this.clips.get(id)
          this.clips.delete(id)
          if (!entry || entry.speakerConfirmed) return []
          if (!audio) {
            checks.set(id, { original: entry.speakerId })
            return []
          }
          return [{ id, original: entry.speakerId, audio }]
        })
        if (!batch.length) continue
        if (!anchors.length) {
          error = '비교할 단독 발언이 부족합니다.'
          break
        }
        const result = await compare({ references: anchors.map(ref => ref.audio), clips: batch.map(item => item.audio) })
        if (this.cancelled) break
        if (!result.ok) {
          error = result.error
          break
        }
        batch.forEach(({ id, original }, index) => {
          const match = result.matches[index]
          const anchor = match === null ? undefined : anchors[match]
          checks.set(id, { original, referenceId: anchor?.entryId, suggested: anchor?.speakerId })
        })
        compared += batch.length
      }
    } catch {
      error = '화자 검토를 완료하지 못했습니다.'
    } finally {
      this.clips.clear()
    }
    return { checks, compared, error, cancelled: this.cancelled }
  }
}
