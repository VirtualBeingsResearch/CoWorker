import { describe, expect, it } from "vitest";
import { terminalText } from "./terminalText";

describe("terminalText", () => {
  it("shows what a terminal shows for command output", () => {
    // PowerShell 7 colors its errors and highlights what Select-String finds.
    expect(terminalText("\u001B[31;1mGet-Item: \u001B[0mmissing")).toBe("Get-Item: missing");
    expect(terminalText("h\u001B[7mell\u001B[0mo")).toBe("hello");
    expect(terminalText("\u001B]0;window title\u0007plain")).toBe("plain");
  });

  it("keeps text, line breaks and tabs as they are", () => {
    expect(terminalText("first\r\n\tsecond \u001B[31mred\u001B[0m")).toBe("first\r\n\tsecond red");
    expect(terminalText("no escapes here")).toBe("no escapes here");
  });
});
