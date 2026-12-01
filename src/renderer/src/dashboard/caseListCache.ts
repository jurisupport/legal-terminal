import type { JsCase } from '../env'
import { matchesSearch } from '../search/sessionSearch'

const CASE_LIST_CACHE_TTL_MS = 10 * 60_000

export interface CaseListParams {
  page?: number
  limit?: number
  search?: string
  status?: string
  caseType?: string
  refresh?: boolean
}

type CaseListQuery = Omit<CaseListParams, 'refresh'>
type CaseListResult = { ok: boolean; cases?: JsCase[]; error?: string }

let cacheGeneration = 0
const caseListCache = new Map<string, { fetchedAt: number; cases: JsCase[] }>()
const caseListInflight = new Map<string, Promise<CaseListResult>>()

function compactQuery(params: CaseListQuery = {}): CaseListQuery {
  return {
    ...(params.page !== undefined ? { page: params.page } : {}),
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
    ...(params.search?.trim() ? { search: params.search.trim() } : {}),
    ...(params.status ? { status: params.status } : {}),
    ...(params.caseType ? { caseType: params.caseType } : {})
  }
}

function cacheKey(params: CaseListQuery = {}): string {
  return JSON.stringify(compactQuery(params))
}

export function readCachedCaseList(params: CaseListQuery = {}): JsCase[] | undefined {
  const cached = caseListCache.get(cacheKey(params))
  if (!cached || Date.now() - cached.fetchedAt >= CASE_LIST_CACHE_TTL_MS) return undefined
  return cached.cases
}

export function clearCaseListCache(): void {
  cacheGeneration++
  caseListCache.clear()
  caseListInflight.clear()
}

/**
 * Optimistically patches a case's status inside cached list buckets (e.g. removing it from
 * status-filtered caches that no longer match) while dropping target-status caches that don't
 * yet have the moved item so switching tabs fetches a complete list.
 */
export function patchCachedCaseStatus(caseId: string, nextStatus: string): void {
  for (const [key, entry] of [...caseListCache.entries()]) {
    let query: CaseListQuery = {}
    try {
      query = JSON.parse(key) as CaseListQuery
    } catch {
      continue
    }
    const hasCase = entry.cases.some((c) => c.id === caseId)
    if (query.status && query.status !== nextStatus) {
      if (hasCase) {
        caseListCache.set(key, {
          fetchedAt: entry.fetchedAt,
          cases: entry.cases.filter((c) => c.id !== caseId)
        })
      }
    } else if (query.status === nextStatus) {
      if (!hasCase) {
        caseListCache.delete(key)
      } else {
        caseListCache.set(key, {
          fetchedAt: entry.fetchedAt,
          cases: entry.cases.map((c) => (c.id === caseId ? { ...c, status: nextStatus } : c))
        })
      }
    } else if (hasCase) {
      caseListCache.set(key, {
        fetchedAt: entry.fetchedAt,
        cases: entry.cases.map((c) => (c.id === caseId ? { ...c, status: nextStatus } : c))
      })
    }
  }
}

export function listCasesCached(params: CaseListParams = {}): Promise<CaseListResult> {
  const { refresh, ...query } = params
  const key = cacheKey(query)
  const cached = caseListCache.get(key)
  if (!refresh && cached && Date.now() - cached.fetchedAt < CASE_LIST_CACHE_TTL_MS) {
    return Promise.resolve({ ok: true, cases: cached.cases })
  }

  if (!refresh) {
    const inflight = caseListInflight.get(key)
    if (inflight) return inflight
  }

  const expected = cacheGeneration
  const request = (async (): Promise<CaseListResult> => {
    const result = await window.lt.js.listCases({ ...compactQuery(query), ...(refresh ? { refresh: true } : {}) })
    if (expected !== cacheGeneration || !result.ok || !query.search?.trim() || query.page !== undefined || query.limit !== undefined) return result
    // 서버 검색에서 빠진 재판부를 전체 목록으로 보완하고 기존 검색 결과는 유지한다.
    const all = await listCasesCached({ ...query, search: undefined, refresh })
    if (!all.ok) return all
    const merged = new Map((result.cases ?? []).map((item) => [item.id, item]))
    for (const item of all.cases ?? []) {
      if (!merged.has(item.id) && matchesSearch([item.court ?? undefined, item.division ?? undefined], query.search)) {
        merged.set(item.id, item)
      }
    }
    return { ...result, cases: [...merged.values()] }
  })()
    .then((result) => {
      if (expected !== cacheGeneration) return { ok: false, error: '연결이 변경되었습니다.' }
      if (result.ok) {
        caseListCache.set(key, { fetchedAt: Date.now(), cases: result.cases ?? [] })
      }
      return result
    })
    .finally(() => {
      if (caseListInflight.get(key) === request) caseListInflight.delete(key)
    })
  caseListInflight.set(key, request)
  return request
}
