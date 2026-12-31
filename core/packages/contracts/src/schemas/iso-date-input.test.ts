import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isoDateInputSchema,
  updateEmailThreadMetadataSchema,
  emailAgentCallbackTaskPayloadSchema,
  createProjectSchema,
  updateProjectSchema,
  createTaskSchema,
  updateTaskSchema,
  createTicketSchema,
  updateTicketSchema,
  updateChatConversationInputSchema,
  letterInputSchema,
  updateLetterSchema,
} from "../schemas.js";

describe("isoDateInputSchema date-only normalization", () => {
  it("normalizes YYYY-MM-DD (including surrounding whitespace) to noon UTC", () => {
    assert.equal(
      isoDateInputSchema.parse("2026-12-21"),
      "2026-12-21T12:00:00.000Z",
    );
    assert.equal(
      isoDateInputSchema.parse("  2026-12-31  "),
      "2026-12-31T12:00:00.000Z",
    );
  });

  it("preserves full ISO-8601 UTC datetimes unchanged", () => {
    const iso = "2026-12-31T22:59:59.000Z";
    assert.equal(isoDateInputSchema.parse(iso), iso);
  });

  it("rejects invalid calendar dates and non-date strings", () => {
    assert.equal(isoDateInputSchema.safeParse("2026-02-30").success, false);
    assert.equal(isoDateInputSchema.safeParse("2026-13-01").success, false);
    assert.equal(isoDateInputSchema.safeParse("not-a-date").success, false);
    assert.equal(isoDateInputSchema.safeParse("").success, false);
  });

  it("accepts date-only dueDate in updateEmailThreadMetadataSchema (stuck sync event shape)", () => {
    const parsed = updateEmailThreadMetadataSchema.parse({
      dueDate: "2026-12-21",
    });
    assert.equal(parsed.dueDate, "2026-12-21T12:00:00.000Z");
    assert.equal(
      updateEmailThreadMetadataSchema.parse({ dueDate: null }).dueDate,
      null,
    );
    assert.equal(
      updateEmailThreadMetadataSchema.parse({
        dueDate: "2026-12-21T22:59:59.000Z",
      }).dueDate,
      "2026-12-21T22:59:59.000Z",
    );
  });

  it("accepts date-only dates in sibling project, task, ticket, chat, letter, and email-agent schemas", () => {
    const proj = createProjectSchema.parse({
      key: "OS",
      name: "BacksterOS",
      startDate: "2026-12-01",
      dueDate: "2026-12-31",
    });
    assert.equal(proj.startDate, "2026-12-01T12:00:00.000Z");
    assert.equal(proj.dueDate, "2026-12-31T12:00:00.000Z");

    const projPatch = updateProjectSchema.parse({ dueDate: "2027-01-15" });
    assert.equal(projPatch.dueDate, "2027-01-15T12:00:00.000Z");

    const task = createTaskSchema.parse({
      title: "Test task",
      dueDate: "2026-12-21",
      dueEndDate: "2026-12-22",
      followUpDate: "2026-12-23",
    });
    assert.equal(task.dueDate, "2026-12-21T12:00:00.000Z");
    assert.equal(task.dueEndDate, "2026-12-22T12:00:00.000Z");
    assert.equal(task.followUpDate, "2026-12-23T12:00:00.000Z");

    const taskPatch = updateTaskSchema.parse({ dueDate: "2026-12-24" });
    assert.equal(taskPatch.dueDate, "2026-12-24T12:00:00.000Z");

    const ticket = createTicketSchema.parse({
      title: "Support ticket",
      dueDate: "2026-12-25",
      followUpDate: "2026-12-26",
    });
    assert.equal(ticket.dueDate, "2026-12-25T12:00:00.000Z");
    assert.equal(ticket.followUpDate, "2026-12-26T12:00:00.000Z");

    const ticketPatch = updateTicketSchema.parse({ dueDate: "2026-12-27" });
    assert.equal(ticketPatch.dueDate, "2026-12-27T12:00:00.000Z");

    const chat = updateChatConversationInputSchema.parse({
      dueDate: "2026-12-28",
    });
    assert.equal(chat.dueDate, "2026-12-28T12:00:00.000Z");

    const letter = letterInputSchema.parse({
      title: "Tax letter",
      dueDate: "2026-12-29",
      receivedDate: "2026-12-20",
    });
    assert.equal(letter.dueDate, "2026-12-29T12:00:00.000Z");
    assert.equal(letter.receivedDate, "2026-12-20T12:00:00.000Z");

    const letterPatch = updateLetterSchema.parse({ dueDate: "2026-12-30" });
    assert.equal(letterPatch.dueDate, "2026-12-30T12:00:00.000Z");

    const cbTask = emailAgentCallbackTaskPayloadSchema.parse({
      title: "Follow up",
      dueDate: "2026-12-31",
    });
    assert.equal(cbTask.dueDate, "2026-12-31T12:00:00.000Z");
  });
});
