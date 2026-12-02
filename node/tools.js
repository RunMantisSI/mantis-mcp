import { z } from 'zod/v4';
import { MantisError } from './client.js';

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_MEDIA_BYTES / 3) * 4;
const MAX_MODEL_REQUEST_BYTES = 16_384;
const MAX_GENERATION_REQUEST_BYTES = 98_304;
const MAX_SESSION_SECONDS = 2 ** 31 - 1;
const DECIMAL_USD = /^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,12})?(?![\s\S])/;
const CREDIT_CEILING = /^[1-9][0-9]{0,18}(?![\s\S])/;
const MODEL_ID_PATTERN = /^m_[0-9a-f]{20}(?![\s\S])/;
const PRICING_FIELD = /^[a-z][a-z0-9_]{0,63}(?![\s\S])/;
const RATE_SETTING = /^[a-zA-Z0-9_.:-]{1,32}(?![\s\S])/;
const CREDIT_RATE = /^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,8})?(?![\s\S])/;
const CANCEL_DISPOSITIONS = new Set(['accepted', 'active', 'unconfirmed']);

const failWith = (code) => ({ error: () => { throw new MantisError(code); } });
const catalogError = failWith('invalid_catalog_request');
const identifierError = failWith('invalid_studio_identifier');
const inputError = failWith('invalid_studio_request');
const inputSizeError = failWith('tool_input_too_large');
const bodySizeError = failWith('request_body_too_large');

function integer(min, max, error = inputError) {
  return z.int(error).min(min, error).max(max, error);
}

function matchedString(pattern, maxLength, error = identifierError) {
  return z.string(error).max(maxLength, { ...error, abort: true }).regex(pattern, error);
}

const jobId = matchedString(/^0x[0-9a-f]{64}(?![\s\S])/, 66);
const jobLookupId = matchedString(/^(?:0x|MANTIS-)[0-9a-f]{64}(?![\s\S])/, 71);
const modelId = matchedString(MODEL_ID_PATTERN, 22);
const fieldName = matchedString(/^[a-z][a-z0-9_]{0,62}(?![\s\S])/, 63);
const idempotencyKey = matchedString(/^[A-Za-z0-9_-]{16,128}(?![\s\S])/, 128, inputError);
const workflow = z.enum(['image', 'video'], inputError);
const uploadMime = z.enum([
  'image/jpeg', 'image/png', 'image/webp', 'image/avif', 'video/mp4', 'video/webm',
  'video/quicktime', 'audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/ogg',
], failWith('unsupported_media_type'));
const acceptedOrderPrice = z.string(inputError)
  .max(19, { ...inputError, abort: true })
  .regex(CREDIT_CEILING, { ...inputError, abort: true })
  .refine((value) => BigInt(value) < 2n ** 63n, inputError);

const pricingInputs = z.strictObject({
  video_seconds: integer(0, 3600).optional()
    .describe('Sum the duration of the source clips, rounding each clip up to a whole second.'),
  video_input: z.boolean(inputError).optional().describe('Whether this order includes a video reference.'),
  image_count: integer(0, 64).optional().describe('Number of input images.'),
  draft_job_id: jobLookupId.optional().describe('MANTIS ID of your completed draft.'),
}, inputError).optional().describe('Supply the inputs specified by the selected model price meter.');

const pricingLabel = (max) => z.string().min(1).max(max).refine((value) =>
  value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value));
const pricingField = z.string().regex(PRICING_FIELD);
const pricingMeter = z.strictObject({
  kind: z.enum(['source_seconds', 'combined_seconds', 'video_tokens', 'output_seconds_with_video', 'image_tier', 'draft_seconds']),
  video_fields: z.array(pricingField).max(32),
  image_fields: z.array(pricingField).max(32),
  minimum_video_seconds: z.int().min(0).max(3600).optional(),
  maximum_video_seconds: z.int().min(1).max(3600).optional(),
  maximum_images: z.int().min(1).max(64).optional(),
  maximum_prompt_characters: z.int().min(1).max(4000).optional(),
  notes: z.array(pricingLabel(512)).max(16),
}).refine(({ minimum_video_seconds, maximum_video_seconds }) =>
  minimum_video_seconds === undefined || maximum_video_seconds === undefined || minimum_video_seconds <= maximum_video_seconds);

const pricingRate = z.strictObject({
  credit: z.string().regex(CREDIT_RATE).refine((value) => Number(value) > 0),
  settings: z.custom((settings) => isObject(settings) && Object.keys(settings).length <= 12 &&
    Object.entries(settings).every(([key, value]) => PRICING_FIELD.test(key) && (
      typeof value === 'boolean' || (key !== 'video_input' && (
        (Number.isSafeInteger(value) && value >= 0 && value <= 3600) ||
        (typeof value === 'string' && RATE_SETTING.test(value))
      ))
    ))),
});

const pricingListing = z.strictObject({
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}(?![\s\S])/),
  models: z.array(z.strictObject({
    id: z.string().regex(MODEL_ID_PATTERN),
    name: pricingLabel(128),
    operation: pricingLabel(128),
    workflow: z.enum(['image', 'video']),
    status: z.enum(['priced', 'unavailable']),
    unit: z.enum(['second', 'image', 'request', 'source_second', 'combined_second', 'thousand_video_tokens', 'draft_second']).nullable(),
    rates: z.array(pricingRate).max(64),
    meter: pricingMeter.optional(),
  }).refine(({ status, unit, rates }) => status === 'priced' ? unit !== null && rates.length > 0 : unit === null && rates.length === 0))
    .max(100).refine((models) => new Set(models.map(({ id }) => id)).size === models.length),
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function modelObject(errorCode, fieldLimit, byteLimit) {
  return z.unknown().superRefine((value) => {
    if (!isObject(value)) throw new MantisError(errorCode);
    const pending = [{ value, depth: 0 }];
    let remainingNodes = 1_024;
    let remainingBytes = byteLimit;

    const measure = (text) => {
      if (text.length > remainingBytes) throw new MantisError('request_body_too_large');
      if (!text.isWellFormed()) throw new MantisError(errorCode);
      remainingBytes -= Buffer.byteLength(text);
      if (remainingBytes < 0) throw new MantisError('request_body_too_large');
    };

    while (pending.length > 0) {
      const { value: item, depth } = pending.pop();
      if (--remainingNodes < 0 || depth > 10) throw new MantisError(errorCode);
      if (Array.isArray(item)) {
        if (item.length > 256) throw new MantisError(errorCode);
        for (const child of item) pending.push({ value: child, depth: depth + 1 });
      } else if (isObject(item)) {
        const keys = Object.keys(item);
        if (keys.length > (depth === 0 ? fieldLimit : 96)) throw new MantisError(errorCode);
        for (const key of keys) {
          if (key.length > 192 || (key.length > 96 && Array.from(key).length > 96)) {
            throw new MantisError(errorCode);
          }
          measure(key);
          pending.push({ value: item[key], depth: depth + 1 });
        }
      } else if (typeof item === 'string') {
        measure(item);
      } else if (item !== null && typeof item !== 'boolean' && !Number.isFinite(item)) {
        throw new MantisError(errorCode);
      }
    }
  }).meta({ type: 'object', additionalProperties: true, maxProperties: fieldLimit });
}

function checkedPayload(payload, limit) {
  if (Buffer.byteLength(JSON.stringify(payload)) > limit) throw new MantisError('request_body_too_large');
  return payload;
}

function decodeMedia(encoded) {
  const length = encoded.length;
  if (length === 0 || length > MAX_BASE64_CHARS) throw new MantisError('tool_input_too_large');
  const padding = encoded.endsWith('==') ? 2 : Number(encoded.endsWith('='));
  if (length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(encoded.slice(0, length - padding))) {
    throw new MantisError('invalid_media_encoding');
  }
  if (length / 4 * 3 - padding > MAX_MEDIA_BYTES) throw new MantisError('tool_input_too_large');
  return Buffer.from(encoded, 'base64');
}

function hasExactKeys(value, ...keys) {
  return isObject(value) && Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key));
}

function validAdmission(value, modelId) {
  if (!isObject(value)) return false;
  const keys = ['model_id', 'disposition', 'estimated_usd', 'cost_ceiling_usdc', 'expires_at'];
  const { disposition, estimated_usd, cost_ceiling_usdc, expires_at } = value;
  if (Object.hasOwn(value, 'reason')) {
    if (disposition !== 'unavailable' || value.reason !== 'price_estimate_not_numeric') return false;
    keys.push('reason');
  }
  if (!hasExactKeys(value, ...keys) || value.model_id !== modelId ||
      (estimated_usd !== null && (typeof estimated_usd !== 'string' || !DECIMAL_USD.test(estimated_usd)))) {
    return false;
  }
  if (disposition === 'admitted') {
    return typeof cost_ceiling_usdc === 'string' && CREDIT_CEILING.test(cost_ceiling_usdc) &&
      BigInt(cost_ceiling_usdc) < 2n ** 63n && Number.isSafeInteger(expires_at) && expires_at > 0;
  }
  if (cost_ceiling_usdc !== null || expires_at !== null) return false;
  return (disposition === 'quote_only' && estimated_usd !== null) ||
    (disposition === 'unavailable' && estimated_usd === null);
}

function available(signal) {
  if (signal.aborted) throw new MantisError('studio_request_unavailable');
}

export function registerTools(server, client) {
  function register(name, description, annotations, shape, execute, error = inputError) {
    server.registerTool(name, { description, annotations, inputSchema: z.strictObject(shape, error) },
      async (args, { signal }) => {
        try {
          available(signal);
          const value = await execute(args, (method, path, options) => {
            available(signal);
            return client.request(method, path, { ...options, signal });
          });
          available(signal);
          const text = JSON.stringify(value);
          available(signal);
          return { structuredContent: value, content: [{ type: 'text', text }] };
        } catch (error) {
          throw error instanceof MantisError ? error : new MantisError('studio_request_failed');
        }
      });
  }

  register('list_models', 'Find image and video models and their generation modes. Results are paginated.', READ, {
    workflow: z.enum(['image', 'video'], catalogError).nullable().optional(),
    search: z.string(catalogError).max(8_192, catalogError).default(''),
    offset: integer(0, 999_999, catalogError).default(0),
    limit: integer(1, 100, catalogError).default(50),
  }, ({ workflow, search, offset, limit }, request) => {
    const query = { search, offset, limit };
    if (workflow) query.workflow = workflow;
    return request('GET', '/v1/models', { query, public: true });
  }, catalogError);

  register('describe_model', "Read the model's exact quality, size, duration and reference controls before preparing a job.", READ, {
    model_id: modelId,
  }, ({ model_id }, request) => request('GET', `/v1/models/${model_id}`, { public: true }));

  register('list_generation_prices', 'List Mantis CREDIT rates and the pricing inputs required for each model.', READ, {},
    async (_args, request) => {
      const value = await request('GET', '/v1/pricing', { public: true });
      const priceList = pricingListing.safeParse(value);
      if (!priceList.success) throw new MantisError('unexpected_studio_response');
      return priceList.data;
    });

  register('estimate_generation', 'Estimate the price of exact model settings without submitting a generation.', READ, {
    model_id: modelId,
    options: modelObject('invalid_model_selection', 96, MAX_MODEL_REQUEST_BYTES),
    pricing_inputs: pricingInputs,
  }, async ({ model_id, ...body }, request) => {
    const payload = checkedPayload(body, MAX_MODEL_REQUEST_BYTES);
    const value = await request('POST', `/v1/models/${model_id}/estimate`, { payload });
    if (!hasExactKeys(value, 'model_id', 'estimated_usd', 'observed_at') || value.model_id !== model_id ||
        typeof value.estimated_usd !== 'string' || !DECIMAL_USD.test(value.estimated_usd) ||
        !Number.isFinite(value.observed_at) || value.observed_at <= 0 || value.observed_at >= 2 ** 63) {
      throw new MantisError('unexpected_studio_response');
    }
    return value;
  });

  register('check_generation_availability', 'Check whether this model can run with your selected options and retention period.', READ, {
    model_id: modelId,
    options: modelObject('invalid_model_selection', 96, MAX_MODEL_REQUEST_BYTES),
    pricing_inputs: pricingInputs,
    retention_seconds: integer(3600, 604800, catalogError)
      .describe('Requested retention in seconds, from 3600 to 604800.').optional(),
  }, async ({ model_id, ...body }, request) => {
    const payload = checkedPayload(body, MAX_MODEL_REQUEST_BYTES);
    const value = await request('POST', `/v1/models/${model_id}/admission`, { payload });
    if (!validAdmission(value, model_id)) throw new MantisError('unexpected_studio_response');
    return value;
  }, catalogError);

  register('open_session', 'Open a temporary studio session. Reuse one stable idempotency key on retries.', WRITE, {
    idempotency_key: idempotencyKey,
    access_seconds: integer(1, MAX_SESSION_SECONDS),
    retention_seconds: integer(1, MAX_SESSION_SECONDS),
  }, (payload, request) => request('POST', '/v1/creative-sessions', { payload }));

  register('prepare_generation', 'Check an exact model and its settings and return the job and CREDIT price.', WRITE, {
    session_id: jobId,
    idempotency_key: idempotencyKey,
    model_id: modelId,
    workflow,
    options: modelObject('invalid_studio_request', 96, MAX_MODEL_REQUEST_BYTES),
    pricing_inputs: pricingInputs,
  }, ({ session_id, ...body }, request) => {
    const payload = checkedPayload(body, MAX_MODEL_REQUEST_BYTES);
    return request('POST', `/v1/creative-sessions/${session_id}/jobs`, { payload });
  });

  register('upload_reference', 'Attach image, video or audio bytes to an authorized job. Returns an opaque Mantis reference.', WRITE, {
    job_id: jobId,
    field: fieldName,
    mime_type: uploadMime,
    base64_content: z.string(inputSizeError).max(MAX_BASE64_CHARS, inputSizeError),
  }, ({ job_id, field, mime_type, base64_content }, request) => {
    const body = decodeMedia(base64_content);
    return request('POST', `/v1/jobs/${job_id}/references/${field}`, { body, mime: mime_type });
  });

  register('generate', 'Generate charges the CREDIT price shown for your order. If the order fails, Mantis returns the charge to your balance.', WRITE, {
    job_id: jobId,
    prompt: z.string(inputError)
      .max(MAX_GENERATION_REQUEST_BYTES, { ...bodySizeError, abort: true })
      .refine((value) => value.isWellFormed(), inputError)
      .default(''),
    inputs: modelObject('invalid_studio_request', 64, 64 * 1024).nullable().optional(),
    accepted_price_usdc: acceptedOrderPrice.optional(),
  }, ({ job_id, prompt, inputs, accepted_price_usdc }, request) => {
    const body = { prompt };
    if (inputs && Object.keys(inputs).length > 0) body.inputs = inputs;
    if (accepted_price_usdc !== undefined) body.accepted_price_usdc = accepted_price_usdc;
    const payload = checkedPayload(body, MAX_GENERATION_REQUEST_BYTES);
    return request('POST', `/v1/jobs/${job_id}/input`, { payload });
  });

  register('job_status', 'Look up a job receipt by its Mantis ID or job ID.', READ, {
    job_id: jobLookupId,
  }, ({ job_id }, request) => request('GET', `/v1/jobs/${job_id}`));

  register('cancel_generation', 'Request cancellation of your job. Check job status for the final outcome.', DESTRUCTIVE, {
    job_id: jobId,
  }, async ({ job_id }, request) => {
    const value = await request('POST', `/v1/jobs/${job_id}/cancel`, { payload: {} });
    if (!hasExactKeys(value, 'job_id', 'disposition') || value.job_id !== job_id ||
        !CANCEL_DISPOSITIONS.has(value.disposition)) {
      throw new MantisError('unexpected_studio_response');
    }
    return value;
  });

  register('session_jobs', 'List job receipts belonging to this studio session.', READ, {
    session_id: jobId,
  }, ({ session_id }, request) => request('GET', `/v1/creative-sessions/${session_id}/jobs`));

  register('read_media', 'Read one job output while the session is open. Returns bytes in base64, up to 32 MiB.', READ, {
    job_id: jobId,
    asset_index: integer(0, 31).default(0),
  }, ({ job_id, asset_index }, request) => request('GET', `/v1/jobs/${job_id}/media`, {
    query: { asset: asset_index }, media: true,
  }));

  register('close_session', 'Close the session created by this agent, revoke media access and request cleanup.', DESTRUCTIVE, {
    session_id: jobId,
  }, ({ session_id }, request) => request('DELETE', `/v1/creative-sessions/${session_id}`));
}
