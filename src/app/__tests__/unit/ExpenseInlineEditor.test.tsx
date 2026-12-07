import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import ExpenseInlineEditor from '@/app/admin/components/ExpenseInlineEditor';
import type { Expense } from '@/app/types';
import type { TravelLinkInfo } from '@/app/lib/expenseTravelLookup';

jest.mock('@/app/admin/components/TravelItemSelector', () => ({
  __esModule: true,
  default: ({
    initialValue,
    loadExistingLink,
    onUserClear,
    onReferenceChange
  }: {
    initialValue?: TravelLinkInfo;
    loadExistingLink?: boolean;
    onUserClear?: () => void;
    onReferenceChange: (link: TravelLinkInfo | undefined) => void;
  }) => (
    <div>
      <span>{initialValue ? `Linked: ${initialValue.name}` : 'No link'}</span>
      <span>{loadExistingLink === false ? 'selector-cache-off' : 'selector-cache-on'}</span>
      <button
        type="button"
        onClick={() => {
          onUserClear?.();
          onReferenceChange(undefined);
        }}
      >
        Clear selector
      </button>
      <button
        type="button"
        onClick={() => onReferenceChange({ id: 'route-9', type: 'route', name: 'New route' })}
      >
        Pick replacement
      </button>
      <button type="button" onClick={() => onReferenceChange(undefined)}>
        Simulate load failure reset
      </button>
    </div>
  )
}));

jest.mock('@/app/admin/components/MultiRouteLinkManager', () => ({
  __esModule: true,
  default: ({
    initialLinks,
    onLinksChange
  }: {
    initialLinks: TravelLinkInfo[];
    onLinksChange: (links: TravelLinkInfo[]) => void;
  }) => (
    <div>
      <span>{`Links: ${initialLinks.length}`}</span>
      <button type="button" onClick={() => onLinksChange([])}>
        Remove last link
      </button>
    </div>
  )
}));

const expense = {
  id: 'expense-1',
  date: new Date(2026, 5, 1),
  amount: 25,
  currency: 'EUR',
  category: 'Food',
  country: '',
  description: 'Lunch'
} as Expense;

type ExpenseLink = {
  expenseId: string;
  travelItemId: string;
  travelItemName: string;
  travelItemType: 'route' | 'location';
};

const jsonResponse = (body: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', json: async () => body }) as Response;

function mockFetch(existingLinks: ExpenseLink[]): jest.Mock {
  return jest.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'POST' ? jsonResponse({ message: 'ok' }) : jsonResponse(existingLinks)
  );
}

const linkWrites = (fetchMock: jest.Mock): unknown[][] =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'DELETE');

function renderEditor(onSave = jest.fn(), editedExpense: Expense = expense): jest.Mock {
  render(
    <ExpenseInlineEditor
      expense={editedExpense}
      onSave={onSave}
      onCancel={jest.fn()}
      currency="EUR"
      categories={['Food']}
      countryOptions={[]}
      travelLookup={null}
      tripId="trip-1"
    />
  );
  return onSave;
}

describe('ExpenseInlineEditor link removal', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('makes the editor\'s loaded links authoritative over the selector\'s own link cache', async () => {
    global.fetch = mockFetch([]) as unknown as typeof fetch;
    renderEditor();
    expect(await screen.findByText('selector-cache-off')).toBeInTheDocument();
  });

  it('removes a single link that was cleared before saving', async () => {
    const fetchMock = mockFetch([
      { expenseId: 'expense-1', travelItemId: 'route-1', travelItemName: 'A to B', travelItemType: 'route' }
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor();

    const save = screen.getByRole('button', { name: 'Save' });
    await screen.findByText('Linked: A to B');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Clear selector' }));
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const writes = linkWrites(fetchMock);
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe('/api/travel-data/trip-1/expense-links');
    expect(JSON.parse((writes[0][1] as RequestInit).body as string)).toEqual({
      expenseId: 'expense-1',
      links: []
    });
  });

  it('removes the last multi-route link before saving', async () => {
    const fetchMock = mockFetch([
      { expenseId: 'expense-1', travelItemId: 'route-1', travelItemName: 'A to B', travelItemType: 'route' },
      { expenseId: 'expense-1', travelItemId: 'route-2', travelItemName: 'B to C', travelItemType: 'route' }
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor();

    const save = screen.getByRole('button', { name: 'Save' });
    await screen.findByText('Links: 2');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Remove last link' }));
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const writes = linkWrites(fetchMock);
    expect(writes).toHaveLength(1);
    expect(JSON.parse((writes[0][1] as RequestInit).body as string)).toEqual({
      expenseId: 'expense-1',
      links: []
    });
  });

  it('does not touch links when an unlinked expense is saved unchanged', async () => {
    const fetchMock = mockFetch([]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor();

    const save = screen.getByRole('button', { name: 'Save' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(linkWrites(fetchMock)).toHaveLength(0);
  });

  it('does not remove links when the selector resets itself after a failed load', async () => {
    const legacyExpense = {
      ...expense,
      travelReference: { type: 'route', routeId: 'route-1', description: 'A to B' }
    } as Expense;
    const fetchMock = mockFetch([
      { expenseId: 'expense-1', travelItemId: 'route-1', travelItemName: 'A to B', travelItemType: 'route' }
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor(jest.fn(), legacyExpense);

    const save = screen.getByRole('button', { name: 'Save' });
    await screen.findByText('Linked: A to B');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Simulate load failure reset' }));
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const writes = linkWrites(fetchMock);
    writes.forEach(([, init]) => {
      expect(JSON.parse((init as RequestInit).body as string).links).not.toEqual([]);
    });
    expect(onSave.mock.calls[0][0].travelReference).toEqual(legacyExpense.travelReference);
  });

  it('clears the legacy travelReference when the user removes the last multi-route link', async () => {
    const legacyExpense = {
      ...expense,
      travelReference: { type: 'route', routeId: 'route-1', description: 'A to B' }
    } as Expense;
    const fetchMock = mockFetch([
      { expenseId: 'expense-1', travelItemId: 'route-1', travelItemName: 'A to B', travelItemType: 'route' },
      { expenseId: 'expense-1', travelItemId: 'route-2', travelItemName: 'B to C', travelItemType: 'route' }
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor(jest.fn(), legacyExpense);

    const save = screen.getByRole('button', { name: 'Save' });
    await screen.findByText('Links: 2');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Remove last link' }));
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(linkWrites(fetchMock)).toHaveLength(1);
    expect(onSave.mock.calls[0][0].travelReference).toBeUndefined();
  });

  it('clears the legacy travelReference when the user unticks multi-link mode', async () => {
    const legacyExpense = {
      ...expense,
      travelReference: { type: 'route', routeId: 'route-1', description: 'A to B' }
    } as Expense;
    const fetchMock = mockFetch([
      { expenseId: 'expense-1', travelItemId: 'route-1', travelItemName: 'A to B', travelItemType: 'route' },
      { expenseId: 'expense-1', travelItemId: 'route-2', travelItemName: 'B to C', travelItemType: 'route' }
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor(jest.fn(), legacyExpense);

    const save = screen.getByRole('button', { name: 'Save' });
    await screen.findByText('Links: 2');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByLabelText('Link to multiple routes (split cost)'));
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(linkWrites(fetchMock)).toHaveLength(1);
    expect(onSave.mock.calls[0][0].travelReference).toBeUndefined();
  });

  it('does not remove a replacement link when the selector later resets after a failed load', async () => {
    const fetchMock = mockFetch([
      { expenseId: 'expense-1', travelItemId: 'route-1', travelItemName: 'A to B', travelItemType: 'route' }
    ]);
    global.fetch = fetchMock as unknown as typeof fetch;
    const onSave = renderEditor();

    const save = screen.getByRole('button', { name: 'Save' });
    await screen.findByText('Linked: A to B');
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Clear selector' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick replacement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Simulate load failure reset' }));
    fireEvent.click(save);

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    linkWrites(fetchMock).forEach(([, init]) => {
      expect(JSON.parse((init as RequestInit).body as string).links).not.toEqual([]);
    });
  });
});
