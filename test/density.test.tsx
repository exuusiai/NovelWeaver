import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { DensityProvider, useDensity } from '../src/density-context'
import { transition } from '../src/flow'

vi.mock('../src/flow', () => ({ transition: vi.fn((_kind, apply) => apply()) }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

function readProvider() {
  let value!: ReturnType<typeof useDensity>
  function Consumer() {
    value = useDensity()
    return null
  }
  renderToStaticMarkup(<DensityProvider><Consumer /></DensityProvider>)
  return value
}

it('defaults to work for existing routes and invalid preferences', () => {
  for (const stored of [null, 'work', 'unknown']) {
    vi.stubGlobal('localStorage', { getItem: () => stored })
    expect(readProvider().density).toBe('work')
  }
})

it('applies the shared transition and restores the persisted choice on a fresh mount', () => {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) })
  readProvider().setDensity('lite')
  expect(transition).toHaveBeenCalledWith('density', expect.any(Function))
  expect(storage.get('novelweaver:density')).toBe('lite')
  expect(readProvider().density).toBe('lite')
  readProvider().setDensity('work')
  expect(readProvider().density).toBe('work')
})
