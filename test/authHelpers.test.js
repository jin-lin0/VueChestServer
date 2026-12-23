const test = require("node:test");
const assert = require("node:assert/strict");

const { detectDevice } = require("../services/authSessionService");
const { sanitizeAppearance, sanitizeWorkspaceConfig } = require("../utils/workspaceConfig");

test("auth session helper detects device, browser and forwarded IP", () => {
  assert.deepEqual(
    detectDevice({
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0",
        "x-forwarded-for": "203.0.113.10, 10.0.0.2",
      },
      ip: "127.0.0.1",
    }),
    {
      deviceName: "Mac · Chrome",
      userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0",
      ip: "203.0.113.10",
    },
  );
});

test("workspace config keeps valid app keys and normalizes fields", () => {
  assert.deepEqual(
    sanitizeWorkspaceConfig({
      workspaces: [
        {
          id: "main",
          name: " 主工作区 ",
          items: [
            { appKey: "builtin:1", extra: true },
            { appKey: "market:42" },
            { appKey: "invalid:1" },
          ],
        },
      ],
      updatedAt: "123",
    }),
    {
      version: 1,
      workspaces: [
        {
          id: "main",
          name: "主工作区",
          items: [{ appKey: "builtin:1" }, { appKey: "market:42" }],
        },
      ],
      updatedAt: 123,
    },
  );
});

test("workspace config rejects invalid and oversized workspace collections", () => {
  assert.throws(
    () => sanitizeWorkspaceConfig({ workspaces: [] }),
    (error) => error.status === 400 && error.code === "VALIDATION_ERROR",
  );
  assert.throws(
    () =>
      sanitizeWorkspaceConfig({
        workspaces: [{ id: "main", name: "main", items: [] }],
        padding: "x".repeat(101 * 1024),
      }),
    (error) => error.status === 413 && error.code === "PAYLOAD_TOO_LARGE",
  );
});

test("workspace config preserves emoji and spacing in the name", () => {
  const name = "🧰  " + "工作".repeat(10);
  const config = sanitizeWorkspaceConfig({ workspaces: [{ id: "main", name, items: [] }] });
  assert.equal(config.workspaces[0].name, name);
  assert.equal(Object.hasOwn(config.workspaces[0], "icon"), false);
});

test("工作区外观只同步有效的展示参数，过滤图片内容和未知字段", () => {
  const config = sanitizeWorkspaceConfig({
    preferences: {
      layout: "list",
      cardDensity: "compact",
      columns: 5,
      showAppDescriptions: false,
      showRecent: true,
      showWorkspaceBar: false,
      theme: "dark",
    },
    background: { preset: "solid", color: "#a1B2c3", opacity: 20, intensity: 105 },
    workspaces: [
      {
        id: "one",
        name: "学习",
        items: [],
        appearance: {
          icon: "book",
          useGlobalLayout: false,
          color: "teal",
          layout: "icons",
          columns: 5,
          cardDensity: "compact",
          showRecent: true,
          showAppDescriptions: false,
          background: {
            preset: "photo",
            blur: 3.24,
            intensity: 67.5,
            opacity: 89.7,
            position: "top",
            url: "private",
            data: "private",
            color: "url(test)",
          },
          photo: "private",
        },
      },
      {
        id: "two",
        name: "工作",
        items: [],
        appearance: { icon: "invalid", layout: "flex", columns: 11, background: { preset: "url" } },
      },
    ],
  });
  assert.deepEqual(config.preferences, {
    layout: "list",
    cardDensity: "compact",
    columns: 5,
    showAppDescriptions: false,
    showRecent: true,
  });
  assert.deepEqual(config.background, {
    preset: "solid",
    color: "#a1B2c3",
    opacity: 65,
    intensity: 100,
  });
  assert.deepEqual(config.workspaces[0].appearance, {
    icon: "book",
    useGlobalLayout: false,
    color: "teal",
    layout: "icons",
    columns: 5,
    cardDensity: "compact",
    showRecent: true,
    showAppDescriptions: false,
    background: { preset: "photo", blur: 3.2, intensity: 67.5, opacity: 89.7, position: "top" },
  });
  assert.equal(config.workspaces[1].appearance, undefined);
  const shared = sanitizeAppearance(config.workspaces[0].appearance, { shared: true });
  assert.equal(shared.appearance.background, undefined);
  assert.equal(shared.appearance.icon, "book");
});
