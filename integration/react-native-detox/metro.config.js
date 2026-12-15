const path = require('node:path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

// pnpm hoists React Native, its Babel helpers and the installed tarball to
// the workspace root. Metro must index the containing workspace as well.
module.exports = mergeConfig(getDefaultConfig(__dirname), {
  watchFolders: [path.resolve(__dirname, '../..')],
});
