export * from './core/types';
export { parseSpec, loadSpec } from './core/spec';
export { judge, exitCodeFor, computeCoverage } from './core/judge';
export { runAll, adapterFor } from './runner/runner';
export { renderCli, renderHtml, renderJson } from './report/report';
export { fingerprint, makeBaseline, parseBaseline, diffBaseline } from './ci/baseline';
export type { Baseline, BaselineDiff, BaselineEntry } from './ci/baseline';
export { renderPrComment, findStickyComment, PR_COMMENT_MARKER } from './ci/pr-comment';
export { upsertPrComment, prNumberFromEnv } from './ci/github';
