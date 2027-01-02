import { useSyncExternalStore } from 'react'

/** The app's md breakpoint: below it the page uses the phone layout. */
const PHONE_QUERY = '(max-width: 767px)'

const query = () => (typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null)

function subscribe(onChange: () => void): () => void {
  const media = query()
  media?.addEventListener('change', onChange)
  return () => media?.removeEventListener('change', onChange)
}

export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribe, () => query()?.matches ?? false, () => false)
}
