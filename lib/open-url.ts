// Open a URL in the user's browser and report whether a launcher accepted it.
import * as fs from "node:fs";

export interface Platform {
	os: NodeJS.Platform;
	wsl: boolean;
	/** A graphical session is available (DISPLAY or WAYLAND_DISPLAY) on non-WSL Linux. */
	display: boolean;
}

export function currentPlatform(): Platform {
	let wsl = Boolean(process.env.WSL_DISTRO_NAME);
	if (!wsl && process.platform === "linux") {
		try {
			wsl = /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
		} catch {
			wsl = false;
		}
	}
	return { os: process.platform, wsl, display: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) };
}

function powershell(url: string): string[] {
	const script = `$ErrorActionPreference='Stop';Start-Process '${url.replaceAll("'", "''")}'`;
	return ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

/** Launchers to try, in order; empty when no browser can be reached (headless Linux). */
export function browserCommands(url: string, platform: Platform): string[][] {
	if (platform.os === "darwin") return [["open", url]];
	if (platform.os === "win32") return [powershell(url)];
	if (platform.wsl) return [["wslview", url], powershell(url), ["xdg-open", url]];
	return platform.display ? [["xdg-open", url]] : [];
}

const LAUNCH_TIMEOUT_MS = 10_000;

async function launch(cmd: string[]): Promise<boolean> {
	try {
		const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		const timer = setTimeout(() => proc.kill(), LAUNCH_TIMEOUT_MS);
		const code = await proc.exited;
		clearTimeout(timer);
		return code === 0;
	} catch {
		// Launcher not installed.
		return false;
	}
}

/** True when a launcher exited successfully. */
export async function openUrl(url: string, platform: Platform = currentPlatform()): Promise<boolean> {
	for (const cmd of browserCommands(url, platform)) {
		if (await launch(cmd)) return true;
	}
	return false;
}
