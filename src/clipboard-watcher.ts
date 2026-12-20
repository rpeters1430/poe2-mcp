import { execFile, spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { WebSocket } from "ws";

// Standalone script, run natively on the gaming desktop (Windows or Linux:
// Fedora, Ubuntu, CachyOS/Arch) where PoE2 and Ctrl+C actually happen -- NOT
// part of src/serve.ts and never run inside a Docker container (a container
// cannot access the host desktop clipboard).
//
// On Windows, uses a persistent PowerShell STA worker process to poll the
// clipboard every 200ms with near-zero CPU usage. On Linux, polls wl-paste
// (Wayland) or xclip/xsel (X11/XWayland) every 250ms. Also connects to the
// server's WebSocket so the player can receive AI advisories (TTS callouts)
// through desktop headphones/speakers while playing.

// Load .env if present
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch {}
}

const SERVE_URL = (process.env.POE2_SERVE_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const WEB_TOKEN = process.env.POE2_WEB_TOKEN;
const ITEM_MARKER = /^Item Class:/m;

function extractItemSummary(text: string): { name: string; itemClass: string; rarity: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  let itemClass = "Unknown";
  let rarity = "Normal";
  let name = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("Item Class:")) {
      itemClass = line.slice("Item Class:".length).trim();
    } else if (line.startsWith("Rarity:")) {
      rarity = line.slice("Rarity:".length).trim();
      if (rarity === "Rare" || rarity === "Unique") {
        name = lines[i + 1] ?? itemClass;
      } else {
        name = lines[i + 1] ?? itemClass;
      }
    }
  }

  return { name: name || itemClass, itemClass, rarity };
}

async function postClipboardItem(text: string): Promise<void> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (WEB_TOKEN) headers["X-POE2-Token"] = WEB_TOKEN;

  const res = await fetch(`${SERVE_URL}/api/clipboard-item`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text }),
  });

  if (!res.ok) {
    throw new Error(`POST /api/clipboard-item failed (${res.status}): ${await res.text()}`);
  }
}

function speakOnDesktop(text: string): void {
  const sanitized = text.replace(/[\r\n\t]+/g, " ").trim().slice(0, 300);
  if (!sanitized) return;

  if (os.platform() === "win32") {
    const clean = sanitized.replace(/'/g, "''");
    const psCommand = `Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak('${clean}')`;
    spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", psCommand], {
      stdio: "ignore",
      detached: true,
    }).unref();
    return;
  }

  if (os.platform() === "linux") {
    const candidates: Array<[string, string[]]> = [
      ["spd-say", [sanitized]],
      ["espeak-ng", [sanitized]],
      ["espeak", [sanitized]],
    ];
    const tryNext = (index: number) => {
      if (index >= candidates.length) return;
      const [cmd, args] = candidates[index];
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      child.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") tryNext(index + 1);
      });
      child.unref();
    };
    tryNext(0);
  }
}

function connectWebSocket() {
  const wsUrl = `${SERVE_URL.replace(/^http/, "ws")}/ws${
    WEB_TOKEN ? `?token=${encodeURIComponent(WEB_TOKEN)}` : ""
  }`;

  let ws: WebSocket | null = null;
  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    setTimeout(connectWebSocket, 5000);
    return;
  }

  ws.on("open", () => {
    console.error(`[poe2-clipboard-watcher] Connected to server WebSocket at ${SERVE_URL}/ws`);
  });

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === "advisory" && msg.action) {
        const action = msg.action;
        console.error(`[poe2-clipboard-watcher] Advisory [${action.urgency}]: ${action.message}`);
        if (action.type === "tts_callout") {
          speakOnDesktop(action.message);
        }
      }
    } catch {}
  });

  ws.on("error", () => {});
  ws.on("close", () => {
    setTimeout(connectWebSocket, 5000);
  });
}

/**
 * Starts a persistent PowerShell worker in STA mode that polls
 * [System.Windows.Forms.Clipboard]::GetText() every 200ms.
 * Emits base64-encoded item text when an "Item Class:" item is detected.
 */
function startPersistentClipboardProcess(
  onItemDetected: (text: string) => Promise<void>
): ChildProcess {
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$last = ""
try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $last = [System.Windows.Forms.Clipboard]::GetText() } } catch {}
[Console]::WriteLine("READY")
while ($true) {
    Start-Sleep -Milliseconds 200
    try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
            $text = [System.Windows.Forms.Clipboard]::GetText()
            if ($text -and $text -ne $last) {
                $last = $text
                if ($text -match "(?m)^Item Class:") {
                    $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
                    $b64 = [Convert]::ToBase64String($bytes)
                    [Console]::WriteLine("POEITEM:" + $b64)
                }
            }
        }
    } catch {}
}
`;

  const child = spawn(
    "powershell",
    ["-Sta", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }
  );

  let buffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line === "READY") {
        console.error("[poe2-clipboard-watcher] Low-overhead clipboard engine active (0% game stutter).");
      } else if (line.startsWith("POEITEM:")) {
        const b64 = line.slice("POEITEM:".length).trim();
        try {
          const text = Buffer.from(b64, "base64").toString("utf8");
          if (ITEM_MARKER.test(text)) {
            onItemDetected(text).catch((err) => {
              console.error(
                "[poe2-clipboard-watcher] Failed to push item:",
                err instanceof Error ? err.message : err
              );
            });
          }
        } catch {}
      }
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const errText = chunk.toString("utf8").trim();
    if (errText) {
      console.error("[poe2-clipboard-watcher] Engine stderr:", errText);
    }
  });

  return child;
}

interface LinuxClipboardTool {
  name: string;
  cmd: string;
  args: string[];
}

function linuxClipboardCandidates(): LinuxClipboardTool[] {
  const isWayland =
    Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE === "wayland";
  const hasX11 = Boolean(process.env.DISPLAY);

  const wlPaste: LinuxClipboardTool = {
    name: "wl-paste (Wayland)",
    cmd: "wl-paste",
    args: ["--no-newline"],
  };
  const xclip: LinuxClipboardTool = {
    name: "xclip (X11/XWayland)",
    cmd: "xclip",
    args: ["-o", "-selection", "clipboard"],
  };
  const xsel: LinuxClipboardTool = {
    name: "xsel (X11/XWayland)",
    cmd: "xsel",
    args: ["-ob"],
  };

  if (isWayland) {
    return hasX11 ? [wlPaste, xclip, xsel] : [wlPaste];
  }
  return [xclip, xsel, wlPaste];
}

function readLinuxClipboard(tool: LinuxClipboardTool): Promise<{ text: string | null; missing: boolean }> {
  return new Promise((resolve) => {
    execFile(
      tool.cmd,
      tool.args,
      { timeout: 1500, maxBuffer: 512 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          const errno = (err as NodeJS.ErrnoException).code;
          if (errno === "ENOENT") {
            resolve({ text: null, missing: true });
            return;
          }
          // Non-zero exit (e.g. empty clipboard or non-text content) means the tool works.
          resolve({ text: null, missing: false });
          return;
        }
        resolve({ text: stdout, missing: false });
      }
    );
  });
}

async function detectLinuxClipboardTool(): Promise<LinuxClipboardTool | null> {
  for (const candidate of linuxClipboardCandidates()) {
    const res = await readLinuxClipboard(candidate);
    if (!res.missing) return candidate;
  }
  return null;
}

function startLinuxClipboardWatcher(
  tool: LinuxClipboardTool,
  onItemDetected: (text: string) => Promise<void>
): () => void {
  let stopped = false;
  let last = "";
  let initialized = false;
  let inFlight = false;

  const timer = setInterval(async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const { text } = await readLinuxClipboard(tool);
      if (!initialized) {
        last = text ?? "";
        initialized = true;
        return;
      }
      if (text && text !== last) {
        last = text;
        if (ITEM_MARKER.test(text)) {
          onItemDetected(text).catch((err) => {
            console.error(
              "[poe2-clipboard-watcher] Failed to push item:",
              err instanceof Error ? err.message : err
            );
          });
        }
      }
    } finally {
      inFlight = false;
    }
  }, 250);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function main() {
  const platform = os.platform();
  if (platform !== "win32" && platform !== "linux") {
    console.error(
      `[poe2-clipboard-watcher] Unsupported platform (${platform}). Supports Windows and Linux.`
    );
    process.exit(1);
  }

  let linuxTool: LinuxClipboardTool | null = null;
  if (platform === "linux") {
    linuxTool = await detectLinuxClipboardTool();
    if (!linuxTool) {
      console.error("[poe2-clipboard-watcher] No supported Linux clipboard tool found.");
      console.error("Install one of the following for your distro:");
      console.error("  Fedora          : sudo dnf install wl-clipboard xclip");
      console.error("  Ubuntu / Debian : sudo apt install wl-clipboard xclip");
      console.error("  CachyOS / Arch  : sudo pacman -S wl-clipboard xclip");
      process.exit(1);
    }
  }

  console.error("===============================================================");
  console.error(" Path of Exile 2 - Live Ctrl+C Clipboard Watcher");
  console.error("===============================================================");
  console.error(` Target Server : ${SERVE_URL}`);
  console.error(` Auth Token    : ${WEB_TOKEN ? "Configured" : "None (LAN open)"}`);
  console.error(
    ` Backend       : ${platform === "win32" ? "Windows PowerShell STA" : linuxTool!.name}`
  );
  console.error(" Status        : Watching clipboard for Ctrl+C item copies...");
  console.error("===============================================================");

  // Connect WebSocket for live advisories/TTS
  connectWebSocket();

  let child: ChildProcess | null = null;
  let stopLinuxWatcher: (() => void) | null = null;
  let isShuttingDown = false;

  const handleItem = async (text: string) => {
    const summary = extractItemSummary(text);
    console.error(
      `[poe2-clipboard-watcher] Copied item detected: "${summary.name}" (${summary.itemClass}, ${summary.rarity})`
    );
    try {
      await postClipboardItem(text);
      console.error(`[poe2-clipboard-watcher] -> Successfully sent to server! Available to AI and compare tool.`);
    } catch (err) {
      console.error(
        `[poe2-clipboard-watcher] -> Server unreachable at ${SERVE_URL} (${
          err instanceof Error ? err.message : err
        }). Ensure Docker or 'npm run serve' is running.`
      );
    }
  };

  if (platform === "win32") {
    const startWorker = () => {
      if (isShuttingDown) return;
      child = startPersistentClipboardProcess(handleItem);

      child.on("exit", (code) => {
        if (!isShuttingDown) {
          console.error(`[poe2-clipboard-watcher] Engine exited (code ${code}), restarting in 2 seconds...`);
          setTimeout(startWorker, 2000);
        }
      });

      child.on("error", (err) => {
        console.error("[poe2-clipboard-watcher] Engine spawn error:", err.message);
      });
    };

    startWorker();
  } else {
    stopLinuxWatcher = startLinuxClipboardWatcher(linuxTool!, handleItem);
    console.error("[poe2-clipboard-watcher] Linux clipboard watcher active.");
  }

  const shutdown = () => {
    isShuttingDown = true;
    if (child) child.kill();
    if (stopLinuxWatcher) stopLinuxWatcher();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
