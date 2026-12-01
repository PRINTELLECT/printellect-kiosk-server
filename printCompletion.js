function getCounterValue(snap) {
  if (!snap || !snap.counters) return null;
  if (typeof snap.counters.print === 'number') return snap.counters.print;
  if (typeof snap.counters.total === 'number') return snap.counters.total;
  return null;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Waits until all dispatched print jobs physically complete on their target printers.
 * Combines CUPS queue state (`isCupsPending`) with live SNMP status & counters (`readSnapshot`).
 */
export async function waitForPhysicalCompletion({
  jobs = [],
  readSnapshot,
  isCupsPending,
  onStageChange = null,
  onTriggerPoll = null,
  sleep = defaultSleep,
  pollIntervalMs = 2000,
  timeoutMs = Number(process.env.PRINT_COMPLETION_TIMEOUT_MS || 600000),
  idleConfirmMs = 5000,
  postActiveIdleMs = 1500,
  unreachableGraceMs = 10000,
} = {}) {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { timedOut: false, counterDeltas: {}, serials: [] };
  }

  const startMs = Date.now();
  const hostTrackers = new Map();
  const jobCupsPending = new Map();

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    jobCupsPending.set(i, Boolean(job.cupsJobId));
    if (job.host && !hostTrackers.has(job.host)) {
      hostTrackers.set(job.host, {
        host: job.host,
        beforeCount: typeof job.beforePrintCount === 'number' ? job.beforePrintCount : null,
        latestCount: typeof job.beforePrintCount === 'number' ? job.beforePrintCount : null,
        expectedPages: 0,
        sawActive: false,
        idleSince: null,
        cupsClearedSince: null,
        unreachableSince: null,
        serial: null,
        done: false,
      });
    }
    if (job.host) {
      hostTrackers.get(job.host).expectedPages += Number(job.totalFilePages || 0);
    }
  }

  let lastReportedStage = 'printing';
  let lastReportedErrorKey = '';

  const emitStage = async (stage, errors) => {
    const sortedErrors = [...errors].sort();
    const errKey = `${stage}:${sortedErrors.join(',')}`;
    if (errKey === `${lastReportedStage}:${lastReportedErrorKey}`) return;
    lastReportedStage = stage;
    lastReportedErrorKey = sortedErrors.join(',');
    if (typeof onStageChange === 'function') {
      await onStageChange({ stage, errors: sortedErrors });
    }
    if (typeof onTriggerPoll === 'function') {
      onTriggerPoll();
    }
  };

  let timedOut = false;

  while (Date.now() - startMs < timeoutMs) {
    const now = Date.now();
    let anyJobPending = false;
    const activeErrors = new Set();

    // 1. Check CUPS queue state per dispatched file
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      if (!job.cupsJobId || !jobCupsPending.get(i)) continue;
      if (typeof isCupsPending !== 'function') {
        jobCupsPending.set(i, false);
        continue;
      }
      const pending = await isCupsPending(job.cupsJobId, job.targetPrinter);
      if (pending === true) {
        anyJobPending = true;
      } else if (pending === false) {
        jobCupsPending.set(i, false);
      } else {
        // Transient lpstat error -> retry next tick
        anyJobPending = true;
      }
    }

    // 2. Check SNMP status & counters for each tracked host
    let allHostsDone = true;
    for (const [host, tracker] of hostTrackers.entries()) {
      const hostHasPendingCups = jobs.some(
        (j, idx) => j.host === host && jobCupsPending.get(idx) === true
      );
      if (hostHasPendingCups) {
        tracker.cupsClearedSince = null;
        allHostsDone = false;
        continue;
      }
      if (tracker.cupsClearedSince === null) {
        tracker.cupsClearedSince = now;
      }

      if (typeof readSnapshot !== 'function') {
        tracker.done = true;
        continue;
      }

      const snap = await readSnapshot(host);
      if (snap && snap.serial) {
        tracker.serial = snap.serial;
      }

      if (!snap || snap.reachable === false || snap.state === 'unreachable') {
        tracker.idleSince = null;
        if (tracker.unreachableSince === null) tracker.unreachableSince = now;
        if (now - tracker.unreachableSince >= unreachableGraceMs) {
          tracker.done = true;
        } else {
          allHostsDone = false;
        }
        continue;
      }

      tracker.unreachableSince = null;
      const currentCount = getCounterValue(snap);
      if (currentCount !== null) {
        if (tracker.beforeCount === null) tracker.beforeCount = currentCount;
        tracker.latestCount = currentCount;
      }
      const counterIncreased =
        tracker.beforeCount !== null &&
        tracker.latestCount !== null &&
        tracker.latestCount > tracker.beforeCount;

      if (snap.state === 'printing' || snap.state === 'warming_up' || counterIncreased) {
        tracker.sawActive = true;
      }

      const hasBlockingError =
        snap.state === 'error' || (Array.isArray(snap.errors) && snap.errors.length > 0);
      if (hasBlockingError) {
        tracker.idleSince = null;
        tracker.done = false;
        if (Array.isArray(snap.errors) && snap.errors.length > 0) {
          for (const e of snap.errors) activeErrors.add(e);
        } else {
          activeErrors.add('printer_error');
        }
        allHostsDone = false;
        continue;
      }

      if (snap.state === 'idle') {
        if (tracker.idleSince === null) tracker.idleSince = now;
        const idleElapsed = now - tracker.idleSince;
        const enoughIdle = tracker.sawActive
          ? idleElapsed >= postActiveIdleMs
          : idleElapsed >= idleConfirmMs;
        if (enoughIdle) {
          tracker.done = true;
        } else {
          allHostsDone = false;
        }
      } else {
        // Still 'printing', 'warming_up', or 'unknown'
        tracker.idleSince = null;
        allHostsDone = false;
      }
    }

    if (activeErrors.size > 0) {
      await emitStage('error', [...activeErrors]);
    } else if (lastReportedStage === 'error') {
      await emitStage('printing', []);
    }

    if (!anyJobPending && allHostsDone) {
      if (typeof onTriggerPoll === 'function') onTriggerPoll();
      break;
    }

    if (Date.now() - startMs >= timeoutMs) {
      timedOut = true;
      break;
    }

    await sleep(pollIntervalMs);
  }

  if (Date.now() - startMs >= timeoutMs && !timedOut) {
    timedOut = true;
  }

  const counterDeltas = {};
  const serials = [];
  for (const [host, tracker] of hostTrackers.entries()) {
    if (tracker.serial) serials.push(tracker.serial);
    if (tracker.beforeCount !== null && tracker.latestCount !== null) {
      counterDeltas[host] = {
        before: tracker.beforeCount,
        after: tracker.latestCount,
        delta: Math.max(0, tracker.latestCount - tracker.beforeCount),
        expected: tracker.expectedPages,
        serial: tracker.serial,
      };
    }
  }

  return { timedOut, counterDeltas, serials };
}
