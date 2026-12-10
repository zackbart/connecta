import { beforeEach, describe, expect, it } from "vitest";
import { googleHarness, type GoogleCall } from "../../../test/fixtures/google-provider.js";
import { calendar } from "./index.js";
import { installOwnedTransport } from "../../../test/fixtures/owned-transport.js";

const BASE = "/calendar/v3";
const ACCESS_TOKEN = "q7J4x9N2v6C8r3L5";
const harness = googleHarness(calendar, {
  name: "calendar",
  purpose: "Team scheduling",
  subject: "alice@example.com",
  accessToken: ACCESS_TOKEN,
});
const { calls, connection, call } = harness;
beforeEach(() => {
  installOwnedTransport();
});

const INVITE = {
  id: "evt1",
  status: "confirmed",
  summary: "Planning",
  start: { dateTime: "2026-11-20T09:00:00-05:00", timeZone: "America/New_York" },
  end: { dateTime: "2026-11-20T09:30:00-05:00", timeZone: "America/New_York" },
  organizer: { email: "bob@example.com" },
  attendees: [
    { email: "bob@example.com", organizer: true, responseStatus: "accepted" },
    { email: "alice@example.com", self: true, responseStatus: "needsAction" },
    { email: "carol@example.com", responseStatus: "tentative", comment: "Maybe late" },
  ],
  conferenceData: {
    conferenceId: "abc-defg-hij",
    entryPoints: [
      { entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij", meetingCode: "abc-defg-hij" },
      { entryPointType: "phone", uri: "tel:+1-555-0100", pin: "918273645", passcode: "secret-pass" },
    ],
  },
};

type Event = typeof INVITE & { etag?: string };

function respond(event: Event, email: string, responseStatus: string): Event {
  return {
    ...event,
    attendees: event.attendees.map((attendee) =>
      attendee.email === email ? { ...attendee, responseStatus } : attendee,
    ),
  };
}

function googlePatch(event: Event, c: GoogleCall): { status?: number; body: unknown; event?: Event } {
  const expected = c.headers.get("if-match");
  if (expected !== null && expected !== event.etag)
    return {
      status: 412,
      body: { error: { code: 412, message: "Precondition Failed", errors: [{ reason: "conditionNotMet" }] } },
    };
  const { attendeesOmitted, attendees, ...fields } = c.body;
  const merged =
    attendees === undefined
      ? event.attendees
      : attendeesOmitted
        ? event.attendees.map((attendee) => attendees.find((entry: any) => entry.email === attendee.email) ?? attendee)
        : attendees;
  const next = { ...event, ...fields, attendees: merged, etag: `"${Number(event.etag!.slice(1, -1)) + 1}"` };
  return { body: next, event: next };
}

function concurrentEvent(change: (event: Event) => Event) {
  const google = {
    event: { ...structuredClone(INVITE), etag: '"1"' } as Event,
    route: (c: GoogleCall) => {
      if (c.method === "GET") {
        const read = structuredClone(google.event);
        google.event = { ...change(google.event), etag: '"2"' };
        return { body: read };
      }
      const reply = googlePatch(google.event, c);
      if (reply.event) google.event = reply.event;
      return reply;
    },
  };
  return google;
}

describe("events", () => {
  it("creates an event with a Meet request, and sends invitations only as asked", async () => {
    harness.route = (c) =>
      c.method === "POST" ? { body: { ...INVITE, id: "new1", hangoutLink: "https://meet.google.com/x" } } : undefined;
    const connector = connection();
    const result = await call(connector, "create_event", {
      summary: "Planning",
      start: { dateTime: "2026-11-20T09:00:00-05:00" },
      end: { dateTime: "2026-11-20T09:30:00-05:00" },
      attendees: [{ email: "bob@example.com" }],
      addGoogleMeet: true,
      sendUpdates: "none",
    });
    expect(calls).toHaveLength(1);
    const [sent] = calls;
    expect(sent!.url.pathname).toBe(`${BASE}/calendars/primary/events`);
    expect(sent!.url.searchParams.get("conferenceDataVersion")).toBe("1");
    expect(sent!.url.searchParams.get("sendUpdates")).toBe("none");
    expect(sent!.body.conferenceData.createRequest).toMatchObject({ conferenceSolutionKey: { type: "hangoutsMeet" } });
    expect(sent!.body.conferenceData.createRequest.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent!.body.attendees).toEqual([{ email: "bob@example.com" }]);
    expect(result).toMatchObject({ id: "new1", calendarId: "primary", meetLink: "https://meet.google.com/x" });

    calls.length = 0;
    await call(connector, "quick_add_event", { text: "Lunch tomorrow at noon" });
    expect(calls[0]!.url.pathname).toBe(`${BASE}/calendars/primary/events/quickAdd`);
    expect(calls[0]!.url.searchParams.get("text")).toBe("Lunch tomorrow at noon");
    expect(calls[0]!.url.searchParams.has("sendUpdates")).toBe(false);
  });

  it("refuses malformed or contradictory times in one refusal, before any request", async () => {
    const connector = connection();
    const refusal = await call(connector, "create_event", {
      summary: "Bad",
      start: { dateTime: "2026-11-20 09:00" },
      end: { date: "2026-11-21" },
      recurrence: ["RRULE:FREQ=WEEKLY"],
    }).catch((error) => error);
    expect(refusal).toMatchObject({ code: "invalid_args" });
    expect(refusal.validation.issues.map((issue: { path: string }) => issue.path)).toEqual([
      "/start/dateTime",
      "/start/timeZone",
    ]);
    expect(refusal.message).toContain("/start/dateTime");
    const reminders = await call(connector, "create_event", {
      summary: "Reminders",
      start: { dateTime: "2026-11-20T09:00:00Z" },
      end: { dateTime: "2026-11-20T10:00:00Z" },
      reminders: { useDefault: true, overrides: [{ method: "popup", minutes: 10 }] },
    }).catch((error) => error);
    expect(reminders.validation.issues.map((issue: { path: string }) => issue.path)).toEqual(["/reminders/overrides"]);
    expect(reminders.message).toContain("/reminders/overrides");
    await expect(
      call(connector, "create_event", {
        summary: "Backwards",
        start: { date: "2026-11-21" },
        end: { date: "2026-11-20" },
      }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await expect(
      call(connector, "create_event", {
        summary: "No offset",
        start: { dateTime: "2026-11-20T09:00:00", timeZone: "America/New_York" },
        end: { dateTime: "2026-11-20T10:00:00", timeZone: "America/New_York" },
      }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await expect(
      call(connector, "update_event", { eventId: "evt1", start: { dateTime: "2026-11-20T09:00:00Z" } }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await expect(call(connector, "update_event", { eventId: "evt1" })).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(0);
  });

  it("answers an invitation with Google's participant-only patch, naming no other guest", async () => {
    harness.route = (c) =>
      c.method === "GET" ? { body: INVITE } : { body: googlePatch({ ...INVITE, etag: '"1"' }, c).body };
    const result = await call(connection(), "respond_to_event", {
      eventId: "evt1",
      response: "accepted",
      sendUpdates: "all",
    });
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(calls[1]!.url.searchParams.get("sendUpdates")).toBe("all");
    expect(calls[1]!.body).toEqual({
      attendeesOmitted: true,
      attendees: [{ email: "alice@example.com", self: true, responseStatus: "accepted" }],
    });
    expect(result.myResponseStatus).toBe("accepted");
  });

  it("never reverts a guest's answer saved between the read and the user's own answer", async () => {
    const google = concurrentEvent((event) => respond(event, "carol@example.com", "accepted"));
    harness.route = google.route;
    await call(connection(), "respond_to_event", { eventId: "evt1", response: "declined", comment: "Out that day" });
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(google.event.attendees).toEqual([
      INVITE.attendees[0],
      { email: "alice@example.com", self: true, responseStatus: "declined", comment: "Out that day" },
      { email: "carol@example.com", responseStatus: "accepted", comment: "Maybe late" },
    ]);
  });

  it("answers even when Google cut the guest list, and refuses an event the user is not invited to", async () => {
    const connector = connection();
    harness.route = () => ({ body: { ...INVITE, attendees: [INVITE.attendees[0]] } });
    await expect(call(connector, "respond_to_event", { eventId: "evt1", response: "declined" })).rejects.toMatchObject({
      code: "invalid_args",
    });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    harness.route = (c) =>
      c.method === "GET"
        ? { body: { ...INVITE, attendeesOmitted: true, attendees: [INVITE.attendees[1]] } }
        : { body: { ...INVITE, attendeesOmitted: true, attendees: c.body.attendees } };
    await call(connector, "respond_to_event", { eventId: "evt1", response: "declined" });
    expect(calls.at(-1)!.body).toEqual({
      attendeesOmitted: true,
      attendees: [{ email: "alice@example.com", self: true, responseStatus: "declined" }],
    });
  });

  it("adds and removes guests without replacing the others' responses, against the version read", async () => {
    harness.route = (c) =>
      c.method === "GET" ? { body: { ...INVITE, etag: '"7"' } } : { body: { ...INVITE, attendees: c.body.attendees } };
    await call(connection(), "update_event", {
      calendarId: "team@example.com",
      eventId: "evt1",
      summary: "Planning v2",
      addAttendees: [{ email: "dave@example.com", optional: true }, { email: "BOB@example.com" }],
      removeAttendees: ["Carol@example.com"],
    });
    expect(calls[1]!.url.pathname).toBe(`${BASE}/calendars/team%40example.com/events/evt1`);
    expect(calls[1]!.headers.get("if-match")).toBe('"7"');
    expect(calls[1]!.body).toEqual({
      summary: "Planning v2",
      attendees: [INVITE.attendees[0], INVITE.attendees[1], { email: "dave@example.com", optional: true }],
    });

    calls.length = 0;
    await call(connection(), "update_event", { eventId: "evt1", summary: "No guest change" });
    expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
    expect(calls[0]!.headers.has("if-match")).toBe(false);
  });

  it("reports a guest-list change that raced another edit as a conflict, sent once and never replayed", async () => {
    const google = concurrentEvent((event) => respond(event, "carol@example.com", "accepted"));
    harness.route = google.route;
    const refusal = await call(connection(), "update_event", {
      eventId: "evt1",
      addAttendees: [{ email: "dave@example.com" }],
    }).catch((error) => error);
    expect(refusal).toMatchObject({ code: "conflict" });
    expect(refusal.message).toMatch(/changed after it was read/);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
    expect(calls[1]!.headers.get("if-match")).toBe('"1"');
    expect(google.event.etag).toBe('"2"');
    expect(google.event.attendees).toEqual(respond(INVITE, "carol@example.com", "accepted").attendees);
  });

  it("refuses a guest-list change when Google returns no ETag to guard it", async () => {
    harness.route = () => ({ body: INVITE });
    await expect(
      call(connection(), "update_event", { eventId: "evt1", removeAttendees: ["carol@example.com"] }),
    ).rejects.toMatchObject({ code: "connector_call_failed" });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("withholds conference join secrets and keeps the join link", async () => {
    harness.route = () => ({ body: INVITE });
    const connector = connection();
    const event = await call(connector, "get_event", { eventId: "evt1" });
    expect(event).toMatchObject({ meetLink: "https://meet.google.com/abc-defg-hij", organizer: "bob@example.com" });
    const raw = await call(connector, "calendar_api_read", { path: "/calendars/primary/events/evt1" });
    const entry = raw.data.conferenceData.entryPoints[1];
    expect(entry.pin).toBe("[redacted]");
    expect(entry.passcode).toBe("[redacted]");
    expect(raw.data.conferenceData.entryPoints[0].meetingCode).toBe("abc-defg-hij");
    expect(JSON.stringify([event, raw])).not.toMatch(/918273645|secret-pass/);
  });

  it("lists occurrences by default and pages with a bound cursor", async () => {
    harness.route = (c) =>
      c.url.searchParams.get("pageToken") === "page-2"
        ? { body: { items: [{ id: "evt2", summary: "Two", start: { date: "2026-11-21" } }] } }
        : { body: { items: [INVITE], nextPageToken: "page-2" } };
    const connector = connection();
    const first = await call(connector, "list_events", {
      timeMin: "2026-11-20T00:00:00Z",
      timeMax: "2026-11-22T00:00:00Z",
      orderBy: "startTime",
    });
    expect(calls[0]!.url.searchParams.get("singleEvents")).toBe("true");
    expect(first.items[0]).toMatchObject({ id: "evt1", attendeeCount: 3, myResponseStatus: "needsAction" });
    expect(first.items[0]).not.toHaveProperty("description");
    expect(first.page.hasMore).toBe(true);
    const second = await call(connector, "list_events", {
      timeMin: "2026-11-20T00:00:00Z",
      timeMax: "2026-11-22T00:00:00Z",
      orderBy: "startTime",
      cursor: first.page.nextCursor,
    });
    expect(calls[1]!.url.searchParams.get("pageToken")).toBe("page-2");
    expect(second).toEqual({
      items: [{ id: "evt2", summary: "Two", start: { date: "2026-11-21" } }],
      page: { hasMore: false },
    });
    await expect(
      call(connector, "list_events", { calendarId: "other", cursor: first.page.nextCursor }),
    ).rejects.toMatchObject({ code: "invalid_args" });
    await expect(call(connector, "list_events", { singleEvents: false, orderBy: "startTime" })).rejects.toMatchObject({
      code: "invalid_args",
    });
    expect(calls).toHaveLength(2);
  });

  it("carries no sent secret Google echoes in a page token inside the cursor", async () => {
    harness.route = () => ({ body: { items: [], nextPageToken: `page-${ACCESS_TOKEN}` } });
    const listed = await call(connection(), "list_events", {});
    const cursor = String(listed.page.nextCursor);
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
    );
    expect(decoded).not.toContain(ACCESS_TOKEN.slice(0, 8));
  });

  it("reads free/busy as a reviewed read-only POST; an error or a missing calendar is unknown, not free", async () => {
    harness.route = () => ({
      body: {
        timeMin: "2026-11-20T14:00:00.000Z",
        timeMax: "2026-11-20T17:00:00.000Z",
        calendars: {
          "alice@example.com": { busy: [{ start: "2026-11-20T14:00:00Z", end: "2026-11-20T15:00:00Z" }] },
          "ext@example.org": { errors: [{ domain: "global", reason: "notFound" }], busy: [] },
        },
      },
    });
    const result = await call(connection({ readOnly: true }), "query_free_busy", {
      timeMin: "2026-11-20T14:00:00Z",
      timeMax: "2026-11-20T17:00:00Z",
      calendars: ["alice@example.com", "ext@example.org", "ghost@example.com"],
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      body: { items: [{ id: "alice@example.com" }, { id: "ext@example.org" }, { id: "ghost@example.com" }] },
    });
    expect(result.calendars).toEqual([
      {
        id: "alice@example.com",
        status: "ok",
        busy: [{ start: "2026-11-20T14:00:00Z", end: "2026-11-20T15:00:00Z" }],
      },
      { id: "ext@example.org", status: "error", errors: ["notFound"] },
      { id: "ghost@example.com", status: "missing" },
    ]);
  });

  it("expands a group into its members' busy intervals and keeps group and member failures", async () => {
    const busy = { start: "2026-11-20T15:00:00Z", end: "2026-11-20T15:30:00Z" };
    harness.route = () => ({
      body: {
        groups: {
          "team@example.com": { calendars: ["bob@example.com", "carol@example.com"] },
          "eng@example.com": { calendars: ["bob@example.com", "dan@example.com", "erin@example.com"] },
          "all@example.com": { errors: [{ domain: "global", reason: "groupTooBig" }] },
        },
        calendars: {
          "bob@example.com": { busy: [busy] },
          "carol@example.com": { busy: [] },
          "dan@example.com": { errors: [{ domain: "global", reason: "notFound" }], busy: [] },
        },
      },
    });
    const result = await call(connection(), "query_free_busy", {
      timeMin: "2026-11-20T14:00:00Z",
      timeMax: "2026-11-20T17:00:00Z",
      calendars: ["team@example.com", "eng@example.com", "all@example.com"],
    });
    expect(result.calendars).toEqual([
      {
        id: "team@example.com",
        status: "ok",
        members: [
          { id: "bob@example.com", status: "ok", busy: [busy] },
          { id: "carol@example.com", status: "ok", busy: [] },
        ],
      },
      {
        id: "eng@example.com",
        status: "error",
        members: [
          { id: "bob@example.com", status: "ok", busy: [busy] },
          { id: "dan@example.com", status: "error", errors: ["notFound"] },
          { id: "erin@example.com", status: "missing" },
        ],
      },
      { id: "all@example.com", status: "error", errors: ["groupTooBig"] },
    ]);
  });
});

describe("the hatch", () => {
  it("refuses push notification channels before any request, and admits sharing rules", async () => {
    const connector = connection();
    for (const path of [
      "/calendars/primary/events/watch",
      "/calendars/primary/acl/watch",
      "/users/me/calendarList/watch",
      "/users/me/settings/watch",
      "/channels/stop",
    ])
      await expect(
        call(connector, "calendar_api_write", { method: "POST", path, body: { id: "c", type: "web_hook" } }),
      ).rejects.toMatchObject({ code: "invalid_args" });
    expect(calls).toHaveLength(0);
    harness.route = () => ({ body: { id: "user:bob@example.com", role: "reader" } });
    const shared = await call(connector, "calendar_api_write", {
      method: "POST",
      path: "/calendars/primary/acl",
      body: { role: "reader", scope: { type: "user", value: "bob@example.com" } },
    });
    expect(shared.data).toMatchObject({ role: "reader" });
    expect(calls[0]!.url.pathname).toBe(`${BASE}/calendars/primary/acl`);
  });

  it("builds in OAuth mode with exactly the Calendar scope", () => {
    const connector = calendar("calendar", {
      purpose: "Team scheduling",
      oauth: { clientId: "client-id", clientSecret: "client-secret" },
      authScope: "personal",
    } as unknown as Parameters<typeof calendar>[1]);
    expect(connector.description).toContain("each person's own connected Google account");
  });
});
