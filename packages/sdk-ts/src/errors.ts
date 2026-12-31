export class Pay402Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class LocalFirewallError extends Pay402Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(`${reason}: ${message}`);
    this.reason = reason;
  }
}

export class ProtocolError extends Pay402Error {}

export class ProtocolVerificationError extends ProtocolError {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(`${reason}: ${message}`);
    this.reason = reason;
  }
}

export class GatewayBlockedError extends Pay402Error {
  readonly statusCode: number;
  readonly errorCode: string;
  readonly reason?: string;
  readonly requestId?: string;

  constructor(params: {
    statusCode: number;
    errorCode: string;
    message: string;
    reason?: string;
    requestId?: string;
  }) {
    const suffix = params.reason ? ` (${params.reason})` : "";
    super(`HTTP ${params.statusCode} ${params.errorCode}${suffix}: ${params.message}`);
    this.statusCode = params.statusCode;
    this.errorCode = params.errorCode;
    this.reason = params.reason;
    this.requestId = params.requestId;
  }
}

