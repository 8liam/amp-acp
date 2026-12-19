/** Amp tools that block forever in execute mode because they wait for an interactive answer. */
export const BLOCKING_AMP_TOOLS = ['ask_user_choice'] as const;

/** Amp settings key holding the names of disabled tools. */
export const AMP_TOOLS_DISABLE_SETTING = 'amp.tools.disable';

/** File name, inside amp-acp's state dir, of the merged Amp settings copy passed to the CLI. */
export const AMP_SETTINGS_OVERRIDE_FILE = 'amp-settings.json';

/** End a turn when the CLI writes nothing for this long while no tool is running. */
export const AMP_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * With no CLI output for this long (wall clock, so laptop sleep counts), read
 * the thread from Amp's server. Above the ~84s the CLI took to reconnect itself.
 */
export const AMP_RECONCILE_SILENCE_MS = 90 * 1000;

/** How often a silent turn checks the wall clock for the reconcile threshold. */
export const AMP_RECONCILE_CHECK_MS = 15 * 1000;

/** A silent-turn check firing this much later than scheduled means the machine slept. */
export const AMP_WAKE_LATENESS_MS = 10 * 1000;

/** Give up on one `amp threads export` of a silent turn after this long and keep waiting. */
export const AMP_RECONCILE_EXPORT_TIMEOUT_MS = 30 * 1000;

/** Time between SIGTERM and SIGKILL when stopping an Amp CLI process. */
export const AMP_KILL_GRACE_MS = 3000;

/** On SIGTERM, exit after this long even if an Amp CLI has not stopped. Ohm SIGKILLs amp-acp at 5s. */
export const AMP_SHUTDOWN_TIMEOUT_MS = AMP_KILL_GRACE_MS + 1000;

/** After the CLI exits, wait this long for its stdio to drain before closing it ourselves. */
export const AMP_EXIT_STDIO_GRACE_MS = 250;

/** Keep at most this much of a CLI process's stderr for error messages. */
export const AMP_STDERR_MAX_BYTES = 64 * 1024;

/**
 * Amp's stream never mentions compaction, but it replaces the cached prompt. A
 * follow-up model call normally reads the whole previous prompt from cache
 * (412 of 415 measured calls read at least 87%), so a lower share than this
 * makes amp-acp ask Amp for the thread's compaction count.
 */
export const AMP_COMPACTION_CACHE_RATIO = 0.8;

/** Give up on one `amp threads context` after this long; the turn waits for it. It took 0.8 to 1.6 seconds. */
export const AMP_COMPACTION_CHECK_TIMEOUT_MS = 5 * 1000;

/** Checks per suspected compaction: the turn that saw it, then one retry on the next turn. */
export const AMP_COMPACTION_CHECK_ATTEMPTS = 2;
