export interface ApprovalRequest {
  action: 'patch' | 'deploy' | 'rollback' | 'replay' | 'submit';
  rationale: string;
  payload: Record<string, unknown>;
}

export interface ApprovalDecision {
  approved: boolean;
  approvedBy: string;
  reason?: string;
}

export interface ApprovalSink {
  request(req: ApprovalRequest): Promise<ApprovalDecision>;
}

export class AutoApprovalSink implements ApprovalSink {
  constructor(private readonly approver = 'auto') {}
  async request(_req: ApprovalRequest): Promise<ApprovalDecision> {
    return { approved: true, approvedBy: this.approver, reason: 'auto-approve mode' };
  }
}

export class DenyAllApprovalSink implements ApprovalSink {
  async request(_req: ApprovalRequest): Promise<ApprovalDecision> {
    return { approved: false, approvedBy: 'deny-all', reason: 'deny-all mode' };
  }
}

export class StdinApprovalSink implements ApprovalSink {
  async request(req: ApprovalRequest): Promise<ApprovalDecision> {
    const yn = await prompt(
      `\n[approval] ${req.action.toUpperCase()}: ${req.rationale}\n` +
        `  payload: ${JSON.stringify(req.payload)}\n` +
        `  approve? [y/N] `,
    );
    const approved = /^y(es)?$/i.test(yn.trim());
    return { approved, approvedBy: approved ? 'operator' : 'operator-deny' };
  }
}

function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const onData = (chunk: Buffer) => {
      process.stdin.removeListener('data', onData);
      process.stdin.pause();
      resolve(chunk.toString());
    };
    process.stdin.resume();
    process.stdin.once('data', onData);
  });
}
