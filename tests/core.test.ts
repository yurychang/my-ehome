import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { LibraryStore } from '../src/library.ts'
import {
  entry,
  block,
  trash,
  restore,
  expire,
  defaults,
  canMove,
  sorted,
  label,
  normalize,
  toggle,
  reorder,
  types,
  change,
  type Kind,
} from '../src/model.ts'
function temp() {
  mkdirSync('.test-data', { recursive: true })
  return mkdtempSync(join('.test-data', 'store-'))
}
test('A01 離線冷啟動、無題附件與重新開啟', () => {
  const dir = temp(),
    store = new LibraryStore(dir),
    lib = store.load()
  const data = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0])
  const asset = store.add('海岸.png', data)
  const b = { ...block('image'), asset }
  lib.items = change(lib.items, lib.prefs.current, { blocks: [b] })
  store.save(lib)
  store.close()
  const reopened = new LibraryStore(dir)
  const n = reopened.load().items[0]
  assert.equal(n.title, '')
  assert.equal(label(n), '海岸.png')
  assert.equal(reopened.search('海岸')[0].block, b.id)
  assert.deepEqual(readFileSync(reopened.asset(asset.hash)), Buffer.from(data))
  assert.throws(() => reopened.asset('../data'))
  reopened.close()
})
test('A01 模擬提交中斷，重啟完成尚未公布的修訂', () => {
  const dir = temp(),
    store = new LibraryStore(dir),
    lib = store.load()
  const n = entry().id
  const writes = [{ ...lib.items[0], title: '待復原', revision: n }]
  writeFileSync(
    store.pending,
    JSON.stringify({
      root: { schemaVersion: 1, ids: [lib.prefs.current], prefs: lib.prefs },
      writes,
      removed: [],
    }),
  )
  store.close()
  const s = new LibraryStore(dir)
  assert.equal(s.load().items[0].title, '待復原')
  assert(!existsSync(s.pending))
  s.close()
})
test('A01 寫入受阻時可保留草稿重試', () => {
  const dir = temp(),
    store = new LibraryStore(dir),
    lib = store.load()
  const conflict = store.path(lib.prefs.current) + '.tmp'
  mkdirSync(conflict)
  lib.items = change(lib.items, lib.prefs.current, { title: '等待寫入' })
  assert.throws(() => store.save(lib))
  renameSync(conflict, join(dir, 'blocked'))
  lib.items = change(lib.items, lib.prefs.current, { title: '最新草稿' })
  store.save(lib)
  assert.equal(store.load().items[0].title, '最新草稿')
  store.close()
})
test('A02 父子循環、同名、連結與共用附件', () => {
  const dir = temp(),
    store = new LibraryStore(dir)
  const a = entry('', true, '旅行'),
    b = entry(a.id, false, '相簿'),
    c = entry(b.id, false, '相簿')
  const asset = store.add('相簿.pdf', Buffer.from('sample'))
  b.blocks = [{ ...block('file'), asset }]
  c.blocks = [
    { ...block('link'), target: b.id },
    { ...block('file'), asset },
  ]
  const items = [a, b, c]
  assert(!canMove(items, a, b.id))
  assert(!canMove(items, b, c.id))
  assert(canMove(items, c, ''))
  const next = change(change(items, c.id, { parent: '' }), b.id, { title: '改名' })
  store.save({ items: trash(next, a.id), prefs: defaults })
  const l = store.load()
  assert.equal(l.items[2].blocks[0].target, b.id)
  assert.equal(l.items[2].deletedAt, 0)
  assert.equal(readFileSync(store.asset(asset.hash), 'utf8'), 'sample')
  store.close()
})
test('A03 各種區塊排序、父項切換及巢狀勾選框保留順序', () => {
  const bs = (Object.keys(types) as Kind[]).map((t) => block(t))
  const children = [
    block('check'),
    { ...block('check'), depth: 1 },
    { ...block('check'), depth: 1 },
  ]
  const partly = toggle(normalize(children), 1)
  assert(!partly[0].checked && partly[1].checked)
  const all = toggle(partly, 0)
  assert(all.every((b) => b.checked))
  assert(toggle(all, 2)[0].checked === false)
  const shuffled = reorder([...all, ...bs], 0, 3 + bs.length)
  assert.deepEqual(
    shuffled.slice(-3).map((x) => x.id),
    children.map((x) => x.id),
  )
  const store = new LibraryStore(temp())
  const lib = store.load()
  lib.items = change(lib.items, lib.prefs.current, { blocks: shuffled })
  store.save(lib)
  assert.deepEqual(store.load().items[0].blocks, shuffled)
  store.close()
})
test('A04 繁中搜尋、置頂、回收還原及保留期限', () => {
  const store = new LibraryStore(temp()),
    a = entry(),
    b = entry()
  b.pinned = true
  b.fav = true
  b.blocks = [block('p', '週六的臺北散步')]
  assert.equal(sorted([a, b])[0], b)
  store.save({ items: [a, b], prefs: defaults })
  assert.equal(store.search('臺北')[0].block, b.blocks[0].id)
  const lib = { items: trash([a, b], b.id, 1000), prefs: defaults }
  store.save(lib)
  assert.deepEqual(store.search('臺北'), [])
  assert(restore(lib.items, b.id)[1].fav)
  const now = 1000 + 30 * 86400000
  assert.equal(expire(lib, now - 1).length, 2)
  assert.equal(expire(lib, now).length, 1)
  assert.equal(expire({ ...lib, prefs: { ...defaults, retention: 0 } }, now).length, 2)
  store.close()
})
