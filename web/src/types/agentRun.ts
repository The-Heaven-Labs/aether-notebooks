/**
 * Wire types for `GET /api/v1/admin/agent-runs` and the admin stop control.
 * The listing deliberately carries identifiers, counts and token totals only:
 * message and tool content never reaches this surface.
 */

export type AgentRunState = 'running' | 'waiting_confirmation' | 'waiting_answer' | 'cancelling'

export interface AgentRunTokens {
  input: number
  output: number
  reasoning: number
  cache_read: number
  subagent_input: number
  subagent_output: number
}

export interface AgentRun {
  run_id: string
  session_id: string
  state: AgentRunState
  state_since: string
  started_at: string
  elapsed_ms: number
  current_turn: number
  max_turns: number
  session_title: string | null
  notebook_id: string | null
  notebook_title: string | null
  agent_id: string
  agent_name: string
  model_name: string
  user_id: string
  user_email: string
  org_id: string
  org_name: string
  tokens: AgentRunTokens
  model_calls: number
  message_count: number
  last_activity_at: string | null
}

export interface AgentRunsResponse {
  generated_at: string
  runs: AgentRun[]
}

export interface AgentRunStopResponse {
  session_id: string
  /** "cancelling" when the stop was applied, "not_running" when nothing was live. */
  state: string
  runs_cancelled: number
}

/** One session's outcome inside a bulk stop response. */
export interface AgentRunBulkStopResult {
  session_id: string
  /** Absent when this session failed; `error` explains why. */
  state?: string
  runs_cancelled: number
  error?: string
}

export interface AgentRunBulkStopResponse {
  /** Sessions the stop was applied to. */
  stopped: number
  results: AgentRunBulkStopResult[]
}
