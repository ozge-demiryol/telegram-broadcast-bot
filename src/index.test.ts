const mockOrder: string[] = [];
let mockListens = true;

jest.mock("./infrastructure/logger", () => ({
  GetLogger: () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }),
}));
jest.mock("./config/config", () => ({ CONFIG: { TELEGRAM: { TOKEN: "t", PORT: 1, PUBLIC_URL: "u" } } }));
jest.mock("./infrastructure/database", () => ({ Database: { getInstance: () => ({}) } }));
jest.mock("./commands/loaders/bot.loader", () => ({
  loadBotFeatures: () => ({ broadcastWorker: { wake: () => mockOrder.push("wake") } }),
}));
jest.mock("telegraf", () => ({
  Telegraf: class {
    catch() {}
    webhookCallback() {}
    telegram = { setWebhook: async () => {} };
    // like the real polling launch(), never resolves while running
    launch = () => new Promise(() => mockOrder.push("launch"));
  },
}));
jest.mock("express", () => () => ({
  get() {},
  use() {},
  listen: (_port: number, cb: () => void) => {
    if (!mockListens) return;
    mockOrder.push("listen");
    cb();
  },
}));

describe("startup wakes the worker", () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
  });

  const start = async (mode: string, listens = true) => {
    mockOrder.length = 0;
    mockListens = listens;
    process.env.NODE_ENV = mode;
    jest.isolateModules(() => require("./index"));
    await new Promise(setImmediate);
    return mockOrder;
  };

  it("in production only after the port is listening", async () => {
    expect(await start("production")).toEqual(["listen", "wake"]);
  });

  it("in production not at all when the port was not obtained", async () => {
    expect(await start("production", false)).toEqual([]);
  });

  it("in polling mode even though launch() never resolves", async () => {
    expect(await start("development")).toEqual(["wake", "launch"]);
  });
});
