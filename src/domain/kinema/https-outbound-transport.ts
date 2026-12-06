import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import {
  KINEMA_HOST_MAX_REQUEST_BYTES,
  KINEMA_HOST_MAX_RESPONSE_BYTES,
  parseKinemaCredentialHeader,
} from './host-transport-contract';
import { KINEMA_HOST_REQUEST_TIMEOUT_MS } from './outbound-host-client';
import type {
  KinemaHostCredentialSource,
  KinemaOutboundRequest,
  KinemaOutboundResponse,
  KinemaOutboundTransport,
} from './outbound-host-client';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

export interface KinemaHttpsTransportOptions {
  readonly certificateAuthority?: string | Buffer;
  /** Test-only: permits an isolated literal loopback HTTP receiver. */
  readonly allowInsecureLoopbackHttpForTests?: boolean;
}

/**
 * One-request transport with no redirects, retries, listeners, credential
 * storage, or logging. Retry policy remains the caller's explicit decision.
 */
export class KinemaHttpsOutboundTransport implements KinemaOutboundTransport {
  readonly #options: KinemaHttpsTransportOptions;

  constructor(options: KinemaHttpsTransportOptions = {}) {
    if (options.allowInsecureLoopbackHttpForTests === true && process.env.NODE_ENV !== 'test') {
      throw new Error('KINEMA insecure loopback transport is test-only');
    }
    this.#options = options;
  }

  async post(request: KinemaOutboundRequest): Promise<KinemaOutboundResponse> {
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > KINEMA_HOST_REQUEST_TIMEOUT_MS) {
      throw new Error('KINEMA request timeout is outside the strict bound');
    }
    if (!Number.isSafeInteger(request.maximumResponseBytes) || request.maximumResponseBytes < 1 ||
        request.maximumResponseBytes > KINEMA_HOST_MAX_RESPONSE_BYTES) {
      throw new Error('KINEMA response byte limit is outside the strict bound');
    }
    if (request.body.byteLength > KINEMA_HOST_MAX_REQUEST_BYTES) {
      throw new Error('KINEMA request exceeds the byte limit');
    }
    const target = validateTransportTarget(request.url, this.#options.allowInsecureLoopbackHttpForTests === true);
    return new Promise<KinemaOutboundResponse>((resolve, reject) => {
      let settled = false;
      const finish = (operation: () => void): void => {
        if (settled) return;
        settled = true;
        operation();
      };
      const requester = target.protocol === 'https:' ? httpsRequest : httpRequest;
      const outbound = requester(target, {
        method: request.method,
        headers: request.headers,
        ...(target.protocol === 'https:' ? {
          ca: this.#options.certificateAuthority,
          rejectUnauthorized: true,
        } : {}),
      }, (response) => {
        const chunks: Buffer[] = [];
        let received = 0;
        response.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          received += bytes.byteLength;
          if (received > request.maximumResponseBytes) {
            const error = new Error('KINEMA Hub response exceeded the byte limit');
            finish(() => reject(error));
            response.destroy();
            outbound.destroy();
            return;
          }
          chunks.push(bytes);
        });
        response.on('end', () => finish(() => resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks, received),
        })));
        response.on('error', (error) => finish(() => reject(error)));
      });
      outbound.setTimeout(request.timeoutMs, () => {
        outbound.destroy(new Error('KINEMA Hub request timed out'));
      });
      outbound.on('error', (error) => finish(() => reject(error)));
      outbound.end(Buffer.from(request.body));
    });
  }
}

export class EnvironmentKinemaCredentialSource implements KinemaHostCredentialSource {
  readonly #environment: NodeJS.ProcessEnv;
  readonly #variableName: string;

  constructor(environment: NodeJS.ProcessEnv = process.env, variableName = 'KINEMA_BRIDGE_CREDENTIAL') {
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(variableName)) throw new Error('KINEMA credential environment variable name is invalid');
    this.#environment = environment;
    this.#variableName = variableName;
  }

  async getCredential(): Promise<{ readonly credentialId: string; readonly secret: string } | null> {
    const raw = this.#environment[this.#variableName];
    if (raw === undefined || raw.length === 0) return null;
    const parsed = parseKinemaCredentialHeader(`Kinema ${raw}`);
    if (!parsed) throw new Error('KINEMA dedicated credential is malformed');
    return parsed;
  }
}

function validateTransportTarget(value: string, allowInsecureLoopback: boolean): URL {
  let target: URL;
  try {
    target = new URL(value);
  } catch {
    throw new Error('KINEMA transport target must be a valid URL');
  }
  if (target.username || target.password || target.hash || target.search) {
    throw new Error('KINEMA transport target must not contain credentials, query, or fragment data');
  }
  if (target.protocol === 'https:') return target;
  if (target.protocol === 'http:' && allowInsecureLoopback && LOOPBACK_HOSTS.has(target.hostname)) return target;
  throw new Error('KINEMA transport requires HTTPS outside an explicit test-only literal loopback');
}
