import { Telegraf, Telegram } from "telegraf";
import { broadcastCommand } from "./broadcast";

jest.mock("../../infrastructure/logger", () => ({
  GetLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));

let updateId = 0;
const press = (from: number, data: string): any => ({
  update_id: ++updateId,
  callback_query: {
    id: String(updateId), chat_instance: "x", data,
    from: { id: from, is_bot: false, first_name: "u" },
    message: { message_id: 50, date: 0, chat: { id: from, type: "private" } },
  },
});

const ADMIN = 1;
const STRANGER = 2;

describe("broadcast buttons", () => {
  let bot: Telegraf;
  let api: jest.SpyInstance;
  const subscribers = { findByTelegramId: jest.fn() };
  const broadcasts = { getOngoingBroadcasts: jest.fn(), createBroadcast: jest.fn(), cancel: jest.fn() };
  const worker = { wake: jest.fn(), stopBroadcast: jest.fn(), runningJobId: null as number | null };
  const calls = (method: string) => api.mock.calls.filter((c) => c[0] === method).map((c) => c[1]);

  beforeEach(() => {
    jest.clearAllMocks();
    subscribers.findByTelegramId.mockImplementation(async (id: number) => (id === ADMIN ? { isAdmin: true } : null));
    broadcasts.getOngoingBroadcasts.mockResolvedValue([]);
    worker.runningJobId = 7;
    broadcasts.createBroadcast.mockResolvedValue(true);
    broadcasts.cancel.mockResolvedValue(true);
    bot = new Telegraf("123:FAKE");
    bot.botInfo = { id: 1, is_bot: true, first_name: "bot", username: "bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as any;
    api = jest.spyOn(Telegram.prototype, "callApi").mockResolvedValue({ message_id: 1 } as any);
    broadcastCommand(bot, subscribers as any, broadcasts as any, worker as any);
  });
  afterEach(() => { api.mockRestore(); jest.restoreAllMocks(); });

  it("an admin pressing Confirm creates the broadcast and wakes the worker", async () => {
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    expect(broadcasts.createBroadcast).toHaveBeenCalledWith(ADMIN, 5, ADMIN);
    expect(worker.wake).toHaveBeenCalledTimes(1);
  });

  it("a non-admin pressing Confirm cannot start a broadcast", async () => {
    await bot.handleUpdate(press(STRANGER, "confirm_bc_5"));
    expect(broadcasts.createBroadcast).not.toHaveBeenCalled();
    expect(worker.wake).not.toHaveBeenCalled();
    expect(calls("editMessageText")).toHaveLength(0);
    expect(calls("answerCallbackQuery")).toEqual([
      expect.objectContaining({ text: "Only admins can use this button.", show_alert: true }),
    ]);
  });

  it("a revoked admin's old Confirm button no longer starts a broadcast", async () => {
    subscribers.findByTelegramId.mockResolvedValue({ isAdmin: false });
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    expect(broadcasts.createBroadcast).not.toHaveBeenCalled();
    expect(worker.wake).not.toHaveBeenCalled();
  });

  it.each(["stop_broadcast", "stop_broadcast_3"])("a non-admin pressing %s cannot stop or cancel anything", async (data) => {
    await bot.handleUpdate(press(STRANGER, data));
    expect(broadcasts.cancel).not.toHaveBeenCalled();
    expect(worker.stopBroadcast).not.toHaveBeenCalled();
  });

  it.each([
    ["stop_broadcast_3", 3],
    ["stop_broadcast", 7], // old button: the running job
  ])("an admin pressing %s cancels job %i in the database, then stops it", async (data, id) => {
    await bot.handleUpdate(press(ADMIN, data));
    expect(broadcasts.cancel).toHaveBeenCalledWith(id);
    expect(worker.stopBroadcast).toHaveBeenCalledWith(id);
    expect(broadcasts.cancel.mock.invocationCallOrder[0]).toBeLessThan(worker.stopBroadcast.mock.invocationCallOrder[0]);
  });

  it("pressing Stop on a finished job says it already finished", async () => {
    broadcasts.cancel.mockResolvedValue(false);
    await bot.handleUpdate(press(ADMIN, "stop_broadcast_3"));
    expect(worker.stopBroadcast).not.toHaveBeenCalled();
    expect(calls("sendMessage")).toEqual([expect.objectContaining({ text: expect.stringContaining("already finished") })]);
  });

  it("an old Stop button with nothing running cancels nothing", async () => {
    worker.runningJobId = null;
    await bot.handleUpdate(press(ADMIN, "stop_broadcast"));
    expect(broadcasts.cancel).not.toHaveBeenCalled();
    expect(calls("answerCallbackQuery")).toEqual([expect.objectContaining({ text: "Broadcast already finished." })]);
  });

  it("does not stop the loop when cancelling in the database fails", async () => {
    broadcasts.cancel.mockRejectedValue(new Error("db down"));
    await bot.handleUpdate(press(ADMIN, "stop_broadcast_3"));
    expect(worker.stopBroadcast).not.toHaveBeenCalled();
    expect(calls("sendMessage")).toEqual([expect.objectContaining({ text: "Failed to stop broadcast." })]);
  });

  it("confirming an already queued message alerts the admin and wakes nothing", async () => {
    broadcasts.createBroadcast.mockResolvedValue(false);
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    expect(worker.wake).not.toHaveBeenCalled();
    expect(calls("answerCallbackQuery")).toEqual([
      expect.objectContaining({ text: "This message is already queued or was already broadcast.", show_alert: true }),
    ]);
  });

  // Telegram rejects an edit that changes nothing, which is what a second press does
  it("a double click on Confirm shows the already-queued alert", async () => {
    broadcasts.createBroadcast.mockResolvedValueOnce(true).mockResolvedValue(false);
    let edits = 0;
    api.mockImplementation(async (method: string) => {
      if (method === "editMessageText" && ++edits > 1) throw new Error("400: Bad Request: message is not modified");
      return { message_id: 1 };
    });
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    expect(worker.wake).toHaveBeenCalledTimes(1);
    expect(calls("answerCallbackQuery")[1]).toEqual(
      expect.objectContaining({ text: "This message is already queued or was already broadcast." })
    );
  });

  it("tells the admin when creating the broadcast fails, and wakes nothing", async () => {
    broadcasts.createBroadcast.mockRejectedValue(new Error("db down"));
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    expect(worker.wake).not.toHaveBeenCalled();
    expect(calls("answerCallbackQuery")).toEqual([expect.objectContaining({ text: "An error occurred." })]);
  });

  it("warns that the request is queued when another broadcast is ongoing", async () => {
    broadcasts.getOngoingBroadcasts.mockResolvedValue([{ id: 1 }]);
    await bot.handleUpdate(press(ADMIN, "confirm_bc_5"));
    expect(calls("sendMessage")).toEqual([expect.objectContaining({ text: expect.stringContaining("queued") })]);
  });

  it("a non-admin pressing Cancel does not edit the confirmation message", async () => {
    await bot.handleUpdate(press(STRANGER, "cancel_bc"));
    expect(calls("editMessageText")).toHaveLength(0);
  });

  it("an admin pressing Cancel edits the confirmation message", async () => {
    await bot.handleUpdate(press(ADMIN, "cancel_bc"));
    expect(calls("editMessageText")).toHaveLength(1);
  });
});
