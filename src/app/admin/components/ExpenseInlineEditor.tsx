'use client';

import React, { useId, useRef, useState } from 'react';
import { Expense, ExpenseType } from '@/app/types';
import TravelItemSelector from './TravelItemSelector';
import MultiRouteLinkManager from './MultiRouteLinkManager';
import { TravelLinkInfo, ExpenseTravelLookup } from '@/app/lib/expenseTravelLookup';
import AriaSelect from './AriaSelect';
import AccessibleDatePicker from './AccessibleDatePicker';
import {
  getCashSourceDateEditConflict,
  isCashAllocation,
  isCashSource
} from '@/app/lib/cashTransactions';
import { useMultiRouteLinks } from '@/app/hooks/useMultiRouteLinks';
import { useLoadExpenseLinks } from '@/app/hooks/useLoadExpenseLinks';
import { parseDateAsLocalDay } from '@/app/lib/localDateUtils';

interface ExpenseInlineEditorProps {
  expense: Expense;
  onSave: (expense: Expense, travelLinkInfo?: TravelLinkInfo | TravelLinkInfo[]) => void;
  onCancel: () => void;
  currency: string;
  categories: string[];
  countryOptions: string[];
  allExpenses?: Expense[];
  travelLookup: ExpenseTravelLookup | null;
  tripId: string;
}

export default function ExpenseInlineEditor({
  expense,
  onSave,
  onCancel,
  currency,
  categories,
  countryOptions,
  allExpenses,
  travelLookup,
  tripId
}: ExpenseInlineEditorProps) {
  const idPrefix = `expense-inline-${useId().replace(/:/g, '')}`;
  const [formData, setFormData] = useState<Expense>({
    ...expense
  });
  const [formError, setFormError] = useState<string | null>(null);
  const { error: linkError, saving: linkSaving, saveLinks, clearError } = useMultiRouteLinks();

  // Load existing links for this expense
  const {
    isLoading: linksLoading,
    hadLinks,
    error: linksLoadError,
    singleLink: selectedTravelLinkInfo,
    multiLinks,
    isMultiLinkMode: useMultiLink,
    setSingleLink: setSelectedTravelLinkInfo,
    setMultiLinks,
    setIsMultiLinkMode: setUseMultiLink
  } = useLoadExpenseLinks(expense.id, tripId);

  const isSubmitting = linkSaving || linksLoading;
  // Set only by explicit user actions; selector load-failure resets must not count as removals.
  const userClearedLinksRef = useRef(false);

  const isCashSourceExpense = isCashSource(expense);
  const isCashAllocationExpense = isCashAllocation(expense);
  const disableFinancialFields = isCashSourceExpense || isCashAllocationExpense;
  const disableCategoryField = isCashSourceExpense;

  const dateLabelId = `${idPrefix}-date-label`;
  const dateInputId = `${idPrefix}-date`;
  const amountInputId = `${idPrefix}-amount`;
  const currencySelectId = `${idPrefix}-currency`;
  const categorySelectId = `${idPrefix}-category`;
  const categoryHintId = `${categorySelectId}-hint`;
  const countrySelectId = `${idPrefix}-country`;
  const typeSelectId = `${idPrefix}-type`;
  const descriptionInputId = `${idPrefix}-description`;
  const notesInputId = `${idPrefix}-notes`;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    // Validate required fields
    if (!formData.date || !formData.amount || formData.amount === 0 || !formData.category) {
      const missing = [];
      if (!formData.date) missing.push('Date');
      if (!formData.amount || formData.amount === 0) missing.push('Amount');
      if (!formData.category) missing.push('Category');
      setFormError(`Please fill in required fields: ${missing.join(', ')}`);
      return;
    }

    if (
      isCashSourceExpense &&
      allExpenses &&
      formData.date &&
      parseDateAsLocalDay(formData.date)?.getTime() !== parseDateAsLocalDay(expense.date)?.getTime()
    ) {
      const dateConflict = getCashSourceDateEditConflict(allExpenses, expense, formData.date);
      if (dateConflict) {
        setFormError(dateConflict.message);
        return;
      }
    }

    try {
      // Save expense links first if needed
      // InPlaceEditor's onSave doesn't handle links, so we always save via hook
      const hasLinksToKeep = useMultiLink ? multiLinks.length > 0 : Boolean(selectedTravelLinkInfo);
      // Snapshot before awaiting: link controls stay usable while the save runs.
      const userClearedLinks = userClearedLinksRef.current;
      if (formData.id && tripId) {
        const linksToSave = useMultiLink ? multiLinks : selectedTravelLinkInfo;
        const hasLinks = Array.isArray(linksToSave) ? linksToSave.length > 0 : Boolean(linksToSave);
        const userRemovedLinks = userClearedLinks && !hasLinks;
        const removedAllLinks = userRemovedLinks && !linksLoading && hadLinks;

        if (hasLinks || removedAllLinks) {
          const result = await saveLinks({
            expenseId: formData.id,
            tripId,
            links: hasLinks ? linksToSave : []
          });
          if (!result.success) {
            // Show the specific error returned from the save operation
            setFormError(result.error || 'Failed to save expense links');
            return;
          }
        }
      }

      // Clear any previous errors
      clearError();
      setFormError(null);

      // Save the expense data (links already saved above)
      // A cleared link must also drop the legacy reference, or the GET endpoint rebuilds the link from it
      const savedExpense = userClearedLinks && !hasLinksToKeep
        ? { ...formData, travelReference: undefined }
        : formData;
      onSave(savedExpense);
    } catch (error) {
      console.error('Error saving expense:', error);
      setFormError(error instanceof Error ? error.message : 'Failed to save expense');
    }
  };

  return (
    <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-lg p-4 shadow-sm">
      <form onSubmit={handleSubmit} className="space-y-3">
        {/* Date and Amount */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <span id={dateLabelId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              Date *
            </span>
            <AccessibleDatePicker
              id={dateInputId}
              value={parseDateAsLocalDay(formData.date)}
              onChange={(d) => d && setFormData(prev => ({ ...prev, date: d }))}
              required
              aria-labelledby={dateLabelId}
              className="text-sm"
            />
          </div>
          <div>
            <label htmlFor={amountInputId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              Amount *
            </label>
            <input
              id={amountInputId}
              type="number"
              step="0.01"
              value={formData.amount}
              onChange={(e) => setFormData(prev => ({ ...prev, amount: parseFloat(e.target.value) || 0 }))}
              className="w-full px-2 py-1 text-sm border border-gray-300 dark:border-gray-600 rounded focus:outline-none focus:ring-1 focus:ring-blue-500 dark:bg-gray-700 dark:text-white"
              placeholder="0.00"
              required
              disabled={disableFinancialFields}
            />
            {disableFinancialFields && (
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                Amount is calculated from the associated cash transaction.
              </p>
            )}
          </div>
        </div>

        {/* Currency and Category */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor={currencySelectId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              Currency
            </label>
            <AriaSelect
              id={currencySelectId}
              value={formData.currency}
              onChange={(value) => setFormData(prev => ({ ...prev, currency: value }))}
              className="w-full px-2 py-1 text-sm"
              disabled={disableFinancialFields}
              options={[
                { value: 'EUR', label: 'EUR' },
                { value: 'USD', label: 'USD' },
                { value: 'GBP', label: 'GBP' }
              ]}
              placeholder="Select Currency"
            />
          </div>
          <div>
            <label htmlFor={categorySelectId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              Category *
            </label>
            <AriaSelect
              id={categorySelectId}
              value={formData.category}
              onChange={(value) => setFormData(prev => ({ ...prev, category: value }))}
              ariaDescribedBy={disableCategoryField ? categoryHintId : undefined}
              className="w-full px-2 py-1 text-sm"
              required
              disabled={disableCategoryField}
              options={categories.map(cat => ({ value: cat, label: cat }))}
              placeholder="Select Category"
            />
            {disableCategoryField && (
              <p id={categoryHintId} className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                Category stays tied to the cash transaction type.
              </p>
            )}
          </div>
        </div>

        {/* Country and Expense Type */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor={countrySelectId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              Country
            </label>
            <AriaSelect
              id={countrySelectId}
              value={formData.country || ''}
              onChange={(value) => setFormData(prev => ({ ...prev, country: value }))}
              className="w-full px-2 py-1 text-sm"
              options={countryOptions.map(country => ({ value: country, label: country }))}
              placeholder="General/Multiple"
            />
          </div>
          <div>
            <label htmlFor={typeSelectId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              Type
            </label>
            <AriaSelect
              id={typeSelectId}
              value={formData.expenseType}
              onChange={(value) => setFormData(prev => ({ ...prev, expenseType: value as ExpenseType }))}
              className="w-full px-2 py-1 text-sm"
              disabled={disableFinancialFields}
              options={[
                { value: 'actual', label: 'Actual' },
                { value: 'planned', label: 'Planned' }
              ]}
              placeholder="Select Type"
            />
          </div>
        </div>

        {/* Description */}
        <div>
          <label htmlFor={descriptionInputId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            Description
          </label>
          <input
            id={descriptionInputId}
            type="text"
            value={formData.description || ''}
            onChange={(e) => setFormData(prev => ({ ...prev, description: e.target.value }))}
            className="w-full px-2 py-1 text-sm border border-gray-300 dark:border-gray-600 rounded focus:outline-none focus:ring-1 focus:ring-blue-500 dark:bg-gray-700 dark:text-white"
            placeholder="e.g., Lunch at restaurant"
          />
        </div>

        {/* Notes */}
        <div>
          <label htmlFor={notesInputId} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            Notes
          </label>
          <textarea
            id={notesInputId}
            value={formData.notes || ''}
            onChange={(e) => setFormData(prev => ({ ...prev, notes: e.target.value }))}
            className="w-full px-2 py-1 text-sm border border-gray-300 dark:border-gray-600 rounded focus:outline-none focus:ring-1 focus:ring-blue-500 dark:bg-gray-700 dark:text-white"
            rows={2}
          />
        </div>

        {/* General Expense Checkbox */}
        <div>
          <label className="flex items-center">
            <input
              type="checkbox"
              checked={formData.isGeneralExpense || false}
              onChange={(e) => setFormData(prev => ({ ...prev, isGeneralExpense: e.target.checked }))}
              className="mr-2 text-sm"
            />
            <span className="text-xs text-gray-700 dark:text-gray-300">
              General expense (not tied to specific country)
            </span>
          </label>
        </div>

        {/* Travel Item Selector */}
        <div>
          <div className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-2">
            Link to Travel Item
          </div>

          <label className="flex items-center mb-2">
            <input
              type="checkbox"
              checked={useMultiLink}
              onChange={(e) => {
                setUseMultiLink(e.target.checked);
                if (e.target.checked) {
                  if (selectedTravelLinkInfo) userClearedLinksRef.current = true;
                  setSelectedTravelLinkInfo(undefined);
                } else {
                  if (multiLinks.length > 0) userClearedLinksRef.current = true;
                  setMultiLinks([]);
                }
              }}
              className="mr-2 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <span className="text-xs text-gray-700 dark:text-gray-300">
              Link to multiple routes (split cost)
            </span>
          </label>

          {useMultiLink ? (
            <MultiRouteLinkManager
              expenseId={formData.id}
              tripId={tripId}
              expenseAmount={formData.amount || 0}
              expenseCurrency={formData.currency || currency}
              transactionDate={formData.date}
              initialLinks={multiLinks}
              onLinksChange={(links) => {
                if (links.length === 0 && multiLinks.length > 0) userClearedLinksRef.current = true;
                if (links.length > 0) userClearedLinksRef.current = false;
                setMultiLinks(links);
              }}
              className="mt-2"
            />
          ) : (
            <TravelItemSelector
              expenseId={formData.id}
              tripId={tripId}
              travelLookup={travelLookup}
              transactionDate={formData.date}
              initialValue={selectedTravelLinkInfo}
              // useLoadExpenseLinks is the source of truth; the selector's own SWR cache can still hold a removed link.
              loadExistingLink={false}
              onUserClear={() => { userClearedLinksRef.current = true; }}
              onReferenceChange={(travelLinkInfo) => {
                setSelectedTravelLinkInfo(travelLinkInfo);
                if (travelLinkInfo) userClearedLinksRef.current = false;
                if (!travelLinkInfo && !userClearedLinksRef.current) return;
                setFormData(prev => ({
                  ...prev,
                  travelReference: travelLinkInfo ? {
                    type: travelLinkInfo.type,
                    locationId: travelLinkInfo.type === 'location' ? travelLinkInfo.id : undefined,
                    accommodationId: travelLinkInfo.type === 'accommodation' ? travelLinkInfo.id : undefined,
                    routeId: travelLinkInfo.type === 'route' ? travelLinkInfo.id : undefined,
                    description: travelLinkInfo.name,
                  } : undefined,
                }));
              }}
            />
          )}

          {(linkError || formError || linksLoadError) && (
            <div className="mt-2 p-2 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded">
              <p className="text-sm text-red-600 dark:text-red-400">
                {linksLoadError ? `Error loading links: ${linksLoadError}` :
                 linkError ? `Error saving links: ${linkError}` : formError}
              </p>
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex gap-2 pt-2">
          <button
            type="submit"
            disabled={isSubmitting}
            className="px-3 py-1 bg-green-500 text-white text-sm rounded hover:bg-green-600 focus:outline-none focus:ring-1 focus:ring-green-500 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {linkSaving ? 'Saving...' : 'Save'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1 bg-gray-500 text-white text-sm rounded hover:bg-gray-600 focus:outline-none focus:ring-1 focus:ring-gray-500"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
