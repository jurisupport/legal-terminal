export type CompareAgentProvider = 'claude' | 'codex' | 'antigravity'

export type CompareLayoutPreference = 'auto' | 'tabs' | 'columns'
export type CompareResolvedLayout = 'tabs' | 'columns'

export const COMPARE_MIN_COLUMN_WIDTH = 360
export const COMPARE_LAYOUT_HYSTERESIS = 24

export interface AgentCompareConfig {
  groupId: string
  provider: CompareAgentProvider
  peers: CompareAgentProvider[]
  versionSuffix?: string
}

export const COMPARE_PROVIDER_ORDER: readonly CompareAgentProvider[] = ['claude', 'codex', 'antigravity']

export function compareProviderRank(provider: CompareAgentProvider): number {
  const index = COMPARE_PROVIDER_ORDER.indexOf(provider)
  return index >= 0 ? index : COMPARE_PROVIDER_ORDER.length
}

export function resolveCompareLayout(opts: {
  containerWidth: number
  columnCount: number
  preference: CompareLayoutPreference
  previousResolved?: CompareResolvedLayout
  minColumnWidth?: number
  hysteresis?: number
}): CompareResolvedLayout {
  const {
    containerWidth,
    columnCount,
    preference,
    previousResolved,
    minColumnWidth = COMPARE_MIN_COLUMN_WIDTH,
    hysteresis = COMPARE_LAYOUT_HYSTERESIS
  } = opts
  if (columnCount < 2) return 'tabs'
  if (preference === 'tabs') return 'tabs'
  if (preference === 'columns') return 'columns'
  const threshold = columnCount * minColumnWidth
  if (previousResolved === 'columns') {
    return containerWidth >= threshold - hysteresis ? 'columns' : 'tabs'
  }
  if (previousResolved === 'tabs') {
    return containerWidth >= threshold + hysteresis ? 'columns' : 'tabs'
  }
  return containerWidth >= threshold ? 'columns' : 'tabs'
}

const COMPARE_PROVIDER_SET = new Set<string>(COMPARE_PROVIDER_ORDER)

export function isCompareProvider(value: unknown): value is CompareAgentProvider {
  return typeof value === 'string' && COMPARE_PROVIDER_SET.has(value)
}

export function compareProviderLabel(provider: CompareAgentProvider): string {
  if (provider === 'codex') return 'Codex'
  if (provider === 'antigravity') return 'Antigravity'
  return 'Claude'
}

export function compareVersionSuffix(provider: CompareAgentProvider): string {
  return provider
}

export function normalizeCompareProviders(
  providers: readonly CompareAgentProvider[],
  available: readonly CompareAgentProvider[] = COMPARE_PROVIDER_ORDER
): CompareAgentProvider[] {
  const allowed = new Set(available)
  const selected = new Set(providers.filter((p) => allowed.has(p)))
  return COMPARE_PROVIDER_ORDER.filter((p) => selected.has(p))
}

export function defaultCompareProviders(
  current: CompareAgentProvider,
  offersAntigravity: boolean
): CompareAgentProvider[] {
  const available: CompareAgentProvider[] = offersAntigravity
    ? ['claude', 'codex', 'antigravity']
    : ['claude', 'codex']
  const second = current === 'claude' ? 'codex' : 'claude'
  return normalizeCompareProviders([current, second], available)
}

function splitPathParts(filePath: string): { dir: string; base: string } {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  if (slash < 0) return { dir: '', base: filePath }
  return { dir: filePath.slice(0, slash + 1), base: filePath.slice(slash + 1) }
}

function splitNameExt(base: string): { stem: string; ext: string } {
  const dot = base.lastIndexOf('.')
  // Leading dot without another extension (e.g. ".env", ".gitignore")
  if (dot <= 0) return { stem: base, ext: '' }
  return { stem: base.slice(0, dot), ext: base.slice(dot) }
}

function stripKnownCompareSuffix(stem: string): { baseStem: string; provider: CompareAgentProvider | null } {
  for (const provider of COMPARE_PROVIDER_ORDER) {
    const token = `_${provider}`
    if (stem.length > token.length && stem.toLowerCase().endsWith(token)) {
      return { baseStem: stem.slice(0, -token.length), provider }
    }
  }
  return { baseStem: stem, provider: null }
}

export function compareVersionPath(filePath: string, suffixOrProvider: string): string {
  const suffix = suffixOrProvider.trim().toLowerCase()
  if (!filePath || !suffix) return filePath
  const { dir, base } = splitPathParts(filePath)
  if (!base) return filePath
  const { stem, ext } = splitNameExt(base)
  const token = `_${suffix}`
  if (stem.length > token.length && stem.toLowerCase().endsWith(token)) {
    return filePath
  }
  const { baseStem } = stripKnownCompareSuffix(stem)
  return `${dir}${baseStem}${token}${ext}`
}

export function parseCompareVersionPath(
  filePath: string
): { originalPath: string; provider: CompareAgentProvider; suffix: string } | null {
  if (!filePath) return null
  const { dir, base } = splitPathParts(filePath)
  if (!base) return null
  const { stem, ext } = splitNameExt(base)
  const { baseStem, provider } = stripKnownCompareSuffix(stem)
  if (!provider || !baseStem) return null
  return {
    originalPath: `${dir}${baseStem}${ext}`,
    provider,
    suffix: provider
  }
}

export function isCompareVersionPath(filePath: string, expectedSuffix?: string): boolean {
  const parsed = parseCompareVersionPath(filePath)
  if (!parsed) return false
  if (!expectedSuffix) return true
  return parsed.suffix === expectedSuffix.trim().toLowerCase()
}

export function shouldRedirectCompareWritePath(filePath: string, suffix: string): boolean {
  const trimmed = filePath.trim()
  if (!trimmed) return false
  const normalized = trimmed.replace(/\\/g, '/')
  if (
    normalized.startsWith('/tmp/') ||
    normalized.startsWith('/private/tmp/') ||
    normalized.startsWith('/var/folders/') ||
    normalized.startsWith('/private/var/folders/') ||
    /\/\.legal-terminal\//i.test(normalized) ||
    /\/AppData\/Local\/Temp\//i.test(normalized)
  ) {
    return false
  }
  return !isCompareVersionPath(trimmed, suffix)
}

export function buildCompareModePromptContext(compare: AgentCompareConfig): string {
  const suffix = (compare.versionSuffix || compareVersionSuffix(compare.provider)).trim().toLowerCase()
  const selfLabel = compareProviderLabel(compare.provider)
  const peerLabels = compare.peers
    .filter((peer) => peer !== compare.provider)
    .map(compareProviderLabel)
  const peerText = peerLabels.length > 0 ? peerLabels.join(', ') : '다른 에이전트'
  return [
    '<legal-terminal-compare-mode>',
    `현재 비교 질의 모드입니다. 같은 작업 폴더에서 ${selfLabel}(현재 에이전트)와 ${peerText}가 동시에 같은 질문을 수행하고 있습니다.`,
    `파일 충돌을 막기 위해 원본 파일을 직접 수정하거나 덮어쓰지 마세요.`,
    `1. 기존 파일을 수정해야 할 때는 먼저 원본을 "<원본명>_${suffix}.<확장자>" 경로로 복사한 뒤 그 복사본만 편집하세요 (예: 준비서면.md -> 준비서면_${suffix}.md).`,
    `2. 새 파일을 생성할 때도 "<파일명>_${suffix}.<확장자>" 이름으로 같은 폴더에 저장하세요.`,
    `3. 이미 "_${suffix}" 접미사가 붙은 본인 버전 파일은 그대로 이어서 수정해도 됩니다.`,
    `4. 다른 에이전트 접미사(_claude, _codex, _antigravity 중 본인 외)가 붙은 파일은 수정하지 마세요.`,
    `5. 파일을 생성하거나 수정했다면 최종 답변에 실제 저장한 파일 경로를 명확히 적어 주세요.`,
    '</legal-terminal-compare-mode>'
  ].join('\n')
}
