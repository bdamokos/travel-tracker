import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import MultiRouteLinkManager from '@/app/admin/components/MultiRouteLinkManager';

describe('MultiRouteLinkManager', () => {
  it('notifies parent when the last existing link is removed', async () => {
    const onLinksChange = jest.fn();

    render(
      <MultiRouteLinkManager
        expenseId="expense-1"
        tripId="trip-1"
        expenseAmount={100}
        initialLinks={[
          {
            id: 'route-1',
            type: 'route',
            name: 'A to B'
          }
        ]}
        onLinksChange={onLinksChange}
      />
    );

    await screen.findByText('A to B');
    onLinksChange.mockClear();

    fireEvent.click(screen.getByTitle('Remove link'));

    await waitFor(() => {
      expect(onLinksChange).toHaveBeenCalledWith([]);
    });
  });

  it('does not clear parent links before saved links load, even when the saved split is invalid', async () => {
    const onLinksChange = jest.fn();

    // 40 + 40 no longer adds up to 100, so the loaded links are never re-emitted
    render(
      <MultiRouteLinkManager
        expenseId="expense-1"
        tripId="trip-1"
        expenseAmount={100}
        initialLinks={[
          { id: 'route-1', type: 'route', name: 'A to B', splitMode: 'fixed', splitValue: 40 },
          { id: 'route-2', type: 'route', name: 'B to C', splitMode: 'fixed', splitValue: 40 }
        ]}
        onLinksChange={onLinksChange}
      />
    );

    await screen.findByText(/Fixed amounts must sum to 100/);
    expect(onLinksChange).not.toHaveBeenCalled();

    // Removing every link must still reach the parent
    fireEvent.click(screen.getAllByTitle('Remove link')[0]);
    fireEvent.click(screen.getByTitle('Remove link'));

    await waitFor(() => {
      expect(onLinksChange).toHaveBeenCalledWith([]);
    });
    expect(onLinksChange).toHaveBeenCalledTimes(1);
  });
});
