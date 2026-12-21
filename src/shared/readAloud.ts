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

// Keep short Korean words together with their punctuation. Bound unspaced
// runs so the highlight can still move through OCR text and long numbers.
export function speechWords(text: string): { from: number; to: number }[] {
  const words: { from: number; to: number }[] = []
  for (const match of text.matchAll(/\S{1,12}/gu)) {
    const from = match.index, to = from + match[0].length
    const last = words.at(-1)
    if (last && !/[\p{L}\p{N}\p{S}]/u.test(match[0]) && to - last.from <= 14) last.to = to
    else words.push({ from, to })
  }
  return words
}

// The WAV has no word timestamps. Distribute syllable weights over voiced
// 20 ms frames, excluding pauses and padding. All times are media seconds.
export function speechWordTimes(text: string, samples: Float32Array, sampleRate: number): number[] {
  const frame = Math.max(1, Math.round(sampleRate / 50))
  const energy: number[] = []
  let peak = 0
  for (let i = 0; i < samples.length; i += frame) {
    let sum = 0
    const end = Math.min(i + frame, samples.length)
    for (let j = i; j < end; j++) sum += samples[j] * samples[j]
    energy.push(sum)
    peak = Math.max(peak, sum)
  }
  const voiced: number[] = []
  energy.forEach((value, i) => {
    if (value >= peak * 0.001) voiced.push(i * frame / sampleRate)
  })
  let total = 0
  const starts = speechWords(text).map(({ from, to }) => {
    const start = total
    let weight = 0
    for (const char of text.slice(from, to)) {
      if (/[a-z]/i.test(char)) weight += 0.45
      else if (/[\p{L}\p{N}\p{S}]/u.test(char)) weight++
    }
    total += Math.max(weight, 0.4)
    return start
  })
  return starts.map(start => voiced[Math.floor(start / total * voiced.length)] ?? 0)
}
