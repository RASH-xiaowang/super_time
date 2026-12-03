/**
 * 定时任务：到点把一条消息写入消息列表，或触发一条已有的「任务信息」。
 *
 * 消息不会直接写进微信。到点后进入消息列表，由已经配好的 Webhook 或托管应用发出。
 */
export type ScheduleKind = 'message' | 'task';
export type ScheduleRepeat = 'once' | 'daily' | 'weekly';
export type ScheduleContentSource = 'custom' | 'llm' | 'api' | 'todos';
export interface ScheduledJob {
    id: number;
    name: string;
    enabled: boolean;
    kind: ScheduleKind;
    repeat: ScheduleRepeat;
    /** HH:mm，本地时间。 */
    timeHm: string;
    /** 只跑一次时的日期 YYYY-MM-DD。 */
    onceDate: string;
    /** 每周几，1=周一 … 7=周日。 */
    weekdays: number[];
    chatUsername: string;
    chatName: string;
    targetUsername: string;
    targetName: string;
    contentSource: ScheduleContentSource;
    /** 自定义正文，或大模型的生成要求。 */
    body: string;
    apiUrl: string;
    /** 消息从哪发出。手填的 http(s) 地址；选了托管应用时可以是脱敏展示。 */
    webhookUrl: string;
    /** 托管应用实例 id。非空时以实例地址为准。 */
    appInstanceId: string;
    taskId: number;
    lastRunAt: number;
    lastStatus: string;
    lastError: string;
    createdAt: number;
    updatedAt: number;
}
export interface ScheduledJobInput {
    id?: number;
    name?: string;
    enabled?: boolean;
    kind?: ScheduleKind;
    repeat?: ScheduleRepeat;
    timeHm?: string;
    onceDate?: string;
    weekdays?: number[];
    chatUsername?: string;
    chatName?: string;
    targetUsername?: string;
    targetName?: string;
    contentSource?: ScheduleContentSource;
    body?: string;
    apiUrl?: string;
    webhookUrl?: string;
    appInstanceId?: string;
    taskId?: number;
}
export interface ScheduledJobSnapshot {
    items: ScheduledJob[];
    readError?: string;
}
export interface ScheduledJobMutation {
    ok: boolean;
    id?: number;
    error?: string;
}
export interface ScheduledJobRunResult {
    ok: boolean;
    detail?: string;
    error?: string;
}
