import { useEffect, useMemo, useState } from 'react'
import type { JsCase, JsParty, JsTodo } from '../env'
import { listCasesCached } from './caseListCache'
import type { TodoSnapshot } from './useTodoSnapshot'

function namesFrom(value?: string | null): string[] {
  return (value ?? '').split(/[,/]/).map((name) => name.trim()).filter(Boolean)
}

function addTodoParties(parties: JsParty[], todo: JsTodo): void {
  for (const [role, value] of [['client', todo.client], ['opponent', todo.opponent], ['party', todo.partyNames]] as const) {
    for (const name of namesFrom(value)) {
      if (!parties.some((p) => p.party.name === name)) {
        parties.push({ role, position: null, party: { name, type: 'person' } })
      }
    }
  }
}

export function todoToCase(todo: JsTodo): JsCase | null {
  if (!(todo.caseId || todo.court || todo.caseNumber || todo.caseName || todo.client || todo.opponent || todo.partyNames)) return null
  const parties: JsParty[] = []
  addTodoParties(parties, todo)
  return {
    id: todo.caseId ?? '',
    court: todo.court ?? null,
    caseNumber: todo.caseNumber ?? null,
    caseName: todo.caseName ?? null,
    division: null,
    caseType: null,
    status: 'active',
    parties,
    hearings: []
  }
}

export function caseParties(c?: JsCase): string {
  return (c?.parties ?? []).map((p) => p.party.name).join(', ')
}

export function caseLabel(c?: JsCase): string {
  if (!c) return ''
  return [c.caseName, c.caseNumber, c.court, caseParties(c)].filter(Boolean).join(' · ')
}

// Compact rows may carry only a case ID. Share the cached list across the sidebar and dashboard.
export function useTodoCases(snapshot: TodoSnapshot): Map<string, JsCase> {
  const [cases, setCases] = useState<JsCase[]>([])
  useEffect(() => {
    if (!snapshot.hasToken) {
      setCases([])
      return
    }
    let alive = true
    void listCasesCached().then((result) => {
      if (alive && result.ok && result.cases) setCases(result.cases)
    }).catch(() => {})
    return () => { alive = false }
  }, [snapshot.hasToken, snapshot.fetchedAt])

  return useMemo(() => {
    const byId = new Map<string, JsCase>()
    for (const c of cases) {
      if (c.id) byId.set(c.id, { ...c, parties: [...(c.parties ?? [])] })
    }
    for (const todo of snapshot.todos ?? []) {
      if (!todo.caseId) continue
      const linked = byId.get(todo.caseId)
      if (!linked) {
        const fallback = todoToCase(todo)
        if (fallback) byId.set(todo.caseId, fallback)
        continue
      }
      linked.caseName ||= todo.caseName ?? null
      linked.caseNumber ||= todo.caseNumber ?? null
      linked.court ||= todo.court ?? null
      addTodoParties(linked.parties, todo)
    }
    return byId
  }, [cases, snapshot.todos])
}
