interface LlmLike {
    stream: (options: unknown) => AsyncIterable<unknown>;
}
export declare function generateScheduledText(llm: LlmLike, selection: {
    provider: string;
    model: string;
} | undefined, prompt: string): Promise<string>;
export {};
