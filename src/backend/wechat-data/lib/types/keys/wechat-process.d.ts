/**
 * Find the running WeChat main-process pid via tasklist.
 * @returns the first matching pid, or null.
 */
export declare function findWechatPid(): number | null;
/**
 * Scan Weixin.dll for the internal DB key used to unmask V4 candidates.
 * @param wechatInstallDir - optional explicit install dir (may be the version
 * folder or its parent; version subdirectories are probed too).
 * @returns the first 32-byte internal key, or null.
 */
export declare function scanDllInternalKey(wechatInstallDir?: string): Buffer | null;
