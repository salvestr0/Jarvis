import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { z } from 'zod'
import type { Db } from '../queries/db.ts'
import { executeJarvisMcpTool, jarvisMcpTools } from './mcp-core.ts'

register('./test-support/resolve-app.mjs', import.meta.url)
const { executeTool } = await import('./execute.ts')

type RawRow = {
  id: string
  user_id: string
  occurred_on: string
  direction: 'income' | 'expense'
  amount_cents: number
  currency: string
  category_id: string | null
  account_id: string | null
  note: string | null
}

type CategoryRow = {
  id: string
  user_id: string
  name: string
  direction: 'income' | 'expense'
}

type RecordedRequest = {
  method: string
  url: URL
  body: Record<string, unknown> | null
}

function pgrstEmptyObject() {
  return Response.json(
    {
      code: 'PGRST116',
      details: 'The result contains 0 rows',
      hint: null,
      message: 'JSON object requested, multiple (or no) rows returned',
    },
    { status: 406 }
  )
}

function createFixture() {
  const rows: RawRow[] = [
    {
      id: '00000000-0000-4000-8000-000000000001',
      user_id: 'test-owner',
      occurred_on: '2026-12-05',
      direction: 'expense',
      amount_cents: 5000,
      currency: 'SGD',
      category_id: 'cat-other',
      account_id: 'acc-trust',
      note: 'FB:ca4e46af3e2e067f9e9ddf2e9cd974dac7916e05e77a9955ec8a2db660e0b9c6',
    },
    {
      id: '00000000-0000-4000-8000-000000000002',
      user_id: 'someone-else',
      occurred_on: '2026-12-05',
      direction: 'expense',
      amount_cents: 999,
      currency: 'SGD',
      category_id: 'cat-other',
      account_id: null,
      note: 'foreign row',
    },
  ]

  const categories: CategoryRow[] = [
    { id: 'cat-other', user_id: 'test-owner', name: 'Other', direction: 'expense' },
    { id: 'cat-ent', user_id: 'test-owner', name: 'Entertainment', direction: 'expense' },
  ]

  const requests: RecordedRequest[] = []

  const db: Db = {
    userId: 'test-owner',
    client: createClient('https://example.invalid', 'test-key-not-a-credential', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: async (input, init) => {
          const url = new URL(String(input))
          const method = (init?.method ?? 'GET').toUpperCase()
          const body =
            typeof init?.body === 'string' && init.body.length > 0
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : null
          requests.push({ method, url, body })

          const accept = new Headers(init?.headers).get('accept') ?? ''
          const wantsSingle = accept.includes('application/vnd.pgrst.object+json')
          const owner = url.searchParams.get('user_id')?.replace(/^eq\./, '')

          if (url.pathname === '/rest/v1/transactions') {
            const idFilter = url.searchParams.get('id')?.replace(/^eq\./, '')
            const matching = rows.filter(
              (r) => (!idFilter || r.id === idFilter) && (!owner || r.user_id === owner)
            )

            if (method === 'GET') {
              const joined = matching.map((r) => {
                const cat = categories.find((c) => c.id === r.category_id)
                return {
                  ...r,
                  categories: cat ? { name: cat.name } : null,
                  accounts: r.account_id ? { name: 'Trust' } : null,
                }
              })
              if (wantsSingle) {
                return joined.length === 1 ? Response.json(joined[0]) : pgrstEmptyObject()
              }
              return Response.json(joined)
            }

            if (method === 'PATCH') {
              assert.ok(body, 'PATCH must include update payload')
              for (const row of matching) {
                Object.assign(row, body)
              }
              const updatedIds = matching.map((r) => ({ id: r.id }))
              return Response.json(updatedIds)
            }
          }

          if (url.pathname === '/rest/v1/categories') {
            if (method === 'GET') {
              const nameFilter = url.searchParams.get('name')?.replace(/^eq\./, '')
              const dirFilter = url.searchParams.get('direction')?.replace(/^eq\./, '')
              const matching = categories.filter(
                (c) =>
                  (!nameFilter || c.name === nameFilter) &&
                  (!dirFilter || c.direction === dirFilter) &&
                  (!owner || c.user_id === owner)
              )
              if (wantsSingle) {
                return matching.length === 1 ? Response.json(matching[0]) : pgrstEmptyObject()
              }
              return Response.json(matching)
            }

            if (method === 'POST') {
              assert.ok(body, 'POST must include category payload')
              const created: CategoryRow = {
                id: `cat-${categories.length + 1}`,
                user_id: String(body.user_id),
                name: String(body.name),
                direction: body.direction as 'income' | 'expense',
              }
              categories.push(created)
              return Response.json(wantsSingle ? created : [created], { status: 201 })
            }
          }

          throw new Error(`Unexpected request: ${method} ${url.toString()}`)
        },
      },
    }),
  }

  const run = (input: Record<string, unknown>) =>
    executeJarvisMcpTool('update_transaction', input, (name, args) =>
      executeTool(name, args, db)
    ) as Promise<{
      updated: {
        id: string
        date: string
        direction: string
        amount: { cents: number; display: string }
        category: string | null
        note: string | null
      }
    }>

  return { rows, categories, requests, run }
}

test('update_transaction updates note only while preserving fields and scoping by user_id', async () => {
  const { rows, requests, run } = createFixture()
  const res = await run({
    transaction_id: '00000000-0000-4000-8000-000000000001',
    note: 'Timezone (Orchard MRT) — Trust Link 17:48 SGT',
  })

  assert.deepEqual(res, {
    updated: {
      id: '00000000-0000-4000-8000-000000000001',
      date: '2026-12-05',
      direction: 'expense',
      amount: { cents: 5000, display: 'S$50.00' },
      category: 'Other',
      note: 'Timezone (Orchard MRT) — Trust Link 17:48 SGT',
    },
  })

  assert.equal(rows[0].occurred_on, '2026-12-05')
  assert.equal(rows[0].direction, 'expense')
  assert.equal(rows[0].amount_cents, 5000)
  assert.equal(rows[0].category_id, 'cat-other')
  assert.equal(rows[0].account_id, 'acc-trust')
  assert.equal(rows[0].note, 'Timezone (Orchard MRT) — Trust Link 17:48 SGT')

  const txGet = requests.find((r) => r.method === 'GET' && r.url.pathname === '/rest/v1/transactions')
  const txPatch = requests.find((r) => r.method === 'PATCH' && r.url.pathname === '/rest/v1/transactions')
  assert.equal(txGet?.url.searchParams.get('user_id'), 'eq.test-owner')
  assert.equal(txPatch?.url.searchParams.get('user_id'), 'eq.test-owner')
  assert.equal(
    requests.some((r) => r.url.pathname === '/rest/v1/categories'),
    false
  )
})

test('update_transaction updates note and category using the existing direction', async () => {
  const { rows, requests, run } = createFixture()
  const res = await run({
    transaction_id: '00000000-0000-4000-8000-000000000001',
    category: 'Entertainment',
    note: 'Timezone (Orchard MRT) — Trust Link 17:48 SGT [gmail:1a2459ab56e104bd]',
  })

  assert.equal(res.updated.category, 'Entertainment')
  assert.equal(
    res.updated.note,
    'Timezone (Orchard MRT) — Trust Link 17:48 SGT [gmail:1a2459ab56e104bd]'
  )
  assert.equal(rows[0].category_id, 'cat-ent')

  const catLookup = requests.find((r) => r.url.pathname === '/rest/v1/categories')
  assert.equal(catLookup?.url.searchParams.get('name'), 'eq.Entertainment')
  assert.equal(catLookup?.url.searchParams.get('direction'), 'eq.expense')
  assert.equal(catLookup?.url.searchParams.get('user_id'), 'eq.test-owner')
})

test('update_transaction clears note when empty string is passed', async () => {
  const { rows, run } = createFixture()
  const res = await run({
    transaction_id: '00000000-0000-4000-8000-000000000001',
    note: '   ',
  })
  assert.equal(res.updated.note, null)
  assert.equal(rows[0].note, null)
})

test('update_transaction validates inputs and rejects missing or foreign rows', async () => {
  const { requests, run } = createFixture()

  await assert.rejects(
    run({ transaction_id: '00000000-0000-4000-8000-000000000001' }),
    /at least one of category or note/i
  )
  await assert.rejects(
    run({
      transaction_id: '00000000-0000-4000-8000-000000000001',
      note: 'a'.repeat(281),
    }),
    /280 max/i
  )
  await assert.rejects(
    run({
      transaction_id: '00000000-0000-4000-8000-000000000001',
      category: 'c'.repeat(41),
    }),
    /40 max/i
  )
  await assert.rejects(
    run({
      transaction_id: '00000000-0000-4000-8000-000000000001',
      note: 123,
    }),
    /note must be a string/i
  )
  assert.equal(requests.length, 0)

  await assert.rejects(
    run({
      transaction_id: '00000000-0000-4000-8000-000000000999',
      note: 'missing',
    }),
    /No transaction found/i
  )
  await assert.rejects(
    run({
      transaction_id: '00000000-0000-4000-8000-000000000002',
      note: 'should not touch foreign owner',
    }),
    /No transaction found/i
  )
})

test('z.fromJSONSchema compiles every tool exposed by jarvisMcpTools', () => {
  const tools = jarvisMcpTools()
  assert.equal(tools.length, 18)
  for (const tool of tools) {
    const schema = z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0])
    assert.ok(schema)
  }
})
