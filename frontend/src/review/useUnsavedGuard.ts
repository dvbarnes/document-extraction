import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'

/**
 * Stops the page from being left with unsaved edits. A reload or tab close uses
 * the browser's own prompt; a click on an in-app link is held until the user
 * confirms. (The app uses a plain browser router, which cannot intercept the
 * browser's Back button.)
 */
export function useUnsavedGuard(dirty: boolean) {
  const navigate = useNavigate()
  const [pending, setPending] = useState<string | null>(null)

  useEffect(() => {
    if (!dirty) return
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return
      const anchor = (event.target as Element | null)?.closest?.('a[href]')
      if (!anchor || anchor.getAttribute('target') === '_blank') return
      const href = anchor.getAttribute('href') ?? ''
      if (!href.startsWith('/')) return
      event.preventDefault()
      event.stopPropagation()
      setPending(href)
    }
    window.addEventListener('beforeunload', beforeUnload)
    document.addEventListener('click', onClick, true)
    return () => {
      window.removeEventListener('beforeunload', beforeUnload)
      document.removeEventListener('click', onClick, true)
    }
  }, [dirty])

  return {
    pending,
    stay: () => setPending(null),
    leave: () => {
      const target = pending
      setPending(null)
      if (target) void navigate(target)
    },
  }
}
