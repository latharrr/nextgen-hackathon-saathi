// No test may touch the network: any fetch that a test did not inject on purpose throws.
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`network call blocked in tests: ${String(input).slice(0, 80)}`);
}) as typeof fetch;
