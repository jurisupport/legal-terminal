import { speechLimit, voices, type SpeechRequest, type SpeechResult } from '../shared/readAloud.ts'

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions'

export async function synthesizeSpeech(
  input: SpeechRequest, key: string | undefined, signal: AbortSignal
): Promise<SpeechResult> {
  if (!key) return { error: '설정 → 연동 · 음성에서 Gemini API 키를 확인해 주세요.' }
  if (typeof input?.text !== 'string' || !input.text.trim() || input.text.length > speechLimit || !voices.includes(input.voice)) {
    return { error: '읽을 내용이나 목소리를 확인해 주세요.' }
  }
  const timeout = AbortSignal.timeout(90_000)
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      signal: AbortSignal.any([signal, timeout]),
      body: JSON.stringify({
        model: 'gemini-3.8-flash-tts',
        store: false,
        input: [{ type: 'user_input', content: [{
          type: 'text', text: input.text,
          annotations: [{ type: 'speech_metadata', style: 'Calm, clear, natural narration at a steady pace.' }]
        }] }],
        response_format: { type: 'audio', mime_type: 'audio/wav' },
        generation_config: { speech_config: [{ voice: input.voice }] }
      })
    })
    // Never include the service's error body (which can echo private text) in UI or logs.
    if (!response.ok) {
      const status = response.status
      if ([400, 401, 403].includes(status)) return { error: `Gemini API 키와 TTS 이용 권한을 확인해 주세요 (${status}).` }
      if (status === 429) return { error: 'Gemini 사용 한도를 확인하거나 잠시 후 다시 시도해 주세요.' }
      if (status === 404) return { error: '이 프로젝트에서 Gemini 3.8 Flash TTS를 사용할 수 없습니다.' }
      return { error: `Gemini 읽어주기 요청에 실패했습니다 (${status}).` }
    }
    type Step = { type: string; content?: { type: string; data?: string }[] }
    const result = await response.json() as { steps?: Step[] }
    const data = result.steps?.filter(step => step.type === 'model_output')
      .flatMap(step => step.content ?? []).reverse().find(part => part.type === 'audio')?.data
    if (typeof data === 'string') {
      const wav = Buffer.from(data, 'base64')
      if (wav.length > 44 && wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE') {
        return { audio: Uint8Array.from(wav).buffer }
      }
    }
    return { error: 'Gemini가 재생 가능한 음성을 반환하지 않았습니다.' }
  } catch {
    if (signal.aborted) return { error: '읽어주기를 중지했습니다.' }
    return { error: timeout.aborted ? '음성 생성 시간이 초과됐습니다.' : 'Gemini에 연결할 수 없습니다. 네트워크를 확인해 주세요.' }
  }
}
