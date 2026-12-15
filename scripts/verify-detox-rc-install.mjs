import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    fixture: { type: 'string' },
    metadata: { type: 'string' },
    'candidate-commit': { type: 'string' },
  },
  strict: true,
});

assert.ok(values.fixture, '--fixture is required.');
assert.ok(values.metadata, '--metadata is required.');

const fixtureDirectory = realpathSync(path.resolve(values.fixture));
const metadataPath = realpathSync(path.resolve(values.metadata));
const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
if (values['candidate-commit'] !== undefined) {
  assert.equal(metadata.source, 'checkout');
  assert.equal(metadata.gitCommit, values['candidate-commit']);
  assert.match(metadata.version, /^\d+\.\d+\.\d+$/);
} else {
  assert.notEqual(metadata.source, 'checkout');
  assert.match(
    metadata.version,
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-rc\.(?:0|[1-9]\d*)$/
  );
}
assert.match(metadata.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
assert.match(metadata.shasum, /^[a-f0-9]{40}$/);
assert.match(metadata.gitCommit, /^[a-f0-9]{40}$/);
assert.equal(metadata.name, 'localspace');
const fixturePackageJsonPath = path.join(fixtureDirectory, 'package.json');
const fixturePackageJson = JSON.parse(
  readFileSync(fixturePackageJsonPath, 'utf8')
);

const dependencySpecifier = fixturePackageJson.dependencies?.localspace;
assert.match(
  dependencySpecifier,
  /^file:/,
  'Detox fixture must replace workspace:* with the prepared RC tarball.'
);
const dependencyPath = dependencySpecifier.slice('file:'.length);
const dependencyTarballPath = realpathSync(
  path.isAbsolute(dependencyPath)
    ? dependencyPath
    : path.resolve(fixtureDirectory, dependencyPath)
);
assert.equal(
  dependencyTarballPath,
  realpathSync(metadata.tarballPath),
  'Detox fixture does not reference the integrity-checked RC tarball.'
);

const bytes = readFileSync(dependencyTarballPath);
assert.equal(
  'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  metadata.integrity,
  'The tarball changed after preparation.'
);

const fixtureRequire = createRequire(fixturePackageJsonPath);
const installedPackageJsonPath = realpathSync(
  fixtureRequire.resolve('localspace/package.json')
);
const installedPackageRoot = path.dirname(installedPackageJsonPath);
const repositoryRoot = realpathSync(path.resolve(fixtureDirectory, '../..'));
assert.notEqual(
  installedPackageRoot,
  repositoryRoot,
  'Detox resolved the workspace package instead of the RC tarball.'
);

const installedPackageJson = JSON.parse(
  readFileSync(installedPackageJsonPath, 'utf8')
);
assert.equal(installedPackageJson.name, 'localspace');
assert.equal(installedPackageJson.version, metadata.version);
assert.ok(installedPackageJson.exports?.['./react-native']);
for (const requiredFile of [
  'dist/index.cjs',
  'dist/index.esm.js',
  'dist/react-native.cjs',
  'dist/react-native.esm.js',
  'dist/react-native.d.ts',
  'dist/react-native.d.cts',
]) {
  const installed = path.join(installedPackageRoot, requiredFile);
  assert.ok(
    existsSync(installed),
    `Missing ${requiredFile} in installed package.`
  );
  const packed = execFileSync('tar', [
    '-xOf',
    dependencyTarballPath,
    `package/${requiredFile}`,
  ]);
  assert.ok(
    packed.equals(readFileSync(installed)),
    `Installed ${requiredFile} differs from the prepared tarball.`
  );
}

console.log(
  `Verified installed localspace@${metadata.version} from ${dependencyTarballPath}; integrity ${metadata.integrity}.`
);
