const assert = require('node:assert/strict')
const {test} = require('node:test')
const {requiresFunctions, detectFunctions, checksPassed} = require('./functions-ci.cjs')
const baseSha = 'a'.repeat(40)
const headSha = 'b'.repeat(40)

test('UI·문서만 바뀌면 Functions 검사가 불필요하다', () => {
  assert.equal(requiresFunctions(['app/features/chat/screen.tsx', 'README.md', 'docs/plan.md']), false)
  assert.equal(requiresFunctions([]), false)
})

test('서버·공유 검증 도구·워크플로우 변경은 검사한다', () => {
  for (const file of ['functions/src/index.ts', 'functions/test/a.test.ts',
    'functions/package-lock.json', 'functions/tsconfig.test.json', 'package.json', 'yarn.lock',
    '.npmrc', '.yarnrc.yml', '.yarn/releases/tool.cjs', '.eslintrc.js', 'eslint.config.mjs',
    'tsconfig.json', '.github/workflows/cd-update.yml', '.github/scripts/functions-ci.cjs']) {
    assert.equal(requiresFunctions([file]), true, file)
  }
})

test('PR은 merge-base 범위 및 삭제/rename의 이전 경로까지 검사한다', () => {
  const required = detectFunctions({eventName: 'pull_request', baseSha, headSha}, args => {
    assert.deepEqual(args, ['diff', '--name-only', '--no-renames', '-z', baseSha + '...' + headSha, '--'])
    return 'functions/src/removed.ts\0archive/new.ts\0docs/이름에 공백.md\0'
  })
  assert.equal(required, true)
})

test('push는 before/after 비교로 UI-only 변경을 생략한다', () => {
  assert.equal(detectFunctions({eventName: 'push', baseSha, headSha}, args => {
    assert.deepEqual(args, ['diff', '--name-only', '--no-renames', '-z', baseSha, headSha, '--'])
    return 'app/App.tsx\0'
  }), false)
})

test('수동 실행 및 최초 push는 서버 검사를 강제한다', () => {
  const neverDiff = () => {throw new Error('diff를 호출하면 안 됩니다.')}
  assert.equal(detectFunctions({eventName: 'workflow_dispatch'}, neverDiff), true)
  assert.equal(detectFunctions({eventName: 'push', baseSha: '0'.repeat(40), headSha}, neverDiff), true)
})

test('SHA/변경 감지 실패를 검사 생략으로 숨기지 않는다', () => {
  assert.throws(() => detectFunctions({eventName: 'pull_request', baseSha: '', headSha}))
  assert.throws(() => detectFunctions({eventName: 'push', baseSha, headSha}, () => {
    throw new Error('git diff failed')
  }), /git diff failed/)
})

test('최종 필수 검사는 의도된 서버 생략만 허용한다', () => {
  assert.equal(checksPassed({changes: 'success', app: 'success', required: 'false', functions: 'skipped'}), true)
  assert.equal(checksPassed({changes: 'success', app: 'success', required: 'true', functions: 'success'}), true)
  for (const functions of ['failure', 'cancelled', 'skipped', undefined]) {
    assert.equal(checksPassed({changes: 'success', app: 'success', required: 'true', functions}), false)
  }
  for (const app of ['failure', 'cancelled', 'skipped']) {
    assert.equal(checksPassed({changes: 'success', app, required: 'false', functions: 'skipped'}), false)
  }
  assert.equal(checksPassed({changes: 'failure', app: 'success', required: 'false', functions: 'skipped'}), false)
  assert.equal(checksPassed({changes: 'success', app: 'success', required: '', functions: 'skipped'}), false)
  assert.equal(checksPassed({changes: 'success', app: 'success', required: 'false', functions: 'failure'}), false)
})
