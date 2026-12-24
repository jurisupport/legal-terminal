import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { speechChunks, speechTimeline, speechWordAt, speechWords, voices, type SpeechVoice } from '../../shared/readAloud'
import { markdownToPlainText } from './markdownClipboard'
import { SpeechTrack } from './speechTrack'
import { speechFollow, type SpeechFollow, type SpeechSource } from './speechFollow'
import './ReadAloud.css'

type Reading = { label: string; chunks: string[]; follow?: SpeechFollow }
const eventName = 'lt:read-aloud'
const tones = { Kore: '단정한', Charon: '설명하는', Sulafat: '따뜻한', Puck: '경쾌한' }
const rates = [0.8, 1, 1.2, 1.5, 1.8, 2]

export function readAloud(text: string, label: string, markdown = false, source?: SpeechSource | null): void {
  const chunks = speechChunks(markdown ? markdownToPlainText(text) : text)
  window.dispatchEvent(new CustomEvent<Reading>(eventName, { detail: { label, chunks, follow: speechFollow(chunks, source) } }))
}

export function ReadButton({ text, label, markdown, source, className = 'tb-btn' }: {
  text: () => string; label: string; markdown?: boolean; source?: () => SpeechSource | null | undefined; className?: string
}): JSX.Element {
  return (
    <button type="button" className={className} title={`Gemini로 ${label} 읽어주기`}
      onMouseDown={event => event.preventDefault()} onClick={() => readAloud(text(), label, markdown, source?.())}>
      읽어주기
    </button>
  )
}

// A slider targets a fraction. A timed skip crossing a boundary carries
// seconds from the start (positive) or end (negative) of the next clip.
type Target = { index: number; fraction: number; seconds?: number }
type Phase = 'confirm' | 'loading' | 'playing' | 'paused' | 'ended' | 'error'

function clock(seconds: number): string {
  const n = Math.floor(seconds)
  return [Math.floor(n / 60), n % 60].map(v => String(v).padStart(2, '0')).join(':')
}

export function ReadAloudPlayer(): JSX.Element | null {
  const [reading, setReading] = useState<(Reading & { id: number }) | null>(null)
  useEffect(() => {
    let id = 0
    const open = (e: Event): void => setReading({ ...(e as CustomEvent<Reading>).detail, id: ++id })
    const close = (): void => setReading(null)
    window.addEventListener(eventName, open)
    window.addEventListener('pagehide', close)
    return () => {
      window.removeEventListener(eventName, open)
      window.removeEventListener('pagehide', close)
    }
  }, [])
  return reading && <ReadingPanel key={reading.id} {...reading} close={() => setReading(null)} />
}

function ReadingPanel({ chunks, label, follow, close }: Reading & { close: () => void }): JSX.Element {
  const [phase, setPhase] = useState<Phase>(chunks.length ? 'confirm' : 'error')
  const [error, setError] = useState(chunks.length ? '' : '읽을 수 있는 본문이 없습니다.')
  const [voice, setVoice] = useState<SpeechVoice>(() =>
    voices.find(v => v === localStorage.getItem('speech.voice')) ?? 'Kore')
  const [rate, setRate] = useState(() => rates.find(r => r === Number(localStorage.getItem('speech.rate'))) ?? 1)
  const [target, setTarget] = useState<Target>({ index: 0, fraction: 0 })
  const [elapsed, setElapsed] = useState(0)
  const [started, setStarted] = useState(false)
  const [drag, setDrag] = useState<number | null>(null)
  const [durations, setDurations] = useState<number[]>([])
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const audio = useRef<HTMLAudioElement>(null)
  const track = useRef<SpeechTrack | null>(null)
  const closed = useRef(false)
  const autoplay = useRef(true)
  const dragging = useRef(false)
  const active = !!track.current
  const { index } = target
  const timeline = useMemo(() => speechTimeline(chunks, durations), [chunks, durations])
  const position = phase === 'ended' ? timeline.total : timeline.starts[index] +
    (phase === 'loading' ? target.fraction * timeline.lengths[index] : elapsed)

  const words = useMemo(() => speechWords(chunks[index] ?? ''), [chunks, index])
  const times = track.current?.wordTimes[index]
  const showWord = started && (phase === 'playing' || phase === 'paused')
  const wordIndex = showWord && times ? speechWordAt(times, elapsed) : -1
  const word = words[wordIndex]

  // Sample the actual media clock, including after a rate change or a stall.
  // Update React only on word transitions. timeupdate still drives the slider.
  useEffect(() => {
    const player = audio.current
    if (!player || phase !== 'playing' || !times) return
    let last = -1, frame = 0
    const tick = (): void => {
      const now = player.currentTime
      const current = speechWordAt(times, now)
      if (current !== last) {
        last = current
        setElapsed(now)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [phase, times])

  useLayoutEffect(() => {
    follow?.(index, wordIndex)
  }, [follow, index, wordIndex])

  useEffect(() => () => {
    follow?.(-1, -1)
    closed.current = true
    track.current?.dispose()
  }, [follow])

  useEffect(() => {
    const player = audio.current!
    player.defaultPlaybackRate = player.playbackRate = rate
  }, [rate])

  function start(play: boolean): SpeechTrack {
    localStorage.setItem('speech.voice', voice)
    const session = new SpeechTrack(chunks, voice, window.lt.speech, () => setDurations([...session.durations]))
    track.current = session
    autoplay.current = play
    setPhase('loading')
    return session
  }

  useEffect(() => {
    const player = audio.current
    const session = track.current
    if (!active || !session || !player) return
    const controller = new AbortController()
    const { signal } = controller
    let url = ''
    const fail = (message: string): void => {
      if (signal.aborted) return
      setError(message)
      setPhase('error')
    }
    const load = async (): Promise<void> => {
      const clip = await session.get(index, signal)
      if (signal.aborted) return
      url = URL.createObjectURL(clip)
      player.onerror = () => fail('생성된 음성을 재생할 수 없습니다.')
      player.onloadedmetadata = () => {
        const skip = target.seconds
        const offset = skip === undefined ? player.duration * target.fraction :
          skip < 0 ? player.duration + skip : skip
        if (offset < 0 && index > 0) {
          setTarget({ index: index - 1, fraction: 1, seconds: offset })
          return
        }
        if (offset >= player.duration && index + 1 < chunks.length) {
          setTarget({ index: index + 1, fraction: 0, seconds: offset - player.duration })
          return
        }
        if (offset >= player.duration) {
          autoplay.current = false
          player.currentTime = player.duration
          setPhase('ended')
          return
        }
        player.currentTime = Math.max(0, offset)
        setElapsed(player.currentTime)
        player.playbackRate = player.defaultPlaybackRate
        if (autoplay.current) {
          void player.play().catch(() => {
            if (autoplay.current) fail('음성을 재생할 수 없습니다. 출력 장치를 확인해 주세요.')
          })
        } else setPhase('paused')
      }
      player.onplaying = () => {
        setElapsed(player.currentTime)
        setStarted(true)
        setPhase('playing')
        if (index + 1 < chunks.length) void session.get(index + 1, signal).catch(() => {})
      }
      player.ontimeupdate = player.onseeked = player.onratechange = () => setElapsed(player.currentTime)
      player.onended = () => {
        if (index + 1 < chunks.length) {
          setPhase('loading')
          setTarget({ index: index + 1, fraction: 0 })
        } else {
          autoplay.current = false
          setPhase('ended')
        }
      }
      player.src = url
    }
    void load().catch(err => fail(err.message))
    return () => {
      controller.abort()
      player.onplaying = player.onloadedmetadata = player.onended = player.onerror = null
      player.ontimeupdate = player.onseeked = player.onratechange = null
      player.pause()
      player.removeAttribute('src')
      player.load()
      if (url) URL.revokeObjectURL(url)
    }
  }, [active, chunks, target, index])

  function seek(time: number): void {
    const next = timeline.locate(time)
    const player = audio.current!
    if (time >= timeline.total && phase !== 'loading' && index === chunks.length - 1 && player.readyState >= 1) {
      autoplay.current = false
      player.pause()
      player.currentTime = player.duration
      setPhase('ended')
    } else if (next.index === index && player.readyState >= 1 && phase !== 'error' && phase !== 'loading') {
      player.currentTime = next.fraction * player.duration
      setElapsed(player.currentTime)
      if (phase === 'ended') setPhase('paused')
    } else {
      setPhase('loading')
      setTarget(next)
    }
  }

  function skip(seconds: number): void {
    if (phase === 'loading' || phase === 'error') return
    const player = audio.current!
    const offset = player.currentTime + seconds
    if (offset < 0 && index > 0) {
      setPhase('loading')
      setTarget({ index: index - 1, fraction: 1, seconds: offset })
    } else if (offset >= player.duration && index + 1 < chunks.length) {
      setPhase('loading')
      setTarget({ index: index + 1, fraction: 0, seconds: offset - player.duration })
    } else {
      seek(timeline.starts[index] + offset)
    }
  }

  function toggle(): void {
    const player = audio.current!
    if (phase === 'ended') {
      autoplay.current = true
      setPhase('loading')
      setTarget({ index: 0, fraction: 0 })
    } else if (phase === 'playing') {
      autoplay.current = false
      player.pause()
      setElapsed(player.currentTime)
      setPhase('paused')
    } else {
      autoplay.current = true
      const src = player.src
      void player.play().catch(() => {
        if (player.src !== src || !autoplay.current) return
        setError('음성 재생을 재개하지 못했습니다.')
        setPhase('error')
      })
    }
  }

  async function save(): Promise<void> {
    setSaving(true)
    setNotice('')
    try {
      const { token, error } = await window.lt.speech.chooseMp3()
      if (closed.current) return
      if (!token) return setNotice(error ?? '')
      const session = track.current ?? start(false)
      setNotice('MP3 준비 중…')
      const bytes = await session.mp3(done => setNotice(`MP3 변환 중 · ${done} / ${chunks.length}`))
      if (closed.current) return
      const result = await window.lt.speech.saveMp3(token, bytes)
      setNotice(result.error ?? (result.name ? `저장 완료 · ${result.name}` : ''))
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'MP3 저장에 실패했습니다.')
    } finally {
      setSaving(false)
    }
  }

  const shown = drag ?? position
  const canSkip = phase !== 'loading' && phase !== 'error'
  return (
    <aside className="speech-panel" aria-label="Gemini 읽어주기">
      <audio ref={audio} />
      <div className="speech-controls">
        <strong title={label}>{label}</strong>
        {phase === 'confirm' ? (
          <select aria-label="목소리" disabled={saving} value={voice} onChange={e => setVoice(e.target.value as SpeechVoice)}>
            {voices.map(v => <option key={v} value={v}>{tones[v]} {v}</option>)}
          </select>
        ) : active && <span role="status">{phase === 'loading' ? '음성 준비 중 · ' : ''}{index + 1} / {chunks.length}</span>}
        <select aria-label="재생 속도" value={rate} onChange={e => {
          const speed = Number(e.target.value)
          localStorage.setItem('speech.rate', String(speed))
          setRate(speed)
        }}>
          {rates.map(r => <option key={r} value={r}>{r}배</option>)}
        </select>
        {phase === 'confirm' && <button className="speech-primary" disabled={saving} onClick={() => start(true)}>재생</button>}
        {!!chunks.length && <button disabled={saving} onClick={save}
          title="지정한 본문 전체를 기본 속도 MP3 한 파일로 저장합니다. 남은 구간도 Gemini로 생성합니다.&#10;MP3 인코더 · LAME (LGPL-3.0) https://lame.sourceforge.net">
          {saving ? '저장 중…' : 'MP3 저장'}
        </button>}
        <button onClick={close}>{saving ? '취소 및 닫기' : active && phase !== 'ended' ? '중지' : '닫기'}</button>
      </div>
      {active && <>
        {word && <div className="speech-caption" title="음성의 길이와 쉼을 바탕으로 추정한 읽기 위치">
          <span>{chunks[index].slice(0, word.from)}</span>
          <mark className="speech-word">{chunks[index].slice(word.from, word.to)}</mark>
          <span>{chunks[index].slice(word.to)}</span>
        </div>}
        <div className="speech-timeline">
          <time>{clock(shown)}</time>
          <input type="range" min={0} max={timeline.total} step="any" value={shown}
            aria-label="재생 위치" aria-valuetext={clock(shown)}
            onPointerDown={e => {
              dragging.current = true
              e.currentTarget.setPointerCapture(e.pointerId)
            }}
            onChange={e => {
              const time = e.currentTarget.valueAsNumber
              if (dragging.current) setDrag(time)
              else seek(time)
            }}
            onPointerUp={e => {
              dragging.current = false
              setDrag(null)
              seek(e.currentTarget.valueAsNumber)
            }}
            onPointerCancel={() => { dragging.current = false; setDrag(null) }}
            onKeyDown={e => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault()
                skip(e.key === 'ArrowLeft' ? -5 : 5)
              }
            }} />
          <time>{timeline.estimated ? '약 ' : ''}{clock(timeline.total)}</time>
        </div>
        <div className="speech-controls speech-transport">
          <button disabled={!canSkip} onClick={() => skip(-10)}>10초 뒤로</button>
          {phase === 'error' ? <button onClick={() => { setPhase('loading'); setTarget({ ...target }) }}>다시 시도</button> :
            <button className="speech-primary" disabled={phase === 'loading'} onClick={toggle}>
              {phase === 'playing' ? '일시정지' : phase === 'ended' ? '다시 재생' : phase === 'loading' ? '준비 중…' : '재생'}
            </button>}
          <button disabled={!canSkip} onClick={() => skip(10)}>10초 앞으로</button>
        </div>
      </>}
      {phase === 'confirm' && <>
        <p className="speech-preview">{chunks[0]}</p>
        <p>재생하거나 MP3로 저장하면 본문 {chunks.reduce((n, s) => n + s.length, 0).toLocaleString()}자를 Google Gemini에 보냅니다. API 사용료가 발생할 수 있습니다.</p>
      </>}
      {phase === 'error' && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </aside>
  )
}
