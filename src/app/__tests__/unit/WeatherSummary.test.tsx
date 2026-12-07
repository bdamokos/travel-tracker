import { render, screen } from '@testing-library/react';
import WeatherSummary from '@/app/components/Weather/WeatherSummary';
import { WeatherData, WeatherSummary as WeatherSummaryType } from '@/app/types/weather';

const todayISO = new Date().toISOString().slice(0, 10);

function day(date: string): WeatherData {
  return {
    id: date,
    date,
    coordinates: [0, 0],
    temperature: { min: 1, max: 3, average: 2 },
    conditions: { code: 0, description: 'Clear sky', icon: '☀️', cloudCover: 0, humidity: null },
    precipitation: { probability: 0, total: 0 },
    wind: { speed: 1, direction: 0 },
    isHistorical: true,
    isForecast: false,
    dataSource: 'open-meteo',
    fetchedAt: new Date().toISOString()
  };
}

function summary(days: WeatherData[], startDate: string, endDate: string): WeatherSummaryType {
  return {
    startDate,
    endDate,
    dailyWeather: days,
    summary: { averageTemp: 2, totalPrecipitation: 0, predominantCondition: 'Clear sky' }
  };
}

describe('WeatherSummary header', () => {
  it('labels a past stay day with its own date while today\'s weather is not available', () => {
    render(<WeatherSummary summary={summary([day('2025-03-01')], '2025-03-01', '2025-03-03')} />);
    expect(screen.getByLabelText('2025-03-01 · Clear sky')).toBeTruthy();
    expect(screen.queryByLabelText(/^Today/)).toBeNull();
  });

  it('labels today\'s row as today', () => {
    render(<WeatherSummary summary={summary([day('2025-03-01'), day(todayISO)], '2025-03-01', '2025-03-03')} />);
    expect(screen.getByLabelText(`Today · ${todayISO} · Clear sky`)).toBeTruthy();
  });
});
