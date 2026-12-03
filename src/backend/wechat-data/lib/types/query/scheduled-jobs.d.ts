import type { ScheduledJob, ScheduledJobInput, ScheduledJobMutation, ScheduledJobSnapshot } from '../types-schedule.ts';
export declare function listScheduledJobs(decryptedDir: string): ScheduledJobSnapshot;
export declare function saveScheduledJob(decryptedDir: string, input: ScheduledJobInput | undefined): ScheduledJobMutation;
export declare function deleteScheduledJob(decryptedDir: string, id: number): ScheduledJobMutation;
export declare function markScheduledJobRun(decryptedDir: string, id: number, status: string, error: string, disable: boolean): void;
/** 过了设定时刻之后还认这一轮的宽限。事件循环忙过整分钟时，不会直接拖到第二天。 */
export declare const SCHEDULE_GRACE_MS = 90000;
/**
 * 这一轮该跑的任务。
 *
 * 从设定时刻起的 90 秒内都算这一轮，同一轮用 lastRunAt 挡住重复。
 * 只认「当前这一分钟」会让检查晚几秒就整段错过，下一次要等到明天。
 */
export declare function dueScheduledJobs(jobs: readonly ScheduledJob[], now: Date): ScheduledJob[];
/** 距离下一个本地分钟 0 秒还有多久。已经卡在 0 秒时等到下一分钟，避免 0 延时连着触发。 */
export declare function msUntilNextLocalMinute(now: Date): number;
