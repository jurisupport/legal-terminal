import { speechWordTimes, type SpeechApi, type SpeechVoice } from '../../shared/readAloud'

// Synthesis IPC permits one request at a time per window. Share the in-flight
// result between playback, lookahead and export, even when the user seeks.
export class SpeechTrack {
  private clips = new Map<number, Blob>()
  private pending?: { index: number; promise: Promise<Blob> }
  private decoder = new OfflineAudioContext(1, 1, 24000)
  private lifetime = new AbortController()
  readonly wordTimes: number[][] = []
  readonly durations: number[] = []

  constructor(
    private chunks: string[],
    private voice: SpeechVoice,
    private api: SpeechApi,
    private onDuration: () => void
  ) {}

  dispose(): void {
    this.lifetime.abort()
    this.api.cancel()
    this.clips.clear()
  }

  private async synthesize(index: number): Promise<Blob> {
    const result = await this.api.synthesize({ text: this.chunks[index], voice: this.voice })
      .catch(() => ({ error: '읽어주기 요청에 실패했습니다.' }))
    this.lifetime.signal.throwIfAborted()
    if ('error' in result) throw new Error(result.error)
    const clip = new Blob([result.audio], { type: 'audio/wav' })
    const decoded = await this.decoder.decodeAudioData(result.audio)
      .catch(() => { throw new Error('생성된 음성을 재생할 수 없습니다.') })
    this.lifetime.signal.throwIfAborted()
    this.clips.set(index, clip)
    this.wordTimes[index] = speechWordTimes(this.chunks[index], decoded.getChannelData(0), decoded.sampleRate)
    this.durations[index] = decoded.duration
    this.onDuration()
    return clip
  }

  async get(index: number, signal: AbortSignal): Promise<Blob> {
    for (;;) {
      signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      const clip = this.clips.get(index)
      if (clip) return clip
      if (!this.pending) {
        const promise = this.synthesize(index).finally(() => { this.pending = undefined })
        this.pending = { index, promise }
      }
      if (this.pending.index === index) return this.pending.promise
      await this.pending.promise.catch(() => {})
    }
  }

  async mp3(progress: (done: number) => void): Promise<ArrayBuffer> {
    const { signal } = this.lifetime
    signal.throwIfAborted()
    let worker: Worker | undefined
    const createWorker = () => new Worker(new URL('./speechMp3.worker.ts', import.meta.url), { type: 'module' })
    const encode = (samples: Float32Array<ArrayBuffer> | null): Promise<ArrayBuffer> =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted()
        worker ??= createWorker()
        const cancel = (): void => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        worker.onmessage = event => {
          signal.removeEventListener('abort', cancel)
          resolve(event.data)
        }
        worker.onerror = () => {
          signal.removeEventListener('abort', cancel)
          reject(new Error('MP3 변환에 실패했습니다.'))
        }
        worker.postMessage(samples, samples ? [samples.buffer] : [])
      })
    try {
      for (let i = 0; i < this.chunks.length; i++) {
        const clip = await this.get(i, signal)
        const audio = await this.decoder.decodeAudioData(await clip.arrayBuffer())
        signal.throwIfAborted()
        const mono = new Float32Array(audio.length)
        for (let channel = 0; channel < audio.numberOfChannels; channel++) {
          const samples = audio.getChannelData(channel)
          for (let j = 0; j < mono.length; j++) mono[j] += samples[j] / audio.numberOfChannels
        }
        await encode(mono)
        progress(i + 1)
      }
      return await encode(null)
    } finally {
      worker?.terminate()
    }
  }
}
