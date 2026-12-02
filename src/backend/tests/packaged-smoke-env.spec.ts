import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { expect, it } from 'vitest'

const { preparePackagedSmoke } = createRequire(import.meta.url)('../../../scripts/packaged-smoke-env.js') as {
  preparePackagedSmoke: (work: string, parentEnv: NodeJS.ProcessEnv) => {
    env: NodeJS.ProcessEnv; userData: string; shot: string; data: string; source: string
  }
}

it('packaged startup uses an empty disposable tree and does not inherit gate, network, or live account settings', () => {
  const work = mkdtempSync(join(tmpdir(), 'st-packaged-env-'))
  const parentEnv = {
    SystemRoot: 'C:\\Windows', APPDATA: 'path-not-to-read', USERPROFILE: 'path-not-to-read',
    DSH_WECHAT_DATA_DIR: 'path-not-to-read', DSH_WECHAT_BASE_DIR: 'path-not-to-read',
    DSH_WECHAT_SOURCE_DIR: 'path-not-to-read', SUPERTIME_NATIVE_PROBE: '1',
    SUPERTIME_SKIP_ONBOARDING: '1', SUPERTIME_CLICK: 'synthetic', SUPERTIME_TEST_HOOKS: '1',
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--trace-warnings', HTTPS_PROXY: 'proxy-not-to-use',
    SUPERTIME_LLM_API_KEY: 'fake-and-not-to-be-forwarded',
  }
  try {
    const fixture = preparePackagedSmoke(work, parentEnv)
    expect(fixture.env.SystemRoot).toBe(parentEnv.SystemRoot)
    expect(fixture.env.APPDATA).not.toBe(parentEnv.APPDATA)
    expect(fixture.env.DSH_WECHAT_BASE_DIR).toBe(fixture.source)
    expect(fixture.env.DSH_WECHAT_SOURCE_DIR).toBe(fixture.source)
    expect(fixture.env.DSH_WECHAT_DATA_DIR).toBe(fixture.data)
    expect(fixture.env.SUPERTIME_USER_DATA_DIR).toBe(fixture.userData)
    expect(fixture.env.SUPERTIME_SCREENSHOT).toBe(fixture.shot)
    expect(fixture.env.SUPERTIME_DISABLE_UPDATE_CHECK).toBe('1')
    for (const key of ['SUPERTIME_SKIP_ONBOARDING', 'SUPERTIME_TEST_HOOKS', 'SUPERTIME_CLICK',
      'SUPERTIME_NATIVE_PROBE', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'HTTPS_PROXY', 'SUPERTIME_LLM_API_KEY']) {
      expect(fixture.env[key], key).toBeUndefined()
    }
    for (const dir of [fixture.source, fixture.userData, fixture.data, fixture.env.APPDATA!, fixture.env.DSH_WECHAT_DECRYPTED_DIR!]) {
      const child = relative(work, dir)
      expect(child !== '' && !child.startsWith('..') && !isAbsolute(child), dir).toBe(true)
      expect(existsSync(dir), dir).toBe(true)
    }
    expect(readdirSync(fixture.source)).toEqual([])
    expect(readdirSync(fixture.userData)).toEqual([])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
