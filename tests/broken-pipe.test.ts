import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { ignoreBrokenPipe } from '../src/broken-pipe.ts'

test('啟動端結束後寫入主控台不會造成未捕捉的例外', async () => {
  const module = new URL('../src/broken-pipe.ts', import.meta.url).href
  const script = `
    import { ignoreBrokenPipe } from ${JSON.stringify(module)}
    ignoreBrokenPipe()
    process.on('uncaughtException', () => process.exit(1))
    let n = 0
    const timer = setInterval(() => {
      console.error('tick')
      if (++n === 10) clearInterval(timer)
    }, 100)
  `
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: 20_000,
  })
  await once(child.stderr!, 'data')
  child.stderr!.destroy()
  const [code] = await once(child, 'exit')
  assert.equal(code, 0)
})

test('其他輸出錯誤照常拋出', () => {
  const stream = new EventEmitter()
  ignoreBrokenPipe([stream])
  assert.throws(() => stream.emit('error', Object.assign(new Error('磁碟已滿'), { code: 'ENOSPC' })), /磁碟已滿/)
})
