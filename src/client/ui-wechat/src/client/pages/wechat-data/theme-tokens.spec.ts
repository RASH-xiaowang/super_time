/**
 * 令牌引用门禁：CSS 里不许出现「从未定义、且没有兜底值」的 `--nm-*`。
 * 未定义时声明会在计算期失效：例如菜单背景透明、边框消失（知识库曾踩过）。
 *
 * 源码与产物各查各的：默认检查不读上一次生成的 ui-dist；验收新产物时，
 * 先 build:ui，再设 SUPERTIME_COMPILED_CSS_DIR 指向这次的输出目录跑本 spec。
 * 产物不能给源码补定义，源码里未被打包的定义也不能给产物兜底。
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import postcss from 'postcss'
import { describe, expect, it } from 'vitest'

const CLIENT_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url))
const SKIP_DIRS = new Set(['node_modules', 'ui-dist', '.git'])

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) return cssFiles(path)
    return entry.isFile() && entry.name.endsWith('.css') ? [path] : []
  })
}

function scanTokens(root: string): { definitions: number; references: number; dangling: string[] } {
  const defined = new Set<string>()
  const refs: Array<{ token: string; at: string }> = []
  for (const file of cssFiles(root)) {
    const path = relative(root, file).replaceAll('\\', '/')
    postcss.parse(readFileSync(file, 'utf8'), { from: file }).walkDecls((decl) => {
      if (decl.prop.startsWith('--nm-')) defined.add(decl.prop)
      // 只匹配不带兜底的 var()，但兜底里的内层 var() 仍要查。
      for (const match of decl.value.matchAll(/\bvar\(\s*(--nm-[a-z0-9-]+)\s*\)/g)) {
        if (match[1]) refs.push({ token: match[1], at: `${path}:${decl.source?.start?.line ?? 1}` })
      }
    })
  }
  return {
    definitions: defined.size,
    references: refs.length,
    dangling: refs.filter(({ token }) => !defined.has(token)).map(({ token, at }) => `${at} 引用了未定义的 ${token}`),
  }
}

function verifyTokens(root: string): void {
  const result = scanTokens(root)
  expect(result.definitions, `${root} 未扫到主题令牌定义`).toBeGreaterThan(50)
  expect(result.references, `${root} 未扫到足够的主题令牌引用`).toBeGreaterThan(50)
  expect(result.dangling, '这些声明会静默失效：\n' + result.dangling.join('\n')).toEqual([])
}

const compiledDir = process.env.SUPERTIME_COMPILED_CSS_DIR

describe('主题令牌引用', () => {
  it('源码 CSS 里不存在「未定义且无兜底」的 --nm-* 引用', () => {
    verifyTokens(CLIENT_ROOT)
  })

  it.runIf(Boolean(compiledDir))('新编译的 CSS 资产包含自身所需的主题令牌定义', () => {
    verifyTokens(resolve(compiledDir!))
  })

  it('扫描源码和产物时互不借用定义，并能抓住多行引用或坏掉的嵌套兜底', () => {
    const root = mkdtempSync(join(tmpdir(), 'theme-tokens-'))
    try {
      const build = join(root, 'ui-dist')
      mkdirSync(build)
      writeFileSync(join(root, 'source.css'), [
        '/* --nm-stale: white; */',
        ':root { --nm-source: white; }',
        '.primary { color: var(',
        '  --nm-stale',
        '); }',
        '.fallback { color: var(--nm-optional, transparent); }',
        '.nested { color: var(--nm-optional, var(--nm-missing)); }',
        '.valid { color: var(--nm-source); }',
      ].join('\n'))
      writeFileSync(join(build, 'built.css'), ':root{--nm-stale:white}.built{color:var(--nm-source)}')
      expect(scanTokens(root).dangling).toEqual([
        'source.css:3 引用了未定义的 --nm-stale',
        'source.css:7 引用了未定义的 --nm-missing',
      ])
      expect(scanTokens(build).dangling).toEqual(['built.css:1 引用了未定义的 --nm-source'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
