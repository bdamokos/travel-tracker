import { render, screen } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import LocationPopupModal, { LocationPopupData } from '@/app/components/LocationPopup/LocationPopupModal';
import { useWeather } from '@/app/hooks/useWeather';

expect.extend(toHaveNoViolations);

jest.mock('@/app/hooks/useWeather', () => ({ useWeather: jest.fn() }));
jest.mock('@/app/hooks/useWikipediaData', () => ({
  useWikipediaData: () => ({ data: null, loading: false, error: null })
}));

const useWeatherMock = useWeather as jest.MockedFunction<typeof useWeather>;
type WeatherState = ReturnType<typeof useWeather>;

const location = {
  id: 'loc-1',
  name: 'Paris',
  coordinates: [48.8566, 2.3522],
  date: new Date('2026-12-06T12:00:00.000Z')
};
const data = {
  location,
  day: { id: 'day-1', date: new Date('2026-12-06T12:00:00.000Z'), title: 'Day 1', locations: [location], transportation: [] },
  tripId: 'trip-1'
} as unknown as LocationPopupData;

function setWeather(state: Partial<WeatherState>): void {
  useWeatherMock.mockReturnValue({ data: null, loading: false, error: null, refetch: jest.fn(async () => {}), ...state } as WeatherState);
}


describe('LocationPopupModal weather status', () => {
  it('keeps the unavailable-weather live region mounted and only changes its text', async () => {
    setWeather({ loading: true });
    const { rerender, baseElement } = render(<LocationPopupModal isOpen onClose={() => {}} data={data} />);
    const statusesBefore = screen.getAllByRole('status');
    // The weather live region (not the visually hidden popup announcer) must exist before the error.
    const weatherRegion = statusesBefore.find(el => !el.classList.contains('sr-only'));
    expect(weatherRegion).toBeDefined();

    setWeather({ error: 'Failed to fetch weather' });
    rerender(<LocationPopupModal isOpen onClose={() => {}} data={data} />);
    expect(weatherRegion).toBeInTheDocument();
    expect(weatherRegion).toHaveTextContent('Weather is unavailable right now.');
    expect(await axe(baseElement)).toHaveNoViolations();
  });
});
