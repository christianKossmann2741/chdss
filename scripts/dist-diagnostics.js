// Builds the diagnostics variant of the Windows portable executable: the same application with one
// flag in its packaged package.json (see src/diagnostics.js), under its own file name. Everything
// else comes from the "build" section of package.json.
import builder from 'electron-builder';

const { build, Platform, Arch } = builder;
const artifacts = await build({
  targets: Platform.WINDOWS.createTarget('portable', Arch.x64),
  config: { extraMetadata: { chdssBuild: 'diagnostics' }, artifactName: 'CHDSS-${version}-Windows-Portable-Diagnostics.${ext}' }
});
for (const artifact of artifacts) console.log(`Built ${artifact}`);
