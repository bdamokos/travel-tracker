import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import TravelItemSelector from '@/app/admin/components/TravelItemSelector';
import { invalidateTravelItems } from '@/app/lib/travelItemsCache';
import { useExpenseLinks } from '@/app/hooks/useExpenseLinks';

jest.mock('@/app/hooks/useExpenseLinks', () => ({
  useExpenseLinks: jest.fn()
}));

const mockUseExpenseLinks = useExpenseLinks as jest.MockedFunction<typeof useExpenseLinks>;
const mockFetch = jest.fn();

global.fetch = mockFetch;

describe('TravelItemSelector', () => {
  const mockOnReferenceChange = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    invalidateTravelItems();

    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        title: 'Test Trip',
        locations: [
          {
            id: 'location-1',
            name: 'Paris',
            notes: '',
            date: '2024-01-02'
          }
        ],
        routes: [],
        accommodations: []
      })
    } as Response);

    mockUseExpenseLinks.mockImplementation((tripId: string | null) => ({
      expenseLinks: tripId
        ? [
            {
              expenseId: 'expense-1',
              travelItemId: 'route-1',
              travelItemName: 'Train to Paris',
              travelItemType: 'route',
              description: 'Ticket'
            }
          ]
        : [],
      isLoading: false,
      isError: undefined,
      mutate: jest.fn()
    }));
  });

  it('skips existing expense-link lookups when loadExistingLink is false', async () => {
    render(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="test-trip-id"
        onReferenceChange={mockOnReferenceChange}
        loadExistingLink={false}
      />
    );

    await waitFor(() => {
      expect(mockUseExpenseLinks).toHaveBeenCalledWith(null);
    });

    expect(mockFetch).toHaveBeenCalledWith(
      '/api/travel-data/test-trip-id/items',
      expect.objectContaining({ signal: expect.anything() })
    );
    expect(mockFetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/expense-links'),
      expect.anything()
    );
  });

  it('clears hydrated state when loadExistingLink is turned off', async () => {
    const { rerender } = render(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="test-trip-id"
        onReferenceChange={mockOnReferenceChange}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Clear link')).toBeInTheDocument();
    });

    mockOnReferenceChange.mockClear();

    rerender(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="test-trip-id"
        onReferenceChange={mockOnReferenceChange}
        loadExistingLink={false}
      />
    );

    await waitFor(() => {
      expect(screen.queryByText('Clear link')).not.toBeInTheDocument();
    });

    expect(mockOnReferenceChange).toHaveBeenCalledWith(undefined);
  });

  it('does not re-run link clearing when the parent passes a new callback identity', async () => {
    const firstCallback = jest.fn();
    const secondCallback = jest.fn();

    const { rerender } = render(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="test-trip-id"
        onReferenceChange={firstCallback}
        loadExistingLink={false}
      />
    );

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/travel-data/test-trip-id/items',
        expect.objectContaining({ signal: expect.anything() })
      );
    });

    expect(firstCallback).not.toHaveBeenCalled();

    rerender(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="test-trip-id"
        onReferenceChange={secondCallback}
        loadExistingLink={false}
      />
    );

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/travel-data/test-trip-id/items',
        expect.objectContaining({ signal: expect.anything() })
      );
    });

    expect(firstCallback).not.toHaveBeenCalled();
    expect(secondCallback).not.toHaveBeenCalled();
  });

  it('keeps the selected type when loadExistingLink is false', async () => {
    render(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="test-trip-id"
        onReferenceChange={mockOnReferenceChange}
        loadExistingLink={false}
      />
    );

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/travel-data/test-trip-id/items',
        expect.objectContaining({ signal: expect.anything() })
      );
    });

    const typeSelect = screen.getByLabelText('Link to Travel Item (Optional)');
    fireEvent.change(typeSelect, { target: { value: 'location' } });

    await waitFor(() => {
      expect(screen.getByLabelText('Link to Travel Item (Optional)')).toHaveValue('location');
      expect(screen.getByLabelText('Location')).toBeInTheDocument();
    });
  });

  it('clears stale travel items after a later trip load fails', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          title: 'First Trip',
          locations: [
            {
              id: 'location-1',
              name: 'Paris',
              notes: '',
              date: '2024-01-02'
            }
          ],
          routes: [],
          accommodations: []
        })
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => 'server error'
      } as Response);

    const { rerender } = render(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="first-trip-id"
        onReferenceChange={mockOnReferenceChange}
        loadExistingLink={false}
      />
    );

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/travel-data/first-trip-id/items',
        expect.objectContaining({ signal: expect.anything() })
      );
    });

    fireEvent.change(screen.getByLabelText('Link to Travel Item (Optional)'), {
      target: { value: 'location' }
    });

    expect(await screen.findByText('Paris - 2024-01-02')).toBeInTheDocument();

    rerender(
      <TravelItemSelector
        expenseId="expense-1"
        tripId="failed-trip-id"
        onReferenceChange={mockOnReferenceChange}
        loadExistingLink={false}
      />
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load travel items');

    await waitFor(() => {
      expect(screen.queryByText('Paris - 2024-01-02')).not.toBeInTheDocument();
    });
  });
  it('shares one geometry-free items request between selectors on the same trip', async () => {
    render(
      <>
        <TravelItemSelector expenseId="expense-1" tripId="test-trip-id" onReferenceChange={mockOnReferenceChange} />
        <TravelItemSelector expenseId="expense-2" tripId="test-trip-id" onReferenceChange={mockOnReferenceChange} />
        <TravelItemSelector expenseId="expense-3" tripId="test-trip-id" onReferenceChange={mockOnReferenceChange} />
      </>
    );

    await waitFor(() => {
      expect(mockFetch).toHaveBeenCalledWith('/api/travel-data/test-trip-id/items', expect.anything());
    });
    const itemRequests = mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/items'));
    expect(itemRequests).toHaveLength(1);
    expect(mockFetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/travel-data?id='), expect.anything());
  });
});
