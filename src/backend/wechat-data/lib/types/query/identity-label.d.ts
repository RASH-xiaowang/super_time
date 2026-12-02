export declare function isInternalWechatId(value: string): boolean;
/** A bare account id or generated room title is not a nickname. */
export declare function readableIdentityLabel(value: string, raw?: string): string;
/** Prefer a usable contact remark, then the nickname, never the WeChat handle itself. */
export declare function contactIdentityLabel(username: string, remark: string, nickname: string, alias: string): string;
/** Resolve internal IDs in evidence text so synthesis does not copy them into the answer. */
export declare function replaceWechatIds(text: string, labelOf: (id: string) => string | undefined, fallbackOf: (id: string) => string): string;
