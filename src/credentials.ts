import { readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

/** A path as written in the settings: "~/..." is the home folder of the user Homebridge runs as. */
export function expandHome(p: string): string {
  return p.startsWith('~/') || p.startsWith('~\\') ? path.join(homedir(), p.slice(2)) : p;
}

/**
 * Whether every user of this computer can read the file. Group-readable is fine: a secret shared
 * with the Homebridge user's group (for example root:homebridge, mode 640) is a deliberate setup.
 */
export function worldReadable(file: string): boolean {
  return process.platform !== 'win32' && (statSync(file).mode & 0o004) !== 0;
}

export interface SecretFile {
  /** The secret, trimmed; empty when the file can't be used. */
  value: string;
  /** Why the file can't be used: no login then, and no falling back to another value. */
  problem?: string;
  /** The file works, but other users can read it. */
  warning?: string;
}

/**
 * Read a secret (a password) from a file of its own. The setting's value is never repeated in a
 * problem: a secret pasted into the file setting by mistake must not end up in the log.
 */
export function readSecretFile(setting: string, configured: string): SecretFile {
  const file = expandHome(configured.trim());
  if (!path.isAbsolute(file)) {
    return {
      value: '',
      problem: `${setting} must be the full path of a file (starting with / or ~/)`,
    };
  }
  let value: string;
  try {
    value = readFileSync(file, 'utf8').trim();
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    const why =
      code === 'ENOENT'
        ? 'no such file'
        : code === 'EACCES'
          ? 'permission denied for the user Homebridge runs as'
          : (code ?? 'unknown error');
    return { value: '', problem: `${setting} ${file} can't be read (${why})` };
  }
  if (!value) {
    return { value: '', problem: `${setting} ${file} is empty` };
  }
  let warning: string | undefined;
  try {
    if (worldReadable(file)) {
      warning = `${setting} ${file} can be read by other users of this computer; make it private with: chmod 600 ${file}`;
    }
  } catch {
    // Read a moment ago; a failing stat now changes nothing about the value.
  }
  return { value, warning };
}
