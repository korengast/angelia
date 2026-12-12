import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildJobPlist, cronCalendar, loadJob, unloadJob, type Job } from '../jobs/jobs.js';
import { escapeSpecifiers, systemdAvailable, word, type Run } from '../daemon/systemd.js';
import { exec } from '../daemon/launchd.js';
import { entry as cliEntry, servicePath, stableNode } from '../daemon/service.js';
import { STATE_DIR } from '../daemon/daemon.js';
import { configPath } from '../instance/instance.js';
import { cronToOnCalendar, zonedDate } from './when.js';
import type { Task } from './store.js';

export type TaskTimers = { install(t: Task): void; remove(id: string): void };

export const taskLabel = (id: string): string => `angelia.task.${id}`;
export const taskUnit = (id: string): string => `angelia-task-${id}`;

export type TimerEnv = { path: string; home: string; stateDir: string; config: string };

export function systemdTimerFiles(t: Task, entry: string[], env?: TimerEnv): { service: string; timer: string } {
  const on = t.cron ? cronToOnCalendar(t.cron, t.tz) : `${t.at!.trim().replace('T', ' ')}:00 ${t.tz}`;
  let extra = '';
  if (env) {
    for (const v of Object.values(env)) if (/[\n\r]/.test(v)) throw new Error('a path with a newline cannot go in a systemd unit');
    const out = `append:${escapeSpecifiers(join(env.stateDir, 'tasks.log'))}`;
    const vars = [`PATH=${env.path}`, `HOME=${env.home}`, `ANGELIA_STATE_DIR=${env.stateDir}`, `ANGELIA_CONFIG=${env.config}`];
    extra = `WorkingDirectory=${escapeSpecifiers(env.home)}\nEnvironment=${vars.map((a) => word(a)).join(' ')}\nStandardOutput=${out}\nStandardError=${out}\n`;
  }
  return {
    service: `[Unit]\nDescription=Angelia scheduled task ${t.id}\n\n[Service]\nType=oneshot\nExecStart=${[...entry, 'schedule', 'run', t.id].map((a, n) => word(a, n > 0)).join(' ')}\n${extra}`,
    timer: `[Unit]\nDescription=Angelia scheduled task ${t.id}\n\n[Timer]\nOnCalendar=${on}\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`,
  };
}

const pad = (n: number): string => String(n).padStart(2, '0');
const systemctl: Run = (args) => exec('systemctl', ['--user', ...args]);

export function taskTimers(platform: string = process.platform, home: string = homedir(), run: Run = systemctl): TaskTimers {
  if (platform === 'darwin') {
    return {
      install(t) {
        let j: Job;
        if (t.cron) {
          // ponytail: launchd has no time zone; a cron task needs the Mac's zone
          if (t.tz !== Intl.DateTimeFormat().resolvedOptions().timeZone) throw new Error(`a recurring task runs in the time zone of this Mac (${Intl.DateTimeFormat().resolvedOptions().timeZone}), not ${t.tz}`);
          cronCalendar(t.cron);
          j = { schedule: t.cron } as Job;
        } else {
          const d = zonedDate(t.at!, t.tz);
          j = { at: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` } as Job;
        }
        const label = taskLabel(t.id);
        const path = servicePath(process.env, [dirname(process.execPath)]);
        const plist = buildJobPlist({ label, node: stableNode(), entry: cliEntry(), args: ['schedule', 'run', t.id], note: `Written by angelia schedule for task ${t.id}. Remove it with angelia schedule, not by hand.`, config: configPath(), stateDir: STATE_DIR, path, home, cwd: home, j });
        const file = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, plist, { mode: 0o644 });
        loadJob(label, home);
      },
      remove: (id) => unloadJob(taskLabel(id), home),
    };
  }
  const dir = join(home, '.config', 'systemd', 'user');
  const unit = (id: string, ext: string): string => join(dir, `${taskUnit(id)}.${ext}`);
  const step = (args: string[]): void => {
    const r = run(args);
    if (r.code !== 0) throw new Error(`systemctl --user ${args[0]} failed: ${r.out || `exit ${r.code}`}`);
  };
  return {
    install(t) {
      if (platform !== 'linux' || !systemdAvailable(run)) throw new Error('scheduled tasks need launchd or systemd --user');
      const f = systemdTimerFiles(t, [stableNode(), cliEntry()], { path: servicePath(process.env, [dirname(process.execPath)]), home, stateDir: STATE_DIR, config: configPath() });
      mkdirSync(dir, { recursive: true });
      writeFileSync(unit(t.id, 'service'), f.service, { mode: 0o644 });
      writeFileSync(unit(t.id, 'timer'), f.timer, { mode: 0o644 });
      step(['daemon-reload']);
      step(['enable', '--now', `${taskUnit(t.id)}.timer`]);
    },
    remove(id) {
      run(['disable', '--now', `${taskUnit(id)}.timer`]);
      for (const e of ['timer', 'service']) if (existsSync(unit(id, e))) unlinkSync(unit(id, e));
      run(['daemon-reload']);
    },
  };
}
