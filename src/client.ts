export type RetryOptions = {
  readonly attempts?: number
  readonly delayMs?: number
  readonly sleep?: (ms: number) => Promise<void>
}

export async function retryUnavailable<T>(
  call: () => Promise<T>,
  { attempts = 20, delayMs = 250, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }: RetryOptions = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      if (attempt >= attempts || !isUnavailable(error)) throw error
      await sleep(delayMs)
    }
  }
}

const isUnavailable = (error: unknown) =>
  typeof error === "object" && error !== null && "type" in error && error.type === "rpc.unavailable"
