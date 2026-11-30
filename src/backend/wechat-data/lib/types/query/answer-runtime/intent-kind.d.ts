import type { AnswerIntentContext, AnswerIntentKind, AnswerMediaType, AnswerMessageReference, AnswerTimeRange } from './intent-types.ts';
export declare function decideKind(input: {
    q: string;
    timeRange?: AnswerTimeRange;
    mediaTypes: readonly AnswerMediaType[];
    messageRef?: AnswerMessageReference;
    entities: readonly string[];
    knownEntities: readonly string[];
    hasHistory: boolean;
    hasReferenceContext: boolean;
    context?: AnswerIntentContext;
    sessionContact?: string;
}): {
    kind: AnswerIntentKind;
    confidence: number;
    reason: string;
    signals: string[];
    needsClarification?: boolean;
    candidateKind?: AnswerIntentKind;
};
