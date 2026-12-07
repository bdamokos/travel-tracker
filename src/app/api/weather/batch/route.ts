import { NextRequest, NextResponse } from 'next/server';
import { parseWeatherDateInput, weatherService } from '@/app/services/weatherService';
import {
  WEATHER_BATCH_DEADLINE_MS,
  isAllowedWeatherBatchDate,
  parseWeatherBatchPoints
} from '@/app/lib/weatherBatchParams';

const COMPLETE_CACHE_CONTROL = 'public, max-age=0, s-maxage=1800, stale-while-revalidate=3600';
const PARTIAL_CACHE_CONTROL = 'no-store';

function badRequest(error: string): NextResponse {
  return NextResponse.json({ success: false, error }, { status: 400, headers: { 'Cache-Control': PARTIAL_CACHE_CONTROL } });
}

// GET /api/weather/batch?date=YYYY-MM-DD&points=lat,lon;lat,lon
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const sp = request.nextUrl.searchParams;
    const dateStr = sp.get('date');
    if (!dateStr) return badRequest('date is required');
    const date = parseWeatherDateInput(dateStr);
    if (!date) return badRequest('date must use YYYY-MM-DD');
    if (!isAllowedWeatherBatchDate(dateStr)) return badRequest('date must be within one day of today (UTC)');
    const parsed = parseWeatherBatchPoints(sp.get('points'));
    if ('error' in parsed) return badRequest(parsed.error);

    const batch = await weatherService.getTodayWeatherBatch(parsed.points, { date, deadlineMs: WEATHER_BATCH_DEADLINE_MS });
    const complete = batch.pending.length === 0 && batch.unavailable.length === 0 && !batch.stale?.length;
    console.log('[WeatherAPI] batch', {
      date: batch.date,
      points: parsed.points.length,
      results: Object.keys(batch.results).length,
      pending: batch.pending.length,
      unavailable: batch.unavailable.length,
      stale: batch.stale?.length ?? 0
    });
    return NextResponse.json(
      { success: true, data: batch },
      { headers: { 'Cache-Control': complete ? COMPLETE_CACHE_CONTROL : PARTIAL_CACHE_CONTROL } }
    );
  } catch (err) {
    console.error('[WeatherAPI] batch error', err);
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500, headers: { 'Cache-Control': PARTIAL_CACHE_CONTROL } }
    );
  }
}
