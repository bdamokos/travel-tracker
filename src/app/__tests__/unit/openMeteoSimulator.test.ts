/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { createOpenMeteoSimulator } from '../utils/openMeteoSimulator';

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

async function status(host: string, endOffsetDays: number): Promise<number> {
  const sim = createOpenMeteoSimulator({ latencyMs: 0 });
  const today = Date.parse(`${isoDay(Date.now())}T00:00:00.000Z`);
  const end = isoDay(today + endOffsetDays * DAY_MS);
  const url = `https://${host}/v1/forecast?latitude=1&longitude=2&daily=temperature_2m_max&start_date=${isoDay(today)}&end_date=${end}`;
  return (await sim.fetch(url)).status;
}

describe('OpenMeteoSimulator forecast bounds', () => {
  it('forecast host accepts end_date today+15 and rejects today+16', async () => {
    expect(await status('api.open-meteo.com', 15)).toBe(200);
    expect(await status('api.open-meteo.com', 16)).toBe(400);
  });

  it('historical host keeps its today+16 bound', async () => {
    expect(await status('historical-forecast-api.open-meteo.com', 16)).toBe(200);
    expect(await status('historical-forecast-api.open-meteo.com', 17)).toBe(400);
  });
});
