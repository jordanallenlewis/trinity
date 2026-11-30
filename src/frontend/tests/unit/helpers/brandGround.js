import { expect } from 'vitest'
import { BRAND } from '@/brand/brand'

/**
 * A page that shows one img per theme tags them with classes. The light-ground
 * mark is the one shown on a light page (hidden when `dark` is on the root);
 * the dark-ground mark is the one that is hidden until `dark` is on the root.
 * Swapping the two src values leaves dark ink on a dark ground.
 */
export function expectMarksOnTheirGround(wrapper) {
  const light = wrapper.findAll('img').filter((i) => i.attributes('src') === BRAND.mark.light)
  const dark = wrapper.findAll('img').filter((i) => i.attributes('src') === BRAND.mark.dark)
  expect(light.length).toBeGreaterThan(0)
  expect(dark.length).toBe(light.length)
  for (const img of light) {
    expect(img.classes()).toContain('dark:hidden')
    expect(img.classes()).not.toContain('hidden')
  }
  for (const img of dark) {
    expect(img.classes()).toContain('hidden')
    expect(img.classes()).toContain('dark:block')
  }
}
