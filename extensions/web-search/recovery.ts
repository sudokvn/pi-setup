import { FetchError } from "../shared/fetch-error.ts";
import { errorMessage } from "./output.ts";

export async function recoverFetch<T>(options: {
  local: () => Promise<T>;
  hosted: () => Promise<T>;
  note: () => void;
  signal: AbortSignal;
}) {
  try {
    return await options.local();
  } catch (failure) {
    if (
      !(failure instanceof FetchError) ||
      !failure.recoverable ||
      options.signal.aborted
    )
      throw failure;
    options.note();
    options.signal.throwIfAborted();
    try {
      return await options.hosted();
    } catch (error) {
      throw new Error(
        `Local attempt: ${failure.message}\nHosted attempt: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
}
