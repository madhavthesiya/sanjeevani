import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createWebCorsMiddleware, webCorsOrigins } from '../../server/api/cors.ts'
import { Hono } from 'hono'

describe('web CORS', () => {
  it('allows no browser origin by default', () => {
    assert.equal(webCorsOrigins({}).size, 0)
  })

  it('adds origins from SANJEEVANI_WEB_ORIGINS', () => {
    const origins = webCorsOrigins({
      SANJEEVANI_WEB_ORIGINS: 'https://example.test, https://other.test',
    })
    assert.equal(origins.has('https://example.test'), true)
    assert.equal(origins.has('https://other.test'), true)
  })

  it('answers OPTIONS and sets headers for an allowlisted Origin', async () => {
    const app = new Hono()
    app.use('*', createWebCorsMiddleware(new Set(['https://web.example.test'])))
    app.get('/health', (c) => c.json({ ok: true }))

    const preflight = await app.request('http://localhost/health', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://web.example.test',
        'Access-Control-Request-Method': 'GET',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://web.example.test')

    const get = await app.request('http://localhost/health', {
      headers: { Origin: 'https://web.example.test' },
    })
    assert.equal(get.status, 200)
    assert.equal(get.headers.get('Access-Control-Allow-Origin'), 'https://web.example.test')
  })

  it('does not set CORS headers for an unknown Origin', async () => {
    const app = new Hono()
    app.use('*', createWebCorsMiddleware(new Set(['https://web.example.test'])))
    app.get('/health', (c) => c.json({ ok: true }))

    const get = await app.request('http://localhost/health', {
      headers: { Origin: 'https://evil.example' },
    })
    assert.equal(get.status, 200)
    assert.equal(get.headers.get('Access-Control-Allow-Origin'), null)
  })
})
