const {execFileSync} = require('node:child_process')
const fs = require('node:fs')

// 서버 소스 외에도 서버 검사에 사용하는 루트 도구·의존성 변경을 포함합니다.
const sharedFiles = new Set([
  'package.json', 'yarn.lock', 'package-lock.json',
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnp.cjs',
  '.nvmrc', '.node-version', '.tool-versions', '.eslintignore',
  '.github/workflows/cd-update.yml',
])

function requiresFunctions(files) {
  return files.some(file => file.startsWith('functions/') ||
    file.startsWith('.github/scripts/') || file.startsWith('.yarn/') ||
    sharedFiles.has(file) || /^\.eslintrc(?:\..+)?$/.test(file) ||
    /^eslint\.config\.[^/]+$/.test(file) || /^tsconfig(?:\.[^/]+)?\.json$/.test(file))
}

function detectFunctions({eventName, baseSha, headSha}, git = args =>
  execFileSync('git', args, {encoding: 'utf8'})) {
  // 수동 실행과 비교 기준이 없는 최초 push는 보수적으로 전체 서버 검사를 합니다.
  if (eventName === 'workflow_dispatch') return true
  if (!['pull_request', 'push'].includes(eventName)) throw new Error('지원하지 않는 CI 이벤트')
  if (eventName === 'push' && /^0{40}$/.test(baseSha || '')) return true
  if (![baseSha, headSha].every(sha => /^[a-f0-9]{40}$/i.test(sha || ''))) {
    throw new Error('변경 경로 비교 SHA가 올바르지 않습니다.')
  }
  // 이름 변경도 이전 경로의 삭제와 새 경로의 추가로 검사합니다.
  const range = eventName === 'pull_request'
    ? [baseSha + '...' + headSha]
    : [baseSha, headSha]
  const changed = git(['diff', '--name-only', '--no-renames', '-z', ...range, '--'])
  return requiresFunctions(changed.split('\0').filter(Boolean))
}

function checksPassed({changes, app, required, functions}) {
  return changes === 'success' && app === 'success' &&
    ((required === 'true' && functions === 'success') ||
      (required === 'false' && functions === 'skipped'))
}

if (require.main === module) {
  if (process.argv[2] === 'gate') {
    const result = {
      changes: process.env.CHANGES_RESULT,
      app: process.env.CHECKS_RESULT,
      required: process.env.FUNCTIONS_REQUIRED,
      functions: process.env.FUNCTIONS_CHECKS_RESULT,
    }
    console.log('CI 검사 결과:', result)
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, JSON.stringify(result) + '\n')
    }
    if (!checksPassed(result)) {
      console.error('::error::필요한 앱·Functions 검사 또는 변경 경로 감지가 통과하지 않았습니다.')
      process.exitCode = 1
    }
  } else {
    const required = detectFunctions({
      eventName: process.env.CI_EVENT_NAME,
      baseSha: process.env.CI_BASE_SHA,
      headSha: process.env.CI_HEAD_SHA,
    })
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'functions=' + required + '\n')
    console.log('Functions 검사 필요:', required)
  }
}

module.exports = {requiresFunctions, detectFunctions, checksPassed}
