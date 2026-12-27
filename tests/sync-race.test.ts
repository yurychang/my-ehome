import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreService } from '../src/core.ts'
import { block, change, entry, trash, type Entry, type SyncConfig } from '../src/model.ts'
import { createSyncProvider } from '../src/sync-provider.ts'

async function pair(run: (a: CoreService, b: CoreService, during: (fn: () => void) => void) => Promise<void>) {
  const dirs = ['a', 'b', 'r'].map((n) => mkdtempSync(join(tmpdir(), `ehome-race-${n}-`)))
  const a = new CoreService(dirs[0], { watchExternal: false })
  const b = new CoreService(dirs[1], { watchExternal: false })
  const cfg: SyncConfig = {
    provider: 'folder',
    autoSync: false,
    paused: false,
    downloadMode: 'full',
    pinnedOfflineIds: [],
    plaintextAcknowledged: true,
    folder: { path: dirs[2] },
  }
  // 在 a 下載遠端筆記的途中執行一次編輯
  const during = (fn: () => void) => {
    a.syncEngine.providerFactory = (c) => {
      const p = createSyncProvider(c)!
      const read = p.readNote.bind(p)
      let done = false
      p.readNote = async (id) => {
        const n = await read(id)
        if (!done) {
          done = true
          fn()
        }
        return n
      }
      return p
    }
  }
  try {
    await a.userSyncConnect(cfg, 'merge')
    await b.userSyncConnect(cfg, 'merge')
    await run(a, b, during)
  } finally {
    a.close()
    b.close()
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  }
}

const note = (title: string, texts: string[] = [], patch: Partial<Entry> = {}): Entry => ({
  ...entry(),
  title,
  blocks: texts.map((t) => ({ ...block('p'), text: t })),
  ...patch,
})
const add = (c: CoreService, ...ns: Entry[]) => {
  const lib = c.userLoad()
  c.userSave({ ...lib, items: [...lib.items, ...ns] })
}
const edit = (c: CoreService, fn: (items: Entry[]) => Entry[]) => {
  const lib = c.userLoad()
  c.userSave({ ...lib, items: fn(lib.items) })
}
const get = (c: CoreService, id: string) => c.userLoad().items.find((n) => n.id === id)!

test('同步期間的刪除與新增不會被同步結果覆蓋', async () => {
  await pair(async (a, b, during) => {
    const x = note('同步中刪除', ['x'])
    add(a, x)
    await a.userSyncRun()
    await b.userSyncRun()
    const fromB = note('來自 B', ['b'])
    add(b, fromB)
    await b.userSyncRun()

    const fresh = note('同步中新增', ['n'])
    during(() => {
      edit(a, (items) => trash(items, x.id))
      add(a, fresh)
    })
    await a.userSyncRun()
    assert.ok(get(a, x.id).deletedAt, '同步中刪除的筆記不可復活')
    assert.ok(get(a, fresh.id))
    assert.ok(get(a, fromB.id))

    await a.userSyncRun()
    await b.userSyncRun()
    assert.ok(get(b, x.id).deletedAt)
    assert.ok(get(b, fresh.id))
  })
})

test('同步期間編輯同一篇筆記時，不同區塊合併、同區塊產生衝突', async () => {
  await pair(async (a, b, during) => {
    const setText = (c: CoreService, id: string, i: number, text: string) =>
      edit(c, (items) => {
        const blocks = structuredClone(items.find((n) => n.id === id)!.blocks)
        blocks[i].text = text
        return change(items, id, { blocks })
      })
    const x = note('共同編輯', ['一', '二'])
    add(a, x)
    await a.userSyncRun()
    await b.userSyncRun()

    setText(b, x.id, 0, '一 B')
    await b.userSyncRun()
    during(() => setText(a, x.id, 1, '二 A'))
    await a.userSyncRun()
    assert.deepEqual(get(a, x.id).blocks.map((t) => t.text), ['一 B', '二 A'])
    await a.userSyncRun()
    await b.userSyncRun()
    assert.deepEqual(get(b, x.id).blocks.map((t) => t.text), ['一 B', '二 A'])

    setText(b, x.id, 0, '一 B2')
    await b.userSyncRun()
    during(() => setText(a, x.id, 0, '一 A2'))
    await a.userSyncRun()
    assert.equal(get(a, x.id).blocks[0].text, '一 A2')
    assert.equal(a.userSyncConflicts().length, 1)
  })
})

test('父子皆在垃圾桶時同步，不改變歸屬也不誤報外部檔案異常', async () => {
  await pair(async (a, b) => {
    const p = note('父', ['p'])
    const c = note('子', ['c'], { parent: p.id })
    add(a, p, c)
    edit(a, (items) => trash(items, c.id))
    edit(a, (items) => trash(items, p.id))
    await a.userSyncRun()
    await b.userSyncRun()
    for (const core of [a, b]) {
      assert.equal(get(core, c.id).parent, p.id)
      core.store.recentSelfWrites.clear() // 等同重新啟動核心
      const res = core.userCheckExternalChanges()
      assert.deepEqual([res.updatedCount, res.newIssues.length], [0, 0])
    }
  })
})

test('兩台裝置互相移動造成真正循環時，解除後記憶體、檔案與另一台一致', async () => {
  await pair(async (a, b) => {
    const f = note('F', [], { folder: true })
    const g = note('G', [], { folder: true })
    add(a, f, g)
    await a.userSyncRun()
    await b.userSyncRun()
    edit(a, (items) => change(items, f.id, { parent: g.id }))
    edit(b, (items) => change(items, g.id, { parent: f.id }))
    await b.userSyncRun()
    await a.userSyncRun()
    await b.userSyncRun()
    for (const core of [a, b]) {
      assert.equal([f, g].filter((n) => !get(core, n.id).parent).length, 1)
      for (const n of [f, g]) {
        const file = JSON.parse(readFileSync(join(core.store.dir, 'notes', `${n.id}.json`), 'utf8'))
        assert.equal(file.parent, get(core, n.id).parent)
      }
    }
    assert.equal(get(a, f.id).parent, get(b, f.id).parent)
  })
})
