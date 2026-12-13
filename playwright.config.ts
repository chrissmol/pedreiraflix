import { defineConfig, devices } from '@playwright/test'

// Drives the real app (Vite + local proxy) against the mock Xtream panel in e2e/mock-xtream.mjs.
export default defineConfig({
  testDir: 'e2e',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  // A couple of video/HLS-playback tests are timing-sensitive under a genuinely weak/shared CPU (no
  // hardware video acceleration) — confirmed on this session's dev sandbox and, worse, on GitHub Actions'
  // runners specifically. They're not flaky from a real bug, they're flaky from real-world CPU variance
  // this suite has no control over. Retrying only in CI (never locally, where a real failure should stay
  // a real failure on the first try) is the standard Playwright answer to exactly this class of flake.
  retries: process.env.CI ? 2 : 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'retain-on-failure',
  },
  // Autoplay with sound is otherwise blocked in headless Chromium; a flag so Chromium-only que o WebKit
  // recusa (browserType.launch fecha na hora), por isso fica fora do `use` global.
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } }, testIgnore: [/\.mobile\.spec\.ts/, /\.pwa\.spec\.ts/] },
    { name: 'mobile', use: { ...devices['Pixel 7'], launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } }, testMatch: /\.mobile\.spec\.ts/ },
    // Mesmos testes de celular no WebKit (motor do Safari/iPhone): pega diferencas reais que o Chromium esconde.
    { name: 'iphone', use: { ...devices['iPhone 15'] }, testMatch: /\.mobile\.spec\.ts/ },
    // The service worker only ever registers on a real production build (see src/main.tsx), so it can
    // only be exercised against `vite preview` serving dist/, not the dev server the other projects use.
    { name: 'pwa', use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:4173', launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } }, testMatch: /\.pwa\.spec\.ts/ },
  ],
  webServer: [
    { command: 'node e2e/mock-xtream.mjs', port: 8790, reuseExistingServer: true, timeout: 120_000 },
    // STREAM_KEY aqui e uma chave so de teste: liga as URLs de video cifradas (worker/streamSession.js) para
    // todos os testes de player passarem pelo caminho que vai para producao.
    {
      command: 'node server/index.js',
      port: 8787,
      reuseExistingServer: true,
      env: { ALLOW_PRIVATE_HOSTS: '1', STREAM_KEY: 'cGVkcmVpcmFmbGl4LWNoYXZlLWRlLXRlc3RlLTAxMjM=' },
    },
    { command: 'npx vite --port 5173 --strictPort', port: 5173, reuseExistingServer: true },
    // Rebuilds first so the PWA test exercises what would actually ship, not a stale dist/. Kill any
    // process already on :4173 (`npx kill-port` isn't installed) before re-running after a code change.
    { command: 'npm run build && npx vite preview --port 4173 --strictPort', port: 4173, reuseExistingServer: true, timeout: 60_000 },
  ],
})
