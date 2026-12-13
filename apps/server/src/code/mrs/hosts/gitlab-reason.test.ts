import { describe, expect, it } from "vitest";
import { glabReason } from "./gitlab.ts";

describe("why glab could not open a merge request", () => {
  it("is GitLab's reason, not glab's note about a recovery file", () => {
    const out = [
      "Failed to create merge request. Created recovery file: C:\\Users\\owner\\AppData\\Local\\glab-cli\\recover\\acme\\api\\mr.json",
      "Run the command again with the '--recover' option to retry.",
      "          ",
      "   ERROR  ",
      "          ",
      "  409 Conflict: Another open merge request already exists for this source branch: !42",
      "",
    ].join("\n");
    expect(glabReason(out)).toBe("409 Conflict: Another open merge request already exists for this source branch: !42");
  });

  it("keeps what it has when glab says nothing more", () => {
    expect(glabReason("Failed to create merge request.\n")).toBe("Failed to create merge request.");
  });
});
