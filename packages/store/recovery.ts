import type { Task } from '../contracts.js';

/**
 * Restart rule shared by every adapter: an interrupted task never resumes on its own.
 * RUNNING and WAITING_FOR_USER tasks are paused, pending approvals are dropped, and an
 * outstanding command is recorded as UNKNOWN so the user inspects the page before resuming.
 * Returns true when the task was changed and must be committed.
 */
export function pauseInterruptedTask(task: Task): boolean {
  if (task.status !== 'RUNNING' && task.status !== 'WAITING_FOR_USER') return false;
  task.status = 'PAUSED';
  task.reason = 'SERVER_RESTART';
  task.version++;
  if (task.command)
    task.lastResult = {
      commandId: task.command.id,
      status: 'UNKNOWN',
      detail: 'Server restarted; inspect the website before continuing.',
    };
  delete task.command;
  delete task.pending;
  return true;
}
