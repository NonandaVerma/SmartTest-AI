/**
 * Recovering routing configuration from files that are, correctly, excluded
 * from analysis.
 *
 * `.env` files are skipped as credential-bearing, and that rule is right: it
 * is what stops an API key reaching an LLM prompt. But the same file also
 * holds the one fact needed to make sense of a modern frontend —
 *
 *     VITE_APP_API_URL="http://127.0.0.1:43756/ilsWebApi/"
 *
 * — without which `` `${BASE_URL}/api/sections` `` is unresolvable, no
 * frontend call binds to a backend route, and zero end-to-end flows can be
 * traced. Measured on a real application: 0 flows, because six `.env` files
 * were excluded wholesale.
 *
 * So this reads such a file and keeps ONLY entries that are routing facts:
 * the value must look like a URL or an absolute path, and the key must not
 * look like a credential. A base URL survives; `VITE_STRIPE_KEY` never does.
 *
 * The file itself still never enters the inventory, is still withheld from
 * prompts, and is still recorded as skipped. Only vetted key/value pairs
 * survive, and only ones whose shape makes them useless as a credential.
 */

/**
 * Key fragments that mark a value as a credential regardless of its shape.
 * Checked case-insensitively against the whole key.
 */
const SECRET_KEY_FRAGMENT =
  /(?:^|[_.-])(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIAL|CREDENTIALS|AUTH|APIKEY|PRIVATE|CERT|SIGNATURE|SALT|HASH|DSN|CONNECTION_?STRING)(?:$|[_.-])/i;

/** A value worth keeping: an absolute URL, a protocol-relative URL, or a rooted path. */
const ROUTING_VALUE = /^(?:https?:\/\/[^\s"']+|\/\/[^\s"']+|\/[^\s"']*)$/;

/**
 * A URL carrying embedded credentials (`https://user:pass@host`) is itself a
 * secret, whatever its key is called.
 */
const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i;

/** Files whose contents are configuration worth mining for routing values. */
export function isConfigValueSource(fileName: string): boolean {
  return /^\.env(\..+)?$/i.test(fileName);
}

/**
 * Extract the routing-relevant, non-secret entries of a dotenv-style file.
 *
 * Deliberately conservative: anything that is not clearly a URL or path is
 * dropped, so a value that cannot be used for routing is never retained
 * "just in case".
 */
export function extractSafeConfigValues(content: string): Record<string, string> {
  const values: Record<string, string> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separator = line.indexOf('=');
    if (separator <= 0) continue;

    const key = line.slice(0, separator).replace(/^export\s+/i, '').trim();
    if (!key || SECRET_KEY_FRAGMENT.test(key)) continue;

    // Strip surrounding quotes and any trailing inline comment.
    let value = line.slice(separator + 1).trim();
    const quoted = value.match(/^(['"])([\s\S]*?)\1/);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, '').trim();

    if (!value || !ROUTING_VALUE.test(value)) continue;
    if (URL_WITH_CREDENTIALS.test(value)) continue;

    values[key] = value;
  }

  return values;
}
