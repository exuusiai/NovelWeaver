import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { transition } from './flow'

export type Density = 'lite' | 'work'
const storageKey = 'novelweaver:density'
const DensityContext = createContext<{ density: Density; setDensity: (next: Density) => void } | null>(null)

export function DensityProvider({ children }: { children: ReactNode }) {
  const [density, update] = useState<Density>(() => {
    try { return localStorage.getItem(storageKey) === 'lite' ? 'lite' : 'work' }
    catch { return 'work' }
  })
  const setDensity = useCallback((next: Density) => {
    transition('density', () => {
      update(next)
      try { localStorage.setItem(storageKey, next) } catch { /* Session only. */ }
    })
  }, [])
  const value = useMemo(() => ({ density, setDensity }), [density, setDensity])
  return <DensityContext.Provider value={value}>{children}</DensityContext.Provider>
}

export function useDensity() {
  const value = useContext(DensityContext)
  if (!value) throw new Error('DensityProvider is missing')
  return value
}
