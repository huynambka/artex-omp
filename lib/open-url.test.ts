import { describe, expect, test } from "bun:test";
import { browserCommands, openUrl } from "./open-url";

const url = "http://127.0.0.1:1234/?token=it's";

describe("browser launchers", () => {
	test("per platform, with WSL falling back to Windows PowerShell", () => {
		expect(browserCommands(url, { os: "darwin", wsl: false, display: false })).toEqual([["open", url]]);
		const wsl = browserCommands(url, { os: "linux", wsl: true, display: false });
		expect(wsl.map(c => c[0])).toEqual(["wslview", "powershell.exe", "xdg-open"]);
		const script = Buffer.from(wsl[1]!.at(-1)!, "base64").toString("utf16le");
		expect(script).toContain("Start-Process 'http://127.0.0.1:1234/?token=it''s'");
		expect(browserCommands(url, { os: "linux", wsl: false, display: true })).toEqual([["xdg-open", url]]);
	});

	test("headless Linux has no launcher, so the caller prints the address", async () => {
		const headless = { os: "linux" as const, wsl: false, display: false };
		expect(browserCommands(url, headless)).toEqual([]);
		expect(await openUrl(url, headless)).toBe(false);
	});
});
