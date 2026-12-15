# Localspace React Native Detox Fixture

This is a real React Native fixture app used by the manual release workflow:

- `.github/workflows/detox-mobile.yml`

It exercises the installed `localspace/react-native` tarball on an iOS
simulator. The job builds a candidate from the selected commit or verifies
an exact release candidate downloaded from the npm registry.

## What This App Tests

- `createReactNativeInstance()` with real `@react-native-async-storage/async-storage`
- basic write/read smoke path through localspace
- iOS Detox boot + interaction flow when manually dispatched
- Android Detox path for local/manual verification

## Detox Configurations

- `ios.sim.release`
- `android.emu.release`

## Local Commands

Build localspace first (from repository root):

```bash
pnpm install
pnpm run build
```

Then install fixture dependencies (from repository root):

```bash
pnpm --filter localspace-detox-fixture install --prod=false
```

The iOS fixture uses the prebuilt React Native core and dependencies for the
locked version. CocoaPods downloads them from Maven Central. Run the following
commands from the repository root with Xcode and applesimutils installed.

```bash
cd integration/react-native-detox
pnpm exec detox build-framework-cache
bundle install
cd ios && bundle exec pod install && cd ..
pnpm run build:ios:detox
pnpm run test:ios:detox
```

Run Android:

```bash
pnpm run build:android:detox
pnpm run test:android:detox
```

## Workflow Notes

- GitHub workflow uses this directory as `DETOX_APP_DIR`.
- To test a commit before publishing, dispatch the workflow with
  `package_spec=checkout`. It builds a clean checkout and packs it locally.
  This path does not publish to npm or prove registry provenance.
- To certify an existing registry RC, supply its exact specifier, such as
  `localspace@3.1.0-rc.1`, at the matching commit. This path also checks
  npm integrity, provenance and gitHead. Ranges and dist-tags are rejected.
- Both paths replace the `workspace:*` link with the tarball and verify the
  installed files against the archive. The artifact records its source,
  version, integrity and commit.
- Android Detox can still be run locally with the commands above.
- The iOS job installs `applesimutils` on macOS 26. It uses arm64 by default.
  Select `use_intel` to run the same checks on an Intel host if GitHub
  reports limited arm64 capacity.
