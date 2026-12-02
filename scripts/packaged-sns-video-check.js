#!/usr/bin/env node
'use strict';

/**
 * Compare trusted WASM/glue bytes and a fixed synthetic output against the real
 * Electron utility process in a local test package. Never launch a release
 * package in Node mode or override its fuses.
 * Usage: node scripts/packaged-sns-video-check.js [--package-dir <directory>]
 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const asar = require('@electron/asar');
const esbuild = require('esbuild');
const { preparePackagedSmoke } = require('./packaged-smoke-env.js');
const { readAsarEntry } = require('./check-release-artifacts.js');

const root = path.resolve(__dirname, '..');
const ASSET = 'src/backend/wechat-data/native/weflow-isaac64';
const FILES = ['wasm_video_decode.wasm', 'wasm_video_decode.js'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function run(exe, args, options) {
  const child = spawnSync(exe, args, { encoding: 'utf8', timeout: 180_000, ...options });
  const output = `${child.stdout || ''}\n${child.stderr || ''}`;
  if (child.error || child.status !== 0) {
    throw new Error(`运行失败：${child.error?.message ?? `退出码 ${String(child.status)}`}\n${output.slice(-1800)}`);
  }
  return output;
}

function readResult(output, marker) {
  const record = output.split(/\r?\n/).find((line) => line.startsWith(marker));
  if (!record) throw new Error(`缺少 ${marker} 输出\n${output.slice(-1800)}`);
  return JSON.parse(record.slice(marker.length));
}

async function main(args) {
  assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--package-dir' && !args[1].startsWith('--')),
    '用法：node scripts/packaged-sns-video-check.js [--package-dir <目录>]');
  const packageDir = args.length ? path.resolve(args[1]) : path.join(root, 'dist', 'win-unpacked');
  const resources = path.join(packageDir, 'resources');
  const archive = path.join(resources, 'app.asar');
  if (!args.length && !fs.existsSync(archive)) {
    console.log('⏭️ 跳过打包资产比对：没有 app.asar，请先运行 npm run pack；这不算通过。');
    return;
  }
  const metadata = JSON.parse(readAsarEntry(archive, 'package.json').toString('utf8'));
  assert.equal(metadata.supertimeTestHooks, true, '请使用 npm run pack 生成的本地测试包');

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'supertime-sns-'));
  try {
    const { env } = preparePackagedSmoke(work);
    delete env.SUPERTIME_DUMP_DOM;
    const assetOut = path.join(work, ASSET);
    fs.mkdirSync(assetOut, { recursive: true });
    for (const name of FILES) {
      const rel = `${ASSET}/${name}`;
      const stat = asar.statFile(archive, rel.split('/').join(path.sep));
      assert.ok(stat.offset !== undefined && stat.unpacked !== true, `${name} 必须在 ASAR 归档体内`);
      assert.equal(fs.existsSync(path.join(resources, 'app.asar.unpacked', rel)), false, `${name} 不应有 loose 副本`);
      const bytes = readAsarEntry(archive, rel);
      assert.equal(sha256(bytes), sha256(fs.readFileSync(path.join(root, rel))), `${name} 与仓库内容不一致`);
      fs.writeFileSync(path.join(assetOut, name), bytes);
      console.log(`✅ ${name} 位于归档体内，与源码资产字节一致`);
    }
    const out = path.join(work, 'src', 'backend', 'wechat-data', 'lib', 'reference.mjs');
    await esbuild.build({
      entryPoints: [path.join(root, 'scripts', 'packaged-sns-video-check.ts')],
      bundle: true, format: 'esm', platform: 'node', target: 'node22', packages: 'external',
      outfile: out, logLevel: 'error',
    });
    const expected = readResult(run(process.execPath, [out], { env, cwd: work }), 'SNS-KEYSTREAM ');
    const packaged = run(path.join(packageDir, 'Super Time.exe'), [], {
      cwd: packageDir,
      env: { ...env, SUPERTIME_SNS_KEYSTREAM_PROBE: '1', SUPERTIME_NATIVE_PROBE: '1' },
    });
    const actual = readResult(packaged, '[sns-keystream-probe] ');
    const native = readResult(packaged, '[native-runtime-probe] ');
    assert.equal(actual.ok, true, actual.error);
    assert.equal(actual.bytes, expected.bytes);
    assert.equal(actual.sha256, expected.sha256);
    assert.equal(native.ok && native.koffi, true, native.koffiError);
    console.log(`✅ 打包后的 Electron utilityProcess 从 ASAR 生成与 Node 一致的 ${actual.bytes} 字节（SHA-256 ${actual.sha256.slice(0, 16)}…）`);
    console.log('✅ 打包后的 koffi 成功调用本进程系统 API');
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error('❌ 校验执行失败:', error.message);
  process.exitCode = 1;
});
