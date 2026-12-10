/**
 * Team Yulsa — discovery-call booking API (Google Apps Script).
 *
 * SETUP (once):
 *   1. Paste this whole file into Code.gs (replace everything).
 *   2. Services (+) → add "Calendar API" (the advanced service, not CalendarApp).
 *   3. Run installReminderTrigger() once and approve the permissions.
 *   4. Deploy → Manage deployments → Edit → Version: New version → Deploy.
 *
 * The site sends: { name, email, company, service, date, time, timeZone, message }
 * where date is YYYY-MM-DD and time is 24-hour HH:mm in the visitor's IANA zone.
 */

const CALENDAR_ID = "yulsaadvisors@gmail.com";
const BOOKING_DURATION_MINUTES = 30;

// Reminder emails sent to the client (not to the team calendar, which Google
// handles with the event's own reminders block).
const REMINDER_60_MINUTES = 60;
const REMINDER_10_MINUTES = 10;

// A reminder is sent once, when the call is this many minutes away. The window
// is generous because time-driven triggers can run a little late.
const REMINDER_60_EARLIEST_LEFT = 40; // do not send "in an hour" if only 30 min left
const REMINDER_10_WINDOW = 11;        // fire as soon as the call is under 11 minutes away

/**
 * Simple browser test.
 */
function doGet() {
  return ContentService
    .createTextOutput("Yulsa Discovery Call Booking API is running.")
    .setMimeType(ContentService.MimeType.TEXT);
}

/**
 * Receives booking requests from the website.
 */
function doPost(e) {
  try {
    const raw = e && e.postData && e.postData.contents;

    if (!raw) {
      throw bookingError_("Empty request body.", "INVALID_REQUEST");
    }

    const data = JSON.parse(raw);
    const result = createDiscoveryCall(data);

    return jsonResponse({
      success: true,
      message: "Your discovery call has been booked successfully.",
      booking: result
    });
  } catch (error) {
    console.error(error);

    return jsonResponse({
      success: false,
      code: error.code || "BOOKING_FAILED",
      message: error.message
    });
  }
}

/**
 * Creates a real discovery-call booking.
 */
function createDiscoveryCall(data) {
  const name = clean_(data.name);
  const email = clean_(data.email);
  const company = clean_(data.company);
  const service = clean_(data.service);
  const message = clean_(data.message).slice(0, 2000);
  const date = clean_(data.date);
  const time = clean_(data.time);
  const timeZone = clean_(data.timeZone);

  const missing = [
    ["name", name],
    ["email", email],
    ["company", company],
    ["service", service],
    ["message", message],
    ["date", date],
    ["time", time],
    ["timeZone", timeZone]
  ].filter(function (pair) {
    return !pair[1];
  });

  if (missing.length > 0) {
    throw bookingError_(
      "Missing required field: " + missing[0][0],
      "INVALID_REQUEST"
    );
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw bookingError_(
      "That email address does not look right.",
      "INVALID_REQUEST"
    );
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    throw bookingError_(
      "Please choose a valid date and time.",
      "INVALID_REQUEST"
    );
  }

  if (!isValidTimeZone_(timeZone)) {
    throw bookingError_(
      "We could not read that timezone. Please pick one from the list.",
      "INVALID_REQUEST"
    );
  }

  // Convert the visitor's wall clock in their zone into one exact instant.
  const startTime = convertToDate(date, time, timeZone);

  // Daylight-saving gaps (for example 2:30 AM on the US spring-forward day) do
  // not exist. Reject them instead of silently booking a different hour.
  if (formatInZone_(startTime, timeZone, "yyyy-MM-dd HH:mm") !== date + " " + time) {
    throw bookingError_(
      "That time does not exist on that date because the clocks change. Please pick another time.",
      "INVALID_REQUEST"
    );
  }

  if (startTime.getTime() < Date.now()) {
    throw bookingError_(
      "That time has already passed. Please choose a future date and time.",
      "INVALID_REQUEST"
    );
  }

  const endTime = new Date(
    startTime.getTime() + BOOKING_DURATION_MINUTES * 60 * 1000
  );

  // Two visitors can submit the same slot at the same moment. The lock makes
  // the conflict check and the insert atomic, so only one of them wins.
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(15000)) {
    throw bookingError_(
      "The booking system is busy right now. Please try again in a moment.",
      "BUSY"
    );
  }

  try {
    const conflicts = Calendar.Events.list(CALENDAR_ID, {
      timeMin: startTime.toISOString(),
      timeMax: endTime.toISOString(),
      singleEvents: true,
      orderBy: "startTime"
    });

    const hasConflict = (conflicts.items || []).some(function (event) {
      // Cancelled events and "free" reminders should not block a call.
      return event.status !== "cancelled" && event.transparency !== "transparent";
    });

    if (hasConflict) {
      throw bookingError_(
        "That time is no longer available. Please choose another date or time.",
        "SLOT_TAKEN"
      );
    }

    const event = {
      summary: "Team Yulsa Discovery Call — " + name,

      // The visitor is an attendee, so they see this text in the invite email.
      // Show only their own time and zone: the team's time is irrelevant to
      // them, and Google Calendar already renders the event in each viewer's
      // own timezone, so the team still sees the correct Nepal time.
      description:
        "Yulsa Discovery Call\n\n" +
        "Name: " + name + "\n" +
        "Email: " + email + "\n" +
        "Company: " + company + "\n" +
        "Service: " + service + "\n" +
        "Message: " + message + "\n\n" +
        "When: " + describeTime_(startTime, timeZone) + "\n" +
        "Time zone: " + timeZone,

      start: {
        dateTime: startTime.toISOString(),
        timeZone: timeZone
      },

      end: {
        dateTime: endTime.toISOString(),
        timeZone: timeZone
      },

      attendees: [
        {
          email: email
        }
      ],

      // Reminders for the team calendar. The client gets their own emails from
      // sendClientReminders() below, because Google does not let us push
      // reminder timings onto a guest's calendar.
      reminders: {
        useDefault: false,
        overrides: [
          { method: "email", minutes: 60 },
          { method: "popup", minutes: 5 }
        ]
      },

      // Private markers let the reminder job find these events and remember
      // which emails have already gone out. They are invisible to the client.
      extendedProperties: {
        private: {
          yulsaBooking: "1",
          clientName: name,
          clientEmail: email,
          clientTz: timeZone
        }
      },

      conferenceData: {
        createRequest: {
          requestId:
            "yulsa-" +
            new Date().getTime() +
            "-" +
            Math.random().toString(36).substring(2),

          conferenceSolutionKey: {
            type: "hangoutsMeet"
          }
        }
      }
    };

    const createdEvent = Calendar.Events.insert(event, CALENDAR_ID, {
      conferenceDataVersion: 1,
      sendUpdates: "all"
    });

    return {
      eventId: createdEvent.id,
      meetLink: findMeetLink_(createdEvent),
      start: startTime.toISOString(),
      end: endTime.toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

/* --------------------------------------------------------------------------
 * Client reminder emails
 *
 * Google sends the invitation, but a guest's reminder timings are controlled by
 * the guest's own calendar settings. This job scans the team calendar every
 * minute and emails the client at the times we promise, regardless of which
 * email provider they use.
 * ------------------------------------------------------------------------ */

/**
 * Runs on a 1-minute trigger. Sends the 60-minute and 10-minute emails once.
 */
function sendClientReminders() {
  const now = new Date();
  const horizon = new Date(now.getTime() + (REMINDER_60_MINUTES + 5) * 60000);

  const response = Calendar.Events.list(CALENDAR_ID, {
    timeMin: now.toISOString(),
    timeMax: horizon.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    showDeleted: false,
    maxResults: 100,
    privateExtendedProperty: "yulsaBooking=1"
  });

  const events = response.items || [];
  const log = [];

  events.forEach(function (event) {
    try {
      const outcome = remindForEvent_(event, now);
      if (outcome) log.push(outcome);
    } catch (error) {
      console.error("Reminder failed for " + event.id + ": " + error.message);
    }
  });

  if (log.length > 0) console.log(log.join("\n"));
  return log;
}

/**
 * Decides which reminder (if any) an event is due for, sends it, and records it.
 */
function remindForEvent_(event, now) {
  if (event.status === "cancelled") return null;
  if (!event.start || !event.start.dateTime) return null;

  const startMs = new Date(event.start.dateTime).getTime();
  const minutesLeft = (startMs - now.getTime()) / 60000;

  if (minutesLeft <= 0) return null;

  const props = (event.extendedProperties && event.extendedProperties.private) || {};
  const to = props.clientEmail || (event.attendees && event.attendees[0] && event.attendees[0].email);
  if (!to) return null;

  const name = props.clientName || "there";
  const timeZone = props.clientTz || event.start.timeZone || "UTC";
  const meetLink = findMeetLink_(event);
  const whenText = describeTime_(new Date(startMs), timeZone);

  if (!props.remind60Sent && minutesLeft <= REMINDER_60_MINUTES + 1 && minutesLeft > REMINDER_60_EARLIEST_LEFT) {
    sendReminderEmail_(to, "hour", name, whenText, timeZone, meetLink, REMINDER_60_MINUTES, event);
    return "sent 60-minute reminder to " + to + " (" + Math.round(minutesLeft) + " min left)";
  }

  if (!props.remind10Sent && minutesLeft <= REMINDER_10_WINDOW) {
    sendReminderEmail_(to, "soon", name, whenText, timeZone, meetLink, REMINDER_10_MINUTES, event);
    return "sent 10-minute reminder to " + to + " (" + Math.round(minutesLeft) + " min left)";
  }

  return null;
}

/**
 * Sends one reminder email and marks the event so it is never sent twice.
 */
function sendReminderEmail_(to, kind, name, whenText, timeZone, meetLink, minutes, event) {
  const firstName = String(name).split(/\s+/)[0];
  const subject =
    kind === "hour"
      ? "Your Team Yulsa call is in about an hour"
      : "Your Team Yulsa call starts in " + minutes + " minutes";

  const intro =
    kind === "hour"
      ? "Just a reminder that your discovery call with Team Yulsa starts in about an hour."
      : "Your discovery call with Team Yulsa starts in " + minutes + " minutes.";

  const link = meetLink || "";

  const body =
    "Hi " + firstName + ",\n\n" +
    intro + "\n\n" +
    whenText + "\n" +
    "Duration: " + BOOKING_DURATION_MINUTES + " minutes\n" +
    "Your timezone: " + timeZone + "\n\n" +
    (link
      ? "Join the Google Meet:\n" + link + "\n\n"
      : "We will send the meeting link before the call.\n\n") +
    "Need to move it? Just reply to this email.\n\n" +
    "— Team Yulsa";

  const htmlBody =
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#1a2438;max-width:520px">' +
      "<p>Hi " + escapeHtml_(firstName) + ",</p>" +
      "<p>" + escapeHtml_(intro) + "</p>" +
      '<p style="margin:18px 0">' +
        "<strong>" + escapeHtml_(whenText) + "</strong><br>" +
        '<span style="color:#52607a">' + BOOKING_DURATION_MINUTES + " minutes · " + escapeHtml_(timeZone) + "</span>" +
      "</p>" +
      (link
        ? '<p style="margin:22px 0"><a href="' + escapeHtml_(link) + '" ' +
          'style="background:#0a6b4d;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;display:inline-block;font-weight:600">Join the Google Meet</a></p>' +
          '<p style="color:#52607a;font-size:13px;word-break:break-all">' + escapeHtml_(link) + "</p>"
        : "") +
      '<p style="color:#52607a">Need to move it? Just reply to this email.</p>' +
      "<p>— Team Yulsa</p>" +
    "</div>";

  MailApp.sendEmail({
    to: to,
    subject: subject,
    body: body,
    htmlBody: htmlBody,
    name: "Team Yulsa",
    replyTo: CALENDAR_ID
  });

  const marker = kind === "hour" ? "remind60Sent" : "remind10Sent";

  Calendar.Events.patch(
    {
      extendedProperties: {
        private: (function () {
          const p = {};
          p[marker] = new Date().toISOString();
          return p;
        })()
      }
    },
    CALENDAR_ID,
    event.id,
    { sendUpdates: "none" }
  );
}

/* --------------------------------------------------------------------------
 * Trigger management
 * ------------------------------------------------------------------------ */

/**
 * Run this once from the editor. It replaces any existing reminder trigger with
 * a fresh 1-minute one, so running it twice is safe.
 */
function installReminderTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === "sendClientReminders") {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger("sendClientReminders")
    .timeBased()
    .everyMinutes(1)
    .create();

  console.log("Reminder trigger installed: every 1 minute.");
}

/**
 * Run to stop all client reminder emails.
 */
function removeReminderTrigger() {
  let removed = 0;

  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === "sendClientReminders") {
      ScriptApp.deleteTrigger(trigger);
      removed++;
    }
  });

  console.log("Removed " + removed + " reminder trigger(s).");
}

/**
 * Dry run: shows what would be sent right now, without sending anything.
 */
function previewDueReminders() {
  const now = new Date();
  const horizon = new Date(now.getTime() + (REMINDER_60_MINUTES + 5) * 60000);

  const response = Calendar.Events.list(CALENDAR_ID, {
    timeMin: now.toISOString(),
    timeMax: horizon.toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    showDeleted: false,
    privateExtendedProperty: "yulsaBooking=1"
  });

  const lines = (response.items || []).map(function (event) {
    const props = (event.extendedProperties && event.extendedProperties.private) || {};
    const startMs = new Date(event.start.dateTime).getTime();
    const left = Math.round((startMs - now.getTime()) / 60000);

    return [
      event.summary,
      "  starts in " + left + " min",
      "  client: " + (props.clientEmail || "?"),
      "  60-min sent: " + (props.remind60Sent ? "yes" : "no"),
      "  10-min sent: " + (props.remind10Sent ? "yes" : "no")
    ].join("\n");
  });

  console.log(lines.length ? lines.join("\n\n") : "No bookings in the next 65 minutes.");
}

/* --------------------------------------------------------------------------
 * Time conversion helpers
 * ------------------------------------------------------------------------ */

/**
 * Converts a visitor's date/time/timezone into an exact JavaScript Date.
 *
 * Two passes are required: the first guess can land on the wrong side of a
 * daylight-saving change, so the offset is recalculated at the resulting
 * instant and applied again.
 */
function convertToDate(date, time, timeZone) {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);

  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const first = guess - zoneOffsetMs_(guess, timeZone);
  const exact = guess - zoneOffsetMs_(first, timeZone);

  return new Date(exact);
}

/**
 * Offset of `timeZone` from UTC at a given instant, in milliseconds.
 */
function zoneOffsetMs_(instantMs, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(instantMs));

  const values = {};

  parts.forEach(function (part) {
    if (part.type !== "literal") {
      values[part.type] = Number(part.value);
    }
  });

  return (
    Date.UTC(
      values.year,
      values.month - 1,
      values.day,
      values.hour,
      values.minute,
      values.second
    ) - instantMs
  );
}

function isValidTimeZone_(timeZone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timeZone });
    return true;
  } catch (error) {
    return false;
  }
}

function formatInZone_(instant, timeZone, pattern) {
  return Utilities.formatDate(new Date(instant), timeZone, pattern);
}

/** "Monday, November 9, 2026 at 9:00 AM EST" */
function describeTime_(instant, timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short"
  }).format(instant);
}

function findMeetLink_(event) {
  if (event.hangoutLink) return event.hangoutLink;

  if (event.conferenceData && event.conferenceData.entryPoints) {
    const videoEntry = event.conferenceData.entryPoints.find(function (entry) {
      return entry.entryPointType === "video";
    });

    if (videoEntry) return videoEntry.uri;
  }

  return "";
}

function clean_(value) {
  return String(value == null ? "" : value).trim();
}

function escapeHtml_(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function bookingError_(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Returns JSON to the website.
 */
function jsonResponse(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Optional: run this once from the editor to confirm the whole flow works.
 * It books a real event, so delete it afterwards.
 */
function testRealBooking() {
  const target = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const testData = {
    name: "Yulsa Test Visitor",
    email: "yulsaadvisors@gmail.com",
    company: "Test Company",
    service: "Discovery Call",
    message: "This is a temporary booking-system test.",
    date: Utilities.formatDate(target, "America/New_York", "yyyy-MM-dd"),
    time: "10:00",
    timeZone: "America/New_York"
  };

  const result = createDiscoveryCall(testData);

  Logger.log("Event ID: " + result.eventId);
  Logger.log("Google Meet: " + result.meetLink);
  Logger.log("Start: " + result.start);
  Logger.log("End: " + result.end);
}
