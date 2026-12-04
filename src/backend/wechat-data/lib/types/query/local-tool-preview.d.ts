type PreviewRead = (url: string, options: {
    signal: AbortSignal;
    headers?: Record<string, string>;
}) => Promise<{
    text: string;
    contentType: string;
}>;
import type { LocalToolPreviewInput, LocalToolPreviewResult } from '../types-local-tools.ts';
export declare function previewLocalTool(decryptedDir: string, input: LocalToolPreviewInput | undefined, read?: PreviewRead): Promise<LocalToolPreviewResult>;
export {};
