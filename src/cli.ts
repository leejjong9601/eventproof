#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadSpec } from './core/spec';
import { exitCodeFor, judge } from './core/judge';
import { ConfigError, InfraError } from './core/types';
import { runAll } from './runner/runner';
import { renderCli, renderHtml, renderJson } from './report/report';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (cmd === 'adapters') {
    console.log([
      'ga4        /g/collect 쿼리·배치 본문, ep./epn. 구분, pr1..prN → items[]',
      'amplitude  /2/httpapi·/batch JSON events[], $identify 무시',
      'mixpanel   /track JSON / form data=base64 / query data= (URL-safe 포함)',
      'custom     YAML의 match/format/event_name(JSONPath-lite) 매핑',
    ].join('\n'));
    return 0;
  }
  if (cmd !== 'run') {
    console.log('사용법: eventproof run --config .eventproof.yaml [--scenario id] [--tag smoke] [--reporter cli,html,json] [--out report.html] [--json-out result.json]');
    console.log('       eventproof adapters');
    return cmd ? 2 : 0;
  }
  const configFile = arg('--config') ?? '.eventproof.yaml';
  const spec = loadSpec(configFile);
  if (arg('--fail-on')) spec.policy.fail_on = arg('--fail-on') as any;
  const reporters = (arg('--reporter') ?? 'cli').split(',');
  const startedAt = Date.now();
  const { runs, events, decodeErrors } = await runAll(spec, {
    scenarioIds: arg('--scenario')?.split(','),
    tags: arg('--tag')?.split(','),
    screenshotDir: path.join(process.cwd(), 'eventproof-artifacts'),
  });
  const { findings, coverage } = judge(spec, runs, events, decodeErrors);
  const exitCode = exitCodeFor(spec, findings, runs);
  const data = { spec, runs, events, findings, coverage, startedAt, durationMs: Date.now() - startedAt, exitCode };
  if (reporters.includes('cli')) console.log(renderCli(data));
  if (reporters.includes('html')) {
    const out = arg('--out') ?? 'eventproof-report.html';
    fs.writeFileSync(out, renderHtml(data));
    console.log(`리포트    ${out}`);
  }
  if (reporters.includes('json')) {
    const out = arg('--json-out') ?? 'eventproof-result.json';
    fs.writeFileSync(out, renderJson(data));
    console.log(`JSON      ${out}`);
  }
  return exitCode;
}

main().then((code) => { process.exitCode = code; }).catch((e) => {
  if (e instanceof ConfigError) { console.error(`설정 오류(exit 2): ${e.message}`); process.exitCode = 2; }
  else if (e instanceof InfraError) { console.error(`인프라 실패(exit 3): ${e.message}`); process.exitCode = 3; }
  else { console.error(e); process.exitCode = 3; }
});
