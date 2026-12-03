export declare const WAL_HEADER_SZ = 32;
export declare const WAL_FRAME_HEADER_SZ = 24;
/**
 * Patch a decrypted DB file with valid frames from an encrypted WAL.
 * @param walPath - encrypted WAL file path.
 * @param outPath - decrypted DB file to patch in place.
 * @param encKey - derived 32-byte AES-256 key.
 * @returns the number of frames patched.
 */
export declare function decryptWalPatch(walPath: string, outPath: string, encKey: Buffer): Promise<number>;
/** True when at least one complete WAL frame matches the header's salt epoch. */
export declare function walFramesPatchable(walPath: string): Promise<boolean>;
/** Missing/header-only WALs have no work; a nonempty stale or partial epoch needs a retry. */
export declare function walFrameState(walPath: string): Promise<'empty' | 'patchable' | 'deferred'>;
