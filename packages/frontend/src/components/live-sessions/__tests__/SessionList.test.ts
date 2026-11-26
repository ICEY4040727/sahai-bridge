import { describe, expect, test } from "bun:test";
import type { ExternalSession } from "shared";
import type { LiveSessionFilters } from "../../../state/liveSessions";
import { filterLiveSessions } from "../SessionList";

const BASE_DATE = new Date("2026-11-27T00:00:00.000Z");
const ALL_VISIBLE: LiveSessionFilters = {
  source: "all",
  search: "",
  includeStale: true,
};

function makeSession(
  overrides: Partial<ExternalSession> & { id: string },
): ExternalSession {
  return {
    source: "claude-code",
    externalSessionId: overrides.id,
    dedupeKey: overrides.id,
    normalizedState: "running",
    updatedAt: BASE_DATE,
    lastSeenAt: BASE_DATE,
    capabilities: [],
    authState: "ok",
    readChannelState: "ok",
    controlAuthState: "ok",
    isStale: false,
    transcriptMode: "off",
    storeTranscript: false,
    isHostInteractive: false,
    isolationVerified: false,
    createdAt: BASE_DATE,
    ...overrides,
  };
}

describe("filterLiveSessions", () => {
  // 回归：includeStale=false 时详情区曾选中列表已隐藏的 stale 会话。
  test("includeStale=false 隐藏 stale 会话，保留其余", () => {
    const sessions = [
      makeSession({ id: "live" }),
      makeSession({ id: "stale", isStale: true }),
    ];

    expect(
      filterLiveSessions(sessions, { ...ALL_VISIBLE, includeStale: false }).map(
        (session) => session.id,
      ),
    ).toEqual(["live"]);
  });

  test("source 过滤只保留指定源", () => {
    const sessions = [
      makeSession({ id: "cc", source: "claude-code" }),
      makeSession({ id: "oc", source: "opencode" }),
    ];

    expect(
      filterLiveSessions(sessions, { ...ALL_VISIBLE, source: "opencode" }).map(
        (session) => session.id,
      ),
    ).toEqual(["oc"]);
  });

  test("search 跨 title/cwd/sourceStatus 且忽略大小写", () => {
    const sessions = [
      makeSession({
        id: "title-match",
        title: "Refactor Live Sessions",
        sourceStatus: "running",
      }),
      makeSession({
        id: "cwd-match",
        title: "Other",
        cwd: "D:/dev/SAHAI-LIVE",
        sourceStatus: "running",
      }),
      makeSession({
        id: "status-match",
        title: "Other",
        cwd: "D:/dev/elsewhere",
        sourceStatus: "waiting_input",
      }),
      makeSession({
        id: "no-match",
        title: "Other",
        cwd: "D:/dev/elsewhere",
        sourceStatus: "running",
      }),
    ];

    const ids = (search: string) =>
      filterLiveSessions(sessions, { ...ALL_VISIBLE, search }).map(
        (session) => session.id,
      );

    expect(ids("live sessions")).toEqual(["title-match"]);
    expect(ids("sahai-live")).toEqual(["cwd-match"]);
    expect(ids("waiting")).toEqual(["status-match"]);
  });
});
