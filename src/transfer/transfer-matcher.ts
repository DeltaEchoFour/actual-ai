import { APIAccountEntity } from '@actual-app/core/src/server/api-models';
import { TransactionEntity } from '@actual-app/core/src/types/models';
import { lookupCode, TransferRule } from './transfer-rules';

export interface TransferMatch {
  rule: string;
  outflow: TransactionEntity;
  inflow: TransactionEntity;
  /** Category to set on the outflow (on-budget side paying an off-budget account), or null. */
  outflowCategoryId: string | null;
  /** Category for the inflow (on-budget side receiving from an off-budget account), or null. */
  inflowCategoryId: string | null;
}

export interface TransferSkip {
  rule: string;
  outflow: TransactionEntity;
  reason: string;
}

export interface TransferMatchResult {
  matches: TransferMatch[];
  skipped: TransferSkip[];
}

export function bankText(transaction: TransactionEntity): string {
  const importedPayee = (transaction as TransactionEntity & { imported_payee?: string | null })
    .imported_payee ?? '';
  return `${importedPayee} ${transaction.notes ?? ''}`.replace(/\s+/g, ' ').trim();
}

function daysBetween(a: string, b: string): number {
  const ms = Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`));
  return Math.round(ms / 86_400_000);
}

function isLinkable(transaction: TransactionEntity): boolean {
  return !transaction.transfer_id
    && !transaction.is_parent
    && !transaction.is_child
    && !transaction.tombstone
    && !transaction.reconciled
    && !!transaction.account;
}

function interchangeable(a: TransactionEntity, b: TransactionEntity): boolean {
  // Two candidates that can't be told apart (same account, day and amount) may be
  // paired in either order without changing anything a person would see.
  return a.account === b.account && a.date === b.date && a.amount === b.amount;
}

/**
 * Finds transfer pairs among unlinked transactions using the rules. A pair is only
 * proposed when the outflow's best partner is unambiguous: the closest inflow by date
 * on the destination account, with the exact opposite amount, within the rule's
 * window, whose own wording (and `from` code, if any) points back at the outflow.
 */
export function findTransferMatches(
  transactions: TransactionEntity[],
  accounts: APIAccountEntity[],
  rules: TransferRule[],
): TransferMatchResult {
  const offBudget = new Set(accounts.filter((a) => a.offbudget).map((a) => a.id));
  const open = new Set(accounts.filter((a) => !a.closed).map((a) => a.id));
  const linkable = transactions.filter((t) => isLinkable(t) && open.has(t.account));
  const claimed = new Set<string>();
  const matches: TransferMatch[] = [];
  const skipped: TransferSkip[] = [];

  rules.forEach((rule) => {
    const outflows = linkable
      .filter((t) => t.amount < 0)
      .filter((t) => !claimed.has(t.id))
      .filter((t) => !rule.outflow.accountIds || rule.outflow.accountIds.has(t.account))
      .filter((t) => rule.outflow.pattern!.test(bankText(t)))
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

    outflows.forEach((outflow) => {
      if (claimed.has(outflow.id)) return;
      const outMatch = rule.outflow.pattern!.exec(bankText(outflow));
      const toCode = outMatch?.groups?.to;
      let destinationIds: Set<string> | null = rule.inflow.accountIds;
      if (toCode !== undefined) {
        const destination = lookupCode(rule.codes, toCode);
        if (!destination) {
          skipped.push({ rule: rule.name, outflow, reason: `no account for destination code "${toCode}"` });
          return;
        }
        destinationIds = new Set([destination]);
      }

      const candidates = linkable
        .filter((t) => t.amount === -outflow.amount)
        .filter((t) => !claimed.has(t.id))
        .filter((t) => t.account !== outflow.account)
        .filter((t) => !destinationIds || destinationIds.has(t.account))
        .filter((t) => daysBetween(t.date, outflow.date) <= rule.maxDays)
        .filter((t) => {
          if (!rule.inflow.pattern) return true;
          const inMatch = rule.inflow.pattern.exec(bankText(t));
          if (!inMatch) return false;
          const fromCode = inMatch.groups?.from;
          if (fromCode === undefined) return true;
          return lookupCode(rule.codes, fromCode) === outflow.account;
        })
        .sort((a, b) => daysBetween(a.date, outflow.date) - daysBetween(b.date, outflow.date)
          || a.id.localeCompare(b.id));

      if (candidates.length === 0) {
        skipped.push({ rule: rule.name, outflow, reason: 'no matching inflow yet' });
        return;
      }

      const best = candidates[0];
      const bestGap = daysBetween(best.date, outflow.date);
      const tied = candidates.filter((c) => daysBetween(c.date, outflow.date) === bestGap);
      if (tied.some((c) => !interchangeable(c, best))) {
        skipped.push({
          rule: rule.name,
          outflow,
          reason: `${tied.length} equally likely inflows in different accounts or on different days`,
        });
        return;
      }

      // The inflow must not be a better fit for a different, distinguishable outflow.
      const rivals = outflows.filter((o) => o.id !== outflow.id
        && !claimed.has(o.id)
        && o.amount === outflow.amount
        && daysBetween(o.date, best.date) < bestGap
        && !interchangeable(o, outflow));
      if (rivals.length > 0) {
        skipped.push({ rule: rule.name, outflow, reason: 'a closer outflow competes for the same inflow' });
        return;
      }

      claimed.add(outflow.id);
      claimed.add(best.id);
      const outflowOff = offBudget.has(outflow.account);
      const inflowOff = offBudget.has(best.account);
      matches.push({
        rule: rule.name,
        outflow,
        inflow: best,
        outflowCategoryId: !outflowOff && inflowOff
          ? rule.categoryByAccount.get(best.account) ?? null
          : null,
        inflowCategoryId: outflowOff && !inflowOff
          ? rule.categoryByAccount.get(outflow.account) ?? null
          : null,
      });
    });
  });

  return { matches, skipped };
}

/**
 * Ids of unlinked transactions whose bank wording matches a transfer rule, on the
 * side the rule describes. These are transfers between your own accounts, linked or
 * not yet linked, so they must never be sent to the model as spending or income.
 * An inflow side without a pattern marks nothing, since it would match every
 * deposit in that account.
 */
export function findTransferLikeIds(
  transactions: TransactionEntity[],
  rules: TransferRule[],
): Set<string> {
  const ids = new Set<string>();
  transactions
    .filter((t) => !t.transfer_id && !t.tombstone && !!t.account)
    .forEach((t) => {
      const text = bankText(t);
      const hit = rules.some((rule) => {
        const sides = t.amount < 0 ? [rule.outflow] : [rule.inflow];
        return sides.some((side) => !!side.pattern
          && (!side.accountIds || side.accountIds.has(t.account))
          && side.pattern.test(text));
      });
      if (hit) ids.add(t.id);
    });
  return ids;
}
