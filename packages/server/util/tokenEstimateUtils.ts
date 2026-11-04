/**
 * Provider-neutral, deliberately conservative token estimation.
 *
 * Rita-Berenice no longer ships an exact tokenizer. Every model the server calls (OpenAI,
 * Anthropic, Google, OpenRouter) encodes text with a byte-level BPE/SentencePiece vocabulary,
 * and a single token always consumes at least one UTF-8 byte of the encoded text. UTF-8 byte
 * length is therefore a strict upper bound on the real token count for every provider, with no
 * per-model table to keep in sync.
 *
 * The bound is intentionally pessimistic. For English ASCII text a real tokenizer averages
 * roughly four bytes per token, so this estimate can be several times the true count. That is
 * the safe direction: rejecting a request that would actually have fit is recoverable, while
 * letting a request through that overflows the model context is not. Callers must use this only
 * as a ceiling check; it is not an exact count, a billing number, or a capacity figure.
 */

/** A byte-level BPE token can never span fewer than one UTF-8 byte; this floor makes that explicit. */
export const TOKEN_ESTIMATE_MIN_BYTES_PER_TOKEN = 1;

/** Exact UTF-8 byte length, including multi-byte characters and astral-plane code points. */
export const utf8ByteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * Upper bounds the token count any supported provider tokenizer would produce for `text`.
 * Never under-estimates, so it is safe for context-window and embedding-input rejection.
 */
export const estimateTokensUpperBound = (text: string): number =>
  Math.ceil(utf8ByteLength(text) / TOKEN_ESTIMATE_MIN_BYTES_PER_TOKEN);
