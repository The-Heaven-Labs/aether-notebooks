import { describe, test, expect } from 'vitest'
import { connectorOptionLabel, demoConnectorOptions, executableConnectorOptions, isBlockedProvisioner, isHiddenSelection } from './connectors'

interface TestConnector {
  id: string
  name: string
  type: string
  is_demo?: boolean
  is_provisioner?: boolean
  can_use?: boolean
}

const CONNECTORS: TestConnector[] = [
  { id: 'svc', name: 'Service', type: 'postgres', can_use: true },
  { id: 'prov-blocked', name: 'Blocked provisioner', type: 'clickhouse', is_provisioner: true, can_use: false },
  { id: 'prov-allowed', name: 'Allowed provisioner', type: 'clickhouse', is_provisioner: true, can_use: true },
  { id: 'prov-unknown', name: 'Unknown provisioner', type: 'clickhouse', is_provisioner: true },
  { id: 'view-only', name: 'View only', type: 'postgres', can_use: false },
]

function ids(connectors: TestConnector[]): string[] {
  return connectors.map(c => c.id)
}

describe('isBlockedProvisioner', () => {
  test('is true only for a provisioner with can_use false', () => {
    expect(isBlockedProvisioner({ is_provisioner: true, can_use: false })).toBe(true)
  })

  test('is false for an allowed provisioner', () => {
    expect(isBlockedProvisioner({ is_provisioner: true, can_use: true })).toBe(false)
  })

  test('is false for a non-provisioner that cannot be used', () => {
    expect(isBlockedProvisioner({ is_provisioner: false, can_use: false })).toBe(false)
  })

  test('is false when can_use is undefined', () => {
    expect(isBlockedProvisioner({ is_provisioner: true })).toBe(false)
  })
})

describe('connectorOptionLabel', () => {
  test('labels a blocked provisioner', () => {
    expect(connectorOptionLabel({ name: 'Provisioner', is_provisioner: true, can_use: false }))
      .toBe('Provisioner (provisioner — no access)')
  })

  test('labels an allowed provisioner', () => {
    expect(connectorOptionLabel({ name: 'Provisioner', is_provisioner: true, can_use: true }))
      .toBe('Provisioner (provisioner)')
  })

  test('labels a view-only connector', () => {
    expect(connectorOptionLabel({ name: 'Read replica', is_provisioner: false, can_use: false }))
      .toBe('Read replica (view only)')
  })

  test('leaves a usable connector unlabelled', () => {
    expect(connectorOptionLabel({ name: 'Service', can_use: true })).toBe('Service')
  })
})

describe('executableConnectorOptions', () => {
  test('hides a non-executable provisioner', () => {
    expect(ids(executableConnectorOptions(CONNECTORS))).not.toContain('prov-blocked')
  })

  test('keeps an allowed provisioner (can_use true)', () => {
    expect(ids(executableConnectorOptions(CONNECTORS))).toContain('prov-allowed')
  })

  test('keeps a provisioner whose can_use is undefined', () => {
    expect(ids(executableConnectorOptions(CONNECTORS))).toContain('prov-unknown')
  })

  test('keeps a non-provisioner can_use false connector untouched', () => {
    expect(ids(executableConnectorOptions(CONNECTORS))).toContain('view-only')
  })

  test('hides a non-executable provisioner even when it is the only option', () => {
    const onlyBlocked: TestConnector[] = [
      { id: 'prov-blocked', name: 'Blocked provisioner', type: 'clickhouse', is_provisioner: true, can_use: false },
    ]
    expect(executableConnectorOptions(onlyBlocked)).toEqual([])
  })

  test('hides a blocked provisioner no matter what extra argument is passed (no selection exception)', () => {
    // The old signature accepted a selectedId that kept the blocked connector
    // as a disabled option; pin that no second argument can bring it back.
    const legacyCall = executableConnectorOptions as unknown as (
      connectors: TestConnector[],
      selectedId?: string | null,
    ) => TestConnector[]
    expect(ids(legacyCall(CONNECTORS, 'prov-blocked'))).not.toContain('prov-blocked')
    expect(ids(legacyCall(CONNECTORS, null))).not.toContain('prov-blocked')
    expect(ids(legacyCall(CONNECTORS, undefined))).not.toContain('prov-blocked')
  })

  test('hides every non-executable provisioner in a mixed list', () => {
    const connectors: TestConnector[] = [
      { id: 'prov-a', name: 'A', type: 'clickhouse', is_provisioner: true, can_use: false },
      { id: 'prov-b', name: 'B', type: 'clickhouse', is_provisioner: true, can_use: false },
    ]
    expect(executableConnectorOptions(connectors)).toEqual([])
  })

  test('only can_use === false hides — falsey-but-not-false values stay', () => {
    const connectors = [{ id: 'weird', name: 'Weird', type: 'clickhouse', is_provisioner: true, can_use: undefined }]
    expect(ids(executableConnectorOptions(connectors as TestConnector[]))).toEqual(['weird'])
  })

  test('returns an empty list unchanged', () => {
    expect(executableConnectorOptions([])).toEqual([])
  })

  describe('demo connector policy', () => {
    const real: TestConnector = { id: 'r1', name: 'Warehouse', type: 'clickhouse' }
    const demo: TestConnector = { id: 'd1', name: 'Sample data', type: 'demo', is_demo: true }

    test('hides the demo connector when real connectors exist', () => {
      expect(ids(executableConnectorOptions([real, demo]))).toEqual(['r1'])
    })

    test('returns the demo connector when it is the only option', () => {
      expect(ids(executableConnectorOptions([demo]))).toEqual(['d1'])
    })

    test('retains a demo connector that is the current value', () => {
      expect(ids(executableConnectorOptions([real, demo], 'd1'))).toEqual(['r1', 'd1'])
    })

    test('does not retain the demo when the current value is a real connector', () => {
      expect(ids(executableConnectorOptions([real, demo], 'r1'))).toEqual(['r1'])
    })

    test('leaves the demo available beside a blocked provisioner', () => {
      const blocked: TestConnector = { id: 'p1', name: 'Provisioner', type: 'clickhouse', is_provisioner: true, can_use: false }
      expect(ids(executableConnectorOptions([blocked, demo]))).toEqual(['d1'])
      // and still hides a blocked provisioner that happens to be current
      expect(ids(executableConnectorOptions([blocked, demo], 'p1'))).toEqual(['d1'])
    })
  })
})

describe('isHiddenSelection', () => {
  test('is false for null, undefined, and the empty string', () => {
    expect(isHiddenSelection(null, CONNECTORS)).toBe(false)
    expect(isHiddenSelection(undefined, CONNECTORS)).toBe(false)
    expect(isHiddenSelection('', CONNECTORS)).toBe(false)
  })

  test('is false when the value is present among the options', () => {
    expect(isHiddenSelection('svc', CONNECTORS)).toBe(false)
  })

  test('is true when the value is absent from the options', () => {
    expect(isHiddenSelection('gone', CONNECTORS)).toBe(true)
  })

  test('is true for any value when the options list is empty', () => {
    // The caller must gate this with a known catalog: an empty list alone
    // cannot distinguish "hidden" from "not loaded".
    expect(isHiddenSelection('svc', [])).toBe(true)
  })
})

describe('demo connector visibility', () => {
  const real = { id: 'r1', name: 'Warehouse', type: 'clickhouse' }
  const demo = { id: 'd1', name: 'Sample data', type: 'demo', is_demo: true }

  it('hides the demo connector when real connectors exist', () => {
    expect(demoConnectorOptions([real, demo]).map(c => c.id)).toEqual(['r1'])
  })

  it('falls back to the demo connector when nothing else exists', () => {
    expect(demoConnectorOptions([demo]).map(c => c.id)).toEqual(['d1'])
  })

  it('always keeps a demo connector that is the current value', () => {
    expect(demoConnectorOptions([real, demo], 'd1').map(c => c.id)).toEqual(['r1', 'd1'])
  })

  it('matches the reserved type when the flag is absent', () => {
    expect(demoConnectorOptions([real, { id: 'd2', name: 'Sample', type: 'demo' }]).map(c => c.id)).toEqual(['r1'])
  })

  it('keeps ordinary connectors untouched', () => {
    expect(demoConnectorOptions([real]).map(c => c.id)).toEqual(['r1'])
  })

  it('does not count a blocked provisioner as a real connector', () => {
    const blocked = { id: 'p1', name: 'Provisioner', type: 'clickhouse', is_provisioner: true, can_use: false }
    expect(demoConnectorOptions([blocked, demo]).map(c => c.id)).toEqual(['p1', 'd1'])
  })

  it('falls back to a blocked provisioner when it is the only connector', () => {
    const blocked = { id: 'p1', name: 'Provisioner', type: 'clickhouse', is_provisioner: true, can_use: false }
    expect(demoConnectorOptions([blocked]).map(c => c.id)).toEqual(['p1'])
  })

  it('does not duplicate a blocked provisioner that is the current value', () => {
    const blocked = { id: 'p1', name: 'Provisioner', type: 'clickhouse', is_provisioner: true, can_use: false }
    expect(demoConnectorOptions([blocked], 'p1').map(c => c.id)).toEqual(['p1'])
  })

  it('hides a reserved-type connector even with an explicit is_demo false', () => {
    const typedDemo = { id: 'd3', name: 'Sample', type: 'demo', is_demo: false }
    expect(demoConnectorOptions([real, typedDemo]).map(c => c.id)).toEqual(['r1'])
  })

  it('hides a non-demo type carrying the is_demo flag', () => {
    const flagged = { id: 'd4', name: 'Sample', type: 'clickhouse', is_demo: true }
    expect(demoConnectorOptions([real, flagged]).map(c => c.id)).toEqual(['r1'])
  })

  it('does not mutate the input array', () => {
    const input = [real, demo]
    const snapshot = input.map(c => ({ ...c }))
    demoConnectorOptions(input, 'd1')
    expect(input).toEqual(snapshot)
  })
})
