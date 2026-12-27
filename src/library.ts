import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  defaults,
  expire,
  searchable,
  entry,
  type Library,
  type Entry,
  type Asset,
  type Hit,
} from './model.ts'
function atomic(path: string, data: string | Uint8Array) {
  writeFileSync(path + '.tmp', data, { flush: true })
  renameSync(path + '.tmp', path)
}
type Root = { schemaVersion: number; ids: string[]; prefs: Library['prefs'] }
type Commit = { root: Root; writes: Entry[]; removed: string[] }
function valid(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('無效的筆記識別碼')
  return id
}
export class LibraryStore {
  dir: string
  db: DatabaseSync
  previous = new Map<string, string>()
  pending: string
  constructor(dir: string) {
    this.dir = dir
    for (const d of ['notes', 'assets', '.local']) mkdirSync(join(dir, d), { recursive: true })
    this.pending = join(dir, '.local', 'commit.json')
    if (existsSync(this.pending)) this.apply(JSON.parse(readFileSync(this.pending, 'utf8')))
    this.db = new DatabaseSync(join(dir, '.local', 'index.sqlite'))
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS content (id TEXT,block TEXT,body TEXT);CREATE INDEX IF NOT EXISTS idx ON content(id)',
    )
  }
  path(id: string) {
    return join(this.dir, 'notes', valid(id) + '.json')
  }
  asset(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw Error('無效附件')
    return join(this.dir, 'assets', hash)
  }
  add(name: string, data: Uint8Array): Asset {
    const hash = createHash('sha256').update(data).digest('hex')
    const file = this.asset(hash)
    if (!existsSync(file)) atomic(file, data)
    const sig = Buffer.from(data.subarray(0, 12)).toString('hex')
    const mime = sig.startsWith('89504e470d0a1a0a')
      ? 'image/png'
      : sig.startsWith('ffd8ff')
        ? 'image/jpeg'
        : sig.startsWith('47494638')
          ? 'image/gif'
          : sig.startsWith('52494646') && sig.endsWith('57454250')
            ? 'image/webp'
            : 'application/octet-stream'
    return { hash, name: name.replace(/[\\/:*?"<>|]/g, '_'), mime }
  }
  private apply({ root, writes, removed }: Commit) {
    for (const n of writes) atomic(this.path(n.id), JSON.stringify(n))
    atomic(join(this.dir, 'root.json'), JSON.stringify(root))
    for (const id of removed) if (existsSync(this.path(id))) unlinkSync(this.path(id))
    unlinkSync(this.pending)
  }
  load(): Library {
    const file = join(this.dir, 'root.json')
    const root: Root = existsSync(file)
      ? JSON.parse(readFileSync(file, 'utf8'))
      : { schemaVersion: 1, ids: [], prefs: defaults }
    if (root.schemaVersion !== 1) throw Error('版本不相容')
    const items: Entry[] = root.ids.map((id) => {
      const n = JSON.parse(readFileSync(this.path(id), 'utf8'))
      if (n.id !== id || !Array.isArray(n.blocks)) throw Error('筆記無法讀取')
      return n
    })
    const prefs = { ...defaults, ...root.prefs }
    const lib = { prefs, items: expire({ items, prefs }) }
    this.previous = new Map(items.map((n) => [n.id, n.revision]))
    this.db.exec('DELETE FROM content')
    this.index(lib.items, [])
    if (!existsSync(file)) {
      const n = entry()
      lib.items.push(n)
      prefs.current = n.id
    }
    if (!existsSync(file) || lib.items.length !== items.length) this.save(lib)
    return lib
  }
  save(lib: Library) {
    const ids = lib.items.map((n) => valid(n.id))
    if (new Set(ids).size !== ids.length) throw Error('筆記識別碼重複')
    const revisions = new Map(lib.items.map((n) => [n.id, n.revision]))
    const removed = [...this.previous.keys()].filter((k) => !revisions.has(k))
    const writes = lib.items.filter((n) => this.previous.get(n.id) !== n.revision)
    const commit = { root: { schemaVersion: 1, ids, prefs: lib.prefs }, writes, removed }
    if (existsSync(this.pending)) this.apply(JSON.parse(readFileSync(this.pending, 'utf8')))
    atomic(this.pending, JSON.stringify(commit))
    this.apply(commit)
    this.index(writes, removed)
    this.previous = revisions
  }
  private index(notes: Entry[], removed: string[]) {
    this.db.exec('BEGIN')
    try {
      const del = this.db.prepare('DELETE FROM content WHERE id=?')
      const add = this.db.prepare('INSERT INTO content VALUES(?,?,?)')
      for (const id of removed) del.run(id)
      for (const n of notes) {
        del.run(n.id)
        if (!n.deletedAt && !n.folder)
          for (const line of searchable(n)) add.run(n.id, line.block, line.text)
      }
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  search(q: string): Hit[] {
    return this.db
      .prepare(
        "SELECT id,block,body AS snippet FROM content WHERE instr(lower(body),lower(?))>0 ORDER BY (block='') DESC LIMIT 100",
      )
      .all(q) as unknown as Hit[]
  }
  close() {
    this.db.close()
  }
}
