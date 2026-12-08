/**
 * Delete one subagent, or clear them all, from the host's subagent catalog dropdown ("N 个子智能体").
 *
 * The host's catalog is append-only and its rows expose no removal, so this plugin stops and releases a subagent on the
 * server (tombstone, interrupt, close its Harness process, drop its binding and worktree) and keeps its row hidden here.
 * "Clear all" sits in the dropdown's own footer slot; each row's delete button is added to the rendered row, whose React
 * key is the child Session id. The confirmation lives in a `shell.overlay` so it outlives the dropdown it closes.
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import { ActionDialogView, type ActionDialog } from './agent-board-view.js'

/** The two Remote calls, already unwrapped. */
export interface SubagentCleanupInjected {
  load: (sessionId: string) => Promise<{ removed: string[]; direct: string[] }>
  remove: (request: { sessionId: string; all?: boolean }) => Promise<{ removed: string[]; direct: string[] }>
}

type Translate = (key: string, params?: Record<string, unknown>) => string

export const subagentCleanupZh = {
  'subagentCleanup.remove': '删除',
  'subagentCleanup.removeLabel': '删除 {name}',
  'subagentCleanup.clearAll': '清理全部子智能体',
  'subagentCleanup.removeTitle': '删除子智能体「{name}」？',
  'subagentCleanup.clearTitle': '清理全部 {count} 个子智能体？',
  'subagentCleanup.detail': '正在运行的会被中断，外部 Harness 进程会关闭，独立 worktree 中未合并的改动会被丢弃，下级子智能体一并删除。删除后不能再继续，会话记录仍保留。',
  'subagentCleanup.clearConfirm': '全部清理',
}
export const subagentCleanupEn: Record<keyof typeof subagentCleanupZh, string> = {
  'subagentCleanup.remove': 'Delete',
  'subagentCleanup.removeLabel': 'Delete {name}',
  'subagentCleanup.clearAll': 'Clear all subagents',
  'subagentCleanup.removeTitle': 'Delete subagent “{name}”?',
  'subagentCleanup.clearTitle': 'Clear all {count} subagents?',
  'subagentCleanup.detail': 'A running one is interrupted, its external Harness process closed, and unmerged changes in its own worktree discarded; its own subagents go too. It cannot be continued afterwards; its session history is kept.',
  'subagentCleanup.clearConfirm': 'Clear all',
}

// ---- shared state: removed ids, each root's direct children, the pending confirmation ----

type Pending = { kind: 'one'; id: string; name: string } | { kind: 'all'; root: string; count: number }
const state = { removed: new Set<string>(), direct: new Map<string, string[]>(), pending: undefined as Pending | undefined, version: 0 }
const listeners = new Set<() => void>()
const loading = new Map<string, Promise<void>>()
const publish = (): void => { state.version++; for (const listener of listeners) listener() }
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const useVersion = (): number => useSyncExternalStore(subscribe, () => state.version)

/**
 * Ask for confirmation. The dropdown sits in the top layer above any dialog, so it closes first: a pointer press outside
 * it does that, and unlike Escape it cannot reach a global shortcut such as stopping a running turn.
 */
function confirm(pending: Pending): void {
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  state.pending = pending
  publish()
}

function apply(root: string, result: { removed: string[]; direct: string[] }): void {
  state.removed = new Set(result.removed)
  state.direct.set(root, result.direct)
  publish()
}

/** Read a root's cleanup state once at a time; a failed read is retried on the next sync. */
function ensure(root: string, inject: SubagentCleanupInjected, force = false): void {
  if (loading.has(root) || (!force && state.direct.has(root))) return
  const work = inject.load(root).then(result => { apply(root, result) }, () => {}).finally(() => { loading.delete(root) })
  loading.set(root, work)
}

/** Direct children of `root` still shown; undefined until its state is read. */
export function visibleCount(direct: readonly string[] | undefined, removed: ReadonlySet<string>): number | undefined {
  return direct?.filter(id => !removed.has(id)).length
}

// ---- reading the host's rendered catalog ----

// shortcut: the host's rows carry no Session id in the DOM, so it is read from React's fiber (the row node's key is the
// child id; the dropdown's props carry `rootSessionId`); replace with a data attribute if the host ever renders one.
type Fiber = { key?: unknown; memoizedProps?: Record<string, unknown> | null; return?: Fiber | null }
function fiberOf(node: Element): Fiber | undefined {
  const key = Object.keys(node).find(name => name.startsWith('__reactFiber$'))
  return key === undefined ? undefined : (node as unknown as Record<string, Fiber>)[key]
}
/** The child Session id of a catalog row's node (the element wrapping its `treeitem`). */
export function catalogRowId(node: Element): string | undefined {
  const key = fiberOf(node)?.key
  return typeof key === 'string' ? key : undefined
}
/** The props of the catalog dropdown an element belongs to: its `rootSessionId`, and `hasBoardContent` for the task board. */
export function catalogProps(node: Element): { rootSessionId: string; hasBoardContent?: unknown } | undefined {
  for (let fiber = fiberOf(node); fiber; fiber = fiber.return ?? undefined) {
    const props = fiber.memoizedProps
    if (typeof props?.rootSessionId === 'string') return props as { rootSessionId: string; hasBoardContent?: unknown }
  }
  return undefined
}

const TRASH = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.1a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.1" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'

/** Hide removed rows, add a delete button to the others, and leave removed children out of each count. */
function sync(inject: SubagentCleanupInjected, t: Translate): void {
  for (const row of document.querySelectorAll<HTMLElement>('[data-subagent-panel] [role="treeitem"]')) {
    const node = row.parentElement
    const id = node ? catalogRowId(node) : undefined
    if (!node || id === undefined) continue
    const removed = state.removed.has(id)
    if (removed !== node.hasAttribute('data-hp-removed')) {
      node.toggleAttribute('data-hp-removed', removed)
      node.hidden = removed
    }
    if (removed || row.querySelector('.hp-subagent-remove')) continue
    const area = row.lastElementChild
    if (!area) continue
    const name = row.querySelector('[class*="_label"]')?.textContent?.trim() || id
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'hp-subagent-remove'
    button.title = t('subagentCleanup.remove')
    button.setAttribute('aria-label', t('subagentCleanup.removeLabel', { name }))
    button.innerHTML = TRASH
    // The row opens its Session on click and Enter; neither may reach it from here.
    for (const type of ['click', 'keydown', 'pointerdown'] as const) button.addEventListener(type, event => { event.stopPropagation() })
    button.addEventListener('click', event => {
      event.preventDefault()
      confirm({ kind: 'one', id, name })
    })
    area.insertBefore(button, area.lastElementChild)
  }
  for (const count of document.querySelectorAll<HTMLElement>('[data-subagent-count]')) {
    const props = catalogProps(count), root = props?.rootSessionId
    const text = count.firstChild
    if (root === undefined || text?.nodeType !== Node.TEXT_NODE) continue
    const shown = Number(text.nodeValue?.match(/\d+/)?.[0])
    // A number this plugin did not write is the host's: a child joined or left, so the direct list is read again.
    if (String(shown) !== count.dataset.hpCount && shown !== state.direct.get(root)?.length) ensure(root, inject, state.direct.has(root))
    else ensure(root, inject)
    const visible = visibleCount(state.direct.get(root), state.removed)
    // Like the host, which renders no trigger without entries or task board content.
    count.closest('[data-subagent-action]')?.toggleAttribute('data-hp-removed', visible === 0 && props!.hasBoardContent !== true)
    if (visible === undefined || visible === shown) { count.dataset.hpCount = String(shown); continue }
    count.dataset.hpCount = String(visible)
    text.nodeValue = text.nodeValue!.replace(/\d+/, String(visible))
  }
}

// ---- the overlay: watcher plus confirmation ----

export type SubagentCleanupProps = { t: Translate } & SubagentCleanupInjected

export function SubagentCleanup({ t, load, remove }: SubagentCleanupProps): React.JSX.Element | null {
  useVersion()
  useEffect(() => {
    const inject = { load, remove }
    let frame = 0
    const schedule = (): void => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; sync(inject, t) }) }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    const stop = subscribe(schedule)
    schedule()
    return () => { observer.disconnect(); stop(); cancelAnimationFrame(frame) }
  }, [load, remove, t])
  const pending = state.pending
  if (pending === undefined) return null
  const close = (): void => { state.pending = undefined; publish() }
  const dialog: ActionDialog = {
    title: pending.kind === 'one' ? t('subagentCleanup.removeTitle', { name: pending.name }) : t('subagentCleanup.clearTitle', { count: pending.count }),
    description: t('subagentCleanup.detail'),
    confirm: pending.kind === 'one' ? t('subagentCleanup.remove') : t('subagentCleanup.clearConfirm'),
    run: async () => {
      try {
        const result = await remove(pending.kind === 'one' ? { sessionId: pending.id } : { sessionId: pending.root, all: true })
        state.removed = new Set(result.removed)
      } finally {
        // Even a partly failed removal wrote its tombstones: read every known root again.
        for (const root of state.direct.keys()) ensure(root, { load, remove }, true)
        publish()
      }
    },
  }
  return <ActionDialogView dialog={dialog} t={t as Parameters<typeof ActionDialogView>[0]['t']} close={close} />
}

// ---- the dropdown footer: clear all ----

export type SubagentCleanupFooterProps = { sessionId: string; t: Translate } & SubagentCleanupInjected

export function SubagentCleanupFooter({ sessionId, t, load, remove }: SubagentCleanupFooterProps): React.JSX.Element | null {
  useVersion()
  const [inject] = useState(() => ({ load, remove }))
  useEffect(() => { ensure(sessionId, inject, true) }, [sessionId, inject])
  const count = visibleCount(state.direct.get(sessionId), state.removed)
  if (!count) return null
  return (
    <div className="hp-subagent-footer">
      <button type="button" className="hp-subagent-clear" onClick={() => { confirm({ kind: 'all', root: sessionId, count }) }}>
        <span aria-hidden dangerouslySetInnerHTML={{ __html: TRASH }} />
        {t('subagentCleanup.clearAll')}
      </button>
    </div>
  )
}

export const subagentCleanupStyles = '[data-hp-removed]{display:none!important}'
  + '.hp-subagent-remove{display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;margin-left:4px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;opacity:0}'
  + '[role="treeitem"]:hover .hp-subagent-remove,[role="treeitem"]:focus-within .hp-subagent-remove,.hp-subagent-remove:focus-visible{opacity:1}'
  + '.hp-subagent-remove:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-error-primary)}'
  + '@media (hover:none),(pointer:coarse){.hp-subagent-remove{opacity:1;width:32px;height:32px}}'
  + '.hp-subagent-footer{display:flex;justify-content:flex-end;padding:4px 8px 6px;border-top:.5px solid var(--dsw-alias-border-l4)}'
  + '.hp-subagent-clear{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;cursor:pointer}'
  + '.hp-subagent-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-error-primary)}'
  + '@media (pointer:coarse){.hp-subagent-clear{height:40px}}'
