import path from 'path';
import { APIAccountEntity, APIPayeeEntity } from '@actual-app/core/src/server/api-models';
import { TransactionEntity } from '@actual-app/core/src/types/models';
import { findTransferLikeIds, findTransferMatches } from '../src/transfer/transfer-matcher';
import TransactionFilterer from '../src/transaction/transaction-filterer';
import TagService from '../src/transaction/tag-service';
import { loadTransferRulesFile, resolveTransferRules } from '../src/transfer/transfer-rules';
import TransferLinker from '../src/transfer/transfer-linker';
import InMemoryActualApiService from './test-doubles/in-memory-actual-api-service';
import { APICategoryEntity } from '../src/types';

const accountNames = [
  'DCU Savings (1234)', 'DCU Checking 4', 'DCU Checking 5 (0005)', 'DCU Checking 9',
  'DCU Visa (1059)', 'Van Loan (8146)', 'Bolt Loan (8148)', 'Fixed Home Equity (8149)',
  'Partners Checking (2644)', 'Partners Savings', 'Partners Money Market',
  'Partners Personal Loan', 'Partners Credit Card', 'Apple Cash',
];
const offBudget = new Set(['Van Loan (8146)', 'Bolt Loan (8148)', 'Fixed Home Equity (8149)']);
const id = (name: string) => `acct:${name}`;
const accounts: APIAccountEntity[] = accountNames.map((name) => ({
  id: id(name), name, offbudget: offBudget.has(name), closed: false,
}) as APIAccountEntity);
const categories = [
  {
    id: 'cat:van', name: 'Van Loan', group_id: 'g', is_income: false,
  },
  {
    id: 'cat:bolt', name: 'Bolt Loan', group_id: 'g', is_income: false,
  },
] as APICategoryEntity[];
const payees: APIPayeeEntity[] = accountNames.map((name) => ({
  id: `payee:${name}`, name, transfer_acct: id(name),
}) as APIPayeeEntity);

const rulesFile = loadTransferRulesFile(path.join(__dirname, 'fixtures', 'transfer-rules.json'));
const rules = resolveTransferRules(rulesFile, accounts, categories);

let seq = 0;
function tx(
  account: string,
  date: string,
  amount: number,
  importedPayee: string | null,
  notes: string | null = null,
): TransactionEntity {
  seq += 1;
  return {
    id: `t${String(seq).padStart(3, '0')}`,
    account: id(account),
    date,
    amount,
    imported_payee: importedPayee,
    notes,
  } as unknown as TransactionEntity;
}

function pairs(transactions: TransactionEntity[]) {
  return findTransferMatches(transactions, accounts, rules).matches
    .map((m) => [m.outflow.id, m.inflow.id, m.rule]);
}

describe('transfer rules file', () => {
  it('resolves every account and category name in the shipped rules', () => {
    expect(rules).toHaveLength(10);
  });

  it('refuses a rule that names an account the budget does not have', () => {
    expect(() => resolveTransferRules({
      rules: [{ name: 'x', outflow: { accounts: ['Nope'], pattern: 'a' }, inflow: {} }],
    }, accounts, categories)).toThrow('no account named "Nope"');
  });
});

describe('DCU wording from Plaid (imported payee)', () => {
  it('links a share transfer from savings to checking 4', () => {
    const out = tx('DCU Savings (1234)', '2026-11-11', -17000, 'TRANSFER TO MBR ***1234 ACCT 4 ONE TIME TRANSFER TO FREE CHECKING - FREE CHECKING');
    const inn = tx('DCU Checking 4', '2026-11-11', 17000, 'TRANSFER FROM ACCT ***1234-001 - ONE TIME TRANSFER TO FREE CHECKING');
    expect(pairs([out, inn])).toEqual([[out.id, inn.id, 'DCU transfer between shares']]);
  });

  it('links Visa, Van and Bolt payments and categorizes only the loan payments', () => {
    const visaOut = tx('DCU Checking 4', '2026-11-01', -40000, 'TRANSFER - ***1234-141, AMOUNT:-400.00, LOAN PAYMENT TRANSFER ONE TIME DCU VISA PAYMENT');
    const visaIn = tx('DCU Visa (1059)', '2026-11-01', 40000, 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP#***1234 ACCOUNT#4 ONE TIME DCU VISA PAYMENT');
    const vanOut = tx('DCU Checking 4', '2026-12-04', -53151, 'TRANSFER - ***1234-146, AMOUNT:-531.51, LOAN PAYMENT TRANSFER ONE TIME VAN LOAN PAYMENT');
    const vanIn = tx('Van Loan (8146)', '2026-12-04', 53151, 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP#***1234 ACCOUNT#4 ONE TIME VAN LOAN PAYMENT');
    const boltOut = tx('DCU Checking 4', '2026-11-20', -33451, 'TRANSFER - ***1234-148, AMOUNT:-334.51, LOAN PAYMENT TRANSFER ONE TIME BOLT LOAN PAYMENT');
    const boltIn = tx('Bolt Loan (8148)', '2026-11-20', 33451, 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP#***1234 ACCOUNT#4 ONE TIME BOLT LOAN PAYMENT');
    const { matches } = findTransferMatches(
      [visaOut, visaIn, vanOut, vanIn, boltOut, boltIn],
      accounts,
      rules,
    );
    const byOut = new Map(matches.map((m) => [m.outflow.id, m]));
    expect(byOut.get(visaOut.id)?.inflow.id).toBe(visaIn.id);
    expect(byOut.get(visaOut.id)?.outflowCategoryId).toBeNull();
    expect(byOut.get(vanOut.id)?.inflow.id).toBe(vanIn.id);
    expect(byOut.get(vanOut.id)?.outflowCategoryId).toBe('cat:van');
    expect(byOut.get(boltOut.id)?.inflow.id).toBe(boltIn.id);
    expect(byOut.get(boltOut.id)?.outflowCategoryId).toBe('cat:bolt');
  });

  it('does not link a home equity payment from a membership outside Actual', () => {
    const heIn = tx('Fixed Home Equity (8149)', '2026-11-04', 100000, 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP#***5555 ACCOUNT#5 ONE TIME FIXED HOME EQUITY PAYMENT');
    const unrelated = tx('DCU Checking 5 (0005)', '2026-11-04', -100000, 'SOMETHING ELSE');
    expect(pairs([heIn, unrelated])).toEqual([]);
  });

  it('links DCU <-> Partners ACH both ways across the two banks', () => {
    const p2d = tx('Partners Checking (2644)', '2026-11-10', -50000, 'Eastlake Jane Origin Co Digital Federal Name Entry Class Code Web', 'EASTLAKE,DONALD ACH ORIGIN ID: ############4242 CO: DIGITAL FEDERAL NAME: EASTLAKE,DONALD Entry Class Code: WEB');
    const p2dIn = tx('DCU Savings (1234)', '2026-11-10', 50000, 'ELECTRONIC DEPOSIT - 9563847 PARTNERS FCU ACH ORIGIN NOV 10 EASTLAKE,DONALD');
    const d2p = tx('DCU Savings (1234)', '2026-09-21', -50000, 'Partners FCU Originsep Eastlake Jane', 'ELECTRONIC WITHDRAWAL PARTNERS FCU    ACH ORIGINSEP 21 EASTLAKE,DONALD');
    const d2pIn = tx('Partners Savings', '2026-09-21', 50000, 'Digital Federal Name Entry Class Code Web', '7000001 : ACH ORIGIN ID: ############4242 CO: DIGITAL FEDERAL NAME: 7000001 Entry Class Code: WEB');
    expect(pairs([p2d, p2dIn, d2p, d2pIn])).toEqual(expect.arrayContaining([
      [p2d.id, p2dIn.id, 'Partners to DCU ACH'],
      [d2p.id, d2pIn.id, 'DCU to Partners ACH'],
    ]));
  });

  it('links a Partners debit card payment to the DCU Visa that Plaid calls Western Union', () => {
    const out = tx('Partners Checking (2644)', '2026-12-04', -40000, 'Digital FCU Jane Doe', '##000025127914 Digital FCU 220 Jane Doe Blvd. Marlborough MA %% Card 40 ##5645');
    const inn = tx('DCU Visa (1059)', '2026-12-04', 40000, 'Western Union');
    expect(pairs([out, inn])).toEqual([[out.id, inn.id, 'Partners debit card paying the DCU Visa']]);
  });
});

describe('wording from SimpleFIN (notes)', () => {
  it('links a Bolt payment whose bank text is only in the notes', () => {
    const out = tx('DCU Checking 4', '2026-10-23', -33451, 'Loan Payment', 'TRANSFER - ***1234-148, AMOUNT:-334.51, LOAN PAYMENT TRANSFER ONE TIME BOLT LOAN PAYMENT');
    const inn = tx('Bolt Loan (8148)', '2026-10-23', 33451, 'Loan Payment', 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP##***1234 ACCOUNT##4 ONE TIME BOLT LOAN PAYMENT');
    expect(pairs([out, inn])).toEqual([[out.id, inn.id, 'DCU loan payment (Visa, Van, Bolt)']]);
  });

  it('links an overdraft sweep and a masked XXX8 share transfer', () => {
    const sweepOut = tx('DCU Savings (1234)', '2026-09-11', -4562, 'Overdraft Fee', 'TRANSFER - ***1234-005, AMOUNT:-45.62, WITHDRAWAL-OVERDRAFT WITHDRAWAL-OVERDRAFT');
    const sweepIn = tx('DCU Checking 5 (0005)', '2026-09-11', 4562, 'ExxonMobil', 'TRANSFER - ***1234-001, AMOUNT:45.62, DEPOSIT-OVERDRAFT POS 0911 0421 962881 EXXON REBEL##815');
    const shareOut = tx('DCU Checking 4', '2026-08-10', -2905, 'Transfer to Mbr', 'TRANSFER TO MBR ***1234 ACCT 5 ONE TIME TRANSFER TO FREE CHECKING - FREE CHECKING');
    const shareIn = tx('DCU Checking 5 (0005)', '2026-08-10', 2905, 'Transfer From Account', 'TRANSFER FROM ACCT ***XXX8-004 - ONE TIME TRANSFER TO FREE CHECKING');
    expect(pairs([sweepOut, sweepIn, shareOut, shareIn])).toEqual(expect.arrayContaining([
      [sweepOut.id, sweepIn.id, 'DCU overdraft sweep from savings'],
      [shareOut.id, shareIn.id, 'DCU transfer between shares'],
    ]));
  });

  it('links Partners share moves and a personal loan payment', () => {
    const out = tx('Partners Savings', '2026-10-23', -250000, 'Funds Transfer', 'To Share 0001 Funds Transfer via Mobile');
    const inn = tx('Partners Money Market', '2026-10-23', 250000, 'Transfer from Account 0000', 'From Share 0000 Funds Transfer via Mobile');
    const loanOut = tx('Partners Checking (2644)', '2026-12-04', -41813, 'Transfer to Loan', 'To Loan 0300');
    const loanIn = tx('Partners Personal Loan', '2026-12-04', 41813, 'Transfer from Account 0002', 'From Share 0002');
    expect(pairs([out, inn, loanOut, loanIn])).toEqual(expect.arrayContaining([
      [out.id, inn.id, 'Partners transfer between shares'],
      [loanOut.id, loanIn.id, 'Partners personal loan payment'],
    ]));
  });

  it('pairs identical same-day transfers one to one', () => {
    const outs = [1, 2, 3].map(() => tx('Partners Savings', '2026-09-24', -5000, 'Funds Transfer', 'To Share 0002 Funds Transfer via Mobile'));
    const ins = [1, 2, 3].map(() => tx('Partners Checking (2644)', '2026-09-24', 5000, 'Transfer from Account 0000', 'From Share 0000 Funds Transfer via Mobile'));
    const result = pairs([...outs, ...ins]);
    expect(result).toHaveLength(3);
    expect(new Set(result.map((r) => r[1])).size).toBe(3);
  });
});

describe('Partners credit card payments', () => {
  it('pairs a To Loan card payment with the card account and not the personal loan', () => {
    const out = tx('Partners Checking (2644)', '2026-11-27', -22800, 'To Loan', 'To Loan 411111############0000');
    const inn = tx('Partners Credit Card', '2026-11-27', 22800, 'Payment in Branch', 'PAYMENT - IN BRANCH      ORLANDO      FL');
    expect(pairs([out, inn])).toEqual([[out.id, inn.id, 'Partners credit card payment']]);
  });

  it('still pairs the personal loan by its short code', () => {
    const out = tx('Partners Checking (2644)', '2026-12-04', -41813, 'Transfer to Loan', 'To Loan 0300');
    const inn = tx('Partners Personal Loan', '2026-12-04', 41813, 'Transfer from Account 0002', 'From Share 0002');
    expect(pairs([out, inn])).toEqual([[out.id, inn.id, 'Partners personal loan payment']]);
  });
});

describe('transfers the classifier must skip', () => {
  it('flags rule-matching rows, linked or not, and nothing else', () => {
    const out = tx('Partners Money Market', '2026-10-01', -5000, 'Funds Transfer', 'To Share 0002 Funds Transfer via Mobile');
    const inn = tx('Partners Checking (2644)', '2026-10-01', 5000, 'Transfer from Account 0001', 'From Share 0001 Funds Transfer via Mobile');
    const coffee = tx('Partners Checking (2644)', '2026-10-01', -500, 'Dunkin', 'DUNKIN 353806');
    const visaIn = tx('DCU Visa (1059)', '2026-10-02', 2000, 'PAYMENT THANK YOU');
    const flagged = [...findTransferLikeIds([out, inn, coffee, visaIn], rules)].sort();
    expect(flagged).toEqual([out.id, inn.id].sort());
  });

  it('drops excluded ids before classification', () => {
    const keep = tx('Partners Checking (2644)', '2026-10-01', -500, 'Dunkin');
    const drop = tx('Partners Checking (2644)', '2026-10-01', 5000, 'Transfer from Account 0001');
    const filterer = new TransactionFilterer(new TagService('#actual-ai-miss', '#actual-ai'));
    const left = filterer.filterUncategorized([keep, drop], accounts, new Set([drop.id]));
    expect(left.map((t) => t.id)).toEqual([keep.id]);
  });
});

describe('when to leave a transaction alone', () => {
  it('skips when the other side has not arrived yet', () => {
    const out = tx('DCU Savings (1234)', '2026-12-10', -10000, 'TRANSFER TO MBR ***1234 ACCT 4 ONE TIME TRANSFER TO FREE CHECKING');
    const { matches, skipped } = findTransferMatches([out], accounts, rules);
    expect(matches).toEqual([]);
    expect(skipped[0].reason).toBe('no matching inflow yet');
  });

  it('skips when the amounts differ or the gap is too long', () => {
    const out = tx('DCU Savings (1234)', '2026-12-01', -10000, 'TRANSFER TO MBR ***1234 ACCT 4');
    const wrongAmount = tx('DCU Checking 4', '2026-12-01', 10001, 'TRANSFER FROM ACCT ***1234-001');
    const tooLate = tx('DCU Checking 4', '2026-12-05', 10000, 'TRANSFER FROM ACCT ***1234-001');
    expect(pairs([out, wrongAmount, tooLate])).toEqual([]);
  });

  it('skips when the inflow says it came from a different account', () => {
    const out = tx('DCU Savings (1234)', '2026-12-01', -10000, 'TRANSFER TO MBR ***1234 ACCT 4');
    const fromChecking5 = tx('DCU Checking 4', '2026-12-01', 10000, 'TRANSFER FROM ACCT ***1234-005');
    expect(pairs([out, fromChecking5])).toEqual([]);
  });

  it('skips when two different accounts are equally likely', () => {
    const out = tx('Partners Checking (2644)', '2026-12-04', -40000, 'Digital FCU Jane Doe');
    const visaA = tx('DCU Visa (1059)', '2026-12-03', 40000, 'Payment');
    const visaB = tx('DCU Visa (1059)', '2026-12-05', 40000, 'Payment');
    const { matches, skipped } = findTransferMatches([out, visaA, visaB], accounts, rules);
    expect(matches).toEqual([]);
    expect(skipped[0].reason).toContain('equally likely');
  });

  it('never touches transactions that are already transfers or reconciled', () => {
    const out = tx('DCU Savings (1234)', '2026-12-01', -10000, 'TRANSFER TO MBR ***1234 ACCT 4');
    const inn = tx('DCU Checking 4', '2026-12-01', 10000, 'TRANSFER FROM ACCT ***1234-001');
    (inn as TransactionEntity & { reconciled: boolean }).reconciled = true;
    expect(pairs([out, inn])).toEqual([]);
    const linked = tx('DCU Checking 4', '2026-12-01', 10000, 'TRANSFER FROM ACCT ***1234-001');
    linked.transfer_id = 'elsewhere';
    expect(pairs([out, linked])).toEqual([]);
  });
});

describe('TransferLinker', () => {
  function service(transactions: TransactionEntity[], dryRun = false) {
    const api = new InMemoryActualApiService(dryRun);
    api.setAccounts(accounts);
    api.setCategories(categories);
    api.setPayees(payees);
    api.setTransactions(transactions);
    return api;
  }

  it('links pairs inside the lookback window and sets the loan category', async () => {
    const vanOut = tx('DCU Checking 4', '2026-12-04', -53151, 'TRANSFER - ***1234-146, AMOUNT:-531.51, LOAN PAYMENT TRANSFER ONE TIME VAN LOAN PAYMENT');
    const vanIn = tx('Van Loan (8146)', '2026-12-04', 53151, 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP#***1234 ACCOUNT#4 ONE TIME VAN LOAN PAYMENT');
    const oldOut = tx('DCU Savings (1234)', '2026-08-01', -10000, 'TRANSFER TO MBR ***1234 ACCT 4');
    const oldIn = tx('DCU Checking 4', '2026-08-01', 10000, 'TRANSFER FROM ACCT ***1234-001');
    const api = service([vanOut, vanIn, oldOut, oldIn]);
    const linker = new TransferLinker(api, rulesFile, {
      lookbackDays: 30, maxLinksPerRun: 50, preview: false, today: '2026-12-12',
    });
    const report = await linker.run();
    expect(report.linked.map((m) => m.outflow.id)).toEqual([vanOut.id]);
    expect(vanOut.transfer_id).toBe(vanIn.id);
    expect(vanIn.transfer_id).toBe(vanOut.id);
    expect(vanOut.payee).toBe('payee:Van Loan (8146)');
    expect(vanOut.category).toBe('cat:van');
    expect(oldOut.transfer_id).toBeUndefined();
    // The old pair is outside the lookback: left unlinked, but kept away from the model.
    expect(report.transferLikeIds.sort()).toEqual([oldOut.id, oldIn.id].sort());
  });

  it('changes nothing in preview or dry run', async () => {
    const out = tx('DCU Savings (1234)', '2026-12-10', -10000, 'TRANSFER TO MBR ***1234 ACCT 4');
    const inn = tx('DCU Checking 4', '2026-12-10', 10000, 'TRANSFER FROM ACCT ***1234-001');
    const preview = await new TransferLinker(service([out, inn]), rulesFile, {
      lookbackDays: 30, maxLinksPerRun: 50, preview: true, today: '2026-12-12',
    }).run();
    expect(preview.wouldLink).toHaveLength(1);
    const dry = await new TransferLinker(service([out, inn], true), rulesFile, {
      lookbackDays: 30, maxLinksPerRun: 50, preview: false, today: '2026-12-12',
    }).run();
    expect(dry.wouldLink).toHaveLength(1);
    expect(out.transfer_id).toBeUndefined();
  });

  it('stops at the per-run limit', async () => {
    const txs = [1, 2, 3].flatMap((n) => [
      tx('DCU Savings (1234)', `2026-12-0${n}`, -1000 * n, 'TRANSFER TO MBR ***1234 ACCT 4'),
      tx('DCU Checking 4', `2026-12-0${n}`, 1000 * n, 'TRANSFER FROM ACCT ***1234-001'),
    ]);
    const report = await new TransferLinker(service(txs), rulesFile, {
      lookbackDays: 30, maxLinksPerRun: 2, preview: false, today: '2026-12-12',
    }).run();
    expect(report.linked).toHaveLength(2);
  });
});
