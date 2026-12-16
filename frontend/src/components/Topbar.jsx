import { useContext, useLayoutEffect, useRef } from 'react'
import AppShell from './AppShell'
import { ShellContext } from '../shellContext'

export default function Topbar(props) {
  const shell = useContext(ShellContext)
  const owner = useRef(Symbol('page-shell'))
  useLayoutEffect(() => {
    if (!shell) return undefined
    const token = owner.current
    return () => shell.unregister(token)
  }, [shell])
  useLayoutEffect(() => {
    if (!shell) return
    shell.register(owner.current, props)
  }, [shell, props])
  // Standalone page renders (including component selftests) retain a local shell.
  return shell ? null : <AppShell {...props} />
}
