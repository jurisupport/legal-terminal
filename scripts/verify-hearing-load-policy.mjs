import assert from 'node:assert/strict'
import { shouldKeepPendingRecord } from '../src/renderer/src/hearing/loadPolicy.ts'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import ts from 'typescript'

assert.equal(shouldKeepPendingRecord(undefined, '/records/a.hearing.json'), true)
assert.equal(shouldKeepPendingRecord('/records/a.hearing.json', '/records/a.hearing.json'), true)
assert.equal(shouldKeepPendingRecord('/records/a.hearing.json', '/records/b.hearing.json'), false)

// Exercise the real SFTP resolver and IPC error mapping without a live server.
const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const remote = readFileSync(new URL('../src/main/remoteFs.ts', import.meta.url), 'utf8')
const resolver = remote.slice(remote.indexOf('function sameFsName('), remote.indexOf('async function readRemoteDir('))
const handler = main.slice(main.indexOf("ipcMain.handle('fs:stat'"), main.indexOf("ipcMain.handle('fs:readText'"))
const compiled = ts.transpileModule(resolver + handler, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const target = '/사건/.hearings/오늘.hearing.json'
async function checkStat(code, missingPart, listError) {
  let stat
  const sftp = {
    lstat(_path, done) { done(Object.assign(new Error('SFTP failure'), { code })) },
    readdir(dir, done) {
      if (listError) return done(listError)
      const part = target.slice(dir === '/' ? 1 : dir.normalize('NFC').length + 1).split('/')[0]
      done(null, part === missingPart ? [] : [{ filename: part.normalize('NFD') }])
    }
  }
  const request = (_sftp, fn) => new Promise((resolve, reject) =>
    fn((error, result) => error ? reject(error) : resolve(result)))
  const ipcMain = { handle(name, fn) { assert.equal(name, 'fs:stat'); stat = fn } }
  Function('exports', 'posix', 'sftpRequest', 'ipcMain', 'isRemote', 'sftp', compiled + `
    async function rfsStat() {
      const path = await resolveRemotePath(sftp, '${target}')
      return { path }
    }`)({}, posix, request, ipcMain, () => true, sftp)
  return stat(null, 'ssh://server' + target)
}
for (const part of ['.hearings', '오늘.hearing.json']) {
  const result = await checkStat(2, part)
  assert.equal(result.ok, false)
  assert.match(result.error, /원격 경로를 찾을 수 없습니다/)
  assert.equal(result.missing, true)
}
assert.equal((await checkStat(2)).path, target.normalize('NFD'))
assert.equal((await checkStat(3, '오늘.hearing.json')).missing, false)
assert.equal((await checkStat(2, undefined, new Error('SSH key file not found'))).missing, false)
console.log('remote hearing stat distinguishes missing paths, decomposed names and access failures')
