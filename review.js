/**
 * Workspace-aware bridge for `tools/review_receipt.py`.
 *
 * The script's CLI defaults its repository root to the checkout that owns the
 * script. A DSH session may run in another workspace, so the bridge imports the
 * module and passes the session workspace as `root` explicitly.
 */

import { join } from 'node:path'
import { parseJsonOutput, runPython } from './harness.js'

export const REVIEW_RECEIPT_CODE = [
  'import sys',
  'from pathlib import Path',
  'sys.path.insert(0, sys.argv[1])',
  'import review_receipt',
  'tools_root = Path(sys.argv[1]).parent',
  'root = Path(sys.argv[2])',
  'if not (root / review_receipt.POLICY_PATH).is_file():',
  '    review_receipt.POLICY_PATH = tools_root / review_receipt.POLICY_PATH',
  'sys.argv = sys.argv[3:]',
  'raise SystemExit(review_receipt.main(sys.argv, root=root))',
].join('\n')

/** Run one review-receipt subcommand against an explicit workspace root. */
export async function runReviewReceipt({
  toolsRoot,
  workspace,
  argv,
  harnessRoot,
  config,
  signal,
  timeoutMs = 60_000,
}) {
  const result = await runPython({
    code: REVIEW_RECEIPT_CODE,
    args: [join(toolsRoot, 'tools'), workspace, ...argv],
    cwd: workspace,
    harnessRoot,
    config,
    timeoutMs,
    signal,
  })
  return { result, json: parseJsonOutput(result) }
}
