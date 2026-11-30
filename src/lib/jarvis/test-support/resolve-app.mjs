// Node test-only loader: resolve application aliases without Next's bundler.
// No credentials or real database clients are loaded by these tests.
import { access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const src = new URL('../../../', import.meta.url)
const empty = 'data:text/javascript,export {}'
const noSession = 'data:text/javascript,export async function createClient(){throw new Error("Unexpected session DB access in isolated test");}'

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'server-only') return { url: empty, shortCircuit: true }
  if (specifier === '@/lib/supabase/server') return { url: noSession, shortCircuit: true }
  if (specifier.startsWith('@/') || (specifier.startsWith('.') && context.parentURL?.startsWith(src.href))) {
    const url = specifier.startsWith('@/')
      ? new URL(specifier.slice(2), src)
      : new URL(specifier, context.parentURL)
    for (const suffix of ['', '.ts', '.tsx', '/index.ts']) {
      const candidate = new URL(url.href + suffix)
      try {
        await access(fileURLToPath(candidate))
        return nextResolve(candidate.href, context)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }
  return nextResolve(specifier, context)
}
