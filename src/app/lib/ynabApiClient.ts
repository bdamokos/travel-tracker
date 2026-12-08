import * as ynab from 'ynab';
import { YnabBudget, YnabCategory, YnabApiTransaction, YnabApiError } from '@/app/types';

const YNAB_API_BASE_URL = 'https://api.ynab.com/v1';

function buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
  const url = new URL(path.replace(/^\//, ''), `${YNAB_API_BASE_URL}/`);
  if (query) {
    Object.entries(query).forEach(([key, value]) => {
      if (value === undefined || value === '') return;
      url.searchParams.set(key, String(value));
    });
  }
  return url.toString();
}

function getSubtransactionKey(sub: { id?: string; transaction_id?: string; amount?: number; category_id?: string | null }, index: number): string {
  return sub.id || `${sub.transaction_id || 'unknown'}-${index}-${sub.amount ?? 'amount'}-${sub.category_id || 'category'}`;
}

// Category endpoints can return the same split parent more than once, each with only some of its
// subtransactions; merge the arrays before flattening or split siblings get dropped as duplicates.
function mergeDuplicateTransaction(existing: YnabApiTransaction, incoming: YnabApiTransaction): YnabApiTransaction {
  const existingSubtransactions = existing.subtransactions || [];
  const incomingSubtransactions = incoming.subtransactions || [];

  if (existingSubtransactions.length === 0 && incomingSubtransactions.length === 0) {
    return incoming;
  }

  const mergedSubtransactions = new Map<string, NonNullable<YnabApiTransaction['subtransactions']>[number]>();

  existingSubtransactions.forEach((sub, index) => {
    mergedSubtransactions.set(getSubtransactionKey(sub, index), sub);
  });

  incomingSubtransactions.forEach((sub, index) => {
    mergedSubtransactions.set(getSubtransactionKey(sub, existingSubtransactions.length + index), sub);
  });

  return {
    ...existing,
    ...incoming,
    subtransactions: Array.from(mergedSubtransactions.values())
  };
}

function deduplicateTransactionsById(transactions: YnabApiTransaction[]): YnabApiTransaction[] {
  const uniqueTransactions = new Map<string, YnabApiTransaction>();

  transactions.forEach(txn => {
    const existing = uniqueTransactions.get(txn.id);
    uniqueTransactions.set(txn.id, existing ? mergeDuplicateTransaction(existing, txn) : txn);
  });

  return Array.from(uniqueTransactions.values());
}

function buildSubtransactionImportId(parentImportId: string | undefined, subId: string | undefined, index: number): string | undefined {
  if (!parentImportId) return undefined;
  return `${parentImportId}:split:${subId || index}`;
}

// YNAB API client wrapper with error handling and delta sync support
export class YnabApiClient {
  private api: ynab.API;

  constructor(accessToken: string) {
    this.api = new ynab.API(accessToken);
  }

  private logApiCall(method: string, path: string, query?: Record<string, string | number | undefined>) {
    console.log(`[YNAB API] ${method} ${buildUrl(path, query)}`);
  }

  /**
   * Validate API key and get available budgets
   */
  async getBudgets(): Promise<YnabBudget[]> {
    try {
      this.logApiCall('GET', '/budgets');
      const response = await this.api.budgets.getBudgets();
      return response.data.budgets.map(budget => ({
        id: budget.id,
        name: budget.name,
        last_modified_on: budget.last_modified_on || '',
        first_month: budget.first_month || '',
        last_month: budget.last_month || '',
        currency_format: {
          iso_code: budget.currency_format?.iso_code || 'USD',
          example_format: budget.currency_format?.example_format || '$123.45',
          decimal_digits: budget.currency_format?.decimal_digits || 2,
          decimal_separator: budget.currency_format?.decimal_separator || '.',
          symbol_first: budget.currency_format?.symbol_first || true,
          group_separator: budget.currency_format?.group_separator || ',',
          currency_symbol: budget.currency_format?.currency_symbol || '$',
          display_symbol: budget.currency_format?.display_symbol || true,
        }
      }));
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get categories for a budget with delta sync support
   */
  async getCategories(budgetId: string, serverKnowledge?: number): Promise<{
    categories: YnabCategory[];
    serverKnowledge: number;
  }> {
    try {
      this.logApiCall('GET', `/budgets/${budgetId}/categories`, {
        last_knowledge_of_server: serverKnowledge
      });
      const response = await this.api.categories.getCategories(
        budgetId,
        serverKnowledge
      );
      
      const categories = response.data.category_groups
        .flatMap(group => 
          group.categories.map(category => ({
            id: category.id,
            category_group_id: category.category_group_id,
            category_group_name: group.name,
            name: category.name,
            hidden: category.hidden,
            original_category_group_id: category.original_category_group_id || undefined,
            note: category.note || undefined,
            budgeted: category.budgeted,
            activity: category.activity,
            balance: category.balance,
            goal_type: category.goal_type || undefined,
            goal_day: category.goal_day || undefined,
            goal_cadence: category.goal_cadence || undefined,
            goal_creation_month: category.goal_creation_month || undefined,
            goal_target: category.goal_target || undefined,
            goal_target_month: category.goal_target_month || undefined,
            goal_percentage_complete: category.goal_percentage_complete || undefined,
            goal_months_to_budget: category.goal_months_to_budget || undefined,
            goal_under_funded: category.goal_under_funded || undefined,
            goal_overall_funded: category.goal_overall_funded || undefined,
            goal_overall_left: category.goal_overall_left || undefined,
            deleted: category.deleted
          }))
        )
        .filter(category => !category.deleted && !category.hidden);

      return {
        categories,
        serverKnowledge: response.data.server_knowledge
      };
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get transactions for specific categories using efficient category-specific API calls
   * Uses /budgets/{budget_id}/categories/{category_id}/transactions endpoints
   */
  async getTransactionsByCategories(
    budgetId: string, 
    categoryIds: string[],
    sinceDate?: string,
    serverKnowledge?: number
  ): Promise<{
    transactions: YnabApiTransaction[];
    serverKnowledge: number;
  }> {
    try {
      if (categoryIds.length === 0) {
        return { transactions: [], serverKnowledge: serverKnowledge || 0 };
      }

      // Use category-specific endpoints with delta sync support
      // GET /budgets/{budget_id}/categories/{category_id}/transactions
      const categoryPromises = categoryIds.map(async (categoryId) => {
        try {
          this.logApiCall('GET', `/budgets/${budgetId}/categories/${categoryId}/transactions`, {
            since_date: sinceDate,
            last_knowledge_of_server: serverKnowledge
          });
          const response = await this.api.transactions.getTransactionsByCategory(
            budgetId,
            categoryId,
            sinceDate,
            undefined, // type filter
            serverKnowledge
          );
          
          return {
            transactions: response.data.transactions
              .filter(txn => !txn.deleted)
              .map(txn => {
                const subtransactions = 'subtransactions' in txn
                  ? (txn as { subtransactions?: ynab.SubTransaction[] }).subtransactions
                  : undefined;

                return {
                id: txn.id,
                date: txn.date,
                amount: txn.amount,
                memo: txn.memo || undefined,
                cleared: txn.cleared,
                approved: txn.approved,
                flag_color: txn.flag_color || undefined,
                flag_name: txn.flag_name || undefined,
                account_id: txn.account_id,
                account_name: txn.account_name || 'Unknown Account',
                payee_id: txn.payee_id || undefined,
                payee_name: txn.payee_name || undefined,
                category_id: txn.category_id || undefined,
                category_name: txn.category_name || undefined,
                transfer_account_id: txn.transfer_account_id || undefined,
                transfer_transaction_id: txn.transfer_transaction_id || undefined,
                matched_transaction_id: txn.matched_transaction_id || undefined,
                import_id: txn.import_id || undefined,
                import_payee_name: txn.import_payee_name || undefined,
                import_payee_name_original: txn.import_payee_name_original || undefined,
                debt_transaction_type: txn.debt_transaction_type || undefined,
                  deleted: txn.deleted,
                  subtransactions: subtransactions
                    ?.filter(sub => !sub.deleted)
                    ?.map((sub, index) => ({
                      id: sub.id,
                      transaction_id: sub.transaction_id,
                      amount: sub.amount,
                      memo: sub.memo ?? undefined,
                      payee_id: sub.payee_id ?? undefined,
                      payee_name: sub.payee_name ?? undefined,
                      category_id: sub.category_id ?? undefined,
                      category_name: sub.category_name ?? undefined,
                      transfer_account_id: sub.transfer_account_id ?? undefined,
                      transfer_transaction_id: sub.transfer_transaction_id ?? undefined,
                      deleted: sub.deleted,
                      parent_transaction_id: txn.id,
                      subtransaction_index: index
                    }))
                };
              }),
            serverKnowledge: response.data.server_knowledge
          };
        } catch (categoryError) {
          // Log error but don't fail entire operation for one category
          console.warn('Failed to fetch transactions for category %s:', categoryId, this.handleError(categoryError));
          return { transactions: [], serverKnowledge: serverKnowledge || 0 };
        }
      });

      // Execute all category requests in parallel for better performance
      const categoryResults = await Promise.all(categoryPromises);
      
      // Flatten and deduplicate transactions (in case of overlaps)
      const allTransactions = categoryResults.flatMap(result => result.transactions);
      const uniqueTransactions = deduplicateTransactionsById(allTransactions);

      // Use the highest server knowledge from all category responses
      const maxServerKnowledge = Math.max(
        ...categoryResults.map(result => result.serverKnowledge || 0),
        serverKnowledge || 0
      );

      return {
        transactions: uniqueTransactions,
        serverKnowledge: maxServerKnowledge
      };
    } catch (error) {
      throw this.handleError(error);
    }
  }

  /**
   * Get transactions filtered by category IDs with delta sync support
   * Updated to use efficient category-specific endpoints
   */
  async getTransactions(
    budgetId: string, 
    categoryIds: string[],
    sinceDate?: string,
    serverKnowledge?: number
  ): Promise<{
    transactions: YnabApiTransaction[];
    serverKnowledge: number;
  }> {
    // Use the efficient category-specific implementation
    return this.getTransactionsByCategories(budgetId, categoryIds, sinceDate, serverKnowledge);
  }

  /**
   * Convert YNAB milliunits to currency amount
   */
  static convertMilliUnitsToCurrency(milliunits: number): number {
    return milliunits / 1000;
  }

  /**
   * Handle and normalize YNAB API errors
   */
  private handleError(error: unknown): YnabApiError {
    // YNAB SDK errors have the structure: { error: { id, name, detail } }
    if (error && typeof error === 'object' && 'error' in error) {
      const ynabError = error as { error: { id?: string; name?: string; detail?: string } };
      return {
        id: ynabError.error.id || '500',
        name: ynabError.error.name || 'api_error',
        detail: ynabError.error.detail || 'An unknown error occurred'
      };
    }
    
    // Handle generic JavaScript errors
    if (error instanceof Error) {
      return {
        id: '500',
        name: 'unknown_error',
        detail: error.message
      };
    }
    
    return {
      id: '500',
      name: 'unknown_error',
      detail: 'An unknown error occurred'
    };
  }

  /**
   * Validate API key by attempting to fetch budgets
   */
  async validateApiKey(): Promise<boolean> {
    try {
      await this.getBudgets();
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Utility functions for working with YNAB data
 */
export const ynabUtils = {
  /**
   * Convert YNAB date format to Date object
   */
  parseDate: (dateString: string): Date => {
    return new Date(dateString);
  },

  /**
   * Format Date object to YNAB date string (ISO 8601)
   */
  formatDate: (date: Date): string => {
    return date.toISOString().split('T')[0];
  },

  /**
   * Convert milliunits to display currency
   */
  milliunitsToAmount: (milliunits: number): number => {
    return YnabApiClient.convertMilliUnitsToCurrency(milliunits);
  },

  /**
   * Flatten YNAB API transactions so each split sub-transaction is represented individually.
   * Parent-level metadata (payee, memo, account) is preserved for sub-transactions when missing.
   */
  flattenTransactions: (transactions: YnabApiTransaction[]): YnabApiTransaction[] => {
    return transactions.flatMap(txn => {
      if (txn.subtransactions && txn.subtransactions.length > 0) {
        return txn.subtransactions
          .filter(sub => !sub.deleted)
          .map((sub, index) => ({
            ...txn,
            id: sub.id || `${txn.id}-sub-${index}`,
            amount: sub.amount,
            memo: sub.memo ?? txn.memo,
            payee_id: sub.payee_id ?? txn.payee_id,
            payee_name: sub.payee_name ?? txn.payee_name,
            category_id: sub.category_id ?? undefined,
            category_name: sub.category_name ?? undefined,
            transfer_account_id: sub.transfer_account_id ?? undefined,
            transfer_transaction_id: sub.transfer_transaction_id ?? undefined,
            import_id: buildSubtransactionImportId(txn.import_id, sub.id, index),
            parent_transaction_id: txn.id,
            subtransaction_index: index,
            subtransactions: undefined
          }));
      }

      return [txn];
    });
  },

  /**
   * Generate a simple hash for transaction deduplication
   */
  generateTransactionHash: (transaction: YnabApiTransaction): string => {
    const hashInput = `${transaction.date}-${transaction.amount}-${transaction.payee_name || 'no-payee'}-${transaction.memo || 'no-memo'}-${transaction.category_id || 'no-category'}-${transaction.parent_transaction_id || 'parent-none'}-${transaction.subtransaction_index ?? 'root'}`;
    // Simple hash function - could be replaced with crypto.createHash if needed
    let hash = 0;
    for (let i = 0; i < hashInput.length; i++) {
      const char = hashInput.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash).toString(36);
  },

  deduplicateTransactionsById
};
