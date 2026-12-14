import { format } from "mysql2";
import { BroadcastRepository } from "./BroadcastRepository";

jest.mock("../../infrastructure/logger", () => ({
  GetLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

const make = (...results: any[]) => {
  const query = jest.fn();
  results.forEach((r) => query.mockResolvedValueOnce([r]));
  return { query, repo: new BroadcastRepository({ query }) };
};

describe("createBroadcast", () => {
  it("returns true when the row is inserted", async () => {
    const { repo, query } = make({});
    await expect(repo.createBroadcast(1, 2, 3)).resolves.toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO broadcasts"), [1, 2, 3]);
  });

  it("returns false for a duplicate message", async () => {
    const { repo, query } = make();
    query.mockRejectedValue({ code: "ER_DUP_ENTRY" });
    await expect(repo.createBroadcast(1, 2, 3)).resolves.toBe(false);
  });

  it("throws on any other database error", async () => {
    const { repo, query } = make();
    query.mockRejectedValue({ code: "ECONNREFUSED" });
    await expect(repo.createBroadcast(1, 2, 3)).rejects.toThrow("Failed to create");
  });
});

describe("claimNext", () => {
  it("returns null and updates nothing when nothing is pending", async () => {
    const { repo, query } = make([]);
    await expect(repo.claimNext()).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("claims with a status-conditional update that increments attempts", async () => {
    const { repo, query } = make([{ id: 4 }], { affectedRows: 1 }, [{ id: 4, attempts: 1 }]);
    await expect(repo.claimNext()).resolves.toEqual({ id: 4, attempts: 1 });
    const [sql, params] = query.mock.calls[1];
    expect(sql).toContain("attempts = attempts + 1");
    expect(sql).toContain("WHERE id = ? AND status = 'pending'");
    expect(params).toEqual([4]);
  });

  it("tries the next job when someone else won the first one", async () => {
    const { repo, query } = make([{ id: 4 }], { affectedRows: 0 }, [{ id: 5 }], { affectedRows: 1 }, [{ id: 5 }]);
    await expect(repo.claimNext()).resolves.toEqual({ id: 5 });
    expect(query.mock.calls[3][1]).toEqual([5]);
  });
});

describe("state changes", () => {
  it.each([[1, true], [0, false]])("cancel with %i affected row(s) returns %s", async (affectedRows, expected) => {
    const { repo, query } = make({ affectedRows });
    await expect(repo.cancel(9)).resolves.toBe(expected);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("status IN ('pending', 'processing')"), [9]);
  });

  it("finish only changes a job that is still processing", async () => {
    const { repo, query } = make({});
    await repo.finish(9, "completed");
    expect(query).toHaveBeenCalledWith(expect.stringContaining("AND status = 'processing'"), ["completed", 9]);
  });

  it("requeueInterrupted only touches processing jobs", async () => {
    const { repo, query } = make({});
    await repo.requeueInterrupted();
    expect(query.mock.calls[0][0]).toBe("UPDATE broadcasts SET status = 'pending' WHERE status = 'processing'");
  });

  it("saveProgress expands to column assignments for that job only", async () => {
    const { repo, query } = make({});
    await repo.saveProgress(9, { last_subscriber_id: 1, sent_count: 2, failed_count: 3, blocked_count: 4 });
    const [sql, params] = query.mock.calls[0];
    expect(format(sql, params)).toBe(
      "UPDATE broadcasts SET `last_subscriber_id` = 1, `sent_count` = 2, `failed_count` = 3, `blocked_count` = 4 WHERE id = 9"
    );
  });

  it.each(["claimNext", "requeueInterrupted", "cancel", "finish", "saveProgress"])("%s propagates database errors", async (method) => {
    const { repo, query } = make();
    query.mockRejectedValue(new Error("db down"));
    await expect((repo as any)[method](1, {})).rejects.toThrow("db down");
  });
});
