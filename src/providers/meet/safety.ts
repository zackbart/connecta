import { safe, vendorErrors, type ValueSafetyTable } from "../_shared/rest/value-safety.js";

const joinDetails = [
  "meetingUri",
  "meetingCode",
  "config.entryPointAccess",
  "gatewaySipAccess",
  "gatewaySipAccess[].sipAccessCode",
] as const;
const join =
  "Join details are meeting information the organizer shares with invitees; they admit one person to one meeting under the space's access type, not to an account.";
const page = "nextPageToken is only a continuation, usable with the same grant; not an authentication credential.";

export const MEET_VALUE_SAFETY = {
  title: "Google Meet",
  embeddedUrls: {},
  operations: {
    "POST /spaces": vendorErrors(safe(join, joinDetails)),
    "GET /spaces/{spacesId}": vendorErrors(safe(join, joinDetails)),
    "PATCH /spaces/{spacesId}": vendorErrors(safe(join, joinDetails)),
    "GET /spaces/{spacesId}/members": vendorErrors(safe(page, ["nextPageToken"])),
    "GET /conferenceRecords": vendorErrors(safe(page, ["nextPageToken"])),
    "GET /conferenceRecords/{conferenceRecordsId}/participants": vendorErrors(safe(page, ["nextPageToken"])),
    "GET /conferenceRecords/{conferenceRecordsId}/participants/{participantsId}/participantSessions": vendorErrors(
      safe(page, ["nextPageToken"]),
    ),
    "GET /conferenceRecords/{conferenceRecordsId}/recordings": vendorErrors(safe(page, ["nextPageToken"])),
    "GET /conferenceRecords/{conferenceRecordsId}/transcripts": vendorErrors(safe(page, ["nextPageToken"])),
    "GET /conferenceRecords/{conferenceRecordsId}/transcripts/{transcriptsId}/entries": vendorErrors(
      safe(page, ["nextPageToken"]),
    ),
    "GET /conferenceRecords/{conferenceRecordsId}/smartNotes": vendorErrors(safe(page, ["nextPageToken"])),
  },
  fields: {
    nextPageToken: {
      verdict: "keep",
      reason: "Opaque Meet pagination metadata, usable only with the same grant; not an access credential.",
    },
    meetingUri: { verdict: "keep", reason: join },
    meetingCode: { verdict: "keep", reason: join },
    entryPointAccess: {
      verdict: "keep",
      reason: "An enum naming which apps may join (ALL or CREATOR_APP_ONLY); it carries no access value.",
    },
    gatewaySipAccess: { verdict: "keep", reason: join },
    sipAccessCode: { verdict: "keep", reason: join },
  },
} as const satisfies ValueSafetyTable;
