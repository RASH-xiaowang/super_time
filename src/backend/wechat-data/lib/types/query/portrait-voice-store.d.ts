import type { PortraitVoiceResult } from '../types.ts';
/** 存档目录：解密库的兄弟目录，换数据根时跟账号走。 */
export declare function portraitVoiceDir(decryptedDir: string): string;
/** 读取已保存的人物风格。没有存档时返回 undefined，不在这里生成。 */
export declare function readPortraitVoice(decryptedDir: string, username: string): PortraitVoiceResult | undefined;
/**
 * 把一次写全的人物风格写到硬盘。
 * @returns 写入时间（Unix 秒）。写失败或正文缺段时 undefined。
 */
export declare function savePortraitVoice(decryptedDir: string, username: string, result: PortraitVoiceResult): number | undefined;
