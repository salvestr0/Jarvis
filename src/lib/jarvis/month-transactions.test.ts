import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { createClient } from '@supabase/supabase-js'
import type { Db } from '../queries/db.ts'
import { executeJarvisMcpTool } from './mcp-core.ts'

// Load the real executor/query layer, substituting only the framework's
// server-only marker/session client. All reads use an in-memory HTTP boundary.
register('./test-support/resolve-app.mjs', import.meta.url)
const { executeTool } = await import('./execute.ts')

type Raw = {
  id: string; user_id: string; occurred_on: string; created_at: string
  direction: 'expense'; amount_cents: number; currency: string
  category_id: string | null; account_id: string | null; note: string | null
  categories: { name: string } | null; accounts: { name: string } | null
}
function fixture(size = 106, options: {
  maxRows?: number; missingCount?: boolean; failed?: boolean; emptyBody?: boolean
} = {}) {
  const rows: Raw[] = Array.from({ length: size }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    user_id: 'test-owner', occurred_on: '2026-11-15', created_at: '2026-11-15T04:00:00Z',
    direction: 'expense', amount_cents: 101 + i, currency: 'SGD',
    category_id: null, account_id: null, note: `synthetic-memory-only-${i}`,
    categories: null, accounts: null,
  }))
  const foreign = { ...rows[0], id: 'other-owner', user_id: 'someone-else' }
  const otherMonth = { ...rows[0], id: 'other-month', occurred_on: '2026-12-01' }
  const requests: URL[] = []
  const db: Db = {
    userId: 'test-owner',
    client: createClient('https://example.invalid', 'test-key-not-a-credential', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: async (input, init) => {
          const url = new URL(String(input))
          assert.equal(url.origin, 'https://example.invalid')
          assert.equal(url.pathname, '/rest/v1/transactions')
          assert.equal(init?.method, 'GET')
          requests.push(url)
          if (options.failed) return Response.json({ message: 'Synthetic database unavailable' }, { status: 503 })
          const params = url.searchParams
          const owner = params.get('user_id')?.replace(/^eq\./, '')
          const dates = params.getAll('occurred_on')
          const start = dates.find(x => x.startsWith('gte.'))?.slice(4)
          const end = dates.find(x => x.startsWith('lt.'))?.slice(3)
          let visible = [...rows, ...(rows.length ? [foreign, otherMonth] : [])].filter(r =>
            (!owner || r.user_id === owner) && (!start || r.occurred_on >= start) && (!end || r.occurred_on < end))
          const order = (params.get('order') ?? '').split(',')
          visible = visible.sort((a, b) => {
            for (const term of order) {
              const [key, direction] = term.split('.')
              const d = String(a[key as keyof Raw]).localeCompare(String(b[key as keyof Raw]))
              if (d) return direction === 'desc' ? -d : d
            }
            return 0
          })
          const offset = Number(params.get('offset') ?? 0)
          const limit = Number(params.get('limit') ?? 1000)
          const page = options.emptyBody ? [] : visible.slice(offset, offset + Math.min(limit, options.maxRows ?? 1000))
          const exact = new Headers(init?.headers).get('prefer')?.includes('count=exact')
          const count = exact && !options.missingCount ? visible.length : '*'
          return Response.json(page, { headers: {
            'content-range': `${page.length ? `${offset}-${offset + page.length - 1}` : '*'}/${count}`,
          } })
        },
      },
    }),
  }
  const read = async (input: Record<string, unknown>) =>
    await executeJarvisMcpTool('get_month_transactions', input,
      (name, args) => executeTool(name, args, db)) as {
      month: string; total_count: number; showing: number; offset: number; limit: number
      has_more: boolean; next_offset: number | null
      transactions: { id: string; date: string; direction: string; amount: { cents: number; display: string }; category: string | null; note: string | null }[]
    }
  return { read, requests, rows }
}

test('existing MCP month-read can reach the middle page with exact count and unchanged row values', async () => {
  const { read, requests, rows } = fixture()
  const result = await read({ month: '2026-11', offset: 50 })
  assert.equal(result.total_count, 106)
  assert.equal(result.offset, 50)
  assert.equal(result.limit, 50)
  assert.equal(result.showing, 50)
  assert.equal(result.has_more, true)
  assert.equal(result.next_offset, 100)
  assert.deepEqual(result.transactions.map(r => r.id), rows.toReversed().slice(50, 100).map(r => r.id))
  for (const transaction of result.transactions) {
    const source = rows.find(r => r.id === transaction.id)!
    assert.equal(transaction.date, source.occurred_on)
    assert.equal(transaction.amount.cents, source.amount_cents)
    assert.equal(transaction.note, source.note)
  }
  assert.equal(requests.length, 1)
  assert.equal(requests[0].searchParams.get('user_id'), 'eq.test-owner')
  assert.equal(requests[0].searchParams.get('order'), 'occurred_on.desc,created_at.desc,id.desc')
  assert.equal(requests[0].searchParams.get('limit'), '50')
  assert.equal(requests[0].searchParams.get('offset'), '50')
})

test('month-only calls preserve the first 50 rows and existing response fields', async () => {
  const { read } = fixture()
  const result = await read({ month: '2026-11' })
  assert.equal(result.month, '2026-11')
  assert.equal(result.total_count, 106)
  assert.equal(result.showing, 50)
  assert.equal(result.offset, 0)
  assert.equal(result.limit, 50)
  assert.equal(result.has_more, true)
  assert.equal(result.next_offset, 50)
  assert.deepEqual(result.transactions[0], {
    id: '00000000-0000-4000-8000-000000000105', date: '2026-11-15', direction: 'expense',
    amount: { cents: 206, display: 'S$2.06' }, category: null, note: 'synthetic-memory-only-105',
  })
})

test('all 106 unique row IDs are reachable across 50/50/6 pages with a terminal null cursor', async () => {
  const { read, rows } = fixture()
  const ids: string[] = []
  const sizes: number[] = []
  let offset: number | null = 0
  while (offset !== null) {
    assert.ok(sizes.length < 4, 'pagination must terminate')
    const page = await read({ month: '2026-11', offset })
    assert.equal(page.total_count, 106)
    assert.equal(page.has_more, page.next_offset !== null)
    sizes.push(page.showing)
    ids.push(...page.transactions.map(t => t.id))
    offset = page.next_offset
  }
  assert.deepEqual(sizes, [50, 50, 6])
  assert.equal(new Set(ids).size, 106)
  assert.deepEqual(ids, rows.toReversed().map(t => t.id))
})

test('exact counts and page traversal are not truncated at the default 1000-row database cap', async () => {
  const { read, rows } = fixture(1106)
  const ids: string[] = []
  let offset: number | null = 0
  while (offset !== null) {
    assert.ok(ids.length <= 1106)
    const page = await read({ month: '2026-11', offset, limit: 100 })
    assert.equal(page.total_count, 1106)
    assert.ok(page.showing > 0 && page.showing <= 100)
    ids.push(...page.transactions.map(t => t.id))
    offset = page.next_offset
  }
  assert.equal(new Set(ids).size, 1106)
  assert.deepEqual(ids, rows.toReversed().map(t => t.id))
})

test('short database pages advance by actual rows, not requested limit', async () => {
  const { read } = fixture(106, { maxRows: 20 })
  const result = await read({ month: '2026-11', limit: 100 })
  assert.equal(result.total_count, 106)
  assert.equal(result.showing, 20)
  assert.equal(result.next_offset, 20)
  assert.equal(result.has_more, true)
})

test('an exactly full final page is terminal and an empty month is truthfully empty', async () => {
  const full = await fixture(100).read({ month: '2026-11', offset: 50 })
  assert.equal(full.showing, 50)
  assert.equal(full.has_more, false)
  assert.equal(full.next_offset, null)
  const empty = await fixture(0).read({ month: '2026-11' })
  assert.equal(empty.total_count, 0)
  assert.equal(empty.showing, 0)
  assert.equal(empty.has_more, false)
  assert.equal(empty.next_offset, null)
  assert.deepEqual(empty.transactions, [])
})

test('invalid month/offset/limit is rejected before any database request', async () => {
  const { read, requests } = fixture()
  for (const month of ['2026-13', '2026-1', 'not-a-month', 202611]) {
    await assert.rejects(read({ month }), /month/)
  }
  for (const offset of [-1, 1.5, '50', null, NaN, Infinity, 2147483548]) {
    await assert.rejects(read({ month: '2026-11', offset }), /offset/)
  }
  for (const limit of [0, -1, 101, 1.5, '50', null, NaN, Infinity]) {
    await assert.rejects(read({ month: '2026-11', limit }), /limit/)
  }
  assert.equal(requests.length, 0)
})

test('database errors, missing exact counts and inconsistent empty pages fail closed', async () => {
  await assert.rejects(fixture(106, { failed: true }).read({ month: '2026-11' }), /Could not load transactions/)
  await assert.rejects(fixture(106, { missingCount: true }).read({ month: '2026-11' }), /exact count/)
  await assert.rejects(fixture(106, { emptyBody: true }).read({ month: '2026-11' }), /exact count/)
})

