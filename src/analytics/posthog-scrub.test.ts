import { describe, expect, it } from "vitest";
import { cliEventProperties } from "./posthog.js";

describe("cliEventProperties", () => {
  it("scrubs sign-in values from an error message sent as cli_error", () => {
    const props = cliEventProperties({
      error: 'exchange failed at https://flaio.ai/api/auth/cli-exchange?code=C1 with {"refreshToken":"R1"} and Bearer T1',
      type: "unhandledRejection",
    });
    const sent = JSON.stringify(props);
    ["C1", "R1", "T1"].forEach((secret) => expect(sent).not.toContain(secret));
    expect(props).toMatchObject({ platform: "cli", type: "unhandledRejection" });
  });
});
