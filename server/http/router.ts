import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RouteContext } from './context.ts'

export type RouteParams = Record<string, string>

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
  params: RouteParams,
  parsedUrl: URL,
) => Promise<void> | void

export interface RouteMatch {
  handler: RouteHandler
  params: RouteParams
}

export interface Router {
  register(method: string, pattern: string, handler: RouteHandler): void
  get(pattern: string, handler: RouteHandler): void
  post(pattern: string, handler: RouteHandler): void
  patch(pattern: string, handler: RouteHandler): void
  delete(pattern: string, handler: RouteHandler): void
  match(method: string, pathname: string): RouteMatch | null
}

interface RouteEntry {
  method: string
  pattern: string
  handler: RouteHandler
}

function matchPath(pathname: string, pattern: string): RouteParams | null {
  const actualParts = pathname.split('/').filter(Boolean)
  const patternParts = pattern.split('/').filter(Boolean)
  if (actualParts.length !== patternParts.length) return null

  const params: RouteParams = {}
  for (let i = 0; i < patternParts.length; i += 1) {
    const pat = patternParts[i]
    const act = actualParts[i]
    if (pat.startsWith(':')) {
      params[pat.slice(1)] = decodeURIComponent(act)
    } else if (pat !== act) {
      return null
    }
  }
  return params
}

export function createRouter(): Router {
  const routes: RouteEntry[] = []

  const register = (method: string, pattern: string, handler: RouteHandler): void => {
    routes.push({ method: method.toUpperCase(), pattern, handler })
  }

  return {
    register,
    get: (pattern, handler) => register('GET', pattern, handler),
    post: (pattern, handler) => register('POST', pattern, handler),
    patch: (pattern, handler) => register('PATCH', pattern, handler),
    delete: (pattern, handler) => register('DELETE', pattern, handler),
    match(method, pathname) {
      const upperMethod = method.toUpperCase()
      for (const route of routes) {
        if (route.method !== upperMethod) continue
        const params = matchPath(pathname, route.pattern)
        if (params) {
          return { handler: route.handler, params }
        }
      }
      return null
    },
  }
}
