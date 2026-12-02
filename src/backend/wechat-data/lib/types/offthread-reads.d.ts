/** No archive refresh, contact FTS rebuild, or mutation may be registered here. */
export declare const READ_LANES: {
    readonly getMessages: "interactive";
    readonly getNewMessages: "interactive";
    readonly getSelfProfile: "interactive";
    readonly getContacts: "interactive";
    readonly getRecords: "analysis";
    readonly getFavorites: "analysis";
    readonly getGroupInfo: "analysis";
    readonly getDailyCounts: "analysis";
    readonly listEditedMessages: "analysis";
    readonly getContact360: "analysis";
    readonly getGroupInsights: "analysis";
    readonly getMediaAssets: "analysis";
};
export type ReadJobName = keyof typeof READ_LANES;
/** 在当前线程执行一个只读查询。 */
export declare function executeRead(name: string, args: unknown): unknown;
