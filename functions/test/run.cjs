const fs = require('node:fs')
const path = require('node:path')
const {spawnSync} = require('node:child_process')

const findTests = directory => fs.readdirSync(directory, {withFileTypes: true})
  .flatMap(entry => {
    const filename = path.join(directory, entry.name)
    return entry.isDirectory()
      ? findTests(filename)
      : entry.name.endsWith('.test.ts') ? [filename] : []
  })

const tests = findTests(__dirname).sort()
if (tests.length === 0) throw new Error('서버 테스트 파일이 없습니다.')
const result = spawnSync(process.execPath, [
  '--require', path.join(__dirname, 'helpers/registerTypescript.cjs'),
  '--test', ...tests,
], {stdio: 'inherit'})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
