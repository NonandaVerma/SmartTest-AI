import pc from 'picocolors';

export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

const LEVEL_ORDER: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

export interface Logger {
  error(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  debug(message: string, detail?: unknown): void;
  trace(message: string, detail?: unknown): void;
  /** Stage banner, e.g. "[04/11] Deep Source Code Analysis". */
  stage(index: number, total: number, title: string): void;
  success(message: string): void;
  child(scope: string): Logger;
}

class ConsoleLogger implements Logger {
  constructor(
    private readonly level: LogLevel,
    private readonly scope?: string,
  ) {}

  private enabled(level: LogLevel): boolean {
    return LEVEL_ORDER[level] <= LEVEL_ORDER[this.level];
  }

  private prefix(): string {
    return this.scope ? pc.dim(`[${this.scope}] `) : '';
  }

  private emit(level: LogLevel, tag: string, message: string, detail?: unknown): void {
    if (!this.enabled(level)) return;
    const line = `${tag} ${this.prefix()}${message}`;
    const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    stream.write(line + '\n');
    if (detail !== undefined && this.enabled('debug')) {
      const rendered = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
      stream.write(pc.dim(indent(rendered, 4)) + '\n');
    }
  }

  error(message: string, detail?: unknown): void {
    this.emit('error', pc.red('✖'), message, detail);
  }
  warn(message: string, detail?: unknown): void {
    this.emit('warn', pc.yellow('⚠'), message, detail);
  }
  info(message: string, detail?: unknown): void {
    this.emit('info', pc.blue('·'), message, detail);
  }
  debug(message: string, detail?: unknown): void {
    this.emit('debug', pc.dim('»'), message, detail);
  }
  trace(message: string, detail?: unknown): void {
    this.emit('trace', pc.dim('·'), message, detail);
  }
  success(message: string): void {
    this.emit('info', pc.green('✔'), message);
  }

  stage(index: number, total: number, title: string): void {
    if (!this.enabled('info')) return;
    const counter = pc.dim(`[${String(index).padStart(2, '0')}/${total}]`);
    process.stdout.write(`\n${counter} ${pc.bold(pc.cyan(title))}\n`);
  }

  child(scope: string): Logger {
    return new ConsoleLogger(this.level, this.scope ? `${this.scope}:${scope}` : scope);
  }
}

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return text
    .split('\n')
    .map((line) => pad + line)
    .join('\n');
}

export function createLogger(level: LogLevel = 'info', scope?: string): Logger {
  return new ConsoleLogger(level, scope);
}

/** Discards everything. Used by tests and by programmatic embedding. */
export const silentLogger: Logger = createLogger('silent');
