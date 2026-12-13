#!/usr/bin/env node
/**
 * One-command release helper for legal-terminal.
 *
 * Usage:
 *   node scripts/release.mjs                 # Bump patch, commit, tag, push (parallel CI + full verify, ~4-5m)
 *   node scripts/release.mjs --fast          # Bump patch with [fast-release] (packaging + smoke only, ~2.5-3.5m)
 *   node scripts/release.mjs --local-mac     # Build unpacked arm64 app locally and replace /Applications/legal-terminal.app (~30s)
 *   node scripts/release.mjs --bump minor    # Bump minor/major or explicit semver (e.g. 0.2.0)
 *   node scripts/release.mjs --skip-check    # Skip local typecheck before tagging
 *   node scripts/release.mjs --dry-run       # Print planned steps without modifying git
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

const hasFlag = (flag) => args.includes(flag)
const flagValue = (flag, fallback) => {
  const index = args.indexOf(flag)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const fast = hasFlag('--fast')
const localMac = hasFlag('--local-mac')
const skipCheck = hasFlag('--skip-check')
const dryRun = hasFlag('--dry-run')
const bump = flagValue('--bump', 'patch')

function run(cmd, cmdArgs, opts = {}) {
  const printable = [cmd, ...cmdArgs].join(' ')
  console.log(`\n$ ${printable}`)
  if (dryRun) return ''
  const res = spawnSync(cmd, cmdArgs, {
    cwd: root,
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8'
  })
  if (res.status !== 0) {
    if (opts.capture && res.stderr) process.stderr.write(res.stderr)
    process.exit(res.status ?? 1)
  }
  return opts.capture ? (res.stdout ?? '').trim() : ''
}

function gitOutput(cmdArgs) {
  return execFileSync('git', cmdArgs, { cwd: root, encoding: 'utf8' }).trim()
}

if (localMac) {
  if (process.platform !== 'darwin') {
    console.error('--local-mac is only supported on macOS.')
    process.exit(1)
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (!skipCheck) run('npm', ['run', 'typecheck'])
  run('npm', ['run', 'build'])
  run('npx', ['electron-builder', '--mac', 'dir', `--${arch}`, '--publish', 'never'])
  const builtApp = path.join(root, 'dist', arch === 'arm64' ? 'mac-arm64' : 'mac', 'legal-terminal.app')
  const targetApp = process.env.LEGAL_TERMINAL_INSTALL_DIR
    ? path.join(process.env.LEGAL_TERMINAL_INSTALL_DIR, 'legal-terminal.app')
    : '/Applications/legal-terminal.app'
  if (!dryRun && !fs.existsSync(builtApp)) {
    console.error(`Built app not found: ${builtApp}`)
    process.exit(1)
  }
  console.log(`\nInstalling ${builtApp} -> ${targetApp}`)
  if (!dryRun) {
    spawnSync('osascript', ['-e', 'tell application id "kr.lawpid.legalterminal" to quit'], { stdio: 'ignore' })
    fs.rmSync(targetApp, { recursive: true, force: true })
    run('ditto', [builtApp, targetApp])
    spawnSync('xattr', ['-dr', 'com.apple.quarantine', targetApp], { stdio: 'ignore' })
    if (process.env.LEGAL_TERMINAL_NO_OPEN !== '1') {
      spawnSync('open', [targetApp], { stdio: 'ignore' })
    }
  }
  console.log('Local macOS install complete.')
  process.exit(0)
}

const status = gitOutput(['status', '--porcelain'])
if (status) {
  console.error('Working tree is not clean. Commit or stash your changes before running release:\n')
  console.error(status)
  process.exit(1)
}

const branch = gitOutput(['branch', '--show-current'])
if (!branch) {
  console.error('Detached HEAD detected. Checkout a branch before releasing.')
  process.exit(1)
}

if (!skipCheck) {
  run('npm', ['run', 'typecheck'])
  run('node', ['scripts/verify-windows-installer.mjs'])
}

run('npm', ['version', bump, '--no-git-tag-version'])
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = dryRun ? `${pkg.version}-next` : pkg.version
const tag = `v${version}`
const commitMessage = fast ? `Release ${tag} [fast-release]` : `Release ${tag}`

run('git', ['add', 'package.json', 'package-lock.json'])
run('git', ['commit', '-m', commitMessage])
run('git', ['tag', tag])
run('git', ['push', 'origin', branch, tag])

console.log(`\nPushed ${tag} (${fast ? 'fast-release' : 'full parallel release'}) from ${branch}.`)
console.log('Watch progress: gh run watch')
