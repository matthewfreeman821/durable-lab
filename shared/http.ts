export function localOrigin(input: string): string {
  let url: URL
  try { url = new URL(input) } catch { throw new Error('Enter a local engine origin such as http://127.0.0.1:8789.') }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Only loopback HTTP(S) origins without credentials, paths, or queries are allowed.')
  return url.origin
}
export async function fetchJson(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(5000), cache: 'no-store' })
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Engine returned an empty response.')
  let bytes = 0
  let text = ''
  const decoder = new TextDecoder()
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('Engine response exceeds the 2 MiB limit.') }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  } finally { reader.releaseLock() }
  let body: unknown
  try { body = JSON.parse(text) } catch { throw new Error('Engine returned invalid JSON.') }
  if (!response.ok) {
    const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : response.statusText
    throw new Error(`Engine HTTP ${response.status}: ${message}`)
  }
  return body
}
