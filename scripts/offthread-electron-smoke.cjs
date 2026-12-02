'use strict';

// Windows: node scripts/offthread-electron-smoke.cjs [--read | --bundles | --gateway] [--graph <fixture-dist>]
// --read: built read entry; --bundles: built read + compute entries;
// --gateway: both entries and real gateway lane diagnostics (default and opt-in).
// --graph: a trusted, synthetic Vite graph fixture using the production CSP
// and the #report JSON contract checked below. Do not pass the actual app.
// Runs a throwaway app.asar using only the locally installed Electron distribution.
// No installer, actual app, existing profile, account/key scan, or download.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PACKAGE_DIR = 'src/backend/wechat-data';
const LIB = `${PACKAGE_DIR}/lib`;
const PROBE = `${LIB}/archive-probe.js`;
const READ = `${LIB}/offthread-read-worker.js`;
const COMPUTE = `${LIB}/offthread-compute-worker.js`;
const GATEWAY = `${LIB}/index.js`;
const MODES = { probe: [], '--read': [READ], '--bundles': [READ, COMPUTE], '--gateway': [READ, COMPUTE, GATEWAY] };
// These values mirror docs/SECURITY-HARDENING.md and the release fuse check.
const FUSES = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  EnableCookieEncryption: true,
};

// The following three functions are serialized into the fixture. Each must be
// self-contained: no closures over the host script or checkout paths.
async function fixtureMain(config) {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { app, BrowserWindow, session, utilityProcess } = require('electron');
  const archive = path.join(process.resourcesPath, 'app.asar');
  const result = { ok: false, electron: process.versions.electron, node: process.versions.node, archive };
  let win;
  try {
    assert.equal(app.isPackaged, true);
    assert.equal(app.getAppPath(), archive);
    assert.equal(__filename, path.join(archive, 'main.cjs'));
    assert.equal(app.commandLine.hasSwitch('no-sandbox'), false);
    for (const [name, folder] of Object.entries(config.paths)) app.setPath(name, folder);
    await app.whenReady();
    const isolatedSession = session.fromPartition('offthread-smoke');
    isolatedSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    isolatedSession.setPermissionCheckHandler(() => false);
    isolatedSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, callback) => callback({ cancel: true }));
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        session: isolatedSession,
        preload: path.join(archive, 'preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        devTools: false,
        spellcheck: false,
        backgroundThrottling: true,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    await win.loadFile(path.join(archive, 'renderer.html'));
    const sandboxEvidence = () => win.webContents.executeJavaScript(`({
      sandboxed: window.offthreadSmoke?.sandboxed,
      contextIsolated: window.offthreadSmoke?.contextIsolated,
      renderer: window.offthreadSmoke?.renderer,
      require: typeof require, process: typeof process, module: typeof module
    })`);
    const expected = {
      sandboxed: true, contextIsolated: true, renderer: true,
      require: 'undefined', process: 'undefined', module: 'undefined',
    };
    result.renderer = { before: await sandboxEvidence() };
    assert.deepEqual(result.renderer.before, expected);
    assert.equal(process.env.DSH_WECHAT_WORDCLOUD_WORKERS, undefined);
    function verifyUtility(caseName, dataset, optIn) {
      const env = { ...process.env, OFFTHREAD_SMOKE_CASE: caseName };
      if (dataset) Object.assign(env, {
        DSH_HOME: path.join(dataset.data, '.dsh'),
        DSH_WECHAT_DATA_DIR: dataset.data,
        DSH_WECHAT_DECRYPTED_DIR: dataset.decrypted,
        DSH_WECHAT_DECODED_DIR: dataset.decoded,
        DSH_WECHAT_SOURCE_DIR: dataset.emptySource,
        DSH_WECHAT_BASE_DIR: dataset.emptySource,
        DSH_WECHAT_SELF_WXID: 'wxid_fixture',
        SUPERTIME_SYNC_OFF: '1', // This fixture tests queries, not live synchronization.
      });
      if (optIn) env.DSH_WECHAT_WORDCLOUD_WORKERS = '1';
      return new Promise((resolve, reject) => {
        const child = utilityProcess.fork(path.join(archive, 'utility.cjs'), [], {
          cwd: config.cwd,
          env,
          execArgv: [],
          session: isolatedSession,
          serviceName: `offthread-archive-smoke-${caseName}`,
          stdio: 'pipe',
        });
        let stdio = '';
        let reply;
        let pid;
        let stage;
        const details = () => JSON.stringify({ caseName, pid, stage, reply, stdio: stdio.trim() });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`Utility timed out: ${details()}`));
        }, 20_000);
        for (const stream of [child.stdout, child.stderr]) {
          stream?.on('data', (chunk) => { stdio = (stdio + chunk).slice(-8_000); });
        }
        child.once('spawn', () => { pid = child.pid; });
        child.on('message', (message) => {
          if (message.kind === 'stage') stage = message.value;
          if (message.kind === 'result') {
            reply = message.value;
            child.postMessage('exit-smoke-utility');
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (code !== 0 || !reply) reject(new Error(`Utility exited ${code} without a valid result: ${details()}`));
          else if (!pid || pid === process.pid || reply.pid !== pid || reply.caseName !== caseName) {
            reject(new Error(`Utility identity was not verified: ${details()}`));
          } else resolve({ ...reply, stdio: stdio.trim() });
        });
      });
    }
    try {
      // Check the actual unset default first. Different processes and SQLite
      // roots ensure the opt-in case cannot reuse the default's cache entries.
      if (config.defaultDb) result.defaultUtility = await verifyUtility('default', config.defaultDb, false);
      result.utility = await verifyUtility('primary', config.db, Boolean(config.defaultDb));
    } finally {
      result.renderer.after = await sandboxEvidence();
      assert.deepEqual(result.renderer.after, expected);
    }
    const utilityOk = result.utility.ok && (result.defaultUtility?.ok ?? true);
    if (utilityOk && result.defaultUtility) {
      assert.notEqual(result.defaultUtility.pid, result.utility.pid, 'Default and opt-in must use separate utility processes');
      assert.deepEqual(result.utility.gateway.wordcloud, result.defaultUtility.gateway.wordcloud);
    }
    if (config.graph && utilityOk) {
      const graph = result.graph = { entry: path.join(archive, 'graph/index.html'), rendererErrors: [] };
      win.webContents.on('console-message', (_event, details) => {
        if (details.level === 'error') graph.rendererErrors.push(details.message);
      });
      await win.loadFile(graph.entry);
      const raw = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const node = document.getElementById('report');
        if (!node) { reject(new Error('Graph fixture has no #report element')); return; }
        if (node.textContent) { resolve(node.textContent); return; }
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error('Graph fixture produced no report'));
        }, 15_000);
        const observer = new MutationObserver(() => {
          if (!node.textContent) return;
          clearTimeout(timer);
          observer.disconnect();
          resolve(node.textContent);
        });
        observer.observe(node, { childList: true, characterData: true, subtree: true });
      })`);
      const report = graph.report = JSON.parse(raw);
      graph.renderer = await sandboxEvidence();
      assert.deepEqual(graph.renderer, expected);
      assert.equal(report.error, undefined, report.stack);
      for (const [key, value] of Object.entries({
        protocol: 'file:', rendererNode: 'undefined', small: 'main', worker: 'worker', warm: 'worker',
        cache: 'cache', main: 'main', cancelled: 'cancelled', retry: 'worker', count: 800, parity: true,
      })) assert.equal(report[key], value, `Graph fixture: ${key}`);
      assert.deepEqual(report.csp, []);
      assert.deepEqual(graph.rendererErrors, []);
      assert.ok(report.workerCount > 0);
    }
    result.ok = utilityOk;
  } catch (error) {
    result.error = { code: error.code, stack: error.stack };
  } finally {
    win?.destroy();
    fs.writeFileSync(config.report, JSON.stringify(result));
    app.exit(result.ok ? 0 : 1);
  }
}

async function fixtureUtility(cases) {
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const { availableParallelism } = require('node:os');
  const { pathToFileURL } = require('node:url');
  const { isMainThread, threadId, Worker } = require('node:worker_threads');
  const caseName = process.env.OFFTHREAD_SMOKE_CASE;
  assert.ok(Object.hasOwn(cases, caseName), 'Expected a registered fixture case');
  const config = cases[caseName];
  const archive = __dirname;
  const entry = path.join(archive, config.probe);
  const stage = (value) => process.parentPort.postMessage({ kind: 'stage', value });
  process.parentPort.on('message', ({ data }) => {
    if (data === 'exit-smoke-utility') process.exit(0);
  });
  const result = { ok: false, caseName, entry, pid: process.pid, type: process.type, threadId };

  async function runBundle(relative, name, args) {
    stage(`direct:${name}`);
    const file = path.join(archive, relative);
    assert.equal(path.isAbsolute(file), true);
    const worker = new Worker(file, { execArgv: [] });
    const id = worker.threadId;
    const request = { id: 42, name, args };
    try {
      const response = await new Promise((resolve, reject) => {
        worker.once('error', reject);
        worker.once('messageerror', reject);
        worker.once('exit', (code) => reject(new Error(`${name} worker exited ${code} before replying`)));
        worker.once('message', resolve);
        worker.postMessage(request);
      });
      assert.ok(id > 0 && worker.threadId === id, `${name} must reply from a live worker thread`);
      assert.equal(response.id, request.id);
      assert.equal(response.ok, true, response.error);
      return { entry: file, threadId: id, ...response };
    } finally {
      await worker.terminate();
    }
  }

  function checkContact(value) {
    assert.equal(value.total, 1);
    assert.equal(value.contacts.length, 1);
    assert.equal(value.contacts[0].username, 'wxid_fixture_contact');
    assert.equal(value.contacts[0].category, 'friend');
    return { total: value.total, username: value.contacts[0].username };
  }

  async function runGateway() {
    stage('gateway:import');
    const wordcloudWorkersFlag = process.env.DSH_WECHAT_WORDCLOUD_WORKERS;
    assert.equal(wordcloudWorkersFlag, config.optIn ? '1' : undefined);
    assert.equal(process.env.DSH_WECHAT_DECRYPTED_DIR, config.db.decrypted);
    if (config.optIn) assert.ok(availableParallelism() >= 4, 'The production compute lane needs at least 4 available CPUs');
    const entry = path.join(archive, config.gateway);
    const { WechatDataGateway, offthreadWorkerStats, closeOffthreadWorkers } = await import(pathToFileURL(entry).href);
    assert.equal(typeof offthreadWorkerStats, 'function', 'Gateway must export local lane diagnostics');
    assert.equal(typeof closeOffthreadWorkers, 'function');
    const disposers = [];
    const backgroundEffects = new Set([
      'wechat-data: realtime sync',
      'wechat-data: summary scheduler',
      'wechat-data: task trigger scanner',
      'wechat-data: chat ai reply scanner',
      'wechat-data: message attachment cleanup',
    ]);
    const context = {
      reflect: { provide() {} },
      effect(start, label) {
        const stop = start();
        if (typeof stop !== 'function') return stop;
        // Stop background timers now; dispose the real gateway's worker
        // lifecycle at teardown, as Cordis would do, not during construction.
        if (backgroundEffects.has(label)) stop();
        else disposers.push(stop);
        return stop;
      },
      emit() {},
    };
    const report = result.gateway = { entry, wordcloudWorkersFlag: wordcloudWorkersFlag ?? null, availableParallelism: availableParallelism() };
    try {
      const gateway = new WechatDataGateway(context);
      stage('gateway:interactive');
      report.contacts = checkContact(await gateway.getContacts({ limit: 1 }));
      const messages = await gateway.getMessages({ talker: 'wxid_fixture_contact', limit: 2 });
      assert.equal(messages.total, 2);
      assert.deepEqual(messages.messages.map((message) => [message.localId, message.isSender]), [[1, 0], [2, 1]]);
      assert.equal(messages.messages[0].senderName, 'Fixture');
      assert.equal(messages.selfWxid, 'wxid_fixture');
      const first = await gateway.getNewMessages({ talker: 'wxid_fixture_contact', after: 1, limit: 1 });
      assert.deepEqual(first.messages.map((message) => [message.localId, message.isSender]), [[2, 1]]);
      report.chat = { total: messages.total, directions: messages.messages.map((message) => message.isSender), delta: first.messages[0].localId };
      stage('gateway:analysis');
      const media = await gateway.getMediaAssets();
      assert.equal(media.totalFiles, 2);
      assert.equal(media.totalBytes, 300);
      assert.equal(media.reclaimBytes, 150);
      report.media = { totalFiles: media.totalFiles, totalBytes: media.totalBytes, reclaimBytes: media.reclaimBytes };
      stage(config.optIn ? 'gateway:wordcloud-opt-in' : 'gateway:wordcloud-default');
      const wordcloud = await gateway.getWordCloud({ scope: 'global' });
      report.wordcloud = wordcloud;
      assert.equal(wordcloud.scanned, 2);
      assert.notEqual(wordcloud.canceled, true);
      assert.deepEqual(wordcloud.words, [{ text: '星辰', count: 3 }, { text: '银河', count: 2 }]);
    } finally {
      report.lanes = offthreadWorkerStats();
      for (const stop of disposers.reverse()) stop();
      await closeOffthreadWorkers();
    }
    const exercised = [['interactive', 'getNewMessages', 3, 1], ['analysis', 'getMediaAssets', 1, 1]];
    if (config.optIn) exercised.push(['compute', 'wordcloudShard', 2, 2]);
    for (const [lane, name, completed, threads] of exercised) {
      const stats = report.lanes[lane];
      assert.equal(stats.completed, completed, `${lane} completed count`);
      assert.equal(stats.threads, threads, `${lane} worker count`);
      assert.equal(stats.active, 0);
      assert.equal(stats.queued, 0);
      assert.equal(stats.failed, 0);
      assert.equal(stats.fallback, 0, `${lane} must not fall back to the utility thread`);
      assert.equal(stats.last?.name, name);
      assert.equal(stats.last?.ok, true);
      assert.ok(stats.last.threadId > 0, `${lane} must report a real worker thread`);
      assert.ok(Number.isFinite(stats.last.queueMs) && stats.last.queueMs >= 0);
      assert.ok(Number.isFinite(stats.last.roundTripMs) && stats.last.roundTripMs >= 0);
    }
    const unused = { active: 0, queued: 0, threads: 0, completed: 0, failed: 0, last: undefined, fallback: 0 };
    if (config.optIn) {
      assert.ok(Number.isFinite(report.lanes.compute.last.computeMs) && report.lanes.compute.last.computeMs >= 0);
    } else {
      assert.deepEqual(report.lanes.compute, unused, 'Unflagged word cloud must use the serial path');
    }
    assert.equal(new Set(exercised.map(([lane]) => report.lanes[lane].last.threadId)).size, exercised.length);
    assert.deepEqual(report.lanes.scan, unused);
    report.closed = Object.values(offthreadWorkerStats()).every((lane) => lane.threads === 0);
    assert.equal(report.closed, true);
  }

  try {
    assert.equal(process.type, 'utility');
    assert.equal(isMainThread, true);
    assert.equal(threadId, 0);
    assert.equal(path.basename(archive), 'app.asar');
    assert.equal(__filename, path.join(archive, 'utility.cjs'));
    assert.equal(path.isAbsolute(entry), true);
    stage('direct:archive-probe');
    result.worker = await new Promise((resolve, reject) => {
      const worker = new Worker(entry, { execArgv: [] });
      const id = worker.threadId;
      let message;
      worker.once('error', reject);
      worker.once('messageerror', reject);
      worker.once('message', (value) => { message = value; });
      worker.once('exit', (code) => {
        if (code !== 0 || !message) reject(new Error(`Archive worker exited ${code} without a valid result`));
        else resolve({ id, ...message });
      });
    });
    assert.ok(result.worker.id > 0);
    assert.equal(result.worker.threadId, result.worker.id);
    assert.equal(result.worker.isMainThread, false);
    assert.equal(result.worker.pid, process.pid);
    assert.equal(result.worker.entry, entry);
    assert.deepEqual(result.worker.execArgv, []);
    assert.equal(result.worker.dependency, path.join(archive, 'node_modules/fzstd/esm/index.mjs'));
    assert.equal(result.worker.decoded, 'hello');
    if (config.read) {
      const { entry, threadId, value } = await runBundle(config.read, 'getContacts', {
        decrypted: config.db.decrypted, options: { limit: 1 },
      });
      result.read = { entry, threadId, ...checkContact(value) };
    }
    if (config.compute) {
      const { entry, threadId, computeMs, value } = await runBundle(config.compute, 'wordcloudShard', {
        path: config.db.shards[0], table: null, start: 0, end: Number.MAX_SAFE_INTEGER, entityNames: [],
      });
      assert.equal(value.status, 'ok');
      assert.equal(value.scanned, 1);
      assert.deepEqual(value.counts, new Map([['星辰', 2]]));
      assert.ok(Number.isFinite(computeMs) && computeMs >= 0);
      result.compute = { entry, threadId, computeMs, scanned: value.scanned, counts: [...value.counts] };
    }
    if (config.gateway) await runGateway();
    result.ok = true;
  } catch (error) {
    result.error = { code: error.code, stack: error.stack };
  }
  process.parentPort.postMessage({ kind: 'result', value: result });
}

function fixtureThread({ isMainThread, threadId, parentPort, fileURLToPath, decompress, dependencyURL, entryURL }) {
  // Single-segment Zstandard frame with a final raw block containing "hello".
  const frame = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd, 0x20, 5, 0x29, 0, 0, 104, 101, 108, 108, 111);
  parentPort.postMessage({
    isMainThread, threadId, pid: process.pid, execArgv: process.execArgv,
    entry: fileURLToPath(entryURL), dependency: fileURLToPath(dependencyURL),
    decoded: Buffer.from(decompress(frame)).toString('utf8'),
  });
}

async function runElectron(exe, env, cwd, userData) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [`--user-data-dir=${userData}`, '--disable-background-networking'], {
      env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 65_000);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => { output = (output + chunk).slice(-8_000); });
    }
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, output: output.trim() });
    });
  });
}

async function seedDatabases(work, withCompute) {
  const { DatabaseSync } = require('node:sqlite');
  const data = path.join(work, 'data');
  const decrypted = path.join(data, 'decrypted');
  const decoded = path.join(data, 'decoded_images');
  const emptySource = path.join(work, 'empty-source');
  await Promise.all([decoded, emptySource].map((dir) => fs.mkdir(dir, { recursive: true })));
  async function makeDb(relative, sql, write) {
    const filename = path.join(decrypted, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const db = new DatabaseSync(filename);
    try {
      db.exec(sql);
      write?.(db);
    } finally {
      db.close();
    }
    return filename;
  }
  await makeDb('contact/contact.db', `CREATE TABLE contact (
    id INTEGER PRIMARY KEY, username TEXT, local_type INTEGER, delete_flag INTEGER,
    alias TEXT, nick_name TEXT, remark TEXT, pin_yin_initial TEXT, quan_pin TEXT,
    remark_pin_yin_initial TEXT, remark_quan_pin TEXT, big_head_url TEXT, small_head_url TEXT,
    description TEXT, is_in_chat_room INTEGER, chat_room_notify INTEGER, flag INTEGER);
    INSERT INTO contact (id, username, local_type, delete_flag, nick_name, is_in_chat_room)
      VALUES (1, 'wxid_fixture_contact', 1, 0, 'Fixture', 0);`);
  await makeDb('hardlink/hardlink.db', `CREATE TABLE image_hardlink_info_v4 (md5 TEXT, file_size INTEGER);
    INSERT INTO image_hardlink_info_v4 VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 100),
      ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 200);`);
  const shards = [];
  if (withCompute) {
    const table = 'Msg_' + createHash('md5').update('wxid_fixture_contact').digest('hex');
    for (const [i, text] of ['星辰 星辰', '星辰 银河 银河'].entries()) {
      const message = Buffer.from(text);
      // Single-segment Zstandard raw block; exercise fzstd in real compute,
      // as well as the worker's SQLite query. No external encoder required.
      const blob = Buffer.concat([Buffer.of(0x28, 0xb5, 0x2f, 0xfd, 0x20, message.length,
        (message.length << 3) | 1, 0, 0), message]);
      const shard = await makeDb(`message/message_${i}.db`, `CREATE TABLE ${table} (
        local_id INTEGER PRIMARY KEY, sort_seq INTEGER, local_type INTEGER, create_time INTEGER,
        real_sender_id INTEGER, message_content BLOB);
        CREATE TABLE Name2Id (user_name TEXT);
        INSERT INTO Name2Id VALUES ('wxid_fixture_contact'), ('wxid_fixture');
        CREATE TABLE fixture_padding (bytes BLOB);
        INSERT INTO fixture_padding VALUES (zeroblob(5 * 1024 * 1024));`,
      (db) => db.prepare(`INSERT INTO ${table} VALUES (?, ?, 1, 1700000000, ?, ?)`).run(i + 1, i + 1, i + 1, blob));
      // The gateway only schedules two cold shards of at least 4 MiB each.
      assert.ok((await fs.stat(shard)).size >= 4 * 1024 * 1024);
      shards.push(shard);
    }
  }
  return { data, decrypted, decoded, emptySource, shards };
}

async function stageGatewayDependencies(entries) {
  // The internal vendored packages omit dependency metadata, so list their
  // runtime imports explicitly. Resolve declared npm dependencies recursively
  // from each importer so nested package versions stay in their own locations.
  const direct = [
    '@deepseek-ai/cordis', '@deepseek-ai/cosmokit', '@deepseek-ai/dsh-brand',
    '@deepseek-ai/dsh-home-paths', '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-native-command',
    '@deepseek-ai/dsh-timeout', '@deepseek-ai/dsh-typert-protocol', '@deepseek-ai/dsh-util-crypto',
    '@deepseek-ai/dsh-util-values', '@deepseek-ai/schemastery', 'koffi', 'mammoth', 'xlsx', 'zod',
  ];
  const seen = new Set();
  const rootModules = path.join(ROOT, 'node_modules') + path.sep;
  async function addPackage(name, importer, optional = false) {
    const candidates = createRequire(importer).resolve.paths(`${name}/package.json`) ?? [];
    const dir = candidates.filter((candidate) => (candidate + path.sep).startsWith(rootModules))
      .map((candidate) => path.join(candidate, name)).find((candidate) => existsSync(path.join(candidate, 'package.json')));
    if (!dir && optional) return;
    assert.ok(dir, `Missing installed gateway dependency ${name} (from ${importer})`);
    if (seen.has(dir)) return;
    seen.add(dir);
    const manifest = path.join(dir, 'package.json');
    const meta = JSON.parse(await fs.readFile(manifest, 'utf8'));
    async function addRuntimeFiles(folder) {
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory() && !/^(node_modules|docs?|tests?|__tests__|examples?|vendor|\.github)$/i.test(entry.name)) {
          await addRuntimeFiles(full);
        } else if (entry.isFile() && /\.(js|mjs|cjs|json|node)$/i.test(entry.name)) {
          entries[path.relative(ROOT, full).split(path.sep).join('/')] = await fs.readFile(full);
        }
      }
    }
    await addRuntimeFiles(dir);
    const declared = new Set(Object.keys({ ...meta.dependencies, ...meta.optionalDependencies, ...meta.peerDependencies }));
    for (const dep of declared) {
      await addPackage(dep, manifest, Object.hasOwn(meta.optionalDependencies ?? {}, dep) || !!meta.peerDependenciesMeta?.[dep]?.optional);
    }
  }
  for (const name of direct) await addPackage(name, path.join(ROOT, 'package.json'));
}

async function readGraphFixture(dist) {
  const entries = {};
  const productionHtml = await fs.readFile(path.join(ROOT, 'src/client/ui-app/index.html'), 'utf8');
  const cspTags = (html) => [...html.matchAll(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/?>/gi)]
    .map((match) => match[1]);
  const html = await fs.readFile(path.join(dist, 'index.html'), 'utf8');
  assert.match(html, /<title>Graph worker fixture<\/title>/);
  assert.match(html, /<output id="report"><\/output>/);
  const productionCsp = cspTags(productionHtml);
  assert.equal(productionCsp.length, 1);
  assert.deepEqual(cspTags(html), productionCsp, 'Graph build must use exactly the current production CSP');
  const assets = await fs.readdir(path.join(dist, 'assets'), { withFileTypes: true });
  const scripts = assets.filter((file) => file.isFile() && /^(index|graph-layout-worker-entry)-[\w-]+\.js$/.test(file.name));
  assert.equal(scripts.length, 2, 'Expected exactly two Vite graph fixture chunks');
  const index = scripts.find((file) => file.name.startsWith('index-'));
  const worker = scripts.find((file) => file.name.startsWith('graph-layout-worker-entry-'));
  assert.ok(index && worker, 'Expected a separate lazy graph worker wrapper');
  assert.ok(html.includes(`src="./assets/${index.name}"`));
  entries['graph/index.html'] = html;
  for (const { name } of scripts) entries[`graph/assets/${name}`] = await fs.readFile(path.join(dist, 'assets', name));
  assert.match(entries[`graph/assets/${worker.name}`].toString('utf8'), /createObjectURL/);
  return entries;
}

async function main() {
  assert.equal(process.platform, 'win32', 'This fixture uses the Windows Electron distribution');
  const usage = 'Usage: node scripts/offthread-electron-smoke.cjs [--read | --bundles | --gateway] [--graph <fixture-dist>]';
  const args = process.argv.slice(2);
  const mode = args[0] && args[0] !== '--graph' ? args.shift() : 'probe';
  assert.ok(Object.hasOwn(MODES, mode), usage);
  assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--graph'), usage);
  const graphEntries = args.length ? await readGraphFixture(path.resolve(args[1])) : {};
  const requested = MODES[mode];
  const bundleBytes = {};
  for (const entry of requested) {
    try {
      bundleBytes[entry] = await fs.readFile(path.join(ROOT, entry));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`Missing production bundle ${entry}; build the backend first. Nothing was launched.`, { cause: error });
    }
  }
  const asar = require('@electron/asar');
  const { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options } = require('@electron/fuses');
  const { addWinAsarIntegrity } = require('app-builder-lib/out/electron/electronWin.js');
  // Requiring the Electron npm entry point can try to download a missing
  // distribution or honor ELECTRON_OVERRIDE_DIST_PATH. Use only this local copy.
  const electronDir = path.join(ROOT, 'node_modules', 'electron');
  const installedExe = path.join(electronDir, 'dist', 'electron.exe');
  assert.ok(existsSync(installedExe), 'Missing local Electron distribution. Nothing was downloaded or launched.');
  const expectedElectron = require(path.join(electronDir, 'package.json')).version;
  assert.match(expectedElectron, /^44\./, 'Expected a locally installed Electron 44.x');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'offthread-electron-smoke-'));
  try {
    const cwd = path.join(work, 'work');
    const profile = path.join(work, 'profile');
    const paths = Object.fromEntries(['home', 'appData', 'userData', 'sessionData', 'temp', 'logs', 'crashDumps']
      .map((name) => [name, path.join(profile, name)]));
    await Promise.all([cwd, ...Object.values(paths)].map((dir) => fs.mkdir(dir, { recursive: true })));
    const report = path.join(work, 'result.json');
    const stage = path.join(work, 'stage');
    const distribution = path.join(work, 'electron');
    await fs.cp(path.dirname(installedExe), distribution, {
      recursive: true,
      filter: (file) => path.basename(file) !== 'default_app.asar',
    });
    // Windows Electron uses its executable name to distinguish the stock binary
    // from a packaged app. Rename only the throwaway copy, as the builder does.
    const exe = path.join(distribution, 'Offthread Smoke.exe');
    await fs.rename(path.join(distribution, path.basename(installedExe)), exe);
    const archive = path.join(distribution, 'resources', 'app.asar');
    const gateway = requested.includes(GATEWAY) ? GATEWAY : undefined;
    const defaultDb = gateway ? await seedDatabases(path.join(work, 'default'), true) : undefined;
    const db = requested.length ? await seedDatabases(path.join(work, 'primary'), requested.includes(COMPUTE)) : undefined;
    const utilityCases = {
      primary: {
        db, probe: PROBE, read: requested.includes(READ) ? READ : undefined,
        compute: requested.includes(COMPUTE) ? COMPUTE : undefined,
        gateway, optIn: Boolean(gateway),
      },
      ...(defaultDb ? { default: { db: defaultDb, probe: PROBE, gateway, optIn: false } } : {}),
    };
    const graph = Object.keys(graphEntries).length > 0;
    const backendManifest = await fs.readFile(path.join(ROOT, PACKAGE_DIR, 'package.json'));
    assert.equal(JSON.parse(backendManifest).type, 'module');
    const entries = {
      'package.json': JSON.stringify({ name: 'offthread-electron-smoke', version: '0.0.0', main: 'main.cjs' }),
      'main.cjs': `(${fixtureMain})(${JSON.stringify({ cwd, paths, report, graph, db, defaultDb })});\n`,
      'utility.cjs': `(${fixtureUtility})(${JSON.stringify(utilityCases)});\n`,
      'preload.cjs': `require('electron').contextBridge.exposeInMainWorld('offthreadSmoke', {
        sandboxed: process.sandboxed === true, contextIsolated: process.contextIsolated === true,
        renderer: process.type === 'renderer'
      });`,
      'renderer.html': '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'"><title>Offthread smoke</title>',
      [`${PACKAGE_DIR}/package.json`]: backendManifest,
      ...bundleBytes,
      ...graphEntries,
      [PROBE]: `import { isMainThread, threadId, parentPort } from 'node:worker_threads';
        import { fileURLToPath } from 'node:url';
        import { decompress } from 'fzstd';
        (${fixtureThread})({ isMainThread, threadId, parentPort, fileURLToPath, decompress,
          dependencyURL: import.meta.resolve('fzstd'), entryURL: import.meta.url });\n`,
    };
    for (const entry of ['package.json', 'esm/index.mjs', 'lib/index.js']) {
      const relative = `node_modules/fzstd/${entry}`;
      entries[relative] = await fs.readFile(path.join(ROOT, relative));
    }
    if (gateway) await stageGatewayDependencies(entries);
    for (const [relative, bytes] of Object.entries(entries)) {
      const file = path.join(stage, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    }
    const nativeEntries = Object.keys(entries).filter((entry) => entry.endsWith('.node'));
    assert.ok(nativeEntries.every((entry) => entry.startsWith('node_modules/@koromix/')), 'Unexpected native dependency');
    await asar.createPackageWithOptions(stage, archive, nativeEntries.length ? { unpack: '*.node' } : {});
    for (const [relative, bytes] of Object.entries(entries)) {
      const file = path.normalize(relative);
      const stat = asar.statFile(archive, file);
      if (nativeEntries.includes(relative)) {
        assert.equal(stat.unpacked, true, `${relative} is a third-party native binary`);
      } else {
        assert.equal(typeof stat.offset, 'string', `${relative} must have an archive offset`);
        assert.equal(stat.unpacked, undefined, `${relative} must not be unpacked`);
        assert.equal(stat.integrity?.algorithm, 'SHA256');
        assert.equal(stat.integrity.hash, createHash('sha256').update(bytes).digest('hex'));
      }
      assert.deepEqual(asar.extractFile(archive, file), Buffer.from(bytes), `${relative} must match staged bytes`);
    }
    if (!nativeEntries.length) await assert.rejects(fs.stat(`${archive}.unpacked`), { code: 'ENOENT' });
    await fs.rm(stage, { recursive: true });
    const { headerString } = asar.getRawHeader(archive);
    const headerHash = createHash('sha256').update(headerString).digest('hex');
    await addWinAsarIntegrity(exe, { 'resources/app.asar': { algorithm: 'SHA256', hash: headerHash } });
    const fuseValues = Object.fromEntries(Object.entries(FUSES).map(([name, value]) => [FuseV1Options[name], value]));
    await flipFuses(exe, { version: FuseVersion.V1, ...fuseValues });
    const fuseWire = await getCurrentFuseWire(exe);
    for (const [id, value] of Object.entries(fuseValues)) assert.equal(fuseWire[id], value ? 49 : 48);
    const archiveEvidence = Object.fromEntries(requested.map((entry) => [entry,
      createHash('sha256').update(bundleBytes[entry]).digest('hex')]));
    console.log(JSON.stringify({ fixture: 'isolated ASAR (not the app installer)', mode, graph, expectedElectron,
      headerHash, fusesVerified: FUSES, archivedBundlesSha256: archiveEvidence, unpackedNative: nativeEntries }));

    // Start from a small Windows environment; don't inherit Node/Electron
    // switches, application configuration, account credentials or proxy settings.
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => /^(systemroot|windir|systemdrive|comspec)$/i.test(name)));
    Object.assign(env, {
      APPDATA: paths.appData, LOCALAPPDATA: paths.appData, HOME: paths.home, USERPROFILE: paths.home,
      HOMEDRIVE: path.parse(paths.home).root.slice(0, 2), HOMEPATH: paths.home.slice(2),
      TEMP: paths.temp, TMP: paths.temp,
    });
    const exit = await runElectron(exe, env, cwd, paths.userData);
    let result;
    try {
      result = JSON.parse(await fs.readFile(report, 'utf8'));
    } catch (error) {
      throw new Error(`Electron did not produce a readable report: ${JSON.stringify(exit)}`, { cause: error });
    }
    console.log(JSON.stringify({ result, exit }, null, 2));
    assert.equal(exit.timedOut, false);
    assert.equal(exit.code, 0, 'Electron fixture failed (see result above)');
    assert.equal(result.ok, true);
    assert.equal(result.electron, expectedElectron);
  } finally {
    await fs.rm(work, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
