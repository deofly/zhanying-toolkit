import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const typecheckOnly = process.argv.includes('--typecheck');

function hasModule(name) {
  try {
    require.resolve(name, { paths: [root, resolve(root, '../..')] });
    return true;
  } catch {
    return false;
  }
}

const hasReact = hasModule('react') && hasModule('@types/react/package.json');
const hasSharp = hasModule('sharp');

const baseFiles = ['src/index.ts', 'src/protocol.ts', 'src/behaviorCheck.ts', 'src/store.ts', 'src/dom.ts'];
if (hasSharp) {
  baseFiles.push('src/puzzleRenderer.ts', 'src/server.ts');
}
if (hasReact) {
  baseFiles.push('src/react.tsx');
}

const tscBin = require.resolve('typescript/bin/tsc', { paths: [root, resolve(root, '../..')] });

function runTsc(extraArgs) {
  const result = spawnSync(process.execPath, [tscBin, ...extraArgs], {
    cwd: root,
    stdio: 'inherit'
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function writeTempConfig(filename, compilerOptions) {
  const fullPath = resolve(root, filename);
  writeFileSync(
    fullPath,
    `${JSON.stringify({ compilerOptions, files: baseFiles }, null, 2)}\n`
  );
  return fullPath;
}

const commonOptions = {
  target: 'ES2020',
  strict: true,
  esModuleInterop: true,
  resolveJsonModule: true,
  skipLibCheck: true,
  forceConsistentCasingInFileNames: true,
  jsx: 'react-jsx',
  lib: ['ES2020', 'DOM', 'DOM.Iterable'],
  rootDir: 'src'
};

if (typecheckOnly) {
  const tmp = writeTempConfig('.tsconfig.check.tmp.json', {
    ...commonOptions,
    module: 'CommonJS',
    moduleResolution: 'node',
    noEmit: true
  });
  try {
    runTsc(['-p', tmp]);
  } finally {
    rmSync(tmp, { force: true });
  }
  process.exit(0);
}

const cjsTmp = writeTempConfig('.tsconfig.cjs.tmp.json', {
  ...commonOptions,
  module: 'CommonJS',
  moduleResolution: 'node',
  declaration: true,
  outDir: 'dist'
});

const esmTmp = writeTempConfig('.tsconfig.esm.tmp.json', {
  ...commonOptions,
  module: 'ESNext',
  moduleResolution: 'Bundler',
  declaration: false,
  outDir: 'dist/esm'
});

try {
  runTsc(['-p', cjsTmp]);
  runTsc(['-p', esmTmp]);
  mkdirSync(resolve(root, 'dist/esm'), { recursive: true });
  writeFileSync(
    resolve(root, 'dist/esm/package.json'),
    `${JSON.stringify({ type: 'module' })}\n`
  );
} finally {
  rmSync(cjsTmp, { force: true });
  rmSync(esmTmp, { force: true });
}
