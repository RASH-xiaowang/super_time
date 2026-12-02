#!/usr/bin/env node
'use strict';

/**
 * 重建「Super Time」后端 bundle（src/backend/wechat-data/lib/index.js）。
 *
 * 为什么需要这个脚本：运行时（wechat-host.js）只 import lib/index.js 这一份产物，
 * 改了 src/**\/*.ts 不会生效 —— 上游用 tsdown 产 bundle，本地没有该工具链，
 * 这里用项目已有的 esbuild 复现同等产物。
 *
 * 关键约束（踩过的坑）：
 *   · 装饰器必须是 **TC39 语义**（不能开 experimentalDecorators）——@Remote()
 *     靠标准装饰器上下文注册方法，experimental 语义下注册不上，Remote 方法会全部消失。
 *   · `packages: 'external'`：只打包相对导入，裸模块（@deepseek-ai/*、fzstd、koffi…）
 *     留到运行时从 node_modules 解析 —— 与 wechat-host.js 自己 import 这些包的方式一致，
 *     也避免把原生模块（koffi）打进 bundle。
 *
 * 用法：node scripts/build-wechat-bundle.js
 */

const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const pkgRoot = path.join(root, 'src', 'backend', 'wechat-data');
const pkgSrc = path.join(pkgRoot, 'src');
const defaultOutdir = path.join(pkgRoot, 'lib');
const entry = path.join(pkgSrc, 'index.ts');
const outfile = path.join(defaultOutdir, 'index.js');
// 宿主层 `llm-http.js` 只需要重试原语，不该为一个 fetchWithRetry 冷加载整个
// 网关 bundle。这里把同一份 TS 实现再产出一个约 3KB 的独立 ESM 产物。
const fetchRetryEntry = path.join(pkgSrc, 'net', 'fetch-retry.ts');
const fetchRetryOutfile = path.join(defaultOutdir, 'net', 'fetch-retry.js');
// 同款理由的第二份：RPA 图片签名直链的算法由后端签发、宿主层 HTTP 服务验签
// （`src/backend/rpa-media.js` 动态 import 本产物）。算法只写一份，两边不可能漂。
const rpaMediaEntry = path.join(pkgSrc, 'net', 'rpa-media.ts');
const rpaMediaOutfile = path.join(defaultOutdir, 'net', 'rpa-media.js');
// 消息列表局域网 Webhook：宿主验签与后端签发共用同一份派生算法。
const messageWebhookEntry = path.join(pkgSrc, 'net', 'message-webhook.ts');
const messageWebhookOutfile = path.join(defaultOutdir, 'net', 'message-webhook.js');
// 线程入口必须是独立文件：打进 index.js 的话 worker 无法再加载自己。
const offthreadEntry = path.join(pkgSrc, 'offthread-worker.ts');
const offthreadOutfile = path.join(defaultOutdir, 'offthread-worker.js');
const offthreadReadEntry = path.join(pkgSrc, 'offthread-read-worker.ts');
const offthreadReadOutfile = path.join(defaultOutdir, 'offthread-read-worker.js');
const offthreadComputeEntry = path.join(pkgSrc, 'offthread-compute-worker.ts');
const offthreadComputeOutfile = path.join(defaultOutdir, 'offthread-compute-worker.js');

/**
 * 从 esbuild 的 metafile 里取产物字节数（N3）。
 *
 * 为什么不能写成 `result.metafile.outputs[outfile]`：metafile 的键是**相对构建时 cwd 的
 * POSIX 路径**（`src/backend/wechat-data/lib/index.js`），而这里传进去的 `outfile` 是
 * **绝对 Windows 路径**（`D:\...\lib\index.js`）—— 两者永远匹配不上，`out` 恒为 undefined，
 * 于是构建日志长期同时打印「esbuild 自己的 `794.1kb`」和「本脚本的 `0 KB`」。
 * 体积统计失效比没有统计更糟：它看起来像「产物是空的」。
 *
 * 三级取值：① 原样键命中；② 把键 `path.resolve` 后与产物绝对路径比较（键可能是相对或绝对、
 * 正斜杠或反斜杠）；③ 兜底读磁盘 —— 文件刚写完，statSync 一定读得到真实大小，
 * 比再报一个 0 更不容易骗人（真读不到就抛，不静默报 0）。
 */
function outputBytes(metafile, outfile) {
  const outputs = (metafile && metafile.outputs) || {};
  const abs = path.resolve(outfile);
  if (outputs[outfile] && typeof outputs[outfile].bytes === 'number') return outputs[outfile].bytes;
  for (const [key, value] of Object.entries(outputs)) {
    if (!value || typeof value.bytes !== 'number') continue;
    if (path.resolve(key) === abs) return value.bytes;
  }
  return fs.statSync(abs).size;
}

/**
 * 把后端及独立线程入口构建到指定目录。默认写回仓库，但一致性门禁会传临时目录，
 * 这样“检查是否过期”不会先把工作树里的生成文件改掉。
 *
 * @param {{ outdir?: string, log?: boolean }} [opts]
 */
async function buildBundle(opts = {}) {
  const targetOutdir = opts.outdir || defaultOutdir;
  const targetOutfile = path.join(targetOutdir, 'index.js');
  const targetFetchRetryOutfile = path.join(targetOutdir, 'net', 'fetch-retry.js');
  const targetRpaMediaOutfile = path.join(targetOutdir, 'net', 'rpa-media.js');
  const targetMessageWebhookOutfile = path.join(targetOutdir, 'net', 'message-webhook.js');
  const targetOffthreadOutfile = path.join(targetOutdir, 'offthread-worker.js');
  const targetOffthreadReadOutfile = path.join(targetOutdir, 'offthread-read-worker.js');
  const targetOffthreadComputeOutfile = path.join(targetOutdir, 'offthread-compute-worker.js');
  const result = await esbuild.build({
    entryPoints: [entry, fetchRetryEntry, rpaMediaEntry, messageWebhookEntry, offthreadEntry, offthreadReadEntry, offthreadComputeEntry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    packages: 'external',
    outdir: targetOutdir,
    outbase: pkgSrc,
    // 发行产物不保留可读的变量名、空白与模块注释。keepNames 保留类和函数名，
    // 因为服务注册、反射与错误栈仍会用到它们；不开启属性名混淆，避免破坏
    // Native/第三方对象与装饰器注册。
    minify: true,
    keepNames: true,
    legalComments: 'none',
    sourcemap: false,
    logLevel: opts.log === false ? 'silent' : 'info',
    logLimit: 30,
    // 显式关闭 experimentalDecorators，走 TC39 标准装饰器（@Remote 依赖它）。
    tsconfigRaw: {
      compilerOptions: {
        target: 'ES2022',
        useDefineForClassFields: false,
        experimentalDecorators: false,
      },
    },
    metafile: true,
  });
  const outputs = {
    result,
    outfile: targetOutfile,
    fetchRetryOutfile: targetFetchRetryOutfile,
    rpaMediaOutfile: targetRpaMediaOutfile,
    messageWebhookOutfile: targetMessageWebhookOutfile,
    offthreadOutfile: targetOffthreadOutfile,
    offthreadReadOutfile: targetOffthreadReadOutfile,
    offthreadComputeOutfile: targetOffthreadComputeOutfile,
  };
  if (opts.log === false) return outputs;
  // 源码行数最多的产物，报体积时带上字节数，避免 KB 四舍五入后与 esbuild 的读数对不上时无从核对。
  for (const [label, output] of [
    ['后端 bundle', targetOutfile],
    ['宿主 fetch-retry bundle', targetFetchRetryOutfile],
    ['宿主 rpa-media bundle', targetRpaMediaOutfile],
    ['宿主 message-webhook bundle', targetMessageWebhookOutfile],
    ['扫描线程', targetOffthreadOutfile],
    ['只读线程', targetOffthreadReadOutfile],
    ['词云计算线程', targetOffthreadComputeOutfile],
  ]) {
    const bytes = outputBytes(result.metafile, output);
    console.log(`✅ ${label}已重建: ${path.relative(root, output)} (${(bytes / 1024).toFixed(1)} KB / ${bytes} B)`);
  }
  return outputs;
}

async function main() {
  await buildBundle();
}

// 只在直接执行时构建：单测要 require 本模块拿 outputBytes，不能被构建副作用带走。
if (require.main === module) {
  main().catch((e) => {
    console.error('❌ 构建失败:', e && e.message ? e.message : e);
    process.exit(1);
  });
}

module.exports = {
  buildBundle,
  outputBytes,
  outfile,
  entry,
  fetchRetryEntry,
  fetchRetryOutfile,
  rpaMediaEntry,
  rpaMediaOutfile,
  messageWebhookEntry,
  messageWebhookOutfile,
  offthreadEntry,
  offthreadOutfile,
  offthreadReadEntry,
  offthreadReadOutfile,
  offthreadComputeEntry,
  offthreadComputeOutfile,
};
