import nextConfig from '../../../../next.config';

const getSources = async (): Promise<string[]> => {
  const headers = await nextConfig.headers?.();
  return (headers ?? []).map(entry => entry.source);
};

describe('next cache headers', () => {
  it('leaves host-sensitive pages to the runtime proxy instead of build-time headers', async () => {
    const sources = await getSources();
    for (const source of ['/map/:id*', '/embed/:id*', '/maps', '/calendars/:tripId*']) {
      expect(sources).not.toContain(source);
    }
  });
});
