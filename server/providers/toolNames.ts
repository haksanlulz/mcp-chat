/**
 * Tool names on the hosted wires. MCP allows dots and up to 128 characters in a tool name, and the
 * `<server>__` prefix adds more; OpenAI and Anthropic take only [a-zA-Z0-9_-]{1,64}, and one bad name fails
 * the whole request. Such a name goes out under an alias: the invalid characters become "_", and the
 * name is cut to fit with a short hash of the original, so two names never share an alias. A valid name
 * goes out unchanged. Calls come back under the alias and are mapped to the qualified name. Pure, so the
 * debug view can show the alias beside the name.
 */

const VALID = /^[a-zA-Z0-9_-]{1,64}$/;

function hash(s: string): string {
  // FNV-1a, 32-bit: stable across runs, enough to keep aliases of different names apart
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

/** The name a hosted provider is sent for a qualified tool name. */
export function providerToolName(name: string): string {
  if (VALID.test(name)) return name;
  return `${name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 55)}_${hash(name)}`;
}

/** Aliases for one request's tools, and the way back from an alias to the qualified name. */
export function toolNameMap(names: string[]): { out: (name: string) => string; back: (alias: string) => string } {
  const toAlias = new Map<string, string>();
  const fromAlias = new Map<string, string>();
  for (const n of names) {
    const a = providerToolName(n);
    toAlias.set(n, a);
    fromAlias.set(a, n);
  }
  return {
    out: (name) => toAlias.get(name) ?? providerToolName(name),
    back: (alias) => fromAlias.get(alias) ?? alias,
  };
}
