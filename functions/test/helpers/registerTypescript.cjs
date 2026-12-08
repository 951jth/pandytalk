// 테스트 프로세스에서만 TypeScript 소스를 메모리에서 변환합니다. lib 출력은 없습니다.
const fs = require('node:fs')
const Module = require('node:module')
const net = require('node:net')
const ts = require('typescript')

Module._extensions['.ts'] = (loadedModule, filename) => {
  const {outputText} = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      target: ts.ScriptTarget.ES2021,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  })
  loadedModule._compile(outputText, filename)
}

// SDK/검색 테스트는 명시적인 대역을 사용해야 합니다. 실수로 실제 API를 호출하면 실패합니다.
const rejectNetwork = () => {
  throw new Error('테스트에서 실제 네트워크 접근은 허용되지 않습니다. mock을 주입하세요.')
}
net.Socket.prototype.connect = rejectNetwork
global.fetch = rejectNetwork
