import fs from 'fs';
import { APIAccountEntity } from '@actual-app/core/src/server/api-models';
import { APICategoryEntity, APICategoryGroupEntity } from '../types';

/**
 * One side of a transfer rule as written in transfer-rules.json.
 *
 * `pattern` is a case-insensitive regular expression tested against the transaction's
 * imported payee and notes joined by a space, so the same rule works whether a bank
 * sync puts the bank's wording in the imported payee (Plaid) or in the notes (SimpleFIN).
 *
 * On the outflow side a named group `to` captures a code naming the destination
 * account; on the inflow side a named group `from` captures a code naming the source.
 * Codes are looked up in the rule's `codes` map.
 */
export interface TransferRuleSideConfig {
  accounts?: string[];
  pattern?: string;
}

export interface TransferRuleConfig {
  name: string;
  outflow: TransferRuleSideConfig;
  inflow: TransferRuleSideConfig;
  /** Maps a captured `to` / `from` code to an Actual account name. */
  codes?: Record<string, string>;
  /** Largest gap in days between the two sides (default 3). */
  maxDays?: number;
  /**
   * Category to put on the on-budget side when the other side is off budget,
   * keyed by the off-budget account's name (for example loan payments).
   */
  categoryByAccount?: Record<string, string>;
}

export interface TransferRulesFile {
  rules: TransferRuleConfig[];
}

export interface TransferRuleSide {
  accountIds: Set<string> | null;
  pattern: RegExp | null;
}

export interface TransferRule {
  name: string;
  outflow: TransferRuleSide;
  inflow: TransferRuleSide;
  codes: Map<string, string>;
  maxDays: number;
  categoryByAccount: Map<string, string>;
}

function normalizeCode(code: string): string {
  // "005", "05" and "5" all mean the same account suffix; "0002" and "2" too.
  const trimmed = code.trim();
  return /^\d+$/.test(trimmed) ? String(Number(trimmed)) : trimmed.toUpperCase();
}

export function lookupCode(
  codes: Map<string, string>,
  code: string | undefined,
): string | undefined {
  if (code === undefined) return undefined;
  return codes.get(normalizeCode(code));
}

function resolveAccounts(
  names: string[] | undefined,
  accountsByName: Map<string, APIAccountEntity>,
  where: string,
): Set<string> | null {
  if (!names || names.length === 0) return null;
  return new Set(names.map((name) => {
    const account = accountsByName.get(name);
    if (!account) throw new Error(`${where}: no account named "${name}"`);
    return account.id;
  }));
}

function compilePattern(pattern: string | undefined, where: string): RegExp | null {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch (error) {
    throw new Error(`${where}: invalid pattern ${JSON.stringify(pattern)}: ${(error as Error).message}`);
  }
}

/**
 * Turns the JSON rules into rules that use ids. Fails loudly on a name that doesn't
 * exist in the budget, so a renamed account stops the linker instead of quietly
 * linking nothing (or the wrong thing).
 */
export function resolveTransferRules(
  file: TransferRulesFile,
  accounts: APIAccountEntity[],
  categories: (APICategoryEntity | APICategoryGroupEntity)[],
): TransferRule[] {
  if (!file || !Array.isArray(file.rules)) {
    throw new Error('Transfer rules file must contain a "rules" array');
  }
  const accountsByName = new Map(accounts.filter((a) => !a.closed).map((a) => [a.name, a]));
  const categoriesByName = new Map(
    categories
      .filter((c): c is APICategoryEntity => 'group_id' in c || !('categories' in c))
      .map((c) => [c.name, c]),
  );

  return file.rules.map((rule, index) => {
    const where = `Transfer rule ${index + 1} (${rule.name ?? 'unnamed'})`;
    if (!rule.name) throw new Error(`${where}: missing name`);
    if (!rule.outflow || !rule.inflow) throw new Error(`${where}: needs outflow and inflow`);

    const codes = new Map<string, string>();
    Object.entries(rule.codes ?? {}).forEach(([code, accountName]) => {
      const account = accountsByName.get(accountName);
      if (!account) throw new Error(`${where}: code ${code} names unknown account "${accountName}"`);
      codes.set(normalizeCode(code), account.id);
    });

    const categoryByAccount = new Map<string, string>();
    Object.entries(rule.categoryByAccount ?? {}).forEach(([accountName, categoryName]) => {
      const account = accountsByName.get(accountName);
      if (!account) throw new Error(`${where}: categoryByAccount names unknown account "${accountName}"`);
      const category = categoriesByName.get(categoryName);
      if (!category) throw new Error(`${where}: unknown category "${categoryName}"`);
      categoryByAccount.set(account.id, category.id);
    });

    const outflowPattern = compilePattern(rule.outflow.pattern, `${where} outflow`);
    const inflowPattern = compilePattern(rule.inflow.pattern, `${where} inflow`);
    if (!outflowPattern) throw new Error(`${where}: outflow needs a pattern`);

    const maxDays = rule.maxDays ?? 3;
    if (!Number.isInteger(maxDays) || maxDays < 0 || maxDays > 14) {
      throw new Error(`${where}: maxDays must be a whole number from 0 to 14`);
    }

    return {
      name: rule.name,
      outflow: {
        accountIds: resolveAccounts(rule.outflow.accounts, accountsByName, `${where} outflow`),
        pattern: outflowPattern,
      },
      inflow: {
        accountIds: resolveAccounts(rule.inflow.accounts, accountsByName, `${where} inflow`),
        pattern: inflowPattern,
      },
      codes,
      maxDays,
      categoryByAccount,
    };
  });
}

export function loadTransferRulesFile(path: string): TransferRulesFile {
  const raw = fs.readFileSync(path, 'utf8');
  return JSON.parse(raw) as TransferRulesFile;
}
