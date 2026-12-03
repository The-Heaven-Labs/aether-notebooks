import { useState, useEffect, useMemo } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { AppShell } from '../components/AppShell'
import { NumberInput } from '../components/NumberInput'
import { modelReasoningEffortOptions } from '../utils/reasoningEffort'
import { SectionHeader } from '../components/SectionHeader'
import { StyledTable, rowStyle, cellStyle } from '../components/StyledTable'
import { EmptyState } from '../components/EmptyState'
import { Bot, Pencil, ShieldCheck, Trash2 } from 'lucide-react'
import { api, toolsApi } from '../api/client'
import { ConfirmDialog } from '../components/ConfirmDialog'
import type { Agent, ModelConfig, Skill, MCPServerOrg, Tool } from '../types/agent'
import { PermissionsPanel } from '../components/PermissionsPanel'
import { RowAction, RowActionsCell, RowActionsHeader } from '../components/RowActions'
import './AgentsPage.css'

interface AgentForm {
  name: string
  description: string
  system_prompt: string
  model_config_id: string
  subagent_model_config_id: string
  fallback_model_config_id: string
  skill_ids: string[]
  tool_ids: string[]
  mcp_server_ids: string[]
  max_turns: number | null
  reasoning_effort: string
  max_subagents: number | null
  max_subagent_turns: number | null
}

const emptyForm = (): AgentForm => ({
  name: '',
  description: '',
  system_prompt: '',
  model_config_id: '',
  subagent_model_config_id: '',
  fallback_model_config_id: '',
  skill_ids: [],
  tool_ids: [],
  mcp_server_ids: [],
  max_turns: 90,
  reasoning_effort: '',
  max_subagents: 5,
  max_subagent_turns: 20,
})

export function AgentsPage() {
  useEffect(() => { document.title = "Agents — Aether Notebooks" }, [])

  const qc = useQueryClient()
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<AgentForm>(emptyForm())
  const [formError, setFormError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [permissionsTarget, setPermissionsTarget] = useState<{ id: string; name: string } | null>(null)

  const { data: agents = [], isLoading } = useQuery<Agent[]>({
    queryKey: ['agents'],
    queryFn: () => api.get<Agent[]>('/api/v1/agents'),
  })

  const { data: modelConfigs = [] } = useQuery<ModelConfig[]>({
    queryKey: ['model-configs'],
    queryFn: () => api.get<ModelConfig[]>('/api/v1/model-configs'),
  })

  const { data: skills = [] } = useQuery<Skill[]>({
    queryKey: ['skills'],
    queryFn: () => api.get<Skill[]>('/api/v1/skills'),
  })

  const { data: mcpServers = [] } = useQuery<MCPServerOrg[]>({
    queryKey: ['mcp-servers'],
    queryFn: () => api.get<MCPServerOrg[]>('/api/v1/mcp-servers'),
  })

  const { data: tools = [] } = useQuery<Tool[]>({
    queryKey: ['tools'],
    queryFn: toolsApi.list,
  })

  const createMutation = useMutation({
    mutationFn: () => api.post<{ id: string }>('/api/v1/agents', {
      name: form.name,
      description: form.description || undefined,
      system_prompt: form.system_prompt || undefined,
      model_config_id: form.model_config_id || undefined,
      subagent_model_config_id: form.subagent_model_config_id || undefined,
      fallback_model_config_id: form.fallback_model_config_id || undefined,
      skill_ids: form.skill_ids,
      tool_ids: form.tool_ids,
      mcp_server_ids: form.mcp_server_ids,
      max_turns: form.max_turns ?? undefined,
      reasoning_effort: form.reasoning_effort,
      max_subagents: form.max_subagents ?? undefined,
      max_subagent_turns: form.max_subagent_turns ?? undefined,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['agents'] })
      setCreating(false)
      setForm(emptyForm())
      setFormError(null)
    },
    onError: (e: unknown) => setFormError(String(e)),
  })

  const updateMutation = useMutation({
    mutationFn: (id: string) => api.put<{ id: string }>(`/api/v1/agents/${id}`, {
      name: form.name,
      description: form.description || undefined,
      system_prompt: form.system_prompt || undefined,
      model_config_id: form.model_config_id || undefined,
      subagent_model_config_id: form.subagent_model_config_id || undefined,
      fallback_model_config_id: form.fallback_model_config_id || undefined,
      skill_ids: form.skill_ids,
      tool_ids: form.tool_ids,
      mcp_server_ids: form.mcp_server_ids,
      max_turns: form.max_turns ?? undefined,
      reasoning_effort: form.reasoning_effort,
      max_subagents: form.max_subagents ?? undefined,
      max_subagent_turns: form.max_subagent_turns ?? undefined,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['agents'] })
      setEditingId(null)
      setForm(emptyForm())
      setFormError(null)
    },
    onError: (e: unknown) => setFormError(String(e)),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/agents/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agents'] }),
    onError: (e: unknown) => setDeleteError(String(e)),
  })

  const startEdit = (agent: Agent) => {
    setEditingId(agent.id)
    setForm({
      name: agent.name,
      description: agent.description ?? '',
      system_prompt: agent.system_prompt ?? '',
      model_config_id: agent.model_config_id ?? '',
      subagent_model_config_id: agent.subagent_model_config_id ?? '',
      fallback_model_config_id: agent.fallback_model_config_id ?? '',
      skill_ids: agent.skill_ids ?? [],
      tool_ids: agent.tool_ids ?? [],
      mcp_server_ids: agent.mcp_server_ids ?? [],
      max_turns: agent.max_turns ?? 90,
      reasoning_effort: agent.reasoning_effort ?? '',
      max_subagents: agent.max_subagents ?? 5,
      max_subagent_turns: agent.max_subagent_turns ?? 20,
    })
  }

  const toggleSkill = (id: string) => setForm(f => ({
    ...f,
    skill_ids: f.skill_ids.includes(id) ? f.skill_ids.filter(s => s !== id) : [...f.skill_ids, id],
  }))

  const toggleMCPServer = (id: string) => setForm(f => ({
    ...f,
    mcp_server_ids: f.mcp_server_ids.includes(id) ? f.mcp_server_ids.filter(s => s !== id) : [...f.mcp_server_ids, id],
  }))

  const toggleTool = (id: string) => setForm(f => ({
    ...f,
    tool_ids: f.tool_ids.includes(id) ? f.tool_ids.filter(t => t !== id) : [...f.tool_ids, id],
  }))

  const closeAgentModal = () => {
    setCreating(false)
    setEditingId(null)
    setForm(emptyForm())
    setFormError(null)
  }

  const agentFormValid = !!form.name && !!form.model_config_id && !!form.subagent_model_config_id
  const agentModalOpen = creating || editingId !== null
  const agentSubmitPending = createMutation.isPending || updateMutation.isPending
  const submitAgent = () => {
    if (editingId) updateMutation.mutate(editingId)
    else createMutation.mutate()
  }

  return (
    <AppShell>
      <div style={styles.body}>
        <SectionHeader
          title="Agents"
          subtitle={agents.length > 0 ? `${agents.length} agent${agents.length !== 1 ? 's' : ''}` : ''}
        >
          <button type="button" style={styles.newBtn} onClick={() => setCreating(true)}>+ New Agent</button>
        </SectionHeader>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: -16, marginBottom: 24 }}>
          Configure AI agents that can query databases, run notebooks, and use tools.
        </p>

        {agentModalOpen && (
          <div className="agent-modal-scrim" onClick={closeAgentModal}>
            <div
              className="agent-modal-panel"
              role="dialog"
              aria-modal="true"
              aria-label={editingId ? 'Edit Agent' : 'New Agent'}
              tabIndex={-1}
              onClick={e => e.stopPropagation()}
              onKeyDown={e => { if (e.key === 'Escape') closeAgentModal() }}
            >
              <aside className="agent-modal-rail">
                <div className="agent-modal-identity">
                  <div className="agent-modal-glyph"><Bot size={18} /></div>
                  <div>
                    <span className="agent-modal-title">{editingId ? 'Edit Agent' : 'New Agent'}</span>
                    <span className="agent-modal-tag">{editingId ? 'Editing' : 'Draft'}</span>
                  </div>
                </div>
                <div className="agent-modal-summary">
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">Model</span>
                    <span className={form.model_config_id ? 'agent-modal-v' : 'agent-modal-v is-empty'}>{modelConfigs.find(m => m.id === form.model_config_id)?.name ?? 'Not set'}</span>
                  </div>
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">Subagent</span>
                    <span className={form.subagent_model_config_id ? 'agent-modal-v' : 'agent-modal-v is-empty'}>{modelConfigs.find(m => m.id === form.subagent_model_config_id)?.name ?? 'Not set'}</span>
                  </div>
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">Max turns</span>
                    <span className="agent-modal-v">{form.max_turns ?? 90}</span>
                  </div>
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">Reasoning</span>
                    <span className="agent-modal-v">{form.reasoning_effort || 'Model default'}</span>
                  </div>
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">Skills</span>
                    <span className="agent-modal-v">{form.skill_ids.length}</span>
                  </div>
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">Tools</span>
                    <span className="agent-modal-v">{form.tool_ids.length}</span>
                  </div>
                  <div className="agent-modal-row">
                    <span className="agent-modal-k">MCP servers</span>
                    <span className="agent-modal-v">{form.mcp_server_ids.length}</span>
                  </div>
                </div>
                <div className="agent-modal-foot">
                  {formError && <p className="agent-modal-error">{formError}</p>}
                  <button type="button" className="agent-btn-primary agent-modal-block" onClick={submitAgent} disabled={!agentFormValid || agentSubmitPending} title={!form.name ? 'Name is required' : !form.model_config_id ? 'Model config is required' : !form.subagent_model_config_id ? 'Subagent model config is required' : undefined}>
                    {agentSubmitPending ? (editingId ? 'Saving...' : 'Creating...') : (editingId ? 'Save' : 'Create')}
                  </button>
                  <button type="button" className="agent-btn-ghost agent-modal-block" onClick={closeAgentModal}>Cancel</button>
                </div>
              </aside>
              <div className="agent-modal-main">
                <div className="agent-modal-main-head">
                  <span className="agent-modal-mobile-title">{editingId ? 'Edit Agent' : 'New Agent'}</span>
                  <span className="agent-modal-main-label">Configuration</span>
                  <button type="button" className="agent-modal-close" onClick={closeAgentModal} aria-label="Close modal">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
                  </button>
                </div>
                <div className="agent-modal-body">
                  <AgentFormFields
                    form={form} setForm={setForm}
                    modelConfigs={modelConfigs} skills={skills} tools={tools} mcpServers={mcpServers}
                    toggleSkill={toggleSkill} toggleTool={toggleTool} toggleMCPServer={toggleMCPServer}
                  />
                </div>
              </div>
            </div>
          </div>
        )}

        {deleteError && <p style={{ color: 'var(--error)', fontSize: 12 }}>{deleteError}</p>}

        {agents.length === 0 && !isLoading ? (
          <EmptyState
            icon={<Bot size={28} />}
            title="No agents yet"
            text="Agents are AI assistants that can run queries, analyze data, and build notebooks for you."
            action={{ label: '+ New Agent', onClick: () => setCreating(true) }}
          />
        ) : (
          <StyledTable
            headers={['Name', 'Model Config', 'Skills', 'Tools', 'MCP Servers', <RowActionsHeader />]}
            headerClassNames={[undefined, undefined, undefined, undefined, undefined, 'row-actions-header']}
          >
            {agents.map((a) => {
              const mc = modelConfigs.find(m => m.id === a.model_config_id)
              return (
                <tr key={a.id} style={rowStyle} className="favorite-host">
                  <td style={cellStyle}>
                    <strong>{a.name}</strong>
                    {a.description && <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{a.description}</div>}
                  </td>
                  <td style={cellStyle}>
                    {mc ? <span style={styles.badge}>{mc.name}</span> : <span style={{ color: 'var(--text-muted)' }}>default</span>}
                  </td>
                  <td style={cellStyle}>
                    {a.skills?.length
                      ? a.skills.map(s => s.name).join(', ')
                      : a.skill_ids?.length
                        ? a.skill_ids.map(id => skills.find(s => s.id === id)?.name ?? id.slice(0, 8)).join(', ')
                        : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                  </td>
                  <td style={cellStyle}>
                    {a.tools?.length
                      ? a.tools.map(t => t.name).join(', ')
                      : a.tool_ids?.length
                        ? a.tool_ids.map(id => tools.find(t => t.id === id)?.name ?? id.slice(0, 8)).join(', ')
                        : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                  </td>
                  <td style={cellStyle}>
                    {a.mcp_servers?.length
                      ? a.mcp_servers.map(m => m.name).join(', ')
                      : <span style={{ color: 'var(--text-muted)' }}>—</span>}
                  </td>
                  <RowActionsCell favorite={{ resourceType: 'agent', resourceId: a.id }}>
                    <RowAction label="Permissions" icon={<ShieldCheck size={13} />} onClick={() => setPermissionsTarget({ id: a.id, name: a.name })} />
                    <RowAction label="Edit agent" icon={<Pencil size={13} />} accent onClick={() => startEdit(a)} />
                    <RowAction label="Delete agent" icon={<Trash2 size={13} />} danger onClick={() => setDeleteTarget({ id: a.id, name: a.name })} />
                  </RowActionsCell>
                </tr>
              )
            })}
          </StyledTable>
        )}
      </div>
      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete agent"
        message={`Delete "${deleteTarget?.name}"? This cannot be undone.`}
        confirmLabel="Delete"
        destructive
        onConfirm={() => { if (deleteTarget) deleteMutation.mutate(deleteTarget.id); setDeleteTarget(null) }}
        onCancel={() => setDeleteTarget(null)}
      />
      {permissionsTarget && (
        <PermissionsPanel
          resourceType="agent"
          resourceId={permissionsTarget.id}
          resourceName={permissionsTarget.name}
          onClose={() => setPermissionsTarget(null)}
        />
      )}
    </AppShell>
  )
}

function AgentFormFields({ form, setForm, modelConfigs, skills, tools, mcpServers, toggleSkill, toggleTool, toggleMCPServer }: {
  form: AgentForm
  setForm: React.Dispatch<React.SetStateAction<AgentForm>>
  modelConfigs: ModelConfig[]
  skills: Skill[]
  tools: Tool[]
  mcpServers: MCPServerOrg[]
  toggleSkill: (id: string) => void
  toggleTool: (id: string) => void
  toggleMCPServer: (id: string) => void
}) {

  const effortOptions = useMemo(
    () => modelReasoningEffortOptions(modelConfigs.find(m => m.id === form.model_config_id)),
    [modelConfigs, form.model_config_id],
  )

  const [skillSearch, setSkillSearch] = useState('')
  const [toolSearch, setToolSearch] = useState('')
  const [mcpSearch, setMcpSearch] = useState('')

  const filteredSkills = skills.filter(s =>
    s.name.toLowerCase().includes(skillSearch.toLowerCase()) ||
    (s.description ?? '').toLowerCase().includes(skillSearch.toLowerCase())
  )
  const builtinTools = tools.filter(t => t.type === 'builtin')
  const userTools = tools.filter(t => t.type !== 'builtin').sort((a, b) => a.name.localeCompare(b.name))
  const builtinEnabled = builtinTools.length > 0 && builtinTools.every(t => form.tool_ids.includes(t.id))
  const toggleBuiltinAll = () => {
    const ids = builtinTools.map(t => t.id)
    const newIds = builtinEnabled
      ? form.tool_ids.filter(id => !ids.includes(id))
      : [...form.tool_ids, ...ids.filter(id => !form.tool_ids.includes(id))]
    setForm(f => ({ ...f, tool_ids: newIds }))
  }
  const filteredUserTools = userTools.filter(t => t.name.toLowerCase().includes(toolSearch.toLowerCase()))
  const filteredBuiltinTools = builtinTools.filter(t => t.name.toLowerCase().includes(toolSearch.toLowerCase()))
  const filteredMCPs = mcpServers.filter(m =>
    m.name.toLowerCase().includes(mcpSearch.toLowerCase())
  )

  return (
    <div style={styles.formGrid}>
      <label style={styles.label}>Name
        <input style={styles.input} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Data Analyst" />
      </label>
      <label style={styles.label}>Description
        <input style={styles.input} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Answers questions about your data" />
      </label>
      <label style={{ ...styles.label, gridColumn: '1 / -1' }}>System Prompt
        <textarea
          style={{ ...styles.input, minHeight: 80, resize: 'vertical' }}
          value={form.system_prompt}
          onChange={e => setForm(f => ({ ...f, system_prompt: e.target.value }))}
          placeholder="You are a helpful data analyst..."
        />
      </label>
      <label style={styles.label}>Model
        <select style={styles.input} value={form.model_config_id} onChange={e => {
          const modelId = e.target.value
          const options = modelReasoningEffortOptions(modelConfigs.find(m => m.id === modelId))
          setForm(f => ({
            ...f,
            model_config_id: modelId,
            reasoning_effort: options.includes(f.reasoning_effort) ? f.reasoning_effort : '',
          }))
        }}>
          {form.model_config_id === '' && <option value="">Select a model...</option>}
          {modelConfigs.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>
      <label style={styles.label}>Subagent Model
        <select style={styles.input} value={form.subagent_model_config_id} onChange={e => setForm(f => ({ ...f, subagent_model_config_id: e.target.value }))}>
          {form.subagent_model_config_id === '' && <option value="">Select a model...</option>}
          {modelConfigs.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>
      <label style={styles.label}>Fallback Model (used on errors/rate limits)
        <select style={styles.input} value={form.fallback_model_config_id} onChange={e => setForm(f => ({ ...f, fallback_model_config_id: e.target.value }))}>
          <option value="">None</option>
          {modelConfigs.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>
      <label style={styles.label}>Reasoning Effort
        <select
          style={{ ...styles.input, opacity: effortOptions.length === 0 ? 0.6 : 1 }}
          value={form.reasoning_effort}
          disabled={effortOptions.length === 0}
          title={effortOptions.length === 0 ? 'The selected model does not declare reasoning_effort_options' : undefined}
          onChange={e => setForm(f => ({ ...f, reasoning_effort: e.target.value }))}
        >
          <option value="">Model default</option>
          {effortOptions.map(o => <option key={o} value={o}>{o.charAt(0).toUpperCase() + o.slice(1)}</option>)}
        </select>
        <span style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>
          {effortOptions.length === 0
            ? 'The selected model does not declare reasoning-effort options.'
            : 'Options come from the model; a per-chat choice still overrides them.'}
        </span>
      </label>
      <label style={styles.label}>Max Tool Turns
        <NumberInput
          style={styles.input}
          min={1}
          max={200}
          value={form.max_turns}
          onValueChange={v => setForm(f => ({ ...f, max_turns: v }))}
        />
        <span style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>Default: 90, Max: 200</span>
      </label>
      <label style={styles.label}>Max Sub-Agents
        <NumberInput
          style={styles.input}
          min={1}
          max={20}
          value={form.max_subagents}
          onValueChange={v => setForm(f => ({ ...f, max_subagents: v }))}
        />
        <span style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>Default: 5, Max: 20</span>
      </label>
      <label style={styles.label}>Max Sub-Agent Turns
        <NumberInput
          style={styles.input}
          min={1}
          max={200}
          value={form.max_subagent_turns}
          onValueChange={v => setForm(f => ({ ...f, max_subagent_turns: v }))}
        />
        <span style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>Default: 20, Max: 200</span>
      </label>

      {/* Skills — searchable checkbox grid */}
      <div style={{ gridColumn: '1 / -1' }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>Skills</div>
        <input
          style={styles.searchInput}
          placeholder="Search skills..."
          value={skillSearch}
          onChange={e => setSkillSearch(e.target.value)}
        />
        <div style={styles.selectorGrid}>
          {skills.length === 0 && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No skills yet</span>}
          {skills.length > 0 && filteredSkills.length === 0 && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No skills match "{skillSearch}"</span>}
          {filteredSkills.map(s => (
            <label key={s.id} style={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={form.skill_ids.includes(s.id)}
                onChange={() => toggleSkill(s.id)}
              />
              <span style={styles.checkboxText}>{s.name}</span>
            </label>
          ))}
        </div>
        {form.skill_ids.length > 0 && (
          <div style={styles.chipsRow}>
            {form.skill_ids.map(id => {
              const skill = skills.find(s => s.id === id)
              if (!skill) return null
              return (
                <span key={id} style={styles.chip}>
                  {skill.name}
                  <button type="button" onClick={() => toggleSkill(id)} style={styles.chipRemove}>×</button>
                </span>
              )
            })}
          </div>
        )}
      </div>

      {/* Tools — grouped by type */}
      <div style={{ gridColumn: '1 / -1' }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>Tools</div>
        <input
          style={styles.searchInput}
          placeholder="Search tools..."
          value={toolSearch}
          onChange={e => setToolSearch(e.target.value)}
        />
        {tools.length === 0 && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No tools yet — <a href="/tools" style={{ color: 'var(--accent)' }}>create one</a></span>}

        {tools.length > 0 && (
          <>
            {/* Built-in tools: select-all helper that mutates tool_ids */}
            {filteredBuiltinTools.length > 0 && (
              <div style={{ marginBottom: 6 }}>
                <label style={{ ...styles.checkboxLabel, fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={builtinEnabled}
                    onChange={toggleBuiltinAll}
                    ref={el => { if (el) el.indeterminate = builtinTools.some(t => form.tool_ids.includes(t.id)) && !builtinEnabled }}
                  />
                  <span>Built-in Tools ({builtinTools.length})</span>
                </label>
                {!toolSearch && (
                  <div style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 22, marginTop: 2 }}>
                    {builtinTools.map(t => t.name).join(', ')}
                  </div>
                )}
              </div>
            )}

            {/* User-defined tools: individual checkboxes */}
            {filteredUserTools.length > 0 && (
              <div>
                <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4, marginTop: 4 }}>User-defined Tools</div>
                <div style={styles.selectorGrid}>
                  {filteredUserTools.map(t => (
                    <label key={t.id} style={styles.checkboxLabel}>
                      <input
                        type="checkbox"
                        checked={form.tool_ids.includes(t.id)}
                        onChange={() => toggleTool(t.id)}
                      />
                      <span style={styles.checkboxText}>{t.name} <span style={{ opacity: 0.6, fontSize: 10 }}>({t.type})</span></span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {filteredBuiltinTools.length === 0 && filteredUserTools.length === 0 && (
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No tools match "{toolSearch}"</span>
            )}
          </>
        )}

        {form.tool_ids.length > 0 && (
          <div style={styles.chipsRow}>
            {form.tool_ids.map(id => {
              const tool = tools.find(t => t.id === id)
              if (!tool) return null
              return (
                <span key={id} style={styles.chip}>
                  {tool.name}
                  <button type="button" onClick={() => toggleTool(id)} style={styles.chipRemove}>×</button>
                </span>
              )
            })}
          </div>
        )}
      </div>

      {/* MCP Servers — searchable checkbox grid */}
      <div style={{ gridColumn: '1 / -1' }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>MCP Servers</div>
        <input
          style={styles.searchInput}
          placeholder="Search MCP servers..."
          value={mcpSearch}
          onChange={e => setMcpSearch(e.target.value)}
        />
        <div style={styles.selectorGrid}>
          {mcpServers.length === 0 && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No MCP servers configured — <a href="/mcps" style={{ color: 'var(--accent)' }}>create one</a></span>}
          {mcpServers.length > 0 && filteredMCPs.length === 0 && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No servers match "{mcpSearch}"</span>}
          {filteredMCPs.map(m => (
            <label key={m.id} style={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={form.mcp_server_ids.includes(m.id)}
                onChange={() => toggleMCPServer(m.id)}
              />
              <span style={styles.checkboxText}>{m.name} <span style={{ opacity: 0.6, fontSize: 10 }}>({m.type})</span></span>
            </label>
          ))}
        </div>
        {form.mcp_server_ids.length > 0 && (
          <div style={styles.chipsRow}>
            {form.mcp_server_ids.map(id => {
              const srv = mcpServers.find(m => m.id === id)
              if (!srv) return null
              return (
                <span key={id} style={styles.chip}>
                  {srv.name}
                  <button type="button" onClick={() => toggleMCPServer(id)} style={styles.chipRemove}>×</button>
                </span>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

const styles: Record<string, React.CSSProperties> = {
  body: { maxWidth: 1100, margin: '0 auto', padding: '32px 40px', width: '100%' },
  formGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16 },
  label: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' },
  input: { padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 4, fontSize: 13, fontFamily: 'var(--font-mono)', background: 'var(--bg-input)', color: 'var(--text-primary)', marginTop: 2 },
  newBtn: { padding: '7px 16px', background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', border: 'none', borderRadius: 4, fontSize: 13, fontWeight: 600, cursor: 'pointer' },
  badge: { fontSize: 11, fontFamily: 'var(--font-mono)', background: 'var(--accent-light)', color: 'var(--text-secondary)', padding: '2px 7px', borderRadius: 3 },
  searchInput: { width: '100%', padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 4, fontSize: 12, background: 'var(--bg-input)', color: 'var(--text-primary)', outline: 'none', marginBottom: 6 },
  selectorGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 4, maxHeight: 200, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 4, padding: 8, background: 'var(--bg-input)' },
  checkboxLabel: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer', padding: '3px 4px', borderRadius: 3 },
  checkboxText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text-primary)' },
  chipsRow: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 8 },
  chip: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', background: 'var(--accent-light)', border: '1px solid var(--accent)', borderRadius: 12, fontSize: 11, color: 'var(--text-primary)' },
  chipRemove: { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0, fontSize: 13, lineHeight: 1 },
}