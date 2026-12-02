const sum = require("./sum");
test("adds", () => expect(sum(1, 2)).toBe(3));
test("resolves", () => expect(require.resolve("./sum")).toMatch(/sum\.js$/));
