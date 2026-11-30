/**
 * 媒体域的宿主能力接口（原 `remotes/media.ts` 第 57–74 行）。
 *
 * 单独成文件是为了让拆分出来的每个子模块只依赖**类型**，不必反过来 import 入口 ——
 * 入口要 import 它们，反向再指回来就会形成值 import 环。
 *
 * @module media-context
 */
import type { DecryptStatus, OperationCategory, OperationStatus } from '../types.ts';
/** 处理器需要的宿主能力（由 `WechatDataGateway` 组装；getter 形式保证读到最新目录）。 */
export interface MediaRemoteCtx {
    dirs: () => {
        decrypted: string;
        decoded: string;
    };
    op: (category: OperationCategory, action: string, status: OperationStatus, target?: string, detail?: string) => void;
    /** 微信原始目录（`rawWechatBase(decrypted)`；本文件与它同属宿主层，按函数传进来）。 */
    rawWechatBase: (decrypted: string) => string;
    /**
     * 解密状态机（`getDecryptStatus` 读的那一份 `DecryptStatus`）。
     *
     * 为什么媒体域也要它：批量取原图是**长任务**，进展要能让设置页轮询到（`op` = `image-original-batch`），
     * 而且它与批量解密/升级**共用 `active` 这同一道忙闲闸门** —— 三个动作都会写同一批解码缓存，
     * 同时跑只会互相踩槽位。
     */
    decryptState: DecryptStatus;
    warmDecodedImages: (decryptedDir: string, decodedDir: string, baseDir: string, items: ReadonlyArray<{
        username: string;
        localId: number;
    }>, aesKey: string | undefined, xorKey: number, knownMd5s?: readonly string[]) => Promise<void>;
}
