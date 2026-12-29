import { test, expect, type Page } from '@playwright/test';
import { resetTestDb, getFeedbackDeviceByMessage, closePool } from './helpers/db';

// Phase 81: the feedback widget sends the viewport class (mobile < 768px,
// tablet 768-1023px, else desktop) and whether the primary pointer is coarse,
// and the server stores both on the feedback_submissions row.
//
// chromium project only (feedback-clearance is the only spec shared with the
// mobile project, see playwright.config.ts).

test.beforeAll(resetTestDb);
test.afterAll(closePool);

async function sendBugFromSpeechBubble(page: Page, label: string): Promise<string> {
  await page.goto('/onboarding');
  // The client mints the guest session asynchronously after first load.
  await expect.poll(async () => (await page.context().cookies())
    .some((c) => c.name === '_vernal_sid')).toBe(true);

  await page.goto('/about');
  // The floating speech bubble, not the about page's own button.
  await page.locator('button[aria-label="Send feedback"]').click();
  const dialog = page.getByRole('dialog', { name: 'Send feedback' });
  await expect(dialog).toBeVisible();

  const message = `Device ${label} guest bug ${Date.now()}`;
  await dialog.getByRole('radio', { name: /Bug/ }).click();
  await dialog.getByLabel('Feedback message').fill(message);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Got it — thanks.');
  return message;
}

const cases = [
  { label: 'mobile', viewport: { width: 390, height: 844 }, hasTouch: true, deviceClass: 'mobile', touchInput: true },
  { label: 'tablet', viewport: { width: 820, height: 1180 }, hasTouch: true, deviceClass: 'tablet', touchInput: true },
  { label: 'desktop', viewport: { width: 1280, height: 800 }, hasTouch: false, deviceClass: 'desktop', touchInput: false },
] as const;

for (const c of cases) {
  test.describe(`${c.label} viewport`, () => {
    test.use({ viewport: c.viewport, hasTouch: c.hasTouch });

    test(`feedback records ${c.deviceClass}, touch ${c.touchInput}`, async ({ page }) => {
      const message = await sendBugFromSpeechBubble(page, c.label);

      await expect.poll(() => getFeedbackDeviceByMessage(message)).not.toBeNull();
      const row = await getFeedbackDeviceByMessage(message);
      expect(row).toEqual({ device_class: c.deviceClass, touch_input: c.touchInput });
    });
  });
}
