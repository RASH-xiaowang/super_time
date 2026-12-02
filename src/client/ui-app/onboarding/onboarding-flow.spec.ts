import { describe, expect, it } from 'vitest'
import { CONSENT_STAGE, LICENSE_STAGE, SETUP_STAGE, licenseContinueAction, stepIntroStage, visibleIntroStage } from './runtime.ts'
import { ONBOARDING_PAGES, type OnboardingState } from './store.ts'

const pages = ONBOARDING_PAGES.map(({ id }) => id)
const completeIntro: OnboardingState = { completed: false, visited: pages }
const stages = [...pages, CONSENT_STAGE, LICENSE_STAGE, SETUP_STAGE]

describe('启动页账号配置的前置条件', () => {
  it('未同意、没有效许可证或介绍页未看齐，不提供任何前进动作', () => {
    expect(licenseContinueAction(completeIntro, true, true)).toBe('blocked')
    expect(licenseContinueAction(completeIntro, false, false)).toBe('blocked')
    expect(licenseContinueAction({ completed: false, visited: ['home'] }, false, true)).toBe('blocked')
  })

  it('同意之前，直接请求授权／账号配置只能看到同意页，翻页也不能跨过它', () => {
    expect(visibleIntroStage(LICENSE_STAGE, true, false)).toBe(CONSENT_STAGE)
    expect(visibleIntroStage(SETUP_STAGE, true, false)).toBe(CONSENT_STAGE)
    expect(visibleIntroStage(SETUP_STAGE, true, true)).toBe(CONSENT_STAGE)
    expect(stepIntroStage(CONSENT_STAGE, 1, stages, true, false)).toBe(CONSENT_STAGE)
    expect(stepIntroStage(CONSENT_STAGE, -1, stages, true, false)).toBe('about')
  })

  it('未获授权时不能通过翻页或标签打开账号配置', () => {
    expect(visibleIntroStage(SETUP_STAGE, false, false)).toBe(LICENSE_STAGE)
    const afterConsent = [...pages, LICENSE_STAGE, SETUP_STAGE]
    expect(stepIntroStage(LICENSE_STAGE, 1, afterConsent, false, false)).toBe(LICENSE_STAGE)
  })

  it('首启的授权按钮和快捷键只能继续账号配置，已有引导记录则保留授权恢复路径', () => {
    expect(licenseContinueAction(completeIntro, false, true)).toBe('setup')
    expect(stepIntroStage(LICENSE_STAGE, 1, [...pages, LICENSE_STAGE, SETUP_STAGE], false, true)).toBe(SETUP_STAGE)
    const returning = { ...completeIntro, completed: true }
    expect(licenseContinueAction(returning, false, false)).toBe('blocked')
    expect(licenseContinueAction(returning, true, true)).toBe('blocked')
    expect(licenseContinueAction(returning, false, true)).toBe('enter')
  })
})
