import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { rateLimitLabel } from '../src/renderer/src/agent/rateLimitDisplay.ts'

// Exercise real event handling and CLI protocol without a live account or SSH host.
const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../src/main/agent/agent-service.ts', import.meta.url), 'utf8')
const probes = []
function spawn(bin, args) {
  const proc = Object.assign(new EventEmitter(), {
    bin, args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  })
  probes.push(proc)
  return proc
}
const api = {}
runInNewContext(ts.transpileModule(source + '\nexport { rememberRateLimitUsage, emitAuthStatus };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText, {
  exports: api, process, Buffer,
  require(name) {
    if (name === 'child_process') return { spawn }
    if (name === '../jurisupport') return { onAgentMcpAccountChange() {} }
    if (name === '../sshOptions') return { buildSshArgs: ssh => [ssh.host] }
    if (name.startsWith('.') || name === '@anthropic-ai/claude-agent-sdk') return {}
    return require(name)
  }
})
const {
  claudeUsageRateLimitType,
  shouldRefreshClaudeUsageSummaryForContextUsage,
  shouldRefreshClaudeUsageSummaryForRateLimit
} = api

assert.equal(claudeUsageRateLimitType('Week (Fable)'), 'seven_day_fable')

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit(
    'claude',
    { rateLimitType: 'seven_day', remainingPercent: 12 },
    ['seven_day']
  ),
  true,
  'a seven-day event must probe /usage when the five-hour limit has not been seen yet'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit(
    'claude',
    { rateLimitType: 'seven_day', remainingPercent: 12 },
    ['five_hour', 'seven_day']
  ),
  false,
  'a seven-day event should not probe again when the five-hour limit is already known'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit(
    'claude',
    { rateLimitType: 'five_hour', remainingPercent: 80 },
    ['five_hour']
  ),
  true,
  'a five-hour event alone must fetch the weekly limit'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit('claude', { rateLimitType: 'five_hour', remainingPercent: 80 },
    ['five_hour', 'seven_day_opus']),
  true,
  'a model-specific window does not supply the overall weekly limit'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit('claude', { rateLimitType: 'five_hour', remainingPercent: 80 },
    ['five_hour', 'seven_day']),
  false,
  'both plan windows are already known'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit(
    'claude',
    { rateLimitType: 'five_hour' },
    ['five_hour']
  ),
  true,
  'events without utilization still need /usage to fill the displayed remaining percent'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit(
    'codex',
    { rateLimitType: 'seven_day', remainingPercent: 12 },
    ['seven_day']
  ),
  false,
  'Codex rate limits are handled by the Codex app-server path'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForRateLimit(
    'claude',
    { rateLimitType: 'overage' },
    ['overage']
  ),
  false,
  'overage status alone should not run the Claude /usage fallback'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForContextUsage('claude', { totalTokens: 19_999 }, undefined, 20_000),
  false,
  'short Claude conversations should not spawn /usage probes just because context is being polled'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForContextUsage('claude', { totalTokens: 20_000 }, undefined, 20_000),
  true,
  'Claude usage should refresh once the context reaches the first configured token interval'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForContextUsage('claude', { totalTokens: 35_000 }, 20_000, 20_000),
  false,
  'Claude usage should wait until the next full token interval before probing again'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForContextUsage('claude', { totalTokens: 40_000 }, 20_000, 20_000),
  true,
  'Claude usage should refresh again after another full context token interval'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForContextUsage('claude', { totalTokens: 40_000 }, 60_000, 20_000),
  false,
  'Claude usage should not probe just because compaction lowered the context token count'
)

assert.equal(
  shouldRefreshClaudeUsageSummaryForContextUsage('codex', { totalTokens: 40_000 }, undefined, 20_000),
  false,
  'Codex usage updates arrive through the Codex app-server notifications'
)

function sessionFor(source) {
  const events = []
  return {
    provider: 'claude', source, ssh: source === 'ssh' ? { host: 'test-host' } : undefined,
    id: source, queue: [], events,
    viewers: new Map([[1, { isDestroyed: () => false, send: (_, event) => events.push(event) }]])
  }
}
function respond(proc, body) {
  const request = JSON.parse(proc.stdin.read().toString())
  assert.deepEqual(request.request, { subtype: 'get_usage', skip_behaviors: true })
  const response = { request_id: request.request_id, subtype: 'success', response: body }
  proc.stdout.write(JSON.stringify({ type: 'control_response', response }))
  proc.emit('close', 0)
}

const local = sessionFor('local')
api.emitAuthStatus(local, 'authenticated')
assert.equal(probes.length, 1)
assert.ok(probes[0].args.includes('--input-format'))
api.rememberRateLimitUsage(local, { rateLimitType: 'five_hour', utilization: 0.2 })
assert.equal(probes.length, 1, 'coalesce concurrent checks')
const reset = new Date(Date.now() + 86400000).toISOString()
respond(probes[0], { rate_limits_available: true, rate_limits: {
  five_hour: { utilization: 20 }, seven_day: { utilization: 1, resets_at: reset },
  seven_day_sonnet: null, model_scoped: [{ display_name: 'Fable', utilization: 100 }]
} })
const limits = local.events.at(-1).rateLimits
assert.deepEqual(Array.from(limits, limit => limit.remainingPercent), [80, 99, 0])
assert.match(rateLimitLabel(limits[1]), /^7일 한도 잔여 99% · 갱신 /)
assert.equal(limits[1].resetsAt, Date.parse(reset))
assert.equal(probes.length, 1)

const remote = sessionFor('ssh')
api.rememberRateLimitUsage(remote, { rateLimitType: 'five_hour', utilization: 0.3 })
assert.equal(probes.length, 2)
assert.equal(probes[1].args[0], 'test-host')
respond(probes[1], { rate_limits: { five_hour: { utilization: 30 }, seven_day: { utilization: null } } })
assert.equal(remote.rateLimitUsages.has('seven_day'), false)
assert.match(probes[2].args.at(-1), /\/usage/)
probes[2].stdout.write(JSON.stringify({ type: 'result', result: 'Current week (all models): 88% used' }) + '\n')
probes[2].emit('close', 0)
assert.equal(remote.rateLimitUsages.get('seven_day').remainingPercent, 12)
assert.equal(remote.rateLimitUsages.get('five_hour').remainingPercent, 70)

const unavailable = sessionFor('local')
api.emitAuthStatus(unavailable, 'authenticated')
respond(probes[3], { rate_limits_available: false, rate_limits: null })
api.rememberRateLimitUsage(unavailable, { rateLimitType: 'five_hour', utilization: 0 })
assert.equal(probes.length, 4, 'respect cooldown even when plan limits are unavailable')
assert.equal(unavailable.rateLimitUsages.has('seven_day'), false, 'never invent a weekly percentage')
// A long conversation can keep receiving only five-hour events.
local.claudeUsageProbeLastAt -= 61_000
local.rateLimitUsages.get('seven_day').updatedAt -= 61_000
api.rememberRateLimitUsage(local, { rateLimitType: 'five_hour', utilization: 0.3 })
assert.equal(probes.length, 5, 'refresh an older weekly reading on new activity after cooldown')
respond(probes[4], { rate_limits: { five_hour: { utilization: 30 }, seven_day: { utilization: 100 } } })
assert.equal(local.rateLimitUsages.get('seven_day').remainingPercent, 0)
assert.equal(local.rateLimitUsages.get('seven_day').status, 'rejected')
console.log('agent rate limits ok')
