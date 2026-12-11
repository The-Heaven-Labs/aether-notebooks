import { api } from './client'
import type { ConnectorSchema } from '../types'

export function connectorSchemaQueryKey(connectorId: string) {
  return ['connector-schema', connectorId] as const
}

export function getConnectorSchema(connectorId: string): Promise<ConnectorSchema> {
  return api.get<ConnectorSchema>(`/api/v1/connectors/${connectorId}/schema`)
}

/** The object list without per-column data: what pickers actually need. */
export interface ConnectorSchemaNames {
  tables: Array<{ schema: string; name: string }>
  hidden_tables?: number
}

export function connectorSchemaNamesQueryKey(connectorId: string) {
  return ['connector-schema-names', connectorId] as const
}

/**
 * Names-only catalog read. The full schema carries every column of every
 * table, which is tens of megabytes on a large warehouse and useless to a
 * database/table chooser.
 */
export function getConnectorSchemaNames(connectorId: string): Promise<ConnectorSchemaNames> {
  return api.get<ConnectorSchemaNames>(`/api/v1/connectors/${connectorId}/schema?names_only=1`)
}
