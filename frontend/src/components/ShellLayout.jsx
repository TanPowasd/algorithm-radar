import { useCallback, useMemo, useState } from 'react'
import AppShell from './AppShell'
import { ShellContext } from '../shellContext'

function sameHud(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.samples === b.samples && a.models === b.models && a.view === b.view
}

function sameShellProps(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.onOpenAuth === b.onOpenAuth
    && a.onOpenPublish === b.onOpenPublish
    && a.onOpenImport === b.onOpenImport
    && sameHud(a.hud, b.hud)
}

/** Keep navigation mounted while lazy routes change; pages supply their own actions. */
export default function ShellLayout({ children }) {
  const [page, setPage] = useState(null)
  const register = useCallback((owner, props) => setPage((current) => {
    if (current?.owner === owner && sameShellProps(current.props, props)) return current
    return { owner, props }
  }), [])
  const unregister = useCallback((owner) => setPage((current) => current?.owner === owner ? null : current), [])
  const context = useMemo(() => ({ register, unregister }), [register, unregister])
  return <ShellContext.Provider value={context}>
    <AppShell {...page?.props} />
    {children}
  </ShellContext.Provider>
}
