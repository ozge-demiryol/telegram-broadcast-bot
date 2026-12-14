import { Readable } from "stream";
import { BroadcastWorker } from "./BroadcastWorker";

const mockLogger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
const mockConfig = { TELEGRAM: { CHUNK_SIZE: 1000, PAGE_SIZE: 500 }, DRY_RUN: false };

jest.mock("../../infrastructure/logger", () => ({ GetLogger: () => mockLogger }));
jest.mock("../../config/config", () => ({
  get CONFIG() {
    return mockConfig;
  },
}));

const settleAsync = () => new Promise(setImmediate);

describe("BroadcastWorker startup", () => {
  beforeEach(() => jest.clearAllMocks());

  // The constructor starts initSpeed() without awaiting it, so a failure there used to
  // become an unhandled rejection at startup.
  it("logs instead of rejecting when saving the initial speed fails", async () => {
    const settings = {
      getBroadcastLimit: jest.fn().mockResolvedValue(5),
      setBroadcastLimit: jest.fn().mockRejectedValue(new Error("db down")),
    };

    new BroadcastWorker({} as any, {} as any, {} as any, settings as any);
    await settleAsync();

    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("speed"), expect.any(Error));
  });

  it("logs the initialized speed when everything works", async () => {
    const settings = {
      getBroadcastLimit: jest.fn().mockResolvedValue(8),
      setBroadcastLimit: jest.fn().mockResolvedValue(undefined),
    };

    new BroadcastWorker({} as any, {} as any, {} as any, settings as any);
    await settleAsync();

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith("Initialized with speed: 8 msg/sec");
  });
});

// ---- queue behaviour ----

const ADMIN = 99;

// Mimics the conditional UPDATEs of BroadcastRepository
class FakeBroadcasts {
  jobs: any[] = [];
  add(extra: object = {}) {
    const job = {
      id: this.jobs.length + 1, admin_id: ADMIN, chat_id: ADMIN, message_id: 100 + this.jobs.length,
      status: "pending", last_subscriber_id: 0, sent_count: 0, failed_count: 0, blocked_count: 0, attempts: 0,
      ...extra,
    };
    this.jobs.push(job);
    return job;
  }
  requeueInterrupted = jest.fn(async () => {
    this.jobs.forEach((j) => j.status === "processing" && (j.status = "pending"));
  });
  claimNext = jest.fn(async (): Promise<any> => {
    const job = this.jobs.find((j) => j.status === "pending");
    if (!job) return null;
    job.status = "processing";
    job.attempts++;
    return { ...job };
  });
  saveProgress = jest.fn(async (id: number, progress: object) => {
    Object.assign(this.jobs[id - 1], progress);
  });
  cancel = jest.fn(async (id: number) => {
    const job = this.jobs[id - 1];
    if (!job || !["pending", "processing"].includes(job.status)) return false;
    job.status = "cancelled";
    return true;
  });
  finish = jest.fn(async (id: number, status: string) => {
    const job = this.jobs[id - 1];
    if (job.status === "processing") job.status = status;
  });
}

const telegramError = (error_code: number, description = "boom") =>
  Object.assign(new Error(description), { response: { error_code, description } });

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

// Subscriber with id N has telegramId 1000 + N
function setup(count: number, repo = new FakeBroadcasts()) {
  const inactive = new Set<number>();
  const active = () => range(count).map((id) => ({ id, telegramId: 1000 + id })).filter((s) => !inactive.has(s.telegramId));
  const streams: Readable[] = [];
  const subscribers = {
    countTotalSubcribers: jest.fn(async () => active().length),
    getSubscribersStream: jest.fn((lastId: number, limit: number) => {
      const stream = Readable.from(active().filter((s) => s.id > lastId).slice(0, limit));
      streams.push(stream);
      return stream;
    }),
    setActiveStatus: jest.fn(async (telegramId: number) => void inactive.add(telegramId)),
  };
  const messenger = {
    copyMessage: jest.fn(async (_to: number, _from: number, _message: number): Promise<void> => {}),
    sendMessage: jest.fn(async (_to: number, _text: string, _extra?: any): Promise<void> => {}),
  };
  const settings = {
    getBroadcastLimit: jest.fn().mockResolvedValue(30),
    setBroadcastLimit: jest.fn().mockResolvedValue(undefined),
  };
  const worker = new BroadcastWorker(messenger, subscribers as any, repo as any, settings as any);
  const ready = async () => {
    await settleAsync();
    (worker as any).rateManager.getLimiter().updateSettings({ minTime: 0 });
  };
  const sentTo = () => messenger.copyMessage.mock.calls.map((c) => c[0] - 1000);
  const texts = () => messenger.sendMessage.mock.calls.map((c) => c[1]);
  return { repo, worker, subscribers, messenger, settings, streams, ready, sentTo, texts };
}

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 2000; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("condition never became true");
};
const idle = (worker: BroadcastWorker) => until(() => !(worker as any).running);
const run = async (s: ReturnType<typeof setup>) => {
  await s.ready();
  s.worker.wake();
  await idle(s.worker);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig.TELEGRAM = { CHUNK_SIZE: 1000, PAGE_SIZE: 500 };
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe("sending a broadcast", () => {
  it("sends to everyone once, saves the cursor after every subscriber and completes", async () => {
    const s = setup(3);
    const job = s.repo.add();
    await run(s);

    expect(s.sentTo()).toEqual([1, 2, 3]);
    expect(s.messenger.copyMessage).toHaveBeenCalledWith(1001, ADMIN, 100);
    expect(s.repo.saveProgress.mock.calls.map((c: any) => c[1].last_subscriber_id)).toEqual([1, 2, 3]);
    expect(job).toMatchObject({ status: "completed", sent_count: 3, failed_count: 0, blocked_count: 0, attempts: 0 });
    expect(s.texts()[0]).toBe("Broadcast started for 3 users.");
    expect(s.texts()[1]).toContain("Sent: 3");
    expect(JSON.stringify(s.messenger.sendMessage.mock.calls[0][2])).toContain("stop_broadcast_1");
    expect(s.worker.isAnyBroadcastRunning()).toBe(false);
    expect(s.worker.runningJobId).toBeNull();
  });

  it.each([0, 1, 2, 3, 4, 5])("with page size 2, %i subscribers are each sent to exactly once", async (n) => {
    mockConfig.TELEGRAM.PAGE_SIZE = 2;
    const s = setup(n);
    const job = s.repo.add();
    await run(s);
    expect(s.sentTo()).toEqual(range(n));
    expect(job.status).toBe("completed");
  });

  it("pauses between chunks and reports progress at every 500th subscriber", async () => {
    jest.useFakeTimers();
    mockConfig.TELEGRAM.CHUNK_SIZE = 2;
    const s = setup(4);
    s.repo.add({ sent_count: 498 });
    s.subscribers.countTotalSubcribers.mockResolvedValue(502);
    await jest.advanceTimersByTimeAsync(1);
    s.worker.wake();
    await jest.advanceTimersByTimeAsync(1000);
    expect(s.sentTo()).toEqual([1, 2]);
    await jest.advanceTimersByTimeAsync(3000);
    expect(s.sentTo()).toEqual([1, 2, 3, 4]);
    expect(s.texts()).toContain("📊 Progress: 500 users reached");
  });

  it("deactivates a subscriber who blocked the bot and counts other errors as failed", async () => {
    const s = setup(3);
    const job = s.repo.add();
    s.messenger.copyMessage.mockImplementation(async (to) => {
      if (to === 1001) throw telegramError(403);
      if (to === 1002) throw telegramError(400, "Bad Request");
    });
    await run(s);

    expect(s.subscribers.setActiveStatus.mock.calls).toEqual([[1001, false]]);
    expect(s.sentTo()).toEqual([1, 2, 3]);
    expect(job).toMatchObject({ status: "completed", sent_count: 1, failed_count: 1, blocked_count: 1 });
  });

  it("completes even when every message to the admin fails", async () => {
    const s = setup(2);
    const job = s.repo.add();
    s.messenger.sendMessage.mockRejectedValue(new Error("admin blocked the bot"));
    await run(s);
    expect(s.sentTo()).toEqual([1, 2]);
    expect(job.status).toBe("completed");
  });
});

describe("only one processing loop", () => {
  it("two wake() calls in the same tick do not send a job twice", async () => {
    const s = setup(3);
    s.repo.add();
    await s.ready();
    s.worker.wake();
    s.worker.wake();
    await idle(s.worker);
    expect(s.sentTo()).toEqual([1, 2, 3]);
    expect(s.repo.requeueInterrupted).toHaveBeenCalledTimes(1);
  });

  it("a wake() during a running broadcast does not requeue or restart the running job", async () => {
    const s = setup(2);
    s.repo.add();
    const second = s.repo.add();
    s.messenger.copyMessage.mockImplementationOnce(async () => s.worker.wake());
    await run(s);
    expect(s.sentTo()).toEqual([1, 2, 1, 2]);
    expect(second.status).toBe("completed");
    expect(s.repo.requeueInterrupted).toHaveBeenCalledTimes(1);
  });

  it("does not miss a job that arrives while the queue is being found empty", async () => {
    const s = setup(1);
    s.repo.claimNext.mockImplementationOnce(async () => {
      s.repo.add();
      s.worker.wake();
      return null;
    });
    await run(s);
    expect(s.sentTo()).toEqual([1]);
  });

  // The job lands N microtasks after the last "queue is empty" answer
  it.each(range(8))("does not miss a job arriving %i microtask(s) after the queue was found empty", async (hops) => {
    const s = setup(1);
    s.repo.claimNext.mockImplementationOnce(() => {
      let chain = Promise.resolve();
      for (let i = 0; i < hops; i++) chain = chain.then(() => {});
      chain.then(() => {
        s.repo.add();
        s.worker.wake();
      });
      return Promise.resolve(null);
    });
    await run(s);
    expect(s.sentTo()).toEqual([1]);
  });
});

describe("resuming after a crash or restart", () => {
  it("a crash while sending skips nobody and keeps cumulative counters", async () => {
    const first = setup(5);
    const job = first.repo.add();
    first.messenger.copyMessage.mockImplementation(async (to) => {
      if (to === 1002) throw telegramError(403);
      if (to === 1003) return new Promise<void>(() => {}); // process dies here
    });
    await first.ready();
    first.worker.wake();
    await until(() => first.sentTo().includes(3));
    expect(job).toMatchObject({ status: "processing", last_subscriber_id: 2 });

    const second = setup(5, first.repo);
    await run(second);

    expect(second.sentTo()).toEqual([3, 4, 5]);
    expect(second.texts()[0]).toContain("resumed");
    expect(second.texts().at(-1)).toContain("Sent: 4\nBlocked/Pruned: 1\nErrors: 0");
    expect(job).toMatchObject({ status: "completed", sent_count: 4, blocked_count: 1 });
  });

  it("a crash between sending and saving repeats only the one message in flight", async () => {
    const first = setup(4);
    const job = first.repo.add();
    const save = first.repo.saveProgress.getMockImplementation()!;
    first.repo.saveProgress.mockImplementation(async (id: number, p: any) =>
      p.last_subscriber_id === 2 ? new Promise<void>(() => {}) : save(id, p)
    );
    await first.ready();
    first.worker.wake();
    await until(() => first.repo.saveProgress.mock.calls.length === 2);
    first.repo.saveProgress.mockImplementation(save);

    const second = setup(4, first.repo);
    await run(second);

    expect(second.sentTo()).toEqual([2, 3, 4]);
    expect(job.sent_count).toBe(4);
  });
});

describe("job-level errors", () => {
  const fakeStart = async (s: ReturnType<typeof setup>) => {
    jest.useFakeTimers();
    await jest.advanceTimersByTimeAsync(1);
    s.worker.wake();
    await jest.advanceTimersByTimeAsync(1000);
  };

  it("retries after 60s, from the saved cursor, when saving progress fails", async () => {
    const s = setup(3);
    const job = s.repo.add();
    const save = s.repo.saveProgress.getMockImplementation()!;
    s.repo.saveProgress.mockImplementationOnce(save).mockRejectedValueOnce(new Error("db down"));
    await fakeStart(s);

    expect(s.sentTo()).toEqual([1, 2]);
    expect(s.streams[0].destroyed).toBe(true);
    expect(s.worker.isAnyBroadcastRunning()).toBe(false);
    await jest.advanceTimersByTimeAsync(58_000);
    expect(s.sentTo()).toEqual([1, 2]);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(s.sentTo()).toEqual([1, 2, 2, 3]);
    expect(job).toMatchObject({ status: "completed", sent_count: 3 });
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(["requeueInterrupted", "claimNext", "finish"] as const)("retries after 60s when %s fails", async (method) => {
    const s = setup(1);
    const job = s.repo.add();
    s.repo[method].mockRejectedValueOnce(new Error("db down"));
    await fakeStart(s);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(job.status).toBe("completed");
    expect(s.sentTo()).toEqual([1]);
  });

  it("gives up after 3 attempts without progress: marks failed, sends nothing more, tells the admin", async () => {
    const s = setup(3);
    const job = s.repo.add();
    s.subscribers.countTotalSubcribers.mockRejectedValue(new Error("db down"));
    await fakeStart(s);
    await jest.advanceTimersByTimeAsync(5 * 60_000);

    expect(s.subscribers.countTotalSubcribers).toHaveBeenCalledTimes(3);
    expect(job.status).toBe("failed");
    expect(s.sentTo()).toEqual([]);
    expect(s.texts()).toEqual([expect.stringContaining("Broadcast #1 failed")]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a job with more than 3 attempts is failed even if the admin cannot be told", async () => {
    const s = setup(1);
    const job = s.repo.add({ attempts: 3 });
    const next = s.repo.add();
    s.messenger.sendMessage.mockRejectedValueOnce(new Error("nope"));
    await run(s);
    expect(job.status).toBe("failed");
    expect(next.status).toBe("completed");
    expect(s.sentTo()).toEqual([1]);
  });

  it("a job on its third attempt still runs", async () => {
    const s = setup(1);
    const job = s.repo.add({ attempts: 2 });
    await run(s);
    expect(job.status).toBe("completed");
  });

  it.each([
    ["a delivery", async () => {}, 0],
    ["a block", async () => { throw telegramError(403); }, 0],
    ["a plain error", async () => { throw telegramError(400); }, 3],
  ])("after %s the attempts counter is as expected", async (_name, send, attempts) => {
    const s = setup(1);
    const job = s.repo.add({ attempts: 2 });
    s.messenger.copyMessage.mockImplementation(send);
    await run(s);
    expect(job.attempts).toBe(attempts);
  });
});

describe("circuit breaker", () => {
  const failFor = (s: ReturnType<typeof setup>, errors: Record<number, Error>) =>
    s.messenger.copyMessage.mockImplementation(async (to) => {
      if (errors[to - 1000]) throw errors[to - 1000];
    });
  const errorsFor = (ids: number[]) => Object.fromEntries(ids.map((id) => [id, telegramError(500)]));
  // Runs the first pass only (the retry is 60s away), then cancels the timer
  const firstPass = async (s: ReturnType<typeof setup>) => {
    await run(s);
    clearTimeout((s.worker as any).retryTimer);
  };

  it("20 errors in a row leave cursor and failed count where they were before the streak", async () => {
    const s = setup(30);
    const job = s.repo.add();
    // id 2 fails alone (stays counted), ids 5..30 are the streak
    failFor(s, errorsFor([2, ...range(26).map((i) => i + 4)]));
    await firstPass(s);

    expect(s.sentTo()).toEqual(range(24));
    expect(job).toMatchObject({ status: "processing", last_subscriber_id: 4, sent_count: 3, failed_count: 1 });
    expect(s.streams[0].destroyed).toBe(true);

    s.messenger.copyMessage.mockReset();
    s.messenger.copyMessage.mockResolvedValue(undefined);
    s.worker.wake();
    await idle(s.worker);
    expect(s.sentTo()).toEqual(range(26).map((i) => i + 4));
    expect(job).toMatchObject({ status: "completed", sent_count: 29, failed_count: 1 });
  });

  it("19 errors in a row do not trip it", async () => {
    const s = setup(19);
    const job = s.repo.add();
    failFor(s, errorsFor(range(19)));
    await firstPass(s);
    expect(job).toMatchObject({ status: "completed", failed_count: 19, last_subscriber_id: 19 });
  });

  it.each([
    ["a delivery", {} as Record<number, Error>],
    ["a block", { 11: telegramError(403) } as Record<number, Error>],
  ])("%s resets the streak", async (_name, middle) => {
    const s = setup(30);
    const job = s.repo.add();
    const errors: Record<number, Error> = errorsFor(range(30).filter((i) => i !== 11));
    failFor(s, { ...errors, ...middle });
    await firstPass(s);
    expect(job.status).toBe("completed");
    expect(s.sentTo()).toHaveLength(30);
  });

  it("'chat not found' does not count towards the streak", async () => {
    const s = setup(25);
    const job = s.repo.add();
    failFor(s, Object.fromEntries(range(25).map((i) => [i, telegramError(400, "Bad Request: chat not found")])));
    await firstPass(s);
    expect(job).toMatchObject({ status: "completed", failed_count: 25 });
  });

  it("'chat not found' in the middle of a streak does not reset it", async () => {
    const s = setup(30);
    const job = s.repo.add();
    const errors: Record<number, Error> = errorsFor(range(30));
    errors[11] = telegramError(400, "Bad Request: chat not found");
    failFor(s, errors);
    await firstPass(s);
    expect(s.sentTo()).toEqual(range(21));
    expect(job).toMatchObject({ status: "processing", last_subscriber_id: 0, failed_count: 0 });
  });

  it("a persistent outage ends in 'failed' with nobody skipped", async () => {
    jest.useFakeTimers();
    const s = setup(25);
    const job = s.repo.add();
    failFor(s, errorsFor(range(25)));
    await jest.advanceTimersByTimeAsync(1);
    s.worker.wake();
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    expect(job).toMatchObject({ status: "failed", last_subscriber_id: 0, failed_count: 0 });
    expect(s.sentTo()).toHaveLength(60);
  });
});

describe("error streaks and the saved cursor", () => {
  const down = telegramError(500);
  // ids 1-2 are delivered, everyone from 3 on errors
  const outageFrom3 = async (to: number) => {
    if (to >= 1003) throw down;
  };
  const beforeStreak = { status: "processing", last_subscriber_id: 2, sent_count: 2, failed_count: 0 };

  it("a restart in the middle of a streak skips nobody and counts nobody twice", async () => {
    const first = setup(8);
    const job = first.repo.add();
    first.messenger.copyMessage.mockImplementation(async (to) => {
      if (to === 1006) return new Promise<void>(() => {}); // process dies here
      await outageFrom3(to);
    });
    await first.ready();
    first.worker.wake();
    await until(() => first.sentTo().includes(6));
    expect(job).toMatchObject(beforeStreak);

    const second = setup(8, first.repo);
    await run(second);
    expect(second.sentTo()).toEqual([3, 4, 5, 6, 7, 8]);
    expect(job).toMatchObject({ status: "completed", last_subscriber_id: 8, sent_count: 8, failed_count: 0 });
  });

  it.each(["saving progress", "deactivating a blocked subscriber"])(
    "a database error while %s in the middle of a streak skips nobody",
    async (operation) => {
      jest.useFakeTimers();
      const s = setup(8);
      const job = s.repo.add();
      let outage = true;
      s.messenger.copyMessage.mockImplementation(async (to) => {
        if (outage && to === 1006 && operation !== "saving progress") throw telegramError(403);
        if (outage) await outageFrom3(to);
      });
      s.subscribers.setActiveStatus.mockRejectedValueOnce(new Error("db down"));
      if (operation === "saving progress") {
        const save = s.repo.saveProgress.getMockImplementation()!;
        let calls = 0;
        s.repo.saveProgress.mockImplementation(async (id: number, p: object) => {
          if (++calls === 6) throw new Error("db down");
          return save(id, p);
        });
      }
      await jest.advanceTimersByTimeAsync(1);
      s.worker.wake();
      await jest.advanceTimersByTimeAsync(1000);
      expect(s.sentTo()).toEqual(range(6));
      expect(job).toMatchObject(beforeStreak);

      outage = false;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(s.sentTo()).toEqual([...range(6), 3, 4, 5, 6, 7, 8]);
      expect(job).toMatchObject({ status: "completed", sent_count: 8, failed_count: 0, blocked_count: 0 });
    }
  );

  it.each([500, 2])("a job ending inside a short streak records the real cursor and counters (page size %i)", async (size) => {
    mockConfig.TELEGRAM.PAGE_SIZE = size;
    const s = setup(7);
    const job = s.repo.add();
    s.messenger.copyMessage.mockImplementation(outageFrom3);
    await run(s);
    expect(s.sentTo()).toEqual(range(7)); // the held-back cursor must not cause re-reads
    expect(job).toMatchObject({ status: "completed", last_subscriber_id: 7, sent_count: 2, failed_count: 5 });
    expect(s.texts().at(-1)).toContain("Errors: 5");
  });

  it("a job stopped inside a streak records the real cursor and counters", async () => {
    const s = setup(8);
    const job = s.repo.add();
    s.messenger.copyMessage.mockImplementation(async (to) => {
      if (to === 1005) {
        await s.repo.cancel(job.id);
        s.worker.stopBroadcast(job.id);
      }
      await outageFrom3(to);
    });
    await run(s);
    expect(s.sentTo()).toEqual(range(5));
    expect(job).toMatchObject({ status: "cancelled", last_subscriber_id: 5, sent_count: 2, failed_count: 3 });
  });

  it("if the final save of a streak fails, the retry does not count those errors twice", async () => {
    jest.useFakeTimers();
    const s = setup(5);
    const job = s.repo.add();
    s.messenger.copyMessage.mockImplementation(outageFrom3);
    const save = s.repo.saveProgress.getMockImplementation()!;
    let calls = 0;
    s.repo.saveProgress.mockImplementation(async (id: number, p: object) => {
      if (++calls === 6) throw new Error("db down"); // 5 subscribers, then the final save
      return save(id, p);
    });
    await jest.advanceTimersByTimeAsync(1);
    s.worker.wake();
    await jest.advanceTimersByTimeAsync(1000);
    expect(job).toMatchObject(beforeStreak);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(job).toMatchObject({ status: "completed", last_subscriber_id: 5, sent_count: 2, failed_count: 3 });
  });

  it.each([
    ["a delivery", undefined],
    ["a block", telegramError(403)],
  ])("%s ending a streak moves the saved cursor past it", async (_name, ending) => {
    const s = setup(5);
    s.repo.add();
    s.messenger.copyMessage.mockImplementation(async (to) => {
      if (to < 1003) throw down;
      if (to === 1003 && ending) throw ending;
    });
    await run(s);
    expect(s.repo.saveProgress.mock.calls.slice(0, 3).map((c: any) => [c[1].last_subscriber_id, c[1].failed_count])).toEqual([
      [0, 0],
      [0, 0],
      [3, 2],
    ]);
  });

  it("'chat not found' outside a streak advances the saved cursor", async () => {
    const s = setup(3);
    s.repo.add();
    s.messenger.copyMessage.mockRejectedValue(telegramError(400, "Bad Request: chat not found"));
    await run(s);
    expect(s.repo.saveProgress.mock.calls.map((c: any) => [c[1].last_subscriber_id, c[1].failed_count])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
  });
});

describe("stopping", () => {
  it("stops the running job, never completes it, and moves on to the next one", async () => {
    const s = setup(4);
    const job = s.repo.add();
    const next = s.repo.add();
    s.messenger.copyMessage.mockImplementation(async () => {
      if (s.messenger.copyMessage.mock.calls.length === 2) {
        await s.repo.cancel(job.id);
        s.worker.stopBroadcast(job.id);
      }
    });
    await run(s);

    expect(s.sentTo()).toEqual([1, 2, 1, 2, 3, 4]);
    expect(job).toMatchObject({ status: "cancelled", sent_count: 2 });
    expect(next.status).toBe("completed");
    expect(s.streams[0].destroyed).toBe(true);
    expect(s.texts()).toContain("🛑 Broadcast has been stopped by admin.");
  });

  it("stopping another job's id leaves the running one alone", async () => {
    const s = setup(3);
    const job = s.repo.add();
    s.messenger.copyMessage.mockImplementationOnce(async () => s.worker.stopBroadcast(2));
    await run(s);
    expect(s.sentTo()).toEqual([1, 2, 3]);
    expect(job.status).toBe("completed");
  });

  it("a job cancelled during its last send never becomes completed", async () => {
    const s = setup(1);
    const job = s.repo.add();
    s.messenger.copyMessage.mockImplementationOnce(async () => {
      await s.repo.cancel(job.id);
      s.worker.stopBroadcast(job.id);
    });
    await run(s);
    expect(job.status).toBe("cancelled");
  });
});

describe("speed", () => {
  it("is refused while a broadcast is running and accepted afterwards", async () => {
    const s = setup(1);
    s.repo.add();
    let during: any;
    let runningId: number | null = null;
    s.messenger.copyMessage.mockImplementationOnce(async () => {
      runningId = s.worker.runningJobId;
      s.settings.setBroadcastLimit.mockClear();
      during = await s.worker.setSpeed(10);
    });
    await run(s);
    expect(runningId).toBe(1);
    expect(during.success).toBe(false);
    expect(s.settings.setBroadcastLimit).not.toHaveBeenCalled();
    expect((await s.worker.setSpeed(10)).success).toBe(true);
  });
});
