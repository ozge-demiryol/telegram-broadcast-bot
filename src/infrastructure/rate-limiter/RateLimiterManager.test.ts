import { RateLimiterManager } from "./RateLimiterManager";

jest.mock("../logger", () => ({
  GetLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

describe("retry policy", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const schedule = (task: jest.Mock) => {
    const outcome = jest.fn();
    new RateLimiterManager({} as any)
      .getLimiter()
      .schedule({ id: "msg-1" }, task)
      .then(() => outcome("ok"), () => outcome("gave up"));
    return outcome;
  };
  const tooMany = (retry_after?: number) => ({ response: { error_code: 429, parameters: { retry_after } } });

  it.each([
    [3, 8_000],
    [undefined, 65_000],
  ])("a 429 with retry_after %s is retried after %i ms", async (retryAfter, wait) => {
    const task = jest.fn().mockRejectedValueOnce(tooMany(retryAfter)).mockResolvedValue(1);
    const outcome = schedule(task);
    await jest.advanceTimersByTimeAsync(wait - 100);
    expect(task).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(500);
    expect(task).toHaveBeenCalledTimes(2);
    expect(outcome).toHaveBeenCalledWith("ok");
  });

  it("429 is retried without a cap", async () => {
    const task = jest.fn();
    for (let i = 0; i < 10; i++) task.mockRejectedValueOnce(tooMany(1));
    task.mockResolvedValue(1);
    const outcome = schedule(task);
    await jest.advanceTimersByTimeAsync(70_000);
    expect(task).toHaveBeenCalledTimes(11);
    expect(outcome).toHaveBeenCalledWith("ok");
  });

  it.each([{ name: "TimeoutError" }, { code: "ETIMEDOUT" }, { code: "ECONNREFUSED" }])(
    "%j is retried every 7s, at most 3 times",
    async (error) => {
      const task = jest.fn().mockRejectedValue(error);
      const outcome = schedule(task);
      await jest.advanceTimersByTimeAsync(6_900);
      expect(task).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(task).toHaveBeenCalledTimes(4);
      expect(outcome).toHaveBeenCalledWith("gave up");
    }
  );

  it.each([{ response: { error_code: 403 } }, { response: { error_code: 400 } }, new Error("other")])(
    "%j is not retried",
    async (error) => {
      const task = jest.fn().mockRejectedValue(error);
      const outcome = schedule(task);
      await jest.advanceTimersByTimeAsync(120_000);
      expect(task).toHaveBeenCalledTimes(1);
      expect(outcome).toHaveBeenCalledWith("gave up");
    }
  );
});
