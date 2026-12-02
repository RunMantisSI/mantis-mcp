import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { debuglog } from 'node:util';

const ORIGIN = 'https://app.runmantis.si';
const DEADLINE_MS = 35_000;
const MAX_JSON_INPUT = 96 * 1024;
const MAX_JSON_RESULT = 256 * 1024;
const MAX_MEDIA = 32 * 1024 * 1024;
const MAX_JSON_DEPTH = 128;
const MAX_READS = 4096;
const MAX_TARGET = 8192;

const API_CODES = new Set([
  'agent_authentication_required', 'agent_scope_required', 'ambiguous_studio_credentials',
  'authentication_required', 'authentication_storage_unavailable', 'origin_rejected',
  'invalid_request', 'invalid_content_type', 'request_body_too_large', 'request_deadline_elapsed',
  'route_unavailable', 'service_unavailable', 'invalid_catalog_request', 'unknown_model',
  'invalid_model_selection', 'price_estimate_unavailable', 'price_estimate_not_numeric',
  'invalid_studio_request', 'studio_item_unavailable', 'studio_state_conflict', 'wallet_session_required',
  'generation_credit_unavailable', 'generation_check_timed_out', 'generation_unavailable',
  'generation_model_unavailable', 'generation_estimate_unavailable', 'media_unavailable',
  'pricing_inputs_required', 'draft_unavailable', 'generation_media_mismatch',
  'reference_unavailable', 'reference_upload_unavailable', 'invalid_reference_request',
  'unsupported_reference', 'reference_limit', 'reference_too_large',
]);
const CLIENT_CODES = new Set([
  'invalid_local_port', 'invalid_studio_origin', 'invalid_studio_credential', 'invalid_studio_identifier',
  'invalid_studio_operation', 'unsupported_media_type', 'invalid_media_encoding', 'studio_agent_key_required',
  'studio_request_failed', 'studio_request_unavailable', 'unexpected_studio_redirect', 'unexpected_studio_response',
  'unexpected_media_type', 'tool_input_too_large', 'tool_result_too_large',
]);
const ERROR_FIELDS = ['code', 'message', 'category', 'next_action', 'error_id'];
const MEDIA = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'video/mp4', 'video/quicktime', 'video/webm',
]);
const UTF8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const HTTP_DEBUG = debuglog('http');

function validId(value) {
  return typeof value === 'string' && value.length === 16 && /^[0-9a-f]{16}$/.test(value);
}

export class MantisError extends Error {
  constructor(code, id) {
    const safeCode = API_CODES.has(code) || CLIENT_CODES.has(code) ? code : 'studio_request_failed';
    const errorId = validId(id) ? id : randomBytes(8).toString('hex');
    super(`${safeCode} (${errorId})`);
    this.name = 'MantisError';
    this.code = safeCode;
    this.errorId = errorId;
    this.error_id = errorId;
  }
}

export class MantisClient {
  #origin;
  #authority;
  #token;
  #localPort;

  constructor({origin = ORIGIN, token, localPort} = {}) {
    const local = localPort != null;
    if (local && (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535)) {
      throw new MantisError('invalid_local_port');
    }
    const match = typeof origin === 'string'
      ? /^https:\/\/([a-z0-9.-]+)(?::([0-9]*))?(?![\s\S])/.exec(origin)
      : null;
    if (!match || origin.length > 261 || (!local && origin !== ORIGIN) || (local && token != null) ||
        (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) {
      throw new MantisError('invalid_studio_origin');
    }
    if (token != null && (typeof token !== 'string' || token.length !== 73 || !/^rm_agent_[0-9a-f]{64}$/.test(token))) {
      throw new MantisError('invalid_studio_credential');
    }
    this.#origin = origin;
    this.#authority = origin.slice('https://'.length);
    this.#token = token;
    this.#localPort = localPort;
  }

  static fromEnv(env = process.env) {
    const port = env.MANTIS_LOCAL_PORT;
    if (port != null && port !== '' && (typeof port !== 'string' || !/^[0-9]{1,5}(?![\s\S])/.test(port))) {
      throw new MantisError('invalid_local_port');
    }
    if (port && env.MANTIS_AGENT_KEY !== undefined) throw new MantisError('invalid_studio_origin');
    return new MantisClient({
      origin: env.MANTIS_API_ORIGIN,
      token: env.MANTIS_AGENT_KEY,
      localPort: port ? Number(port) : undefined,
    });
  }

  async request(method, path, {query, payload, body, mime, public: isPublic, media, signal} = {}) {
    const deadline = performance.now() + DEADLINE_MS;
    const remaining = () => {
      const milliseconds = deadline - performance.now();
      if (milliseconds <= 0 || signal?.aborted) throw new MantisError('studio_request_unavailable');
      return milliseconds;
    };

    remaining();
    if (typeof path !== 'string' || path.length > MAX_TARGET || !/^\/v1\/[a-zA-Z0-9/_-]+(?![\s\S])/.test(path) ||
        typeof method !== 'string' || !/^[a-zA-Z]{1,16}(?![\s\S])/.test(method)) {
      throw new MantisError('invalid_studio_operation');
    }
    if (payload != null) {
      body = payloadBody(payload, body, mime, remaining);
      mime = 'application/json';
    } else if (body != null) {
      if (!(body instanceof Uint8Array)) throw new MantisError('invalid_studio_operation');
      if (body.byteLength > MAX_MEDIA) throw new MantisError('tool_input_too_large');
    }

    const headers = {Host: this.#authority, Origin: this.#origin, 'Accept-Encoding': 'identity'};
    if (!isPublic) {
      if (this.#token == null) throw new MantisError('studio_agent_key_required');
      headers.Authorization = `Bearer ${this.#token}`;
    }
    if (mime) {
      if (typeof mime !== 'string' || mime.length > MAX_TARGET || /[^\x20-\x7e]/.test(mime)) {
        throw new MantisError('invalid_studio_operation');
      }
      headers['Content-Type'] = mime;
    }
    if (body != null) headers['Content-Length'] = String(body.byteLength);

    const target = requestTarget(path, query, remaining);
    const local = this.#localPort != null;
    const options = {
      hostname: local ? '127.0.0.1' : this.#authority,
      port: local ? this.#localPort : 443,
      method: method.toUpperCase(),
      path: target,
      headers,
      agent: false,
      rejectUnauthorized: true,
      maxHeaderSize: 8192,
    };
    return exchange(local ? http : https, options, body, media, signal, remaining);
  }
}

function payloadBody(payload, body, mime, remaining) {
  const parts = [];
  let size = 0;
  const append = part => {
    size += part.length;
    if (size > MAX_JSON_INPUT) throw new MantisError('tool_input_too_large');
    parts.push(part);
  };
  const string = value => {
    if (value.length > MAX_JSON_INPUT - size) throw new MantisError('tool_input_too_large');
    append(JSON.stringify(value).replace(/[\u007f-\uffff]/g, character =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`));
  };
  const ancestors = new Set();
  function write(value, depth) {
    remaining();
    if (typeof value === 'string') {
      string(value);
    } else if (value === null || typeof value === 'boolean' || Number.isFinite(value)) {
      append(JSON.stringify(value));
    } else if (typeof value === 'object' && depth <= MAX_JSON_DEPTH && !ancestors.has(value)) {
      ancestors.add(value);
      if (Array.isArray(value)) {
        append('[');
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) append(',');
          write(value[index], depth + 1);
        }
        append(']');
      } else {
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) throw new MantisError('invalid_studio_request');
        append('{');
        let first = true;
        for (const key of Object.keys(value)) {
          if (!first) append(',');
          first = false;
          string(key);
          append(':');
          write(value[key], depth + 1);
        }
        append('}');
      }
      ancestors.delete(value);
    } else {
      throw new MantisError('invalid_studio_request');
    }
  }
  try {
    write(payload, 1);
  } catch (error) {
    if (error instanceof MantisError) throw error;
    throw new MantisError('invalid_studio_request');
  }
  if (body != null || mime != null) throw new MantisError('invalid_studio_operation');
  return Buffer.from(parts.join(''), 'ascii');
}

function requestTarget(path, query, remaining) {
  if (query == null) return path;
  const encode = value => {
    if (value === null) return 'None';
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value !== 'string' && !Number.isFinite(value)) throw new MantisError('invalid_studio_operation');
    if (typeof value === 'string' && value.length > MAX_TARGET) throw new MantisError('tool_input_too_large');
    return encodeURIComponent(value).replace(/[!'()*]/g, character =>
      `%${character.charCodeAt(0).toString(16).toUpperCase()}`).replaceAll('%20', '+');
  };
  try {
    if (typeof query !== 'object') throw new MantisError('invalid_studio_operation');
    const entries = Array.isArray(query) || query instanceof URLSearchParams ? query : Object.entries(query);
    let target = path;
    for (const entry of entries) {
      remaining();
      if (!Array.isArray(entry) || entry.length !== 2) throw new MantisError('invalid_studio_operation');
      target += `${target === path ? '?' : '&'}${encode(entry[0])}=${encode(entry[1])}`;
      if (target.length > MAX_TARGET) throw new MantisError('tool_input_too_large');
    }
    return target;
  } catch (error) {
    if (error instanceof MantisError) throw error;
    throw new MantisError('invalid_studio_operation');
  }
}

async function exchange(transport, options, body, media, signal, remaining) {
  // Node's HTTP diagnostics print request headers and response fragments.
  if (HTTP_DEBUG.enabled) throw new MantisError('studio_request_unavailable');
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), Math.ceil(remaining()));
  let request;
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      remaining();
      request = transport.request({...options, signal: requestSignal}, incoming => {
        response = incoming;
        incoming.once('error', reject);
        resolve(incoming);
      });
      request.once('error', reject);
      remaining();
      request.end(body ?? undefined);
    });
    remaining();
    const result = await readResult(response, media, remaining);
    remaining();
    return result;
  } catch (error) {
    if (error instanceof MantisError) throw error;
    throw new MantisError('studio_request_unavailable');
  } finally {
    clearTimeout(timer);
    if (response && !response.readableEnded) response.destroy();
    if (!response?.complete) request?.destroy();
  }
}

async function readResult(response, media, remaining) {
  const status = response.statusCode;
  if (status >= 300 && status < 400) throw new MantisError('unexpected_studio_redirect');
  const encoded = response.headersDistinct['content-encoding'] ?? [];
  const transfer = response.headersDistinct['transfer-encoding'] ?? [];
  if ((encoded.length && (encoded.length !== 1 || encoded[0] !== 'identity')) ||
      (transfer.length && (transfer.length !== 1 || transfer[0].toLowerCase() !== 'chunked'))) {
    throw new MantisError('unexpected_studio_response');
  }
  const limit = media && status === 200 ? MAX_MEDIA : MAX_JSON_RESULT;
  if (Number(response.headers['content-length']) > limit) throw new MantisError('tool_result_too_large');
  const chunks = [];
  let size = 0;
  const reader = response[Symbol.asyncIterator]();
  while (true) {
    remaining();
    const {done, value: chunk} = await reader.next();
    remaining();
    if (done) break;
    size += chunk.length;
    if (size > limit || chunks.length >= MAX_READS) throw new MantisError('tool_result_too_large');
    chunks.push(chunk);
  }
  if (!response.complete) throw new MantisError('studio_request_unavailable');
  const body = Buffer.concat(chunks, size);
  const type = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (status >= 400) throw apiError(body, type, remaining);
  if (!(status >= 200 && status < 300)) throw new MantisError('unexpected_studio_response');
  if (media) {
    if (status !== 200 || !MEDIA.has(type) || size === 0) throw new MantisError('unexpected_media_type');
    return {mime_type: type, base64: body.toString('base64')};
  }
  if (type !== 'application/json') throw new MantisError('unexpected_studio_response');
  try {
    return parseObject(body, remaining);
  } catch (error) {
    if (error instanceof MantisError) throw error;
    throw new MantisError('unexpected_studio_response');
  }
}

function apiError(body, type, remaining) {
  if (type === 'application/json') {
    try {
      const envelope = parseObject(body, remaining);
      const error = envelope.error;
      if (Object.keys(envelope).length === 1 && error && Object.keys(error).length === ERROR_FIELDS.length &&
          ERROR_FIELDS.every(field => Object.hasOwn(error, field)) && API_CODES.has(error.code) && validId(error.error_id)) {
        return new MantisError(error.code, error.error_id);
      }
    } catch (error) {
      if (error instanceof MantisError) throw error;
    }
  }
  return new MantisError('studio_request_failed');
}

function parseObject(body, remaining) {
  const source = UTF8.decode(body);
  const scopes = [];
  const numeric = /-?[0-9][0-9.eE+-]*/y;
  const whitespace = /[\t\n\r ]*/y;
  // Check decoded keys before JSON.parse can discard duplicates. Each scope also bounds nesting.
  for (let offset = 0; offset < source.length; offset += 1) {
    remaining();
    const current = source[offset];
    if (current === '{' || current === '[') {
      scopes.push(current === '{' ? new Set() : null);
      if (scopes.length > MAX_JSON_DEPTH) throw new SyntaxError();
    } else if (current === '}' || current === ']') {
      scopes.pop();
    } else if (current === '"') {
      const start = offset;
      for (offset += 1; source[offset] !== '"'; offset += 1) {
        if (offset >= source.length) throw new SyntaxError();
        if (source[offset] === '\\') offset += 1;
      }
      whitespace.lastIndex = offset + 1;
      whitespace.exec(source);
      if (source[whitespace.lastIndex] === ':') {
        const scope = scopes.at(-1);
        const key = JSON.parse(source.slice(start, offset + 1));
        if (!scope || scope.has(key)) throw new SyntaxError();
        scope.add(key);
      }
      offset = whitespace.lastIndex - 1;
    } else if (current === '-' || (current >= '0' && current <= '9')) {
      numeric.lastIndex = offset;
      const match = numeric.exec(source);
      if (!match || !Number.isFinite(Number(match[0]))) throw new SyntaxError();
      offset = numeric.lastIndex - 1;
    }
  }
  remaining();
  const result = JSON.parse(source);
  remaining();
  if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new SyntaxError();
  return result;
}
