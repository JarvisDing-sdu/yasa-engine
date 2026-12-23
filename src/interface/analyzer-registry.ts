/* eslint-disable import/no-commonjs -- Analyzer classes and their optional native dependencies load on demand. */
import type { Command, OptionValues } from 'commander'
import { cFamilyProject } from './c-family-options'

interface Registration {
  name: string
  load(): new (options: any) => any
}

interface EngineRegistration extends Registration {
  language: string
  isDefault?: boolean
}

/** A project may own its configuration and output while its workers use ordinary Engine analyzers. */
export interface ProjectRegistration extends EngineRegistration {
  projectAliases?: readonly string[]
  match(language: string | undefined, args: string[]): 'project' | 'export' | undefined
  validateStandalone(language: string | undefined, args: string[]): string | undefined
  configure(program: Command, exporting: boolean): void
  options(directory: string | null, options: OptionValues): object
  exportAst(options: OptionValues): Promise<void>
  publish(result: any, print: (line: string) => void): void
}

type AnalyzerRegistration = EngineRegistration | ProjectRegistration

// Framework-specific and worker-only analyzers never replace the language default.
const registrations: AnalyzerRegistration[] = [
  {
    name: 'JavaScriptAnalyzer',
    language: 'javascript',
    isDefault: true,
    load: () => require('../engine/analyzer/javascript/common/js-analyzer'),
  },
  {
    name: 'EggAnalyzer',
    language: 'javascript',
    load: () => require('../engine/analyzer/javascript/egg/egg-analyzer'),
  },
  {
    name: 'JavaAnalyzer',
    language: 'java',
    isDefault: true,
    load: () => require('../engine/analyzer/java/common/java-analyzer'),
  },
  { name: 'SpringAnalyzer', language: 'java', load: () => require('../engine/analyzer/java/spring/spring-analyzer') },
  {
    name: 'GoAnalyzer',
    language: 'golang',
    isDefault: true,
    load: () => require('../engine/analyzer/golang/common/go-analyzer'),
  },
  {
    name: 'PythonAnalyzer',
    language: 'python',
    isDefault: true,
    load: () => require('../engine/analyzer/python/common/python-analyzer'),
  },
  {
    name: 'PhpAnalyzer',
    language: 'php',
    isDefault: true,
    load: () => require('../engine/analyzer/php/common/php-analyzer'),
  },
  {
    name: 'CAnalyzer',
    language: 'c',
    isDefault: true,
    load: () => require('../engine/analyzer/c-family/c/c-analyzer'),
  },
  {
    name: 'CppAnalyzer',
    language: 'cpp',
    isDefault: true,
    load: () => require('../engine/analyzer/c-family/cpp/cpp-analyzer'),
  },
  cFamilyProject,
]

const engines = new Map<string, EngineRegistration>()
const defaults = new Map<string, string>()
const projects: ProjectRegistration[] = []
for (const entry of registrations) {
  engines.set(entry.name, entry)
  if (entry.isDefault) defaults.set(entry.language, entry.name)
  if ('match' in entry) projects.push(entry)
}

/**
 * Resolve an explicit analyzer or a framework selected by automatic detection.
 * @param name Analyzer class name.
 * @returns {EngineRegistration | undefined} Registration shared by the project and its workers.
 */
export function engineAnalyzer(name: string): EngineRegistration | undefined {
  return engines.get(name)
}

/**
 * Resolve the language for an explicit analyzer, including single-file export.
 * @param name Analyzer class name.
 * @returns {string | undefined} Language understood by the Engine.
 */
export function analyzerLanguage(name: string): string | undefined {
  return engines.get(name)?.language
}

/**
 * Resolve the fallback when framework detection has no match.
 * @param language Normalized parser language.
 * @returns {string | undefined} Default analyzer class name.
 */
export function defaultAnalyzer(language: string): string | undefined {
  return defaults.get(language)
}

/**
 * Inspect routing flags without initializing Engine globals. Commander validates
 * actual option values after the registered project has added its options.
 * @param args Arguments preceding positional paths.
 * @returns {object} Project selection or ordinary Engine mode.
 */
export function scanTarget(args: string[]) {
  const end = args.indexOf('--')
  const optionArgs = end < 0 ? args : args.slice(0, end)
  let selectedLanguage: string | undefined
  let selectedAnalyzer: string | undefined
  for (let index = 0; index < optionArgs.length; index++) {
    const arg = optionArgs[index]
    if (arg === '--language') selectedLanguage = optionArgs[++index]
    else if (typeof arg === 'string' && arg.startsWith('--language='))
      selectedLanguage = arg.slice('--language='.length)
    else if (arg === '--analyzer') selectedAnalyzer = optionArgs[++index]
    else if (typeof arg === 'string' && arg.startsWith('--analyzer='))
      selectedAnalyzer = arg.slice('--analyzer='.length)
  }
  let standaloneError: string | undefined
  for (const project of projects) {
    const mode = project.match(selectedLanguage, optionArgs)
    // A worker selects the same class explicitly but receives bound units.
    // Only project-only aliases may force build mode without compile flags.
    if (mode || (selectedAnalyzer && project.projectAliases?.includes(selectedAnalyzer))) {
      return { selectedLanguage, project, compilerDump: mode === 'export', standaloneError: undefined }
    }
    standaloneError ??= project.validateStandalone(selectedLanguage, optionArgs)
  }
  return { selectedLanguage, project: undefined, compilerDump: false, standaloneError }
}
