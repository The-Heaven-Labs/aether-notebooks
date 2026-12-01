/**
 * Effort levels a model config declares in
 * `default_params.reasoning_effort_options`. An empty list means the model does
 * not support an explicit reasoning effort, so agents must leave it unset.
 */
export function modelReasoningEffortOptions(
  modelConfig: { default_params?: Record<string, unknown> } | undefined,
): string[] {
  const raw = modelConfig?.default_params?.['reasoning_effort_options']
  if (!Array.isArray(raw)) return []
  return raw.filter((value): value is string => typeof value === 'string' && value.trim() !== '')
}
