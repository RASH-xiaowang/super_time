'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Never inherit credentials, live data paths, or overrides that affect application gates. */
function preparePackagedSmoke(work, parentEnv = process.env) {
  const userData = path.join(work, 'profile');
  const source = path.join(work, 'empty-source');
  const data = path.join(work, 'wechat-data');
  const decrypted = path.join(data, 'decrypted');
  const decoded = path.join(data, 'decoded_images');
  const home = path.join(work, 'home');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const temp = path.join(work, 'tmp');
  for (const dir of [userData, source, decrypted, decoded, appData, localAppData, temp]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env = Object.fromEntries(Object.entries(parentEnv)
    .filter(([key]) => /^(?:systemroot|windir|systemdrive|comspec)$/i.test(key)));
  const winDir = parentEnv.SystemRoot || parentEnv.SYSTEMROOT || parentEnv.WINDIR || parentEnv.windir;
  const shot = path.join(work, 'startup.png');
  Object.assign(env, {
    ...(winDir ? { Path: path.join(winDir, 'System32') } : {}),
    HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localAppData, TEMP: temp, TMP: temp,
    HOMEDRIVE: path.parse(home).root.slice(0, 2), HOMEPATH: home.slice(2),
    SUPERTIME_USER_DATA_DIR: userData, SUPERTIME_SCREENSHOT: shot,
    SUPERTIME_DISABLE_UPDATE_CHECK: '1', SUPERTIME_DUMP_DOM: '1',
    DSH_HOME: userData, DSH_WECHAT_DATA_DIR: data, DSH_WECHAT_DECRYPTED_DIR: decrypted,
    DSH_WECHAT_DECODED_DIR: decoded, DSH_WECHAT_SOURCE_DIR: source, DSH_WECHAT_BASE_DIR: source,
    // Data attribution in an empty test tree only; not a credential and does not authorize anything.
    DSH_WECHAT_SELF_WXID: 'wxid_smoke_fixture',
  });
  return { env, userData, shot, data, source };
}

module.exports = { preparePackagedSmoke };
