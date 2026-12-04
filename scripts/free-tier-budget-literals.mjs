const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;

// Independently pinned against the Cloudflare Queues Free Tier documentation.
// Keep this separate from the usage reporter so a shared drift cannot self-validate.
export const OFFICIAL_QUEUE_OPERATIONS_PER_DAY = 10_000;

export function readPositiveIntegerConstant(source, name, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof source !== "string") {
    throw new TypeError("Budget source must be a string");
  }
  if (typeof name !== "string" || !CONSTANT_NAME.test(name)) {
    throw new TypeError("Budget constant name must be an uppercase identifier");
  }
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new RangeError("Budget constant maximum must be a positive safe integer");
  }

  const declaration = new RegExp(
    "^[\\t ]*(?:export[\\t ]+)?const[\\t ]+" +
      name +
      "[\\t ]*=[\\t ]*([^;\\r\\n]+);[\\t ]*(?:\\/\\/[^\\r\\n]*)?$",
    "gm",
  );
  const matches = [...source.matchAll(declaration)];
  if (matches.length !== 1) {
    throw new Error(name + ": expected exactly one const declaration; found " + matches.length);
  }

  const literal = matches[0][1].trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(literal)) {
    throw new Error(name + ": expected a plain decimal integer literal");
  }

  const value = Number(literal);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(name + ": integer literal is outside the allowed range");
  }
  return value;
}
