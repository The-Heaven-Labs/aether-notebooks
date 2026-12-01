import { describe, expect, it, vi, afterEach } from 'vitest'
import { extractMarkdownImageUrls, inlineMarkdownImages } from './notebookExport'

afterEach(() => vi.unstubAllGlobals())

describe('export image inlining', () => {
  it('finds markdown and inline-HTML image sources', () => {
    const source = '![chart](/api/v1/attachments/a1) and <img src="/logo.png" alt="x"> and ![ext](https://cdn.test/p.png)'
    expect(extractMarkdownImageUrls(source)).toEqual([
      '/api/v1/attachments/a1',
      '/logo.png',
      'https://cdn.test/p.png',
    ])
  })

  it('replaces an attachment URL with a data URL (#280)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const token = 'session-token'
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'aether_token' ? token : null),
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    })

    const out = await inlineMarkdownImages('![shot](/api/v1/attachments/a1)')

    expect(out).toMatch(/^!\[shot\]\(data:image\/png;base64,/)
    expect(out).not.toContain('/api/v1/attachments/a1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${token}` })
  })
})
