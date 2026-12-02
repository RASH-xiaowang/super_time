import type { ScheduledJobInput, ScheduledJobMutation, ScheduledJobRunResult, ScheduledJobSnapshot } from '@deepseek-ai/dsh-wechat-data/types'
import { remote, unwrap } from './api-core.ts'

export async function apiListScheduledJobs(): Promise<ScheduledJobSnapshot> {
  return unwrap(await remote().listScheduledJobs())
}

export async function apiSaveScheduledJob(options: ScheduledJobInput): Promise<ScheduledJobMutation> {
  return unwrap(await remote().saveScheduledJob(options))
}

export async function apiDeleteScheduledJob(id: number): Promise<ScheduledJobMutation> {
  return unwrap(await remote().deleteScheduledJob({ id }))
}

export async function apiRunScheduledJobNow(id: number): Promise<ScheduledJobRunResult> {
  return unwrap(await remote().runScheduledJobNow({ id }))
}
