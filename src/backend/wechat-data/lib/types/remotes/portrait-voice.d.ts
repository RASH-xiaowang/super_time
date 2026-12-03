/**
 * 人物风格：把一位好友的聊天和朋友圈文字送到当前模型，写出五段定位。
 *
 * 不附图片。说话方式和回复技巧都在原话里，画面不能代替对方怎么接话。
 * 打开画像只读存档；用户点生成时才调用模型。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { PortraitVoiceResult } from '../types.ts';
export interface PortraitVoiceDeps {
    decryptedDir: string;
    selfUsername: string;
    ctx: Context;
    privacyGate: (feature: string, stats: {
        sessions: number;
        messages: number;
    }, texts: string[]) => string[];
    op: (category: 'task', action: string, status: 'ok' | 'fail', target: string, detail: string) => void;
}
/** 生成一位好友的人物风格。未要求重跑时先返回本机存档。材料不足或没配模型时不调用模型。 */
export declare function analyzePortraitVoice(deps: PortraitVoiceDeps, username: string, refresh?: boolean, cacheOnly?: boolean): Promise<PortraitVoiceResult>;
