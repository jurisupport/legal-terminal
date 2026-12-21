import { useEffect, useRef, useState } from 'react'
import { speechChunks, voices, type SpeechResult, type SpeechVoice } from '../../shared/readAloud'
import { markdownToPlainText } from './markdownClipboard'
import './ReadAloud.css'

type Reading = { label: string; chunks: string[] }
const eventName = 'lt:read-aloud'
const tones = { Kore: '단정한', Charon: '설명하는', Sulafat: '따뜻한', Puck: '경쾌한' }
const rates = [0.8, 1, 1.2, 1.5, 1.8, 2]

export function readAloud(text: string, label: string, markdown = false): void {
  const chunks = speechChunks(markdown ? markdownToPlainText(text) : text)
  window.dispatchEvent(new CustomEvent<Reading>(eventName, { detail: { label, chunks } }))
}

export function ReadButton({ text, label, markdown, className = 'tb-btn' }: {
  text: () => string; label: string; markdown?: boolean; className?: string
}): JSX.Element {
  return (
    <button type="button" className={className} title={`Gemini로 ${label} 읽어주기`}
      onMouseDown={event => event.preventDefault()} onClick={() => readAloud(text(), label, markdown)}>
      읽어주기
    </button>
  )
}

type Phase = 'confirm' | 'loading' | 'playing' | 'paused' | 'error'

export function ReadAloudPlayer(): JSX.Element | null {
  const [reading, setReading] = useState<Reading | null>(null)
  const [phase, setPhase] = useState<Phase>('confirm')
  const [error, setError] = useState('')
  const [index, setIndex] = useState(0)
  const [voice, setVoice] = useState<SpeechVoice>(() =>
    voices.find(v => v === localStorage.getItem('speech.voice')) ?? 'Kore')
  const [rate, setRate] = useState(() => rates.find(r => r === Number(localStorage.getItem('speech.rate'))) ?? 1)
  const audio = useRef<HTMLAudioElement>(null)
  const session = useRef(0)
  const active = phase !== 'confirm' && phase !== 'error'

  useEffect(() => {
    const open = (e: Event): void => {
      const detail = (e as CustomEvent<Reading>).detail
      setReading(detail)
      setIndex(0)
      setError(detail.chunks.length ? '' : '읽을 수 있는 본문이 없습니다.')
      setPhase(detail.chunks.length ? 'confirm' : 'error')
    }
    const close = (): void => setReading(null)
    window.addEventListener(eventName, open)
    window.addEventListener('pagehide', close)
    return () => {
      window.removeEventListener(eventName, open)
      window.removeEventListener('pagehide', close)
    }
  }, [])

  // index and rate can change without restarting the current request.
  // Keep the current WAV and just one upcoming passage in memory. Discard late replies on stop/switch.
  useEffect(() => {
    const player = audio.current
    if (!reading || !active || !player) return
    player.defaultPlaybackRate = rate
    const { chunks } = reading
    const current = session.current
    let url = ''
    const release = (): void => {
      if (url) URL.revokeObjectURL(url)
      url = ''
    }
    const fail = (message: string): void => {
      if (session.current !== current) return
      setError(message)
      setPhase('error')
    }
    const load = (i: number): Promise<SpeechResult> =>
      window.lt.speech.synthesize({ text: chunks[i], voice })
        .catch(() => ({ error: '읽어주기 요청에 실패했습니다.' }))
    const play = async (i: number, pending: Promise<SpeechResult>): Promise<void> => {
      setPhase('loading')
      setIndex(i)
      player.onended = null
      const result = await pending
      if (session.current !== current) return
      if ('error' in result) return fail(result.error)
      release()
      url = URL.createObjectURL(new Blob([result.audio], { type: 'audio/wav' }))
      player.src = url
      player.playbackRate = player.defaultPlaybackRate
      try {
        await player.play()
      } catch {
        return fail('음성을 재생할 수 없습니다. 출력 장치를 확인해 주세요.')
      }
      if (session.current !== current) return
      setPhase('playing')
      const next = i + 1 < chunks.length ? load(i + 1) : null
      player.onended = () => {
        if (next) void play(i + 1, next)
        else setReading(null)
      }
    }
    player.onerror = () => fail('생성된 음성을 재생할 수 없습니다.')
    void play(index, load(index))
    return () => {
      session.current++
      window.lt.speech.cancel()
      player.onended = player.onerror = null
      player.pause()
      player.removeAttribute('src')
      player.load()
      release()
    }
  }, [reading, active, voice])

  if (!reading) return null
  const { label, chunks } = reading
  const start = (): void => {
    localStorage.setItem('speech.voice', voice)
    setPhase('loading')
  }
  const toggle = (): void => {
    const player = audio.current!
    if (player.paused) {
      const current = session.current
      void player.play().then(() => {
        if (session.current === current && !player.paused) setPhase('playing')
      }, () => {
        if (session.current !== current) return
        setError('음성 재생을 재개하지 못했습니다.')
        setPhase('error')
      })
    } else {
      player.pause()
      setPhase('paused')
    }
  }

  return (
    <aside className="speech-panel" aria-label="Gemini 읽어주기">
      <audio ref={audio} />
      <div className="speech-controls">
        <strong title={label}>{label}</strong>
        {phase === 'confirm' ? (
          <select aria-label="목소리" value={voice} onChange={e => setVoice(e.target.value as SpeechVoice)}>
            {voices.map(v => <option key={v} value={v}>{tones[v]} {v}</option>)}
          </select>
        ) : <span role="status">{phase === 'loading' ? '음성 준비 중… ' : ''}{chunks.length > 0 && `${index + 1} / ${chunks.length}`}</span>}
        <select aria-label="재생 속도" value={rate} onChange={e => {
          const speed = Number(e.target.value)
          localStorage.setItem('speech.rate', String(speed))
          setRate(speed)
          audio.current!.defaultPlaybackRate = audio.current!.playbackRate = speed
        }}>
          {rates.map(r => <option key={r} value={r}>{r}배</option>)}
        </select>
        {phase === 'confirm' && <button className="speech-primary" onClick={start}>재생</button>}
        {phase === 'error' && !!chunks.length && <button onClick={start}>다시 시도</button>}
        {(phase === 'playing' || phase === 'paused') && <>
          <button onClick={() => { const a = audio.current!; a.currentTime = Math.max(0, a.currentTime - 10) }}>10초 뒤로</button>
          <button className="speech-primary" onClick={toggle}>{phase === 'playing' ? '일시정지' : '계속'}</button>
        </>}
        <button onClick={() => setReading(null)}>{active ? '중지' : '닫기'}</button>
      </div>
      {phase === 'confirm' && <>
        <p className="speech-preview">{chunks[0]}</p>
        <p>재생하면 본문 {chunks.reduce((n, s) => n + s.length, 0).toLocaleString()}자를 Google Gemini에 보냅니다. API 사용료가 발생할 수 있습니다.</p>
      </>}
      {phase === 'error' && <p role="alert">{error}</p>}
    </aside>
  )
}
