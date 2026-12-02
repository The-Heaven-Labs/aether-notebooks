/** Connector fields the shared execution-picker rule reads. */
export interface PickerConnector {
  id: string
  name: string
  is_provisioner?: boolean
  can_use?: boolean
}

/**
 * True for a provisioner connector this viewer cannot execute through
 * (can_use === false, computed server-side per caller). Only an explicit
 * false blocks — can_use undefined is treated as usable.
 */
export function isBlockedProvisioner(c: Pick<PickerConnector, 'is_provisioner' | 'can_use'>): boolean {
  return c.is_provisioner === true && c.can_use === false
}

/**
 * Option label for a connector in an execution picker: its name plus the
 * reason suffix — "(provisioner)" for an allowed provisioner, "(view only)"
 * when the viewer may not run through it, and no suffix otherwise.
 *
 * "(provisioner — no access)" is a defensive fallback only: execution pickers
 * never list a blocked provisioner ({@link executableConnectorOptions}), so
 * the branch is unreachable through them.
 */
export function connectorOptionLabel(c: Pick<PickerConnector, 'name' | 'is_provisioner' | 'can_use'>): string {
  const suffix = c.is_provisioner === true
    ? (c.can_use === false ? ' (provisioner — no access)' : ' (provisioner)')
    : (c.can_use === false ? ' (view only)' : '')
  return `${c.name}${suffix}`
}

/**
 * True when a stored connector reference points at something the picker's
 * rendered options do not contain — the placeholder-plus-hint state.
 *
 * This only answers the id question. Callers must still gate on the connector
 * catalog being known (query settled / non-empty prop): an empty or unloaded
 * list hides every value, and "can't tell" must never render as "unavailable".
 */
export function isHiddenSelection(
  value: string | null | undefined,
  options: { id: string }[],
): boolean {
  return value != null && value !== '' && !options.some(o => o.id === value)
}

/** Connector fields the demo-visibility rule reads. */
export interface DemoAwareConnector {
  id: string
  type: string
  is_demo?: boolean
  is_provisioner?: boolean
  can_use?: boolean
}

/** Every field the shared execution-picker rule reads. */
export type PickerOptionConnector = PickerConnector & DemoAwareConnector

/**
 * Hides the built-in sample connector from execution pickers unless it is the
 * resource's current value or the org has no real connector to offer. The tour
 * layer bypasses pickers entirely (the starter notebook stores the id), so
 * this rule never makes the sample dataset unreachable.
 *
 * A blocked provisioner is not a usable "real" connector: execution pickers
 * remove it ({@link executableConnectorOptions}), so counting it here would
 * hide the demo and leave the picker empty.
 */
export function demoConnectorOptions<T extends DemoAwareConnector>(
  connectors: T[],
  currentValue?: string | null,
): T[] {
  const isDemo = (c: DemoAwareConnector) => c.is_demo === true || c.type === 'demo'
  const real = connectors.filter(c => !isDemo(c) && !isBlockedProvisioner(c))
  if (real.length > 0) {
    const current = connectors.find(c => c.id === currentValue && isDemo(c))
    return current ? [...real, current] : real
  }
  return [...connectors]
}

/**
 * The shared execution-picker rule: hides the built-in sample connector (unless
 * it is the current value or the org has nothing else) and then removes
 * provisioner connectors that cannot execute for the current viewer. Both
 * filters live here so every picker — the shared selector, the per-cell picker
 * and the Tools form — applies the same policy.
 *
 * A blocked provisioner is never listed — not even when it is the current
 * selection (callers fall back to their placeholder; the stored reference
 * remains until the user picks another connector). The demo filter runs first
 * because it counts real, executable connectors.
 */
export function executableConnectorOptions<T extends PickerOptionConnector>(
  connectors: T[],
  currentValue?: string | null,
): T[] {
  return demoConnectorOptions(connectors, currentValue).filter(c => !isBlockedProvisioner(c))
}
