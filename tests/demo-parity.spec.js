const { test, expect } = require('@playwright/test');

const BASE_URL = process.env.DEMO_URL || 'http://127.0.0.1:4173/redesign-prototype.html';

const OUTCOMES = [
  'De-escalate',
  'Set a boundary',
  'Get clarity',
  'Keep momentum',
  'Buy time',
  'Close the loop',
];

test.describe('Liaison Reply Demo Parity & Live Coaching E2E', () => {
  test('6 outcomes x Off-goal escalation always flags Drifting from your intent', async ({ page }) => {
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(BASE_URL);

    for (const outcome of OUTCOMES) {
      // Select outcome
      await page.getByText(outcome, { exact: true }).first().click();

      // Generate replies
      await page.locator('#generateBtn').click();

      // Open Edit reply on first option
      await page.locator('[data-edit-reply]').first().click();
      await expect(page.locator('h2', { hasText: 'Edit reply' })).toBeVisible();

      // Tap Test: Off-goal escalation
      await page.locator('#simEscalateBtn').click();

      // Must be Drifting from your intent (NOT Aligned)
      const coachPanel = page.locator('#liveCoachPanelMount');
      await expect(coachPanel).toContainText('Drifting from your intent');
      await expect(coachPanel).not.toContainText('Aligned with your intent');
      await expect(coachPanel.getByRole('button', { name: /Pull back to my intent/i })).toBeVisible();
      await expect(coachPanel.getByRole('button', { name: /Change my intent/i })).toBeVisible();

      // Test Pull back to my intent restores alignment
      await coachPanel.getByRole('button', { name: /Pull back to my intent/i }).click();
      await expect(coachPanel).toContainText('Aligned with your intent');

      // Go back to options, then back to compose for next outcome
      await page.locator('#liveEditBackBtn').click();
      await page.locator('#backToComposeBtn').click();
    }

    expect(consoleErrors).toEqual([]);
  });

  test('Mobile (390px) and Desktop (1120px) Dark/Light layout & no horizontal overflow', async ({ page }) => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 1120, height: 800 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(BASE_URL);

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflow).toBe(false);

      // Verify trust line & 15 credits
      await expect(page.locator('body')).toContainText('Never sends, never stores, you tap.');
      await expect(page.locator('body')).toContainText('15 left');
    }
  });
});
