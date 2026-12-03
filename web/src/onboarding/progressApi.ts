import { api } from '../api/client'
import type { OnboardingDoc, TourId, TourStatus } from './types'

export function getOnboarding(): Promise<OnboardingDoc> {
  return api.get<OnboardingDoc>('/api/v1/onboarding')
}

export interface OnboardingPatch {
  tour?: TourId
  status?: TourStatus
  step?: number
  checklist_dismissed?: boolean
}

export function patchOnboarding(patch: OnboardingPatch): Promise<OnboardingDoc> {
  return api.patch<OnboardingDoc>('/api/v1/onboarding', patch)
}

export function createStarterNotebook(): Promise<{ notebook_id: string; created: boolean }> {
  return api.post<{ notebook_id: string; created: boolean }>('/api/v1/onboarding/starter-notebook', {})
}

export function createStarterDashboard(): Promise<{ dashboard_id: string; created: boolean }> {
  return api.post<{ dashboard_id: string; created: boolean }>('/api/v1/onboarding/starter-dashboard', {})
}
