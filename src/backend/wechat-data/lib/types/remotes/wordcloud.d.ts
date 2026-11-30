import type { WordCloudOptions, WordCloudResult } from '../query/wordcloud.ts';
export interface createWordcloudRemotesInputs {
    dirs: () => {
        decrypted: string;
        decoded: string;
    };
}
export declare function createWordcloudRemotes(rc: createWordcloudRemotesInputs): {
    getWordCloud(options?: WordCloudOptions): Promise<WordCloudResult>;
};
