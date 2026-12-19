import { test, expect } from '@playwright/test';

const start = '2026-12-19T09:00:00+08:00';
async function open(page) {
  await page.clock.setFixedTime(new Date(start));
  await page.goto('/');
  await expect(page.locator('#main-input')).toBeVisible();
}
async function go(page, date) {
  await page.locator('[data-act="more-date"]').click();
  await page.locator('#schedule-date').fill(date);
  await page.locator('.schedule-submit').click();
}
async function add(page, text) {
  await page.locator('#main-input').fill(text);
  await page.locator('[data-act="submit"]').click();
}

test('a weekly schedule survives navigation and check-offs apply to one occurrence', async ({ page }) => {
  await open(page);
  await add(page, '下周一下午3点27分每周例会 提前10分钟 +研发 #同步');
  const row = page.locator('.row').filter({ hasText: '例会' });
  await expect(row).toContainText('15:27');
  await expect(row).toContainText('提前10分钟');
  await go(page, '2027-01-04');
  await row.locator('[data-act="rtoggle"]').click();
  await expect(row).toHaveClass(/done/);
  await page.reload();
  await expect(row).toHaveClass(/done/);
  await go(page, '2027-01-05');
  await expect(row).toHaveCount(0);
  await go(page, '2027-01-11');
  await expect(row).toBeVisible();
  await expect(row).not.toHaveClass(/done/);
});

test('move a one-off task past the first three days, retaining project and tags', async ({ page }) => {
  await open(page);
  await add(page, '提交报告 +研发 #进度');
  const row = page.locator('.row').filter({ hasText: '提交报告' });
  await row.locator('[data-act="menu"]').click();
  await page.locator('[data-m="schedule"]').click();
  await page.locator('#schedule-date').fill('2027-01-08');
  await page.locator('#schedule-hour').fill('15');
  await page.locator('#schedule-minute').fill('37');
  await page.locator('#schedule-lead').selectOption('10');
  await page.locator('.schedule-submit').click();
  await expect(row).toContainText('15:37');
  await expect(row.locator('.task-categories')).toHaveAccessibleName('编辑项目与标签：研发、进度');
  await page.locator('[data-act="day"][data-day="today"]').click();
  await expect(row).toHaveCount(0);
  await go(page, '2027-01-08');
  await expect(row).toHaveCount(1);
});

test('quick capture keeps its draft across schedule selection', async ({ page }) => {
  await open(page);
  await page.locator('[data-act="collapse"]').click();
  await page.locator('.mini-add').click();
  await page.locator('#quick-input').fill('月底复盘');
  await page.locator('[data-act="quick-time"]').click();
  await page.locator('#schedule-date').fill('2027-01-31');
  await page.locator('#schedule-repeat').selectOption('monthly');
  await page.locator('.schedule-submit').click();
  await expect(page.locator('#quick-input')).toHaveValue('月底复盘');
  await page.locator('#quick-input').press('Enter');
  await page.locator('.mini-count').click();
  await go(page, '2027-02-28');
  await expect(page.locator('.row')).toContainText('月底复盘');
});

test('a cross-midnight heads-up and a due notification are each delivered once', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-19T23:54:30+08:00') });
  await page.addInitScript(() => {
    window.notices = [];
    window.__TAURI__ = {
      notification: {
        isPermissionGranted: async () => true,
        sendNotification: (n) => window.notices.push(n),
      },
    };
  });
  await page.goto('/');
  await add(page, '明天 00:05 发布 提前10分钟');
  await page.clock.fastForward(60_000);
  await expect.poll(() => page.evaluate(() => window.notices.map((n) => n.title))).toEqual(['悬浮待办 · 提前提醒']);
  await page.clock.fastForward(10 * 60_000);
  await page.clock.fastForward(60_000);
  await expect.poll(() => page.evaluate(() => window.notices.map((n) => n.title))).toEqual([
    '悬浮待办 · 提前提醒', '悬浮待办 · 到点提醒',
  ]);
});
