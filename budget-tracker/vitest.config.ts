import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The parsers are plain string processing, so most tests need no DOM.
    // Files that touch localStorage opt into jsdom with a
    // `@vitest-environment jsdom` docblock.
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
