'use client';

import { memo } from 'react';
import { Expense } from '@/app/types';
import { ExpenseTravelLookup } from '@/app/lib/expenseTravelLookup';
import { getCashSourceDateEditConflict, isCashSource } from '@/app/lib/cashTransactions';
import { getLocalDateSortValue } from '@/app/lib/localDateUtils';
import ExpenseDisplay from '@/app/admin/components/ExpenseDisplay';
import ExpenseInlineEditor from '@/app/admin/components/ExpenseInlineEditor';
import InPlaceEditor from '@/app/admin/components/InPlaceEditor';
import TravelLinkDisplay from '@/app/admin/components/TravelLinkDisplay';

export interface ExpenseListRowProps {
  expense: Expense;
  allExpenses: Expense[];
  currency: string;
  categories: string[];
  countryOptions: string[];
  travelLookup: ExpenseTravelLookup | null;
  /** Changes whenever `travelLookup` was re-hydrated in place, so memoised rows refresh their links. */
  travelLookupVersion: number;
  tripId: string;
  isBulkLinkMode: boolean;
  isSelected: boolean;
  onToggleSelected: (expenseId: string) => void;
  onUpdate: (expenseId: string, updatedExpense: Expense) => void;
  onDelete: (expenseId: string) => void;
  onMarkActual: (expenseId: string) => void;
}

/**
 * One expense in the cost tracker list. Rows are memoised and off-screen rows skip
 * layout and paint (content-visibility), so typing elsewhere on the page does not
 * re-render or lay out a thousand expenses.
 */
function ExpenseListRow({
  expense,
  allExpenses,
  currency,
  categories,
  countryOptions,
  travelLookup,
  tripId,
  isBulkLinkMode,
  isSelected,
  onToggleSelected,
  onUpdate,
  onDelete,
  onMarkActual
}: ExpenseListRowProps) {
  return (
    <div
      className={`[content-visibility:auto] [contain-intrinsic-size:auto_7rem] ${
        isBulkLinkMode ? 'flex gap-3 items-start' : ''
      }`}
    >
      {isBulkLinkMode && (
        <div className="pt-2">
          <input
            type="checkbox"
            checked={isSelected}
            aria-label={`Select expense: ${expense.description || 'untitled'}`}
            onChange={() => onToggleSelected(expense.id)}
            className="h-4 w-4 text-blue-600 border-gray-300 rounded"
          />
        </div>
      )}
      <div className="flex-1">
        <InPlaceEditor<Expense>
          data={expense}
          onSave={async (updatedExpense) => {
            onUpdate(expense.id, updatedExpense);
          }}
          editor={(editedExpense, onSave, onCancel) => (
            <ExpenseInlineEditor
              expense={editedExpense}
              onSave={(updatedExpense) => {
                const dateChanged =
                  getLocalDateSortValue(updatedExpense.date) !== getLocalDateSortValue(editedExpense.date);

                if (isCashSource(editedExpense) && dateChanged) {
                  const dateConflict = getCashSourceDateEditConflict(allExpenses, editedExpense, updatedExpense.date);

                  if (dateConflict) {
                    throw new Error(dateConflict.message);
                  }
                }

                onSave(updatedExpense);
              }}
              onCancel={onCancel}
              currency={currency}
              categories={categories}
              countryOptions={countryOptions}
              allExpenses={allExpenses}
              travelLookup={travelLookup}
              tripId={tripId}
            />
          )}
        >
          {(displayedExpense, _isEditing, onEdit) => {
            const travelLink = travelLookup?.getTravelLinkForExpense(displayedExpense.id);
            return (
              <div>
                <ExpenseDisplay
                  expense={displayedExpense}
                  allExpenses={allExpenses}
                  onEdit={onEdit}
                  onDelete={() => onDelete(displayedExpense.id)}
                  onMarkActual={() => onMarkActual(displayedExpense.id)}
                  showMarkActual={displayedExpense.expenseType === 'planned'}
                />

                {travelLink && (
                  <div className="mt-2">
                    <TravelLinkDisplay travelLinkInfo={travelLink} />
                  </div>
                )}
              </div>
            );
          }}
        </InPlaceEditor>
      </div>
    </div>
  );
}

const sameStrings = (left: string[], right: string[]): boolean =>
  left === right || (left.length === right.length && left.every((value, index) => value === right[index]));

export default memo(ExpenseListRow, (previous, next) => {
  const keys = Object.keys(next) as Array<keyof ExpenseListRowProps>;
  return keys.every((key) => {
    if (key === 'categories' || key === 'countryOptions') {
      return sameStrings(previous[key], next[key]);
    }
    return previous[key] === next[key];
  });
});
