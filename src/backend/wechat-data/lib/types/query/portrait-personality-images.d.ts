import type { PersonalityMomentImageRef } from './portrait-personality.ts';
export interface PortraitVisionImage {
    dataUrl: string;
    mediaType: string;
    source: 'chat' | 'moment';
}
export declare function loadPortraitVisionImages(input: {
    decryptedDir: string;
    decodedDir: string;
    /** 画像对象——本机会话 ID，等价于 `WechatSession.username`。 */
    talker: string;
    localIds: readonly number[];
    momentImages: readonly PersonalityMomentImageRef[];
    wechatBaseDir?: string;
    aesKey?: string;
    xorKey: number;
}): Promise<PortraitVisionImage[]>;
