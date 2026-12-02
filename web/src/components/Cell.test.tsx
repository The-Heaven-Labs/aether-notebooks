import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { Suspense } from 'react'
import * as Y from 'yjs'
import { ResizableImage } from './MarkdownCell'
import { Cell, collabCache, type NotebookCollab } from './Cell'
import { renderWithProviders } from '../test/utils'
import type { Cell as CellType, ExecuteRouting } from '../types'

// ── Helpers ───────────────────────────────────────────────────────────────────

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeMarkdownCell(source = 'hello'): CellType {
  return {
    id: 'cell-1',
    notebook_id: 'nb-1',
    type: 'text',
    language: 'markdown',
    source,
    outputs: [],
    position: 0,
    created_at: '',
    updated_at: '',
    source_visible: true,
    cell_collapsed: false,
  }
}

function renderMarkdownCell(source = 'hello') {
  const cell = makeMarkdownCell(source)
  const onSourceChange = vi.fn()
  const onSave = vi.fn()
  const utils = renderWithProviders(
    <Suspense fallback={null}>
      <Cell
        cell={cell}
        connectors={[]}
        notebookId="nb-1"
        onRun={vi.fn()}
        onDelete={vi.fn()}
        onSourceChange={onSourceChange}
        onSave={onSave}
        onAssignConnector={vi.fn()}
      />
    </Suspense>
  )
  return { ...utils, onSourceChange, onSave }
}

// ── ResizableImage ─────────────────────────────────────────────────────────────

describe('ResizableImage', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(['x'], { type: 'image/png' }) }))
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('renders an img with a blob url and correct alt', async () => {
    renderWithProviders(<ResizableImage src="/api/v1/attachments/abc123" alt="photo.png" width="100%" />)
    const img = screen.getByRole('img')
    await waitFor(() => expect(img).toHaveAttribute('src', 'blob:mock'))
    expect(img).toHaveAttribute('alt', 'photo.png')
  })

  it('renders the resize handle', () => {
    const { container } = renderWithProviders(<ResizableImage src="/api/v1/attachments/abc123" alt="test" />)
    const handle = container.querySelector('.img-resize-handle')
    expect(handle).not.toBeNull()
  })

  it('calls onResize with the new pixel width after drag', () => {
    const onResize = vi.fn()
    const { container } = renderWithProviders(
      <ResizableImage src="/api/v1/attachments/abc123" alt="test" width="300" onResize={onResize} />
    )
    const handle = container.querySelector('.img-resize-handle')!

    fireEvent.mouseDown(handle, { clientX: 100 })
    fireEvent.mouseMove(document, { clientX: 200 })
    fireEvent.mouseUp(document, { clientX: 200 })

    expect(onResize).toHaveBeenCalledTimes(1)
    const [calledSrc, calledWidth] = onResize.mock.calls[0]
    expect(calledSrc).toBe('/api/v1/attachments/abc123')
    expect(typeof calledWidth).toBe('number')
    expect(calledWidth).toBeGreaterThan(0)
  })

  it('falls back to src when fetch returns non-ok', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404, blob: async () => new Blob(['not found'], { type: 'text/plain' }) }))
    renderWithProviders(<ResizableImage src="/api/v1/attachments/missing" alt="missing" />)
    const img = screen.getByRole('img')
    await waitFor(() => expect(img).toHaveAttribute('src', '/api/v1/attachments/missing'))
  })
})

// ── Markdown image upload ──────────────────────────────────────────────────────

describe('MarkdownView image upload', () => {
  beforeEach(() => {
    // Provide a token so getToken() returns non-null
    localStorage.setItem('aether_token', 'test-token')
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    localStorage.removeItem('aether_token')
    vi.unstubAllGlobals()
  })

  it('paste of an image file uploads and inserts <img> tag in the textarea', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'att-42', filename: 'screenshot.png' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { onSourceChange, onSave } = renderMarkdownCell('before ')

    // Preload lazy MarkdownView so interactions work synchronously
    await act(async () => {
      await import('./MarkdownCell')
    })

    // Enter edit mode by clicking the rendered paragraph (not the hidden textarea)
    fireEvent.click(screen.getByText('before', { selector: 'p' }))
    const textarea = screen.getByPlaceholderText('Write markdown… (Ctrl+V to paste images, drag & drop supported)') as HTMLTextAreaElement

    // Position cursor at end
    textarea.setSelectionRange(7, 7)

    const imageFile = new File(['(binary)'], 'screenshot.png', { type: 'image/png' })
    const clipboardData = {
      files: [imageFile],
    }

    await act(async () => {
      fireEvent.paste(textarea, { clipboardData })
    })

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')).toBe(true)
    })

    const uploadCall = fetchMock.mock.calls.find((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')!
    const [url, opts] = uploadCall
    expect(url).toBe('/api/v1/notebooks/nb-1/attachments')
    expect(opts.method).toBe('POST')
    expect(opts.headers.Authorization).toBe('Bearer test-token')
    expect(opts.body).toBeInstanceOf(FormData)

    await waitFor(() => {
      expect(onSourceChange).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-42" alt="screenshot.png" width="100%">')
      )
    })

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-42" alt="screenshot.png" width="100%">')
      )
    })
  })

  it('upload button opens file input and on file select uploads and inserts <img> tag', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'att-99', filename: 'photo.jpg' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container, onSourceChange, onSave } = renderMarkdownCell('')

    // Enter edit mode by clicking the empty block div
    const emptyBlock = container.querySelector('[data-testid="md-empty-block"]') as HTMLElement
    fireEvent.click(emptyBlock)
    const textarea = screen.getByPlaceholderText('Write markdown… (Ctrl+V to paste images, drag & drop supported)') as HTMLTextAreaElement
    expect(textarea).toBeTruthy()

    // Click the upload button to arm the file input ref
    const uploadBtn = document.querySelector('button[title="Upload image (or paste with Ctrl+V)"]') as HTMLButtonElement
    expect(uploadBtn).not.toBeNull()
    fireEvent.click(uploadBtn)

    // Find file input (hidden)
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).not.toBeNull()

    const imageFile = new File(['(binary)'], 'photo.jpg', { type: 'image/jpeg' })
    Object.defineProperty(fileInput, 'files', { value: [imageFile], configurable: true })

    await act(async () => {
      fireEvent.change(fileInput)
    })

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')).toBe(true)
    })

    const [url] = fetchMock.mock.calls.find((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')!
    expect(url).toBe('/api/v1/notebooks/nb-1/attachments')

    await waitFor(() => {
      expect(onSourceChange).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-99" alt="photo.jpg" width="100%">')
      )
    })

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-99" alt="photo.jpg" width="100%">')
      )
    })
  })

  it('drop of an image file uploads and inserts <img> tag', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'att-drop-1', filename: 'dropped.png' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { onSourceChange, onSave } = renderMarkdownCell('drop here')

    // Click the rendered paragraph to get the block div
    fireEvent.click(screen.getByText('drop here', { selector: 'p' }))

    // Blur to exit edit mode so we can drop on the rendered view
    const textarea = screen.getByPlaceholderText('Write markdown… (Ctrl+V to paste images, drag & drop supported)') as HTMLTextAreaElement
    fireEvent.blur(textarea)

    // Find the rendered block div (the one with the paragraph)
    const blockDiv = screen.getByText('drop here', { selector: 'p' }).parentElement as HTMLElement

    const imageFile = new File(['(binary)'], 'dropped.png', { type: 'image/png' })
    const dataTransfer = {
      files: [imageFile],
    }

    await act(async () => {
      fireEvent.dragOver(blockDiv)
      fireEvent.drop(blockDiv, { dataTransfer })
    })

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')).toBe(true)
    })

    const uploadCall = fetchMock.mock.calls.find((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')!
    expect(uploadCall[0]).toBe('/api/v1/notebooks/nb-1/attachments')

    await waitFor(() => {
      expect(onSourceChange).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-drop-1" alt="dropped.png" width="100%">')
      )
    })

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-drop-1" alt="dropped.png" width="100%">')
      )
    })
  })

  it('upload still works after textarea blurs before file selection', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'att-blur', filename: 'blur.png' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { container, onSourceChange, onSave } = renderMarkdownCell('')

    // Enter edit mode
    const emptyBlock = container.querySelector('[data-testid="md-empty-block"]') as HTMLElement
    fireEvent.click(emptyBlock)
    const textarea = screen.getByPlaceholderText('Write markdown… (Ctrl+V to paste images, drag & drop supported)') as HTMLTextAreaElement

    // Click the upload button to arm the ref
    const uploadBtn = document.querySelector('button[title="Upload image (or paste with Ctrl+V)"]') as HTMLButtonElement
    fireEvent.click(uploadBtn)

    // Grab file input before blur removes the toolbar
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).not.toBeNull()

    // Simulate the file dialog blurring the textarea
    fireEvent.blur(textarea)

    const imageFile = new File(['(binary)'], 'blur.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { value: [imageFile], configurable: true })

    await act(async () => {
      fireEvent.change(fileInput)
    })

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((args: unknown[]) => args[0] === '/api/v1/notebooks/nb-1/attachments')).toBe(true)
    })

    await waitFor(() => {
      expect(onSourceChange).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-blur" alt="blur.png" width="100%">')
      )
    })

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('<img src="/api/v1/attachments/att-blur" alt="blur.png" width="100%">')
      )
    })
  })

  it('upload button is disabled while upload is in progress', async () => {
    // Make fetch hang until we resolve it
    let resolveUpload!: (v: unknown) => void
    const fetchMock = vi.fn().mockReturnValue(
      new Promise((resolve) => { resolveUpload = resolve })
    )
    vi.stubGlobal('fetch', fetchMock)

    const { container } = renderMarkdownCell('')

    // Enter edit mode by clicking the empty block div
    const emptyBlock = container.querySelector('[data-testid="md-empty-block"]') as HTMLElement
    fireEvent.click(emptyBlock)

    // Click the upload button to arm the file input ref
    const uploadBtn = document.querySelector('button[title="Upload image (or paste with Ctrl+V)"]') as HTMLButtonElement
    expect(uploadBtn).not.toBeNull()
    fireEvent.click(uploadBtn)

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const imageFile = new File(['(binary)'], 'loading.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { value: [imageFile], configurable: true })

    // Start the upload (don't await)
    act(() => {
      fireEvent.change(fileInput)
    })

    // While fetch is pending, button should be disabled
    await waitFor(() => {
      const btn = document.querySelector('button[title="Upload image (or paste with Ctrl+V)"]') as HTMLButtonElement
      expect(btn).not.toBeNull()
      expect(btn.disabled).toBe(true)
    })

    // Resolve the upload
    await act(async () => {
      resolveUpload({
        ok: true,
        json: async () => ({ id: 'att-1', filename: 'loading.png' }),
      })
    })

    // After completion button should be enabled again
    await waitFor(() => {
      const btn = document.querySelector('button[title="Upload image (or paste with Ctrl+V)"]') as HTMLButtonElement
      expect(btn.disabled).toBe(false)
    })
  })
})

// ── Accessibility: CodeMirror editor label ────────────────────────────────────

describe('CodeEditorView accessibility', () => {
  it('CodeMirror editor has an aria-label with cell title', async () => {
    const cell: CellType = {
      id: 'cell-aria',
      notebook_id: 'nb-1',
      type: 'code',
      language: 'sql',
      source: 'SELECT 1',
      outputs: [],
      position: 0,
      created_at: '',
      updated_at: '',
      source_visible: true,
      cell_collapsed: false,
      title: 'My Query',
    }
    const { container } = renderWithProviders(
      <Cell
        cell={cell}
        connectors={[]}
        notebookId="nb-1"
        onRun={vi.fn()}
        onDelete={vi.fn()}
        onSourceChange={vi.fn()}
        onAssignConnector={vi.fn()}
        index={2}
      />
    )
    await waitFor(() => {
      const cmContent = container.querySelector('.cm-content')
      expect(cmContent).not.toBeNull()
      expect(cmContent?.getAttribute('aria-label')).toContain('SQL editor: My Query')
    })
  })

  it('CodeMirror editor falls back to cell index when no title', async () => {
    const cell: CellType = {
      id: 'cell-notitle',
      notebook_id: 'nb-1',
      type: 'code',
      language: 'sql',
      source: 'SELECT 1',
      outputs: [],
      position: 0,
      created_at: '',
      updated_at: '',
      source_visible: true,
      cell_collapsed: false,
    }
    const { container } = renderWithProviders(
      <Cell
        cell={cell}
        connectors={[]}
        notebookId="nb-1"
        onRun={vi.fn()}
        onDelete={vi.fn()}
        onSourceChange={vi.fn()}
        onAssignConnector={vi.fn()}
        index={4}
      />
    )
    await waitFor(() => {
      const cmContent = container.querySelector('.cm-content')
      expect(cmContent).not.toBeNull()
      expect(cmContent?.getAttribute('aria-label')).toContain('SQL editor cell 5')
    })
  })
})

// ── Markdown image resize ─────────────────────────────────────────────────────

describe('MarkdownView image resize', () => {
  beforeEach(() => {
    localStorage.setItem('aether_token', 'test-token')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(['x'], { type: 'image/png' }) }))
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() })
  })

  afterEach(() => {
    localStorage.removeItem('aether_token')
    vi.unstubAllGlobals()
  })

  it('resizing an image calls onSourceChange and onSave with updated width', async () => {
    const { onSourceChange, onSave } = renderMarkdownCell('<img src="/api/v1/attachments/abc123" alt="test" width="300">')

    const img = await screen.findByRole('img')
    expect(img).toBeTruthy()

    // Mock getBoundingClientRect so startWidth is predictable (jsdom returns 0)
    Object.defineProperty(img, 'getBoundingClientRect', {
      value: () => ({ width: 300 }),
      configurable: true,
    })

    const handle = document.querySelector('.img-resize-handle')!
    expect(handle).not.toBeNull()

    fireEvent.mouseDown(handle, { clientX: 100 })
    fireEvent.mouseMove(document, { clientX: 200 })
    fireEvent.mouseUp(document, { clientX: 200 })

    await waitFor(() => {
      expect(onSourceChange).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('width="400"')
      )
    })

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        'cell-1',
        expect.stringContaining('width="400"')
      )
    })
  })
})

// ── Row limit select ──────────────────────────────────────────────────────────

describe('row limit select', () => {
  function renderCodeCell(limit: number | null) {
    const cell: CellType = {
      id: 'cell-limit',
      notebook_id: 'nb-1',
      type: 'code',
      language: 'sql',
      source: 'SELECT 1',
      outputs: [],
      position: 0,
      created_at: '',
      updated_at: '',
      source_visible: true,
      cell_collapsed: false,
      limit,
    }
    return renderWithProviders(
      <Suspense fallback={null}>
        <Cell
          cell={cell}
          connectors={[]}
          notebookId="nb-1"
          onRun={vi.fn()}
          onDelete={vi.fn()}
          onSourceChange={vi.fn()}
          onAssignConnector={vi.fn()}
        />
      </Suspense>
    )
  }

  it('renders a synthetic LIMIT option for arbitrary limits', () => {
    const { container } = renderCodeCell(250)
    const select = container.querySelector('select')!
    expect(select.value).toBe('250')
    expect(screen.getByRole('option', { name: 'LIMIT 250' })).toBeTruthy()
  })

  it('shows Unlimited without a synthetic option when limit is null', () => {
    const { container } = renderCodeCell(null)
    const select = container.querySelector('select')!
    expect(select.value).toBe('null')
    expect(screen.queryByRole('option', { name: /^LIMIT 250$/ })).toBeNull()
    expect(screen.getByRole('option', { name: 'Unlimited' })).toBeTruthy()
  })
})

// ── Yjs attach race (P7) ───────────────────────────────────────────────────────

describe('CodeEditorView Yjs attach race', () => {
  const notebookId = 'nb-race'
  const cellId = 'cell-race'

  type SyncedListener = (payload: { state: boolean }) => void

  function makeCodeCell(source: string): CellType {
    return {
      id: cellId,
      notebook_id: notebookId,
      type: 'code',
      language: 'sql',
      source,
      outputs: [],
      position: 0,
      created_at: '',
      updated_at: '',
      source_visible: true,
      cell_collapsed: false,
    }
  }

  function cellElement(
    cell: CellType,
    onSourceChange: (cellId: string, source: string) => void = vi.fn(),
  ) {
    return (
      <Cell
        cell={cell}
        connectors={[]}
        notebookId={notebookId}
        onRun={vi.fn()}
        onDelete={vi.fn()}
        onSourceChange={onSourceChange}
        onAssignConnector={vi.fn()}
      />
    )
  }

  // Fake collab provider registered in the module-level registry so no real
  // HocuspocusProvider/WebSocket is created. `sync()` emits the provider's
  // 'synced' event the same way the real provider does.
  function registerFakeCollab() {
    const doc = new Y.Doc()
    const syncedListeners = new Set<SyncedListener>()
    const entry: NotebookCollab = {
      doc,
      provider: {
        awareness: null,
        on: (event: string, cb: SyncedListener) => {
          if (event === 'synced') syncedListeners.add(cb)
        },
        off: (event: string, cb: SyncedListener) => {
          if (event === 'synced') syncedListeners.delete(cb)
        },
        destroy: () => {},
      } as unknown as NotebookCollab['provider'],
      refCount: 1,
      synced: false,
    }
    collabCache.set(notebookId, entry)
    return {
      entry,
      ytext: doc.getText(`cell:${cellId}`),
      sync: () => {
        entry.synced = true
        syncedListeners.forEach((cb) => cb({ state: true }))
      },
    }
  }

  afterEach(() => {
    collabCache.delete(notebookId)
  })

  it('keeps a pre-sync Yjs update and applies it to the editor on sync', async () => {
    const fake = registerFakeCollab()
    const { container, rerender } = renderWithProviders(cellElement(makeCodeCell('SELECT old')))
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())

    // Agent update_cell arrives while the provider is still syncing: the
    // external-source effect writes the new text into Yjs and advances
    // lastSourceRef, leaving the editor buffer stale.
    rerender(cellElement(makeCodeCell('SELECT new')))
    await waitFor(() => expect(fake.ytext.toString()).toBe('SELECT new'))

    act(() => { fake.sync() })

    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.textContent).toBe('SELECT new')
    })
    expect(fake.ytext.toString()).toBe('SELECT new')
  })

  it('does not clobber a non-empty Yjs doc with the stale editor buffer on sync', async () => {
    const fake = registerFakeCollab()
    fake.ytext.insert(0, 'SELECT new')

    const { container } = renderWithProviders(cellElement(makeCodeCell('SELECT old')))
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())

    act(() => { fake.sync() })

    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.textContent).toBe('SELECT new')
    })
    expect(fake.ytext.toString()).toBe('SELECT new')
  })

  it('applies non-empty Yjs content to an empty editor buffer on sync', async () => {
    const fake = registerFakeCollab()
    fake.ytext.insert(0, 'SELECT new')

    const { container } = renderWithProviders(cellElement(makeCodeCell('')))
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())

    act(() => { fake.sync() })

    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.textContent).toBe('SELECT new')
    })
    expect(fake.ytext.toString()).toBe('SELECT new')
  })

  it('does not duplicate content when the synced event fires repeatedly', async () => {
    const fake = registerFakeCollab()
    fake.ytext.insert(0, 'SELECT new')

    const { container } = renderWithProviders(cellElement(makeCodeCell('SELECT old')))
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())

    act(() => { fake.sync() })
    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.textContent).toBe('SELECT new')
    })

    act(() => { fake.sync() })
    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.textContent).toBe('SELECT new')
    })
    expect(fake.ytext.toString()).toBe('SELECT new')
  })

  it('does not autosave the stale editor buffer when Yjs wins on attach', async () => {
    const fake = registerFakeCollab()
    fake.ytext.insert(0, 'SELECT new')
    const onSourceChange = vi.fn()

    const { container } = renderWithProviders(cellElement(makeCodeCell('SELECT old'), onSourceChange))
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())

    act(() => { fake.sync() })

    await waitFor(() => {
      expect(container.querySelector('.cm-content')?.textContent).toBe('SELECT new')
    })
    expect(onSourceChange).not.toHaveBeenCalledWith(cellId, 'SELECT old')
    expect(onSourceChange).not.toHaveBeenCalled()
  })

  it('external-source effect does not create a provider when none exists', async () => {
    registerFakeCollab()
    const { container, rerender } = renderWithProviders(cellElement(makeCodeCell('SELECT old')))
    await waitFor(() => expect(container.querySelector('.cm-content')).not.toBeNull())

    collabCache.delete(notebookId)
    expect(collabCache.size).toBe(0)

    rerender(cellElement(makeCodeCell('SELECT new')))

    await waitFor(() => expect(collabCache.size).toBe(0))
  })
})

// ── Run endpoint footer ───────────────────────────────────────────────────────

// The notebook tour's output step promises rows *and* timing, so one anchor
// must span the result and the execution footer that carries the timing.
describe('output tour anchor', () => {
  const METRICS = { connect_time_ms: 1, query_time_ms: 2, render_time_ms: 3, total_time_ms: 4 }
  const runAt = new Date('2026-12-01T14:32:05Z')

  function renderOutputCell(outputs: CellType['outputs']) {
    return renderWithProviders(
      <Suspense fallback={null}>
        <Cell
          cell={{
            id: 'cell-output',
            notebook_id: 'nb-1',
            type: 'code',
            language: 'sql',
            source: 'SELECT 1',
            outputs,
            position: 0,
            created_at: '',
            updated_at: '',
            source_visible: true,
            cell_collapsed: false,
          }}
          connectors={[]}
          notebookId="nb-1"
          onRun={vi.fn()}
          onDelete={vi.fn()}
          onSourceChange={vi.fn()}
          onAssignConnector={vi.fn()}
          metrics={METRICS}
          runAt={runAt}
        />
      </Suspense>,
    )
  }

  const TABLE: CellType['outputs'] = [{
    type: 'table',
    data: { columns: [{ name: 'val', type: 'integer' }], rows: [[1]] },
  }]

  it('contains both the result and the execution footer', async () => {
    const { container } = renderOutputCell(TABLE)
    const anchor = await waitFor(() => {
      const el = container.querySelector<HTMLElement>('[data-tour="cell.output"]')
      expect(el).not.toBeNull()
      return el!
    })

    // The table's own chrome…
    expect(within(anchor).getByText(/1 row · 1 column/)).toBeInTheDocument()
    // …and the timing / run stamp the step refers to.
    expect(within(anchor).getByText(/⏱/)).toBeInTheDocument()
    expect(within(anchor).getByText(/Ran/)).toBeInTheDocument()
    expect(within(anchor).getByRole('status')).toBeInTheDocument()
  })

  it('renders the footer in a wrapper without the anchor when there are no outputs', () => {
    renderOutputCell([])
    const footer = screen.getByText(/Ran/)
    expect(footer.closest('[data-tour="cell.output"]')).toBeNull()
    expect(footer.closest('.aether-cell')).not.toBeNull()
  })
})

describe('run endpoint footer', () => {
  const METRICS = { connect_time_ms: 1, query_time_ms: 2, render_time_ms: 3, total_time_ms: 4 }

  function renderRoutedCell(routing?: ExecuteRouting) {
    const cell: CellType = {
      id: 'cell-routing',
      notebook_id: 'nb-1',
      type: 'code',
      language: 'sql',
      source: 'SELECT 1',
      outputs: [],
      position: 0,
      created_at: '',
      updated_at: '',
      source_visible: true,
      cell_collapsed: false,
    }
    return renderWithProviders(
      <Suspense fallback={null}>
        <Cell
          cell={cell}
          connectors={[]}
          notebookId="nb-1"
          onRun={vi.fn()}
          onDelete={vi.fn()}
          onSourceChange={vi.fn()}
          onAssignConnector={vi.fn()}
          metrics={METRICS}
          routing={routing}
        />
      </Suspense>
    )
  }

  it('shows the service, warehouse, and identity that served the run', () => {
    renderRoutedCell({
      warehouse_id: 'wh-1',
      warehouse_name: 'Analytics WH',
      connector_id: 'c-2',
      connector_name: 'CH RW',
      ch_user: 'aether_ab12_u_ef34',
    })

    const chip = screen.getByText(/ran on CH RW/)
    expect(chip).toBeInTheDocument()
    expect(chip).toHaveTextContent('ran on CH RW · Analytics WH')
    expect(chip).toHaveAttribute('title', expect.stringContaining('warehouse: Analytics WH'))
    expect(chip).toHaveAttribute('title', expect.stringContaining('identity: aether_ab12_u_ef34'))
  })

  it('omits the endpoint for a run without warehouse routing', () => {
    renderRoutedCell(undefined)

    expect(screen.queryByText(/ran on/)).toBeNull()
    expect(screen.getByText(/⏱/)).toBeInTheDocument()
  })
})

describe('connector picker provisioner handling', () => {
  const provisionerConnectors = [
    { id: 'conn-prov', name: 'Provisioner', type: 'clickhouse', created_at: '', can_use: false, is_provisioner: true },
    { id: 'conn-svc', name: 'Service', type: 'clickhouse', created_at: '', can_use: true, is_provisioner: false },
  ]

  function codeCell(overrides: Partial<CellType> = {}): CellType {
    return {
      id: 'cell-prov',
      notebook_id: 'nb-1',
      type: 'code',
      language: 'sql',
      source: 'SELECT 1',
      outputs: [],
      position: 0,
      created_at: '',
      updated_at: '',
      source_visible: true,
      cell_collapsed: false,
      ...overrides,
    }
  }

  function renderCodeCell(cell: CellType, connectors = provisionerConnectors, notebookConnectorId?: string) {
    renderWithProviders(
      <Suspense fallback={null}>
        <Cell
          cell={cell}
          connectors={connectors}
          notebookConnectorId={notebookConnectorId}
          notebookId="nb-1"
          onRun={vi.fn()}
          onDelete={vi.fn()}
          onSourceChange={vi.fn()}
          onAssignConnector={vi.fn()}
        />
      </Suspense>
    )
  }

  it('hides a selected blocked provisioner and shows the placeholder', async () => {
    renderCodeCell(codeCell({ connector_id: 'conn-prov' }))

    fireEvent.click(await screen.findByTitle('Click to change connector'))
    expect(await screen.findByRole('option', { name: 'Service' })).toBeEnabled()
    expect(screen.queryByRole('option', { name: /Provisioner/ })).not.toBeInTheDocument()
    // The stored reference falls back to "Inherit from notebook" instead of
    // blanking or mismatching the select; it stays on the cell until reassigned.
    expect(screen.getByRole('combobox', { name: 'Connector' })).toHaveValue('')
  })

  it('shows the unavailable hint when the stored connector is hidden', async () => {
    renderCodeCell(codeCell({ connector_id: 'conn-prov' }))

    fireEvent.click(await screen.findByTitle('Click to change connector'))
    const select = await screen.findByRole('combobox', { name: 'Connector' })
    const hint = screen.getByText('Current connector is unavailable')
    expect(hint).toBeInTheDocument()
    // The inline select announces why it sits on "Inherit from notebook".
    expect(select).toHaveAttribute('aria-describedby', hint.id)
  })

  it('shows no unavailable hint for a visible connector', async () => {
    renderCodeCell(codeCell({ connector_id: 'conn-svc' }))

    fireEvent.click(await screen.findByTitle('Click to change connector'))
    const select = await screen.findByRole('combobox', { name: 'Connector' })
    expect(select).toHaveValue('conn-svc')
    expect(screen.queryByText('Current connector is unavailable')).not.toBeInTheDocument()
    expect(select).not.toHaveAttribute('aria-describedby')
  })

  it('shows no unavailable hint when the cell has no connector', async () => {
    renderCodeCell(codeCell())

    fireEvent.click(await screen.findByTitle('Click to change connector'))
    expect(await screen.findByRole('combobox', { name: 'Connector' })).toHaveValue('')
    expect(screen.queryByText('Current connector is unavailable')).not.toBeInTheDocument()
  })

  it('hides a blocked provisioner when the cell has no connector', async () => {
    renderCodeCell(codeCell())

    fireEvent.click(await screen.findByTitle('Click to change connector'))
    expect(await screen.findByRole('option', { name: 'Service' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Provisioner/ })).not.toBeInTheDocument()
  })

  it('shows the select-a-connector state when only a blocked provisioner exists', async () => {
    renderCodeCell(codeCell(), [provisionerConnectors[0]])

    expect(await screen.findByRole('button', { name: 'Run cell (Ctrl+Enter)' }))
      .toHaveAttribute('title', 'Select a connector first')
  })

  it('shows the inherited notebook connector on the badge', async () => {
    renderCodeCell(codeCell(), provisionerConnectors, 'conn-svc')

    const badge = await screen.findByTitle('Inherited from notebook — click to override')
    expect(badge).toHaveTextContent('Service')

    // The cell itself still reads as inheriting in the picker.
    fireEvent.click(badge)
    expect(await screen.findByRole('combobox', { name: 'Connector' })).toHaveValue('')
  })

  it('prefers an explicit cell connector over the notebook one', async () => {
    renderCodeCell(codeCell({ connector_id: 'conn-svc' }), provisionerConnectors, 'conn-prov')

    expect(await screen.findByTitle('Click to change connector')).toHaveTextContent('Service')
  })
})

// #282: the footer said "Ran 5m ago" (relative only). The run's absolute time
// must be visible and machine-readable so it survives copy/assistive reading.
describe('cell run timestamp', () => {
  it('renders the absolute run time as a <time> element', () => {
    const runAt = new Date('2026-12-01T14:32:05Z')
    const { container } = renderWithProviders(
      <Suspense fallback={null}>
        <Cell
          cell={makeMarkdownCell('hello')}
          connectors={[]}
          notebookId="nb-1"
          onRun={vi.fn()}
          onDelete={vi.fn()}
          onSourceChange={vi.fn()}
          onAssignConnector={vi.fn()}
          runAt={runAt}
        />
      </Suspense>,
    )
    const time = container.querySelector('time')
    expect(time).not.toBeNull()
    expect(time?.getAttribute('datetime')).toBe(runAt.toISOString())
  })
})
