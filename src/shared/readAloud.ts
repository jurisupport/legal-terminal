export const voices = ['Kore', 'Charon', 'Sulafat', 'Puck'] as const
export type SpeechVoice = typeof voices[number]
export type SpeechRequest = { text: string; voice: SpeechVoice }
export type SpeechResult = { audio: ArrayBuffer } | { error: string }
export type SpeechApi = {
  synthesize: (input: SpeechRequest) => Promise<SpeechResult>
  chooseMp3: () => Promise<{ token?: string; error?: string }>
  saveMp3: (token: string, audio: ArrayBuffer) => Promise<{ name?: string; error?: string }>
  cancel: () => void
}

export const speechLimit = 480

// Start with a short passage. Prefer sentence boundaries, then spaces, then a Unicode-safe cut.
export function speechChunks(source: string): string[] {
  const text = source.replace(/\r\n?/g, '\n').trim()
  const chunks: string[] = []
  for (let start = 0; start < text.length;) {
    const limit = chunks.length ? speechLimit : 140
    let end = start + limit
    if (end < text.length) {
      const part = text.slice(start, end)
      let boundary = 0
      for (const match of part.matchAll(/\n+|[.!?。！？][”’"')\]]*(?=\s)/gu)) {
        boundary = match.index + match[0].length
      }
      if (boundary < limit / 3) boundary = part.lastIndexOf(' ')
      if (boundary >= limit / 3) end = start + boundary
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
    }
    const chunk = text.slice(start, end).trim()
    if (chunk) chunks.push(chunk)
    start = end
  }
  return chunks
}

// Map the document-wide slider to a passage. For ungenerated passages preserve
// the relative position when the real duration becomes available.
export function speechTimeline(chunks: string[], durations: (number | undefined)[]) {
  let seconds = 0, chars = 0
  chunks.forEach((text, i) => {
    const duration = durations[i]
    if (duration) {
      seconds += duration
      chars += text.length
    }
  })
  const perChar = chars ? seconds / chars : 0.2
  const starts: number[] = []
  let total = 0
  const lengths = chunks.map((text, i) => {
    starts.push(total)
    const length = durations[i] ?? text.length * perChar
    total += length
    return length
  })
  function locate(time: number) {
    const at = Math.max(0, Math.min(time, total))
    let index = 0
    while (index + 1 < starts.length && starts[index + 1] <= at) index++
    return { index, fraction: (at - starts[index]) / lengths[index] }
  }
  return { starts, lengths, total, locate, estimated: chunks.some((_, i) => !durations[i]) }
}
