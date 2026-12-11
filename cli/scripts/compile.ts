#!/usr/bin/env bun
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cliRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const entryPoint = join(cliRoot, "bin", "mem.ts");
const binaryName = process.platform === "win32" ? "mem.exe" : "mem";
const distBinary = join(cliRoot, "dist", binaryName);

function adhocCodesignIfDarwin(targetPath: string): void {
  if (process.platform !== "darwin") return;
  const sign = Bun.spawnSync(["codesign", "--force", "--sign", "-", targetPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (sign.exitCode !== 0) {
    const errText = sign.stderr.toString("utf8").trim();
    throw new Error(`codesign failed for ${targetPath}: ${errText}`);
  }
}

export function compileStandaloneBinary(outFile = distBinary): string {
  mkdirSync(dirname(outFile), { recursive: true });
  // Compile to a fresh temporary path first so macOS never caches an invalid Mach-O vnode signature
  const stagingFile = `${outFile}.${crypto.randomUUID()}.tmp`;
  try {
    const build = Bun.spawnSync(
      ["bun", "build", entryPoint, "--compile", `--outfile=${stagingFile}`],
      {
        cwd: cliRoot,
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    if (build.exitCode !== 0) {
      throw new Error(`bun build --compile exited with code ${build.exitCode}`);
    }
    chmodSync(stagingFile, 0o755);
    adhocCodesignIfDarwin(stagingFile);
    renameSync(stagingFile, outFile);
    return outFile;
  } catch (error) {
    if (existsSync(stagingFile)) {
      rmSync(stagingFile, { force: true });
    }
    throw error;
  }
}

export function resolveInstallDestination(): {
  installDir: string;
  destination: string;
} {
  const installDir =
    process.env.MEM_INSTALL_DIR?.trim() || join(homedir(), ".local", "bin");
  return {
    installDir,
    destination: join(installDir, binaryName),
  };
}

export function installGlobalBinary(compiledPath: string): string {
  const { installDir, destination } = resolveInstallDestination();
  mkdirSync(installDir, { recursive: true });

  const stagingDest = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    copyFileSync(compiledPath, stagingDest);
    chmodSync(stagingDest, 0o755);
    adhocCodesignIfDarwin(stagingDest);
    renameSync(stagingDest, destination);
  } catch (error) {
    if (existsSync(stagingDest)) {
      rmSync(stagingDest, { force: true });
    }
    throw error;
  }

  const sizeMb = (statSync(destination).size / (1024 * 1024)).toFixed(1);
  console.log(`Installed standalone mem executable (${sizeMb} MB) to ${destination}`);

  const pathEntries = (process.env.PATH ?? "").split(
    process.platform === "win32" ? ";" : ":",
  );
  if (!pathEntries.map((p) => resolve(p || ".")).includes(resolve(installDir))) {
    console.log(
      `Add ${installDir} to your PATH if needed:\n  export PATH="${installDir}:$PATH"`,
    );
  }

  return destination;
}

export function uninstallGlobalBinary(): void {
  const { destination } = resolveInstallDestination();
  if (existsSync(destination)) {
    rmSync(destination, { force: true });
    console.log(`Removed ${destination}`);
  } else {
    console.log(`No installed binary found at ${destination}`);
  }
}

if (import.meta.main) {
  if (process.argv.includes("--uninstall")) {
    uninstallGlobalBinary();
  } else {
    const shouldInstall = process.argv.includes("--install");
    const compiled = compileStandaloneBinary();
    if (shouldInstall) {
      installGlobalBinary(compiled);
    } else {
      console.log(`Compiled standalone executable: ${compiled}`);
    }
  }
}
