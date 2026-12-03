/** 模型传入的参数。空对象不记。 */
export declare function toolCallArgumentsText(raw: string): string;
/** 工具返回里对人有用的字段。公开查询优先展示 value / label / info。 */
export declare function toolCallResultText(data: unknown): string;
