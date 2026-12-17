const { GymSettingsService } = require('../dist/settings/gym-settings.service');

test('a missing database returns an actionable 503 and allows retry after provisioning', async () => {
  const get = jest.fn()
    .mockRejectedValueOnce(Object.assign(new Error('internal details'), { code: 5 }))
    .mockResolvedValueOnce({ data: () => undefined });
  const settings = new GymSettingsService({ db: { doc: () => ({ get }) } }, { get: (_, fallback) => fallback });
  await expect(settings.load()).rejects.toMatchObject({
    status: 503,
    message: expect.stringContaining('(default) database'),
  });
  await expect(settings.load()).resolves.toMatchObject({ gymName: 'FitCore' });
});
