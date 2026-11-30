// @vitest-environment jsdom
/**
 * Determinity brand in the browser tab title (determinity:brand): every route
 * title starts with the brand name. Driven through the app's own router.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('axios', () => {
  const instance = {
    get: vi.fn(async () => ({ data: {} })),
    post: vi.fn(async () => ({ data: {} })),
    defaults: { headers: { common: {} } },
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  }
  return { default: { ...instance, create: vi.fn(() => instance) } }
})
vi.mock('../../src/views/Portal.vue', () => ({ default: { render: () => null } }))
vi.mock('../../src/views/AgentDetail.vue', () => ({ default: { render: () => null } }))
vi.mock('../../src/views/Dashboard.vue', () => ({ default: { render: () => null } }))
vi.mock('../../src/views/Operations.vue', () => ({ default: { render: () => null } }))
vi.mock('../../src/views/Login.vue', () => ({ default: { render: () => null } }))
vi.mock('../../src/views/SharedCanvas.vue', () => ({ default: { render: () => null } }))

import router from '../../src/router'
import { useAuthStore } from '../../src/stores/auth'
import { BRAND } from '@/brand/brand'

beforeEach(() => {
  setActivePinia(createPinia())
  globalThis.fetch = vi.fn(async () => ({ json: async () => ({ setup_completed: true }) }))
})

describe('the tab title', () => {
  it('starts with the Determinity name after a navigation', async () => {
    const auth = useAuthStore()
    auth.isLoading = false
    auth.isAuthenticated = true
    auth.user = { email: 'x@example.com', role: 'admin' }
    await router.push('/operations')
    expect(document.title.startsWith(`${BRAND.name} — `)).toBe(true)
    expect(document.title).not.toContain('Trinity')
  })
})
