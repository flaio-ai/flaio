import { describe, expect, it } from "vitest";
import { machineLabel } from "./machine-label.js";

describe("machineLabel", () => {
  it("uses the configured machine name", () => {
    expect(machineLabel({ machineName: " Studio " }, {})).toBe("Studio");
  });

  it("lets FLAIO_MACHINE_NAME override the config", () => {
    expect(machineLabel({ machineName: "Studio" }, { FLAIO_MACHINE_NAME: "CI box" })).toBe("CI box");
  });

  it("falls back to the config when the env var is empty", () => {
    expect(machineLabel({ machineName: "Studio" }, { FLAIO_MACHINE_NAME: "  " })).toBe("Studio");
  });

  it("is undefined when nothing is set", () => {
    expect(machineLabel({}, {})).toBeUndefined();
  });
});
