import { redactSensitiveErrorText } from './gemini/errorPayload';

export const LogLevel = {
  ERROR: 0,
  WARN: 1,
  INFO: 2,
  DEBUG: 3,
} as const;

export type LogLevel = (typeof LogLevel)[keyof typeof LogLevel];

interface LoggerConfig {
  level: LogLevel;
  enableInProduction: boolean;
  sanitizeErrors: boolean;
}

class Logger {
  private readonly isDevelopment = process.env.NODE_ENV === 'development';
  private config: LoggerConfig;

  constructor() {
    this.config = {
      level: this.isDevelopment ? LogLevel.DEBUG : LogLevel.ERROR,
      enableInProduction: false,
      sanitizeErrors: true,
    };
  }

  private shouldLog(level: LogLevel): boolean {
    return (this.isDevelopment || this.config.enableInProduction) && level <= this.config.level;
  }

  private sanitizeText(text: string): string {
    const redacted = redactSensitiveErrorText(text);
    return !this.isDevelopment && this.config.sanitizeErrors
      ? redacted.replace(/\/[\w\-/. ]+\.(ts|tsx|js|jsx)/gu, '[file]')
      : redacted;
  }

  private sanitizeError(error: unknown): string {
    if (!this.config.sanitizeErrors) return redactSensitiveErrorText(String(error));
    if (error instanceof Error) return this.sanitizeText(error.message);
    return 'An error occurred';
  }

  private write(level: string, message: string, args: unknown[]): void {
    const prefix = `[${new Date().toISOString()}] [${level}]`;
    const sanitizedArgs = args.map((arg) => (
      arg instanceof Error
        ? this.sanitizeError(arg)
        : typeof arg === 'string'
          ? redactSensitiveErrorText(arg)
          : arg
    ));
    // stdout is reserved for CLI results and MCP frames in every environment.
    console.error(prefix, redactSensitiveErrorText(message), ...sanitizedArgs);
  }

  error(message: string, error?: unknown, ...args: unknown[]): void {
    if (this.shouldLog(LogLevel.ERROR)) {
      this.write('ERROR', message, [error ? this.sanitizeError(error) : '', ...args]);
    }
  }

  warn(message: string, ...args: unknown[]): void {
    if (this.shouldLog(LogLevel.WARN)) this.write('WARN', message, args);
  }

  info(message: string, ...args: unknown[]): void {
    if (this.shouldLog(LogLevel.INFO)) this.write('INFO', message, args);
  }

  debug(message: string, ...args: unknown[]): void {
    if (this.shouldLog(LogLevel.DEBUG)) this.write('DEBUG', message, args);
  }

  configure(config: Partial<LoggerConfig>): void {
    this.config = { ...this.config, ...config };
  }
}

export const logger = new Logger();
export default logger;
