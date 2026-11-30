import type { AppTheme } from './env'

export type ResolvedTheme = 'dark' | 'light' | 'sepia'

export const THEME_STORAGE_KEY = 'lt:theme'

export const THEME_OPTIONS: { value: AppTheme; label: string; shortLabel: string; description: string }[] = [
  { value: 'dark', label: '다크 (기본)', shortLabel: '다크', description: '어두운 작업환경' },
  { value: 'light', label: '라이트', shortLabel: '라이트', description: '밝은 문서 중심 환경' },
  { value: 'sepia', label: '세피아 (문서 집중)', shortLabel: '세피아', description: '장시간 기록 열람·서면 작성용 따뜻한 종이 톤' },
  { value: 'system', label: '시스템 설정 따름', shortLabel: '자동', description: 'OS 다크/라이트 모드에 자동 연동' }
]

export function normalizeAppTheme(value: unknown): AppTheme {
  return value === 'dark' || value === 'light' || value === 'sepia' || value === 'system' ? value : 'dark'
}

export function resolveAppTheme(theme: AppTheme): ResolvedTheme {
  if (theme !== 'system') return theme
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light'
  }
  return 'dark'
}

export function readCachedTheme(): AppTheme {
  try {
    return normalizeAppTheme(localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return 'dark'
  }
}

export function applyAppTheme(theme: AppTheme, persistCache = true): ResolvedTheme {
  const normalized = normalizeAppTheme(theme)
  const resolved = resolveAppTheme(normalized)
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved
    document.documentElement.dataset.themePreference = normalized
  }
  if (persistCache) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, normalized)
    } catch {
      // ignore storage failure in restricted environments
    }
  }
  return resolved
}

export function nextQuickTheme(current: AppTheme): AppTheme {
  const order: AppTheme[] = ['dark', 'light', 'sepia']
  const resolved = resolveAppTheme(current)
  const idx = order.indexOf(resolved)
  return order[(idx + 1) % order.length]
}
