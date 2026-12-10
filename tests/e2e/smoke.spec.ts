import { expect, Page, test } from '@playwright/test';

// Collects console errors, page crashes, and content-security-policy violations.
function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', m => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', e => problems.push(e.message));
  return problems;
}

test('the welcome page loads cleanly under the production security headers', async ({ page }) => {
  const problems = watch(page);
  const response = await page.goto('/');
  const csp = response?.headers()['content-security-policy'] || '';
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(response?.headers()['x-content-type-options']).toBe('nosniff');
  await expect(page.getByText('Together is better.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible();
  await page.waitForTimeout(500);
  expect(problems).toEqual([]);
});

test('sign-up checks the email address before contacting the server', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Please enter a valid email address.')).toBeVisible();
  await page.getByLabel('Email address').fill('someone@example.com');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Please enter your name.')).toBeVisible();
});

test('switching to sign in and to password recovery works', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Already have an account? Sign in' }).click();
  await expect(page.getByText('Welcome back.')).toBeVisible();
  await page.getByRole('button', { name: 'Forgot password?' }).click();
  await expect(page.getByText('Forgot your password?')).toBeVisible();
});

test('signed-out visitors are sent to sign in from private pages', async ({ page }) => {
  for (const path of ['/home', '/group/00000000-0000-4000-8000-000000000001']) {
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/');
  }
});

test('privacy and terms pages are public and linked from sign-up', async ({ page }) => {
  const problems = watch(page);
  await page.goto('/');
  await page.getByRole('link', { name: 'Privacy Policy' }).click();
  await expect(page.getByRole('heading', { name: 'Privacy Policy' })).toBeVisible();
  await expect(page.getByText('Supabase (database and sign-in), Vercel (hosting), and Resend')).toBeVisible();
  await page.getByRole('link', { name: 'Terms of Use' }).click();
  await expect(page.getByRole('heading', { name: 'Terms of Use' })).toBeVisible();
  await expect(page.getByText('It does not hold, send, or receive money')).toBeVisible();
  expect(problems).toEqual([]);
});

test('the old database setup page is gone', async ({ page }) => {
  await page.goto('/setup');
  await expect(page.getByText('Copy latest setup')).toHaveCount(0);
  await expect(page.getByText(/create schema/i)).toHaveCount(0);
});

test('the layout fits a phone screen without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['/', '/privacy']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
});
