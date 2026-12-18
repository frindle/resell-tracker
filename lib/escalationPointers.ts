// Where a fix for each kind of failure belongs. A static map: a failure report names its component, and the
// component names the repo, the code to read, the test to extend and what "fixed" looks like. Nothing in it comes
// from a failure, so nothing private can be in it. lib/escalationPointers.test.ts checks every file named here
// exists in this repo (the extension's files are checked by name only; that repo is not here).
//
// The queue keeps its own copy of the repo, the allowed folders and the test command per component (its config
// is trusted; a report only picks files inside the folders the config allows), so a report cannot point a fix
// job at anything the operator did not already allow.
import type { CodePointer } from './escalation.ts';

export const TRACKER_REPO = 'frindle/resell-tracker';
export const EXTENSION_REPO = 'frindle/resell-tracker-extension';

export type ComponentInfo = {
  repo: string;
  files: string[];
  fn?: string;
  test?: string;
  /** One sentence for the fix job: what a run should do once this is fixed. Fixed text. */
  expected: string;
};

export const COMPONENTS: Record<string, ComponentInfo> = {
  // ---- extension commands that failed in the browser (fix is in the extension) ----
  'ext-fetch-return-label': {
    repo: EXTENSION_REPO, files: ['src/background/returnLabelRun.ts', 'src/lib/returnLabel.ts'], fn: 'runReturnLabel', test: 'test/returnLabel.test.ts',
    expected: 'The return label page is read, the label image is found and its parts are saved to the tracker.',
  },
  'ext-track-amazon': {
    repo: EXTENSION_REPO, files: ['src/background/amazonRun.ts', 'src/lib/syncRun.ts', 'src/lib/trackCommand.ts', 'src/content/amazon.ts'], fn: 'startTrackingRun', test: 'test/syncRun.test.ts',
    expected: 'Each order page is read and its tracking number is sent to the tracker.',
  },
  'ext-visit-amazon': {
    repo: EXTENSION_REPO, files: ['src/background/amazonRun.ts', 'src/lib/syncRun.ts', 'src/lib/visitCommand.ts', 'src/content/amazon.ts'], fn: 'startVisitRun', test: 'test/visitCommand.test.ts',
    expected: 'Each order page is read and sent to the tracker.',
  },
  'ext-sync-costco': {
    repo: EXTENSION_REPO, files: ['src/background/costcoRun.ts', 'src/lib/costcoCommand.ts', 'src/content/costco.ts'], fn: 'runCostcoSync', test: 'test/costcoCommand.test.ts',
    expected: 'The Costco orders are read and sent to the tracker.',
  },
  'ext-track-carrier': {
    repo: EXTENSION_REPO, files: ['src/background/carrierRun.ts'], fn: 'runCarrierItems', test: 'test/carrierRun.test.ts',
    expected: 'The carrier tracking page is opened and its visible text is read and sent to the tracker.',
  },
  'ext-scrape-egift': {
    repo: EXTENSION_REPO, files: ['src/background/egiftRun.ts', 'src/lib/egiftCommand.ts', 'src/lib/egiftPage.ts'], fn: 'runEgiftOrder', test: 'test/egiftCommand.test.ts',
    expected: 'The eGift delivery page is opened and each card found is saved to the tracker.',
  },
  'ext-sync-other': {
    repo: EXTENSION_REPO, files: ['src/lib/syncRun.ts', 'src/background/index.ts'], test: 'test/syncRun.test.ts',
    expected: 'The sync runs to the end and sends what it read to the tracker.',
  },
  // ---- plan data (fix is in the tracker's signed plan file) ----
  'plan-egift': {
    repo: TRACKER_REPO, files: ['config/plans.json'], fn: 'plans.costcoEgift', test: 'lib/stepPlan.test.ts',
    expected: 'The plan step named in the report reaches its goal on the page described by the sample, and every other step is unchanged.',
  },
  // ---- tracker code ----
  'cmd-payload': {
    repo: TRACKER_REPO, files: ['app/api/extension/commands/route.ts', 'lib/extensionCommandTypes.ts'], test: 'lib/extensionCommandTypes.test.ts',
    expected: 'The command is queued with a payload the extension accepts.',
  },
  'carrier-page': {
    repo: TRACKER_REPO, files: ['lib/carrierPage.ts', 'app/api/extension/carrier-page/route.ts'], fn: 'parseCarrierPage', test: 'lib/carrierPage.test.ts',
    expected: 'The sample page text is read as a delivery status (delivered, exception or in transit) and every page that already works reads the same.',
  },
  'api-bg': {
    repo: TRACKER_REPO, files: ['lib/bgSync.ts', 'lib/bgAuth.ts', 'lib/bgCommitmentSync.ts'], test: 'lib/bgPaging.test.ts',
    expected: 'The buying-group call is made and its answer is read without an error.',
  },
  'api-bfmr': {
    repo: TRACKER_REPO, files: ['lib/bfmr.ts', 'lib/bfmrSubmitReservation.ts', 'lib/bfmrAutoSync.ts'], test: 'lib/bfmrAutoSync.test.ts',
    expected: 'The buying-group call is made and its answer is read without an error.',
  },
  'api-cc': {
    repo: TRACKER_REPO, files: ['app/api/cardcenter/sync-payments/route.ts', 'lib/cardcenter.ts'], test: 'lib/cardcenter.test.ts',
    expected: 'The buying-group call is made and its answer is read without an error.',
  },
  'api-costco': {
    repo: TRACKER_REPO, files: ['lib/costcoAutoSync.ts'], test: 'lib/costcoAutoSync.test.ts',
    expected: 'The Costco call is made and its answer is read without an error.',
  },
  'api-bigsky': {
    repo: TRACKER_REPO, files: ['lib/bigskyHealth.ts'], test: 'lib/bigskySyncResult.test.ts',
    expected: 'The buying-group call is made and its answer is read without an error.',
  },
  'amazon-importer': {
    repo: TRACKER_REPO, files: ['lib/amazonCompare.ts', 'lib/amazonPageParse.ts', 'lib/emailParse.ts'], fn: 'compareOrder', test: 'lib/amazonCompare.test.ts',
    expected: 'The importer that saved the order reads the same amount the order page shows, and a stored amount is still never overwritten by the page.',
  },
  'sync-job': {
    repo: TRACKER_REPO, files: ['lib/autoSync.ts'], fn: 'runAutoSync',
    expected: 'The background sync pass finishes without throwing.',
  },
  'api-route': {
    repo: TRACKER_REPO, files: [], 
    expected: 'The route answers without an unhandled error for input like the sample.',
  },
};

/** Components whose pointer names a plan step. */
const STEP_RE = /^[a-z][A-Za-z-]{0,23}$/;
/** A route file: app/api/<folders>/route.ts, the letters, digits and brackets Next folders use. */
const ROUTE_FILE_RE = /^app\/api(?:\/[A-Za-z0-9[\]_-]{1,40}){0,8}\/route\.ts$/;

export function isKnownComponent(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(COMPONENTS, name);
}

/** The pointer for a component. `extra` adds what only the failure knows: a plan step, or the route file of an api-route failure. */
export function pointerFor(component: string, extra: { step?: string; routeFile?: string } = {}): CodePointer | undefined {
  if (!isKnownComponent(component)) return undefined;
  const c = COMPONENTS[component];
  const files = [...c.files];
  if (extra.routeFile && ROUTE_FILE_RE.test(extra.routeFile)) files.unshift(extra.routeFile);
  const p: CodePointer = { files };
  if (c.fn) p.fn = c.fn;
  if (c.test) p.test = c.test;
  if (extra.step && STEP_RE.test(extra.step)) p.step = extra.step;
  return p;
}

export function repoFor(component: string): string | undefined {
  return isKnownComponent(component) ? COMPONENTS[component].repo : undefined;
}
