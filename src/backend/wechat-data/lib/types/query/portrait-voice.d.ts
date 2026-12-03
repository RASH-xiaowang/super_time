/**
 * 从一位好友的聊天里整理可交给大模型的人物风格。
 *
 * 这里只整理材料和校验正文，不调用模型。风格、回复方式、经验和情感都只认
 * 对方原话里反复出现的说法；「我」的句子只用来看对方在接什么。
 */
import type { PersonalityMaterial } from './portrait-personality.ts';
/** 人物风格必须写完的板块。缺任何一块都视为没写全，也不能落盘。 */
export declare const VOICE_SECTIONS: readonly ["说话风格", "回复技巧", "经验与见识", "情感倾向", "人物定位"];
export declare const VOICE_SYSTEM: string;
/** 某段标题后的正文。没有这段，或标题后是空的，返回空字符串。 */
export declare function voiceSectionBody(text: string, title: (typeof VOICE_SECTIONS)[number]): string;
/** 五段标题后是否各有正文。人物定位太短，也算没写完。 */
export declare function missingVoiceSections(text: string): string[];
/** 对方原话要够多，才值得判断说话风格。图片不能代替原话。 */
export declare function voiceMaterialEnough(material: PersonalityMaterial): boolean;
/** 送给模型的用户提示词。数字来自本次样本，提示词要求模型不要改这些数字。 */
export declare function voiceUserPrompt(material: PersonalityMaterial): string;
