import { test, expect, type Page } from '@playwright/test';
import { resetTestDb, createTestUser, closePool, markUnverified } from './helpers/db';

test.beforeAll(resetTestDb);
test.afterAll(closePool);

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  // createTestUser() never creates a garden, so '/' bounces to '/onboarding'.
  await expect(page).toHaveURL('/onboarding');
}

// Signed out = a fresh guest session: the API reports no account, and the
// account-only /account route sends the visitor to /login.
async function expectSignedOut(page: Page): Promise<void> {
  const session = await page.request.get('/api/auth/session');
  const body = await session.json();
  expect(body.data.authenticated).toBe(false);
  expect(body.data.isGuest).toBe(true);

  await page.goto('/account');
  await expect(page).toHaveURL('/login');
}

// signOut() navigates to '/', but '/' requires an existing garden
// (ProtectedRoute requireOnboarding) and the new guest session has none, so
// the guard immediately redirects to '/onboarding'.
const SIGNED_OUT_LANDING = '/onboarding';

test('sign out from the account page', async ({ page }) => {
  const user = await createTestUser({ email: 'signout@example.com', password: 'SignOut123!' });
  await signIn(page, user.email, user.password);

  await page.goto('/account');
  // AppShell renders the desktop nav on every shell route except the canvas.
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();

  await expect(page).toHaveURL(SIGNED_OUT_LANDING);
  await expectSignedOut(page);

  await page.reload();
  await expectSignedOut(page);
});

test('scheduling account deletion signs the user out', async ({ page }) => {
  const user = await createTestUser({ email: 'delete-me@example.com', password: 'DeleteMe123!' });
  await signIn(page, user.email, user.password);

  await page.goto('/account');
  await page.getByRole('button', { name: 'Data & Privacy' }).click();
  await page.getByRole('button', { name: 'Delete account' }).click();

  const dialog = page.getByRole('dialog', { name: 'Confirm account deletion' });
  await dialog.locator('input').fill('delete');
  await dialog.getByRole('button', { name: 'Delete account' }).click();

  await expect(page).toHaveURL(SIGNED_OUT_LANDING);
  await expectSignedOut(page);
});

test('/account/billing, where Stripe sends people back, opens the Subscription section', async ({ page }) => {
  const user = await createTestUser({ email: 'billing-return@example.com', password: 'Billing123!' });
  await signIn(page, user.email, user.password);

  await page.goto('/account/billing?success=true');
  await expect(page).toHaveURL('/account?section=subscription');
});

test('an unverified account cannot start Supporter checkout', async ({ page }) => {
  const user = await createTestUser({ email: 'unverified-buyer@example.com', password: 'Unverified123!' });
  await markUnverified(user.id);
  await signIn(page, user.email, user.password);

  await page.goto('/account?section=subscription');
  const buy = page.getByRole('button', { name: 'Become a Supporter' });
  await expect(buy).toBeDisabled();
  await expect(page.getByText('Verify your email address to buy Supporter.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send verification link' })).toBeVisible();
});

test('closed checkout shows the on-sale line instead of the buy button, even for an unverified account', async ({ page }) => {
  const user = await createTestUser({ email: 'closed-unverified@example.com', password: 'Closed123!' });
  await markUnverified(user.id);
  await signIn(page, user.email, user.password);

  await page.route('**/api/subscription', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, checkoutOpen: false } });
  });

  await page.goto('/account?section=subscription');
  await expect(page.getByTestId('checkout-closed')).toContainText("Supporter plans aren't on sale yet.");
  await expect(page.getByRole('button', { name: 'Become a Supporter' })).toHaveCount(0);
  await expect(page.getByText('Verify your email address to buy Supporter.')).toHaveCount(0);
});

test('a checkout_closed refusal swaps the buy button for the on-sale line and focuses it', async ({ page }) => {
  const user = await createTestUser({ email: 'closed-refusal@example.com', password: 'Refusal123!' });
  await signIn(page, user.email, user.password);

  await page.route('**/api/subscription/checkout', (route) =>
    route.fulfill({
      status: 403,
      json: { error: "Supporter plans aren't on sale yet.", code: 'checkout_closed' },
    }));

  await page.goto('/account?section=subscription');
  const buy = page.getByRole('button', { name: 'Become a Supporter' });
  // The first click reveals the plan and country pickers; the second submits.
  await buy.click();
  await page.getByLabel('Where is your billing address?').selectOption('US');
  await buy.click();

  const closedLine = page.getByTestId('checkout-closed');
  await expect(closedLine).toBeVisible();
  await expect(buy).toHaveCount(0);
  await expect(closedLine).toBeFocused();
});
