import { expect, test } from "bun:test";
import { createContract, requestSource, sourceReference } from "../contracts.ts";
import { recoveryChunk, recoveryPage, renderFocusedContext } from "../context.ts";
import type { Requirement, TaskRecord } from "../types.ts";

function fixture() {
  const requirements: Requirement[] = Array.from({ length: 100 }, (_, i) => ({ id: `AC-${i + 1}`, text: `Requirement ${i + 1}`, owner: "owner", state: "pending", verification: "test", paths: [`src/item-${i + 1}`], links: [{ id: `link-${i + 1}`, description: `Link ${i + 1}`, paths: [`src/item-${i + 1}`], state: "pending", evidence: [] }], evidence: [] }));
  requirements[98].paths = ["src/A"];
  requirements[98].links[0].paths = ["src/A"];
  requirements[97].links[0].paths = ["src/A/consumer.ts"];
  requirements[96].links[0].paths = ["src/AB/not-a-child.ts"];
  const source = requestSource("session", "entry", "original", "user_message");
  const contract = createContract(requirements, [sourceReference(source)]);
  contract.workers = [{ id: "Worker", requirementIds: ["AC-99"], ownedPaths: ["src/A"], revision: 1 }];
  contract.behaviors = [{ requirementId: "AC-99", revision: 1, surface: "none", journey: "late assigned consumer journey", assertions: [{ id: "check", kind: "test", description: "consumer output", testId: '["suite","late"]' }], states: [] }];
  const task: TaskRecord = { version: 1, id: "task", revision: 7, root: "/fixture", ownerSessionId: "session", status: "active", intent: "Deliver", nonGoals: [], requirements, contract, principles: [], decisions: [], findings: [], receipts: [], deadEnds: [], nextAction: "Verify", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  return task;
}

test("worker focus retains late assignment and actual path dependencies without sibling prefix matches", () => {
  const task = fixture();
  const text = renderFocusedContext(task, "Worker", 6500);
  expect(text.length).toBeLessThanOrEqual(6500);
  expect(text).toContain("AC-99");
  expect(text).toContain("Requirement 98");
  expect(text).not.toContain("Requirement 97");
  expect(text).toContain("100");
  const page = recoveryPage(task, "behaviors", { itemId: "AC-99", revision: task.revision });
  expect("text" in page && JSON.parse(page.text).journey).toBe("late assigned consumer journey");
});

test("all requirements remain discoverable in bounded pages and revision changes invalidate recovery", () => {
  const task = fixture(), ids: string[] = [];
  let cursor: number | undefined = 0;
  do {
    const page = recoveryPage(task, "requirements", { cursor, revision: 7 });
    if (!("items" in page)) throw new Error("Expected index");
    expect(page.items.length).toBeLessThanOrEqual(10);
    ids.push(...page.items.map(item => item.id));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  expect(ids).toEqual(task.requirements.map(item => item.id));
  task.revision++;
  expect(() => recoveryPage(task, "requirements", { revision: 7 })).toThrow();
});

test("unicode source-like content roundtrips through bounded JSON fragments", () => {
  const source = { text: "🦊漢字\n".repeat(1400), id: "original" };
  let offset = 0, serialized = "";
  do {
    const part = recoveryChunk(source, offset);
    expect(part.text.length).toBeLessThanOrEqual(1000);
    serialized += part.text;
    if (part.nextOffset === undefined) break;
    expect(part.nextOffset).toBeGreaterThan(offset);
    offset = part.nextOffset;
  } while (true);
  expect(JSON.parse(serialized)).toEqual(source);
});
