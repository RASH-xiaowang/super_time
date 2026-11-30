import type { ScheduledJob, ScheduledJobRunResult } from '../types-schedule.ts';
export interface ScheduleRunDeps {
    generateText: (prompt: string) => Promise<string>;
    dispatchTrigger: (triggerId: number) => Promise<{
        ok: boolean;
        error?: string;
    }>;
}
export declare function runScheduledJob(decryptedDir: string, job: ScheduledJob, deps: ScheduleRunDeps): Promise<ScheduledJobRunResult>;
export declare function runDueScheduledJobs(decryptedDir: string, deps: ScheduleRunDeps, now?: Date): Promise<number>;
export declare function scheduledJobById(decryptedDir: string, id: number): ScheduledJob | undefined;
