export const voices = ['Kore', 'Charon', 'Sulafat', 'Puck'] as const
export type SpeechVoice = typeof voices[number]
export type SpeechRequest = { text: string; voice: SpeechVoice }
export type SpeechResult = { audio: ArrayBuffer } | { error: string }
export type SpeechApi = {
  synthesize: (input: SpeechRequest) => Promise<SpeechResult>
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
