import type { Transaction, Preferences } from '../../types';
import { format } from 'date-fns';
import { downloadBlob } from '../utils';
import { PREFERENCES_VERSION } from '../defaults';
import { migrateV1ToV2, migratePreferencesV1ToV2 } from './migrations';

const STORAGE_KEYS = {
  TRANSACTIONS: 'budget_tracker_transactions',
  PREFERENCES: 'budget_tracker_preferences',
  EXCLUDED_IDS: 'budget_tracker_excluded_ids',
  EXCLUDED_REPEATED_EXPENSES: 'budget_tracker_excluded_repeated_expenses',
  MANUAL_OVERRIDES: 'budget_tracker_manual_overrides',
  DESCRIPTION_MAPPINGS: 'budget_tracker_description_mappings',
  VERSION: 'budget_tracker_version'
} as const;

const CURRENT_VERSION = PREFERENCES_VERSION;

export class StorageManager {
  /**
   * Load everything, migrating older stored data first.
   *
   * Migration is async because transaction IDs are SHA-256 hashes, and it has
   * to cover transactions, preferences and manual overrides together: changing
   * an ID invalidates every reference to it.
   */
  async loadAll(): Promise<{
    transactions: Transaction[];
    preferences: Preferences | null;
    manualOverrides: Map<string, string>;
    descriptionMappings: Map<string, string>;
  }> {
    const descriptionMappings = this.loadDescriptionMappings();

    if (this.getSchemaVersion() >= CURRENT_VERSION) {
      return {
        transactions: this.loadTransactions(),
        preferences: this.loadPreferences(),
        manualOverrides: this.loadManualOverrides(),
        descriptionMappings
      };
    }

    const migrated = await migrateV1ToV2(
      this.loadTransactions(),
      this.readRawPreferences(),
      this.loadManualOverrides()
    );

    // Persist the migrated shape so this only happens once
    try {
      if (migrated.transactions.length > 0) {
        this.saveTransactions(migrated.transactions);
      }
      if (migrated.preferences) {
        this.savePreferences(migrated.preferences);
      }
      this.saveManualOverrides(migrated.manualOverrides);
      this.setSchemaVersion(CURRENT_VERSION);
    } catch (error) {
      // A failed write leaves the old data intact; the migration is pure and
      // will simply run again on the next load.
      console.error('Error persisting migrated data:', error);
    }

    return { ...migrated, descriptionMappings };
  }

  private getSchemaVersion(): number {
    const raw = localStorage.getItem(STORAGE_KEYS.VERSION);
    // No marker means either a fresh install or pre-v2 data. Treat an empty
    // store as current so a first-time user does not run the migration.
    if (!raw) {
      return localStorage.getItem(STORAGE_KEYS.TRANSACTIONS) ||
        localStorage.getItem(STORAGE_KEYS.PREFERENCES)
        ? 1
        : CURRENT_VERSION;
    }
    const parsed = parseInt(raw, 10);
    return isNaN(parsed) ? 1 : parsed;
  }

  private setSchemaVersion(version: number): void {
    localStorage.setItem(STORAGE_KEYS.VERSION, String(version));
  }

  /** Preferences exactly as stored, without normalisation. */
  private readRawPreferences(): Record<string, unknown> | null {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.PREFERENCES);
      return data ? JSON.parse(data) : null;
    } catch (error) {
      console.error('Error reading preferences:', error);
      return null;
    }
  }

  /**
   * Save transactions to localStorage
   */
  saveTransactions(transactions: Transaction[]): void {
    try {
      const serialized = JSON.stringify(transactions);
      localStorage.setItem(STORAGE_KEYS.TRANSACTIONS, serialized);
    } catch (e) {
      if (this.isQuotaExceeded(e)) {
        throw new Error('Storage quota exceeded. Please clear old data or export to file.');
      }
      throw e;
    }
  }

  /**
   * Load transactions from localStorage
   */
  loadTransactions(): Transaction[] {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.TRANSACTIONS);
      if (!data) return [];

      return JSON.parse(data);
    } catch (error) {
      console.error('Error loading transactions:', error);
      return [];
    }
  }

  /**
   * Save preferences to localStorage
   */
  savePreferences(preferences: Preferences): void {
    try {
      const data: Preferences = {
        ...preferences,
        version: CURRENT_VERSION,
        lastModified: new Date().toISOString()
      };
      localStorage.setItem(STORAGE_KEYS.PREFERENCES, JSON.stringify(data));
    } catch (e) {
      if (this.isQuotaExceeded(e)) {
        throw new Error('Storage quota exceeded. Unable to save preferences.');
      }
      console.error('Error saving preferences:', e);
      throw new Error('Failed to save preferences. Please try again.');
    }
  }

  /**
   * Load preferences from localStorage
   */
  loadPreferences(): Preferences | null {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.PREFERENCES);
      if (!data) return null;

      return this.normalizePreferences(JSON.parse(data));
    } catch (error) {
      console.error('Error loading preferences:', error);
      return null;
    }
  }

  /**
   * Save excluded transaction IDs
   */
  saveExcludedIds(ids: Set<string>): void {
    try {
      localStorage.setItem(STORAGE_KEYS.EXCLUDED_IDS, JSON.stringify(Array.from(ids)));
    } catch (e) {
      console.error('Error saving excluded IDs:', e);
      if (this.isQuotaExceeded(e)) {
        throw new Error('Storage quota exceeded. Unable to save excluded IDs.');
      }
      throw new Error('Failed to save excluded IDs. Please try again.');
    }
  }

  /**
   * Load excluded transaction IDs
   */
  loadExcludedIds(): Set<string> {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.EXCLUDED_IDS);
      if (!data) return new Set();

      const parsed = JSON.parse(data);
      return new Set(parsed);
    } catch (error) {
      console.error('Error loading excluded IDs:', error);
      return new Set();
    }
  }

  /**
   * Save excluded repeated expense patterns
   */
  saveExcludedRepeatedExpenses(patterns: Set<string>): void {
    try {
      localStorage.setItem(STORAGE_KEYS.EXCLUDED_REPEATED_EXPENSES, JSON.stringify(Array.from(patterns)));
    } catch (e) {
      console.error('Error saving excluded repeated expenses:', e);
      if (this.isQuotaExceeded(e)) {
        throw new Error('Storage quota exceeded. Unable to save excluded repeated expenses.');
      }
      throw new Error('Failed to save excluded repeated expenses. Please try again.');
    }
  }

  /**
   * Load excluded repeated expense patterns
   */
  loadExcludedRepeatedExpenses(): Set<string> {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.EXCLUDED_REPEATED_EXPENSES);
      if (!data) return new Set();

      const parsed = JSON.parse(data);
      return new Set(parsed);
    } catch (error) {
      console.error('Error loading excluded repeated expenses:', error);
      return new Set();
    }
  }

  /**
   * Save manual category overrides
   */
  saveManualOverrides(overrides: Map<string, string>): void {
    try {
      const obj = Object.fromEntries(overrides);
      localStorage.setItem(STORAGE_KEYS.MANUAL_OVERRIDES, JSON.stringify(obj));
    } catch (e) {
      console.error('Error saving manual overrides:', e);
      if (this.isQuotaExceeded(e)) {
        throw new Error('Storage quota exceeded. Unable to save manual overrides.');
      }
      throw new Error('Failed to save manual overrides. Please try again.');
    }
  }

  /**
   * Load manual category overrides
   */
  loadManualOverrides(): Map<string, string> {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.MANUAL_OVERRIDES);
      if (!data) return new Map();

      const parsed = JSON.parse(data);
      return new Map(Object.entries(parsed));
    } catch (error) {
      console.error('Error loading manual overrides:', error);
      return new Map();
    }
  }

  /**
   * Save description mappings
   */
  saveDescriptionMappings(mappings: Map<string, string>): void {
    try {
      const obj = Object.fromEntries(mappings);
      localStorage.setItem(STORAGE_KEYS.DESCRIPTION_MAPPINGS, JSON.stringify(obj));
    } catch (e) {
      console.error('Error saving description mappings:', e);
      if (this.isQuotaExceeded(e)) {
        throw new Error('Storage quota exceeded. Unable to save description mappings.');
      }
      throw new Error('Failed to save description mappings. Please try again.');
    }
  }

  /**
   * Load description mappings
   */
  loadDescriptionMappings(): Map<string, string> {
    try {
      const data = localStorage.getItem(STORAGE_KEYS.DESCRIPTION_MAPPINGS);
      if (!data) return new Map();

      const parsed = JSON.parse(data);
      return new Map(Object.entries(parsed));
    } catch (error) {
      console.error('Error loading description mappings:', error);
      return new Map();
    }
  }

  /**
   * Export preferences as JSON blob
   */
  exportPreferences(preferences: Preferences): void {
    const json = JSON.stringify(preferences, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const filename = `budget_preferences_${format(new Date(), 'yyyy-MM-dd')}.json`;
    downloadBlob(blob, filename);
  }

  /**
   * Export all data (transactions + preferences + state) as JSON blob
   */
  exportAllData(
    transactions: Transaction[],
    preferences: Preferences,
    excludedIds: Set<string>,
    excludedRepeatedExpenses: Set<string>,
    manualOverrides: Map<string, string>,
    descriptionMappings: Map<string, string>
  ): void {
    const data = {
      transactions,
      preferences,
      excludedIds: Array.from(excludedIds),
      excludedRepeatedExpenses: Array.from(excludedRepeatedExpenses),
      manualOverrides: Object.fromEntries(manualOverrides),
      descriptionMappings: Object.fromEntries(descriptionMappings),
      exportedAt: new Date().toISOString(),
      version: CURRENT_VERSION
    };

    const json = JSON.stringify(data, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const filename = `budget_tracker_data_${format(new Date(), 'yyyy-MM-dd')}.json`;
    downloadBlob(blob, filename);
  }

  /**
   * Import preferences from file
   */
  async importPreferences(file: File): Promise<Preferences> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const data = JSON.parse(e.target?.result as string);

          // Validate structure
          if (!this.isValidPreferences(data)) {
            reject(new Error('Invalid preferences file structure'));
            return;
          }

          resolve(this.normalizePreferences(data));
        } catch (err) {
          reject(new Error(`Error parsing preferences file: ${err}`));
        }
      };
      reader.onerror = () => reject(new Error('Error reading file'));
      reader.readAsText(file);
    });
  }

  /**
   * Import all data (transactions + preferences + state) from file
   */
  async importAllData(file: File): Promise<{
    transactions: Transaction[];
    preferences: Preferences;
    excludedIds: Set<string>;
    excludedRepeatedExpenses: Set<string>;
    manualOverrides: Map<string, string>;
    descriptionMappings: Map<string, string>;
  }> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const data = JSON.parse(e.target?.result as string);

          // Validate that this is a full data export
          if (!data.transactions || !data.preferences) {
            reject(new Error('Invalid data file: missing transactions or preferences'));
            return;
          }

          // Validate preferences structure
          if (!this.isValidPreferences(data.preferences)) {
            reject(new Error('Invalid preferences structure in data file'));
            return;
          }

          // Convert arrays and objects back to Sets and Maps
          const excludedRepeatedExpenses = new Set<string>(data.excludedRepeatedExpenses || []);
          const descriptionMappings = new Map<string, string>(
            data.descriptionMappings ? Object.entries(data.descriptionMappings) : []
          );
          let manualOverrides = new Map<string, string>(
            data.manualOverrides ? Object.entries(data.manualOverrides) : []
          );

          // An export written before v2 carries the old date shape and IDs, so
          // run it through the same migration as stored data.
          let transactions: Transaction[] = data.transactions;
          let preferences: Preferences;

          if (data.version === CURRENT_VERSION) {
            transactions = data.transactions;
            preferences = this.normalizePreferences(data.preferences);
          } else {
            const migrated = await migrateV1ToV2(
              data.transactions,
              data.preferences,
              manualOverrides
            );
            transactions = migrated.transactions;
            manualOverrides = migrated.manualOverrides;
            preferences = this.normalizePreferences(
              migrated.preferences as unknown as Record<string, unknown>
            );
          }

          resolve({
            transactions,
            preferences,
            excludedIds: new Set<string>(preferences.excludedTransactionIds),
            excludedRepeatedExpenses,
            manualOverrides,
            descriptionMappings
          });
        } catch (err) {
          reject(new Error(`Error parsing data file: ${err}`));
        }
      };
      reader.onerror = () => reject(new Error('Error reading file'));
      reader.readAsText(file);
    });
  }

  /**
   * Clear only transaction data from localStorage
   * Note: Exclusion signatures are now stored in preferences, so they persist across transaction clearing
   */
  clearTransactions(): void {
    localStorage.removeItem(STORAGE_KEYS.TRANSACTIONS);
    localStorage.removeItem(STORAGE_KEYS.MANUAL_OVERRIDES);
    // Note: EXCLUDED_IDS and EXCLUDED_REPEATED_EXPENSES are now stored in preferences
    // We keep the old keys for backwards compatibility but don't clear them here
  }

  /**
   * Clear all data from localStorage
   */
  clearAll(): void {
    Object.values(STORAGE_KEYS).forEach(key => {
      localStorage.removeItem(key);
    });
  }

  /**
   * Get storage usage information
   */
  getStorageInfo(): { used: number; available: number; percentUsed: number } {
    let used = 0;

    Object.values(STORAGE_KEYS).forEach(key => {
      const item = localStorage.getItem(key);
      if (item) {
        used += item.length * 2; // UTF-16 = 2 bytes per char
      }
    });

    const available = 5 * 1024 * 1024; // ~5MB typical limit

    return {
      used,
      available,
      percentUsed: (used / available) * 100
    };
  }

  /**
   * Check if error is quota exceeded
   */
  private isQuotaExceeded(e: unknown): boolean {
    return e instanceof DOMException && (
      e.code === 22 ||
      e.code === 1014 ||
      e.name === 'QuotaExceededError' ||
      e.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    );
  }

  /**
   * Fill in fields added after a preferences file was written, and translate
   * pre-v2 preferences. Without the accompanying transactions there is nothing
   * to map old exclusion signatures onto, so those are dropped — this path is
   * only for standalone preference files, which carry no transactions anyway.
   */
  private normalizePreferences(parsed: Record<string, unknown>): Preferences {
    const preferences = parsed.version === CURRENT_VERSION
      ? (parsed as unknown as Preferences)
      : migratePreferencesV1ToV2(parsed, new Map());

    // Ensure new fields exist with default values (for backwards compatibility)
    if (!preferences.excludedTransactionIds) {
      preferences.excludedTransactionIds = [];
    }
    // The categorization engine iterates `patterns` unconditionally, so a
    // category saved before patterns existed would throw on every transaction.
    preferences.categories = (preferences.categories || []).map(category => ({
      ...category,
      patterns: category.patterns || []
    }));
    if (!preferences.excludedRepeatedExpensePatterns) {
      preferences.excludedRepeatedExpensePatterns = [];
    }
    if (!preferences.timeWindowFilter) {
      preferences.timeWindowFilter = {
        enabled: false,
        startDate: null,
        endDate: null
      };
    }

    return preferences;
  }

  /**
   * Validate preferences structure
   */
  private isValidPreferences(data: unknown): boolean {
    if (!data || typeof data !== 'object') return false;
    const { categories, rules } = data as { categories?: unknown; rules?: unknown };

    return (
      Array.isArray(categories) &&
      Array.isArray(rules) &&
      categories.every(c => c && c.id && c.name && c.color) &&
      rules.every(r => r && r.id && r.categoryId && r.pattern !== undefined)
      // excludedTransactionIds, excludedRepeatedExpensePatterns and per-category
      // `patterns` are optional here; normalizePreferences fills them in
    );
  }
}
