export type CatKind = 'spending' | 'income' | 'excluded';
export type Mode = 'links' | 'all';
export type Source = 'user' | 'rule' | 'origin' | 'auto';
export type Cadence = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'quarterly' | 'yearly';   // quarterly and yearly exist only on manual or confirmed-edited bills

export type CategoryRow = { id: number; groupName: string; name: string; kind: CatKind; sort: number; rolloverFrom: string | null; archived: boolean; aliases: string[] };
/** month: 'YYYY-MM' = that month only, 'YYYY-MM+' = from that month on, '' = from the start. limitCents -1 on a '+' row = no limit from then on. */
export type LimitRow = { categoryId: number; month: string; limitCents: number };

/** One counted bank row. amountCents = full signed row amount; countedCents = signed personal part (links) or the whole amount (all), halved when someone else pays half. date and desc are the user's when they changed them, bankDate and bankDesc the bank's. */
export type BudgetRow = { txnId: number; accountId: number; date: string; bankDate: string; half: boolean; /** with half: how much of the charge is shared (null = all) and how much of that was paid back */ sharedCents: number | null; coveredCents: number | null; note: string | null; reviewed: boolean; hidden: boolean; /** the category Books' own mark puts it in */ booksCat: number | null; /** Books has not placed it: listed, but counted nowhere until it has a category */ open?: boolean; /** what Books suggests for an open row */ suggested?: { kind: string; txnId?: number } | null; desc: string; bankDesc: string; key: string; amountCents: number; countedCents: number };
export type AssignIn = { id: number; txnId: number; categoryId: number; amountCents: number | null; source: Source; hidden?: boolean; /** the day this part counts on, when not the charge's */ date?: string | null };
/** A piece of a counted row: categoryId null = uncategorised. cents signed, sums to countedCents per txn. */
export type Slice = { txnId: number; accountId: number; date: string; key: string; desc: string; categoryId: number | null; cents: number; source: Source | null; /** a hidden part of a split */ hidden?: boolean };
export type LoadMeta = { mode: Mode; pendingCount: number; pendingCents: number; unreviewedCount: number | null; firstDate: string | null; accountNames: Record<number, string> };

export type MonthCat = {
  id: number; name: string; groupName: string; sort: number; archived: boolean;
  spentCents: number;            // net of refunds, may be negative
  txnCount: number;
  limitCents: number | null;     // effective: override else standing
  standingCents: number | null; overrideCents: number | null;
  carryCents: number;            // rollover carried in (0 when rollover off)
  availableCents: number | null; // limit + carry, null without a limit
  leftCents: number | null;      // available - spent (negative = over)
  paceCents: number | null;      // expected spend so far (current month only), else null
  status: 'none' | 'ok' | 'ahead' | 'over';
  rollover: boolean;
};
export type MonthCore = {
  month: string; today: string; isCurrent: boolean; isFuture: boolean; dayOfMonth: number; daysInMonth: number;
  categories: MonthCat[];                         // spending categories only, ordered by status (over, ahead, ok, none) then spent desc
  income: { totalCents: number; categories: { id: number; name: string; groupName: string; amountCents: number }[] };
  spendCents: number;                             // sum(categories.spentCents) + uncategorised.outCents
  uncategorised: { outCents: number; outCount: number; inCents: number; inCount: number };
  excludedCents: number;                          // net of 'excluded' slices, information only
  autoSortedCount: number;                        // slices of this month with source 'auto'
  unsortedCount: number;                          // uncategorised.outCount + uncategorised.inCount
  leftCents: number;                              // income.totalCents - spendCents
  running: { now: number[]; last: number[] | null }; // running total of spending per day (index 0 = the 1st): this month up to dayOfMonth, last month in full; last is null without a full last month of data
  safePerDayCents: number | null;                 // sum(max(0,left) of categories with a limit) / days left incl. today; current month only
};
export type MonthPayload = MonthCore & {
  mode: Mode; hasData: boolean; firstDataMonth: string | null;
  pending: { count: number; cents: number };
  unreviewed: number | null;                      // books-on rows not yet marked (links mode), null in 'all'
  reselling: { profitCents: number; drawsCents: number; contributionsCents: number; byBusiness: { business: string; profitCents: number }[] } | null;  // books on only, never added to totals
};
/** items = what was bought, when Books matched the charge to an order. halfStore = the whole store is set to half. */
export type TxnListRow = { txnId: number; key: string; date: string; bankDate: string; desc: string; bankDesc: string; items: string | null; note: string | null; reviewed: boolean; hidden: boolean; /** Books marks it as business, so its category and share are not changed here */ inBooks: boolean; /** not placed in Books yet, so not counted */ open: boolean; /** the part Books gives to an order or a business cost */ businessCents: number; half: boolean; halfStore: boolean; sharedCents: number | null; coveredCents: number | null; accountName: string; amountCents: number; countedCents: number; parts: { categoryId: number | null; categoryName: string | null; cents: number; source: Source | null; hidden?: boolean; date: string }[] };

export type ReviewGroup = {
  key: string; sample: string; count: number; outCents: number; inCents: number; firstDate: string; lastDate: string;
  txnIds: number[];                               // at most 200
  suggest: { categoryId: number; share: number } | null;
  chips: number[];                                // at most 5 category ids
  looksLikeTransfer: boolean;                     // key matches /transfer|xfer|payment|autopay|zelle|venmo|cash app/
  broad: boolean;                                 // isBroadKey(key): a rule would apply to every row of a big retailer
  accounts: string[];                             // names of the accounts these charges are on
  paidCents: number;                              // the whole of the money-out charges: more than outCents when Books matched part of them to orders
};
export type ReviewPayload = { groups: ReviewGroup[]; totalGroups: number; uncategorisedOutCents: number; uncategorisedInCents: number; hintTxnIds: number[] };
export type UndoToken = { entries: { txnId: number; parts: { categoryId: number; amountCents: number | null; source: Source; hidden?: boolean; date?: string | null }[] }[]; rule: { key: string; before: { categoryId: number; source: 'user' | 'origin' } | null } | null; /** what the choice changed in Books */ books?: { id: number; was: BooksWas }[] };
/** What Books had before: nothing, Personal, or a match that can be made again from its kind and refId. */
export type BooksWas = 'open' | 'personal' | { kind: string; refId: number };
/** What a category choice did in Books. ask: an AI purchase that still needs its receipt or order there. */
export type BooksPlaced = { personal: number; payouts: number; ask: BooksAsk | null; note: string | null };
export type BooksAsk = { txnId: number; postedDate: string; amountCents: number; orderId: number | null; personal: boolean };
export type AssignResult = { /** the changed charges Books has not placed */ open: number[]; changed: number; skipped: number; /** left alone: Books sets their category */ fromBooks: number; rule: { key: string; categoryId: number; applied: number } | null; undo: UndoToken };

// ---- request bodies shared across lanes (frozen; B's MonthView calls C's PATCH) [R12] ----
export type CategoryPatchIn = { name?: string; groupName?: string; kind?: CatKind; sort?: number; archived?: boolean; rolloverOn?: boolean };   // PATCH /api/budget/categories/[id] -> CategoryRow
export type LimitPutIn = { categoryId: number; month: string; limitCents: number | null };   // PUT /api/budget/limits -> { ok: true }; month as in LimitRow

// ---- import ----
/** One mapped file row. date/amountCents are null when the user deleted those columns (store rules only). stmt = "Statement description". account = an opaque token ('a0','a1',...) the BROWSER assigns per distinct Account cell: the real account text never leaves the browser. */
export type CsvRowIn = { date: string | null; amountCents: number | null; desc: string; stmt: string | null; category: string; group: string | null; account: string | null };
export type ColumnMap = { date: number | null; amount: number | null; debit: number | null; credit: number | null; desc: number | null; stmt: number | null; category: number | null; group: number | null; account: number | null; type: number | null };
export type DateOrder = 'ymd' | 'mdy' | 'dmy';
/** EVERY non-pending, non-ignored row on the user's budget accounts, counted or not (a split or a conflict can only be seen when business and undecided rows are there too). countedCents = the signed personal part, 0 when the row is not in the budget. undecided = matchStatus unmatched|suggested in links mode (always false in 'all'). */
export type ImportCandidate = { txnId: number; accountId: number; postedDate: string; transactedDate: string | null; amountCents: number; countedCents: number; undecided: boolean; desc: string; key: string; userAssigned: boolean };
export type CheckReason = 'ambiguous_split' | 'tracker_conflict' | 'undecided_row' | 'split_mismatch' | 'too_big';
/** What the "check these" list shows. row = the tracker row (null when none or several fit). mapped = its account is in the books (SplitEditor needs it). */
export type CheckItem = { reason: CheckReason; row: { id: number; date: string; amountCents: number; countedCents: number; description: string; mapped: boolean } | null; parts: { categoryName: string; cents: number; excluded: boolean }[] };
export type ImportPlan = {
  flip: boolean; flipAuto: boolean; vote: { same: number; opposite: number };
  matches: { csvIndex: number; txnId: number; categoryName: string }[];
  ambiguous: number[]; unmatched: number[]; beforeFeed: number[]; skippedUser: number[];
  newCategories: { name: string; group: string; kind: CatKind; rows: number }[];
  splits: { csvIndexes: number[]; txnId: number; parts: { categoryName: string; cents: number }[] }[];   // addenda 4 and 6, section 0A
  checkThese: { reason: CheckReason; csvIndexes: number[]; txnId: number | null }[];
  matchedBy: { statement: number; description: number };
  newRules: { key: string; categoryName: string; rows: number; share: number }[];
  changedRules: { key: string; categoryName: string }[];
  keptUserRules: number;
  counts: { splits: number; checkThese: number; csvRows: number; matched: number; ambiguous: number; unmatched: number; beforeFeed: number; skippedUser: number; newCategories: number; newRules: number; changedRules: number };
};
export type ImportResponse = { dryRun: boolean; plan: Omit<ImportPlan, 'matches' | 'ambiguous' | 'unmatched' | 'beforeFeed' | 'skippedUser' | 'checkThese' | 'splits'> & { checkThese: CheckItem[]; sample: { date: string; amountCents: number; desc: string; categoryName: string }[]; ambiguousSample: { date: string; amountCents: number; desc: string }[] }; applied: { assigned: number; created: number; rules: number } | null };

// ---- bills / forecast / net worth / goals ----
export type Series = { key: string; storeKey: string; dir: 'out' | 'in'; cadence: Cadence; amountCents: number; variable: boolean; lastDate: string; nextDate: string; count: number; priceChange: { fromCents: number; toCents: number } | null; state: 'active' | 'missed' | 'stopped' };
export type Bill = Series & { status: 'suggested' | 'confirmed' | 'manual'; label: string; categoryId: number | null; /** what it was last charged */ paidCents?: number; /** expected amount by calendar month (January first), for a bill that changes through the year */ months?: number[]; /** the year of amounts typed by hand, always positive */ typedMonths?: (number | null)[] };
export type BillDecision = { key: string; status: 'confirmed' | 'dismissed' | 'manual'; label: string | null; amountCents: number | null; cadence: Cadence | null; nextDate: string | null; categoryId: number | null; months?: (number | null)[] | null };
export type BillsPayload = { bills: Bill[]; dismissedCount: number; monthsOfData: number };
export type ForecastDay = { date: string; balanceCents: number; inCents: number; outCents: number; variableCents: number };
export type ForecastPayload = {
  today: string; days: ForecastDay[]; startCents: number; cardsOwedCents: number; /** left out of cardsOwedCents */ cardsBusinessCents: number; cardsIncluded: boolean; dailyVariableCents: number; variableIncluded: boolean;
  lowest: { date: string; cents: number }; firstBelowZero: string | null;
  billsDue: { date: string; key: string; label: string; amountCents: number }[];
  buyersOwedCents: number | null;                 // books on only; date unknown
  notes: string[];
};
export type NwPoint = { day: string; assetsCents: number; debtCents: number; netCents: number };
export type NetWorthPayload = {
  points: NwPoint[];                              // one per day from the first stored balance (max 400 last days)
  accounts: { id: number; name: string; kind: string; hidden: boolean; balanceCents: number | null; asset: boolean; flipped: boolean }[]; // null = no balance yet
  loans: { id: number; name: string; balanceCents: number | null }[];     // balanceCents = amount owed (positive)
  suspectSignAccountIds: number[];
};
export type GoalRow = { id: number; name: string; targetCents: number; bankAccountId: number | null; manualCents: number; dueDate: string | null; currentCents: number; pct: number; remainingCents: number; neededPerMonthCents: number | null; reached: boolean };
export type AccountRow = { id: number; name: string; kind: string; hidden: boolean; closedOn: string | null; balanceCents: number | null; balanceDate: string | null; skip: boolean; flip: boolean; suspectSign: boolean };

// ---- prefs / alerts / status / UI ----
export type BudgetPrefs = {
  alerts: { over: boolean; near: boolean; unusual: boolean; priceRise: boolean; billShort: boolean };
  skipAccounts: number[]; flipAccounts: number[];
  forecastVariable: boolean; forecastCards: boolean;
  autoSort: boolean;
  start: string | null;     // 'YYYY-MM-DD': charges before it are left out of the budget
  halfStores: string[];     // store keys someone else pays half of
};
/** keys = every told-key the text covers. text carries counts and fixed words only, never a name or an amount [R2]. */
export type AlertMessage = { title: string; text: string; keys: string[] };
export type StatusPayload = { access: boolean; booksOn: boolean; budgetOn: boolean; connected: boolean; accountCount: number; seeded: boolean; lastSyncAt: string | null; syncError: string | null };   // lastSyncAt = BankConnection.lastSyncAt ISO; syncError = plain-words feedErrorHelp text of lastError, never the raw provider text or a URL
export type ViewProps = { month: string; today: string; tick: number; bump: () => void };
