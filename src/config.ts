/** Amp tools that block forever in execute mode because they wait for an interactive answer. */
export const BLOCKING_AMP_TOOLS = ['ask_user_choice'] as const;

/** Amp settings key holding the names of disabled tools. */
export const AMP_TOOLS_DISABLE_SETTING = 'amp.tools.disable';

/** File name, inside amp-acp's state dir, of the merged Amp settings copy passed to the CLI. */
export const AMP_SETTINGS_OVERRIDE_FILE = 'amp-settings.json';

/** End a turn when the CLI writes nothing for this long while no tool is running. */
export const AMP_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/** Time between SIGTERM and SIGKILL when stopping an Amp CLI process. */
export const AMP_KILL_GRACE_MS = 3000;

/** After the CLI exits, wait this long for its stdio to drain before closing it ourselves. */
export const AMP_EXIT_STDIO_GRACE_MS = 250;

/** Keep at most this much of a CLI process's stderr for error messages. */
export const AMP_STDERR_MAX_BYTES = 64 * 1024;
