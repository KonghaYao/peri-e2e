// The first request carrying the start receipt anchors the host polling phase.
// Peri's MonitorMcpServer advertises 1_000 ms on both create and get.
const intervalMs = 1_000;

export async function waitForMonitorStopWindow(
  receiptAt: number,
  now = () => performance.now(),
  delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  const start = now();
  for (;;) {
    const current = now();
    const phaseMs = (current - receiptAt) % intervalMs;
    // Reserve time on both sides for delivery, process cleanup and request 5.
    if (phaseMs >= 250 && phaseMs <= 500) return { phaseMs, waitedMs: current - start, intervalMs };
    if (current - start >= 5_000) throw new Error("no safe monitor stop window in 5 poll intervals");
    await delay((250 - phaseMs + intervalMs) % intervalMs);
  }
}
