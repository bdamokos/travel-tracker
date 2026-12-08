import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import ExpenseListRow, { ExpenseListRowProps } from '@/app/admin/components/CostTracking/ExpenseListRow';
import { Expense } from '@/app/types';

const mockExpenseDisplay = jest.fn((props: { expense: Expense }) => <p>{props.expense.description}</p>);

jest.mock('@/app/admin/components/ExpenseDisplay', () => ({
  __esModule: true,
  default: (props: { expense: Expense }) => mockExpenseDisplay(props)
}));

jest.mock('@/app/admin/components/ExpenseInlineEditor', () => ({
  __esModule: true,
  default: () => null
}));

const expense = {
  id: 'expense-1',
  date: new Date(2024, 0, 2),
  amount: 10,
  currency: 'EUR',
  category: 'Food',
  country: 'France',
  description: 'Lunch',
  expenseType: 'actual'
} as Expense;

const baseProps = (): ExpenseListRowProps => ({
  expense,
  allExpenses: [expense],
  currency: 'EUR',
  categories: ['Food', 'Transport'],
  countryOptions: ['France'],
  travelLookup: null,
  travelLookupVersion: 0,
  tripId: 'trip-1',
  isBulkLinkMode: false,
  isSelected: false,
  onToggleSelected: jest.fn(),
  onUpdate: jest.fn(),
  onDelete: jest.fn(),
  onMarkActual: jest.fn()
});

describe('ExpenseListRow', () => {
  beforeEach(() => mockExpenseDisplay.mockClear());

  it('lets the browser skip off-screen rows', () => {
    const { container } = render(<ExpenseListRow {...baseProps()} />);
    expect(screen.getByText('Lunch')).toBeInTheDocument();
    expect(container.firstChild).toHaveClass('[content-visibility:auto]');
  });

  it('does not re-render for equal props, including fresh but equal option arrays', () => {
    const props = baseProps();
    const { rerender } = render(<ExpenseListRow {...props} />);
    expect(mockExpenseDisplay).toHaveBeenCalledTimes(1);

    rerender(<ExpenseListRow {...props} categories={['Food', 'Transport']} countryOptions={['France']} />);
    expect(mockExpenseDisplay).toHaveBeenCalledTimes(1);

    rerender(<ExpenseListRow {...props} categories={['Food']} />);
    expect(mockExpenseDisplay).toHaveBeenCalledTimes(2);

    rerender(<ExpenseListRow {...props} categories={['Food']} travelLookupVersion={1} />);
    expect(mockExpenseDisplay).toHaveBeenCalledTimes(3);
  });

  it('shows the selection checkbox in bulk link mode', () => {
    const props = baseProps();
    render(<ExpenseListRow {...props} isBulkLinkMode isSelected />);
    const checkbox = screen.getByRole('checkbox', { name: 'Select expense: Lunch' });
    expect(checkbox).toBeChecked();
    checkbox.click();
    expect(props.onToggleSelected).toHaveBeenCalledWith('expense-1');
  });
});
