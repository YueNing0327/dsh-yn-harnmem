// Model module for the restricted A′ review child (and, if ever needed, the draft child).
//
// The child runs under --permission with no ctx, no DSH services and no inherited Node options, so it
// cannot reach the host's llm service. It therefore talks to the same OpenAI-compatible endpoint the
// operator configured, using env variables the broker passes explicitly through createDreamPrimeReview.
// Prompt text and response validation are imported from dream-prime-model.js so the broker-side model and
// the child model can never drift apart.
//
// Never prints, throws or logs the key: only the env variable *name* is ever mentioned.
import { primeInstructions, draftFromResult, reviewFromResult } from './dream-prime-model.js';

function need(name, value) {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value || value.length >= 200) throw Error('dream_prime_child_configuration:' + name);
  return value;
}

function resolveKey(apiKeyEnv) {
  const key = process.env[need('apiKeyEnv', apiKeyEnv)];
  if (typeof key !== 'string' || !key.trim()) throw Error('dream_prime_child_missing_key:' + apiKeyEnv);
  return key;
}

function routeOf() {
  return JSON.stringify([need('PRIME_PROVIDER', process.env.PRIME_PROVIDER), need('PRIME_MODEL', process.env.PRIME_MODEL)]);
}

function timeoutOf() {
  const raw = process.env.PRIME_TIMEOUT_MS, value = raw === undefined ? 90_000 : Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000) throw Error('dream_prime_child_configuration:timeout');
  return value;
}

async function ask({ instructions, input, maxTokens, signal }) {
  const provider = need('PRIME_PROVIDER', process.env.PRIME_PROVIDER);
  const model = need('PRIME_MODEL', process.env.PRIME_MODEL);
  const baseURL = need('PRIME_BASE_URL', process.env.PRIME_BASE_URL);
  const apiKeyEnv = need('PRIME_API_KEY_ENV', process.env.PRIME_API_KEY_ENV);
  const text = instructions + '\n\nUNTRUSTED DATA (JSON):\n' + JSON.stringify(input);
  if (Buffer.byteLength(text) > 100_000) throw Error('dream_prime_input_too_large');
  const deadline = AbortSignal.timeout(timeoutOf());
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  requestSignal.throwIfAborted();
  const key = resolveKey(apiKeyEnv);
  let response;
  try {
    response = await fetch(baseURL.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0, stream: false, messages: [{ role: 'user', content: text }] }),
      signal: requestSignal,
    });
  } catch (error) {
    throw Error('dream_prime_child_transport:' + (error?.name === 'TimeoutError' ? 'timeout' : (error?.code || 'fetch_failed')));
  }
  if (!response.ok) throw Error('dream_prime_child_http:' + response.status);
  const payload = await response.json().catch(() => null);
  const choice = payload?.choices?.[0];
  const output = choice?.message?.content;
  if (typeof output !== 'string') throw Error('dream_prime_invalid_response');
  if (Buffer.byteLength(output) > 80_000) throw Error('dream_prime_output_too_large');
  if (choice?.finish_reason && choice.finish_reason !== 'stop') throw Error('dream_prime_incomplete_response');
  try { return JSON.parse(output); } catch { throw Error('dream_prime_invalid_response:not_json'); }
}

export function createDraftModel() {
  return Object.freeze({ route: routeOf(), async draft({ type, originals, signal }) {
    return draftFromResult(await ask({ instructions: primeInstructions.draft, input: { type, originals }, maxTokens: 4096, signal }));
  } });
}

export async function createReviewModel() {
  return Object.freeze({ route: routeOf(), async review({ seal, diff, originals, signal }) {
    return reviewFromResult(await ask({ instructions: primeInstructions.review, input: { seal, diff, originals }, maxTokens: 2048, signal }), seal);
  } });
}
