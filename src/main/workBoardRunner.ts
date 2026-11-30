import { exec } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, writeFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { load, JSON_SCHEMA } from 'js-yaml'
import { createSdkMcpServer, query, tool, type AgentDefinition, type EffortLevel } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import type { BoardAgent, BoardDepartmentPermission, BoardTask, BoardTeam } from '../shared/workBoard'
import { departmentAllowsTool, effectiveDepartmentPermission } from '../shared/workBoard'
import { prepareBoardRemoteClaude } from './agent/boardRemoteClaude'
import { cleanEnv, packagedClaudeAgentSdkExecutable } from './agent/agent-service'
import { isRemote, rfsBoardAgentSources, rfsBoardPluginAgents, rfsBoardApprovedCommand, rfsList, rfsMkdir, rfsRealpath, rfsWriteText } from './remoteFs'
import { readWorkspaceDocument } from './projectAgent'
import { readBoardSkillPrompts } from './boardSkills'
import { boardFileTools, boardPermission, boardRelativePath, readBoardPolicy } from './workBoardPolicy'

function claudeConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

async function markdownFiles(directory: string): Promise<string[]> {
  const sources: string[] = []
  const entries = await readdir(directory, { withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return []
    throw err
  })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    sources.push(await readFile(join(directory, entry.name), 'utf8'))
  }
  return sources
}

/** Plugins Claude Code has installed and enabled on this computer. */
export async function enabledClaudePlugins(): Promise<{ name: string; path: string }[]> {
  const config = claudeConfigDir()
  const read = async (path: string) => JSON.parse(await readFile(path, 'utf8').catch(() => '{}'))
  const installed = await read(join(config, 'plugins', 'installed_plugins.json')).catch(() => ({}))
  const enabled = (await read(join(config, 'settings.json')).catch(() => ({}))).enabledPlugins ?? {}
  const plugins: { name: string; path: string }[] = []
  for (const [key, value] of Object.entries(installed?.plugins ?? {})) {
    const name = key.split('@')[0]
    const entry = (Array.isArray(value) ? value : [value]).find(row => typeof row?.installPath === 'string')
    if (enabled[key] === true && /^[\w.-]{1,100}$/.test(name) && entry) plugins.push({ name, path: entry.installPath })
  }
  return plugins
}

async function localAgentSources(): Promise<AgentSource[]> {
  const sources: AgentSource[] = (await markdownFiles(join(claudeConfigDir(), 'agents'))).map(text => ({ text }))
  for (const plugin of await enabledClaudePlugins().catch(() => [])) {
    for (const text of await markdownFiles(join(plugin.path, 'agents')).catch(() => [])) sources.push({ text, plugin: plugin.name })
  }
  return sources
}

interface AgentSource { text: string; plugin?: string }
type EffortValue = NonNullable<AgentDefinition['effort']>
interface AgentSpec extends BoardAgent {
  prompt: string
  model?: string
  effort?: EffortValue
  tools?: string[]
  disallowedTools?: string[]
  maxTurns?: number
}

function toolList(value: unknown): string[] | undefined {
  if (typeof value === 'string') return value.split(',').map(item => item.trim()).filter(Boolean)
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean) : undefined
}

const efforts = ['low', 'medium', 'high', 'xhigh', 'max']

async function definitions(workspace: string): Promise<Map<string, AgentSpec>> {
  // The user's own folder comes first: a plugin specialist never replaces it.
  const sources: AgentSource[] = isRemote(workspace)
    ? [...(await rfsBoardAgentSources(workspace)).map(text => ({ text })),
      ...(await rfsBoardPluginAgents(workspace)).flatMap(plugin => plugin.agents.map(text => ({ text, plugin: plugin.name })))]
    : await localAgentSources()
  const result = new Map<string, AgentSpec>()
  for (const { text, plugin } of sources) {
    const parts = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text)
    if (!parts) continue
    let data: Record<string, unknown> | null
    try { data = load(parts[1], { schema: JSON_SCHEMA }) as Record<string, unknown> | null }
    catch { continue }
    if (!data || typeof data.name !== 'string' || !/^[\p{L}\d_-]{1,100}$/u.test(data.name) || !parts[2].trim()) continue
    const name = plugin ? plugin + ':' + data.name : data.name
    if (result.has(name)) {
      if (plugin) continue
      throw new Error('중복된 에이전트 이름: ' + name)
    }
    const model = typeof data.model === 'string' && /^[\w.:-]{1,100}$/.test(data.model) ? data.model : undefined
    const effort = efforts.includes(data.effort as string) || (Number.isSafeInteger(data.effort) && Number(data.effort) > 0) ? data.effort as EffortValue : undefined
    const maxTurns = Number.isSafeInteger(data.maxTurns) && Number(data.maxTurns) > 0 ? Number(data.maxTurns) : undefined
    result.set(name, {
      name, description: String(data.description ?? ''), prompt: parts[2], model, effort, maxTurns,
      tools: toolList(data.tools), disallowedTools: toolList(data.disallowedTools)
    })
  }
  return result
}

export async function listBoardAgents(workspace = ''): Promise<BoardAgent[]> {
  return [...(await definitions(workspace)).values()].map(({ name, description }) => ({ name, description }))
}

// Stay below the CLI's tool-result offload threshold, including multibyte Korean text.
function todoMcpPages(text: string): string[] {
  const { scope, total, tasks } = JSON.parse(text)
  if (!Array.isArray(tasks) || total !== tasks.length) throw new Error('조회한 할일 목록과 전체 건수가 일치하지 않습니다.')
  const maxBytes = 12 * 1024
  if (Buffer.byteLength(text) <= maxBytes) return [text]
  const envelopeSize = Buffer.byteLength(JSON.stringify({ scope, total, page: total, totalPages: total, nextPage: total, tasks: [] })) + 4
  if (envelopeSize > maxBytes) throw new Error('조회 범위 정보가 너무 커서 할일을 전달할 수 없습니다.')
  const chunks: unknown[][] = [[]]
  let size = envelopeSize
  for (const task of tasks) {
    const rowSize = Buffer.byteLength(JSON.stringify(task)) + 1
    if (envelopeSize + rowSize > maxBytes) throw new Error('할일 한 건이 너무 커서 담당자에게 전체 내용을 전달할 수 없습니다.')
    if (size + rowSize > maxBytes) {
      chunks.push([])
      size = envelopeSize
    }
    chunks[chunks.length - 1].push(task)
    size += rowSize
  }
  return chunks.map((rows, i) => JSON.stringify({ scope, total, page: i + 1, totalPages: chunks.length,
    nextPage: i + 1 < chunks.length ? i + 2 : null, tasks: rows }))
}

/** One member sub-card the department head assigned. `after` lists earlier assignments (1-based) it needs. */
export interface BoardAssignment { member: string; title: string; instruction: string; after: number[]; due?: string }
/** One department instruction the chief of staff routed. `after` lists earlier routes (1-based) whose reports it needs. */
export interface BoardRoute { team: string; title: string; instruction: string; after: number[]; due?: string }

const assignmentFields = {
  title: z.string().min(1).max(120),
  goal: z.string().min(1).max(500).describe('이 업무로 얻을 결과 한 문장'),
  sources: z.array(z.string().min(1).max(1024)).max(30).describe('읽을 파일의 작업 폴더 기준 상대 경로. 없으면 빈 목록'),
  scope: z.string().min(1).max(4000).describe('할 일과 하지 않을 일'),
  output: z.string().min(1).max(1000).describe('산출물 형식. 예: 표, 메모 2쪽, 서면 초안 md'),
  due: z.string().regex(/^\d{4}-\d\d-\d\d$/).optional().describe('기한 YYYY-MM-DD'),
  after: z.array(z.number().int().positive()).max(12).default([])
}
type AssignmentRow = { title: string; goal: string; sources: string[]; scope: string; output: string; due?: string; after: number[] }

/** Checks the order and paths of a split, then writes each item as the fixed instruction form. */
function assignmentForm(rows: AssignmentRow[]): string | { title: string; instruction: string; after: number[]; due?: string }[] {
  const invalid = rows.findIndex((row, i) => row.after.some(n => n > i))
  if (invalid >= 0) return `${invalid + 1}번 항목의 after에는 그보다 앞선 항목 번호만 적을 수 있습니다.`
  const badSource = rows.flatMap(row => row.sources).find(path => { try { boardRelativePath(path); return false } catch { return true } })
  if (badSource) return '참고 자료는 작업 폴더 기준 상대 경로로 적으세요: ' + badSource
  return rows.map(row => ({
    title: row.title.trim(), after: [...new Set(row.after)], ...(row.due && { due: row.due }),
    instruction: ['## 목표\n' + row.goal.trim(), '## 참고 자료\n' + (row.sources.length ? row.sources.map(path => '- ' + path).join('\n') : '- 없음'),
      '## 범위\n' + row.scope.trim(), '## 산출물 형식\n' + row.output.trim(), ...(row.due ? ['## 기한\n' + row.due] : [])].join('\n\n')
  }))
}

/** Read-only research services on this computer, reached the way their skills reach them. */
const researchServices = {
  'legal-books': () => (process.env.LEGAL_BOOKS_URL || 'http://127.0.0.1:8766').replace(/\/+$/, ''),
  lbox: () => (process.env.LBOX_SERVER_URL || 'http://127.0.0.1:8769').replace(/\/+$/, '')
}

async function researchPost(base: string, path: string, body: unknown, timeoutMs: number, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${base}${path} 응답 ${response.status}`)
  return JSON.parse(text)
}

/** The department a head, single-mode executor, or member works for: its shared rules and the tools it may open. */
export interface BoardDepartmentContext {
  team: string
  role: 'head' | 'member' | 'single'
  permission?: BoardDepartmentPermission
  rules?: string
  leadGuide?: string
  defaultModel?: string
  tools?: BoardTeam['tools']
}

const lawToolPrefix = 'mcp__plugin_korean-law_korean-law__'
const isKoreanLawTool = (name: string) => /^mcp__(?:plugin_korean[-_]law_)?korean[-_]law__/i.test(name)
const isDangerousMcpTool = (name: string) =>
  /(?:send|post|publish|delete|remove|destroy|drop|payment|charge|transfer|visibility|update|create|write|edit|patch|put|cancel|revoke|approve|reject|submit|upload|execute|shell|bash)/i.test(name)

/**
 * Allows non-destructive read/analysis terminal commands (e.g. python3/node analytics scripts,
 * read-only file/git/HTTP GET checks) during Skill-First WorkBoard tasks while blocking
 * destructive filesystem, git push, privilege escalation, and mutating external HTTP commands.
 */
export function isSafeAnalysisBash(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 4000) return false
  if (/(?:^|[;&|(\s])(?:rm|rmdir|mv|unlink|shred|mkfs|dd|shutdown|reboot|halt|killall|pkill|sudo|su|chmod|chown|launchctl|systemctl|mail|sendmail)\b/i.test(trimmed)) return false
  if (/\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|checkout\s+--|tag\s+-d)\b/i.test(trimmed)) return false
  if (/\b(?:npm|pnpm|yarn)\s+(?:publish|install|i|add|remove|uninstall)\b|\bpip3?\s+(?:install|uninstall)\b|\bgh\s+(?:release|pr\s+merge|issue\s+delete)\b/i.test(trimmed)) return false
  if (/\bcurl\b[^\n]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--request\s+(?:POST|PUT|DELETE|PATCH)|\s(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form|-T|--upload-file)\b)/i.test(trimmed)) return false
  const unquoted = trimmed.replace(/'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"/g, ' ')
  for (const match of unquoted.matchAll(/(?:\d+)?>>?\s*(&[12]|[^\s;&|)]*)/g)) {
    const target = match[1] ?? ''
    if (!/^(&[12]|\/dev\/null|\/tmp\/.*)$/i.test(target)) return false
  }
  return true
}

export interface BoardRunInput {
  task: BoardTask
  phase: 'work' | 'review' | 'execute'
  prompt: string
  /** The session's agent when it differs from task.agent, e.g. a department head. */
  agentName?: string
  /** Lets a department head split the instruction among these members. With `supplement`, a second, last round after reading their reports. */
  delegation?: { team: string; members: BoardAgent[]; supplement?: boolean }
  /** Lets the chief of staff route the instruction to these departments. */
  routing?: { teams: { name: string; description?: string; members: number }[] }
  /** What this session may still spend in USD before the department's stop line. */
  budgetUsd?: number
  /** The department this session works for. Its tool levels replace the default approval flow. */
  department?: BoardDepartmentContext
  approvedTools: string[]
  /** One-shot user-approved actions (e.g. Bash(...) / mcp__...) granted from a blocked card. */
  approvedActions?: string[]
  /** Bound to the account and scope authorized by the local board dispatcher. */
  readTodos?: () => Promise<string>
  /** A one-run, scope-bound lookup for a general agent task. */
  readMcpTodos?: () => Promise<string>
  /** When false, readMcpTodos is available on demand without requiring the session to call it. Defaults to true. */
  requireTodoLookup?: boolean
  withOwnership?: <T>(effect: () => Promise<T>) => Promise<T>
  resume?: string
  policyDir: string
  signal: AbortSignal
  onProgress(message: string, sessionId?: string): void
}

export interface BoardRunResult { text: string; blocked?: boolean; rejected?: boolean; assignments?: BoardAssignment[]; routes?: BoardRoute[]; costUsd?: number }

/** The SDK's estimate of what a session cost. A failed session carries it on the error. */
export function boardRunCost(error: unknown): number | undefined {
  const cost = (error as { costUsd?: unknown } | null)?.costUsd
  return typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : undefined
}

function expertAllows(agent: AgentSpec | undefined, names: string[]) {
  const matches = (list: string[] | undefined) => list?.some(item => names.some(name => item === name || item === name + '*' || item === name + '__*'))
  return !(agent?.tools && !matches(agent.tools)) && !matches(agent?.disallowedTools)
}

export async function runBoardAgent(input: BoardRunInput): Promise<BoardRunResult> {
  const { task, phase, signal, onProgress } = input
  const department = phase === 'execute' ? undefined : input.department
  signal.throwIfAborted()
  if (phase === 'work' && input.readTodos) {
    onProgress('앱의 할 일 목록 조회 · ' + (task.agent ? '지정 담당 ' + task.agent : '기본 담당'))
    try {
      const text = await input.readTodos()
      signal.throwIfAborted()
      if (typeof text !== 'string' || !text.trim()) throw new Error('조회 결과를 받지 못했습니다. 앱의 할 일 연결을 확인한 뒤 다시 시도하세요.')
      onProgress('앱의 할 일 조회 결과로 보고서 작성')
      return { text }
    } catch (error) {
      signal.throwIfAborted()
      const reason = error instanceof Error && error.message.trim() ? error.message : '앱의 할 일 연결을 확인한 뒤 다시 시도하세요.'
      onProgress('앱의 할 일 조회 중단')
      return { blocked: true, text: '## 할 일 조회 확인 필요\n\n' + reason }
    }
  }
  const policy = await readBoardPolicy(input.policyDir)
  const name = phase === 'review' ? task.review_agent : input.agentName ?? task.agent
  const agent = name ? (await definitions(task.cwd)).get(name) : undefined
  if (name && !agent) throw new Error('등록된 담당 에이전트를 찾지 못했습니다: ' + name)
  const remote = isRemote(task.cwd)
  const canonical = remote ? rfsRealpath : realpath
  const root = await canonical(task.cwd)
  const separator = remote ? '/' : sep
  const prefix = root.endsWith(separator) ? root : root + separator
  const target = async (path: string) => {
    const resolved = await canonical(path ? prefix + boardRelativePath(path) : root)
    if (resolved !== root && !resolved.startsWith(prefix)) throw new Error('작업 폴더 밖의 자료입니다.')
    return resolved
  }
  const grants = new Set(phase === 'execute' ? input.approvedTools : (input.approvedActions ?? []))
  const skillFirstTask = phase === 'work' && Array.isArray(task.skills)
  const notes = new Set<string>()
  const failedActions = new Set<string>()
  const outputs: string[] = []
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const blocked = (reason: string) => {
    notes.add(reason)
    onProgress('결재 필요 · ' + reason)
    controller.abort()
    throw new Error('결재 필요 · ' + reason)
  }
  const guarded = (toolName: string, command?: string) => {
    signal.throwIfAborted()
    controller.signal.throwIfAborted()
    if (!boardPermission(toolName, command, [...grants], policy)) blocked(toolName === 'Bash' ? 'Bash(' + command + ')' : toolName)
  }
  const reply = (value: string) => ({ content: [{ type: 'text' as const, text: value }] })
  const todoTool = 'mcp__jurisupport__list_tasks'
  let todoPages: string[] = []
  let todoSnapshot: string | undefined
  const pagesRead = new Set<number>()
  let lookupError = ''
  const listTasks = async (page: unknown = 1) => {
    signal.throwIfAborted()
    controller.signal.throwIfAborted()
    if (!input.readMcpTodos) return blocked(todoTool)
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1)
      return { ...reply('page에 1부터 시작하는 페이지 번호를 입력하세요.'), isError: true }
    try {
      const text = await input.readMcpTodos()
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      if (!text?.trim()) throw new Error('할일 조회 결과를 받지 못했습니다.')
      if (todoSnapshot !== undefined && text !== todoSnapshot) throw new Error('조회 중 할일 목록이 변경되었습니다. 다시 조회해 주세요.')
      if (todoSnapshot === undefined) {
        todoPages = todoMcpPages(text)
        todoSnapshot = text
      }
      if (page > todoPages.length) return { ...reply('마지막 페이지는 ' + todoPages.length + '입니다.'), isError: true }
      pagesRead.add(page)
      onProgress(`쥬리서포트 MCP · 승인한 범위의 미완료 할일 조회 · ${page}/${todoPages.length}페이지`)
      return reply(todoPages[page - 1])
    } catch (error) {
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      lookupError = error instanceof Error ? error.message : '쥬리서포트 연결 상태를 확인해 주세요.'
      return blocked(todoTool)
    }
  }
  const withOwnership = async <T>(effect: () => Promise<T>): Promise<T> => {
    if (!input.withOwnership) return effect()
    let entered = false
    try {
      return await input.withOwnership(() => {
        controller.signal.throwIfAborted()
        entered = true
        return effect()
      })
    } catch (error) {
      if (!entered) return blocked('배분 권한을 확인하지 못해 실행을 중단했습니다.')
      throw error
    }
  }
  let assignments: BoardAssignment[] | undefined
  const delegation = phase === 'work' ? input.delegation : undefined
  const memberNames = delegation?.members.map(member => member.name) ?? []
  const delegate = delegation && memberNames.length ? [tool('assign_members',
    '부서원에게 업무를 나눠 맡깁니다. 한 번만 호출하세요. 각 항목은 부서원 한 명이 독립 세션에서 수행하는 하위 업무가 됩니다. ' +
    '부서원은 대화 맥락을 모르므로 목표·참고 자료·범위·산출물 형식을 빠짐없이 적으세요. after에는 먼저 끝나야 하는 앞선 항목 번호(1부터)를 적으세요.', {
      assignments: z.array(z.object({ member: z.enum(memberNames as [string, ...string[]]), ...assignmentFields })).min(1).max(12)
    }, async ({ assignments: rows }) => {
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      if (assignments) return { ...reply('이미 배분했습니다. 배분 요약을 최종 답변으로 쓰고 끝내세요.'), isError: true }
      const form = assignmentForm(rows)
      if (typeof form === 'string') return { ...reply(form), isError: true }
      assignments = form.map((row, i) => ({ member: rows[i].member, ...row }))
      onProgress('부서장 배분 · ' + assignments.map(row => row.member + ' ' + row.title).join(' / ').slice(0, 1000))
      return reply(`${assignments.length}건을 부서원에게 배분합니다. 이 세션에서 하위 업무를 직접 수행하지 말고, 배분 요약을 최종 답변으로 쓰고 끝내세요.`)
    })] : []
  let routes: BoardRoute[] | undefined
  const routing = phase === 'work' ? input.routing : undefined
  const teamNames = routing?.teams.map(team => team.name) ?? []
  const route = routing && teamNames.length ? [tool('assign_departments',
    '대표의 지시를 부서에 맡깁니다. 한 번만 호출하세요. 각 항목은 그 부서장이 받는 부서 지시가 됩니다. 꼭 필요한 부서만 고르세요. ' +
    '앞 부서의 최종 보고서가 필요하면 after에 그 항목 번호(1부터)를 적으세요. 부서장은 대화 맥락을 모르므로 목표·참고 자료·범위·산출물 형식을 빠짐없이 적으세요.', {
      routes: z.array(z.object({ team: z.enum(teamNames as [string, ...string[]]), ...assignmentFields })).min(1).max(8)
    }, async ({ routes: rows }) => {
      signal.throwIfAborted()
      controller.signal.throwIfAborted()
      if (routes) return { ...reply('이미 배분했습니다. 배분 요약을 최종 답변으로 쓰고 끝내세요.'), isError: true }
      const form = assignmentForm(rows)
      if (typeof form === 'string') return { ...reply(form), isError: true }
      routes = form.map((row, i) => ({ team: rows[i].team, ...row }))
      onProgress('비서실장 배분 · ' + routes.map(row => row.team + ' ' + row.title).join(' / ').slice(0, 1000))
      return reply(`${routes.length}건을 부서에 배분합니다. 이 세션에서 업무를 직접 수행하지 말고, 배분 요약을 최종 답변으로 쓰고 끝내세요.`)
    })] : []
  const files = [
    ...delegate,
    ...route,
    tool('case_list', '작업 폴더 아래의 파일 목록을 조회합니다.', { path: z.string().default('') }, async ({ path }) => {
      guarded('case_list')
      const directory = await target(path)
      const entries = remote ? await rfsList(directory, { prefetch: false, followSymlinks: false })
        : (await readdir(directory, { withFileTypes: true })).filter(e => !e.isSymbolicLink()).map(e => ({ name: e.name, isDir: e.isDirectory() }))
      onProgress('폴더 조회 · ' + (path || '.'))
      return reply(entries.filter(e => !e.name.startsWith('.')).slice(0, 500).map(e => e.name + (e.isDir ? '/' : '')).join('\n'))
    }),
    tool('case_read', '작업 폴더의 문서를 읽습니다. 상대 경로를 입력하세요.', { path: z.string().min(1) }, async ({ path }) => {
      guarded('case_read')
      const document = await readWorkspaceDocument(await target(path))
      onProgress('파일 읽음 · ' + path)
      return reply(document.text + (document.truncated ? '\n[일부 생략]' : ''))
    }),
    tool('case_draft', '_업무산출물 폴더에 새 Markdown 또는 텍스트 초안을 저장합니다.', {
      name: z.string().regex(/^[\p{L}\p{N} _-]{1,80}\.(md|txt)$/u), text: z.string().max(500000)
    }, ({ name, text }) => withOwnership(async () => {
      guarded('case_draft')
      if (phase === 'review') blocked('검토 세션의 초안 작성')
      const directory = prefix + '_업무산출물'
      if (remote) await rfsMkdir(root, '_업무산출물').catch(async err => {
        if ((await rfsRealpath(directory).catch(() => '')) !== directory) throw err
      })
      else await mkdir(directory, { recursive: true })
      if (await canonical(directory) !== directory) throw new Error('산출물 폴더가 다른 경로에 연결되어 있습니다.')
      const path = directory + separator + task.id + '-' + name
      controller.signal.throwIfAborted()
      if (remote) await rfsWriteText(path, text, null)
      else await writeFile(path, text, { flag: 'wx', mode: 0o600 })
      const relPath = '_업무산출물/' + task.id + '-' + name
      outputs.push(relPath)
      onProgress('파일 작성 · ' + path)
      return reply('저장 완료 (보고서에 아래 상대 경로를 그대로 적으세요): ' + relPath)
    })),
    tool('request_action', 'Bash 또는 외부 MCP 도구를 요청합니다. 종류에 정확한 도구 이름을 입력하세요. 사용자 입력이 필요하면 AskUserQuestion과 question을 지정하세요.', {
      name: z.string().max(200), args: z.record(z.string(), z.unknown())
    }, async ({ name, args }) => {
      if (name === 'AskUserQuestion') blocked(String(args.question || '사용자 답변 필요').slice(0, 1000))
      if (phase === 'work' && (name === todoTool || name === 'mcp__jurisupport__list_todos')) return listTasks(args.page)
      if (department) {
        const key = name === 'Bash' ? 'bash' : name.startsWith('mcp__') ? 'mcp' : undefined
        if (!key || departmentAllowsTool(department, key) === 'off') {
          onProgress('부서 도구 권한 없음 · ' + name)
          return { ...reply(`「${department.team}」 부서는 현재 ‘읽기 · 초안만’ 권한으로 설정되어 있어 이 도구(${name})를 실행하지 않습니다. 조회·초안 작성까지만 수행하고, 필요한 조치는 보고서에 적어 주세요.`), isError: true }
        }
      }
      const command = typeof args.command === 'string' ? args.command : undefined
      const grant = name === 'Bash' ? `Bash(${command})` : name
      const safeBashAllowed =
        skillFirstTask &&
        name === 'Bash' &&
        typeof command === 'string' &&
        isSafeAnalysisBash(command)
      if (!safeBashAllowed) guarded(name, command)
      return withOwnership(async () => {
        controller.signal.throwIfAborted()
        if (!safeBashAllowed && !grants.delete(grant)) blocked(grant)
        onProgress((safeBashAllowed ? '분석 명령 실행 · ' : '승인된 실행 · ') + (name === 'Bash' && command ? command.slice(0, 120) : name))
        failedActions.add(grant)
        if (name === 'Bash' && command) {
          if (remote) {
            const output = await rfsBoardApprovedCommand(root, command, controller.signal)
            failedActions.delete(grant)
            return reply(output)
          }
          const result = await promisify(exec)(command, { cwd: root, env: cleanEnv(), timeout: 60000, signal: controller.signal, maxBuffer: 1024 * 1024 })
          failedActions.delete(grant)
          return reply(result.stdout + result.stderr)
        }
        const parts = /^mcp__([a-zA-Z0-9_-]+?)__([a-zA-Z0-9_-]+)$/.exec(name)
        const server = parts && Object.hasOwn(policy.mcpServers, parts[1]) ? policy.mcpServers[parts[1]] : undefined
        if (!parts || !server) return blocked('도구 서버 미등록 · ' + name)
        const client = new Client({ name: 'legal-terminal-board', version: '1' })
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers, redirect: 'error', signal: controller.signal } }))
          const result = await client.callTool({ name: parts[2], arguments: args }, undefined, { signal: controller.signal, timeout: 60000 })
          if (result.isError) throw new Error('승인된 도구에서 오류를 반환했습니다.')
          failedActions.delete(grant)
          return reply(JSON.stringify(result.content).slice(0, 50000))
        } finally { await client.close() }
      })
    })
  ]
  const sandbox = join(input.policyDir, 'sessions')
  await mkdir(sandbox, { recursive: true, mode: 0o700 })
  const tools = [...boardFileTools, 'request_action', ...(delegate.length ? ['assign_members'] : []), ...(route.length ? ['assign_departments'] : [])].map(n => 'mcp__board__' + n)
  if (phase === 'work') tools.push(todoTool)
  // korean-law comes from the user's enabled Claude Code plugin (preserving its Keychain user_config.api_key / LAW_OC).
  // Enabled by default for all Skill-First tasks and departments unless explicitly turned off.
  const deptPermission = department ? effectiveDepartmentPermission(department) : undefined
  const allowKoreanLaw =
    (skillFirstTask || (!!department && departmentAllowsTool(department, 'korean-law') === 'allow')) &&
    expertAllows(agent, ['korean-law', lawToolPrefix.slice(0, -2), 'mcp__korean-law'])
  let lawPlugin: string | undefined
  if (allowKoreanLaw) {
    // On SSH the plugin is the one the server's Claude Code has installed and enabled; its path is on the server.
    const plugins = remote ? await rfsBoardPluginAgents(task.cwd).catch(() => []) : await enabledClaudePlugins().catch(() => [])
    lawPlugin = plugins.find(plugin => plugin.name === 'korean-law')?.path
    if (!lawPlugin && department) onProgress((remote ? 'SSH 서버의 ' : '') + 'korean-law 플러그인이 설치되어 있지 않거나 꺼져 있습니다.')
  }
  const selectedSkillPrompts =
    skillFirstTask && task.skills?.length
      ? await readBoardSkillPrompts(task.cwd, task.skills).catch(() => [])
      : []
  // Load Claude user settings for Skill-First tasks and departments so installed plugins (korean-law with LAW_OC Keychain config),
  // skills, and read-only user MCP servers work identically to regular chats. Hooks stay disabled via managedSettings/settings.
  const useUserSettings = skillFirstTask || (!!department && (allowKoreanLaw || deptPermission === 'auto'))
  // legal-books and lbox: read-only services on this computer, wrapped as in-app tools so no skill script runs.
  const opened = (key: keyof typeof researchServices) =>
    (skillFirstTask || (!!department && departmentAllowsTool(department, key) === 'allow')) &&
    expertAllows(agent, [key, 'mcp__research'])
  const trimmed = (value: unknown) => JSON.stringify(value).slice(0, 50_000)
  const research = [
    ...(opened('legal-books') ? [tool('legal_books_search', '사무소 법률서적 166권을 하이브리드 검색합니다. 인용할 때는 결과의 cite를 그대로 쓰세요.', {
      query: z.string().min(1).max(500), top_k: z.number().int().min(1).max(10).default(8)
    }, async ({ query: text, top_k }) => {
      controller.signal.throwIfAborted()
      onProgress('legal-books 검색 · ' + text.slice(0, 100))
      try { return reply(trimmed(await researchPost(researchServices['legal-books'](), '/search', { query: text, top_k }, 60_000, controller.signal))) }
      catch (error) { return { ...reply('legal-books 서버에 연결하지 못했습니다(맥미니 터널 확인 필요): ' + (error instanceof Error ? error.message : String(error))), isError: true } }
    })] : []),
    ...(opened('lbox') ? [
      tool('lbox_search', 'lbox에서 판례를 검색합니다. 키워드 여러 개를 함께 넣을 수 있습니다.', {
        queries: z.array(z.string().min(1).max(200)).min(1).max(5), limit: z.number().int().min(1).max(20).default(10)
      }, async ({ queries, limit }) => {
        controller.signal.throwIfAborted()
        onProgress('lbox 검색 · ' + queries.join(', ').slice(0, 100))
        try { return reply(trimmed(await researchPost(researchServices.lbox(), '/search', { queries, limit, timeout: 120 }, 150_000, controller.signal))) }
        catch (error) { return { ...reply('lbox 서버에 연결하지 못했습니다(맥미니 lbox_server 확인 필요): ' + (error instanceof Error ? error.message : String(error))), isError: true } }
      }),
      tool('lbox_fetch', 'lbox 판례 전문을 읽습니다. lbox_search 결과의 URL을 넣으세요.', {
        urls: z.array(z.string().url().regex(/^https:\/\/lbox\.kr\//)).min(1).max(3), max_chars: z.number().int().min(1000).max(20_000).default(20_000)
      }, async ({ urls, max_chars }) => {
        controller.signal.throwIfAborted()
        onProgress('lbox 전문 조회 · ' + urls.length + '건')
        try { return reply(trimmed(await researchPost(researchServices.lbox(), '/fetch', { urls, max_chars, timeout: 120 }, 150_000, controller.signal))) }
        catch (error) { return { ...reply('lbox 서버에 연결하지 못했습니다(맥미니 lbox_server 확인 필요): ' + (error instanceof Error ? error.message : String(error))), isError: true } }
      })
    ] : [])
  ]
  const researchTools = research.map(entry => 'mcp__research__' + entry.name)
  const allowedTool = (toolName: string) => {
    if (tools.includes(toolName) || researchTools.includes(toolName)) return true
    if (allowKoreanLaw && isKoreanLawTool(toolName)) return true
    // In Skill-First or autonomous department mode, allow read-only user MCP tools (non-destructive lookups) without blocking.
    if (
      (skillFirstTask || (department && deptPermission === 'auto' && departmentAllowsTool(department, 'mcp') !== 'off')) &&
      toolName.startsWith('mcp__') &&
      !toolName.startsWith('mcp__board__') &&
      !toolName.startsWith('mcp__research__') &&
      !isDangerousMcpTool(toolName)
    ) {
      return true
    }
    return false
  }
  const binding = join(sandbox, task.id + '-' + phase + '.session')
  const sessionBinding = (id: string) => remote ? 'ssh:' + id : id
  if (input.resume && (await readFile(binding, 'utf8').catch(() => '')) !== sessionBinding(input.resume)) {
    throw new Error(remote ? '이전 세션을 이 SSH 서버와 연결할 수 없습니다. 기존 로컬 실행 기록을 확인한 뒤 ‘다시 대기열에 넣기’를 선택하세요.' : '이 업무에 연결된 세션을 확인할 수 없습니다.')
  }
  let remoteFailure: Error | undefined
  const transport = remote ? await prepareBoardRemoteClaude(root, error => { remoteFailure = error }) : {}

  let result = ''
  let sessionId = ''
  let costUsd: number | undefined
  let budgetStop = false
  const summaries = new Set<string>()
  const reviewFormat = phase === 'review' ? '\n검토 근거를 적고 맨 마지막 줄에 REVIEW: PASS 또는 REVIEW: REJECT를 쓰세요.' : ''
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const session = query({
      prompt: '다음 업무지시를 수행하고 최종 답변을 Markdown으로 작성하세요. 파일 경로는 case_list/read의 상대 경로를 사용하세요. 결재할 파일이 있으면 보고서의 “## 결재 대상 문서” 아래에 실제 작업 폴더 기준 경로를 한 줄에 하나씩 적으세요. 외부 작업 또는 사용자 답변이 필요하면 request_action을 호출하세요.\n' +
        input.prompt + reviewFormat + (phase === 'work' ? (input.readMcpTodos
          ? '\n승인한 범위의 현재 할일을 mcp__jurisupport__list_tasks로 조회한 뒤 그 결과를 사용해 원래 업무를 완료하세요.'
          : '\n쥬리서포트의 현재 할일이 필요하면 mcp__jurisupport__list_tasks를 사용하세요.') : '') +
        (phase === 'execute' ? '\n이 지시에 승인된 도구 목록: ' + JSON.stringify([...grants]) : '') +
        (delegate.length && delegation!.supplement ? '\n\n당신은 「' + delegation!.team + '」 부서장입니다. 위 부서원 보고서로 최종 보고서를 쓰기에 부족한 점이 분명하면, ' +
          'assign_members를 한 번만 호출해 보완 하위 업무를 낼 수 있습니다. 보완은 이번 한 번뿐이고 이후에는 바로 취합합니다. 충분하면 assign_members를 호출하지 말고 최종 보고서를 쓰세요. 부서원 목록:\n' +
          delegation!.members.map(member => '- ' + member.name + (member.description ? ' · ' + member.description : '')).join('\n') : '') +
        (route.length ? '\n\n당신은 비서실장입니다. 대표의 지시를 읽고 맡을 부서를 고르세요. 업무를 직접 수행하지 말고 assign_departments를 한 번 호출하세요. ' +
          '꼭 필요한 부서만 고르고, 여러 부서가 이어서 일해야 하면 after로 순서를 정하세요. 맞는 부서가 없으면 assign_departments를 호출하지 말고 그 이유만 적으세요. 부서 목록:\n' +
          routing!.teams.map(team => '- ' + team.name + ' · 부서원 ' + team.members + '명' + (team.description ? ' · ' + team.description : '')).join('\n') : '') +
        (delegate.length && !delegation!.supplement ? '\n\n당신은 「' + delegation!.team + '」 부서장입니다. 부서원 목록:\n' +
          delegation!.members.map(member => '- ' + member.name + (member.description ? ' · ' + member.description : '')).join('\n') +
          '\n여러 전문 분야가 필요하거나 단계가 나뉘는 업무는 assign_members를 한 번 호출해 부서원에게 나눠 맡기세요. ' +
          '이 업무에 꼭 필요한 부서원만 고르세요. 부서원 전원을 기본으로 부르지 마세요. ' +
          '부서원은 대화 맥락을 모르므로 각 항목에 목표·참고 자료·범위·산출물 형식을 빠짐없이 적으세요. ' +
          '부서원의 보고서가 모두 도착하면 당신이 다시 호출되어 취합합니다. ' +
          '혼자 처리할 수 있는 작은 업무면 assign_members를 호출하지 말고 직접 수행해 보고서를 작성하세요.' : '') +
        (selectedSkillPrompts.length
          ? '\n\n## 적용할 스킬 지침\n' + selectedSkillPrompts.map(s =>
              `### 스킬: ${s.name}${s.description ? ' — ' + s.description : ''}` + (s.body ? '\n' + s.body.slice(0, 12_000) : '')
            ).join('\n\n')
          : '') +
        (department?.role === 'single' && department.rules ? '\n\n## 부서 규칙 · ' + department.team + '\n' + department.rules : '') +
        (department?.role === 'head' && department.rules ? '\n\n## 부서 규칙 (참고, 부서원에게도 적용됨)\n' + department.rules : '') +
        (department?.role === 'head' && department.leadGuide ? '\n\n## 부서장 추가 지침\n' + department.leadGuide : '') +
        (lawPlugin || research.length ? '\n\n법률 판단의 근거는 ' + [lawPlugin && 'korean-law(' + lawToolPrefix + '*)', opened('legal-books') && 'legal_books_search', opened('lbox') && 'lbox_search·lbox_fetch'].filter(Boolean).join(', ') +
          ' 도구로 확인한 내용만 쓰고, 보고서에 법령명·조문·사건번호·서적 cite 같은 출처를 적으세요.' : ''),
      options: {
        ...transport, cwd: sandbox, env: cleanEnv(), pathToClaudeCodeExecutable: packagedClaudeAgentSdkExecutable(),
        abortController: controller, resume: input.resume,
        ...(agent ? { agent: agent.name, agents: { [agent.name]: {
          description: agent.description || agent.name,
          // Department rules come first so every member of the department follows them.
          prompt: (department?.role === 'member' && department.rules ? '## 부서 규칙 · ' + department.team + '\n\n' + department.rules + '\n\n---\n\n' : '') + agent.prompt,
          ...(agent.model && { model: agent.model }), ...(agent.effort !== undefined && { effort: agent.effort }),
          maxTurns: Math.min(agent.maxTurns ?? 40, 40)
        } } } : {}),
        ...(agent?.model && agent.model !== 'inherit'
          ? { model: agent.model }
          : !agent && task.model && task.model !== 'inherit'
            ? { model: task.model }
            : !agent && department?.defaultModel && department.defaultModel !== 'inherit'
              ? { model: department.defaultModel }
              : {}),
        ...(typeof agent?.effort === 'string' && { effort: agent.effort as EffortLevel }),
        // Load user settings for departments so installed plugins (e.g. korean-law@korean-law-marketplace with Keychain LAW_OC)
        // and user MCP servers work seamlessly without creating an unconfigured inline plugin shadow; canUseTool still guards destructive tools.
        tools: [], skills: [], plugins: [],
        settingSources: useUserSettings ? ['user'] : [],
        strictMcpConfig: !useUserSettings,
        managedSettings: { disableAllHooks: true }, agentProgressSummaries: true,
        settings: { disableAllHooks: true, disableSkillShellExecution: true, disableBundledSkills: true, autoMemoryEnabled: false }, maxTurns: Math.min(agent?.maxTurns ?? 40, 40),
        ...(input.budgetUsd !== undefined && { maxBudgetUsd: input.budgetUsd }),
        mcpServers: {
          board: createSdkMcpServer({ name: 'board', tools: files }),
          ...(research.length ? { research: createSdkMcpServer({ name: 'research', tools: research }) } : {}),
          ...(phase === 'work' ? { jurisupport: createSdkMcpServer({ name: 'jurisupport', tools: [
            tool('list_tasks', '승인 범위의 미완료 할일을 조회합니다. 응답에 nextPage 번호가 있으면 그 번호로 다시 호출해 모든 페이지를 확인하세요.',
              { page: z.number().int().positive().optional() }, ({ page }) => listTasks(page))
          ] }) } : {})
        },
        permissionMode: 'default',
        canUseTool: async name => allowedTool(name) ? { behavior: 'allow' } : blocked(name),
        onUserDialog: async req => blocked('사용자 응답 필요 · ' + req.dialogKind)
      }
    })
    try {
      for await (const message of session) {
        if ('session_id' in message && message.session_id && message.session_id !== sessionId) {
          sessionId = message.session_id
          await writeFile(binding, sessionBinding(sessionId), { mode: 0o600 })
          onProgress((remote ? 'SSH 서버에서 세션 시작 · ' : '세션 시작 · ') + (name || '기본 에이전트'), sessionId)
        }
        const summary = (message.type === 'tool_use_summary' ? message.summary
          : message.type === 'system' && message.subtype === 'task_progress' ? message.summary || message.description : '')?.slice(0, 500)
        if (summary && summaries.size < 100 && !summaries.has(summary)) {
          summaries.add(summary)
          onProgress(summary)
        }
        if (remote && message.type === 'assistant' && (message.error === 'authentication_failed' || message.error === 'oauth_org_not_allowed')) {
          throw new Error('SSH 서버의 Claude 인증을 확인하세요. 서버에서 claude auth login 후 다시 시도하세요.')
        }
        if (message.type === 'result') {
          if (Number.isFinite(message.total_cost_usd)) costUsd = message.total_cost_usd
          if (message.subtype === 'error_max_budget_usd') {
            budgetStop = true
            break
          }
          if (message.subtype !== 'success') throw new Error(message.errors.join('\n') || message.subtype)
          if (message.is_error) throw new Error(message.result)
          result = message.result
        }
      }
    } finally { session.close() }
  } catch (error) {
    if (costUsd && error && typeof error === 'object') Object.assign(error, { costUsd })
    if (!notes.size || signal.aborted) {
      if (remoteFailure && !signal.aborted) throw Object.assign(remoteFailure, costUsd ? { costUsd } : {})
      if (remote && error instanceof Error && /not logged in|authentication (?:failed|required)|invalid .*api.?key|please run .*login/i.test(error.message)) {
        throw new Error('SSH 서버의 Claude 인증을 확인하세요. 서버에서 claude auth login 후 다시 시도하세요.')
      }
      throw error
    }
  } finally { signal.removeEventListener('abort', cancel) }
  await rm(binding, { force: true })
  const spent = costUsd ? { costUsd } : {}
  if (budgetStop) {
    onProgress('비용 정지선 도달')
    return { blocked: true, ...spent, text: '## 비용 정지선 도달\n\n이 지시의 비용이 부서 정지선에 닿아 멈췄습니다. 이어서 하려면 부서 관리에서 정지선을 올린 뒤 다시 실행하세요.' +
      (result ? '\n\n' + result : '') + (outputs.length ? '\n\n' + outputs.map(p => '산출물 · ' + p).join('\n') : '') }
  }
  if (lookupError) return { blocked: true, text: '## 할 일 조회 확인 필요\n\n' + lookupError, ...spent }
  const mustReadTodos = input.requireTodoLookup !== false
  if (
    !notes.size &&
    phase === 'work' &&
    input.readMcpTodos &&
    ((mustReadTodos && (!todoPages.length || pagesRead.size !== todoPages.length)) ||
      (!mustReadTodos && pagesRead.size > 0 && pagesRead.size !== todoPages.length))
  ) {
    onProgress('결재 필요 · ' + todoTool)
    return { blocked: true, ...spent, text: '## 할 일 조회 확인 필요\n\n' + (pagesRead.size
      ? `담당자가 전체 ${todoPages.length}페이지 중 ${pagesRead.size}페이지만 확인했습니다. 다시 조회해 주세요.`
      : '담당자가 승인 범위의 할일 조회를 수행하지 않았습니다. 다시 조회해 주세요.') }
  }
  for (const action of failedActions) notes.add('실행 결과 확인 필요 · ' + action)
  if (notes.size) return { text: [result, ...outputs.map(p => '산출물 · ' + p), '## 결재 필요', ...notes].filter(Boolean).join('\n\n'), blocked: true, ...spent }
  if (assignments) return { text: result.trim() || assignments.length + '건 배분', assignments, ...spent }
  if (routes) return { text: result.trim() || routes.length + '건 배분', routes, ...spent }
  if (!result.trim()) throw Object.assign(new Error('에이전트가 보고서를 반환하지 않았습니다.'), spent)
  const verdict = phase === 'review' ? /(?:^|\n)REVIEW: (PASS|REJECT)\s*$/.exec(result) : null
  if (phase === 'review' && !verdict) throw Object.assign(new Error('검토 결과에서 승인 또는 반려 판정을 확인하지 못했습니다.'), spent)
  return { text: [result, ...outputs.map(p => '산출물 · ' + p)].join('\n'), rejected: verdict?.[1] === 'REJECT', ...spent }
}
