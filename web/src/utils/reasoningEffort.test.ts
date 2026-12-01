import { describe, expect, it } from 'vitest'
import { modelReasoningEffortOptions } from './reasoningEffort'

describe('modelReasoningEffortOptions', () => {
  it('reads the options a model config declares', () => {
    expect(modelReasoningEffortOptions({
      default_params: { reasoning_effort_options: ['low', 'medium', 'high'] },
    })).toEqual(['low', 'medium', 'high'])
  })

  it('treats a model without options as not supporting effort', () => {
    expect(modelReasoningEffortOptions(undefined)).toEqual([])
    expect(modelReasoningEffortOptions({ default_params: {} })).toEqual([])
    expect(modelReasoningEffortOptions({ default_params: { reasoning_effort: 'medium' } })).toEqual([])
  })

  it('ignores malformed entries', () => {
    expect(modelReasoningEffortOptions({
      default_params: { reasoning_effort_options: ['low', 3, '', null, 'high'] },
    })).toEqual(['low', 'high'])
  })
})
