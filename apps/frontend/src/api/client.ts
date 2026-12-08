import createClient from 'openapi-fetch'
import type { components, paths } from './schema'

export type Schemas = components['schemas']
export type Connection = Schemas['ConnectionDto']
export type Capabilities = Schemas['CapabilitiesDto']
export type TableInfo = Schemas['TableInfoDto']
export type Policy = Schemas['PolicyDto']
export type CreatePolicy = Schemas['CreatePolicyDto']
export type Run = Schemas['RunDto']

export const api = createClient<paths>({ baseUrl: '' })

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

interface ApiResult<T> {
  data?: T
  error?: unknown
  response: Response
}

// Nest returns { message: string | string[] } on errors.
export async function unwrap<T>(request: Promise<ApiResult<T>>): Promise<T> {
  const { data, error, response } = await request
  if (!response.ok) {
    const raw = (error as { message?: string | string[] } | undefined)?.message
    const message = Array.isArray(raw) ? raw.join('; ') : (raw ?? response.statusText)
    throw new ApiError(response.status, message)
  }
  return data as T
}
