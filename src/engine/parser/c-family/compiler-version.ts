import * as fs from 'fs'
import * as path from 'path'

type VersionOutput = { stdout: string; stderr: string }
type Probe = () => Promise<VersionOutput>

// Resolve like execFile, including relative PATH entries. A script may delegate to
// another compiler using mutable configuration outside the declared environment.
export function executableKey(driver: string, cwd: string, env: NodeJS.ProcessEnv): unknown[] | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  if (!driver.includes('/') && env.PATH === undefined) return
  const directories = driver.includes('/') ? [''] : env.PATH!.split(path.delimiter)
  for (const directory of directories) {
    // Let the OS traverse symlinks before ".."; path.resolve would collapse it first.
    const candidate = directory ? directory + '/' + driver : driver
    const file = path.isAbsolute(candidate) ? candidate : cwd + '/' + candidate
    let stat: fs.BigIntStats
    try {
      fs.accessSync(file, fs.constants.X_OK)
      stat = fs.statSync(file, { bigint: true })
      if (!stat.isFile()) continue
    } catch (error: any) {
      if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) continue
      return
    }
    try {
      const fd = fs.openSync(file, 'r')
      const magic = Buffer.alloc(4)
      try {
        fs.readSync(fd, magic, 0, 4, 0)
      } finally {
        fs.closeSync(fd)
      }
      if (
        ![
          '7f454c46',
          'feedface',
          'cefaedfe',
          'feedfacf',
          'cffaedfe',
          'cafebabe',
          'bebafeca',
          'cafebabf',
          'bfbafeca',
        ].includes(magic.toString('hex'))
      )
        return
      return [file, fs.realpathSync.native(file), String(stat.dev), String(stat.ino), String(stat.size), String(stat.ctimeNs)]
    } catch {
      // The first executable is the one execFile selects, even when we cannot identify it.
      return
    }
  }
}

/** One cache per mixed scan; a failure may always be retried. */
export class CompilerVersionCache {
  private readonly probes = new Map<string, Promise<VersionOutput>>()

  query(driver: string, cwd: string, env: NodeJS.ProcessEnv, timeout: number, probe: Probe): Promise<VersionOutput> {
    const binary = executableKey(driver, cwd, env)
    if (!binary) return probe()
    const key = JSON.stringify([
      driver,
      cwd,
      binary,
      timeout,
      Object.keys(env)
        .sort()
        .map((k) => [k, env[k]]),
    ])
    const previous = this.probes.get(key)
    if (previous) return previous
    const pending = probe().then(
      (result) => {
        if (!/clang version|Apple clang/i.test(result.stdout)) this.probes.delete(key)
        return result
      },
      (error) => {
        this.probes.delete(key)
        throw error
      }
    )
    this.probes.set(key, pending)
    return pending
  }
}
