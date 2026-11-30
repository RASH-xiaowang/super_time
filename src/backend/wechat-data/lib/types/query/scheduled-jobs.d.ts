import type { ScheduledJob, ScheduledJobInput, ScheduledJobMutation, ScheduledJobSnapshot } from '../types-schedule.ts';
export declare function listScheduledJobs(decryptedDir: string): ScheduledJobSnapshot;
export declare function saveScheduledJob(decryptedDir: string, input: ScheduledJobInput | undefined): ScheduledJobMutation;
export declare function deleteScheduledJob(decryptedDir: string, id: number): ScheduledJobMutation;
export declare function markScheduledJobRun(decryptedDir: string, id: number, status: string, error: string, disable: boolean): void;
/** 这一分钟该跑的任务。缺过的 lastRunAt 按 0，避免新任务永远等不到第一次。 */
export declare function dueScheduledJobs(jobs: readonly ScheduledJob[], now: Date): ScheduledJob[];
