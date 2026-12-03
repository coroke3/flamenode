/** Auth.jsの既定loggerが出すcause.stackにはD1 SQL bind値が含まれ得る。 */
import { safeAuthErrorType } from "@flamenode/server-core/auth/config";

export function logSafeAuthError(error: Error): void {
  const safeType = safeAuthErrorType(error);
  try {
    console.error(`[auth][error] ${safeType}`);
  } catch {
    // Diagnostics must not replace the original authentication outcome.
  }
}
