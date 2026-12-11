import { stableId } from '../core/ids';
import type { AuditEvent, PromptInjectionFinding, SecretFinding, SecurityReport } from '../core/types';
import type { PlatformConfig } from '../core/config';

/**
 * Cross-cutting governance state for a run.
 *
 * Collects what the platform touched, what it redacted, and what it refused to
 * send outside the process, so the run can be audited after the fact. Modules
 * 01-11 push findings in here; Module 11 writes the report out.
 */
export class SecurityContext {
  private readonly secrets: SecretFinding[] = [];
  private readonly injections: PromptInjectionFinding[] = [];
  private readonly withheld = new Set<string>();
  private readonly events: AuditEvent[] = [];
  private sequence = 0;

  constructor(
    private readonly runId: string,
    private readonly config: PlatformConfig,
    private readonly actor: string = 'pipeline',
  ) {}

  recordSecrets(findings: SecretFinding[]): void {
    this.secrets.push(...findings);
  }

  recordInjections(findings: PromptInjectionFinding[]): void {
    this.injections.push(...findings);
  }

  /** Marks a file whose contents never left the process. */
  withhold(file: string, reason: string): void {
    this.withheld.add(file);
    this.audit('file.withheld', file, { reason });
  }

  audit(action: string, target?: string, detail?: Record<string, unknown>): void {
    if (!this.config.security.auditLog) return;
    this.sequence++;
    this.events.push({
      event_id: stableId('AUD', this.runId, String(this.sequence), action),
      at: new Date().toISOString(),
      actor: this.actor,
      action,
      target,
      detail,
    });
  }

  get secretCount(): number {
    return this.secrets.length;
  }

  get injectionCount(): number {
    return this.injections.length;
  }

  /** Files Module 01 should refuse to read because they are credential stores. */
  excludedFiles(): string[] {
    return [...new Set(this.secrets.filter((s) => s.action === 'file-excluded').map((s) => s.file))];
  }

  buildReport(): SecurityReport {
    const provider = this.config.llm.provider;
    return {
      run_id: this.runId,
      secrets: this.secrets,
      prompt_injection: this.injections,
      withheld_files: [...this.withheld].sort(),
      llm_data_policy: {
        provider,
        // The heuristic provider runs in-process, so nothing leaves the machine.
        sends_source_excerpts: provider !== 'heuristic' && !this.config.security.offlineOnly,
        redaction_applied: this.config.security.redactSecrets,
        max_excerpt_lines: this.config.testIntelligence.maxExcerptLinesPerPacket,
      },
      audit_events: this.events,
    };
  }
}
