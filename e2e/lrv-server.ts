import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** The lrv binary under test: `LRV_BIN` (relative to the repo root) or the debug build. */
export const LRV_BIN = (() => {
  const bin = process.env.LRV_BIN;
  if (bin) {
    return path.isAbsolute(bin) ? bin : path.resolve(__dirname, '..', bin);
  }
  return path.resolve(__dirname, '../target/debug/lrv');
})();

/** Environment that keeps lrv's config, server discovery files and comment DB under `dir`. */
export function lrvEnv(dir: string, extra: Record<string, string> = {}) {
  return {
    ...process.env,
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    LRV_SERVER_DIR: path.join(dir, 'servers'),
    LRV_COMMENT_DB: path.join(dir, 'comments.db'),
    ...extra,
  } as NodeJS.ProcessEnv & Record<'XDG_CONFIG_HOME' | 'LRV_SERVER_DIR' | 'LRV_COMMENT_DB', string>;
}

/** `git diff HEAD` in `repo`, for piping to lrv. */
export function gitDiff(repo: string): string {
  return execFileSync('git', ['diff', 'HEAD'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 30 });
}

export interface LrvServer {
  child: ChildProcess;
  url: string;
  /** Everything lrv has printed to stdout so far. */
  stdout(): string;
  /** SIGTERM, then SIGKILL if lrv hasn't exited after 2s. */
  stop(): Promise<void>;
}

export interface StartOptions {
  cwd: string;
  /** Defaults to `LRV_BIN`. */
  bin?: string;
  /** Defaults to `lrvEnv(cwd)`. */
  env?: NodeJS.ProcessEnv;
  /** Written to lrv's stdin, e.g. a diff. */
  stdin?: string;
  /** File that receives a copy of lrv's stdout and stderr. */
  log?: string;
  timeout?: number;
}

/** Start lrv with `--no-open --port 0` and wait for it to print its URL. */
export async function startLrv(args: string[], options: StartOptions): Promise<LrvServer> {
  const { cwd, bin = LRV_BIN, env = lrvEnv(cwd), stdin, log, timeout = 15000 } = options;
  const child = spawn(bin, ['--no-open', '--port', '0', ...args], {
    cwd,
    env,
    stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const tee = (text: string) => {
    if (log) {
      fs.appendFileSync(log, text);
    }
  };
  child.stdout!.on('data', (data: Buffer) => {
    stdout += data.toString();
    tee(data.toString());
  });
  child.stderr!.on('data', (data: Buffer) => {
    stderr += data.toString();
    tee(data.toString());
  });
  if (stdin !== undefined) {
    child.stdin!.end(stdin);
  }

  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const stop = async () => {
    if (exited()) {
      return;
    }
    const closed = new Promise((resolve) => child.once('close', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
    await closed;
    clearTimeout(timer);
  };

  const url = await new Promise<string>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.stderr!.off('data', onData);
      child.off('error', fail);
      child.off('exit', onExit);
    };
    const fail = (error: Error) => {
      cleanup();
      if (!exited()) {
        child.kill('SIGKILL');
      }
      reject(error);
    };
    const onData = () => {
      // lrv prints each listening URL on a line of its own.
      const match = stderr.match(/^http:\/\/\S+:\d+$/m);
      if (match) {
        cleanup();
        resolve(match[0]);
      }
    };
    const onExit = (code: number | null) =>
      fail(new Error(`lrv exited ${code} before listening: ${stderr}`));
    const timer = setTimeout(() => fail(new Error(`lrv startup timeout: ${stderr}`)), timeout);
    child.stderr!.on('data', onData);
    child.on('error', fail);
    child.on('exit', onExit);
  });

  return { child, url, stdout: () => stdout, stop };
}
