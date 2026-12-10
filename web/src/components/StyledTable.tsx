import type React from 'react'
import { Children, cloneElement, isValidElement } from 'react'
import './StyledTable.css'

interface Props {
  headers: React.ReactNode[]
  children: React.ReactNode
  thStyle?: React.CSSProperties
  /** Optional per-column class names, parallel to `headers`; used for column-specific sizing. */
  headerClassNames?: (string | undefined)[]
  /**
   * Optional per-column widths (CSS lengths, parallel to `headers`). Supplying
   * them switches the table to fixed layout so cells can truncate instead of
   * forcing a horizontal scrollbar at narrow desktop widths.
   */
  colWidths?: string[]
  /** Labels for node headers (components) so the narrow stacked layout can label its cells. */
  mobileLabels?: string[]
}

/** Adds data-label to each cell so the <=760px stacked layout can show the column name. */
function labelRows(
  children: React.ReactNode,
  headers: React.ReactNode[],
  mobileLabels?: string[],
): React.ReactNode {
  return Children.map(children, (row) => {
    if (!isValidElement(row)) return row
    const rowChildren = (row.props as { children?: React.ReactNode }).children
    const cells = Children.map(rowChildren, (cell, i) => {
      if (!isValidElement(cell)) return cell
      const colSpan = (cell.props as { colSpan?: number }).colSpan ?? 1
      const label = colSpan > 1
        ? ''
        : mobileLabels?.[i] ?? (typeof headers[i] === 'string' ? headers[i] as string : '')
      return cloneElement(cell as React.ReactElement<{ 'data-label'?: string }>, { 'data-label': label })
    })
    return cloneElement(row as React.ReactElement<{ children?: React.ReactNode }>, { children: cells })
  })
}

const tableWrapStyle: React.CSSProperties = {
  borderRadius: 4,
  // Scroll horizontally instead of clipping: the wrapper is the only element
  // that sees the table's overflow, so an outer scroller would never get any.
  overflowX: 'auto',
  overflowY: 'hidden',
  border: '1px solid var(--border)',
}

// Fixed-layout tables are sized by their columns, so content cannot widen them;
// hiding the 1-2px sub-pixel overflow avoids a permanent empty scrollbar.
const fixedWrapStyle: React.CSSProperties = { ...tableWrapStyle, overflowX: 'clip' }

const tableStyle: React.CSSProperties = {
  width: '100%',
  borderCollapse: 'collapse',
  background: 'var(--bg-card)',
}

const thBase: React.CSSProperties = {
  padding: '10px 16px',
  textAlign: 'left',
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--text-muted)',
  letterSpacing: '0.06em',
  borderBottom: '1px solid var(--border)',
  background: 'var(--bg-card)',
  fontFamily: 'var(--font-mono)',
  textTransform: 'uppercase',
}

export const rowStyle: React.CSSProperties = { borderBottom: '1px solid var(--border)' }
export const cellStyle: React.CSSProperties = { padding: '12px 16px', fontSize: 13, color: 'var(--text-primary)' }

export function StyledTable({ headers, children, thStyle, headerClassNames, colWidths, mobileLabels }: Props) {
  return (
    <div style={colWidths ? fixedWrapStyle : tableWrapStyle}>
      <table className="aether-styled-table" style={colWidths ? { ...tableStyle, tableLayout: 'fixed' } : tableStyle}>
        {colWidths && (
          <colgroup>
            {headers.map((_, i) => (
              <col key={i} style={{ width: colWidths[i] }} />
            ))}
          </colgroup>
        )}
        <thead>
          <tr>
            {headers.map((h, i) => (
              <th key={i} scope="col" className={headerClassNames?.[i]} style={{ ...thBase, ...thStyle }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {labelRows(children, headers, mobileLabels)}
        </tbody>
      </table>
    </div>
  )
}
