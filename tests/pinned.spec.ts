import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createPool } from '../src/pinned.ts'

const pools: Array<{ close(): Promise<void> }> = []
afterEach(async () => { await Promise.all(pools.splice(0).map(async (pool) => { await pool.close() })) })

describe('pinned connection pool', () => {
  it('connects a pinned host to its address with the public name as Host, and reuses the connection', async () => {
    const seen: Array<string | undefined> = []
    let connections = 0
    const server = createServer((req, res) => {
      seen.push(req.headers.host)
      res.end('{}')
    })
    server.on('connection', () => { connections += 1 })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const pool = createPool({ 'git.example.test': '127.0.0.1' }, ((_host: string, _o: unknown, cb: (e: Error) => void) => { cb(new Error('resolved')) }) as never)
    pools.push(pool)
    for (let index = 0; index < 6; index += 1) await (await pool.fetch(`http://git.example.test:${port}/${index}`)).text()
    server.close()
    expect(seen).toEqual(Array.from({ length: 6 }, () => `git.example.test:${port}`))
    expect(connections).toBeLessThan(3)
  })

  it('leaves every other host to the normal lookup', async () => {
    const asked: string[] = []
    const pool = createPool({ 'git.example.test': '127.0.0.1' }, ((host: string, _o: unknown, cb: (e: Error) => void) => {
      asked.push(host)
      cb(new Error('no such host'))
    }) as never)
    pools.push(pool)
    await expect(pool.fetch('http://other.example.test:8080/')).rejects.toThrow()
    expect(asked).toEqual(['other.example.test'])
  })
})
