import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
rmSync('dist', { recursive: true, force: true })
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc')], { stdio: 'inherit' })
cpSync('src/extension', 'dist/extension', {recursive:true})
// ESM facades preserve a single runtime / class identity when a host uses both module systems.
for (const { require: cjs, import: esm } of Object.values(pkg.exports)) {
  const names = Object.keys(require('../' + cjs))
  writeFileSync(esm, "import runtime from './index.js'\nexport const { " + names.join(', ') + " } = runtime\n")
}
