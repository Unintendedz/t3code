#!/usr/bin/env node
// Sign a locally packaged macOS .app bundle with a self-signed Code Signing identity so
// macOS TCC keeps permissions across rebuilds (stable certificate-root Designated Requirement).
// Usage: node scripts/fork-sign-local.mjs <path-to.app> [identity]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { sign as signApplication } from "@electron/osx-sign";

const DATA_DIRECTORIES = [
  "/Contents/Resources/server-compile-cache/",
  "/Contents/Resources/app.asar.unpacked/apps/server/dist/client/assets/",
];

const MACH_O_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachO(file) {
  const descriptor = NodeFS.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    return (
      NodeFS.readSync(descriptor, magic, 0, 4, 0) === 4 && MACH_O_MAGICS.has(magic.readUInt32BE())
    );
  } finally {
    NodeFS.closeSync(descriptor);
  }
}

function isSealedDataFile(file) {
  return DATA_DIRECTORIES.some((directory) => file.includes(directory)) && !isMachO(file);
}

const appArg = process.argv[2];
const identity =
  process.argv[3] || process.env.T3CODE_LOCAL_SIGN_IDENTITY || "T3 Code Privacy Local";

if (!appArg) {
  console.error("Usage: node scripts/fork-sign-local.mjs <path-to.app> [identity]");
  process.exit(1);
}

const appPath = NodePath.resolve(appArg);
if (!NodeFS.existsSync(appPath)) {
  console.error(`App bundle not found: ${appPath}`);
  process.exit(1);
}

const startedAt = Date.now();
console.log(`Signing ${appPath} with identity "${identity}"...`);

await signApplication({
  app: appPath,
  platform: "darwin",
  identity,
  identityValidation: false,
  preAutoEntitlements: false,
  preEmbedProvisioningProfile: false,
  batchCodesignCalls: true,
  strictVerify: true,
  optionsForFile: () => ({
    hardenedRuntime: false,
    timestamp: "none",
  }),
  ignore: (file) => isSealedDataFile(file),
});

NodeChildProcess.execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], {
  stdio: "inherit",
});
const requirements = NodeChildProcess.execFileSync("codesign", ["-dr", "-", appPath], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
}).trim();

const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`Signed and verified in ${elapsedSec}s.`);
console.log(requirements);
