import { defineConfig } from '@playwright/test';

// By default this builds the web app with placeholder settings and serves it locally with the
// production headers. Set BASE_URL to test a deployed site (for example a Vercel preview) instead.
const remote = process.env.BASE_URL;
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 30_000,
  use: { baseURL: remote || 'http://localhost:4173', channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome' },
  webServer: remote ? undefined : {
    command: 'EXPO_PUBLIC_SUPABASE_URL=https://placeholder.supabase.co EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_placeholder npx expo export --platform web --clear && node tests/e2e/serve.mjs',
    url: 'http://localhost:4173', timeout: 240_000, reuseExistingServer: false,
  },
});
