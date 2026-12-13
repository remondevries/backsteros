import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { orderTaskLabelsForDropdown } from "./task-label-dropdown-order.js";

describe("orderTaskLabelsForDropdown", () => {
  it("includes every label and clusters children under ancestor paths", () => {
    const ordered = orderTaskLabelsForDropdown([
      {
        id: "iphone",
        name: "iPhone",
        color: "#22c55e",
        isGroup: false,
        parentId: "device",
      },
      {
        id: "device",
        name: "Device",
        color: null,
        isGroup: false,
        parentId: null,
      },
      {
        id: "bug",
        name: "Bug",
        color: "#ef4444",
        isGroup: false,
        parentId: null,
      },
      {
        id: "ipad",
        name: "iPad",
        color: "#3b82f6",
        isGroup: false,
        parentId: "device",
      },
    ]);

    assert.deepEqual(
      ordered.map((label) => ({
        name: label.name,
        group: label.group,
      })),
      [
        { name: "Bug", group: null },
        { name: "Device", group: null },
        { name: "iPad", group: "Device" },
        { name: "iPhone", group: "Device" },
      ],
    );
  });

  it("uses nested ancestor paths for separators", () => {
    const ordered = orderTaskLabelsForDropdown([
      {
        id: "client",
        name: "Client",
        color: null,
        isGroup: false,
        parentId: null,
      },
      {
        id: "retainer",
        name: "Retainer",
        color: null,
        isGroup: false,
        parentId: "client",
      },
      {
        id: "workshop",
        name: "Workshop",
        color: "#22c55e",
        isGroup: false,
        parentId: "retainer",
      },
      {
        id: "kickoff",
        name: "Kickoff",
        color: "#3b82f6",
        isGroup: false,
        parentId: "client",
      },
    ]);

    assert.deepEqual(
      ordered.map((label) => ({
        name: label.name,
        group: label.group,
      })),
      [
        { name: "Client", group: null },
        { name: "Kickoff", group: "Client" },
        { name: "Retainer", group: "Client" },
        { name: "Workshop", group: "Client / Retainer" },
      ],
    );
  });

  it("treats a missing parent as root", () => {
    const ordered = orderTaskLabelsForDropdown([
      {
        id: "child",
        name: "Child",
        color: null,
        isGroup: false,
        parentId: "missing",
      },
    ]);

    assert.equal(ordered[0]?.group, null);
  });
});
