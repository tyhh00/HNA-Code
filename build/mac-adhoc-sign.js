// Force a VALID ad-hoc code signature on the packaged macOS .app.
//
// Why: without a paid Apple Developer certificate, electron-builder (with `mac.identity: null`)
// skips signing, but the linker still stamps a bare ad-hoc CodeDirectory on the main executable
// that DECLARES sealed resources which were never written. macOS reads that mismatch as a *damaged*
// bundle and refuses to launch it outright — the un-bypassable "HNA-Code is not safe, it will be
// moved to the Trash" dialog, even after clearing quarantine.
//
// A proper `codesign --force --deep --sign -` seals the whole bundle (executable + Frameworks +
// helpers) into a self-consistent ad-hoc signature. The kernel then accepts it: the app launches
// after the user clears quarantine (right-click Open / `xattr -dr com.apple.quarantine`). This needs
// NO certificate and NO notarization — it just turns "damaged" into the normal "unidentified
// developer" prompt users can get past. For a universal build this runs on the merged app, so both
// the arm64 and x64 slices are covered.
//
// It fails loud: a codesign or verify error aborts the build, so we can never ship a broken DMG.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function macAdhocSign(context) {
  if (context.electronPlatformName !== 'darwin') return; // win/linux: nothing to do
  // A universal build packs each arch into a `*-temp` dir, then @electron/universal lipo-merges them
  // — and that merge REQUIRES the non-binary files (incl. _CodeSignature/CodeResources) to be
  // byte-identical across slices. Signing a temp build first makes them differ and aborts the merge.
  // So skip the intermediates and sign only the final merged app (afterPack fires again for it).
  if (context.appOutDir.includes('-temp')) return;
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const run = (args) => execFileSync('codesign', args, { stdio: 'inherit' });
  console.log(`[mac-adhoc-sign] ad-hoc signing ${appPath}`);
  // --deep signs nested code inside-out; --timestamp=none because ad-hoc can't (and needn't) reach
  // Apple's timestamp server. --force replaces the broken linker stub.
  run(['--force', '--deep', '--sign', '-', '--timestamp=none', appPath]);
  // Prove the signature is self-consistent before it ever reaches a DMG.
  run(['--verify', '--deep', '--strict', '--verbose=2', appPath]);
  console.log('[mac-adhoc-sign] signature verified');
};
