import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(
  path.resolve(process.cwd(), '.github/workflows/nodejs.yml'),
  'utf8'
);
const detoxWorkflow = readFileSync(
  path.resolve(process.cwd(), '.github/workflows/detox-mobile.yml'),
  'utf8'
);
const publishWorkflow = readFileSync(
  path.resolve(process.cwd(), '.github/workflows/npm-publish.yml'),
  'utf8'
);

const extractJob = (name: string): string => {
  const startMarker = `\n  ${name}:\n`;
  const start = workflow.indexOf(startMarker);
  if (start === -1) {
    throw new Error(`Workflow job ${name} was not found.`);
  }

  const remaining = workflow.slice(start + startMarker.length);
  const nextJob = remaining.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return nextJob === -1 ? remaining : remaining.slice(0, nextJob);
};

describe('release workflow contracts', () => {
  it('uses the published bridge for the browser rollback rehearsal', () => {
    const browsersJob = extractJob('browsers');

    expect(browsersJob).toContain(
      'scripts/rehearse-data-rollback.mjs --require-published --skip-candidate-build'
    );
  });

  it('requires an explicit choice of checkout or an exact registry RC for Detox', () => {
    expect(detoxWorkflow).toMatch(
      /package_spec:\n\s+description:.*checkout.*localspace@\d+\.\d+\.\d+-rc\.\d+.*\n\s+required: true/
    );
    expect(detoxWorkflow).toContain('PACKAGE_SPEC: ${{ inputs.package_spec }}');
    expect(detoxWorkflow).toContain('args=(--package-spec "$PACKAGE_SPEC")');
    expect(detoxWorkflow).toMatch(
      /if \[\[ "\$PACKAGE_SPEC" == checkout \]\]; then\s+args=\(--from-checkout\)\s+fi/
    );
    expect(detoxWorkflow).toMatch(
      /if \[\[ "\$PACKAGE_SPEC" == checkout \]\]; then\s+args=\(--candidate-commit "\$GITHUB_SHA"\)\s+fi/
    );
  });

  it('installs and verifies the requested tarball before running iOS Detox', () => {
    expect(detoxWorkflow).toContain('scripts/prepare-detox-rc.mjs');
    expect(detoxWorkflow).toContain('--expected-commit "$GITHUB_SHA"');
    expect(detoxWorkflow).toContain(
      'pnpm --filter localspace-detox-fixture add --save-exact "$RC_TARBALL"'
    );
    expect(detoxWorkflow).toContain('scripts/verify-detox-rc-install.mjs');
    const verification = detoxWorkflow.indexOf(
      'scripts/verify-detox-rc-install.mjs'
    );
    expect(detoxWorkflow.indexOf('pnpm run test:ios:detox')).toBeGreaterThan(
      verification
    );
    expect(detoxWorkflow).not.toContain('pnpm run build\n');
    expect(detoxWorkflow).not.toContain('app_exists');
  });

  it('keeps npm publication on the exact OIDC release path', () => {
    expect(publishWorkflow).toMatch(
      /permissions:\n\s+contents: read\n\s+id-token: write/
    );
    expect(publishWorkflow).toMatch(
      /uses: actions\/checkout@v\d+\n\s+with:\n\s+fetch-depth: 0/
    );
    expect(publishWorkflow).toMatch(
      /uses: actions\/setup-node@v\d+\n\s+with:\n\s+node-version: '24'\n\s+package-manager-cache: false/
    );
    expect(publishWorkflow).toContain(
      'RELEASE_TAG: ${{ github.event.release.tag_name }}'
    );
    expect(publishWorkflow).toContain(
      'scripts/verify-release-identity.mjs --require-oidc --require-unpublished'
    );
    expect(publishWorkflow).not.toMatch(/registry-url|NODE_AUTH_TOKEN/);

    const rollbackGate = publishWorkflow.indexOf(
      'scripts/rehearse-data-rollback.mjs --require-published'
    );
    const publish = publishWorkflow.indexOf(
      'npm publish --provenance --access public'
    );
    expect(rollbackGate).toBeGreaterThan(-1);
    expect(publish).toBeGreaterThan(rollbackGate);
    expect(publishWorkflow.slice(publish)).not.toContain('run:');
  });
});
