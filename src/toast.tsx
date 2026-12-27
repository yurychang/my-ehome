import { useEffect, useState, useSyncExternalStore } from 'react'
import { Bell, CircleCheck, AlertTriangle, X } from 'lucide-react'

type Notice = { id: number; kind: 'success' | 'error' | 'info'; message: string }
let nextId = 0
let notices: Notice[] = []
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(next: Notice[]) {
  notices = next
  listeners.forEach(listener => listener())
}
function notify(kind: Notice['kind'], message: string) {
  const rest = notices.filter(item => item.message !== message)
  publish([...rest.slice(-2), { id: ++nextId, kind, message }])
}
export const toast = {
  success: (message: string) => notify('success', message),
  error: (message: string) => notify('error', message),
  info: (message: string) => notify('info', message),
}

function Toast({ item }: { item: Notice }) {
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const { kind, message, id } = item
  const Icon = kind === 'error' ? AlertTriangle : kind === 'success' ? CircleCheck : Bell
  function dismiss() {
    publish(notices.filter(n => n.id !== id))
  }
  useEffect(() => {
    if (hover || focused) return
    const timer = window.setTimeout(dismiss, kind === 'error' ? 8000 : 4500)
    return () => clearTimeout(timer)
  }, [hover, focused, id, kind])
  return (
    <div className={'toast ' + kind} role={kind === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <Icon aria-hidden />
      <span>{message}</span>
      <button aria-label="關閉通知" onClick={dismiss}><X /></button>
    </div>
  )
}

export function Toaster({ retry }: { retry?: () => void }) {
  const items = useSyncExternalStore(subscribe, () => notices)
  return (
    <section className="toaster" aria-label="通知">
      {items.map(item => <Toast key={item.id} item={item} />)}
      {retry && (
        <div className="toast error" role="alert">
          <AlertTriangle aria-hidden />
          <span>寫入失敗，草稿仍在視窗中。</span>
          <button onClick={retry}>重試儲存</button>
        </div>
      )}
    </section>
  )
}
