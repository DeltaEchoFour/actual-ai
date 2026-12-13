import { ActualApiServiceI } from '../types';
import { formatError } from '../utils/error-utils';
import { findTransferLikeIds, findTransferMatches, TransferMatch } from './transfer-matcher';
import { resolveTransferRules, TransferRulesFile } from './transfer-rules';

export interface TransferLinkerOptions {
  /** Only transactions dated within this many days are considered. */
  lookbackDays: number;
  /** Stop after this many links in one run. */
  maxLinksPerRun: number;
  /** When true, report what would be linked and change nothing. */
  preview: boolean;
  /** Today, YYYY-MM-DD; injectable for tests. */
  today?: string;
}

export interface TransferLinkerReport {
  linked: TransferMatch[];
  wouldLink: TransferMatch[];
  failed: { match: TransferMatch; error: string }[];
  skipped: number;
  /** Unlinked transactions that look like transfers; the classifier leaves them alone. */
  transferLikeIds: string[];
}

function isoDaysAgo(today: string, days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function describe(match: TransferMatch, accountNames: Map<string, string>): string {
  const amount = (Math.abs(match.outflow.amount) / 100).toFixed(2);
  const from = accountNames.get(match.outflow.account) ?? match.outflow.account;
  const to = accountNames.get(match.inflow.account) ?? match.inflow.account;
  return `[${match.rule}] ${match.outflow.date} $${amount} ${from} -> ${to} (${match.inflow.date})`;
}

export default class TransferLinker {
  private readonly actualApiService: ActualApiServiceI;

  private readonly rulesFile: TransferRulesFile;

  private readonly options: TransferLinkerOptions;

  constructor(
    actualApiService: ActualApiServiceI,
    rulesFile: TransferRulesFile,
    options: TransferLinkerOptions,
  ) {
    this.actualApiService = actualApiService;
    this.rulesFile = rulesFile;
    this.options = options;
  }

  public async run(): Promise<TransferLinkerReport> {
    const [accounts, categories, payees, transactions] = await Promise.all([
      this.actualApiService.getAccounts(),
      this.actualApiService.getCategories(),
      this.actualApiService.getPayees(),
      this.actualApiService.getTransactions(),
    ]);
    const rules = resolveTransferRules(this.rulesFile, accounts, categories);
    const today = this.options.today ?? new Date().toISOString().slice(0, 10);
    const since = isoDaysAgo(today, this.options.lookbackDays);
    // Inflows can be a few days older than the oldest outflow we look at, so widen by
    // the longest rule window when collecting candidates.
    const widest = Math.max(0, ...rules.map((r) => r.maxDays));
    const candidateSince = isoDaysAgo(since, widest);
    const recent = transactions.filter((t) => t.date >= candidateSince);

    const { matches: allMatches, skipped } = findTransferMatches(recent, accounts, rules);
    const matches = allMatches.filter((m) => m.outflow.date >= since);
    const accountNames = new Map(accounts.map((a) => [a.id, a.name]));
    const transferPayeeByAccount = new Map(
      payees.filter((p) => p.transfer_acct).map((p) => [p.transfer_acct!, p.id]),
    );

    const report: TransferLinkerReport = {
      linked: [],
      wouldLink: [],
      failed: [],
      skipped: skipped.filter((s) => s.outflow.date >= since).length,
      transferLikeIds: [],
    };
    console.log(`Transfer linker: ${matches.length} pair(s) found since ${since}`);

    // One pair at a time, each read back before the next: batching links raced in
    // testing and left counterparts unmerged.
    // eslint-disable-next-line no-restricted-syntax
    for (const match of matches.slice(0, this.options.maxLinksPerRun)) {
      const label = describe(match, accountNames);
      if (this.options.preview) {
        console.log(`Would link ${label}`);
        report.wouldLink.push(match);
        // eslint-disable-next-line no-continue
        continue;
      }
      const transferPayeeId = transferPayeeByAccount.get(match.inflow.account);
      if (!transferPayeeId) {
        report.failed.push({ match, error: 'no transfer payee for the destination account' });
        // eslint-disable-next-line no-continue
        continue;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await this.actualApiService.linkTransferPair({
          outflowId: match.outflow.id,
          inflowId: match.inflow.id,
          transferPayeeId,
          outflowCategoryId: match.outflowCategoryId,
          inflowCategoryId: match.inflowCategoryId,
        });
        if (result.dryRun) {
          report.wouldLink.push(match);
        } else {
          console.log(`Linked ${label}`);
          report.linked.push(match);
        }
      } catch (error) {
        const message = formatError(error);
        console.error(`Failed to link ${label}: ${message}`);
        report.failed.push({ match, error: message });
      }
    }

    if (matches.length > this.options.maxLinksPerRun) {
      console.log(`Transfer linker: stopped at ${this.options.maxLinksPerRun} links; the rest wait for the next run`);
    }
    // Anything still unlinked (older than the lookback, ambiguous, preview or dry run)
    // that matches a rule is a transfer waiting for a person or a later run.
    const linkedIds = new Set(report.linked.flatMap((m) => [m.outflow.id, m.inflow.id]));
    report.transferLikeIds = [...findTransferLikeIds(transactions, rules)]
      .filter((id) => !linkedIds.has(id));
    if (report.transferLikeIds.length > 0) {
      console.log(`Transfer linker: ${report.transferLikeIds.length} unlinked transaction(s) look like transfers and will not be categorized`);
    }
    return report;
  }
}
