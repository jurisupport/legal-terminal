// Discovery and CRUD for Claude Code skills (~/.claude/skills/<name>/SKILL.md and enabled plugin skills)
// on the machine that runs the workspace (local or SSH).
import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dump, JSON_SCHEMA, load } from 'js-yaml'
import type { BoardSkill, BoardSkillFile } from '../shared/workBoard'

const namePattern = /^[\p{L}\d_-]{1,80}$/u
const maxBodyChars = 30_000

function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

function parseSkillMarkdown(folderName: string, raw: string): { name: string; description: string; body: string } {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(raw)
  if (fm) {
    try {
      const data = load(fm[1], { schema: JSON_SCHEMA }) as Record<string, unknown> | null
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : folderName
        const description = typeof data.description === 'string' ? data.description.trim().replace(/\s+/g, ' ') : ''
        return { name, description, body: fm[2].trim() }
      }
    } catch { /* fall through to plain markdown summary */ }
  }
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const firstHeading = lines.find(l => l.startsWith('#'))?.replace(/^#+\s*/, '')
  const firstPara = lines.find(l => !l.startsWith('#') && !l.startsWith('---'))
  return {
    name: folderName,
    description: (firstPara || firstHeading || '').slice(0, 200),
    body: raw.trim()
  }
}

async function scanLocalSkillsDir(
  dir: string,
  source: 'user' | 'plugin',
  pluginName?: string
): Promise<{ skill: BoardSkill; body: string }[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const results: { skill: BoardSkill; body: string }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'synced') continue
    const skillMd = join(dir, entry.name, 'SKILL.md')
    const raw = await readFile(skillMd, 'utf8').catch(() => null)
    if (!raw) continue
    const parsed = parseSkillMarkdown(entry.name, raw)
    results.push({
      skill: {
        name: entry.name,
        description: parsed.description || parsed.name,
        source,
        ...(pluginName ? { pluginName } : {}),
        editable: source === 'user'
      },
      body: parsed.body
    })
  }
  return results
}

async function loadLocalSkills(): Promise<{ skill: BoardSkill; body: string }[]> {
  const config = claudeConfigDir()
  const found = await scanLocalSkillsDir(join(config, 'skills'), 'user')
  // Also include enabled Claude Code plugins (e.g. korean-law) and their bundled skills.
  const readJson = async (p: string): Promise<Record<string, unknown>> => {
    try { return JSON.parse(await readFile(p, 'utf8')) } catch { return {} }
  }
  const installed = (await readJson(join(config, 'plugins', 'installed_plugins.json'))).plugins
  const enabled = (await readJson(join(config, 'settings.json'))).enabledPlugins as Record<string, unknown> | undefined
  for (const [key, value] of Object.entries(installed && typeof installed === 'object' ? installed : {})) {
    const pluginName = key.split('@')[0]
    const entry = (Array.isArray(value) ? value : [value]).find(row => typeof row?.installPath === 'string')
    if (enabled?.[key] !== true || !entry) continue
    const pluginSkills = await scanLocalSkillsDir(join(entry.installPath, 'skills'), 'plugin', pluginName)
    found.push(...pluginSkills)
    const manifest = await readJson(join(entry.installPath, '.claude-plugin', 'plugin.json'))
    if (typeof manifest.description === 'string' && manifest.description.trim() && !found.some(item => item.skill.name === pluginName)) {
      found.push({
        skill: {
          name: pluginName,
          description: manifest.description.trim().slice(0, 220),
          source: 'plugin',
          pluginName,
          editable: false
        },
        body: ''
      })
    }
  }
  return found
}

async function loadAllSkillsWithBody(workspace: string): Promise<{ skill: BoardSkill; body: string }[]> {
  if (workspace.startsWith('ssh://')) {
    const fs = await import('./remoteFs')
    const rawEntries = await fs.rfsBoardSkills(workspace).catch(() => [])
    return rawEntries.map((entry) => {
      const parsed = parseSkillMarkdown(entry.name, entry.text)
      return {
        skill: {
          name: entry.name,
          description: parsed.description || parsed.name,
          source: entry.source,
          ...(entry.pluginName ? { pluginName: entry.pluginName } : {}),
          editable: entry.source === 'user'
        },
        body: parsed.body
      }
    })
  }
  return loadLocalSkills()
}

/** Lists installed skills for a workspace (local or SSH), user skills first, sorted alphabetically. */
export async function listBoardSkills(workspace: string): Promise<BoardSkill[]> {
  const entries = await loadAllSkillsWithBody(workspace)
  const dedup = new Map<string, BoardSkill>()
  for (const { skill } of entries) {
    if (!dedup.has(skill.name) || skill.source === 'user') dedup.set(skill.name, skill)
  }
  return [...dedup.values()].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'user' ? -1 : 1
    return a.name.localeCompare(b.name, 'ko')
  })
}

/** Loads the full prompt instructions of selected skills so WorkBoard can highlight and apply them directly. */
export async function readBoardSkillPrompts(
  workspace: string,
  names: readonly string[]
): Promise<{ name: string; description: string; body: string }[]> {
  if (!names.length) return []
  const wanted = new Set(names.map(n => n.trim()).filter(Boolean))
  const entries = await loadAllSkillsWithBody(workspace).catch(() => [])
  const out: { name: string; description: string; body: string }[] = []
  for (const name of wanted) {
    const match = entries.find(e => e.skill.name === name)
    if (match) out.push({ name: match.skill.name, description: match.skill.description, body: match.body })
  }
  return out
}

function checkSkillName(name: unknown): string {
  if (typeof name !== 'string' || !namePattern.test(name.trim())) {
    throw new Error('스킬 이름은 한글·영문·숫자·-·_ 로 80자 이내로 적어 주세요.')
  }
  return name.trim()
}

export async function readBoardSkillFile(workspace: string, name: string): Promise<BoardSkillFile> {
  const safeName = checkSkillName(name)
  let raw: string | null = null
  if (workspace.startsWith('ssh://')) {
    const fs = await import('./remoteFs')
    const root = await fs.rfsBoardSkillDirectory(workspace)
    const { profileId, path } = fs.parseRemote(root)
    const uri = fs.makeRemote(profileId, `${path}/${safeName}/SKILL.md`)
    const info = await fs.rfsBoardStat(uri)
    if (info && !info.directory && info.size <= 256 * 1024) raw = await fs.rfsReadBoardText(uri)
  } else {
    const filePath = join(claudeConfigDir(), 'skills', safeName, 'SKILL.md')
    const info = await stat(filePath).catch(() => null)
    if (info?.isFile() && info.size <= 256 * 1024) raw = await readFile(filePath, 'utf8')
  }
  if (raw === null) throw new Error('스킬 파일을 찾을 수 없습니다: ' + safeName)
  const parsed = parseSkillMarkdown(safeName, raw)
  return { name: safeName, description: parsed.description, body: parsed.body }
}

export async function writeBoardSkillFile(workspace: string, input: unknown, mode: 'create' | 'update'): Promise<void> {
  if (!input || typeof input !== 'object') throw new Error('스킬 내용을 확인해 주세요.')
  const v = input as Record<string, unknown>
  const name = checkSkillName(v.name)
  const description = typeof v.description === 'string' ? v.description.trim().replace(/\s+/g, ' ') : ''
  if (!description || description.length > 500) throw new Error('스킬 설명을 500자 이내로 적어 주세요.')
  const body = typeof v.body === 'string' ? v.body.replace(/\r\n/g, '\n').trim() : ''
  if (!body || body.length > maxBodyChars) throw new Error(`스킬 지침을 ${maxBodyChars.toLocaleString()}자 이내로 적어 주세요.`)
  const head = dump({ name, description }, { lineWidth: -1, noRefs: true }).trimEnd()
  const content = `---\n${head}\n---\n\n${body}\n`

  if (workspace.startsWith('ssh://')) {
    const fs = await import('./remoteFs')
    const root = await fs.rfsBoardSkillDirectory(workspace)
    const { profileId, path } = fs.parseRemote(root)
    const skillsDirStat = await fs.rfsBoardStat(root)
    if (!skillsDirStat) {
      const parent = path.slice(0, path.lastIndexOf('/')) || '/'
      await fs.rfsMkdir(fs.makeRemote(profileId, parent), 'skills')
    }
    const skillDirUri = fs.makeRemote(profileId, `${path}/${name}`)
    const skillDirStat = await fs.rfsBoardStat(skillDirUri)
    const fileUri = fs.makeRemote(profileId, `${path}/${name}/SKILL.md`)
    const existing = await fs.rfsBoardStat(fileUri)
    if (mode === 'create' && existing) throw new Error('같은 이름의 스킬이 이미 있습니다: ' + name)
    if (mode === 'update' && !existing) throw new Error('수정할 스킬을 찾을 수 없습니다: ' + name)
    if (!skillDirStat) await fs.rfsMkdir(root, name)
    await fs.rfsWriteText(fileUri, content, undefined, false)
    await fs.rfsForgetBoardSkills(workspace)
    return
  }

  const skillDir = join(claudeConfigDir(), 'skills', name)
  const filePath = join(skillDir, 'SKILL.md')
  const existing = await stat(filePath).catch(() => null)
  if (mode === 'create' && existing) throw new Error('같은 이름의 스킬이 이미 있습니다: ' + name)
  if (mode === 'update' && !existing) throw new Error('수정할 스킬을 찾을 수 없습니다: ' + name)
  await mkdir(skillDir, { recursive: true, mode: 0o700 })
  const tmp = join(skillDir, '.skill-' + randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx', 0o600)
  try { await handle.writeFile(content); await handle.sync() } finally { await handle.close() }
  await rename(tmp, filePath)
}

export async function removeBoardSkillFile(workspace: string, name: string): Promise<void> {
  const safeName = checkSkillName(name)
  if (workspace.startsWith('ssh://')) {
    const fs = await import('./remoteFs')
    const root = await fs.rfsBoardSkillDirectory(workspace)
    const { profileId, path } = fs.parseRemote(root)
    await fs.rfsDelete(fs.makeRemote(profileId, `${path}/${safeName}/SKILL.md`))
    await fs.rfsForgetBoardSkills(workspace)
    return
  }
  await rm(join(claudeConfigDir(), 'skills', safeName), { recursive: true, force: true })
}
