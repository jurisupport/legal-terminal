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
  for (const match of text.matchAll(/\d{1,3}(?:,\d{3}){3,4}(?:원|달러)?[.,]?|\S{1,12}/gu)) {
    const from = match.index, to = from + match[0].length
    const last = words.at(-1)
    if (last && !/[\p{L}\p{N}\p{S}]/u.test(match[0]) && to - last.from <= 14) last.to = to
    else words.push({ from, to })
  }
  return words
}

// Count spoken syllables, e.g. 100,000,000원 → 일억 원, 제123조 → 제백이십삼조.
// Leave identifiers with leading zeros and long ungrouped digits digit-by-digit.
function spokenWeight(word: string): number {
  const expanded = word.replace(/\d{1,3}(?:,\d{3})+|\d+/g, (raw, offset: number) => {
    const digits = raw.replaceAll(',', '')
    if (/\d\.$/.test(word.slice(0, offset))) return '점' + digits
    if (digits.startsWith('0') || digits.length > 16 ||
        (digits.length > 7 && !raw.includes(',') && !/^원/.test(word.slice(offset + raw.length)))) return digits
    let spoken = ''
    for (let end = digits.length, unit = 0; end > 0; end -= 4, unit++) {
      const group = digits.slice(Math.max(0, end - 4), end)
      if (!Number(group)) continue
      for (let i = 0; i < group.length; i++) {
        if (group[i] === '0') continue
        const place = group.length - i - 1
        if (!place || group[i] !== '1') spoken += group[i]
        if (place) spoken += ' 십백천'[place]
      }
      if (unit) spoken += ' 만억조'[unit]
    }
    return spoken
  }).replaceAll('%', '퍼센트')
  let weight = 0
  for (const char of expanded) {
    if (/[a-z]/i.test(char)) weight += 0.45
    else if (/[\p{L}\p{N}\p{S}]/u.test(char)) weight++
  }
  return Math.max(weight, 0.4)
}

const framesPerSecond = 100
type Anchor = { word: number; frame: number }

// Pair sentence and clause boundaries with pauses in order. Either side can
// be skipped (e.g. a breath inside a sentence, or a comma read straight through).
function pauseAnchors(text: string, words: ReturnType<typeof speechWords>, weights: number[], voiced: number[]): Anchor[] {
  const breaks: { word: number; strength: number }[] = []
  for (let word = 1; word < words.length; word++) {
    const previous = text.slice(words[word - 1].from, words[word].from).trimEnd()
    const newline = text.slice(words[word - 1].to, words[word].from).includes('\n')
    const strong = newline || (/[.!?。！？][”’"')\]]*$/u.test(previous) && !/^\d+\.$/.test(previous))
    // Without punctuation, only allow a nearby pause to adjust a word boundary.
    if (words[word - 1].to < words[word].from) {
      breaks.push({ word, strength: strong ? 2 : /[,;:，、]$/u.test(previous) ? 1 : 0.15 })
    }
  }
  const pauses: { frame: number; duration: number }[] = []
  for (let frame = 1; frame < voiced.length; frame++) {
    const duration = voiced[frame] - voiced[frame - 1] - 1 / framesPerSecond
    if (duration >= 0.14) pauses.push({ frame, duration })
  }

  // Score in voiced time, where the duration of a silence cannot move a
  // later boundary. Prefer long pauses at sentence ends over nearby breaths.
  const scores = Array.from({ length: breaks.length + 1 }, () => new Float64Array(pauses.length + 1))
  for (let i = 1; i <= breaks.length; i++) {
    const { word, strength } = breaks[i - 1]
    const expected = weights[word] / weights[words.length] * voiced.length
    const maxShift = strength === 2 ? 2.4 : strength === 1 ? 1.1 : 0.22
    const margin = Math.min(maxShift * framesPerSecond, 0.24 * framesPerSecond + 0.4 * Math.min(expected, voiced.length - expected))
    for (let j = 1; j <= pauses.length; j++) {
      const { frame, duration } = pauses[j - 1]
      const confidence = Math.min(1, duration / (strength === 2 ? 0.36 : 0.22))
      const match = strength * (confidence - Math.abs(frame - expected) / margin)
      scores[i][j] = Math.max(scores[i - 1][j], scores[i][j - 1], scores[i - 1][j - 1] + match)
    }
  }
  const anchors: Anchor[] = [{ word: words.length, frame: voiced.length }]
  for (let i = breaks.length, j = pauses.length; i && j;) {
    if (scores[i][j] === scores[i - 1][j]) i--
    else if (scores[i][j] === scores[i][j - 1]) j--
    else anchors.push({ word: breaks[--i].word, frame: pauses[--j].frame })
  }
  anchors.push({ word: 0, frame: 0 })
  return anchors.reverse()
}

// Interpolate only between matching pauses. Store media seconds at 1× so
// speed changes, seeks and resumes can all use the same audio clock.
export function speechWordTimes(text: string, samples: Float32Array, sampleRate: number): number[] {
  const words = speechWords(text)
  if (!words.length) return []
  const weights = [0]
  for (const { from, to } of words) weights.push(weights[weights.length - 1] + spokenWeight(text.slice(from, to)))

  const frame = Math.max(1, Math.round(sampleRate / framesPerSecond))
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
  const anchors = pauseAnchors(text, words, weights, voiced)
  const times: number[] = []
  for (let i = 1; i < anchors.length; i++) {
    const start = anchors[i - 1], end = anchors[i]
    for (let word = start.word; word < end.word; word++) {
      const fraction = (weights[word] - weights[start.word]) / (weights[end.word] - weights[start.word])
      const index = start.frame + Math.floor(fraction * (end.frame - start.frame))
      times.push(voiced[index] ?? 0)
    }
  }
  return times
}

export function speechWordAt(times: number[], elapsed: number): number {
  let lo = 0, hi = times.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid] <= elapsed) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}
