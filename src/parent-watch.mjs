// Windows has no parent-death signal: exit when the process that started us is gone.
export function exitWhenParentGone(pid = Number(process.env.RELAY_PARENT_PID), intervalMs = 3000) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  setInterval(() => {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") process.exit(0);
    }
  }, intervalMs).unref();
}
