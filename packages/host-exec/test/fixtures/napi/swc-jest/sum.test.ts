import { sum, Color } from "./sum";
test("adds", () => { expect(sum(1, 2)).toBe(3); });
test("enum", () => { expect(Color.Green).toBe(1); });
test("resolves", async () => { await expect(Promise.resolve(sum(2, 2))).resolves.toBe(4); });
